import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { request as httpRequest,createServer } from 'node:http'
import { startSetupServer } from '../server.mjs'
import { createSetupState } from '../public/app.js'
import { saveMcpConnection,testMcpConnection } from '../public/mcp.js'

const secret='synthetic-provider-key-never-expose'
async function fixture(serverOptions={}){
  const root=await mkdtemp(join(tmpdir(),'nesterai-setup-test-'));const source=join(root,'source');const config=join(root,'config')
  await mkdir(join(source,'deploy/self-hosted'),{recursive:true});await writeFile(join(source,'deploy/self-hosted/compose.yml'),'services: {}\n')
  await mkdir(join(source,'apps/setup/public'),{recursive:true});await writeFile(join(source,'apps/setup/public/index.html'),'<main>NesterAI setup</main>')
  await mkdir(join(source,'tools/cli'),{recursive:true});await writeFile(join(source,'tools/cli/nesterai.mjs'),`import{readFile,writeFile}from'node:fs/promises';import{join}from'node:path';const a=process.argv.slice(2);const v=k=>a[a.indexOf(k)+1];const d=v('--config');const data=JSON.parse(await readFile(join(d,'projects.json'),'utf8'));if(!data.projects.some(p=>p.id===v('--id')))data.projects.push({id:v('--id'),name:v('--name'),board:{provider:'huly',workspaceId:v('--workspace'),projectId:v('--board-project')},repository:{url:v('--repository'),baseBranch:'main'},communication:{provider:'slack',channelId:v('--channel')},approverIds:v('--approvers').split(','),reviewerIds:v('--reviewers').split(',')});await writeFile(join(d,'projects.json'),JSON.stringify(data),{mode:384});console.log('Project saved.');`)
  const docker=join(root,'fake-docker.mjs');await writeFile(docker,`#!/usr/bin/env node\nimport{appendFile,access}from'node:fs/promises';import{join}from'node:path';import{setTimeout as delay}from'node:timers/promises';const a=process.argv.slice(2);await appendFile(join(process.cwd(),'docker-calls.jsonl'),JSON.stringify(a)+'\\n');if(a[0]==='--version'||a[0]==='info'||a[0]==='compose'&&a[1]==='version'){console.log('25.0.0');process.exit(0)}if(a.includes('exec')&&a.includes('node')){try{await access(join(process.cwd(),'fail-external-hermes'));process.exit(1)}catch{process.exit(0)}}if(a.includes('exec')){console.log(JSON.stringify({projectId:a.at(-1),board:a.at(-1),profile:'sarah',prepared:true}));process.exit(0)}if(a.includes('ps')){console.log(JSON.stringify([{Service:'coordinator',State:'running',Health:'healthy'}]));process.exit(0)}if(a.includes('build')){process.stdout.write('${secret.slice(0,15)}');await delay(5);process.stdout.write('${secret.slice(15)}\\n');for(;;){try{await access(join(process.cwd(),'hold-build'));await delay(15)}catch{break}}}console.log('Healthy');`,{mode:0o755})
  const npm=join(root,'fake-npm.mjs');await writeFile(npm,`#!/usr/bin/env node\nimport{mkdir,writeFile}from'node:fs/promises';import{dirname,join}from'node:path';const files=process.argv.includes('ci')?['node_modules/.bin/tsc']:['services/coordinator/dist/src/main.js','packages/board-mcp/dist/src/index.js','packages/communication/dist/src/index.js','packages/execution-hermes/dist/src/index.js'];for(const f of files){const p=join(process.cwd(),f);await mkdir(dirname(p),{recursive:true});await writeFile(p,'prepared')}console.log('Ready');`,{mode:0o755})
  let server
  const integrations={attendeeGuidance:()=>({meetingsConfigured:false,webhookDeliveryVerified:false}),async probeIntegration(kind,env){return {kind,status:'connected',message:'Verified synthetic account.',details:{accountLabel:'test account',reflectedValue:env.OPENAI_API_KEY},choices:kind==='huly'?{projects:[{id:'PHYSICAL',label:'Pilot'}]}:{}}}}
  const start=async()=>{server=await startSetupServer({sourceRoot:source,configDirectory:config,port:0,...serverOptions,integrations,deploymentOptions:{prepareSource:async()=>{},dockerCommand:docker,npmCommand:npm,fetchClient:async()=>new Response(JSON.stringify({status:'ok'}))}});return server}
  await start()
  return {root,source,config,get server(){return server},start,async close(){await server?.close();await rm(root,{recursive:true,force:true})}}
}
async function session(server){const origin=new URL(server.url).origin;const launch=new URLSearchParams(new URL(server.url).hash.slice(1)).get('token');const response=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:`Bearer ${launch}`}});assert.equal(response.status,200);const data=await response.json();return {origin,cookie:response.headers.get('set-cookie').split(';')[0],csrf:data.csrfToken}}
async function api(client,path,body){const response=await fetch(client.origin+'/api/setup'+path,{method:body===undefined?'GET':'POST',headers:{cookie:client.cookie,...(body===undefined?{}:{origin:client.origin,'x-csrf-token':client.csrf,'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});return {response,data:await response.json()}}
async function terminal(client,id){for(let i=0;i<200;i++){const {data}=await api(client,'/deploy/status');if(data.operation?.id===id&&['succeeded','failed','interrupted'].includes(data.operation.status))return data.operation;await new Promise(resolve=>setTimeout(resolve,10))}throw new Error('Setup operation did not settle')}

test('saved-stage navigation requires completed configuration and startup resumes through authenticated deployment without forced rebuilds',async()=>{
 const f=await fixture()
 try{
  const client=await session(f.server)
  assert.equal((await api(client,'/state')).data.launchStage,'setup')
  await f.server.store.saveSetupPatch({runtime:{servicesHealthy:true},checks:{models:{status:'connected'}},onboarding:{stage:'complete',finishedAt:new Date().toISOString()}})
  assert.equal((await api(client,'/state')).data.launchStage,'workspace')
  const denied=await fetch(client.origin+'/api/setup/resume',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:'{}'})
  assert.equal(denied.status,403)
  const operation=(await api(client,'/resume',{})).data.operation
  assert.equal((await terminal(client,operation.id)).status,'succeeded')
  const calls=(await readFile(join(f.source,'docker-calls.jsonl'),'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(calls.some(args=>args.includes('build')),false);assert.equal(calls.filter(args=>args.includes('up')).length,1)
  await f.server.store.saveSetupPatch({onboarding:{stage:'coding',finishedAt:null}})
  assert.equal((await api(client,'/state')).data.launchStage,'setup')
 }finally{await f.close()}
})

test('the actual integration action uses authenticated live coordinator APIs behind session and CSRF without returning header credentials',async()=>{
  const f=await fixture();const calls=[];const connections=new Map();const privateHeader='fixture-private-mcp-header';let expected
  const coordinator=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,`Bearer ${expected}`);let raw='';for await(const part of req)raw+=part;const body=raw?JSON.parse(raw):undefined;calls.push({path:req.url,body});let result
    if(req.url==='/v1/status')result={status:'ok'}
    else if(req.url==='/v1/projects')result={projects:[]}
    else if(req.url==='/v1/connections'&&req.method==='GET')result={connections:[...connections.values()].map(({headers,...item})=>item)}
    else if(req.url==='/v1/connections'){connections.set(body.id,body);result={connection:{...body,reflectedCredential:body.headers?.Authorization}}}
    else if(req.url==='/v1/connections/team-board/discover')result={connectionId:'team-board',mappingConfigured:false,tools:[{name:'actual_read',inputSchema:{type:'object',properties:{}}}],projects:[]}
    else if(req.url==='/v1/connections/team-board/test')result={ready:false,status:'incomplete',checks:[{name:'mapping',ready:false}]}
    else{res.writeHead(404).end('{}');return}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result))
  })
  try{
    await new Promise(resolve=>coordinator.listen(0,'127.0.0.1',resolve));const client=await session(f.server);expected=(await f.server.store.load()).env.COORDINATOR_INTERNAL_TOKEN
    await api(client,'/config',{fields:{COORDINATOR_PORT:String(coordinator.address().port)}})
    const refused=await fetch(client.origin+'/api/setup/mcp/connections',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:'{}'});assert.equal(refused.status,403);assert.equal(calls.length,0)
    const boundary=async(path,options={})=>{const result=await api(client,path,options.body);assert.equal(result.response.status,200);assert.equal(JSON.stringify(result.data).includes(privateHeader),false);return result.data}
    let state=createSetupState();Object.assign(state.connectionDraft,{id:'team-board',name:'Team board',endpoint:'https://mcp.example.test',bearerToken:privateHeader})
    state=await saveMcpConnection(state,boundary);assert.equal(state.connectionDraft.bearerToken,'');assert.equal(state.discoveries['team-board'].tools[0].name,'actual_read');assert.equal(connections.get('team-board').headers.Authorization,`Bearer ${privateHeader}`)
    state=await testMcpConnection(state,'team-board',boundary);assert.equal(state.connectionTests['team-board'].ready,false)
    const live=await boundary('/runtime');assert.equal(live.available,true);assert.equal(live.connections.length,1);assert.equal(calls.some(call=>call.path.includes('huly')),false)
  }finally{coordinator.closeAllConnections();await new Promise(resolve=>coordinator.close(resolve));await f.close()}
})

test('setup HTTP requires its loopback Host, session and CSRF before reading or changing private configuration',async()=>{
  const f=await fixture()
  try{
    const origin=new URL(f.server.url).origin
    assert.equal((await fetch(origin+'/api/setup/state')).status,401)
    const client=await session(f.server)
    const consoleLock=JSON.parse(await readFile(join(f.config,'.setup-server.lock'),'utf8'));assert.equal(consoleLock.url,f.server.url);assert.equal((await stat(join(f.config,'.setup-server.lock'))).mode&0o777,0o600)
    assert.equal((await fetch(origin+'/api/setup/config',{method:'POST',headers:{cookie:client.cookie,origin,'content-type':'application/json'},body:JSON.stringify({secrets:{OPENAI_API_KEY:secret}})})).status,403)
    assert.equal((await fetch(origin+'/api/setup/config',{method:'POST',headers:{cookie:client.cookie,origin:'https://attacker.example','x-csrf-token':client.csrf,'content-type':'application/json'},body:'{}'})).status,403)
    const hostile=await new Promise((resolve,reject)=>{const req=httpRequest(origin+'/api/setup/state',{headers:{host:'attacker.example',cookie:client.cookie}},res=>{res.resume();resolve(res.statusCode)});req.once('error',reject);req.end()});assert.equal(hostile,403)
    const saved=await api(client,'/config',{profile:'core',fields:{SARAH_MODEL:'actual-model',COORDINATOR_LLM_BASE_URL:'https://models.example.test/v1'},secrets:{OPENAI_API_KEY:secret}})
    assert.equal(saved.response.status,200);assert.equal(saved.data.config.secrets.OPENAI_API_KEY,true);assert.equal(JSON.stringify(saved.data).includes(secret),false)
    assert.equal((await api(client,'/config',{fields:{CALENDAR_ACCOUNT_DEDICATED:'true'}})).response.status,400)
    assert.equal((await api(client,'/config',{fields:{HULY_MCP_URL:'https://username:password@example.test/mcp'}})).response.status,400)
    assert.equal((await stat(join(f.config,'.env'))).mode&0o777,0o600);assert.equal((await stat(f.config)).mode&0o777,0o700)
    assert.equal((await fetch(origin+'/.env')).status,404)
    const restored=await fetch(origin+'/api/setup/session',{headers:{cookie:client.cookie}});assert.equal(restored.status,200);assert.equal((await restored.json()).csrfToken,client.csrf)
  }finally{await f.close()}
})

test('saved identity, profile and secrets survive server restart while blank secret fields preserve their values',async()=>{
  const f=await fixture()
  try{
    const client=await session(f.server);const original=(await api(client,'/state')).data
    await api(client,'/config',{profile:'foundation',step:'models',fields:{SARAH_MODEL:'model'},secrets:{OPENAI_API_KEY:secret}})
    await api(client,'/config',{profile:'foundation',secrets:{OPENAI_API_KEY:''}})
    await f.server.close();await f.start();const next=await session(f.server);const state=(await api(next,'/state')).data
    assert.equal(state.installation.id,original.installation.id);assert.equal(state.installation.name,original.installation.name);assert.equal(state.config.profile,'foundation');assert.equal(state.step,'models');assert.equal(state.config.secrets.OPENAI_API_KEY,true)
    assert.ok((await readFile(join(f.config,'.env'),'utf8')).includes(secret));assert.equal(JSON.stringify(state).includes(secret),false)
  }finally{await f.close()}
})

test('separate installations keep independent browser sessions even when their loopback cookies are sent together',async()=>{
  const first=await fixture();const second=await fixture()
  try{
    const one=await session(first.server);const two=await session(second.server)
    assert.notEqual(one.cookie.split('=')[0],two.cookie.split('=')[0])
    const combined=`${one.cookie}; ${two.cookie}`
    assert.equal((await api({...one,cookie:combined},'/state')).response.status,200)
    assert.equal((await api({...two,cookie:combined},'/state')).response.status,200)
    const legacy={projects:[{id:'legacy',name:'Legacy',repository:{url:'ssh://git:legacy-private-password@git.example.test/team/repo.git',baseBranch:'main'}}]}
    await writeFile(join(first.config,'projects.json'),JSON.stringify(legacy),{mode:0o600})
    assert.equal(JSON.stringify((await api(one,'/state')).data).includes('legacy-private-password'),false)
  }finally{await first.close();await second.close()}
})

test('browser APIs prepare, verify, link and deploy asynchronously through a controlled Docker executable without exposing subprocess secrets',async()=>{
  const f=await fixture()
  try{
    const client=await session(f.server)
    const host=(await api(client,'/preflight')).data;assert.equal(host.ready,true);assert.equal(host.prepared,false)
    const prepare=(await api(client,'/prepare',{})).data.operation;assert.equal((await terminal(client,prepare.id)).status,'succeeded');assert.equal((await api(client,'/preflight')).data.prepared,true)
    await api(client,'/config',{profile:'core',fields:{SARAH_MODEL:'model'},secrets:{OPENAI_API_KEY:secret}})
    const checks=(await api(client,'/connections/test',{kind:'models'})).data.operation;assert.equal((await terminal(client,checks.id)).status,'succeeded')
    const state=(await api(client,'/state')).data;assert.equal(state.checks.models.status,'connected');assert.equal(JSON.stringify(state).includes(secret),false)
    const project=(await api(client,'/project',{id:'pilot',repository:'https://git.example.test/team/product.git',boardProjectId:'PHYSICAL',workspaceId:'WORKSPACE',channelId:'C123',approverIds:['U123'],reviewerIds:['U456']})).data.operation;assert.equal((await terminal(client,project.id)).status,'succeeded');assert.equal((await api(client,'/state')).data.projects.length,1)
    await writeFile(join(f.source,'hold-build'),'hold')
    const deployments=await Promise.all([api(client,'/deploy',{}),api(client,'/deploy',{})]);assert.deepEqual(deployments.map(value=>value.response.status).sort(),[202,409])
    const deploy=deployments.find(value=>value.response.status===202).data.operation
    assert.equal((await api(client,'/config',{fields:{SARAH_MODEL:'different'}})).response.status,409)
    const during=(await api(client,'/deploy/status')).data;assert.equal(during.operation.status,'running')
    const owner=JSON.parse(await readFile(join(f.config,'.setup-server.lock'),'utf8')),accessKey=new URL(f.server.url).hash.slice(7)
    const stopAttempt=await fetch(client.origin+'/api/setup/shutdown',{method:'POST',headers:{authorization:'Bearer '+accessKey,'content-type':'application/json'},body:JSON.stringify({pid:owner.pid,nonce:owner.nonce})})
    assert.equal(stopAttempt.status,409);assert.equal((await stopAttempt.json()).error,'operation_running')

    await unlink(join(f.source,'hold-build'));const result=await terminal(client,deploy.id)
    assert.equal(result.status,'succeeded');assert.equal(result.result.servicesHealthy,true);assert.equal(result.result.integrationsReady,false);assert.ok(result.result.missingConnections.includes('project'));assert.equal(result.result.missingConnections.includes('board-connection'),false)
    const calls=(await readFile(join(f.source,'docker-calls.jsonl'),'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(calls.filter(args=>args.includes('build')).length,1);assert.equal(calls.filter(args=>args.includes('up')).length,1)
    const log=await readFile(join(f.config,`setup-${deploy.id}.log`),'utf8');assert.equal(log.includes(secret),false);assert.equal(log.includes(secret.slice(0,15)),false)
    assert.equal(JSON.stringify((await api(client,'/state')).data).includes(secret),false)
  }finally{await f.close()}
})


test('service configuration reports real process state, protects provider downloads and prepares a saved project through the bridge boundary',async()=>{
 const f=await fixture()
 try{
  const client=await session(f.server)
  await mkdir(join(f.source,'deploy/providers'),{recursive:true});await writeFile(join(f.source,'deploy/providers/huly.sh'),'#!/bin/bash\necho fixture-installer\n')
  assert.equal((await fetch(client.origin+'/api/setup/providers/huly/script')).status,401)
  const script=await api(client,'/providers/huly/script');assert.equal(script.data.filename,'nesterai-huly-setup.sh');assert.match(script.data.script,/fixture-installer/)
  assert.equal((await api(client,'/providers/unknown/script')).response.status,404)
  const status=(await api(client,'/services')).data;assert.equal(status.available,true);assert.equal(status.services[0].running,true);assert.equal(JSON.stringify(status).includes(secret),false)
  const registration=await api(client,'/project',{id:'prepared-project',name:'Prepared project',repository:'https://git.example.test/product.git',boardProjectId:'PAY',workspaceId:'fixture-workspace',channelId:'portal:prepared-project',communicationProvider:'portal',approverIds:['member:owner@example.test'],reviewerIds:['member:reviewer@example.test'],initialize:true})
  const operation=await terminal(client,registration.data.operation.id);assert.equal(operation.status,'succeeded');assert.deepEqual(operation.steps.map(step=>step.id),['repository','knowledge','hermes'])
  assert.equal((await api(client,'/services')).data.projectSetups['prepared-project'].hermes.board,'prepared-project')
  const retry=await api(client,'/projects/prepared-project/initialize',{});assert.equal((await terminal(client,retry.data.operation.id)).status,'succeeded')
  assert.equal((await api(client,'/state')).data.projects.length,1)
  const invalid=await api(client,'/projects/unknown/initialize',{});assert.equal((await terminal(client,invalid.data.operation.id)).status,'failed')
 }finally{await f.close()}
})

test('source import controls use the authenticated operator proxy, enforce CSRF and keep source tokens write-only',async()=>{
 const f=await fixture(),calls=[];let expected
 const coordinator=createServer(async(req,res)=>{
  assert.equal(req.headers.authorization,`Bearer ${expected}`)
  let raw='';for await(const part of req)raw+=part
  const body=raw?JSON.parse(raw):undefined;calls.push({path:req.url,body})
  const result=req.method==='GET'?{imports:[{id:'notion',kind:'notion',status:'pending',retained:0}]}:req.url.endsWith('/sync')?{accepted:true}:{source:{id:body.id,token:body.token,tokenConfigured:true,reflectedCredential:body.token}}
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result))
 })
 try{
  await new Promise(resolve=>coordinator.listen(0,'127.0.0.1',resolve));const client=await session(f.server);expected=(await f.server.store.load()).env.COORDINATOR_INTERNAL_TOKEN
  await api(client,'/config',{fields:{COORDINATOR_PORT:String(coordinator.address().port)}})
  const unauthenticated=await fetch(client.origin+'/api/setup/source-imports');assert.equal(unauthenticated.status,401)
  const denied=await fetch(client.origin+'/api/setup/source-imports/notion/sync',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:'{}'});assert.equal(denied.status,403);assert.equal(calls.length,0)
  const created=await api(client,'/source-imports',{id:'notion',token:'fixture-notion-token-never-return'})
  assert.equal(created.response.status,200);assert.equal(JSON.stringify(created.data).includes('fixture-notion-token-never-return'),false)
  assert.equal((await api(client,'/source-imports')).data.imports[0].status,'pending')
  assert.equal((await api(client,'/source-imports/notion/sync',{})).response.status,200)
  assert.deepEqual(calls.map(call=>call.path),['/v1/source-imports','/v1/source-imports','/v1/source-imports/notion/sync'])
 }finally{coordinator.closeAllConnections();await new Promise(resolve=>coordinator.close(resolve));await f.close()}
})

test('optional service preparation is session protected, allowlisted, private and resumable without claiming a connection',async()=>{
 const f=await fixture()
 try{
  const scripts=join(f.source,'deploy/providers');await mkdir(scripts,{recursive:true})
  await writeFile(join(scripts,'attendee.sh'),`#!/bin/bash
set -eu
test "$1" = prepare
test -z "\${OPENAI_API_KEY:-}"
test -z "\${AWS_SECRET_ACCESS_KEY:-}"
test "$NESTERAI_PROVIDER_DIRECTORY" = '${f.config}/providers'
echo '${secret}'
if [ -f "$NESTERAI_PROVIDER_DIRECTORY/attendee/fail" ]; then exit 1; fi
mkdir -p "$NESTERAI_PROVIDER_DIRECTORY/attendee/source"
if [ ! -f "$NESTERAI_PROVIDER_DIRECTORY/attendee/source/.env" ]; then printf 'STORAGE=keep-on-retry\\n' > "$NESTERAI_PROVIDER_DIRECTORY/attendee/source/.env"; fi
`)
  const origin=new URL(f.server.url).origin
  assert.equal((await fetch(origin+'/api/setup/providers')).status,401)
  assert.equal((await fetch(origin+'/api/setup/providers/attendee/prepare',{method:'POST'})).status,401)
  const client=await session(f.server)
  assert.equal((await fetch(origin+'/api/setup/providers/attendee/prepare',{method:'POST',headers:{cookie:client.cookie,origin,'content-type':'application/json'},body:'{}'})).status,403)
  assert.equal((await api(client,'/providers/untrusted/prepare',{})).response.status,404)
  const before=(await api(client,'/providers')).data
  assert.equal(before.providers.attendee.preparedAt,null)
  await mkdir(join(f.config,'providers/attendee'),{recursive:true});await writeFile(join(f.config,'providers/attendee/fail'),'fixture')
  await f.server.store.saveEnvPatch({OPENAI_API_KEY:secret})
  let result=await api(client,'/providers/attendee/prepare',{command:'touch /tmp/do-not-run',directory:'/tmp/not-used',env:{OPENAI_API_KEY:secret}})
  assert.equal(result.response.status,202)
  let operation=await terminal(client,result.data.operation.id)
  assert.equal(operation.status,'failed');assert.equal(operation.steps.find(step=>step.id==='prepare').status,'failed')
  assert.equal((await api(client,'/providers')).data.providers.attendee.preparedAt,null)
  assert.equal(JSON.stringify(operation).includes(secret),false)
  await rm(join(f.config,'providers/attendee/fail'))
  result=await api(client,'/providers/attendee/prepare',{})
  operation=await terminal(client,result.data.operation.id)
  assert.equal(operation.status,'succeeded');assert.equal(operation.result.prepared,true)
  assert.equal(operation.result.connected,undefined);assert.equal(operation.result.servicesHealthy,undefined)
  const saved=(await api(client,'/providers')).data
  assert.ok(saved.providers.attendee.preparedAt)
  assert.match(saved.providers.attendee.startCommand,/NESTERAI_PROVIDER_DIRECTORY=/)
  assert.equal((await stat(join(f.config,'providers/attendee/setup.sh'))).mode&0o777,0o600)
  assert.equal((await stat(join(f.config,'providers'))).mode&0o777,0o700)
  const contents=await readFile(join(f.config,'providers/attendee/source/.env'),'utf8')
  result=await api(client,'/providers/attendee/prepare',{});assert.equal((await terminal(client,result.data.operation.id)).status,'succeeded')
  assert.equal(await readFile(join(f.config,'providers/attendee/source/.env'),'utf8'),contents)
  assert.equal((await f.server.store.load()).env.OPENAI_API_KEY,secret)
  assert.equal(JSON.stringify(saved).includes(secret),false)
 }finally{await f.close()}
})

test('optional preparation refuses an installation provider symlink before writing outside its directory',async()=>{
 const f=await fixture()
 try{
  const {symlink}=await import('node:fs/promises')
  await mkdir(join(f.source,'deploy/providers'),{recursive:true});await writeFile(join(f.source,'deploy/providers/attendee.sh'),'#!/bin/bash\nexit 0\n')
  const outside=join(f.root,'outside');await mkdir(outside);await symlink(outside,join(f.config,'providers'))
  const client=await session(f.server),result=await api(client,'/providers/attendee/prepare',{}),operation=await terminal(client,result.data.operation.id)
  assert.equal(operation.status,'failed');assert.equal(operation.errorCode,'invalid_provider_directory')
  await assert.rejects(stat(join(outside,'attendee')),{code:'ENOENT'})
 }finally{await f.close()}
})

test('ordered setup progress persists across restarts and cannot forge service readiness or permissions',async()=>{
 const f=await fixture()
 try{
  let client=await session(f.server)
  assert.deepEqual((await api(client,'/state')).data.onboarding,{stage:'knowledge',deferred:[],finishedAt:null})
  const denied=await fetch(client.origin+'/api/setup/onboarding',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:JSON.stringify({stage:'coding'})})
  assert.equal(denied.status,403)
  assert.equal((await api(client,'/onboarding',{stage:'coding',servicesHealthy:true})).response.status,400)
  assert.equal((await api(client,'/onboarding',{stage:'unknown'})).response.status,400)
  await api(client,'/onboarding',{stage:'coding',defer:['meetings']})
  await f.server.close();await f.start();client=await session(f.server)
  let state=(await api(client,'/state')).data
  assert.equal(state.onboarding.stage,'coding');assert.deepEqual(state.onboarding.deferred,['meetings']);assert.equal(state.runtime,null);assert.equal(state.projects.length,0)
  await api(client,'/onboarding',{stage:'complete'})
  assert.ok((await api(client,'/state')).data.onboarding.finishedAt)
  await api(client,'/onboarding',{stage:'meetings',resume:true})
  assert.equal((await api(client,'/state')).data.onboarding.finishedAt,null)
 }finally{await f.close()}
})

test('provider and Hermes setup downloads are session protected and never embed saved credentials',async()=>{
 const f=await fixture()
 try{
  await mkdir(join(f.source,'deploy/providers'),{recursive:true});await writeFile(join(f.source,'deploy/providers/attendee.sh'),'#!/bin/bash\necho pinned-trial-prepare\n')
  const client=await session(f.server)
  await api(client,'/config',{secrets:{HERMES_EXTERNAL_BRIDGE_TOKEN:secret}})
  for(const path of ['/hermes/link-script','/providers/attendee/aws-script','/providers/attendee/guide','/providers/hermes/guide']){
   assert.equal((await fetch(client.origin+'/api/setup'+path)).status,401)
   const result=await api(client,path);assert.equal(result.response.status,200);assert.equal(JSON.stringify(result.data).includes(secret),false)
  }
  const state=(await api(client,'/state')).data;assert.equal(state.config.secrets.HERMES_EXTERNAL_BRIDGE_TOKEN,true);assert.equal(JSON.stringify(state).includes(secret),false)
 }finally{await f.close()}
})

test('an applied external bridge receipt is invalidated by its URL or private key changing',async()=>{
 const f=await fixture()
 try{
  const {checkFingerprint}=await import('../lib/config.mjs'),client=await session(f.server)
  await api(client,'/config',{fields:{HERMES_BRIDGE_URL:'https://hermes.example.test'},secrets:{HERMES_EXTERNAL_BRIDGE_TOKEN:'x'.repeat(40)}})
  const {env}=await f.server.store.load()
  await f.server.store.saveSetupPatch({runtime:{servicesHealthy:true,externalHermesFingerprint:checkFingerprint(env,'hermes')}})
  let state=(await api(client,'/state')).data;assert.equal(state.runtime.externalHermesVerified,true);assert.equal('externalHermesFingerprint' in state.runtime,false)
  await api(client,'/config',{secrets:{HERMES_EXTERNAL_BRIDGE_TOKEN:'y'.repeat(40)}})
  state=(await api(client,'/state')).data;assert.equal(state.runtime.externalHermesVerified,false)
 }finally{await f.close()}
})

test('applying an existing Hermes link verifies it from Docker and a failed retry removes the old receipt',async()=>{
 const f=await fixture()
 try{
  const client=await session(f.server)
  await terminal(client,(await api(client,'/prepare',{})).data.operation.id)
  await api(client,'/config',{fields:{SARAH_MODEL:'fixture-model',HERMES_BRIDGE_URL:'https://hermes.example.test'},secrets:{OPENAI_API_KEY:secret,HERMES_EXTERNAL_BRIDGE_TOKEN:'fixture-external-bridge-token-12345678'}})
  let result=await terminal(client,(await api(client,'/deploy',{})).data.operation.id)
  assert.equal(result.status,'succeeded');assert.equal((await api(client,'/state')).data.runtime.externalHermesVerified,true)
  const calls=(await readFile(join(f.source,'docker-calls.jsonl'),'utf8')).trim().split('\n').map(JSON.parse)
  const probe=calls.find(args=>args.includes('exec')&&args.includes('node'))
  assert.ok(probe);assert.match(probe.at(-1),/\/v1\/setup/);assert.equal(JSON.stringify(probe).includes('fixture-external-bridge-token-12345678'),false)
  await writeFile(join(f.source,'fail-external-hermes'),'fixture')
  result=await terminal(client,(await api(client,'/deploy',{})).data.operation.id)
  assert.equal(result.status,'failed');assert.equal((await api(client,'/state')).data.runtime.externalHermesVerified,false)
 }finally{await f.close()}
})

test('new board and meeting-email stages persist, and calendar selection uses the protected flow instead of editable configuration fields',async()=>{
 const calls=[]
 const f=await fixture({calendarFactory:({saveConfig})=>({async selectExistingCalendar(id,input){calls.push({id,input});assert.equal(id,'cal_fixture');await saveConfig({CALENDAR_ID:id,CALENDAR_ACCOUNT_EMAIL:'nesterai@example.test',CALENDAR_ACCOUNT_DEDICATED:String(input.dedicatedAccountConfirmed),CALENDAR_SCHEDULING:String(input.enableScheduling)});return{calendarId:id,email:'nesterai@example.test'}},async listCalendars(){return[{id:'cal_fixture',state:'connected',mailboxVerified:true}]}})})
 try{
  let client=await session(f.server)
  for(const stage of ['boards','invitation','verify'])assert.equal((await api(client,'/onboarding',{stage})).data.stage,stage)
  const denied=await fetch(client.origin+'/api/setup/calendar/select',{method:'POST',headers:{cookie:client.cookie,origin:client.origin,'content-type':'application/json'},body:JSON.stringify({calendarId:'cal_fixture',enableScheduling:true,dedicatedAccountConfirmed:true})})
  assert.equal(denied.status,403);assert.equal(calls.length,0)
  const selection=await api(client,'/calendar/select',{calendarId:'cal_fixture',enableScheduling:true,dedicatedAccountConfirmed:true})
  assert.equal(selection.response.status,200);assert.equal(calls.length,1)
  const state=(await api(client,'/state')).data
  assert.equal(state.config.fields.CALENDAR_ACCOUNT_EMAIL,'nesterai@example.test');assert.equal(state.config.fields.CALENDAR_SCHEDULING,'true')
  assert.equal((await api(client,'/config',{fields:{CALENDAR_ACCOUNT_EMAIL:'forged@example.test'}})).response.status,400)
  await api(client,'/onboarding',{stage:'invitation',defer:['integrations']})
  await f.server.close();await f.start();client=await session(f.server)
  assert.deepEqual((await api(client,'/state')).data.onboarding,{stage:'invitation',deferred:['integrations'],finishedAt:null})
 }finally{await f.close()}
})
