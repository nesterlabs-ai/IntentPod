import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PostgresWorkflowStore } from '@nester/workflow-store'
import { HulyMcpBoardAdapter, createHttpBoardAuthority } from '@nester/board-mcp'
import { HermesExecutionAdapter } from '@nester/execution-hermes'
import { SlackCommunicationAdapter } from '@nester/communication'
import { DeliveryCoordinator, createCoordinatorService, OpenAICompatibleScopePlanner } from '../services/coordinator/dist/src/index.js'
import { createSlackConnectorService } from '../services/slack-connector/dist/src/service.js'
import { InMemoryDeliveryStore } from '../services/slack-connector/dist/src/slack-events.js'
import { FileSlackInbox } from '../services/slack-connector/dist/src/durable-inbox.js'
import { createDeliveryInteractionRuntime } from '../services/slack-connector/dist/src/delivery-runtime.js'

const database=process.env.DELIVERY_TEST_DATABASE_URL ?? 'postgresql://nesterai:nesterai-local-test@127.0.0.1:55439/nesterai'
let hermes=JSON.parse(process.env.HERMES_TEST_COMMAND ?? '["hermes"]')
const live=process.argv.includes('--live-models')
const gatewayWorker=process.argv.includes('--gateway-worker')
if(gatewayWorker&&!live)throw new Error('--gateway-worker requires --live-models')
const root=resolve('.'), directory=await realpath(await mkdtemp(join(tmpdir(),'nesterai-delivery-e2e-')))
const servers=[], processes=[], report={kind:'local-integration',externalSystems:'HTTP fixtures for Huly MCP, Slack, membership and planning; real PostgreSQL, Hermes CLI, bridge, coordinator and Git',worker:'deterministic fixture implementation; no live model or customer channel',directory,stages:[]}
let liveProvider
if(live){
  const env=Object.fromEntries((await readFile('.env','utf8')).split('\n').map(line=>/^\s*([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)).filter(Boolean).map(match=>[match[1],match[2].trim().replace(/^(['"])(.*)\1$/,'$2')]))
  const baseUrl=env.OPENAI_BASE_URL,host=new URL(baseUrl).hostname
  const apiKey=host==='api.deepseek.com'?env.DEEPSEEK_API_KEY:host==='api.openai.com'?env.OPENAI_API_KEY:undefined
  if(!apiKey || !env.OPENAI_MODEL)throw new Error('Live evaluation needs the configured endpoint and matching model/provider credential')
  liveProvider={baseUrl,apiKey,model:env.OPENAI_MODEL,credential:host==='api.deepseek.com'?'DEEPSEEK_API_KEY':'OPENAI_API_KEY'}
  report.externalSystems='HTTP fixtures for Huly MCP, Slack and membership; real configured planning/coding models, PostgreSQL, Hermes CLI/bridge, coordinator, Git and HTTP release'
  report.worker='real Sarah model-driven implementation in its approved isolated Git worktree'
}
let store, connector
let runtimeContainer
function command(cmd,args,options={}) {
  const result=spawnSync(cmd,args,{encoding:'utf8',...options})
  if(result.error || result.status!==0) throw new Error(`${cmd} failed: ${(result.stderr ?? result.error?.message ?? '').slice(0,800)}`)
  return result.stdout.trim()
}
async function commandAsync(cmd,args,options={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(cmd,args,{...options,stdio:['ignore','pipe','pipe']});let stdout='',stderr=''
    child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk)
    const timer=setTimeout(()=>{child.kill('SIGTERM');reject(new Error(`${cmd} timed out`))},480_000)
    child.once('error',error=>{clearTimeout(timer);reject(error)})
    child.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(new Error(`${cmd} failed: ${stderr.slice(-600)}`));else resolve(stdout.trim())})
  })
}
async function listen(server){servers.push(server);await new Promise((res,rej)=>{server.once('error',rej);server.listen(0,'127.0.0.1',res)});return `http://127.0.0.1:${server.address().port}`}
async function json(request){let text='';for await(const part of request)text+=part;return text?JSON.parse(text):{}}
function send(response,value,status=200){response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value))}
async function until(check,label){for(let i=0;i<100;i++){try{const value=await check();if(value)return value}catch{}await new Promise(resolve=>setTimeout(resolve,100))}throw new Error(`Timed out: ${label}`)}
const secret=randomBytes(32).toString('hex'), bridgeToken=randomBytes(32).toString('hex')
const tasks=[],comments=[],messages=[]
const schema=fields=>({type:'object',properties:Object.fromEntries(fields.map(name=>[name,{type:name==='limit'?'integer':'string'}])),required:fields.filter(name=>name!=='limit'),additionalProperties:false})
const tools=[['list_issues',['project','limit']],['get_issue',['project','identifier']],['create_issue',['project','title','description']],['update_issue',['project','identifier','status']],['list_comments',['project','identifier']],['add_comment',['project','identifier','body']]].map(([name,fields])=>({name,inputSchema:schema(fields)}))
try {
  const repo=join(directory,'repositories','pilot');await mkdir(repo,{recursive:true})
  command('git',['init','-b','main',repo]);command('git',['-C',repo,'config','user.email','fixture@example.test']);command('git',['-C',repo,'config','user.name','Delivery fixture'])
  await writeFile(join(repo,'package.json'),'{"type":"module"}\n')
  await writeFile(join(repo,'invoice.js'),'export const exportInvoices = rows => "total\\n" + rows.map(row=>row.total).join("\\n") + "\\n";\n')
  command('git',['-C',repo,'add','.']);command('git',['-C',repo,'commit','-m','fixture: baseline invoice export'])
  const base=command('git',['-C',repo,'rev-parse','HEAD'])
  const project={id:'pilot',name:'Delivery pilot',board:{provider:'huly',workspaceId:'fixture',projectId:'PROJECT'},repository:{url:repo,baseBranch:'main',baseRevision:base,workspacePath:repo},execution:{profile:'sarah',maxRuntimeSeconds:120,maxRetries:1},communication:{provider:'slack',channelId:'C-PILOT'},approverIds:['UOWNER'],reviewerIds:['UREVIEWER'],releaseApproverIds:['UOWNER'],policyRevision:'1'}
  const projects=join(directory,'projects.json');await writeFile(projects,JSON.stringify({projects:[project]}))
  if(gatewayWorker){
    runtimeContainer=`nesterai-e2e-${randomBytes(6).toString('hex')}`
    const envFile=join(directory,'private-runtime.env')
    await writeFile(envFile,`HERMES_HOME=${join(directory,'hermes')}\nHERMES_PROFILE=default\n${liveProvider.credential}=${liveProvider.apiKey}\nGIT_AUTHOR_NAME=Sarah\nGIT_AUTHOR_EMAIL=fixture@example.test\nGIT_COMMITTER_NAME=Sarah\nGIT_COMMITTER_EMAIL=fixture@example.test\n`,{mode:0o600})
    command('docker',['run','-d','--name',runtimeContainer,'--env-file',envFile,'--user',`${process.getuid?.()??10001}:${process.getgid?.()??10001}`,'--volume',`${directory}:${directory}`,'--workdir',repo,'--entrypoint','sleep',process.env.NESTERAI_HERMES_IMAGE??'nesterai-hermes:latest','infinity'])
    hermes=['docker','exec','--env','HERMES_HOME','--env','HERMES_PROFILE',runtimeContainer,'hermes']
  }
  const fixture=await listen(createServer(async(req,res)=>{
    try {
      const body=await json(req)
      if(req.url==='/mcp'){
        if(req.headers.authorization!=='Bearer gate' || req.headers['x-huly-token']!=='account')return send(res,{error:'unauthorized'},401)
        const rpc=value=>send(res,{jsonrpc:'2.0',id:body.id,result:value})
        if(body.method==='initialize')return rpc({protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'local-huly-fixture',version:'0.55.0'}})
        if(body.method==='notifications/initialized')return send(res,{},202)
        if(body.method==='tools/list')return rpc({tools})
        const {name,arguments:a}=body.params;let value
        if(name==='list_issues')value={issues:tasks,total:tasks.length}
        if(name==='get_issue')value={issue:tasks.find(t=>t.id===a.identifier)??null}
        if(name==='create_issue'){const t={id:`TEST-${tasks.length+1}`,project:'PROJECT',title:a.title,description:a.description,status:'awaiting_approval',modifiedOn:Date.now()};tasks.push(t);value={issue:t}}
        if(name==='update_issue'){const t=tasks.find(t=>t.id===a.identifier);t.status=a.status;t.modifiedOn++;value={issue:t}}
        if(name==='list_comments')value={comments:comments.filter(c=>c.task===a.identifier)}
        if(name==='add_comment'){comments.push({id:`comment-${comments.length}`,task:a.identifier,body:a.body});value={id:`comment-${comments.length}`}}
        return rpc({content:[{type:'text',text:JSON.stringify(value)}]})
      }
      if(req.url==='/v1/membership')return send(res,{found:true,projectIds:['PROJECT']})
      if(req.url==='/api/chat.postMessage'){messages.push({...body,ts:`${messages.length+1}.1`});return send(res,{ok:true,channel:body.channel,ts:messages.at(-1).ts})}
      if(req.url==='/api/conversations.history')return send(res,{ok:true,messages})
      if(req.url==='/v1/chat/completions')return send(res,{choices:[{message:{content:JSON.stringify({features:[{title:'Export invoice currencies',description:'Include the invoice currency alongside each total in the CSV export.',acceptanceCriteria:['The CSV includes total and currency columns','An invoice retains its exact total and currency'],sourceIds:['meeting-1']} ]})}}]})
      return send(res,{error:'not_found'},404)
    } catch(error){send(res,{error:error.message},500)}
  }))
  const bridgeEnv={...process.env,HERMES_HOME:join(directory,'hermes'),HERMES_BRIDGE_STATE:join(directory,'bridge'),HERMES_BRIDGE_TOKEN:bridgeToken,NESTERAI_PROJECTS_FILE:projects,HERMES_BRIDGE_COMMAND:JSON.stringify(hermes),HERMES_BRIDGE_HOST:'127.0.0.1',HERMES_BRIDGE_PORT:'0',HERMES_PROFILE:'default'}
  command('python3',[join(root,'integrations/hermes/setup.py'),'--home',bridgeEnv.HERMES_HOME,'--repositories',join(directory,'repositories'),'--model','fixture-model','--provider','openai'],{env:bridgeEnv})
  const bridgeRunner=join(directory,'run_bridge.py')
  await writeFile(bridgeRunner,`import sys,os,json\nsys.path.insert(0,${JSON.stringify(join(root,'integrations/hermes'))})\nfrom bridge import Bridge,server\nb=Bridge(home=os.environ['HERMES_HOME'],state=os.environ['HERMES_BRIDGE_STATE'],projects_file=os.environ['NESTERAI_PROJECTS_FILE'],command=json.loads(os.environ['HERMES_BRIDGE_COMMAND']))\ns=server(b,os.environ['HERMES_BRIDGE_TOKEN'],'127.0.0.1',0)\nprint(s.server_address[1],flush=True)\ns.serve_forever()\n`)
  const child=spawn('python3',[bridgeRunner],{env:bridgeEnv,stdio:['ignore','pipe','pipe']});processes.push(child)
  let bridgeOutput='',bridgeErrors='';child.stdout.on('data',chunk=>bridgeOutput+=chunk);child.stderr.on('data',chunk=>bridgeErrors+=chunk)
  const bridgePort=await until(()=>/^\d+\n/.test(bridgeOutput)&&Number(bridgeOutput.split('\n')[0]),'Hermes bridge')
  const states=Object.fromEntries(['awaiting_approval','ready','running','blocked','in_review','accepted','released','pause_requested','paused','cancel_requested','cancelled'].map(state=>[state,state]))
  const authority=createHttpBoardAuthority({url:fixture,token:secret,allowInsecureHttp:true,resolveActorEmail:async actor=>`${actor.toLowerCase()}@example.test`})
  const board=new HulyMcpBoardAdapter({endpoint:`${fixture}/mcp`,hulyUrl:'https://space.example.test',workspace:'fixture',endpointToken:'gate',accountToken:'account',stateMap:states,allowInsecureHttp:true,mutationJournalDirectory:join(directory,'board-journal')},authority)
  const execution=new HermesExecutionAdapter({baseUrl:`http://127.0.0.1:${bridgePort}`,token:bridgeToken})
  const communication=new SlackCommunicationAdapter({botToken:'local-fixture',teamId:'T1',baseUrl:`${fixture}/api`,allowInsecureHttp:true,receiptDirectory:join(directory,'messages')})
  const namespace=`e2e-${randomBytes(8).toString('hex')}`
  const makeCoordinator=()=>new DeliveryCoordinator({store,board,execution,communication,planner:new OpenAICompatibleScopePlanner(liveProvider ?? {baseUrl:`${fixture}/v1`,apiKey:'fixture',model:'fixture'}),retryDelayMs:0})
  store=new PostgresWorkflowStore(database,namespace);await store.migrate();let coordinator=makeCoordinator();await coordinator.registerProject(project)
  let coordinatorServer=createCoordinatorService({token:secret,coordinator});let coordinatorUrl=await listen(coordinatorServer)
  const api=async(path,body)=>{const response=await fetch(`${coordinatorUrl}${path}`,{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${secret}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert(response.ok,`${response.status} ${JSON.stringify(value)}`);return value}
  const tick=async()=>{for(let i=0;i<3;i++)await api('/v1/process',{})}
  await api('/v1/meetings',{eventId:'meeting-1',projectId:'pilot',transcript:'Please export each invoice total with its currency.',sources:[{id:'meeting-1',source:'synthetic project meeting',revision:'1'}]});await tick()
  let feature=(await api('/v1/features')).features[0];assert(feature.boardTaskId);assert.equal(tasks.length,1);report.stages.push('meeting -> grounded proposal -> MCP task')
  const interactions=createDeliveryInteractionRuntime({COORDINATOR_INTERNAL_URL:coordinatorUrl,COORDINATOR_INTERNAL_TOKEN:secret,SLACK_TEAM_ID:'T1',SLACK_BOT_TOKEN:'fixture',SLACK_BASE_URL:`${fixture}/api`,SLACK_ALLOW_HTTP:'true'})
  connector=createSlackConnectorService({host:'127.0.0.1',port:0,signingSecret:secret,appId:'A1',teamId:'T1',approvedChannelId:'C-PILOT',maxBodyBytes:100000},{deliveries:new InMemoryDeliveryStore(),inbox:new FileSlackInbox(join(directory,'slack-inbox.json')),deliveryInteraction:interactions.handle,fastDeliveryInteraction:interactions.fast,forward:async()=>{}})
  const connectorUrl=await connector.start(),approval=messages.find(message=>message.metadata.event_payload.featureId===feature.id)
  const button=approval.blocks.find(block=>block.type==='actions').elements[0]
  const interaction={type:'block_actions',api_app_id:'A1',team:{id:'T1'},user:{id:'UOWNER'},channel:{id:'C-PILOT'},message:{ts:approval.ts},trigger_id:'fixture-approval',actions:[button]}
  const body=new URLSearchParams({payload:JSON.stringify(interaction)}).toString(),timestamp=String(Math.floor(Date.now()/1000))
  const signature=`v0=${createHmac('sha256',secret).update(`v0:${timestamp}:${body}`).digest('hex')}`
  assert.equal((await fetch(`${connectorUrl}/slack/interactivity`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','x-slack-signature':signature,'x-slack-request-timestamp':timestamp},body})).status,200)
  await until(async()=>{feature=await api(`/v1/features/${feature.id}`);return feature.assignmentIds.length},'approval custody');await tick()
  const assignment=(await store.read()).assignments[feature.assignmentIds[0]],receipt=await execution.find(assignment.id)
  assert(receipt?.externalTaskId);assert.equal((await api(`/v1/features/${feature.id}`)).state,'running')
  const cli=(...args)=>command(hermes[0],[...hermes.slice(1),'kanban','--board','pilot',...args],{env:bridgeEnv})
  cli('comment',receipt.externalTaskId,`NESTERAI_QUESTION: ${JSON.stringify({id:'currency-format',question:'Should the ISO currency code be retained?'})}`)
  cli('block',receipt.externalTaskId,'Waiting for currency decision');await tick()
  feature=await api(`/v1/features/${feature.id}`);assert.equal(feature.state,'blocked')
  await api(`/v1/features/${feature.id}/clarifications/${feature.clarifications[0].id}/answer`,{actorId:'UOWNER',scopeHash:feature.currentScopeHash,answer:'Retain the existing ISO code exactly.'});await tick()
  report.stages.push('signed Slack approval -> real Hermes assignment -> canonical clarification and resume')
  const digest=createHash('sha256').update(assignment.id).digest('hex').slice(0,24),worktree=join(repo,'.worktrees',`nesterai-${digest}`)
  const behaviorTest=join(directory,'invoice-review.mjs')
  await writeFile(behaviorTest,`import assert from 'node:assert/strict';import{exportInvoices}from${JSON.stringify(pathToFileURL(join(worktree,'invoice.js')).href)};assert.equal(exportInvoices([{total:12.5,currency:'INR'},{total:0,currency:'USD'}]),'total,currency\\n12.5,INR\\n0,USD\\n');`)
  assert.notEqual(spawnSync('node',[behaviorTest]).status,0,'baseline must fail the new behavior')
  let gatewayResult
  if(gatewayWorker){
    for(const path of [join(bridgeEnv.HERMES_HOME,'config.yaml'),join(bridgeEnv.HERMES_HOME,'profiles/sarah/config.yaml')]){
      const config=JSON.parse(await readFile(path,'utf8'));config.model={default:liveProvider.model,provider:'custom',base_url:liveProvider.baseUrl,api_mode:'chat_completions'};config.agent={...config.agent,max_turns:20};await writeFile(path,JSON.stringify(config,null,2),{mode:0o600})
    }
    const env={...bridgeEnv,[liveProvider.credential]:liveProvider.apiKey,GIT_AUTHOR_NAME:'Sarah',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_NAME:'Sarah',GIT_COMMITTER_EMAIL:'fixture@example.test'}
    for(const key of Object.keys(env))if(/^(SLACK_|TELEGRAM_|DISCORD_|TEAMS_)/.test(key))delete env[key]
    const log=await open(join(directory,'private-gateway.log'),'w',0o600)
    const gateway=spawn(hermes[0],[...hermes.slice(1),'gateway'],{env,cwd:repo,detached:true,stdio:['ignore',log.fd,log.fd]});gateway.detachedGroup=true;processes.push(gateway);await log.close()
    const deadline=Date.now()+360_000
    while(Date.now()<deadline){
      await tick();const state=await api(`/v1/features/${feature.id}`)
      if(state.state==='in_review'&&state.results.length){gatewayResult=state.results.at(-1);break}
      if(gateway.exitCode!==null)throw new Error('Hermes gateway stopped; inspect the private gateway log')
      await new Promise(resolve=>setTimeout(resolve,2000))
    }
    if(!gatewayResult)throw new Error('Gateway worker did not return structured review evidence within its budget')
    report.worker='real Sarah dispatched automatically by Hermes gateway; structured review handoff read through the bridge'
  }else if(live){
    const output=await commandAsync('python3',[join(root,'scripts/evaluate-sarah-live.py'),'--repository',worktree,'--hermes-command',JSON.stringify(hermes)])
    const result=JSON.parse(output);assert.equal(result.passed,true);report.liveWorkerEvidence=result
  }else{
    await writeFile(join(worktree,'invoice.js'),'export const exportInvoices = rows => "total,currency\\n" + rows.map(row=>`${row.total},${row.currency}`).join("\\n") + "\\n";\n')
    command('git',['-C',worktree,'add','invoice.js']);command('git',['-C',worktree,'commit','-m','fixture: export invoice currencies'])
  }
  command('node',[behaviorTest])
  const revision=command('git',['-C',worktree,'rev-parse','HEAD'])
  const result=gatewayResult??{assignmentId:assignment.id,codeRevision:revision,environment:'local-test',checks:[{name:'CSV behavior',passed:true,evidence:'Independent Node assertion verifies totals, currency and zero values.'}],artifactUrls:[],limitations:live?['Local fixture board, channel and deployment target']:['Deterministic fixture worker; no live model call'],implementerId:'sarah'}
  if(!gatewayResult)cli('request-review',receipt.externalTaskId,'--summary',`NESTERAI_RESULT: ${JSON.stringify(result)}`,'--metadata',JSON.stringify({nesterai_result:result}));await tick()
  feature=await api(`/v1/features/${feature.id}`);assert.equal(feature.state,'in_review')
  await api(`/v1/features/${feature.id}/accept`,{actorId:'UREVIEWER',scopeHash:feature.currentScopeHash,evidence:{codeRevision:revision,environment:result.environment,criteria:feature.scopes[0].scope.acceptanceCriteria.map(criterion=>({criterion,passed:true,evidence:'Independent CSV assertion passed at delivered Git commit.'})),summary:'Verified the approved CSV behavior independently.'}})
  const deployed=await import(pathToFileURL(join(worktree,'invoice.js')).href)
  const releaseUrl=await listen(createServer((req,res)=>{res.writeHead(200,{'content-type':'text/csv'});res.end(deployed.exportInvoices([{total:12.5,currency:'INR'}]))}))
  assert.equal(await(await fetch(releaseUrl)).text(),'total,currency\n12.5,INR\n')
  await api(`/v1/features/${feature.id}/release`,{actorId:'UOWNER',scopeHash:feature.currentScopeHash,evidence:{codeRevision:revision,environment:'local-http',deploymentUrl:releaseUrl,rollbackReference:base,operatingChecks:[{name:'HTTP export canary',passed:true,evidence:'Fetched deployed CSV and matched total/currency.'}]}});await tick()
  assert.equal((await api(`/v1/features/${feature.id}`)).state,'released');report.stages.push('named Git commit -> independent behavior test -> HTTP release canary')
  await new Promise(resolve=>coordinatorServer.close(resolve));await store.close();store=new PostgresWorkflowStore(database,namespace);await store.migrate();coordinator=makeCoordinator();coordinatorServer=createCoordinatorService({token:secret,coordinator});coordinatorUrl=await listen(coordinatorServer)
  feature=await api(`/v1/features/${feature.id}`);assert.equal(feature.state,'released');assert.equal(feature.assignmentIds.length,1);assert.equal(tasks.length,1)
  const changed={...feature.scopes[0].scope,acceptanceCriteria:['CSV currency is retained and values are escaped']}
  const updated=await api(`/v1/features/${feature.id}/scope`,{actorId:'UOWNER',eventId:'changed-requirement',scope:changed});assert.equal(updated.state,'awaiting_approval');assert(updated.approvals[0].invalidatedAt);assert(updated.acceptances[0].invalidatedAt)
  const stale=await fetch(`${coordinatorUrl}/v1/features/${feature.id}/approve`,{method:'POST',headers:{authorization:`Bearer ${secret}`,'content-type':'application/json'},body:JSON.stringify({actorId:'UOWNER',scopeHash:feature.currentScopeHash})});assert.equal(stale.status,409)
  report.stages.push('PostgreSQL restart recovery -> one task/assignment -> changed scope invalidation -> stale approval refusal')
  report.passed=true;report.codeRevision=revision;report.boardTasks=tasks.length;report.assignmentCount=updated.assignmentIds.length;report.slackMessages=messages.length
} catch(error){report.passed=false;report.error=error.stack;report.errorCause=error.cause?.code;process.exitCode=1}
finally {
  if(connector)await connector.stop().catch(()=>{})
  for(const child of processes){try{if(child.detachedGroup)process.kill(-child.pid,'SIGTERM');else child.kill('SIGTERM')}catch{}}
  if(runtimeContainer)spawnSync('docker',['rm','-f',runtimeContainer],{stdio:'ignore'})
  for(const server of servers){server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()))}
  await store?.close().catch(()=>{})
  await writeFile(join(directory,'report.json'),JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report,null,2))
}
