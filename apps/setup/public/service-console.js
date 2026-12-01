import {renderIncludedServices} from './setup-paths.js'
import {assistantName,assistantText,assistantHtml} from './assistant.js'
export {renderProviderSetup} from './setup-paths.js'
const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
const enabled=(model,capability)=>(model.fields.NESTERAI_CAPABILITIES??'knowledge,development').split(',').includes(capability)
const badge=(text,good=false)=>`<span class="badge ${good?'good':''}">${h(text)}</span>`
export const PAGE_INTROS={
 dashboard:'Configure your selected capabilities, verify their connections and test your first real task.',
 integrations:'Add only what you need. Set up an optional service or connect the tools your team already uses.',
 'new-project':'Name your project. Start locally, import files or connect Git, then add members when ready. The shared Pod board is included; an existing external board is optional.',
 'first-use':'Verify a real document, meeting or approved coding change with current member access.',
 projects:'Select a project to open its board. Use project settings to manage its working files, members and connections.',
 'knowledge-bases':'Create a shared knowledge base, or use the one included with a connected project.',
 members:'Manage invitations and access requests. Membership comes from the project board or knowledge-base member list.',
 meetings:'Upload a transcript for meeting notes, or set up a recorder to join meetings for you.',
 coding:'Find or install Hermes, configure Sarah and link coding agents to NesterAI.',
 models:'Connect the AI account NesterAI uses. Sarah shares it by default when Development is enabled.',
 deploy:'Check what Pod is running on this host, change what you use and apply saved settings.'
}
export const NAV_CAPTIONS={dashboard:'Follow your setup flow',coding:'Sarah, Hermes and NesterAI','new-project':'Board, files and project knowledge','first-use':'Real tasks and exact evidence',projects:'Board, knowledge and execution','knowledge-bases':'Project and shared knowledge',meetings:'Capture and readiness',members:'Invitations and access',integrations:'All tools and connections',models:'NesterAI, Sarah and Hermes',deploy:'Runtime and configuration'}
export const INTEGRATIONS=[
 ['boards','Project boards · Jira, Huly & others','Optional services','Connect your existing board, or set up Huly with its Pod connection service (MCP).'],
 ['notion','Notion','Knowledge collection','Sync selected pages and database rows into a project or shared knowledge base.'],
 ['telegram','Telegram','Team communication','Chat with NesterAI through your bot. Project notifications and member-mapped approval replies are optional.'],
 ['whatsapp','WhatsApp Business','Team communication','Business Cloud API, opted-in recipients and approved notification templates.'],
 ['slack','Slack','Team communication','App credentials, callbacks and workspace connection.'],
 ['attendee','Meeting recorder · Attendee','Optional services','Set up a recorder in Docker or on a server, or connect one you already run.'],
 ['google','Google','Sign-in and calendars','Shared OAuth application and optional calendar account.'],
 ['teams','Microsoft Teams','Team communication','Tenant application and explicit project delivery routes.'],
 ['email','Email / Microsoft Graph','Team communication','Mailbox application, subscriptions and reply verification.'],
 ['git','Git repositories','Knowledge and project code','Import selected repository documents or discussions. Link a coding checkout with its project.'],
 ['speech','Deepgram speech','Live meeting participation','Optional speech provider credential for live voice participation.'],
 ['sources','Source imports','Knowledge collection','Operator-managed source and automation configuration.']
]
function integrationState(model,id){
 if(id==='notion'){const rows=model.sourceImports?.imports?.filter(row=>row.kind==='notion')??[];return {text:rows.length?`${rows.length} configured import${rows.length===1?'':'s'}`:'No Notion import configured',tone:''}}
 if(id==='boards'){
  const connections=model.mcpConnections??[],verified=connections.filter(connection=>{const test=model.connectionTests?.[connection.id];return connection.mappingConfigured&&test?.ready===true&&(!connection.revision||test.connectionRevision===connection.revision)}).length
  return {text:!connections.length?'No board connected':verified===connections.length?`${verified} verified connection${verified===1?'':'s'}`:verified?`${verified} of ${connections.length} connections verified`:`${connections.length} saved connection${connections.length===1?'':'s'} · verification needed`,tone:!connections.length?'':verified===connections.length?'good':'warn'}
 }
 if(id==='git')return {text:`${(model.live?.projects??model.projects).length} project repositories`,tone:''}
 if(id==='speech')return {text:model.secretFlags.DEEPGRAM_API_KEY?'Credential saved':'Not configured',tone:model.secretFlags.DEEPGRAM_API_KEY?'warn':''}
 const kind={google:'calendar'}[id]??id,probe=model.checks[kind]
 if(model.dirtyKinds.includes(kind))return {text:'Changes need verification',tone:'warn'}
 if(probe?.status==='connected')return {text:'Connection verified',tone:'good'}
 if(['error','failed','disconnected'].includes(probe?.status)||probe?.ok===false)return {text:'Needs attention',tone:'error'}
 if(probe?.status==='incomplete')return {text:'Setup incomplete',tone:'warn'}
 const key={telegram:'TELEGRAM_NATIVE_ROUTES',whatsapp:'WHATSAPP_PHONE_NUMBER_ID',slack:'SLACK_TEAM_ID',attendee:'ATTENDEE_BASE_URL',google:'GOOGLE_OAUTH_CLIENT_ID',teams:'TEAMS_APP_ID',email:'EMAIL_APP_ID',sources:'COORDINATOR_SOURCES_FILE'}[id]
 const saved=model.fields[key]||(id==='telegram'&&model.secretFlags.TELEGRAM_BOT_TOKEN)||(id==='slack'&&model.secretFlags.SLACK_BOT_TOKEN)
 return {text:saved?'Saved · verification needed':'Not configured',tone:saved?'warn':''}
}
export function integrationStatus(model,id){return integrationState(model,id).text}
export function renderIntegrationCatalog(model,detail){
 const selected=model.ui.integration??'',item=INTEGRATIONS.find(([id])=>id===selected)
 if(item)return `<div class="console-subnav"><button class="button ghost" data-integration="catalog">All integrations</button><span>${h(item[1])}</span></div>${detail(selected)}`
 const cards=items=>`<div class="integration-catalog">${items.map(([id,title,group,description])=>{const status=integrationState(model,id);return `<section class="card integration-choice ${status.tone==='good'?'is-connected':''}"><h3 class="card-title">${h(title)}</h3><p class="card-subtitle">${h(assistantText(model,description))}</p><div class="integration-choice-footer"><span class="badge ${status.tone}"><span aria-hidden="true">${status.tone==='good'?'✓':status.tone==='warn'||status.tone==='error'?'!':'○'}</span>${h(status.text)}</span><button class="button secondary small" data-integration="${id}">${status.tone==='good'?'Manage '+h(title):id==='attendee'||id==='boards'?'Set up or connect':'Configure '+h(title)}</button></div></section>`}).join('')}</div>`
 const connected=INTEGRATIONS.filter(([id])=>integrationState(model,id).tone==='good'),available=INTEGRATIONS.filter(([id])=>integrationState(model,id).tone!=='good')
 const group=(title,description,items)=>items.length?`<h2 class="section-heading">${title}</h2><p class="field-hint">${description}</p>${cards(items)}`:''
 return '<p class="field-hint integration-status-key">Green means the connection check passed. Services shows what is running; First-use tests verifies a real outcome.</p>'+group('Connected to this Pod','Manage these connections or continue the saved setup guide.',connected)+group('Add an optional service','Need a recorder or project board? Install it here, prepare another server, or connect one you already run.',available.filter(([id])=>['attendee','boards'].includes(id)))+group('Connect your tools','Use your existing accounts. None of these connections is required for the Pod core.',available.filter(([id])=>!['attendee','boards'].includes(id)))+`<section class="card"><h2 class="card-title">Already included with Pod</h2><p class="card-subtitle">${h(assistantName(model))}, the team portal, knowledge storage and transcript uploads are installed with the core. ${enabled(model,'development')?'Configure Sarah, your coding agent, and Hermes, the service that runs her coding tasks, from Coding agents.':'To set up Sarah’s coding agent, enable Development team in Services, then open Coding agents to install or connect Hermes.'}</p><div class="connection-actions"><button class="button ghost small" data-nav="deploy">View included services</button><button class="button ghost small" data-nav="models">Manage AI accounts</button>${enabled(model,'development')?'<button class="button ghost small" data-nav="coding">Set up coding agents</button>':''}</div></section>`
}
const SERVICE_NAMES={coordinator:['NesterAI and knowledge','Coordinates work and keeps knowledge for your team.'],'member-portal':['Team portal','The browser app for documents, questions, meeting notes and approvals.'],hermes:['Hermes execution runtime','Runs Sarah’s approved development assignments.'],'hermes-bridge':['Sarah’s project connection','Connects each project to its private Hermes execution board.'],'model-gateway':['AI account connection','Connects agents to their saved model account.'],'workflow-postgres':['Private data storage','Stores your projects, knowledge and workflow history.'],'meeting-ingest':['Meeting notes receiver','Receives transcripts from the meeting recorder.'],'slack-connector':['Slack connection','Delivers project notifications and approval actions.']}
export function renderServiceInventory(model){
 const snapshot=model.serviceStatus,rows=snapshot?.services??[]
 return `<section class="card"><div class="card-header"><div><h2 class="card-title">Services on this Pod host</h2><p class="card-subtitle">${snapshot?.checkedAt?`Checked ${h(new Date(snapshot.checkedAt).toLocaleTimeString())}.`:'Check Docker to see current service status.'} “Running” means the process and its configured health check passed. Your connected accounts and end-to-end delivery are checked separately.</p></div><button class="button secondary small" data-action="refresh-services">Check services</button></div>${snapshot?.available===false?`<div class="notice warn">${h(snapshot.message)}</div>`:''}${rows.length?`<ul class="check-list">${rows.map(row=>{const [name,description]=SERVICE_NAMES[row.id]??[row.name,'Optional Pod service.'];return `<li class="check-row"><div class="check-label"><strong>${h(assistantText(model,name))}</strong><span>${h(description)}</span></div>${badge(row.state==='completed'&&row.ready?'Completed':row.running?'Running':row.state==='running'?'Starting / check failed':'Stopped',row.ready??row.running)}</li>`}).join('')}</ul><details class="advanced"><summary>Technical container details</summary><ul class="check-list">${rows.map(row=>`<li class="check-row"><code>${h(row.id)}</code><span>${h(row.state)}${row.health?' · '+h(row.health):''}</span></li>`).join('')}</ul></details>`:'<p class="field-hint">No current container status is available. Start Docker, then check services.</p>'}<div class="connection-actions"><button class="button secondary small" data-nav="integrations">Check connected tools</button><button class="button secondary small" data-nav="meetings">Check meeting setup</button></div></section>${renderIncludedServices(model)}${model.fields.HERMES_BRIDGE_URL?'<div class="notice">This Pod uses your existing Hermes bridge. That installation manages its Hermes runtime.</div>':''}`
}
export function meetingReadiness(model){
 const service=id=>model.serviceStatus?.services?.find(row=>row.id===id)?.running===true
 const connected=model.checks.attendee?.status==='connected'&&!model.dirtyKinds.includes('attendee')
 const callback=Boolean(model.fields.MEETING_INGEST_PUBLIC_URL&&model.secretFlags.ATTENDEE_WEBHOOK_SECRET&&model.fields.ATTENDEE_WEBHOOK_CONFIGURED==='true')
 return[
  {name:'Transcript uploads',ready:service('member-portal')&&model.live?.available===true,detail:'Members upload transcripts directly to a project or knowledge base. Attendee is optional.'},
  {name:'Attendee API',ready:connected,detail:connected?'The last saved API connection test passed. This does not verify a meeting.':'Set up or connect a meeting recorder under Integrations, then test its address and project key.'},
  {name:'Signed transcript callback',ready:callback,detail:callback?'Callback configuration is saved. A real meeting must still verify delivery.':'Attendee needs a public HTTPS callback and matching signing secret to send transcripts back to Pod.'},
  {name:'Pod capture service',ready:service('meeting-ingest'),detail:model.fields.MEMBER_MEETING_CAPTURE_ENABLED==='true'?'Capture is enabled in saved settings. Apply settings from Services, then check container health.':'Enable meeting-link attendance below after verifying Attendee and the signed callback.'}
 ]
}
export function memberPortalUrl(model){const fallback=`http://127.0.0.1:${model.fields.MEMBER_PORTAL_PORT||'3510'}/members`;try{const url=new URL(model.fields.MEMBER_PORTAL_PUBLIC_URL||fallback);return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?new URL('/members',url).href:fallback}catch{return fallback}}
export function renderMeetingStatus(model){
 const checks=meetingReadiness(model),hasDestination=(model.live?.projects??model.projects??[]).length+(model.live?.spaces??[]).length>0
 const next=!enabled(model,'meetings')?['Enable Meetings in Services','data-nav="deploy"']:!checks[1].ready||!checks[2].ready?['Set up your meeting recorder','data-integration="attendee"']:!checks[3].ready?['Apply attendance settings from Services','data-nav="deploy"']:!hasDestination?['Create a project for meeting notes','data-nav="new-project"']:['Open the team portal','data-nav="members"']
 return `<section class="card"><h2 class="card-title">Have Pod join a meeting</h2><p class="card-subtitle">Add a meeting recorder once, then members can submit a meeting link and choose where its notes belong. Connecting a calendar is an optional later step.</p><ol class="setup-instructions"><li>Set up or connect the Attendee recorder and its signed transcript callback in Integrations.</li><li>Enable attendance below, save, then apply the settings from Services.</li><li>Create a project or optional shared knowledge base for the notes.</li><li>Try a permitted meeting and confirm the transcript arrives in the intended knowledge base.</li></ol><div class="connection-actions"><button class="button primary" ${next[1]}>${next[0]}</button></div><details class="advanced"><summary>See individual readiness checks</summary><ul class="check-list top-gap">${checks.map(item=>`<li class="check-row"><div class="check-label"><strong>${h(item.name)}</strong><span>${h(item.detail)}</span></div>${badge(item.ready?'Check passed':'Needs setup',item.ready)}</li>`).join('')}</ul><div class="connection-actions"><button class="button secondary small" data-action="refresh-services">Check services</button><button class="button secondary small" data-test-connection="attendee" ${!model.fields.ATTENDEE_BASE_URL?'disabled':''}>Test recorder connection</button></div></details></section><section class="card"><h2 class="card-title">Bring in earlier meetings</h2><p class="card-subtitle">Once new meetings are arriving, sync transcripts from meetings that already happened. Upload them in the team portal and Pod turns them into knowledge; no recorder or calendar connection is needed.</p><div class="connection-actions">${hasDestination?`<a class="button secondary" href="${h(memberPortalUrl(model))}" target="_blank" rel="noopener noreferrer">Open team portal</a>`:'<button class="button primary" data-nav="knowledge-bases">Create a knowledge base first</button>'}</div></section>`
}
export function renderProjectKnowledge(model){
 const projects=model.live?.projects??model.projects??[]
 return `<section class="card"><div class="card-header"><div><h2 class="card-title">Project knowledge</h2><p class="card-subtitle">Each project gets its knowledge base automatically when you connect it in Projects. It uses the same project name and project membership.</p></div><button class="button secondary" data-nav="projects">Manage projects</button></div>${projects.length?`<ul class="check-list">${projects.map(project=>`<li class="check-row"><div class="check-label"><strong>${h(project.name)}</strong><span>${h(project.board?.provider)} · ${h(project.board?.projectId)}</span></div><span class="badge">Included with project</span></li>`).join('')}</ul>`:'<p class="field-hint">No projects connected yet. Connect a project to get its knowledge base.</p>'}<p class="field-hint top-gap">Add documents and meeting notes through the member portal. Access follows current project membership.</p></section>`
}

export function projectSetupAction(model){
 const probe=model.checks.models??model.checks.model
 const modelVerified=!(model.dirtyKinds??[]).includes('models')&&probe&&!['error','failed','incomplete','disconnected'].includes(probe.status)&&(['connected','succeeded','pass'].includes(probe.status)||probe.ok===true||probe.ready===true)
 const running=id=>model.serviceStatus?.services?.some(row=>row.id===id&&row.running===true)
 const executionReady=model.fields.HERMES_BRIDGE_URL?model.runtime?.externalHermesVerified===true&&model.checks.hermes?.status==='connected'&&!model.dirtyKinds?.includes('hermes'):running('hermes')&&running('hermes-bridge')
 const boardVerified=(model.mcpConnections??[]).some(connection=>{
  const test=model.connectionTests?.[connection.id]
  return connection.mappingConfigured&&test?.ready===true&&(!connection.revision||test.connectionRevision===connection.revision)
 })
 let action
 if(!enabled(model,'development'))action={label:'Set up coding agents',attributes:'data-nav="coding"',because:'First, set up Sarah and her Hermes coding runtime.'}
 else if(model.live?.available!==true)action={label:'Check Pod services',attributes:'data-nav="deploy"',because:'First, restore the Pod connection so its setup can be checked.'}
 else if(!modelVerified)action={label:'Verify AI account',attributes:'data-nav="models"',because:'First, save and verify the AI settings used by NesterAI and Sarah.'}
 else if(!executionReady)action={label:'Set up coding agents',attributes:'data-nav="coding"',because:'First, install or link Hermes and verify the connection from Pod.'}
 else action={label:'Create a project',attributes:'data-project-new',because:'Start with a name, or import local files or Git. Members are optional. Your shared Pod board and project knowledge are included; Jira and Huly are optional.'}
 return {...action,ready:action.attributes==='data-project-new',modelVerified:Boolean(modelVerified),boardVerified}
}


