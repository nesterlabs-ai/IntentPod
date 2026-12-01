import test from 'node:test'
import assert from 'node:assert/strict'
import { canUse, connectionPresentation, createMemberController, createMemberState, mergeMemberState, providerHandoff, readTranscriptFile, renderMemberHtml, renderMemberLogin, safeUrl, startMemberLogin, submissionNotice, TRANSCRIPT_LIMIT, trustedAuthorizationUrl } from '../public/app.js'
import { renderMembersHtml, safeInvitationLink } from '../../setup/public/member-onboarding.js'

function memberFixture() {
  return { member: { id: 'm-one', email: 'member@example.test' }, projects: [{ id: 'pilot', name: 'Pilot', capabilities: { read: true, transcript: true, meeting: true } }, { id: 'second', name: 'Second', capabilities: { read: true, transcript: false, meeting: false } }], access: { status: 'connected', message: 'Current project membership verified.' }, connections: { slack: { state: 'awaiting_provider_approval', reason: 'Provider approval is required.' }, google: { state: 'not_connected' } }, capabilities: { requestConnections: true, googleConfigured: true, slackConfigured: true }, requests: [], meetingInvitationEmail: 'ai@example.test' }
}

function fixtureBoundary() {
  let remote = memberFixture(), failNextTranscript = false
  const calls = []
  const request = async (path, options = {}) => {
    calls.push({ path, ...options })
    if (path === '/state') return structuredClone(remote)
    if (/^\/projects\/[^/]+\/features$/.test(path)) return { features: [{ id: 'feature-one', title: 'Accessible project feature', state: 'awaiting_approval' }] }
    if (path === '/transcripts') { if (failNextTranscript) { failNextTranscript = false; throw new Error('Connection interrupted; request outcome unknown.') }; return { status: 'queued', eventId: `member:${options.body.nonce}` } }
    if (path === '/meetings') return { status: 'uncertain', message: 'Provider response was interrupted. Verify the request before retrying.' }
    if (path === '/connections/slack/request') { const record = { id: 'r-one', provider: 'slack', status: 'pending', handoffUrl: 'https://slack.com/apps/request', message: options.body.message }; remote.requests.push(record); return { request: record } }
    if (path === '/google/start') return { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=private-correlation', state: 'authorization_required' }
    if (path.startsWith('/google/events?')) return { events: [{ id: 'event-one', title: 'Planning', start: '2026-11-03T09:00:00Z', meetingUrl: 'https://meet.google.com/abc-defg-hij', status: 'confirmed' }] }
    if (path === '/google/disconnect') { remote.connections.google = { state: 'not_connected' }; return { state: 'not_connected' } }
    throw new Error(`Unexpected member route ${path}`)
  }
  return { request, calls, setRemote(value) { remote = value }, failTranscript() { failNextTranscript = true } }
}

test('a browser member opens only live accessible projects and feature progress without operator setup controls', async () => {
  const boundary = fixtureBoundary(), controller = createMemberController({ request: boundary.request })
  await controller.refresh()
  const state = controller.getState(), html = renderMemberHtml(state,'board')
  assert.equal(state.member.email, 'member@example.test')
  assert.equal(state.selectedProjectId, 'pilot')
  assert.equal(canUse(state, 'transcript'), true)
  assert.match(html, /Accessible project feature/)
  assert.match(html, /Read only/)
  assert.match(renderMemberHtml(state,'share'), /ai@example.test/)
  assert.doesNotMatch(html, /Docker|Google Cloud|client secret|API key|signing secret|app manifest/i)
  assert.ok(boundary.calls.every((call) => !call.path.includes('/api/setup') && !call.path.includes('/operator')))
})

test('membership removal clears stale project content and disables protected member actions', async () => {
  const boundary = fixtureBoundary(), controller = createMemberController({ request: boundary.request })
  await controller.refresh(); controller.editDraft('transcript', 'Private project transcript')
  boundary.setRemote({ ...memberFixture(), projects: [], access: { status: 'unavailable', message: 'Membership could not be verified.' } })
  await controller.refresh()
  assert.equal(controller.getState().selectedProjectId, '')
  assert.equal(controller.getState().draft.transcript, '')
  assert.deepEqual(controller.getState().features, [])
  await assert.rejects(controller.submitTranscript(), /current project access/)
  assert.match(renderMemberHtml(controller.getState(),'overview'), /No project access is available/)
  assert.equal(boundary.calls.filter((call) => call.path === '/transcripts').length, 0)
})

test('transcript submits an explicit project and retains its event nonce after an uncertain network result', async () => {
  const boundary = fixtureBoundary(); let sequence = 0
  const controller = createMemberController({ request: boundary.request, nonce: () => `nonce-${++sequence}` })
  await controller.refresh(); controller.editDraft('transcript', 'Team discussed the acceptance criteria.'); controller.editDraft('title', 'Planning')
  boundary.failTranscript()
  await assert.rejects(controller.submitTranscript(), /outcome unknown/)
  assert.equal(controller.getState().result, null)
  await controller.submitTranscript(); await controller.submitTranscript()
  const submissions = boundary.calls.filter((call) => call.path === '/transcripts')
  assert.equal(submissions.length, 3)
  assert.ok(submissions.every((call) => call.body.projectId === 'pilot' && call.body.nonce === 'nonce-1'))
  assert.equal(controller.getState().result.status, 'queued')
  assert.match(renderMemberHtml(controller.getState(),'share'), /Transcript queued/)
  assert.doesNotMatch(submissionNotice(controller.getState().result), /feature has been created<|implementation complete|joined the meeting/i)
})

test('plain text upload enforces file extension and UTF-8 size before any provider submission', async () => {
  assert.equal(await readTranscriptFile({ name: 'Planning.TXT', size: 12, text: async () => 'Plain text transcript' }), 'Plain text transcript')
  await assert.rejects(readTranscriptFile({ name: 'notes.pdf', size: 12, text: async () => 'pdf' }), /\.txt/)
  await assert.rejects(readTranscriptFile({ name: 'notes.txt', size: TRANSCRIPT_LIMIT + 1, text: async () => 'small' }), /256 KB/)
  await assert.rejects(readTranscriptFile({name:'notes.txt',size:120001,text:async()=> 'a'.repeat(120001)}),/120,000 characters/)
  await assert.rejects(readTranscriptFile({ name: 'notes.txt', size: 1, text: async () => '🙂'.repeat(TRANSCRIPT_LIMIT / 4 + 1) }), /256 KB/)
  await assert.rejects(readTranscriptFile({ name: 'notes.txt', size: 5, text: async () => 'a\0b' }), /binary/)
})

test('calendar listing and selecting an event never invite a bot; explicit permission and submission are separate', async () => {
  const boundary = fixtureBoundary(), controller = createMemberController({ request: boundary.request, nonce: () => 'meeting-nonce' })
  await controller.refresh(); await controller.loadEvents(); controller.selectEvent('event-one')
  assert.equal(controller.getState().draft.meetingUrl, 'https://meet.google.com/abc-defg-hij')
  assert.equal(controller.getState().draft.permission, false)
  assert.equal(boundary.calls.filter((call) => call.path === '/meetings').length, 0)
  await assert.rejects(controller.submitMeeting(), /host’s permission/)
  controller.editDraft('permission', true)
  const result = await controller.submitMeeting()
  const submission = boundary.calls.find((call) => call.path === '/meetings')
  assert.deepEqual(submission.body, { projectId: 'pilot', title: 'Planning', meetingUrl: 'https://meet.google.com/abc-defg-hij', calendarEventId: 'event-one', hostPermissionConfirmed: true, nonce: 'meeting-nonce' })
  assert.equal(result.status, 'uncertain')
  assert.match(submissionNotice(controller.getState().result), /outcome needs verification/)
  assert.doesNotMatch(submissionNotice(controller.getState().result), /successfully joined|now attending/i)
})

test('switching projects clears transcript, meeting permission and retry correlation rather than submitting old project context', async () => {
  const boundary = fixtureBoundary(), controller = createMemberController({ request: boundary.request })
  await controller.refresh(); controller.editDraft('transcript', 'Pilot context'); controller.editDraft('permission', true)
  await controller.selectProject('second')
  assert.equal(controller.getState().draft.transcript, '')
  assert.equal(controller.getState().draft.permission, false)
  assert.equal(canUse(controller.getState(), 'transcript'), false)
  await assert.rejects(controller.submitTranscript(), /current project access/)
  await assert.rejects(controller.selectProject('not-in-invitation'), /current access list/)
})

test('saving an access request shows a pending IntentPod record and distinguishes the native provider handoff', async () => {
  const boundary = fixtureBoundary(), controller = createMemberController({ request: boundary.request })
  await controller.refresh(); await controller.requestConnection('slack', 'Please review my workspace access.')
  assert.equal(controller.getState().requests[0].status, 'pending')
  const html = renderMemberHtml(controller.getState(),'requests')
  assert.match(html, /Pending operator review/)
  assert.match(html, /saved IntentPod request does not confirm a provider submission or approval/)
  assert.match(html, /https:\/\/slack.com\/apps\/request/)
  assert.doesNotMatch(html, /Slack approval granted|Slack connected successfully/)
})

test('Google remains optional, and explicit provider proof is required before a connection receives a connected label', () => {
  assert.equal(connectionPresentation({ state: 'connected' }, true).label, 'Connected')
  assert.equal(connectionPresentation({ state: 'awaiting_provider_approval' }, true).label, 'Awaiting provider approval')
  assert.equal(connectionPresentation({ configured: true }, true).label, 'Not connected')
  assert.equal(connectionPresentation({ status: 'error' }, true).status, 'unavailable')
  const state = mergeMemberState(createMemberState(), memberFixture()); state.calendarSkipped = true
  assert.match(renderMemberHtml(state,'requests'), /Skipped · optional/)
  assert.match(renderMemberHtml(state,'requests'), /only receives the event you explicitly submit/)
  assert.equal(trustedAuthorizationUrl('https://accounts.google.com/o/oauth2/v2/auth', 'google'), 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(trustedAuthorizationUrl('https://accounts.google.com.evil.test/auth', 'google'), '')
  assert.equal(trustedAuthorizationUrl('javascript:alert(1)', 'slack'), '')
})

test('remote member content is escaped and a missing configured invitation email is never fabricated', () => {
  const remote = memberFixture(); remote.member.email = '<script>alert(1)</script>'; delete remote.meetingInvitationEmail
  const html = renderMemberHtml(mergeMemberState(createMemberState(), remote),'share')
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>|ai@example\.test|bot@|nesterai@/)
  assert.equal(safeUrl('https://credential:secret@example.test'), '')
})

test('operator invitations reveal their copyable link only on creation and resolution is a backend verification action', () => {
  const model = { projects: [{ id: 'pilot', name: 'Pilot' }], invitations: [{ id: 'invite-1', email: 'member@example.test', projectIds: ['pilot'], status: 'pending' }], requests: [{ id: 'request-1', provider: 'slack', email: 'member@example.test', status: 'pending' }] }
  let html = renderMembersHtml(model)
  assert.doesNotMatch(html, /Private invitation link/)
  html = renderMembersHtml({ ...model, invitationUrl: 'https://nester.example/#invite=one-time-secret' })
  assert.match(html, /Copy this invitation now/)
  assert.match(html, /NesterAI does not send an email/)
  assert.match(html, /data-request-status="resolved"/)
  assert.match(html, /requires verification by the service/)
  assert.doesNotMatch(html, /I approve provider access|automatic approval/)
  assert.equal(safeInvitationLink('javascript:alert(1)'), '')
})

test('scope decisions require server role capability, the exact visible scope and project, with no member-selected actor', async () => {
  const remote = memberFixture(), calls = []
  const feature = { id: 'f-one', projectId: 'pilot', state: 'awaiting_approval', currentScopeHash: 'scope-revision-one', scopes: [{ hash: 'scope-revision-one', scope: { title: 'Feature to review', description: 'Deliver the agreed change.', acceptanceCriteria: ['The expected behavior passes independent review.'] } }], actions: { approve: true, reject: true } }
  const controller = createMemberController({ request: async (path, options = {}) => {
    calls.push({ path, ...options })
    if (path === '/state') return remote
    if (path.includes('/features/') && options.method === 'POST') return { feature: { ...feature, state: 'ready' } }
    if (path.endsWith('/features')) return { features: [feature] }
    throw new Error('Unexpected route')
  } })
  await controller.refresh()
  const html = renderMemberHtml(controller.getState(),'board')
  assert.match(html, /Feature to review/)
  assert.match(html, /expected behavior passes independent review/)
  assert.match(html, /Approve this scope/)
  await assert.rejects(controller.decideFeature('f-one', 'reject'), /Explain which part/)
  await controller.decideFeature('f-one', 'approve')
  const approval = calls.find((call) => call.path.endsWith('/approve'))
  assert.deepEqual(approval.body, { projectId: 'pilot', scopeHash: 'scope-revision-one' })
  assert.equal('actorId' in approval.body, false)
  feature.actions = { approve: false, reject: false }
  await controller.refresh()
  assert.doesNotMatch(renderMemberHtml(controller.getState(),'board'), /Approve this scope/)
  await assert.rejects(controller.decideFeature('f-one', 'approve'), /current project and role/)
})

test('draft typing can preserve the existing input DOM while retaining the full text in memory', async () => {
  const boundary = fixtureBoundary(); let notifications = 0
  const controller = createMemberController({ request: boundary.request, onChange: () => notifications++ })
  await controller.refresh()
  const baseline = notifications
  for (const value of ['a', 'ab', 'abc']) controller.editDraft('transcript', value, false)
  assert.equal(controller.getState().draft.transcript, 'abc')
  assert.equal(notifications, baseline)
  await controller.submitTranscript()
  assert.equal(boundary.calls.find((call) => call.path === '/transcripts').body.transcript, 'abc')
})

test('returning invited members can use identity-only Google sign-in without an invitation or calendar enrollment', async () => {
  const calls = []
  const result = await startMemberLogin(async (path, options) => { calls.push({ path, ...options }); return { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?scope=openid%20email' } })
  assert.equal(calls[0].path, '/auth/google/start')
  assert.deepEqual(calls[0].body, {})
  assert.equal(new URL(result.authorizationUrl).searchParams.get('scope'), 'openid email')
  const html = renderMemberLogin({ google: true })
  assert.match(html, /Continue with Google/)
  assert.match(html, /calendar is a separate, optional step/)
  assert.doesNotMatch(html, /Operator setup|client secret|API key|Google Cloud/)
  assert.doesNotMatch(renderMemberLogin({ google: false }), /Continue with Google/)
  await assert.rejects(startMemberLogin(async () => ({ authorizationUrl: 'https://evil.test/oauth' })), /trusted authorization/)
})

test('Slack installation is reachable only with the server-issued installation capability', async () => {
  const remote = memberFixture(), calls = []
  const controller = createMemberController({ request: async (path, options = {}) => { calls.push({ path, ...options }); if (path === '/state') return structuredClone(remote); if (path.endsWith('/features')) return { features: [] }; if (path === '/slack/start') return { state: 'awaiting_provider_approval' }; throw new Error('Unexpected route') } })
  await controller.refresh(); await controller.beginConnection('slack')
  assert.equal(calls.at(-1).body.mode, 'request')
  assert.doesNotMatch(renderMemberHtml(controller.getState(),'requests'), /Open allowed installation attempt/)
  remote.capabilities.slackInstall = true
  await controller.refresh(); await controller.beginConnection('slack')
  assert.equal(calls.at(-1).body.mode, 'install')
  assert.match(renderMemberHtml(controller.getState(),'requests'), /Slack organization approval is still required/)
})

test('operator review records are distinct from native provider links and staged Slack apply requires an actual staged result', () => {
  assert.equal(providerHandoff({ provider: 'slack', handoffUrl: 'https://nester.example/members?request=one' }).native, false)
  assert.equal(providerHandoff({ provider: 'slack', handoffUrl: 'https://slack.com/apps/request' }).native, true)
  const remote = memberFixture(); remote.requests = [{ provider: 'slack', status: 'pending', handoffUrl: 'https://nester.example/members?request=one' }]
  assert.match(renderMemberHtml(mergeMemberState(createMemberState(), remote),'requests'), /IntentPod review record, not a submitted request/)
  const operator = { projects: [], invitations: [], requests: [] }
  assert.doesNotMatch(renderMembersHtml(operator), /Apply Slack connection/)
  assert.doesNotMatch(renderMembersHtml({ ...operator, slackInstallation: { status: 'staged' } }), /Apply Slack connection/)
  assert.match(renderMembersHtml({ ...operator, requests: [{ id: 'r', provider: 'slack', status: 'pending' }] }), /Allow installation attempt/)
})

test('knowledge-only members see source-backed Q&A without development or meeting workflows',()=>{
  const model={...createMemberState(),member:{email:'reader@example.test'},selectedProjectId:'handbook',access:{status:'connected'},capabilities:{enabled:['knowledge']},projects:[{id:'handbook',kind:'space',name:'Handbook',capabilities:{read:true,knowledge:true,source:false,development:false,transcript:false,meeting:false}}]}
  const html=renderMemberHtml(model,'knowledge')
  assert.match(html,/Ask me what your team has recorded in <strong>Handbook<\/strong>/)
  assert.match(html,/>Send<\/button>/)
  assert.doesNotMatch(html,/data-add-source|data-team-operation|Request meeting attendance|Your Google Calendar|Sarah implements/)
})

test('member navigation renders only the selected workspace page',()=>{
 const model=mergeMemberState(createMemberState(),memberFixture())
 model.workspace={canPropose:true,roster:[],attention:[],runs:[]}
 const pages=['overview','board','attention','agents','knowledge','requests','share','telegram-link','first-use']
 for(const page of pages){
  const html=renderMemberHtml(model,page)
  assert.ok(html.includes('id="'+page+'"'),page)
  for(const other of pages.filter(id=>id!==page))assert.ok(!html.includes('id="'+other+'"'),page+' contains '+other)
 }
 const customer={...model,customer:true}
 assert.doesNotMatch(renderMemberHtml(customer,'agents'),/id="agents"/)
 assert.match(renderMemberHtml(customer,'board'),/Share operating feedback/)
})

test('overview summarizes the selected project, scoped work and knowledge without repeating navigation',()=>{
 const model=mergeMemberState(createMemberState(),memberFixture())
 Object.assign(model.projects[0],{board:{provider:'pod'},updateProvider:'telegram',baseBranch:'main'})
 Object.assign(model,{detailsProjectId:'pilot',workspace:{},wiki:{pages:[{id:'wiki1',title:'Welcome'}]},sources:[{}],
   features:[{projectId:'pilot',id:'old',title:'Plan',state:'accepted',updatedAt:'2026-01-01'},
     {projectId:'pilot',id:'latest',title:'Build <Demo>',state:'running',updatedAt:'2026-01-02'},
     {projectId:'second',id:'foreign',title:'Other project task',state:'ready'}]})
 const html=renderMemberHtml(model)
 assert.match(html,/Project overview.*<h1>Pilot<\/h1>/)
 assert.match(html,/Project board<\/dt><dd>IntentPod/)
 assert.match(html,/Project updates<\/dt><dd>Telegram/)
 assert.match(html,/Base branch<\/dt><dd>main/)
 assert.match(html,/1 wiki page · 1 source/)
 assert.match(html,/2 total.*#board\/latest.*Build &lt;Demo&gt;.*#board\/old/)
 assert.doesNotMatch(html,/Other project task|href="#(?:agents|attention|knowledge|board|first-use|telegram-link)"/)
 assert.doesNotMatch(renderMemberHtml({...model,selectedProjectId:'second'}),/Plan|Build &lt;Demo&gt;|1 wiki page|Latest tasks/)
 const customer=renderMemberHtml({...model,customer:true})
 assert.match(customer,/Delivered work.*Plan/)
 assert.doesNotMatch(customer,/Base branch|Telegram|Build &lt;Demo&gt;/)
 model.features=[];assert.match(renderMemberHtml(model),/No tasks yet/)
 model.projects[0]={id:'pilot',name:'Team notes',kind:'space',capabilities:{read:true,knowledge:true}}
 assert.match(renderMemberHtml(model),/Shared knowledge base.*Latest wiki pages.*#knowledge\/wiki1/)
 assert.doesNotMatch(renderMemberHtml(model),/Latest tasks|Propose the first task/)
 assert.match(renderMemberHtml(model,'requests'),/Link your Telegram account/)
})

test('the project board offers one final start for the reviewed plan and links to its cards',()=>{
  const model=mergeMemberState(createMemberState(),memberFixture())
  model.projects[0].capabilities.development=true
  const ref={id:'task-a',scopeHash:'a',title:'Home page',description:'Build a home page',design:[{title:'Design',content:'A shared design'}],implementationPlan:[{title:'Build',content:'Build and test form'}],acceptanceCriteria:['Works on phones'],constraints:['Fictional demo only'],repositoryRevision:'rev-42',access:{repositories:['studio-project'],systems:['fixture-system'],actions:['read','write'],maxCostMicros:3000000}}
  model.features=[{id:ref.id,projectId:'pilot',title:'Home page',state:'awaiting_approval',currentScopeHash:'a',scopes:[{hash:'a',scope:{title:'Home page',acceptanceCriteria:[]}}],actions:{}}]
  model.workspace={tasks:[],runs:[],roster:[],attention:[],planStarts:[{planId:'plan-1',title:'Studio site',revision:1,taskCount:1,tasks:[ref],digest:'a'.repeat(64),approvalMode:'four_gates'}]}
  const board=renderMemberHtml(model,'board')
  assert.match(board,/This approval queues the plan and authorizes the access listed for each task/)
  assert.match(board,/href="#board\/task-a">Open task details/)
  assert.ok(board.indexOf('class="project-board"') < board.indexOf('id="board-plan-dialog"'))
  for (const text of ['A shared design','Build and test form','Works on phones','Fictional demo only','rev-42','studio-project','fixture-system','read, write','$3.00 per assignment']) assert.ok(board.includes(text),text)
  assert.equal(board.match(/data-start-plan=/g)?.length,1)
  assert.match(board,/Approve design and build/)
  model.features[0].plan={id:'plan-1',title:'Studio plan'}
  const detail=renderMemberHtml({...model,selectedTaskId:'task-a'},'board').split('id="board-task-sheet"')[1]
  assert.match(detail,/data-board-dialog="board-plan-dialog"/)
  assert.doesNotMatch(detail,/data-feature-decision="approve"|data-start-feature=/)
  model.workspace.planStarts=[]
  assert.doesNotMatch(renderMemberHtml(model,'board'),/data-start-plan=/)
  delete model.features[0].plan
  model.workspace.taskStarts=[{featureId:'task-a',digest:'b'.repeat(64),task:ref}]
  const singleton=renderMemberHtml({...model,selectedTaskId:'task-a'},'board')
  assert.match(singleton,/data-start-feature="task-a"/)
  assert.doesNotMatch(singleton,/data-feature-decision="approve"/)
  for (const text of ['A shared design','Build and test form','Works on phones','fixture-system','$3.00 per assignment']) assert.ok(singleton.includes(text),text)
})
