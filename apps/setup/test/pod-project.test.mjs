import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,renderSetupHtml} from '../public/app.js'
import {registerProject} from '../public/mcp.js'
import {validateProjectInput} from '../lib/deploy.mjs'
import {verifySetupConnections} from '../public/setup-verification.js'
import {initialTeamPayload,renderInitialProjectTeam} from '../public/project-team.js'

test('project creation accepts blank approval and review emails without inventing members or authority',async()=>{
 const model=createSetupState();Object.assign(model.projectDraft,{name:'Unstaffed studio',repository:'https://git.example.test/studio.git'})
 let saved;const {draft}=await registerProject(model,{operation:async(_path,body)=>{saved=body},request:async()=>({projects:[{id:'unstaffed-studio'}]})});const input=validateProjectInput(draft)
 for(const key of ['approverIds','reviewerIds','releaseApproverIds','memberIds']){assert.deepEqual(saved[key],[]);assert.deepEqual(input[key],[])}
 const payload=initialTeamPayload({id:'unstaffed-studio',board:{provider:'pod'},policyRevision:'1'},{});assert.deepEqual(payload,{expectedPolicyRevision:'1',memberIds:[],approverIds:[],reviewerIds:[],releaseApproverIds:[]})
 assert.doesNotMatch(renderInitialProjectTeam({id:'unstaffed-studio',name:'Studio',board:{provider:'pod'}}),/required|authorized approver identity/i)
 model.step=3;model.ui.page='new-project';model.live={available:true};model.checks.models={status:'connected'};model.serviceStatus={services:['hermes','hermes-bridge'].map(id=>({id,running:true}))};const html=renderSetupHtml(model);assert.match(html,/Approver emails · optional/);assert.match(html,/Independent reviewer emails · optional/);assert.match(html,/Leave these blank/)
})

test('included board needs only a named repository project and accountable members, without external discovery',async()=>{
 const model=createSetupState();model.projectDraft={...model.projectDraft,id:'studio',name:'Studio',repository:'https://example.test/repo.git',memberIds:['writer@example.test'],approverIds:['owner@example.test'],reviewerIds:['reviewer@example.test']}
 const calls=[],result=await registerProject(model,{operation:async(path,body)=>calls.push({path,body}),request:async()=>({projects:[{id:'studio'}]})}),input=validateProjectInput(result.draft)
 assert.equal(calls.length,1);assert.equal(input.boardProvider,'pod');assert.equal(input.workspaceId,'intentpod');assert.equal(input.boardProjectId,'studio');assert.equal(input.channelId,'portal:studio');assert.deepEqual(new Set(input.memberIds),new Set(['member:writer@example.test','member:owner@example.test','member:reviewer@example.test']))
 model.step=3;model.live={available:true};model.checks.models={status:'connected'};model.serviceStatus={services:['hermes','hermes-bridge'].map(id=>({id,running:true}))};model.ui.page='new-project'
 const html=renderSetupHtml(model);assert.match(html,/Included Pod board/);assert.match(html,/data-project-field="name"/);assert.doesNotMatch(html,/Choose a board connection first/)
})
test('verification distinguishes included board health from optional external mapping failures',async()=>{
 const model={...createSetupState(),fields:{NESTERAI_CAPABILITIES:'knowledge,development'},mcpConnections:[{id:'jira',mappingConfigured:false}],live:{available:true},serviceStatus:{available:true,services:['coordinator','member-portal','workflow-postgres'].map(id=>({id,running:true}))}}
 const result=await verifySetupConnections(model,{operation:async()=>{},request:async path=>path==='/state'?{checks:{models:{status:'connected'}}}:path==='/runtime'?model.live:path==='/services'?model.serviceStatus:{ready:false}})
 assert.equal(result.boards.status,'passed');assert.equal(result.boards.provider,'pod');assert.equal(result['board:jira'].status,'failed')
})
