import test from 'node:test'
import assert from 'node:assert/strict'
import { advanceWizard, applyDraftChange, calendarReady, canDeploy, configPayload, createSetupState, DELIVERY_STATES, firstIncompleteStep, mergeServerState, newConnectionDraft, operationProgress, renderSetupHtml, safeUrl, servicesRunning, slackManifest, shareNesterAIConfiguration, separateSarahConfiguration, withModelDefaults } from '../public/app.js'
import { connectionPayload, registerProject,restoreConnectionDraft,saveMcpConnection,testMcpConnection,updateToolArgument } from '../public/mcp.js'
import {dashboardNav,workspaceNavigation} from '../public/app.js'

test('workspace navigation separates daily project work from configuration and respects selected capabilities',()=>{
 const model=createSetupState();model.step=3;model.launchStage='workspace';model.ui.workspaceMode=true
 assert.deepEqual(dashboardNav(model).map(([id])=>id),['projects','new-project','members'])
 const navigation=workspaceNavigation(model)
 assert.match(navigation,/#board/);assert.match(navigation,/#knowledge/);assert.match(navigation,/#agents/);assert.match(navigation,/data-workspace-mode="settings"/)
 model.ui.workspaceMode=false;assert.match(workspaceNavigation(model),/Back to workspace/)
 model.launchStage='setup';assert.equal(workspaceNavigation(model),'')
 model.ui.workspaceMode=true;model.fields.NESTERAI_CAPABILITIES='knowledge'
 assert.deepEqual(dashboardNav(model).map(([id])=>id),['knowledge-bases','members']);assert.doesNotMatch(workspaceNavigation(model),/#board|#agents/)
})

const prepared=()=>({...createSetupState(),preflight:{ready:true,prepared:true},checks:{models:{status:'connected'}}})
test('opening a project board keeps the current tab and selects that project',()=>{
  const state=prepared()
  state.step=3
  state.ui.page='projects'
  state.live={available:true,projects:[{id:'studio',name:'Studio'}]}
  const html=renderSetupHtml(state)
  const link=html.match(/<a class="project-name"[^>]*>Studio<span[^>]*> · Open project board<\/span><\/a>/)?.[0]
  assert.ok(link)
  assert.ok(html.indexOf(link)<html.indexOf('data-project-settings="studio"'))
  assert.doesNotMatch(html,/role="dialog"/,'settings stay closed until opened')
  assert.doesNotMatch(html,/<details class="project-settings"/,'settings no longer expand inside the card')
  state.ui.openProject='studio'
  const open=renderSetupHtml(state)
  assert.match(open,/<section class="modal project-settings-panel" role="dialog" aria-modal="true" aria-labelledby="project-settings-title"[\s\S]*<h2 id="project-settings-title">Studio<\/h2>[\s\S]*data-project-settings-close/)
  assert.ok(open.indexOf('class="project-grid"')<open.indexOf('project-settings-panel'),'the panel renders outside the card grid, so the card keeps its grid position')
  assert.match(open,/data-project-initialize="studio"/)
  assert.match(link,/href="[^"]*\/members\?project=studio#board"/)
  assert.doesNotMatch(link,/\btarget=/)
})
test('fresh core setup deploys before any board, Slack or project requirement',()=>{
  const state=prepared();assert.equal(state.profile,'core');assert.equal(canDeploy(state),true);assert.equal(state.projects.length,0);assert.equal(firstIncompleteStep(state),2)
  const html=renderSetupHtml(createSetupState());assert.match(html,/Where will your Pod run/);assert.match(html,/data-capability="knowledge"/);assert.doesNotMatch(html,/data-env-field="HULY_URL"/)
})
test('the actual three-step browser action deploys core without touching board or channel probes',async()=>{
  let state=createSetupState(),operation=null,prepared=false;const fields={},checks={},calls=[]
  const snapshot=()=>({config:{profile:'core',fields,secrets:{}},checks,projects:[],operation})
  const boundary={request:async(path,options={})=>{calls.push(path);if(path==='/preflight')return{ready:true,prepared};if(path==='/runtime')return{available:operation?.type==='deploy'&&operation?.status==='succeeded'};if(path==='/state')return snapshot();if(path==='/config'){Object.assign(fields,options.body.fields);return snapshot()}throw new Error(path)},operation:async(path,body={})=>{calls.push(path+':'+(body.kind||''));if(path==='/prepare')prepared=true;if(path==='/connections/test'){assert.equal(body.kind,'models');checks.models={status:'connected'}}operation={type:path.slice(1),status:'succeeded',result:path==='/deploy'?{servicesHealthy:true,integrationsReady:false}:{}};return operation}}
  state=await advanceWizard(state,boundary);assert.equal(state.step,1);state=applyDraftChange(state,'SARAH_MODEL','fixture-model');state=applyDraftChange(state,'OPENAI_API_KEY','fixture-model-secret',true);state=await advanceWizard(state,boundary);assert.equal(state.step,2);state=await advanceWizard(state,boundary);assert.equal(state.step,3);assert.equal(servicesRunning(state),true);assert.ok(calls.includes('/deploy:'));assert.equal(calls.some(path=>/huly|slack|project/.test(path)),false)
  const html=renderSetupHtml(state);assert.match(html,/Your Pod core is running/);assert.match(html,/Knowledge base is already set up/);assert.doesNotMatch(html,/fixture-model-secret/)
})
test('editing the model invalidates deployment verification, but optional board edits do not block core',()=>{
  let state=prepared();state=applyDraftChange(state,'HULY_URL','https://space.example.test');assert.equal(canDeploy(state),true);state=applyDraftChange(state,'OPENAI_API_KEY','fixture-new-key',true);assert.equal(canDeploy(state),false)
})
test('service health persists across later operations and live unavailability overrides saved health',()=>{
  const state=prepared();state.runtime={servicesHealthy:true};state.operation={type:'project',status:'succeeded'};assert.equal(firstIncompleteStep(state),3);state.live={available:false};assert.equal(servicesRunning(state),false)
})
test('dashboard sections expose repeatable integrations and projects instead of a first-project wizard',()=>{
  const state=prepared();state.step=3;state.runtime={servicesHealthy:true};state.ui.page='integrations';state.ui.integration='boards';state.ui.providerModes={huly:'connect'};let html=renderSetupHtml(state);assert.match(html,/Jira MCP/);assert.match(html,/Private HTTP headers/);assert.match(html,/Add another connection/);assert.match(html,/real email, project and action/);state.ui.page='projects';state.live={available:true};state.serviceStatus={services:[{id:'hermes',running:true},{id:'hermes-bridge',running:true}]};html=renderSetupHtml(state);assert.match(html,/Create a project/);assert.match(html,/requires no redeployment/);assert.doesNotMatch(html,/Connect Space for/)
})
test('transport discovery saves write-only credentials and uses the actual returned catalog',async()=>{
  let state=createSetupState();state.connectionDraft={...newConnectionDraft(),id:'team-board',name:'Team board',endpoint:'https://mcp.example.test',headers:JSON.stringify({Authorization:'Bearer fixture-private'})};const calls=[]
  const request=async(path,options={})=>{calls.push({path,options});if(path==='/mcp/connections'&&options.method==='POST')return{connection:{id:'team-board'}};if(path.endsWith('/discover'))return{mappingConfigured:false,tools:[{name:'actual-tool',inputSchema:{type:'object'}}],projects:[]};return{connections:[{id:'team-board',name:'Team board'}]}}
  state=await saveMcpConnection(state,request);assert.equal(state.connectionDraft.headers,'');assert.equal(state.discoveries['team-board'].tools[0].name,'actual-tool');assert.equal(calls[0].options.body.headers.Authorization,'Bearer fixture-private');assert.equal('mapping' in calls[0].options.body,false)
})
test('mapping save requires all actions, exact field templates and all delivery states',()=>{
  const draft={...newConnectionDraft(),id:'team-board',name:'Team board',endpoint:'https://mcp.example.test'};assert.throws(()=>connectionPayload(draft,true),/Choose the getTask tool/)
  for(const operation of Object.values(draft.tools))operation.name='actual-tool';for(const state of DELIVERY_STATES)draft.stateMap[state]='Existing native column'
  const payload=connectionPayload(draft,true);assert.equal(payload.mapping.tools.checkAccess.arguments.email,'{{email}}');assert.equal(payload.mapping.tools.checkAccess.arguments.action,'{{action}}');assert.equal('headers' in payload,false);assert.equal(Object.keys(payload.stateMap).length,11)
})
test('saved mappings reopen without returning credentials and permit credential-only rotation',()=>{
  const draft=restoreConnectionDraft(newConnectionDraft(),{id:'team-board',name:'Board',endpoint:'https://mcp.example.test',mapping:{tools:{getTask:{name:'fetch_task',arguments:{id:'{{taskId}}'}}},task:{id:'task.key'}},stateMap:{running:'Doing'},configuredHeaderNames:['Authorization']});assert.equal(draft.headers,'');assert.equal(draft.tools.getTask.name,'fetch_task');assert.equal(JSON.parse(draft.tools.getTask.arguments).id,'{{taskId}}');assert.equal(draft.task.id,'task.key');assert.equal(draft.stateMap.running,'Doing')
})
test('live project registration selects an actual discovered board identity and supports another project without deploying',async()=>{
  let model=prepared();model.projectDraft={...model.projectDraft,id:'pilot',name:'Pilot',boardProvider:'mcp',connectionId:'jira',boardProjectId:'PAY',repository:'/fixture/repository',approverIds:['Owner@example.test'],reviewerIds:['reviewer@example.test']};model.discoveries.jira={projects:[{id:'PAY',name:'Payments',workspaceId:'acme'}]};model=await testMcpConnection(model,'jira',async()=>({ready:true,projects:model.discoveries.jira.projects}));const calls=[]
  const result=await registerProject(model,{operation:async(path,body)=>{calls.push({path,body})},request:async()=>({projects:[{id:'pilot'}]})});assert.equal(result.draft.workspaceId,'acme');assert.equal(calls[0].body.name,'Payments');assert.equal(calls[0].path,'/project');assert.equal(calls[0].body.connectionId,'jira');assert.equal(calls[0].body.communicationProvider,'portal');assert.deepEqual(calls[0].body.approverIds,['member:owner@example.test']);assert.equal(calls.some(call=>call.path==='/deploy'),false)
  model.projectDraft.boardProjectId='not-discovered';await assert.rejects(registerProject(model,{request:async()=>{},operation:async()=>{}}),/discovered projects/)
})
test('server refresh preserves private drafts in memory without exposing secrets on review',()=>{
  let state=applyDraftChange(createSetupState(),'OPENAI_API_KEY','fixture-review-private',true);state=mergeServerState(state,{config:{profile:'foundation',fields:{},secrets:{OPENAI_API_KEY:true}}});assert.equal(state.profile,'foundation');state.step=2;assert.doesNotMatch(renderSetupHtml(state),/fixture-review-private/);assert.equal(state.secretDraft.OPENAI_API_KEY,'fixture-review-private')
})
test('calendar identity stays controlled and separate Sarah credentials remain independent',()=>{
 let state=createSetupState();state=applyDraftChange(state,'CALENDAR_ACCOUNT_EMAIL','unverified@example.test');assert.deepEqual(configPayload(state).fields,{})
 state.secretDraft={COORDINATOR_PROVIDER_API_KEY:'fixture-shared'};state.fields.COORDINATOR_LLM_MODEL='fixture-model'
 const shared=shareNesterAIConfiguration(state);assert.equal(shared.secretDraft.OPENAI_API_KEY,'fixture-shared');assert.equal(shared.fields.SARAH_MODEL,'fixture-model')
 const separate=separateSarahConfiguration(shared);assert.equal(separate.ui.separateModel,true);assert.equal(separate.fields.NESTERAI_MODELS_SHARED,'false')
 separate.secretDraft.OPENAI_API_KEY='fixture-sarah-only';assert.equal(withModelDefaults(separate).secretDraft.COORDINATOR_PROVIDER_API_KEY,'fixture-shared')
})

test('untrusted provider names and schemas are escaped in the actual integration page',()=>{
  const state=prepared();state.step=3;state.ui.page='integrations';state.ui.integration='boards';state.connectionDraft.id='board';state.discoveries.board={tools:[{name:'<script>bad</script>',inputSchema:{}}]};const html=renderSetupHtml(state);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>bad/);assert.equal(safeUrl('javascript:bad()'),'');assert.equal(safeUrl('https://user:secret@example.test'),'')
})
test('deployment progress remains CSP-safe and optional Slack callbacks carry no secrets',()=>{
  assert.equal(operationProgress({steps:[{status:'complete'},{status:'running'}]}).percent,50);const manifest=slackManifest('https://nester.example.test');assert.equal(manifest.settings.event_subscriptions.request_url,'https://nester.example.test/slack/events');assert.throws(()=>slackManifest('http://localhost'),/public HTTPS/)
})

test('flat schema arguments use typed context controls and optional reconciliation tools can remain unselected',()=>{
  const state=prepared();state.step=3;state.ui.page='integrations';state.ui.integration='boards';state.connectionDraft={...newConnectionDraft(),id:'board',name:'Board',endpoint:'https://mcp.example.test'};state.connectionDraft.tools.getTask.name='read_task';state.discoveries.board={tools:[{name:'read_task',inputSchema:{type:'object',properties:{key:{type:'string'},limit:{type:'integer'}},required:['key']}}]};const html=renderSetupHtml(state);assert.match(html,/data-mcp-argument-mode="getTask"/);assert.match(html,/taskId from delivery context/);assert.match(html,/Bearer token/);assert.match(html,/Advanced argument JSON/);assert.match(html,/comment · body response path/)
  const draft=state.connectionDraft;for(const name of ['getTask','createTask','updateTask','addComment','checkAccess','listProjects'])draft.tools[name].name='fixture-tool';for(const key of DELIVERY_STATES)draft.stateMap[key]='Native column';const payload=connectionPayload(draft,true);assert.equal('findTasks' in payload.mapping.tools,false);assert.equal(payload.mapping.comment.body,'body');assert.equal(payload.mapping.comment.taskId,'taskId');assert.equal(payload.mapping.comment.projectId,'projectId')
  let tool=updateToolArgument(draft.tools.getTask,'key','taskId');assert.equal(JSON.parse(tool.arguments).key,'{{taskId}}');tool=updateToolArgument(tool,'limit','literal','20','integer');assert.equal(JSON.parse(tool.arguments).limit,20);draft.bearerToken='fixture-private-bearer';assert.equal(connectionPayload(draft).headers.Authorization,'Bearer fixture-private-bearer')
})
test('staffing and native runtime settings are concrete operator controls with write-only credentials',()=>{
 const model={...prepared(),step:3,ui:{...prepared().ui,page:'projects'},live:{projects:[{id:'pilot',name:'Pilot',policyRevision:'1',team:[{id:'dev',role:'developer',profile:'dev',model:'configured-model',capacity:1,enabled:true}]}]}}
 let html=renderSetupHtml(model);assert.match(html,/data-team-policy="pilot"/);assert.match(html,/name="approvalMode"/);assert.match(html,/configured-model/)
 html=renderSetupHtml({...model,ui:{...model.ui,page:'members'}});assert.doesNotMatch(html,/TEAMS_APP_SECRET|NESTERAI_MODEL_PROXY_PROVIDERS|LIVE_MEETING_BINDINGS/);assert.match(renderSetupHtml({...model,ui:{...model.ui,page:'integrations',integration:'teams'}}),/TEAMS_APP_SECRET/);assert.match(renderSetupHtml({...model,ui:{...model.ui,page:'deploy'}}),/NESTERAI_MODEL_PROXY_PROVIDERS/);assert.match(renderSetupHtml({...model,ui:{...model.ui,page:'meetings'}}),/LIVE_MEETING_BINDINGS/)
})
test('a NesterAI key saved for another provider is not presented as saved after choosing Claude',()=>{
 const state=createSetupState();state.step=1;state.secretFlags={...state.secretFlags,COORDINATOR_PROVIDER_API_KEY:true};state.ui.savedModelProviders={nesterai:'openai',nesteraiMode:'chatgpt_subscription'}
 state.ui.coordinatorPreset='anthropic';state.fields.COORDINATOR_AUTH_MODE='api_key'
 const field=/<input id="field-COORDINATOR_PROVIDER_API_KEY"[^>]*>/.exec(renderSetupHtml(state))[0]
 assert.match(renderSetupHtml(state),/<label for="field-COORDINATOR_PROVIDER_API_KEY">Claude API key<\/label>/);assert.match(renderSetupHtml(state),/<label for="field-COORDINATOR_LLM_MODEL">Claude model<\/label>/);assert.doesNotMatch(renderSetupHtml(state),/NesterAI (?:model|API key)</)
 state.ui.coordinatorPreset='openai';state.fields.COORDINATOR_AUTH_MODE='chatgpt_subscription';assert.match(renderSetupHtml(state),/>ChatGPT model<\/label>/);state.ui.coordinatorPreset='anthropic';state.fields.COORDINATOR_AUTH_MODE='api_key'
 assert.doesNotMatch(field,/Saved securely/);assert.match(field,/required/);assert.match(renderSetupHtml(state),/Paste a Claude API key/)
 state.ui.savedModelProviders={nesterai:'anthropic',nesteraiMode:'api_key'}
 assert.match(/<input id="field-COORDINATOR_PROVIDER_API_KEY"[^>]*>/.exec(renderSetupHtml(state))[0],/Saved securely/)
 state.checks={models:{kind:'models',status:'connected',message:'Sarah and NesterAI model connections are verified.'}};state.dirtyKinds=['models']
 const html=renderSetupHtml(state);assert.doesNotMatch(html,/model connections are verified/);assert.match(html,/Save and verify to check them/)
})
test('NesterAI comes first with Sarah folded by default and explicit separate configuration',()=>{
 const state=createSetupState();state.step=1;const html=renderSetupHtml(state)
 assert.equal(state.ui.separateModel,false);assert.ok(html.indexOf('id="nesterai-model-heading"')<html.indexOf('id="sarah-model-heading"'));assert.match(html,/Use separate configuration/);assert.match(html,/aria-expanded="false"/);assert.match(html,/Uses NesterAI’s provider/);assert.doesNotMatch(html,/data-env-field="SARAH_MODEL"/);assert.match(html,/data-env-field="COORDINATOR_LLM_MODEL"/)
 const expanded=separateSarahConfiguration(state),open=renderSetupHtml(expanded);assert.match(open,/data-env-field="SARAH_MODEL"/);assert.match(open,/aria-expanded="true"/);assert.match(open,/Use NesterAI’s configuration/)
 expanded.fields.SARAH_AUTH_MODE='chatgpt_subscription';expanded.fields.COORDINATOR_AUTH_MODE='chatgpt_subscription';const subscriptions=renderSetupHtml(expanded);assert.match(subscriptions,/data-model-connect="sarah"/);assert.match(subscriptions,/data-model-connect="nesterai"/)
 expanded.ui.preset='anthropic';expanded.fields.SARAH_AUTH_MODE='api_key';const claude=renderSetupHtml(expanded);assert.match(claude,/Claude needs an API key/);assert.match(claude,/Pro and Max subscriptions can’t be connected/);assert.doesNotMatch(claude,/data-model-connect="sarah"/)
 const folded=renderSetupHtml(shareNesterAIConfiguration(expanded));assert.doesNotMatch(folded,/data-env-field="SARAH_MODEL"/)
})

test('changing capabilities on Deploy offers verification and preserves selections until they are verified',async()=>{
 let model={...prepared(),step:2,maxStep:2,fields:{NESTERAI_CAPABILITIES:'meetings,knowledge,development',COORDINATOR_LLM_MODEL:'fixture-model'},dirtyFields:{NESTERAI_CAPABILITIES:true},dirtyKinds:['models'],secretDraft:{COORDINATOR_PROVIDER_API_KEY:'fixture-unsaved-key'}}
 let fields={},checks={models:{status:'connected'}},operation=null;const calls=[]
 const snapshot=()=>({config:{profile:'core',fields,secrets:{}},checks,projects:[],operation})
 const boundary={request:async(path,options={})=>{calls.push(path);if(path==='/config'){fields={...fields,...options.body.fields};return snapshot()}if(path==='/state')return snapshot();throw new Error(path)},operation:async(path,body)=>{calls.push(path);assert.equal(path,'/connections/test');assert.equal(body.kind,'models');checks={models:{status:'connected'}};operation={type:'checks',status:'succeeded'}}}
 assert.equal(canDeploy(model),false)
 let html=renderSetupHtml(model);assert.match(html,/capabilities or model settings changed/);assert.match(html,/<button[^>]+id="primary-action"(?![^>]*disabled)[^>]*>Review models<\/button>/)
 model=await advanceWizard(model,boundary)
 assert.equal(model.step,1);assert.deepEqual(calls,[]);assert.equal(model.fields.NESTERAI_CAPABILITIES,'meetings,knowledge,development');assert.equal(model.secretDraft.COORDINATOR_PROVIDER_API_KEY,'fixture-unsaved-key')
 model=await advanceWizard(model,boundary)
 assert.equal(model.step,2);assert.equal(fields.NESTERAI_CAPABILITIES,'meetings,knowledge,development');assert.equal(canDeploy(model),true);assert.equal(calls.includes('/deploy'),false)
 html=renderSetupHtml(model);assert.match(html,/<button[^>]+id="primary-action"(?![^>]*disabled)[^>]*>Deploy core services<\/button>/);assert.doesNotMatch(html,/fixture-unsaved-key/)
})

test('Deploy routes missing host preparation to Welcome and keeps active operations disabled',async()=>{
 for(const preflight of [null,{ready:false,prepared:true},{ready:true,prepared:false}]){
  const model={...prepared(),step:2,maxStep:2,preflight},calls=[]
  const next=await advanceWizard(model,{request:async()=>calls.push('request'),operation:async()=>calls.push('deploy')})
  assert.equal(next.step,0);assert.deepEqual(calls,[]);assert.equal(canDeploy(model),false)
 }
 const html=renderSetupHtml({...prepared(),step:2,busy:true});assert.match(html,/<button[^>]+id="primary-action"[^>]*disabled[^>]*>Working…<\/button>/)
})


test('deployment refreshes the initially unavailable coordinator before checking health',async()=>{
 let model={...prepared(),step:2,maxStep:2,live:{available:false,message:'Deploy core services.'}},deployed=false;const calls=[]
 const boundary={request:async(path)=>{calls.push(path);if(path==='/config')return{};if(path==='/state')return{config:{profile:'core',fields:{},secrets:{}},checks:{models:{status:'connected'}},runtime:{servicesHealthy:deployed},operation:{type:'deploy',status:deployed?'succeeded':'queued',result:{servicesHealthy:deployed}}};if(path==='/runtime')return{available:deployed,connections:[],projects:[],spaces:[]};throw new Error(path)},operation:async(path)=>{calls.push(path);assert.equal(path,'/deploy');deployed=true}}
 model=await advanceWizard(model,boundary)
 assert.equal(model.step,3);assert.equal(model.live.available,true);assert.equal(servicesRunning(model),true);assert.equal(calls.filter(path=>path==='/deploy').length,1);assert.ok(calls.lastIndexOf('/runtime')>calls.indexOf('/deploy'));assert.match(renderSetupHtml(model),/Your Pod core is running/)
})

test('saved deployment success cannot bypass a fresh unreachable coordinator result',async()=>{
 let current={...prepared(),step:2,maxStep:2,live:{available:false}}
 const request=async(path)=>{if(path==='/config')return{};if(path==='/state')return{config:{profile:'core',fields:{},secrets:{}},checks:{models:{status:'connected'}},runtime:{servicesHealthy:true},operation:{type:'deploy',status:'succeeded',result:{servicesHealthy:true}}};if(path==='/runtime')return{available:false,message:'Coordinator is temporarily unreachable.'};throw new Error(path)}
 await assert.rejects(advanceWizard(current,{request,operation:async()=>{},onState:next=>current=next}),/Coordinator is temporarily unreachable/)
 assert.equal(current.step,2);assert.equal(servicesRunning(current),false)
})
