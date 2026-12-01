import {probeMobile} from './mobile-channels.mjs'
import { hasCapability } from '../../../tools/shared/capabilities.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sanitizePublic, SetupError } from './config.mjs'

const execute = promisify(execFile)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' ? value.slice(0, 500) : ''
const required = (env, names) => names.filter(name => !env[name])
function unwrap(value) { for(let depth=0;depth<5 && object(value) && 'result' in value;depth++) value=value.result; return value }
export function validatedBaseUrl(value, {allowInsecureHttp=false}={}) {
  let url
  try { url = new URL(value) } catch { throw new SetupError('invalid_url', 'Enter a valid service URL.') }
  if (url.username || url.password || url.search || url.hash || !['https:','http:'].includes(url.protocol)) throw new SetupError('invalid_url', 'Service URLs cannot contain credentials, queries or fragments.')
  const loopback = ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
  if (url.protocol === 'http:' && !loopback && !allowInsecureHttp) throw new SetupError('insecure_url', 'Use HTTPS, or explicitly configure an internal HTTP service.')
  return url
}
export async function fetchJson(url, init={}, options={}) {
  const response = await (options.fetchClient ?? fetch)(url, {...init, redirect:'error', signal:AbortSignal.timeout(options.timeoutMs ?? 15_000)})
  if (!response.ok) throw new SetupError('remote_rejected', `The service refused the request (HTTP ${response.status}).`, 502)
  const reader=response.body?.getReader(); let size=0; const chunks=[]
  if (!reader) throw new SetupError('invalid_response','The service returned no response.',502)
  try { while(true) { const {done,value}=await reader.read(); if(done) break; size+=value.byteLength; if(size>2_000_000) throw new SetupError('response_limit','The service response is too large.',502); chunks.push(Buffer.from(value)) } }
  finally { await reader.cancel().catch(()=>{}) }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new SetupError('invalid_response','The service returned invalid JSON.',502) }
}
function serviceUrl(base,path,options) { const url=validatedBaseUrl(base,options); url.pathname=url.pathname.replace(/\/$/,'')+path; return url }
export async function listAttendeeCalendars(env, options={}) {
  if (required(env,['ATTENDEE_BASE_URL','ATTENDEE_API_KEY']).length) throw new SetupError('missing_attendee','Configure the Attendee API URL and project API key.')
  const first=serviceUrl(env.ATTENDEE_BASE_URL,'/api/v1/calendars',options)
  if(options.deduplicationKey) first.searchParams.set('deduplication_key',options.deduplicationKey)
  let current=first; const found=[]; const seen=new Set()
  for(let page=0;current && page<20;page++) {
    if(seen.has(current.href)) throw new SetupError('invalid_response','Attendee pagination did not converge.',502)
    seen.add(current.href)
    const result=await fetchJson(current,{headers:{Authorization:`Token ${env.ATTENDEE_API_KEY}`}},options)
    const rows=Array.isArray(result)?result:result.results
    if(!Array.isArray(rows)) throw new SetupError('invalid_response','Attendee returned no calendar list.',502)
    found.push(...rows.filter(object))
    if(found.length>1000) throw new SetupError('response_limit','Too many calendars; use the Attendee dashboard to narrow the project.',502)
    if(!result.next) return found
    const next=new URL(result.next,first)
    if(next.origin!==first.origin || next.pathname!==first.pathname || next.username || next.password || next.hash) throw new SetupError('invalid_response','Attendee returned unsafe pagination.',502)
    current=next
  }
  throw new SetupError('response_limit','Attendee returned too many calendar pages.',502)
}
export function calendarEmail(calendar) {
  const metadata=object(calendar.metadata)?calendar.metadata:{}
  const candidate=metadata.account_email || metadata.email || calendar.platform_uuid
  return typeof candidate==='string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate.toLowerCase() : undefined
}
export function attendeeGuidance(env) {
  let dashboardUrl
  try { dashboardUrl=validatedBaseUrl(env.ATTENDEE_DASHBOARD_URL || env.ATTENDEE_BASE_URL,{allowInsecureHttp:true}).href } catch { return {} }
  const project=env.ATTENDEE_PROJECT_ID
  const link=path=>new URL(path,dashboardUrl).href
  const result={dashboardUrl,calendarDashboardUrl:project?link(`/projects/${encodeURIComponent(project)}/calendars`):dashboardUrl,webhookDashboardUrl:project?link(`/projects/${encodeURIComponent(project)}/webhooks/`):dashboardUrl,webhookTrigger:'bot.state_change',webhookConfigured:env.ATTENDEE_WEBHOOK_CONFIGURED==='true' && Boolean(env.ATTENDEE_WEBHOOK_SECRET),webhookDeliveryVerified:false,calendarSelected:Boolean(env.CALENDAR_ID),schedulingEnabled:env.CALENDAR_SCHEDULING==='true',dedicatedAccountConfirmed:env.CALENDAR_ACCOUNT_DEDICATED==='true'}
  if(env.MEETING_INGEST_PUBLIC_URL) { try { result.webhookUrl=serviceUrl(env.MEETING_INGEST_PUBLIC_URL,'/webhooks/attendee/bot-state-change',{}).href } catch {} }
  result.meetingsConfigured=result.calendarSelected && result.schedulingEnabled && result.dedicatedAccountConfirmed && result.webhookConfigured && Boolean(result.webhookUrl) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.CALENDAR_ACCOUNT_EMAIL||'')
  result.webhookInstructions='In the Attendee project Webhooks page, create a bot.state_change subscription for the ingestion URL. Copy the project signing secret into this installer, then confirm the subscription is configured. Delivery remains unverified until a signed event arrives.'
  return result
}
export async function probeDocker(options={}) {
  try { const {stdout}=await (options.execFile ?? execute)('docker',['info','--format','{{.ServerVersion}}'],{timeout:15_000,maxBuffer:4096}); const version=String(stdout).trim(); if(!/^\d+\.\d+[\w.+-]*$/.test(version)) throw new Error(); return {kind:'docker',status:'connected',message:'Docker is running.',details:{version}} }
  catch { return {kind:'docker',status:'error',message:'Docker is unavailable. Install Docker and start its engine.'} }
}
async function authority(env,options) {
  if(required(env,['KNOWLEDGE_AUTHORITY_URL','KNOWLEDGE_AUTHORITY_SECRET']).length) throw new SetupError('missing_authority','Configure the knowledge authority to resolve native project IDs.')
  const data=await fetchJson(serviceUrl(env.KNOWLEDGE_AUTHORITY_URL,'/v1/projects',options),{method:'POST',headers:{Authorization:`Bearer ${env.KNOWLEDGE_AUTHORITY_SECRET}`,'Content-Type':'application/json'},body:'{}'},options)
  if(!Array.isArray(data.projects)) throw new SetupError('invalid_response','The authority returned no project list.',502)
  return data.projects.filter(row=>object(row) && typeof row.projectId==='string').map(row=>({id:row.projectId,label:text(row.name||row.identifier||row.projectId),identifier:text(row.identifier)}))
}
async function probeHuly(env,options) {
  if(required(env,['HULY_MCP_URL','HULY_URL','HULY_WORKSPACE','HULY_TOKEN']).length) return {kind:'huly',status:'incomplete',message:'Configure the MCP URL, Huly URL, workspace and Huly account token.'}
  const {StreamableHttpMcpClient}=await import('@nester/board-mcp')
  const headers={'x-huly-url':env.HULY_URL,'x-huly-workspace':env.HULY_WORKSPACE,'x-huly-token':env.HULY_TOKEN}
  if(env.HULY_MCP_TOKEN||env.HULY_MCP_GATE_TOKEN) headers.authorization=`Bearer ${env.HULY_MCP_TOKEN||env.HULY_MCP_GATE_TOKEN}`
  const client=new StreamableHttpMcpClient({endpoint:env.HULY_MCP_URL,headers,allowedTools:['list_projects','get_project','get_tool_schema','invoke_tool'],allowInsecureHttp:options.allowInsecureHttp===true || env.HULY_MCP_ALLOW_HTTP==='true',timeoutMs:options.timeoutMs ?? 15000},options.fetchClient ?? fetch)
  const tools=await client.listTools(); const native=unwrap(await client.call('list_projects',{}))
  const rows=Array.isArray(native)?native:native?.projects
  if(!Array.isArray(rows)) throw new SetupError('invalid_response','MCP returned no project list.',502)
  let projects; let mappingSource; let sdkLoginVerified=false
  try { projects=await authority(env,options); mappingSource='authority' } catch {}
  if(!projects || (env.HULY_EMAIL && env.HULY_PASSWORD)) {
    let sdk
    try {
      const connect=options.connectHuly ?? (await import('@nester/huly')).connectHuly
      const passwordLogin=Boolean(env.HULY_EMAIL && env.HULY_PASSWORD)
      sdk=await connect(env.HULY_URL,passwordLogin?{email:env.HULY_EMAIL,password:env.HULY_PASSWORD,workspace:env.HULY_WORKSPACE}:{token:env.HULY_TOKEN,workspace:env.HULY_WORKSPACE})
      const mapped=await sdk.findAll('tracker:class:Project',{archived:false})
      if(!Array.isArray(mapped)) throw new Error()
      projects=mapped.map(row=>({id:row._id,label:text(row.name||row.identifier||row._id),identifier:text(row.identifier)})).filter(row=>typeof row.id==='string')
      mappingSource='sdk'; sdkLoginVerified=passwordLogin
    } catch {} finally { await sdk?.close().catch(()=>{}) }
  }
  const available=new Set(rows.filter(object).map(row=>row.identifier))
  const choices=(projects??[]).filter(row=>available.has(row.identifier)).slice(0,100)
  // MCP's public project representation supplies native status names without inventing a workflow.
  for(let offset=0;offset<choices.length;offset+=5) await Promise.all(choices.slice(offset,offset+5).map(async row=>{
    try {
      const detail=unwrap(await client.call('get_project',{project:row.identifier}))
      const project=object(detail?.project)?detail.project:detail
      if(Array.isArray(project?.statuses)) row.statuses=project.statuses.filter(value=>typeof value==='string').map(text).slice(0,100)
      if(typeof project?.defaultStatus==='string') row.defaultStatus=text(project.defaultStatus)
    } catch { row.statuses=[] }
  }))
  const details={mcpConnected:true,mappingSource:mappingSource??null,sdkLoginVerified,foundationCredentialsConfigured:Boolean(env.HULY_EMAIL&&env.HULY_PASSWORD),foundationAccountVerified:sdkLoginVerified,toolCount:tools.length,projectsTruncated:(projects??[]).length>100}
  if(!projects) return {kind:'huly',status:'incomplete',message:'MCP connected. Resolve native project IDs through the knowledge authority or Huly SDK before binding a project.',details}
  return {kind:'huly',status:'connected',message:sdkLoginVerified?'MCP and the foundation Huly account are connected.':'MCP connected. Foundation services also require a verified email/password Huly account.',choices:{projects:choices},details}
}
async function probeSlack(env,options) {
  if(!env.SLACK_BOT_TOKEN) return {kind:'slack',status:'incomplete',message:'Enter the Slack bot token.'}
  const base=env.SLACK_BASE_URL || 'https://slack.com/api'
  const call=async(name,fields={})=>{ const data=await fetchJson(serviceUrl(base,`/${name}`,options),{method:'POST',headers:{Authorization:`Bearer ${env.SLACK_BOT_TOKEN}`,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)},options); if(!data.ok) throw new SetupError('slack_rejected','Slack refused a read request. Check the token and required read scopes.',502); return data }
  const auth=await call('auth.test')
  if(env.SLACK_TEAM_ID && env.SLACK_TEAM_ID!==auth.team_id) throw new SetupError('workspace_mismatch','The Slack token belongs to a different workspace.')
  const paginate=async(name,property,params={})=>{const rows=[];let cursor='';const seen=new Set();for(let i=0;i<20;i++){const page=await call(name,{...params,limit:'200',...(cursor?{cursor}:{})});if(!Array.isArray(page[property])) throw new SetupError('invalid_response','Slack returned an invalid list.',502);rows.push(...page[property]);if(rows.length>2000) throw new SetupError('response_limit','Slack account lists exceed the installer limit.',502);cursor=page.response_metadata?.next_cursor||'';if(!cursor)return rows;if(seen.has(cursor))break;seen.add(cursor)}throw new SetupError('response_limit','Slack pagination did not converge.',502)}
  const [users,channels]=await Promise.all([paginate('users.list','members'),paginate('conversations.list','channels',{exclude_archived:'true',types:'public_channel,private_channel'})])
  return {kind:'slack',status:'connected',message:'Slack account and visible channels are connected.',details:{teamId:text(auth.team_id),teamName:text(auth.team),botUserId:text(auth.user_id)},choices:{channels:channels.filter(row=>!row.is_archived&&typeof row.id==='string').map(row=>({id:row.id,label:`#${text(row.name)}`,isMember:row.is_member===true})),users:users.filter(row=>!row.deleted&&!row.is_bot&&typeof row.id==='string').map(row=>({id:row.id,label:text(row.real_name||row.name||row.id),name:text(row.name),...(row.profile?.email?{email:text(row.profile.email)}:{})}))}}
}
async function probeAgentModels(env,options) {
 const specifications=[{agent:'sarah',name:'Sarah',provider:env.SARAH_MODEL_PROVIDER??env.SARAH_PROVIDER,mode:env.SARAH_AUTH_MODE,model:env.SARAH_MODEL,base:env.SARAH_BASE_URL},{agent:'nesterai',name:'NesterAI',provider:env.COORDINATOR_LLM_PROVIDER??'openai',mode:env.COORDINATOR_AUTH_MODE,model:env.COORDINATOR_LLM_MODEL,base:env.COORDINATOR_LLM_BASE_URL}].filter(spec=>spec.agent!=='sarah'||hasCapability(env,'development'))
 const results=[]
 for(const spec of specifications){
  let models=[]
  if(!spec.model){results.push({...spec,ready:false,message:`Choose ${spec.name}’s model.`});continue}
  if(spec.mode==='chatgpt_subscription'){
   if(!options.modelAccounts){results.push({...spec,ready:false,message:`Connect ${spec.name}’s ChatGPT account.`});continue}
   const selected=env.NESTERAI_MODELS_SHARED==='true'?(env.NESTERAI_MODELS_SHARED_FROM??'sarah'):spec.agent
   try{models=await options.modelAccounts.models(selected)}catch{results.push({...spec,ready:false,message:`Sign in to ChatGPT for ${spec.name} and authorize plan usage.`});continue}
  }else{
   const presets={openai:['https://api.openai.com/v1','OPENAI_API_KEY'],anthropic:['https://api.anthropic.com/v1','ANTHROPIC_API_KEY'],openrouter:['https://openrouter.ai/api/v1','OPENROUTER_API_KEY'],deepseek:['https://api.deepseek.com/v1','DEEPSEEK_API_KEY']},preset=presets[spec.provider],base=spec.base??preset?.[0]
   if(!base){results.push({...spec,ready:false,message:`Choose ${spec.name}’s provider endpoint.`});continue}
   const url=validatedBaseUrl(base,options);if(preset&&url.origin!==new URL(preset[0]).origin)throw new SetupError('model_provider_mismatch',`${spec.name}’s endpoint differs from the selected provider.`)
   const key=spec.agent==='nesterai'?(env.COORDINATOR_PROVIDER_API_KEY||env.COORDINATOR_LLM_API_KEY):env[preset?.[1]??'OPENAI_API_KEY']
   if(!key){results.push({...spec,ready:false,message:`Enter ${spec.name}’s API key.`});continue}
   if(spec.provider==='anthropic'){const result=await anthropicModel(spec,base,key,options);if(!result.ready){results.push({agent:spec.agent,model:spec.model,provider:spec.provider,authMode:'api_key',ready:false,message:result.message,models:result.models});continue}models=result.models}
   else{
   const data=await fetchJson(serviceUrl(base,'/models',options),{headers:{Authorization:`Bearer ${key}`}},options)
   if(!Array.isArray(data.data))throw new SetupError('invalid_model_catalog',`${spec.name}’s provider did not return a model catalog.`,502)
   models=data.data.filter(model=>typeof model.id==='string').slice(0,1000).map(model=>({id:model.id,label:model.id}))
   }
  }
  const ready=models.some(model=>model.id===spec.model);results.push({agent:spec.agent,model:spec.model,provider:spec.provider,authMode:spec.mode??'api_key',ready,message:ready?`${spec.name}’s account and model catalog are verified.`:`${spec.name}’s model is not in this account’s catalog.`,models})
 }
 const ready=results.every(result=>result.ready)
 return {kind:'models',status:ready?'connected':'incomplete',message:ready?(hasCapability(env,'development')?'Sarah and NesterAI model connections are verified. Inference has not been run.':'NesterAI model connection is verified. Inference has not been run.'):results.filter(result=>!result.ready).map(result=>result.message).join(' '),details:{agents:results.map(({models,...result})=>result),inferenceVerified:false},choices:{models:results[0]?.models??[]}}
}
// Anthropic pages its catalog (20 by default) and accepts aliases, so the chosen model is checked directly.
async function anthropicModel(spec,base,key,options){
 const headers={'x-api-key':key,'anthropic-version':'2023-06-01'},list=serviceUrl(base,'/models',options);list.searchParams.set('limit','1000')
 const call=async url=>{const response=await (options.fetchClient??fetch)(url,{headers,redirect:'error',signal:AbortSignal.timeout(options.timeoutMs??15_000)});return {status:response.status,body:response.ok?await response.json().catch(()=>({})):null}}
 const catalog=await call(list)
 if(catalog.status===401)return {ready:false,models:[],message:`Anthropic rejected ${spec.name}’s API key. Create a key in the Claude Console and paste it again.`}
 if(catalog.status===403)return {ready:false,models:[],message:`${spec.name}’s Anthropic API key cannot list models. Check the key’s workspace permissions.`}
 if(!catalog.body||!Array.isArray(catalog.body.data))throw new SetupError('invalid_model_catalog',`Anthropic did not return ${spec.name}’s model catalog (HTTP ${catalog.status}).`,502)
 const models=catalog.body.data.filter(model=>typeof model.id==='string').slice(0,1000).map(model=>({id:model.id,label:typeof model.display_name==='string'?`${model.display_name} (${model.id})`:model.id}))
 if(models.some(model=>model.id===spec.model))return {ready:true,models}
 const selected=await call(serviceUrl(base,`/models/${encodeURIComponent(spec.model)}`,options))
 if(selected.body&&typeof selected.body.id==='string')return {ready:true,models:[...models,{id:spec.model,label:`${spec.model} → ${selected.body.id}`}]}
 const examples=models.slice(0,3).map(model=>model.id).join(', ')
 return {ready:false,models,message:`Anthropic has no model “${spec.model}” for ${spec.name}’s key. Use a model ID${examples?`, such as ${examples}`:''}.`}
}
async function probeModels(env,options) {
  if(env.NESTERAI_CAPABILITIES!==undefined||env.NESTERAI_MODELS_SHARED!==undefined||!hasCapability(env,'development'))return probeAgentModels(env,options)
  const provider=(env.SARAH_PROVIDER||'auto').toLowerCase()
  const presets={openai:['https://api.openai.com/v1','OPENAI_API_KEY'],deepseek:['https://api.deepseek.com','DEEPSEEK_API_KEY'],openrouter:['https://openrouter.ai/api/v1','OPENROUTER_API_KEY'],anthropic:['https://api.anthropic.com/v1','ANTHROPIC_API_KEY']}
  const preset=presets[provider]
  const base=env.COORDINATOR_LLM_BASE_URL||env.SARAH_BASE_URL||preset?.[0]||(['custom','auto'].includes(provider)?env.OPENAI_BASE_URL:undefined)
  if(!base) return {kind:'models',status:'incomplete',message:'Choose a model provider and API endpoint.'}
  const endpoint=validatedBaseUrl(base,options)
  let key=env.COORDINATOR_LLM_API_KEY
  // Native credentials follow their provider host, never a custom endpoint from an unrelated field.
  if(!key && preset && endpoint.origin===new URL(preset[0]).origin) key=env[preset[1]]
  if(!key && ['custom','auto'].includes(provider) && endpoint.hostname==='api.openai.com') key=env.OPENAI_API_KEY
  if(!key) return {kind:'models',status:'incomplete',message:'Enter an explicit API key for this endpoint. Native provider keys are restricted to their provider host.'}
  const anthropic=endpoint.hostname==='api.anthropic.com'
  const headers=anthropic?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:`Bearer ${key}`}
  const data=await fetchJson(serviceUrl(base,'/models',options),{headers},options)
  if(!Array.isArray(data.data)) throw new SetupError('invalid_response','The provider returned no model catalog.',502)
  const models=data.data.filter(row=>object(row)&&typeof row.id==='string').slice(0,1000).map(row=>({id:text(row.id),label:text(row.id)}))
  const selected=env.COORDINATOR_LLM_MODEL||env.SARAH_MODEL
  const selectedModelAdvertised=models.some(row=>row.id===selected)
  const plannerCompatible=!anthropic
  return {kind:'models',status:selectedModelAdvertised&&plannerCompatible?'connected':'incomplete',message:!plannerCompatible?'Native Anthropic can serve Sarah; configure an OpenAI-compatible endpoint for the program manager.':!selected?'Provider credentials connected. Select an actual model before deployment.':!selectedModelAdvertised?'Provider credentials connected, but the selected model is absent from its catalog.':'Provider credentials and selected model catalog are connected. Inference has not been run.',choices:{models},details:{provider,credentialsVerified:true,selectedModel:selected||null,selectedModelAdvertised,plannerCompatible,inferenceVerified:false}}
}
export async function probeIntegration(kind,env,options={}) {
  if(kind==='docker') return probeDocker(options)
  if(kind==='model') kind='models'
  let result
  try {
    if(kind==='models') result=await probeModels(env,options)
    else if(kind==='huly') result=await probeHuly(env,options)
    else if(['telegram','whatsapp'].includes(kind)) result=await probeMobile(kind,env,fetchJson,options)
    else if(kind==='slack') result=await probeSlack(env,options)
    else if(kind==='authority') result={kind,status:'connected',message:'The knowledge authority is connected.',choices:{projects:await authority(env,options)}}
    else if(kind==='attendee') { const calendars=await listAttendeeCalendars(env,options); const details=attendeeGuidance(env);details.selectedCalendarConnected=calendars.some(row=>row.id===env.CALENDAR_ID&&row.state==='connected');details.meetingsConfigured=details.meetingsConfigured&&details.selectedCalendarConnected;result={kind,status:'connected',message:'Attendee API connected. Calendar scheduling and webhook delivery are configured separately.',choices:{calendars:calendars.map(row=>({id:text(row.id),label:calendarEmail(row)||text(row.id),state:text(row.state),platform:text(row.platform),...(calendarEmail(row)?{email:calendarEmail(row)}:{})}))},details} }
    else throw new SetupError('unknown_integration','Unknown integration.')
  } catch(error) { result={kind,status:error instanceof SetupError && error.code.startsWith('missing_')?'incomplete':'error',message:error instanceof SetupError?error.message:'Connection failed. Check the service URL, credentials and read permissions.',details:{code:error instanceof SetupError?error.code:'connection_failed'}} }
  return sanitizePublic(result,env)
}
