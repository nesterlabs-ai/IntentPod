import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { DeliveryCoordinator } from '../src/engine.js'
import { withPodBoard } from '../src/pod-board.js'
import { InMemoryWorkflowStore, PostgresWorkflowStore, type WorkflowStore } from '@nester/workflow-store'
import { emptyLifecycle, validateProject, type CommunicationMessage, type FeatureScope, type ExecutionAdapter, type ExecutionStatus, type ProjectBinding } from '@nester/delivery'
import { createCoordinatorService } from '../src/service.js'
import type { AddressInfo } from 'node:net'
const owner='member:owner@example.test',reviewer='member:reviewer@example.test',writer='member:writer@example.test'
const binding:ProjectBinding={id:'studio',name:'Studio',board:{provider:'pod',workspaceId:'intentpod',projectId:'studio'},repository:{url:'https://example.test/repo.git',baseBranch:'main',baseRevision:'a'.repeat(40)},execution:{profile:'sarah',maxRuntimeSeconds:120,maxRetries:2},communication:{provider:'portal',channelId:'portal:studio'},memberIds:[owner,reviewer,writer],approverIds:[owner],reviewerIds:[reviewer],releaseApproverIds:[owner],policyRevision:'1'}
const scope={title:'Add export',description:'Export the selected records',acceptanceCriteria:['Exports the selected records'],sources:[{id:'request:1',source:'human request'}]}
const unavailable=async():Promise<never>=>{throw Error('external board must not be called')}
function fixture(store:WorkflowStore=new InMemoryWorkflowStore()){
 const sent:CommunicationMessage[]=[]
 const statuses=new Map<string,ExecutionStatus>(),comments:unknown[]=[],controls:string[]=[]
 const execution:ExecutionAdapter={submit:async run=>{const receipt={assignmentId:run.id,externalTaskId:'hermes:'+run.generation,state:'queued'};statuses.set(run.id,{...receipt,state:'running'});return receipt},find:async id=>statuses.get(id)??null,status:async input=>statuses.get(input.assignmentId)!,answer:async()=>{},control:async input=>{controls.push(input.action);return {state:'cancelled'}},comment:async input=>{comments.push(input)},changes:async input=>({baseRevision:'a'.repeat(40),codeRevision:input.codeRevision,diff:'diff --git a/export.ts b/export.ts\n+export const ready = true',truncated:false})}
 const board=withPodBoard({getTask:unavailable,createTask:unavailable,addComment:unavailable,updateTask:unavailable,checkAccess:unavailable})
 const coordinator=new DeliveryCoordinator({store,board,execution,communication:{send:async message=>{sent.push(message);return {id:message.id,channelId:message.channelId,externalMessageId:message.id}}}})
 return {coordinator,execution,store,comments,statuses,controls,board,sent}
}
afterEach(()=>{})
describe('shared Pod workspace',()=>{
 it('binds one board go-ahead to the approved plan, grants and exact scopes, then dispatches available tasks once',async()=>{
  const f=fixture()
  f.execution.reservePlan=async(_project,tasks)=>Object.fromEntries(tasks.map(task=>[task.featureId,'card-'+task.featureId]))
  const project={...binding,approvalMode:'four_gates' as const}
  await f.coordinator.registerProject(project)
  const proposed:FeatureScope={...scope,artifacts:(['design','plan'] as const).map(kind=>({id:kind,kind,revision:'1',title:kind,content:'Build the approved export',authorId:'planner',proposal:true,dependsOn:[],sources:scope.sources}))}
  const plan=await f.coordinator.proposeTaskPlan({eventId:'fixture-plan',projectId:project.id,actorId:writer,revision:1,scope:proposed,tasks:['ui','verify'].map(key=>({key,title:key,phase:'Build',description:'Deliver '+key,acceptanceCriteria:[key+' works'],dependsOn:key==='verify'?['ui']:[]}))})
  const view=()=>f.coordinator.workspace.view(project.id,owner)
  const first=(await view()).planStarts[0]
  expect(first.tasks[0]).toMatchObject({design:[{content:'Build the approved export'}],implementationPlan:[{kind:'plan'}],access:{repositories:[binding.repository.url],actions:['read','write','test','commit']},missingGates:['design','plan','access','go_ahead']})
  const task=plan.tasks[0], design=await f.coordinator.lifecycle.gates(task.id,owner)
  await f.coordinator.lifecycle.approveGate(task.id,{actorId:owner,scopeHash:task.scopeHash,gate:'design',artifactHash:design.gates.find(item=>item.gate==='design')!.artifactHash})
  const reviewed=await view()
  expect(reviewed.tasks.map(task=>task.approvalStage)).toEqual(['plan','design'])
  expect((await f.store.jobs()).filter(job=>job.kind==='plan.queue')).toHaveLength(0)
  expect(reviewed.attention.filter(item=>item.kind==='approval')).toHaveLength(1)
  expect(reviewed.planStarts[0]).toMatchObject({planId:plan.id,revision:1,taskCount:2,tasks:plan.tasks})
  const start=(actor:string,digest:string)=>f.coordinator.startReviewedPlan(project.id,plan.id,actor,digest)
  const digest=reviewed.planStarts[0].digest
  await expect(start(writer,digest)).rejects.toMatchObject({status:403})
  await expect(start(owner,'stale')).rejects.toMatchObject({code:'plan_changed'})
  // A changed grant after review invalidates the captured decision.
  const grantKey=plan.tasks[0].id+':'+plan.tasks[0].scopeHash
  const originalGrant=reviewed.planStarts[0].tasks[0].access!
  await f.store.transaction(({state})=>{state.lifecycle!.access[grantKey]={...originalGrant,systems:['additional-system']}})
  await expect(start(owner,digest)).rejects.toMatchObject({code:'plan_changed'})
  expect((await f.store.jobs()).some(job=>job.kind==='plan.queue')).toBe(false)
  await f.store.transaction(({state})=>{delete state.lifecycle!.access[grantKey]})
  const receipt={planId:plan.id,taskCount:2,queued:true}
  expect(await Promise.all([start(owner,digest),start(owner,digest)])).toEqual([receipt,receipt])
  expect((await f.store.jobs()).filter(job=>job.kind==='plan.queue')).toHaveLength(2)
  expect((await view()).planStarts).toEqual([])
  await f.coordinator.process()
  expect(Object.values((await f.store.read()).assignments).map(run=>run.featureId)).toEqual([plan.tasks[0].id])
  expect(await start(owner,digest)).toEqual(receipt)
 })
 it('dispatches independent plan branches when another approved task is cancelled before dispatch',async()=>{
  const f=fixture()
  f.execution.reservePlan=async(_project,tasks)=>Object.fromEntries(tasks.map(task=>[task.featureId,'card-'+task.featureId]))
  await f.coordinator.registerProject(binding)
  const plan=await f.coordinator.proposeTaskPlan({eventId:'branches',projectId:binding.id,actorId:writer,revision:1,scope,
   tasks:['layout','copy','verify'].map(key=>({key,title:key,phase:'Build',description:'Implement '+key,acceptanceCriteria:[key+' works'],dependsOn:key==='verify'?['layout']:[]}))})
  const review=(await f.coordinator.workspace.view(binding.id,owner)).planStarts[0]
  await f.coordinator.startReviewedPlan(binding.id,plan.id,owner,review.digest)
  await f.coordinator.reject(plan.tasks[0].id,{actorId:owner,scopeHash:plan.tasks[0].scopeHash,reason:'Stop the layout branch.'})
  await f.coordinator.process()
  const state=await f.store.read()
  expect(state.features[plan.tasks[0].id].state).toBe('cancelled')
  expect(Object.values(state.assignments).map(run=>run.featureId)).toEqual([plan.tasks[1].id])
  expect(state.features[plan.tasks[2].id].assignmentIds).toEqual([])
  expect((await f.store.jobs()).find(job=>job.kind==='plan.queue' && job.payload.featureId===plan.tasks[2].id)?.status).toBe('pending')
 })
 it('queues a reviewed singleton once and preserves role, artifact and grant boundaries',async()=>{
  const f=fixture(),project={...binding,approvalMode:'four_gates' as const}
  await f.coordinator.registerProject(project)
  const proposed:FeatureScope={...scope,artifacts:(['design','plan'] as const).map(kind=>({id:kind,kind,revision:'1',title:kind,content:'Use the approved export',authorId:'planner',proposal:true,dependsOn:[],sources:scope.sources}))}
  const task=await f.coordinator.propose({eventId:'fixture-single',projectId:project.id,actorId:writer,scope:proposed})
  const review=(await f.coordinator.workspace.view(project.id,owner)).taskStarts[0]
  expect(review.task.missingGates).toEqual(['design','plan','access','go_ahead'])
  expect(review.task.needsStart).toBe(true)
  await expect(f.coordinator.startReviewedTask(task.id,owner,review.digest,'wrong-project')).rejects.toMatchObject({code:'feature_not_found'})
  await expect(f.coordinator.startReviewedTask(task.id,writer,review.digest)).rejects.toMatchObject({status:403})
  await expect(f.coordinator.startReviewedTask(task.id,owner,'wrong-digest')).rejects.toMatchObject({code:'task_changed'})
  const start=()=>f.coordinator.startReviewedTask(task.id,owner,review.digest,project.id)
  await Promise.all([start(),start()])
  expect((await f.store.jobs()).filter(job=>job.kind==='execution.queue')).toHaveLength(1)
  expect((await f.coordinator.workspace.view(project.id,owner)).taskStarts).toHaveLength(0)
  await f.coordinator.process()
  expect(Object.values((await f.store.read()).assignments)).toHaveLength(1)
  expect(await start()).toEqual({featureId:task.id,queued:true})
  const authored=await f.coordinator.propose({eventId:'own-design',projectId:project.id,actorId:writer,scope:{...proposed,artifacts:proposed.artifacts!.map(a=>({...a,authorId:owner}))}})
  expect(await f.coordinator.reviewTaskStart(authored.id,owner)).toBeUndefined()
 })
 it('sends one plan reminder and stops requesting approvals while authorized tasks wait',async()=>{
  const f=fixture(),sent=f.sent
  f.execution.reservePlan=async(_project,tasks)=>Object.fromEntries(tasks.map(task=>[task.featureId,'card-'+task.featureId]))
  await f.coordinator.registerProject(binding)
  const plan=await f.coordinator.proposeTaskPlan({eventId:'reminders',projectId:binding.id,actorId:writer,revision:1,scope,
   tasks:['first','second'].map(key=>({key,title:key,description:key,phase:'Build',dependsOn:key==='second'?['first']:[],acceptanceCriteria:[key+' works']}))})
  const markDue=()=>f.store.transaction(({state})=>{for(const ref of plan.tasks)state.features[ref.id].lastFollowUpAt='2000-01-01T00:00:00Z'})
  await markDue()
  await f.coordinator.process()
  await f.coordinator.process()
  expect(sent.filter(message=>message.id.startsWith('plan-review-reminder:'))).toHaveLength(1)
  expect(sent.filter(message=>message.kind==='approval' && message.id.startsWith('follow-up:'))).toEqual([])
  const review=(await f.coordinator.workspace.view(binding.id,owner)).planStarts[0]
  await f.coordinator.startReviewedPlan(binding.id,plan.id,owner,review.digest)
  await markDue()
  await f.coordinator.process()
  await f.coordinator.process()
  expect(sent.filter(message=>message.id.startsWith('plan-review-reminder:'))).toHaveLength(1)
  expect(sent.filter(message=>message.kind==='approval' && message.id.startsWith('follow-up:'))).toEqual([])
 })
 it('creates a project without emails and lets the installation operator assign initial members and optional roles later',async()=>{
  const f=fixture(),empty={...binding,memberIds:[],approverIds:[],reviewerIds:[],releaseApproverIds:[]};await f.coordinator.registerProject(empty)
  expect(await f.coordinator.initialTeamSetupIds()).toEqual(['studio'])
  await expect(f.coordinator.workspace.view('studio',writer)).rejects.toMatchObject({status:403})
  const memberInput={eventId:'members-later',expectedPolicyRevision:'1',memberIds:[writer]}
  const members=await f.coordinator.configureInitialTeam('studio',memberInput);expect(await f.coordinator.configureInitialTeam('studio',memberInput)).toEqual(members)
  expect(members.approverIds).toEqual([]);expect(members.reviewerIds).toEqual([])
  const work=await f.coordinator.propose({eventId:'planning-without-approver',projectId:'studio',actorId:writer,scope})
  await expect(f.coordinator.approve(work.id,{actorId:writer,scopeHash:work.currentScopeHash})).rejects.toMatchObject({code:'project_role_unassigned'})
  const roles={eventId:'first-owner',expectedPolicyRevision:members.policyRevision,approverIds:[owner],reviewerIds:[],releaseApproverIds:[owner]}
  const assigned=await f.coordinator.configureInitialTeam('studio',roles);expect(assigned.memberIds).toEqual([writer,owner]);expect(assigned.reviewerIds).toEqual([])
  expect(await f.coordinator.initialTeamSetupIds()).toEqual([]);expect(await f.coordinator.configureInitialTeam('studio',roles)).toEqual(assigned)
  await expect(f.coordinator.configureInitialTeam('studio',{...roles,reviewerIds:[reviewer]})).rejects.toMatchObject({code:'idempotency_conflict'})
  await expect(f.coordinator.configureInitialTeam('studio',{...roles,eventId:'bypass-owner',expectedPolicyRevision:assigned.policyRevision})).rejects.toMatchObject({code:'initial_team_closed'})
  const run=await f.coordinator.approve(work.id,{actorId:owner,scopeHash:work.currentScopeHash});await f.coordinator.process()
  await f.coordinator.recordResult(work.id,{eventId:'optional-review-result',result:{assignmentId:run.id,codeRevision:'b'.repeat(40),environment:'synthetic fixture',checks:[{name:'Fixture output',passed:true,evidence:'Output checked'}],artifactUrls:[],limitations:[],implementerId:'sarah'}})
  await expect(f.coordinator.accept(work.id,{actorId:writer,scopeHash:work.currentScopeHash,evidence:{codeRevision:'b'.repeat(40),environment:'fixture',criteria:[{criterion:scope.acceptanceCriteria[0],passed:true,evidence:'Independent output check'}],summary:'Checked'}})).rejects.toMatchObject({code:'project_role_unassigned'})
 })
 it('never reopens initial staffing when an existing approver removes role assignments through normal policy review',async()=>{
  const f=fixture();await f.coordinator.registerProject(binding)
  await f.coordinator.lifecycle.configure('studio',{actorId:owner,project:{...binding,policyRevision:'2',approverIds:[],reviewerIds:[],releaseApproverIds:[]}})
  await expect(f.coordinator.configureInitialTeam('studio',{eventId:'reopen',expectedPolicyRevision:'2',approverIds:[writer]})).rejects.toMatchObject({code:'initial_team_closed'})
 })
 it('protects initial team HTTP changes with installation authentication and rejects claimed member authority',async()=>{
  const f=fixture();await f.coordinator.registerProject({...binding,memberIds:[],approverIds:[],reviewerIds:[],releaseApproverIds:[]})
  const token='fixture-setup-team-'+'x'.repeat(32),server=createCoordinatorService({token,coordinator:f.coordinator});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${(server.address() as AddressInfo).port}`,body={eventId:'http-initial-team',expectedPolicyRevision:'1',memberIds:[writer],approverIds:[],reviewerIds:[],releaseApproverIds:[]}
  const post=(input:any,authenticated=true)=>fetch(origin+'/v1/projects/studio/setup-team',{method:'POST',headers:{...(authenticated?{authorization:'Bearer '+token}:{}),'content-type':'application/json'},body:JSON.stringify(input)})
  try{expect((await post(body,false)).status).toBe(401);expect((await post({...body,actorId:owner})).status).toBe(400);expect((await post({...body,expectedPolicyRevision:'stale'})).status).toBe(409);expect((await post(body)).status).toBe(200);expect((await post(body)).status).toBe(200);expect((await f.coordinator.workspace.view('studio',writer)).canPropose).toBe(true)}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
 })
 it('runs a stable task through proposal, discussion, question, delivered code, acceptance and release without an external board',async()=>{
  const f=fixture();await f.coordinator.registerProject(binding)
  const task=await f.coordinator.propose({eventId:'proposal',projectId:binding.id,scope,actorId:writer})
  expect(task.boardTaskId).toBe('pod:'+task.id)
  await f.coordinator.process()
  expect((await f.coordinator.workspace.view(binding.id,owner)).attention.map(item=>item.kind)).toContain('approval')
  const run=await f.coordinator.approve(task.id,{actorId:owner,scopeHash:task.currentScopeHash});await f.coordinator.process()
  const comment={eventId:'comment1',actorId:writer,scopeHash:task.currentScopeHash,body:'Use the existing CSV formatter.'}
  const [first,second]=await Promise.all([f.coordinator.workspace.comment(task.id,comment),f.coordinator.workspace.comment(task.id,comment)])
  expect(first).toEqual(second);await f.coordinator.process();expect(f.comments).toHaveLength(1)
  await expect(f.coordinator.workspace.comment(task.id,{...comment,body:'Different'})).rejects.toMatchObject({code:'idempotency_conflict'})
  const blocked=await f.coordinator.clarification(task.id,{eventId:'question',assignmentId:run.id,question:'Which delimiter?'})
  expect((await f.coordinator.workspace.view(binding.id,owner)).attention.some(item=>item.kind==='question')).toBe(true)
  await f.coordinator.answerClarification(task.id,blocked.clarifications[0].id,{actorId:owner,scopeHash:task.currentScopeHash,answer:'Comma.'});await f.coordinator.process()
  const result={assignmentId:run.id,codeRevision:'b'.repeat(40),environment:'synthetic fixture',checks:[{name:'CSV behavior',passed:true,evidence:'selected records asserted'}],artifactUrls:[],limitations:[],implementerId:'sarah'}
  await f.coordinator.recordResult(task.id,{eventId:'result',result})
  const view=await f.coordinator.workspace.view(binding.id,reviewer)
  expect(view.runs).toHaveLength(1);expect(view.runs[0].result).toEqual(result);expect(view.attention[0].kind).toBe('review');expect(view.comments).toHaveLength(1)
  expect((await f.coordinator.workspace.changes(task.id,run.id,reviewer)).codeRevision).toBe(result.codeRevision)
  await f.coordinator.accept(task.id,{actorId:reviewer,scopeHash:task.currentScopeHash,evidence:{codeRevision:result.codeRevision,environment:'independent fixture',criteria:[{criterion:scope.acceptanceCriteria[0],passed:true,evidence:'independent CSV output assertion'}],summary:'Verified output'}})
  expect((await f.coordinator.workspace.view(binding.id,owner)).attention[0].kind).toBe('release')
  await f.coordinator.release(task.id,{actorId:owner,scopeHash:task.currentScopeHash,evidence:{codeRevision:result.codeRevision,environment:'fixture',deploymentUrl:'https://example.test/fixture',rollbackReference:'previous commit',operatingChecks:[{name:'fixture health',passed:true,evidence:'synthetic response 200'}]}})
  expect((await f.coordinator.getFeature(task.id)).state).toBe('released');expect((await f.store.read()).features[task.id].assignmentIds).toEqual([run.id])
  expect((await f.store.jobs()).filter(job=>job.status==='failed')).toEqual([])
 })
 it('rejects stale scope, cross-task code loads, removed members and customer access; delayed comments never bypass revocation',async()=>{
  const f=fixture();await f.coordinator.registerProject(binding)
  const task=await f.coordinator.propose({eventId:'proposal',projectId:binding.id,scope,actorId:writer}),run=await f.coordinator.approve(task.id,{actorId:owner,scopeHash:task.currentScopeHash});await f.coordinator.process()
  await f.coordinator.workspace.comment(task.id,{eventId:'queued',actorId:writer,scopeHash:task.currentScopeHash,body:'Context'})
  await f.coordinator.lifecycle.configure(binding.id,{actorId:owner,project:{...binding,policyRevision:'2',memberIds:[owner,reviewer]}})
  await f.coordinator.process();expect(f.comments).toHaveLength(0)
  await expect(f.coordinator.workspace.view(binding.id,writer)).rejects.toMatchObject({status:403})
  await expect(f.coordinator.workspace.comment(task.id,{eventId:'new',actorId:writer,scopeHash:task.currentScopeHash,body:'Context'})).rejects.toMatchObject({status:403})
  await expect(f.coordinator.workspace.changes('other',run.id,owner)).rejects.toMatchObject({code:'run_not_found'})
  await expect(f.coordinator.workspace.comment(task.id,{eventId:'old',actorId:owner,scopeHash:'obsolete',body:'Context'})).rejects.toMatchObject({code:'stale_scope'})
  expect(f.controls).toContain('cancel')
 })
 it('validates membership independently of role configuration',()=>{
  expect(()=>validateProject({...binding,memberIds:[owner]})).toThrow('Every project role')
  expect(()=>validateProject({...binding,board:{...binding.board,connectionId:'external'}})).toThrow('canonical task')
 })
 it('separates reading and commenting from starting a reviewed task over authenticated HTTP',async()=>{
  const f=fixture();await f.coordinator.registerProject(binding);const task=await f.coordinator.propose({eventId:'http',projectId:binding.id,actorId:writer,scope}),token='fixture-token-'+'x'.repeat(32),server=createCoordinatorService({token,coordinator:f.coordinator})
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try{
   expect((await fetch(origin+'/v1/projects/studio/workspace?actorId='+encodeURIComponent(writer))).status).toBe(401)
   const response=await fetch(origin+`/v1/features/${task.id}/comments`,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({eventId:'http-comment',actorId:writer,scopeHash:task.currentScopeHash,body:'Please consider this proposal.'})});expect(response.status).toBe(200)
   const view=await fetch(origin+'/v1/projects/studio/workspace?actorId='+encodeURIComponent(writer),{headers:{authorization:'Bearer '+token}});expect((await view.json()).comments).toHaveLength(1);expect((await f.coordinator.getFeature(task.id)).approvals).toEqual([])
   const headers={authorization:'Bearer '+token,'content-type':'application/json'}
   const reviewed=await fetch(origin+'/v1/projects/studio/workspace?actorId='+encodeURIComponent(owner),{headers})
   const {digest}=(await reviewed.json()).taskStarts[0]
   const submit=(projectId:string,actorId:string,review:string)=>fetch(origin+`/v1/projects/${projectId}/tasks/${task.id}/start`,{
    method:'POST',headers,body:JSON.stringify({actorId,digest:review})
   })
   expect((await submit('studio',writer,digest)).status).toBe(403)
   expect((await submit('another',owner,digest)).status).toBe(404)
   expect((await submit('studio',owner,'0'.repeat(64))).status).toBe(409)
   const started=await submit('studio',owner,digest)
   expect(started.status).toBe(200)
   expect(await started.json()).toEqual({featureId:task.id,queued:true})
  }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
 })
})
const database=process.env.WORKFLOW_TEST_DATABASE_URL??process.env.DELIVERY_TEST_DATABASE_URL
describe.skipIf(!database)('PostgreSQL deferred project staffing',()=>{it('retains initial setup, closes it after assigning an approver and reconciles the acknowledged operation across restart',async()=>{
 const namespace='optional-team-'+randomUUID(),store=new PostgresWorkflowStore(database!,namespace);await store.migrate();const first=fixture(store);await first.coordinator.registerProject({...binding,memberIds:[],approverIds:[],reviewerIds:[],releaseApproverIds:[]});await store.close()
 const restored=new PostgresWorkflowStore(database!,namespace);await restored.migrate();const second=fixture(restored),input={eventId:'after-restart',expectedPolicyRevision:'1',memberIds:[writer],approverIds:[owner],reviewerIds:[],releaseApproverIds:[]};expect(await second.coordinator.initialTeamSetupIds()).toEqual(['studio']);const result=await second.coordinator.configureInitialTeam('studio',input);await restored.close()
 const resumed=new PostgresWorkflowStore(database!,namespace);await resumed.migrate();try{const last=fixture(resumed);expect(await last.coordinator.initialTeamSetupIds()).toEqual([]);expect(await last.coordinator.configureInitialTeam('studio',input)).toEqual(result);await expect(last.coordinator.configureInitialTeam('studio',{...input,eventId:'new-bypass',expectedPolicyRevision:result.policyRevision})).rejects.toMatchObject({code:'initial_team_closed'})}finally{await resumed.close()}
})})
describe.skipIf(!database)('PostgreSQL workspace restart',()=>{it('retains task/run identities and deduplicates acknowledged discussion after restart',async()=>{
 const namespace='workspace-'+randomUUID(),store=new PostgresWorkflowStore(database!,namespace);await store.migrate();const first=fixture(store);await first.coordinator.registerProject(binding)
 const task=await first.coordinator.propose({eventId:'proposal',projectId:binding.id,actorId:writer,scope}),input={eventId:'durable-comment',actorId:writer,scopeHash:task.currentScopeHash,body:'Retained synthetic context'}
 const original=await first.coordinator.workspace.comment(task.id,input);await store.close()
 const nextStore=new PostgresWorkflowStore(database!,namespace);await nextStore.migrate()
 try{const next=fixture(nextStore);expect(await next.coordinator.workspace.comment(task.id,input)).toEqual(original);expect((await next.coordinator.workspace.view(binding.id,owner)).comments).toHaveLength(1);expect((await next.coordinator.getFeature(task.id)).boardTaskId).toBe('pod:'+task.id)}finally{await nextStore.close()}
})})

async function lessonPlan(store: WorkflowStore) {
  const f = fixture(store)
  f.execution.reservePlan = async (_, tasks) => Object.fromEntries(tasks.map(task => [task.featureId, 'card-' + task.featureId]))
  await f.coordinator.registerProject(binding)
  const plan = await f.coordinator.proposeTaskPlan({ eventId: 'lesson-plan', projectId: binding.id, actorId: writer, revision: 1, scope,
    tasks: ['export', 'verify'].map(key => ({ key, title: key, description: scope.description, phase: 'Build',
      dependsOn: key === 'verify' ? ['export'] : [], acceptanceCriteria: scope.acceptanceCriteria })) })
  await store.transaction(({state}) => {
    const life = state.lifecycle ??= emptyLifecycle()
    life.companyLessons = { export: {
      id: 'export', slug: 'export', title: 'Export selected records', lesson: 'Preserve Unicode in exported records.',
      outcome: 'Accents were lost.', domain: 'data', options: [], tradeoffs: [], projectCount: 1,
      confidence: 'provisional', status: 'current', firstLearned: '2026-01-01', updatedAt: '2026-01-01T00:00:00Z'
    } }
  })
  const view = await f.coordinator.workspace.view(binding.id, owner)
  const suggestion = view.lessons.suggestions.find(item => item.featureId === plan.tasks[0].id)!
  const input = { actorId: owner, digest: suggestion.digest, criterion: 'Accented names survive an export and reimport.' }
  return { ...f, input, plan, taskId: suggestion.featureId, original: view.planStarts[0] }
}

it('binds lesson changes to the reviewed plan over authenticated HTTP and rejects a stale build', async () => {
  const { coordinator, execution, statuses, taskId, plan, input, original } = await lessonPlan(new InMemoryWorkflowStore())
  const token = 'fixture-lesson-' + 'x'.repeat(32)
  const server = createCoordinatorService({ token, coordinator })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/projects/studio/tasks/${taskId}/lesson-check`
  const send = (body: typeof input, auth = true) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body)
  })
  try {
    expect((await send(input, false)).status).toBe(401)
    expect((await send({ ...input, actorId: writer })).status).toBe(403)
    expect((await send({ ...input, digest: 'wrong' })).status).toBe(409)
    const other = (await coordinator.workspace.view(binding.id, owner)).lessons.suggestions.find(item => item.featureId !== taskId)!
    const results = await Promise.all([send(input), send(input)])
    expect(results.map(response => response.status)).toEqual([200, 200])
    const [receipt, retry] = await Promise.all(results.map(response => response.json()))
    expect(receipt).toEqual(retry)
    await expect(coordinator.addLessonCheck(binding.id, other.featureId, { ...input, digest: other.digest })).rejects.toMatchObject({ code: 'lesson_changed' })
    await expect(coordinator.startReviewedPlan(binding.id, plan.id, owner, original.digest)).rejects.toMatchObject({ code: 'plan_changed' })
    const revised = await coordinator.workspace.view(binding.id, owner)
    expect(revised.planStarts[0].revision).toBe(2)
    expect(revised.planStarts[0].tasks.find(t => t.id === taskId)?.acceptanceCriteria).toContain(input.criterion)
    const submissions: Parameters<ExecutionAdapter['submit']>[0][] = []
    execution.submit = async run => {
      submissions.push(run)
      statuses.set(run.id, { assignmentId: run.id, externalTaskId: run.projectCardId!, state: 'running' })
      return { assignmentId: run.id, externalTaskId: run.projectCardId!, state: 'queued' }
    }
    await coordinator.startReviewedPlan(binding.id, plan.id, owner, revised.planStarts[0].digest)
    expect((await coordinator.workspace.view(binding.id, owner)).lessons.suggestions).toEqual([])
    expect((await coordinator.process()).failed).toBe(0)
    expect(submissions).toHaveLength(1)
    expect(submissions[0]).toMatchObject({ featureId: taskId, scopeHash: receipt.scopeHash, projectCardId: 'card-' + taskId,
      scope: { acceptanceCriteria: [...scope.acceptanceCriteria, input.criterion] } })
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

it.skipIf(!database)('retains the exact lesson check and reconciles a lost response after PostgreSQL restart', async () => {
  const namespace = 'lesson-check-' + randomUUID()
  const store = new PostgresWorkflowStore(database!, namespace)
  await store.migrate()
  const { coordinator, taskId, input } = await lessonPlan(store)
  const receipt = await coordinator.addLessonCheck(binding.id, taskId, input)
  await store.close()
  const restored = new PostgresWorkflowStore(database!, namespace)
  await restored.migrate()
  try {
    const next = fixture(restored).coordinator
    expect(await next.addLessonCheck(binding.id, taskId, input)).toEqual(receipt)
    const view = await next.workspace.view(binding.id, owner)
    expect(view.lessons.uses).toEqual([expect.objectContaining({ scopeHash: receipt.scopeHash, criterion: input.criterion })])
    expect(view.planStarts[0].revision).toBe(2)
  } finally { await restored.close() }
})
