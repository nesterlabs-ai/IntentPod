import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startMemberServer } from '../server.mjs'
import { MemberError } from '../store.mjs'

const operatorToken='operator-private-token-000000000000000000'
const projects=[{id:'pilot',name:'Pilot',repository:{url:'/private/test-folder',baseBranch:'trunk'},communication:{provider:'telegram',channelId:'private-destination'},board:{provider:'huly',workspaceId:'workspace',projectId:'native-pilot'},approverIds:['member:member@example.test']},{id:'other',name:'Other client',board:{provider:'huly',workspaceId:'workspace',projectId:'native-other'},approverIds:[]}]
async function fixture(){
  const directory=await mkdtemp(join(tmpdir(),'nesterai-member-http-'));const source={customers:[],membership:['native-pilot','native-other'],authorityDown:false,confirmDenied:false,posts:[],bots:[],loseNextBotResponse:false,membershipCalls:0,decisions:[],expansions:[],order:[]}
  const upstream=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const body=raw?JSON.parse(raw):{};const url=new URL(req.url,'http://upstream');const send=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value))};if(url.pathname==='/v1/membership'){source.membershipCalls++;send(source.authorityDown?503:200,{found:true,projectIds:source.membership});return}if(url.pathname==='/v1/projects'){send(200,{projects:projects.map(p=>({projectId:p.board.projectId,identifier:p.id==='pilot'?'PILOT':'OTHER'}))});return}if(/^\/v1\/projects\/[^/]+\/view$/.test(url.pathname)){send(200,{customer:source.customers.includes(url.searchParams.get('actorId'))});return}if(/^\/v1\/projects\/[^/]+\/sources\/[a-f0-9]{64}$/.test(url.pathname)){source.expansions.push(Object.fromEntries(url.searchParams));if(source.revokeDuringExpansion)source.membership=[];send(200,{sourceKey:'a'.repeat(64),text:'Original source context.',version:'one'});return}if(url.pathname==='/v1/projects/pilot/tasks/task-fixture/start'){source.decisions.push(body);send(200,{featureId:'task-fixture',queued:true});return}if(url.pathname==='/v1/projects/pilot/plans/plan-fixture/start'){source.decisions.push(body);send(200,{planId:'plan-fixture',taskCount:10,queued:true});return}if(url.pathname==='/v1/features'&&req.method==='POST'){source.decisions.push(body);send(202,{id:'new-task',...body});return}if(url.pathname==='/v1/features/feature-1/comments'){source.decisions.push(body);send(200,{id:'comment',...body});return}if(url.pathname==='/v1/features'){send(200,{features:[{id:'feature-1',projectId:'pilot',state:'awaiting_approval',currentScopeHash:'scope-1',scopes:[{hash:'scope-1',scope:{title:'Task',description:'Own work',acceptanceCriteria:['Works']}}]},{id:'foreign-feature',projectId:'other',privateText:'Do not disclose'}]});return}if(url.pathname==='/v1/features/feature-1'){send(200,{id:'feature-1',projectId:'pilot',currentScopeHash:'scope-1'});return}if(url.pathname==='/v1/features/feature-1/approve'){source.decisions.push(body);send(200,{approved:true});return}if(/^\/v1\/projects\/[^/]+\/wiki\/(edit|resolve|retry|retract)$/.test(url.pathname)){source.decisions.push(body);send(200,{updated:true});return}if(url.pathname==='/v1/meetings'){source.posts.push(body);send(202,{status:'queued'});return}if(url.pathname==='/internal/member-project-link'){source.order.push('confirm');send(source.confirmDenied?403:200,{confirmed:true});return}if(url.pathname==='/api/v1/bots'&&req.method==='GET'){send(200,{results:source.bots.filter(bot=>bot.deduplication_key===url.searchParams.get('deduplication_key'))});return}if(url.pathname==='/api/v1/bots'&&req.method==='POST'){source.order.push('create');const bot={id:`bot-${source.bots.length+1}`,...body};source.bots.push(bot);if(source.loseNextBotResponse){source.loseNextBotResponse=false;req.socket.destroy();return}send(201,bot);return}send(404,{})})
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${upstream.address().port}`
  const env={HULY_WORKSPACE:'workspace',MEMBER_PORTAL_INTERNAL_TOKEN:operatorToken,MEMBER_PORTAL_STATE_DIRECTORY:directory,KNOWLEDGE_AUTHORITY_URL:base,KNOWLEDGE_AUTHORITY_SECRET:'private-authority-secret',COORDINATOR_INTERNAL_URL:base,COORDINATOR_INTERNAL_TOKEN:'private-coordinator-token',ATTENDEE_BASE_URL:base,ATTENDEE_API_KEY:'private-attendee-key',MEETING_INGEST_INTERNAL_URL:base,GOOGLE_OAUTH_CLIENT_ID:'google-client',GOOGLE_OAUTH_CLIENT_SECRET:'google-private-secret'}
  const calendarFactory=({store,authorizeSession})=>({async status(input){const member=await authorizeSession(input);return member.google??{state:'not_connected'}},async start(input){await authorizeSession(input);return {authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth?state=test-state'}},async callback(input){const session=await store.getSessionById(input.sessionId);if(!session||input.state!=='test-state')throw new MemberError('invalid_oauth_state','Invalid callback.');await store.setCredential(session.memberId,'google',{accessToken:'personal-private-token',refreshToken:'personal-refresh-token'});return store.updateMember(session.memberId,{google:{state:'connected',email:session.member.email,connectedAt:new Date().toISOString()}})},async getEvent(input){await authorizeSession(input);return {id:input.eventId,title:'Owned future event',start:new Date(Date.now()+3600000).toISOString(),meetingUrl:'https://meet.google.com/abc-defg-hij'}},async listEvents(input){await authorizeSession(input);return {events:[]}},async disconnect(input){await authorizeSession(input);await store.deleteCredential(input.memberId,'google');return store.updateMember(input.memberId,{google:{state:'not_connected'}})}})
  const slackFactory=({authorizeSession,authorizeInstallation})=>({async status(input){await authorizeSession(input);return {state:'not_connected'}},async start(input){await authorizeSession(input);if(input.mode==='install'&&!await authorizeInstallation(input))throw new MemberError('operator_required','Operator approval required.',403);return {state:input.mode==='install'?'authorization_required':'awaiting_operator_setup'}},async callback(){throw new MemberError('invalid_oauth_state','Invalid callback.')}})
  env.NESTERAI_CONSOLE_CONFIG_FILE=join(directory,'console.json')
  const portal=await startMemberServer({env,port:0,loadProjects:async()=>projects,calendarFactory,slackFactory})
  return {directory,source,env,portal,async close(){await portal.close();await new Promise(resolve=>upstream.close(resolve));await rm(directory,{recursive:true,force:true})}}
}
async function operator(f,path,body){const response=await fetch(f.portal.origin+'/api/operator'+path,{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${operatorToken}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {response,data:await response.json()}}
async function member(f){const created=await operator(f,'/invitations',{email:'member@example.test',projectIds:['pilot'],expiresInHours:72});assert.equal(created.response.status,201);const inviteToken=new URLSearchParams(new URL(created.data.inviteUrl).hash.slice(1)).get('invite');const response=await fetch(f.portal.origin+'/api/member/session',{method:'POST',headers:{origin:f.portal.origin,'content-type':'application/json'},body:JSON.stringify({inviteToken})});assert.equal(response.status,200);assert.match(response.headers.get('set-cookie'),/SameSite=Lax/);const data=await response.json();return {origin:f.portal.origin,cookie:response.headers.get('set-cookie').split(';')[0],csrf:data.csrfToken,invitation:created.data.invitation,inviteToken}}
async function api(client,path,body){const response=await fetch(client.origin+'/api/member'+path,{method:body===undefined?'GET':'POST',headers:{cookie:client.cookie,...(body===undefined?{}:{origin:client.origin,'content-type':'application/json','x-csrf-token':client.csrf})},...(body===undefined?{}:{body:JSON.stringify(body)})});return {response,data:await response.json()}}

test('local Settings discovery exposes only a validated token-free address and preserves operator authentication',async()=>{
 const f=await fixture()
 try{
  const client=await member(f)
  await writeFile(f.env.NESTERAI_CONSOLE_CONFIG_FILE,JSON.stringify({origin:'http://127.0.0.1:3710',configurationUrl:'http://127.0.0.1:3710/#token=forged'}))
  const state=(await api(client,'/state')).data
  assert.equal(state.configurationUrl,'http://127.0.0.1:3710/?view=settings');assert.equal(JSON.stringify(state).includes('token=forged'),false)
  assert.equal((await fetch(client.origin+'/api/operator/state',{headers:{cookie:client.cookie}})).status,401)
  await writeFile(f.env.NESTERAI_CONSOLE_CONFIG_FILE,JSON.stringify({origin:'https://external.example.test'}))
  assert.equal((await api(client,'/state')).data.configurationUrl,undefined)
 }finally{await f.close()}
})

test('project overview exposes member-facing settings without channel identifiers or repository paths',async()=>{
 const f=await fixture()
 try{
  const client=await member(f)
  const state=async()=>(await api(client,'/state')).data
  const current=await state()
  assert.equal(current.projects[0].baseBranch,'trunk')
  assert.equal(current.projects[0].updateProvider,'telegram')
  assert.doesNotMatch(JSON.stringify(current),/private-destination|private\/test-folder/)
  f.source.customers.push('member:member@example.test')
  const customer=await state()
  assert.equal(customer.projects[0].updateProvider,undefined)
  assert.equal(customer.projects[0].baseBranch,undefined)
 }finally{await f.close()}
})

test('member invitation sessions cannot call operator routes and Host/Origin/CSRF guards protect writes',async()=>{const f=await fixture();try{const client=await member(f);assert.equal((await fetch(f.portal.origin+'/api/operator/state',{headers:{cookie:client.cookie}})).status,401);assert.equal((await fetch(f.portal.origin+'/api/member/transcripts',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:'{}'})).status,403);assert.equal((await fetch(f.portal.origin+'/api/member/transcripts',{method:'POST',headers:{cookie:client.cookie,origin:'https://attacker.test','x-csrf-token':client.csrf,'content-type':'application/json'},body:'{}'})).status,403);const hostile=await new Promise((resolve,reject)=>{const req=httpRequest(f.portal.origin+'/api/member/state',{headers:{host:'attacker.test',cookie:client.cookie}},res=>{res.resume();resolve(res.statusCode)});req.once('error',reject);req.end()});assert.equal(hostile,403);const replay=await fetch(f.portal.origin+'/api/member/session',{method:'POST',headers:{origin:f.portal.origin,'content-type':'application/json'},body:JSON.stringify({inviteToken:client.inviteToken})});assert.equal(replay.status,401);assert.equal((await operator(f,'/invitations')).data.invitations[0].tokenHash,undefined)}finally{await f.close()}})
test('every project read and action intersects current membership with the invitation, including provider outages',async()=>{const f=await fixture();try{const client=await member(f);let state=(await api(client,'/state')).data;assert.deepEqual(state.projects.map(p=>p.id),['pilot']);const features=(await api(client,'/projects/pilot/features')).data.features;assert.equal(features.length,1);assert.equal(features[0].canApprove,true);assert.equal((await api(client,'/projects/other/features')).response.status,403);f.source.membership=[];assert.equal((await api(client,'/projects/pilot/features')).response.status,403);assert.equal((await api(client,'/transcripts',{projectId:'pilot',nonce:'deny',transcript:'Do work'})).response.status,403);f.source.authorityDown=true;state=(await api(client,'/state')).data;assert.equal(state.access.status,'unavailable');assert.deepEqual(state.projects,[]);assert.equal((await api(client,'/transcripts',{projectId:'pilot',nonce:'down',transcript:'Do work'})).response.status,503);assert.equal((await api(client,'/connections/slack/request',{message:'Please review app approval.'})).response.status,201);assert.equal(f.source.posts.length,0)}finally{await f.close()}})
test('transcripts and scope decisions derive the actor from the session and preserve durable submission identity',async()=>{const f=await fixture();try{const client=await member(f);const body={projectId:'pilot',nonce:'same-upload',title:'Meeting notes',transcript:'We need an invoice export.',actorId:'operator@example.test'};assert.equal((await api(client,'/transcripts',body)).response.status,202);assert.equal((await api(client,'/transcripts',body)).response.status,202);assert.equal(f.source.posts.length,1);assert.equal(f.source.posts[0].actorId,'member:member@example.test');assert.match(f.source.posts[0].sources[0].revision,/^[0-9a-f]{64}$/);const approved=await api(client,'/features/feature-1/approve',{projectId:'pilot',scopeHash:'scope-1',actorId:'operator'});assert.equal(approved.response.status,200);assert.equal(f.source.decisions[0].actorId,'member:member@example.test');assert.equal((await api(client,'/features/feature-1/approve',{projectId:'pilot',scopeHash:'obsolete'})).response.status,409);await operator(f,`/invitations/${client.invitation.id}/revoke`,{});assert.equal((await api(client,'/state')).response.status,401)}finally{await f.close()}})
test('meeting permission, trusted project binding and idempotent reconciliation precede provider attendance requests',async()=>{const f=await fixture();try{const client=await member(f);const body={projectId:'pilot',nonce:'meeting-one',title:'Planning',meetingUrl:'https://meet.google.com/abc-defg-hij'};assert.equal((await api(client,'/meetings',body)).response.status,403);assert.equal(f.source.bots.length,0);assert.equal((await api(client,'/meetings',{...body,hostPermissionConfirmed:true,meetingUrl:'https://meet.google.com.attacker.test/abc-defg-hij'})).response.status,400);f.source.confirmDenied=true;assert.equal((await api(client,'/meetings',{...body,hostPermissionConfirmed:true})).response.status,403);assert.equal(f.source.bots.length,0);f.source.confirmDenied=false;f.source.loseNextBotResponse=true;assert.equal((await api(client,'/meetings',{...body,hostPermissionConfirmed:true})).response.status,503);assert.equal(f.source.bots.length,1);const recovered=await api(client,'/meetings',{...body,hostPermissionConfirmed:true});assert.equal(recovered.response.status,202);assert.equal(recovered.data.status,'created');assert.equal(f.source.bots.length,1);const bot=f.source.bots[0];assert.match(bot.metadata.topic,/^\[PILOT\]/);const context=JSON.parse(bot.metadata.project_link_context);assert.deepEqual(context.attendees,[{email:'member@example.test'}]);assert.equal(context.organizerEmail,undefined);assert.deepEqual(f.source.order.slice(-2),['confirm','create'])}finally{await f.close()}})
test('provider callbacks use the bound browser session and future calendar selections schedule rather than immediately join',async()=>{const f=await fixture();try{const client=await member(f);const callback=await fetch(client.origin+'/api/member/calendar/callback?state=test-state&code=code',{headers:{cookie:client.cookie},redirect:'manual'});assert.equal(callback.status,303);assert.equal((await api(client,'/state')).data.connections.google.state,'connected');const scheduled=await api(client,'/meetings',{projectId:'pilot',nonce:'future-calendar',calendarEventId:'owned-event',meetingUrl:'https://attacker.test/ignored',joinAt:'2099-01-01',hostPermissionConfirmed:true});assert.equal(scheduled.response.status,202);assert.equal(scheduled.data.status,'scheduled');assert.ok(Date.parse(f.source.bots[0].join_at)>Date.now());assert.equal(f.source.bots[0].meeting_url,'https://meet.google.com/abc-defg-hij');assert.equal((await api(client,'/slack/start',{mode:'install'})).response.status,403);const request=(await api(client,'/connections/slack/request',{})).data.request;assert.equal((await operator(f,`/requests/${request.id}/status`,{status:'resolved',proof:true})).response.status,409);assert.equal((await operator(f,`/requests/${request.id}/status`,{status:'approved',capability:'slack_install'})).response.status,409);f.env.SLACK_TEAM_ID='TFIXTURE';assert.equal((await operator(f,`/requests/${request.id}/status`,{status:'approved',capability:'slack_install'})).response.status,200);assert.equal((await api(client,'/state')).data.capabilities.slackInstall,true);assert.equal((await api(client,'/slack/start',{mode:'install'})).response.status,200)}finally{await f.close()}})
test('durable portal delivery messages are filtered by fresh project access and never expose integration credentials',async()=>{const f=await fixture();try{const client=await member(f);const message={id:'notice-1',projectId:'pilot',channelId:'portal:pilot',featureId:'feature-1',scopeHash:'scope-1',kind:'approval',text:'Review this task.'};assert.equal((await operator(f,'/delivery/messages',message)).response.status,200);assert.equal((await operator(f,'/delivery/messages',message)).response.status,200);await operator(f,'/delivery/messages',{...message,id:'notice-other',projectId:'other',text:'Other client private details'});const state=(await api(client,'/state')).data;assert.equal(state.messages.length,1);for(const value of [operatorToken,f.env.ATTENDEE_API_KEY,f.env.KNOWLEDGE_AUTHORITY_SECRET,f.env.COORDINATOR_INTERNAL_TOKEN,'Other client private details'])assert.equal(JSON.stringify(state).includes(value),false);f.source.membership=[];assert.equal((await api(client,'/state')).data.messages.length,0)}finally{await f.close()}})

test('Word extraction uses the authenticated project boundary and never submits extracted text before review',async()=>{const f=await fixture();try{const client=await member(f);const body={projectId:'pilot',filename:'notes.docx',base64:'UEsDBBQAAAAIAHyHbF18h9Y+hgAAALUAAAARAAAAd29yZC9kb2N1bWVudC54bWxFzsEOgyAMBuBXIT6ANTvsQJzJHoVBVRKghHaib6+4wy5f0/xt07FqR/YbMYnaY0is66tbRbIGYLtiNNxTxnRlM5Vo5GrLApWKy4UsMvu0xACPYXhCND5101j1h9zRam6UhkzvfC1s6JRPG3mLSkhMYMViDjX7HV0/Qhtsltt8+zsG/0enE1BLAQIUAxQAAAAIAHyHbF18h9Y+hgAAALUAAAARAAAAAAAAAAAAAACAAQAAAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAQABAD8AAAC1AAAAAAA='};const extracted=await api(client,'/transcripts/extract',body);assert.equal(extracted.response.status,200);assert.match(extracted.data.transcript,/Approved invoice totals stay fixed/);assert.equal(f.source.posts.length,0);assert.equal((await api(client,'/transcripts/extract',{...body,base64:'invalid'})).response.status,400);f.source.membership=[];assert.equal((await api(client,'/transcripts/extract',body)).response.status,403)}finally{await f.close()}})

test('wiki mutations bind the session identity, require current project membership and reject cross-project actions',async()=>{
 const f=await fixture();try{
  const client=await member(f),body={actorId:'operator-forged',projectId:'other',pageId:'wiki:1',expectedRevision:2,sections:[]}
  assert.equal((await api(client,'/projects/pilot/wiki/edit',body)).response.status,200)
  assert.equal(f.source.decisions[0].actorId,'member:member@example.test');assert.equal(f.source.decisions[0].projectId,undefined)
  assert.equal((await api(client,'/projects/other/wiki/edit',body)).response.status,403)
  f.source.membership=[]
  assert.equal((await api(client,'/projects/pilot/wiki/retract',{sourceKey:'source',reason:'Withdraw'})).response.status,403)
  assert.equal(f.source.decisions.length,1)
 }finally{await f.close()}
})


test('source expansion replaces forged actors and rechecks membership after the upstream read',async()=>{
 const f=await fixture();try{
  const client=await member(f),key='a'.repeat(64),path=`/api/member/projects/pilot/sources/${key}?actorId=forged&offset=10&length=40&version=one`
  const read=()=>fetch(client.origin+path,{headers:{cookie:client.cookie}})
  const response=await read();assert.equal(response.status,200);assert.equal((await response.json()).text,'Original source context.')
  assert.deepEqual(f.source.expansions[0],{actorId:'member:member@example.test',offset:'10',length:'40',version:'one'})
  f.source.revokeDuringExpansion=true;assert.equal((await read()).status,403)
  assert.equal((await read()).status,403);assert.equal(f.source.expansions.length,2)
 }finally{await f.close()}
})

test('first-use HTTP actions require the member session and CSRF, reject forged success, and hide runs after membership revocation',async()=>{
 const f=await fixture()
 try{
  const client=await member(f),body={kind:'knowledge',projectId:'pilot',nonce:'first-use-http'}
  const denied=await fetch(client.origin+'/api/member/first-use/start',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:JSON.stringify(body)})
  assert.equal(denied.status,403)
  const created=await api(client,'/first-use/start',body);assert.equal(created.response.status,200);assert.match(created.data.id,/^[a-f0-9]{64}$/)
  assert.equal((await api(client,'/first-use/start',body)).data.id,created.data.id)
  const checked=await api(client,`/first-use/${created.data.id}/check`,{passed:true,status:'tested',actorId:'forged@example.test'})
  assert.equal(checked.response.status,200);assert.equal(checked.data.passed,false)
  assert.equal((await api(client,'/first-use?projectId=pilot')).data.runs[0].status,'pending')
  f.source.membership=[]
  assert.equal((await api(client,'/first-use?projectId=pilot')).response.status,403)
  assert.deepEqual((await api(client,'/first-use')).data.runs,[])
 }finally{await f.close()}
})


test('shared task proposals and comments derive actor identity from the member session and require current access plus CSRF',async()=>{
 const f=await fixture()
 try{
  const client=await member(f),payload={projectId:'pilot',eventId:'comment',actorId:'member:forged@example.test',scopeHash:'scope-1',body:'Synthetic shared discussion'}
  const denied=await fetch(client.origin+'/api/member/features/feature-1/comments',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:JSON.stringify(payload)});assert.equal(denied.status,403);assert.equal(f.source.decisions.length,0)
  const comment=await api(client,'/features/feature-1/comments',payload);assert.equal(comment.response.status,200);assert.equal(f.source.decisions[0].actorId,'member:member@example.test');assert.equal(f.source.decisions[0].body,payload.body)
  const task=await api(client,'/tasks',{projectId:'pilot',eventId:'proposal',actorId:'forged',title:'New behavior',description:'Synthetic requirements',criteria:'Works with selected input',design:'A proposed design'});assert.equal(task.response.status,202);assert.equal(f.source.decisions[1].actorId,'member:member@example.test');assert.equal(f.source.decisions[1].scope.artifacts[0].authorId,'member:member@example.test')
  f.source.membership=[];assert.equal((await api(client,'/features/feature-1/comments',{...payload,eventId:'revoked'})).response.status,403);assert.equal(f.source.decisions.length,2)
 }finally{await f.close()}
})

test('starting a reviewed plan forwards only the review digest and signed-in project approver',async()=>{
  const f=await fixture()
  try {
    const client=await member(f),path='/projects/pilot/plans/plan-fixture/start',digest='a'.repeat(64)
    assert.equal((await api(client,path,{digest:'old'})).response.status,400)
    assert.equal((await api(client,'/projects/other/plans/plan-fixture/start',{digest})).response.status,403)
    const started=await api(client,path,{digest,actorId:'forged',projectId:'other',tasks:['unreviewed']})
    assert.equal(started.response.status,200)
    assert.deepEqual(started.data,{planId:'plan-fixture',taskCount:10,queued:true})
    assert.deepEqual(f.source.decisions,[{actorId:'member:member@example.test',digest}])
    f.source.membership=[]
    assert.equal((await api(client,path,{digest})).response.status,403)
    assert.equal(f.source.decisions.length,1)
  } finally {await f.close()}
})


test('starting a standalone task binds the project, session member and reviewed design',async()=>{
  const f=await fixture()
  try {
    const client=await member(f),path='/projects/pilot/tasks/task-fixture/start',digest='b'.repeat(64)
    assert.equal((await api(client,path,{digest:'invalid'})).response.status,400)
    assert.equal((await api(client,'/projects/other/tasks/task-fixture/start',{digest})).response.status,403)
    const result=await api(client,path,{digest,actorId:'forged',projectId:'other',permissions:['write']})
    assert.equal(result.response.status,200)
    assert.deepEqual(result.data,{featureId:'task-fixture',queued:true})
    assert.deepEqual(f.source.decisions,[{actorId:'member:member@example.test',digest}])
    f.source.membership=[]
    assert.equal((await api(client,path,{digest})).response.status,403)
  } finally {await f.close()}
})
