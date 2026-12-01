import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState} from '../public/app.js'
import {firstUseReadiness,renderFirstUseSetup} from '../public/first-use.js'
import {renderFirstUse} from '../../member-portal/public/first-use.js'
const model=()=>({...createSetupState(),fields:{NESTERAI_CAPABILITIES:'knowledge,meetings,development'},live:{available:true},checks:{models:{status:'connected'}},serviceStatus:{services:['coordinator','member-portal','workflow-postgres'].map(id=>({id,running:true}))}})
test('core health alone cannot claim the recorder or coding runtime is installed or connected',()=>{
 const state=model()
 assert.equal(firstUseReadiness(state,'knowledge').connected,true)
 for(const kind of ['meetings','development'])assert.equal(firstUseReadiness(state,kind).installed,false)
 state.serviceStatus.services.push({id:'hermes',running:true},{id:'hermes-bridge',running:true})
 assert.equal(firstUseReadiness(state,'development').installed,true)
 assert.equal(firstUseReadiness(state,'development').connected,true)
 state.mcpConnections=[{id:'board',mappingConfigured:true}];state.connectionTests={board:{ready:true}}
 assert.equal(firstUseReadiness(state,'development').connected,true)
 state.providers={providers:{attendee:{startedAt:'2026-11-17'}}};state.serviceStatus.services.push({id:'meeting-ingest',running:true})
 assert.equal(firstUseReadiness(state,'meetings').installed,true)
 assert.equal(firstUseReadiness(state,'meetings').connected,false)
})
test('saved end-to-end status names its destination and does not imply a current connection',()=>{
 const state=model();state.firstUse={runs:[{kind:'meetings',projectId:'fixture-pilot',status:'tested'}]}
 const html=renderFirstUseSetup(state,'https://portal.example.test/members')
 assert.match(html,/End-to-end tested · fixture-pilot/);assert.match(html,/Connection needed/)
})
test('knowledge readers receive role guidance without write-test controls',()=>{
 const state={projects:[{id:'knowledge',name:'Shared',kind:'space',capabilities:{source:false,transcript:false,meeting:false,development:false}}],selectedProjectId:'knowledge',access:{status:'connected'},capabilities:{enabled:['knowledge','meetings']}}
 const html=renderFirstUse(state)
 assert.match(html,/grant editor access/);assert.doesNotMatch(html,/data-first-use-start/)
})
