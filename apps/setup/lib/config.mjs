import {mobileRoutes} from './mobile-channels.mjs'
import { capabilitiesFor } from '../../../tools/shared/capabilities.mjs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chooseInstallationPorts } from './ports.mjs'
import { publishRuntimeRegistry, prepareRepositoryPermissions } from '../../../tools/cli/runtime-registry.mjs'

export class SetupError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'SetupError'; this.code = code; this.status = status }
}
export const SECRET_KEYS = new Set([
  'TELEGRAM_BOT_TOKEN','TELEGRAM_WEBHOOK_SECRET','WHATSAPP_ACCESS_TOKEN','WHATSAPP_APP_SECRET','WHATSAPP_VERIFY_TOKEN',
  'HERMES_EXTERNAL_BRIDGE_TOKEN',
  'COORDINATOR_PROVIDER_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','OPENROUTER_API_KEY','DEEPSEEK_API_KEY','COORDINATOR_LLM_API_KEY',
  'HULY_MCP_GATE_TOKEN','HULY_MCP_TOKEN','HULY_TOKEN','HULY_PASSWORD','SLACK_BOT_TOKEN','SLACK_SIGNING_SECRET',
  'ATTENDEE_API_KEY','ATTENDEE_WEBHOOK_SECRET','KNOWLEDGE_AUTHORITY_SECRET','MEETING_LLM_API_KEY','ANSWERING_DEEPSEEK_API_KEY',
  'DEEPGRAM_API_KEY','LIVE_MEETING_STREAM_SECRET','LIVE_MEETING_CONTROL_TOKEN','TEAMS_APP_SECRET','EMAIL_APP_SECRET','EMAIL_DECISION_SECRET','EMAIL_SUBSCRIPTION_SECRET',
  'GOOGLE_OAUTH_CLIENT_SECRET','GOOGLE_REFRESH_TOKEN','GOOGLE_CALENDAR_REFRESH_TOKEN','SLACK_CLIENT_SECRET'
])
export const FIELD_KEYS = new Set([
  'TELEGRAM_PRIVATE_CHATS','TELEGRAM_NATIVE_ROUTES','WHATSAPP_NATIVE_ROUTES','WHATSAPP_BUSINESS_ACCOUNT_ID','WHATSAPP_PHONE_NUMBER_ID','WHATSAPP_API_VERSION','COORDINATOR_PUBLIC_URL',
  'NESTERAI_ASSISTANT_NAME','NESTERAI_CAPABILITIES','COORDINATOR_AUTOMATIONS_FILE','NESTERAI_ISOLATION_ENABLED','NESTERAI_SYSTEMS_CONFIG_FILE',
  'LIVE_MEETING_ENABLED','LIVE_MEETING_OUTPUT','LIVE_MEETING_BINDINGS','LIVE_AUDIO_PORT','LIVE_MEETING_CONTROL_PORT',
  'NESTERAI_MODEL_PROXY_ENFORCED','NESTERAI_MODEL_PROXY_PROVIDERS',
  'TEAMS_TENANT_ID','TEAMS_APP_ID','TEAMS_NATIVE_ROUTES','EMAIL_TENANT_ID','EMAIL_APP_ID','EMAIL_NATIVE_ROUTES','EMAIL_SUBSCRIPTION_ID','COORDINATOR_SOURCES_FILE',
  'NESTERAI_MODELS_SHARED_FROM','NESTERAI_MODELS_SHARED','SARAH_MODEL_PROVIDER','SARAH_AUTH_MODE','COORDINATOR_AUTH_MODE','COORDINATOR_LLM_PROVIDER','SARAH_PROVIDER','SARAH_MODEL','SARAH_BASE_URL','OPENAI_BASE_URL','COORDINATOR_LLM_BASE_URL','COORDINATOR_LLM_MODEL',
  'HULY_MCP_URL','HULY_URL','HULY_WORKSPACE','HULY_EMAIL','HULY_STATE_MAP','KNOWLEDGE_AUTHORITY_URL','COORDINATOR_ACTOR_EMAILS',
  'SLACK_CONNECTOR_ENABLED','SLACK_TEAM_ID','SLACK_APP_ID','SLACK_APPROVED_CHANNEL_ID','SLACK_BOT_USER_ID','PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS','INTERNAL_EMAIL_DOMAINS',
  'ATTENDEE_BASE_URL','ATTENDEE_PROJECT_ID','ATTENDEE_DASHBOARD_URL','ATTENDEE_WEBHOOK_CONFIGURED','MEETING_INGEST_PUBLIC_URL','PUBLIC_BASE_URL',
  'MEETING_LLM_BASE_URL','MEETING_LLM_MODEL','ANSWERING_LLM_BASE_URL','ANSWERING_LLM_MODEL','ANSWERING_LLM_LIGHT_MODEL',
  'GOOGLE_OAUTH_CLIENT_ID','CALENDAR_ACCOUNT_EMAIL','CALENDAR_ID','CALENDAR_SCHEDULING','CALENDAR_BOT_NAME','CALENDAR_ACCOUNT_DEDICATED',
  'COORDINATOR_PORT','MEETING_INGEST_PORT','SLACK_CONNECTOR_PORT','MEMBER_PORTAL_PORT','MEMBER_PORTAL_PUBLIC_URL','SLACK_CLIENT_ID','SLACK_PKCE_ENABLED','MEMBER_MEETING_CAPTURE_ENABLED','HERMES_BRIDGE_URL'
])
const INTERNAL_SECRETS = ['SARAH_MODEL_GATEWAY_TOKEN','COORDINATOR_MODEL_GATEWAY_TOKEN','NESTERAI_SUPERVISOR_TOKEN','COORDINATOR_INTERNAL_TOKEN','HERMES_GATEWAY_CONTROL_TOKEN','HERMES_BRIDGE_TOKEN','POSTGRES_PASSWORD','ANSWERING_INTERNAL_SECRET','KNOWLEDGE_HANDOFF_SECRET','KNOWLEDGE_AUTHORITY_SECRET','INTERNAL_API_TOKEN','TRANSCRIPT_UPLOAD_SECRET','MEMBER_PORTAL_INTERNAL_TOKEN']
const URL_KEYS = new Set([...FIELD_KEYS].filter(key => key.endsWith('_URL')))
const STEPS = new Set(['welcome','models','board','slack','meetings','project','deploy','complete','dashboard','integrations','projects','spaces','knowledge-bases','members','services'])
const READ_ONLY_FIELDS=new Set(['CALENDAR_ACCOUNT_EMAIL','CALENDAR_ACCOUNT_DEDICATED','CALENDAR_SCHEDULING'])
export function checkFingerprint(env,kind){const prefixes={telegram:['TELEGRAM_','COORDINATOR_PUBLIC_URL'],whatsapp:['WHATSAPP_','COORDINATOR_PUBLIC_URL'],hermes:['HERMES_BRIDGE_URL','HERMES_EXTERNAL_BRIDGE_TOKEN','HERMES_BRIDGE_TOKEN'],models:['NESTERAI_CAPABILITIES','NESTERAI_MODELS_','COORDINATOR_AUTH_','COORDINATOR_PROVIDER_','COORDINATOR_SUBSCRIPTION_','SARAH_','OPENAI_','OPENROUTER_','DEEPSEEK_','ANTHROPIC_','COORDINATOR_LLM_','MEETING_LLM_'],huly:['HULY_','KNOWLEDGE_AUTHORITY_'],slack:['SLACK_','PUBLIC_BASE_URL'],attendee:['ATTENDEE_','CALENDAR_','GOOGLE_','MEETING_INGEST_PUBLIC_URL'],calendar:['ATTENDEE_','CALENDAR_','GOOGLE_'],authority:['KNOWLEDGE_AUTHORITY_','HULY_']}[kind]??[];return createHash('sha256').update(JSON.stringify(Object.entries(env).filter(([key])=>prefixes.some(prefix=>key.startsWith(prefix))).sort(([a],[b])=>a.localeCompare(b)))).digest('hex')}
export function currentChecks(env,setup){return Object.fromEntries(Object.entries(setup.checks??{}).filter(([kind,result])=>result.configurationFingerprint===checkFingerprint(env,kind)).map(([kind,{configurationFingerprint,...result}])=>[kind,result]))}
const STATES = ['awaiting_approval','ready','running','blocked','in_review','accepted','released','pause_requested','paused','cancel_requested','cancelled']
export function parseEnv(text) {
  const output = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (!match) continue
    let value = match[2]
    if (value.startsWith('"')) { try { value = JSON.parse(value) } catch { throw new SetupError('invalid_configuration', 'The private environment file contains an invalid quoted value.', 409) } }
    else if (value.startsWith("'")) { if (!value.endsWith("'")) throw new SetupError('invalid_configuration', 'The private environment file contains an incomplete quoted value.', 409); value = value.slice(1,-1).replace(/\\'/g,"'") }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new SetupError('invalid_configuration', 'The private environment file contains an invalid value.', 409)
    Object.defineProperty(output, match[1], { value, enumerable:true, configurable:true, writable:true })
  }
  return output
}
export function serializeEnv(env) { return Object.entries(env).map(([key,value]) => `${key}='${String(value).replace(/'/g,"\\'")}'`).join('\n')+'\n' }
export async function writePrivate(path, value, exclusive = false) {
  if (exclusive) { try { await writeFile(path,value,{mode:0o600,flag:'wx'}); return true } catch(error) { if(error.code==='EEXIST') return false; throw error } }
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(temporary,value,{mode:0o600,flag:'wx'}); await rename(temporary,path); await chmod(path,0o600)
  return true
}
export function validateValue(key, value) {
  if(key==='NESTERAI_ASSISTANT_NAME'&&(typeof value!=='string'||value.trim().length>60||/[\p{C}<>{}]/u.test(value)))throw new SetupError('invalid_assistant_name','Use an assistant name up to 60 characters, without control characters or markup. Leave blank to use NesterAI.')
  if(key==='TELEGRAM_PRIVATE_CHATS'){let rows;try{rows=JSON.parse(value||'[]')}catch{throw new SetupError('invalid_private_chats','Choose private Telegram chat IDs.')}if(!Array.isArray(rows)||rows.length>100||new Set(rows).size!==rows.length||rows.some(id=>typeof id!=='string'||!/^[1-9][0-9]{0,15}$/.test(id)))throw new SetupError('invalid_private_chats','Choose up to 100 distinct private Telegram chat IDs.')}
  if(['TELEGRAM_NATIVE_ROUTES','WHATSAPP_NATIVE_ROUTES'].includes(key)){if(typeof value!=='string')throw new SetupError('invalid_mobile_routes','Use a JSON object for delivery destinations.');mobileRoutes(key.startsWith('TELEGRAM')?'telegram':'whatsapp',value)}
  if(key==='WHATSAPP_API_VERSION'&&value&&!/^v\d{2}\.0$/.test(value))throw new SetupError('invalid_field','Use a supported Graph version such as v26.0.')
  if(key==='TELEGRAM_WEBHOOK_SECRET'&&value&&!/^[A-Za-z0-9_-]{32,256}$/.test(value))throw new SetupError('invalid_field','Use a Telegram webhook secret with 32–256 letters, digits, underscores or hyphens.')
  if(['WHATSAPP_APP_SECRET','WHATSAPP_VERIFY_TOKEN'].includes(key)&&value&&value.length<32)throw new SetupError('invalid_field','Use a private WhatsApp app/webhook credential of at least 32 characters.')
  if(key==='NESTERAI_CAPABILITIES'){try{return capabilitiesFor({NESTERAI_CAPABILITIES:value}).join(',')}catch{throw new SetupError('invalid_capabilities','Choose meetings, knowledge or development.')}}
  if(key==='NESTERAI_MODELS_SHARED_FROM'&&!['nesterai','sarah'].includes(value))throw new SetupError('invalid_model_sharing','Choose a supported shared model owner.')
  if(['SARAH_AUTH_MODE','COORDINATOR_AUTH_MODE'].includes(key)&&!['api_key','chatgpt_subscription'].includes(value))throw new SetupError('invalid_model_auth','Choose API key or ChatGPT subscription.')
  if(['SARAH_MODEL_PROVIDER','COORDINATOR_LLM_PROVIDER'].includes(key)&&!['openai','anthropic','custom','openrouter','deepseek'].includes(value))throw new SetupError('invalid_model_provider','Choose a supported model provider.')
  if (key === 'HULY_STATE_MAP' || key === 'COORDINATOR_ACTOR_EMAILS') {
    if (value && typeof value === 'object' && !Array.isArray(value)) value = JSON.stringify(value)
    if (typeof value !== 'string') throw new SetupError('invalid_field', `${key} must be a JSON object.`)
    if (value) {
      let parsed
      try { parsed=JSON.parse(value) } catch { throw new SetupError('invalid_field', `${key} must be a JSON object.`) }
      if (!parsed || typeof parsed!=='object' || Array.isArray(parsed) || Object.entries(parsed).some(([name,item]) => !name || typeof item!=='string' || !item.trim() || /[\r\n\0]/.test(name+item))) throw new SetupError('invalid_field', `${key} must contain named text values.`)
      if (key==='HULY_STATE_MAP' && Object.keys(parsed).some(name=>!STATES.includes(name))) throw new SetupError('invalid_field','Board status mapping contains an unsupported delivery state.')
    }
  }
  if(['TEAMS_NATIVE_ROUTES','EMAIL_NATIVE_ROUTES','NESTERAI_MODEL_PROXY_PROVIDERS','LIVE_MEETING_BINDINGS'].includes(key)&&value){
    let parsed;try{parsed=JSON.parse(value)}catch{throw new SetupError('invalid_field',`${key} must be a JSON object.`)}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new SetupError('invalid_field',`${key} must be a JSON object.`)
    if(key==='LIVE_MEETING_BINDINGS'&&(!Array.isArray(parsed.bindings)||!parsed.identities||Array.isArray(parsed.identities)))throw new SetupError('invalid_field','Live meeting bindings require a bindings array and verified identities object.')
    if(key==='NESTERAI_MODEL_PROXY_PROVIDERS'&&Object.values(parsed).some(item=>!item||Object.keys(item).some(field=>!['baseUrl','keyEnv','models'].includes(field))))throw new SetupError('invalid_field','Model proxy provider configuration accepts baseUrl, keyEnv and models. Store credentials in the separate secret fields.')
  }
  if (typeof value!=='string' || value.length>16_384 || /[\r\n\0]/.test(value)) throw new SetupError('invalid_field',`${key} must be bounded single-line text.`)
  value=value.trim()
  if (value && URL_KEYS.has(key)) {
    let url
    try { url=new URL(value) } catch { throw new SetupError('invalid_url',`${key} must be an HTTP or HTTPS URL.`) }
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new SetupError('invalid_url',`${key} must not contain embedded credentials, a query or a fragment.`)
    if(key==='COORDINATOR_PUBLIC_URL'&&(url.protocol!=='https:'||url.pathname!=='/'))throw new SetupError('invalid_public_callback','Use the public Pod API HTTPS origin without a path.')
    if(key==='MEMBER_PORTAL_PUBLIC_URL'){
      const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname)
      if(url.protocol!=='https:'&&!local||!['/','/members','/members/'].includes(url.pathname))throw new SetupError('invalid_member_origin','Use an HTTPS member portal origin, or a loopback URL for local use. Mount it at /members.')
    }
  }
  if (value && key.endsWith('_PORT') && (!/^\d{1,5}$/.test(value) || Number(value)<1 || Number(value)>65535)) throw new SetupError('invalid_port',`${key} must be a port from 1 to 65535.`)
  if (['SLACK_CONNECTOR_ENABLED','NESTERAI_MODELS_SHARED','NESTERAI_ISOLATION_ENABLED','LIVE_MEETING_ENABLED','NESTERAI_MODEL_PROXY_ENFORCED','CALENDAR_SCHEDULING','ATTENDEE_WEBHOOK_CONFIGURED','SLACK_PKCE_ENABLED','MEMBER_MEETING_CAPTURE_ENABLED'].includes(key) && value && !['true','false'].includes(value)) throw new SetupError('invalid_field',`${key} must be true or false.`)
  return value
}
export function sanitizePublic(value, env={}) {
  const secrets=[...new Set([...SECRET_KEYS,...INTERNAL_SECRETS].map(key=>env[key]).filter(value=>typeof value==='string' && value))].sort((a,b)=>b.length-a.length)
  const walk=(item,key='')=>{
    if (typeof item==='string') {
      if (/(?:password|secret|authorization|(?:^|_)token|api.?key)/i.test(key)) return '[redacted]'
      let text=item
      for (const secret of secrets) if(secret.length>=4) text=text.split(secret).join('[redacted]'); else if(text===secret) text='[redacted]'
      return text
    }
    if (Array.isArray(item)) return item.map(value=>walk(value))
    if (item && typeof item==='object') return Object.fromEntries(Object.entries(item).map(([name,value])=>[name,walk(value,name)]))
    return item
  }
  return walk(value)
}
export function createConfigStore({directory,sourceRoot}) {
  directory=resolve(directory); sourceRoot=resolve(sourceRoot)
  let pending=Promise.resolve()
  const serial=async callback=>{const previous=pending;let release;pending=new Promise(resolve=>{release=resolve});await previous;try{return await callback()}finally{release()}}
  const load=async()=>{
    const env=parseEnv(await readFile(join(directory,'.env'),'utf8'))
    let setup
    try {setup=JSON.parse(await readFile(join(directory,'setup-state.json'),'utf8'))} catch(error) {if(error.code!=='ENOENT')throw new SetupError('invalid_setup_state','Saved setup state could not be read.',409);setup={version:1,installationId:randomUUID(),revision:0,profile:env.NESTERAI_COMPOSE_PROFILES?.split(',').includes('foundation')?'foundation':env.NESTERAI_COMPOSE_PROFILES?.split(',').includes('workspace')?'workspace':'core',checks:{}}}
    if(setup.version!==1 || typeof setup.installationId!=='string' || !['core','workspace','foundation'].includes(setup.profile) || !Number.isSafeInteger(setup.revision))throw new SetupError('invalid_setup_state','Saved setup state has an unsupported format.',409)
    return {env,setup,profile:setup.profile,installationId:setup.installationId}
  }
  const publicState=async()=>{
    const {env,setup}=await load()
    let projects=[]
    try { const registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8')); if(!Array.isArray(registry.projects))throw new Error(); projects=registry.projects.map(project=>({id:project.id,name:project.name,board:project.board,repository:{url:publicRepository(project.repository?.url),baseBranch:project.repository?.baseBranch,...(project.repository?.localPath?{localPath:project.repository.localPath}:{})},communication:project.communication,approvalMode:project.teamPolicy?.approvalMode??project.approvalMode??'scope',approverIds:project.approverIds,reviewerIds:project.reviewerIds,releaseApproverIds:project.releaseApproverIds,policyRevision:project.policyRevision})) } catch {throw new SetupError('invalid_project_registry','The saved project registry could not be read.',409)}
    return sanitizePublic({installation:{id:setup.installationId,name:env.NESTERAI_INSTALLATION_NAME??'nesterai',profile:setup.profile,configDirectory:directory,workspaceDirectory:env.NESTERAI_REPOSITORIES_PATH??join(directory,'repositories')},config:{profile:setup.profile,revision:setup.revision,fields:Object.fromEntries([...FIELD_KEYS].filter(key=>env[key]!==undefined).map(key=>[key,URL_KEYS.has(key)?publicRepository(env[key]):env[key]])),secrets:Object.fromEntries([...SECRET_KEYS].map(key=>[key,!!env[key]]))},projects,checks:currentChecks(env,setup),step:setup.step??'welcome'},env)
  }
  const saveSetupPatch=async patch=>serial(async()=>{const current=await load();if(patch.checks)patch={...patch,checks:Object.fromEntries(Object.entries(patch.checks).map(([kind,result])=>[kind,{...result,configurationFingerprint:result.configurationFingerprint??checkFingerprint(current.env,kind)}]))};await writePrivate(join(directory,'setup-state.json'),JSON.stringify({...current.setup,...patch,version:1,installationId:current.setup.installationId,updatedAt:new Date().toISOString()},null,2)+'\n');return current})
  const saveEnvPatch=async patch=>serial(async()=>{
    const current=await load(); let changed=false
    for(const [key,value]of Object.entries(patch)){if(!/^[A-Z][A-Z0-9_]*$/.test(key)||typeof value!=='string'||/[\r\n\0]/.test(value))throw new SetupError('invalid_field','Invalid private configuration patch.');if(current.env[key]!==value){current.env[key]=value;changed=true}}
    if(changed){await writePrivate(join(directory,'.env'),serializeEnv(current.env));await writePrivate(join(directory,'setup-state.json'),JSON.stringify({...current.setup,revision:current.setup.revision+1,updatedAt:new Date().toISOString()},null,2)+'\n')}
    return load()
  })
  return {
    directory,sourceRoot,load,publicState,saveSetupPatch,saveEnvPatch,
    async initialize(){
      await mkdir(directory,{recursive:true,mode:0o700});await chmod(directory,0o700);await mkdir(join(directory,'repositories'),{recursive:true,mode:0o700});await chmod(join(directory,'repositories'),0o700)
      const envPath=join(directory,'.env'); let existing=true;try{await access(envPath)}catch{existing=false}
      if(!existing){
        const env={NESTERAI_INSTALLATION_NAME:`nesterai-${createHash('sha256').update(directory).digest('hex').slice(0,12)}`,NESTERAI_UID:String(process.getuid?.()||10001),NESTERAI_GID:String(process.getgid?.()||10001),NESTERAI_PROJECTS_FILE:join(directory,'projects.json'),NESTERAI_REPOSITORIES_PATH:join(directory,'repositories'),NESTERAI_RUNTIME_CONFIG_DIRECTORY:join(directory,'runtime'),...await chooseInstallationPorts(),SARAH_PROVIDER:'openai',SARAH_MODEL:''}
        for(const key of INTERNAL_SECRETS)env[key]=randomBytes(32).toString('hex')
        await writePrivate(envPath,serializeEnv(env),true)
      }
      await chmod(envPath,0o600);await writePrivate(join(directory,'projects.json'),'{"projects":[]}\n',true)
      const current=await load()
      await writePrivate(join(directory,'setup-state.json'),JSON.stringify(current.setup,null,2)+'\n',true)
      const missing=Object.fromEntries(INTERNAL_SECRETS.filter(key=>!current.env[key]).map(key=>[key,randomBytes(32).toString('hex')]))
      if(!current.env.NESTERAI_MODEL_AUTH_DIRECTORY)missing.NESTERAI_MODEL_AUTH_DIRECTORY=join(directory,'model-auth')
      if(!current.env.COORDINATOR_PROVIDER_API_KEY&&current.env.COORDINATOR_LLM_API_KEY)missing.COORDINATOR_PROVIDER_API_KEY=current.env.COORDINATOR_LLM_API_KEY
      if(!current.env.MEMBER_PORTAL_PORT)missing.MEMBER_PORTAL_PORT=(await chooseInstallationPorts()).MEMBER_PORTAL_PORT
      if(current.profile==='foundation'&&!current.env.MEMBER_MEETING_CAPTURE_ENABLED)missing.MEMBER_MEETING_CAPTURE_ENABLED='true'
      const runtimeDirectory=await publishRuntimeRegistry(directory)
      await prepareRepositoryPermissions(join(directory,'repositories'),(await load()).env)
      if(current.env.NESTERAI_RUNTIME_CONFIG_DIRECTORY!==runtimeDirectory)missing.NESTERAI_RUNTIME_CONFIG_DIRECTORY=runtimeDirectory
      if(Object.keys(missing).length)await saveEnvPatch(missing)
      return publicState()
    },
    async update(patch){return serial(async()=>{
      if(!patch || typeof patch!=='object' || Array.isArray(patch) || Object.keys(patch).some(key=>!['profile','fields','secrets','step'].includes(key)))throw new SetupError('invalid_configuration','Expected profile, fields and secrets configuration.')
      const current=await load();const envPatch={}
      for(const [group,allow]of [['fields',FIELD_KEYS],['secrets',SECRET_KEYS]]){
        if(patch[group]!==undefined && (!patch[group]||typeof patch[group]!=='object'||Array.isArray(patch[group])))throw new SetupError('invalid_configuration',`${group} must be an object.`)
        for(const [key,value]of Object.entries(patch[group]??{})){if(!allow.has(key))throw new SetupError('unsupported_field',`Unsupported ${group} setting.`);const clean=validateValue(key,value);if(READ_ONLY_FIELDS.has(key)&&clean!==(current.env[key]??''))throw new SetupError('calendar_verification_required','Use the verified calendar connection flow to change scheduling or account confirmation.');if(group!=='secrets'||clean)envPatch[key]=clean}
      }
      if(envPatch.TELEGRAM_BOT_TOKEN&&(envPatch.TELEGRAM_BOT_TOKEN!==current.env.TELEGRAM_BOT_TOKEN||!current.env.TELEGRAM_WEBHOOK_SECRET)&&!envPatch.TELEGRAM_WEBHOOK_SECRET)envPatch.TELEGRAM_WEBHOOK_SECRET=randomBytes(32).toString('hex')
      const profile=patch.profile??current.profile
      if(!['core','workspace','foundation'].includes(profile))throw new SetupError('invalid_profile','Choose workspace, core or foundation installation.')
      if(patch.step!==undefined&&!STEPS.has(patch.step))throw new SetupError('invalid_step','Unsupported setup step.')
      if(profile==='foundation'&&patch.fields?.NESTERAI_CAPABILITIES===undefined){envPatch.NESTERAI_CAPABILITIES='meetings,knowledge,development';envPatch.MEMBER_MEETING_CAPTURE_ENABLED='true'}
      const modelEnv={...current.env,...envPatch}
      // NesterAI has one key field for every provider. A key saved for another provider or for ChatGPT sign-in is never reused.
      if(('COORDINATOR_LLM_PROVIDER' in envPatch||'COORDINATOR_AUTH_MODE' in envPatch)&&(modelEnv.NESTERAI_MODELS_SHARED!=='true'||modelEnv.NESTERAI_MODELS_SHARED_FROM==='nesterai')){
        const provider=modelEnv.COORDINATOR_LLM_PROVIDER??'openai',mode=modelEnv.COORDINATOR_AUTH_MODE??'api_key'
        const changed=provider!==(current.env.COORDINATOR_LLM_PROVIDER??'openai')||(current.env.COORDINATOR_AUTH_MODE??'api_key')!=='api_key'
        if(mode==='api_key'&&changed&&!envPatch.COORDINATOR_PROVIDER_API_KEY)for(const key of ['COORDINATOR_PROVIDER_API_KEY','COORDINATOR_LLM_API_KEY'])envPatch[key]=modelEnv[key]=''
      }
      if(capabilitiesFor(modelEnv).includes('development')&&modelEnv.NESTERAI_MODELS_SHARED==='true'&&modelEnv.NESTERAI_MODELS_SHARED_FROM==='nesterai'){
        const provider=modelEnv.COORDINATOR_LLM_PROVIDER??'openai',mode=modelEnv.COORDINATOR_AUTH_MODE??'api_key'
        const presets={openai:['openai','https://api.openai.com/v1','OPENAI_API_KEY'],anthropic:['anthropic','https://api.anthropic.com/v1','ANTHROPIC_API_KEY'],openrouter:['openrouter','https://openrouter.ai/api/v1','OPENROUTER_API_KEY'],deepseek:['custom','https://api.deepseek.com/v1','DEEPSEEK_API_KEY'],custom:['custom','','OPENAI_API_KEY']},preset=presets[provider]
        if(!preset)throw new SetupError('invalid_model_provider','Choose a supported model provider.')
        Object.assign(envPatch,{SARAH_MODEL_PROVIDER:provider,SARAH_AUTH_MODE:mode,SARAH_MODEL:modelEnv.COORDINATOR_LLM_MODEL??'',SARAH_PROVIDER:mode==='chatgpt_subscription'?'custom':preset[0],SARAH_BASE_URL:mode==='chatgpt_subscription'?'http://model-gateway:3420/sarah/v1':modelEnv.COORDINATOR_LLM_BASE_URL||preset[1]})
        if(mode==='api_key')envPatch[preset[2]]=modelEnv.COORDINATOR_PROVIDER_API_KEY||(current.env.COORDINATOR_AUTH_MODE!=='chatgpt_subscription'?modelEnv.COORDINATOR_LLM_API_KEY:'')||''
        Object.assign(modelEnv,envPatch)
      }
      const sarahProvider=modelEnv.SARAH_MODEL_PROVIDER??modelEnv.SARAH_PROVIDER??'openai'
      if(modelEnv.SARAH_AUTH_MODE==='chatgpt_subscription'){if(sarahProvider!=='openai'&&sarahProvider!=='custom')throw new SetupError('subscription_provider_mismatch','ChatGPT sign-in is available for OpenAI models.');envPatch.SARAH_PROVIDER='custom';envPatch.SARAH_BASE_URL='http://model-gateway:3420/sarah/v1'}
      if(capabilitiesFor(modelEnv).includes('development')&&modelEnv.NESTERAI_MODELS_SHARED==='true'&&modelEnv.NESTERAI_MODELS_SHARED_FROM!=='nesterai'){envPatch.COORDINATOR_LLM_PROVIDER=sarahProvider;envPatch.COORDINATOR_AUTH_MODE=modelEnv.SARAH_AUTH_MODE??'api_key';envPatch.COORDINATOR_LLM_MODEL=modelEnv.SARAH_MODEL??'';envPatch.COORDINATOR_LLM_BASE_URL=envPatch.SARAH_BASE_URL??modelEnv.SARAH_BASE_URL??'';const keyName={openai:'OPENAI_API_KEY',anthropic:'ANTHROPIC_API_KEY',openrouter:'OPENROUTER_API_KEY',deepseek:'DEEPSEEK_API_KEY',custom:'OPENAI_API_KEY'}[sarahProvider];if(modelEnv[keyName])envPatch.COORDINATOR_PROVIDER_API_KEY=modelEnv[keyName]}
      const coordinatorMode=envPatch.COORDINATOR_AUTH_MODE??modelEnv.COORDINATOR_AUTH_MODE,coordinatorProvider=envPatch.COORDINATOR_LLM_PROVIDER??modelEnv.COORDINATOR_LLM_PROVIDER
      if(coordinatorMode==='chatgpt_subscription'){if(coordinatorProvider!=='openai'&&coordinatorProvider!==undefined)throw new SetupError('subscription_provider_mismatch','ChatGPT sign-in is available for OpenAI models.');envPatch.COORDINATOR_LLM_BASE_URL='http://model-gateway:3420/nesterai/v1';envPatch.COORDINATOR_LLM_API_KEY=modelEnv.COORDINATOR_MODEL_GATEWAY_TOKEN}
      else if(envPatch.COORDINATOR_PROVIDER_API_KEY??modelEnv.COORDINATOR_PROVIDER_API_KEY)envPatch.COORDINATOR_LLM_API_KEY=envPatch.COORDINATOR_PROVIDER_API_KEY??modelEnv.COORDINATOR_PROVIDER_API_KEY
      else if(coordinatorMode==='api_key'&&current.env.COORDINATOR_AUTH_MODE==='chatgpt_subscription')envPatch.COORDINATOR_LLM_API_KEY=''
      if(capabilitiesFor({...current.env,...envPatch}).includes('development')&&modelEnv.SARAH_AUTH_MODE==='chatgpt_subscription'||coordinatorMode==='chatgpt_subscription')envPatch.NESTERAI_MODEL_GATEWAY_ENABLED='true';else envPatch.NESTERAI_MODEL_GATEWAY_ENABLED='false'
      const capabilities=capabilitiesFor({...current.env,...envPatch})
      if(!capabilities.includes('development')&&profile!=='core')throw new SetupError('invalid_capability_profile','The legacy foundation requires development. Use the core profile for standalone capabilities.')
      if(profile==='foundation'&&capabilities.length!==3)throw new SetupError('invalid_capability_profile','The existing foundation includes all capabilities. Choose the standard Pod to disable individual capabilities.')
      envPatch.NESTERAI_CAPABILITIES=capabilities.join(',')
      if(!capabilities.includes('development')){envPatch.NESTERAI_MODELS_SHARED='false';envPatch.NESTERAI_ISOLATION_ENABLED='false'}
      if(!capabilities.includes('meetings')){envPatch.MEMBER_MEETING_CAPTURE_ENABLED='false';envPatch.LIVE_MEETING_ENABLED='false'}
      const capture=(envPatch.MEMBER_MEETING_CAPTURE_ENABLED??current.env.MEMBER_MEETING_CAPTURE_ENABLED)==='true'
      envPatch.NESTERAI_COMPOSE_PROFILES=profile==='core'?(capture?'meetings':''):profile+(profile==='workspace'&&capture?',meetings':'')
      if((envPatch.LIVE_MEETING_ENABLED??current.env.LIVE_MEETING_ENABLED)==='true')envPatch.NESTERAI_COMPOSE_PROFILES=[envPatch.NESTERAI_COMPOSE_PROFILES,'participation'].filter(Boolean).join(',')
      if(envPatch.NESTERAI_MODEL_GATEWAY_ENABLED==='true')envPatch.NESTERAI_COMPOSE_PROFILES=[envPatch.NESTERAI_COMPOSE_PROFILES,'models'].filter(Boolean).join(',')
      if((envPatch.NESTERAI_ISOLATION_ENABLED??current.env.NESTERAI_ISOLATION_ENABLED)==='true')envPatch.NESTERAI_COMPOSE_PROFILES=[envPatch.NESTERAI_COMPOSE_PROFILES,'isolation'].filter(Boolean).join(',')
      if(capabilities.includes('development'))envPatch.NESTERAI_COMPOSE_PROFILES=[envPatch.NESTERAI_COMPOSE_PROFILES,'development'].filter(Boolean).join(',')
      envPatch.MEMBER_MEETINGS_ONLY=profile==='foundation'?'false':'true'
      if(profile==='workspace')envPatch.CALENDAR_SCHEDULING='false'
      if(profile==='foundation')envPatch.MEMBER_MEETING_CAPTURE_ENABLED='true'
      if(envPatch.PUBLIC_BASE_URL && !envPatch.MEETING_INGEST_PUBLIC_URL)envPatch.MEETING_INGEST_PUBLIC_URL=envPatch.PUBLIC_BASE_URL
      if(envPatch.CALENDAR_ID!==undefined&&envPatch.CALENDAR_ID!==current.env.CALENDAR_ID){envPatch.CALENDAR_ACCOUNT_EMAIL='';envPatch.CALENDAR_SCHEDULING='false';envPatch.CALENDAR_ACCOUNT_DEDICATED='false'}
      let changed=false;for(const [key,value]of Object.entries(envPatch))if(current.env[key]!==value){current.env[key]=value;changed=true}
      if(changed)await writePrivate(join(directory,'.env'),serializeEnv(current.env))
      await writePrivate(join(directory,'setup-state.json'),JSON.stringify({...current.setup,profile,...(patch.step?{step:patch.step}:{}),revision:current.setup.revision+(changed?1:0),updatedAt:new Date().toISOString()},null,2)+'\n')
      await publishRuntimeRegistry(directory)
      return publicState()
    })}
  }
}
function publicRepository(value){
  if(typeof value!=='string')return ''
  if(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)){try{const url=new URL(value);url.username='';url.password='';url.search='';url.hash='';return url.toString()}catch{return 'Repository configured'}}
  return value
}
