import {renderWorkspace,taskStatus} from './workspace.js'
import {renderFirstUse} from './first-use.js'
import {chatAvailable,renderAssistantChat,unseenUpdates} from './chat.js'
import {renderFeatureWorkflow,renderMeasurementForms,submitWorkflow} from './workflow.js'
import { renderApprovalGates, renderDeliveryMeasures,renderProjectKnowledge, renderTeamOperation, submitTeamOperation, submitWikiOperation } from './delivery.js'
export const TRANSCRIPT_LIMIT = 256 * 1024
export const TRANSCRIPT_CHARACTER_LIMIT = 120_000
export function memberLoginError(code){
  const messages={provider_policy:'Your organization blocked Google sign-in. You can still open a private NesterAI invitation, or ask your operator to review the provider restriction.',login_declined:'Google sign-in was cancelled. Try again or open your private invitation.',member_not_invited:'This Google account has no active accepted invitation. Use your invited account or open a new private invitation.'}
  return Object.hasOwn(messages,code)?messages[code]:''
}
const h = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]))
export function safeUrl(value) { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : '' } catch { return '' } }
export function trustedAuthorizationUrl(value, provider) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === (provider === 'google' ? 'accounts.google.com' : 'slack.com') && !url.username && !url.password ? url.toString() : '' } catch { return '' }
}
export function renderMemberLogin({ google = false, error = '' } = {}) {
  return `<header class="pod-masthead"><div class="eyebrow">Team workspace</div><h1>Welcome back.</h1><p class="intro">Sign in with the identity on your IntentPod invitation.</p></header>${error ? `<div class="notice warn" role="status">${h(error)}</div>` : ''}<section class="card"><h2>Use your invited identity</h2>${google ? '<p class="muted">Continue with the Google account that matches your invitation. This sign-in verifies your email; connecting a calendar is a separate, optional step.</p><button class="button primary" type="button" data-login-google>Continue with Google</button><p class="request-note top-gap">Only existing invited members can sign in. Your current space or tracker membership is checked independently.</p>' : '<p class="muted">Open the private invitation your NesterAI operator shared with you. If it expired or was revoked, contact that operator for help.</p>'}<p class="request-note top-gap">You do not need to install software or configure provider credentials.</p></section>`
}
export async function startMemberLogin(request) {
  const result = await request('/auth/google/start', { method: 'POST', body: {} })
  const authorizationUrl = trustedAuthorizationUrl(result.authorizationUrl ?? result.authorizationURL, 'google')
  if (!authorizationUrl) throw new Error('Google sign-in did not return a trusted authorization URL. Contact your operator.')
  return { ...result, authorizationUrl }
}
export function createMemberState() {
  return { member: {}, projects: [], access: { status: 'unavailable', message: 'Current project access has not been verified.' }, connections: {}, capabilities: {}, requests: [], selectedProjectId: '', workspace:undefined,codeChanges:undefined,selectedTaskId:'',workspaceDrafts:{},features: [], events: [], busy: false, error: '', csrfToken: '', tab: 'transcript', calendarSkipped: false, showEvents: false, selectedEventId: '', draft: { title: '', transcript: '', meetingUrl: '', permission: false }, nonces: {}, result: null }
}
export function selectedProject(model) { return model.projects.find((project) => project.id === model.selectedProjectId) }
export function canUse(model, capability) { return model.access?.status === 'connected' && selectedProject(model)?.capabilities?.[capability] === true }
export function featureScope(feature) { return feature.scopes?.find((revision) => revision.hash === feature.currentScopeHash)?.scope ?? feature.scope }
export function canDecideFeature(model, feature, decision) { return ['approve', 'reject'].includes(decision) && canUse(model, 'read') && feature.projectId === model.selectedProjectId && Boolean(feature.currentScopeHash && featureScope(feature)) && (feature.actions?.[decision] === true || feature[decision === 'approve' ? 'canApprove' : 'canReject'] === true) }
export function mergeMemberState(model, remote) {
  const projects = Array.isArray(remote.projects) ? remote.projects : []
  const selectedProjectId = projects.some((project) => project.id === model.selectedProjectId) ? model.selectedProjectId : projects[0]?.id ?? ''
  const changed = selectedProjectId !== model.selectedProjectId || remote.access?.status !== 'connected'
  return { ...model,configurationUrl:remote.configurationUrl, member: remote.member ?? {}, projects, access: remote.access ?? { status: 'unavailable', message: 'Current project access could not be verified.' }, connections: remote.connections ?? {}, capabilities: remote.capabilities ?? {}, meetingInvitationEmail: remote.meetingInvitationEmail, requests: Array.isArray(remote.requests) ? remote.requests : [], selectedProjectId, ...(changed ? { detailsProjectId:undefined,sources:[],sourceImports:[],sourceContext:undefined,knowledgeAnswer:undefined,workspace:undefined,codeChanges:undefined,selectedTaskId:'',workspaceDrafts:{},features: [], memory: [], sources:[],sourceImports:[],sourceContext:undefined,wiki:undefined,knowledgeJobs:[],wikiCapabilities:undefined, deliveryMetrics: undefined, customer: false, roles:undefined,metricComparison:undefined,reviewRuns:[],billing:[],automationRuns:[],team:[], iterations:[], impacts:[], improvements:[], companyPractices:[], outcomeObservations:[],firstUse:null,firstUseError:'', selectedEventId: '', draft: { title: '', transcript: '', meetingUrl: '', permission: false }, nonces: {}, result: null } : {}) }
}
export function connectionPresentation(connection, configured) {
  const raw = connection?.status ?? connection?.state
  const status = ({ not_connected: 'disconnected', needs_reconnect: 'disconnected', awaiting_admin: 'awaiting_provider_approval', awaiting_operator_setup: 'pending', incomplete: configured ? 'disconnected' : 'unconfigured', error: 'unavailable' })[raw] ?? raw
  if (['connected', 'pending', 'restricted', 'unconfigured', 'awaiting_provider_approval', 'unavailable'].includes(status)) return { status, label: { connected: 'Connected', pending: 'Pending review', restricted: 'Restricted', unconfigured: 'Not configured', awaiting_provider_approval: 'Awaiting provider approval', unavailable: 'Verification unavailable' }[status], tone: status === 'connected' ? 'good' : status === 'restricted' ? 'error' : 'warn' }
  return { status: configured ? 'disconnected' : 'unconfigured', label: configured ? 'Not connected' : 'Not configured', tone: '' }
}
export function validateTranscript(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Paste a transcript or choose a text file before submitting.')
  if (new TextEncoder().encode(value).byteLength > TRANSCRIPT_LIMIT) throw new Error('Choose a transcript no larger than 256 KB.')
  if (value.length > TRANSCRIPT_CHARACTER_LIMIT) throw new Error('Use a transcript with at most 120,000 characters.')
  if (value.includes('\0')) throw new Error('Choose a plain text transcript without binary content.')
  return value
}
export async function readTranscriptFile(file) {
  if (!file || !/\.txt$/i.test(file.name)) throw new Error('Choose a .txt plain text transcript.')
  if (file.size > TRANSCRIPT_LIMIT) throw new Error('Choose a transcript no larger than 256 KB.')
  return validateTranscript(await file.text())
}
export function meetingEvent(event) {
  const start = typeof event.start === 'object' ? event.start.dateTime ?? event.start.date : event.start
  return { id: String(event.id ?? ''), title: String(event.title ?? event.summary ?? 'Calendar meeting'), meetingUrl: event.status === 'cancelled' ? '' : safeUrl(event.meetingUrl ?? event.hangoutLink ?? event.conferenceUrl ?? event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri), start: start ? String(start) : '' }
}
export function createMemberController({ request, onChange = () => {}, nonce = () => crypto.randomUUID(), initial = createMemberState() }) {
  let model = initial
  const update = (patch) => { model = { ...model, ...patch }; onChange(model); return model }
  const refresh = async () => { model = mergeMemberState(model, await request('/state')); onChange(model); return model }
  const loadFeatures = async () => {
    if (!canUse(model, 'read')) return update({ detailsProjectId:undefined,workspace:undefined,codeChanges:undefined,selectedTaskId:'',workspaceDrafts:{},features: [], memory: [], sources:[],sourceImports:[],sourceContext:undefined,wiki:undefined,knowledgeJobs:[],wikiCapabilities:undefined, deliveryMetrics: undefined, customer: false, roles:undefined,metricComparison:undefined,reviewRuns:[],billing:[],automationRuns:[],team:[], iterations:[], impacts:[], improvements:[], companyPractices:[], outcomeObservations:[] })
    const projectId = model.selectedProjectId
    update({detailsProjectId:undefined,sources:[],sourceImports:[],sourceContext:undefined,knowledgeAnswer:undefined,workspace:undefined,codeChanges:undefined,features:[],memory:[],wiki:undefined,knowledgeJobs:[],wikiCapabilities:undefined,deliveryMetrics:undefined,customer:false,roles:undefined,metricComparison:undefined,reviewRuns:[],billing:[],automationRuns:[],team:[],iterations:[],impacts:[],improvements:[],companyPractices:[],outcomeObservations:[]})
    const result = await request(`/projects/${encodeURIComponent(projectId)}/features`)
    if (model.selectedProjectId === projectId && canUse(model,'read')) update({detailsProjectId:projectId,workspace:result.workspace,policy:result.policy, features: Array.isArray(result.features) ? result.features : [],memory:result.memory??[],sources:result.sources??[],sourceImports:result.sourceImports??[],wiki:result.wiki,knowledgeJobs:result.knowledgeJobs??[],wikiCapabilities:result.capabilities,deliveryMetrics:result.metrics,customer:result.customer===true,team:result.team??[],iterations:result.iterations??[],impacts:result.impacts??[],improvements:result.improvements??[],companyPractices:result.companyPractices??[],outcomeObservations:result.outcomeObservations??[],metricComparison:result.metricComparison,roles:result.roles,reviewRuns:result.reviewRuns??[],billing:result.billing??[],automationRuns:result.automationRuns??[] })
    return model
  }
  const requireProject = (capability) => { if (!model.selectedProjectId || !canUse(model, capability)) throw new Error('Your current project access does not allow this action. Ask your operator to check project membership.') }
  const nextNonce = (kind) => { if (!model.nonces[kind]) update({ nonces: { ...model.nonces, [kind]: nonce() } }); return model.nonces[kind] }
  return {
    getState: () => model, update,
    async submitWorkspace(kind,values,{featureId,scopeHash}={}){
      requireProject('read')
      const projectId=model.selectedProjectId,key=kind==='comment'?`comment:${featureId}:${scopeHash}`:'proposal'
      if(kind==='comment'&&!model.features.some(feature=>feature.id===featureId&&feature.currentScopeHash===scopeHash))throw new Error('The task requirements changed. Review the latest scope before posting.')
      const fingerprint=JSON.stringify(values),prior=model.workspaceDrafts?.[key],storageKey=`intentpod-workspace:${model.member.email}:${projectId}:${key}`
      let retained,signature
      try{signature=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(fingerprint))),byte=>byte.toString(16).padStart(2,'0')).join('');retained=JSON.parse(sessionStorage.getItem(storageKey)??'null')}catch{}
      const eventId=prior?.fingerprint===fingerprint?prior.eventId:signature&&retained?.fingerprint===signature&&typeof retained.eventId==='string'?retained.eventId:nonce()
      try{if(signature)sessionStorage.setItem(storageKey,JSON.stringify({fingerprint:signature,eventId}))}catch{}
      update({workspaceDrafts:{...model.workspaceDrafts,[key]:{values,fingerprint,eventId}}})
      const result=await request(kind==='comment'?`/features/${encodeURIComponent(featureId)}/comments`:'/tasks',{method:'POST',body:{...values,projectId,eventId,...(kind==='comment'?{scopeHash}:{})}})
      try{sessionStorage.removeItem(storageKey)}catch{}
      if(model.selectedProjectId===projectId){const drafts={...model.workspaceDrafts};delete drafts[key];update({workspaceDrafts:drafts,...(kind==='proposal'?{selectedTaskId:result.id}:{})})}
      return result
    },
    async openSource(sourceKey,offset=0,version) {
      requireProject('read');const id=model.selectedProjectId
      update({sourceContext:undefined})
      const query=new URLSearchParams({offset:String(offset),length:'6000',...(version?{version}:{})})
      const context=await request(`/projects/${encodeURIComponent(id)}/sources/${encodeURIComponent(sourceKey)}?${query}`)
      if(model.selectedProjectId===id&&canUse(model,'read'))update({sourceContext:context})
      return model
    },
    async refresh() { await refresh(); return loadFeatures() },
    editLessonCheck(digest, criterion, skipped) {
      const key = 'lesson:' + digest
      model = { ...model, workspaceDrafts: { ...model.workspaceDrafts, [key]: { criterion, skipped } } }
      if (skipped !== undefined) onChange(model)
    },
    async addLessonCheck(projectId, featureId, digest, criterion) {
      requireProject('read')
      const suggestion = model.workspace?.lessons?.suggestions.find(item => item.featureId === featureId && item.digest === digest)
      if (model.selectedProjectId !== projectId || !suggestion) throw new Error('Refresh the board to review the current suggestion.')
      this.editLessonCheck(digest, criterion)
      await request('/projects/'+encodeURIComponent(projectId)+'/tasks/'+encodeURIComponent(featureId)+'/lesson-check',
        { method:'POST', body:{ digest, criterion } })
      if (model.selectedProjectId !== projectId) return
      const drafts = { ...model.workspaceDrafts }
      delete drafts['lesson:' + digest]
      update({ workspaceDrafts: drafts })
      await this.refresh()
    },
    /** Lesson drafts and published lessons for the selected project. Unavailable lessons simply do not show. */
    async loadLessons() {
      const projectId=model.selectedProjectId
      if(!projectId||model.customer||!canUse(model,'read'))return update({lessons:undefined})
      try{const result=await request(`/projects/${encodeURIComponent(projectId)}/lessons`);if(model.selectedProjectId===projectId)update({lessons:result})}
      catch{if(model.selectedProjectId===projectId)update({lessons:undefined})}
      return model
    },
    async decideLesson(draftId,action,content) {
      requireProject('read');const projectId=model.selectedProjectId
      await request(`/lesson-drafts/${encodeURIComponent(draftId)}`,{method:'POST',body:{projectId,action,...(content?{content}:{})}})
      return this.loadLessons()
    },
    async withdrawLesson(lessonId) {
      requireProject('read');const projectId=model.selectedProjectId
      await request(`/company-lessons/${encodeURIComponent(lessonId)}/withdraw`,{method:'POST',body:{projectId}})
      update({companyLessons:undefined});return this.loadLessons()
    },
    async setLessonSharing(enabled) {
      requireProject('read');const projectId=model.selectedProjectId
      const result=await request('/lesson-sharing',{method:'POST',body:{projectId,enabled}})
      update({companyLessons:undefined});await this.loadLessons();return result
    },
    async loadCompanyLessons() { const result=await request('/company-lessons',{method:'POST',body:{}});return update({companyLessons:Array.isArray(result.lessons)?result.lessons:[]}) },
    async selectProject(projectId) {
      if (!model.projects.some((project) => project.id === projectId)) throw new Error('Choose a project from your current access list.')
      update({ selectedProjectId: projectId, lessons:undefined, sources:[],sourceImports:[],sourceContext:undefined,knowledgeAnswer:undefined,workspace:undefined,codeChanges:undefined,selectedTaskId:'',workspaceDrafts:{},features: [], memory: [], sources:[],sourceImports:[],sourceContext:undefined,wiki:undefined,knowledgeJobs:[],wikiCapabilities:undefined, deliveryMetrics: undefined, customer: false, roles:undefined,metricComparison:undefined,reviewRuns:[],billing:[],automationRuns:[],team:[], iterations:[], impacts:[], improvements:[], companyPractices:[], outcomeObservations:[], featureNotice: '', selectedEventId: '', draft: { title: '', transcript: '', meetingUrl: '', permission: false }, nonces: {}, result: null }); return loadFeatures()
    },
    editDraft(key, value, notify = true) { model = { ...model, draft: { ...model.draft, [key]: value }, nonces: {}, result: null }; if (notify) onChange(model) },
    async loadTranscript(file) { let transcript;if(file&&/\.docx$/i.test(file.name)){requireProject('transcript');if(file.size>2*1024*1024)throw new Error('Choose a Word archive no larger than 2 MB.');const bytes=new Uint8Array(await file.arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));const result=await request('/transcripts/extract',{method:'POST',body:{projectId:model.selectedProjectId,filename:file.name,base64:btoa(binary)}});transcript=validateTranscript(result.transcript)}else transcript=await readTranscriptFile(file); update({ draft: { ...model.draft, transcript }, nonces: {}, result: null }); return model },
    async submitTranscript() {
      requireProject('transcript'); const transcript = validateTranscript(model.draft.transcript)
      const result = await request('/transcripts', { method: 'POST', body: { projectId: model.selectedProjectId, title: model.draft.title.trim() || undefined, transcript, nonce: nextNonce('transcript') } })
      update({ result: { kind: 'transcript', ...result } }); return result
    },
    async submitMeeting() {
      requireProject('meeting')
      const url = safeUrl(model.draft.meetingUrl)
      if (!url || new URL(url).protocol !== 'https:') throw new Error('Enter the meeting’s HTTPS join link.')
      if (model.draft.permission !== true) throw new Error('Confirm that you have the host’s permission to invite the meeting bot.')
      const result = await request('/meetings', { method: 'POST', body: { projectId: model.selectedProjectId, title: model.draft.title.trim() || 'Project meeting', meetingUrl: url, ...(model.selectedEventId ? { calendarEventId: model.selectedEventId } : {}), hostPermissionConfirmed: true, nonce: nextNonce('meeting') } })
      update({ result: { kind: 'meeting', ...result } }); return result
    },
    async requestConnection(provider, message = '') {
      if (!model.capabilities.requestConnections) throw new Error('Connection requests are not available for this member session.')
      const result = await request(`/connections/${provider}/request`, { method: 'POST', body: { message } }); await refresh(); return result
    },
    async beginConnection(provider) { return request(provider === 'google' ? '/google/start' : '/slack/start', { method: 'POST', body: provider === 'google' ? {} : { mode: model.capabilities.slackInstall === true ? 'install' : 'request' } }) },
    async loadEvents() {
      const timeMin = new Date().toISOString(), timeMax = new Date(Date.now() + 14 * 86400000).toISOString()
      const result = await request(`/google/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`)
      update({ events: (result.events ?? result.items ?? []).map(meetingEvent), showEvents: true, calendarSkipped: false }); return model
    },
    selectEvent(eventId) {
      const event = model.events.find((item) => item.id === eventId)
      if (!event || !event.meetingUrl) throw new Error('This event has no supported meeting join link. Paste a meeting URL instead.')
      update({ selectedEventId: event.id, tab: 'meeting', draft: { ...model.draft, title: event.title, meetingUrl: event.meetingUrl, permission: false }, result: null, nonces: {} }); return model
    },
    async disconnectGoogle() { await request('/google/disconnect', { method: 'POST', body: {} }); update({ events: [], showEvents: false, selectedEventId: '' }); return refresh() },
    async decideFeature(featureId, decision, reason = '') {
      const feature = model.features.find((item) => item.id === featureId)
      if (!feature || !canDecideFeature(model, feature, decision)) throw new Error('This scope decision is not available for your current project and role. Refresh progress before retrying.')
      if (decision === 'reject' && !reason.trim()) throw new Error('Explain which part of this scope needs to change before rejecting it.')
      const result = await request(`/features/${encodeURIComponent(featureId)}/${decision}`, { method: 'POST', body: { projectId: feature.projectId, scopeHash: feature.currentScopeHash, ...(reason.trim() ? { reason: reason.trim() } : {}) } })
      await loadFeatures(); update({ featureNotice: decision === 'approve' ? 'Scope approval recorded. Feature progress below reflects the current server state.' : 'Scope rejection recorded. Your feedback was submitted with this scope revision.' }); return result
    }
  }
}

function badge(presentation) { return `<span class="badge ${presentation.tone ?? ''}"><span class="badge-dot" aria-hidden="true"></span>${h(presentation.label)}</span>` }
function link(url, label, css = 'button') { const safe = safeUrl(url); return safe ? `<a class="${css}" href="${h(safe)}" target="_blank" rel="noopener noreferrer">${h(label)} ↗</a>` : '' }
function projectSelect(model) { return `<div class="field"><label for="project">Knowledge base or project</label><select id="project" data-project ${model.busy || !model.projects.length ? 'disabled' : ''}>${model.projects.length ? model.projects.map((project) => `<option value="${h(project.id)}" ${project.id === model.selectedProjectId ? 'selected' : ''}>${h(project.name ?? project.id)}</option>`).join('') : '<option value="">No accessible projects</option>'}</select></div>` }
function connectionTiles(model) {
  const enabled=model.capabilities.enabled,showMeetings=!enabled||enabled.includes('meetings'),showSlack=!enabled||enabled.includes('development')||model.capabilities.slackConfigured
  const slack = connectionPresentation(model.connections.slack, model.capabilities.slackConfigured), google = connectionPresentation(model.connections.google, model.capabilities.googleConfigured)
  const pendingSlack = model.requests.find((request) => request.provider === 'slack' && ['pending', 'operator_reviewed', 'awaiting_provider_approval', 'awaiting_admin'].includes(request.status))
  const request = (provider) => model.capabilities.requestConnections ? `<button class="button" type="button" data-request="${provider}">Request operator help</button>` : ''
  const slackNativeRequest = model.connections.slack?.requestUrl ?? model.connections.slack?.handoffUrl
  const slackAction = slack.status === 'connected' ? link(model.connections.slack?.url ?? model.connections.slack?.workspaceUrl, 'Open Slack') : model.capabilities.slackInstall === true ? '<button class="button" type="button" data-connect="slack">Open allowed installation attempt</button><small>Your operator permits this attempt. Slack organization approval is still required.</small>' : pendingSlack ? `<span class="request-note">${h(pendingSlack.status === 'pending' ? 'Your request is recorded for operator review.' : 'Your operator reports a provider request is awaiting approval.')}</span>` : ['awaiting_provider_approval', 'restricted'].includes(slack.status) ? `${link(slackNativeRequest, 'Open Slack request page')}${request('slack')}` : model.capabilities.slackConfigured ? `<div class="connection-row"><button class="button" type="button" data-connect="slack">Check Slack identity</button>${request('slack')}</div>` : request('slack')
  return `<div class="capabilities">${showSlack?`<section class="capability"><span class="capability-icon slack" aria-hidden="true">#</span><h3>Slack</h3>${badge(slack)}<p>${h(model.connections.slack?.message ?? model.connections.slack?.reason ?? 'Follow your team’s decisions and delivery updates in Slack. Access depends on your organization’s Slack policy.')}</p>${slackAction}</section>`:''}
  ${showMeetings?`<section class="capability"><span class="capability-icon calendar" aria-hidden="true">G</span><h3>Your Google Calendar</h3>${model.calendarSkipped && google.status !== 'connected' ? badge({ label: 'Skipped · optional', tone: '' }) : badge(google)}<p>${h(model.connections.google?.message ?? model.connections.google?.reason ?? 'Optionally choose a meeting from your calendar. NesterAI only receives the event you explicitly submit; connecting does not enable automatic attendance.')}</p>${google.status === 'connected' ? `${model.connections.google?.email ? `<small>Connected account: ${h(model.connections.google.email)}</small>` : ''}<div class="connection-row"><button class="button" type="button" data-action="events">Choose a meeting</button><button class="button ghost" type="button" data-action="disconnect-google">Disconnect</button></div>` : model.capabilities.googleConfigured ? `<div class="connection-row"><button class="button" type="button" data-connect="google">Connect my calendar</button><button class="button ghost" type="button" data-action="skip-calendar">Skip for now</button></div>` : `${request('google')}<button class="button ghost" type="button" data-action="skip-calendar">Skip for now</button>`}</section>`:''}
  <section class="capability"><span class="capability-icon" aria-hidden="true">↗</span><h3>Project access</h3>${badge({ label: canUse(model, 'read') ? 'Access verified' : model.access.status === 'unavailable' ? 'Verification unavailable' : 'Restricted', tone: canUse(model, 'read') ? 'good' : 'warn' })}<p>${h(model.access.message ?? 'Project membership is checked live before protected actions. An invitation does not replace board permissions.')}</p><button class="button" type="button" data-action="refresh">Check access again</button></section></div>`
}
function calendarEvents(model) {
  if (!model.showEvents) return ''
  return `<section class="calendar-panel" aria-label="Your calendar meetings"><div class="card-heading"><div><h3>Choose one meeting</h3><p class="muted">Upcoming events from your connected calendar. Selection fills the form; it does not invite a bot.</p></div><button type="button" class="button ghost" data-action="close-events">Close</button></div>${model.events.length ? `<ul class="event-list">${model.events.map((event) => `<li class="event-row"><input type="radio" name="calendar-event" id="event-${h(event.id)}" data-event="${h(event.id)}" ${model.selectedEventId === event.id ? 'checked' : ''} ${!event.meetingUrl ? 'disabled' : ''}><label for="event-${h(event.id)}"><strong>${h(event.title)}</strong><small>${h(event.start ? new Date(event.start).toLocaleString() : 'Time unavailable')}${!event.meetingUrl ? ' · No meeting join link' : ''}</small></label></li>`).join('')}</ul>` : '<div class="empty">No events were returned for the next two weeks. You can still paste an explicit meeting link below.</div>'}</section>`
}
export function submissionNotice(result) {
  if (!result) return ''
  if (result.kind === 'transcript') return `<div class="notice" role="status"><strong>Transcript queued.</strong> ${h(result.message ?? 'NesterAI received the project transcript for processing. This does not establish that a feature has been created or approved.')}</div>`
  if (result.status === 'scheduled') return `<div class="notice" role="status"><strong>Meeting attendance scheduled.</strong> ${result.joinAt ? `Requested join time: ${h(new Date(result.joinAt).toLocaleString())}. ` : ''}${h(result.message ?? 'The provider accepted a future request. Attendance still depends on the meeting and host admission.')}</div>`
  if (result.status === 'uncertain') return `<div class="notice warn" role="status"><strong>Meeting request outcome needs verification.</strong> ${h(result.message ?? 'The provider did not confirm the result. Keep this request and ask your operator to verify it before submitting another.')}</div>`
  return `<div class="notice" role="status"><strong>${result.status === 'created' ? 'Bot request created.' : 'Meeting request queued.'}</strong> ${h(result.message ?? 'The provider request does not confirm attendance. The host may still need to admit the bot; check the meeting dashboard for actual state.')}</div>`
}
function shareContext(model) {
  const project = selectedProject(model), transcriptAllowed = canUse(model, 'transcript'), meetingAllowed = canUse(model, 'meeting')
  const invitationEmail = model.connections.meetings?.invitationEmail ?? model.meetingInvitationEmail ?? model.connections.google?.installationInvitationEmail
  return `<section id="share" class="card"><div class="card-heading"><div><h1>Bring your meeting into the project</h1><p class="muted">Share a transcript or explicitly invite NesterAI to one meeting.</p></div><span class="badge">${h(project?.name ?? 'Select a project')}</span></div>${invitationEmail ? `<div class="notice"><strong>Your installation’s meeting invitation address</strong><div class="invite-line"><code>${h(invitationEmail)}</code><button class="button small" type="button" data-copy="${h(invitationEmail)}">Copy address</button></div><small>Use your organization’s invitation policy. A sent invitation does not confirm attendance.</small></div>` : ''}${calendarEvents(model)}<div class="tabs" role="tablist" aria-label="Share meeting context"><button type="button" role="tab" id="transcript-tab" aria-controls="share-panel" aria-selected="${model.tab === 'transcript'}" data-tab="transcript">Paste or upload transcript</button><button type="button" role="tab" id="meeting-tab" aria-controls="share-panel" aria-selected="${model.tab === 'meeting'}" data-tab="meeting">Add a meeting link</button></div><div id="share-panel" role="tabpanel" aria-labelledby="${model.tab === 'meeting' ? 'meeting-tab' : 'transcript-tab'}">${model.result ? submissionNotice(model.result) : ''}<form data-submit-context><div class="fields"><div class="field"><label for="context-title">Meeting title <small>Optional for transcripts</small></label><input id="context-title" data-draft="title" value="${h(model.draft.title)}" maxlength="300" placeholder="Project planning"></div>${model.tab === 'transcript' ? `<div class="field"><label for="transcript">Transcript</label><textarea id="transcript" data-draft="transcript" rows="7" placeholder="Paste the discussion you want NesterAI to use…" ${!transcriptAllowed ? 'disabled' : ''}>${h(model.draft.transcript)}</textarea><small>Plain text, up to 120,000 characters and 256 KB. Submitted only to the selected project.</small></div><div class="field"><label for="transcript-file">Or choose a .txt or .docx file</label><input id="transcript-file" type="file" accept=".txt,.docx,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document" data-transcript-file ${!transcriptAllowed ? 'disabled' : ''}></div>` : `<div class="field"><label for="meeting-url">Meeting join URL</label><input id="meeting-url" data-draft="meetingUrl" type="url" value="${h(model.draft.meetingUrl)}" placeholder="https://meet.google.com/…" required ${!meetingAllowed ? 'disabled' : ''}><small>One explicit meeting. Your personal calendar is never enrolled in automatic attendance.</small></div><label class="inline-option"><input type="checkbox" data-draft-permission ${model.draft.permission ? 'checked' : ''} ${!meetingAllowed ? 'disabled' : ''}><span>I have the host’s permission to invite NesterAI to this meeting and share its transcript with this project.</span></label>`}</div><div class="actions"><button class="button primary" type="submit" ${!(model.tab === 'transcript' ? transcriptAllowed : meetingAllowed) || model.busy ? 'disabled' : ''}>${model.tab === 'transcript' ? 'Submit transcript' : 'Request meeting attendance'}</button><small>Project: <strong>${h(project?.name ?? 'No project selected')}</strong></small></div>${!(model.tab === 'transcript' ? transcriptAllowed : meetingAllowed) ? '<div class="notice warn">This action is unavailable for your current project access. Check access again or contact your operator.</div>' : ''}</form></div></section>`
}
function featureProgress(model) {
  let scopeDecisions = false
  const rows = model.features.map((feature) => {
    const scope = featureScope(feature), approve = canDecideFeature(model, feature, 'approve'), reject = canDecideFeature(model, feature, 'reject')
    const start = !model.customer && model.workspace?.taskStarts?.find(item=>item.featureId===feature.id)
    const inPlan = !model.customer && model.workspace && feature.plan && feature.state==='awaiting_approval'
    const canStartPlan = inPlan && model.workspace?.planStarts?.some(item=>item.planId===feature.plan.id)
    if (approve || reject || inPlan || start) scopeDecisions = true
    if (inPlan || start) {
      const review = start ? `${renderTaskReview(model,start.task,new Map(model.features.map(f=>[f.id,featureScope(f)?.title ?? f.title ?? f.id])),{expanded:true})}<p>This approval authorizes the listed access and queues Sarah to build this task.</p><button class="button primary" type="button" data-start-feature="${h(feature.id)}" data-project-id="${h(model.selectedProjectId)}" data-review-digest="${h(start.digest)}">Approve design and build</button>` :
        canStartPlan ? '<p>This task is part of a plan. Review the design once to start all its tasks.</p><button class="board-action review-action" type="button" data-board-dialog="board-plan-dialog">Review and build</button>' : '<p>This task follows its project plan. Check the plan status on the board.</p>'
      const feedback = reject ? `<details class="advanced"><summary>Request a scope change</summary><label for="reject-${h(feature.id)}">What needs to change?</label><textarea id="reject-${h(feature.id)}" rows="2" maxlength="2000"></textarea><button class="button" type="button" data-feature-decision="reject" data-feature-id="${h(feature.id)}">Reject with feedback</button></details>` : ''
      return `<li class="feature-row"><div class="feature-content">${review}${feedback}${renderFeatureWorkflow(feature)}</div></li>`
    }
    const title = model.taskDetail ? '' : `<strong>${h(feature.title ?? scope?.title ?? feature.id)}</strong>`
    const content = `${title}${feature.updatedAt ? `<p>Updated ${h(new Date(feature.updatedAt).toLocaleString())}</p>` : ''}${feature.message ? `<p>${h(feature.message)}</p>` : ''}${renderApprovalGates(feature)}${renderFeatureWorkflow(feature)}${(approve || reject) && scope ? `<details class="advanced" open><summary>Review the proposed scope</summary><p class="top-gap">${h(scope.description)}</p>${scope.acceptanceCriteria?.length ? `<ul class="scope-criteria">${scope.acceptanceCriteria.map((criterion) => `<li>${h(criterion)}</li>`).join('')}</ul>` : ''}<small>Approval applies only to this scope revision. The service checks your current membership and role again.</small>${reject ? `<div class="field top-gap"><label for="reject-${h(feature.id)}">Feedback if rejecting</label><textarea id="reject-${h(feature.id)}" data-feature-reason="${h(feature.id)}" rows="2" maxlength="2000" placeholder="What needs to change in this scope?"></textarea></div>` : ''}<div class="actions">${approve ? `<button class="button primary" type="button" data-feature-decision="approve" data-feature-id="${h(feature.id)}">${feature.gates?'Queue Sarah':'Approve this scope and queue Sarah'}</button>` : ''}${reject ? `<button class="button" type="button" data-feature-decision="reject" data-feature-id="${h(feature.id)}">Reject with feedback</button>` : ''}</div></details>` : ''}`
    if (!content && model.taskDetail) return ''
    const stateBadge = model.taskDetail ? '' : `<span class="badge">${h(String(feature.state ?? feature.status ?? 'State unavailable').replace(/_/g, ' '))}</span>`
    return `<li class="feature-row"><div class="feature-content">${content}</div>${stateBadge}</li>`
  }).join('')
  if (model.taskDetail && !rows && !model.featureNotice) return ''
  if (model.taskDetail) return `<div class="task-decisions">${model.featureNotice?`<p class="notice good" role="status">${h(model.featureNotice)}</p>`:''}<ul class="feature-list">${rows}</ul></div>`
  return `<section id="progress" class="card"><div class="card-heading"><div><h2>Decisions and actions</h2><p class="muted">Current delivery state for the selected project.</p></div><span class="read-only">${scopeDecisions ? 'Scope decisions available' : 'Read only'}</span></div>${model.featureNotice ? `<div class="notice good" role="status">${h(model.featureNotice)}</div>` : ''}${model.features.length ? `<ul class="feature-list">${rows}</ul>` : `<div class="empty">${canUse(model, 'read') ? 'No features were returned for this project. NesterAI proposes work after it processes project context.' : 'Feature progress is unavailable until your current project membership can be verified.'}</div>`}</section>`
}
export function providerHandoff(request) {
  const safe = safeUrl(request.handoffUrl)
  if (!safe) return { url: '', native: false }
  const host = new URL(safe).hostname
  return { url: safe, native: request.provider === 'slack' ? host === 'slack.com' || host.endsWith('.slack.com') : request.provider === 'google' && host === 'accounts.google.com' }
}

function requestsView(model) {
  const labels = { pending: 'Pending operator review', operator_reviewed: 'Reviewed by operator', awaiting_admin: 'Awaiting provider approval', approved: 'Operator reviewed · provider verification required', awaiting_provider_approval: 'Awaiting provider approval', declined: 'Declined', resolved: 'Verified resolution' }
  return `<section id="requests" class="card"><div class="card-heading"><div><h2>Your connection requests</h2><p class="muted">Saved requests and their current review status.</p></div></div>${model.requests.length ? `<ul class="request-list">${model.requests.map((request) => `<li class="request-row"><div><strong>${h(request.provider ?? request.kind ?? 'Connection')} access</strong><p>${h(request.message ?? '')}</p>${providerHandoff(request).url ? `${link(providerHandoff(request).url, providerHandoff(request).native ? 'Open provider request page' : 'Open recorded IntentPod request', 'button small')}<p>${providerHandoff(request).native ? 'This opens the provider. A saved IntentPod request does not confirm a provider submission or approval.' : 'This is an IntentPod review record, not a submitted request to the provider.'}</p>` : ''}</div><span class="badge ${request.status === 'resolved' ? 'good' : 'warn'}">${h(labels[request.status] ?? request.status ?? 'Pending operator review')}</span></li>`).join('')}</ul>` : '<div class="empty">No requests have been recorded. If your organization needs approval to connect a provider, request operator help above.</div>'}</section>`
}
const pageNames={overview:'Overview',chat:'Chat',share:'Share meeting context',knowledge:'Knowledge and notes',board:'Project board',attention:'Needs your attention',agents:'Agents',requests:'Accounts and requests','telegram-link':'Link Telegram','first-use':'First-use tests'}
function pageAvailable(model,page){
 const enabled=model.capabilities.enabled,project=selectedProject(model)
 if(['board','agents','attention'].includes(page))return (!enabled||enabled.includes('development'))&&project?.capabilities?.development!==false&&(page==='board'||!model.customer)
 if(page==='share')return !enabled||enabled.includes('meetings')
 if(page==='telegram-link')return !enabled||enabled.includes('development')||!!model.telegramLinkCode
 if(page==='first-use')return !!project&&!model.customer
 if(page==='chat')return chatAvailable(model)
 return Object.hasOwn(pageNames,page)
}
const providerNames=new Map(Object.entries({
 pod:'IntentPod',portal:'Member portal',mcp:'External board via MCP',huly:'Huly',jira:'Jira',space:'Space',
 telegram:'Telegram',slack:'Slack',teams:'Microsoft Teams',whatsapp:'WhatsApp'
}))
function overview(model){
 const project=selectedProject(model)
 if(!project||!canUse(model,'read'))return '<section class="card" id="overview"><h1>Overview</h1></section>'
 const space=project.kind==='space',loaded=model.detailsProjectId===project.id
 const development=!space&&pageAvailable(model,'board'),knowledge=project.capabilities.knowledge!==false
 const tasks=model.features.filter(task=>task.projectId===project.id&&(!model.customer||['accepted','released'].includes(task.state)))
 const pages=model.wiki?.pages??[]
 const facts=[]
 if(!space&&project.board?.provider)facts.push(['Project board',providerNames.get(project.board.provider)??project.board.provider])
 if(!model.customer&&project.updateProvider)facts.push(['Project updates',providerNames.get(project.updateProvider)??project.updateProvider])
 if(!model.customer&&project.baseBranch)facts.push(['Base branch',project.baseBranch])
 if(loaded&&!model.customer){
  for(const iteration of model.iterations??[])if(iteration.state==='active')facts.push(['Current iteration',iteration.title])
 }
 if(loaded&&knowledge){
  facts.push(['Knowledge base',`${pages.length} wiki ${pages.length===1?'page':'pages'} · ${model.sources.length} ${model.sources.length===1?'source':'sources'}`])
 }
 const factList=facts.length?`<dl class="project-facts">${facts.map(([label,value])=>`<div><dt>${h(label)}</dt><dd>${h(value)}</dd></div>`).join('')}</dl>`:''
 const heading=`<header class="pod-masthead"><p class="eyebrow">${space?'Shared knowledge base':'Project overview'}</p><h1>${h(project.name??project.id)}</h1></header>`
 let activity=''
 if(loaded&&development){
  const changed=task=>Date.parse(task.updatedAt??task.releasedAt??task.acceptedAt??task.createdAt)||0
  const recent=tasks.sort((a,b)=>changed(b)-changed(a)).slice(0,4)
  const rows=recent.map(task=>{
   const title=task.title??featureScope(task)?.title??task.id
   const label=model.workspace&&!model.customer?`<a href="#board/${encodeURIComponent(task.id)}">${h(title)}</a>`:h(title)
   return `<li><strong>${label}</strong><span>${h(taskStatus(task,model.workspace??{}))}</span></li>`
  }).join('')
  const empty=model.customer?'No accepted or released work to show yet.':'No tasks yet. Propose the first task on the project board.'
  activity=`<section class="overview-activity"><h2>${model.customer?'Delivered work':'Latest tasks'} <small>${tasks.length} total</small></h2>${rows?`<ul>${rows}</ul>`:`<p class="muted">${empty}</p>`}</section>`
 }else if(loaded&&knowledge){
  const recent=[...pages].sort((a,b)=>(Date.parse(b.updatedAt)||0)-(Date.parse(a.updatedAt)||0)).slice(0,4)
  activity=`<section class="overview-activity"><h2>Latest wiki pages</h2>${recent.length?`<ul>${recent.map(page=>`<li><a href="#knowledge/${encodeURIComponent(page.id)}">${h(page.title)}</a></li>`).join('')}</ul>`:'<p class="muted">No wiki pages have been compiled yet.</p>'}</section>`
 }
 return `<section class="project-overview" id="overview">${heading}<div class="card overview-body">${factList}${activity}</div></section>`
}
function renderPlanStarts(model) {
  if (model.customer) return ''
  return (model.workspace?.planStarts ?? []).map(plan => {
    const titles = new Map(plan.tasks.map(task => [task.id, task.title ?? model.features.find(f => f.id === task.id)?.title ?? task.id]))
    const designs = new Set(plan.tasks.flatMap(task=>(task.design??[]).map(a=>a.content)).filter(Boolean))
    const grants = plan.tasks.map(task=>task.access)
    const sharedGrant = grants.length && grants.every(grant=>JSON.stringify(grant)===JSON.stringify(grants[0])) ? grants[0] : undefined
    const designOverview = designs.size === 1 ? `<details class="review-design" open><summary>Proposed design</summary><p class="preserve-lines">${h([...designs][0])}</p></details>` : ''
    const accessOverview = sharedGrant ? '<h4>Access for these tasks</h4>'+renderGrant(sharedGrant) : '<p>Review the access for each task below.</p>'
    return `<section class="plan-review"><h3>${h(plan.title)}</h3><p class="muted">Revision ${h(plan.revision)} · ${h(plan.taskCount)} tasks</p><p>This approval queues the plan and authorizes the access listed for each task. Sarah starts ready tasks as capacity and prerequisites allow.</p>${designOverview}${accessOverview}${plan.tasks.map(task=>renderTaskReview(model,task,titles)).join('')}<div class="review-submit"><button class="button primary" type="button" data-start-plan="${h(plan.planId)}" data-project-id="${h(model.selectedProjectId)}" data-review-digest="${h(plan.digest)}">Approve design and build</button></div></section>`
  }).join('')
}
function renderGrant(access) {
  return access ? `<dl class="review-grant"><dt>Repositories</dt><dd>${h(access.repositories.join(', '))}</dd><dt>Actions</dt><dd>${h(access.actions.join(', '))}</dd><dt>Other systems</dt><dd>${h(access.systems.join(', ') || 'None')}</dd><dt>Spending limit</dt><dd>${h(new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:6}).format(access.maxCostMicros / 1e6))} per assignment</dd></dl>` : '<p>No metered access grant is attached to this task.</p>'
}
function renderTaskReview(model,task,titles,{expanded=false}={}) {
  const feature = model.features.find(f => f.id === task.id && f.currentScopeHash === task.scopeHash)
  const scope = feature && featureScope(feature)
  const design = task.design ?? (scope?.artifacts ?? []).filter(a => a.kind === 'design')
  const implementation = task.implementationPlan ?? (scope?.artifacts ?? []).filter(a => a.kind === 'plan')
  const criteria = task.acceptanceCriteria ?? scope?.acceptanceCriteria ?? []
  const access = task.access
  const suggested = !expanded && model.workspace?.lessons?.suggestions.some(item=>item.featureId===task.id && item.scopeHash===task.scopeHash && !model.workspaceDrafts?.['lesson:'+item.digest]?.skipped)

  return `<details class="review-task" ${expanded?'open':''}><summary>${h(titles.get(task.id) ?? task.title ?? task.id)}${suggested?' · Suggested check':''}</summary><p>${h(task.description ?? scope?.description)}</p>${task.constraints?.length?`<h4>Constraints</h4><ul>${task.constraints.map(c=>`<li>${h(c)}</li>`).join('')}</ul>`:''}${task.repositoryRevision?`<p>Repository revision <code>${h(task.repositoryRevision)}</code></p>`:''}${[...design,...implementation].map(a => `<h4>${h(a.title)}</h4><p class="preserve-lines">${h(a.content)}</p>`).join('')}${criteria.length?`<h4>Acceptance checks</h4><ul>${criteria.map(c => `<li>${h(c)}</li>`).join('')}</ul>`:''}${task.dependsOn?.length?`<p>Depends on ${h(task.dependsOn.map(id => titles.get(id) ?? id).join(', '))}</p>`:''}${renderGrant(access)}${expanded?'':`<a href="#board/${encodeURIComponent(task.id)}">${suggested?'Review suggested check':'Open task details'}</a>`}</details>`
}
export function renderMemberHtml(model,requestedPage='overview'){
 const page=pageAvailable(model,requestedPage)?requestedPage:'overview'
 const pages={
  overview:()=>overview(model),board:()=>renderWorkspace(model,featureProgress,'board',{picker:projectSelect(model),planReview:renderPlanStarts(model)})+(model.customer?renderTeamOperation(model):''),
  attention:()=>renderWorkspace(model,featureProgress,'attention')||featureProgress(model),
  agents:()=>renderWorkspace(model,featureProgress,'agents')+renderTeamOperation(model)+renderDeliveryMeasures(model)+renderMeasurementForms(model),
  share:()=>shareContext(model),knowledge:()=>renderProjectKnowledge(model),chat:()=>renderAssistantChat(model),
  requests:()=>'<h1>Accounts and requests</h1>'+connectionTiles(model)+(pageAvailable(model,'telegram-link')?'<p><a href="#telegram-link">Link your Telegram account</a></p>':'')+requestsView(model),'telegram-link':()=>renderTelegramIdentity(model),'first-use':()=>renderFirstUse(model)
 }
 const boardToolbar = page === 'board' && model.workspace && !model.customer
 return `${boardToolbar?'':`<div class="member-context">${projectSelect(model)}<span class="identity">${h(model.member.email??'')}</span></div>`}${model.error?`<div class="notice error" role="alert">${h(model.error)}</div>`:''}<fieldset class="member-fields" ${model.busy?'disabled':''}>${!model.projects.length?'<div class="notice warn"><strong>No project access is available.</strong> Contact the operator who invited you.</div>':''}${pages[page]()||`<section class="card"><h2>${pageNames[page]}</h2><p>Select an accessible project to use this view.</p></section>`}<div class="actions"><button class="button ghost" type="button" data-action="refresh">Refresh current access and progress</button><button class="button ghost" type="button" data-action="logout">Sign out</button></div></fieldset>`
}
export function renderTelegramIdentity(model){
 if(model.capabilities.enabled&&!model.capabilities.enabled.includes('development')&&!model.telegramLinkCode)return ''
 return `<section class="card" id="telegram-link"><h1>Use Telegram for project work</h1><p class="muted">Personal brainstorming needs no email. To use project knowledge and work with Sarah, send /link to your Pod bot and confirm its code here. This binds Telegram to your signed-in identity; it does not add project access or approve work.</p>${model.telegramLinked?'<p class="notice good" role="status">Telegram identity linked. Return to the bot and use /projects to continue your saved brief.</p>':`<form data-telegram-link><label>Telegram link code<input name="code" value="${h(model.telegramLinkCode??'')}" required pattern="[a-f0-9]{40}" minlength="40" maxlength="40" autocomplete="off" spellcheck="false"></label><p class="muted">Link only the code shown in your own private chat with this Pod’s bot.</p><button class="button primary" type="submit">Link Telegram to my account</button></form>`}</section>`
}

let controller, csrfToken = '', calendarPoll, toastTimer
async function api(path, options = {}) {
  const headers = { ...options.headers }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.method && options.method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken
  const response = await fetch(`/api/member${path}`, { credentials: 'same-origin', ...options, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) })
  let result; try { result = await response.json() } catch { throw new Error('The member service returned an incomplete response. Retry or contact your operator.') }
  if (!response.ok) throw new Error(result.message ?? result.error ?? `This action could not be completed (${response.status}).`)
  return result
}
function selectTaskTab(tab, focus=false) {
  for (const item of tab.parentElement.querySelectorAll('[data-task-tab]')) {
    const selected=item===tab
    item.setAttribute('aria-selected',String(selected))
    item.tabIndex=selected?0:-1
    document.getElementById(item.getAttribute('aria-controls')).hidden=!selected
  }
  if (focus) tab.focus()
}

let threadLength=0
function paint(model) { const settings=document.getElementById('workspace-settings');if(settings){const local=['127.0.0.1','localhost','[::1]'].includes(location.hostname),url=safeUrl(model.configurationUrl);settings.hidden=!(local&&url);if(url)settings.href=url}
 document.querySelector('.sidebar').hidden=false
 const requested=location.hash.slice(1).split('/')[0]
 const page=pageAvailable(model,requested)?requested:'overview'
 const oldDetail=document.getElementById('task-detail')
 const activeSection=oldDetail?.dataset.detailId===model.selectedTaskId ? oldDetail?.querySelector('[data-task-tab][aria-selected="true"]')?.id : null
 const chatInput=document.getElementById('chat-message'),chatDraft=chatInput?.value??model.chat?.draft??'',chatFocused=document.activeElement===chatInput
 document.getElementById('member-app').innerHTML=renderMemberHtml(model,page)
 const nextChatInput=document.getElementById('chat-message');if(nextChatInput){nextChatInput.value=chatDraft;if(chatFocused||model.chat?.refocus)nextChatInput.focus()}
 if(activeSection){const tab=document.getElementById(activeSection);if(tab)selectTaskTab(tab)}
 const sheet = document.getElementById('board-task-sheet')
 if (sheet) {
  const properties=sheet.querySelector('.issue-properties')
  if(properties)properties.open=oldDetail?.dataset.detailId===model.selectedTaskId ? oldDetail.querySelector('.issue-properties')?.open ?? true : window.matchMedia('(min-width: 850px)').matches
  sheet.showModal()
 }
 document.getElementById('member-app').dataset.page=page
 const log=document.querySelector('.kn-thread'),length=page==='chat'?1000+(model.chat?.entries?.length??0)*2+(model.chat?.pending?1:0):(model.knowledgeThread?.length??0)+(model.busy?1:0)
 if(log&&length!==threadLength)log.scrollTop=log.scrollHeight
 threadLength=length
 for(const item of document.querySelectorAll('.sidebar nav a[href^="#"]')){
  const key=item.hash.slice(1)
  item.hidden=!pageAvailable(model,key)
  if(key===page)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current')
  if(key==='chat'){
   const count=page==='chat'?0:unseenUpdates(model);let dot=item.querySelector('.nav-dot')
   if(count&&!dot){dot=document.createElement('span');dot.className='nav-dot';item.append(dot)}
   if(dot){if(count)dot.textContent=String(Math.min(count,9))+(count>9?'+':''),dot.setAttribute('aria-label',count===1?'1 new update':count+' new updates');else dot.remove()}
  }
 }
 const enabled=model.capabilities.enabled;for(const element of document.querySelectorAll('.sidebar-footer [data-pod-capability]'))element.hidden=!!enabled&&!enabled.includes(element.dataset.podCapability) }
function toast(message, tone = 'success') {
  const target = document.getElementById('toast'), labels = {success:'Success',info:'Information',warning:'Attention',error:'Error'}
  if (!Object.hasOwn(labels, tone)) tone = 'info'
  target.dataset.tone = tone
  target.setAttribute('role', tone === 'error' ? 'alert' : 'status')
  target.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite')
  target.textContent = `${labels[tone]}: ${message}`
  target.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { target.hidden = true }, 4500)
}
/** Searches every project the member can open with the question already asked on the knowledge page. */
/** Adds a question and its reply to the knowledge conversation, which survives project switches. */
async function askKnowledge(question,scope,followUp=false){
  const state=controller.getState(),project=state.projects.find(item=>item.id===state.selectedProjectId),projectId=state.selectedProjectId,projectName=project?.name??projectId
  const add=message=>controller.update({knowledgeThread:[...(controller.getState().knowledgeThread??[]),{id:crypto.randomUUID(),...message}].slice(-40)})
  add({role:'user',question,scope,projectId,projectName,...(followUp?{followUp:true}:{})})
  if(scope==='all'){const result=await api('/prior-work',{method:'POST',body:{question}});add({role:'prior',question,projectId,result});return}
  const result=await api(`/projects/${encodeURIComponent(projectId)}/answer`,{method:'POST',body:{question}})
  add({role:'project',question,projectId,projectName,result})
}
const chatSeenKey=()=>'intentpod-chat-seen:'+(controller.getState().member?.email??'')
function readChatSeen(){try{return localStorage.getItem(chatSeenKey())??''}catch{return ''}}
/** Marks updates as read once the member is looking at the chat. */
function markChatSeen(){
  const chat=controller.getState().chat,latest=chat?.entries?.at(-1)?.at
  if(!latest||document.getElementById('member-app')?.dataset.page!=='chat'||document.visibilityState!=='visible'||chat.seenAt>=latest)return
  try{localStorage.setItem(chatSeenKey(),latest)}catch{}
  controller.update({chat:{...chat,seenAt:latest}})
}
/** Loads the member's assistant conversation once; later turns append locally. */
async function loadChat(){
  const chat=controller.getState().chat
  if(chat?.loaded!==undefined){markChatSeen();return}
  controller.update({chat:{entries:[],loaded:false,seenAt:readChatSeen()}})
  try{const result=await api('/chat');controller.update({chat:{...controller.getState().chat,entries:result.entries??[],loaded:true}})}
  catch(error){controller.update({chat:{...controller.getState().chat,entries:[],loaded:true,error:error.message}})}
  markChatSeen()
}
/** Picks up project updates and Sarah's questions without disturbing a message in progress. */
async function refreshChat(){
  const before=controller.getState().chat
  if(!chatAvailable(controller.getState())||before?.pending||before?.loaded===false)return
  try{
    const result=await api('/chat'),current=controller.getState().chat??{loaded:true,seenAt:readChatSeen()}
    if(current.pending)return
    const entries=result.entries??[]
    if(JSON.stringify(entries)!==JSON.stringify(current.entries??[]))controller.update({chat:{...current,entries,loaded:true,error:''}})
    markChatSeen()
  }catch{ /* The next refresh or the member's next message reports problems. */ }
}
/** Sends a message or an offered action; the open project is passed as context, never as authority. */
async function sendChat({text,action,label}){
  const state=controller.getState(),chat=state.chat??{entries:[],loaded:true}
  if(chat.pending)return
  const id=crypto.randomUUID().replace(/-/g,'')
  controller.update({chat:{...chat,pending:{label:label??text},error:'',draft:'',refocus:false}})
  const input=document.getElementById('chat-message');if(input)input.value=''
  try{
    const result=await api('/chat',{method:'POST',body:{id,...(state.selectedProjectId?{projectId:state.selectedProjectId}:{}),...(action?{action}:{text})}})
    const current=controller.getState().chat
    controller.update({chat:{...current,entries:[...(current.entries??[]),result.entry].slice(-50),pending:undefined,refocus:true}})
  }catch(error){
    const current=controller.getState().chat
    controller.update({chat:{...current,pending:undefined,error:error.message??'Your message was not sent. Try again.',draft:action?'':text,refocus:true}})
  }
}
function openPanel(){requestAnimationFrame(()=>document.querySelector('.kn-drawer')?.focus())}
async function perform(action) {
  if (controller.getState().busy) return
  controller.update({ busy: true, error: '' })
  try { await action() } catch (error) { controller.update({ error: error.message ?? 'This action could not be completed. Retry or contact your operator.' }) }
  finally { controller.update({ busy: false }) }
}
async function connect(provider) {
  const popup = window.open('about:blank', `nesterai-member-${provider}`, 'width=580,height=760')
  if (!popup) throw new Error('Allow the authorization window, then try connecting again.')
  try {
    const result = await controller.beginConnection(provider)
    if (connectionPresentation(result, true).status === 'connected') { popup.close(); await controller.refresh(); toast(`${provider === 'slack' ? 'Slack' : 'Calendar'} connection verified by the service.`); return }
    const target = trustedAuthorizationUrl(result.authorizationUrl ?? result.authorizationURL ?? result.url, provider)
    if (!target) {
      popup.close(); await controller.refresh()
      if (['awaiting_provider_approval', 'pending', 'restricted'].includes(connectionPresentation(result, true).status)) { toast('Provider access needs approval. Request operator help; no provider approval has been granted.','warning'); return }
      throw new Error('The provider did not return a trusted sign-in URL. Request operator help instead.')
    }
    popup.location = target
    clearInterval(calendarPoll)
    calendarPoll = setInterval(async () => {
      try {
        let returned = false
        try { returned = new URL(popup.location.href).origin === location.origin && /^\/members\/?$/.test(new URL(popup.location.href).pathname) } catch {}
        if (popup.closed || returned) { clearInterval(calendarPoll); if (!popup.closed) popup.close(); await controller.refresh(); toast('Connection status refreshed. Select a meeting explicitly to request attendance.','info') }
      } catch { if (popup.closed) clearInterval(calendarPoll) }
    }, 1500)
  } catch (error) { popup.close(); throw error }
}
async function refreshFirstUse(){
  const {selectedProjectId}=controller.getState()
  try {
    const firstUse=await api('/first-use?projectId='+encodeURIComponent(selectedProjectId))
    if(controller.getState().selectedProjectId===selectedProjectId)controller.update({firstUse,showFirstUse:true,firstUseError:''})
  } catch(error) {
    if(controller.getState().selectedProjectId===selectedProjectId)controller.update({showFirstUse:true,firstUseError:error.message})
  }
}
async function initialize() {
  const root = document.getElementById('member-app')
  try {
    const fragment = new URLSearchParams(location.hash.slice(1)), inviteToken = fragment.get('invite')
    const telegramCode=fragment.get('telegram')
    if(telegramCode&&/^[a-f0-9]{40}$/.test(telegramCode)){try{sessionStorage.setItem('intentpod-telegram-link',JSON.stringify({code:telegramCode,expiresAt:Date.now()+15*60*1000}))}catch{}history.replaceState(null,'',location.pathname+location.search)}
    // An invitation link may name the page to open next, such as setup's project chat link.
    if (inviteToken) { const next = fragment.get('next'); history.replaceState(null, '', location.pathname + location.search + (['chat','board','knowledge','overview'].includes(next) ? '#' + next : '')) }
    const session = await api('/session', inviteToken ? { method: 'POST', body: { inviteToken } } : {})
    csrfToken = session.csrfToken
    controller = createMemberController({ request: api, onChange: paint })
    try { if(localStorage.getItem('intentpod-task-layout')==='list')controller.update({taskLayout:'list'}) } catch {}
    await controller.refresh()
    // Updates arrive in chat on their own, so check while the page is visible: often in chat, less often elsewhere.
    let chatPolls=0
    setInterval(()=>{if(document.visibilityState!=='visible')return;const onChat=document.getElementById('member-app')?.dataset.page==='chat';if(onChat||++chatPolls%3===0)void refreshChat()},20_000)
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')markChatSeen()})
    void refreshChat()
    const requestedProject=new URLSearchParams(location.search).get('project')
    if(requestedProject&&controller.getState().projects.some(row=>row.id===requestedProject)&&controller.getState().selectedProjectId!==requestedProject)await controller.selectProject(requestedProject)
    function openRoute(){
      const [page,target]=location.hash.slice(1).split('/')
      let id=''
      try{id=decodeURIComponent(target??'')}catch{}
      const previousTask=controller.getState().selectedTaskId
      controller.update({selectedTaskId:page==='board'?id:'',codeChanges:undefined})
      if(page==='first-use')void refreshFirstUse()
      if(page==='chat')void loadChat()
      if(page==='knowledge')void controller.loadLessons()
      const focus=page==='knowledge'&&id?document.getElementById(id):page==='board'&&id?document.getElementById('task-detail'):null
      if(focus){focus.focus();if(!focus.closest('dialog'))focus.scrollIntoView({block:'start'})}
      else{
        const card=page==='board' && previousTask && document.querySelector('.task-card[data-open-task="'+CSS.escape(previousTask)+'"]')
        if(card){card.focus();return}
        const heading=document.querySelector('#member-app h1,#member-app h2')
        if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true})}
        window.scrollTo(0,0)
      }
    }
    document.querySelector('.skip-link')?.addEventListener('click',event=>{event.preventDefault();document.getElementById('main').focus()})
    window.addEventListener('hashchange',openRoute)
    document.addEventListener('cancel',event=>{if(event.target.id==='board-task-sheet'){event.preventDefault();location.hash='board'}},true)
    try{const link=JSON.parse(sessionStorage.getItem('intentpod-telegram-link')??'null');if(link&&link.expiresAt>Date.now()&&/^[a-f0-9]{40}$/.test(link.code)){if(!location.hash||telegramCode)history.replaceState(null,'',location.pathname+location.search+'#telegram-link');controller.update({telegramLinkCode:link.code})}else sessionStorage.removeItem('intentpod-telegram-link')}catch{}
    openRoute()
    document.addEventListener('input',event=>{
      if(event.target.matches('[data-lesson-check] textarea')) controller.editLessonCheck(event.target.form.dataset.lessonCheck,event.target.value)
      if(event.target.dataset.draft) controller.editDraft(event.target.dataset.draft,event.target.value,false)
      if(event.target.matches('[data-task-filter]') && !event.isComposing){
        const {value,selectionStart,selectionEnd}=event.target
        controller.update({taskFilter:value})
        const search=document.querySelector('[data-task-filter]')
        search.focus({preventScroll:true})
        search.setSelectionRange(selectionStart,selectionEnd)
      }
    })
    document.addEventListener('change', (event) => {
      if (event.target.hasAttribute('data-project')) void perform(async()=>{const projectId=event.target.value,url=new URL(location.href);url.searchParams.set('project',projectId);if(url.hash.startsWith('#board/'))url.hash='board';history.replaceState(null,'',url);await controller.selectProject(projectId);if(location.hash==='#first-use')await refreshFirstUse();if(location.hash.startsWith('#knowledge'))await controller.loadLessons()})
      if (event.target.name==='scope'&&event.target.closest('[data-ask-knowledge]')) { const input=document.getElementById('knowledge-question'),draft=input?.value??'';controller.update({knowledgeScope:event.target.value});const next=document.getElementById('knowledge-question');if(next){next.value=draft;next.focus()} }
      if (event.target.hasAttribute('data-draft-permission')) controller.editDraft('permission', event.target.checked)
      if (event.target.hasAttribute('data-transcript-file') && event.target.files?.[0]) void perform(() => controller.loadTranscript(event.target.files[0]))
      if (event.target.dataset.event) { try { controller.selectEvent(event.target.dataset.event); document.getElementById('share')?.scrollIntoView({ block: 'start' }) } catch (error) { controller.update({ error: error.message }) } }
    })
    document.addEventListener('submit',(event)=>{
      if(event.target.matches('[data-task-comment],[data-new-task]')){event.preventDefault();const form=event.target,values=Object.fromEntries(new FormData(form)),comment=form.hasAttribute('data-task-comment');void perform(async()=>{const projectId=controller.getState().selectedProjectId,result=await controller.submitWorkspace(comment?'comment':'proposal',values,{featureId:form.dataset.feature,scopeHash:form.dataset.scope});await controller.refresh();if(!comment&&controller.getState().selectedProjectId===projectId&&location.hash==='#board')location.hash='board/'+encodeURIComponent(result.id);toast(comment?'Comment recorded.':'Task proposal recorded for approval.')});return}
      if(event.target.matches('[data-telegram-link]')){event.preventDefault();const code=new FormData(event.target).get('code');controller.update({telegramLinkCode:code});void perform(async()=>{await api('/telegram/link',{method:'POST',body:{code}});try{sessionStorage.removeItem('intentpod-telegram-link')}catch{}controller.update({telegramLinked:true,telegramLinkCode:''});toast('Telegram identity linked. Return to your bot and use /projects.')});return}
      if(event.target.matches('[data-workflow]')){event.preventDefault();const form=event.target,values=Object.fromEntries(new FormData(form));values.idFeature=form.dataset.feature;const fingerprint=JSON.stringify(values);if(form.dataset.fingerprint!==fingerprint){form.dataset.fingerprint=fingerprint;form.dataset.eventId=crypto.randomUUID()}void perform(async()=>{await submitWorkflow(form.dataset.workflow,values,controller.getState(),api,form.dataset.eventId);await controller.refresh()});return}
      if(event.target.matches('[data-team-operation]')){event.preventDefault();const form=event.target,values=Object.fromEntries(new FormData(form));values.featureIds=new FormData(form).getAll('featureIds');form.dataset.eventId??=crypto.randomUUID();void perform(async()=>{await submitTeamOperation(form.dataset.teamOperation,values,controller.getState(),api,form.dataset.eventId);await controller.refresh()});return}
      if(event.target.matches('[data-wiki-operation]')){event.preventDefault();const form=event.target,fields=Object.fromEntries(new FormData(form));void perform(async()=>{await submitWikiOperation(controller.getState(),form.dataset.wikiOperation,fields,api);await controller.refresh()});return}
      if(event.target.matches('[data-lesson-check]')){
        event.preventDefault()
        const form=event.target,{project,feature,lessonCheck:digest}=form.dataset
        const criterion=new FormData(form).get('criterion')
        void perform(async()=>{
          await controller.addLessonCheck(project,feature,digest,criterion)
          if(controller.getState().selectedProjectId!==project)return
          toast('Check added. Review the revised scope before starting work.')
        })
        return
      }
      if(event.target.matches('[data-lesson-edit]')){event.preventDefault();const form=event.target,fields=Object.fromEntries(new FormData(form)),draft=controller.getState().lessons?.drafts?.find(item=>item.id===form.dataset.lessonEdit);if(!draft)return
        const content={...draft.content,title:String(fields.title??'').trim(),lesson:String(fields.lesson??'').trim(),outcome:String(fields.outcome??'').trim(),tradeoffs:String(fields.tradeoffs??'').split('\n').map(line=>line.trim()).filter(Boolean)}
        void perform(async()=>{await controller.decideLesson(draft.id,'publish',content);toast('Edited lesson published. Everyone at the company can now read it, without this project\'s name.')});return}
      if(event.target.matches('[data-chat-form]')){event.preventDefault();const text=String(new FormData(event.target).get('message')??'').trim();if(text)void sendChat({text});return}
      if(event.target.matches('[data-ask-knowledge]')){event.preventDefault();const form=new FormData(event.target),question=String(form.get('question')??'').trim(),scope=form.get('scope')==='all'?'all':'project';if(!question)return;void perform(()=>askKnowledge(question,scope));return}
      if(event.target.matches('[data-add-source]')){event.preventDefault();const fields=Object.fromEntries(new FormData(event.target));void perform(async()=>{const fingerprint=JSON.stringify(fields);if(event.target.dataset.sourceFingerprint!==fingerprint){event.target.dataset.sourceId=crypto.randomUUID();event.target.dataset.sourceFingerprint=fingerprint}const id=event.target.dataset.sourceId,bytes=new TextEncoder().encode(fields.text),hash=await crypto.subtle.digest('SHA-256',bytes),revision=Array.from(new Uint8Array(hash),value=>value.toString(16).padStart(2,'0')).join('');await api('/memory/sources',{method:'POST',body:{projectId:controller.getState().selectedProjectId,nonce:id,source:{id:`document:${id}`,title:fields.title,kind:fields.kind,text:fields.text,revision,occurredAt:new Date(fields.occurredAt).toISOString(),audience:'project'}}});await controller.refresh()})}
      if(event.target.matches('[data-add-attention]')){event.preventDefault();const fields=Object.fromEntries(new FormData(event.target));void perform(async()=>{await api('/attention',{method:'POST',body:{id:crypto.randomUUID(),projectId:controller.getState().selectedProjectId,reason:fields.reason,minutes:Number(fields.minutes),notes:fields.notes}});await controller.refresh()})}
    })
    document.addEventListener('submit', (event) => { if (event.target.matches('[data-submit-context]')) { event.preventDefault(); void perform(() => controller.getState().tab === 'meeting' ? controller.submitMeeting() : controller.submitTranscript()) } })
    document.addEventListener('keydown',event=>{
      if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&event.target.id==='chat-message'){event.preventDefault();event.target.form?.requestSubmit();return}
      if(event.key==='Escape'){const state=controller.getState();if(state.priorDetail){controller.update({priorDetail:state.priorDetail.back});return}if(state.sourceContext&&document.querySelector('.kn-drawer')){controller.update({sourceContext:undefined});return}}
      const tab=event.target.closest('[data-task-tab]')
      if(!tab || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return
      const tabs=[...tab.parentElement.querySelectorAll('[data-task-tab]')]
      const index=tabs.indexOf(tab)
      const next={Home:0,End:tabs.length-1,ArrowLeft:(index+tabs.length-1)%tabs.length,ArrowRight:(index+1)%tabs.length}
      event.preventDefault()
      selectTaskTab(tabs[next[event.key]],true)
    })
    document.addEventListener('click', (event) => {
      const taskLink = event.target.closest('dialog a[href^="#board/"]')
      if(taskLink)taskLink.closest('dialog').close()
      const target = event.target.closest('button'); if (!target || target.disabled) return
      if(target.dataset.taskLayout){
        const layout=target.dataset.taskLayout==='list'?'list':'board'
        controller.update({taskLayout:layout})
        try { localStorage.setItem('intentpod-task-layout',layout) } catch {}
        document.querySelector('[data-task-layout][aria-pressed="true"]')?.focus()
        return
      }
      if(target.hasAttribute('data-skip-lesson')){
        controller.editLessonCheck(target.form.dataset.lessonCheck,target.form.elements.criterion.value,true)
        return
      }
      if(target.dataset.restoreLesson){
        const digest=target.dataset.restoreLesson
        controller.editLessonCheck(digest,controller.getState().workspaceDrafts['lesson:'+digest].criterion,false)
        return
      }
      if(target.dataset.taskTab){selectTaskTab(target);return}
      if(target.dataset.boardDialog){const dialog=document.getElementById(target.dataset.boardDialog);if(dialog&&!dialog.open)dialog.showModal();return}
      if(target.hasAttribute('data-dismiss-dialog')){target.closest('dialog')?.close();return}
      if (target.dataset.startPlan || target.dataset.startFeature) {
        const {startPlan,startFeature,projectId,reviewDigest} = target.dataset
        void perform(async () => {
          const route = startPlan ? '/plans/'+encodeURIComponent(startPlan) : '/tasks/'+encodeURIComponent(startFeature)
          const result = await api('/projects/'+encodeURIComponent(projectId)+route+'/start',
            {method:'POST',body:{digest:reviewDigest}})
          if (controller.getState().selectedProjectId === projectId) {
            if(location.hash.startsWith('#board/')){
              history.replaceState(null,'',location.pathname+location.search+'#board')
              controller.update({selectedTaskId:'',codeChanges:undefined})
            }
            await controller.refresh()
            toast(startPlan ? `Build approved for ${result.taskCount} tasks. Sarah can pick up ready work.` : 'Build approved. Sarah can pick up this task when it is ready.')
          }
        })
        return
      }
      if(target.dataset.openTask){location.hash='board/'+encodeURIComponent(target.dataset.openTask);return}
      if(target.hasAttribute('data-close-task')){location.hash='board';return}
      if(target.dataset.runChanges){void perform(async()=>{const projectId=controller.getState().selectedProjectId,changes=await api(`/features/${encodeURIComponent(target.dataset.feature)}/runs/${encodeURIComponent(target.dataset.runChanges)}/changes?projectId=${encodeURIComponent(projectId)}`);if(controller.getState().selectedProjectId===projectId)controller.update({codeChanges:{...changes,assignmentId:target.dataset.runChanges}})});return}
      if(target.hasAttribute('data-first-use-refresh')){void perform(refreshFirstUse);return}
      if(target.dataset.firstUseStart){void perform(async()=>{const model=controller.getState();await api('/first-use/start',{method:'POST',body:{kind:target.dataset.firstUseStart,projectId:model.selectedProjectId,nonce:crypto.randomUUID()}});await refreshFirstUse()});return}
      if(target.dataset.firstUseMeeting){const run=controller.getState().firstUse?.runs.find(row=>row.id===target.dataset.firstUseMeeting);controller.update({tab:'meeting',draft:{...controller.getState().draft,title:'Pod first-use '+run.marker,permission:false}});location.hash='share';return}
      if(target.dataset.firstUseAction){const id=target.dataset.run,action=target.dataset.firstUseAction,fields={};for(const [selector,key]of [['source','sourceKey'],['bot','meetingId'],['feature','featureId']]){const input=document.querySelector(`[data-first-use-${selector}="${id}"]`);if(input?.value)fields[key]=input.value}void perform(async()=>{const result=await api(`/first-use/${id}/${action}`,{method:'POST',body:fields});await controller.refresh();await refreshFirstUse();toast(action==='propose'?'Test proposal recorded. Review it through the normal approval workflow.':result.passed?'First-use evidence verified.':'Test action completed. Refresh retained knowledge and continue the checklist.')});return}

      if(target.dataset.lessonDecide){const action=target.dataset.lessonDecide;if(action==='reject'&&!confirm('Reject this lesson draft? It will not be offered to the company.'))return;void perform(async()=>{await controller.decideLesson(target.dataset.draft,action);toast(action==='publish'?'Lesson published. Everyone at the company can now read it, without this project\'s name.':'Draft rejected.')});return}
      if(target.dataset.lessonWithdraw){if(!confirm('Withdraw this project\'s support for the lesson? A lesson no project supports is no longer shown.'))return;void perform(async()=>{await controller.withdrawLesson(target.dataset.lessonWithdraw);toast('Support withdrawn.')});return}
      if(target.dataset.lessonSharing){const enabled=target.dataset.lessonSharing==='on',supported=controller.getState().lessons?.published?.length??0
        if(!confirm(enabled?'Allow this project to share de-identified lessons with everyone at the company? Check the client\'s terms first. Changes already recorded here will be drafted too, and nothing is published until a lead approves it.':`Stop sharing lessons from this project?${supported?` This withdraws the project's support from ${supported} published lesson${supported===1?'':'s'}.`:''} Drafting stops; the project's own records stay.`))return
        void perform(async()=>{const result=await controller.setLessonSharing(enabled);toast(enabled?'This project now shares lessons. A lead still approves each one.':`Sharing stopped.${result?.withdrawn?` ${result.withdrawn} lesson${result.withdrawn===1?'':'s'} withdrawn.`:''}`)});return}
      if(target.hasAttribute('data-load-company-lessons')){void perform(()=>controller.loadCompanyLessons());return}
      if(target.hasAttribute('data-check-prior')){const question=target.dataset.question;if(question)void perform(()=>askKnowledge(question,'all',true));return}
      if(target.dataset.chatAction){void sendChat({action:target.dataset.chatAction,label:target.dataset.chatLabel});return}
      if(target.dataset.chatSend){void sendChat({text:target.dataset.chatSend});return}
      if(target.dataset.suggest){void perform(()=>askKnowledge(target.dataset.suggest,'project'));return}
      if(target.hasAttribute('data-clear-thread')){controller.update({knowledgeThread:[],priorDetail:undefined});return}
      if(target.hasAttribute('data-prior-dismiss')){controller.update({priorDetail:undefined});return}
      if(target.dataset.priorHistory){void perform(async()=>{const history=await api(`/features/${encodeURIComponent(target.dataset.priorHistory)}/history?projectId=${encodeURIComponent(target.dataset.project)}`);controller.update({priorDetail:{kind:'history',history}});openPanel()});return}
      if(target.dataset.priorChanges){void perform(async()=>{const back=target.closest('.kn-drawer')?controller.getState().priorDetail:undefined,changes=await api(`/features/${encodeURIComponent(target.dataset.feature)}/runs/${encodeURIComponent(target.dataset.priorChanges)}/changes?projectId=${encodeURIComponent(target.dataset.project)}`);controller.update({priorDetail:{kind:'changes',changes,back}});openPanel()});return}
      if(target.dataset.priorSource){void perform(async()=>{const back=target.closest('.kn-drawer')?controller.getState().priorDetail:undefined,start=Number(target.dataset.start),end=Number(target.dataset.end),offset=Math.max(0,start-600),length=Math.min(16000,end-offset+600),context=await api(`/projects/${encodeURIComponent(target.dataset.project)}/sources/${encodeURIComponent(target.dataset.priorSource)}?${new URLSearchParams({offset:String(offset),length:String(length)})}`);controller.update({priorDetail:{kind:'passage',context,start,end,back}});openPanel()});return}
      if(target.hasAttribute('data-prior-close')){controller.update({priorDetail:controller.getState().priorDetail?.back});openPanel();return}
      if(target.dataset.sourceKey){void perform(async()=>{await controller.openSource(target.dataset.sourceKey,Number(target.dataset.sourceOffset??0),target.dataset.sourceVersion);document.querySelector('.source-context')?.focus()});return}
      if(target.hasAttribute('data-source-close')){controller.update({sourceContext:undefined});return}
      if (target.dataset.tab) controller.update({ tab: target.dataset.tab, result: null })
      if (target.dataset.connect) void perform(() => connect(target.dataset.connect))
      if (target.dataset.request) void perform(async () => { await controller.requestConnection(target.dataset.request); toast('Request recorded for operator review. Provider access has not been granted.','info') })
      if (target.dataset.approveGate) void perform(async()=>{const feature=controller.getState().features.find(item=>item.id===target.dataset.featureId),gate=feature?.gates?.gates.find(item=>item.gate===target.dataset.approveGate);if(!feature||!gate)throw new Error('Refresh the reviewed scope.');await api(`/features/${encodeURIComponent(feature.id)}/gates`,{method:'POST',body:{projectId:feature.projectId,scopeHash:feature.currentScopeHash,gate:gate.gate,artifactHash:gate.artifactHash,...(gate.gate==='access'?{access:feature.gates.proposedAccess}:{})}});await controller.refresh()})
      if (target.dataset.featureDecision) { const reason = document.getElementById(`reject-${target.dataset.featureId}`)?.value ?? ''; void perform(() => controller.decideFeature(target.dataset.featureId, target.dataset.featureDecision, reason)) }
      if (target.dataset.copy) navigator.clipboard.writeText(target.dataset.copy).then(() => toast('Invitation address copied.')).catch(() => toast('Select the address and copy it manually.','warning'))
      if (target.dataset.action === 'refresh') void perform(() => controller.refresh())
      if (target.dataset.action === 'events') void perform(async()=>{await controller.loadEvents();location.hash='share'})
      if (target.dataset.action === 'disconnect-google') void perform(() => controller.disconnectGoogle())
      if (target.dataset.action === 'skip-calendar') controller.update({ calendarSkipped: true, showEvents: false })
      if (target.dataset.action === 'close-events') controller.update({ showEvents: false })
      if (target.dataset.action === 'logout') void perform(async () => { await api('/logout', { method: 'POST', body: {} }); location.reload() })
    })
    window.addEventListener('beforeunload', () => clearInterval(calendarPoll))
  } catch (error) {
    let providers = {}
    try { providers = await api('/auth/providers') } catch {}
    document.querySelector('.sidebar').hidden=true
    root.innerHTML = renderMemberLogin({ google: providers.google === true, error: memberLoginError(new URL(location.href).searchParams.get('login_error'))||error.message })
    root.querySelector('[data-login-google]')?.addEventListener('click', async (event) => {
      const popup = window.open('about:blank', 'nesterai-member-sign-in', 'width=580,height=760')
      if (!popup) { toast('Allow the Google sign-in window, then retry.','warning'); return }
      event.target.disabled = true
      try {
        const result = await startMemberLogin(api); popup.location = result.authorizationUrl
        clearInterval(calendarPoll)
        calendarPoll = setInterval(() => {
          let returned = false,loginError=''
          try { const target=new URL(popup.location.href);returned = target.origin === location.origin && /^\/members\/?$/.test(target.pathname);if(returned)loginError=target.searchParams.get('login_error')??'' } catch {}
          if (popup.closed || returned) { clearInterval(calendarPoll); if (!popup.closed) popup.close(); const destination=new URL(location.href);if(memberLoginError(loginError))destination.searchParams.set('login_error',loginError);else destination.searchParams.delete('login_error');history.replaceState(null,'',destination.href);location.reload() }
        }, 1500)
      } catch (failure) { popup.close(); event.target.disabled = false; toast(failure.message,'error') }
    })
  }
}
if (typeof document !== 'undefined') void initialize()
