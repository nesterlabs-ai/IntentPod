import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,renderSetupHtml} from '../public/app.js'
import {journeyStages,applicableSetupStage} from '../public/setup-stages.js'
import {setupChecks,verificationReceipt,canFinishVerifiedSetup,canCreateVerifiedProject,verifySetupConnections} from '../public/setup-verification.js'
for(const [capabilities,expected]of [
 ['knowledge',['knowledge','integrations','verify']],
 ['meetings',['knowledge','meetings','invitation','integrations','verify']],
 ['knowledge,development',['knowledge','coding','boards','integrations','verify']],
 ['knowledge,meetings,development',['knowledge','coding','boards','meetings','invitation','integrations','verify']]
])test(`guide and verification include only selected capabilities: ${capabilities}`,()=>{
 const model={...createSetupState(),step:3,fields:{NESTERAI_CAPABILITIES:capabilities}}
 assert.deepEqual(journeyStages(model).map(([id])=>id),expected)
 assert.equal(setupChecks(model).some(row=>row.id==='coding'),capabilities.includes('development'))
 assert.equal(setupChecks(model).some(row=>row.id==='meetings'),capabilities.includes('meetings'))
 const html=renderSetupHtml(model)
 assert.match(html,new RegExp(`STEP 1 OF ${expected.length}`))
 if(!capabilities.includes('development'))assert.doesNotMatch(html,/data-guide-stage="coding"|data-guide-stage="boards"/)
})
test('standalone verification can finish without Hermes or a board, and never probes stale disabled credentials',async()=>{
 const model={...createSetupState(),step:3,configRevision:1,fields:{NESTERAI_CAPABILITIES:'knowledge',ATTENDEE_BASE_URL:'https://old.example.test',HERMES_BRIDGE_URL:'https://old-hermes.example.test'},secretFlags:{ATTENDEE_API_KEY:true},live:{available:true},checks:{models:{status:'connected'}},serviceStatus:{available:true,services:['coordinator','member-portal','workflow-postgres'].map(id=>({id,running:true}))},mcpConnections:[{id:'old',mappingConfigured:true}]}
 const calls=[],results=await verifySetupConnections(model,{operation:async(path,body)=>{calls.push(body.kind)},request:async path=>{calls.push(path);return path==='/state'?{checks:model.checks}:path==='/runtime'?model.live:model.serviceStatus}})
 assert.equal(calls.some(path=>/hermes|attendee|mcp/.test(path)),false)
 model.setupVerification=verificationReceipt(model,results)
 assert.equal(canFinishVerifiedSetup(model),true);assert.equal(canCreateVerifiedProject(model),false)
 model.ui={...model.ui,page:'dashboard',guideStage:'verify'}
 const html=renderSetupHtml(model);assert.match(html,/Finish selected setup/);assert.doesNotMatch(html,/Continue to New project/)
 assert.equal(applicableSetupStage(model,'coding'),'integrations')
})
