import test from 'node:test'
import assert from 'node:assert/strict'
import {applyAutomationPolicy,renderAutomationPolicy} from '../public/team-policy.js'
import {newConnectionDraft} from '../public/app.js'
import {connectionPayload} from '../public/mcp.js'
test('operator policy preserves reviewed boundaries and requires an explicit automatic-acceptance choice',()=>{
 const project={id:'pilot',board:{projectId:'native'},execution:{profile:'developer'},teamPolicy:{approvalMode:'four_gates'}},values={isolation:'container',syncDelivery:'on',reviewStages:'reviewer, security, operations',reviewDelegate:'member:reviewer',automaticAcceptance:'on',verification:JSON.stringify({revision:'a'.repeat(64)}),automaticEvaluation:'on',learningDelegate:'member:reviewer',evaluation:JSON.stringify({metric:'defects'})}
 const revised=applyAutomationPolicy(project,values);assert.deepEqual(revised.teamPolicy.review.stages,['reviewer','security','operations']);assert.equal(revised.execution.profile,'developer');assert.equal(revised.execution.isolation,'container');assert.equal(revised.teamPolicy.learning.automaticEvaluation,true);assert.match(renderAutomationPolicy(revised),/name="verification"/);assert.throws(()=>applyAutomationPolicy(project,{automaticAcceptance:'on'}),/Choose independent/);assert.throws(()=>applyAutomationPolicy(project,{verification:'invalid'}),/Correct/)
})
test('new MCP mappings include sprint response fields and preserve native string-array arguments',()=>{
 const draft=newConnectionDraft();assert.equal(draft.iteration.projectId,'projectId');assert.match(draft.tools.syncDelivery.arguments,/dependencyTaskIds/);assert.match(draft.tools.createIteration.arguments,/startsAt/)
})
