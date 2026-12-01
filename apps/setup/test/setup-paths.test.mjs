import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,renderSetupHtml,configurationStep} from '../public/app.js'
import {providerMode,renderProviderSetup} from '../public/setup-paths.js'
import {projectSetupAction} from '../public/service-console.js'
import {providerSupported} from '../lib/providers.mjs'

const page=(integration,extra={})=>{
 const base=createSetupState()
 return {...base,step:3,...extra,ui:{...base.ui,page:'integrations',integration,...extra.ui}}
}
test('a new recorder asks where to set up before asking for credentials; existing installations reopen the connection',()=>{
 const model=page('attendee'),html=renderSetupHtml(model)
 assert.equal(providerMode(model,'attendee'),'')
 assert.equal(providerMode({...model,providers:{providers:{attendee:{preparedAt:'2026-11-17'}}}},'attendee'),'local')
 for(const mode of ['local','cloud','connect'])assert.match(html,new RegExp(`data-provider-mode="${mode}"`))
 assert.doesNotMatch(html,/data-secret-field="ATTENDEE_API_KEY"/)
 assert.match(renderSetupHtml(page('attendee',{ui:{providerModes:{attendee:'connect'}}})),/data-secret-field="ATTENDEE_API_KEY"/)
 assert.equal(providerMode({...model,fields:{ATTENDEE_BASE_URL:'https://recorder.example.test'}},'attendee'),'connect')
})
test('local preparation reflects host support, while cloud instructions do not offer a local mutation',()=>{
 assert.equal(providerSupported('huly','darwin'),false);assert.equal(providerSupported('huly','linux'),true)
 const local=page('boards',{providers:{providers:{huly:{localSupported:false}}},ui:{providerModes:{huly:'local'}}})
 assert.doesNotMatch(renderSetupHtml(local),/data-provider-prepare=/)
 assert.match(renderSetupHtml(local),/Choose a Linux server/)
 const cloud=renderSetupHtml(page('attendee',{ui:{providerModes:{attendee:'cloud'}}}))
 assert.match(cloud,/data-provider-script="attendee"/);assert.doesNotMatch(cloud,/data-provider-prepare=/)
 const prepared=renderProviderSetup('attendee',page('attendee',{providers:{providers:{attendee:{localSupported:true,preparedAt:'2026-11-17',environmentPath:'<private-path>',startCommand:"env EXAMPLE='a' bash '<script>' start"}}},ui:{providerModes:{attendee:'local'}}}))
 assert.match(prepared,/do not establish a running service/);assert.match(prepared,/data-provider-setting=/);assert.doesNotMatch(prepared,/<script>/)
})
test('empty projects and knowledge bases lead to the first missing prerequisite without duplicate naming',()=>{
 let model=page('',{fields:{NESTERAI_CAPABILITIES:'development,knowledge'},ui:{page:'projects',projectAction:'create'}})
 const project=renderSetupHtml(model)
 assert.match(project,/Included Pod board/);assert.match(project,/data-project-field="sourceMode"/)
 model.ui.page='knowledge-bases'
 assert.match(renderSetupHtml(model),/data-knowledge-view="shared" aria-pressed="true"/)
 assert.doesNotMatch(renderSetupHtml(model),/data-project-field="name"/)
})
test('meeting attendance cannot be enabled before prerequisites; saved attendance can still be disabled',()=>{
 const model=page('',{ui:{page:'meetings'}})
 assert.match(renderSetupHtml(model),/data-env-checkbox="MEMBER_MEETING_CAPTURE_ENABLED" disabled/)
 assert.doesNotMatch(renderSetupHtml({...model,fields:{MEMBER_MEETING_CAPTURE_ENABLED:'true'}}),/data-env-checkbox="MEMBER_MEETING_CAPTURE_ENABLED" disabled/)
})

test('a fresh prepared checkout still starts with capability and host choices',()=>{
 const model={...createSetupState(),configRevision:1,preflight:{ready:true,prepared:true}}
 assert.equal(configurationStep(model),0)
 assert.equal(configurationStep({...model,savedStep:'models'}),1)
 assert.equal(configurationStep({...model,runtime:{servicesHealthy:true}}),3)
})

const projectOverview=()=>({...createSetupState(),step:3,live:{available:true,projects:[],spaces:[]},checks:{models:{status:'connected'}},serviceStatus:{services:[{id:'hermes',running:true},{id:'hermes-bridge',running:true}]}})

test('Projects offer the included board without an external connection',()=>{
 const model=projectOverview()
 assert.equal(projectSetupAction(model).label,'Create a project')
 assert.match(renderSetupHtml({...model,ui:{...model.ui,page:'projects'}}),/data-project-new[^>]*>Create a project/)
})
test('an optional external board cannot block the included project board',()=>{
 const model=projectOverview();model.mcpConnections=[{id:'board',revision:'r1',mappingConfigured:true}]
 assert.equal(projectSetupAction(model).label,'Create a project')
 model.connectionTests.board={ready:true,connectionRevision:'r1'}
 assert.equal(projectSetupAction(model).label,'Create a project')
 model.mcpConnections[0].revision='r2'
 assert.equal(projectSetupAction(model).label,'Create a project')
 model.connectionTests.board.connectionRevision='r2';model.mcpConnections[0].mappingConfigured=false
 assert.equal(projectSetupAction(model).label,'Create a project')
})
test('project setup directs missing runtime settings to coding setup and requires verified external bridges',()=>{
 const model=projectOverview()
 assert.equal(projectSetupAction({...model,fields:{NESTERAI_CAPABILITIES:'knowledge'}}).attributes,'data-nav="coding"')
 assert.equal(projectSetupAction({...model,live:{available:false}}).label,'Check Pod services')
 assert.equal(projectSetupAction({...model,dirtyKinds:['models']}).label,'Verify AI account')
 assert.equal(projectSetupAction({...model,serviceStatus:{services:[]}}).label,'Set up coding agents')
 assert.equal(projectSetupAction({...model,fields:{HERMES_BRIDGE_URL:'https://bridge.example.test'}}).label,'Set up coding agents')
})
