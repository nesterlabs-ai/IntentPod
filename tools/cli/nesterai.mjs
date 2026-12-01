#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile, access, rename } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { updateProjectRegistry, publishRuntimeRegistry, prepareRepositoryPermissions } from './runtime-registry.mjs'
import { prepareProjectSource } from './project-source.mjs'
import { inactiveFoundationServices } from './compose-policy.mjs'
import { launchPod, registerCommand } from './launcher.mjs'
import { inspectConsole, startBackgroundConsole, stopConsole } from './setup-process.mjs'
import { packageMetadata, resolveConfigDirectory, resolveRuntimeSource } from './runtime-source.mjs'

const help = `IntentPod self-hosted setup
  intentpod                         Resume setup or open your workspace
  intentpod --settings              Open operator settings
  npx intentpod
  intentpod --version
  intentpod setup [--config DIR] [--source REPO] [--port PORT] [--no-open] [--foreground]
  intentpod setup status|stop|restart [--config DIR] [--no-open] [--json]
  intentpod init [--config DIR] [--source REPO] [--prepare-only] [--profile foundation]
  intentpod up|down|logs [--config DIR] [--source REPO] [--profile foundation]
  intentpod doctor|status [--config DIR]
  intentpod project link --id ID [--repository URL_OR_PATH | --folder ABSOLUTE_PATH] --board-project ID --workspace ID --channel ID [--approvers IDS] [--reviewers IDS] [--approval-mode four_gates|scope] [--connection ID --board-provider mcp] [--policy-revision REV] [--config DIR]
  intentpod project configure --id ID --actor ID --file PROJECT_JSON [--config DIR]
  intentpod member invite --email EMAIL --projects IDS [--expires-hours 72] [--config DIR]
  intentpod member list|revoke [--id INVITATION_ID] [--config DIR]
  intentpod meeting --project ID --file TRANSCRIPT [--config DIR]
  intentpod api GET|POST /v1/PATH [--file JSON] [--config DIR]
Start with setup to check the machine, connect models and deploy core services. Add board integrations, projects and members from the running dashboard. init remains available for automation.`

function parse(args) {
  const positionals = [], flags = {}
  for (let index = 0; index < args.length; index++) {
    if (!args[index].startsWith('--')) { positionals.push(args[index]); continue }
    const name = args[index].slice(2)
    if (['prepare-only', 'help', 'no-open', 'version', 'foreground', 'json', 'settings'].includes(name)) { flags[name] = true; continue }
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`--${name} requires a value`)
    flags[name] = args[++index]
  }
  return { positionals, flags }
}
async function exists(path) { try { await access(path); return true } catch { return false } }
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: options.capture ? 'pipe' : 'inherit', encoding: 'utf8', ...options })
  if (result.error || result.status !== 0) throw new Error(`${command} failed${options.capture ? `: ${(result.stderr || result.error?.message || '').slice(0, 600)}` : ''}`)
  return result.stdout?.trim()
}
function parseEnv(text) {
  const env = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (match) env[match[1]] = match[2].startsWith('"') ? JSON.parse(match[2]) : match[2].startsWith("'") && match[2].endsWith("'") ? match[2].slice(1,-1).replace(/\\'/g,"'") : match[2]
  }
  return env
}
async function writePrivate(path, value, exclusive = false) {
  if (exclusive) return writeFile(path, value, { mode: 0o600, flag: 'wx' })
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(temporary, value, { mode: 0o600, flag: 'wx' }); await rename(temporary, path)
}
async function sourceRoot(flags,directory) {return resolveRuntimeSource({flags,configDirectory:directory})}
function composeArgs(source, directory, env, profiles) {
  const args = ['compose', '--env-file', join(directory, '.env'), '-f', join(source, 'deploy/self-hosted/compose.yml')]
  if (env.HERMES_BRIDGE_URL) args.push('-f', join(source, 'deploy/self-hosted/compose.existing-hermes.yml'))
  const capabilities=(env.NESTERAI_CAPABILITIES??'knowledge,development').split(',')
  const selected=(profiles??env.NESTERAI_COMPOSE_PROFILES??'').split(',').map(value=>value.trim()).filter(Boolean)
  if(capabilities.includes('development')&&!selected.includes('development'))selected.push('development')
  if(!capabilities.includes('development')&&selected.some(value=>['development','foundation','workspace','isolation'].includes(value)))throw new Error('Enable development in guided setup before starting development profiles')
  if(!selected.includes('foundation')&&env.SLACK_CONNECTOR_ENABLED==='true'){args.push('-f',join(source,'deploy/self-hosted/compose.slack.yml'));if(!selected.includes('slack'))selected.push('slack')}
  if(!selected.includes('foundation')&&env.MEMBER_MEETING_CAPTURE_ENABLED==='true'&&!selected.includes('meetings'))selected.push('meetings')
  if(env.LIVE_MEETING_ENABLED==='true'&&!selected.includes('participation'))selected.push('participation')
  if(env.NESTERAI_MODEL_GATEWAY_ENABLED==='true'&&!selected.includes('models'))selected.push('models')
  if(capabilities.includes('development')&&env.NESTERAI_ISOLATION_ENABLED==='true'&&!selected.includes('isolation'))selected.push('isolation')
  for(const profile of selected)args.push('--profile',profile)
  return args
}
async function request(env, path, body, method = body === undefined ? 'GET' : 'POST') {
  if (!path.startsWith('/v1/') || path.includes('..')) throw new Error('API path must start with /v1/')
  const base = env.COORDINATOR_URL ?? `http://127.0.0.1:${env.COORDINATOR_PORT ?? 3500}`
  const response = await fetch(`${base.replace(/\/+$/, '')}${path}`, { method, redirect: 'error', headers: { authorization: `Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) })
  const result = await response.json()
  if (!response.ok) throw new Error(`Coordinator ${response.status}: ${result.because ?? result.code ?? 'request failed'}`)
  return result
}

export async function main(args = process.argv.slice(2)) {
  const { positionals, flags } = parse(args)
  const command = positionals[0]??'launch'
  if(flags.version){console.log((await packageMetadata()).version);return}
  if (flags.help || command === 'help') { console.log(help); return }
  const directory = await resolveConfigDirectory({flags})
  if(['launch','install'].includes(command)){
    const source=await sourceRoot(flags,directory)
    await mkdir(directory,{recursive:true,mode:0o700})
    let registration
    if(command==='install')registration=await registerCommand({source,directory})
    const port=flags.port===undefined?3710:Number(flags.port)
    if(!Number.isInteger(port)||port<0||port>65535)throw new Error('--port must be an integer from 0 to 65535')
    const target=await launchPod({source,directory,settings:flags.settings===true,port,explicitPort:flags.port!==undefined,onProgress:message=>{if(!flags.json)console.log(message)}})
    if(flags.json)console.log(JSON.stringify({...target,...(registration?{registration}:{})}))
    else{
      console.log(target.stage==='workspace'?'Opening your project workspace.':target.stage==='settings'?'Opening Pod Settings.':'Continue installation from your saved setup step.')
      console.log('Open IntentPod: '+target.url)
      console.log('Configuration stays available in the background. You can close this terminal.')
      if(registration)console.log(registration.newTerminal?'Command installed. Open a new terminal and run intentpod.':'Command installed. Run intentpod to open Pod anytime.')
    }
    if(!flags['no-open']&&!flags.json){const opener=process.platform==='darwin'?'open':process.platform==='win32'?'explorer.exe':'xdg-open',child=spawn(opener,[target.url],{stdio:'ignore'});child.on('error',()=>console.log('Open the IntentPod link above in your browser.'));child.unref()}
    return target
  }
  if (command === 'setup') {
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Install Node.js 22 or newer from https://nodejs.org, then run setup again')
    const action=positionals[1]??'start'
    if(!['start','status','stop','restart'].includes(action))throw new Error('Use setup, setup status, setup stop or setup restart')
    if(action==='status'){
      const status=await inspectConsole(directory)
      if(flags.json)console.log(JSON.stringify(status))
      else console.log(status.running?(status.starting?'The configuration console is starting.':'Configuration console is running ('+status.mode+').\nOpen IntentPod configuration: '+status.url):'Configuration console is stopped. Run intentpod setup to reopen it.')
      return status
    }
    if(action==='stop'){
      const stopped=await stopConsole(directory)
      console.log(flags.json?JSON.stringify(stopped):stopped.stopped?'Configuration console stopped. Deployed Pod services keep running.':'Configuration console is already stopped.')
      return stopped
    }
    const source = await sourceRoot(flags,directory)
    const port = flags.port === undefined ? 3710 : Number(flags.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer from 0 to 65535')
    if(action==='restart')await stopConsole(directory)
    let server
    if(flags.foreground){
    const { startSetupServer } = await import(pathToFileURL(join(source, 'apps/setup/server.mjs')).href)
    try { server = await startSetupServer({sourceRoot:source,configDirectory:directory,port}) }
    catch (error) {
      if(error.code==='setup_already_running'){
        const record=JSON.parse(await readFile(join(directory,'.setup-server.lock'),'utf8'))
        let existing;try{existing=new URL(record.url)}catch{throw error}
        if(existing.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(existing.hostname)||existing.username||existing.password||existing.pathname!=='/'||existing.search||!/^#token=[A-Za-z0-9_-]{43}$/.test(existing.hash))throw error
        server={url:existing.href,existing:true}
      }else{
      if (error.code !== 'EADDRINUSE' || flags.port !== undefined) throw error
      server = await startSetupServer({sourceRoot:source,configDirectory:directory,port:0})
      }
    }

    }else server=await startBackgroundConsole({source,directory,port,explicitPort:flags.port!==undefined})
    if(flags.json)console.log(JSON.stringify({running:true,url:server.url,pid:server.pid??process.pid,mode:server.mode??'foreground'}))
    else{
      console.log('\nOpen IntentPod configuration: '+server.url+'\n')
      console.log(flags.foreground?(server.existing?'The configuration console is already running. Reuse its private link.':'Foreground mode: keep this terminal open. Ctrl+C closes the console; deployed services keep running.'):server.mode==='foreground'?'An existing foreground console is running. Use intentpod setup restart to move it to the background.':(server.existing?'The configuration console is already running in the background.':'The configuration console is running in the background.')+' You can close this terminal.')
      console.log('Reopening setup preserves saved settings and guided progress. Use intentpod setup status to find the link and intentpod setup stop to stop only the console.\n')
      try{const settings=parseEnv(await readFile(join(directory,'.env'),'utf8')),portal=new URL(settings.MEMBER_PORTAL_PUBLIC_URL??'http://127.0.0.1:'+(settings.MEMBER_PORTAL_PORT??3510));if((portal.protocol==='https:'||portal.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(portal.hostname))&&!portal.username&&!portal.password)console.log('Team workspace: '+new URL('/members',portal).href+' (open a member invitation to sign in).\n')}catch{}

    }
    if (!flags['no-open']&&!flags.json) {
      const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open'
      const child = spawn(command, [server.url], {stdio:'ignore'})
      child.on('error', () => console.log('Open the configuration link above in your browser.'))
      child.unref()
    }
    if(!flags.foreground||server.existing)return server
    const shutdown = () => { server.close().catch(() => {}).finally(() => { process.exitCode=0 }) }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    return server
  }
  if (command === 'init') {
    const source = await sourceRoot(flags,directory)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await mkdir(join(directory, 'repositories'), { recursive: true, mode: 0o700 })
    try { await writePrivate(join(directory, 'projects.json'), '{"projects":[]}\n', true) }
    catch (error) { if(error.code!=='EEXIST')throw error }
    const runtimeDirectory=await publishRuntimeRegistry(directory)
    if (!await exists(join(directory, '.env'))) {
      const token = () => randomBytes(32).toString('hex')
      const env = {
        NESTERAI_MODEL_AUTH_DIRECTORY:join(directory,'model-auth'),NESTERAI_INSTALLATION_NAME: `nesterai-${createHash('sha256').update(directory).digest('hex').slice(0,12)}`,
        SARAH_MODEL_GATEWAY_TOKEN:token(), COORDINATOR_MODEL_GATEWAY_TOKEN:token(), NESTERAI_SUPERVISOR_TOKEN: token(), COORDINATOR_INTERNAL_TOKEN: token(), HERMES_GATEWAY_CONTROL_TOKEN: token(), HERMES_BRIDGE_TOKEN: token(), POSTGRES_PASSWORD: token(),
        ANSWERING_INTERNAL_SECRET: token(), KNOWLEDGE_HANDOFF_SECRET: token(), KNOWLEDGE_AUTHORITY_SECRET: token(), INTERNAL_API_TOKEN: token(), TRANSCRIPT_UPLOAD_SECRET: token(), MEMBER_PORTAL_INTERNAL_TOKEN:token(),
        NESTERAI_UID: String(process.getuid?.() || 10001), NESTERAI_GID: String(process.getgid?.() || 10001),
        NESTERAI_PROJECTS_FILE: join(directory, 'projects.json'), NESTERAI_RUNTIME_CONFIG_DIRECTORY:runtimeDirectory, NESTERAI_REPOSITORIES_PATH: join(directory, 'repositories'),
        COORDINATOR_PORT: process.env.COORDINATOR_PORT || '3500', MEMBER_PORTAL_PORT:process.env.MEMBER_PORTAL_PORT||'3510', SARAH_MODEL: process.env.SARAH_MODEL || process.env.OPENAI_MODEL || '', SARAH_PROVIDER: process.env.SARAH_PROVIDER || (process.env.SARAH_BASE_URL ? 'custom' : 'openai')
      }
      for (const key of ['SARAH_BASE_URL','OPENAI_API_KEY','OPENAI_BASE_URL','DEEPSEEK_API_KEY','ANTHROPIC_API_KEY','OPENROUTER_API_KEY','HERMES_BRIDGE_URL','HULY_MCP_URL','HULY_MCP_TOKEN','HULY_MCP_GATE_TOKEN','HULY_TOKEN','HULY_URL','HULY_WORKSPACE','HULY_STATE_MAP','HULY_EMAIL','HULY_PASSWORD','ATTENDEE_BASE_URL','ATTENDEE_API_KEY','ATTENDEE_WEBHOOK_SECRET','SLACK_BOT_TOKEN','SLACK_TEAM_ID','SLACK_APP_ID','SLACK_SIGNING_SECRET','SLACK_APPROVED_CHANNEL_ID','PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS','ANSWERING_INTERNAL_SECRET','KNOWLEDGE_HANDOFF_SECRET','KNOWLEDGE_AUTHORITY_URL','KNOWLEDGE_AUTHORITY_SECRET','INTERNAL_API_TOKEN','TRANSCRIPT_UPLOAD_SECRET','ANSWERING_DEEPSEEK_API_KEY','ANSWERING_LLM_BASE_URL','ANSWERING_LLM_MODEL','ANSWERING_LLM_LIGHT_MODEL','MEETING_LLM_BASE_URL','MEETING_LLM_API_KEY','MEETING_LLM_MODEL','COORDINATOR_ACTOR_EMAILS','COORDINATOR_LLM_BASE_URL','COORDINATOR_LLM_API_KEY','COORDINATOR_LLM_MODEL','NESTERAI_COMPOSE_PROFILES','MEMBER_PORTAL_PUBLIC_URL','MEMBER_PORTAL_PORT','GOOGLE_OAUTH_CLIENT_ID','GOOGLE_OAUTH_CLIENT_SECRET','SLACK_CLIENT_ID','SLACK_CLIENT_SECRET','SLACK_PKCE_ENABLED','MEMBER_MEETING_CAPTURE_ENABLED','MEMBER_MEETINGS_ONLY']) if (process.env[key]) env[key] = process.env[key]
      if (flags.profile) env.NESTERAI_COMPOSE_PROFILES=flags.profile
      if(flags.profile==='foundation'){env.MEMBER_MEETING_CAPTURE_ENABLED='true';env.MEMBER_MEETINGS_ONLY='false'}
      if(flags.profile!=='foundation')env.MEMBER_MEETINGS_ONLY='true'
      if (!env.COORDINATOR_LLM_API_KEY && env.OPENAI_API_KEY) env.COORDINATOR_LLM_API_KEY = env.OPENAI_API_KEY
      if (!env.COORDINATOR_LLM_BASE_URL && env.OPENAI_BASE_URL) env.COORDINATOR_LLM_BASE_URL = env.OPENAI_BASE_URL
      if (!env.COORDINATOR_LLM_MODEL && env.SARAH_MODEL) env.COORDINATOR_LLM_MODEL = env.SARAH_MODEL
      await writePrivate(join(directory, '.env'), Object.entries(env).map(([key,value]) => {
        if (/[\r\n]/.test(value)) throw new Error(`${key} must be a single-line value`)
        return `${key}='${value.replace(/'/g,"\\'")}'`
      }).join('\n') + '\n', true)
    }
    const currentText=await readFile(join(directory,'.env'),'utf8'), current=parseEnv(currentText), additions={}
    if(!current.NESTERAI_RUNTIME_CONFIG_DIRECTORY)additions.NESTERAI_RUNTIME_CONFIG_DIRECTORY=runtimeDirectory
    for (const key of ['SARAH_MODEL_GATEWAY_TOKEN','COORDINATOR_MODEL_GATEWAY_TOKEN','NESTERAI_SUPERVISOR_TOKEN','HERMES_GATEWAY_CONTROL_TOKEN','ANSWERING_INTERNAL_SECRET','KNOWLEDGE_HANDOFF_SECRET','KNOWLEDGE_AUTHORITY_SECRET','INTERNAL_API_TOKEN','TRANSCRIPT_UPLOAD_SECRET','MEMBER_PORTAL_INTERNAL_TOKEN']) if (!current[key]) additions[key]=randomBytes(32).toString('hex')
    if(Object.keys(additions).length) await writePrivate(join(directory,'.env'),currentText+(currentText.endsWith('\n')?'':'\n')+Object.entries(additions).map(([key,value])=>`${key}='${value.replace(/'/g,"\\'")}'`).join('\n')+'\n')
    await publishRuntimeRegistry(directory)
    await prepareRepositoryPermissions(join(directory,'repositories'),{...current,...additions})
    console.log(`Configuration prepared in ${directory}; existing state preserved.`)
    if (!flags['prepare-only']) { const env = parseEnv(await readFile(join(directory,'.env'),'utf8')); run('docker', [...composeArgs(source,directory,env,flags.profile),'up','-d','--build','--wait']) }
    return
  }
  if (!await exists(join(directory,'.env'))) throw new Error('Run nesterai init first')
  const env = parseEnv(await readFile(join(directory,'.env'),'utf8'))
  if(command==='member'){
    const {memberOperatorRequest}=await import(pathToFileURL(join(await sourceRoot(flags,directory),'apps/setup/lib/members.mjs')).href)
    const action=positionals[1]
    if(action==='invite'){
      const hours=Number(flags['expires-hours']??72)
      if(!flags.email||!flags.projects||!Number.isFinite(hours)||hours<1||hours>168)throw new Error('member invite requires --email, --projects and an expiry from 1 to 168 hours')
      const result=await memberOperatorRequest(env,'/invitations',{email:flags.email,projectIds:flags.projects.split(',').map(x=>x.trim()).filter(Boolean),expiresInHours:hours})
      console.log(JSON.stringify(result,null,2));return
    }
    if(action==='list'){console.log(JSON.stringify(await memberOperatorRequest(env,'/state'),null,2));return}
    if(action==='revoke'&&flags.id&&/^[A-Za-z0-9_-]+$/.test(flags.id)){console.log(JSON.stringify(await memberOperatorRequest(env,`/invitations/${flags.id}/revoke`,{}),null,2));return}
    throw new Error('Use member invite, member list or member revoke --id ID')
  }
  if (['up','down','logs'].includes(command)) {
    const source = await sourceRoot(flags,directory)
    if(!env.MEMBER_PORTAL_INTERNAL_TOKEN||!env.MEMBER_PORTAL_PORT){
      if(!env.MEMBER_PORTAL_INTERNAL_TOKEN)env.MEMBER_PORTAL_INTERNAL_TOKEN=randomBytes(32).toString('hex')
      if(!env.MEMBER_PORTAL_PORT){const {chooseInstallationPorts}=await import(pathToFileURL(join(source,'apps/setup/lib/ports.mjs')).href);env.MEMBER_PORTAL_PORT=(await chooseInstallationPorts()).MEMBER_PORTAL_PORT}
      await writePrivate(join(directory,'.env'),Object.entries(env).map(([key,value])=>`${key}='${value.replace(/'/g,"\\'")}'`).join('\n')+'\n')
    }
    if(command==='up'||!env.NESTERAI_RUNTIME_CONFIG_DIRECTORY){
      if(!flags.profile?.split(',').includes('foundation')&&!env.NESTERAI_COMPOSE_PROFILES?.split(',').includes('foundation')){env.MEMBER_MEETINGS_ONLY='true';env.CALENDAR_SCHEDULING='false'}
      if(flags.profile?.split(',').includes('foundation'))env.MEMBER_MEETINGS_ONLY='false'
      env.NESTERAI_RUNTIME_CONFIG_DIRECTORY=await publishRuntimeRegistry(directory)
      if(command==='up')await prepareRepositoryPermissions(env.NESTERAI_REPOSITORIES_PATH??join(directory,'repositories'),env)
      await writePrivate(join(directory,'.env'),Object.entries(env).map(([key,value])=>`${key}='${value.replace(/'/g,"\\'")}'`).join('\n')+'\n')
    }
    if(command==='up'){
      const inactive=inactiveFoundationServices(flags.profile,env)
      if(inactive.length)run('docker',[...composeArgs(source,directory,env,flags.profile),'--profile','foundation','--profile','development','--profile','isolation','stop',...new Set(inactive)])
    }
    run('docker', [...composeArgs(source,directory,env,flags.profile), ...(command === 'up' ? ['up','-d','--build','--wait'] : command === 'logs' ? ['logs','--tail','100'] : ['down'])]); return
  }
  if (command === 'status') { console.log(JSON.stringify(await request(env,'/v1/status'),null,2)); return }
  if (command === 'doctor') {
    const checks = []
    const check = async (name, fn) => { try { const detail = await fn(); checks.push({name,ok:true,detail}) } catch(error) { checks.push({name,ok:false,detail:error.message}) } }
    await check('docker',async()=> run('docker',['info','--format','{{.ServerVersion}}'],{capture:true}))
    await check('coordinator',async()=> request(env,'/v1/status'))
    await check('hermes-model',async()=> { if (!env.SARAH_MODEL || !env.SARAH_PROVIDER) throw new Error('Configure SARAH_MODEL and SARAH_PROVIDER'); return `${env.SARAH_PROVIDER}/${env.SARAH_MODEL}` })
    let connections=[]
    try{connections=(await request(env,'/v1/connections')).connections??[]}catch{}
    if(connections.length){
      for(const connection of connections)await check(`board:${connection.id}`,async()=>{const result=await request(env,`/v1/connections/${connection.id}/test`,{});if(!result.ready)throw new Error('Finish the saved MCP tool, field and live access mappings');return 'MCP schema and project discovery checks passed'})
    }else if(env.HULY_MCP_URL){
      await check('legacy-huly-board',async()=>{if(!env.HULY_TOKEN||!env.HULY_URL||!env.HULY_WORKSPACE||!env.HULY_STATE_MAP)throw new Error('Complete the optional legacy Huly settings');return 'legacy configuration present; verify live access separately'})
    }else await check('board',async()=>{await request(env,'/v1/status');return 'Included Pod board is available. Jira and Huly are optional.'})
    await check('projects',async()=>{const {projects}=JSON.parse(await readFile(join(directory,'projects.json'),'utf8'));if(!projects?.length)throw new Error('No project linked yet. Add one from Projects.');return projects.length})
    const coreNames=['docker','coordinator','hermes-model'],coreReady=checks.filter(item=>coreNames.includes(item.name)).every(item=>item.ok)
    const deliveryReady=coreReady&&checks.filter(item=>!coreNames.includes(item.name)).every(item=>item.ok)
    console.log(JSON.stringify({ready:coreReady,coreReady,deliveryReady,checks},null,2));if(!coreReady)process.exitCode=1;return
  }
  if(command==='project'&&positionals[1]==='configure'){
    if(!flags.id||!flags.actor||!flags.file)throw new Error('project configure requires --id, --actor and --file containing the complete reviewed project binding')
    const project=JSON.parse(await readFile(resolve(flags.file),'utf8'))
    if(project.id!==flags.id)throw new Error('Project file identity differs from --id')
    const result=await updateProjectRegistry(directory,flags.id,()=>request(env,`/v1/projects/${encodeURIComponent(flags.id)}/policy`,{actorId:flags.actor,project}))
    console.log(JSON.stringify(result,null,2));return
  }
  if (command === 'project' && positionals[1] === 'link') {
    const id = flags.id
    const connectionId=flags.connection
    const boardProvider=flags['board-provider']??(connectionId?'mcp':'huly')
    if(!/^[A-Za-z0-9_-]{1,80}$/.test(boardProvider)||connectionId&&!/^[A-Za-z0-9_-]{1,80}$/.test(connectionId))throw new Error('Use safe --connection and --board-provider identifiers')
    if(connectionId){const check=await request(env,`/v1/connections/${connectionId}/test`,{});if(check.ready!==true)throw new Error('The selected MCP connection must pass its capability and access mapping checks before linking a project')}
    if(flags.communication&&!['slack','portal','teams','email','telegram','whatsapp'].includes(flags.communication))throw new Error('--communication must be slack, portal, teams, email, telegram or whatsapp')
    let telegramChat
    if(flags['telegram-chat']){if(flags.communication!=='telegram'||flags.channel!==`telegram:${id}`)throw new Error('The private Telegram destination must match this project.');const {selectedTelegramProjectChat}=await import(pathToFileURL(join(await sourceRoot(flags,directory),'apps/setup/lib/mobile-channels.mjs')).href);telegramChat=selectedTelegramProjectChat(env,flags['telegram-chat'])}
    else if(['telegram','whatsapp'].includes(flags.communication)){let routes;try{routes=JSON.parse(env[flags.communication.toUpperCase()+'_NATIVE_ROUTES']||'{}')}catch{throw new Error('Correct the messaging destination configuration before linking a project')}if(!Object.hasOwn(routes,flags.channel??'')||routes[flags.channel]?.projectId!==id)throw new Error('Select a saved messaging destination bound to this Pod project reference')}
    if (!id || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || boardProvider!=='pod'&&!flags['board-project'] || !flags.channel) throw new Error('Project link requires safe --id, --board-project and --channel')
    const actors = (value) => (value ?? '').split(',').map(x=>x.trim()).filter(Boolean)
    const registry = JSON.parse(await readFile(join(directory,'projects.json'),'utf8'))
    const existing = registry.projects.find(item=>item.id===id)
    const mode=flags['source-mode']??(flags.repository?'git':flags.folder?'folder':'new')
    if(existing&&(mode==='git'?existing.repository.url!==flags.repository:!existing.repository.localPath))throw new Error('This project already uses a different source. Existing files were preserved.')
    const repository=await prepareProjectSource({directory,env,id,name:flags.name??id,repository:flags.repository,folder:flags.folder,sourceMode:mode,branch:flags.branch,sourceRoot:await sourceRoot(flags,directory)})
    if(existing&&existing.repository.baseBranch===repository.baseBranch)repository.baseRevision=existing.repository.baseRevision??repository.baseRevision
    const approvalMode=flags['approval-mode'] ?? existing?.approvalMode ?? (existing ? undefined : 'four_gates')
    if(approvalMode && !['scope','four_gates'].includes(approvalMode))throw new Error('Choose four_gates or scope for --approval-mode.')
    const project = { ...existing, ...(approvalMode?{approvalMode}:{}), id, name:flags.name ?? id, board:{provider:boardProvider,...(connectionId?{connectionId}:{}),workspaceId:boardProvider==='pod'?'intentpod':flags.workspace ?? env.HULY_WORKSPACE,projectId:boardProvider==='pod'?id:flags['board-project']}, repository, execution:existing?.execution??{profile:'sarah',maxRuntimeSeconds:3600,maxRetries:2}, communication:{provider:flags.communication??(boardProvider==='pod'?'portal':'slack'),channelId:flags.channel}, approverIds:actors(flags.approvers),reviewerIds:actors(flags.reviewers),releaseApproverIds:actors(flags['release-approvers'] ?? flags.approvers),policyRevision:flags['policy-revision']??existing?.policyRevision??'1' }
    if(telegramChat)project.communication.telegramChat=telegramChat
    if(boardProvider==='pod'){const member=id=>'member:'+id.replace(/^member:/i,'').toLowerCase();for(const role of ['approverIds','reviewerIds','releaseApproverIds'])project[role]=project[role].map(member);project.memberIds=[...new Set([...actors(flags.members).map(member),...project.approverIds,...project.reviewerIds,...project.releaseApproverIds])]}
    if (!project.board.workspaceId) throw new Error('--workspace or HULY_WORKSPACE is required')
    const changed=existing&&!isDeepStrictEqual(existing,project)
    if(changed&&(!flags['policy-revision']||flags['policy-revision']===existing.policyRevision))throw new Error('Changing a project requires a new --policy-revision')
    const liveRegistration=boardProvider==='pod'||connectionId||flags.live==='true'||changed
    if(liveRegistration)await request(env,'/v1/projects',project)
    await prepareRepositoryPermissions(join(env.NESTERAI_REPOSITORIES_PATH??join(directory,'repositories'),id),env)
    await updateProjectRegistry(directory,id,current=>{
      if(!isDeepStrictEqual(current,existing)&&!isDeepStrictEqual(current,project))throw new Error('This project changed while saving. Reload its current settings before retrying.')
      return project
    })
    try { if(!liveRegistration)await request(env,'/v1/projects',project); console.log(`Project ${id} registered.`) }
    catch(error) { console.log(`Project ${id} saved. Registration awaits coordinator startup: ${error.message}`) }
    return
  }
  if (command === 'meeting') {
    if (!flags.project || !flags.file) throw new Error('meeting requires --project and --file')
    const transcript = await readFile(resolve(flags.file),'utf8')
    console.log(JSON.stringify(await request(env,'/v1/meetings',{eventId:`cli:${randomBytes(16).toString('hex')}`,projectId:flags.project,transcript,sources:[{id:`upload:${randomBytes(16).toString('hex')}`,source:'uploaded transcript',revision:randomBytes(16).toString('hex')}] }),null,2)); return
  }
  if (command === 'api') {
    const method = positionals[1], path = positionals[2]
    if (!['GET','POST'].includes(method) || !path) throw new Error('api requires GET|POST and /v1/PATH')
    const body = flags.file ? JSON.parse(await readFile(resolve(flags.file),'utf8')) : method==='POST' ? {} : undefined
    console.log(JSON.stringify(await request(env,path,body,method),null,2)); return
  }
  throw new Error(`Unknown command ${command}; use intentpod help`)
}
const isEntrypoint=()=>{try{return Boolean(process.argv[1]&&fileURLToPath(import.meta.url)===realpathSync(process.argv[1]))}catch{return false}}
if(isEntrypoint())main().catch(error=>{console.error(`IntentPod: ${error.message}`);process.exitCode=1})
