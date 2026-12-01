import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { connectionJson, connectionUrl, MemberConnectionError } from './calendar.mjs'

// These match the existing connector's delivery, transcript upload and private-channel features.
export const MEMBER_SLACK_BOT_SCOPES=['app_mentions:read','channels:history','channels:read','chat:write','files:read','files:write','groups:history','groups:read','im:history','im:read','im:write','users:read','users:read.email']
const SLACK={authorization:'https://slack.com/oauth/v2/authorize',token:'https://slack.com/api/oauth.v2.access',auth:'https://slack.com/api/auth.test',lookup:'https://slack.com/api/users.lookupByEmail',user:'https://slack.com/api/users.info'}
const clean=value=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,300):''
const email=value=>typeof value==='string'?value.toLowerCase():''
const fingerprint=env=>createHash('sha256').update(JSON.stringify(['SLACK_CLIENT_ID','SLACK_CLIENT_SECRET','SLACK_TEAM_ID','SLACK_APP_ID','SLACK_PKCE_ENABLED'].map(key=>env[key]||''))).digest('hex')
const summary='Mention NesterAI, exchange project messages and files, recover delivery replies, discover permitted channels, and match invited people by Slack email. No workspace administration scopes.'
export function createMemberSlackFlow({store,loadOperatorConfig,authorizeSession,authorizeInstallation=async()=>false,saveInstallation,callbackUrl,fetchClient,now=()=>Date.now(),endpoints:overrides={},allowHttp=false,timeoutMs=15000,stateSecret=randomBytes(32)}) {
  if(!store||typeof authorizeSession!=='function'||typeof loadOperatorConfig!=='function')throw new MemberConnectionError('invalid_configuration','Member Slack storage and authorization are required.')
  const callback=connectionUrl(callbackUrl,{allowHttp});const endpoints={...SLACK,...overrides};for(const value of Object.values(endpoints))connectionUrl(value,{allowHttp})
  const options={fetchClient,timeoutMs};const pending=new Map()
  const config=async()=>{const value=await loadOperatorConfig();return value?.env??value}
  const member=async input=>{if(!input?.memberId||!input?.sessionId)throw new MemberConnectionError('member_session_required','Sign in to connect Slack.',401);const current=await authorizeSession(input);if(!current||current.id!==input.memberId||!current.email)throw new MemberConnectionError('member_session_required','Your member session is unavailable.',401);return current}
  const update=async(id,patch)=>{await store.updateMember(id,{slack:patch});return {provider:'slack',...patch}}
  const call=async(url,fields,accessToken)=>{const result=await connectionJson(url,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...(accessToken?{Authorization:`Bearer ${accessToken}`}:{})},body:new URLSearchParams(fields)},options);if(result.ok!==true){const reason=result.error==='missing_scope'?'slack_scope_missing':['access_denied','team_access_not_granted','app_not_approved','admin_approval_required','unapproved_scope'].includes(result.error)?'provider_approval_required':'slack_rejected';throw new MemberConnectionError(reason,reason==='slack_scope_missing'?'The shared Slack installation is missing a required read permission. Contact your operator.':'Slack did not authorize this connection.',502)}return result}
  const signedState=()=>{const nonce=randomBytes(32).toString('base64url');return `${nonce}.${createHmac('sha256',stateSecret).update(nonce).digest('base64url')}`}
  function stateValid(state) {if(typeof state!=='string'||state.length!==87)return false;const [nonce,signature]=state.split('.');const expected=createHmac('sha256',stateSecret).update(nonce).digest('base64url');return signature?.length===expected.length&&timingSafeEqual(Buffer.from(signature),Buffer.from(expected))}
  async function existing(current,env,input) {
    if(!env.SLACK_BOT_TOKEN||!env.SLACK_TEAM_ID)return null
    const auth=await call(endpoints.auth,{},env.SLACK_BOT_TOKEN)
    if(auth.team_id!==env.SLACK_TEAM_ID||!auth.bot_id)throw new MemberConnectionError('workspace_mismatch','The shared Slack bot does not belong to the configured workspace.',409)
    const result=await call(endpoints.lookup,{email:current.email},env.SLACK_BOT_TOKEN);const user=result.user
    if(!user||typeof user.id!=='string'||user.deleted||user.is_bot||email(user.profile?.email)!==email(current.email)||(user.team_id&&user.team_id!==env.SLACK_TEAM_ID))throw new MemberConnectionError('slack_identity_mismatch','Your invited email could not be verified in the configured Slack workspace.',403)
    await member(input);return update(current.id,{state:'connected',teamId:env.SLACK_TEAM_ID,slackUserId:user.id,email:email(user.profile.email),connectedAt:new Date(now()).toISOString()})
  }
  return {
    async status(input) {const current=await member(input);return {provider:'slack',...(current.slack||{state:'not_connected'}),scopes:MEMBER_SLACK_BOT_SCOPES,scopesSummary:summary}},
    async start(input) {
      const current=await member(input);const env=await config();const installing=input.mode==='install'
      if(installing&&(!await authorizeInstallation(input)||typeof saveInstallation!=='function'))throw new MemberConnectionError('operator_required','Only an authorized operator can install the shared Slack app.',403)
      if(!installing){const connected=await existing(current,env,input);if(connected)return connected}
      if(!env.SLACK_CLIENT_ID)throw new MemberConnectionError('operator_setup_required','Your operator must configure the shared Slack app once.',503)
      const pkce=env.SLACK_PKCE_ENABLED==='true'
      if(installing&&!pkce&&!env.SLACK_CLIENT_SECRET)throw new MemberConnectionError('operator_setup_required','Your operator must configure the Slack app secret once.',503)
      // Slack classifies PKCE localhost redirects as desktop clients and refuses bot scopes there.
      if(pkce&&callback.protocol!=='https:')throw new MemberConnectionError('slack_pkce_requires_https','Slack bot installation with PKCE requires a public HTTPS callback.')
      for(const [key,value]of pending)if(value.expiresAt<=now())pending.delete(key)
      if(pending.size>=1000)throw new MemberConnectionError('too_many_connections','Too many pending Slack connections. Try again shortly.',429)
      for(const [key,value]of pending)if(value.memberId===current.id&&value.sessionId===input.sessionId)pending.delete(key)
      const state=signedState();const verifier=pkce?randomBytes(48).toString('base64url'):undefined;const expiresAt=now()+600000
      pending.set(state,{memberId:current.id,sessionId:input.sessionId,mode:installing?'install':'request',expiresAt,fingerprint:fingerprint(env),verifier})
      const url=new URL(endpoints.authorization);for(const [key,value]of Object.entries({client_id:env.SLACK_CLIENT_ID,scope:MEMBER_SLACK_BOT_SCOPES.join(','),redirect_uri:callback.href,state,...(env.SLACK_TEAM_ID?{team:env.SLACK_TEAM_ID}:{})}))url.searchParams.set(key,value)
      if(verifier){url.searchParams.set('code_challenge',createHash('sha256').update(verifier).digest('base64url'));url.searchParams.set('code_challenge_method','S256')}
      const result={state:installing?'authorization_required':'awaiting_provider_approval',authorizationUrl:url.href,requestUrl:url.href,expiresAt:new Date(expiresAt).toISOString(),redirectUri:callback.href,scopes:MEMBER_SLACK_BOT_SCOPES,scopesSummary:summary,reason:installing?'operator_installation':'workspace_app_installation_required',requestSubmitted:false}
      if(!installing)await update(current.id,{state:'awaiting_provider_approval',reason:result.reason,requestUrl:result.requestUrl,requestSubmitted:false})
      return result
    },
    async callback(input={}) {
      const flow=stateValid(input.state)?pending.get(input.state):undefined
      if(!flow||flow.expiresAt<=now()){if(flow)pending.delete(input.state);throw new MemberConnectionError('invalid_oauth_state','This Slack connection expired or was already used. Start again.')}
      if(input.sessionId!==flow.sessionId)throw new MemberConnectionError('oauth_session_mismatch','Return to the same signed-in browser to connect Slack.',403)
      const identity={memberId:flow.memberId,sessionId:flow.sessionId};const current=await member(identity);pending.delete(input.state)
      if(input.error)return update(current.id,{state:'awaiting_provider_approval',reason:input.error==='access_denied'?'consent_declined':'provider_authorization_blocked',requestSubmitted:false})
      if(typeof input.code!=='string'||!input.code||input.code.length>4096)throw new MemberConnectionError('missing_oauth_code','Slack returned no authorization code.')
      if(flow.mode!=='install'||!await authorizeInstallation(identity)||typeof saveInstallation!=='function')return update(current.id,{state:'awaiting_operator_setup',reason:'operator_activation_required',requestSubmitted:false})
      const env=await config();if(flow.fingerprint!==fingerprint(env))throw new MemberConnectionError('configuration_changed','The shared Slack configuration changed. Start again.')
      const fields={code:input.code,redirect_uri:callback.href,client_id:env.SLACK_CLIENT_ID,...(flow.verifier?{code_verifier:flow.verifier}:{client_secret:env.SLACK_CLIENT_SECRET})}
      let token
      try {token=await call(endpoints.token,fields)}catch(cause){if(cause.code==='provider_approval_required')return update(current.id,{state:'awaiting_provider_approval',reason:'provider_authorization_blocked'});throw cause}
      if(token.token_type!=='bot'||typeof token.access_token!=='string'||!token.access_token||token.is_enterprise_install===true||!token.team?.id)throw new MemberConnectionError('unsupported_slack_installation','Slack did not return a workspace bot installation.',409)
      if(token.expires_in!==undefined||token.refresh_token!==undefined)throw new MemberConnectionError('slack_rotation_unsupported','This connector currently requires a non-rotating Slack bot installation. Ask your operator to use a Slack app with token rotation disabled.',409)
      if(env.SLACK_TEAM_ID&&token.team.id!==env.SLACK_TEAM_ID)throw new MemberConnectionError('workspace_mismatch','Slack authorized a different workspace. Choose the configured workspace.',403)
      if(env.SLACK_APP_ID&&token.app_id!==env.SLACK_APP_ID)throw new MemberConnectionError('slack_app_mismatch','Slack authorized a different application.',403)
      const granted=typeof token.scope==='string'?token.scope.split(',').map(value=>value.trim()):[]
      if(MEMBER_SLACK_BOT_SCOPES.some(scope=>!granted.includes(scope)))throw new MemberConnectionError('slack_scope_missing','Slack did not grant all permissions required by the existing connector.',409)
      const auth=await call(endpoints.auth,{},token.access_token)
      if(auth.team_id!==token.team.id||!auth.bot_id||auth.user_id!==token.bot_user_id)throw new MemberConnectionError('workspace_mismatch','The returned Slack bot identity could not be verified.',403)
      if(!token.authed_user?.id)throw new MemberConnectionError('slack_identity_mismatch','Slack did not identify the installing operator.',403)
      const userResult=await call(endpoints.user,{user:token.authed_user.id},token.access_token);const user=userResult.user
      if(!user||user.deleted||user.is_bot||user.id!==token.authed_user.id||email(user.profile?.email)!==email(current.email)||(user.team_id&&user.team_id!==token.team.id))throw new MemberConnectionError('slack_identity_mismatch','The Slack installing account must match your invited operator email.',403)
      await member(identity);if(!await authorizeInstallation(identity))throw new MemberConnectionError('operator_required','Operator installation authorization is no longer active.',403)
      await saveInstallation({teamId:token.team.id,teamName:clean(token.team.name),appId:clean(token.app_id),botUserId:token.bot_user_id,accessToken:token.access_token,scopes:granted,installedByMemberId:current.id,installedBySlackUserId:user.id})
      return update(current.id,{state:'connected',teamId:token.team.id,slackUserId:user.id,email:email(user.profile.email),connectedAt:new Date(now()).toISOString()})
    }
  }
}
