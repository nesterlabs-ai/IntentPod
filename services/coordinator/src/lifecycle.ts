import {proposedAccess as proposedTaskAccess} from './start-review.js'
import { ProjectKnowledge } from './knowledge.js'
import type {MemoryCompiler} from './memory-compiler.js'
import {
  APPROVAL_GATES, DeliveryError, affectedWork, artifactDigest, canonicalJson, emptyLifecycle, emptyMemory, gateRequirements,
  expireMemory, memoryHash, metricsFor, readMemory, requiredText, sectionClaims, sourceKey, teamPolicy, updateMemory, validateEvidenceReference,
  validateProject, type AccessGrant, type ApprovalGate, type Assignment, type AttentionRecord, type BoardAdapter, type ClaimDraft,
  type DefectRecord, type DeliveryAction, type EvidenceReference, type FeatureRecord, type FeatureScope, type FeedbackRecord,
  type CostRecord, type OutcomeObservation, type Improvement, type ProjectBinding, type SourceDocument, type UsageRecord
} from '@nester/delivery'
import type { WorkflowState, WorkflowStore, WorkflowTransaction } from '@nester/workflow-store'

export interface GateDecision {
  actorId:string
  scopeHash:string
  gate:ApprovalGate
  artifactHash:string
  access?:AccessGrant
}
interface Dependencies {
  compiler?:MemoryCompiler;
  store: WorkflowStore; board: BoardAdapter; now: () => string
  propose(input: { eventId: string; projectId: string; scope: FeatureScope; actorId?: string }): Promise<FeatureRecord>
  answer(featureId: string, clarificationId: string, input: { actorId: string; scopeHash: string; answer: string; evidence?: EvidenceReference[] }, automatic?: boolean): Promise<FeatureRecord>
}
function lifecycle(state: WorkflowState) { return state.lifecycle ??= emptyLifecycle() }
function feature(state: WorkflowState, id: string): FeatureRecord { const value = Object.hasOwn(state.features,id) ? state.features[id] : undefined; if (!value) throw new DeliveryError('feature_not_found','feature does not exist',404); return value }
function project(state: WorkflowState, id: string): ProjectBinding { const value = Object.hasOwn(state.projects,id) ? state.projects[id] : undefined; if (!value) throw new DeliveryError('project_not_found','project is not configured',404); return value }
function finiteInteger(value: number, name: string, max = Number.MAX_SAFE_INTEGER): number { if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new DeliveryError('invalid_input',`${name} must be a bounded nonnegative integer`,400); return value }
function sameRecord<T>(records: Record<string,T>, id: string, value: T): T { if(['__proto__','constructor','prototype'].includes(id))throw new DeliveryError('invalid_identity','reserved record identity',400);if (Object.hasOwn(records,id) && canonicalJson(records[id]) !== canonicalJson(value)) throw new DeliveryError('idempotency_conflict','event identity was reused with different content');if(!Object.hasOwn(records,id))Object.defineProperty(records,id,{value,enumerable:true,writable:true,configurable:true});return records[id] }
function message(tx: WorkflowTransaction, binding: ProjectBinding, work: FeatureRecord, id: string, text: string): void {
  tx.enqueue({ id, kind: 'board.comment', payload: { featureId: work.id, scopeHash: work.currentScopeHash, body: text } })
}
export function invalidateWork(tx: WorkflowTransaction, work: FeatureRecord, reason: string, now: string): void {
  if (work.state === 'cancelled' || work.state === 'cancel_requested') return
  delete work.startAuthorization
  if(work.plan){delete work.plan.queuedBy;delete work.plan.queuedPolicyRevision;delete work.plan.buildDigest;delete work.plan.dispatchDigest}
  for (const record of [...work.approvals,...work.acceptances,...work.releases]) record.invalidatedAt ??= now
  for (const approval of Object.values(lifecycle(tx.state).gateApprovals)) if (approval.featureId === work.id) approval.invalidatedAt ??= now
  for (const id of work.assignmentIds) {
    const assignment = tx.state.assignments[id]
    if (!assignment || assignment.invalidatedAt) continue
    assignment.invalidatedAt = now
    tx.enqueue({ id:`execution-stop:${id}:impact:${memoryHash([reason,now]).slice(0,20)}`,kind:'execution.control',payload:{assignmentId:id,action:'cancel',reason,superseded:true} })
  }
  work.state='blocked';work.lastError=reason;work.updatedAt=now
  tx.enqueue({id:`board:impact-blocked:${work.id}:${memoryHash([reason,now]).slice(0,20)}`,kind:'board.update',payload:{featureId:work.id,scopeHash:work.currentScopeHash,state:work.state}})
}

export class ProjectLifecycle {
  readonly knowledge: ProjectKnowledge
  constructor(private readonly dependencies: Dependencies) {
    const stamp = (binding: ProjectBinding) => memoryHash([binding.policyRevision, binding.approverIds, binding.releaseApproverIds, binding.memberIds, teamPolicy(binding), binding.board])
    this.knowledge = new ProjectKnowledge({ store: dependencies.store, compiler: dependencies.compiler, now: dependencies.now,
      handles: (state, id) => Object.hasOwn(state.projects, id),
      authorize: async (id, actor, action) => { const binding = await this.require(id, actor, action); return { revision: stamp(binding), canResolve: binding.approverIds.includes(actor), canPublishCustomer: binding.releaseApproverIds.includes(actor), customer: teamPolicy(binding).customerActorIds.includes(actor) } },
      stamp: (state, id) => stamp(project(state, id)),
      changed: (tx, source, changedIds, actorId, reason) => {
        const binding = project(tx.state, source.projectId), life = lifecycle(tx.state), affected = affectedWork(Object.values(tx.state.features), binding.id, changedIds)
        const id = `source-change:${sourceKey(source)}:${memoryHash(reason).slice(0, 12)}`
        if (affected.featureIds.length && !life.impacts[id]) {
          life.impacts[id] = { id, projectId: binding.id, changedIds, ...affected, actorId, reason, createdAt: dependencies.now(), reconciled: {} }
          for (const featureId of affected.featureIds) { const work = feature(tx.state, featureId); invalidateWork(tx, work, `change_impact:${id}`, dependencies.now()); (work.impactIds ??= []).push(id); message(tx, binding, work, `${id}:${featureId}`, `${reason} Dependent work needs reconciliation and fresh approvals.`) }
        }
      }
    })
  }
  async answer(projectId:string,actorId:string,question:string){
    requiredText(question,'question',4000)
    const view=await this.view(projectId,actorId),terms=[...new Set((question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)??[]).filter(word=>!['nesterai','what','when','where','which','should','please','does','have','with','this','that','could','tell','about'].includes(word)))]
    const candidates=view.memory.flatMap(({subject,claims})=>claims.filter(claim=>claim.status==='current').map(claim=>({subject,claim,score:terms.filter(term=>`${subject.title} ${claim.statement}`.toLowerCase().includes(term)).length}))).filter(item=>item.score>=Math.min(2,terms.length)&&item.score>0).sort((a,b)=>b.score-a.score||a.claim.id.localeCompare(b.claim.id))
    if(this.dependencies.compiler){try{const ids=await this.dependencies.compiler.select(question,view.memory);{const selected=view.memory.flatMap(({subject,claims})=>claims.filter(claim=>ids.includes(claim.id)).map(claim=>({subject,claim,score:1})));candidates.splice(0,candidates.length,...selected)}}catch{ /* Exact lexical selection remains the deterministic floor. */ }}
    if(!candidates.length)return {status:'unsupported' as const,answer:'I do not have current authorized evidence to answer that question.',citations:[]}
    const liveView=await this.view(projectId,actorId),liveIds=new Set(liveView.memory.flatMap(item=>item.claims.filter(claim=>claim.status==='current').map(claim=>claim.id)))
    const chosen=candidates.filter(item=>liveIds.has(item.claim.id)&&item.claim.status==='current').slice(0,3)
    if(!chosen.length)return {status:'unsupported' as const,answer:'I do not have current authorized evidence to answer that question.',citations:[]}
    // Extractive answers preserve source polarity; proposals and disputed claims
    // stay outside the factual answer path.
    return {status:'answered' as const,answer:chosen.map(({subject,claim},index)=>`${subject.title}: ${claim.statement} [${index+1}]`).join('\n'),citations:chosen.map(({claim})=>({id:claim.id,source:claim.span.sourceId,revision:claim.span.revision,sourceKey:claim.sourceKey,start:claim.span.start,end:claim.span.end,quote:claim.statement}))}
  }
  private async require(projectId: string, actorId: string, action: DeliveryAction): Promise<ProjectBinding> {
    requiredText(actorId,'actorId',300)
    const binding=project(await this.dependencies.store.read(),projectId)
    const roles=action==='approve'||action==='control'?binding.approverIds:action==='review'?binding.reviewerIds:action==='release'?binding.releaseApproverIds:undefined
    if(roles&&!roles.length)throw new DeliveryError('project_role_unassigned','Assign the required role in Projects → Team and approval settings before this action.',409)
    if (roles && !roles.includes(actorId) || action!=='read' && teamPolicy(binding).customerActorIds.includes(actorId) || !await this.dependencies.board.checkAccess({project:binding,actorId,action})) throw new DeliveryError('not_authorized','current project membership and action authority are required',403)
    return binding
  }
  /** Current membership and action authority for a project, checked on every call. */
  async authorize(projectId: string, actorId: string, action: DeliveryAction): Promise<ProjectBinding> { return this.require(projectId, actorId, action) }
  async view(projectId:string,actorId:string,at?:string) {
    const compiled = await this.knowledge.view(projectId,actorId)
    const binding=await this.require(projectId,actorId,'read'),state=await this.dependencies.store.read(),customer=teamPolicy(binding).customerActorIds.includes(actorId)
    const features=Object.values(state.features).filter(work=>work.projectId===projectId)
    return { projectId, customer, sources:compiled.sources, wiki:compiled.wiki,knowledgeJobs:compiled.knowledgeJobs, memory:readMemory(state.memory??emptyMemory(),{projectId,at,now:this.dependencies.now(),customer,includeHistory:!!at}),...(!customer?{roles:{approve:binding.approverIds.includes(actorId),review:binding.reviewerIds.includes(actorId),release:binding.releaseApproverIds.includes(actorId)},metricComparison:state.lifecycle?.baselines[projectId]?{baseline:state.lifecycle.baselines[projectId],delta:Object.fromEntries(Object.entries(metricsFor(state.lifecycle,projectId,features,this.dependencies.now())).map(([key,value])=>[key,value!==null&&state.lifecycle!.baselines[projectId].metrics[key]!=null?value-state.lifecycle!.baselines[projectId].metrics[key]!:null]))}:null,billing:Object.values(state.lifecycle?.billing??{}).filter(item=>item.projectId===projectId),automationRuns:Object.values(state.lifecycle?.automationRuns??{}).filter(item=>item.projectId===projectId),companyPractices:Object.values(state.lifecycle?.companyPractices??{}).filter(item=>item.state==='active'),outcomeObservations:Object.values(state.lifecycle?.outcomeObservations??{}).filter(item=>item.projectId===projectId),team:binding.team??[],policy:teamPolicy(binding),metrics:metricsFor(state.lifecycle??emptyLifecycle(),projectId,features,this.dependencies.now()),iterations:Object.values(state.lifecycle?.iterations??{}).filter(item=>item.projectId===projectId),impacts:Object.values(state.lifecycle?.impacts??{}).filter(item=>item.projectId===projectId),reviewRuns:Object.values(state.lifecycle?.reviewRuns??{}).filter(item=>item.projectId===projectId),improvements:Object.values(state.lifecycle?.improvements??{}).filter(item=>item.projectId===projectId)}:{}),features:customer?features.filter(work=>work.state==='accepted'||work.state==='released').map(work=>({id:work.id,projectId,state:work.state,title:work.scopes.find(scope=>scope.hash===work.currentScopeHash)!.scope.title,acceptedAt:work.acceptances.find(record=>!record.invalidatedAt)?.acceptedAt,releasedAt:work.releases.find(record=>!record.invalidatedAt)?.releasedAt})):features }
  }
  async ingest(input:{eventId:string;actorId:string;source:SourceDocument;claims?:ClaimDraft[]},deferModel=false) { return this.knowledge.ingest(input,deferModel) }
  async classifyRetained(sourceKeyInput:string,actorId:string) { return this.knowledge.compileRetained(sourceKeyInput,actorId) }
  async approveGate(featureId:string,input:GateDecision) {
    const before=feature(await this.dependencies.store.read(),featureId),binding=await this.require(before.projectId,input.actorId,'approve')
    return this.dependencies.store.transaction(tx=>this.recordGate(tx,binding,featureId,input))
  }
  recordGate(tx:WorkflowTransaction,binding:ProjectBinding,featureId:string,input:GateDecision){
      if(project(tx.state,binding.id).policyRevision!==binding.policyRevision || feature(tx.state,featureId).projectId!==binding.id)
        throw new DeliveryError('policy_changed','Review the current project and its permissions.')
      if(!APPROVAL_GATES.includes(input.gate))throw new DeliveryError('invalid_gate','select a supported approval gate',400)
      const work=feature(tx.state,featureId),state=lifecycle(tx.state),scope=work.scopes.find(item=>item.hash===work.currentScopeHash)!.scope
      if(work.currentScopeHash!==input.scopeHash)throw new DeliveryError('stale_scope','approval belongs to an obsolete scope')
      if(!['awaiting_approval','blocked'].includes(work.state))throw new DeliveryError('invalid_transition','gates may only approve work awaiting authorization')
      const impacted=Object.values(state.impacts).some(item=>item.featureIds.includes(featureId)&&!item.reconciled[featureId])
      if(impacted)throw new DeliveryError('impact_reconciliation_required','review the affected work before granting new authority')
      const index=APPROVAL_GATES.indexOf(input.gate)
      if(APPROVAL_GATES.slice(0,index).some(gate=>gateRequirements({...state,gateApprovals:state.gateApprovals}, {...binding,teamPolicy:{...teamPolicy(binding),approvalMode:'four_gates'}},work).includes(gate)))throw new DeliveryError('prior_gate_required','approve the design, plan and access in order')
      if(['design','plan'].includes(input.gate)){
        const artifacts=scope.artifacts?.filter(item=>item.kind===input.gate)??[]
        if(!artifacts.length)throw new DeliveryError('artifact_required',`a versioned ${input.gate} proposal is required`)
        if(artifacts.some(item=>item.authorId===input.actorId))throw new DeliveryError('independent_approval_required','artifact authors cannot independently approve their own proposal',403)
      }
      let grant=state.access[`${featureId}:${work.currentScopeHash}`]
      if(input.gate==='access'){
        if(!input.access||!Array.isArray(input.access.repositories)||input.access.repositories.length!==1||input.access.repositories[0]!==binding.repository.url||!Array.isArray(input.access.systems)||input.access.systems.length>100||input.access.systems.some(item=>typeof item!=='string'||!item.trim())||!Array.isArray(input.access.actions)||!input.access.actions.length||input.access.actions.some(item=>!['read','write','test','commit'].includes(item)))throw new DeliveryError('invalid_access_grant','grant the configured repository and explicit bounded systems/actions',400)
        finiteInteger(input.access.maxCostMicros,'access.maxCostMicros')
        if(input.access.maxCostMicros>teamPolicy(binding).assignmentReserveMicros)throw new DeliveryError('budget_exceeded','access exceeds the configured assignment spend authority')
        grant=structuredClone(input.access)
      }
      const hash=artifactDigest(work,input.gate,grant)
      if(hash!==input.artifactHash)throw new DeliveryError('artifact_changed','review the exact artifact digest before approving')
      const history=Object.values(state.gateApprovals).filter(item=>item.featureId===featureId&&item.scopeHash===work.currentScopeHash&&item.gate===input.gate)
      const old=history.find(item=>!item.invalidatedAt)
      if(old){if(old.actorId!==input.actorId||old.artifactHash!==hash)throw new DeliveryError('approval_conflict','gate already has another approval');return old}
      const id=`gate:${featureId}:${work.currentScopeHash}:${input.gate}:${history.length+1}`
      if(grant&&input.gate==='access')state.access[`${featureId}:${work.currentScopeHash}`]=grant
      const approval={id,featureId,scopeHash:work.currentScopeHash,gate:input.gate,artifactHash:hash,actorId:input.actorId,policyRevision:binding.policyRevision,approvedAt:this.dependencies.now()}
      state.gateApprovals[id]=approval
      message(tx,binding,work,`board:${id}:${approval.approvedAt}`,`${input.gate} approved by ${input.actorId}; scope ${work.currentScopeHash}; artifact ${hash}.`)
      return approval
  }
  async gates(featureId:string,actorId:string) {
    const work=feature(await this.dependencies.store.read(),featureId),binding=await this.require(work.projectId,actorId,'read'),state=await this.dependencies.store.read(),life=lifecycle(state)
    if(teamPolicy(binding).customerActorIds.includes(actorId))throw new DeliveryError('not_authorized','internal approval records are unavailable to customer audiences',403)
    const proposedAccess=proposedTaskAccess(life,binding,work)
    return { scopeHash:work.currentScopeHash,proposedAccess,missing:gateRequirements(life,binding,work),gates:APPROVAL_GATES.map(gate=>({gate,artifactHash:artifactDigest(work,gate,proposedAccess),approval:Object.values(life.gateApprovals).find(item=>item.featureId===featureId&&item.scopeHash===work.currentScopeHash&&item.gate===gate&&!item.invalidatedAt)})) }
  }
  prepareAssignment(tx:WorkflowTransaction,binding:ProjectBinding,work:FeatureRecord,assignment:Assignment):void {
    const life=lifecycle(tx.state),missing=gateRequirements(life,binding,work),policy=teamPolicy(binding)
    if(binding.execution.isolation)assignment.isolation=binding.execution.isolation
    if(Object.values(life.billing??{}).some(item=>item.projectId===binding.id&&item.state==='needs_review'))throw new DeliveryError('billing_review_required','reconcile uncertain or excess provider charges before authorizing new execution')
    if(missing.length)throw new DeliveryError('approval_gates_missing',`missing approvals: ${missing.join(', ')}`)
    if(Object.values(life.impacts).some(item=>item.featureIds.includes(work.id)&&!item.reconciled[work.id]))throw new DeliveryError('impact_reconciliation_required','affected work needs an explicit reconciliation before execution')
    if(binding.team?.length){
      const scope=work.scopes.find(item=>item.hash===work.currentScopeHash)!.scope
      const candidates=binding.team.filter(member=>member.enabled&&member.role===(assignment.role??scope.requiredRole??'developer')).map(member=>({member,active:Object.values(tx.state.assignments).filter(item=>item.projectId===binding.id&&item.memberId===member.id&&!item.invalidatedAt&&!item.completedAt&&!tx.state.features[item.featureId].results.some(result=>result.assignmentId===item.id)&&!['paused','cancelled'].includes(tx.state.features[item.featureId].state)).length})).filter(item=>item.active<item.member.capacity).sort((left,right)=>left.active/left.member.capacity-right.active/right.member.capacity||left.member.id.localeCompare(right.member.id))
      if(!candidates.length)throw new DeliveryError('capacity_unavailable','the required specialist has no available capacity')
      const member=candidates[0].member;assignment.profile=member.profile;assignment.memberId=member.id;assignment.model=member.model;if(member.provider)assignment.provider=member.provider
    }
    const grant=life.access[`${work.id}:${work.currentScopeHash}`]
    if(policy.approvalMode==='four_gates'&&(!grant||!grant.actions.includes('write')||!grant.actions.includes('test')||!grant.repositories.includes(binding.repository.url)))throw new DeliveryError('access_grant_required','implementation requires approved repository write and test permissions')
    if(grant)assignment.access=structuredClone(grant)
    if(binding.teamPolicy){
      const amount=grant?.maxCostMicros??policy.assignmentReserveMicros
      const spent=Object.values(life.usage).filter(item=>item.projectId===binding.id).reduce((sum,item)=>sum+item.costMicros,0)+Object.values(life.billing??{}).filter(item=>item.projectId===binding.id&&item.state==='matched').reduce((sum,item)=>sum+item.actualCostMicros-item.meterCostMicros,0)
      const reserved=Object.values(life.reservations).filter(item=>item.projectId===binding.id&&!item.settled).reduce((sum,item)=>sum+item.amountMicros,0)
      if(amount<=0||spent+reserved+amount>policy.maxCostMicros)throw new DeliveryError('budget_exceeded','execution exceeds available project spend authority')
      if(binding.execution.isolation==='container'&&!assignment.access)throw new DeliveryError('access_grant_required','isolated execution needs a reviewed access grant')
      assignment.maxCostMicros=amount;life.reservations[assignment.id]={projectId:binding.id,featureId:work.id,amountMicros:amount,settled:false}
    }
  }
  recordUsage(tx:WorkflowTransaction,binding:ProjectBinding,work:FeatureRecord,assignment:Assignment,input:UsageRecord):void {
    for(const field of ['costMicros','inputTokens','outputTokens'] as const)finiteInteger(input[field],field)
    validateEvidenceReference(input.evidence)
    const life=lifecycle(tx.state)
    const id=`usage:${assignment.id}`,old=life.usage[id]
    if(old&&(['costMicros','inputTokens','outputTokens'] as const).some(field=>input[field]<old[field]))throw new DeliveryError('usage_regressed','cumulative usage cannot move backwards')
    if(!old||old.costMicros!==input.costMicros||old.inputTokens!==input.inputTokens||old.outputTokens!==input.outputTokens)life.usage[id]={...input,id}
    if(life.reservations[assignment.id])life.reservations[assignment.id].amountMicros=Math.max(0,(assignment.maxCostMicros??0)-input.costMicros)
    if(assignment.maxCostMicros!==undefined&&input.costMicros>assignment.maxCostMicros){work.state='blocked';work.lastError='execution_budget_breach';tx.enqueue({id:`budget-stop:${assignment.id}`,kind:'execution.control',payload:{assignmentId:assignment.id,action:'cancel',reason:'execution_budget_breach'}});message(tx,binding,work,`budget-breach:${assignment.id}`,`Reported model spend ${input.costMicros} exceeded assignment authority ${assignment.maxCostMicros}; execution stopped for reconciliation.`)}
  }
  settleReservation(tx:WorkflowTransaction,assignmentId:string):void{const reservation=lifecycle(tx.state).reservations[assignmentId];if(reservation)reservation.settled=true}
  async changeImpact(input:{eventId:string;projectId:string;actorId:string;changedIds:string[];reason:string}){
    const binding=await this.require(input.projectId,input.actorId,'control')
    requiredText(input.reason,'reason',4000)
    if(!Array.isArray(input.changedIds)||!input.changedIds.length||input.changedIds.length>200||input.changedIds.some(id=>typeof id!=='string'||!id.trim()))throw new DeliveryError('invalid_change','provide bounded changed source, subject, artifact or feature IDs',400)
    return this.dependencies.store.transaction(tx=>{
      const state=lifecycle(tx.state),id=`impact:${memoryHash([binding.id,input.eventId])}`,old=state.impacts[id]
      if(old){if(canonicalJson(old.changedIds)!==canonicalJson(input.changedIds)||old.reason!==input.reason||old.actorId!==input.actorId)throw new DeliveryError('idempotency_conflict','change event was reused');return old}
      const expanded=new Set(input.changedIds)
      for(const claim of Object.values(tx.state.memory?.claims??{}))if(claim.projectId===binding.id&&(expanded.has(claim.subjectId)||expanded.has(claim.sourceKey)||expanded.has(claim.span.sourceId)))expanded.add(claim.id)
      const affected=affectedWork(Object.values(tx.state.features),binding.id,[...expanded]),now=this.dependencies.now()
      const impact={id,projectId:binding.id,changedIds:input.changedIds,...affected,actorId:input.actorId,reason:input.reason,createdAt:now,reconciled:{}}
      state.impacts[id]=impact
      for(const featureId of affected.featureIds){const work=feature(tx.state,featureId);invalidateWork(tx,work,`change_impact:${id}: ${input.reason}`,now);work.impactIds??=[];work.impactIds.push(id);message(tx,binding,work,`board:${id}:${featureId}`,`Requirement change requires reconciliation. ${input.reason}\nChanged: ${input.changedIds.join(', ')}\nAffected artifacts: ${affected.artifactIds.join(', ')}`)}
      return impact
    })
  }
  async reconcileImpact(impactId:string,input:{actorId:string;featureId:string;scopeHash:string;reason:string}){
    const before=feature(await this.dependencies.store.read(),input.featureId),binding=await this.require(before.projectId,input.actorId,'control')
    requiredText(input.reason,'reason',4000)
    return this.dependencies.store.transaction(tx=>{const work=feature(tx.state,input.featureId),impact=lifecycle(tx.state).impacts[impactId];if(!impact||impact.projectId!==binding.id||!impact.featureIds.includes(work.id))throw new DeliveryError('impact_not_found','change does not affect this project work',404);if(work.currentScopeHash!==input.scopeHash)throw new DeliveryError('stale_scope','reconcile the current scope');if(['cancelled','cancel_requested'].includes(work.state))throw new DeliveryError('task_cancelled','This task was cancelled or is stopping. Review the replacement plan instead.');impact.reconciled[work.id]={actorId:input.actorId,at:this.dependencies.now()};work.state='awaiting_approval';work.updatedAt=this.dependencies.now();delete work.lastError;tx.enqueue({id:`board:impact-reconciled:${impactId}:${work.id}:${work.currentScopeHash}`,kind:'board.update',payload:{featureId:work.id,scopeHash:work.currentScopeHash,state:work.state}});message(tx,binding,work,`reconcile:${impactId}:${work.currentScopeHash}`,`Change reconciled by ${input.actorId} at scope ${work.currentScopeHash}: ${input.reason}. Fresh approvals are required.`);return impact})
  }
  async configure(projectId:string,input:{actorId:string;project:ProjectBinding}){
    const binding=await this.require(projectId,input.actorId,'control'),clean=validateProject(input.project)
    if(clean.id!==projectId||canonicalJson([clean.board.provider,clean.board.connectionId,clean.board.workspaceId,clean.board.projectId])!==canonicalJson([binding.board.provider,binding.board.connectionId,binding.board.workspaceId,binding.board.projectId])||canonicalJson(clean.repository)!==canonicalJson(binding.repository)||clean.policyRevision===binding.policyRevision)throw new DeliveryError('policy_revision_required','team changes require a new policy revision and preserve board/repository identity')
    return this.dependencies.store.transaction(tx=>{if(project(tx.state,projectId).policyRevision!==binding.policyRevision)throw new DeliveryError('policy_changed','project policy changed while reviewing');delete tx.state.inbox[`project-initial-team:${projectId}`];const now=this.dependencies.now();const affected=Object.values(tx.state.features).filter(item=>item.projectId===projectId&&!['accepted','released','cancelled'].includes(item.state)),id=`policy:${projectId}:${clean.policyRevision}`;lifecycle(tx.state).impacts[id]={id,projectId,changedIds:[`policy:${binding.policyRevision}`],featureIds:affected.map(item=>item.id),artifactIds:[],actorId:input.actorId,reason:'Project staffing or authority policy changed',createdAt:now,reconciled:{}};for(const work of affected){invalidateWork(tx,work,'project staffing or authority policy changed',now);(work.impactIds??=[]).push(id)}tx.state.projects[projectId]=clean;return clean})
  }
  async attention(input:AttentionRecord){await this.require(input.projectId,input.actorId,'propose');requiredText(input.id,'attention.id',500);requiredText(input.notes,'attention.notes',4000);if(!['missing_context','stale_context','ambiguous_scope','verification_failure','product_judgment','approval'].includes(input.reason))throw new DeliveryError('invalid_reason','select an intervention reason',400);finiteInteger(input.minutes,'minutes',1440);return this.dependencies.store.transaction(tx=>{if(input.featureId&&feature(tx.state,input.featureId).projectId!==input.projectId)throw new DeliveryError('scope_mismatch','attention belongs to another project',403);return sameRecord(lifecycle(tx.state).attention,input.id,{...input,occurredAt:lifecycle(tx.state).attention[input.id]?.occurredAt??this.dependencies.now()})})}
  async defect(input:DefectRecord&{actorId:string}){await this.require(input.projectId,input.actorId,'review');requiredText(input.id,'defect.id',500);if(!['low','medium','high','critical'].includes(input.severity))throw new DeliveryError('invalid_severity','select a defect severity',400);validateEvidenceReference(input.evidence);return this.dependencies.store.transaction(tx=>{const work=feature(tx.state,input.featureId);if(work.projectId!==input.projectId||!work.acceptances.some(item=>item.codeRevision===input.codeRevision))throw new DeliveryError('accepted_revision_required','escaped defects must name an accepted revision');const {actorId,...record}=input;return sameRecord(lifecycle(tx.state).defects,input.id,{...record,occurredAt:lifecycle(tx.state).defects[input.id]?.occurredAt??this.dependencies.now()})})}
  async metrics(projectId:string,actorId:string,baseline=false){const binding=await this.require(projectId,actorId,baseline?'control':'read');if(teamPolicy(binding).customerActorIds.includes(actorId))throw new DeliveryError('not_authorized','delivery measures require internal project membership',403);return this.dependencies.store.transaction(tx=>{const state=lifecycle(tx.state),metrics=metricsFor(state,projectId,Object.values(tx.state.features),this.dependencies.now());if(baseline)state.baselines[projectId]={actorId,at:this.dependencies.now(),metrics};const previous=state.baselines[projectId];return {metrics,baseline:previous??null,delta:previous?Object.fromEntries(Object.entries(metrics).map(([key,value])=>[key,value!==null&&previous.metrics[key]!==null?value-(previous.metrics[key]??0):null])):null,interventionsByReason:Object.fromEntries(['missing_context','stale_context','ambiguous_scope','verification_failure','product_judgment','approval'].map(reason=>[reason,Object.values(state.attention).filter(item=>item.projectId===projectId&&item.reason===reason).length]))}})}
  async iteration(input:{id:string;projectId:string;actorId:string;title:string;startsAt:string;endsAt:string;featureIds:string[];nativeSync?:boolean}){const binding=await this.require(input.projectId,input.actorId,'approve');if(input.nativeSync&&binding.board.provider==='pod')throw new DeliveryError('external_board_required','External sprint synchronization requires an external board',400);requiredText(input.title,'iteration.title',500);requiredText(input.id,'iteration.id',200);if(!Number.isFinite(Date.parse(input.startsAt))||Date.parse(input.endsAt)<=Date.parse(input.startsAt)||!Array.isArray(input.featureIds)||!input.featureIds.length||new Set(input.featureIds).size!==input.featureIds.length)throw new DeliveryError('invalid_iteration','iteration requires a time window and unique work IDs',400);return this.dependencies.store.transaction(tx=>{for(const id of input.featureIds)if(feature(tx.state,id).projectId!==binding.id)throw new DeliveryError('scope_mismatch','iteration work must share its project',403);const result=sameRecord(lifecycle(tx.state).iterations,input.id,{id:input.id,projectId:binding.id,title:input.title,startsAt:input.startsAt,endsAt:input.endsAt,featureIds:input.featureIds,approvedBy:input.actorId,createdAt:lifecycle(tx.state).iterations[input.id]?.createdAt??this.dependencies.now(),state:lifecycle(tx.state).iterations[input.id]?.state??'planned',...(input.nativeSync?{nativeSync:true,syncState:lifecycle(tx.state).iterations[input.id]?.syncState??'pending'}:{})});if(input.nativeSync)tx.enqueue({id:`board:iteration:${binding.id}:${input.id}`,kind:'board.iteration',payload:{projectId:binding.id,iterationId:input.id}});return result})}
  async feedback(input:Omit<FeedbackRecord,'createdAt'|'followUpFeatureId'>&{actorId:string}){
    const binding=await this.require(input.projectId,input.actorId,'read');requiredText(input.id,'feedback.id',500);requiredText(input.expected,'feedback.expected',4000);requiredText(input.observed,'feedback.observed',10000);if(!['incident','reliability','performance','security','customer','outcome'].includes(input.kind)||!Array.isArray(input.sources)||!input.sources.length)throw new DeliveryError('invalid_feedback','operating feedback needs a kind and evidence',400);input.sources.forEach(validateEvidenceReference)
    const record=await this.dependencies.store.transaction(tx=>{const work=feature(tx.state,input.featureId);if(work.projectId!==binding.id||!work.releases.some(item=>!item.invalidatedAt))throw new DeliveryError('release_required','operating feedback must name current released work');const records=lifecycle(tx.state).feedback,old=records[input.id];if(old){if(old.observed!==input.observed||old.expected!==input.expected||old.featureId!==input.featureId)throw new DeliveryError('idempotency_conflict','feedback identity changed');return old}const {actorId,...fields}=input;return records[input.id]={...fields,createdAt:this.dependencies.now()}})
    if(record.followUpFeatureId)return record
    // Customer observations are evidence; proposals remain unapproved until a senior acts.
    const work=await this.dependencies.propose({eventId:`feedback:${input.id}`,projectId:binding.id,scope:{title:`Investigate ${input.kind}: ${input.expected.slice(0,120)}`,description:`Expected: ${input.expected}\nObserved: ${input.observed}`,acceptanceCriteria:[`Provide independent evidence that the observed ${input.kind} issue is resolved or an authorized decision accepting it.`],sources:input.sources}})
    return this.dependencies.store.transaction(tx=>{const current=lifecycle(tx.state).feedback[input.id];current.followUpFeatureId=work.id;return current})
  }
  async improvement(input:{id:string;projectId:string;actorId:string;title:string;proposal:string;sources:EvidenceReference[];previousId?:string}){await this.require(input.projectId,input.actorId,'propose');requiredText(input.id,'improvement.id',500);requiredText(input.title,'improvement.title',500);requiredText(input.proposal,'improvement.proposal',20000);if(!input.sources?.length)throw new DeliveryError('missing_evidence','improvements need supporting operating sources',400);input.sources.forEach(validateEvidenceReference);return this.dependencies.store.transaction(tx=>{const {actorId,...fields}=input;return sameRecord(lifecycle(tx.state).improvements,input.id,{...fields,authorId:actorId,state:'proposed'})})}
  async reviewImprovement(id:string,input:{actorId:string;action:'evaluate'|'adopt'|'revert';evaluation?:Improvement['evaluation']},automatic=false){
    const before=(await this.dependencies.store.read()).lifecycle?.improvements[id];if(!before)throw new DeliveryError('improvement_not_found','improvement does not exist',404);const binding=await this.require(before.projectId,input.actorId,input.action==='evaluate'?'review':'control');if(automatic&&(!binding.teamPolicy?.learning?.automaticEvaluation||binding.teamPolicy.learning.delegatedBy!==input.actorId||input.action!=='evaluate'))throw new DeliveryError('evaluation_policy_required','automatic evaluation needs current explicit delegation')
    return this.dependencies.store.transaction(tx=>{const item=lifecycle(tx.state).improvements[id];if(input.actorId===item.authorId)throw new DeliveryError('independent_review_required','an independent reviewer must assess the improvement',403)
      if(input.action==='evaluate'){const evaluation=input.evaluation;if(!evaluation||evaluation.evaluatorId!==input.actorId||!Number.isFinite(evaluation.baseline)||!Number.isFinite(evaluation.candidate)||typeof evaluation.passed!=='boolean'||!evaluation.evidence?.length||item.state!=='proposed')throw new DeliveryError('evaluation_required','supply independent baseline and candidate evidence before adoption');requiredText(evaluation.metric,'evaluation.metric',500);requiredText(evaluation.environment,'evaluation.environment',500);evaluation.evidence.forEach(validateEvidenceReference);item.evaluation={...structuredClone(evaluation),...(automatic?{evaluatorId:'nesterai:evaluation',delegatedBy:input.actorId}:{})};item.state='evaluated'}
      else if(input.action==='adopt'){if(item.state!=='evaluated'||!item.evaluation?.passed)throw new DeliveryError('evaluation_required','a passing independent evaluation is required');if(item.previousId){const previous=lifecycle(tx.state).improvements[item.previousId];if(!previous||previous.projectId!==item.projectId||previous.state!=='adopted')throw new DeliveryError('invalid_previous','replacement must name an adopted improvement in the same project')}item.state='adopted';item.approvedBy=input.actorId;item.approvedAt=this.dependencies.now()}
      else if(input.action==='revert'){if(item.state!=='adopted')throw new DeliveryError('invalid_transition','only adopted improvements may be reverted');item.state='reverted';item.revertedBy=input.actorId;item.revertedAt=this.dependencies.now();for(const [key,origin]of Object.entries(lifecycle(tx.state).practiceProvenance??{}))if(origin.improvementId===id){const practice=lifecycle(tx.state).companyPractices![key];practice.state='reverted';practice.revertedAt=item.revertedAt;practice.revertedBy=input.actorId}}
      else throw new DeliveryError('invalid_action','unsupported improvement action',400)
      return item})
  }
  async cost(input:Omit<CostRecord,'occurredAt'>){
    await this.require(input.projectId,input.actorId,'control');requiredText(input.id,'cost.id',200);finiteInteger(input.costMicros,'costMicros');validateEvidenceReference(input.evidence)
    if(!['infrastructure','verification','human'].includes(input.kind))throw new DeliveryError('invalid_cost','select an outcome cost category',400)
    return this.dependencies.store.transaction(tx=>{if(input.featureId&&feature(tx.state,input.featureId).projectId!==input.projectId)throw new DeliveryError('scope_mismatch','cost belongs to another project',403);const records=lifecycle(tx.state).costs??={};return sameRecord(records,input.id,{...input,occurredAt:records[input.id]?.occurredAt??this.dependencies.now()})})
  }
  async observeOutcome(input:Omit<OutcomeObservation,'recordedAt'|'result'>){
    await this.require(input.projectId,input.actorId,'review');requiredText(input.id,'observation.id',200);finiteInteger(input.samples,'samples');if(!Number.isFinite(input.value)||!Number.isFinite(Date.parse(input.windowStart))||Date.parse(input.windowEnd)<=Date.parse(input.windowStart)||Date.parse(input.windowEnd)>Date.parse(this.dependencies.now())||!input.evidence?.length)throw new DeliveryError('invalid_observation','provide a completed operating window, sample size and evidence',400);input.evidence.forEach(validateEvidenceReference)
    return this.dependencies.store.transaction(tx=>{const work=feature(tx.state,input.featureId),scope=work.scopes.find(item=>item.hash===input.scopeHash)?.scope,target=scope?.outcomeTargets?.find(item=>item.id===input.targetId),release=work.releases.find(item=>!item.invalidatedAt&&item.scopeHash===input.scopeHash&&item.codeRevision===input.codeRevision)
      if(work.projectId!==input.projectId||work.currentScopeHash!==input.scopeHash||!target||!release||Date.parse(input.windowStart)<Date.parse(release.releasedAt))throw new DeliveryError('released_target_required','operating evidence must follow the release and name its approved outcome target')
      if(work.results.some(item=>item.codeRevision===input.codeRevision&&item.implementerId===input.actorId))throw new DeliveryError('independent_review_required','the implementer cannot verify its product outcome',403)
      const records=lifecycle(tx.state).outcomeObservations??={},result=input.samples<target.minimumSamples?'insufficient':(target.direction==='increase'?input.value>=target.target:input.value<=target.target)?'met':'missed'
      return sameRecord(records,input.id,{...input,result,recordedAt:records[input.id]?.recordedAt??this.dependencies.now()})
    })
  }
  async promotePractice(id:string,input:{actorId:string;title:string;guidance:string;redactionReason:string;customerMaterialRemoved:boolean}){
    const before=(await this.dependencies.store.read()).lifecycle?.improvements[id];if(!before)throw new DeliveryError('improvement_not_found','improvement does not exist',404)
    const binding=await this.require(before.projectId,input.actorId,'release');requiredText(input.title,'practice.title',300);requiredText(input.guidance,'practice.guidance',10000);requiredText(input.redactionReason,'practice.redactionReason',4000)
    if(input.customerMaterialRemoved!==true||input.actorId===before.authorId)throw new DeliveryError('sanitized_promotion_required','independent deliberate review must confirm customer material was removed',403)
    const text=`${input.title} ${input.guidance}`
    if(/https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:secret|token|password)\s*[:=]/i.test(text)||text.toLowerCase().includes(binding.name.toLowerCase()))throw new DeliveryError('private_material_detected','remove customer names, source links, identities and credentials before company promotion',400)
    return this.dependencies.store.transaction(tx=>{const item=lifecycle(tx.state).improvements[id];if(item.state!=='adopted'||!item.evaluation?.passed)throw new DeliveryError('evaluation_required','company practice requires an adopted independently evaluated improvement');const life=lifecycle(tx.state),revision=memoryHash([input.title,input.guidance]),key=`practice:${memoryHash([id,revision]).slice(0,32)}`,records=life.companyPractices??={};const record=sameRecord(records,key,{id:key,title:input.title,guidance:input.guidance,revision,publishedBy:input.actorId,publishedAt:records[key]?.publishedAt??this.dependencies.now(),state:'active' as const});(life.practiceProvenance??={})[key]={projectId:binding.id,improvementId:id,sources:structuredClone(item.sources),redactionReason:input.redactionReason};return record})
  }
  async revertPractice(id:string,input:{actorId:string}){
    const snapshot=await this.dependencies.store.read(),origin=snapshot.lifecycle?.practiceProvenance?.[id];if(!origin)throw new DeliveryError('practice_not_found','company practice does not exist',404);await this.require(origin.projectId,input.actorId,'release')
    return this.dependencies.store.transaction(tx=>{const record=lifecycle(tx.state).companyPractices![id];record.state='reverted';record.revertedAt??=this.dependencies.now();record.revertedBy??=input.actorId;return record})
  }
  async reconcileBilling(input:{id:string;projectId:string;actorId:string;provider:string;startsAt:string;endsAt:string;assignmentIds:string[];actualCostMicros:number;evidence:EvidenceReference}){
    await this.require(input.projectId,input.actorId,'control');requiredText(input.id,'invoice.id',300);requiredText(input.provider,'invoice.provider',200);finiteInteger(input.actualCostMicros,'actualCostMicros');validateEvidenceReference(input.evidence)
    if(!Array.isArray(input.assignmentIds)||input.assignmentIds.length>10000||new Set(input.assignmentIds).size!==input.assignmentIds.length||!Number.isFinite(Date.parse(input.startsAt))||Date.parse(input.endsAt)<=Date.parse(input.startsAt)||Date.parse(input.endsAt)>Date.parse(this.dependencies.now()))throw new DeliveryError('invalid_invoice','invoice needs a completed period and unique assignment allocation',400)
    return this.dependencies.store.transaction(tx=>{const life=lifecycle(tx.state),records=life.billing??={},old=records[input.id];if(old){if(old.actualCostMicros!==input.actualCostMicros||canonicalJson(old.assignmentIds)!==canonicalJson(input.assignmentIds)||old.startsAt!==input.startsAt||old.endsAt!==input.endsAt||old.projectId!==input.projectId||old.provider!==input.provider||canonicalJson(old.evidence)!==canonicalJson(input.evidence))throw new DeliveryError('idempotency_conflict','invoice identity changed');return old}
      for(const id of input.assignmentIds){const assignment=tx.state.assignments[id];if(!assignment||assignment.projectId!==input.projectId)throw new DeliveryError('scope_mismatch','invoice allocation belongs to another project',403);if(Object.values(records).some(item=>item.state!=='disputed'&&item.assignmentIds.includes(id)))throw new DeliveryError('invoice_overlap','an assignment already has an invoice allocation')}
      const usage=Object.values(life.usage).filter(item=>input.assignmentIds.includes(item.assignmentId)),meterCostMicros=usage.reduce((sum,item)=>sum+item.costMicros,0),matched=!!input.assignmentIds.length&&usage.length===input.assignmentIds.length&&input.assignmentIds.every(id=>life.reservations[id]?.settled||!!tx.state.assignments[id].completedAt)
      const {actorId,...fields}=input,state=matched&&input.actualCostMicros<=meterCostMicros?'matched' as const:'needs_review' as const
      const record=sameRecord(records,input.id,{...fields,actorId,meterCostMicros,varianceMicros:input.actualCostMicros-meterCostMicros,state,recordedAt:this.dependencies.now()});this.enforceBillingBudget(tx,project(tx.state,input.projectId));return record
    })
  }
  async reviewBilling(id:string,input:{actorId:string;decision:'accept'|'dispute';reason:string}){
    const before=(await this.dependencies.store.read()).lifecycle?.billing?.[id];if(!before)throw new DeliveryError('invoice_not_found','invoice does not exist',404);await this.require(before.projectId,input.actorId,'control');requiredText(input.reason,'invoice.reviewReason',4000)
    if(!['accept','dispute'].includes(input.decision))throw new DeliveryError('invalid_action','accept or dispute the invoice',400)
    return this.dependencies.store.transaction(tx=>{const item=lifecycle(tx.state).billing![id];if(item.state!=='needs_review')throw new DeliveryError('invalid_transition','invoice was already reconciled');if(input.decision==='accept'&&!item.assignmentIds.length)throw new DeliveryError('invoice_allocation_required','allocate the invoice to known assignments before replacing model estimates');item.state=input.decision==='accept'?'matched':'disputed';item.reviewedBy=input.actorId;item.reviewReason=input.reason;this.enforceBillingBudget(tx,project(tx.state,item.projectId));return item})
  }
  private enforceBillingBudget(tx:WorkflowTransaction,binding:ProjectBinding){
    if(!binding.teamPolicy)return
    const life=lifecycle(tx.state),bills=Object.values(life.billing??{}).filter(item=>item.projectId===binding.id&&item.state!=='disputed'),spent=Object.values(life.usage).filter(item=>item.projectId===binding.id).reduce((sum,item)=>sum+item.costMicros,0)+bills.reduce((sum,item)=>sum+Math.max(0,item.actualCostMicros-item.meterCostMicros),0)
    if(spent<=teamPolicy(binding).maxCostMicros)return
    for(const work of Object.values(tx.state.features).filter(item=>item.projectId===binding.id&&['ready','running','blocked','in_review','paused'].includes(item.state)))invalidateWork(tx,work,'provider_billing_budget_breach',this.dependencies.now())
  }
  async automaticClarifications():Promise<void>{
    const snapshot=await this.dependencies.store.read()
    for(const work of Object.values(snapshot.features)){
      const binding=snapshot.projects[work.projectId];if(!teamPolicy(binding).autoClarify||work.state!=='blocked')continue
      const actorId=binding.approverIds[0]
      if(!actorId||!await this.dependencies.board.checkAccess({project:binding,actorId,action:'approve'}))continue
      for(const question of work.clarifications.filter(item=>!item.answer&&item.scopeHash===work.currentScopeHash&&Date.parse(item.expiresAt)>Date.parse(this.dependencies.now()))){
        // A unique exact question subject match is a bounded deterministic resolver.
        // Ambiguity, contested claims and proposals always retain the human request.
        const terms=new Set((question.question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)??[]).filter(word=>!['what','when','where','which','should','please','does','have','with','this','that','could'].includes(word)))
        const candidates=readMemory(snapshot.memory??emptyMemory(),{projectId:binding.id,now:this.dependencies.now()}).flatMap(item=>item.claims.filter(claim=>claim.status==='current').map(claim=>({claim,title:item.subject.title}))).filter(({claim,title})=>terms.size>=2&&[...terms].every(term=>`${title} ${claim.statement}`.toLowerCase().includes(term)))
        if(this.dependencies.compiler){try{const memory=readMemory(snapshot.memory??emptyMemory(),{projectId:binding.id,now:this.dependencies.now()}),ids=await this.dependencies.compiler.select(question.question,memory);candidates.splice(0,candidates.length);if(ids.length===1){const item=memory.flatMap(({subject,claims})=>claims.map(claim=>({claim,title:subject.title}))).find(item=>item.claim.id===ids[0]);if(item)candidates.splice(0,candidates.length,item)}}catch{}}
        if(candidates.length!==1)continue
        const claim=candidates[0].claim,source=snapshot.memory!.sources[claim.sourceKey]
        await this.dependencies.answer(work.id,question.id,{actorId,scopeHash:work.currentScopeHash,answer:claim.statement,evidence:[{id:claim.id,source:source.id,revision:source.revision,quote:claim.statement,...(source.url?{url:source.url}:{})}]},true)
        await this.dependencies.store.transaction(tx=>{lifecycle(tx.state).memoryResolutions[question.id]={projectId:binding.id,featureId:work.id,questionId:question.id,claimIds:[claim.id],at:this.dependencies.now()}})
      }
    }
  }
  async cadence():Promise<void>{await this.dependencies.store.transaction(tx=>{const now=this.dependencies.now(),date=new Date(now),day=now.slice(0,10),life=lifecycle(tx.state)
    if(tx.state.memory)expireMemory(tx.state.memory,now)
    for(const binding of Object.values(tx.state.projects)){
      if(!binding.teamPolicy||date.getUTCHours()<teamPolicy(binding).standupHourUtc)continue
      const key=`standup:${binding.id}:${day}`,work=Object.values(tx.state.features).filter(item=>item.projectId===binding.id&&!['released','cancelled'].includes(item.state))
      if(!life.standups[key]){life.standups[key]={projectId:binding.id,day,createdAt:now,featureIds:work.map(item=>item.id)};const text=`Standup ${day}\n${work.map(item=>`${item.id}: ${item.state}${item.lastError?`; ${item.lastError}`:''}`).join('\n')||'No active work.'}`;tx.enqueue({id:key,kind:'communication.send',payload:{projectOnly:true,message:{id:key,projectId:binding.id,channelId:binding.communication.channelId,kind:'progress',text,featureId:key,scopeHash:memoryHash([binding.id,day])}}})}
      for(const iteration of Object.values(life.iterations).filter(item=>item.projectId===binding.id)){iteration.state=Date.parse(iteration.endsAt)<=date.getTime()?'closed':Date.parse(iteration.startsAt)<=date.getTime()?'active':'planned'}
      const learningKey=`learning:${binding.id}:${day}`
      if(!life.learningRuns[learningKey]){const candidates=Object.values(life.feedback).filter(item=>item.projectId===binding.id);const candidateIds:string[]=[];for(const item of candidates){const id=`lesson:${binding.id}:${memoryHash(item.id).slice(0,20)}`;if(!life.improvements[id])life.improvements[id]={id,projectId:binding.id,title:`Review operating lesson: ${item.kind}`,proposal:`Observation: ${item.observed}\nExpected: ${item.expected}\nEvaluate a bounded practice change before adoption.`,authorId:'nesterai',sources:item.sources,state:'proposed'};candidateIds.push(id)}life.learningRuns[learningKey]={projectId:binding.id,day,candidateIds}}
    }
  })}
}
