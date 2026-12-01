import {sourceMode,localFolder,prepareProjectSource,ProjectSourceError} from '../../../tools/cli/project-source.mjs'
import {validateConfiguredMobile,selectedTelegramProjectChat} from './mobile-channels.mjs'
import { capabilitiesFor, hasCapability } from '../../../tools/shared/capabilities.mjs'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { access, appendFile, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { currentChecks,checkFingerprint, FIELD_KEYS, SECRET_KEYS, SetupError, writePrivate } from './config.mjs'
import { publishRuntimeRegistry } from '../../../tools/cli/runtime-registry.mjs'
import { inactiveFoundationServices } from '../../../tools/cli/compose-policy.mjs'
import {initializeProject,parseServiceStatus,projectSetupState} from './services.mjs'

export function runProcess(command,args,{cwd,env=process.env,timeoutMs=60_000,onOutput,signal,spawnImpl=spawn}={}) {
  return new Promise((resolve,reject)=>{
    let child;let stdout='';let stderr='';let finished=false
    const settle=(error,code)=>{if(finished)return;finished=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);if(error)reject(error);else if(code!==0)reject(new SetupError('command_failed','A setup command did not complete successfully.',502));else resolve({stdout,stderr,code})}
    const abort=()=>{child?.kill('SIGTERM');settle(new SetupError('operation_interrupted','Setup was interrupted and can be retried.',409))}
    const timer=setTimeout(()=>{child?.kill('SIGTERM');settle(new SetupError('command_timeout','A setup command exceeded its time limit. Retry to continue.',504))},timeoutMs);timer.unref()
    if(signal?.aborted){abort();return}
    try {child=spawnImpl(command,args,{cwd,env,stdio:['ignore','pipe','pipe'],shell:false})}catch{settle(new SetupError('command_unavailable','A required setup executable could not be started.',503));return}
    signal?.addEventListener('abort',abort,{once:true})
    const collect=(kind,data)=>{const text=data.toString();if(kind==='stdout')stdout=(stdout+text).slice(-1024*1024);else stderr=(stderr+text).slice(-1024*1024);onOutput?.(kind,text)}
    child.stdout?.on('data',data=>collect('stdout',data));child.stderr?.on('data',data=>collect('stderr',data))
    child.once('error',()=>settle(new SetupError('command_unavailable','A required setup executable could not be started.',503)));child.once('close',code=>settle(undefined,code))
  })
}
async function exists(path){try{await access(path);return true}catch{return false}}
function commandEnv(env){const output={...process.env};for(const key of new Set([...Object.keys(env),...FIELD_KEYS,...SECRET_KEYS]))delete output[key];for(const key of Object.keys(output))if(/^(?:NESTERAI_|COORDINATOR_|HERMES_|TEAMS_|EMAIL_|HULY_|SLACK_|ATTENDEE_|OPENAI_|OPENROUTER_|DEEPSEEK_|ANTHROPIC_|ANSWERING_|KNOWLEDGE_|MEETING_|TRANSCRIPT_|PROJECT_CONFIRMATION_)/.test(key))delete output[key];for(const key of ['COMPOSE_PROJECT_NAME','COMPOSE_FILE','COMPOSE_PROFILES','COMPOSE_ENV_FILES','COMPOSE_DISABLE_ENV_FILE'])delete output[key];return output}
export function composeArguments(sourceRoot,directory,env,profile){const args=['compose','--env-file',join(directory,'.env'),'-f',join(sourceRoot,'deploy/self-hosted/compose.yml')];if(env.SLACK_CONNECTOR_ENABLED==='true'&&profile!=='foundation')args.push('-f',join(sourceRoot,'deploy/self-hosted/compose.slack.yml'),'--profile','slack');if(env.HERMES_BRIDGE_URL)args.push('-f',join(sourceRoot,'deploy/self-hosted/compose.existing-hermes.yml'));if(hasCapability(env,'development'))args.push('--profile','development');if(['foundation','workspace'].includes(profile))args.push('--profile',profile);if(profile!=='foundation'&&env.MEMBER_MEETING_CAPTURE_ENABLED==='true')args.push('--profile','meetings');if(env.LIVE_MEETING_ENABLED==='true')args.push('--profile','participation');if(env.NESTERAI_MODEL_GATEWAY_ENABLED==='true')args.push('--profile','models');if(hasCapability(env,'development')&&env.NESTERAI_ISOLATION_ENABLED==='true')args.push('--profile','isolation');return args}
export async function preparedRuntime(sourceRoot){return (await Promise.all(['node_modules/.bin/tsc','services/coordinator/dist/src/main.js','packages/board-mcp/dist/src/index.js','packages/communication/dist/src/index.js','packages/execution-hermes/dist/src/index.js'].map(path=>exists(join(sourceRoot,path))))).every(Boolean)}
export function validateProjectInput(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new SetupError('invalid_project','Project configuration must be an object.')
  const text=(value,field,max=200)=>{if(typeof value!=='string'||!value.trim()||value.length>max||/[\r\n\0]/.test(value))throw new SetupError('invalid_project',`${field} is required and must be single-line text.`);return value.trim()}
  const id=text(input.id,'Project ID',80);if(!/^[A-Za-z0-9_-]+$/.test(id))throw new SetupError('invalid_project','Project ID must use letters, numbers, underscores or hyphens.')
  const mode=sourceMode(input);if(!['new','folder','git'].includes(mode))throw new SetupError('invalid_project_source','Choose a new project, local files or an existing Git repository.')
  let repository,folder
  if(mode==='folder'){try{folder=localFolder(input.folder)}catch(error){throw new SetupError(error.code,error.message)}}
  if(mode==='git'){
  repository=text(input.repository,'Repository',2000)
  if(repository.startsWith('-')||repository.includes('::'))throw new SetupError('invalid_repository','Choose an HTTPS, SSH or existing local Git repository.')
  if(repository.includes('://')){let url;try{url=new URL(repository)}catch{throw new SetupError('invalid_repository','Repository URL is invalid.')};if(!['https:','http:','ssh:'].includes(url.protocol)||url.password||url.search||url.hash||url.protocol!=='ssh:'&&url.username)throw new SetupError('invalid_repository','Repository URL must not embed credentials or executable remote helpers.')}
  else if(!isAbsolute(repository)&&!/^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/.test(repository))throw new SetupError('invalid_repository','Use an HTTPS or SSH URL, or an absolute local repository path.')
  }
  const actors=(value,field)=>{const items=typeof value==='string'?value.split(',').map(item=>item.trim()).filter(Boolean):value??[];if(!Array.isArray(items)||items.length>500)throw new SetupError('invalid_project',`${field} must be a list of people, or left empty for now.`);return [...new Set(items.map(item=>text(item,field)).map(item=>{if(!/^[A-Za-z0-9@._:-]+$/.test(item))throw new SetupError('invalid_project',`${field} contains an unsupported actor identity.`);return item}))]}
  const output={id,name:input.name?text(input.name,'Project name',500):id,sourceMode:mode,...(repository?{repository}:{}),...(folder?{folder}:{}),boardProjectId:input.boardProvider==='pod'?id:text(input.boardProjectId??input.boardProject,'Board project'),workspaceId:input.boardProvider==='pod'?'intentpod':text(input.workspaceId??input.workspace,'Workspace'),channelId:input.telegramChatId?`telegram:${id}`:text(input.channelId??input.channel,'Communication destination'),approverIds:actors(input.approverIds??input.approvers,'Approvers'),reviewerIds:actors(input.reviewerIds??input.reviewers,'Reviewers')}
  if(input.approvalMode!==undefined){
    if(!['scope','four_gates'].includes(input.approvalMode))throw new SetupError('invalid_approval_mode','Choose how work is approved before Sarah starts.')
    output.approvalMode=input.approvalMode
  }
  if(input.connectionId){output.connectionId=text(input.connectionId,'Connection ID',80);if(!/^[A-Za-z0-9_-]+$/.test(output.connectionId))throw new SetupError('invalid_project','Choose a valid MCP connection.')}
  output.boardProvider=input.boardProvider??(output.connectionId?'mcp':'huly')
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(output.boardProvider))throw new SetupError('invalid_project','Choose a valid board provider.')
  if(output.boardProvider==='pod'){const extra=input.memberIds??[];if(!Array.isArray(extra))throw new SetupError('invalid_project','Members must be a list of email identities.');output.memberIds=actors([...new Set([...extra,...output.approverIds,...output.reviewerIds,...(typeof input.releaseApproverIds==='string'?input.releaseApproverIds.split(','):input.releaseApproverIds??[])])],'Members')}
  if(input.policyRevision)output.policyRevision=text(input.policyRevision,'Policy revision',100)
  output.communicationProvider=input.communicationProvider??(output.channelId.startsWith('portal:')?'portal':'slack')
  if(!['slack','portal','teams','email','telegram','whatsapp'].includes(output.communicationProvider))throw new SetupError('invalid_project','Choose the member portal or a configured project communication channel.')
  if(input.telegramChatId!==undefined){if(output.communicationProvider!=='telegram'||typeof input.telegramChatId!=='string'||!/^[1-9][0-9]{0,15}$/.test(input.telegramChatId))throw new SetupError('invalid_project_chat','Choose a connected private Telegram chat.');output.telegramChatId=input.telegramChatId}
  output.releaseApproverIds=input.releaseApproverIds?actors(input.releaseApproverIds,'Release approvers'):output.approverIds
  if(input.branch){output.branch=text(input.branch,'Base branch');if(!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(output.branch)||output.branch.includes('..'))throw new SetupError('invalid_project','Base branch is invalid.')}
  if(input.initialize===true)output.initialize=true
  return output
}
export function createDeploymentManager({sourceRoot,directory,store,run=runProcess,dockerCommand='docker',npmCommand='npm',nodeCommand=process.execPath,fetchClient=fetch,prepareSource=prepareProjectSource}){
  const events=new EventEmitter();let operation=null;let running;let controller;let closed=false;let reserved=false
  const terminal=()=>operation&&['succeeded','failed','interrupted'].includes(operation.status)
  const persist=async()=>{await store.saveSetupPatch({operation});if(!running||!terminal())events.emit('progress',structuredClone(operation))}
  const check=(id,label,ok,message,version)=>({id,name:id,label,ok,status:ok?'pass':'fail',message,...(version?{version}: {})})
  const preflight=async()=>{
    const checks=[check('node','Node.js',Number(process.versions.node.split('.')[0])>=22,'Node.js 22 or newer is required.',process.versions.node)]
    const probe=async(id,label,command,args)=>{try{const result=await run(command,args,{cwd:sourceRoot,timeoutMs:15_000});const version=result.stdout.trim().slice(0,160).replace(/[\r\n]/g,' ');checks.push(check(id,label,true,`${label} is available.`,version))}catch{checks.push(check(id,label,false,`${label} is unavailable. Install or start it, then check again.`))}}
    await probe('git','Git','git',['--version']);await probe('docker','Docker',dockerCommand,['--version']);await probe('compose','Docker Compose',dockerCommand,['compose','version','--short']);await probe('engine','Docker engine',dockerCommand,['info','--format','{{.ServerVersion}}'])
    const prepared=await preparedRuntime(sourceRoot)
    checks.push({id:'dependencies',name:'dependencies',label:'IntentPod runtime',ok:prepared,status:prepared?'pass':'warn',message:prepared?'The runtime is prepared.':'Setup will install dependencies and build the runtime.'})
    return {ready:checks.filter(item=>item.id!=='dependencies').every(item=>item.ok),prepared,checks}
  }
  const start=async(type,handler,labels=[])=>{
    if(closed)throw new SetupError('setup_closed','Setup has closed.',409)
    if(running||reserved)throw new SetupError('installation_busy','Another installation operation is still running.',409)
    reserved=true
    try{
    const {setup}=await store.load();operation={id:randomUUID(),type,status:'queued',stage:'queued',message:'Waiting to start.',startedAt:new Date().toISOString(),retryable:false,configurationRevision:setup.revision,steps:labels.map(([id,label])=>({id,label,status:'pending'}))};controller=new AbortController();await persist()
    const logfile=join(directory,`setup-${operation.id}.log`);await writePrivate(logfile,'')
    const context={signal:controller.signal,async step(id,message,status='running'){operation.stage=id;operation.message=message;const step=operation.steps.find(item=>item.id===id);if(step){step.status=status;step.message=message}await appendFile(logfile,JSON.stringify({event:'stage',id,status,at:new Date().toISOString()})+'\n',{mode:0o600});await persist()},async execute(command,args,options={}){const {env}=await store.load();await appendFile(logfile,JSON.stringify({event:'command_started',stage:operation.stage,at:new Date().toISOString()})+'\n',{mode:0o600});const result=await run(command,args,{cwd:sourceRoot,env:commandEnv(env),signal:controller.signal,...options,onOutput:undefined});await appendFile(logfile,JSON.stringify({event:'command_completed',stage:operation.stage,at:new Date().toISOString()})+'\n',{mode:0o600});return result}}
    running=(async()=>{
      operation.status='running';await persist()
      try{const result=await handler(context);operation.status='succeeded';operation.stage='complete';operation.message=result?.message??'Setup operation completed.';operation.result=result??{};for(const step of operation.steps)if(step.status==='running')step.status='complete'}
      catch(error){operation.status=controller.signal.aborted?'interrupted':'failed';operation.stage=operation.status;operation.message=error instanceof SetupError?error.message:'Setup could not finish. Saved configuration and existing work are preserved; retry to continue.';operation.errorCode=error instanceof SetupError?error.code:'operation_failed';operation.retryable=true;for(const step of operation.steps)if(step.status==='running')step.status='failed'}
      finally{operation.finishedAt=new Date().toISOString();await persist();running=undefined;events.emit('progress',structuredClone(operation))}
    })()
    reserved=false
    return structuredClone(operation)
    }catch(error){reserved=false;throw error}
  }
  return {
    preflight,
    async services(){
      const {env,profile}=await store.load(),registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8'))
      const projectSetups=await projectSetupState(directory,registry.projects)
      try{const result=await run(dockerCommand,[...composeArguments(sourceRoot,directory,env,profile),'ps','--all','--format','json'],{cwd:sourceRoot,env:commandEnv(env),timeoutMs:15000});return{available:true,checkedAt:new Date().toISOString(),services:parseServiceStatus(result.stdout),projectSetups}}
      catch{return{available:false,checkedAt:new Date().toISOString(),services:[],projectSetups,message:'Docker service status could not be read. Check Docker and refresh.'}}
    },
    async initializeProject(id){
      if(!/^[A-Za-z0-9_-]{1,80}$/.test(id))throw new SetupError('invalid_project','Choose a registered project.')
      return start('project',async context=>{
        const {env,profile}=await store.load(),registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8')),project=registry.projects.find(item=>item.id===id)
        if(!hasCapability(env,'development')||!project)throw new SetupError('project_not_available','Enable Development and register this project before preparing it.',409)
        const setup=await initializeProject({directory,project,env,execute:context.execute,compose:composeArguments(sourceRoot,directory,env,profile),dockerCommand,fetchClient,step:context.step})
        return{message:'Project knowledge folder, NesterAI binding and Hermes board are ready.',projectId:id,setup}
      },[['knowledge','Prepare project knowledge'],['hermes','Prepare Hermes Kanban board']])
    },
    async initialize(){const {setup}=await store.load();operation=setup.operation??null;if(operation&&['running','queued'].includes(operation.status)){operation={...operation,status:'interrupted',stage:'interrupted',message:'Previous setup stopped. Retry to continue with the saved installation.',retryable:true,finishedAt:new Date().toISOString()};await persist()}},
    status:()=>structuredClone(running&&terminal()?{...operation,status:'running',stage:'finalizing',message:'Saving the completed operation.'}:operation),busy:()=>!!running||reserved,
    subscribe(callback){events.on('progress',callback);return()=>events.off('progress',callback)},
    start,
    async prepare(){return start('prepare',async context=>{
      if(await preparedRuntime(sourceRoot))return {message:'The existing IntentPod runtime is ready.',prepared:true}
      if(!await exists(join(sourceRoot,'node_modules/.bin/tsc'))){await context.step('dependencies','Installing IntentPod dependencies.');await context.execute(npmCommand,['ci','--ignore-scripts'],{timeoutMs:600_000});await context.step('dependencies','Dependencies installed.','complete')}
      await context.step('build','Building the IntentPod runtime.');await context.execute(npmCommand,['run','build'],{timeoutMs:600_000});await context.step('build','Runtime prepared.','complete')
      return {message:'IntentPod is prepared.',prepared:true}
    },[['dependencies','Install dependencies'],['build','Build IntentPod']])},
    async project(input){const project=validateProjectInput(input);if(project.telegramChatId)selectedTelegramProjectChat((await store.load()).env,project.telegramChatId);else if(['telegram','whatsapp'].includes(project.communicationProvider)){const {env}=await store.load(),{mobileRoutes}=await import('./mobile-channels.mjs'),routes=mobileRoutes(project.communicationProvider,env[project.communicationProvider.toUpperCase()+'_NATIVE_ROUTES']);if(routes[project.channelId]?.projectId!==project.id)throw new SetupError('invalid_project_destination','Choose a configured messaging destination bound to this project.',409)}return start('project',async context=>{
      await context.step('repository','Preparing the project working folder.')
      try{await prepareSource({directory,env:(await store.load()).env,...project,sourceRoot})}catch(error){if(error instanceof ProjectSourceError)throw new SetupError(error.code,error.message,409);throw error}
      const args=[join(sourceRoot,'tools/cli/nesterai.mjs'),'project','link','--config',directory,'--source',sourceRoot,'--id',project.id,'--name',project.name,'--source-mode',project.sourceMode,'--board-project',project.boardProjectId,'--workspace',project.workspaceId,'--channel',project.channelId,'--communication',project.communicationProvider];if(project.branch)args.push('--branch',project.branch)
      if(project.approvalMode)args.push('--approval-mode',project.approvalMode)
      if(project.repository)args.push('--repository',project.repository)
      if(project.folder)args.push('--folder',project.folder)
      args.push('--board-provider',project.boardProvider)
      if(project.telegramChatId)args.push('--telegram-chat',project.telegramChatId)
      if(project.memberIds?.length)args.push('--members',project.memberIds.join(','))
      for(const [flag,values]of [['--approvers',project.approverIds],['--reviewers',project.reviewerIds],['--release-approvers',project.releaseApproverIds]])if(values.length)args.push(flag,values.join(','))
      if(project.boardProvider==='pod')args.push('--live','true')
      if(project.connectionId)args.push('--connection',project.connectionId,'--live','true')
      if(project.policyRevision)args.push('--policy-revision',project.policyRevision)
      await context.execute(nodeCommand,args,{timeoutMs:300_000});await context.step('repository','Project files prepared and project registered.','complete')
      if(project.initialize){const {env,profile}=await store.load(),registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8')),saved=registry.projects.find(item=>item.id===project.id);if(!saved)throw new SetupError('project_not_registered','Project registration could not be read back.',502);await initializeProject({directory,project:saved,env,execute:context.execute,compose:composeArguments(sourceRoot,directory,env,profile),dockerCommand,fetchClient,step:context.step})}
      return {message:project.initialize?'Project knowledge folder, NesterAI binding and Hermes board are ready.':project.connectionId?'Project registered with the running coordinator. No redeployment is required.':'Project saved and registered when the coordinator is available.',projectId:project.id,registered:project.boardProvider==='pod'||Boolean(project.connectionId)}
    },[['repository','Prepare project files and register project'],...(project.initialize?[['knowledge','Prepare project knowledge'],['hermes','Prepare Hermes Kanban board']]:[])])},
    async deploy({build=true}={}){return start('deploy',async context=>{
      await context.step('preflight','Checking deployment prerequisites.');const host=await preflight();if(!host.ready)throw new SetupError('prerequisites_missing','Docker, Docker Compose, Git and Node.js must be ready before deployment.',409);await context.step('preflight','Host prerequisites are ready.','complete')
      const {env,profile}=await store.load();if(hasCapability(env,'development'))validateConfiguredMobile(env);if(hasCapability(env,'development')&&env.SARAH_AUTH_MODE==='chatgpt_subscription'&&env.NESTERAI_MODEL_PROXY_ENFORCED==='true')throw new SetupError('subscription_budget_unsupported','Use Sarah API-key authentication for projects requiring enforced per-request monetary budgets. ChatGPT plan requests do not support output-token caps.',409);const base=composeArguments(sourceRoot,directory,env,profile)
      if(env.SLACK_CONNECTOR_ENABLED==='true'&&['SLACK_BOT_TOKEN','SLACK_SIGNING_SECRET','SLACK_TEAM_ID','SLACK_APP_ID','SLACK_APPROVED_CHANNEL_ID'].some(key=>!env[key]))throw new SetupError('slack_configuration_missing','Configure the Slack app, workspace, bot token, signing secret and operator channel in Integrations before enabling its connector.',409)
      if(profile!=='foundation'&&env.MEMBER_MEETING_CAPTURE_ENABLED==='true'){
        const missing=['ATTENDEE_BASE_URL','ATTENDEE_API_KEY','ATTENDEE_WEBHOOK_SECRET','MEETING_INGEST_PUBLIC_URL'].filter(key=>!env[key])
        if(missing.length||env.ATTENDEE_WEBHOOK_CONFIGURED!=='true')throw new SetupError('capture_configuration_missing','Connect Attendee and configure its signed public webhook before enabling meeting attendance.',409)
        if(new URL(env.MEETING_INGEST_PUBLIC_URL).protocol!=='https:')throw new SetupError('capture_https_required','Meeting callbacks require a public HTTPS address.',409)
        const {probeIntegration}=await import('./integrations.mjs')
        if((await probeIntegration('attendee',env)).status!=='connected')throw new SetupError('capture_connection_failed','Attendee did not verify this connection. Correct its URL or API key and retry.',409)
      }
      await publishRuntimeRegistry(directory)
      if(build){await context.step('build',hasCapability(env,'development')?'Building IntentPod and installing the supported Hermes runtime.':'Building the selected Pod services.');await context.execute(dockerCommand,[...base,'build'],{timeoutMs:2_700_000});await context.step('build','Images built.','complete')}
      await context.step('services',hasCapability(env,'development')?'Starting IntentPod services and Sarah.':'Starting the selected Pod services.')
      const inactive=[...inactiveFoundationServices(profile,env),...(env.HERMES_BRIDGE_URL?['hermes','hermes-bridge']:[])]
      if(inactive.length)await context.execute(dockerCommand,[...base,'--profile','foundation','--profile','development','--profile','isolation','stop',...new Set(inactive)],{timeoutMs:120_000})
      await context.execute(dockerCommand,[...base,'up','-d','--wait','--wait-timeout','300'],{timeoutMs:600_000});await context.step('services','Compose reports healthy services.','complete')
      await context.step('health','Verifying the coordinator is reachable.');const port=env.COORDINATOR_PORT??'3500';const response=await fetchClient(`http://127.0.0.1:${port}/health`,{redirect:'error',signal:AbortSignal.timeout(15_000)});if(!response.ok||(await response.json()).status!=='ok')throw new SetupError('coordinator_unhealthy','Containers started, but the coordinator is not ready. Inspect the installation and retry.',502);await context.step('health','Coordinator health verified.','complete')
      if(env.HERMES_BRIDGE_URL&&hasCapability(env,'development')){
        const {setup}=await store.load();await store.saveSetupPatch({runtime:{...setup.runtime,externalHermesFingerprint:null}})
        const script="const r=await fetch(process.env.HERMES_BRIDGE_URL.replace(/\\/$/,'')+'/v1/setup',{headers:{authorization:'Bearer '+process.env.HERMES_BRIDGE_TOKEN},redirect:'error',signal:AbortSignal.timeout(15000)});if(!r.ok)process.exit(1);const b=await r.json();if(b.schemaVersion!==1||b.runtime!=='hermes'||b.prepareProject!==true)process.exit(1)"
        try{await context.execute(dockerCommand,[...base,'exec','-T','coordinator','node','--input-type=module','-e',script],{timeoutMs:30000})}
        catch{throw new SetupError('external_hermes_unreachable','Pod’s Docker service could not verify the existing Hermes bridge. Check its HTTPS address, private key and Pod bridge version, then retry.',502)}
      }
      await store.saveSetupPatch({runtime:{servicesHealthy:true,profile,capabilities:capabilitiesFor(env),verifiedAt:new Date().toISOString(),...(env.HERMES_BRIDGE_URL?{externalHermesFingerprint:checkFingerprint(env,'hermes')}:{})}})
      const current=await store.load();const checks=currentChecks(current.env,current.setup);const needed=profile==='foundation'?['models','huly','slack','attendee']:profile==='workspace'?['models','huly']:['models','huly','authority'];const missingConnections=needed.filter(kind=>checks[kind]?.status!=='connected')
      let meetingsConfigured=false
      if(profile==='foundation'){
        const {attendeeGuidance}=await import('./integrations.mjs');const guidance=attendeeGuidance(current.env)
        meetingsConfigured=guidance.meetingsConfigured===true&&Boolean(guidance.webhookUrl)
        if(!meetingsConfigured)missingConnections.push('meeting-calendar-and-webhook')
        if(checks.huly?.details?.foundationAccountVerified!==true)missingConnections.push('foundation-huly-account')
      }else if(profile==='core'){if(checks.authority?.status!=='connected')missingConnections.push('project-membership-authority');}else{if(checks.huly?.details?.foundationAccountVerified!==true)missingConnections.push('workspace-huly-account');}
      if(profile==='core'){missingConnections.splice(0,missingConnections.length,...(hasCapability(env,'development')?['project']:['space']));}
      return {message:profile==='core'?'Core services and your shared board are running. Name your first project to start locally. Git connections, members and external integrations can be added later.':missingConnections.length?'Services are healthy. Finish connection verification before running delivery.':'Services are healthy and saved connection checks passed; a real delivery remains to be verified.',servicesHealthy:true,integrationsReady:missingConnections.length===0,missingConnections,profile,meetingsConfigured,webhookDeliveryVerified:false,deliveryVerified:false}
    },[['preflight','Check host'],...(build?[['build','Build selected services']]:[]),['services','Start services'],['health','Verify service health']])},
    async close(){closed=true;if(running){controller.abort();await running.catch(()=>{})}events.removeAllListeners()}
  }
}
