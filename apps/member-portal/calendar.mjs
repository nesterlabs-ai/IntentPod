import { createHash, randomBytes } from 'node:crypto'

export class MemberConnectionError extends Error {
  constructor(code,message,status=400) { super(message);this.name='MemberConnectionError';this.code=code;this.status=status }
}
export function connectionUrl(value,{allowHttp=false}={}) {
  let url
  try {url=new URL(value)} catch {throw new MemberConnectionError('invalid_url','The connection endpoint is invalid.')}
  if(url.username||url.password||url.hash||url.search||(!['https:'].includes(url.protocol)&&!(allowHttp&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) throw new MemberConnectionError('invalid_url','Connection endpoints require HTTPS without embedded credentials, queries or fragments.')
  return url
}
export async function connectionJson(url,init={},options={}) {
  let response
  try {response=await (options.fetchClient??fetch)(url,{...init,redirect:'error',signal:AbortSignal.timeout(options.timeoutMs??15000)})} catch {throw new MemberConnectionError('provider_unavailable','The connection provider is unavailable. Try again.',502)}
  const reader=response.body?.getReader();if(!reader)throw new MemberConnectionError('provider_response','The connection provider returned no response.',502)
  const budget=options.budget??{remaining:2*1024*1024};const chunks=[]
  try {while(true){const {done,value}=await reader.read();if(done)break;budget.remaining-=value.byteLength;if(budget.remaining<0)throw new MemberConnectionError('provider_response_limit','The provider response exceeded the allowed size.',502);chunks.push(Buffer.from(value))}}finally{await reader.cancel().catch(()=>{})}
  let value
  try {value=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new MemberConnectionError('provider_response','The connection provider returned invalid data.',502)}
  if(!response.ok) {
    const reason=typeof value?.error==='string'?value.error:value?.error?.status
    const code=['invalid_grant','invalid_token','UNAUTHENTICATED'].includes(reason)?'provider_reauthorization_required':reason==='admin_policy_enforced'?'provider_policy':'provider_rejected'
    throw new MemberConnectionError(code,'The connection provider refused the request.',response.status===401?401:502)
  }
  return value
}
const GOOGLE={authorization:'https://accounts.google.com/o/oauth2/v2/auth',token:'https://oauth2.googleapis.com/token',userinfo:'https://openidconnect.googleapis.com/v1/userinfo',events:'https://www.googleapis.com/calendar/v3/calendars/primary/events',revoke:'https://oauth2.googleapis.com/revoke'}
export const MEMBER_GOOGLE_SCOPES=['openid','email','https://www.googleapis.com/auth/calendar.events.readonly']
const clean=(value,max=300)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,max):''
const email=value=>typeof value==='string'&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)?value.toLowerCase():null
const fingerprint=env=>createHash('sha256').update(`${env.GOOGLE_OAUTH_CLIENT_ID}\n${env.GOOGLE_OAUTH_CLIENT_SECRET}`).digest('hex')
function expiration(token,now){const seconds=token.expires_in??3600;if(!Number.isFinite(Number(seconds))||Number(seconds)<1||Number(seconds)>86400)throw new MemberConnectionError('provider_response','The provider returned an invalid credential expiry.',502);return now()+Number(seconds)*1000}
export function memberMeetingUrl(value) {
  if(typeof value!=='string'||value.length>8192)return null
  let url
  try {url=new URL(value.replace(/&amp;/g,'&'))}catch{return null}
  if(url.protocol!=='https:'||url.username||url.password||url.port)return null
  const host=url.hostname.toLowerCase()
  let provider
  if(host==='meet.google.com'&&/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname))provider='google_meet'
  if((host==='zoom.us'||host.endsWith('.zoom.us'))&&/^\/(?:j|wc|my)\//.test(url.pathname))provider='zoom'
  if(['teams.microsoft.com','teams.live.com','teams.cloud.microsoft'].includes(host)&&/^\/(?:l\/meetup-join|meet)\//.test(url.pathname))provider='teams'
  return provider?{meetingUrl:url.href,meetingProvider:provider}:null
}
function eventView(event) {
  if(!event||typeof event.id!=='string'||event.id.length>1024)return null
  const start=clean(event.start?.dateTime||event.start?.date,100);const end=clean(event.end?.dateTime||event.end?.date,100)
  if(!Number.isFinite(Date.parse(start))||!Number.isFinite(Date.parse(end)))return null
  const candidates=[event.hangoutLink,...(Array.isArray(event.conferenceData?.entryPoints)?event.conferenceData.entryPoints.filter(row=>row.entryPointType==='video').map(row=>row.uri):[]),...(String(event.location||'').match(/https:\/\/[^\s<>"']+/g)||[]),...(String(event.description||'').match(/https:\/\/[^\s<>"']+/g)||[])]
  const meeting=candidates.map(memberMeetingUrl).find(Boolean)
  return {id:event.id,title:clean(event.summary)||'Untitled event',start,end,status:event.status==='cancelled'?'cancelled':'confirmed',...(meeting||{})}
}
export function createMemberCalendarFlow({store,loadOperatorConfig,authorizeSession,callbackUrl,fetchClient,now=()=>Date.now(),oauthEndpoints={},allowHttp=false,timeoutMs=15000}) {
  if(!store||typeof authorizeSession!=='function'||typeof loadOperatorConfig!=='function')throw new MemberConnectionError('invalid_configuration','Member calendar storage and authorization are required.')
  const callback=connectionUrl(callbackUrl,{allowHttp})
  if(callback.pathname!=='/api/member/calendar/callback')throw new MemberConnectionError('invalid_callback','The member calendar callback path is not configured correctly.')
  const endpoints={...GOOGLE,...oauthEndpoints};for(const value of Object.values(endpoints))connectionUrl(value,{allowHttp})
  const options={fetchClient,timeoutMs};const pending=new Map();const locks=new Map()
  const config=async()=>{const value=await loadOperatorConfig();return value?.env??value}
  const member=async input=>{if(!input?.memberId||!input?.sessionId)throw new MemberConnectionError('member_session_required','Sign in to connect your account.',401);const value=await authorizeSession(input);if(!value||value.id!==input.memberId||!email(value.email))throw new MemberConnectionError('member_session_required','Your member session is unavailable.',401);return value}
  const update=async(id,patch)=>{await store.updateMember(id,{google:patch});return {provider:'google',scope:'primary',...patch}}
  const exclusive=async(id,action)=>{const previous=locks.get(id);const next=(async()=>{if(previous)await previous.catch(()=>{});return action()})();locks.set(id,next);try{return await next}finally{if(locks.get(id)===next)locks.delete(id)}}
  const client=env=>{if(!env.GOOGLE_OAUTH_CLIENT_ID||!env.GOOGLE_OAUTH_CLIENT_SECRET)throw new MemberConnectionError('operator_setup_required','Your operator must configure the shared Google connection once.',503);return {client_id:env.GOOGLE_OAUTH_CLIENT_ID,client_secret:env.GOOGLE_OAUTH_CLIENT_SECRET}}
  const tokenRequest=async fields=>{const value=await connectionJson(endpoints.token,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)},options);if(typeof value.access_token!=='string'||!value.access_token)throw new MemberConnectionError('provider_response','Google returned no usable credential.',502);return value}
  const bearer=credential=>({Authorization:`Bearer ${credential.accessToken}`})
  async function access(input) {
    await member(input)
    return exclusive(input.memberId,async()=>{
      const env=await config();const credential=await store.getCredential(input.memberId,'google')
      if(!credential||credential.clientId!==env.GOOGLE_OAUTH_CLIENT_ID)throw new MemberConnectionError('calendar_not_connected','Connect your Google Calendar first.',409)
      if(credential.expiresAt>now()+60000)return credential
      try {
        const token=await tokenRequest({...client(env),grant_type:'refresh_token',refresh_token:credential.refreshToken})
        const rotated={...credential,accessToken:token.access_token,refreshToken:typeof token.refresh_token==='string'&&token.refresh_token?token.refresh_token:credential.refreshToken,expiresAt:expiration(token,now)}
        await member(input);await store.setCredential(input.memberId,'google',rotated);return rotated
      } catch(cause) {
        if(['provider_reauthorization_required','provider_policy'].includes(cause.code)){await update(input.memberId,{state:cause.code==='provider_policy'?'awaiting_provider_approval':'needs_reconnect',reason:cause.code==='provider_policy'?'provider_policy':'authorization_expired'});await store.deleteCredential(input.memberId,'google')}
        throw cause
      }
    })
  }
  const eventsUrl=()=>new URL(endpoints.events)
  return {
    async status(input) {const current=await member(input);const credential=await store.getCredential(input.memberId,'google');return {provider:'google',scope:'primary',...(current.google||{state:'not_connected'}),...(credential?{email:credential.email}:{})}},
    async start(input) {
      const current=await member(input);const env=await config();client(env)
      for(const [key,value] of pending)if(value.expiresAt<=now())pending.delete(key)
      if(pending.size>=1000)throw new MemberConnectionError('too_many_connections','Too many pending account connections. Try again shortly.',429)
      for(const [key,value] of pending)if(value.memberId===current.id&&value.sessionId===input.sessionId)pending.delete(key)
      const state=randomBytes(32).toString('base64url');const verifier=randomBytes(48).toString('base64url');const expiresAt=now()+600000
      pending.set(state,{memberId:current.id,sessionId:input.sessionId,verifier,expiresAt,fingerprint:fingerprint(env)})
      const url=new URL(endpoints.authorization)
      for(const [key,value] of Object.entries({client_id:env.GOOGLE_OAUTH_CLIENT_ID,redirect_uri:callback.href,response_type:'code',scope:MEMBER_GOOGLE_SCOPES.join(' '),state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',access_type:'offline',prompt:'consent select_account',login_hint:current.email}))url.searchParams.set(key,value)
      return {state:'authorization_required',authorizationUrl:url.href,redirectUri:callback.href,expiresAt:new Date(expiresAt).toISOString()}
    },
    async callback(input={}) {
      const flow=typeof input.state==='string'?pending.get(input.state):undefined
      if(!flow||flow.expiresAt<=now()) {if(flow)pending.delete(input.state);throw new MemberConnectionError('invalid_oauth_state','This account connection expired or was already used. Start again.')}
      if(input.sessionId!==flow.sessionId)throw new MemberConnectionError('oauth_session_mismatch','Return to the same signed-in browser to connect your account.',403)
      const current=await member({memberId:flow.memberId,sessionId:flow.sessionId});pending.delete(input.state)
      if(input.error)return update(current.id,{state:'awaiting_provider_approval',reason:input.error==='admin_policy_enforced'?'provider_policy':input.error==='access_denied'?'consent_declined':'provider_authorization_blocked'})
      if(typeof input.code!=='string'||!input.code||input.code.length>4096)throw new MemberConnectionError('missing_oauth_code','Google returned no authorization code.')
      const env=await config();if(fingerprint(env)!==flow.fingerprint)throw new MemberConnectionError('configuration_changed','The shared Google connection changed. Start again.')
      return exclusive(current.id,async()=>{
        const token=await tokenRequest({...client(env),grant_type:'authorization_code',code:input.code,redirect_uri:callback.href,code_verifier:flow.verifier})
        const profile=await connectionJson(endpoints.userinfo,{headers:{Authorization:`Bearer ${token.access_token}`}},options)
        const verified=email(profile.email)
        if(!verified||(profile.email_verified!==true&&profile.verified_email!==true)||verified!==email(current.email))throw new MemberConnectionError('account_mismatch','Choose the Google account matching your invited email address.',403)
        if(typeof token.scope==='string'&&!token.scope.split(/\s+/).includes(MEMBER_GOOGLE_SCOPES[2]))throw new MemberConnectionError('calendar_scope_missing','Google Calendar event permission was not granted.')
        const existing=await store.getCredential(current.id,'google');const refreshToken=typeof token.refresh_token==='string'&&token.refresh_token?token.refresh_token:existing?.email===verified&&existing?.clientId===env.GOOGLE_OAUTH_CLIENT_ID?existing.refreshToken:null
        if(!refreshToken)throw new MemberConnectionError('offline_access_missing','Google did not grant offline access. Reconnect and approve the requested permissions.')
        const credential={accessToken:token.access_token,refreshToken,expiresAt:expiration(token,now),clientId:env.GOOGLE_OAUTH_CLIENT_ID,email:verified,scope:MEMBER_GOOGLE_SCOPES}
        const check=eventsUrl();check.searchParams.set('maxResults','1');check.searchParams.set('timeMin',new Date(now()).toISOString());check.searchParams.set('timeMax',new Date(now()+86400000).toISOString());check.searchParams.set('fields','items(id)')
        const proof=await connectionJson(check,{headers:bearer(credential)},options);if(!Array.isArray(proof.items))throw new MemberConnectionError('calendar_access_missing','Google did not confirm access to your primary calendar.',502)
        const active=await member({memberId:current.id,sessionId:flow.sessionId});if(email(active.email)!==verified)throw new MemberConnectionError('account_mismatch','Your invited account changed. Start the calendar connection again.',403)
        await store.setCredential(current.id,'google',credential)
        return update(current.id,{state:'connected',email:verified,connectedAt:new Date(now()).toISOString()})
      }).catch(async cause=>{if(cause.code==='provider_policy')return update(current.id,{state:'awaiting_provider_approval',reason:'provider_policy'});throw cause})
    },
    async listEvents(input) {
      const credential=await access(input);const start=input.timeMin?Date.parse(input.timeMin):now();const end=input.timeMax?Date.parse(input.timeMax):start+14*86400000
      if(!Number.isFinite(start)||!Number.isFinite(end)||start<now()-300000||end<=start||end-start>31*86400000||end>now()+93*86400000)throw new MemberConnectionError('invalid_time_range','Choose an upcoming calendar range of at most 31 days.')
      const url=eventsUrl();for(const [key,value]of Object.entries({timeMin:new Date(start).toISOString(),timeMax:new Date(end).toISOString(),singleEvents:'true',orderBy:'startTime',maxResults:'100',showDeleted:'false',fields:'items(id,summary,start,end,status,hangoutLink,conferenceData(entryPoints(entryPointType,uri)),location,description),nextPageToken'}))url.searchParams.set(key,value)
      const events=[];const seen=new Set();const budget={remaining:2*1024*1024};let hasMore=false
      for(let page=0;page<5;page++) {
        const result=await connectionJson(url,{headers:bearer(credential)},{...options,budget});if(!Array.isArray(result.items))throw new MemberConnectionError('provider_response','Google returned an invalid event list.',502)
        for(const raw of result.items){const event=eventView(raw);if(event&&event.status!=='cancelled'&&Date.parse(event.end)>start&&Date.parse(event.start)<end)events.push(event)}
        if(events.length>500)throw new MemberConnectionError('provider_response_limit','Too many calendar events. Select a shorter date range.',502)
        if(!result.nextPageToken)break
        if(typeof result.nextPageToken!=='string'||result.nextPageToken.length>4096||seen.has(result.nextPageToken))throw new MemberConnectionError('provider_response','Google calendar pagination did not converge.',502)
        seen.add(result.nextPageToken);url.searchParams.set('pageToken',result.nextPageToken);hasMore=page===4
      }
      await member(input);return {events,timeMin:new Date(start).toISOString(),timeMax:new Date(end).toISOString(),hasMore}
    },
    async getEvent(input) {
      const credential=await access(input)
      if(typeof input.eventId!=='string'||!input.eventId||input.eventId.length>1024||!/^[-a-zA-Z0-9_]+$/.test(input.eventId))throw new MemberConnectionError('invalid_event','Choose an actual event from your calendar.')
      const url=eventsUrl();url.pathname+='/'+encodeURIComponent(input.eventId)
      const event=eventView(await connectionJson(url,{headers:bearer(credential)},options))
      if(!event||event.id!==input.eventId||event.status==='cancelled'||Date.parse(event.end)<=now()||Date.parse(event.start)>now()+93*86400000||!event.meetingUrl)throw new MemberConnectionError('event_unavailable','This event is unavailable for meeting attendance.',409)
      await member(input);return event
    },
    async disconnect(input) {
      await member(input)
      for(const [key,value]of pending)if(value.memberId===input.memberId)pending.delete(key)
      return exclusive(input.memberId,async()=>{
        const credential=await store.getCredential(input.memberId,'google');let revocation='not_requested'
        if(input.revoke===true&&credential){try{const response=await (fetchClient??fetch)(endpoints.revoke,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:credential.refreshToken||credential.accessToken}),redirect:'error',signal:AbortSignal.timeout(timeoutMs)});revocation=response.ok?'revoked':'provider_unavailable';await response.body?.cancel()}catch{revocation='provider_unavailable'}}
        await store.deleteCredential(input.memberId,'google');return {...await update(input.memberId,{state:'not_connected',disconnectedAt:new Date(now()).toISOString()}),revocation}
      })
    }
  }
}

export function createMemberGoogleLoginFlow({loadOperatorConfig,callbackUrl,fetchClient,now=()=>Date.now(),oauthEndpoints={},allowHttp=false,timeoutMs=15000}) {
  if(typeof loadOperatorConfig!=='function')throw new MemberConnectionError('invalid_configuration','The shared Google connection configuration is required.')
  const callback=connectionUrl(callbackUrl,{allowHttp})
  if(callback.pathname!=='/api/member/auth/google/callback')throw new MemberConnectionError('invalid_callback','The Google member sign-in callback is not configured correctly.')
  const endpoints={authorization:GOOGLE.authorization,token:GOOGLE.token,userinfo:GOOGLE.userinfo,...oauthEndpoints}
  for(const value of Object.values(endpoints))connectionUrl(value,{allowHttp})
  const options={fetchClient,timeoutMs};const pending=new Map()
  const config=async()=>{const value=await loadOperatorConfig();const env=value?.env??value;if(!env.GOOGLE_OAUTH_CLIENT_ID||!env.GOOGLE_OAUTH_CLIENT_SECRET)throw new MemberConnectionError('operator_setup_required','Your operator must configure the shared Google sign-in app once.',503);return env}
  const browser=input=>{if(typeof input?.browserId!=='string'||input.browserId.length<16||input.browserId.length>256)throw new MemberConnectionError('browser_session_required','Open sign-in in the same browser to continue.',401)}
  return {
    async start(input) {
      browser(input);const env=await config()
      for(const [key,value]of pending)if(value.expiresAt<=now()||value.browserId===input.browserId)pending.delete(key)
      if(pending.size>=1000)throw new MemberConnectionError('too_many_connections','Too many pending sign-ins. Try again shortly.',429)
      const state=randomBytes(32).toString('base64url');const verifier=randomBytes(48).toString('base64url');const expiresAt=now()+600000
      pending.set(state,{browserId:input.browserId,verifier,expiresAt,fingerprint:fingerprint(env)})
      const url=new URL(endpoints.authorization)
      for(const [key,value]of Object.entries({client_id:env.GOOGLE_OAUTH_CLIENT_ID,redirect_uri:callback.href,response_type:'code',scope:'openid email',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',prompt:'select_account'}))url.searchParams.set(key,value)
      return {authorizationUrl:url.href,redirectUri:callback.href,expiresAt:new Date(expiresAt).toISOString()}
    },
    async callback(input={}) {
      browser(input);const flow=typeof input.state==='string'?pending.get(input.state):undefined
      if(!flow||flow.expiresAt<=now()){if(flow)pending.delete(input.state);throw new MemberConnectionError('invalid_oauth_state','This sign-in expired or was already used. Start again.')}
      if(input.browserId!==flow.browserId)throw new MemberConnectionError('oauth_browser_mismatch','Return to the browser where you started sign-in.',403)
      pending.delete(input.state)
      if(input.error)throw new MemberConnectionError(input.error==='admin_policy_enforced'?'provider_policy':'login_declined',input.error==='admin_policy_enforced'?'Google Workspace policy blocked sign-in. Contact your operator.':'Google sign-in was not approved.',403)
      if(typeof input.code!=='string'||!input.code||input.code.length>4096)throw new MemberConnectionError('missing_oauth_code','Google returned no sign-in authorization code.')
      const env=await config();if(flow.fingerprint!==fingerprint(env))throw new MemberConnectionError('configuration_changed','The shared Google app changed. Start sign-in again.')
      const token=await connectionJson(endpoints.token,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:env.GOOGLE_OAUTH_CLIENT_ID,client_secret:env.GOOGLE_OAUTH_CLIENT_SECRET,grant_type:'authorization_code',code:input.code,redirect_uri:callback.href,code_verifier:flow.verifier})},options)
      if(typeof token.access_token!=='string'||!token.access_token)throw new MemberConnectionError('provider_response','Google returned no usable sign-in credential.',502)
      const profile=await connectionJson(endpoints.userinfo,{headers:{Authorization:`Bearer ${token.access_token}`}},options);const verified=email(profile.email)
      if(!verified||(profile.email_verified!==true&&profile.verified_email!==true))throw new MemberConnectionError('unverified_email','Google did not verify your sign-in email address.',403)
      return {email:verified}
    }
  }
}
