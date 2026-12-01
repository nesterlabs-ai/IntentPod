import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {randomBytes,createHmac} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {startCoordinator} from '../services/coordinator/dist/src/main.js'
import {createMemberCapture} from '../services/meeting-ingest/dist/src/member-capture.js'
import {createMeetingIngestService} from '../services/meeting-ingest/dist/src/service.js'
import {AttendeeAdapter,FileIdempotencyStore} from '@nester/attendee'
import {startSetupServer} from '../apps/setup/server.mjs'
import {startMemberServer} from '../apps/member-portal/server.mjs'

const execute=promisify(execFile),directory=await mkdtemp(join(tmpdir(),'nesterai-mcp-evaluation-'))
const email='member@example.test',actor=`member:${email}`,mcpSecret=randomBytes(24).toString('hex')
const state={allowed:true,tasks:new Map(),comments:[],bots:[],assignments:new Map(),calls:[],transcriptReads:0,unexpected:[]}
const stages=[],report={kind:'provider-neutral-mcp-connected-evaluation',startedAt:new Date().toISOString(),externalSystems:'Real PostgreSQL, coordinator, encrypted connection store, setup HTTP API, member portal and meeting ingest. Local MCP, model, Hermes and capture HTTP fixtures; no real Jira/Huly/Slack or model calls.',stages}
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${server.address().port}`))})
const close=server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)})
const schema=properties=>({type:'object',properties:Object.fromEntries(Object.entries(properties).map(([name,type])=>[name,{type}])),required:Object.keys(properties),additionalProperties:false})
const tools=[
  {name:'jira_projects',inputSchema:schema({})},
  {name:'jira_permission',inputSchema:schema({email:'string',project:'string',action:'string'})},
  {name:'jira_issue',inputSchema:schema({project:'string',key:'string'})},
  {name:'jira_find',inputSchema:schema({project:'string',correlation:'string'})},
  {name:'jira_create',inputSchema:schema({project:'string',summary:'string',description:'string',correlation:'string'})},
  {name:'jira_update',inputSchema:schema({project:'string',key:'string',status:'string',version:'string'})},
  {name:'jira_comment',inputSchema:schema({project:'string',key:'string',body:'string'})},
  {name:'jira_comments',inputSchema:schema({project:'string',key:'string'})}
]
const mapping={tools:{
  listProjects:{name:'jira_projects',arguments:{},resultPath:'projects'},
  checkAccess:{name:'jira_permission',arguments:{email:'{{email}}',project:'{{projectId}}',action:'{{action}}'}},
  getTask:{name:'jira_issue',arguments:{project:'{{projectId}}',key:'{{taskId}}'},resultPath:'issue'},
  findTasks:{name:'jira_find',arguments:{project:'{{projectId}}',correlation:'{{correlationId}}'},resultPath:'issues'},
  createTask:{name:'jira_create',arguments:{project:'{{projectId}}',summary:'{{title}}',description:'{{description}}',correlation:'{{correlationId}}'},resultPath:'issue'},
  updateTask:{name:'jira_update',arguments:{project:'{{projectId}}',key:'{{taskId}}',status:'{{state}}',version:'{{expectedRevision}}'},resultPath:'issue'},
  addComment:{name:'jira_comment',arguments:{project:'{{projectId}}',key:'{{taskId}}',body:'{{body}}'}},
  listComments:{name:'jira_comments',arguments:{project:'{{projectId}}',key:'{{taskId}}'},resultPath:'comments'}
},task:{id:'key',projectId:'fields.project.key',title:'fields.summary',description:'fields.description',state:'fields.status.name',revision:'version',correlationId:'correlation'},project:{id:'key',name:'name',workspaceId:'workspace'},access:{allowed:'allowed',email:'email',projectId:'project',action:'action'},comment:{body:'body',taskId:'key',projectId:'project'}}
const workStates=['awaiting_approval','ready','running','blocked','in_review','accepted','released','pause_requested','paused','cancel_requested','cancelled']
const stateMap=Object.fromEntries(workStates.map(value=>[value,value]))
let fixture,setup,portal,coordinator,ingest,env
try{
  fixture=createServer(async(req,res)=>{
    const send=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value))}
    try{
      const url=new URL(req.url,'http://fixture');let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw||'{}')
      if(url.pathname==='/mcp'){
        assert.equal(req.headers.authorization,`Bearer ${mcpSecret}`)
        if(body.method==='notifications/initialized'){res.writeHead(202).end();return}
        const rpc=result=>send(200,{jsonrpc:'2.0',id:body.id,result})
        if(body.method==='initialize'){rpc({protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'jira-shaped-fixture',version:'1'}});return}
        if(body.method==='tools/list'){rpc({tools});return}
        assert.equal(body.method,'tools/call');const {name,arguments:args}=body.params;state.calls.push({name,args})
        let result
        if(name==='jira_projects')result={projects:[{key:'PAY',name:'Payments',workspace:'acme'}]}
        else if(name==='jira_permission')result={allowed:state.allowed&&args.email===email&&args.project==='PAY',...args}
        else if(name==='jira_issue')result={issue:state.tasks.get(args.key)??null}
        else if(name==='jira_find')result={issues:[...state.tasks.values()].filter(task=>task.fields.project.key===args.project&&task.correlation===args.correlation)}
        else if(name==='jira_create'){const task={key:`PAY-${state.tasks.size+1}`,fields:{project:{key:args.project},summary:args.summary,description:args.description,status:{name:'awaiting_approval'}},version:'1',correlation:args.correlation};state.tasks.set(task.key,task);result={issue:task}}
        else if(name==='jira_update'){const task=state.tasks.get(args.key);assert.equal(task.version,args.version);task.fields.status.name=args.status;task.version=String(Number(task.version)+1);result={issue:task}}
        else if(name==='jira_comment'){result={id:`comment-${state.comments.length+1}`,...args};state.comments.push(result)}
        else if(name==='jira_comments')result={comments:state.comments.filter(comment=>comment.key===args.key&&comment.project===args.project)}
        else throw new Error('Unexpected MCP tool')
        rpc({structuredContent:result,content:[]});return
      }
      if(url.pathname==='/v1/chat/completions'){
        const input=JSON.parse(body.messages[1].content)
        assert.equal(input.projectContext.externalStatus,'unconfigured')
        assert.equal(input.project.approvalMode,'four_gates')
        const feature = {
          title:'Export totals',description:'Add invoice totals export.',
          acceptanceCriteria:['Export contains each invoice total.'],sourceIds:[input.sources[0].id],
          artifacts:[
            {kind:'design',title:'Export format',content:'Include the invoice reference and total in each exported row.'},
            {kind:'plan',title:'Implement and check the export',content:'Add the export and verify its rows against the source invoices.'}
          ]
        }
        send(200,{choices:[{message:{content:JSON.stringify({features:[feature]})}}]});return
      }
      if(url.pathname==='/v1/projects/payments/base'){send(200,{projectId:'payments',baseRevision:'a'.repeat(40)});return}
      if(url.pathname==='/v1/assignments'&&req.method==='POST'){const receipt={assignmentId:body.id,externalTaskId:`fixture:${body.id}`,state:'queued'};state.assignments.set(body.id,receipt);send(200,receipt);return}
      if(url.pathname.startsWith('/v1/assignments/')){const id=decodeURIComponent(url.pathname.split('/')[3]);const receipt=state.assignments.get(id)??null;send(200,url.pathname.endsWith('/status')&&receipt?{...receipt,state:'running'}:receipt);return}
      if(url.pathname==='/api/v1/bots'&&req.method==='POST'){const bot={...body,id:`bot-${state.bots.length+1}`,state:'ended',events:[{type:'joined_meeting',created_at:'2026-11-02T00:00:00Z'},{type:'meeting_ended',created_at:'2026-11-02T00:10:00Z'}]};state.bots.push(bot);send(201,bot);return}
      if(url.pathname==='/api/v1/bots'){send(200,{results:state.bots,next:null});return}
      const botMatch=/^\/api\/v1\/bots\/([^/]+)(\/transcript)?$/.exec(url.pathname)
      if(botMatch){const bot=state.bots.find(bot=>bot.id===botMatch[1]);if(botMatch[2]){state.transcriptReads++;send(200,[{speaker_name:'Member',timestamp_ms:Date.parse('2026-11-02T00:01:00Z'),transcription:'Please export invoice totals.'}])}else send(200,bot);return}
      state.unexpected.push(url.pathname);send(404,{})
    }catch{send(500,{error:'fixture_failed'})}
  })
  const fixtureUrl=await listen(fixture)
  setup=await startSetupServer({sourceRoot:resolve('.'),configDirectory:join(directory,'installation'),port:0})
  env=(await setup.store.load()).env
  Object.assign(env,{MEMBER_PORTAL_STATE_DIRECTORY:join(directory,'members'),COORDINATOR_CONNECTIONS_DIRECTORY:join(directory,'connections'),COORDINATOR_DATABASE_URL:process.env.DELIVERY_TEST_DATABASE_URL??'postgresql://nesterai:nesterai-local-test@127.0.0.1:55439/nesterai',COORDINATOR_NAMESPACE:`mcp-${randomBytes(8).toString('hex')}`,COORDINATOR_LLM_BASE_URL:`${fixtureUrl}/v1`,COORDINATOR_LLM_API_KEY:'fixture-model',COORDINATOR_LLM_MODEL:'fixture',COORDINATOR_MEMBER_ACTORS_ENABLED:'true',COORDINATOR_POLL_INTERVAL_MS:'3600000',HERMES_BRIDGE_URL:fixtureUrl,ATTENDEE_BASE_URL:fixtureUrl,ATTENDEE_API_KEY:'fixture-capture',MEMBER_MEETING_CAPTURE_ENABLED:'true'})
  portal=await startMemberServer({env,host:'127.0.0.1',port:0,loadOperatorConfig:async()=>env})
  env.MEMBER_PORTAL_INTERNAL_URL=portal.origin
  coordinator=await startCoordinator({...env,COORDINATOR_PORT:'0',COORDINATOR_PROJECTS_FILE:env.NESTERAI_PROJECTS_FILE})
  env.COORDINATOR_PORT=String(coordinator.port);env.COORDINATOR_INTERNAL_URL=`http://127.0.0.1:${coordinator.port}`
  await setup.store.saveEnvPatch({COORDINATOR_PORT:env.COORDINATOR_PORT,MEMBER_PORTAL_PORT:String(portal.port)})
  const capture=createMemberCapture({token:env.MEMBER_PORTAL_INTERNAL_TOKEN,coordinatorUrl:env.COORDINATOR_INTERNAL_URL,coordinatorToken:env.COORDINATOR_INTERNAL_TOKEN,stateFile:join(directory,'capture.json')})
  const adapter=new AttendeeAdapter({baseUrl:fixtureUrl,apiKey:'fixture-capture'},capture,{idempotencyStore:new FileIdempotencyStore(join(directory,'completed.json')),acceptBot:capture.acceptBot,now:()=>Date.parse('2026-11-02T01:00:00Z')})
  ingest=createMeetingIngestService({webhookSecret:'fixture-signing-key',host:'127.0.0.1',port:0,pollIntervalMs:0,maxBodyBytes:100000},adapter,{info(){},error(){}},undefined,undefined,undefined,undefined,undefined,undefined,capture.boundary)
  env.MEETING_INGEST_INTERNAL_URL=await ingest.start()
  const internal=async(path,body)=>{const response=await fetch(env.COORDINATOR_INTERNAL_URL+path,{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert.ok(response.ok,`${path}: ${JSON.stringify(value)}`);return value}
  assert.equal((await internal('/v1/status')).projects,0);stages.push('coordinator and member portal start with no project or Huly/Space credentials')
  const login=await fetch(`${setup.origin}/api/setup/session`,{method:'POST',headers:{origin:setup.origin,authorization:`Bearer ${new URL(setup.url).hash.slice(7)}`}});assert.equal(login.status,200)
  const setupSession=await login.json(),setupCookie=login.headers.get('set-cookie').split(';')[0]
  const operator=async(path,body)=>{const response=await fetch(setup.origin+'/api/setup'+path,{method:body===undefined?'GET':'POST',headers:{origin:setup.origin,cookie:setupCookie,'x-csrf-token':setupSession.csrfToken,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert.ok(response.ok,`${path}: ${JSON.stringify(value)}`);return value}
  const connection={id:'jira',name:'Existing Jira MCP',endpoint:fixtureUrl+'/mcp',allowInsecureHttp:true,headers:{authorization:`Bearer ${mcpSecret}`}}
  await operator('/mcp/connections',connection)
  assert.equal((await operator('/mcp/connections/jira/discover',{})).tools.length,tools.length)
  await operator('/mcp/connections',{...connection,mapping,stateMap})
  assert.equal((await operator('/mcp/connections/jira/test',{})).ready,true)
  assert.equal(state.tasks.size,0)
  assert.equal(JSON.stringify(await operator('/mcp/connections')).includes(mcpSecret),false)
  stages.push('operator UI API discovers MCP tools, saves encrypted mappings, and verifies capabilities without board writes')
  const repository=join(directory,'repository');await mkdir(repository)
  await execute('git',['init','--initial-branch=main','--',repository]);await writeFile(join(repository,'README.md'),'Disposable project fixture.\n');await execute('git',['-C',repository,'add','README.md']);await execute('git',['-C',repository,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture'])
  let operation=(await operator('/project',{id:'payments',name:'Payments',connectionId:'jira',boardProvider:'mcp',workspaceId:'acme',boardProjectId:'PAY',repository,communicationProvider:'portal',channelId:'portal:payments',approverIds:[actor],reviewerIds:['member:reviewer@example.test']})).operation
  const deadline=Date.now()+30000
  while(!['succeeded','failed'].includes(operation.status)){assert.ok(Date.now()<deadline,'Project operation timed out');await new Promise(resolve=>setTimeout(resolve,50));operation=(await operator('/deploy/status')).operation}
  assert.equal(operation.status,'succeeded',operation.message)
  assert.equal((await internal('/v1/projects')).projects[0].board.connectionId,'jira')
  stages.push('project repository and MCP board are linked through setup after startup, without redeploying')
  const invitation=(await operator('/members/invitations',{email,projectIds:['payments'],expiresInHours:24}))
  const privateLink=new URL(invitation.inviteUrl),token=new URLSearchParams(privateLink.hash.slice(1)).get('invite')??new URLSearchParams(privateLink.hash.slice(1)).get('token')
  const exchange=await fetch(portal.origin+'/api/member/session',{method:'POST',headers:{origin:portal.origin,'content-type':'application/json'},body:JSON.stringify({token})});assert.equal(exchange.status,200)
  const session=await exchange.json(),cookie=exchange.headers.get('set-cookie').split(';')[0]
  const member=async(path,body,expected=200)=>{const response=await fetch(portal.origin+'/api/member'+path,{method:body===undefined?'GET':'POST',headers:{origin:portal.origin,cookie,'x-csrf-token':session.csrfToken,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert.equal(response.status,expected,`${path}: ${JSON.stringify(value)}`);return value}
  assert.equal((await member('/state')).projects[0].id,'payments')
  const transcript={projectId:'payments',title:'Planning',nonce:'one',transcript:'Please export invoice totals.'}
  await member('/transcripts',transcript,202);await member('/transcripts',transcript,202)
  for(let count=0;count<6;count++)await internal('/v1/process',{})
  const view=await member('/projects/payments/features')
  const feature=view.features[0];assert.ok(feature);assert.equal(state.tasks.size,1)
  const review=view.workspace.taskStarts.find(item=>item.featureId===feature.id)
  assert.ok(review)
  assert.equal(review.task.scopeHash,feature.currentScopeHash)
  assert.deepEqual(review.task.missingGates,['design','plan','access','go_ahead'])
  assert.equal(state.assignments.size,0)
  await member(`/projects/payments/tasks/${encodeURIComponent(feature.id)}/start`,{digest:review.digest})
  for(let count=0;count<4;count++)await internal('/v1/process',{})
  assert.equal(state.assignments.size,1)
  assert.ok(state.calls.some(call=>call.name==='jira_create'));assert.ok(state.calls.some(call=>call.name==='jira_update'));assert.ok(state.calls.some(call=>call.name==='jira_comment'))
  stages.push('member transcript -> durable planning -> MCP task -> human approval -> Hermes fixture; all board actions use tools/call')
  await member('/meetings',{projectId:'payments',title:'Planning',nonce:'capture-one',meetingUrl:'https://meet.google.com/abc-defg-hij',hostPermissionConfirmed:true},202)
  const webhook=JSON.stringify({bot_id:state.bots[0].id,trigger:'bot.state_change',data:{new_state:'ended'}})
  const webhookResponse=await fetch(env.MEETING_INGEST_INTERNAL_URL+'/webhooks/attendee/bot-state-change',{method:'POST',headers:{'content-type':'application/json','x-attendee-signature':createHmac('sha256','fixture-signing-key').update(webhook).digest('hex')},body:webhook});assert.equal(webhookResponse.status,200)
  for(let count=0;count<6;count++)await internal('/v1/process',{})
  assert.equal(state.tasks.size,2);assert.equal(state.transcriptReads,1)
  stages.push('confirmed capture webhook enters coordinator custody and creates a second task via MCP without Huly document APIs')
  state.allowed=false
  assert.equal((await member('/state')).projects.length,0)
  await member('/transcripts',{...transcript,nonce:'revoked'},403)
  const previously=state.calls.filter(call=>['jira_create','jira_update','jira_comment'].includes(call.name)).length
  await member('/meetings',{projectId:'payments',nonce:'revoked',title:'Blocked',meetingUrl:'https://meet.google.com/abc-defg-hij',hostPermissionConfirmed:true},403)
  assert.equal(state.calls.filter(call=>['jira_create','jira_update','jira_comment'].includes(call.name)).length,previously)
  assert.equal(state.bots.length,1);assert.deepEqual(state.unexpected,[])
  stages.push('live MCP permission revocation removes project reads and prevents new meeting or work submissions')
  const encrypted=await readFile(join(env.COORDINATOR_CONNECTIONS_DIRECTORY,'connections.json'),'utf8');assert.equal(encrypted.includes(mcpSecret),false)
  await coordinator.close();coordinator=undefined
  coordinator=await startCoordinator({...env,COORDINATOR_PORT:'0',COORDINATOR_PROJECTS_FILE:env.NESTERAI_PROJECTS_FILE});env.COORDINATOR_PORT=String(coordinator.port);env.COORDINATOR_INTERNAL_URL=`http://127.0.0.1:${coordinator.port}`
  assert.equal((await internal('/v1/connections')).connections.length,1);assert.equal((await internal('/v1/projects')).projects.length,1)
  stages.push('encrypted connection and registered project survive a coordinator restart')
  report.passed=true;report.finishedAt=new Date().toISOString()
}finally{await ingest?.stop();await coordinator?.close();await portal?.close();await setup?.close();if(fixture)await close(fixture)}
const output=resolve(process.argv[2]??'.data/evidence/mcp-delivery.json');await mkdir(resolve(output,'..'),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:report.passed,report:output,stages:stages.length}))
