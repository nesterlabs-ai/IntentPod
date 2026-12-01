import { afterEach,test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { createMemberSlackFlow,MEMBER_SLACK_BOT_SCOPES } from '../slack.mjs'

const servers=[]
afterEach(async()=>{for(const server of servers.splice(0)){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}})
async function fixture(settings={}) {
  const member={id:'one',email:'member@example.test',projectIds:['project-one'],progress:'preserved'};const state={clock:Date.now(),calls:[],saved:[],operator:settings.operator===true,active:true}
  const store={updateMember:async(id,patch)=>{assert.equal(id,'one');Object.assign(member,patch)}}
  const server=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;state.calls.push({url:req.url,headers:req.headers,raw});let result
    if(req.url==='/token')result=settings.rejected?{ok:false,error:'admin_approval_required'}:{ok:true,token_type:'bot',access_token:'fixture-shared-bot',...(settings.rotating?{refresh_token:'fixture-shared-refresh',expires_in:43200}:{}),scope:(settings.missingScopes?['chat:write']:MEMBER_SLACK_BOT_SCOPES).join(','),bot_user_id:'U-bot',app_id:'A-fixture',team:{id:settings.wrongTeam?'T-other':'T-fixture',name:'Fixture'},authed_user:{id:'U-member'}}
    else if(req.url==='/auth')result={ok:true,team_id:settings.wrongAuth?'T-other':'T-fixture',bot_id:'B-fixture',user_id:'U-bot'}
    else if(req.url==='/lookup'||req.url==='/user')result={ok:true,user:{id:'U-member',team_id:'T-fixture',profile:{email:settings.wrongEmail?'other@example.test':'member@example.test'}}}
    else{res.writeHead(404).end('{}');return}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result))
  })
  servers.push(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`
  const env={SLACK_CLIENT_ID:'fixture-slack-client',SLACK_CLIENT_SECRET:'fixture-slack-secret',SLACK_TEAM_ID:'T-fixture',SLACK_APP_ID:'A-fixture',...(settings.installed?{SLACK_BOT_TOKEN:'fixture-existing-bot'}:{}),...(settings.pkce?{SLACK_PKCE_ENABLED:'true'}:{})}
  const input={memberId:'one',sessionId:'session-one'}
  const flow=createMemberSlackFlow({store,loadOperatorConfig:async()=>env,authorizeSession:async args=>state.active&&args.memberId==='one'&&args.sessionId==='session-one'?member:undefined,authorizeInstallation:async()=>state.operator,saveInstallation:async value=>state.saved.push(value),callbackUrl:settings.pkce?'https://members.example.test/api/member/slack/callback':base+'/api/member/slack/callback',fetchClient:fetch,now:()=>state.clock,allowHttp:true,endpoints:{authorization:base+'/authorize',token:base+'/token',auth:base+'/auth',lookup:base+'/lookup',user:base+'/user'}})
  const begin=async(mode='member')=>{const start=await flow.start({...input,mode});const url=start.authorizationUrl?new URL(start.authorizationUrl):null;return{start,url,complete:()=>flow.callback({state:url.searchParams.get('state'),code:'fixture-code',sessionId:input.sessionId})}}
  return{member,state,env,input,flow,begin}
}
test('A member joins the existing approved Slack connection without installing or replacing bot credentials',async()=>{
  const f=await fixture({installed:true});const result=await f.flow.start(f.input);assert.equal(result.state,'connected');assert.equal(result.slackUserId,'U-member');assert.deepEqual(f.state.calls.map(call=>call.url),['/auth','/lookup']);assert.equal(new URLSearchParams(f.state.calls[1].raw).get('email'),'member@example.test');assert.equal(f.state.saved.length,0);assert.equal(f.env.SLACK_BOT_TOKEN,'fixture-existing-bot');assert.equal(f.member.progress,'preserved');assert.doesNotMatch(JSON.stringify(result),/fixture-existing-bot/)
})
test('Non-admin native request handoff preserves pending progress without claiming a submitted or approved request',async()=>{
  const f=await fixture();const auth=await f.begin();assert.equal(auth.start.state,'awaiting_provider_approval');assert.equal(auth.start.requestSubmitted,false);assert.equal(auth.url.searchParams.get('team'),'T-fixture');assert.equal(auth.url.searchParams.get('scope'),MEMBER_SLACK_BOT_SCOPES.join(','));assert.equal(auth.url.searchParams.has('user_scope'),false);assert.doesNotMatch(auth.start.authorizationUrl,/fixture-slack-secret/);assert.equal(f.member.slack.state,'awaiting_provider_approval');assert.equal(f.state.calls.length,0)
  const callback=await auth.complete();assert.equal(callback.state,'awaiting_operator_setup');assert.equal(f.state.saved.length,0);assert.equal(f.state.calls.length,0);assert.equal(f.member.progress,'preserved')
})
test('Only an operator authorized by the server can start or activate shared Slack installation',async()=>{
  const f=await fixture();await assert.rejects(f.begin('install'),{code:'operator_required'});f.state.operator=true;const auth=await f.begin('install');f.state.operator=false;assert.equal((await auth.complete()).state,'awaiting_operator_setup');assert.equal(f.state.saved.length,0)
})
test('Operator installation validates provider tokens, scopes, workspace and installing email before saving',async()=>{
  const f=await fixture({operator:true});const auth=await f.begin('install');const result=await auth.complete();assert.equal(result.state,'connected');assert.equal(f.state.saved.length,1);assert.equal(f.state.saved[0].accessToken,'fixture-shared-bot');assert.equal(f.state.saved[0].teamId,'T-fixture');assert.equal(f.state.saved[0].installedByMemberId,'one');assert.doesNotMatch(JSON.stringify(result),/fixture-shared-bot|fixture-shared-refresh|fixture-slack-secret/);assert.equal(new URLSearchParams(f.state.calls[0].raw).get('client_secret'),'fixture-slack-secret')
})
test('Slack PKCE follows the official enabled-app protocol with S256 and no client secret during exchange',async()=>{
  const f=await fixture({operator:true,pkce:true});const auth=await f.begin('install');assert.equal(auth.url.searchParams.get('code_challenge_method'),'S256');await auth.complete();const fields=new URLSearchParams(f.state.calls[0].raw);assert.equal(fields.has('client_secret'),false);assert.equal(createHash('sha256').update(fields.get('code_verifier')).digest('base64url'),auth.url.searchParams.get('code_challenge'))
})
test('Slack signed state rejects tampering, another browser, replay and expiry',async()=>{
  const f=await fixture({operator:true});const auth=await f.begin('install');const state=auth.url.searchParams.get('state');await assert.rejects(f.flow.callback({state:state.slice(0,-1)+'!',sessionId:f.input.sessionId,code:'fixture-code'}),{code:'invalid_oauth_state'});await assert.rejects(f.flow.callback({state,sessionId:'other-session',code:'fixture-code'}),{code:'oauth_session_mismatch'});await auth.complete();await assert.rejects(auth.complete(),{code:'invalid_oauth_state'});const expired=await f.begin('install');f.state.clock+=600001;await assert.rejects(expired.complete(),{code:'invalid_oauth_state'})
})
test('Wrong workspace, missing scopes and another installing account never overwrite the shared installation',async()=>{
  for(const [settings,code]of [[{wrongTeam:true},'workspace_mismatch'],[{missingScopes:true},'slack_scope_missing'],[{wrongEmail:true},'slack_identity_mismatch'],[{wrongAuth:true},'workspace_mismatch']]){const f=await fixture({operator:true,...settings});await assert.rejects((await f.begin('install')).complete(),{code});assert.equal(f.state.saved.length,0)}
})
test('Native provider denial and actual approval-required token errors persist a pending state',async()=>{
  const declined=await fixture();const auth=await declined.begin();const result=await declined.flow.callback({state:auth.url.searchParams.get('state'),sessionId:declined.input.sessionId,error:'access_denied'});assert.equal(result.state,'awaiting_provider_approval');assert.equal(result.reason,'consent_declined');assert.equal(declined.state.calls.length,0)
  const blocked=await fixture({operator:true,rejected:true});const pending=await(await blocked.begin('install')).complete();assert.equal(pending.state,'awaiting_provider_approval');assert.equal(blocked.state.saved.length,0)
})
test('Rotating Slack bot tokens cannot be staged without a supported refresh lifecycle',async()=>{
  const f=await fixture({operator:true,rotating:true});await assert.rejects((await f.begin('install')).complete(),{code:'slack_rotation_unsupported'});assert.equal(f.state.saved.length,0)
})
