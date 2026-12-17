import {createFirstUse,firstUseFingerprint} from './first-use.mjs'
import { capabilitiesFor } from '../../tools/shared/capabilities.mjs'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { access, readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createMemberStore, digest, MemberError, normalizeEmail, text } from './store.mjs'
import { createMemberClients, validateMeetingUrl } from './clients.mjs'
import { equalSecret, json, oauthCallbackPage, oauthCallbackScript, parseCookie, readJson, redactPublic, securityHeaders, validatePublicRequest } from './http.mjs'
import { serveBrandAsset } from '../../tools/brand/assets.mjs'

const normalizeConfig=value=>value?.env??value
const providerState=value=>value?.state??value?.status
export async function startMemberServer(options={}){
  const env=options.env??process.env;const host=options.host??env.MEMBER_PORTAL_HOST??'127.0.0.1';const port=options.port??Number(env.MEMBER_PORTAL_PORT??3510)
  if(!['127.0.0.1','localhost','::1','0.0.0.0','::'].includes(host)||!Number.isInteger(port)||port<0||port>65535)throw new MemberError('invalid_listener','Member portal listener configuration is invalid.',500)
  const internalToken=env.MEMBER_PORTAL_INTERNAL_TOKEN
  if(typeof internalToken!=='string'||internalToken.length<32)throw new MemberError('operator_identity_required','Member portal internal identity is not configured.',500)
  let origin;const publicValue=env.MEMBER_PORTAL_PUBLIC_URL??env.PUBLIC_BASE_URL
  if(publicValue){let url;try{url=new URL(publicValue)}catch{throw new MemberError('invalid_public_origin','Configure the member portal public address.',500)}const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);if(url.username||url.password||url.search||url.hash||!['/','/members','/members/'].includes(url.pathname)||url.protocol!=='https:'&&!(loopback&&url.protocol==='http:'))throw new MemberError('invalid_public_origin','Member portal requires a canonical HTTPS address; HTTP is limited to loopback.',500);origin=url.origin}
  else if(!['127.0.0.1','localhost','::1'].includes(host))throw new MemberError('public_origin_required','Configure the canonical public address before exposing member access.',500)
  const sourceRoot=resolve(options.sourceRoot??join(import.meta.dirname,'../..'));const stateDirectory=resolve(env.MEMBER_PORTAL_STATE_DIRECTORY??join(sourceRoot,'.nesterai','members'))
  const store=options.store??createMemberStore({directory:stateDirectory,encryptionKey:env.MEMBER_PORTAL_ENCRYPTION_KEY,now:options.now})
  await store.initialize()
  const loadConfig=options.loadOperatorConfig??(async()=>{
    if(!env.NESTERAI_FIRST_USE_CONFIG_FILE)return env
    const {revision}=JSON.parse(await readFile(env.NESTERAI_FIRST_USE_CONFIG_FILE,'utf8'))
    if(!/^[a-f0-9]{64}$/.test(revision??''))throw new MemberError('invalid_runtime_configuration','Apply Pod service settings before using the member portal.',503)
    return {...env,NESTERAI_FIRST_USE_REVISION:revision}
  })
  const clients=options.clients??createMemberClients({loadConfig,loadProjects:options.loadProjects,fetchClient:options.fetchClient})
  let cookieName;let loginCookieName;let calendar;let slack;let login;let closing=false
  const authorizeSession=async({memberId,sessionId})=>{const session=await store.getSessionById(sessionId);if(!session||session.memberId!==memberId)throw new MemberError('member_session_required','Your member session expired or was revoked.',401);return session.member}
  const calendarFlow=async()=>{if(!calendar){const factory=options.calendarFactory??(await import('./calendar.mjs')).createMemberCalendarFlow;calendar=factory({store,loadOperatorConfig:loadConfig,authorizeSession,callbackUrl:`${origin}/api/member/calendar/callback`,allowHttp:new URL(origin).protocol==='http:',...(options.calendarOptions??{})})}return calendar}
  const slackFlow=async()=>{if(!slack){const factory=options.slackFactory??(await import('./slack.mjs')).createMemberSlackFlow;slack=factory({store,loadOperatorConfig:loadConfig,authorizeSession,authorizeInstallation:async input=>!!await authorizeSession(input)&&await store.hasCapability(input.memberId,'slack_install'),saveInstallation:async value=>store.setInstallationCredential('slack',value),callbackUrl:`${origin}/api/member/slack/callback`,allowHttp:new URL(origin).protocol==='http:',...(options.slackOptions??{})})}return slack}
  const loginFlow=async()=>{if(!login){const factory=options.loginFactory??(await import('./calendar.mjs')).createMemberGoogleLoginFlow;login=factory({loadOperatorConfig:loadConfig,callbackUrl:`${origin}/api/member/auth/google/callback`,allowHttp:new URL(origin).protocol==='http:',...(options.loginOptions??{})})}return login}
  const memberCookie=result=>`${cookieName}=${result.sessionToken}; HttpOnly; SameSite=Lax; Path=/api/member; Max-Age=${Math.max(0,Math.floor((Date.parse(result.session.expiresAt)-(options.now?.()??Date.now()))/1000))}${new URL(origin).protocol==='https:'?'; Secure':''}`
  const browserCookie=(value,maxAge)=>`${loginCookieName}=${value}; HttpOnly; SameSite=Lax; Path=/api/member/auth; Max-Age=${maxAge}${new URL(origin).protocol==='https:'?'; Secure':''}`
  const publicMember=member=>({id:member.id,email:member.email})
  const requestView=request=>({...request,handoffUrl:`${origin}/members?request=${encodeURIComponent(request.id)}`})
  const configurationAddress=async()=>{
    try{const value=JSON.parse(await readFile(env.NESTERAI_CONSOLE_CONFIG_FILE??'/etc/nesterai/console.json','utf8')),url=new URL(value.origin);if(url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash)return url.origin+'/?view=settings'}catch{}
    return undefined
  }
  const stateFor=async session=>{
    const member=await authorizeSession({memberId:session.memberId,sessionId:session.id});let projects=[];let access={status:'connected',message:'Project access was checked against current workspace membership.'}
    try{projects=await clients.allowedProjects(member)}catch{access={status:'unavailable',message:'Live project membership is unavailable. Project data and actions remain blocked; account connection requests are still available.'}}
    const config=normalizeConfig(await loadConfig());const input={memberId:member.id,sessionId:session.id}
    let google,slackStatus
    try{google=await(await calendarFlow()).status(input)}catch{google={state:'not_connected',message:'Google Calendar is awaiting operator setup.'}}
    try{slackStatus=await(await slackFlow()).status(input)}catch{slackStatus={state:'not_connected',message:'Slack is awaiting operator setup.'}}
    const enabled=capabilitiesFor(config),legacy=config.NESTERAI_CAPABILITIES===undefined
    const canMeet=(legacy||enabled.includes('meetings'))&&config.MEMBER_MEETING_CAPTURE_ENABLED!=='false'&&!!config.ATTENDEE_BASE_URL&&!!config.ATTENDEE_API_KEY&&!!config.MEETING_INGEST_INTERNAL_URL
    const customerProjects=clients.customerProjects?new Set(await clients.customerProjects(member,projects)):new Set(projects.filter(project=>project.teamPolicy?.customerActorIds?.includes(`member:${member.email}`)).map(project=>project.id))
    const result={configurationUrl:await configurationAddress(),member:publicMember(member),projects:projects.map(project=>({id:project.id,name:project.name,kind:project.kind??'project',...(!customerProjects.has(project.id)&&project.kind!=='space'?{baseBranch:project.repository?.baseBranch,updateProvider:project.communication?.provider}:{}),...(project.board?{board:{provider:project.board.provider,workspaceId:project.board.workspaceId,projectId:project.board.projectId}}:{}),capabilities:{read:true,development:project.kind!=='space'&&enabled.includes('development'),knowledge:enabled.includes('knowledge'),source:enabled.includes('knowledge')&&(project.kind!=='space'||project.members.some(item=>item.email===member.email&&item.role!=='reader')),transcript:(legacy||enabled.includes('meetings'))&&!customerProjects.has(project.id)&&(project.kind!=='space'||project.members.some(item=>item.email===member.email&&item.role!=='reader')),meeting:canMeet&&!customerProjects.has(project.id)&&(project.kind!=='space'||project.members.some(item=>item.email===member.email&&item.role!=='reader'))}})),access,connections:{google,slack:slackStatus},requests:(await store.listRequests(member.id)).map(requestView),messages:await store.listMessages(projects.filter(project=>!customerProjects.has(project.id)).map(project=>project.id)),capabilities:{enabled,requestConnections:true,googleConfigured:!!config.GOOGLE_OAUTH_CLIENT_ID&&!!config.GOOGLE_OAUTH_CLIENT_SECRET,slackConfigured:!!config.SLACK_CLIENT_ID||!!config.SLACK_BOT_TOKEN,slackInstall:await store.hasCapability(member.id,'slack_install')}}
    if(config.CALENDAR_ID&&config.CALENDAR_ACCOUNT_DEDICATED==='true'&&config.CALENDAR_SCHEDULING==='true')try{result.meetingInvitationEmail=normalizeEmail(config.CALENDAR_ACCOUNT_EMAIL)}catch{}
    await authorizeSession(input);return redactPublic(result,config)
  }
  const server=createServer(async(request,response)=>{
    securityHeaders(response)
    try{
      const url=new URL(request.url??'/','http://member.invalid');const path=url.pathname
      if(request.method==='GET'&&path==='/health'){await store.listInvitations();json(response,200,{status:'ok'});return}
      if(path.startsWith('/api/operator/')){
        if(request.headers.origin||!equalSecret(request.headers.authorization,`Bearer ${internalToken}`))throw new MemberError('operator_required','Operator service identity is required.',401)
        let actualHost;try{actualHost=new URL(`http://${request.headers.host??''}`).host.toLowerCase()}catch{}
        const actualPort=server.address()?.port;const allowedHosts=new Set([new URL(origin).host,`member-portal:${env.MEMBER_PORTAL_PORT??actualPort}`,`127.0.0.1:${actualPort}`,`localhost:${actualPort}`,`[::1]:${actualPort}`])
        if(/^[0-9]{1,5}$/.test(env.MEMBER_PORTAL_BROWSER_PORT??'')&&Number(env.MEMBER_PORTAL_BROWSER_PORT)>0&&Number(env.MEMBER_PORTAL_BROWSER_PORT)<=65535)for(const host of ['127.0.0.1','localhost','[::1]'])allowedHosts.add(`${host}:${env.MEMBER_PORTAL_BROWSER_PORT}`)
        if(!allowedHosts.has(actualHost))throw new MemberError('untrusted_host','Unrecognized operator service host.',403)
        if(request.method==='GET'&&path==='/api/operator/first-use'){
          const current=normalizeConfig(await loadConfig()),runs=[],owners=new Set()
          for(const record of await store.listFirstUse()){
            if(owners.has(record.memberId))continue;owners.add(record.memberId);const member=await store.getMember(record.memberId);if(!member)continue
            const flow=createFirstUse({store,clients,authorize:async()=>{if(!await store.getMember(member.id))throw new MemberError('member_access_expired','Member access expired.',401)},capabilities:capabilitiesFor(current),configurationFingerprint:firstUseFingerprint(current)})
            for(const row of await flow.list(member))if(!runs.some(item=>item.id===row.id))runs.push({id:row.id,kind:row.kind,projectId:row.projectId,status:row.status,checkedAt:row.checkedAt})
          }
          json(response,200,{runs});return
        }
        if(request.method==='GET'&&path==='/api/operator/state'){let projects=[];try{projects=(await clients.projects()).map(project=>({id:project.id,name:project.name}))}catch{};const installation=await store.getInstallationCredential('slack');const current=normalizeConfig(await loadConfig());json(response,200,{invitations:await store.listInvitations(),requests:await store.listRequests(),projects,slackInstallation:{status:installation?(installation.accessToken===current.SLACK_BOT_TOKEN?'applied':'staged'):'not_configured',...(installation?{teamId:installation.teamId,teamName:installation.teamName}:{}),credentialsExposed:false}});return}
        if(request.method==='GET'&&path==='/api/operator/invitations'){json(response,200,{invitations:await store.listInvitations()});return}
        if(request.method==='GET'&&path==='/api/operator/requests'){json(response,200,{requests:await store.listRequests()});return}
        if(request.method==='GET'&&path==='/api/operator/slack/installation'){const installation=await store.getInstallationCredential('slack');json(response,200,{configured:!!installation,...(installation?{installation}:{})});return}
        if(request.method!=='POST')throw new MemberError('not_found','Operator endpoint not found.',404)
        const body=await readJson(request)
        if(path==='/api/operator/telegram-identity'){
          const member=typeof body.memberId==='string'?await store.getMember(body.memberId):undefined
          if(!member)throw new MemberError('member_access_expired','The member invitation is unavailable.',403)
          const projects=await clients.allowedProjects(member)
          if(!await store.getMember(member.id))throw new MemberError('member_access_expired','Member access changed during verification.',403)
          json(response,200,{member:{id:member.id,email:member.email,projectIds:projects.filter(project=>project.kind!=='space').map(project=>project.id)}});return
        }
        if(path==='/api/operator/invitations'){
          const projects=await clients.projects();if(!Array.isArray(body.projectIds)||body.projectIds.some(id=>!projects.some(project=>project.id===id)))throw new MemberError('invalid_projects','Invitation access must refer to configured projects or knowledge bases.')
          const hours=body.expiresInHours??168;if(body.expiresAt===undefined&&(!Number.isFinite(hours)||hours<1||hours>720))throw new MemberError('invalid_expiry','Choose an invitation lifetime from 1 to 720 hours.')
          const result=await store.createInvitation({email:body.email,projectIds:body.projectIds,expiresAt:body.expiresAt??new Date((options.now?.()??Date.now())+hours*60*60*1000).toISOString(),createdBy:'installation_operator'})
          json(response,201,{invitation:result.invitation,inviteUrl:`${origin}/members#invite=${result.token}`});return
        }
        const revoke=/^\/api\/operator\/invitations\/([^/]+)\/revoke$/.exec(path)
        if(revoke){json(response,200,{invitation:await store.revokeInvitation(decodeURIComponent(revoke[1]))});return}
        const progress=/^\/api\/operator\/requests\/([^/]+)\/(?:status|approve)$/.exec(path)
        if(progress){const id=decodeURIComponent(progress[1]);const current=(await store.listRequests()).find(item=>item.id===id);if(!current)throw new MemberError('request_not_found','Connection request does not exist.',404);let proof=false
          if((body.status==='approved'||path.endsWith('/approve'))&&!normalizeConfig(await loadConfig()).SLACK_TEAM_ID)throw new MemberError('slack_workspace_required','Configure the intended Slack workspace before permitting an installation attempt.',409)
          if(body.status==='resolved'){const active=await store.getActiveSessionForMember(current.memberId);if(active){const input={memberId:current.memberId,sessionId:active.id};try{if(current.provider==='google'){await(await calendarFlow()).listEvents(input);const member=await store.getMember(current.memberId);proof=member?.google?.state==='connected'&&member.google.email===member.email}else{const verified=await(await slackFlow()).start({...input,mode:'member'});proof=providerState(verified)==='connected'}await authorizeSession(input)}catch{proof=false}}}
          json(response,200,{request:await store.setRequestStatus(id,path.endsWith('/approve')?'approved':body.status,{capability:body.capability??(path.endsWith('/approve')?'slack_install':undefined),proof})});return}
        if(path==='/api/operator/delivery/messages'){json(response,200,await store.putMessage(body));return}
        throw new MemberError('not_found','Operator endpoint not found.',404)
      }
      validatePublicRequest(request,origin)
      if(request.method==='GET'&&path==='/api/member/auth/providers'){const config=normalizeConfig(await loadConfig());json(response,200,{google:!!config.GOOGLE_OAUTH_CLIENT_ID&&!!config.GOOGLE_OAUTH_CLIENT_SECRET});return}
      if(request.method==='POST'&&path==='/api/member/auth/google/start'){validatePublicRequest(request,origin,{mutation:true});await readJson(request);const browserId=randomBytes(32).toString('base64url');const result=await(await loginFlow()).start({browserId});response.setHeader('set-cookie',browserCookie(browserId,600));json(response,200,result);return}
      if(request.method==='GET'&&path==='/api/member/auth/google/callback'){
        try{
        const browserId=parseCookie(request,loginCookieName);if(typeof browserId!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(browserId))throw new MemberError('login_browser_required','Restart Google sign-in from this browser.',401)
        const result=await(await loginFlow()).callback({browserId,state:url.searchParams.get('state')??undefined,code:url.searchParams.get('code')??undefined,error:url.searchParams.get('error')??undefined})
        const member=await store.findMemberByEmail(result.email);if(!member)throw new MemberError('member_not_invited','This Google account has no active accepted invitation.',403)
        const issued=await store.createSessionForMember(member.id);response.setHeader('set-cookie',[memberCookie(issued),browserCookie('',0)]);response.writeHead(303,{location:'/members','cache-control':'no-store'});response.end();return
        }catch(error){
          if(!['provider_policy','login_declined','member_not_invited'].includes(error.code))throw error
          response.setHeader('set-cookie',browserCookie('',0));response.writeHead(303,{location:`/members?login_error=${encodeURIComponent(error.code)}`,'cache-control':'no-store'});response.end();return
        }
      }
      if(request.method==='GET'&&path==='/api/member/oauth/callback.js'){response.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store'});response.end(oauthCallbackScript);return}
      if(request.method==='GET'&&/^\/api\/member\/(?:google|calendar|slack)\/callback$/.test(path)){
        const callbackSession=await store.getSession(parseCookie(request,cookieName))
        if(callbackSession){const flow=path.includes('/slack/')?await slackFlow():await calendarFlow();await flow.callback({code:url.searchParams.get('code')??undefined,state:url.searchParams.get('state')??undefined,error:url.searchParams.get('error')??undefined,sessionId:callbackSession.id});response.writeHead(303,{location:'/members?connection=completed','cache-control':'no-store'});response.end();return}
        response.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});response.end(oauthCallbackPage);return
      }
      const rawToken=parseCookie(request,cookieName);let session=rawToken?await store.getSession(rawToken):undefined
      if(path==='/api/member/session'&&request.method==='POST'){
        validatePublicRequest(request,origin,{mutation:true});const body=await readJson(request);const result=await store.exchangeInvitation(body.inviteToken??body.token)
        response.setHeader('set-cookie',memberCookie(result))
        json(response,200,{csrfToken:result.session.csrfToken,expiresAt:result.session.expiresAt,member:publicMember(result.member)});return
      }
      if(path.startsWith('/api/member/')){
        if(!session)throw new MemberError('member_session_required','Open your personal invitation to access this portal.',401)
        if(request.method!=='GET')validatePublicRequest(request,origin,{mutation:true,csrfToken:session.csrfToken})
        const member=session.member;const identity={memberId:member.id,sessionId:session.id}
        if(request.method==='GET'){
          if(path==='/api/member/first-use'){const current=normalizeConfig(await loadConfig()),projectId=url.searchParams.get('projectId');if(projectId)await clients.requireProject(member,projectId);const flow=createFirstUse({store,clients,authorize:()=>authorizeSession(identity),capabilities:capabilitiesFor(current),configurationFingerprint:firstUseFingerprint(current)}),runs=await flow.list(member),meetings=projectId?(await store.listMeetingOperations(member.id,projectId)).map(row=>({meetingId:row.result?.meetingId,createdAt:row.createdAt,state:row.state})):[];await authorizeSession(identity);json(response,200,{runs,meetings});return}
          if(path==='/api/member/session'){json(response,200,{csrfToken:session.csrfToken,expiresAt:session.expiresAt,member:publicMember(member)});return}
          if(path==='/api/member/state'){json(response,200,await stateFor(session));return}
          const lessons=/^\/api\/member\/projects\/([^/]+)\/lessons$/.exec(path)
          if(lessons){
            const config=normalizeConfig(await loadConfig())
            if(config.NESTERAI_CAPABILITIES!==undefined&&!capabilitiesFor(config).includes('development'))throw new MemberError('capability_disabled','Enable development in setup before reviewing company lessons.',403)
            const project=await clients.requireProject(member,decodeURIComponent(lessons[1]))
            const result=await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/lessons?actorId=${encodeURIComponent(`member:${member.email}`)}`,undefined,{authorize:()=>authorizeSession(identity)})
            await clients.requireProject(member,project.id);await authorizeSession(identity)
            json(response,200,result);return
          }
          const sourceContext=/^\/api\/member\/projects\/([^/]+)\/sources\/([a-f0-9]{64})$/.exec(path)
          if(sourceContext){
            const project=await clients.requireProject(member,decodeURIComponent(sourceContext[1])),query=new URLSearchParams({actorId:`member:${member.email}`})
            for(const key of ['offset','length','version'])if(url.searchParams.has(key))query.set(key,url.searchParams.get(key))
            const result=await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/sources/${sourceContext[2]}?${query}`,undefined,{authorize:()=>authorizeSession(identity)})
            await clients.requireProject(member,project.id);await authorizeSession(identity)
            json(response,200,result);return
          }
          const features=/^\/api\/member\/projects\/([^/]+)\/features$/.exec(path)
          if(features){const result=await clients.features(member,decodeURIComponent(features[1]));await authorizeSession(identity);json(response,200,redactPublic(result,normalizeConfig(await loadConfig())));return}
          const runChanges=/^\/api\/member\/features\/([^/]+)\/runs\/([^/]+)\/changes$/.exec(path)
          if(runChanges){const project=await clients.requireProject(member,url.searchParams.get('projectId')),feature=await clients.coordinator(`/v1/features/${encodeURIComponent(decodeURIComponent(runChanges[1]))}`);if(feature.projectId!==project.id)throw new MemberError('project_access_denied','This task belongs to another project.',403);const result=await clients.coordinator(`/v1/features/${encodeURIComponent(feature.id)}/runs/${encodeURIComponent(decodeURIComponent(runChanges[2]))}/changes?actorId=${encodeURIComponent(`member:${member.email}`)}`,undefined,{authorize:()=>authorizeSession(identity)});await clients.requireProject(member,project.id);await authorizeSession(identity);json(response,200,redactPublic(result,normalizeConfig(await loadConfig())));return}
          const history=/^\/api\/member\/features\/([^/]+)\/history$/.exec(path)
          if(history){
            const config=normalizeConfig(await loadConfig())
            if(config.NESTERAI_CAPABILITIES!==undefined&&!capabilitiesFor(config).includes('knowledge'))throw new MemberError('capability_disabled','Enable this capability in setup before using it.',403)
            const project=await clients.requireProject(member,url.searchParams.get('projectId')),id=decodeURIComponent(history[1]),feature=await clients.coordinator(`/v1/features/${encodeURIComponent(id)}`)
            if(feature.projectId!==project.id)throw new MemberError('project_access_denied','This task belongs to another project.',403)
            const result=await clients.coordinator(`/v1/features/${encodeURIComponent(id)}/history?actorId=${encodeURIComponent(`member:${member.email}`)}`,undefined,{authorize:()=>authorizeSession(identity)})
            await clients.requireProject(member,project.id);await authorizeSession(identity)
            json(response,200,result);return
          }
          const gateView=/^\/api\/member\/features\/([^/]+)\/gates$/.exec(path)
          if(gateView){await clients.requireProject(member,url.searchParams.get('projectId'));const id=decodeURIComponent(gateView[1]),feature=await clients.coordinator(`/v1/features/${encodeURIComponent(id)}`);if(feature.projectId!==url.searchParams.get('projectId'))throw new MemberError('project_access_denied','This feature is outside the selected project.',403);const result=await clients.coordinator(`/v1/features/${encodeURIComponent(id)}/gates?actorId=${encodeURIComponent(`member:${member.email}`)}`);await authorizeSession(identity);json(response,200,result);return}
          if(['/api/member/google/status','/api/member/calendar/status'].includes(path)){json(response,200,await(await calendarFlow()).status(identity));return}
          if(['/api/member/google/events','/api/member/calendar/events'].includes(path)){json(response,200,await(await calendarFlow()).listEvents({...identity,timeMin:url.searchParams.get('timeMin')??undefined,timeMax:url.searchParams.get('timeMax')??undefined}));return}
          if(path==='/api/member/chat'){
            const config=normalizeConfig(await loadConfig()),enabled=capabilitiesFor(config)
            if(config.NESTERAI_CAPABILITIES!==undefined&&!enabled.includes('development'))throw new MemberError('capability_disabled','Chat needs Development enabled in setup.',403)
            const result=await clients.coordinator(`/v1/portal-chat?memberId=${encodeURIComponent(member.id)}`,undefined,{authorize:()=>authorizeSession(identity)})
            await authorizeSession(identity);json(response,200,{entries:Array.isArray(result.entries)?result.entries:[]});return
          }
          if(path==='/api/member/slack/status'){json(response,200,await(await slackFlow()).status(identity));return}
          throw new MemberError('not_found','Member endpoint not found.',404)
        }
        if(request.method!=='POST'&&request.method!=='DELETE')throw new MemberError('not_found','Member endpoint not found.',404)
        const body=await readJson(request,path==='/api/member/transcripts/extract'?3*1024*1024:512*1024)
        if(path==='/api/member/telegram/link'){
          if(typeof body.code!=='string'||!/^[a-f0-9]{40}$/.test(body.code))throw new MemberError('invalid_telegram_link','Use the link code issued in your private Telegram chat.')
          await authorizeSession(identity)
          const result=await clients.coordinator('/v1/telegram/link-member',{code:body.code,memberId:member.id},{authorize:()=>authorizeSession(identity)})
          await authorizeSession(identity);json(response,200,result);return
        }
        const currentConfig=normalizeConfig(await loadConfig()),enabled=capabilitiesFor(currentConfig)
        if(currentConfig.NESTERAI_CAPABILITIES!==undefined&&((['/api/member/meetings','/api/member/transcripts','/api/member/transcripts/extract'].includes(path)&&!enabled.includes('meetings'))||(path==='/api/member/memory/sources'||path==='/api/member/prior-work'||path.endsWith('/answer')&&path.startsWith('/api/member/projects/'))&&!enabled.includes('knowledge')))throw new MemberError('capability_disabled','Enable this capability in setup before using it.',403)
        if(path.startsWith('/api/member/first-use/')){
          if(request.method!=='POST')throw new MemberError('not_found','Use a first-use test action.',404)
          const flow=createFirstUse({store,clients,authorize:()=>authorizeSession(identity),capabilities:enabled,configurationFingerprint:firstUseFingerprint(currentConfig)})
          if(path==='/api/member/first-use/start'){json(response,200,await flow.start(member,body));return}
          const action=/^\/api\/member\/first-use\/([a-f0-9]{64})\/(sample|propose|check)$/.exec(path)
          if(!action)throw new MemberError('not_found','First-use action not found.',404)
          json(response,200,await flow[action[2]](member,action[1],...(action[2]==='check'?[body]:[])));return
        }
        if(path==='/api/member/transcripts/extract'){const project=await clients.requireProject(member,body.projectId);if(typeof body.filename!=='string'||!/\.docx$/i.test(body.filename)||typeof body.base64!=='string')throw new MemberError('invalid_docx','Choose a Word .docx archive.');const bytes=Buffer.from(body.base64,'base64');if(bytes.length>2*1024*1024||bytes.toString('base64')!==body.base64)throw new MemberError('invalid_docx','Provide a bounded Word archive.');let transcript;try{const {textFromDocx}=await import('../../packages/transcript/dist/src/docx.js');transcript=textFromDocx(bytes);if(Buffer.byteLength(transcript)>256*1024||transcript.length>120000)throw new Error('too large')}catch{throw new MemberError('invalid_docx','The Word archive could not be safely extracted into a supported transcript.');}await clients.requireProject(member,project.id);await authorizeSession(identity);json(response,200,{transcript});return}
        const lessonCheck = /^\/api\/member\/projects\/([^/]+)\/tasks\/([^/]+)\/lesson-check$/.exec(path)
        if (lessonCheck && request.method === 'POST') {
          if (!enabled.includes('development')) throw new MemberError('capability_disabled','Enable development to review tasks.',403)
          const project = await clients.requireProject(member,decodeURIComponent(lessonCheck[1]))
          const actorId = 'member:'+member.email
          if (!project.approverIds?.includes(actorId)) throw new MemberError('not_authorized','A scope approver can add this check.',403)
          const task = encodeURIComponent(decodeURIComponent(lessonCheck[2]))
          if (typeof body.criterion !== 'string' || !body.criterion.trim() || body.criterion.length > 4000 || body.criterion.includes('\0'))
            throw new MemberError('invalid_input','Enter one acceptance check of up to 4,000 characters.')
          const result = await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/tasks/${task}/lesson-check`,
            {actorId,digest:text(body.digest,'Suggestion',64),criterion:body.criterion.trim()},
            {authorize:()=>authorizeSession(identity)})
          await clients.requireProject(member,project.id)
          await authorizeSession(identity)
          json(response,200,result)
          return
        }
        const reviewedStart = /^\/api\/member\/projects\/([^/]+)\/(plans|tasks)\/([^/]+)\/start$/.exec(path)
        if (reviewedStart && request.method === 'POST') {
          if (!enabled.includes('development')) throw new MemberError('capability_disabled','Enable development to start project work.',403)
          const project = await clients.requireProject(member,decodeURIComponent(reviewedStart[1]))
          const actorId = 'member:'+member.email
          if (!project.approverIds?.includes(actorId)) throw new MemberError('not_authorized','A project approver must authorize this build.',403)
          if (typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest)) throw new MemberError('invalid_plan_start','Refresh the board to review the current design.')
          const target = encodeURIComponent(decodeURIComponent(reviewedStart[3]))
          const result = await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/${reviewedStart[2]}/${target}/start`,
            {actorId,digest:body.digest},{authorize:()=>authorizeSession(identity)})
          await clients.requireProject(member,project.id)
          await authorizeSession(identity)
          json(response,200,result)
          return
        }
        if(path==='/api/member/tasks'){
          if(!enabled.includes('development'))throw new MemberError('capability_disabled','Enable development to propose project tasks.',403)
          const project=await clients.requireProject(member,body.projectId),actorId=`member:${member.email}`,eventId=text(body.eventId,'Task identity',200),title=text(body.title,'Task title',500),description=text(body.description,'Requirements',12000),criteria=text(body.criteria,'Acceptance criteria',8000).split('\n').map(item=>item.trim()).filter(Boolean)
          const source={id:`member-task:${member.id}:${eventId}`,source:'human task proposal'},artifacts=['design','plan'].filter(kind=>typeof body[kind]==='string'&&body[kind].trim()).map(kind=>({id:`${kind}:${eventId}`,kind,revision:'1',title:`${title} — ${kind}`,content:text(body[kind],kind,12000),authorId:actorId,proposal:true,dependsOn:[],sources:[source]}))
          const result=await clients.coordinator('/v1/features',{eventId:`member-task:${member.id}:${eventId}`,projectId:project.id,actorId,scope:{title,description,acceptanceCriteria:criteria,sources:[source],...(artifacts.length?{artifacts}:{})}},{authorize:()=>authorizeSession(identity)})
          await clients.requireProject(member,project.id);await authorizeSession(identity);json(response,202,redactPublic(result,normalizeConfig(await loadConfig())));return
        }
        const comment=/^\/api\/member\/features\/([^/]+)\/comments$/.exec(path)
        if(comment){if(!enabled.includes('development'))throw new MemberError('capability_disabled','Enable development to discuss project tasks.',403);const project=await clients.requireProject(member,body.projectId),feature=await clients.coordinator(`/v1/features/${encodeURIComponent(decodeURIComponent(comment[1]))}`);if(feature.projectId!==project.id)throw new MemberError('project_access_denied','This task belongs to another project.',403);const result=await clients.coordinator(`/v1/features/${encodeURIComponent(feature.id)}/comments`,{eventId:body.eventId,scopeHash:body.scopeHash,body:body.body,actorId:`member:${member.email}`},{authorize:()=>authorizeSession(identity)});await clients.requireProject(member,project.id);await authorizeSession(identity);json(response,200,redactPublic(result,normalizeConfig(await loadConfig())));return}
        const clarificationAnswer=/^\/api\/member\/features\/([^/]+)\/clarifications\/([^/]+)\/answer$/.exec(path)
        if(clarificationAnswer){const project=await clients.requireProject(member,body.projectId),feature=await clients.coordinator(`/v1/features/${encodeURIComponent(decodeURIComponent(clarificationAnswer[1]))}`);if(feature.projectId!==project.id)throw new MemberError('project_access_denied','This feature is outside the selected project.',403);const result=await clients.coordinator(`/v1/features/${encodeURIComponent(feature.id)}/clarifications/${encodeURIComponent(decodeURIComponent(clarificationAnswer[2]))}/answer`,{actorId:`member:${member.email}`,scopeHash:body.scopeHash,answer:body.answer},{authorize:()=>authorizeSession(identity)});json(response,200,result);return}
        const deliveryAction=/^\/api\/member\/features\/([^/]+)\/(gates|scope|control|changes|accept|release)$/.exec(path)
        if(deliveryAction){const project=await clients.requireProject(member,body.projectId),id=decodeURIComponent(deliveryAction[1]),feature=await clients.coordinator(`/v1/features/${encodeURIComponent(id)}`);if(feature.projectId!==project.id)throw new MemberError('project_access_denied','This work is outside the selected project.',403);const {projectId,actorId,...fields}=body;await authorizeSession(identity);const result=await clients.coordinator(`/v1/features/${encodeURIComponent(id)}/${deliveryAction[2]}`,{...fields,actorId:`member:${member.email}`},{authorize:()=>authorizeSession(identity)});json(response,200,redactPublic(result,normalizeConfig(await loadConfig())));return}
        const wikiAction=/^\/api\/member\/projects\/([^/]+)\/wiki\/(edit|resolve|retry|retract)$/.exec(path)
        if(wikiAction){
          if(!enabled.includes('knowledge'))throw new MemberError('capability_disabled','Enable knowledge in setup before using wiki actions.',403)
          const project=await clients.requireProject(member,decodeURIComponent(wikiAction[1]))
          const {actorId,projectId,...fields}=body
          const result=await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/wiki/${wikiAction[2]}`,{...fields,actorId:`member:${member.email}`},{authorize:()=>authorizeSession(identity)})
          await clients.requireProject(member,project.id);await authorizeSession(identity)
          json(response,200,result);return
        }
        if(path==='/api/member/memory/sources'){
          const project=await clients.requireProject(member,body.projectId),source=body.source
          if(!source||typeof source.text!=='string'||!source.text.trim()||source.text.length>120000)throw new MemberError('invalid_source','Provide a source document with at most 120,000 characters.')
          const eventId=`member-source:${member.id}:${text(body.nonce,'Submission identity',200)}`
          const result=await clients.coordinator('/v1/memory/sources',{eventId,actorId:`member:${member.email}`,source:{...source,origin:undefined,projectId:project.id,owner:member.email,capturedAt:new Date().toISOString()}},{authorize:()=>authorizeSession(identity)})
          json(response,202,result);return
        }
        const lifecycleAction=/^\/api\/member\/(changes|improvements|billing)\/([^/]+)\/(reconcile|review|promote)$/.exec(path)
        if(lifecycleAction){const project=await clients.requireProject(member,body.projectId),view=await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/view?actorId=${encodeURIComponent(`member:${member.email}`)}`),collection=lifecycleAction[1]==='changes'?view.impacts:lifecycleAction[1]==='billing'?view.billing:view.improvements,id=decodeURIComponent(lifecycleAction[2]);if(!collection?.some(item=>item.id===id))throw new MemberError('project_access_denied','This record is outside the selected project.',403);const {projectId,actorId,...fields}=body;const result=await clients.coordinator(`/v1/${lifecycleAction[1]}/${encodeURIComponent(id)}/${lifecycleAction[3]}`,{...fields,actorId:`member:${member.email}`},{authorize:()=>authorizeSession(identity)});json(response,200,result);return}
        if(path==='/api/member/chat'){
          if(currentConfig.NESTERAI_CAPABILITIES!==undefined&&!enabled.includes('development'))throw new MemberError('capability_disabled','Chat needs Development enabled in setup.',403)
          // The open project is context only; the conversation rechecks membership and roles on every action.
          const project=body.projectId?await clients.requireProject(member,body.projectId):undefined
          if(project?.kind==='space')throw new MemberError('project_access_denied','Chat works with development projects. Choose a project.',403)
          const fields={id:body.id,...(typeof body.action==='string'?{action:body.action}:{text:(()=>{if(typeof body.text!=='string'||!body.text.trim()||body.text.length>4000||body.text.includes('\0'))throw new MemberError('invalid_input','Write a message of up to 4000 characters.');return body.text.trim()})()})}
          const result=await clients.coordinator('/v1/portal-chat/turns',{memberId:member.id,...(project?{projectId:project.id}:{}),...fields},{authorize:()=>authorizeSession(identity),timeoutMs:120_000})
          await authorizeSession(identity);json(response,200,{entry:result.entry});return
        }
        // Company lessons: a lead decides a draft from their project; any internal member reads published lessons.
        const lessonDecision=/^\/api\/member\/lesson-drafts\/([^/]+)$/.exec(path),lessonWithdraw=/^\/api\/member\/company-lessons\/([^/]+)\/withdraw$/.exec(path)
        if(lessonDecision||lessonWithdraw||path==='/api/member/company-lessons'||path==='/api/member/lesson-sharing'){
          if(currentConfig.NESTERAI_CAPABILITIES!==undefined&&!enabled.includes('development'))throw new MemberError('capability_disabled','Enable development in setup before using company lessons.',403)
          const actorId=`member:${member.email}`
          if(path==='/api/member/company-lessons'){
            const readable=await clients.allowedProjects(member)
            if(!readable.length)throw new MemberError('project_access_denied','You do not currently have access to any project.',403)
            const result=await clients.coordinator('/v1/company-lessons',{actorId,projectIds:readable.map(project=>project.id)},{authorize:()=>authorizeSession(identity)})
            // Membership can change while lessons are read: a project named as a source must still be readable.
            const current=new Set((await clients.allowedProjects(member)).map(project=>project.id));await authorizeSession(identity)
            json(response,200,{lessons:(Array.isArray(result.lessons)?result.lessons:[]).map(lesson=>({...lesson,fromYourProjects:(lesson.fromYourProjects??[]).filter(item=>current.has(item.projectId))}))});return
          }
          const project=await clients.requireProject(member,body.projectId)
          if(path==='/api/member/lesson-sharing'){
            if(typeof body.enabled!=='boolean')throw new MemberError('invalid_input','Choose whether this project shares lessons.')
            // A scope approver decides whether the project may share at all; the coordinator checks the role.
            json(response,200,await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/lesson-sharing`,{actorId,enabled:body.enabled},{authorize:()=>authorizeSession(identity)}));return
          }
          if(lessonDecision){
            if(!['publish','reject'].includes(body.action))throw new MemberError('invalid_action','Choose publish or reject.')
            // The coordinator authorizes against the draft's own project: only that project's lead can decide it.
            json(response,200,await clients.coordinator(`/v1/lesson-drafts/${encodeURIComponent(decodeURIComponent(lessonDecision[1]))}/decision`,{actorId,action:body.action,...(body.content!==undefined?{content:body.content}:{})},{authorize:()=>authorizeSession(identity)}));return
          }
          json(response,200,await clients.coordinator(`/v1/company-lessons/${encodeURIComponent(decodeURIComponent(lessonWithdraw[1]))}/withdraw`,{actorId,projectId:project.id},{authorize:()=>authorizeSession(identity)}));return
        }
        if(path==='/api/member/prior-work'){
          const question=text(body.question,'Question',4000),actorId=`member:${member.email}`
          // An optional project narrows the search; it never widens it beyond current access.
          const readable=body.projectId?[await clients.requireProject(member,body.projectId)]:await clients.allowedProjects(member)
          if(!readable.length)throw new MemberError('project_access_denied','You do not currently have access to any project or knowledge base.',403)
          const result=await clients.coordinator('/v1/prior-work',{actorId,question,projectIds:readable.map(project=>project.id)},{authorize:()=>authorizeSession(identity)})
          // Invitations and live membership can change while the coordinator searches.
          const current=new Set((await clients.allowedProjects(member)).map(project=>project.id))
          await authorizeSession(identity)
          const matches=(Array.isArray(result.matches)?result.matches:[]).filter(match=>current.has(match.projectId))
          const guidance=!current.size?[]:(Array.isArray(result.guidance)?result.guidance:[]).map(({origin,...item})=>origin&&current.has(origin.projectId)?{...item,origin}:item)
          json(response,200,{status:matches.length||guidance.length?'found':result.status==='needs_detail'?'needs_detail':'none',message:result.message,matches,guidance,matchedBy:['meaning','words','partial'].includes(result.matchedBy)?result.matchedBy:'words',searched:result.searched,unavailable:(result.unavailable??[]).length});return
        }
        const projectLifecycle=/^\/api\/member\/projects\/([^/]+)\/(baseline|answer)$/.exec(path)
        if(projectLifecycle){const project=await clients.requireProject(member,decodeURIComponent(projectLifecycle[1]));const result=await clients.coordinator(`/v1/projects/${encodeURIComponent(project.id)}/${projectLifecycle[2]}`,{actorId:`member:${member.email}`,...(projectLifecycle[2]==='answer'?{question:body.question}:{})},{authorize:()=>authorizeSession(identity)});json(response,200,result);return}
        const projectAction=/^\/api\/member\/(attention|defects|iterations|feedback|improvements|changes|costs|outcome-observations)$/.exec(path)
        if(projectAction){await clients.requireProject(member,body.projectId);const {actorId,...fields}=body;const result=await clients.coordinator(`/v1/${projectAction[1]}`,{...fields,actorId:`member:${member.email}`},{authorize:()=>authorizeSession(identity)});json(response,200,redactPublic(result,normalizeConfig(await loadConfig())));return}
        if(path==='/api/member/logout'||path==='/api/member/session'&&request.method==='DELETE'){await store.revokeSession(session.id);response.setHeader('set-cookie',`${cookieName}=; HttpOnly; SameSite=Lax; Path=/api/member; Max-Age=0${new URL(origin).protocol==='https:'?'; Secure':''}`);json(response,200,{signedOut:true});return}
        const connection=/^\/api\/member\/connections\/(google|slack)\/request$/.exec(path)
        if(connection){json(response,201,{request:requestView(await store.createRequest(member.id,connection[1],body.message??''))});return}
        if(['/api/member/google/start','/api/member/calendar/start'].includes(path)){json(response,200,await(await calendarFlow()).start(identity));return}
        if(['/api/member/google/disconnect','/api/member/calendar/disconnect'].includes(path)){json(response,200,await(await calendarFlow()).disconnect({...identity,revoke:body.revoke===true}));return}
        if(['/api/member/google/callback','/api/member/calendar/callback'].includes(path)){json(response,200,await(await calendarFlow()).callback({code:body.code,state:body.state,error:body.error,sessionId:session.id}));return}
        if(path==='/api/member/slack/start'){json(response,200,await(await slackFlow()).start({...identity,mode:body.mode==='install'?'install':'member'}));return}
        if(path==='/api/member/slack/callback'){json(response,200,await(await slackFlow()).callback({code:body.code,state:body.state,error:body.error,sessionId:session.id}));return}
        if(path==='/api/member/transcripts'){
          const project=await clients.requireProject(member,body.projectId)
          if(typeof body.transcript!=='string'||!body.transcript.trim()||body.transcript.length>120000||Buffer.byteLength(body.transcript,'utf8')>256*1024||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(body.transcript))throw new MemberError('invalid_transcript','Enter a text transcript of at most 120,000 characters and 256 KiB.')
          const title=body.title?text(body.title,'Transcript title',500):'Member-uploaded transcript';const payload={projectId:project.id,title,transcript:body.transcript}
          const record=await store.beginOperation(member.id,project.id,body.nonce,'transcript',payload)
          if(record.operation.state==='completed'){json(response,202,record.operation.result);return}
          await clients.requireProject(member,project.id);await authorizeSession(identity)
          const eventId=`member-transcript:${record.operation.id}`
          try{await clients.coordinator('/v1/meetings',{eventId,projectId:project.id,actorId:`member:${member.email}`,transcript:body.transcript,sources:[{id:`member-upload:${record.operation.id}`,source:title,revision:digest(body.transcript)}]},{authorize:()=>authorizeSession(identity)});const result={status:'queued',eventId,message:project.kind==='space'?'Transcript retained in this knowledge base. No development work was created.':'Transcript accepted for project planning. Execution still requires approved scope.'};await store.finishOperation(record.operation.id,result);json(response,202,result)}catch(error){await store.markUncertain(record.operation.id);throw error}return
        }
        if(path==='/api/member/meetings'){
          const project=await clients.requireProject(member,body.projectId)
          if(body.hostPermissionConfirmed!==true)throw new MemberError('meeting_permission_required','Confirm that you have the meeting host’s permission before requesting attendance.',403)
          const requested={projectId:project.id,hostPermissionConfirmed:true,...(body.calendarEventId?{calendarEventId:text(body.calendarEventId,'Calendar event ID',2000)}:{title:body.title?text(body.title,'Meeting title',400):'Project meeting',meetingUrl:validateMeetingUrl(body.meetingUrl)})}
          const requestFingerprint=digest(requested);const existing=await store.getOperation(member.id,project.id,body.nonce,'meeting')
          if(existing&&existing.metadata?.requestFingerprint!==requestFingerprint)throw new MemberError('idempotency_conflict','This submission was already used for different content.',409)
          let payload=existing?.metadata?.payload
          if(!payload){let title=requested.title??'Project meeting';let meetingUrl;let joinAt;let eventStart
            if(requested.calendarEventId){const event=await(await calendarFlow()).getEvent({...identity,eventId:requested.calendarEventId});meetingUrl=validateMeetingUrl(event.meetingUrl);title=text(event.title??event.summary??title,'Meeting title',400);eventStart=new Date(event.start).toISOString();if(Date.parse(eventStart)>(options.now?.()??Date.now()))joinAt=eventStart}else meetingUrl=requested.meetingUrl
            payload={projectId:project.id,title,meetingUrl,hostPermissionConfirmed:true,...(eventStart?{eventStart}:{}),...(joinAt?{joinAt}:{})}
          }
          const {title,meetingUrl,joinAt}=payload
          const record=await store.beginOperation(member.id,project.id,body.nonce,'meeting',payload,{requestFingerprint,payload})
          if(record.operation.state==='completed'){json(response,202,record.operation.result);return}
          if(['sending','uncertain'].includes(record.operation.state)){await clients.requireProject(member,project.id);await authorizeSession(identity);try{const found=await clients.findMeeting(record.operation);if(found){const result=clients.meetingResult(found,{joinAt});await store.finishOperation(record.operation.id,result);json(response,202,result);return}}catch{}json(response,202,{status:'uncertain',message:'The previous attendance request needs reconciliation. It was not sent again.'});return}
          const identifier=await clients.projectIdentifier(project);await clients.requireProject(member,project.id);await authorizeSession(identity);await clients.confirmMeetingProject({operation:record.operation,member,project,authorize:()=>authorizeSession(identity)});await clients.requireProject(member,project.id);await authorizeSession(identity)
          const attempt=await store.markOperationAttempted(record.operation.id,{sessionId:session.id});if(!attempt.acquired){json(response,202,{status:'uncertain',message:'This attendance request is already being processed. It was not sent again.'});return}
          try{const bot=await clients.createMeeting({operation:record.operation,member,title,meetingUrl,identifier,joinAt,authorize:()=>authorizeSession(identity)});const result=clients.meetingResult(bot,{joinAt});await store.finishOperation(record.operation.id,result);json(response,202,result)}catch(error){await store.markUncertain(record.operation.id);throw error}return
        }
        const action=/^\/api\/member\/features\/([^/]+)\/(approve|reject)$/.exec(path)
        if(action){const project=await clients.requireProject(member,body.projectId);const featureId=decodeURIComponent(action[1]);const feature=await clients.coordinator(`/v1/features/${encodeURIComponent(featureId)}`);if(feature.projectId!==project.id)throw new MemberError('project_access_denied','This feature is outside the selected project.',403);if(feature.currentScopeHash!==body.scopeHash)throw new MemberError('stale_scope','The feature scope changed. Review the current revision before deciding.',409);await clients.requireProject(member,project.id);await authorizeSession(identity);const result=await clients.coordinator(`/v1/features/${encodeURIComponent(featureId)}/${action[2]}`,{actorId:`member:${member.email}`,scopeHash:body.scopeHash,...(action[2]==='reject'?{reason:body.reason?text(body.reason,'Reason',2000):'Scope rejected by an authorized project member'}:{})},{authorize:()=>authorizeSession(identity)});json(response,200,redactPublic(result,normalizeConfig(await loadConfig())));return}
        throw new MemberError('not_found','Member endpoint not found.',404)
      }
      if(!['GET','HEAD'].includes(request.method))throw new MemberError('not_found','Portal resource not found.',404)
      if(await serveBrandAsset(request,response,{sourceRoot,pathname:path==='/members/fonts/InterVariable.woff2'?'/brand/inter.woff2':path}))return
      const publicRoot=resolve(sourceRoot,'apps/member-portal/public');let pathname;try{pathname=decodeURIComponent(path)}catch{throw new MemberError('not_found','Portal resource not found.',404)}
      const file=resolve(publicRoot,['/','/members','/members/'].includes(pathname)?'index.html':pathname.startsWith('/members/')?pathname.slice('/members/'.length):`.${pathname}`)
      if(!file.startsWith(publicRoot+sep)||pathname.split('/').some(part=>part.startsWith('.'))||!['.html','.js','.css','.svg','.png','.ico','.woff2'].includes(extname(file)))throw new MemberError('not_found','Portal resource not found.',404)
      let content;try{content=await readFile(file)}catch{throw new MemberError('not_found','Portal resource not found.',404)}
      const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'}[extname(file)]
      response.writeHead(200,{'content-type':mime,'cache-control':'no-store','x-content-type-options':'nosniff'});response.end(request.method==='HEAD'?undefined:content)
    }catch(error){if(!response.headersSent){const config=normalizeConfig(await Promise.resolve().then(loadConfig).catch(()=>env));const known=error instanceof MemberError||error?.name==='MemberConnectionError';json(response,known?error.status??400:503,redactPublic({error:known?error.code:'member_action_unavailable',message:known?error.message:'This action could not be completed. No additional permissions were granted.'},config))}else response.end()}
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)})
  if(!origin){const address=server.address();origin=`http://${host==='::1'?'[::1]':host}:${address.port}`}
  cookieName=`nesterai_member_${digest(origin).slice(0,12)}`;loginCookieName=`${cookieName}_login`
  return {origin,url:`${origin}/members`,port:server.address().port,store,clients,async close(){if(closing)return;closing=true;await new Promise(resolve=>server.close(resolve))}}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){startMemberServer().then(runtime=>{console.log(JSON.stringify({event:'member_portal_listening',origin:runtime.origin}));const stop=()=>void runtime.close().then(()=>{process.exitCode=0});process.once('SIGINT',stop);process.once('SIGTERM',stop)}).catch(()=>{console.error(JSON.stringify({event:'member_portal_start_failed'}));process.exitCode=1})}
