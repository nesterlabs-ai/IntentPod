import { describe,expect,it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { artifactDigest, type BoardAdapter, type BoardTask, type FeatureScope, type ProjectBinding } from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'

const project:ProjectBinding={id:'pilot',name:'Pilot',board:{provider:'mcp',workspaceId:'studio',projectId:'native'},repository:{url:'https://example.test/repo',baseBranch:'main',baseRevision:'a'.repeat(40)},execution:{profile:'sarah',maxRuntimeSeconds:120,maxRetries:2},communication:{provider:'member',channelId:'portal:pilot'},approverIds:['owner'],reviewerIds:['reviewer'],releaseApproverIds:['owner'],policyRevision:'v3',team:[{id:'dev',role:'developer',profile:'developer',model:'configured-model',capacity:1,enabled:true}],teamPolicy:{approvalMode:'four_gates',maxCostMicros:1000,assignmentReserveMicros:500,autoClarify:true,standupHourUtc:0,customerActorIds:['customer']}}
const scope:FeatureScope={title:'Invoice export',description:'Export approved invoice totals.',acceptanceCriteria:['Export contains the invoice total.'],sources:[{id:'invoice-rule',source:'document',revision:'1'}],artifacts:[{id:'design:invoice',kind:'design',revision:'1',title:'Invoice export design',content:'Use the existing invoice total.',authorId:'designer',proposal:true,dependsOn:['invoice-rule'],sources:[{id:'invoice-rule',source:'document'}]},{id:'plan:invoice',kind:'plan',revision:'1',title:'Invoice implementation',content:'Add export then verify exact total.',authorId:'planner',proposal:true,dependsOn:['design:invoice'],sources:[{id:'invoice-rule',source:'document'}]}]}
async function fixture(binding:ProjectBinding=project){
  const store=new InMemoryWorkflowStore(),tasks=new Map<string,BoardTask>(),denied=new Set<string>()
  const board:BoardAdapter={checkAccess:async({actorId})=>!denied.has(actorId),getTask:async({taskId})=>tasks.get(taskId)??null,createTask:async({scope,project,correlationId})=>{const task={id:correlationId,projectId:project.id,title:scope.title,description:scope.description,revision:'1'};tasks.set(task.id,task);return task},addComment:async()=>{},updateTask:async({taskId,state})=>{const task={...tasks.get(taskId)!,state};tasks.set(taskId,task);return task}}
  const c=new DeliveryCoordinator({store,board,now:()=>new Date().toISOString(),execution:{submit:async assignment=>({assignmentId:assignment.id,externalTaskId:'remote',state:'queued'}),find:async()=>null,status:async({assignmentId,externalTaskId})=>({assignmentId,externalTaskId,state:'running'}),answer:async()=>{},control:async()=>({state:'cancelled'})},communication:{send:async message=>({id:message.id,channelId:message.channelId,externalMessageId:message.id})}})
  await c.registerProject(binding);const work=await c.propose({eventId:'initial',projectId:project.id,scope});await c.process();return {c,store,work,denied,tasks}
}
async function gates(f:Awaited<ReturnType<typeof fixture>>,maxCostMicros=500){
  const access={repositories:[project.repository.url],systems:[],actions:['read','write','test','commit'],maxCostMicros}
  for(const gate of ['design','plan','access','go_ahead'] as const){const current=await f.c.getFeature(f.work.id);await f.c.lifecycle.approveGate(current.id,{actorId:'owner',scopeHash:current.currentScopeHash,gate,artifactHash:artifactDigest(current,gate,gate==='access'?access:undefined),...(gate==='access'?{access}:{})})}
}
describe('V3 delivery authority',()=>{
  it('requires the four approvals on a new unmetered project, then queues its authorized assignment',async()=>{
    const f=await fixture({...project,teamPolicy:undefined,approvalMode:'four_gates'})
    const approve=()=>f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})
    await expect(approve()).rejects.toMatchObject({code:'approval_gates_missing'})
    await gates(f,0)
    const assignment=await approve()
    expect(assignment.access?.repositories).toEqual([project.repository.url])
    expect(assignment.maxCostMicros).toBeUndefined()
    await f.c.process()
    expect((await f.c.getFeature(f.work.id)).state).toBe('running')
  })
  it('requires four exact revision approvals before staffing and reserving spend',async()=>{
    const f=await fixture();await expect(f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})).rejects.toMatchObject({code:'approval_gates_missing'})
    await gates(f)
    const assignment=await f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})
    expect(assignment).toMatchObject({memberId:'dev',profile:'developer',model:'configured-model',maxCostMicros:500})
    expect((await f.store.read()).lifecycle?.reservations[assignment.id].amountMicros).toBe(500)
    const other=await f.c.propose({eventId:'second',projectId:project.id,scope});await f.c.process()
    for(const gate of ['design','plan','access','go_ahead'] as const){const grant={repositories:[project.repository.url],systems:[],actions:['read','write','test'],maxCostMicros:500};await f.c.lifecycle.approveGate(other.id,{actorId:'owner',scopeHash:other.currentScopeHash,gate,artifactHash:artifactDigest(other,gate,gate==='access'?grant:undefined),...(gate==='access'?{access:grant}:{})})}
    await expect(f.c.approve(other.id,{actorId:'owner',scopeHash:other.currentScopeHash})).rejects.toMatchObject({code:'capacity_unavailable'})
  })
  it('invalidates affected artifact and dependent work while retaining unrelated work',async()=>{
    const f=await fixture();await gates(f);await f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})
    const dependent=await f.c.propose({eventId:'dependent',projectId:project.id,scope:{...scope,artifacts:[],sources:[{id:'another-source',source:'document'}],dependencies:[f.work.id]}})
    const other=await f.c.propose({eventId:'unrelated',projectId:project.id,scope:{...scope,artifacts:[],sources:[{id:'unrelated',source:'document'}]}})
    const impact=await f.c.lifecycle.changeImpact({eventId:'change',projectId:project.id,actorId:'owner',changedIds:['invoice-rule'],reason:'Tax treatment changed.'})
    expect(impact.featureIds.sort()).toEqual([f.work.id,dependent.id].sort());expect((await f.c.getFeature(other.id)).state).toBe('awaiting_approval')
    expect((await f.c.getFeature(f.work.id)).approvals[0].invalidatedAt).toBeTruthy()
    await expect(f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})).rejects.toBeDefined()
  })
  it('resolves one current source-backed clarification, records the automated responder and respects revocation',async()=>{
    const f=await fixture();await gates(f);const assignment=await f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash});await f.c.process()
    await f.c.lifecycle.ingest({eventId:'rule',actorId:'owner',source:{id:'invoice-rule',projectId:project.id,kind:'document',revision:'1',title:'Invoice totals tax',text:'Invoice totals include tax.',owner:'owner',audience:'project',capturedAt:new Date().toISOString(),occurredAt:new Date().toISOString()}})
    await f.c.clarification(f.work.id,{eventId:'question',assignmentId:assignment.id,question:'Invoice totals tax?'})
    await f.c.process();const work=await f.c.getFeature(f.work.id)
    expect(work.clarifications[0]).toMatchObject({answer:'Invoice totals include tax.',answeredBy:'nesterai:knowledge'})
    expect((await f.c.lifecycle.metrics(project.id,'owner')).metrics.memoryResolvedQuestions).toBe(1)
    f.denied.add('owner');await expect(f.c.lifecycle.view(project.id,'owner')).rejects.toMatchObject({code:'not_authorized'})
    expect((await f.c.lifecycle.view(project.id,'customer')).memory).toEqual([])
  })
})

it('keeps customer reads free of internal metrics and prevents customer interventions',async()=>{
 const f=await fixture(),view=await f.c.lifecycle.view(project.id,'customer')
 expect(view).not.toHaveProperty('team');expect(view).not.toHaveProperty('metrics');expect(view.features).toEqual([])
 await expect(f.c.lifecycle.metrics(project.id,'customer')).rejects.toMatchObject({code:'not_authorized'})
 await expect(f.c.lifecycle.attention({id:'private',projectId:project.id,actorId:'customer',minutes:1,reason:'approval',occurredAt:new Date().toISOString(),notes:'Attempted write'})).rejects.toMatchObject({code:'not_authorized'})
})
it('retains observed spend breaches and stops execution rather than rolling the evidence back',async()=>{
 const f=await fixture();await gates(f);const assignment=await f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})
 await f.store.transaction(tx=>f.c.lifecycle.recordUsage(tx,project,tx.state.features[f.work.id],assignment,{id:'meter',projectId:project.id,featureId:f.work.id,assignmentId:assignment.id,costMicros:501,inputTokens:10,outputTokens:10,occurredAt:new Date().toISOString(),evidence:{id:'ledger',source:'trusted model meter'}}))
 const state=await f.store.read();expect(state.lifecycle?.usage[`usage:${assignment.id}`].costMicros).toBe(501);expect(state.features[f.work.id].lastError).toBe('execution_budget_breach');expect((await f.store.jobs()).some(job=>job.id===`budget-stop:${assignment.id}`)).toBe(true)
})
it('requires explicit reconciliation after staffing changes and keeps the new registry authoritative',async()=>{
 const f=await fixture();await gates(f);await f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})
 await f.c.lifecycle.configure(project.id,{actorId:'owner',project:{...project,policyRevision:'v4',team:[{...project.team![0],model:'new-configured-model'}]}})
 const view=await f.c.lifecycle.view(project.id,'owner'),impact=view.impacts![0];expect(impact.featureIds).toContain(f.work.id)
 await expect(gates(f)).rejects.toMatchObject({code:'impact_reconciliation_required'})
 await f.c.lifecycle.reconcileImpact(impact.id,{actorId:'owner',featureId:f.work.id,scopeHash:f.work.currentScopeHash,reason:'Reviewed staffing change with unchanged delivery intent.'});await gates(f)
 expect((await f.store.read()).projects[project.id].team![0].model).toBe('new-configured-model')
})
it('requires independent evaluation and redaction before company promotion and withdraws reverted practice',async()=>{
 const f=await fixture(),sources=[{id:'incident',source:'post-release observation',revision:'1',quote:'Private customer details remain within the project.'}]
 await f.c.lifecycle.improvement({id:'lesson',projectId:project.id,actorId:'author',title:'Improve verification',proposal:'Require an external behavior check.',sources})
 await expect(f.c.lifecycle.reviewImprovement('lesson',{actorId:'owner',action:'adopt'})).rejects.toMatchObject({code:'evaluation_required'})
 await f.c.lifecycle.reviewImprovement('lesson',{actorId:'reviewer',action:'evaluate',evaluation:{baseline:3,candidate:0,metric:'missed defects',environment:'isolated replay corpus',evaluatorId:'reviewer',passed:true,evidence:sources}})
 await f.c.lifecycle.reviewImprovement('lesson',{actorId:'owner',action:'adopt'})
 await expect(f.c.lifecycle.promotePractice('lesson',{actorId:'owner',title:'Pilot lesson',guidance:'Review the Pilot customer.',redactionReason:'Reviewed',customerMaterialRemoved:true})).rejects.toMatchObject({code:'private_material_detected'})
 const practice=await f.c.lifecycle.promotePractice('lesson',{actorId:'owner',title:'Independent verification',guidance:'Verify behavior using a separately prepared acceptance scenario.',redactionReason:'Removed customer identifiers and source quotations.',customerMaterialRemoved:true})
 const view=await f.c.lifecycle.view(project.id,'owner');expect(JSON.stringify(view.companyPractices)).not.toContain('Private customer details');expect((await f.store.read()).lifecycle?.practiceProvenance?.[practice.id].sources).toEqual(sources)
 await f.c.lifecycle.reviewImprovement('lesson',{actorId:'owner',action:'revert'});expect((await f.c.lifecycle.view(project.id,'owner')).companyPractices).toEqual([])
})
it('measures operating outcomes against approved targets without turning acceptance into a business claim',async()=>{
 const f=await fixture(),start=new Date(Date.now()-60000).toISOString(),end=new Date(Date.now()-1000).toISOString(),sources=[{id:'analytics',source:'bounded operating sample',revision:'1'}]
 const work=await f.c.propose({eventId:'outcome',projectId:project.id,scope:{...scope,outcomeTargets:[{id:'export-time',metric:'Median export time',unit:'seconds',baseline:20,target:5,direction:'decrease',minimumSamples:100}]}})
 await f.store.transaction(tx=>{const item=tx.state.features[work.id];item.state='released';item.releases.push({actorId:'owner',scopeHash:item.currentScopeHash,codeRevision:'b'.repeat(40),environment:'test',summary:'Fixture release',releasedAt:start} as any)})
 const observe={projectId:project.id,featureId:work.id,scopeHash:work.currentScopeHash,codeRevision:'b'.repeat(40),targetId:'export-time',value:4,samples:10,windowStart:start,windowEnd:end,actorId:'reviewer',evidence:sources}
 expect((await f.c.lifecycle.observeOutcome({id:'small',...observe})).result).toBe('insufficient')
 expect((await f.c.lifecycle.observeOutcome({id:'met',...observe,samples:100})).result).toBe('met')
 expect((await f.c.lifecycle.observeOutcome({id:'missed',...observe,samples:100,value:7})).result).toBe('missed')
 await f.c.lifecycle.cost({id:'infra',projectId:project.id,actorId:'owner',kind:'infrastructure',costMicros:100,evidence:sources[0]})
 const metrics=(await f.c.lifecycle.metrics(project.id,'owner')).metrics;expect(metrics).toMatchObject({accepted:0,productOutcomesMet:1,productOutcomesMissed:1,totalCostMicros:100})
})
it('reopens work automatically when its requirement source receives a newer revision',async()=>{
 const f=await fixture(),source={id:'invoice-rule',projectId:project.id,kind:'document' as const,revision:'1',title:'Invoice tax',text:'Invoice totals include tax.',owner:'owner',audience:'project' as const,capturedAt:'2026-11-12T09:00:00Z',occurredAt:'2026-11-12T09:00:00Z'}
 await f.c.lifecycle.ingest({eventId:'first-rule',actorId:'owner',source});await gates(f);await f.c.approve(f.work.id,{actorId:'owner',scopeHash:f.work.currentScopeHash})
 await f.c.lifecycle.ingest({eventId:'new-rule',actorId:'owner',source:{...source,revision:'2',text:'Invoice totals exclude tax.',occurredAt:'2026-11-12T10:00:00Z'}})
 expect((await f.c.getFeature(f.work.id)).state).toBe('blocked');expect((await f.c.lifecycle.view(project.id,'owner')).impacts![0].reason).toContain('changed revision');await f.c.process();expect(f.tasks.get((await f.c.getFeature(f.work.id)).boardTaskId!)?.state).toBe('blocked')
})
