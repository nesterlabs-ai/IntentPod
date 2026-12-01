import {renderProjectSource,renderProjectFiles,renderProjectRemote} from './project-source.js'
import {renderInitialProjectTeam,initialTeamPayload} from './project-team.js'
import {renderMobileSettings,renderProjectCommunication,savedMobileRoutes,mobileRoutePayload,mobileRoutesKey,projectCommunicationChange,renderProjectDestinationChange,projectUpdatesLabel,renderProjectTelegramGuide} from './mobile-channels.js'
import {renderFirstUseSetup} from './first-use.js'
import {journeyStages,applicableSetupStage,selectedCapabilities} from './setup-stages.js'
import {navigateConfiguration,restoreConfigurationRoute,configurationHash} from './setup-navigation.js'
import {boardReady,recorderReady,meetingEmailReady,verifySetupConnections,verificationReceipt,canCreateVerifiedProject,saveMeetingCalendarSelection} from './setup-verification.js'
import {JOURNEY_STAGES,codingReady,activeJourneyStage,journeyStatus,renderSetupJourney,renderGuideContext,renderCodingSetup} from './setup-journey.js'
import {providerMode,renderIncludedServices,renderAccountGuide} from './setup-paths.js'
import {renderSourceImports,sourceDraft,sourcePayload,changeSourceKind} from './source-imports.js'
import {infoHelp,PAGE_HELP,enhanceFieldHelp,bindHelpInteractions} from './help.js'
import {NEW_KNOWLEDGE_BASE,knowledgeBaseDraft,editKnowledgeBaseDraft,knowledgeBasePayload,renderKnowledgeBases,saveKnowledgeBase} from './knowledge-bases.js'
import {renderModelCards} from './model-settings.js'
import {renderAutomationPolicy,applyAutomationPolicy,applyExecutionApproval} from './team-policy.js'
import { initMembersPanel } from './member-onboarding.js'
import {assistantName,assistantText,assistantHtml,renderAssistantSettings} from './assistant.js'
import { saveMcpConnection,testMcpConnection,selectedBoardProjects,registerProject,restoreConnectionDraft,MCP_CONTEXT_VARIABLES,updateToolArgument,importMcpConfiguration } from './mcp.js'
import {PAGE_INTROS,NAV_CAPTIONS,renderIntegrationCatalog,renderProviderSetup,renderServiceInventory,renderMeetingStatus,meetingReadiness,renderProjectKnowledge,memberPortalUrl,projectSetupAction} from './service-console.js'

export const STEPS = [
  { id: 'welcome', title: 'Welcome', caption: 'Choose what you need', heading: 'What would you like your Pod to do?', intro: 'Choose what you need. Pod installs the included services on the machine running this setup. You can add more later.' },
  { id: 'models', title: 'Models', caption: 'Power your agents', heading: 'Choose your models.', intro: 'Connect a model provider for your selected capabilities. Credentials stay in this installation’s private configuration.' },
  { id: 'deploy', title: 'Deploy', caption: 'Start your Pod', heading: 'Start your core services.', intro: 'Pod runs its services in Docker on this host. After they start, choose a knowledge base, meeting setup or development project.' },
  { id: 'dashboard', title: 'Dashboard', caption: 'Manage your ecosystem', heading: 'Your NesterAI dashboard.', intro: 'Manage integrations, projects, members and meetings from this installation.' }
]
const chosen=model=>(model.fields.NESTERAI_CAPABILITIES??'knowledge,development').split(',').filter(Boolean)
const uses=(model,capability)=>chosen(model).includes(capability)
export function dashboardNav(model){if(model?.ui?.workspaceMode)return [...(selectedCapabilities(model).includes('development')?[['projects','Projects'],['new-project','New project']]:[['knowledge-bases','Knowledge bases']]),['members','Members']];if(!model)return DASHBOARD_NAV;const capabilities=selectedCapabilities(model);return DASHBOARD_NAV.filter(([id])=>!(['coding','new-project','projects'].includes(id)&&!capabilities.includes('development')||id==='meetings'&&!capabilities.includes('meetings')))}
export const DASHBOARD_NAV=[['dashboard','Setup guide'],['new-project','New project'],['projects','Projects'],['first-use','First-use tests'],['knowledge-bases','Knowledge bases'],['meetings','Meeting assistant'],['coding','Coding agents'],['members','Members'],['integrations','Integrations'],['models','AI accounts'],['deploy','Services']]
export const MCP_OPERATIONS=['getTask','createTask','updateTask','addComment','checkAccess','listProjects']
export const OPTIONAL_MCP_OPERATIONS=['findTasks','listComments','listContext','syncDelivery','createIteration','findIterations']
export function newConnectionDraft(){
  const tools={}
  for(const name of [...MCP_OPERATIONS,...OPTIONAL_MCP_OPERATIONS]){
    const args=name==='checkAccess'?{email:'{{email}}',projectId:'{{projectId}}',workspaceId:'{{workspaceId}}',action:'{{action}}'}:name==='listProjects'?{}:name==='createTask'?{projectId:'{{projectId}}',title:'{{title}}',description:'{{description}}'}:name==='updateTask'?{projectId:'{{projectId}}',taskId:'{{taskId}}',state:'{{state}}'}:name==='addComment'?{projectId:'{{projectId}}',taskId:'{{taskId}}',body:'{{body}}'}:name==='findTasks'?{projectId:'{{projectId}}',correlationId:'{{correlationId}}'}:{projectId:'{{projectId}}',taskId:'{{taskId}}'}
    const nativeArgs=name==='syncDelivery'?{projectId:'{{projectId}}',taskId:'{{taskId}}',assigneeId:'{{assigneeId}}',dependencyTaskIds:'{{dependencyTaskIds}}',iterationId:'{{iterationId}}'}:name==='createIteration'?{projectId:'{{projectId}}',title:'{{title}}',startsAt:'{{startsAt}}',endsAt:'{{endsAt}}',correlationId:'{{correlationId}}'}:name==='findIterations'?{projectId:'{{projectId}}',correlationId:'{{correlationId}}'}:null
    tools[name]={name:'',arguments:JSON.stringify(nativeArgs??(name==='listContext'?{projectId:'{{projectId}}',workspaceId:'{{workspaceId}}',email:'{{email}}'}:args),null,2),resultPath:''}
  }
  return {id:'',name:'',endpoint:'',provider:'mcp',headers:'',bearerToken:'',hulyUrl:'',hulyWorkspace:'',hulyToken:'',allowInsecureHttp:false,tools,task:{id:'id',projectId:'projectId',title:'title',description:'description',state:'state'},iteration:{id:'id',projectId:'projectId',title:'title',startsAt:'startsAt',endsAt:'endsAt',correlationId:'correlationId'},project:{id:'id',name:'name',workspaceId:'workspaceId'},access:{allowed:'allowed',email:'email',projectId:'projectId',action:'action'},comment:{id:'id',body:'body',taskId:'taskId',projectId:'projectId'},stateMap:{}}
}

export const MODEL_PRESETS = [
  { id: 'openai', label: 'OpenAI', icon: 'O', provider: 'openai', base: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY', link: 'https://platform.openai.com/api-keys' },
  { id: 'anthropic', label: 'Claude', icon: 'C', provider: 'anthropic', base: 'https://api.anthropic.com/v1', key: 'ANTHROPIC_API_KEY', link: 'https://platform.claude.com/settings/keys' },
  { id: 'openrouter', label: 'OpenRouter', icon: '↗', provider: 'openrouter', base: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY', link: 'https://openrouter.ai/settings/keys' },
  { id: 'deepseek', label: 'DeepSeek', icon: 'D', provider: 'custom', base: 'https://api.deepseek.com/v1', key: 'DEEPSEEK_API_KEY', link: 'https://platform.deepseek.com/api_keys' },
  { id: 'custom', label: 'Custom', icon: '⌘', provider: 'custom', base: '', key: 'OPENAI_API_KEY', link: '' }
]

const ENV_KIND = {TELEGRAM_BOT_TOKEN:"telegram",TELEGRAM_WEBHOOK_SECRET:"telegram",TELEGRAM_NATIVE_ROUTES:"telegram",WHATSAPP_ACCESS_TOKEN:"whatsapp",WHATSAPP_APP_SECRET:"whatsapp",WHATSAPP_VERIFY_TOKEN:"whatsapp",WHATSAPP_BUSINESS_ACCOUNT_ID:"whatsapp",WHATSAPP_PHONE_NUMBER_ID:"whatsapp",WHATSAPP_API_VERSION:"whatsapp",WHATSAPP_NATIVE_ROUTES:"whatsapp",HERMES_BRIDGE_URL:'hermes',HERMES_EXTERNAL_BRIDGE_TOKEN:'hermes',NESTERAI_MODELS_SHARED_FROM:'models',NESTERAI_MODELS_SHARED:'models',SARAH_MODEL_PROVIDER:'models',SARAH_AUTH_MODE:'models',COORDINATOR_AUTH_MODE:'models',COORDINATOR_LLM_PROVIDER:'models',COORDINATOR_PROVIDER_API_KEY:'models',ANTHROPIC_API_KEY:'models',DEEPSEEK_API_KEY:'models', SARAH_PROVIDER: 'models', SARAH_MODEL: 'models', SARAH_BASE_URL: 'models', OPENAI_BASE_URL: 'models', OPENAI_API_KEY: 'models', OPENROUTER_API_KEY: 'models', COORDINATOR_LLM_BASE_URL: 'models', COORDINATOR_LLM_MODEL: 'models', COORDINATOR_LLM_API_KEY: 'models', HULY_URL: 'huly', HULY_WORKSPACE: 'huly', HULY_MCP_URL: 'huly', HULY_MCP_TOKEN: 'huly', HULY_TOKEN: 'huly', HULY_EMAIL: 'huly', HULY_PASSWORD: 'huly', HULY_STATE_MAP: 'huly', SLACK_BOT_TOKEN: 'slack', SLACK_TEAM_ID: 'slack', SLACK_APP_ID: 'slack', SLACK_SIGNING_SECRET: 'slack', PUBLIC_BASE_URL: 'slack', ATTENDEE_BASE_URL: 'attendee', ATTENDEE_API_KEY: 'attendee', ATTENDEE_WEBHOOK_SECRET: 'attendee', ATTENDEE_WEBHOOK_CONFIGURED: 'attendee', MEETING_INGEST_PUBLIC_URL: 'attendee' }
const TERMINAL = new Set(['succeeded', 'failed', 'interrupted'])
const VERIFIED_CALENDAR_FIELDS = new Set(['CALENDAR_ID', 'CALENDAR_ACCOUNT_EMAIL', 'CALENDAR_ACCOUNT_DEDICATED', 'CALENDAR_SCHEDULING'])
const WORKFLOW_LABELS = { awaiting_approval: 'Awaiting approval', ready: 'Ready to build', running: 'Building', in_review: 'In review', accepted: 'Accepted', released: 'Released', blocked: 'Blocked', paused: 'Paused', cancelled: 'Cancelled' }
export const DELIVERY_STATES = [...Object.keys(WORKFLOW_LABELS), 'pause_requested', 'cancel_requested']

export function createSetupState() {
  return { step: 0, maxStep: 0, savedStep:'welcome', profile: 'core', knowledgeBaseDrafts:{}, sourceImports:null,sourceDraft:null,providers:null,onboarding:{stage:'knowledge',deferred:[],finishedAt:null},hermesInspection:null,installation: {}, fields: {}, secretFlags: {}, secretDraft: {}, checks: {}, projects: [], preflight: null, operation: null, runtime:null, live:null, mcpConnections:[], discoveries:{},connectionTests:{},connectionDraft:newConnectionDraft(),dirtyFields: {}, dirtyKinds: [], busy: false, error: '', notice: null, csrfToken: '', projectDraft: { id: '', name: '', repository: '',sourceMode:'new',approvalMode:'four_gates',folder:'',connectionId:'',boardProvider:'pod',memberIds:[],communicationProvider:'portal', boardProjectId: '', workspaceId: '', channelId: '', approverIds: [], reviewerIds: [], releaseApproverIds: [], branch: '' }, ui: {page:'dashboard', preset: 'openai', separateModel: false, coordinatorPreset: 'openai', enableMeetings: false, dedicatedAccountConfirmed: false, enableScheduling: false } }
}

export function applyDraftChange(state, key, value, secret = false) {
  const next = { ...state, fields: { ...state.fields }, secretDraft: { ...state.secretDraft }, dirtyFields: { ...state.dirtyFields }, dirtyKinds: [...state.dirtyKinds] }
  if (secret) next.secretDraft[key] = value
  else { next.fields[key] = value; next.dirtyFields[key] = true }
  if(key==='COORDINATOR_PUBLIC_URL')next.dirtyKinds=[...new Set([...next.dirtyKinds,'telegram','whatsapp'])]
  if (ENV_KIND[key] && !next.dirtyKinds.includes(ENV_KIND[key])) next.dirtyKinds.push(ENV_KIND[key])
  return next
}

export function mergeServerState(state, remote) {
  const serverFields = remote?.config?.fields ?? {}
  const fields = { ...serverFields }
  for (const key of Object.keys(state.dirtyFields)) fields[key] = state.fields[key]
  const profile = remote?.config?.profile ?? remote?.installation?.profile ?? state.profile
  return { ...state,launchStage:remote?.launchStage??state.launchStage,telegramTunnel:remote?.telegramTunnel??state.telegramTunnel,onboarding:remote?.onboarding??state.onboarding,savedStep:remote?.step??state.savedStep, installation: remote?.installation ?? state.installation, configRevision: remote?.config?.revision ?? state.configRevision, fields, secretFlags: { ...(remote?.config?.secrets ?? {}) }, checks: remote?.checks ?? state.checks, projects: Array.isArray(remote?.projects) ? remote.projects : state.projects, operation: remote?.operation ?? state.operation,runtime:remote?.runtime??state.runtime, profile, calendar: remote?.calendar ?? state.calendar, ui: { ...state.ui, enableMeetings: profile === 'foundation' } }
}

export function probeConnected(probe) {
  if (!probe || typeof probe !== 'object') return false
  if (['error', 'failed', 'incomplete', 'disconnected'].includes(probe.status)) return false
  if (['connected', 'succeeded', 'pass'].includes(probe.status)) return true
  return probe.ok === true || probe.ready === true
}

export function verified(state, kind) {
  return !state.dirtyKinds.includes(kind) && probeConnected(state.checks[kind] ?? (kind === 'models' ? state.checks.model : undefined))
}

export function calendarScheduled(state) {
  const guidance = state.checks.attendee?.details ?? {}
  return Boolean(state.fields.CALENDAR_ID && state.fields.CALENDAR_ACCOUNT_EMAIL && (['true', true, '1'].includes(state.fields.CALENDAR_ACCOUNT_DEDICATED) || guidance.dedicatedAccountConfirmed === true) && ['true', true, '1'].includes(state.fields.CALENDAR_SCHEDULING))
}
export function calendarReady(state) {
  const guidance = state.checks.attendee?.details ?? {}
  const webhook = guidance.webhookConfigured === true || ['true', true, '1'].includes(state.fields.ATTENDEE_WEBHOOK_CONFIGURED) && state.secretFlags.ATTENDEE_WEBHOOK_SECRET === true
  return calendarScheduled(state) && webhook
}

export function stepComplete(state, index) {
  if (index === 0) return state.preflight?.ready === true && state.preflight?.prepared === true
  if (index === 1) return verified(state, 'models')
  if (index === 2 || index === 3) return servicesRunning(state)
  return false
}

export function firstIncompleteStep(state) {
  if(servicesRunning(state))return 3
  for (let index = 0; index < 3; index++) if (!stepComplete(state, index)) return index
  return 3
}

export function configurationStep(model){if(model.runtime?.servicesHealthy===true)return 3;if(model.savedStep==='welcome'&&!Object.keys(model.checks??{}).length&&!model.projects?.length)return 0;return firstIncompleteStep(model)}

export function canDeploy(state) {
  return [0, 1].every((index) => stepComplete(state, index)) && !state.busy
}
export function deploymentBlocker(model) {
  if (model.preflight?.ready !== true) return { step: 0, action: 'Check computer', message: 'Check your computer requirements before deploying. Start Docker if it is unavailable.' }
  if (model.preflight.prepared !== true) return { step: 0, action: 'Prepare and continue', message: 'Prepare the Pod runtime before deploying.' }
  if (!verified(model, 'models')) return { step: 1, action: 'Review models', message: model.dirtyKinds.includes('models') ? 'Your capabilities or model settings changed after verification. Verify models for the current selection before deploying.' : 'Verify your model connections before deploying.' }
  return null
}
export function servicesRunning(model){return model.live?model.live.available===true:model.runtime?.servicesHealthy===true||model.operation?.type==='deploy'&&model.operation?.status==='succeeded'&&model.operation?.result?.servicesHealthy===true}

export function gatherChoices(state, kind) {
  const collected = []
  const visit = (value) => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value.choices?.[kind])) collected.push(...value.choices[kind])
    for (const child of Object.values(value.children ?? {})) visit(child)
    if (Array.isArray(value.results)) value.results.forEach(visit)
  }
  Object.values(state.checks).forEach(visit)
  const seen = new Set()
  return collected.filter((item) => { const key = choiceId(item); if (!key || seen.has(key)) return false; seen.add(key); return true })
}

export function choiceId(item) { return typeof item === 'string' ? item : String(item?.id ?? item?.projectId ?? item?.calendarId ?? item?.identifier ?? item?.value ?? '') }
export function choiceLabel(item) { return typeof item === 'string' ? item : String(item?.label ?? item?.name ?? item?.title ?? item?.email ?? item?.identifier ?? choiceId(item)) }
export function safeUrl(value) { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : '' } catch { return '' } }
export function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character])) }

export function slackManifest(publicBaseUrl) {
  const base = safeUrl(publicBaseUrl)
  if (!base || new URL(base).protocol !== 'https:') throw new Error('Add a public HTTPS NesterAI URL before creating the Slack manifest.')
  const origin = base.replace(/\/+$/, '')
  return { display_information: { name: 'NesterAI', description: 'Coordinate product delivery with your team.', background_color: '#245e45' }, features: { bot_user: { display_name: 'NesterAI', always_online: false } }, oauth_config: { scopes: { bot: ['app_mentions:read', 'channels:history', 'channels:read', 'chat:write', 'files:read', 'files:write', 'groups:history', 'groups:read', 'im:history', 'im:read', 'im:write', 'users:read', 'users:read.email'] } }, settings: { event_subscriptions: { request_url: `${origin}/slack/events`, bot_events: ['app_mention', 'message.channels', 'message.groups', 'message.im'] }, interactivity: { is_enabled: true, request_url: `${origin}/slack/interactivity` }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false } }
}

export function configPayload(state) {
  const secrets = Object.fromEntries(Object.entries(state.secretDraft).filter(([, value]) => typeof value === 'string' && value.trim()))
  const fields = Object.fromEntries(Object.keys(state.dirtyFields).filter((key) => !VERIFIED_CALENDAR_FIELDS.has(key)).map((key) => [key, state.fields[key]]))
  return { profile: state.profile, fields, secrets }
}

export function operationProgress(operation) {
  const steps = Array.isArray(operation?.steps) ? operation.steps : []
  const complete = steps.filter((step) => ['succeeded', 'pass', 'complete', 'completed', 'skipped'].includes(step.status)).length
  return { complete, total: steps.length, percent: steps.length ? Math.round(complete / steps.length * 100) : 0 }
}

export function normalizeWorkflowMapping(value) {
  let mapping = {}
  try { mapping = typeof value === 'string' ? JSON.parse(value) : { ...(value ?? {}) } } catch {}
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return {}
  if (!mapping.pause_requested && mapping.paused) mapping.pause_requested = mapping.paused
  if (!mapping.cancel_requested && mapping.cancelled) mapping.cancel_requested = mapping.cancelled
  return mapping
}
export function suggestWorkflowMapping(statuses) {
  const values = statuses.map((item) => typeof item === 'string' ? item : item?.name ?? item?.label ?? '').filter(Boolean)
  const aliases = { awaiting_approval: ['backlog', 'proposed', 'open', 'todo', 'to do'], ready: ['ready', 'todo', 'to do', 'open', 'backlog'], running: ['in progress', 'doing', 'active'], in_review: ['in review', 'review', 'in progress', 'doing'], accepted: ['accepted', 'done', 'completed', 'closed'], released: ['released', 'done', 'completed', 'closed'], blocked: ['blocked', 'on hold', 'in progress', 'doing'], paused: ['paused', 'on hold', 'blocked', 'backlog', 'todo', 'to do'], cancelled: ['cancelled', 'canceled', 'closed', 'done'] }
  return normalizeWorkflowMapping(Object.fromEntries(Object.entries(aliases).map(([key, names]) => [key, names.map((name) => values.find((value) => value.toLowerCase().replace(/[_-]+/g, ' ') === name)).find(Boolean)]).filter(([, value]) => value)))
}
function projectStatuses(model) {
  const selectedId = model.projectDraft?.boardProjectId || model.projects[0]?.board?.projectId
  const selected = gatherChoices(model, 'projects').find((item) => choiceId(item) === selectedId)
  return [...new Set([...(Array.isArray(selected?.statuses) ? selected.statuses : []), ...gatherChoices(model, 'statuses')].map((item) => typeof item === 'string' ? item : item?.name ?? item?.label ?? '').filter(Boolean))]
}
export function workflowMappingValid(model) {
  let mapping
  try { mapping = typeof model.fields.HULY_STATE_MAP === 'string' ? JSON.parse(model.fields.HULY_STATE_MAP) : model.fields.HULY_STATE_MAP } catch { return false }
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) || DELIVERY_STATES.some((key) => typeof mapping[key] !== 'string' || !mapping[key].trim())) return false
  const statuses = projectStatuses(model)
  return !statuses.length || DELIVERY_STATES.every((key) => statuses.includes(mapping[key]))
}

const h = escapeHtml
let state = createSetupState()
let eventStream, operationPoll, calendarPoll, toastTimer, membersElement, membersController
let waitingOperation = null

function probeBadge(kind) {
  const probe = state.checks[kind] ?? (kind === 'models' ? state.checks.model : undefined)
  if (state.dirtyKinds.includes(kind)) return '<span class="badge warn"><span class="badge-dot"></span>Changes need verification</span>'
  if (probeConnected(probe)) return '<span class="badge good"><span class="badge-dot"></span>Connection verified</span>'
  if (probe?.status === 'error' || probe?.ok === false) return '<span class="badge error"><span class="badge-dot"></span>Needs attention</span>'
  return '<span class="badge"><span class="badge-dot"></span>Not connected</span>'
}
function probeMessage(kind) {
  const probe = state.checks[kind] ?? (kind === 'models' ? state.checks.model : undefined)
  if (probe?.message && state.dirtyKinds?.includes(kind)) return '<div class="status-line info">You changed these settings. Save and verify to check them.</div>'
  return probe?.message ? `<div class="status-line ${probeConnected(probe) ? 'good' : probe.status === 'error' ? 'error' : 'info'}">${h(probe.message)}</div>` : ''
}
function field(key, label, options = {}) {
  const value = options.secret ? state.secretDraft[key] ?? '' : state.fields[key] ?? options.value ?? ''
  const id = `field-${key}`, disabled = state.busy || options.readonly, saved = options.secret && state.secretFlags[key] && !options.unsaved
  const input = `<input id="${h(id)}" name="${h(key)}" ${options.secret ? 'data-secret-field' : 'data-env-field'}="${h(key)}" type="${options.secret ? 'password' : options.type ?? 'text'}" value="${h(value)}" placeholder="${h(options.placeholder ?? (saved ? 'Saved securely. Leave blank to keep it.' : ''))}" ${options.secret ? 'autocomplete="new-password"' : 'autocomplete="off"'} ${options.readonly ? 'readonly' : ''} ${disabled && !options.readonly ? 'disabled' : ''} ${options.required ? 'required' : ''} ${options.list?`list="${h(options.list)}"`:''} aria-describedby="${h(id)}-hint">`
  return `<div class="field"><label for="${h(id)}">${h(label)}${options.optional ? ' <span class="optional">Optional</span>' : ''}</label>${options.secret ? `<div class="secret-wrap">${input}<button class="secret-toggle" type="button" data-show-secret="${h(id)}" aria-label="Show ${h(label)}">Show</button></div>` : input}<small id="${h(id)}-hint">${saved ? '<span class="saved-label">Saved in private configuration. </span>' : ''}${options.hint ?? ''}</small></div>`
}
function projectField(key, label, options = {}) {
  return `<div class="field"><label for="project-${h(key)}">${h(label)}${options.optional ? ' <span class="optional">Optional</span>' : ''}</label><input id="project-${h(key)}" data-project-field="${h(key)}" value="${h(state.projectDraft[key] ?? '')}" placeholder="${h(options.placeholder ?? '')}" ${state.busy ? 'disabled' : ''} ${options.required ? 'required' : ''}><small>${h(options.hint ?? '')}</small></div>`
}
function externalLink(url, label) { const safe = safeUrl(url); return safe ? `<a class="external-link" href="${h(safe)}" target="_blank" rel="noopener noreferrer">${h(label)} ↗</a>` : '' }
function checkSymbol(status) { const good = ['pass', 'succeeded', 'connected', 'complete', 'completed'].includes(status); return `<span class="check-symbol ${good ? 'good' : status === 'fail' || status === 'failed' || status === 'error' ? 'error' : status === 'warn' ? 'warn' : ''}" aria-hidden="true">${good ? '✓' : status === 'fail' || status === 'failed' || status === 'error' ? '!' : '·'}</span>` }

function welcome() {
  const checks = state.preflight?.checks ?? []
  return `${capabilitySettings()}${renderIncludedServices(state)}<section class="card"><h2 class="card-title">Where will your Pod run?</h2><p>This setup installs on the machine running it. Use your Mac for a local trial. For a shared team installation, run setup on a Linux server such as AWS Lightsail, then open its console through an SSH tunnel.</p><p>Keep this computer awake with Docker running for a local trial. Teammates only need a browser.</p><details class="advanced"><summary>Install on a server instead</summary><ol class="setup-instructions"><li>Choose a Linux server and install Node.js 22+, Git and Docker with Compose.</li><li>From your computer, connect with <code>ssh -L 3710:127.0.0.1:3710 user@your-server</code>.</li><li>Clone the same Pod repository on that server, enter its directory and run <code>./install.sh --no-open --port 3710</code>.</li><li>Open the complete private URL printed in that terminal. This creates a separate installation; it does not move this Pod.</li></ol></details><p>Create knowledge bases and invite members after the core starts. Meetings and knowledge do not require a repository, tracker or Hermes.</p>${uses(state,'development')?'<p>Development includes Sarah and managed Hermes. Connect an existing tracker and repository from the dashboard.</p>':''}${state.profile!=='core'?`<div class="notice">Saved ${h(state.profile)} services retain their existing provider requirements.</div>`:''}<details class="advanced"><summary>Existing foundation installation · optional</summary><label><input type="radio" data-profile="core" name="installation-profile" ${state.profile==='core'?'checked':''}>Standard Pod</label><label><input type="radio" data-profile="foundation" name="installation-profile" ${state.profile==='foundation'?'checked':''}>Existing Huly foundation</label></details></section>
  <section class="card"><div class="card-header"><div><h2 class="card-title">Check this host</h2><p class="card-subtitle">Docker runs the Pod services. Node.js and Git prepare the application on this host.</p></div><span class="badge ${state.preflight?.ready ? 'good' : ''}">${state.preflight?.ready ? 'Machine ready' : 'Preflight'}</span></div>
  ${checks.length ? `<ul class="check-list">${checks.map((check) => `<li class="check-row">${checkSymbol(check.status ?? (check.ok ? 'pass' : 'fail'))}<div class="check-label"><strong>${h(check.label ?? check.name ?? check.id)}</strong><span>${h(check.message ?? '')}</span></div>${check.version ? `<span class="check-version">${h(check.version)}</span>` : ''}</li>`).join('')}</ul>` : '<div class="status-line"><span class="spinner" aria-hidden="true"></span>Checking Node.js, Git, Docker and available services…</div>'}
  <div class="machine-note"><span><strong>This Pod host</strong> · Settings and services stay on the machine running setup.</span><span>Existing setup is preserved.</span></div></section>
  ${state.projects.length ? `<div class="notice"><strong>Welcome back.</strong> We found ${state.projects.length} saved project${state.projects.length === 1 ? '' : 's'}. Your credentials and project configuration are preserved.</div>` : ''}`
}

function selectedPreset() { return MODEL_PRESETS.find((preset) => preset.id === state.ui.preset) ?? MODEL_PRESETS[0] }
function models() {return renderAssistantSettings(state,field)+renderModelCards(state,MODEL_PRESETS,field,probeBadge,probeMessage)}

function callbackUrl(base, path) { const url = safeUrl(base); return url && !new URL(url).search && !new URL(url).hash ? `${url.replace(/\/+$/, '')}${path}` : '' }
function legacyHulySettings(){
 return `<section class="card"><h2 class="card-title">Existing direct Space / Huly adapter</h2><p class="card-subtitle">Use this only for an existing foundation installation. New projects use a saved board MCP connection above.</p><div class="fields two top-gap">${field('HULY_URL','Huly server URL',{type:'url'})}${field('HULY_WORKSPACE','Huly workspace')}${field('HULY_MCP_URL','Huly MCP endpoint',{type:'url'})}${field('HULY_MCP_TOKEN','MCP endpoint key',{secret:true})}${field('HULY_TOKEN','Huly account token',{secret:true})}${field('HULY_EMAIL','Membership account email',{type:'email'})}${field('HULY_PASSWORD','Membership account password',{secret:true})}</div><div class="connection-actions"><button class="button secondary small" data-test-connection="huly">Test legacy Huly adapter</button><button class="button secondary small" data-action="save-integration-settings">Save existing integration settings</button></div>${probeMessage('huly')}</section>`
}
function slackSettings(){
 const publicUrl=state.fields.PUBLIC_BASE_URL??'',portal=state.fields.MEMBER_PORTAL_PUBLIC_URL||`http://127.0.0.1:${state.fields.MEMBER_PORTAL_PORT||'3510'}`,events=callbackUrl(publicUrl,'/slack/events'),interactivity=callbackUrl(publicUrl,'/slack/interactivity'),callback=callbackUrl(portal,'/api/member/slack/callback')
 return renderAccountGuide('slack')+`<section class="card"><div class="card-header"><div><h2 class="card-title">Slack app details</h2><p class="card-subtitle">Configure the shared app once. Project channels are selected per project; member invitations stay in Members.</p></div>${probeBadge('slack')}</div><div class="fields two">${field('PUBLIC_BASE_URL','Public Slack callback origin',{type:'url',hint:'Route /slack/events and /slack/interactivity to the Pod Slack connector.'})}${field('SLACK_APP_ID','Slack app ID')}${field('SLACK_APPROVED_CHANNEL_ID','Operator Slack channel ID',{hint:'Channel used for operator notifications. Project channels are configured separately.'})}${field('SLACK_TEAM_ID','Expected Slack workspace ID',{hint:'Pin the workspace your team intends to use.'})}${field('SLACK_BOT_TOKEN','Slack bot token',{secret:true})}${field('SLACK_SIGNING_SECRET','Slack signing secret',{secret:true})}</div>${events?`<div class="notice compact">Events: <code>${h(events)}</code><br>Interactivity: <code>${h(interactivity)}</code></div>`:''}<div class="connection-actions">${externalLink('https://api.slack.com/apps','Create or open a Slack app')}<button class="button secondary small" data-action="download-slack-manifest" ${!publicUrl?'disabled':''}>Download app manifest</button><button class="button secondary small" data-test-connection="slack">Test Slack connection</button></div>${probeMessage('slack')}<details class="advanced"><summary>Member OAuth installation</summary><p class="field-hint top-gap">Members may request app installation. Their request does not replace approval by your Slack administrator.</p><div class="fields two">${field('SLACK_CLIENT_ID','Slack OAuth client ID',{optional:true})}${field('SLACK_CLIENT_SECRET','Slack OAuth client secret',{secret:true,optional:true})}</div><label class="inline-option top-gap"><input type="checkbox" data-env-checkbox="SLACK_PKCE_ENABLED" ${state.fields.SLACK_PKCE_ENABLED==='true'?'checked':''}>Use PKCE when supported by the configured app.</label>${callback?`<p class="field-hint">OAuth callback: <code>${h(callback)}</code></p>`:'<p class="field-hint">Set the member portal address in Members to show its OAuth callback.</p>'}${state.integrationMemberStatus?.slackInstallation?.status==='staged'?'<button class="button secondary small top-gap" data-action="apply-staged-slack">Apply approved staged connection</button>':'<button class="button secondary small top-gap" data-action="refresh-slack-installation">Check staged installation</button>'}<p class="field-hint top-gap">The service verifies the staged installation and its pinned workspace before applying it.</p></details><label class="inline-option top-gap"><input type="checkbox" data-env-checkbox="SLACK_CONNECTOR_ENABLED" ${state.fields.SLACK_CONNECTOR_ENABLED==='true'?'checked':''}>Run the Slack connector for project notifications and approval actions</label><p class="field-hint top-gap">Apply from Services after saving. Core project notifications and approval actions work without the legacy answering stack. Conversational wiki Q&amp;A in Slack requires the existing foundation answering service.</p>${saveIntegrationButton()}</section>`
}
function saveIntegrationButton(){return '<div class="connection-actions"><button class="button primary" data-action="save-integration-settings">Save connection settings</button><button class="button secondary" data-nav="deploy">Apply service changes</button></div><p class="field-hint">Test this connection and apply runtime changes where needed, then use “Return to setup and continue”.</p>'}

function attendeeSettings(){
 const ingestion=callbackUrl(state.fields.MEETING_INGEST_PUBLIC_URL,'/webhooks/attendee/bot-state-change')
 const setup=renderProviderSetup('attendee',state)
 if(providerMode(state,'attendee')!=='connect')return setup
 return setup+`<section class="card"><div class="card-header"><div><h2 class="card-title">1. Connect your recorder</h2><p class="card-subtitle">Attendee joins permitted meetings and captures transcripts. Pod receives them through a signed callback. Uploading an existing transcript does not need this service.</p></div>${probeBadge('attendee')}</div><div class="fields two">${field('ATTENDEE_BASE_URL','Attendee API URL',{type:'url',hint:'The existing Attendee installation or hosted service; Pod does not infer its health from a saved URL.'})}${field('ATTENDEE_API_KEY','Attendee project API key',{secret:true})}</div><details class="advanced"><summary>Optional dashboard details</summary><div class="fields two top-gap">${field('ATTENDEE_DASHBOARD_URL','Attendee dashboard URL',{type:'url',optional:true})}${field('ATTENDEE_PROJECT_ID','Attendee project reference',{optional:true})}</div></details><div class="connection-actions"><button class="button secondary" data-test-connection="attendee">Test Attendee API</button>${externalLink(attendeeDashboard(),'Open Attendee dashboard')}</div>${probeMessage('attendee')}<h3 class="top-gap">2. Send meeting notes back to Pod</h3><p class="field-hint">Attendee must reach your Pod from its server. Set a public HTTPS callback, create a <code>bot.state_change</code> webhook in Attendee, and copy its signing secret here.</p><div class="fields two top-gap">${field('MEETING_INGEST_PUBLIC_URL','Public meeting callback origin',{type:'url'})}${field('ATTENDEE_WEBHOOK_SECRET','Attendee callback signing secret',{secret:true})}</div>${ingestion?`<div class="notice compact">Webhook event: <strong>bot.state_change</strong><br>Callback: <code>${h(ingestion)}</code></div>`:''}<label class="inline-option top-gap"><input type="checkbox" data-env-checkbox="ATTENDEE_WEBHOOK_CONFIGURED" ${state.fields.ATTENDEE_WEBHOOK_CONFIGURED==='true'?'checked':''}>I configured this signed webhook in Attendee. A real meeting must still verify delivery.</label>${saveIntegrationButton()}<div class="connection-actions"><button class="button secondary small" data-nav="meetings">Review meeting readiness</button></div></section>`
}
function googleSettings(){
 const portal=state.fields.MEMBER_PORTAL_PUBLIC_URL||`http://127.0.0.1:${state.fields.MEMBER_PORTAL_PORT||'3510'}`,meetingFocus=state.ui.guideReturn==='invitation'||state.ui.googleMeetingAccount||Boolean(state.fields.CALENDAR_ACCOUNT_EMAIL)
 const calendars=state.calendarAccounts??gatherChoices(state,'calendars'),email=state.fields.CALENDAR_ACCOUNT_EMAIL,selected=state.ui.selectedCalendarId??state.fields.CALENDAR_ID
 const recorderConfigured=Boolean(state.fields.ATTENDEE_BASE_URL&&(state.secretFlags.ATTENDEE_API_KEY||state.secretDraft.ATTENDEE_API_KEY))
 const meetingAccount=assistantHtml(state)`<h2 class="card-title">NesterAI’s meeting invitation email</h2><p class="card-subtitle">Connect a dedicated Google calendar account, such as nesterai@yourcompany.com, then invite that address to meetings. Attendee reads invitations and applies your configured attendance policy.</p>${email?`<p class="notice compact">Saved invitation email: <strong>${h(email)}</strong></p>`:''}<p class="field-hint">Operator calendar callback: <code>${h(typeof location!=='undefined'?location.origin+'/api/setup/calendar/callback':'Shown on this console’s origin at /api/setup/calendar/callback')}</code></p><div class="connection-actions"><button class="button primary" data-action="connect-google" ${recorderConfigured?'':'disabled'}>Connect NesterAI’s dedicated calendar</button><button class="button secondary" data-action="refresh-meeting-calendars" ${recorderConfigured?'':'disabled'}>Find connected calendars</button></div>${!recorderConfigured?'<p class="field-hint">First, connect and test the recorder in Integrations → Meeting recorder.</p><button class="button secondary small" data-integration="attendee">Open meeting recorder connection</button>':''}${calendars.length||selected?assistantHtml(state)`<div class="field top-gap"><label for="calendar-choice">Calendar used for NesterAI invitations</label><select id="calendar-choice" data-calendar-choice><option value="">Choose a calendar</option>${selected&&!calendars.some(row=>choiceId(row)===selected)?`<option value="${h(selected)}" selected>${h(email||selected)}</option>`:''}${calendars.map(calendar=>`<option value="${h(choiceId(calendar))}" ${selected===choiceId(calendar)?'selected':''}>${h(calendar.email||choiceLabel(calendar))}</option>`).join('')}</select></div><label class="inline-option top-gap"><input type="checkbox" data-ui-field="dedicatedAccountConfirmed" ${state.ui.dedicatedAccountConfirmed?'checked':''}>This is NesterAI’s dedicated meeting account.</label><label class="inline-option top-gap"><input type="checkbox" data-ui-field="enableScheduling" ${state.ui.enableScheduling?'checked':''}>Allow NesterAI to attend invitations on this calendar using the configured policy.</label><button class="button primary top-gap" data-action="save-meeting-calendar" ${!selected||state.ui.enableScheduling&&!state.ui.dedicatedAccountConfirmed?'disabled':''}>Save meeting email and apply settings</button>`:''}<p class="field-hint">Members choose the destination project or knowledge base for meeting notes. A real permitted invitation still needs to verify attendance and transcript delivery.</p>`
 return (meetingFocus?'':renderAccountGuide('google'))+`<section class="card"><h2 class="card-title">${meetingFocus?'Google app for NesterAI’s meeting email':'Google app details'}</h2><p class="card-subtitle">${meetingFocus?'Google requires an OAuth application to connect the dedicated meeting calendar. Enter its app details here, then connect the email account below.':'Configure the OAuth application used to connect Google accounts.'} Use your email provider to create the dedicated address if you need a new one.</p><div class="fields two top-gap">${field('GOOGLE_OAUTH_CLIENT_ID','Google OAuth client ID')}${field('GOOGLE_OAUTH_CLIENT_SECRET','Google OAuth client secret',{secret:true})}</div><p class="field-hint top-gap">Member sign-in callback: <code>${h(callbackUrl(portal,'/api/member/auth/google/callback'))}</code><br>Member calendar callback: <code>${h(callbackUrl(portal,'/api/member/calendar/callback'))}</code></p>${saveIntegrationButton()}</section>${meetingFocus?`<section class="card">${meetingAccount}</section>`:`<details class="advanced"><summary>Optional dedicated meeting calendar</summary><div class="top-gap">${meetingAccount}</div></details>`}`
}

function communicationSettings(provider){
 const teams=provider==='teams',fields=teams?[['TEAMS_TENANT_ID','Teams tenant ID'],['TEAMS_APP_ID','Teams app ID'],['TEAMS_APP_SECRET','Teams credential',true],['TEAMS_NATIVE_ROUTES','Project delivery routes · JSON']]:[['EMAIL_TENANT_ID','Email tenant ID'],['EMAIL_APP_ID','Email app ID'],['EMAIL_APP_SECRET','Email credential',true],['EMAIL_NATIVE_ROUTES','Project delivery routes · JSON'],['EMAIL_SUBSCRIPTION_ID','Graph subscription ID'],['EMAIL_SUBSCRIPTION_SECRET','Graph client-state secret',true],['EMAIL_DECISION_SECRET','Private reply-token secret',true]]
 return renderAccountGuide(provider)+assistantHtml(state)`<section class="card"><h2 class="card-title">${teams?'Microsoft Teams':'Email / Microsoft Graph'} app details</h2><p class="card-subtitle">Configure your tenant application and explicit project routes. Route inbound events to NesterAI’s <code>/webhooks/${teams?'teams':'email'}</code> endpoint. A saved application does not establish verified inbound delivery.</p><div class="fields two top-gap">${fields.slice(0,3).map(([key,label,secret])=>field(key,label,{secret,optional:true})).join('')}</div><details class="advanced"><summary>Advanced: project routes and incoming messages</summary><div class="fields two top-gap">${fields.slice(3).map(([key,label,secret])=>field(key,label,{secret,optional:true})).join('')}</div></details>${saveIntegrationButton()}</section>`
}
function sourceSettings(){return renderSourceImports(state)+`<details class="advanced"><summary>Operator file configuration</summary><p>Private source files remain supported and load on coordinator restart. File-managed imports appear alongside console-managed imports; edit those entries in their file. Automation files also need to be mounted in the coordinator.</p><div class="fields">${field('COORDINATOR_SOURCES_FILE','Initial source connector file',{optional:true})}${field('COORDINATOR_AUTOMATIONS_FILE','Automation configuration path',{optional:true})}</div>${saveIntegrationButton()}</details>`}
function gitSettings(){return `<section class="card"><h2 class="card-title">Git repositories</h2><p class="card-subtitle">Each development project connects one repository under Projects. Pod clones it into the installation’s private repositories directory and gives Sarah a separate worktree for approved assignments. Use host Git credential storage or SSH keys; do not put credentials in repository URLs.</p><div class="connection-actions"><button class="button primary" data-nav="projects">Connect a project repository</button></div></section>`}
function speechSettings(){return assistantHtml(state)`<section class="card"><h2 class="card-title">Deepgram speech</h2><p class="card-subtitle">Optional speech recognition for live NesterAI participation. Meeting uploads and text knowledge do not require this credential. Configure participation policy in Meetings after saving.</p><div class="fields top-gap">${field('DEEPGRAM_API_KEY','Deepgram speech credential',{secret:true,optional:true})}</div>${saveIntegrationButton()}</section>`}
function integrationDashboard(){return renderIntegrationCatalog(state,id=>({boards:()=>mcpPanel()+(state.mcpConnections.length?renderSourceImports(state,'board'):''),notion:()=>renderSourceImports(state,'notion'),slack:slackSettings,attendee:attendeeSettings,google:()=>googleSettings()+renderSourceImports(state,'google_doc'),telegram:()=>renderMobileSettings('telegram',state,field),whatsapp:()=>renderMobileSettings('whatsapp',state,field),teams:()=>communicationSettings('teams'),email:()=>communicationSettings('email'),sources:sourceSettings,git:()=>renderSourceImports(state,'github')+(state.ui.guideReturn==='knowledge'?`<details class="advanced"><summary>Coding repository access · configured with a project later</summary>${gitSettings()}</details>`:gitSettings()),speech:speechSettings}[id])())}

function attendeeDashboard(path = '') {
  const base = safeUrl(state.fields.ATTENDEE_DASHBOARD_URL ?? state.fields.ATTENDEE_BASE_URL)
  if (!base) return ''
  return `${base.replace(/\/+$/, '')}${state.fields.ATTENDEE_PROJECT_ID ? `/projects/${encodeURIComponent(state.fields.ATTENDEE_PROJECT_ID)}/${path}` : ''}`
}
function picker(id, label, values, selected, type = 'project') {
  return `<div class="field"><label for="${h(id)}">${h(label)}</label>${values.length ? `<select id="${h(id)}" ${type === 'project' ? 'data-project-field' : 'data-env-field'}="${h(id)}"><option value="">Choose ${h(label.toLowerCase())}</option>${values.map((item) => `<option value="${h(choiceId(item))}" ${selected === choiceId(item) ? 'selected' : ''}>${h(choiceLabel(item))}${item.identifier && item.identifier !== choiceLabel(item) ? ` · ${h(item.identifier)}` : ''}</option>`).join('')}</select>` : `<select disabled aria-label="${h(label)}"><option>${state.projectDraft.connectionId?'Load projects from this board':'Choose a board connection first'}</option></select>`}</div>`
}
function capabilitySettings(){
 const options = [
   ['meetings', 'Meetings', 'Capture meeting notes with a recorder or bring an existing transcript.'],
   ['knowledge', 'Knowledge', 'Build a shared wiki from documents and notes. Ask questions and follow the sources.'],
   ['development', 'Development team', 'Plan work with NesterAI. Sarah builds approved tasks with Hermes using your project board and working files.']
 ]
 return `<section class="card capability-panel"><h2 class="card-title">Capabilities</h2><p>Choose one or more. You can change these later.</p>
   <div class="capability-grid">${options.map(([id,label,description])=>`<label class="capability-tile">
     <input type="checkbox" data-capability="${id}" ${uses(state,id)?'checked':''}>
     <span><strong>${label}</strong><small>${description}</small></span>
   </label>`).join('')}</div>
   <p class="field-hint">Turning off a capability stops its services and keeps your stored data.</p></section>`
}
export function reviewItems(model) {
 return [{title:'Models',value:model.fields.COORDINATOR_LLM_MODEL||'Choose a provider model',detail:uses(model,'development')?'NesterAI and Sarah use private provider credentials.':'NesterAI maintains source-backed context.',ready:verified(model,'models')},{title:'Services',value:uses(model,'development')?'Pod API · member portal · Sarah / Hermes':'Pod API · member portal',detail:'Connect optional integrations after deployment.',ready:model.preflight?.ready===true}]
}
function review(){const blocker=deploymentBlocker(state);return `${capabilitySettings()}${blocker?`<div class="notice warn" role="status">${h(blocker.message)} Use “${h(blocker.action)}” below to continue.</div>`:''}<section class="card"><h2>${state.step===3?'Apply service settings':'Deploy your Pod'}</h2><div class="review-grid">${reviewItems(state).map(item=>`<div class="review-item"><h3>${h(item.title)}</h3><p>${h(item.value)}</p><p>${h(assistantText(state,item.detail))}</p></div>`).join('')}</div></section>`}
function setupKnowledge(){return `<section class="card"><h2 class="card-title">${state.live?.available?'Knowledge base is already set up':'Knowledge service needs attention'}</h2><p class="card-subtitle">${selectedCapabilities(state).includes('development')?'Pod includes the knowledge service. When you create a project, Pod creates a project knowledge base using its board name and access.':'Pod includes the knowledge service. Use a shared knowledge base for team documents and meeting notes, with its own member list. A project board and coding agent are not required.'}</p><p>Optionally create a shared knowledge base for team-wide documents and approved company guidance. It has its own members; private project content keeps its project access.</p><h3>Optional: enrich your knowledge</h3><p>Upload existing wiki exports and documentation, or connect GitHub, Jira / Huly and Notion from the Knowledge bases tab. Choose where the imported content belongs and who can read it. You can do this now or later.</p><div class="connection-actions"><button class="button secondary" data-nav="knowledge-bases" data-knowledge-target="enrich">Open Knowledge bases · optional</button></div><p class="field-hint">You do not need to name a shared knowledge base during setup.</p></section>`}
function setupCoding(){if(codingReady(state))return assistantHtml(state)`<section class="card"><h2 class="card-title">Sarah’s coding runtime is ready</h2><p class="card-subtitle">${state.fields.HERMES_BRIDGE_URL?'Your existing Hermes bridge and Sarah’s AI settings are verified.':'Hermes is running in this Pod’s Docker services and Sarah’s AI settings are verified. No separate Hermes installation on your computer is needed.'}</p><p>Next, review the included project board. After setup verification, New project prepares local files, project knowledge and Sarah’s execution board. Existing tools and Git repositories are optional. Sarah starts coding only after the required approvals.</p><button class="button secondary" data-nav="coding">Review coding-agent settings</button></section>`;return assistantHtml(state)`<section class="card"><h2 class="card-title">Set up Sarah, your coding agent</h2><p class="card-subtitle">Sarah implements approved work through Hermes. Use an existing Hermes installation or let Pod download and configure its managed runtime in Docker.</p><ol class="setup-instructions"><li>Open Coding agents and find Hermes on this host.</li><li>Review the actual runtime status there. If Hermes is running in Docker, no separate Mac installation is needed. Otherwise install it with Pod or link an existing bridge.</li><li>Verify Sarah’s AI account and apply the coding-agent settings.</li></ol><p class="field-hint">${codingReady(state)?'Sarah’s current runtime and AI settings are verified.':'The Coding agents tab shows which installation and connection checks are still needed.'} NesterAI and Sarah share the AI account by default.</p><button class="button primary" data-nav="coding">Open Coding agents · set up Sarah</button></section>`}
function setupBoards(){return `<section class="card"><h2 class="card-title">Your shared project board is included</h2><p class="card-subtitle">Create a project after verification to get a board where people and agents work on the same tasks. Start with a name; importing files, connecting Git and assigning people can be done when needed.</p><p>Jira, Huly and other external boards are optional. Connect one if your team already tracks work there.</p><button class="button secondary" data-integration="boards">Connect an external board · optional</button></section>`}
function setupMeetingAssistant(){return assistantHtml(state)`<section class="card"><h2 class="card-title">Set up NesterAI for meetings</h2><p class="card-subtitle">NesterAI organizes meeting notes and retained knowledge. The Attendee recorder is the service that joins a meeting and captures its transcript, then sends it back to NesterAI.</p><div class="assistant-flow"><span>Attendee recorder</span><span aria-hidden="true">→</span><span>NesterAI</span><span aria-hidden="true">→</span><span>Selected project knowledge</span></div><div class="setup-choices"><button class="setup-choice" data-integration="attendee" data-provider-target="local"><strong>Set up the recorder here</strong><span>Prepare Attendee in Docker on this machine.</span></button><button class="setup-choice" data-integration="attendee" data-provider-target="cloud"><strong>Set up on a server or cloud</strong><span>Generate an AWS launch script or get instructions for an agent on any cloud.</span></button><button class="setup-choice" data-integration="attendee" data-provider-target="connect"><strong>Connect an existing recorder</strong><span>Enter its API address and key, then test the connection.</span></button></div><p class="field-hint">In Integrations → Meeting recorder, configure and test the API and signed transcript callback. Return here to apply the meeting service.</p><div class="connection-actions"><button class="button primary" data-action="setup-meeting-assistant" ${recorderReady(state)?'':'disabled'}>Enable and verify NesterAI’s meeting service</button><button class="button secondary" data-nav="meetings">Open Meeting assistant settings</button></div><p class="field-hint">The recorder can be connected before your first project. Once you create a project, members choose that project for meeting notes. Meeting notes become context for NesterAI and Sarah; approvals control coding work.</p></section>`}
function setupInvitation(){const email=state.fields.CALENDAR_ACCOUNT_EMAIL;return assistantHtml(state)`<section class="card"><h2 class="card-title">Give NesterAI a meeting invitation email</h2><p class="card-subtitle">Use a dedicated calendar-backed account, such as nesterai@yourcompany.com. Your team invites this address to meetings; Attendee reads its calendar and joins according to your configured invitation policy.</p><ol class="setup-instructions"><li>Choose or create a dedicated Google Workspace or Gmail account with your email provider.</li><li>Open Integrations → Google and connect that account’s calendar. Configure the Google app credentials there if needed.</li><li>Confirm that it is the dedicated meeting account, save the invitation policy and apply the meeting settings.</li></ol>${email?`<p class="notice compact">Saved invitation email: <strong>${h(email)}</strong>${meetingEmailReady(state)?' · scheduling configured':' · finish calendar verification and scheduling'}</p>`:''}<button class="button primary" data-integration="google" data-calendar-target>Set up NesterAI’s meeting email in Integrations</button><p class="field-hint">Connect the recorder first. You can finish account setup before creating a project; a project or shared knowledge base is selected when a meeting is submitted. Project email delivery through Microsoft Graph is configured separately in Integrations.</p></section>`}
function setupOptionalIntegrations(){if(!selectedCapabilities(state).includes('development'))return `<section class="card"><h2 class="card-title">Optional tools and knowledge sources</h2><p class="card-subtitle">Connect existing documentation or configure member sign-in. You can finish these connections later.</p><div class="connection-actions"><button class="button secondary" data-nav="knowledge-bases" data-knowledge-target="enrich">Enrich knowledge</button><button class="button secondary" data-integration="notion">Notion pages</button><button class="button secondary" data-integration="git">GitHub documentation</button><button class="button secondary" data-integration="google">Google member sign-in</button></div></section>`;return assistantHtml(state)`<section class="card"><h2 class="card-title">Chat with NesterAI is ready in the member portal</h2><p class="card-subtitle">Members open <strong>Chat with NesterAI</strong> in the portal to draft work, ask for status, answer Sarah’s questions and approve plans. Nothing else is needed: it uses their member account and rechecks project access on every message. Create a project, then invite yourself as a member and approver to start chatting.</p><div class="connection-actions"><button class="button secondary" data-nav="projects">Open projects</button><button class="button secondary" data-nav="members">Invite members</button></div></section><section class="card"><h2 class="card-title">Optional: also chat from Telegram, Slack or WhatsApp</h2><p class="card-subtitle">Use Telegram for a personal chat from your phone. Use Telegram, WhatsApp Business, Slack, Teams or email for project notifications and approval replies in tools your team already uses.</p><ol class="setup-instructions"><li>Open your chosen connection in Integrations. For personal Telegram chat, connect the bot and select your private chat. No email is needed.</li><li>For project notifications and approvals, additionally configure its project destination and member identities. Save, apply and verify that project connection.</li><li>Choose the saved destination in New project. Existing projects change their destination through the reviewed project policy.</li></ol><div class="connection-actions"><button class="button secondary" data-integration="telegram">Connect Telegram</button><button class="button secondary" data-integration="whatsapp">Connect WhatsApp Business</button><button class="button secondary" data-integration="slack">Set up Slack</button><button class="button secondary" data-integration="catalog">Browse all integrations</button></div><p class="field-hint">Chat integrations and additional knowledge sources are optional. Every configuration tab includes a way to return to this setup step.</p></section>`}
function ready(){const stage=activeJourneyStage(state),steps=journeyStages(state),index=steps.findIndex(([id])=>id===stage),label=steps[index]?.[1]??'Setup saved';return `<div class="setup-core-status ${state.live?.available?'':'warn'}"><strong>${state.live?.available?'Your Pod core is running':'Start your Pod core first'}</strong><span>${index>=0?'Continue saved setup · '+h(label):'Your setup progress is saved'}</span>${state.live?.available?'':'<button class="button secondary small" data-nav="deploy">Check services</button>'}</div><p class="field-hint setup-resume-hint">Save form changes before leaving. You can close this window and run <code>./install.sh</code> again from the same folder to continue; it does not reset your installation.</p>${renderSetupJourney(state,stage=>({knowledge:setupKnowledge,coding:setupCoding,boards:setupBoards,meetings:setupMeetingAssistant,invitation:setupInvitation,integrations:setupOptionalIntegrations}[stage])())}`}
function firstUseTests(){const portal=new URL(memberPortalUrl(state));if(state.ui.firstUseProject)portal.searchParams.set('project',state.ui.firstUseProject);return renderFirstUseSetup(state,portal.href)}
function codingAgents(){return renderCodingSetup(state,field)}
function spacesPanel(){
 const view=state.ui.knowledgeView??((state.live?.projects??state.projects).length?'projects':'shared')
 const enrich=`<section class="card"><h2 class="card-title">Enrich shared and project knowledge</h2><p class="card-subtitle">Add existing wiki exports and documents, selected GitHub documentation, Notion pages or project-board context. Content is shared with the members of its selected destination.</p><div class="connection-actions"><a class="button secondary" href="${h(memberPortalUrl(state))}" target="_blank" rel="noopener noreferrer">Upload documents or wiki exports in the team portal</a><button class="button secondary" data-integration="git">Connect GitHub knowledge</button><button class="button secondary" data-integration="notion">Connect Notion pages</button><button class="button secondary" data-integration="boards">Connect Jira / Huly board knowledge</button></div><p class="field-hint">Create an optional shared knowledge base here, or create a project from New project to get its knowledge base automatically. Repository documentation is read as knowledge; the coding checkout is connected with its project. Board imports use the connected project’s current board access.</p></section>${renderSourceImports(state,undefined,{configureInIntegrations:true})}`
 return `<nav class="content-switch" aria-label="Knowledge type"><button type="button" data-knowledge-view="projects" aria-pressed="${view==='projects'}">Project knowledge</button><button type="button" data-knowledge-view="shared" aria-pressed="${view==='shared'}">Shared knowledge bases</button><button type="button" data-knowledge-view="enrich" aria-pressed="${view==='enrich'}">Enrich knowledge · optional</button></nav>${view==='enrich'?enrich:view==='shared'?renderKnowledgeBases(state):renderProjectKnowledge(state)}`
}

function argumentControls(operation,catalog){
  const tool=state.connectionDraft.tools[operation],schema=catalog.find(item=>item.name===tool.name)?.inputSchema
  let args={};try{args=JSON.parse(tool.arguments)}catch{}
  const properties=Object.entries(schema?.properties??{}),flat=properties.filter(([,value])=>['string','number','integer','boolean'].includes(value?.type))
  const controls=flat.map(([key,property])=>{
    const value=args[key],variable=typeof value==='string'&&/^\{\{(\w+)\}\}$/.exec(value)?.[1],mode=variable??(value===undefined?'omit':'literal')
    const literal=property.type==='boolean'?`<select data-mcp-argument-value="${operation}" data-mcp-argument-key="${h(key)}" data-mcp-argument-type="boolean"><option value="false" ${value===false?'selected':''}>false</option><option value="true" ${value===true?'selected':''}>true</option></select>`:`<input type="${['number','integer'].includes(property.type)?'number':'text'}" data-mcp-argument-value="${operation}" data-mcp-argument-key="${h(key)}" data-mcp-argument-type="${h(property.type)}" value="${h(value??'')}">`
    return `<div class="field"><label>${h(key)}${schema.required?.includes(key)?' · required':''}</label><select data-mcp-argument-mode="${operation}" data-mcp-argument-key="${h(key)}" data-mcp-argument-type="${h(property.type)}"><option value="omit" ${mode==='omit'?'selected':''}>Do not send</option><option value="literal" ${mode==='literal'?'selected':''}>Fixed value</option>${MCP_CONTEXT_VARIABLES.map(name=>`<option value="${name}" ${mode===name?'selected':''}>${h(name)} from delivery context</option>`).join('')}</select>${mode==='literal'?literal:''}</div>`
  }).join('')
  return `<div class="fields two top-gap">${controls}</div>${!schema?'<p class="field-hint top-gap">Choose a discovered tool to map its arguments.</p>':properties.length!==flat.length?'<p class="field-hint top-gap">Nested or structured arguments require the advanced template below.</p>':''}<details class="advanced"><summary>Advanced argument JSON template</summary><div class="field top-gap"><textarea rows="4" data-mcp-tool="${operation}" data-mcp-property="arguments" spellcheck="false">${h(tool.arguments)}</textarea><small>Exact {{variable}} values preserve their native type. Use nested JSON only when the server schema requires it.</small></div></details>`
}
function mcpPanel() {
  const draft=state.connectionDraft,discovery=state.discoveries[draft.id],catalog=discovery?.tools??[]
  const saved=state.mcpConnections.map(connection=>`<div class="check-row"><div class="check-label"><strong>${h(connection.name)}</strong><span>${h(connection.endpoint)} · ${connection.mappingConfigured?'Mapping saved':'Transport draft'}</span></div><button class="button secondary small" data-mcp-open="${h(connection.id)}">Open</button><button class="button secondary small" data-mcp-test="${h(connection.id)}">Test</button></div>`).join('')
  const input=(key,label,type='text')=>`<div class="field"><label for="mcp-${key}">${label}</label><input id="mcp-${key}" type="${type}" data-connection-field="${key}" value="${h(draft[key]??'')}" autocomplete="off"></div>`
  const pathFields=(group,keys)=>`<div class="fields two">${keys.map(key=>`<div class="field"><label>${h(group)} · ${h(key)} response path</label><input data-mcp-path="${group}.${key}" value="${h(draft[group]?.[key]??'')}" placeholder="${h(key)}"></div>`).join('')}</div>`
  const test=state.connectionTests[draft.id]
  const setup=renderProviderSetup('huly',state)
  if(providerMode(state,'huly')!=='connect')return setup
  return `${setup}<details class="card advanced"><summary>Paste a standard MCP configuration · optional</summary><section class="card"><h2 class="card-title">Import an MCP connection</h2><p class="card-subtitle">Use the common mcpServers JSON format with a url and optional private headers for Jira, Huly or another HTTP MCP server. Transport configuration is separate from board tool and access mapping.</p><div class="field top-gap"><label for="mcp-import">MCP connection JSON</label><textarea id="mcp-import" data-help-key="mcp-config" data-mcp-import rows="6" spellcheck="false" placeholder='{"mcpServers":{"jira":{"url":"https://your-server.example/mcp","headers":{"Authorization":"Bearer your-key"}}}}'>${h(state.ui.mcpImport??'')}</textarea></div><div class="field top-gap"><label for="mcp-import-name">Server name when the JSON contains multiple servers</label><input id="mcp-import-name" data-help-key="mcp-server-name" data-mcp-import-name value="${h(state.ui.mcpImportName??'')}"></div><button class="button secondary top-gap" data-action="import-mcp">Use this MCP configuration</button><p class="field-hint top-gap">Import fills the form; Save endpoint contacts the server. Pod supports HTTP / Streamable HTTP here. Local stdio commands and OAuth flows need a compatible externally configured bridge.</p></section></details><section class="card"><h2 class="card-title">1. Your connected project boards</h2><p class="card-subtitle">Connect an existing Huly, Jira or other MCP server. This does not install a board server.</p>${saved||'<div class="select-empty top-gap">No board connections yet. Add the endpoint below.</div>'}<button class="button secondary small top-gap" data-action="new-mcp">Add another connection</button></section><section class="card"><h2 class="card-title">${draft.id?'Configure '+h(draft.id):'2. Connect your board'}</h2><div class="connection-actions">${[['huly','Huly preset'],['jira','Jira MCP'],['mcp','Custom MCP']].map(([id,label])=>`<button class="button secondary small" data-mcp-preset="${id}" aria-pressed="${draft.provider===id}">${label}</button>`).join('')}</div><p class="field-hint top-gap">Presets suggest tool names only. Every server needs compatible schemas and a real email, project and action access-check tool before it can be used.</p><div class="fields two">${input('id','Connection ID')}${input('name','Connection name')}${input('endpoint','MCP connection address','url')}</div><div class="fields two top-gap">${input('bearerToken','Bearer token · write only','password')}${draft.provider==='huly'?`${input('hulyUrl','Huly server URL','url')}${input('hulyWorkspace','Huly workspace')}${input('hulyToken','Huly account token · write only','password')}`:''}</div><p class="field-hint top-gap">Saved credentials are never returned. Leave blank to preserve them. The bearer credential authenticates the MCP endpoint; a Huly account token is separate.</p><details class="advanced"><summary>Advanced private HTTP headers</summary><div class="field top-gap"><label for="mcp-headers">Private HTTP headers · write only</label><textarea id="mcp-headers" data-connection-field="headers" rows="3" autocomplete="off" spellcheck="false" placeholder='{"X-Custom-Credential":"your endpoint credential"}'>${h(draft.headers)}</textarea></div></details><label class="inline-option top-gap"><input type="checkbox" data-connection-checkbox="allowInsecureHttp" ${draft.allowInsecureHttp?'checked':''}>Allow HTTP only for a trusted internal MCP server</label><div class="connection-actions"><button class="button primary" data-action="discover-mcp">Save endpoint and discover tools</button></div></section>${discovery?`<section class="card"><h2 class="card-title">3. Advanced: verify board tools and access</h2><p class="card-subtitle">${catalog.length} tools discovered. Capability checks inspect schemas and read projects; they do not create test tasks. A generic Huly connection cannot replace a live access check with a checkbox.</p>${[...MCP_OPERATIONS,...OPTIONAL_MCP_OPERATIONS].map(name=>`<details class="advanced"><summary>${h(name)}${OPTIONAL_MCP_OPERATIONS.includes(name)?' · optional reconciliation':''}</summary><div class="fields two"><div class="field"><label>Tool</label><select data-mcp-tool="${name}" data-mcp-property="name"><option value="">Choose actual tool</option>${catalog.map(tool=>`<option value="${h(tool.name)}" ${draft.tools[name].name===tool.name?'selected':''}>${h(tool.name)}</option>`).join('')}</select></div><div class="field"><label>Result root path · optional</label><input data-mcp-tool="${name}" data-mcp-property="resultPath" value="${h(draft.tools[name].resultPath)}"></div></div>${argumentControls(name,catalog)}</details>`).join('')}<details class="advanced"><summary>Read discovered schemas</summary><pre class="schema-preview">${h(JSON.stringify(catalog,null,2))}</pre></details><details class="advanced"><summary>Response field paths</summary>${pathFields('task',['id','projectId','title','description','state','revision','url','correlationId','assigneeId','dependencyTaskIds','iterationId'])}${pathFields('iteration',['id','projectId','title','startsAt','endsAt','correlationId'])}${pathFields('project',['id','name','workspaceId','identifier'])}${pathFields('access',['allowed','email','projectId','workspaceId','action'])}${pathFields('comment',['id','body','taskId','projectId'])}</details><details class="advanced"><summary>Delivery state mapping</summary><div class="fields two">${DELIVERY_STATES.map(name=>`<div class="field"><label>${h(name)}</label><input data-mcp-state="${name}" value="${h(draft.stateMap[name]??'')}" placeholder="Exact native board status"></div>`).join('')}</div></details><div class="connection-actions"><button class="button primary" data-action="save-mcp-mapping">Save mapping</button><button class="button secondary" data-mcp-test="${h(draft.id)}">Test capabilities</button></div>${test?`<div class="notice ${test.ready?'good':'warn'}"><strong>${test.ready?'Schema and read checks passed':'Connection needs attention'}</strong>${(test.checks??[]).map(check=>`<p>${h(check.name)}: ${check.ready?'passed':h(check.because||'not ready')}</p>`).join('')}</div>`:''}</section>`:''}<details class="advanced"><summary>Existing direct Huly foundation settings</summary><p class="field-hint top-gap">This preserves the legacy adapter and dedicated account path. It does not provision Huly, and it is not required for core deployment.</p>${legacyHulySettings()}<button class="button secondary" data-action="save-integration-settings">Save existing integration settings</button></details>`
}
function teamSettings(){
  return (state.live?.projects??[]).map(project=>{if(state.live?.initialTeamSetupIds?.includes(project.id))return renderInitialProjectTeam(project);const policy=project.teamPolicy??{approvalMode:project.approvalMode??'scope',maxCostMicros:0,assignmentReserveMicros:0,autoClarify:false,standupHourUtc:9,customerActorIds:[]};return `<section class="card"><h2>Staff ${h(project.name)}</h2><p>Changes invalidate execution approvals and stop active work for a fresh review.</p><form data-team-policy="${h(project.id)}"><div class="fields two"><label>Your authorized approver identity<input name="actorId" required placeholder="member:owner@company.com"></label><label>New policy revision<input name="revision" required placeholder="${h(project.policyRevision)}-next"></label><label>Execution approvals<select name="approvalMode"><option value="four_gates" ${policy.approvalMode==='four_gates'?'selected':''}>Approve design and build · includes tasks and access</option><option value="scope" ${policy.approvalMode==='scope'?'selected':''}>Approve the task scope in one step</option></select></label><label>Project model budget · USD<input name="budget" type="number" min="0" step="0.000001" required value="${policy.maxCostMicros/1e6}"></label><label>Maximum per assignment · USD<input name="reserve" type="number" min="0" step="0.000001" required value="${policy.assignmentReserveMicros/1e6}"></label><label>Standup hour · UTC<input name="hour" type="number" min="0" max="23" required value="${policy.standupHourUtc}"></label></div><label><input name="autoClarify" type="checkbox" ${policy.autoClarify?'checked':''}>Resolve unique current source-backed clarifications automatically</label><label>Customer identities · comma separated<input name="customers" value="${h(policy.customerActorIds.join(', '))}"></label><details class="advanced"><summary>Specialists, model choices and capacity</summary><p>Each member has an id, role, Hermes profile, model, optional provider, capacity and enabled flag. Budgeted execution requires the metered model gateway.</p><textarea name="team" rows="10" required>${h(JSON.stringify(project.team??[],null,2))}</textarea></details>${renderProjectDestinationChange(state,project)}${project.board?.provider==='pod'?`<fieldset class="project-people"><legend>Pod project membership</legend>${[['memberIds','Member emails'],['approverIds','Approver emails'],['reviewerIds','Reviewer emails'],['releaseApproverIds','Release approver emails']].map(([key,label])=>`<label>${label}<input name="${key}" value="${h((project[key]??[]).map(id=>id.replace(/^member:/,'')).join(', '))}"></label>`).join('')}<p>Removing members revokes access. Policy changes stop active work and require fresh approval.</p></fieldset>`:''}${renderAutomationPolicy(project)}<button class="button primary">Save reviewed team policy</button></form></section>`}).join('')
}
const MEMBER_EMAIL_KEY='intentpod-setup-member-email'
function savedMemberEmail(){try{return localStorage.getItem(MEMBER_EMAIL_KEY)??''}catch{return ''}}
const validMemberEmail=value=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
/** Opens a project's chat signed in as the operator's own member account, using a one-hour invitation for that project. */
function renderProjectChatLauncher(project,chatUrl,boardUrl){
 const email=savedMemberEmail(),asking=state.ui.projectChatFor===project.id,approver=project.approverIds?.length===1?String(project.approverIds[0]).replace(/^member:/,''):''
 const pending=state.ui.projectChatLink?.projectId===project.id?state.ui.projectChatLink.href:''
 const form=asking?`<form class="project-chat-form" data-project-chat-form="${h(project.id)}"><label for="project-chat-email-${h(project.id)}">Your member email</label><div class="inline-fields"><input id="project-chat-email-${h(project.id)}" name="email" type="email" required autocomplete="email" value="${h(email||approver)}" placeholder="you@company.com"><button class="button primary small">Open chat</button><button class="button secondary small" type="button" data-project-chat-cancel>Cancel</button></div></form>`:''
 return `<div class="connection-actions"><button class="button primary small" type="button" data-project-chat="${h(project.id)}">Open project chat</button><a class="button secondary small" href="${h(boardUrl)}" target="_blank" rel="noopener noreferrer">Open board</a>${pending?`<a class="button secondary small" href="${h(pending)}" target="_blank" rel="noopener noreferrer">Continue to chat</a>`:''}</div>${form}
      <p class="field-hint">${email?`Opens chat signed in as <strong>${h(email)}</strong> · <button class="link-button" type="button" data-project-chat-change="${h(project.id)}">use another email</button>.`:'Opens chat signed in as your member account. Setup creates a one-hour sign-in for it.'} The email must be a member of this project${project.approverIds?.length?'':', and an approver to approve work from chat'}: <button class="link-button" type="button" data-nav="members">manage members</button>. Already signed in to the portal? <a href="${h(chatUrl)}" target="_blank" rel="noopener noreferrer">Open chat directly</a>.</p>`
}
/** Turns a portal invitation link into one that opens the given project's chat after sign-in. */
export function projectChatLink(inviteUrl,projectId){
 let link;try{link=new URL(inviteUrl)}catch{}
 const token=link&&new URLSearchParams(link.hash.slice(1)).get('invite')
 if(!link||!['http:','https:'].includes(link.protocol)||link.username||link.password||!/^[A-Za-z0-9_-]{43}$/.test(token??''))throw new Error('The member portal did not return a sign-in link.')
 link.searchParams.set('project',projectId);link.hash=new URLSearchParams({invite:token,next:'chat'}).toString()
 return link
}
async function openProjectChat(projectId,email,win){
 email=String(email??'').trim().toLowerCase()
 if(!validMemberEmail(email))throw new Error('Enter the email of your member account.')
 const result=await api('/members/invitations',{method:'POST',body:{email,projectIds:[projectId],expiresInHours:1}})
 const link=projectChatLink(result.inviteUrl,projectId)
 try{localStorage.setItem(MEMBER_EMAIL_KEY,email)}catch{}
 state.ui.projectChatFor=undefined
 if(win&&!win.closed){win.location.href=link.href;state.ui.projectChatLink=undefined;toast('Project chat opened in a new tab.')}
 else{state.ui.projectChatLink={projectId,href:link.href};toast('Your browser blocked the new tab. Use Continue to chat within the hour.')}
}
function newProject(){const next=projectSetupAction(state);return next.ready?projectDashboard({create:true}):`<section class="card"><h2 class="card-title">Finish the required project setup</h2><p class="card-subtitle">${h(next.because)}</p><div class="connection-actions"><button class="button primary" ${next.attributes}>${h(next.label)}</button><button class="button secondary" data-guide-stage="verify">Verify setup</button></div></section>`}
/** Settings open over the project list so a card keeps its size and grid position. */
function renderProjectSettings(project){
 if(!project)return ''
 const setup=state.serviceStatus?.projectSetups?.[project.id]
 return `<div class="modal-backdrop" data-project-settings-backdrop><section class="modal project-settings-panel" role="dialog" aria-modal="true" aria-labelledby="project-settings-title" tabindex="-1">
      <div class="project-settings-head"><div><p class="prior-label">Project settings</p><h2 id="project-settings-title">${h(project.name||project.id)}</h2></div><button class="button secondary small" type="button" data-project-settings-close aria-label="Close project settings">Close</button></div>
        <dl class="project-resources"><div><dt>Board</dt><dd>${h(project.board?.provider)} · ${h(project.board?.projectId)}</dd></div>${renderProjectFiles(project)}<div><dt>Before Sarah starts</dt><dd>${(project.teamPolicy?.approvalMode??project.approvalMode)==='four_gates'?'Approve the design once to start the build, including its tasks and access.':'Approve the task scope in one step.'}${project.approverIds?.length?'':' Add an approver in Team and approval settings when you are ready to start work.'}</dd></div><div><dt>Updates</dt><dd>${h(projectUpdatesLabel(state,project.communication))}</dd></div><div><dt>Knowledge base</dt><dd>Included with this project. Uses its name and current board membership.</dd></div><div><dt>Sarah / Hermes</dt><dd>${setup?.hermes?`Board ${h(setup.hermes.board)} · profile ${h(setup.hermes.profile)}`:'Finish setup to prepare the execution board.'}</dd></div></dl>${renderProjectTelegramGuide(state,project)}${renderProjectRemote(project,state.ui.projectRemotes?.[project.id])}
        <div class="connection-actions">${state.live?.initialTeamSetupIds?.includes(project.id)?`<button class="button secondary small" data-project-team="${h(project.id)}">Members and optional roles</button>`:''}<button class="button secondary small" data-project-initialize="${h(project.id)}">${setup?.status==='ready'?'Verify setup':'Finish setup'}</button><button class="button secondary small" data-nav="members">Invite members</button></div>
    </section></div>`
}
function projectDashboard({create=state.ui.projectAction==='create'}={}){
 const draft=state.projectDraft,choices=selectedBoardProjects(state),records=state.live?.projects??state.projects,development=uses(state,'development'),creating=create,next=projectSetupAction(state)
 const unavailable=!development?'<div class="notice warn">Development is disabled. Enable it in Services to connect a project.<div class="connection-actions"><button class="button secondary" data-nav="deploy">Open Services</button></div></div>':''
 if(!creating){
  const cards=records.map(project=>{
    const setup=state.serviceStatus?.projectSetups?.[project.id]
    const ready=setup?.status==='ready'
    const boardUrl=`${memberPortalUrl(state)}?project=${encodeURIComponent(project.id)}#board`,chatUrl=`${memberPortalUrl(state)}?project=${encodeURIComponent(project.id)}#chat`
    return `<article class="card project-record">
      <div class="project-card-meta">
        <svg class="project-folder" aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3 7V5a1 1 0 0 1 1-1h6l2.5 3H20a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z"/><path d="M3 9h18"/></svg>
        <span class="badge ${ready?'good':''}">${ready?'Ready':'Finish setup'}</span>
      </div>
      <h3 title="${h(project.name||project.id)}"><a class="project-name" href="${h(boardUrl)}">${h(project.name||project.id)}<span class="visually-hidden"> · Open project board</span></a></h3>
      ${renderProjectChatLauncher(project,chatUrl,boardUrl)}
      <div class="project-card-footer"><button class="link-button project-settings-toggle" type="button" data-project-settings="${h(project.id)}" aria-haspopup="dialog">Project settings</button></div>
    </article>`
  }).join('')
  return `${unavailable}<section class="project-directory" aria-labelledby="projects-title">
    <div class="project-directory-heading"><h2 class="section-heading" id="projects-title">Your projects <span>(${records.length})</span></h2>
      <button class="button primary" ${next.attributes}>${h(next.label)}</button></div>
    ${records.length?`<div class="project-grid">${cards}</div>${renderProjectSettings(records.find(project=>project.id===state.ui.openProject))}`:'<p class="card">No projects connected yet. Adding a project requires no redeployment.</p>'}
    </section>${records.length?`<details class="advanced" id="project-team-settings"><summary>Team and approval settings · optional</summary>${teamSettings()}</details>`:''}`
 }

 const options=state.mcpConnections.map(connection=>`<option value="${h(connection.id)}" ${connection.id===draft.connectionId?'selected':''}>${h(connection.name)}</option>`).join('')
 return assistantHtml(state)`${unavailable}<section class="card"><div class="card-header"><div><h2 class="card-title">New project</h2><p class="card-subtitle">Choose the included Pod board, or link a project your team already tracks on another board.</p></div><button class="button ghost" data-project-list>Back to projects</button></div><div class="field"><label for="project-board-mode">Project board</label><select id="project-board-mode" data-project-field="boardProvider"><option value="pod" ${draft.boardProvider==='pod'?'selected':''}>Included Pod board</option><option value="mcp" ${draft.boardProvider!=='pod'?'selected':''}>Connect an existing board through MCP</option></select></div>${draft.boardProvider==='pod'?`<div class="fields two top-gap">${projectField('name','Project name',{required:true,placeholder:'My website'})}<div class="field"><label>Additional member emails · optional<input data-manual-people="memberIds" value="${h((draft.memberIds??[]).join(', '))}" placeholder="teammate@company.com"></label></div></div><p class="field-hint">You can add members now or later. Any approvers and reviewers you enter are also members. Create their invitation from Members when you are ready.</p>`:`<div class="fields two"><div class="field"><label for="project-connection">Connected board</label><select id="project-connection" data-project-field="connectionId"><option value="">Choose a board connection</option>${options}</select></div>${picker('boardProjectId','Project on this board',choices,draft.boardProjectId)}</div><div class="connection-actions"><button class="button secondary small" data-action="discover-projects" ${!draft.connectionId?'disabled':''}>Load projects from board</button><button class="button ghost small" data-integration="boards">Add a board connection</button></div>` }${renderProjectSource(state)}${renderProjectCommunication(state)}<div class="field"><label for="project-approval-mode">Before Sarah starts coding</label><select id="project-approval-mode" data-project-field="approvalMode"><option value="four_gates" ${draft.approvalMode!=='scope'?'selected':''}>Approve design and build · includes tasks and access</option><option value="scope" ${draft.approvalMode==='scope'?'selected':''}>Approve the task scope in one step</option></select><small>Both options require an independent review before the work is accepted.</small></div><fieldset class="project-people"><legend>Approval and review roles · optional</legend><p class="field-hint">Leave these blank to create your project now. You can assign people later in Projects → Team and approval settings. Work that requires approval or independent acceptance waits until those roles are configured.</p><div class="fields two"><div class="field"><label for="project-approvers">Approver emails · optional</label><input id="project-approvers" data-manual-people="approverIds" value="${h(draft.approverIds.join(', '))}" placeholder="owner@company.com"></div><div class="field"><label for="project-reviewers">Independent reviewer emails · optional</label><input id="project-reviewers" data-manual-people="reviewerIds" value="${h(draft.reviewerIds.join(', '))}" placeholder="reviewer@company.com"></div></div></fieldset><details class="advanced"><summary>Advanced settings</summary><div class="fields two top-gap">${projectField('branch','Base branch',{optional:true})}${projectField('workspaceId','Board workspace reference',{hint:'Filled from the selected board project when available.'})}${projectField('id','Pod reference',{optional:true,hint:'Generated automatically. You do not need to name the project again.'})}${projectField('policyRevision','Policy revision',{optional:true})}</div><div class="field top-gap"><label for="project-release">Release approver emails · optional</label><input id="project-release" data-manual-people="releaseApproverIds" value="${h(draft.releaseApproverIds.join(', '))}" placeholder="Defaults to approvers"></div></details><p class="field-hint top-gap">Pod will add this project’s knowledge base, NesterAI context and Hermes board automatically. No assignment starts during setup.</p><div class="connection-actions"><button class="button primary" data-action="start-project" ${!development?'disabled':''}>Create project</button></div></section>`
}

function captureSettings(){const checks=meetingReadiness(state),canEnable=uses(state,'meetings')&&checks[1].ready&&checks[2].ready;return assistantHtml(state)`${renderMeetingStatus(state)}<section class="card"><h2 class="card-title">Meeting-link attendance</h2><p class="card-subtitle">Enable this only after Attendee and the signed callback are configured in Integrations. Apply saved changes from Services. Members choose a project or knowledge base when submitting a meeting; its access rules also apply to the resulting notes.</p>${!uses(state,'meetings')?'<div class="notice">Meetings is disabled for this Pod. Enable it in Services to use capture.</div>':''}<label class="inline-option top-gap"><input type="checkbox" data-env-checkbox="MEMBER_MEETING_CAPTURE_ENABLED" ${!canEnable&&state.fields.MEMBER_MEETING_CAPTURE_ENABLED!=='true'?'disabled':''} ${state.fields.MEMBER_MEETING_CAPTURE_ENABLED==='true'?'checked':''}>Enable meeting-link attendance</label>${!canEnable?'<p class="field-hint">Choose a destination, enable Meetings in Services and verify the recorder plus its callback before turning attendance on.</p>':''}<div class="connection-actions"><button class="button primary" data-action="save-meeting-settings">Save meeting policy</button><button class="button secondary" data-nav="deploy">Apply from Services</button></div></section><details class="card advanced"><summary>Advanced: live NesterAI participation</summary><p class="field-hint top-gap">Capture records the meeting; live participation additionally streams verified audio and NesterAI responses. Configure this only after capture works.</p><label class="inline-option"><input type="checkbox" data-env-checkbox="LIVE_MEETING_ENABLED" ${state.fields.LIVE_MEETING_ENABLED==='true'?'checked':''}>Enable live participation service</label><div class="fields two top-gap">${field('LIVE_MEETING_BINDINGS','Meeting bindings and verified identities · JSON',{optional:true})}${field('LIVE_MEETING_OUTPUT','Response output: chat or speech',{optional:true})}${field('LIVE_MEETING_STREAM_SECRET','Signed audio-binding secret',{secret:true,optional:true})}${field('LIVE_MEETING_CONTROL_TOKEN','Meeting control credential',{secret:true,optional:true})}</div><p class="field-hint top-gap">Configure the Deepgram credential in Integrations. Speech interruption confirmation requires the separately licensed Attendee extension.</p><button class="button secondary top-gap" data-action="save-meeting-settings">Save participation settings</button></details>`}
function memberOAuthSettings(){return `<section id="member-panel-slot" aria-label="Member invitations"></section><details class="card advanced"><summary>Advanced: team portal address and sign-in</summary><p class="field-hint top-gap">For teammates on other computers, use a reachable HTTPS address. Local testing can use this host’s member portal.</p><div class="fields top-gap">${field('MEMBER_PORTAL_PUBLIC_URL','Member portal address',{type:'url',hint:'The address your teammates use to open Pod. Set up HTTPS before inviting a remote team.'})}</div><div class="connection-actions"><button class="button secondary" data-action="save-member-settings">Save portal address</button><button class="button secondary" data-integration="google">Configure sign-in providers</button></div><p class="field-hint top-gap">Apply address changes from Services after saving.</p></details>`}
function executionSettings(){return `<details class="card advanced"><summary>Advanced: execution and model limits</summary><p class="field-hint top-gap">Hermes runs Sarah’s approved assignments. Private workers additionally require the supervisor and metered API-backed models. Choose worker isolation in each project’s policy.</p><label class="inline-option"><input type="checkbox" data-env-checkbox="NESTERAI_ISOLATION_ENABLED" ${state.fields.NESTERAI_ISOLATION_ENABLED==='true'?'checked':''}>Run the private worker supervisor</label><label class="inline-option top-gap"><input type="checkbox" data-env-checkbox="NESTERAI_MODEL_PROXY_ENFORCED" ${state.fields.NESTERAI_MODEL_PROXY_ENFORCED==='true'?'checked':''}>Require the credential-isolated model gateway</label><div class="fields top-gap">${field('HERMES_BRIDGE_URL','Existing Hermes bridge URL',{type:'url',optional:true,hint:'Leave empty for Pod-managed Hermes. An existing bridge must support the authenticated Pod bridge API.'})}${field('NESTERAI_MODEL_PROXY_PROVIDERS','Provider models and upper-bound rates · JSON',{optional:true})}${field('NESTERAI_SYSTEMS_CONFIG_FILE','Private approved systems configuration path',{optional:true})}</div><p class="field-hint top-gap">Changing these installation settings requires applying the deployment below.</p></details>`}
function servicesDashboard(){return renderAssistantSettings(state,field)+renderServiceInventory(state)+review()+(uses(state,'development')?executionSettings():'')}

function operationPanel() {
  const operation = state.operation
  if (!operation || !state.busy && operation.status === 'succeeded') return ''
  const steps = Array.isArray(operation.steps) ? operation.steps : []
  const progress = operationProgress(operation).percent
  return `<section class="card operation" aria-label="Operation progress" aria-live="polite"><div class="card-header"><div><h2 class="card-title">${h(operation.message || operation.type || 'Setup operation')}</h2><p class="card-subtitle">${h(operation.stage ?? '')}</p></div><span class="badge ${operation.status === 'succeeded' ? 'good' : operation.status === 'failed' || operation.status === 'interrupted' ? 'error' : 'running'}">${h(operation.status)}</span></div>${steps.length ? `<progress class="progress-native" max="100" value="${progress}" aria-label="Completed operation steps">${progress}%</progress>${steps.map((step) => `<div class="operation-step">${step.status === 'running' ? '<span class="spinner" aria-hidden="true"></span>' : checkSymbol(step.status)}<div><strong>${h(step.label ?? step.id)}</strong>${step.message ? `<p>${h(step.message)}</p>` : ''}</div></div>`).join('')}` : '<div class="status-line"><span class="spinner" aria-hidden="true"></span>Waiting for the next verified setup update…</div>'}${operation.status === 'failed' || operation.status === 'interrupted' ? '<div class="notice error compact">The operation did not finish. Review the step above, correct its configuration, then retry. Saved credentials and project state are preserved.</div>' : ''}</section>`
}

function footer() {
  if(state.step===3)return '<footer class="wizard-footer"><span class="footer-note">'+(state.ui.workspaceMode?'Board, knowledge and agent work use your member portal sign-in.':'Private service configuration. Saved credentials remain write only.')+'</span><button class="button secondary" data-action="refresh-dashboard">Refresh live status</button></footer>'
  const labels=['Prepare and continue','Verify models and continue','Deploy core services']
  const label=state.step===2?deploymentBlocker(state)?.action??labels[state.step]:labels[state.step]
  return `<footer class="wizard-footer"><div>${state.step>0?'<button class="button ghost" data-action="back">← Back</button>':'<span class="footer-note">Credentials stay on this machine.</span>'}</div><button class="button primary" id="primary-action" data-action="primary" ${state.busy?'disabled':''}>${state.busy?'Working…':label}</button></footer>`
}

export function workspaceNavigation(model){
  if(model.step!==3)return ''
  if(!model.ui.workspaceMode)return model.launchStage==='workspace'?'<li><button class="step-button" data-workspace-mode="workspace"><span class="step-text">Back to workspace</span></button></li>':''
  const portal=memberPortalUrl(model),development=selectedCapabilities(model).includes('development')
  return (development?[['board','Board'],['knowledge','Knowledge'],['agents','Agents']]:[['knowledge','Knowledge']]).map(([anchor,label])=>'<li><a class="step-button" href="'+h(portal)+'#'+anchor+'" target="_blank" rel="noopener noreferrer"><span class="step-text">'+label+'</span></a></li>').join('')+'<li><button class="step-button" data-workspace-mode="settings"><span class="step-text">Settings<span class="step-caption">Services, integrations and setup</span></span></button></li>'
}
function render() {
  if (typeof document === 'undefined') return
  const step = STEPS[state.step]??STEPS[3]
  document.getElementById('step-list').innerHTML = (state.step===3?dashboardNav(state).map(([id,label])=>`<li><button class="step-button" data-nav="${id}" ${state.ui.page===id?'aria-current="page"':''}><span class="step-text">${label}<span class="step-caption">${h(assistantText(state,NAV_CAPTIONS[id]))}</span></span></button></li>`):STEPS.slice(0,3).map((item,index)=>`<li><button class="step-button" data-step="${index}" ${state.busy||index>Math.max(state.maxStep,firstIncompleteStep(state))?'disabled':''} ${index===state.step?'aria-current="step"':''}><span class="step-num">${index+1}</span><span class="step-text">${item.title}<span class="step-caption">${item.caption}</span></span></button></li>`)).join('') + workspaceNavigation(state)
  if (membersElement?.isConnected) membersElement.remove()
  document.getElementById('wizard').innerHTML = renderSetupHtml(state)
  const assistantLabel=document.querySelector('[data-assistant-name]'),assistantAvatar=document.querySelector('[data-assistant-avatar]')
  if(assistantLabel)assistantLabel.textContent=assistantName(state)
  if(assistantAvatar)assistantAvatar.textContent=Array.from(assistantName(state))[0].toLocaleUpperCase()
  enhanceFieldHelp(document.getElementById('wizard'))
  const memberSlot = document.getElementById('member-panel-slot')
  if (memberSlot) {
    if (!membersElement) { membersElement = document.createElement('section'); membersElement.className = 'card'; membersController = initMembersPanel({ container: membersElement, projects: [...state.projects,...(state.live?.spaces??[])], api }) }
    memberSlot.append(membersElement)
  }
  const context=document.querySelector('.brand-context'),heading=document.querySelector('.sidebar-heading');if(context)context.textContent=state.step<3?'Installation':state.ui.workspaceMode?'Workspace':'Settings';if(heading)heading.textContent=state.ui.workspaceMode?'YOUR WORKSPACE':'SETTINGS & CONFIGURATION'
  document.title = `${state.step===3?(DASHBOARD_NAV.find(([id])=>id===state.ui.page)?.[1]??'Dashboard'):step.title} · IntentPod`
}

/** The browser and contract tests render the same actual state, with no fabricated connection results. */
export function renderSetupHtml(model) {
  const previous=state;state=model
  try {
    const step=STEPS[state.step]??STEPS[3]
    const page=state.step===3?(state.ui.page==='spaces'?'knowledge-bases':state.ui.page):step.id
    const renderers={welcome,models,deploy:servicesDashboard,dashboard:ready,integrations:integrationDashboard,projects:projectDashboard,'first-use':firstUseTests,'new-project':newProject,'knowledge-bases':spacesPanel,spaces:spacesPanel,members:memberOAuthSettings,meetings:captureSettings,coding:codingAgents}
    const title=state.step===3?(DASHBOARD_NAV.find(([id])=>id===page)?.[1]??'Dashboard'):step.heading
    const save=state.step===3&&page==='models'?'<button class="button primary" data-action="verify-model-settings">Save and verify models</button>':state.step===3&&page==='deploy'?'<button class="button primary" data-action="redeploy">Apply service changes</button>':''
    const intro=assistantText(state,state.step===3?(PAGE_INTROS[page]??PAGE_INTROS.dashboard):step.intro)
    const header=`<header class="pod-masthead">
      ${state.step<3?`<div class="eyebrow">Step ${state.step+1} of 3</div>`:''}
      <div class="page-title"><h1 class="page-heading" id="step-heading" tabindex="-1">${h(title)}</h1>${infoHelp(title,assistantText(state,PAGE_HELP[page]??PAGE_HELP.dashboard))}</div>
      <p class="page-intro">${h(intro)}</p></header>`
    return `${state.ui.page!=='dashboard'?renderGuideContext(state):''}${state.error?`<div class="notice error" role="alert"><strong>Error:</strong> ${h(state.error)}</div>`:''}${state.notice?`<div class="notice ${state.notice.tone==='warn'?'warn':'info'}" role="status"><strong>${state.notice.tone==='warn'?'Attention':'Information'}:</strong> ${h(state.notice.message)}</div>`:''}${header}<div class="wizard-body"><fieldset class="wizard-fields" ${state.busy?'disabled':''}>${(renderers[page]??ready)()}${save}</fieldset>${operationPanel()}</div>${footer()}`
  }finally{state=previous}
}

async function api(path, options = {}) {
  const headers = { ...options.headers }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.method && options.method !== 'GET' && state.csrfToken) headers['x-csrf-token'] = state.csrfToken
  const response = await fetch(`/api/setup${path}`, { credentials: 'same-origin', ...options, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) })
  let result
  try { result = await response.json() } catch { throw new Error('The local setup service returned an incomplete response. Check that it is still running, then retry.') }
  if (!response.ok) throw new Error(result.message ?? result.because ?? result.error ?? `The setup service could not complete this step (${response.status}).`)
  return result
}

function focusPageHeading(){const heading=document.getElementById('step-heading');heading?.focus({preventScroll:true});window.scrollTo({top:0,behavior:'instant'})}
async function refreshState() { state = mergeServerState(state, await api('/state')); return state }
async function refreshTelegramOptions(){if(!state.secretFlags?.TELEGRAM_BOT_TOKEN)return;try{state.ui.telegramOptions=await api('/communications/telegram/options')}catch{state.ui.telegramOptions=undefined}}
async function refreshProviders(){try{state.providers=await api('/providers')}catch{state.providers=null}return state.providers}
async function refreshServices(){state.serviceStatus=await api('/services');return state.serviceStatus}
async function refreshSourceImports(){try{state.sourceImports=await api('/source-imports')}catch(error){state.sourceImports={imports:state.sourceImports?.imports??[],error:error.message}}return state.sourceImports}
async function refreshRuntime(){const live=await api('/runtime');state.live=live;state.mcpConnections=live.connections??state.mcpConnections;if(live.available)await refreshSourceImports();return live}
async function refreshPreflight() { state.preflight = await api('/preflight'); return state.preflight }
async function saveConfiguration() { await api('/config', { method: 'POST', body: configPayload(state) }); state.secretDraft={};state.dirtyFields = Object.fromEntries(Object.entries(state.dirtyFields).filter(([key]) => VERIFIED_CALENDAR_FIELDS.has(key))); await refreshState() }
function clearOperationWatch() { eventStream?.close(); eventStream = undefined; clearInterval(operationPoll); operationPoll = undefined }
function observeOperation(operation, resolve, reject) {
  clearOperationWatch()
  waitingOperation = { id: operation.id, resolve, reject }
  const update = (next) => {
    if (!next || next.id !== waitingOperation?.id) return
    state.operation = next; render()
    if (TERMINAL.has(next.status)) {
      const waiter = waitingOperation; waitingOperation = null; clearOperationWatch()
      if (next.status === 'succeeded') waiter.resolve(next)
      else waiter.reject(new Error(next.message || 'The setup operation did not finish. Inspect the failed step and retry.'))
    }
  }
  try { eventStream = new EventSource('/api/setup/deploy/events'); eventStream.addEventListener('progress', (event) => { try { const value = JSON.parse(event.data); update(value.operation ?? value) } catch {} }) } catch {}
  let polling = false
  operationPoll = setInterval(async () => { if (polling || !waitingOperation) return; polling = true; try { const value = await api('/deploy/status'); update(value.operation ?? value) } catch (error) { state.error = error.message; render() } finally { polling = false } }, 1000)
  update(operation)
}
async function runOperation(path, body = {}) {
  const result = await api(path, { method: 'POST', body })
  if (!result.operation) { await refreshState(); return result }
  state.operation = result.operation; render()
  return new Promise((resolve, reject) => observeOperation(result.operation, resolve, reject))
}
async function verifyConnection(kind) {
  await saveConfiguration()
  await runOperation('/connections/test', { kind })
  state.dirtyKinds = state.dirtyKinds.filter((item) => item !== kind)
  await refreshState()
  if (!verified(state, kind)) throw new Error(state.checks[kind]?.message ?? `The ${kind === 'models' ? 'model' : kind} connection still needs configuration. Review its fields and retry.`)
}

function setField(key, value, secret = false) { state = applyDraftChange(state, key, value, secret) }
export function withModelDefaults(model) {
 let next=model
 const set=(key,value,secret=false)=>{next=applyDraftChange(next,key,value,secret)}
 const coordinator=MODEL_PRESETS.find(item=>item.id===model.ui.coordinatorPreset)??MODEL_PRESETS[0]
 const coordinatorMode=model.fields.COORDINATOR_AUTH_MODE??'api_key'
 const coordinatorBase=coordinator.id==='custom'?(model.fields.COORDINATOR_LLM_BASE_URL??''):coordinator.base
 set('NESTERAI_MODELS_SHARED',String(uses(model,'development')&&!model.ui.separateModel));set('NESTERAI_MODELS_SHARED_FROM','nesterai')
 set('COORDINATOR_LLM_PROVIDER',coordinator.id);set('COORDINATOR_AUTH_MODE',coordinatorMode)
 set('COORDINATOR_LLM_BASE_URL',coordinatorMode==='chatgpt_subscription'?'http://model-gateway:3420/nesterai/v1':coordinatorBase)
 if(!uses(model,'development'))return next
 const sarah=model.ui.separateModel?(MODEL_PRESETS.find(item=>item.id===model.ui.preset)??MODEL_PRESETS[0]):coordinator
 const sarahMode=model.ui.separateModel?(model.fields.SARAH_AUTH_MODE??'api_key'):coordinatorMode
 const base=model.ui.separateModel?(sarah.id==='custom'?(model.fields.SARAH_BASE_URL??''):sarah.base):coordinatorBase
 set('SARAH_MODEL_PROVIDER',sarah.id);set('SARAH_AUTH_MODE',sarahMode);set('SARAH_PROVIDER',sarahMode==='chatgpt_subscription'?'custom':sarah.provider)
 set('SARAH_BASE_URL',sarahMode==='chatgpt_subscription'?'http://model-gateway:3420/sarah/v1':base)
 if(sarahMode!=='chatgpt_subscription')set('OPENAI_BASE_URL',base)
 if(!model.ui.separateModel){set('SARAH_MODEL',model.fields.COORDINATOR_LLM_MODEL??'');if(model.secretDraft.COORDINATOR_PROVIDER_API_KEY)set(sarah.key,model.secretDraft.COORDINATOR_PROVIDER_API_KEY,true)}
 if(model.profile==='foundation'&&coordinator.id!=='anthropic'&&coordinatorMode==='api_key'){if(coordinatorBase&&!model.fields.MEETING_LLM_BASE_URL)set('MEETING_LLM_BASE_URL',coordinatorBase);if(!model.fields.MEETING_LLM_MODEL)set('MEETING_LLM_MODEL',next.fields.COORDINATOR_LLM_MODEL??'');const key=next.secretDraft.COORDINATOR_PROVIDER_API_KEY;if(key&&!model.secretFlags.MEETING_LLM_API_KEY)set('MEETING_LLM_API_KEY',key,true)}
 return next
}
export function shareNesterAIConfiguration(model){return withModelDefaults({...model,ui:{...model.ui,separateModel:false,preset:model.ui.coordinatorPreset}})}
export function separateSarahConfiguration(model){const shared=withModelDefaults(model);return applyDraftChange({...shared,ui:{...shared.ui,separateModel:true,preset:model.ui.coordinatorPreset}},'NESTERAI_MODELS_SHARED','false')}

export function portalActors(values) {
  return values.map((value) => {
    const email = value.trim().replace(/^member:/i, '').toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Workspace approvers and reviewers must use email identities, such as member:you@company.com.')
    return `member:${email}`
  })
}
/** Runs the browser's actual step action against a setup API boundary. */
export async function advanceWizard(model,{request,operation,onState=()=>{}}) {
  let current=model
  const update=next=>{current=next;onState(current)}
  const refresh=async()=>update(mergeServerState(current,await request('/state')))
  const save=async(step)=>{await request('/config',{method:'POST',body:{...configPayload(current),...(step?{step}:{})}});update({...current,dirtyFields:{},secretDraft:{}});await refresh()}
  if(current.step===0){update({...current,preflight:await request('/preflight')});if(!current.preflight.ready)throw new Error('Install or start the failed host requirements, then check again.');await save('models');if(!current.preflight.prepared){await operation('/prepare',{});update({...current,preflight:await request('/preflight')})}update({...current,step:1,maxStep:Math.max(current.maxStep,1)})}
  else if(current.step===1){update(withModelDefaults(current));await save();await operation('/connections/test',{kind:'models'});update({...current,dirtyKinds:current.dirtyKinds.filter(kind=>kind!=='models')});await refresh();if(!verified(current,'models'))throw new Error(current.checks.models?.message||'Verify the selected model before deployment.');update({...current,step:2,maxStep:Math.max(current.maxStep,2)})}
  else if(current.step===2){
    const blocker=deploymentBlocker(current)
    if(blocker)update({...current,step:blocker.step,error:''})
    else {
      await save();await operation('/deploy',{});await refresh()
      // The startup snapshot describes the installation before Compose started.
      // Verify current reachability before deciding whether deployment succeeded.
      update({...current,live:await request('/runtime')})
      if(!servicesRunning(current))throw new Error(current.live?.message||'Services started, but the coordinator could not be reached. Refresh live status before retrying deployment.')
      update({...current,step:3,maxStep:3,ui:{...current.ui,page:'dashboard'}})
    }
  }
  else await refresh()
  return current
}

async function primary() {
  await advanceWizard(state, { request: api, operation: runOperation, onState(next) { state = next; render() } })
  document.getElementById('step-heading')?.scrollIntoView({ block: 'start' })
  document.getElementById('main')?.focus({ preventScroll: true })
  if (state.step === 3) { await refreshRuntime(); render(); toast('Core services are running. Add an integration from the dashboard.') }
}

async function refreshModelAccounts(agent){const result=await api('/models/subscriptions'+(agent?'?agent='+encodeURIComponent(agent):''));state.modelAuth=result;if(agent){state.modelCatalogs={...state.modelCatalogs,[agent]:result.models??[]};state.notice=result.message?{tone:'info',message:result.message}:null}render();return result}
async function connectModelAccount(agent,newAccount=false){
 const popup=window.open('about:blank','nesterai-chatgpt-'+agent,'width=620,height=800');if(!popup)throw new Error('Allow the sign-in window, then try Continue with ChatGPT again.')
 try{state=withModelDefaults(state);await saveConfiguration();const result=await api('/models/subscriptions/start',{method:'POST',body:{agent,...(!newAccount&&state.modelAuth?.active?.[agent]?{accountId:state.modelAuth.active[agent]}:{})}});const authorization=new URL(result.authorizationUrl);if(authorization.origin!=='https://auth.openai.com')throw new Error('The provider returned an unexpected sign-in destination.');popup.location=authorization.toString();let checks=0;const old=state.modelAuth?.active?.[agent],timer=setInterval(async()=>{try{const result=await api('/models/subscriptions');let returned=false;try{returned=new URL(popup.location.href).origin===location.origin&&new URL(popup.location.href).searchParams.has('model-signin')}catch{};if(result.active?.[agent]&&result.active[agent]!==old||popup.closed||returned){clearInterval(timer);if(returned)popup.close();await refreshModelAccounts(agent)}}catch{clearInterval(timer)}if(++checks>=200)clearInterval(timer)},3000)}catch(error){popup.close();throw error}
}
async function connectGoogle() {
  const popup = window.open('about:blank', 'nesterai-google-calendar', 'width=580,height=760')
  if (!popup) throw new Error('Allow the Google authorization window, then choose Connect Google Calendar again.')
  try {
    const previousEmail = state.fields.CALENDAR_ACCOUNT_EMAIL, previousCalendar = state.fields.CALENDAR_ID
    state.ui.dedicatedAccountConfirmed=false;state.ui.enableScheduling=false;state.ui.selectedCalendarId=undefined
    for (const key of VERIFIED_CALENDAR_FIELDS) delete state.dirtyFields[key]
    await verifyConnection('attendee')
    const result = await api('/calendar/connect', { method: 'POST', body: { enableScheduling: false, dedicatedAccountConfirmed: false } })
    const authorization = result.authorizationURL ?? result.authorizationUrl ?? result.url
    const url = new URL(authorization)
    if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com') throw new Error('Google authorization did not return a trusted sign-in URL.')
    popup.location = url.toString()
    if (result.redirectURI || result.redirectUri) { const target = document.getElementById('google-redirect'); if (target) target.textContent = `Register this redirect URI in your Google app: ${result.redirectURI ?? result.redirectUri}` }
    clearInterval(calendarPoll)
    calendarPoll = setInterval(async () => { try { await refreshState(); let returned = false; try { returned = new URL(popup.location.href).origin === location.origin && new URL(popup.location.href).searchParams.get('calendar') === 'connected' } catch {}; if (popup.closed || returned || state.fields.CALENDAR_ACCOUNT_EMAIL && (state.fields.CALENDAR_ACCOUNT_EMAIL !== previousEmail || state.fields.CALENDAR_ID !== previousCalendar)) { clearInterval(calendarPoll); if (returned || !popup.closed && state.fields.CALENDAR_ACCOUNT_EMAIL !== previousEmail) popup.close(); render(); if (state.fields.CALENDAR_ACCOUNT_EMAIL) toast('Calendar status refreshed. Confirm the dedicated account before enabling scheduling.') } } catch { if (popup.closed) clearInterval(calendarPoll) } }, 1500)
  } catch (error) { popup.close(); throw error }
}
function downloadText(filename,text,type='text/plain'){const url=URL.createObjectURL(new Blob([text],{type})),anchor=document.createElement('a');anchor.href=url;anchor.download=filename;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function toast(message, tone = 'success') {
  const target = document.getElementById('toast'), labels = {success:'Success',info:'Information',warning:'Attention',error:'Error'}
  if (!Object.hasOwn(labels, tone)) tone = 'info'
  target.dataset.tone = tone
  target.setAttribute('role', tone === 'error' ? 'alert' : 'status')
  target.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite')
  target.textContent = `${labels[tone]}: ${message}`
  target.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { target.hidden = true }, 4000)
}
function openConfiguration(target){
 state=navigateConfiguration(state,target)
 history.replaceState(null,'',configurationHash(state.ui));render();focusPageHeading()
 if(target.page==='first-use')void api('/first-use').then(value=>{state.firstUse=value;state.firstUseError='';render()}).catch(error=>{state.firstUseError=error.message;render()});
 if(target.page==='integrations'&&target.integration==='telegram')void api('/communications/telegram/project-requests').then(value=>{state.ui.telegramProjectRequests=value.requests??[];render()}).catch(()=>{});
 if(['new-project','projects'].includes(target.page))void refreshTelegramOptions().then(()=>render());
 if(target.page==='coding')void api('/hermes').then(value=>{state.hermesInspection=value;render()}).catch(()=>{});
 if(['deploy','meetings','projects','new-project','dashboard','coding'].includes(target.page))void refreshServices().then(()=>render()).catch(()=>{})
}
async function perform(operation) { if (state.busy) return; state.busy = true; state.error = ''; state.notice = null; render(); try { await operation() } catch (error) { state.error = error.message || 'This step could not be completed. Review its configuration and retry.' } finally { state.busy = false; render() } }

function bindEvents() {
  bindHelpInteractions(document)
  document.addEventListener('submit', (event) => event.preventDefault())
  document.addEventListener('input', (event) => {
    const target = event.target
    if(target.dataset.sourceField&&state.sourceDraft){state.sourceDraft[target.dataset.sourceField]=target.type==='checkbox'?target.checked:target.value;return}
    const kbForm=target.closest('[data-knowledge-base-form]')
    if(kbForm&&(target.hasAttribute('data-kb-name')||target.dataset.kbEmail!==undefined||target.dataset.kbRole!==undefined)){
      state=editKnowledgeBaseDraft(state,kbForm.dataset.knowledgeBaseForm,draft=>{if(target.hasAttribute('data-kb-name'))draft.name=target.value;else{const index=Number(target.dataset.kbEmail??target.dataset.kbRole);draft.members[index][target.dataset.kbEmail!==undefined?'email':'role']=target.value}})
      return
    }
    if(target.hasAttribute('data-mcp-import'))state.ui.mcpImport=target.value
    if(target.hasAttribute('data-mcp-import-name'))state.ui.mcpImportName=target.value
    if(target.dataset.mobileField){const provider=target.dataset.mobileProvider;state.ui.mobileDrafts={...state.ui.mobileDrafts,[provider]:{...state.ui.mobileDrafts?.[provider],[target.dataset.mobileField]:target.value}}}
    if (target.dataset.envField) setField(target.dataset.envField, target.value)
    if(target.dataset.providerSetting){state.providerSettingsDraft={...state.providerSettingsDraft,[target.dataset.providerSetting]:target.value}}
    if (target.dataset.secretField) setField(target.dataset.secretField, target.value, true)
    if (target.dataset.projectField) {state.projectDraft[target.dataset.projectField] = target.value;if(target.dataset.projectField==='boardProvider'){state.projectDraft.connectionId='';state.projectDraft.boardProjectId='';state.projectDraft.workspaceId='';render()}}
    if (target.dataset.manualPeople) state.projectDraft[target.dataset.manualPeople] = target.value.split(',').map((value) => value.trim()).filter(Boolean)
    if(target.dataset.connectionField)state.connectionDraft[target.dataset.connectionField]=target.value
    if(target.dataset.mcpTool)state.connectionDraft.tools[target.dataset.mcpTool][target.dataset.mcpProperty]=target.value
    if(target.dataset.mcpPath){const[group,key]=target.dataset.mcpPath.split('.');state.connectionDraft[group][key]=target.value}
    if(target.dataset.mcpState)state.connectionDraft.stateMap[target.dataset.mcpState]=target.value
    if(target.dataset.mcpArgumentValue){try{const name=target.dataset.mcpArgumentValue;state.connectionDraft.tools[name]=updateToolArgument(state.connectionDraft.tools[name],target.dataset.mcpArgumentKey,'literal',target.value,target.dataset.mcpArgumentType)}catch(error){state.error=error.message}}
  })
  document.addEventListener('submit',event=>{const form=event.target;if(!form.matches('[data-project-remote]'))return;event.preventDefault();const url=new FormData(form).get('url');void perform(async()=>{const completed=await runOperation(`/projects/${encodeURIComponent(form.dataset.projectRemote)}/remote`,{url});state.ui.projectRemotes={...state.ui.projectRemotes,[form.dataset.projectRemote]:completed.result};toast('Git remote address saved. No files were uploaded.');})})
  document.addEventListener('submit',event=>{
    const form=event.target;if(!form.matches('[data-initial-team]'))return;event.preventDefault()
    void perform(async()=>{
      const project=state.live?.projects?.find(project=>project.id===form.dataset.initialTeam);if(!project)throw new Error('Refresh the project before adding members.')
      const payload=initialTeamPayload(project,Object.fromEntries(new FormData(form))),signature=JSON.stringify(payload),cache=state.ui.initialTeamOperations??={},previous=cache[project.id]
      const operation=previous?.signature===signature?previous:{signature,eventId:'team-'+crypto.randomUUID()};cache[project.id]=operation
      await api(`/projects/${encodeURIComponent(project.id)}/setup-team`,{method:'POST',body:{...payload,eventId:operation.eventId}})
      state.ui.openProject=project.id;await refreshRuntime();await refreshState();toast('Project members and optional roles saved. Create member invitations when ready.')
    })
  })
  document.addEventListener('submit',event=>{const form=event.target;if(!form.matches('[data-project-chat-form]'))return;event.preventDefault();if(state.busy)return;const projectId=form.dataset.projectChatForm,email=new FormData(form).get('email'),win=window.open('about:blank','_blank');if(win)win.opener=null;void perform(async()=>{try{await openProjectChat(projectId,email,win)}catch(error){win?.close();throw error}})})
  document.addEventListener('submit',event=>{const form=event.target;if(!form.matches('[data-team-policy]'))return;event.preventDefault();const values=Object.fromEntries(new FormData(form));void perform(async()=>{const project=state.live?.projects?.find(item=>item.id===form.dataset.teamPolicy);if(!project)throw new Error('Refresh the running project registry before editing policy.');const revised={...applyAutomationPolicy(project,values),...(project.board.provider==='pod'?Object.fromEntries(['memberIds','approverIds','reviewerIds','releaseApproverIds'].map(key=>[key,[...new Set(values[key].split(',').map(v=>'member:'+v.trim().replace(/^member:/i,'').toLowerCase()).filter(v=>v!=='member:'))]])):{}),policyRevision:values.revision,communication:projectCommunicationChange(state,project,values.communicationRoute),team:JSON.parse(values.team),teamPolicy:{...applyAutomationPolicy(project,values).teamPolicy,approvalMode:values.approvalMode,maxCostMicros:Math.round(Number(values.budget)*1e6),assignmentReserveMicros:Math.round(Number(values.reserve)*1e6),standupHourUtc:Number(values.hour),autoClarify:values.autoClarify==='on',customerActorIds:values.customers.split(',').map(item=>item.trim()).filter(Boolean)}};await api(`/projects/${encodeURIComponent(project.id)}/policy`,{method:'POST',body:{actorId:values.actorId,project:applyExecutionApproval(project,revised)}});await refreshRuntime();state=mergeServerState(state,await api('/state'));toast('Team policy saved. Affected work requires fresh approval.')})})
  document.addEventListener('change', (event) => {
    const target = event.target
    if(target.dataset.sourceField&&state.sourceDraft){state.sourceDraft[target.dataset.sourceField]=target.type==='checkbox'?target.checked:target.value;if(target.dataset.sourceField==='kind'){state.sourceDraft=changeSourceKind(state.sourceDraft,target.value);render()}return}
    if(target.dataset.connectionCheckbox)state.connectionDraft[target.dataset.connectionCheckbox]=target.checked
    if(target.dataset.mcpTool){const tool=state.connectionDraft.tools[target.dataset.mcpTool];tool[target.dataset.mcpProperty]=target.value;if(target.dataset.mcpProperty==='name'){const schema=state.discoveries[state.connectionDraft.id]?.tools?.find(item=>item.name===target.value)?.inputSchema;try{tool.arguments=JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(tool.arguments)).filter(([key])=>Object.hasOwn(schema?.properties??{},key))),null,2)}catch{}render()}}
    if(target.dataset.modelAccount&&target.value){void perform(async()=>{await api('/models/subscriptions/select',{method:'POST',body:{agent:target.dataset.modelAccount,accountId:target.value}});await refreshModelAccounts(target.dataset.modelAccount)});return}
    if(target.dataset.mcpArgumentMode){try{const name=target.dataset.mcpArgumentMode,type=target.dataset.mcpArgumentType;state.connectionDraft.tools[name]=updateToolArgument(state.connectionDraft.tools[name],target.dataset.mcpArgumentKey,target.value,type==='boolean'?'false':['integer','number'].includes(type)?'0':'',type);render()}catch(error){state.error=error.message;render()}}
    if(target.dataset.mcpArgumentValue&&target.tagName==='SELECT'){const name=target.dataset.mcpArgumentValue;state.connectionDraft.tools[name]=updateToolArgument(state.connectionDraft.tools[name],target.dataset.mcpArgumentKey,'literal',target.value,target.dataset.mcpArgumentType)}
    if(target.dataset.capability){const caps=new Set(chosen(state));if(target.checked)caps.add(target.dataset.capability);else caps.delete(target.dataset.capability);if(!caps.size){target.checked=true;toast('Choose at least one capability.','warning');return}state=applyDraftChange(state,'NESTERAI_CAPABILITIES',[...caps].sort().join(','));state.dirtyKinds=[...new Set([...state.dirtyKinds,'models'])];if(caps.size<3)state.profile='core';render();return}
    if (target.dataset.profile) { state.profile = target.dataset.profile; state.ui.enableMeetings = state.profile === 'foundation'; render() }
    if (target.dataset.envField) { setField(target.dataset.envField, target.value); if (target.tagName === 'SELECT') render() }
    if (target.dataset.envCheckbox) setField(target.dataset.envCheckbox, String(target.checked))
    if(target.hasAttribute('data-calendar-choice')){state.ui.selectedCalendarId=target.value;state.ui.dedicatedAccountConfirmed=false;state.ui.enableScheduling=false;render();return}
    if (target.dataset.uiField) { state.ui[target.dataset.uiField] = target.checked; if(['dedicatedAccountConfirmed','enableScheduling'].includes(target.dataset.uiField))render();if (target.dataset.uiField === 'enableMeetings') { state.profile = target.checked ? 'foundation' : 'workspace'; render() } }
    if(target.hasAttribute('data-mobile-opt-in')){const provider=target.dataset.mobileProvider;state.ui.mobileDrafts={...state.ui.mobileDrafts,[provider]:{...state.ui.mobileDrafts?.[provider],optedIn:target.checked}}}
    if (target.dataset.projectField) { if(target.dataset.projectField==='sourceMode'){state.projectDraft.sourceMode=target.value;state.projectDraft.sourceExplicit=true;render();return}if(target.dataset.projectField==='communicationProvider'){state.projectDraft.communicationProvider=target.value;state.projectDraft.communicationExplicit=true;state.projectDraft.channelId='';delete state.projectDraft.telegramChatId;render();return}if(target.dataset.projectField==='telegramChatId'){state.projectDraft.communicationProvider='telegram';state.projectDraft.communicationExplicit=true;state.projectDraft.telegramChatId=target.value;state.projectDraft.channelId='';render();return}if(target.dataset.projectField==='channelId'&&['telegram','whatsapp'].includes(state.projectDraft.communicationProvider)){const route=savedMobileRoutes(state,state.projectDraft.communicationProvider)[target.value];if(route)state.projectDraft.id=route.projectId;state.projectDraft[target.dataset.projectField]=target.value;render();return}state.projectDraft[target.dataset.projectField] = target.value;if(target.dataset.projectField==='connectionId'){state.projectDraft.boardProjectId='';state.projectDraft.workspaceId='';state.projectDraft.name='';render()} if (target.dataset.projectField === 'boardProjectId') {const selected=selectedBoardProjects(state).find(project=>project.id===target.value);state.projectDraft.workspaceId=selected?.workspaceId??'';state.projectDraft.name=selected?.name??selected?.id??'';render() } }
    if (target.dataset.personRole) { const values = new Set(state.projectDraft[target.dataset.personRole]); target.checked ? values.add(target.value) : values.delete(target.value); state.projectDraft[target.dataset.personRole] = [...values] }
    if (target.dataset.workflowState) { const mapping = normalizeWorkflowMapping(state.fields.HULY_STATE_MAP); mapping[target.dataset.workflowState] = target.value; if (target.dataset.workflowState === 'paused') mapping.pause_requested = target.value; if (target.dataset.workflowState === 'cancelled') mapping.cancel_requested = target.value; setField('HULY_STATE_MAP', JSON.stringify(mapping)) }
  })
  document.addEventListener('submit',event=>{
    if(!event.target.matches('[data-knowledge-base-form]'))return
    event.preventDefault()
    const form=event.target,key=form.dataset.knowledgeBaseForm,values=new FormData(form),draft=knowledgeBaseDraft(state,key)
    let payload
    try{payload=knowledgeBasePayload({...draft,name:String(values.get('name')??''),members:draft.members.map((member,index)=>({email:String(values.get(`email-${index}`)??''),role:String(values.get(`role-${index}`)??member.role)}))})}
    catch(error){state.error=error.message;render();return}
    state={...state,knowledgeBaseDrafts:{...state.knowledgeBaseDrafts,[key]:{...payload}}}
    void perform(async()=>{await saveKnowledgeBase(api,payload);const drafts={...state.knowledgeBaseDrafts};delete drafts[key];state={...state,knowledgeBaseDrafts:drafts};await refreshRuntime();if(key===NEW_KNOWLEDGE_BASE)state.ui.knowledgeAction='list';toast(key===NEW_KNOWLEDGE_BASE?'Knowledge base created. Create member invitations from Members.':'Knowledge-base name and access saved.')})
  })
  document.addEventListener('submit',event=>{
    if(!event.target.matches('[data-source-form]'))return
    event.preventDefault();void perform(async()=>{
      state.sourceDraft.id ||= `source-${crypto.randomUUID().replace(/-/g,'')}`
      const payload=sourcePayload(state.sourceDraft)
      // An uncertain write must be reviewed before adopting a newer configuration revision.
      try{await api('/source-imports',{method:'POST',body:payload})}catch(error){await refreshSourceImports();const saved=state.sourceImports.imports.find(row=>row.id===payload.id);if(saved&&saved.revision!==payload.expectedRevision){state.sourceDraft=null;throw new Error('The import has a saved configuration. Review its status and reopen Settings before making another change.')}throw error}
      state.sourceDraft=null;await refreshSourceImports();toast('Import saved. Check status for source retention and wiki compilation.')
    })
  })
  const closeProjectSettings=()=>{const id=state.ui.openProject;state.ui.openProject=null;render();document.querySelector(`[data-project-settings="${CSS.escape(id??'')}"]`)?.focus()}
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&state.ui.openProject&&document.querySelector('.project-settings-panel')){event.preventDefault();closeProjectSettings()}})
  document.addEventListener('click',event=>{if(event.target.matches?.('[data-project-settings-backdrop]'))closeProjectSettings()})
  document.addEventListener('click', (event) => {
    const target = event.target.closest('button, a')
    if (!target || target.disabled) return
    if(target.dataset.projectSettings){state.ui.openProject=target.dataset.projectSettings;render();document.querySelector('.project-settings-panel')?.focus();return}
    if(target.hasAttribute('data-project-settings-close')){closeProjectSettings();return}
    if(target.dataset.nav&&target.closest('.project-settings-panel'))state.ui.openProject=null
    if(target.hasAttribute('data-source-refresh')){void perform(refreshSourceImports);return}
    if(target.hasAttribute('data-source-new')){state.sourceDraft=sourceDraft({kind:target.dataset.sourceNew});render();return}
    if(target.hasAttribute('data-source-cancel')){state.sourceDraft=null;render();return}
    if(target.dataset.sourceManage){const row=state.sourceImports?.imports.find(item=>item.id===target.dataset.sourceManage);if(row){state.sourceDraft=sourceDraft(row);openConfiguration({page:'integrations',integration:row.kind==='notion'?'notion':row.kind.startsWith('github')?'git':row.kind==='board'?'boards':'sources'})}return}
    if(target.dataset.sourceEdit){const row=state.sourceImports?.imports.find(item=>item.id===target.dataset.sourceEdit);if(row){state.sourceDraft=sourceDraft(row);render()}return}
    if(target.dataset.sourceSync){void perform(async()=>{await api(`/source-imports/${encodeURIComponent(target.dataset.sourceSync)}/sync`,{method:'POST',body:{}});await refreshSourceImports();toast('Sync queued. Refresh status to follow import and compilation.')});return}
    if(target.dataset.workspaceMode){void perform(async()=>{await refreshState();if(target.dataset.workspaceMode==='workspace'&&state.launchStage!=='workspace')throw new Error('Finish required setup and verification before opening the workspace.');state.ui.workspaceMode=target.dataset.workspaceMode==='workspace';state.ui.page=state.ui.workspaceMode?(selectedCapabilities(state).includes('development')?'projects':'knowledge-bases'):'deploy';const url=new URL(location.href);url.searchParams.set('view',state.ui.workspaceMode?'workspace':'settings');url.hash=configurationHash(state.ui);history.replaceState(null,'',url);render()});return}
    if(target.dataset.knowledgeView){state.ui.knowledgeView=target.dataset.knowledgeView;state.error='';history.replaceState(null,'',configurationHash(state.ui));render();return}
    if(target.hasAttribute('data-kb-new')||target.hasAttribute('data-kb-list')){state.ui.knowledgeView='shared';state.ui.knowledgeAction=target.hasAttribute('data-kb-new')?'create':'list';state.error='';render();return}
    if(target.dataset.action==='refresh-project-telegram'){state.ui.openProject=target.dataset.projectId;void perform(refreshTelegramOptions);return}
    if(target.dataset.projectTeam){state.ui.page='projects';render();const details=document.getElementById('project-team-settings');if(details){details.open=true;const form=[...details.querySelectorAll('[data-initial-team],[data-team-policy]')].find(item=>(item.dataset.initialTeam??item.dataset.teamPolicy)===target.dataset.projectTeam);(form??details).scrollIntoView({block:'start'});form?.querySelector('input')?.focus({preventScroll:true})}return}
    if(target.hasAttribute('data-project-new')||target.hasAttribute('data-project-list')){state.ui.projectAction='list';openConfiguration({page:target.hasAttribute('data-project-new')?'new-project':'projects'});return}
    if(target.hasAttribute('data-kb-add')||target.dataset.kbRemove!==undefined){
      const key=target.closest('[data-knowledge-base-form]').dataset.knowledgeBaseForm
      state=editKnowledgeBaseDraft(state,key,draft=>{if(target.hasAttribute('data-kb-add'))draft.members.push({email:'',role:'reader'});else if(draft.members.length>1)draft.members.splice(Number(target.dataset.kbRemove),1)})
      render()
      if(target.hasAttribute('data-kb-add')){const inputs=[...document.querySelectorAll('[data-knowledge-base-form]')].find(form=>form.dataset.knowledgeBaseForm===key)?.querySelectorAll('[data-kb-email]');inputs?.[inputs.length-1]?.focus()}
      return
    }
    if(target.dataset.integration){openConfiguration({page:'integrations',integration:target.dataset.integration,providerMode:target.dataset.providerTarget,calendar:target.hasAttribute('data-calendar-target'),guideContext:target.dataset.guideContext});return}
    if(target.dataset.guideStage||target.dataset.guideNext){void perform(async()=>{
      const stage=applicableSetupStage(state,target.dataset.guideStage??target.dataset.guideNext),current=target.dataset.guideCurrent,status=journeyStatus(state)
      let deferred=(state.onboarding.deferred??[]).filter(id=>status[id]!=='ready')
      if(current&&status[current]!=='ready'&&!['integrations','verify'].includes(current))deferred=[...new Set([...deferred,current])]
      state.onboarding=await api('/onboarding',{method:'POST',body:{stage,defer:deferred,resume:stage!=='complete'}})
      state.ui.page='dashboard';state.ui.guideStage=stage;state.ui.guideReturn=undefined;state.ui.integrationReturn=undefined;state.ui.integration='catalog';history.replaceState(null,'','#setup/'+stage)
    }).then(focusPageHeading);return}
    if(target.dataset.action==='verify-setup'){void perform(async()=>{
      if(Object.keys(state.dirtyFields).length||Object.values(state.secretDraft).some(Boolean))throw new Error('Save your configuration in its tab before running setup verification.')
      await refreshState();await refreshRuntime();await refreshServices()
      const snapshot=state,results=await verifySetupConnections(snapshot,{request:api,operation:runOperation,onProgress:id=>{state.ui.verifyingSetup=id;render()}})
      state.ui.verifyingSetup=undefined
      await refreshState();await refreshRuntime();await refreshServices()
      state.connectionTests={...state.connectionTests,...results.boards.connections}
      const checked={models:'models',hermes:'hermes',attendee:'attendee',slack:'slack',telegram:'telegram',whatsapp:'whatsapp'}
      state.dirtyKinds=state.dirtyKinds.filter(kind=>!Object.entries(checked).some(([id,value])=>value===kind&&results[id]?.status==='passed'))
      state.setupVerification=verificationReceipt(snapshot,results)
      toast(canCreateVerifiedProject(state)?'Required services verified. Continue to New project.':'Verification finished. Review the services that still need setup.',canCreateVerifiedProject(state)?'success':'warning')
    });return}
    if(target.dataset.action==='refresh-first-use'){void perform(async()=>{try{state.firstUse=await api('/first-use');state.firstUseError=''}catch(error){state.firstUseError=error.message}});return}
    if(target.dataset.action==='refresh-meeting-calendars'){void perform(async()=>{await verifyConnection('attendee');state.calendarAccounts=await api('/calendar/calendars');render()});return}
    if(target.dataset.action==='save-meeting-calendar'){void perform(async()=>{
      await saveConfiguration();await saveMeetingCalendarSelection(state,api);for(const key of VERIFIED_CALENDAR_FIELDS)delete state.dirtyFields[key]
      await refreshState();await verifyConnection('attendee');state.calendarAccounts=await api('/calendar/calendars')
      if(state.fields.MEMBER_MEETING_CAPTURE_ENABLED==='true'){if(!verified(state,'models'))await verifyConnection('models');await runOperation('/deploy');await refreshState();await refreshServices()}
      toast('Meeting invitation email and policy saved. Return to setup to continue.')
    });return}
    if(target.dataset.hermesMode){state.ui.hermesMode=target.dataset.hermesMode;render();return}
    if(target.dataset.action==='find-hermes'){void perform(async()=>{state.hermesInspection=await api('/hermes');await refreshServices()});return}
    if(target.dataset.action==='download-hermes-link'){void perform(async()=>{const result=await api('/hermes/link-script');downloadText(result.filename,result.script,'text/x-shellscript')});return}
    if(target.dataset.providerGuide){void perform(async()=>{const result=await api(`/providers/${target.dataset.providerGuide}/guide`);downloadText(result.filename,result.guide,'text/markdown')});return}
    if(target.dataset.providerCloud){void perform(async()=>{const result=await api(`/providers/${target.dataset.providerCloud}/aws-script`);downloadText(result.filename,result.script,'text/x-shellscript')});return}
    if(['setup-managed-coding','link-existing-coding','setup-meeting-assistant'].includes(target.dataset.action)){void perform(async()=>{
      const meeting=target.dataset.action==='setup-meeting-assistant',caps=new Set(chosen(state));caps.add(meeting?'meetings':'development');state=applyDraftChange(state,'NESTERAI_CAPABILITIES',[...caps].sort().join(','));state.profile='core'
      if(meeting)state=applyDraftChange(state,'MEMBER_MEETING_CAPTURE_ENABLED','true')
      else if(target.dataset.action==='setup-managed-coding')state=applyDraftChange(state,'HERMES_BRIDGE_URL','')
      state=withModelDefaults(state);await saveConfiguration();await verifyConnection('models')
      if(target.dataset.action==='link-existing-coding'){const check=await api('/hermes/test',{method:'POST',body:{}});await refreshState();if(check.status!=='connected')throw new Error(check.message);state.dirtyKinds=state.dirtyKinds.filter(kind=>kind!=='hermes')}
      await runOperation('/deploy');await refreshState();await refreshRuntime();await refreshServices();toast(meeting?'Meeting assistant settings applied. Test a permitted meeting to verify delivery.':'Coding agents linked. Continue to connect a project.')
    });return}
    if(target.dataset.action==='edit-recorder-storage'){state.ui.editRecorderStorage=true;render();return}
    if(target.dataset.action==='save-recorder-storage'){void perform(async()=>{await api('/providers/attendee/settings',{method:'POST',body:{AWS_RECORDING_STORAGE_BUCKET_NAME:state.providers?.providers?.attendee?.settings?.bucket??'',AWS_DEFAULT_REGION:state.providers?.providers?.attendee?.settings?.region??'us-east-1',...state.providerSettingsDraft}});state.providerSettingsDraft={};state.ui.editRecorderStorage=false;await refreshProviders();toast('Storage saved privately. Continue to start the recorder.')});return}
    if(target.dataset.action==='start-local-recorder'){void perform(async()=>{try{await runOperation('/providers/attendee/start')}finally{await refreshProviders()}toast('Recorder dashboard checked. Continue with the account, API key and callback.')});return}
    if(target.dataset.providerMode){const provider=target.dataset.provider;if(['attendee','huly'].includes(provider)&&['local','cloud','connect'].includes(target.dataset.providerMode)){state.ui.providerModes={...state.ui.providerModes,[provider]:target.dataset.providerMode};state.error='';render()}return}
    if(target.dataset.providerPrepare){void perform(async()=>{try{await runOperation(`/providers/${target.dataset.providerPrepare}/prepare`)}finally{await refreshProviders()}toast('Preparation finished. Follow the remaining steps to start and connect the service.')});return}
    if(target.dataset.providerScript){void perform(async()=>{const result=await api(`/providers/${target.dataset.providerScript}/script`);downloadText(result.filename,result.script,'text/x-shellscript');toast('Setup script downloaded. Review and run it on the intended provider host.')});return}
    if(target.dataset.projectInitialize){void perform(async()=>{await runOperation(`/projects/${target.dataset.projectInitialize}/initialize`);await refreshServices();toast('Project knowledge folder and Hermes board verified.')});return}
    if(target.dataset.action==='import-mcp'){try{state.connectionDraft=importMcpConfiguration(state.ui.mcpImport??'',newConnectionDraft(),state.ui.mcpImportName??'');state.ui.mcpImport='';state.ui.mcpImportName='';state.error='';render();toast('MCP form filled. Review it, save the endpoint and discover tools.','info')}catch(error){state.error=error.message;render()}return}
    if(target.dataset.action==='refresh-services'){void perform(async()=>{await refreshRuntime();await refreshServices()});return}
    if(target.dataset.action==='refresh-slack-installation'){void perform(async()=>{state.integrationMemberStatus=await api('/members/state')});return}
    if(target.dataset.action==='apply-staged-slack'){void perform(async()=>{await saveConfiguration();await api('/members/slack/apply',{method:'POST',body:{}});await refreshState();toast('Slack credentials applied. Apply settings from Services, then verify event delivery.')});return}
    if(target.dataset.action==='save-meeting-settings'){void perform(async()=>{await saveConfiguration();toast('Meeting policy saved. Apply settings from Services to update capture.')});return}
    if(target.dataset.projectRemoteCheck){void perform(async()=>{const id=target.dataset.projectRemoteCheck,remote=await api(`/projects/${encodeURIComponent(id)}/remote`);state.ui.projectRemotes={...state.ui.projectRemotes,[id]:remote}});return}
    if(target.dataset.action==='start-project'){void perform(async()=>{state.projectDraft.initialize=true;state.projectDraft.id ||= `${state.projectDraft.name.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||'project'}-${crypto.randomUUID().replace(/-/g,'')}`;let result;try{result=await registerProject(state,{request:api,operation:runOperation})}catch(error){await refreshState();await refreshRuntime();await refreshServices();if(state.projects.some(project=>project.id===state.projectDraft.id))state.ui.projectAction='list';throw error}const createdProjectId=state.projectDraft.id;state=mergeServerState(state,result.remote);if(result.draft.telegramChatId){state.ui.openProject=result.draft.id;await refreshTelegramOptions()}state.projectDraft=createSetupState().projectDraft;state.ui.projectAction='list';state.ui.page=!result.draft.telegramChatId&&(result.draft.memberIds?.length||result.draft.approverIds.length||result.draft.reviewerIds.length)?'first-use':'projects';state.ui.firstUseProject=createdProjectId;history.replaceState(null,'',configurationHash(state.ui));membersElement=undefined;membersController=undefined;await refreshRuntime();await refreshServices();toast(state.ui.page==='projects'?'Project created. Members and approval roles can be added later.':'Project prepared. Continue with an authorized member to run first-use tests.')});return}
    if(target.dataset.projectChat){if(state.busy)return;const email=savedMemberEmail();if(!validMemberEmail(email)){state.ui.projectChatFor=target.dataset.projectChat;render();document.getElementById('project-chat-email-'+target.dataset.projectChat)?.focus();return}const win=window.open('about:blank','_blank');if(win)win.opener=null;void perform(async()=>{try{await openProjectChat(target.dataset.projectChat,email,win)}catch(error){win?.close();throw error}});return}
    if(target.dataset.projectChatChange){state.ui.projectChatFor=target.dataset.projectChatChange;render();document.getElementById('project-chat-email-'+target.dataset.projectChatChange)?.focus();return}
    if(target.hasAttribute('data-project-chat-cancel')){state.ui.projectChatFor=undefined;render();return}
    if(target.dataset.nav){openConfiguration({page:target.dataset.nav,guideContext:target.dataset.guideContext,knowledgeView:target.dataset.knowledgeTarget});return}
    if(target.dataset.mcpPreset){state.connectionDraft.provider=target.dataset.mcpPreset;if(target.dataset.mcpPreset==='huly'){const names={getTask:'get_issue',createTask:'create_issue',updateTask:'update_issue',addComment:'add_comment',listProjects:'list_projects'};for(const[key,name]of Object.entries(names))state.connectionDraft.tools[key].name=name}render();return}
    if(target.dataset.mcpOpen){void perform(async()=>{const saved=state.mcpConnections.find(item=>item.id===target.dataset.mcpOpen);state.connectionDraft=restoreConnectionDraft(newConnectionDraft(),saved);state.discoveries[saved.id]=await api(`/mcp/connections/${saved.id}/discover`,{method:'POST',body:{}})});return}
    if(target.dataset.mcpTest){void perform(async()=>{state=await testMcpConnection(state,target.dataset.mcpTest,api)});return}
    if(target.dataset.action==='new-mcp'){state.connectionDraft=newConnectionDraft();render();return}
    if(['discover-mcp','save-mcp-mapping'].includes(target.dataset.action)){void perform(async()=>{state=await saveMcpConnection(state,api,{mapped:target.dataset.action==='save-mcp-mapping'});toast(target.dataset.action==='save-mcp-mapping'?'Mapping saved. Test its capabilities before linking a project.':'Endpoint saved. Map the discovered tools next.')});return}
    if(target.dataset.action==='discover-projects'){void perform(async()=>{const id=state.projectDraft.connectionId;state.discoveries[id]=await api(`/mcp/connections/${id}/discover`,{method:'POST',body:{}});state=await testMcpConnection(state,id,api)});return}
    if(target.dataset.action==='register-project'){void perform(async()=>{const result=await registerProject(state,{request:api,operation:runOperation});state=mergeServerState(state,result.remote);if(result.draft.telegramChatId){state.ui.openProject=result.draft.id;await refreshTelegramOptions()}state.projectDraft=createSetupState().projectDraft;state.ui.projectAction='list';membersElement=undefined;membersController=undefined;await refreshRuntime();toast('Project registered live. Use Open project chat on its card to start talking to NesterAI.')});return}
    if(target.dataset.action==='refresh-dashboard'){void perform(async()=>{await refreshState();await refreshRuntime();await refreshServices();await refreshProviders();toast('Current service and coordinator status refreshed.')});return}
    if(target.dataset.action==='redeploy'){void perform(async()=>{await saveConfiguration();const blocker=deploymentBlocker(state);if(blocker){if(blocker.step===1)state.ui.page='models';else state.step=0;throw new Error(blocker.message)}await runOperation('/deploy');await refreshState();await refreshRuntime();await refreshServices()});return}
    if(target.dataset.action==='verify-model-settings'){void perform(async()=>{state=withModelDefaults(state);await verifyConnection('models')});return}
    if(target.dataset.action==='refresh-telegram-project-requests'){void perform(async()=>{state.ui.telegramProjectRequests=(await api('/communications/telegram/project-requests')).requests??[]});return}
    if(target.dataset.telegramRequestReady){const projectId=document.querySelector('[data-telegram-request-project="'+target.dataset.telegramRequestReady+'"]')?.value;void perform(async()=>{if(!projectId)throw new Error('Choose a connected project first.');await api('/communications/telegram/project-requests/'+target.dataset.telegramRequestReady+'/ready',{method:'POST',body:{projectId}});state.ui.telegramProjectRequests=(await api('/communications/telegram/project-requests')).requests??[];toast('Request marked ready. Invite the person through Members; Telegram still verifies current project access.')});return}
    if(target.dataset.action==='discover-telegram-chats'){void perform(async()=>{await saveConfiguration();state.ui.telegramChats=await api('/communications/telegram/chats');toast('Choose your private chat below to start talking. No email is needed.','info')});return}
    if(target.dataset.mobilePickChat){const draft=state.ui.mobileDrafts?.telegram??{};state.ui.mobileDrafts={...state.ui.mobileDrafts,telegram:{...draft,chatId:target.dataset.mobilePickChat,actors:(draft.actors?draft.actors+'\n':'')+target.dataset.mobilePickUser+' = '}};render();return}
    if(target.dataset.mobileNew){state.ui.mobileDrafts={...state.ui.mobileDrafts,[target.dataset.mobileNew]:{templateName:'nesterai_project_update',templateLanguage:'en_US'}};render();return}
    if(target.dataset.mobileEdit){const provider=target.dataset.mobileProvider,route=savedMobileRoutes(state,provider)[target.dataset.mobileEdit];if(route)state.ui.mobileDrafts={...state.ui.mobileDrafts,[provider]:{...route,...(provider==='telegram'&&Number(route.chatId)>0?{memberEmail:route.actors?.[route.chatId]??''}:{}),id:target.dataset.mobileEdit.split(':')[1],actors:route.actors?Object.entries(route.actors).map(([id,email])=>id+' = '+email).join('\n'):''}};render();return}
    if(target.dataset.mobileSave){void perform(async()=>{const provider=target.dataset.mobileSave,draft={templateName:'nesterai_project_update',templateLanguage:'en_US',...state.ui.mobileDrafts?.[provider]},entry=mobileRoutePayload(provider,draft);state.ui.mobileDrafts={...state.ui.mobileDrafts,[provider]:{...draft,id:entry.id.split(':')[1]}};setField(mobileRoutesKey(provider),JSON.stringify({...savedMobileRoutes(state,provider),[entry.id]:entry.route}));await saveConfiguration();toast('Destination saved. Apply Services, then select it for the project.')});return}
    if(target.dataset.telegramDisconnectChat){void perform(async()=>{await api('/communications/telegram/chats/disconnect',{method:'POST',body:{chatId:target.dataset.telegramDisconnectChat}});await refreshState();toast('Private chat disconnected. It no longer has permission to use the conversational model.')});return}
    if(target.dataset.telegramConnectChat){void perform(async()=>{await saveConfiguration();await api('/communications/telegram/chats/connect',{method:'POST',body:{chatId:target.dataset.telegramConnectChat,userId:target.dataset.telegramConnectUser}});await refreshState();await runOperation('/deploy',{});await api('/communications/telegram/webhook',{method:'POST',body:{}});await runOperation('/connections/test',{kind:'telegram'});await refreshState();if(state.checks.telegram?.status!=='connected')throw new Error(state.checks.telegram?.message??'Telegram connection needs attention.');state.dirtyKinds=state.dirtyKinds.filter(kind=>kind!=='telegram');toast('Telegram private chat is connected. Open your bot and say hello. Project access can be linked later.')});return}
    if(target.dataset.action==='enable-telegram-chat'){void perform(async()=>{await saveConfiguration();await runOperation('/deploy',{});await api('/communications/telegram/webhook',{method:'POST',body:{}});await runOperation('/connections/test',{kind:'telegram'});await refreshState();if(state.checks.telegram?.status!=='connected')throw new Error(state.checks.telegram?.message??'Telegram connection needs attention.');state.dirtyKinds=state.dirtyKinds.filter(kind=>kind!=='telegram');toast('Saved Telegram chat enabled. Send hello in your bot to test a reply.')});return}
    if(target.dataset.action==='save-telegram-bot'){void perform(async()=>{await saveConfiguration();await runOperation('/connections/test',{kind:'telegram'});await refreshState();if(state.checks.telegram?.status==='error')throw new Error(state.checks.telegram.message);toast('Bot token saved and checked. Continue to the public address, then choose your private chat.')});return}
    if(target.dataset.action==='save-telegram-address'){void perform(async()=>{await saveConfiguration();toast('Address saved. Choose or enable your private chat below; Pod connects the callback automatically.')});return}
    if(target.dataset.action==='generate-telegram-secret'){void perform(async()=>{await saveConfiguration();await api('/communications/telegram/secret',{method:'POST',body:{}});await refreshState();toast('Callback secret saved privately. Apply Services before registering the callback.')});return}
    if(target.dataset.action==='start-telegram-tunnel'){void perform(async()=>{await saveConfiguration();await api('/communications/telegram/tunnel/start',{method:'POST',body:{}});await refreshState();toast('Temporary address saved. Next, send /start to your bot and choose your private chat. Pod will connect the callback for you.')});return}
    if(target.dataset.action==='stop-telegram-tunnel'){void perform(async()=>{await api('/communications/telegram/tunnel/stop',{method:'POST',body:{}});await refreshState();toast('Temporary address stopped. Create and register a new one before using Telegram again.')});return}
    if(target.dataset.action==='register-telegram-webhook'){void perform(async()=>{await saveConfiguration();await api('/communications/telegram/webhook',{method:'POST',body:{}});toast('Telegram callback registered. Check the connection, then verify a real delivery and reply.')});return}
    if(target.dataset.action==='save-assistant-name'){void perform(async()=>{await api('/config',{method:'POST',body:{fields:{NESTERAI_ASSISTANT_NAME:state.fields.NESTERAI_ASSISTANT_NAME??'NesterAI'}}});delete state.dirtyFields.NESTERAI_ASSISTANT_NAME;await refreshState();toast('Assistant name saved. New Telegram replies will use it.')});return}
    if(target.dataset.action==='save-integration-settings'){void perform(async()=>{await saveConfiguration();toast('Private settings saved. Apply runtime environment changes from Services.')});return}
    if (target.dataset.step !== undefined) { state.step = Number(target.dataset.step); state.error = ''; render(); return }
    if (target.dataset.showSecret) { const input = document.getElementById(target.dataset.showSecret); input.type = input.type === 'password' ? 'text' : 'password'; target.textContent = input.type === 'password' ? 'Show' : 'Hide'; target.setAttribute('aria-label', `${input.type === 'password' ? 'Show' : 'Hide'} credential`); return }
    if (target.dataset.copy) { navigator.clipboard.writeText(target.dataset.copy).then(() => toast('Email copied.')).catch(() => toast('Select the email address and copy it manually.','warning')); return }
    if(target.dataset.modelSharing){state=target.dataset.modelSharing==='shared'?shareNesterAIConfiguration(state):separateSarahConfiguration(state);render();return}
    if(target.dataset.modelProvider){const preset=MODEL_PRESETS.find(item=>item.id===target.dataset.modelProvider),sarah=target.dataset.modelAgent==='sarah',agent=sarah?'sarah':'nesterai';if(preset.id!==(sarah?state.ui.preset:state.ui.coordinatorPreset)){setField(sarah?'SARAH_MODEL':'COORDINATOR_LLM_MODEL','');state.modelCatalogs={...state.modelCatalogs,[agent]:[]}}state.ui[sarah?'preset':'coordinatorPreset']=preset.id;setField(sarah?'SARAH_MODEL_PROVIDER':'COORDINATOR_LLM_PROVIDER',preset.id);setField(sarah?'SARAH_AUTH_MODE':'COORDINATOR_AUTH_MODE','api_key');setField(sarah?'SARAH_BASE_URL':'COORDINATOR_LLM_BASE_URL',preset.base);if(sarah)setField('SARAH_PROVIDER',preset.provider);render();return}
    if(target.dataset.modelConnect){void perform(()=>connectModelAccount(target.dataset.modelConnect,target.dataset.modelNew==='true'));return}
    if(target.dataset.modelRefresh){void perform(()=>refreshModelAccounts(target.dataset.modelRefresh));return}
    if(target.dataset.modelDisconnect){void perform(async()=>{const result=await api('/models/subscriptions/disconnect',{method:'POST',body:{accountId:target.dataset.modelDisconnect}});await refreshModelAccounts();if(!result.remoteRevocationConfirmed)state.notice={tone:'warn',message:'Disconnected locally. OpenAI revocation could not be confirmed; review connected apps in ChatGPT.'}});return}
    if (target.dataset.testConnection) { void perform(() => verifyConnection(target.dataset.testConnection)); return }
    if (target.dataset.action === 'back') { state.step = Math.max(0, state.step - 1); state.error = ''; render(); return }
    if (target.dataset.action === 'primary') { void perform(primary); return }
    if (target.dataset.action === 'connect-google') { void perform(connectGoogle); return }
    if (target.dataset.action === 'save-member-settings') { void perform(async () => { await saveConfiguration(); await membersController?.refresh(); toast('Portal address saved. Apply changed settings from Services.') }); return }
    if (target.dataset.action === 'download-slack-manifest') {
      try { const manifest = slackManifest(state.fields.PUBLIC_BASE_URL); const url = URL.createObjectURL(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' })); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'nesterai-slack-manifest.json'; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000) } catch (error) { state.error = error.message; render() }
    }
  })
  window.addEventListener('message', (event) => { if (event.origin === location.origin && ['nesterai:calendar-connected', 'calendar-connected', 'calendar_connected'].includes(event.data?.type)) { clearInterval(calendarPoll); void refreshState().then(() => { render(); toast('Calendar account connected. Confirm the dedicated account to enable scheduling.') }) } })
  window.addEventListener('beforeunload', () => { clearOperationWatch(); clearInterval(calendarPoll) })
}

async function initialize() {
  bindEvents()
  try {
    const fragment = new URLSearchParams(location.hash.slice(1)), token = fragment.get('token')
    if (token) {
      history.replaceState(null, '', location.pathname + location.search)
      const session = await api('/session', { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      state.csrfToken = session.csrfToken
    } else { const session = await api('/session'); state.csrfToken = session.csrfToken }
    await refreshState(); await refreshPreflight(); await refreshRuntime();try{await refreshServices()}catch{};await refreshTelegramOptions();await refreshProviders()
    if (state.configRevision === 0 && !state.projects.length && !Object.keys(state.checks).length) { state.profile = 'core'; state.ui.enableMeetings = false }
    const base = state.fields.SARAH_BASE_URL ?? state.fields.OPENAI_BASE_URL ?? ''
    state.ui.preset = state.fields.SARAH_MODEL_PROVIDER??MODEL_PRESETS.find((item) => item.id !== 'custom' && item.base === base)?.id ?? (base ? 'custom' : 'openai')
    state.ui.coordinatorPreset=state.fields.COORDINATOR_LLM_PROVIDER??MODEL_PRESETS.find(item=>item.id!=='custom'&&item.base===state.fields.COORDINATOR_LLM_BASE_URL)?.id??'openai'
    state.ui.separateModel=state.fields.NESTERAI_MODELS_SHARED==='false'
    state.ui.savedModelProviders={sarah:state.ui.preset,sarahMode:state.fields.SARAH_AUTH_MODE??'api_key',nesterai:state.ui.coordinatorPreset,nesteraiMode:state.fields.COORDINATOR_AUTH_MODE??'api_key'}
    try{state.modelAuth=await api('/models/subscriptions')}catch{}
    state.ui.dedicatedAccountConfirmed = state.fields.CALENDAR_ACCOUNT_DEDICATED === 'true'
    state.ui.enableScheduling = state.fields.CALENDAR_SCHEDULING === 'true'
    state.step = configurationStep(state); state.maxStep = state.step
    if(state.step===3){
      state=restoreConfigurationRoute(state,location.hash)
      const view=new URLSearchParams(location.search).get('view')
      if(view==='workspace'&&state.launchStage==='workspace'){state.ui.workspaceMode=true;if(!location.hash)state.ui.page=selectedCapabilities(state).includes('development')?'projects':'knowledge-bases'}
      if(view==='settings'&&!location.hash)state.ui.page='deploy'
    }
    if(state.ui.page==='first-use')try{state.firstUse=await api('/first-use')}catch(error){state.firstUseError=error.message}
    if (state.operation && !TERMINAL.has(state.operation.status)) {
      state.busy = true; render()
      void new Promise((resolve, reject) => observeOperation(state.operation, resolve, reject)).then(async () => { await refreshState(); await refreshPreflight(); state.step = configurationStep(state); state.maxStep = Math.max(state.maxStep, state.step) }).catch((error) => { state.error = error.message }).finally(() => { state.busy = false; render() })
    }
    render()
  } catch (error) {
    document.getElementById('wizard').innerHTML = `<div class="eyebrow">PRIVATE LOCAL SETUP</div><h1 class="page-heading">Reopen your secure setup link.</h1><p class="page-intro">${h(error.message)}</p><div class="notice">Launch the setup guide again from your terminal. Its private link opens a configuration session on this computer. The console runs independently of the installer terminal.</div><p class="field-hint">No credentials were saved in your browser.</p>`
  }
}

if (typeof document !== 'undefined') void initialize()
