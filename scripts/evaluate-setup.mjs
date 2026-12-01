import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { request as httpRequest } from 'node:http'
import { startSetupServer } from '../apps/setup/server.mjs'
import { composeArguments } from '../apps/setup/lib/deploy.mjs'

const execute=promisify(execFile)
const sourceRoot=fileURLToPath(new URL('../',import.meta.url))
const directory=await mkdtemp(join(tmpdir(),'nesterai-guided-smoke-'))
let setup,compose,dockerEnv,started=false
const startedAt=new Date().toISOString()
const report={kind:'guided-setup-real-docker',startedAt,connections:'Not configured: no external board, Slack or meeting writes are performed.'}
try {
  setup=await startSetupServer({sourceRoot,configDirectory:join(directory,'installation'),port:0})
  const sessionResponse=await fetch(`${setup.origin}/api/setup/session`,{method:'POST',headers:{origin:setup.origin,authorization:`Bearer ${new URL(setup.url).hash.slice('#token='.length)}`}})
  assert.equal(sessionResponse.status,200)
  const {csrfToken}=await sessionResponse.json(),cookie=sessionResponse.headers.get('set-cookie').split(';')[0]
  const request=async(path,body)=>{
    const response=await fetch(`${setup.origin}/api/setup${path}`,{method:body===undefined?'GET':'POST',headers:{cookie,origin:setup.origin,'x-csrf-token':csrfToken,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})})
    const result=await response.json()
    if(!response.ok)throw new Error(`Setup ${path} failed: ${result.error??response.status}`)
    return result
  }
  const preflight=await request('/preflight');assert.equal(preflight.ready,true)
  report.prerequisites=preflight.checks.map(({id,ok})=>({id,ok}))
  await request('/config',{profile:'core',fields:{SARAH_MODEL:'fixture-model',SARAH_PROVIDER:'openai',MEMBER_PORTAL_PUBLIC_URL:'https://members.example.test'}})
  const operation=async(path,body={})=>{
    let {operation}=await request(path,body)
    const deadline=Date.now()+45*60*1000
    while(!['succeeded','failed','interrupted'].includes(operation.status)){
      if(Date.now()>deadline)throw new Error(`Setup ${path} timed out`)
      await new Promise(resolve=>setTimeout(resolve,1000))
      operation=(await request('/deploy/status')).operation
    }
    assert.equal(operation.status,'succeeded',`${path}: ${operation.message}`)
    return operation
  }
  await operation('/prepare')
  const repository=join(directory,'fixture-repository');await mkdir(repository)
  await execute('git',['init','--initial-branch=main','--',repository])
  await writeFile(join(repository,'README.md'),'Disposable guided setup smoke fixture.\n')
  await execute('git',['-C',repository,'add','README.md'])
  await execute('git',['-C',repository,'-c','user.name=Setup fixture','-c','user.email=setup@example.test','commit','-m','fixture'])
  const {env}=await setup.store.load();compose=composeArguments(sourceRoot,setup.store.directory,env,'core')
  compose.splice(1,0,'--project-name',env.NESTERAI_INSTALLATION_NAME)
  dockerEnv={...process.env}
  for(const key of Object.keys(dockerEnv))if(key in env||/^(COMPOSE_|NESTERAI_|HULY_|SARAH_|SLACK_|ATTENDEE_|CALENDAR_|GOOGLE_|COORDINATOR_|MEETING_|ANSWERING_|KNOWLEDGE_|HERMES_|OPENAI_|OPENROUTER_|ANTHROPIC_|DEEPSEEK_)/.test(key))delete dockerEnv[key]
  started=true
  console.log('Building and deploying an isolated core installation through the guided HTTP API…')
  const deployment=await operation('/deploy')
  assert.equal(deployment.result.servicesHealthy,true)
  assert.equal(deployment.result.integrationsReady,false)
  const emptyProjects=await fetch(`http://127.0.0.1:${env.COORDINATOR_PORT}/v1/projects`,{headers:{authorization:`Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`}})
  assert.equal(emptyProjects.status,200);assert.equal((await emptyProjects.json()).projects.length,0)
  await operation('/project',{id:'setup-fixture',name:'Setup fixture',repository,boardProvider:'pod',channelId:'portal:setup-fixture',communicationProvider:'portal',approverIds:['member:fixture-member@example.test'],reviewerIds:['member:fixture-reviewer@example.test'],initialize:true})
  report.deployBeforeProject=true
  const projects=await fetch(`http://127.0.0.1:${env.COORDINATOR_PORT}/v1/projects`,{headers:{authorization:`Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`}})
  assert.equal(projects.status,200)
  const registered=await projects.json()
  assert.equal(JSON.stringify(registered).includes('setup-fixture'),true)
  const runtime=JSON.parse(await readFile(join(env.NESTERAI_RUNTIME_CONFIG_DIRECTORY,'projects.json'),'utf8'))
  assert.equal(runtime.projects[0].id,'setup-fixture')
  const memberBase=`http://127.0.0.1:${env.MEMBER_PORTAL_PORT??3510}`,memberOrigin=new URL(env.MEMBER_PORTAL_PUBLIC_URL).origin
  const memberHeaders={host:new URL(memberOrigin).host,origin:memberOrigin,'content-type':'application/json'}
  const publicRequest=(path,{headers=memberHeaders,body,operator=false}={})=>new Promise((resolve,reject)=>{
    const request=httpRequest(`${memberBase}/api/${operator?'operator':'member'}${path}`,{method:body===undefined?'GET':'POST',headers},response=>{
      const chunks=[];let size=0
      response.on('data',chunk=>{size+=chunk.length;if(size>1_000_000)request.destroy(new Error('Member response exceeds fixture bound'));else chunks.push(chunk)})
      response.on('end',()=>resolve({status:response.statusCode,headers:new Headers(Object.fromEntries(Object.entries(response.headers).filter(([,value])=>value!==undefined).map(([key,value])=>[key,Array.isArray(value)?value.join(','):value]))),json:async()=>JSON.parse(Buffer.concat(chunks).toString('utf8'))}))
    })
    request.on('error',reject);request.setTimeout(15_000,()=>request.destroy(new Error('Member fixture request timed out')));request.end(body===undefined?undefined:JSON.stringify(body))
  })
  assert.equal((await fetch(`${memberBase}/health`)).status,200)
  const operatorResponse=await publicRequest('/invitations',{operator:true,headers:{host:new URL(memberOrigin).host,authorization:`Bearer ${env.MEMBER_PORTAL_INTERNAL_TOKEN}`,'content-type':'application/json'},body:{email:'fixture-member@example.test',projectIds:['setup-fixture'],expiresInHours:24}})
  assert.equal(operatorResponse.status,201);const invitation=await operatorResponse.json()
  const fragment=new URLSearchParams(new URL(invitation.inviteUrl).hash.slice(1)),inviteToken=fragment.get('invite')??fragment.get('token')
  const memberSessionResponse=await publicRequest('/session',{body:{token:inviteToken}})
  assert.equal(memberSessionResponse.status,200);const memberSession=await memberSessionResponse.json(),memberCookie=memberSessionResponse.headers.get('set-cookie').split(';')[0]
  const memberApi=async(path,body)=>publicRequest(path,{headers:{...memberHeaders,cookie:memberCookie,'x-csrf-token':memberSession.csrfToken},body})
  const nativeTasks=await memberApi('/projects/setup-fixture/features');assert.equal(nativeTasks.status,200);assert.equal((await nativeTasks.json()).workspace.boardProvider,'pod')
  const proposal=await memberApi('/tasks',{projectId:'setup-fixture',eventId:'guided-native-proposal',title:'Fixture task',description:'Proposed synthetic behavior',criteria:'Synthetic output is deterministic'});assert.equal(proposal.status,202);const proposedTask=await proposal.json();assert.equal(proposedTask.state,'awaiting_approval');assert.equal(proposedTask.assignmentIds.length,0)
  const discussion=await memberApi(`/features/${proposedTask.id}/comments`,{projectId:'setup-fixture',eventId:'guided-comment',scopeHash:proposedTask.currentScopeHash,body:'Synthetic discussion, not execution approval.'});assert.equal(discussion.status,200)
  assert.equal((await memberApi('/connections/slack/request',{message:'Fixture pending provider approval.'})).status,201)
  await execute('docker',[...compose,'restart','member-portal'],{env:dockerEnv,timeout:60_000,maxBuffer:100_000})
  let healthy=false
  for(let attempt=0;attempt<30;attempt++){
    try{healthy=(await fetch(`${memberBase}/health`,{signal:AbortSignal.timeout(1000)})).ok}catch{}
    if(healthy)break
    await new Promise(resolve=>setTimeout(resolve,500))
  }
  assert.equal(healthy,true)
  const restoredStateResponse=await memberApi('/state');assert.equal(restoredStateResponse.status,200)
  const restoredState=await restoredStateResponse.json();assert.equal(restoredState.requests[0].status,'pending');assert.equal(restoredState.projects.length,1);const retained=await memberApi('/projects/setup-fixture/features');assert.equal(retained.status,200);const retainedTasks=await retained.json();assert.equal(retainedTasks.features[0].id,proposedTask.id);assert.equal(retainedTasks.workspace.comments.length,1);assert.equal(retainedTasks.workspace.runs.length,0)
  assert.equal(JSON.stringify(restoredState).includes(env.MEMBER_PORTAL_INTERNAL_TOKEN),false)
  const revoked=await execute(process.execPath,[join(sourceRoot,'tools/cli/nesterai.mjs'),'member','revoke','--id',invitation.invitation.id,'--config',setup.store.directory,'--source',sourceRoot],{timeout:30_000,maxBuffer:100_000})
  assert.equal(JSON.parse(revoked.stdout).invitation.revokedAt!==undefined,true)
  assert.equal((await memberApi('/state')).status,401)
  report.memberPortal={publicOriginHeaderSimulation:true,healthWithPublicDomain:true,invitationAccepted:true,pendingProgressSurvivesRestart:true,nativeProjectMembershipVerified:true,sharedProposalAndDiscussionSurviveRestart:true,noExecutionWithoutApproval:true,cliRevocationInvalidatesSession:true}
  await execute('docker',[...compose,'exec','-T','coordinator','node','-e',"const fs=require('node:fs'); const r=JSON.parse(fs.readFileSync('/etc/nesterai/projects.json','utf8')); if(r.projects[0].id!=='setup-fixture'||fs.existsSync('/etc/nesterai/.env'))process.exit(1)"],{env:dockerEnv,maxBuffer:100_000})
  report.passed=true;report.servicesHealthy=true;report.integrationsReady=false;report.registeredProjects=1;report.runtimeRegistryReadable=true;report.finishedAt=new Date().toISOString()
} finally {
  await setup?.close()
  if(started&&compose)await execute('docker',[...compose,'down','--volumes','--remove-orphans'],{env:dockerEnv,timeout:120_000,maxBuffer:500_000})
}
const output=resolve(process.argv[2]??'.data/evidence/guided-setup-docker.json')
await mkdir(resolve(output,'..'),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
console.log(JSON.stringify({passed:report.passed,report:output,servicesHealthy:report.servicesHealthy,integrationsReady:report.integrationsReady}))
