import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,renderSetupHtml,mergeServerState,applyDraftChange,dashboardNav,projectChatLink} from '../public/app.js'
import {journeyStatus,codingReady} from '../public/setup-journey.js'
import {verificationReceipt} from '../public/setup-verification.js'
const model=stage=>{const state=createSetupState();return {...state,step:3,configRevision:1,fields:{NESTERAI_CAPABILITIES:'knowledge,meetings,development'},live:{available:true,spaces:[],projects:[]},ui:{...state.ui,page:'dashboard',guideStage:stage}}}

test('the guide starts with installed knowledge, then Sarah, board, recorder, email, optional tools and verification',()=>{
 const state=model('knowledge'),html=renderSetupHtml(state)
 const labels=['Knowledge base ready','Set up Sarah','Included project board','Set up NesterAI meetings','Set up meeting email','Chat and notifications','Verify and create a project']
 for(let i=1;i<labels.length;i++)assert.ok(html.indexOf(labels[i-1])<html.indexOf(labels[i]))
 assert.match(html,/STEP 1 OF 7/);assert.match(html,/Knowledge base is already set up/)
 assert.equal(journeyStatus(state).knowledge,'ready')
 assert.match(html,/data-nav="knowledge-bases" data-knowledge-target="enrich"/);assert.match(html,/data-guide-next="coding"/)
 assert.doesNotMatch(html,/data-knowledge-base-form|data-kb-name|data-source-form|data-env-field=/)
 const restored=mergeServerState(createSetupState(),{config:{fields:{NESTERAI_CAPABILITIES:'knowledge,meetings,development'}},onboarding:{stage:'coding',deferred:['meetings'],finishedAt:null}});restored.step=3
 assert.match(renderSetupHtml(restored),/data-guide-stage="coding" aria-current="step"/);assert.equal(journeyStatus(restored).meetings,'later')
})
test('knowledge enrichment lives in its tab, without inline provider credentials or duplicate naming in the guide',()=>{
 const state=model('knowledge');state.ui={...state.ui,page:'knowledge-bases',knowledgeView:'enrich'}
 state.sourceDraft={kind:'notion',token:'fixture-unsaved-token'};state.sourceImports={imports:[{id:'docs',name:'Documentation',kind:'github_repository_docs',projectId:'handbook',status:'ready'}]}
 const html=renderSetupHtml(state)
 for(const label of ['Upload documents or wiki exports','Connect GitHub knowledge','Connect Notion pages','Connect Jira / Huly board knowledge'])assert.ok(html.includes(label),label)
 assert.match(html,/data-source-manage="docs"/);assert.doesNotMatch(html,/data-source-form|data-source-field="token"|fixture-unsaved-token/)
})
test('board and recorder hosting choices open Integrations; connection forms stay out of the guide',()=>{
 for(const [stage,provider] of [['meetings','attendee']]){
  const html=renderSetupHtml(model(stage))
  for(const mode of ['local','cloud','connect'])assert.match(html,new RegExp(`data-integration="${provider}" data-provider-target="${mode}"`))
  assert.doesNotMatch(html,/data-secret-field=|data-env-field=|data-connection-field=/)
 }
 assert.match(renderSetupHtml(model('boards')),/Your shared project board is included/);assert.match(renderSetupHtml(model('boards')),/Connect an external board · optional/);
 assert.match(renderSetupHtml(model('meetings')),/data-action="setup-meeting-assistant" disabled/)
 const integration=model('meetings');integration.ui={...integration.ui,page:'integrations',integration:'attendee',providerModes:{attendee:'cloud'},guideReturn:'meetings'}
 const cloud=renderSetupHtml(integration)
 assert.match(cloud,/data-provider-cloud="attendee"/);assert.match(cloud,/data-provider-guide="attendee"/);assert.match(cloud,/Return to setup and continue/)
})
test('Hermes setup is in Coding agents and changed bridge credentials invalidate readiness',()=>{
 let state=model('coding');assert.match(renderSetupHtml(state),/data-nav="coding"/);assert.doesNotMatch(renderSetupHtml(state),/data-action="find-hermes"/)
 state.ui.page='coding';state.hermesInspection={cliFound:true,homeFound:true,message:'Hermes found.'}
 assert.match(renderSetupHtml(state),/Existing Hermes command found/);assert.equal(codingReady(state),false)
 state.fields.HERMES_BRIDGE_URL='https://hermes.example.test';state.runtime={externalHermesVerified:true};state.checks={models:{status:'connected'},hermes:{status:'connected'}}
 assert.equal(codingReady(state),true);state=applyDraftChange(state,'HERMES_EXTERNAL_BRIDGE_TOKEN','fixture-new-private-key',true);assert.equal(codingReady(state),false)
})
test('meeting email uses the dedicated Google calendar path and team chat offers optional providers',()=>{
 const state=model('invitation'),html=renderSetupHtml(state)
 assert.match(html,/dedicated calendar-backed account/);assert.match(html,/data-integration="google" data-calendar-target/);assert.doesNotMatch(html,/data-env-field="EMAIL_|data-secret-field=/)
 state.ui={...state.ui,page:'integrations',integration:'google',guideReturn:'invitation'};state.fields={CALENDAR_ID:'cal_fixture',CALENDAR_ACCOUNT_EMAIL:'nesterai@example.test',ATTENDEE_BASE_URL:'https://attendee.example.test'};state.secretFlags.ATTENDEE_API_KEY=true
 assert.match(renderSetupHtml(state),/data-action="save-meeting-calendar"/);assert.doesNotMatch(renderSetupHtml(state),/data-env-field="CALENDAR_ID"/)
 const optional=renderSetupHtml(model('integrations'));assert.match(optional,/Use Telegram, WhatsApp Business, Slack, Teams or email/);assert.match(optional,/data-integration="telegram"/);assert.match(optional,/data-integration="whatsapp"/)
})
test('verification links to New project and never embeds a project or knowledge creation form',()=>{
 const state=model('verify');state.fields.NESTERAI_CAPABILITIES='knowledge,meetings,development';state.checks.models={status:'connected'};state.mcpConnections=[{id:'board',revision:'r1',mappingConfigured:true}];state.connectionTests.board={ready:true,connectionRevision:'r1'}
 state.serviceStatus={services:['coordinator','member-portal','workflow-postgres','hermes','hermes-bridge'].map(id=>({id,running:true}))}
 assert.ok(dashboardNav().some(([id,label])=>id==='new-project'&&label==='New project'))
 assert.match(renderSetupHtml(state),/data-nav="new-project" disabled/)
 state.setupVerification=verificationReceipt(state,{models:{status:'passed'},services:{status:'passed'},boards:{status:'passed'}})
 const html=renderSetupHtml(state);assert.match(html,/data-nav="new-project" >Continue to New project/);assert.doesNotMatch(html,/data-project-field=|data-knowledge-base-form/)
 const project=renderSetupHtml({...state,ui:{...state.ui,page:'new-project'}});assert.match(project,/data-project-field="sourceMode"/);assert.match(project,/Create project/);assert.match(project,/data-project-field="name"/)
 state.onboarding={stage:'complete',deferred:['meetings','invitation'],finishedAt:'2026-11-17T00:00:00Z'};state.ui.guideStage='complete'
 assert.match(renderSetupHtml(state),/Unconfigured services remain visible/);assert.equal(journeyStatus(state).meetings,'later')
})

test('portal chat is presented as ready, with Telegram, Slack and WhatsApp as optional extras',()=>{
 const html=renderSetupHtml(model('integrations'))
 assert.match(html,/Chat with NesterAI is ready in the member portal/)
 assert.match(html,/<strong>Chat<\/strong>/);assert.doesNotMatch(html,/Other tools/)
 assert.match(html,/Optional: also chat from Telegram, Slack or WhatsApp/)
 assert.ok(html.indexOf('Chat with NesterAI is ready')<html.indexOf('Connect Telegram'),'the portal chat comes before the optional chat tools')
})

test('each project card opens its chat and explains the member account it needs',()=>{
 const state=model('verify');state.ui={...state.ui,page:'projects'};state.live={...state.live,projects:[{id:'pilot',name:'Pilot',policyRevision:'1',approverIds:[],communication:{provider:'portal',channelId:'portal:pilot'}}]}
 const html=renderSetupHtml(state)
 assert.match(html,/<button class="button primary small" type="button" data-project-chat="pilot">Open project chat<\/button>/)
 assert.match(html,/one-hour sign-in/)
 assert.match(html,/must be a member of this project, and an approver to approve work from chat/)
 assert.match(html,/href="[^"]*\?project=pilot#chat"[^>]*>Open chat directly/)
 assert.match(html,/In Pod · project chat and board/)
 // Asking for the member email happens inline on the card.
 state.ui.projectChatFor='pilot';state.live.projects[0].approverIds=['member:owner@example.test']
 const asking=renderSetupHtml(state)
 assert.match(asking,/data-project-chat-form="pilot"/);assert.match(asking,/type="email" required[^>]*value="owner@example.test"/)
})

test('the project chat sign-in link opens that project’s chat and rejects anything but a portal invitation',()=>{
 const token='a'.repeat(43),link=projectChatLink(`http://127.0.0.1:3510/members#invite=${token}`,'pilot')
 assert.equal(link.href,`http://127.0.0.1:3510/members?project=pilot#invite=${token}&next=chat`)
 for(const bad of ['javascript:alert(1)#invite='+token,'http://127.0.0.1:3510/members#invite=short','http://user:pw@127.0.0.1/members#invite='+token,'not a url'])assert.throws(()=>projectChatLink(bad,'pilot'),/sign-in link/)
})
