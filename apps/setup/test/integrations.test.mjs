import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { attendeeGuidance, listAttendeeCalendars, probeDocker, probeIntegration } from '../lib/integrations.mjs'

const servers=[]
afterEach(async()=>{for(const server of servers.splice(0)){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}})
async function fixture(handler) {
  const calls=[];const server=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;calls.push({url:req.url,headers:req.headers,raw});try {const result=await handler(req,raw,calls);if(!res.writableEnded){res.writeHead(result?.status||200,{'Content-Type':'application/json',...(result?.headers||{})});res.end(JSON.stringify(result?.body??result))}}catch{res.writeHead(500).end('{}')}})
  servers.push(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return {url:`http://127.0.0.1:${server.address().port}`,calls}
}
test('Docker probe invokes an argv-only read and never returns process errors',async()=>{
  assert.equal((await probeDocker({execFile:async(binary,args)=>{assert.equal(binary,'docker');assert.deepEqual(args,['info','--format','{{.ServerVersion}}']);return {stdout:'28.0.1\n'}}})).status,'connected')
  const result=await probeDocker({execFile:async()=>{throw new Error('fixture-password')}});assert.equal(result.status,'error');assert.doesNotMatch(JSON.stringify(result),/fixture-password/)
})
test('models probe checks actual catalog and blocks an absent selected model without spending inference',async()=>{
  const f=await fixture(()=>({data:[{id:'fixture-model'}]}));const env={COORDINATOR_LLM_BASE_URL:f.url,COORDINATOR_LLM_API_KEY:'fixture-model-key',COORDINATOR_LLM_MODEL:'fixture-model'}
  const good=await probeIntegration('models',env);assert.equal(good.status,'connected');assert.equal(good.details.inferenceVerified,false);assert.equal(f.calls[0].url,'/models');assert.equal(f.calls[0].headers.authorization,'Bearer fixture-model-key')
  const missing=await probeIntegration('models',{...env,COORDINATOR_LLM_MODEL:'missing'});assert.equal(missing.status,'incomplete');assert.equal(missing.details.selectedModelAdvertised,false)
  assert.doesNotMatch(JSON.stringify(good),/fixture-model-key/)
})
test('native OpenAI credentials never follow a custom endpoint',async()=>{
  let calls=0;const f=await fixture(()=>{calls++;return {data:[]}})
  const result=await probeIntegration('models',{SARAH_PROVIDER:'openai',SARAH_BASE_URL:f.url,OPENAI_API_KEY:'fixture-private-provider-key'});assert.equal(result.status,'incomplete');assert.equal(calls,0)
})
test('Slack discovers actual people and channels and rejects a different team',async()=>{
  const f=await fixture(req=>{if(req.url==='/api/auth.test')return {ok:true,team_id:'T-fixture',team:'Fixture',user_id:'U-bot'};if(req.url==='/api/users.list')return {ok:true,members:[{id:'U-owner',real_name:'Owner',profile:{email:'owner@example.test'}},{id:'U-bot',is_bot:true},{id:'U-old',deleted:true}],response_metadata:{}};return {ok:true,channels:[{id:'C-one',name:'project',is_member:true}],response_metadata:{}}})
  const env={SLACK_BASE_URL:f.url+'/api',SLACK_BOT_TOKEN:'fixture-slack-token',SLACK_TEAM_ID:'T-fixture'}
  const result=await probeIntegration('slack',env);assert.equal(result.status,'connected');assert.deepEqual(result.choices.users,[{id:'U-owner',label:'Owner',name:'',email:'owner@example.test'}]);assert.equal(result.choices.channels[0].id,'C-one');assert.equal(f.calls.length,3);assert.ok(f.calls.every(call=>!call.url.includes('fixture-slack-token')))
  const bad=await probeIntegration('slack',{...env,SLACK_TEAM_ID:'T-other'});assert.equal(bad.details.code,'workspace_mismatch');assert.doesNotMatch(JSON.stringify(result),/fixture-slack-token/)
})
test('Huly uses the actual MCP read schema and authority native IDs, never display identifiers as IDs',async()=>{
  const f=await fixture((req,raw)=>{
    if(req.url==='/v1/projects')return {projects:[{projectId:'native-project-id',identifier:'FIX',name:'Fixture'}]}
    const rpc=JSON.parse(raw);let result
    if(rpc.method==='initialize')result={protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'fixture',version:'0.55.0'}}
    else if(rpc.method==='notifications/initialized')return {status:202,body:null}
    else if(rpc.method==='tools/list')result={tools:[{name:'list_projects',inputSchema:{type:'object',properties:{},additionalProperties:false}},{name:'get_project',inputSchema:{type:'object',properties:{project:{type:'string'}},required:['project'],additionalProperties:false}}]}
    else if(rpc.params.name==='get_project') {assert.deepEqual(rpc.params.arguments,{project:'FIX'});result={structuredContent:{result:{identifier:'FIX',name:'Fixture',defaultStatus:'Backlog',statuses:['Backlog','In Progress','Done']}}}}
    else {assert.equal(rpc.params.name,'list_projects');assert.deepEqual(rpc.params.arguments,{});result={structuredContent:{result:{result:{projects:[{identifier:'FIX',name:'Fixture'}],total:1}}}}}
    return {headers:{'mcp-session-id':'fixture-session'},body:{jsonrpc:'2.0',id:rpc.id,result}}
  })
  const env={HULY_MCP_URL:f.url+'/mcp',HULY_URL:'https://space.example.test',HULY_WORKSPACE:'fixture',HULY_TOKEN:'fixture-account',HULY_MCP_TOKEN:'fixture-gate',KNOWLEDGE_AUTHORITY_URL:f.url,KNOWLEDGE_AUTHORITY_SECRET:'fixture-authority'}
  const result=await probeIntegration('huly',env,{allowInsecureHttp:true});assert.equal(result.status,'connected');assert.equal(result.choices.projects[0].id,'native-project-id');assert.equal(result.details.foundationAccountVerified,false);assert.deepEqual(result.choices.projects[0].statuses,['Backlog','In Progress','Done'])
  assert.equal(f.calls.find(call=>call.url==='/mcp').headers['x-huly-token'],'fixture-account');assert.doesNotMatch(JSON.stringify(result),/fixture-account|fixture-gate|fixture-authority/)
})
test('Attendee calendar pagination cannot forward project credentials to another origin',async()=>{
  const f=await fixture(()=>({results:[],next:'https://other.example.test/api/v1/calendars?page=2'}))
  await assert.rejects(listAttendeeCalendars({ATTENDEE_BASE_URL:f.url,ATTENDEE_API_KEY:'fixture-attendee'}),{code:'invalid_response'})
  assert.equal(f.calls.length,1)
})
test('Attendee guidance distinguishes configured meetings from unverified delivery',()=>{
  const value=attendeeGuidance({ATTENDEE_BASE_URL:'https://api.example.test',ATTENDEE_DASHBOARD_URL:'https://console.example.test',ATTENDEE_PROJECT_ID:'proj_fixture',CALENDAR_ID:'cal_fixture',CALENDAR_ACCOUNT_EMAIL:'bot@example.test',CALENDAR_SCHEDULING:'true',CALENDAR_ACCOUNT_DEDICATED:'true',ATTENDEE_WEBHOOK_CONFIGURED:'true',ATTENDEE_WEBHOOK_SECRET:'fixture-signing',MEETING_INGEST_PUBLIC_URL:'https://meetings.example.test'})
  assert.equal(value.webhookDashboardUrl,'https://console.example.test/projects/proj_fixture/webhooks/');assert.equal(value.webhookUrl,'https://meetings.example.test/webhooks/attendee/bot-state-change');assert.equal(value.meetingsConfigured,true);assert.equal(value.webhookDeliveryVerified,false);assert.doesNotMatch(JSON.stringify(value),/fixture-signing/)
})
test('both model cards require their own credentials and route native provider keys independently',async()=>{
 const seen=[];const env={NESTERAI_MODELS_SHARED:'false',SARAH_MODEL_PROVIDER:'openai',SARAH_MODEL:'sarah-model',SARAH_BASE_URL:'https://api.openai.com/v1',OPENAI_API_KEY:'fixture-sarah-key',COORDINATOR_LLM_PROVIDER:'anthropic',COORDINATOR_LLM_MODEL:'claude-model',COORDINATOR_LLM_BASE_URL:'https://api.anthropic.com/v1',COORDINATOR_PROVIDER_API_KEY:'fixture-nester-key'}
 const options={fetchClient:async(url,init)=>{seen.push({url:String(url),headers:new Headers(init.headers)});return Response.json({data:[{id:String(url).includes('anthropic')?'claude-model':'sarah-model'}]})}}
 assert.equal((await probeIntegration('models',env,options)).status,'connected');assert.equal(seen[0].headers.get('authorization'),'Bearer fixture-sarah-key');assert.equal(seen[1].headers.get('x-api-key'),'fixture-nester-key');assert.equal(seen[1].headers.get('authorization'),null)
 const missing=await probeIntegration('models',{...env,COORDINATOR_PROVIDER_API_KEY:''},options);assert.equal(missing.status,'incomplete');assert.match(missing.message,/NesterAI/);assert.doesNotMatch(JSON.stringify(missing),/fixture-sarah-key/)
})
test('Claude model checks read the whole catalog, accept aliases and explain key or model problems',async()=>{
 const env={NESTERAI_CAPABILITIES:'knowledge',COORDINATOR_LLM_PROVIDER:'anthropic',COORDINATOR_LLM_MODEL:'claude-late-model',COORDINATOR_LLM_BASE_URL:'https://api.anthropic.com/v1',COORDINATOR_PROVIDER_API_KEY:'fixture-claude-key'}
 const page=Array.from({length:20},(_,index)=>({id:`claude-early-${index}`,display_name:`Early ${index}`}))
 const seen=[];const catalog=async(url)=>{seen.push(String(url));const parsed=new URL(String(url));if(parsed.pathname==='/v1/models')return Response.json({data:parsed.searchParams.get('limit')==='1000'?[...page,{id:'claude-late-model'}]:page,has_more:parsed.searchParams.get('limit')!=='1000'});if(parsed.pathname==='/v1/models/claude-alias')return Response.json({id:'claude-alias-20261101'});return Response.json({type:'error',error:{type:'not_found_error',message:'fixture-detail'}},{status:404})}
 assert.equal((await probeIntegration('models',env,{fetchClient:catalog})).status,'connected');assert.match(seen[0],/limit=1000/)
 assert.equal((await probeIntegration('models',{...env,COORDINATOR_LLM_MODEL:'claude-alias'},{fetchClient:catalog})).status,'connected')
 const unknown=await probeIntegration('models',{...env,COORDINATOR_LLM_MODEL:'Claude Opus'},{fetchClient:catalog});assert.equal(unknown.status,'incomplete');assert.match(unknown.message,/no model “Claude Opus”.*claude-early-0/);assert.doesNotMatch(JSON.stringify(unknown),/fixture-detail|fixture-claude-key/)
 const rejected=await probeIntegration('models',env,{fetchClient:async()=>Response.json({type:'error',error:{type:'authentication_error',message:'fixture-detail'}},{status:401})});assert.equal(rejected.status,'incomplete');assert.match(rejected.message,/rejected NesterAI’s API key/)
})
test('subscription probes use account catalogs for both agents without any API-key fallback',async()=>{
 const env={NESTERAI_MODELS_SHARED:'false',SARAH_MODEL:'subscription-model',SARAH_AUTH_MODE:'chatgpt_subscription',COORDINATOR_LLM_MODEL:'subscription-model',COORDINATOR_AUTH_MODE:'chatgpt_subscription'},roles=[]
 const options={modelAccounts:{models:async role=>{roles.push(role);return[{id:'subscription-model'}]}},fetchClient:()=>{throw new Error('Unexpected API-key fallback')}}
 assert.equal((await probeIntegration('models',env,options)).status,'connected');assert.deepEqual(roles,['sarah','nesterai']);roles.length=0
 assert.equal((await probeIntegration('models',{...env,NESTERAI_MODELS_SHARED:'true'},options)).status,'connected');assert.deepEqual(roles,['sarah','sarah'])
 assert.equal((await probeIntegration('models',env,{...options,modelAccounts:undefined})).status,'incomplete')
})
test('NesterAI-owned sharing verifies the NesterAI subscription for both agent routes',async()=>{
 const roles=[],env={NESTERAI_MODELS_SHARED:'true',NESTERAI_MODELS_SHARED_FROM:'nesterai',SARAH_MODEL:'plan-model',SARAH_AUTH_MODE:'chatgpt_subscription',COORDINATOR_LLM_MODEL:'plan-model',COORDINATOR_AUTH_MODE:'chatgpt_subscription'}
 const result=await probeIntegration('models',env,{modelAccounts:{models:async role=>{roles.push(role);return[{id:'plan-model'}]}}})
 assert.equal(result.status,'connected');assert.deepEqual(roles,['nesterai','nesterai'])
})
