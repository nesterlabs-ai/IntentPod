import {orderedTasks,describeTask,type PlannedTask} from './task-breakdown.js'
import { ProjectWorkspace } from './workspace.js'
import {planStartReview,planTaskDispatchDigest,taskStartReview} from './start-review.js'
import {OperatingAutomation,type AutomationConnection} from './automation.js'
import { ReviewWorkflow } from './review-workflow.js'
import { createHash, randomUUID } from 'node:crypto'
import {
  DeliveryError, canonicalJson, requiredText, scopeHash, validateEvidenceReference, validateProject, validateScope,
  type AcceptanceEvidence, type Assignment, type BoardAdapter, type CommunicationAdapter, type CommunicationMessage,
  type DeliveryAction, type EvidenceReference, type ExecutionAdapter, type ExecutionResult, type FeatureRecord,
  type FeatureScope, type ProjectBinding, type ReleaseEvidence, type ScopeRevision, type WorkState, type BoardTask, type DeliveryOutcome, validateDecisions } from '@nester/delivery'
import type { TaskPlan, WorkflowJob, WorkflowLease, WorkflowState, WorkflowStore, WorkflowTransaction } from '@nester/workflow-store'
import type { ScopePlanner } from './planner.js'
import { boundProjectContext, workflowProjectContext, type ProjectContextProvider } from './context.js'
import { ProjectLifecycle, invalidateWork, type GateDecision } from './lifecycle.js'
import { CompanyLessons } from './lessons.js'
import { suggestLesson } from './lesson-review.js'
import { artifactDigest, emptyLifecycle, gateRequirements, teamPolicy, affectedWork } from '@nester/delivery'
import type { NativeDecision } from '@nester/communication'
import type { SourceConnector } from './sources.js'
import {SourceImports} from './source-imports.js'
import { emptyMemory, sectionClaims, sourceKey, updateMemory } from '@nester/delivery'

export interface CoordinatorDependencies {
  store: WorkflowStore
  board: BoardAdapter
  execution: ExecutionAdapter
  communication: CommunicationAdapter
  automations?:AutomationConnection[]
  memoryCompiler?:import('./memory-compiler.js').MemoryCompiler
  planner?: ScopePlanner
  contextProvider?: ProjectContextProvider
  now?: () => string
  interactionLifetimeMs?: number
  retryDelayMs?: number
  followUpIntervalMs?: number
  jobLeaseMs?: number
  nativeEmail?(messageId:string):Promise<NativeDecision>
  sourceConnectors?:SourceConnector[]
  sourceImports?:SourceImports
}
function digest(value: unknown): string { return createHash('sha256').update(canonicalJson(value)).digest('hex') }
function boardFingerprint(task: BoardTask): string { return digest({ id: task.id, projectId: task.projectId, title: task.title, description: task.description, state: task.state, assigneeId:task.assigneeId,dependencyTaskIds:task.dependencyTaskIds,iterationId:task.iterationId }) }
function projectOf(state: WorkflowState, id: string): ProjectBinding { const project = Object.hasOwn(state.projects, id) ? state.projects[id] : undefined; if (!project) throw new DeliveryError('project_not_found', 'project is not configured', 404); return project }
function featureOf(state: WorkflowState, id: string): FeatureRecord { const feature = Object.hasOwn(state.features, id) ? state.features[id] : undefined; if (!feature) throw new DeliveryError('feature_not_found', 'feature does not exist', 404); return feature }
export function requirePlanReplacement(state: WorkflowState, projectId: string, featureId: string, eventId: string) {
  const old = featureOf(state, featureId)
  const planId = 'plan-' + digest([projectId, eventId]).slice(0, 24)
  if (old.projectId !== projectId || old.state !== 'cancelled' || old.results.length ||
      old.replacedByPlanId && old.replacedByPlanId !== planId ||
      old.assignmentIds.some(id => !state.assignments[id]?.confirmedStoppedAt))
    throw new DeliveryError('plan_reconciliation_required','Review the existing task and its work before replacing it. The original task must be cancelled and its assignments stopped.',409)
  return old
}
function queuedForBuild(work:FeatureRecord,project:ProjectBinding):boolean {
  if (work.plan) return !!work.plan.queuedBy && work.plan.queuedPolicyRevision === project.policyRevision
  return work.startAuthorization?.scopeHash === work.currentScopeHash && work.startAuthorization.policyRevision === project.policyRevision
}
function currentScope(feature: FeatureRecord): ScopeRevision { return feature.scopes.find((item) => item.hash === feature.currentScopeHash)! }
function requireCurrent(feature: FeatureRecord, hash: string): void { if (feature.currentScopeHash !== hash) throw new DeliveryError('stale_scope', 'this interaction belongs to a superseded scope revision') }
function validateDependencies(state: WorkflowState, projectId: string, scope: FeatureScope, featureId?: string): void {
  const visited = new Set<string>()
  const visit = (id: string) => {
    if (id === featureId) throw new DeliveryError('dependency_cycle', 'work cannot depend on itself or a dependency cycle', 400)
    if (visited.has(id)) return
    visited.add(id)
    const dependency = Object.hasOwn(state.features, id) ? state.features[id] : undefined
    if (!dependency || dependency.projectId !== projectId) throw new DeliveryError('dependency_unavailable', 'dependencies must identify existing work in the same project', 400)
    for (const nested of currentScope(dependency).scope.dependencies ?? []) visit(nested)
  }
  for (const id of scope.dependencies ?? []) visit(id)
}
function receipt<T>(tx: WorkflowTransaction, eventId: string, body: unknown, now: string, operation: () => T): T {
  requiredText(eventId, 'eventId', 500)
  const fingerprint = digest(body)
  const old = Object.hasOwn(tx.state.inbox, eventId) ? tx.state.inbox[eventId] : undefined
  if (old) { if (old.digest !== fingerprint) throw new DeliveryError('idempotency_conflict', 'event ID was reused with different content'); return structuredClone(old.result) as T }
  const result = operation()
  Object.defineProperty(tx.state.inbox, eventId, { value: { digest: fingerprint, result: structuredClone(result), acceptedAt: now }, enumerable: true, writable: true, configurable: true })
  return result
}
function validateChecks(value: unknown, field: string): asserts value is Array<{ name: string; passed: boolean; evidence: string }> {
  if (!Array.isArray(value) || !value.length || value.length > 200) throw new DeliveryError('missing_evidence', `${field} must contain checks`, 400)
  for (const check of value) { requiredText(check?.name, `${field}.name`, 1000); requiredText(check?.evidence, `${field}.evidence`, 10_000); if (typeof check.passed !== 'boolean') throw new DeliveryError('invalid_input', `${field}.passed must be boolean`, 400) }
}

export class DeliveryCoordinator {
  readonly store: WorkflowStore
  readonly lifecycle: ProjectLifecycle
  readonly sourceImports?:SourceImports
  readonly reviews:ReviewWorkflow
  readonly workspace:ProjectWorkspace
  readonly automation:OperatingAutomation
  readonly lessons:CompanyLessons
  private readonly now: () => string
  private readonly workerId = randomUUID()
  constructor(private readonly dependencies: CoordinatorDependencies) {
    this.store = dependencies.store; this.now = dependencies.now ?? (() => new Date().toISOString())
    this.workspace=new ProjectWorkspace({store:this.store,board:dependencies.board,execution:dependencies.execution,now:this.now})
    this.lifecycle = new ProjectLifecycle({ compiler:dependencies.memoryCompiler,store:this.store,board:dependencies.board,now:this.now,propose:input=>this.propose(input),answer:(id,question,input,automatic)=>this.answerClarification(id,question,input,automatic) })
    this.lessons=new CompanyLessons({store:this.store,compiler:dependencies.memoryCompiler,now:this.now,authorize:(projectId,actorId,action)=>this.lifecycle.authorize(projectId,actorId,action)})
    this.automation=new OperatingAutomation({store:this.store,board:dependencies.board,execution:dependencies.execution,lifecycle:this.lifecycle,now:this.now,connections:dependencies.automations??[]})
    this.sourceImports=dependencies.sourceImports??(dependencies.sourceConnectors?new SourceImports({store:this.store,connectors:dependencies.sourceConnectors,knowledge:async()=>this.lifecycle.knowledge,now:this.now}):undefined)
    this.reviews=new ReviewWorkflow({store:this.store,board:dependencies.board,execution:dependencies.execution,lifecycle:this.lifecycle,now:this.now,accept:(id,input)=>this.accept(id,input,true),changes:(id,input)=>this.requestChanges(id,{...input,eventId:input.reviewId})})
  }
  async registerProject(project: ProjectBinding): Promise<ProjectBinding> {
    const clean = validateProject(project)
    return this.store.transaction(({ state }) => {
      if(Object.hasOwn(state.spaces??{},clean.id))throw new DeliveryError('project_identity_conflict','a knowledge space already uses this identifier')
      const existing = Object.hasOwn(state.projects, clean.id) ? state.projects[clean.id] : undefined
      if (existing && digest(existing) !== digest(clean)) throw new DeliveryError('project_configuration_conflict', 'changing project policy requires explicit reconciliation of active work')
      state.projects[clean.id] = clean
      if(!existing&&!clean.approverIds.length)state.inbox[`project-initial-team:${clean.id}`]={digest:digest({projectId:clean.id}),result:{projectId:clean.id},acceptedAt:this.now()}
      return clean
    })
  }
  async initialTeamSetupIds():Promise<string[]>{const state=await this.store.read();return Object.values(state.projects).filter(project=>!project.approverIds.length&&Object.hasOwn(state.inbox,`project-initial-team:${project.id}`)).map(project=>project.id)}
  /** Installation operators may finish initial staffing; active policy changes use human authority. */
  async configureInitialTeam(projectId:string,input:{eventId:string;expectedPolicyRevision:string;memberIds?:string[];approverIds?:string[];reviewerIds?:string[];releaseApproverIds?:string[]}):Promise<ProjectBinding>{
    if(!input||Object.keys(input).some(key=>!['eventId','expectedPolicyRevision','memberIds','approverIds','reviewerIds','releaseApproverIds'].includes(key))||typeof input.eventId!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(input.eventId))throw new DeliveryError('invalid_team_setup','Use the initial team setup form and its stable operation reference.',400)
    requiredText(input.expectedPolicyRevision,'expectedPolicyRevision',200)
    return this.store.transaction(tx=>{
      const binding=projectOf(tx.state,projectId),key=`project-team-setup:${projectId}:${input.eventId}`,fingerprint=digest(input),previous=tx.state.inbox[key]
      if(previous){if(previous.digest!==fingerprint)throw new DeliveryError('idempotency_conflict','The staffing operation was reused with different choices',409);if((previous.result as {revision:string}).revision!==binding.policyRevision)throw new DeliveryError('policy_changed','Project settings changed after this operation. Refresh before continuing.',409);return binding}
      if(!Object.hasOwn(tx.state.inbox,`project-initial-team:${projectId}`)||binding.approverIds.length)throw new DeliveryError('initial_team_closed','Initial staffing is complete. Use the project’s authorized policy change flow.',409)
      if(binding.policyRevision!==input.expectedPolicyRevision)throw new DeliveryError('policy_changed','Project settings changed. Refresh before continuing.',409)
      if(Object.values(tx.state.assignments).some(run=>run.projectId===projectId)||Object.values(tx.state.features).some(work=>work.projectId===projectId&&(work.approvals.length||work.acceptances.length||work.releases.length)))throw new DeliveryError('initial_team_closed','Existing work requires the normal reviewed policy change flow.',409)
      const clean=structuredClone(binding)
      for(const role of ['approverIds','reviewerIds','releaseApproverIds'] as const){if(input[role]!==undefined){if(!Array.isArray(input[role]))throw new DeliveryError('invalid_team_setup','Roles must be lists of people.',400);clean[role]=input[role]!}}
      if(binding.board.provider==='pod'){if(input.memberIds!==undefined&&!Array.isArray(input.memberIds))throw new DeliveryError('invalid_members','Members must be a list.',400);clean.memberIds=[...new Set([...(input.memberIds??binding.memberIds??[]),...clean.approverIds,...clean.reviewerIds,...clean.releaseApproverIds])]}else if(input.memberIds!==undefined)throw new DeliveryError('invalid_members','The external board manages membership.',400)
      clean.policyRevision='setup-'+digest([binding.policyRevision,input]).slice(0,24)
      validateProject(clean);tx.state.projects[projectId]=clean
      if(clean.approverIds.length)delete tx.state.inbox[`project-initial-team:${projectId}`]
      tx.state.inbox[key]={digest:fingerprint,result:{revision:clean.policyRevision},acceptedAt:this.now()}
      return clean
    })
  }
  async getFeature(id: string): Promise<FeatureRecord> { return structuredClone(featureOf(await this.store.read(), id)) }
  async listFeatures(projectId?: string): Promise<FeatureRecord[]> { return Object.values((await this.store.read()).features).filter((item) => !projectId || item.projectId === projectId) }
  async receiveNativeDecision(decision:NativeDecision):Promise<{status:'queued'}>{
    return this.store.transaction(tx=>receipt(tx,decision.eventId,decision,this.now(),()=>{tx.enqueue({id:`native-decision:${decision.eventId}`,kind:'native.decision',payload:{decision}});return {status:'queued' as const}}))
  }
  async receiveNativeEmail(messageId:string):Promise<{status:'queued'}>{
    requiredText(messageId,'messageId',2000)
    return this.store.transaction(tx=>receipt(tx,`native-email:${digest(messageId)}`,{messageId},this.now(),()=>{tx.enqueue({id:`native-email:${digest(messageId)}`,kind:'native.email',payload:{messageId}});return {status:'queued' as const}}))
  }
  async status(): Promise<{ projects: number; features: number; jobs: { pending: number; processing: number; failed: number }; oldestPendingAt?: string }> {
    const [state, jobs] = await Promise.all([this.store.read(), this.store.jobs()])
    const pending = jobs.filter((job) => job.status === 'pending')
    return { projects: Object.keys(state.projects).length, features: Object.keys(state.features).length, jobs: { pending: pending.length, processing: jobs.filter((job) => job.status === 'processing').length, failed: jobs.filter((job) => job.status === 'failed').length }, ...(pending.length ? { oldestPendingAt: pending.map((job) => job.availableAt).sort()[0] } : {}) }
  }
  private async authorized(project: ProjectBinding, actorId: string, action: DeliveryAction): Promise<void> {
    const configuredRole=action==='approve'||action==='control'?project.approverIds:action==='review'?project.reviewerIds:action==='release'?project.releaseApproverIds:undefined
    if(configuredRole&&!configuredRole.length)throw new DeliveryError('project_role_unassigned','Assign the required role in Projects → Team and approval settings before this action.',409)
    requiredText(actorId, 'actorId', 300)
    if (action !== 'read' && teamPolicy(project).customerActorIds.includes(actorId)) throw new DeliveryError('not_authorized', 'customer audiences cannot authorize internal delivery work', 403)
    const roles = action === 'approve' || action === 'control' ? project.approverIds : action === 'review' ? project.reviewerIds : action === 'release' ? project.releaseApproverIds : null
    if (roles && !roles.includes(actorId)) throw new DeliveryError('not_authorized', 'actor is not authorized for this project action', 403)
    if (!await this.dependencies.board.checkAccess({ project, actorId, action })) throw new DeliveryError('not_a_member', 'current project access could not be established', 403)
  }
  private enqueueMessage(tx: WorkflowTransaction, project: ProjectBinding, feature: FeatureRecord, id: string, kind: CommunicationMessage['kind'], text: string, interactionId?: string, expiresAt?: string): void {
    const message: CommunicationMessage = { id, projectId: project.id, channelId: project.communication.channelId, kind, text, featureId: feature.id, scopeHash: feature.currentScopeHash, ...(interactionId ? { interactionId } : {}), ...(expiresAt ? { expiresAt } : {}) }
    tx.enqueue({ id, kind: 'communication.send', payload: { message } })
  }
  private enqueueBoardState(tx: WorkflowTransaction, feature: FeatureRecord, suffix: string): void {
    const isolated=tx.state.projects[feature.projectId]?.execution.isolation==='container'
    if(feature.hermesCardId && (['accepted','released','cancelled'].includes(feature.state)||isolated)){
      const version=(feature.hermesStateVersion??0)+1
      feature.hermesStateVersion=version
      tx.enqueue({id:'hermes-state:'+feature.id+':'+version,kind:'plan.observe',payload:{featureId:feature.id,scopeHash:feature.currentScopeHash,state:feature.state,version}})
    }
    tx.enqueue({ id: `board-state:${feature.id}:${suffix}`, kind: 'board.update', payload: { featureId: feature.id, scopeHash: feature.currentScopeHash, state: feature.state } })
  }
  private enqueueComment(tx: WorkflowTransaction, feature: FeatureRecord, suffix: string, body: string): void {
    tx.enqueue({ id: `board-comment:${feature.id}:${suffix}`, kind: 'board.comment', payload: { featureId: feature.id, scopeHash: feature.currentScopeHash, body } })
  }
  private outcome(tx: WorkflowTransaction, feature: FeatureRecord, kind: DeliveryOutcome['kind'], actorId: string, details: Record<string, unknown>, codeRevision?: string): void {
    const id = `outcome:${feature.id}:${feature.currentScopeHash}:${kind}:${digest(details).slice(0, 24)}`
    tx.state.outcomes ??= {}
    if (tx.state.outcomes[id]) return
    tx.state.outcomes[id] = {
      id, projectId: feature.projectId, featureId: feature.id, scopeHash: feature.currentScopeHash, kind, actorId, occurredAt: this.now(), ...(codeRevision ? { codeRevision } : {}),
      sources: [...currentScope(feature).scope.sources, { id: `scope:${feature.currentScopeHash}`, source: 'scope_revision', revision: feature.currentScopeHash }, ...(feature.boardTaskId ? [{ id: feature.boardTaskId, source: 'canonical_board_task' }] : []), ...(codeRevision ? [{ id: `commit:${codeRevision}`, source: 'delivered_code_revision', revision: codeRevision }] : [])],
      details: structuredClone(details), knowledgeStatus: 'pending'
    }
  }
  async listOutcomes(input: { projectId?: string; includeAcknowledged?: boolean } = {}): Promise<DeliveryOutcome[]> {
    return Object.values((await this.store.read()).outcomes ?? {}).filter((item) => (!input.projectId || item.projectId === input.projectId) && (input.includeAcknowledged || item.knowledgeStatus === 'pending')).sort((left, right) => left.occurredAt.localeCompare(right.occurredAt) || left.id.localeCompare(right.id))
  }
  async acknowledgeOutcome(id: string, consumerId: string): Promise<DeliveryOutcome> {
    requiredText(consumerId, 'consumerId', 200)
    return this.store.transaction(({ state }) => {
      const outcome = state.outcomes && Object.hasOwn(state.outcomes, id) ? state.outcomes[id] : undefined
      if (!outcome) throw new DeliveryError('outcome_not_found', 'delivery outcome does not exist', 404)
      if (outcome.knowledgeStatus === 'acknowledged' && outcome.acknowledgedBy !== consumerId) throw new DeliveryError('outcome_already_acknowledged', 'outcome was acknowledged by another consumer')
      if (outcome.knowledgeStatus !== 'acknowledged') { outcome.knowledgeStatus = 'acknowledged'; outcome.acknowledgedBy = consumerId; outcome.acknowledgedAt = this.now() }
      return outcome
    })
  }
  private async pinScope(project: ProjectBinding, scope: FeatureScope): Promise<FeatureScope> {
    const revision = scope.repositoryRevision ?? (this.dependencies.execution.resolveBase ? await this.dependencies.execution.resolveBase(project) : project.repository.baseRevision)
    if (!revision || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(revision)) throw new DeliveryError('repository_base_unavailable', 'a verified full repository base commit is required before scope approval', 503)
    return validateScope({ ...scope, repositoryRevision: revision })
  }
  async resolveProjectRevision(projectId:string):Promise<string>{
    const project=projectOf(await this.store.read(),projectId)
    const revision=this.dependencies.execution.resolveBase?await this.dependencies.execution.resolveBase(project):project.repository.baseRevision
    if(!revision||!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(revision))throw new DeliveryError('repository_base_unavailable','Connect and verify this project’s repository before creating a proposal.',503)
    return revision
  }
  private invalidateBoardChange(tx: WorkflowTransaction, feature: FeatureRecord, task: BoardTask): void {
    const observed = boardFingerprint(task)
    if (feature.boardConflictFingerprint || feature.boardFingerprint === observed) return
    const now = this.now(); feature.boardConflictFingerprint = observed; feature.state = 'blocked'; feature.updatedAt = now; feature.lastError = 'board_changed: task title, description or status changed; reconcile approved scope before continuing'
    for(const gate of Object.values(tx.state.lifecycle?.gateApprovals??{}))if(gate.featureId===feature.id&&!gate.invalidatedAt)gate.invalidatedAt=now
    for (const approval of feature.approvals) if (!approval.invalidatedAt) approval.invalidatedAt = now
    for (const acceptance of feature.acceptances) if (!acceptance.invalidatedAt) acceptance.invalidatedAt = now
    for (const release of feature.releases) if (!release.invalidatedAt) release.invalidatedAt = now
    for (const id of feature.assignmentIds) if (!tx.state.assignments[id].invalidatedAt) {
      tx.state.assignments[id].invalidatedAt = now
      tx.enqueue({ id: `execution-stop:${id}:board:${observed}`, kind: 'execution.control', payload: { assignmentId: id, action: 'cancel', reason: 'canonical board work changed', superseded: true } })
    }
    this.enqueueMessage(tx, projectOf(tx.state, feature.projectId), feature, `board-conflict:${feature.id}:${observed}`, 'blocker', 'The canonical board task changed. A project owner must reconcile the scope and approve replacement execution.')
  }
  private async assertBoardCurrent(feature: FeatureRecord, project: ProjectBinding, lease?: WorkflowLease): Promise<void> {
    if (project.board.provider==='pod') return
    if (!feature.boardTaskId) throw new DeliveryError('board_write_pending', 'canonical task has not been created')
    const task = await this.dependencies.board.getTask({ project, taskId: feature.boardTaskId })
    if (!task || task.projectId !== project.id) throw new DeliveryError('task_unavailable', 'canonical task could not be read in its project')
    const current = await this.store.transaction((tx) => {
      const live = featureOf(tx.state, feature.id)
      if (live.boardFingerprint === boardFingerprint(task) && !live.boardConflictFingerprint) { live.boardRevision = task.revision; return true }
      this.invalidateBoardChange(tx, live, task)
      return false
    }, lease)
    if (!current) throw new DeliveryError('board_changed', 'canonical task changed; reconcile its scope before continuing')
  }
  async receiveMeeting(input: { eventId: string; projectId: string; transcript: string; sources: EvidenceReference[]; actorId?: string }): Promise<{ status: 'queued' | 'planned'; eventId: string; featureIds?: string[] }> {
    requiredText(input.transcript, 'transcript', 120_000)
    if (!Array.isArray(input.sources) || !input.sources.length || input.sources.length > 100) throw new DeliveryError('missing_evidence', 'meeting sources are required', 400)
    input = { ...input, sources: input.sources.map(validateEvidenceReference) }
    if (Buffer.byteLength(canonicalJson(input.sources)) > 32 * 1024) throw new DeliveryError('meeting_sources_too_large', 'meeting source references exceed 32 KiB', 413)
    if (!this.dependencies.planner) throw new DeliveryError('planner_unavailable', 'meeting planning is not configured', 503)
    const project = projectOf(await this.store.read(), input.projectId)
    if(!input.actorId&&!project.approverIds.length)throw new DeliveryError('project_actor_required','Submit through a current project member, or configure an approver before automatic meeting planning.',409)
    if (input.actorId) await this.authorized(project, input.actorId, 'propose')
    return this.store.transaction((tx) => receipt(tx, input.eventId, input, this.now(), () => {
      const capturedAt=this.now(),source={id:input.sources[0].id,projectId:project.id,revision:digest(input.transcript),kind:'meeting' as const,title:input.sources[0].source,text:input.transcript,owner:input.actorId??'meeting-capture',audience:'project' as const,capturedAt,occurredAt:capturedAt}
      updateMemory(tx.state.memory??=emptyMemory(),source,sectionClaims(source).map(claim=>({...claim,...(this.dependencies.memoryCompiler?{status:'unresolved' as const}:{})})),capturedAt)
      const wikiJobId=`wiki-compile:${sourceKey(source)}`
      ;(tx.state.knowledgeJobs??={})[wikiJobId]??={id:wikiJobId,sourceKey:sourceKey(source),projectId:project.id,actorId:input.actorId??project.approverIds[0],status:'pending',attempts:0,availableAt:capturedAt}
      tx.enqueue({ id: `meeting-plan:${input.eventId}`, kind: 'meeting.plan', payload: { ...input } })
      return { status: 'queued' as const, eventId: input.eventId }
    }))
  }
  async propose(input: { eventId: string; projectId: string; scope: FeatureScope; actorId?: string; boardTaskId?: string }, lease?: WorkflowLease, mirrorConfirmedBrief=false): Promise<FeatureRecord> {
    let scope = validateScope(input.scope)
    const project = projectOf(await this.store.read(), input.projectId)
    if (input.actorId) await this.authorized(project, input.actorId, 'propose')
    scope = await this.pinScope(project, scope)
    let initialTask: BoardTask | undefined
    if(project.board.provider==='pod'&&input.boardTaskId)throw new DeliveryError('invalid_pod_task','Pod task identities are generated by the coordinator',400)
    if (input.boardTaskId) {
      const task = await this.dependencies.board.getTask({ project, taskId: input.boardTaskId })
      if (!task || task.projectId !== project.id) throw new DeliveryError('task_project_mismatch', 'task does not belong to the configured project', 403)
      initialTask = task
    }
    if(mirrorConfirmedBrief && (!input.actorId||!this.dependencies.execution.reservePlan))throw new DeliveryError('hermes_plan_unavailable','Connect a Hermes bridge with project card support.',503)
    const saved=await this.store.transaction((tx) => receipt(tx,input.eventId,input,this.now(),()=>{
      if(project.board.provider==='pod'&&digest(tx.state.projects[project.id])!==digest(project))throw new DeliveryError('policy_changed','Project membership changed while preparing the proposal')
      const work=this.recordProposal(tx,project,scope,input.eventId,initialTask)
      if(mirrorConfirmedBrief){
        work.hermesMirrorRequired=true
        tx.enqueue({id:'hermes-card:'+work.id,kind:'plan.mirror',payload:{featureId:work.id,actorId:input.actorId}})
      }
      return work
    }),lease)
    if(!saved.hermesMirrorRequired)return saved
    await this.mirrorCards(project.id,[{id:saved.id,scopeHash:saved.currentScopeHash}],input.actorId!)
    return this.getFeature(saved.id)
  }
  private recordProposal(tx:WorkflowTransaction,project:ProjectBinding,scope:FeatureScope,eventId:string,initialTask?:BoardTask,plan?:FeatureRecord['plan']):FeatureRecord {
      validateDependencies(tx.state, project.id, scope)
      const now = this.now(); const hash = scopeHash(scope); const id = `feature-${digest([project.id, eventId]).slice(0, 24)}`
      const feature: FeatureRecord = { ...(plan?{plan}:{}), id, projectId: project.id, ...(initialTask?.id ? { boardTaskId: initialTask?.id } : {}), ...(initialTask ? { boardRevision: initialTask.revision, boardFingerprint: boardFingerprint(initialTask) } : {}), state: 'awaiting_approval', currentScopeHash: hash, scopes: [{ revision: 1, hash, scope, createdAt: now }], approvals: [], assignmentIds: [], results: [], acceptances: [], releases: [], clarifications: [], createdAt: now, updatedAt: now }
      if(project.board.provider==='pod')feature.boardTaskId=`pod:${id}`
      tx.state.features[id] = feature
      if (!feature.boardTaskId) tx.enqueue({ id: `board-create:${id}`, kind: 'board.create', payload: { featureId: id, scopeHash: hash } })
      this.enqueueComment(tx, feature, `scope:${hash}`, `Proposed scope ${hash}\nRepository base: ${scope.repositoryRevision}\n${scope.description}\nAcceptance criteria:\n${scope.acceptanceCriteria.map((item) => `- ${item}`).join('\n')}\nSources:\n${scope.sources.map((item) => `- ${item.id}: ${item.url ?? item.source}`).join('\n')}`)
      if (!plan) this.requestScopeApproval(tx, project, feature)
      return feature
  }

  private requestScopeApproval(tx: WorkflowTransaction, project: ProjectBinding, feature: FeatureRecord) {
    const { id, currentScopeHash: hash } = feature
    const { scope } = currentScope(feature)
    const expiresAt = new Date(Date.parse(feature.updatedAt) + (this.dependencies.interactionLifetimeMs ?? 86_400_000)).toISOString()
    this.enqueueMessage(tx, project, feature, `approval-request:${id}:${hash}`, 'approval',
      `Review proposed work: ${scope.title}\n${scope.description}\nAcceptance criteria:\n${scope.acceptanceCriteria.map(item => '- ' + item).join('\n')}\nRepository base: ${scope.repositoryRevision}\nScope: ${hash}`,
      `approval:${id}:${hash}`, expiresAt)
  }

  async proposeTaskPlan(input:{eventId:string;projectId:string;actorId:string;revision:number;scope:FeatureScope;tasks:PlannedTask[];replaces?:string;buildForProjectDigest?:string}):Promise<TaskPlan>{
    const project=projectOf(await this.store.read(),input.projectId)
    await this.authorized(project,input.actorId,'propose')
    if (input.buildForProjectDigest !== undefined) {
      await this.authorized(project,input.actorId,'approve')
      if (input.buildForProjectDigest !== digest(project)) throw new DeliveryError('policy_changed','Project permissions changed. Review the design again.',409)
    }
    const tasks=orderedTasks(input.tasks),base=await this.pinScope(project,validateScope(input.scope))
    const id='plan-'+digest([project.id,input.eventId]).slice(0,24)
    if(!this.dependencies.execution.reservePlan)throw new DeliveryError('hermes_plan_unavailable','Connect a Hermes bridge with project card support before creating the plan.',503)
    const saved=await this.store.transaction(tx=>receipt(tx,input.eventId,input,this.now(),()=>{
      if(digest(projectOf(tx.state,project.id))!==digest(project))throw new DeliveryError('policy_changed','Project policy changed before recording the plan')
      if(input.replaces){
        const old=requirePlanReplacement(tx.state,project.id,input.replaces,input.eventId)
        old.replacedByPlanId=id
      }
      const plan:TaskPlan={id,projectId:project.id,title:base.title,revision:input.revision,tasks:[]}
      const ids=new Map<string,string>()
      for(const task of tasks){
        const scope=validateScope({...base,title:task.title,description:task.description,acceptanceCriteria:task.acceptanceCriteria,
          dependencies:task.dependsOn.map(key=>ids.get(key)!),
          constraints:[...(base.constraints??[]),...(task.dependsOn.length?['Integrate the exact accepted prerequisite commits listed in dependencyRevisions into this task branch and verify the combined result.']:[])],
          artifacts:base.artifacts?.map(a=>a.kind==='plan'?{...a,id:a.id+':'+task.key,title:task.title,content:describeTask(task)}:a)})
        const child=this.recordProposal(tx,project,scope,input.eventId+':'+task.key,undefined,{id,title:plan.title,phase:task.phase,key:task.key})
        child.hermesMirrorRequired=true
        ids.set(task.key,child.id)
        plan.tasks.push({id:child.id,scopeHash:child.currentScopeHash})
      }
      ;(tx.state.taskPlans??={})[id]=plan
      if (input.buildForProjectDigest !== undefined) {
        const review=planStartReview(tx.state,project,plan,input.actorId)
        if (!review?.needsStart) throw new DeliveryError('plan_changed','Review the current design before starting this plan.',409)
        this.queueReviewedPlan(tx,plan,project,input.actorId,review)
      }
      tx.enqueue({id:'hermes-plan:'+id,kind:'plan.mirror',payload:{planId:id,actorId:input.actorId}})
      return plan
    }))
    await this.mirrorCards(saved.projectId,saved.tasks,input.actorId)
    return saved
  }

  private async mirrorCards(projectId:string,refs:TaskPlan['tasks'],actorId:string):Promise<void>{
    const snapshot=await this.store.read()
    const project=projectOf(snapshot,projectId)
    await this.authorized(project,actorId,'propose')
    const items=refs.map(ref=>featureOf(snapshot,ref.id))
    if(items.every(work=>work.hermesCardId))return
    const adapter=this.dependencies.execution
    if(!adapter.reservePlan)throw new DeliveryError('hermes_plan_unavailable','The Hermes bridge cannot reserve project tasks.',503)
    const cards=items.map((work,index)=>{
      const scope=work.scopes.find(s=>s.hash===refs[index].scopeHash)!.scope
      return {featureId:work.id,title:scope.title,description:[
        work.plan?work.plan.title+' · '+work.plan.phase:scope.title,scope.description,...scope.acceptanceCriteria.map(item=>'• '+item),
        'Awaiting Pod authorization and accepted prerequisites.'
      ].join('\n'),dependencies:scope.dependencies??[]}
    })
    const ids=await adapter.reservePlan(project.id,cards)
    await this.store.transaction(tx=>{
      for(const item of items){
        const work=featureOf(tx.state,item.id)
        if(work.hermesCardId && work.hermesCardId!==ids[item.id])throw new DeliveryError('plan_mapping_conflict','Hermes returned a different card for an existing deliverable.')
        work.hermesCardId=ids[item.id]
      }
    })
  }
  async approveTaskPlan(plan:TaskPlan,actorId:string,policyRevision:string,
    decisions:Array<Omit<GateDecision,'actorId'> & {featureId:string}>,queue:boolean):Promise<void>{
    const project=projectOf(await this.store.read(),plan.projectId)
    await this.authorized(project,actorId,'approve')
    await this.store.transaction(tx => this.recordPlanDecision(tx,plan,project,actorId,policyRevision,decisions,queue))
  }
  async startReviewedPlan(projectId:string, planId:string, actorId:string, digest:string) {
    const project=projectOf(await this.store.read(),projectId)
    await this.authorized(project,actorId,'approve')
    return this.store.transaction(tx => {
      const binding=projectOf(tx.state,projectId)
      if (canonicalJson(binding) !== canonicalJson(project)) throw new DeliveryError('policy_changed','Project access changed. Refresh the board before starting work.',409)
      const plan=tx.state.taskPlans?.[planId]
      if (!plan || plan.projectId !== projectId) throw new DeliveryError('plan_unavailable','Choose a plan in this project.',404)
      const review=planStartReview(tx.state,binding,plan,actorId)
      if (!review || review.digest !== digest) throw new DeliveryError('plan_changed','The plan or its approvals changed. Refresh the board and review it again.',409)
      if (review.needsStart) this.queueReviewedPlan(tx,plan,binding,actorId,review)
      return {planId,taskCount:plan.tasks.length,queued:true}
    })
  }
  private queueReviewedPlan(tx:WorkflowTransaction,plan:TaskPlan,binding:ProjectBinding,actorId:string,review:NonNullable<ReturnType<typeof planStartReview>>) {
    const decisions=review.tasks.flatMap(task => task.missingGates.map(gate => ({
      featureId:task.id,scopeHash:task.scopeHash,gate,
      artifactHash:artifactDigest(featureOf(tx.state,task.id),gate,task.access ?? undefined),
      ...(gate==='access' && task.access ? {access:task.access} : {})
    })))
    this.recordPlanDecision(tx,plan,binding,actorId,binding.policyRevision,decisions,true,review.digest)
  }
  async reviewTaskStart(featureId:string,actorId:string) {
    const state=await this.store.read(),work=featureOf(state,featureId),binding=projectOf(state,work.projectId)
    await this.authorized(binding,actorId,'approve')
    const review=taskStartReview(state,binding,work,actorId)
    return review?.needsStart ? review : undefined
  }
  async startReviewedTask(featureId:string,actorId:string,digest:string,expectedProjectId?:string) {
    const state=await this.store.read(),before=featureOf(state,featureId),binding=projectOf(state,before.projectId)
    if (expectedProjectId && expectedProjectId !== before.projectId) throw new DeliveryError('feature_not_found','Choose a task in this project.',404)
    await this.authorized(binding,actorId,'approve')
    return this.store.transaction(tx => {
      const work=featureOf(tx.state,featureId)
      if (canonicalJson(projectOf(tx.state,work.projectId)) !== canonicalJson(binding)) throw new DeliveryError('policy_changed','Project access changed. Review the task again.',409)
      const review=taskStartReview(tx.state,binding,work,actorId)
      if (!review || review.digest !== digest) throw new DeliveryError('task_changed','The task, its permissions or its approvals changed. Review the current task.',409)
      if (review.needsStart) {
        const task=review.task
        for (const gate of task.missingGates) this.lifecycle.recordGate(tx,binding,work.id,{
          actorId,scopeHash:task.scopeHash,gate,artifactHash:artifactDigest(work,gate,task.access ?? undefined),
          ...(gate==='access' && task.access ? {access:task.access} : {})
        })
        work.startAuthorization={actorId,digest,scopeHash:work.currentScopeHash,policyRevision:binding.policyRevision,
          prerequisites:task.dependsOn.map(id=>({id,scopeHash:featureOf(tx.state,id).currentScopeHash}))}
        tx.enqueue({id:'execution-queue:'+digest,kind:'execution.queue',
          payload:{featureId,scopeHash:work.currentScopeHash,actorId,policyRevision:binding.policyRevision,startDigest:digest}})
      }
      return {featureId,queued:true}
    })
  }
  private recordPlanDecision(tx:WorkflowTransaction,plan:TaskPlan,project:ProjectBinding,actorId:string,policyRevision:string,
    decisions:Array<Omit<GateDecision,'actorId'> & {featureId:string}>,queue:boolean,buildDigest?:string) {
    if(digest(tx.state.taskPlans?.[plan.id]??null)!==digest(plan)||projectOf(tx.state,plan.projectId).policyRevision!==policyRevision)
      throw new DeliveryError('stale_plan','Review the current project plan and permissions.',409)
    for(const ref of plan.tasks){
      const work=featureOf(tx.state,ref.id)
      requireCurrent(work,ref.scopeHash)
      for(const decision of decisions.filter(item=>item.featureId===ref.id)) this.lifecycle.recordGate(tx,project,ref.id,{...decision,actorId})
      if(queue && gateRequirements(tx.state.lifecycle??emptyLifecycle(),project,work).length)
        throw new DeliveryError('approval_gates_missing','Complete the project’s approvals for this plan.')
      if(work.state==='cancelled')throw new DeliveryError('stale_plan','A task was cancelled. Review the plan before queuing work.')
    }
    if(!queue)return
    for(const ref of plan.tasks){
      const work=featureOf(tx.state,ref.id)
      if(work.state!=='awaiting_approval' || (work.plan?.queuedBy && work.plan.queuedPolicyRevision===policyRevision))continue
      work.plan!.queuedBy=actorId
      work.plan!.queuedPolicyRevision=policyRevision
      work.plan!.buildDigest=buildDigest
      if(buildDigest){
        const dispatchDigest=planTaskDispatchDigest(tx.state,project,plan,work,actorId)
        if(!dispatchDigest)throw new DeliveryError('plan_changed','Review this task and its prerequisites before queuing it.',409)
        work.plan!.dispatchDigest=dispatchDigest
      }else delete work.plan!.dispatchDigest
      tx.enqueue({id:'plan-queue:'+digest([plan.id,ref,policyRevision,actorId,work.impactIds??[],buildDigest??null]),kind:'plan.queue',payload:{planId:plan.id,featureId:ref.id,scopeHash:ref.scopeHash,actorId,policyRevision,startDigest:buildDigest}})
    }
  }
  async approve(featureId: string, input: { actorId: string; scopeHash: string; interactionId?: string; expiresAt?: string; expectedPolicyRevision?:string; startDigest?:string }): Promise<Assignment> {
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'approve')
    await this.assertBoardCurrent(before, project)
    return this.store.transaction((tx) => {
      if(project.board.provider==='pod'&&digest(tx.state.projects[project.id])!==digest(project))throw new DeliveryError('policy_changed','Project membership changed while authorizing work')
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      if (input.expiresAt && (!Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.parse(this.now()))) throw new DeliveryError('interaction_expired', 'this approval request has expired')
      if (input.interactionId && input.interactionId !== `approval:${featureId}:${input.scopeHash}`) throw new DeliveryError('invalid_interaction', 'approval interaction does not match the scope', 400)
      if(input.expectedPolicyRevision) {
        const queue=feature.startAuthorization
        const authorizedQueue=feature.plan
          ? feature.plan.queuedBy===input.actorId && feature.plan.queuedPolicyRevision===input.expectedPolicyRevision && feature.plan.buildDigest===input.startDigest
          : queue?.actorId===input.actorId && queue?.scopeHash===input.scopeHash && queue?.policyRevision===input.expectedPolicyRevision && queue.digest===input.startDigest
        if(projectOf(tx.state,project.id).policyRevision!==input.expectedPolicyRevision || !authorizedQueue)
          throw new DeliveryError('policy_changed','Review the work under the current project policy.')
        if(input.startDigest) {
          const plan=feature.plan && tx.state.taskPlans?.[feature.plan.id]
          const currentDigest=plan && feature.plan?.dispatchDigest
            ? planTaskDispatchDigest(tx.state,project,plan,feature,input.actorId)
            : plan ? planStartReview(tx.state,project,plan,input.actorId)?.digest : taskStartReview(tx.state,project,feature,input.actorId)?.digest
          if(currentDigest!==(feature.plan?.dispatchDigest ?? input.startDigest))throw new DeliveryError('review_changed','The approved scope or access changed while queued. Review the work again.',409)
        }
      }
      const existing = feature.assignmentIds.map((id) => tx.state.assignments[id]).find((item) => item.scopeHash === input.scopeHash && !item.invalidatedAt)
      if (existing) return existing
      if (feature.state !== 'awaiting_approval') throw new DeliveryError('invalid_transition', 'feature is not awaiting approval')
      if (!feature.boardTaskId) throw new DeliveryError('board_write_pending', 'canonical board task has not been created yet')
      if(feature.hermesMirrorRequired && !feature.hermesCardId)throw new DeliveryError('board_write_pending','Waiting for the Hermes plan cards.')
      const now = this.now(); const generation = feature.assignmentIds.length + 1
      const assignment: Assignment = { id: `assignment:${feature.id}:${feature.currentScopeHash}:${generation}`, projectId: feature.projectId, featureId, boardTaskId: feature.boardTaskId, scopeHash: feature.currentScopeHash, scope: currentScope(feature).scope, repository: { ...project.repository, baseRevision: currentScope(feature).scope.repositoryRevision }, profile: project.execution.profile, maxRuntimeSeconds: project.execution.maxRuntimeSeconds, maxRetries: project.execution.maxRetries, generation, createdAt: now }
      if(feature.hermesCardId)assignment.projectCardId=feature.hermesCardId
      if((feature.plan || feature.startAuthorization) && assignment.scope.dependencies?.length){
        assignment.dependencyRevisions=assignment.scope.dependencies.map(id=>{
          const dep=featureOf(tx.state,id)
          const prerequisites=feature.plan ? tx.state.taskPlans?.[feature.plan.id]?.tasks : feature.startAuthorization?.prerequisites
          const planned=prerequisites?.find(ref=>ref.id===id)
          if(!planned || planned.scopeHash!==dep.currentScopeHash)throw new DeliveryError('stale_plan','Review the revised prerequisite before starting dependent work.')
          const accepted=dep.acceptances.find(a=>!a.invalidatedAt&&a.scopeHash===dep.currentScopeHash)
          if(!accepted||!['accepted','released'].includes(dep.state))throw new DeliveryError('dependency_pending','Waiting for accepted prerequisite tasks.')
          return {featureId:id,codeRevision:accepted.codeRevision}
        })
      }
      this.lifecycle.prepareAssignment(tx, project, feature, assignment)
      feature.approvals.push({ id: `approval:${assignment.id}`, actorId: input.actorId, scopeHash: feature.currentScopeHash, policyRevision: project.policyRevision, approvedAt: now })
      feature.assignmentIds.push(assignment.id); feature.state = 'ready'; feature.updatedAt = now
      tx.state.assignments[assignment.id] = assignment
      tx.enqueue({ id: `execution-submit:${assignment.id}`, kind: 'execution.submit', payload: { assignmentId: assignment.id } })
      this.enqueueBoardState(tx, feature, `approved:${generation}`)
      this.enqueueComment(tx, feature, `approved:${generation}`, `Approved by ${input.actorId}; scope ${feature.currentScopeHash}; assignment ${assignment.id}.`)
      return assignment
    })
  }
  async reject(featureId: string, input: { actorId: string; scopeHash: string; reason?: string }): Promise<FeatureRecord> {
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'approve')
    const reason = requiredText(input.reason ?? 'Scope rejected by the project approver', 'reason', 10_000)
    return this.store.transaction((tx) => {
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      if (feature.state === 'cancelled' && feature.rejection?.scopeHash === input.scopeHash) return feature
      if (feature.state !== 'awaiting_approval') throw new DeliveryError('invalid_transition', 'only proposed scope awaiting approval can be rejected')
      feature.rejection = { actorId: input.actorId, scopeHash: feature.currentScopeHash, reason, rejectedAt: this.now() }; feature.state = 'cancelled'; feature.updatedAt = this.now()
      this.outcome(tx, feature, 'rejected', input.actorId, { reason })
      this.enqueueBoardState(tx, feature, `rejected:${feature.currentScopeHash}`)
      this.enqueueComment(tx, feature, `rejected:${feature.currentScopeHash}`, `Scope ${feature.currentScopeHash} rejected by ${input.actorId}: ${reason}`)
      return feature
    })
  }
  async clarification(featureId: string, input: { eventId: string; assignmentId: string; question: string }): Promise<FeatureRecord> {
    requiredText(input.question, 'question', 10_000)
    return this.store.transaction((tx) => receipt(tx, input.eventId, { featureId, ...input }, this.now(), () => {
      const feature = featureOf(tx.state, featureId); const project = projectOf(tx.state, feature.projectId); const assignment = tx.state.assignments[input.assignmentId]
      if (!assignment || assignment.featureId !== feature.id || assignment.invalidatedAt) throw new DeliveryError('assignment_not_current', 'clarification belongs to an unavailable assignment')
      requireCurrent(feature, assignment.scopeHash)
      if (!(assignment.phase==='review'?['in_review']:['ready','running','blocked']).includes(feature.state)) throw new DeliveryError('invalid_transition', 'feature cannot accept an execution question in its current state')
      const now = this.now(); const id = `clarification-${digest([featureId, input.eventId]).slice(0, 24)}`; const expiresAt = new Date(Date.parse(now) + (this.dependencies.interactionLifetimeMs ?? 86_400_000)).toISOString()
      feature.clarifications.push({ id, assignmentId: assignment.id, featureId: feature.id, scopeHash: feature.currentScopeHash, question: input.question, createdAt: now, expiresAt })
      feature.state = 'blocked'; feature.updatedAt = now
      this.enqueueComment(tx, feature, id, `Sarah needs clarification (${id}): ${input.question}`)
      this.enqueueMessage(tx, project, feature, `clarification-request:${id}`, 'clarification', input.question, id, expiresAt)
      this.enqueueBoardState(tx, feature, id)
      return feature
    }))
  }
  async answerClarification(featureId: string, clarificationId: string, input: { actorId: string; scopeHash: string; answer: string; evidence?: EvidenceReference[] }, automatic = false): Promise<FeatureRecord> {
    requiredText(input.answer, 'answer', 10_000)
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'approve')
    if (automatic && !teamPolicy(project).autoClarify) throw new DeliveryError('automatic_clarification_disabled', 'automatic knowledge resolution is not permitted by project policy', 403)
    return this.store.transaction((tx) => {
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      const question = feature.clarifications.find((item) => item.id === clarificationId)
      if (!question) throw new DeliveryError('clarification_not_found', 'clarification does not exist', 404)
      if (question.scopeHash !== feature.currentScopeHash) throw new DeliveryError('stale_scope', 'clarification belongs to superseded work')
      if (question.answer) { if (question.answer !== input.answer || question.answeredBy !== input.actorId) throw new DeliveryError('already_resolved', 'clarification already has a different answer'); return feature }
      if (Date.parse(question.expiresAt) <= Date.parse(this.now())) throw new DeliveryError('interaction_expired', 'clarification request has expired')
      const assignment = tx.state.assignments[question.assignmentId]
      if (!assignment || assignment.invalidatedAt || !['running', 'blocked', 'ready'].includes(feature.state)) throw new DeliveryError('assignment_not_current', 'clarification assignment is no longer active')
      if (automatic) {
        const reference = input.evidence?.[0], claim = reference && tx.state.memory?.claims[reference.id]
        if (!claim || claim.projectId !== project.id || claim.status !== 'current' || claim.statement !== input.answer || claim.span.revision !== reference?.revision || (tx.state.memory?.sources[claim.sourceKey].retainUntil && Date.parse(tx.state.memory.sources[claim.sourceKey].retainUntil!) <= Date.parse(this.now()))) throw new DeliveryError('knowledge_changed', 'automatic answer evidence is no longer current')
      }
      const responder = automatic ? 'nesterai:knowledge' : input.actorId
      question.answer = input.answer; question.answeredBy = responder; question.answeredAt = this.now(); question.evidence = input.evidence
      this.outcome(tx, feature, 'clarification_resolved', responder, { clarificationId: question.id, question: question.question, answer: input.answer, evidence: input.evidence ?? [], ...(automatic ? { policyRevision:project.policyRevision,delegatedBy:input.actorId } : {}) })
      feature.updatedAt = this.now()
      this.enqueueComment(tx, feature, `answer:${question.id}`, `Clarification ${question.id} answered by ${responder}: ${input.answer}\n${(input.evidence ?? []).map(item => `Source: ${item.id}; revision ${item.revision ?? 'unspecified'}; ${item.url ?? item.source}`).join('\n')}`)
      tx.enqueue({ id: `execution-answer:${question.id}`, kind: 'execution.answer', payload: { featureId: feature.id, assignmentId: assignment.id, clarificationId: question.id, answer: input.answer, actorId: responder } })
      return feature
    })
  }
  async recordResult(featureId: string, input: { eventId: string; result: ExecutionResult }): Promise<FeatureRecord> {
    const result = input.result
    requiredText(result?.assignmentId, 'result.assignmentId', 1000); requiredText(result?.codeRevision, 'result.codeRevision', 200); requiredText(result?.environment, 'result.environment', 200); requiredText(result?.implementerId, 'result.implementerId', 300)
    validateChecks(result.checks, 'result.checks'); validateDecisions(result.decisions)
    if (!Array.isArray(result.artifactUrls) || !Array.isArray(result.limitations) || result.artifactUrls.some((item) => typeof item !== 'string') || result.limitations.some((item) => typeof item !== 'string')) throw new DeliveryError('invalid_input', 'result artifacts and limitations must be text arrays', 400)
    return this.store.transaction((tx) => receipt(tx, input.eventId, { featureId, ...input }, this.now(), () => {
      const feature = featureOf(tx.state, featureId); const assignment = tx.state.assignments[result.assignmentId]
      if (!assignment || assignment.featureId !== featureId || assignment.invalidatedAt) throw new DeliveryError('assignment_not_current', 'execution result belongs to obsolete work')
      requireCurrent(feature, assignment.scopeHash)
      if (!['ready', 'running', 'blocked', 'in_review'].includes(feature.state)) throw new DeliveryError('invalid_transition', 'feature is not accepting execution results')
      if (feature.clarifications.some((item) => item.scopeHash === feature.currentScopeHash && !item.answer)) throw new DeliveryError('clarification_pending', 'unresolved clarifications prevent result acceptance')
      const existing = feature.results.find((item) => item.assignmentId === result.assignmentId && item.codeRevision === result.codeRevision)
      if (existing && digest(existing) !== digest(result)) throw new DeliveryError('result_conflict', 'revision already has a different execution result')
      if (!existing) feature.results.push(structuredClone(result))
      if (result.usage) this.lifecycle.recordUsage(tx,projectOf(tx.state,feature.projectId),feature,assignment,{id:`usage:${assignment.id}:${result.codeRevision}`,projectId:feature.projectId,featureId:feature.id,assignmentId:assignment.id,...result.usage,occurredAt:result.completedAt ?? this.now()})
      if(feature.lastError==='execution_budget_breach')return feature
      feature.state = 'in_review'; feature.updatedAt = this.now()
      this.enqueueBoardState(tx, feature, `result:${digest(result).slice(0, 16)}`)
      this.enqueueComment(tx, feature, `result:${digest(result).slice(0, 16)}`, `Implementation ready for independent acceptance. Revision ${result.codeRevision}; environment ${result.environment}.\nChecks:\n${result.checks.map((item) => `- ${item.name}: ${item.passed ? 'passed' : 'failed'}; ${item.evidence}`).join('\n')}\nArtifacts: ${result.artifactUrls.join(', ')}\nLimitations: ${result.limitations.join('; ') || 'none reported'}`)
      this.enqueueMessage(tx, projectOf(tx.state, feature.projectId), feature, `review-request:${feature.id}:${result.codeRevision}`, 'acceptance', `Independent acceptance required for ${currentScope(feature).scope.title}; revision ${result.codeRevision}.`)
      return feature
    }))
  }
  async accept(featureId: string, input: { actorId: string; scopeHash: string; evidence: AcceptanceEvidence }, automatic=false): Promise<FeatureRecord> {
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'review')
    await this.assertBoardCurrent(before, project)
    requiredText(input.evidence?.codeRevision, 'acceptance.codeRevision', 200); requiredText(input.evidence?.environment, 'acceptance.environment', 200); requiredText(input.evidence?.summary, 'acceptance.summary', 10_000)
    if (!Array.isArray(input.evidence.criteria) || !input.evidence.criteria.length) throw new DeliveryError('missing_evidence', 'acceptance criteria evidence is required', 400)
    return this.store.transaction((tx) => {
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      if(feature.lastError==='execution_budget_breach')throw new DeliveryError('execution_budget_breach','reconcile the reported spend breach before acceptance')
      if (!['in_review', 'accepted'].includes(feature.state)) throw new DeliveryError('invalid_transition', 'feature is not awaiting acceptance')
      const result = [...feature.results].reverse().find((item) => item.codeRevision === input.evidence.codeRevision && tx.state.assignments[item.assignmentId]?.scopeHash === feature.currentScopeHash && !tx.state.assignments[item.assignmentId]?.invalidatedAt)
      if (!result) throw new DeliveryError('revision_mismatch', 'acceptance must name a current delivered revision')
      if(tx.state.assignments[result.assignmentId]?.maxCostMicros!==undefined&&!result.usage)throw new DeliveryError('usage_evidence_required','budgeted execution requires model usage evidence before acceptance')
      if (feature.reviewChanges?.some((item) => item.scopeHash === feature.currentScopeHash && item.codeRevision === result.codeRevision)) throw new DeliveryError('review_changes_pending', 'a revision rejected in review cannot be accepted without a corrected delivery')
      if (result.implementerId === input.actorId || project.execution.profile === input.actorId) throw new DeliveryError('independent_review_required', 'implementation author cannot independently accept its own work', 403)
      if (result.checks.some((item) => !item.passed)) throw new DeliveryError('verification_failed', 'delivered checks must pass before independent acceptance')
      const expected = currentScope(feature).scope.acceptanceCriteria
      if (input.evidence.criteria.length !== expected.length || new Set(input.evidence.criteria.map((item) => item.criterion)).size !== expected.length || expected.some((criterion) => !input.evidence.criteria.some((item) => item.criterion === criterion && item.passed === true && typeof item.evidence === 'string' && item.evidence.trim()))) throw new DeliveryError('acceptance_incomplete', 'every approved criterion needs passing independent evidence')
      const existing = feature.acceptances.find((item) => item.scopeHash === feature.currentScopeHash && !item.invalidatedAt)
      if (existing) { if (existing.codeRevision !== input.evidence.codeRevision) throw new DeliveryError('already_accepted', 'a different revision was already accepted'); return feature }
      if(automatic){const policy=teamPolicy(project).review,runs=Object.values(tx.state.lifecycle?.reviewRuns??{}).filter(item=>item.featureId===feature.id&&item.scopeHash===feature.currentScopeHash&&item.codeRevision===result.codeRevision&&item.policyRevision===project.policyRevision&&item.state==='passed');if(!policy?.automaticAcceptance||policy.delegatedBy!==input.actorId||policy.stages.some(role=>!runs.some(run=>run.role===role))||!runs.some(run=>canonicalJson(run.verification)===canonicalJson(input.evidence)))throw new DeliveryError('automatic_acceptance_not_authorized','automatic acceptance needs current policy, every independent review and trusted verification evidence') }
      const acceptedBy=automatic?'nesterai:review':input.actorId
      feature.acceptances.push({ ...structuredClone(input.evidence), ...(automatic?{delegatedBy:input.actorId,policyRevision:project.policyRevision}:{}),actorId: acceptedBy, scopeHash: feature.currentScopeHash, acceptedAt: this.now() })
      for(const id of feature.assignmentIds)this.lifecycle.settleReservation(tx,id)
      this.outcome(tx, feature, 'accepted', acceptedBy, { acceptance: input.evidence, checks: result.checks, artifacts: result.artifactUrls, limitations: result.limitations }, result.codeRevision)
      feature.state = 'accepted'; delete feature.lastError; feature.updatedAt = this.now()
      this.enqueueBoardState(tx, feature, `accepted:${feature.currentScopeHash}`)
      this.enqueueComment(tx, feature, `accepted:${feature.currentScopeHash}`, `Accepted by independent reviewer ${acceptedBy}; revision ${input.evidence.codeRevision}; scope ${feature.currentScopeHash}. ${input.evidence.summary}`)
      return feature
    })
  }
  async release(featureId: string, input: { actorId: string; scopeHash: string; evidence: ReleaseEvidence }): Promise<FeatureRecord> {
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'release')
    await this.assertBoardCurrent(before, project)
    requiredText(input.evidence?.codeRevision, 'release.codeRevision', 200); requiredText(input.evidence?.environment, 'release.environment', 200); requiredText(input.evidence?.deploymentUrl, 'release.deploymentUrl', 2000); requiredText(input.evidence?.rollbackReference, 'release.rollbackReference', 2000); validateChecks(input.evidence?.operatingChecks, 'release.operatingChecks')
    if (input.evidence.operatingChecks.some((item) => !item.passed)) throw new DeliveryError('operating_check_failed', 'release operating checks must pass')
    return this.store.transaction((tx) => {
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      const acceptance = feature.acceptances.find((item) => item.scopeHash === feature.currentScopeHash && !item.invalidatedAt)
      if (!acceptance || acceptance.codeRevision !== input.evidence.codeRevision || !['accepted', 'released'].includes(feature.state)) throw new DeliveryError('acceptance_required', 'release must name the accepted current revision')
      if (feature.state === 'released') return feature
      feature.releases.push({ ...structuredClone(input.evidence), actorId: input.actorId, scopeHash: feature.currentScopeHash, releasedAt: this.now() })
      this.outcome(tx, feature, 'released', input.actorId, { release: input.evidence }, input.evidence.codeRevision)
      feature.state = 'released'; feature.updatedAt = this.now()
      this.enqueueBoardState(tx, feature, `released:${feature.currentScopeHash}`)
      this.enqueueComment(tx, feature, `released:${feature.currentScopeHash}`, `Released revision ${input.evidence.codeRevision} to ${input.evidence.environment}; ${input.evidence.deploymentUrl}. Rollback: ${input.evidence.rollbackReference}.`)
      this.enqueueMessage(tx, project, feature, `release:${feature.id}:${feature.currentScopeHash}`, 'release', `Released ${currentScope(feature).scope.title}: ${input.evidence.codeRevision}\n${input.evidence.deploymentUrl}`)
      return feature
    })
  }
  async addLessonCheck(projectId: string, featureId: string, input: { actorId: string; digest: string; criterion: string }) {
    const project = projectOf(await this.store.read(), projectId)
    await this.authorized(project, input.actorId, 'approve')
    requiredText(input.digest, 'suggestion digest', 64)
    const criterion = requiredText(input.criterion, 'acceptance check', 4000)
    if (criterion.includes('\0')) throw new DeliveryError('invalid_input', 'Remove the null character from this acceptance check.', 400)
    const feature = await this.getFeature(featureId)
    if (feature.projectId !== projectId) throw new DeliveryError('feature_not_found', 'Choose a task in this project.', 404)
    await this.assertBoardCurrent(feature, project)
    await this.authorized(project, input.actorId, 'approve')
    const request = { projectId, featureId, actorId: input.actorId, digest: input.digest, criterion }
    const now = this.now()
    return this.store.transaction(tx => {
      if (digest(projectOf(tx.state, projectId)) !== digest(project)) throw new DeliveryError('policy_changed', 'Refresh the project and review again.', 409)
      return receipt(tx, 'lesson-check:' + digest(request), request, now, () => {
        const work = featureOf(tx.state, featureId)
        const suggestion = suggestLesson(tx.state, project, work, input.actorId)
        if (!suggestion || suggestion.digest !== input.digest) throw new DeliveryError('lesson_changed', 'The task or lesson changed. Refresh the board and review again.', 409)
        const previous = currentScope(work).scope
        if (previous.acceptanceCriteria.includes(criterion)) throw new DeliveryError('duplicate_check', 'This check is already in the proposal. Edit it or skip the suggestion.', 400)
        const scope = validateScope({ ...previous, acceptanceCriteria: [...previous.acceptanceCriteria, criterion] })
        const hash = scopeHash(scope)
        const plan = work.plan && tx.state.taskPlans?.[work.plan.id]
        if (plan) {
          plan.tasks.find(ref => ref.id === work.id)!.scopeHash = hash
          plan.revision++
        }
        work.scopes.push({ revision: work.scopes.length + 1, hash, scope, createdAt: now })
        work.currentScopeHash = hash
        work.updatedAt = now
        const life = tx.state.lifecycle ??= emptyLifecycle()
        const uses = life.lessonUses ??= {}
        uses[featureId] = { lessonId: suggestion.id, lessonRevision: digest(life.companyLessons![suggestion.id]),
          scopeHash: hash, criterion, actorId: input.actorId, addedAt: now }
        this.enqueueComment(tx, work, 'scope:' + hash, `Proposed additional acceptance check for scope ${hash}\n${criterion}\nAwaiting approval.`)
        if (!plan) this.requestScopeApproval(tx, project, work)
        return { featureId, scopeHash: hash, revision: work.scopes.length }
      })
    })
  }
  async changeScope(featureId: string, input: { actorId: string; eventId: string; scope: FeatureScope }): Promise<FeatureRecord> {
    let scope = validateScope(input.scope); const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'approve')
    scope = await this.pinScope(project, scope)
    return this.store.transaction((tx) => receipt(tx, input.eventId, { featureId, ...input }, this.now(), () => {
      const feature = featureOf(tx.state, featureId); const hash = scopeHash(scope)
      validateDependencies(tx.state, project.id, scope, featureId)
      if (hash === feature.currentScopeHash) return feature
      const now = this.now(); const previousScopeHash = feature.currentScopeHash
      const affected=affectedWork(Object.values(tx.state.features),project.id,[feature.id])
      const impactId=`impact:scope:${feature.id}:${hash}`
      if(affected.featureIds.some(id=>id!==feature.id)){
        const life=tx.state.lifecycle??=emptyLifecycle()
        life.impacts[impactId]={id:impactId,projectId:project.id,changedIds:[feature.id,previousScopeHash],featureIds:affected.featureIds.filter(id=>id!==feature.id),artifactIds:affected.artifactIds,actorId:input.actorId,reason:'approved feature scope changed',createdAt:now,reconciled:{}}
        for(const id of affected.featureIds.filter(id=>id!==feature.id)){const dependent=featureOf(tx.state,id);invalidateWork(tx,dependent,`change_impact:${impactId}: dependency scope changed`,now);(dependent.impactIds??=[]).push(impactId);this.enqueueComment(tx,dependent,`impact:${impactId}`,`An approved dependency changed scope. Review ${feature.id} and reconcile this work before new execution.`)}
      }
      for (const approval of Object.values(tx.state.lifecycle?.gateApprovals ?? {})) if (approval.featureId === featureId && !approval.invalidatedAt) approval.invalidatedAt = now
      for (const approval of feature.approvals) if (!approval.invalidatedAt) approval.invalidatedAt = now
      for (const acceptance of feature.acceptances) if (!acceptance.invalidatedAt) acceptance.invalidatedAt = now
      for (const release of feature.releases) if (!release.invalidatedAt) release.invalidatedAt = now
      for (const id of feature.assignmentIds) {
        const assignment = tx.state.assignments[id]
        if (!assignment.invalidatedAt) {
          assignment.invalidatedAt = now
          tx.enqueue({ id: `execution-stop:${id}:scope:${hash}`, kind: 'execution.control', payload: { assignmentId: id, action: 'cancel', reason: 'approved scope changed', superseded: true } })
        }
      }
      delete feature.startAuthorization
      if(feature.plan){delete feature.plan.queuedBy;delete feature.plan.queuedPolicyRevision;delete feature.plan.buildDigest;delete feature.plan.dispatchDigest}
      feature.scopes.push({ revision: feature.scopes.length + 1, hash, scope, createdAt: now }); feature.currentScopeHash = hash; feature.state = 'awaiting_approval'; feature.updatedAt = now
      this.outcome(tx, feature, 'scope_changed', input.actorId, { previousScopeHash, newScopeHash: hash, invalidatedAssignmentIds: feature.assignmentIds.filter((id) => Boolean(tx.state.assignments[id].invalidatedAt)) })
      this.enqueueBoardState(tx, feature, `scope:${hash}`)
      this.enqueueComment(tx, feature, `scope:${hash}`, `Scope changed by ${input.actorId}; prior approvals and acceptance evidence are invalidated. New scope ${hash}: ${scope.description}\nAcceptance criteria:\n${scope.acceptanceCriteria.map((item) => `- ${item}`).join('\n')}`)
      this.enqueueMessage(tx, project, feature, `approval-request:${feature.id}:${hash}`, 'approval', `Reapproval required: ${scope.title}\n${scope.description}\nScope ${hash}`, `approval:${feature.id}:${hash}`, new Date(Date.parse(now) + (this.dependencies.interactionLifetimeMs ?? 86_400_000)).toISOString())
      return feature
    }))
  }
  async control(featureId: string, input: { actorId: string; action: 'pause' | 'resume' | 'cancel'; reason?: string }): Promise<FeatureRecord> {
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'control')
    if (!['pause', 'resume', 'cancel'].includes(input.action)) throw new DeliveryError('invalid_input', 'control action must be pause, resume or cancel', 400)
    return this.store.transaction((tx) => {
      const feature = featureOf(tx.state, featureId)
      const assignment = [...feature.assignmentIds].reverse().map((id) => tx.state.assignments[id]).find((item) => item.scopeHash === feature.currentScopeHash && !item.invalidatedAt)
      if (!assignment) throw new DeliveryError('assignment_not_found', 'feature has no active assignment')
      if (input.action === 'resume' && feature.state !== 'paused') throw new DeliveryError('invalid_transition', 'only paused work can resume')
      if (input.action === 'resume' && feature.clarifications.some((item) => item.scopeHash === feature.currentScopeHash && !item.answer)) throw new DeliveryError('clarification_pending', 'resolve pending clarification before resuming implementation')
      if (input.action === 'pause' && !(assignment.phase==='review'?['in_review']:['ready','running','blocked']).includes(feature.state)) throw new DeliveryError('invalid_transition', 'work cannot pause in this state')
      if (input.action === 'cancel' && ['accepted', 'released'].includes(feature.state)) throw new DeliveryError('invalid_transition', 'accepted or released work requires a scope change')
      feature.state = input.action === 'pause' ? 'pause_requested' : input.action === 'cancel' ? 'cancel_requested' : 'ready'; feature.updatedAt = this.now()
      const sequence = digest([input.action, feature.updatedAt, feature.assignmentIds.length]).slice(0, 16)
      tx.enqueue({ id: `execution-control:${assignment.id}:${sequence}`, kind: 'execution.control', payload: { assignmentId: assignment.id, action: input.action, reason: input.reason ?? `requested by ${input.actorId}` } })
      this.enqueueBoardState(tx, feature, `control:${sequence}`)
      return feature
    })
  }
  async requestChanges(featureId: string, input: { eventId: string; actorId: string; scopeHash: string; codeRevision: string; feedback: string }): Promise<FeatureRecord> {
    requiredText(input.feedback, 'review feedback', 10_000); requiredText(input.codeRevision, 'codeRevision', 200)
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'review')
    return this.store.transaction((tx) => receipt(tx, input.eventId, { featureId, ...input }, this.now(), () => {
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      if (feature.state !== 'in_review') throw new DeliveryError('invalid_transition', 'only delivered work can receive review change requests')
      const result = [...feature.results].reverse().find((item) => item.codeRevision === input.codeRevision && tx.state.assignments[item.assignmentId]?.scopeHash === feature.currentScopeHash && !tx.state.assignments[item.assignmentId]?.invalidatedAt)
      if (!result) throw new DeliveryError('revision_mismatch', 'review must identify a current delivered revision')
      if (result.implementerId === input.actorId || project.execution.profile === input.actorId) throw new DeliveryError('independent_review_required', 'implementation author cannot act as its independent reviewer', 403)
      const rounds = feature.reviewChanges?.filter((item) => item.scopeHash === feature.currentScopeHash).length ?? 0
      if (rounds >= project.execution.maxRetries) throw new DeliveryError('correction_budget_exhausted', 'review correction budget is exhausted; an authorized scope or policy decision is required')
      if (!this.dependencies.execution.requestChanges) throw new DeliveryError('review_changes_unavailable', 'execution adapter cannot resume a review correction', 503)
      const review = { id: `review-${digest([featureId, input.eventId]).slice(0, 24)}`, actorId: input.actorId, scopeHash: feature.currentScopeHash, codeRevision: input.codeRevision, feedback: input.feedback, createdAt: this.now() }
      feature.reviewChanges ??= []; feature.reviewChanges.push(review); feature.state = 'blocked'; feature.updatedAt = this.now()
      this.outcome(tx, feature, 'review_changes', input.actorId, { reviewId: review.id, feedback: input.feedback }, input.codeRevision)
      this.enqueueComment(tx, feature, review.id, `Independent reviewer ${input.actorId} requested changes at ${input.codeRevision}: ${input.feedback}`)
      tx.enqueue({ id: `execution-changes:${review.id}`, kind: 'execution.changes', payload: { assignmentId: result.assignmentId, featureId: feature.id, reviewId: review.id, feedback: input.feedback, actorId: input.actorId } })
      this.enqueueBoardState(tx, feature, review.id)
      return feature
    }))
  }
  async reconcileBoard(featureId: string, input: { actorId: string; scopeHash: string }): Promise<FeatureRecord> {
    const before = await this.getFeature(featureId); const project = projectOf(await this.store.read(), before.projectId)
    await this.authorized(project, input.actorId, 'approve')
    if (!before.boardTaskId) throw new DeliveryError('board_write_pending', 'canonical task has not been created')
    const task = await this.dependencies.board.getTask({ project, taskId: before.boardTaskId })
    if (!task || task.projectId !== project.id) throw new DeliveryError('task_project_mismatch', 'canonical task could not be read in its project', 403)
    return this.store.transaction((tx) => {
      const feature = featureOf(tx.state, featureId); requireCurrent(feature, input.scopeHash)
      if (!feature.boardConflictFingerprint) throw new DeliveryError('no_board_conflict', 'this feature has no board conflict to reconcile')
      feature.boardFingerprint = boardFingerprint(task); feature.boardRevision = task.revision; delete feature.boardConflictFingerprint; delete feature.lastError
      feature.state = 'awaiting_approval'; feature.updatedAt = this.now()
      this.enqueueComment(tx, feature, `reconciled:${boardFingerprint(task)}`, `Board change reconciled by ${input.actorId}. Retained scope ${feature.currentScopeHash} requires fresh execution approval.`)
      this.enqueueMessage(tx, project, feature, `reconciled-approval:${feature.id}:${boardFingerprint(task)}`, 'approval', `Board changes were reviewed. Reapprove retained scope for ${currentScope(feature).scope.title}.`, `approval:${feature.id}:${feature.currentScopeHash}`, new Date(Date.parse(this.now()) + (this.dependencies.interactionLifetimeMs ?? 86_400_000)).toISOString())
      return feature
    })
  }
  async process(limit = 100): Promise<{ processed: number; failed: number; reconciled: number }> {
    await this.lifecycle.knowledge.process()
    await this.lifecycle.knowledge.maintain()
    let processed = 0; let failed = 0
    for (let index = 0; index < Math.max(1, Math.min(limit, 500)); index++) {
      const leaseMs = this.dependencies.jobLeaseMs ?? 120_000
      const job = await this.store.claimJob(this.workerId, leaseMs)
      if (!job) break
      let renewal: Promise<void> | undefined; let leaseLost = false
      const heartbeat = setInterval(() => {
        if (renewal) return
        renewal = this.store.renewJob(job.id, job.leaseToken!, leaseMs).catch(() => { leaseLost = true }).finally(() => { renewal = undefined })
      }, Math.max(10, Math.floor(leaseMs / 3)))
      heartbeat.unref()
      try {
        await this.executeJob(job)
        clearInterval(heartbeat); await renewal
        if (leaseLost) throw new DeliveryError('lease_lost', 'outbound operation lease could not be renewed')
        await this.store.finishJob(job.id, job.leaseToken!); processed++
      }
      catch (error) {
        clearInterval(heartbeat); await renewal
        if (leaseLost || error instanceof DeliveryError && error.code === 'lease_lost') { failed++; continue }
        if (error && typeof error==='object'&&'code' in error&&typeof error.code==='string'&&['dependency_pending', 'board_write_pending', 'execution_pending'].includes(error.code)) { await this.store.deferJob(job.id, job.leaseToken!, Math.max(1000, this.dependencies.retryDelayMs ?? 5000)); continue }
        const externalCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(error.code) ? error.code : undefined
        const message = error instanceof DeliveryError ? `${error.code}: ${error.message}` : externalCode ? `${externalCode}: external operation requires attention` : 'external operation failed; inspect adapter health and configuration'
        await this.store.failJob(job.id, job.leaseToken!, message, this.dependencies.retryDelayMs ?? Math.min(60_000, 1000 * 2 ** Math.min(job.attempts, 6)))
        const featureId = (job.payload.featureId as string | undefined) ?? (job.payload.assignmentId ? (await this.store.read()).assignments[job.payload.assignmentId as string]?.featureId : undefined)
        if (featureId) await this.store.transaction(({ state }) => { if (state.features[featureId]) state.features[featureId].lastError = message })
        if (job.attempts >= job.maxAttempts && job.kind !== 'communication.send') await this.store.transaction((tx) => {
          const feature = featureId ? tx.state.features[featureId] : undefined
          if (feature) this.enqueueMessage(tx, projectOf(tx.state, feature.projectId), feature, `terminal-failure:${job.id}`, 'blocker', `Delivery work stopped after its retry budget: ${message}. Inspect the canonical task and coordinator job before retrying.`)
          else if (job.kind === 'meeting.plan') {
            const project = projectOf(tx.state, job.payload.projectId as string)
            const notice: CommunicationMessage = { id: `terminal-failure:${job.id}`, projectId: project.id, channelId: project.communication.channelId, featureId: `meeting-${digest(job.id).slice(0, 24)}`, scopeHash: digest(job.payload.sources), kind: 'blocker', text: `Meeting delivery planning stopped after its retry budget: ${message}. The source meeting remains available; no execution was approved.`, taskUrl: (job.payload.sources as EvidenceReference[] | undefined)?.[0]?.url }
            tx.enqueue({ id: notice.id, kind: 'communication.send', payload: { message: notice, projectOnly: true } })
          }
        })
        failed++
      } finally { clearInterval(heartbeat) }
    }
    const reconciled = await this.reconcile()
    await this.reconcileBoards()
    await this.reviews.tick()
    await this.scheduleBoardDelivery()
    await this.lifecycle.automaticClarifications()
    await this.lifecycle.cadence()
    await this.sourceImports?.tick()
    await this.automation.schedule()
    await this.followUp()
    // Lessons are a by-product of delivery and never hold it up.
    try { await this.lessons.record(); await this.lessons.draft(5) } catch { console.error(JSON.stringify({ event: 'company_lessons_failed' })) }
    return { processed, failed, reconciled }
  }
  private jobTransaction<T>(job: WorkflowJob, operation: (tx: WorkflowTransaction) => T | Promise<T>): Promise<T> { return this.store.transaction(operation, { id: job.id, token: job.leaseToken! }) }
  private async executeJob(job: WorkflowJob): Promise<void> {
    const snapshot = await this.store.read()
    if(job.kind==='automation.poll'||job.kind==='practice.evaluate'){await this.automation.execute(job);return}
    if(job.kind==='memory.compile'){await this.lifecycle.classifyRetained(job.payload.sourceKey as string,job.payload.actorId as string);return}
    if(job.kind==='source.poll'){if(!this.sourceImports)throw new DeliveryError('source_unconfigured','Source import is no longer configured.',503);await this.sourceImports.retry(job.payload.connectorId as string);await this.sourceImports.tick();return}
    if(job.kind==='native.email'){
      if(!this.dependencies.nativeEmail)throw new DeliveryError('integration_unconfigured','native email is unavailable',503)
      await this.receiveNativeDecision(await this.dependencies.nativeEmail(job.payload.messageId as string));return
    }
    if(job.kind==='plan.mirror'){
      const plan=snapshot.taskPlans?.[job.payload.planId as string]
      if(plan)await this.mirrorCards(plan.projectId,plan.tasks,job.payload.actorId as string)
      else if(job.payload.featureId){
        const work=featureOf(snapshot,job.payload.featureId as string)
        await this.mirrorCards(work.projectId,[{id:work.id,scopeHash:work.currentScopeHash}],job.payload.actorId as string)
      }
      return
    }
    if(job.kind==='plan.observe'){
      const work=featureOf(snapshot,job.payload.featureId as string)
      if(work.currentScopeHash!==job.payload.scopeHash || work.state!==job.payload.state || !work.hermesCardId)return
      const state=work.state==='accepted'||work.state==='released'?'done':work.state==='cancelled'?'archived':
        work.state==='in_review'?'review':work.state==='running'?'running':'blocked'
      if(!this.dependencies.execution.observePlanCard)throw new DeliveryError('hermes_plan_unavailable','Hermes project card synchronization is unavailable',503)
      await this.dependencies.execution.observePlanCard(work.projectId,work.id,work.hermesCardId,state,job.payload.version as number)
      return
    }
    if(job.kind==='plan.queue' || job.kind==='execution.queue'){
      const {planId,featureId,scopeHash,actorId,policyRevision,startDigest}=job.payload as Record<string,string>
      const work=featureOf(snapshot,featureId)
      if(work.currentScopeHash!==scopeHash || work.state!=='awaiting_approval' || projectOf(snapshot,work.projectId).policyRevision!==policyRevision)return
      if(job.kind==='plan.queue'){
        const plan=snapshot.taskPlans?.[planId]
        if(!plan || work.plan?.id!==planId || work.plan.queuedBy!==actorId || work.plan.queuedPolicyRevision!==policyRevision || work.plan.buildDigest!==startDigest)return
      }else if(!work.startAuthorization || work.startAuthorization.digest!==startDigest || work.startAuthorization.actorId!==actorId)return
      try{
        await this.approve(featureId,{actorId,scopeHash,expectedPolicyRevision:policyRevision,startDigest})
      }catch(error){
        if(error instanceof DeliveryError && error.code==='capacity_unavailable')throw new DeliveryError('execution_pending','Waiting for an available worker.')
        throw error
      }
      return
    }
    if(job.kind==='native.decision'){
      const decision=job.payload.decision as NativeDecision,message=decision.message,work=featureOf(snapshot,message.featureId),project=projectOf(snapshot,work.projectId)
      if(work.projectId!==message.projectId||project.communication.channelId!==message.channelId||!message.expiresAt||Date.parse(message.expiresAt)<=Date.parse(this.now()))throw new DeliveryError('invalid_interaction','native decision is expired or outside its configured route')
      requireCurrent(work,message.scopeHash)
      if(decision.action==='approve')await this.approve(work.id,{actorId:decision.actorId,scopeHash:message.scopeHash,interactionId:message.interactionId,expiresAt:message.expiresAt})
      else if(decision.action==='reject')await this.reject(work.id,{actorId:decision.actorId,scopeHash:message.scopeHash})
      else await this.answerClarification(work.id,message.interactionId!,{actorId:decision.actorId,scopeHash:message.scopeHash,answer:decision.answer!})
      return
    }
    if (job.kind === 'meeting.plan') {
      const input = job.payload as unknown as { eventId: string; projectId: string; transcript: string; sources: EvidenceReference[]; actorId?: string }
      const project = projectOf(snapshot, input.projectId)
      if (input.actorId) await this.authorized(project, input.actorId, 'propose')
      let scopes = snapshot.meetingPlans?.[input.eventId]
      if (!scopes) {
        const external = this.dependencies.contextProvider ? await this.dependencies.contextProvider.getContext(project) : { entries: [], omittedCount: 0, externalStatus: 'unconfigured' as const }
        if (project.board.connectionId && this.dependencies.board.getContext) {
          const actorId=input.actorId??project.approverIds[0]
          if (actorId) {
            const records=await this.dependencies.board.getContext({project,actorId})
            external.entries.push(...records.map(item=>({...item,revision:item.revision!,kind:'knowledge' as const,status:'current' as const})))
            if(records.length)external.externalStatus='available'
          }
        }
        const local = workflowProjectContext(project, snapshot); const combined = []
        for (let index = 0; index < Math.max(local.length, external.entries.length); index++) { if (local[index]) combined.push(local[index]); if (external.entries[index]) combined.push(external.entries[index]) }
        const context = boundProjectContext(project.id, combined, {}, external.omittedCount, external.externalStatus)
        scopes = await this.dependencies.planner!.plan({ project, transcript: input.transcript, sources: input.sources, context })
      }
      await this.jobTransaction(job, ({ state }) => { state.meetingPlans ??= {}; state.meetingPlans[input.eventId] ??= scopes })
      const featureIds: string[] = []
      const keys=new Map<string,string>()
      for (let index = 0; index < scopes.length; index++){const planned=scopes[index],dependencies=(planned.dependencies??[]).map(id=>id.startsWith('proposal:')?keys.get(id.slice(9))??(()=>{throw new DeliveryError('dependency_pending','planner dependency is not yet resolved')})():id),scope={...planned,dependencies};delete scope.proposalKey;const work=await this.propose({eventId:`planned:${input.eventId}:${index}`,projectId:input.projectId,scope,actorId:input.actorId},{id:job.id,token:job.leaseToken!});featureIds.push(work.id);if(planned.proposalKey)keys.set(planned.proposalKey,work.id)}
      await this.jobTransaction(job, ({ state }) => { if (state.inbox[input.eventId]) state.inbox[input.eventId].result = { status: 'planned', eventId: input.eventId, featureIds } })
      return
    }
    if (job.kind === 'communication.send') {
      const message = job.payload.message as unknown as CommunicationMessage
      if (job.payload.projectOnly === true) {
        const project = projectOf(snapshot, message.projectId)
        if (!['blocker','progress'].includes(message.kind) || project.communication.channelId !== message.channelId) throw new DeliveryError('message_scope_mismatch', 'project notice does not match its configured communication route', 403)
        await this.dependencies.communication.send(message)
        return
      }
      const feature = featureOf(snapshot, message.featureId)
      if (feature.currentScopeHash !== message.scopeHash) return
      const project = projectOf(snapshot,feature.projectId)
      if (message.kind === 'approval' && (feature.state !== 'awaiting_approval' || queuedForBuild(feature,project))) return
      // Old outbox rows may still contain one approval reminder per plan card.
      if (feature.plan && message.kind === 'approval' && message.id.startsWith('follow-up:')) return
      if (message.id.startsWith('plan-review-reminder:') && (feature.state !== 'awaiting_approval' || queuedForBuild(feature,project))) return
      if (message.kind === 'acceptance' && feature.state !== 'in_review') return
      if (message.kind === 'clarification' && !feature.clarifications.some((item) => item.id === message.interactionId && !item.answer)) return
      await this.dependencies.communication.send(message)
      return
    }
    if(job.kind==='board.iteration'){
      const project=projectOf(snapshot,job.payload.projectId as string),iteration=snapshot.lifecycle?.iterations[job.payload.iterationId as string]
      if(!iteration||!iteration.nativeSync)throw new DeliveryError('iteration_not_found','native commitment is unavailable')
      await this.authorized(project,iteration.approvedBy,'approve')
      if(!this.dependencies.board.ensureIteration)throw new DeliveryError('capability_unavailable','configure native sprint mapping')
      const native=await this.dependencies.board.ensureIteration({project,id:iteration.id,title:iteration.title,startsAt:iteration.startsAt,endsAt:iteration.endsAt,correlationId:job.id})
      await this.jobTransaction(job,tx=>{const current=tx.state.lifecycle!.iterations[iteration.id];current.nativeId=native.id;current.syncState='synchronized';for(const id of current.featureIds){const work=featureOf(tx.state,id);tx.enqueue({id:`board:iteration-member:${iteration.id}:${id}`,kind:'board.delivery',payload:{featureId:id,scopeHash:work.currentScopeHash,iterationId:iteration.id}})}});return
    }
    if(job.kind==='board.delivery'){
      const feature=featureOf(snapshot,job.payload.featureId as string),project=projectOf(snapshot,feature.projectId)
      if(feature.currentScopeHash!==job.payload.scopeHash)return
      if(!feature.boardTaskId)throw new DeliveryError('board_write_pending','wait for native task identity')
      if(!this.dependencies.board.syncDelivery)throw new DeliveryError('capability_unavailable','configure native delivery fields')
      const actorId=[...feature.approvals].reverse().find(item=>!item.invalidatedAt)?.actorId??project.approverIds[0];await this.authorized(project,actorId,'approve')
      const scope=currentScope(feature).scope,deps=(scope.dependencies??[]).map(id=>featureOf(snapshot,id));if(deps.some(item=>!item.boardTaskId))throw new DeliveryError('board_write_pending','wait for dependency native identities')
      const assignment=[...feature.assignmentIds].reverse().map(id=>snapshot.assignments[id]).find(item=>!item.invalidatedAt&&!item.completedAt),member=project.team?.find(item=>item.id===assignment?.memberId)
      const iteration=job.payload.iterationId?snapshot.lifecycle?.iterations[job.payload.iterationId as string]:Object.values(snapshot.lifecycle?.iterations??{}).find(item=>item.featureIds.includes(feature.id)&&item.nativeId&&item.state!=='closed')
      const updated=await this.dependencies.board.syncDelivery({project,taskId:feature.boardTaskId,dependencyTaskIds:deps.map(item=>item.boardTaskId!),...(member?.boardUserId?{assigneeId:member.boardUserId}:{}),...(iteration?.nativeId?{iterationId:iteration.nativeId}:{}),correlationId:job.id})
      await this.jobTransaction(job,({state})=>{const live=featureOf(state,feature.id);live.boardRevision=updated.revision;live.boardFingerprint=boardFingerprint(updated)});return
    }
    if(job.kind==='execution.comment'){
      const assignment=snapshot.assignments[job.payload.assignmentId as string],comment=snapshot.workspaceComments?.[job.payload.commentId as string]
      if(!assignment||!comment||assignment.invalidatedAt||assignment.completedAt||!assignment.externalTaskId)return
      const feature=featureOf(snapshot,assignment.featureId),project=projectOf(snapshot,assignment.projectId)
      if(feature.currentScopeHash!==comment.scopeHash||assignment.scopeHash!==comment.scopeHash||feature.results.some(result=>result.assignmentId===assignment.id))return
      await this.authorized(project,comment.actorId,'propose')
      if(this.dependencies.execution.comment)await this.dependencies.execution.comment({assignmentId:assignment.id,externalTaskId:assignment.externalTaskId,commentId:comment.id,body:comment.body,actorId:comment.actorId})
      return
    }
    if (job.kind.startsWith('board.')) {
      const feature = featureOf(snapshot, job.payload.featureId as string); const project = projectOf(snapshot, feature.projectId)
      if(project.board.provider==='pod')return
      if (job.kind === 'board.create') {
        if (feature.boardTaskId) return
        const task = await this.dependencies.board.createTask({ project, scope: currentScope(feature).scope, correlationId: job.id, scopeHash: feature.currentScopeHash })
        if (task.projectId !== project.id) throw new DeliveryError('task_project_mismatch', 'created task has the wrong project', 502)
        await this.jobTransaction(job, ({ state }) => { const live = featureOf(state, feature.id); live.boardTaskId = task.id; live.boardRevision = task.revision; live.boardFingerprint = boardFingerprint(task) })
        return
      }
      if (!feature.boardTaskId) throw new DeliveryError('board_write_pending', 'canonical task creation is still pending')
      if (job.kind === 'board.comment') {
        const before = await this.dependencies.board.getTask({ project, taskId: feature.boardTaskId })
        await this.dependencies.board.addComment({ project, taskId: feature.boardTaskId, body: job.payload.body as string, correlationId: job.id })
        const after = await this.dependencies.board.getTask({ project, taskId: feature.boardTaskId })
        if (before && after && boardFingerprint(before) === boardFingerprint(after) && (!feature.boardFingerprint || feature.boardFingerprint === boardFingerprint(before))) await this.jobTransaction(job, ({ state }) => { const live = featureOf(state, feature.id); if (!live.boardFingerprint || live.boardFingerprint === boardFingerprint(before)) { live.boardRevision = after.revision; live.boardFingerprint = boardFingerprint(after) } })
        return
      }
      if (job.payload.scopeHash !== feature.currentScopeHash || job.payload.state !== feature.state) return
      const result = await this.dependencies.board.updateTask({ project, taskId: feature.boardTaskId, state: feature.state, expectedRevision: feature.boardRevision, correlationId: job.id })
      if (result) await this.jobTransaction(job, ({ state }) => { const live = featureOf(state, feature.id); live.boardRevision = result.revision; live.boardFingerprint = boardFingerprint(result) })
      return
    }
    const assignment = snapshot.assignments[job.payload.assignmentId as string]
    if (!assignment) throw new DeliveryError('assignment_not_found', 'assignment does not exist', 404)
    const feature = featureOf(snapshot, assignment.featureId)
    if (job.kind === 'execution.submit') {
      if (assignment.invalidatedAt || feature.currentScopeHash !== assignment.scopeHash || !(assignment.phase==='review'?['in_review']:['ready','running','blocked']).includes(feature.state)) return
      const project = projectOf(snapshot, assignment.projectId)
      const approval = [...feature.approvals].reverse().find((item) => item.scopeHash === assignment.scopeHash && !item.invalidatedAt && item.policyRevision === project.policyRevision)
      if (!approval) throw new DeliveryError('approval_required', 'execution requires a current approval')
      if (gateRequirements(snapshot.lifecycle ?? emptyLifecycle(),project,feature).length) throw new DeliveryError('approval_gates_missing', 'execution approval gates are no longer current')
      await this.authorized(project, approval.actorId, 'approve')
      if(assignment.phase==='review'){const review=teamPolicy(project).review;if(!review)throw new DeliveryError('review_policy_required','autonomous review policy was revoked');await this.authorized(project,review.delegatedBy,'review')}
      await this.assertBoardCurrent(feature, project, { id: job.id, token: job.leaseToken! })
      if (currentScope(feature).scope.dependencies?.some((id) => !['accepted', 'released'].includes(snapshot.features[id]?.state))) throw new DeliveryError('dependency_pending', 'required work has not been accepted')
      let remote = await this.dependencies.execution.find(assignment.id)
      if (!remote) remote = await this.dependencies.execution.submit(assignment)
      if(assignment.projectCardId && assignment.isolation!=='container' && remote.externalTaskId!==assignment.projectCardId)throw new DeliveryError('plan_mapping_conflict','Hermes returned a different project card for this deliverable.',502)
      if (remote.assignmentId !== assignment.id) throw new DeliveryError('assignment_mismatch', 'execution returned a different assignment', 502)
      if (job.payload.resumeRequested && remote.state === 'paused') {
        const resumed = await this.dependencies.execution.control({ assignmentId: assignment.id, externalTaskId: remote.externalTaskId, action: 'resume', reason: 'explicitly resumed by the project owner' })
        if (resumed.state !== 'running') throw new DeliveryError('control_pending', 'execution has not confirmed resume')
      }
      await this.jobTransaction(job, (tx) => {
        const live = tx.state.assignments[assignment.id]; live.externalTaskId = remote!.externalTaskId
        const liveFeature = featureOf(tx.state, assignment.featureId)
        if (live.invalidatedAt || liveFeature.currentScopeHash !== live.scopeHash) tx.enqueue({ id: `execution-stop:${assignment.id}:late-submit`, kind: 'execution.control', payload: { assignmentId: assignment.id, action: 'cancel', reason: 'scope changed during dispatch', superseded: true } })
        else if (liveFeature.state === 'ready') { liveFeature.state = 'running'; liveFeature.updatedAt = this.now(); this.enqueueBoardState(tx, liveFeature, `running:${assignment.generation}`) }
        else if (['pause_requested', 'cancel_requested', 'paused', 'cancelled'].includes(liveFeature.state)) tx.enqueue({ id: `execution-stop:${assignment.id}:late-control`, kind: 'execution.control', payload: { assignmentId: assignment.id, action: ['pause_requested', 'paused'].includes(liveFeature.state) ? 'pause' : 'cancel', reason: 'control requested during dispatch' } })
      })
      return
    }
    const remoteId = assignment.externalTaskId ?? (await this.dependencies.execution.find(assignment.id))?.externalTaskId
    if (!remoteId) {
      if (job.kind === 'execution.control' && (assignment.invalidatedAt || ['cancel_requested', 'pause_requested'].includes(feature.state))) {
        const submissions = (await this.store.jobs()).filter((item) => item.kind === 'execution.submit' && item.payload.assignmentId === assignment.id)
        if (submissions.some((item) => item.status === 'processing' || (item.attempts > 0 && item.status !== 'completed'))) throw new DeliveryError('execution_pending', 'an in-flight or ambiguous submission must settle before stop can be confirmed')
        await this.jobTransaction(job, (tx) => { const live = featureOf(tx.state, feature.id); if (live.currentScopeHash === assignment.scopeHash && !tx.state.assignments[assignment.id].invalidatedAt) live.state = job.payload.action === 'pause' ? 'paused' : 'cancelled';if(job.payload.action==='cancel'){tx.state.assignments[assignment.id].confirmedStoppedAt=this.now();this.lifecycle.settleReservation(tx,assignment.id)} })
        return
      }
      if (job.kind === 'execution.control' && job.payload.action === 'resume' && feature.state === 'ready') {
        await this.jobTransaction(job, (tx) => { tx.enqueue({ id: `execution-submit:${assignment.id}:resume:${job.id}`, kind: 'execution.submit', payload: { assignmentId: assignment.id, resumeRequested: true } }) })
        return
      }
      throw new DeliveryError('execution_pending', 'remote execution task is not available')
    }
    if (job.kind === 'execution.answer') {
      if (assignment.invalidatedAt || feature.currentScopeHash !== assignment.scopeHash) return
      await this.dependencies.execution.answer({ assignmentId: assignment.id, externalTaskId: remoteId, clarificationId: job.payload.clarificationId as string, answer: job.payload.answer as string, actorId: job.payload.actorId as string })
      await this.jobTransaction(job, tx => {
        const question = featureOf(tx.state, feature.id).clarifications.find(item => item.id === job.payload.clarificationId && item.assignmentId === assignment.id)
        if (question) question.deliveredAt ??= this.now()
      })
      return
    }
    if (job.kind === 'execution.changes') {
      if (assignment.invalidatedAt || feature.currentScopeHash !== assignment.scopeHash) return
      if (!this.dependencies.execution.requestChanges) throw new DeliveryError('review_changes_unavailable', 'execution adapter cannot resume a review correction')
      await this.dependencies.execution.requestChanges({ assignmentId: assignment.id, externalTaskId: remoteId, reviewId: job.payload.reviewId as string, feedback: job.payload.feedback as string, actorId: job.payload.actorId as string })
      await this.jobTransaction(job, (tx) => { const live = featureOf(tx.state, feature.id); if (live.currentScopeHash === assignment.scopeHash && live.state === 'blocked') { live.state = 'running'; this.enqueueBoardState(tx, live, `review-correction:${job.payload.reviewId}`) } })
      return
    }
    if (job.kind === 'execution.control') {
      const result = await this.dependencies.execution.control({ assignmentId: assignment.id, externalTaskId: remoteId, action: job.payload.action as 'pause' | 'resume' | 'cancel', reason: job.payload.reason as string })
      if (result.state === 'unknown' || result.state === 'pending') throw new DeliveryError('control_pending', 'execution has not confirmed the requested control')
      const finalStatus=result.state==='cancelled'&&assignment.maxCostMicros!==undefined?await this.dependencies.execution.status({assignmentId:assignment.id,externalTaskId:remoteId}):undefined
      if(result.state==='cancelled'&&assignment.maxCostMicros!==undefined&&!finalStatus?.usage)throw new DeliveryError('usage_evidence_required','stopped budgeted execution needs its final meter before releasing spend authority')
      await this.jobTransaction(job, (tx) => {
        const live = featureOf(tx.state, feature.id)
        if(finalStatus?.usage)this.lifecycle.recordUsage(tx,projectOf(tx.state,feature.projectId),live,tx.state.assignments[assignment.id],{id:`usage:${assignment.id}`,projectId:assignment.projectId,featureId:assignment.featureId,assignmentId:assignment.id,...finalStatus.usage,occurredAt:this.now()})
        if(result.state==='cancelled'){tx.state.assignments[assignment.id].confirmedStoppedAt=this.now();this.lifecycle.settleReservation(tx,assignment.id)}
        if (live.currentScopeHash === assignment.scopeHash && !assignment.invalidatedAt) {
          live.state = result.state === 'paused' ? 'paused' : result.state === 'cancelled' ? 'cancelled' : 'running'; live.updatedAt = this.now()
          this.enqueueBoardState(tx, live, `control-confirmed:${job.id}`)
        }
      })
    }
  }
  async reconcile(): Promise<number> {
    const snapshot = await this.store.read(); let count = 0
    for (const assignment of Object.values(snapshot.assignments)) {
      const feature = snapshot.features[assignment.featureId]
      if(!assignment.invalidatedAt&&!assignment.completedAt&&assignment.externalTaskId&&feature.currentScopeHash===assignment.scopeHash){
        const project=projectOf(snapshot,assignment.projectId),approval=[...feature.approvals].reverse().find(item=>!item.invalidatedAt&&item.scopeHash===assignment.scopeHash&&item.policyRevision===project.policyRevision)
        const actors=new Map<string,DeliveryAction>();if(approval)actors.set(approval.actorId,'approve')
        for(const gate of Object.values(snapshot.lifecycle?.gateApprovals??{}).filter(item=>item.featureId===feature.id&&!item.invalidatedAt&&item.scopeHash===assignment.scopeHash))actors.set(gate.actorId,'approve')
        if(assignment.phase==='review'&&teamPolicy(project).review)actors.set(teamPolicy(project).review!.delegatedBy,'review')
        let authorized=!!approval&&(assignment.phase!=='review'||!!teamPolicy(project).review)
        for(const [actorId,action]of actors)try{await this.authorized(project,actorId,action)}catch{authorized=false}
        if(!authorized){await this.store.transaction(tx=>{const live=tx.state.features[feature.id];if(live.currentScopeHash===assignment.scopeHash)invalidateWork(tx,live,'execution_authority_revoked',this.now())});continue}
      }
      if (assignment.phase==='review'||assignment.invalidatedAt || !assignment.externalTaskId || feature.currentScopeHash !== assignment.scopeHash || !['ready', 'running', 'blocked', 'pause_requested', 'cancel_requested'].includes(feature.state)) continue
      try {
        const status = await this.dependencies.execution.status({ assignmentId: assignment.id, externalTaskId: assignment.externalTaskId })
        if (status.assignmentId !== assignment.id) throw new DeliveryError('assignment_mismatch', 'execution status belongs to another assignment')
        await this.store.transaction(tx=>{const run=tx.state.assignments[assignment.id];if(status.hermesTaskId)run.hermesTaskId=status.hermesTaskId;run.observedState=status.state;run.observedAt=this.now()})
        if(status.usage)await this.store.transaction(tx=>this.lifecycle.recordUsage(tx,projectOf(tx.state,feature.projectId),featureOf(tx.state,feature.id),tx.state.assignments[assignment.id],{id:`usage:${assignment.id}`,projectId:feature.projectId,featureId:feature.id,assignmentId:assignment.id,...status.usage!,occurredAt:this.now()}))
        const expired = status.error === 'execution_runtime_expired' || status.error === 'execution_runtime_expired; termination remains unconfirmed'
        if (expired || status.state === 'running' && feature.state === 'blocked') {
          await this.store.transaction(tx => {
            const live = featureOf(tx.state, feature.id)
            const run = tx.state.assignments[assignment.id]
            if (run.invalidatedAt || run.completedAt || run.scopeHash !== live.currentScopeHash || !['ready','running','blocked'].includes(live.state)) return
            if (expired) {
              const reason = status.state === 'cancelled'
                ? 'The approved execution time expired. Hermes confirmed that this run stopped.'
                : 'The approved execution time expired. Waiting for Hermes to confirm the stop.'
              if (live.state === 'blocked' && live.lastError === reason) return
              live.state = 'blocked'
              live.lastError = reason
              this.enqueueBoardState(tx, live, 'runtime-expired:' + run.id + ':' + status.state)
            } else {
              const questions = live.clarifications.filter(item => item.assignmentId === run.id)
              if (live.state !== 'blocked' || live.lastError || !questions.length || !questions.every(item => item.deliveredAt)) return
              live.state = 'running'
              this.enqueueBoardState(tx, live, 'resumed:' + questions.at(-1)!.id)
            }
            live.updatedAt = this.now()
          })
          if (expired && !['pause_requested','cancel_requested'].includes(feature.state)) { count++; continue }
        }
        if(status.notes?.length)await this.store.transaction(tx=>{const live=featureOf(tx.state,feature.id),run=tx.state.assignments[assignment.id];if(live.currentScopeHash!==run.scopeHash||run.invalidatedAt)return;for(const note of status.notes!.slice(0,100)){if(typeof note.id!=='string'||note.id.length>200||typeof note.body!=='string'||!note.body.trim()||note.body.length>4000)continue;const id=`agent-note:${digest([run.id,note.id,note.body])}`;(tx.state.workspaceComments??={})[id]??={id,projectId:run.projectId,featureId:run.featureId,scopeHash:run.scopeHash,actorId:`agent:${run.profile}`,body:note.body,createdAt:this.now()}}})
        for (const question of status.questions ?? []) await this.clarification(feature.id, { eventId: `remote-question:${assignment.id}:${question.id}`, assignmentId: assignment.id, question: question.question })
        if (status.result && ['in_review', 'completed'].includes(status.state)) await this.recordResult(feature.id, { eventId: `remote-result:${assignment.id}:${digest(status.result)}`, result: status.result })
        if (status.state === 'failed') await this.store.transaction((tx) => { const live = featureOf(tx.state, feature.id); if (live.currentScopeHash === assignment.scopeHash) { const changed=live.state!=='blocked';live.state = 'blocked';if(changed)this.enqueueBoardState(tx,live,'execution-failed:'+assignment.id); live.lastError = status.error ?? 'execution failed'; this.enqueueMessage(tx, projectOf(tx.state, feature.projectId), live, `failure:${assignment.id}`, 'blocker', 'Sarah execution failed; inspect the task evidence and retry budget.') } })
        if ((feature.state === 'pause_requested' && status.state === 'paused') || (feature.state === 'cancel_requested' && status.state === 'cancelled')) await this.store.transaction((tx) => { const live = featureOf(tx.state, feature.id); if (live.currentScopeHash === assignment.scopeHash) { live.state = status.state === 'paused' ? 'paused' : 'cancelled'; this.enqueueBoardState(tx, live, `reconciled-control:${assignment.id}`) } })
        count++
      } catch (error) {
        const message = error instanceof DeliveryError ? `${error.code}: ${error.message}` : 'execution status is unavailable'
        await this.store.transaction(({ state }) => { const live = state.features[feature.id]; if (live.currentScopeHash === assignment.scopeHash) live.lastError = message })
      }
    }
    return count
  }
  private async scheduleBoardDelivery():Promise<void>{await this.store.transaction(tx=>{for(const feature of Object.values(tx.state.features)){const project=projectOf(tx.state,feature.projectId);if(!project.board.syncDelivery||!feature.boardTaskId)continue;const assignment=[...feature.assignmentIds].reverse().map(id=>tx.state.assignments[id]).find(item=>!item.invalidatedAt&&!item.completedAt);const iteration=Object.values(tx.state.lifecycle?.iterations??{}).find(item=>item.featureIds.includes(feature.id)&&item.nativeId&&item.state!=='closed');const identity=digest([feature.currentScopeHash,assignment?.id,iteration?.nativeId]);tx.enqueue({id:`board:delivery:${feature.id}:${identity}`,kind:'board.delivery',payload:{featureId:feature.id,scopeHash:feature.currentScopeHash}})}})}
  private async reconcileBoards(): Promise<void> {
    const [snapshot, jobs] = await Promise.all([this.store.read(), this.store.jobs()])
    for (const feature of Object.values(snapshot.features)) {
      if (snapshot.projects[feature.projectId]?.board.provider==='pod'||!feature.boardTaskId || feature.boardConflictFingerprint) continue
      // Settle our own ambiguous writes before attributing a changed revision to a human.
      if (jobs.some((job) => job.kind.startsWith('board.') && job.payload.featureId === feature.id && ['pending', 'processing'].includes(job.status))) continue
      try {
        const project = projectOf(snapshot, feature.projectId)
        const task = await this.dependencies.board.getTask({ project, taskId: feature.boardTaskId })
        if (!task || task.projectId !== project.id) throw new DeliveryError('task_unavailable', 'canonical board task is unavailable')
        const observed = boardFingerprint(task)
        await this.store.transaction((tx) => {
          const live = featureOf(tx.state, feature.id)
          if (live.boardFingerprint && live.boardFingerprint !== observed && !live.boardConflictFingerprint) {
            this.invalidateBoardChange(tx, live, task)
          } else if (!live.boardConflictFingerprint) { live.boardFingerprint = observed; live.boardRevision = task.revision }
        })
      } catch (error) {
        const message = error instanceof DeliveryError ? `${error.code}: ${error.message}` : 'canonical board task could not be reconciled'
        await this.store.transaction(({ state }) => { featureOf(state, feature.id).lastError = message })
      }
    }
  }
  private async followUp(): Promise<void> {
    const interval = this.dependencies.followUpIntervalMs ?? 14_400_000
    const now = this.now()
    await this.store.transaction((tx) => {
      const remindedPlans = new Set<string>()
      for (const feature of Object.values(tx.state.features)) {
        if (!['awaiting_approval', 'ready', 'blocked', 'in_review', 'pause_requested', 'cancel_requested'].includes(feature.state) || Date.parse(now) - Date.parse(feature.lastFollowUpAt ?? feature.updatedAt) < interval) continue
        const project = projectOf(tx.state, feature.projectId); const bucket = Math.floor(Date.parse(now) / interval)
        if (feature.state === 'awaiting_approval') {
          if (queuedForBuild(feature,project)) continue
          const plan = feature.plan && tx.state.taskPlans?.[feature.plan.id]
          if (plan) {
            if (!remindedPlans.has(plan.id)) {
              remindedPlans.add(plan.id)
              const hint = project.communication.provider === 'telegram' ? ' You can also send /status here.' : ''
              this.enqueueMessage(tx,project,feature,`plan-review-reminder:${plan.id}:${plan.revision}:${bucket}`,'progress',
                `Open the project board to review “${plan.title}” and start its tasks with one approval.${hint}`)
            }
            feature.lastFollowUpAt = now
            continue
          }
        }
        if (feature.state === 'ready' && !feature.lastError && (feature.plan || feature.startAuthorization)) continue
        const kind: CommunicationMessage['kind'] = feature.state === 'awaiting_approval' ? 'approval' : feature.state === 'in_review' ? 'acceptance' : 'blocker'
        this.enqueueMessage(tx, project, feature, `follow-up:${feature.id}:${feature.currentScopeHash}:${bucket}`, kind, `${currentScope(feature).scope.title} is ${feature.state.replaceAll('_', ' ')}. ${feature.lastError ?? 'Review the linked task for the next decision.'}`, kind === 'approval' ? `approval:${feature.id}:${feature.currentScopeHash}` : undefined, kind === 'approval' ? new Date(Date.parse(now) + (this.dependencies.interactionLifetimeMs ?? 86_400_000)).toISOString() : undefined)
        feature.lastFollowUpAt = now
      }
    })
  }
}
