import { createHash } from 'node:crypto'
import {
  APPROVAL_GATES, canonicalJson, emptyLifecycle, gateRequirements, teamPolicy,
  type AccessGrant, type FeatureRecord, type LifecycleState, type ProjectBinding
} from '@nester/delivery'
import type { TaskPlan, WorkflowState } from '@nester/workflow-store'

export function proposedAccess(life:LifecycleState,project:ProjectBinding,work:FeatureRecord):AccessGrant {
  return life.access[work.id+':'+work.currentScopeHash] ?? {
    repositories:[project.repository.url],systems:[],actions:['read','write','test','commit'],
    maxCostMicros:teamPolicy(project).assignmentReserveMicros
  }
}

function reviewedTask(state:WorkflowState,project:ProjectBinding,work:FeatureRecord,actorId:string) {
  const scope = work.scopes.find(ref => ref.hash === work.currentScopeHash)?.scope
  if (!scope || work.projectId !== project.id || work.state === 'cancelled' || work.state === 'cancel_requested' || work.boardConflictFingerprint) return
  const life = state.lifecycle ?? emptyLifecycle()
  if (Object.values(life.impacts).some(impact => impact.featureIds.includes(work.id) && !impact.reconciled[work.id])) return
  const fourGates = teamPolicy(project).approvalMode === 'four_gates'
  const missingGates = gateRequirements(life,project,work)
  const design = (scope.artifacts ?? []).filter(item => item.kind === 'design')
  const implementationPlan = (scope.artifacts ?? []).filter(item => item.kind === 'plan')
  for (const [gate,artifacts] of [['design',design],['plan',implementationPlan]] as const) {
    if (missingGates.includes(gate) && (!artifacts.length || artifacts.some(item => item.authorId === actorId))) return
  }
  const hasCurrentAssignment = work.assignmentIds.some(id => {
    const run=state.assignments[id]
    return run && !run.invalidatedAt && run.scopeHash === work.currentScopeHash
  })
  const canStart = work.state === 'awaiting_approval' && !hasCurrentAssignment
  if (!canStart && (!hasCurrentAssignment || missingGates.length)) return
  const access = fourGates ? proposedAccess(life,project,work) : life.access[work.id+':'+work.currentScopeHash] ?? null
  const dependsOn = scope.dependencies ?? []
  const prerequisites = dependsOn.map(id => ({id,scopeHash:state.features[id]?.currentScopeHash}))
  if (prerequisites.some(ref => !ref.scopeHash || state.features[ref.id].projectId !== project.id)) return
  const queued = work.plan ? work.plan.queuedBy && work.plan.queuedPolicyRevision === project.policyRevision :
    work.startAuthorization?.policyRevision === project.policyRevision && work.startAuthorization.scopeHash === work.currentScopeHash
  const task = {
    id:work.id,scopeHash:work.currentScopeHash,title:scope.title,description:scope.description,
    phase:work.plan?.phase,acceptanceCriteria:scope.acceptanceCriteria,constraints:scope.constraints ?? [],
    dependsOn,design,implementationPlan,access,repositoryRevision:scope.repositoryRevision,state:work.state,
    needsStart:canStart && !queued,missingGates,completedGates:fourGates ? APPROVAL_GATES.filter(gate => !missingGates.includes(gate)) : []
  }
  // Fresh approvals of the same terms can race between channels. Revocation,
  // superseded evidence or a changed grant must invalidate an earlier button.
  const revoked = Object.values(life.gateApprovals)
    .filter(gate => gate.featureId === work.id && gate.scopeHash === work.currentScopeHash && gate.invalidatedAt)
    .map(gate => [gate.id,gate.invalidatedAt]).sort(([a],[b]) => a!.localeCompare(b!))
  const evidence = {id:work.id,scopeHash:work.currentScopeHash,scope,access,prerequisites,revoked,impacts:work.impactIds ?? []}
  return {task,evidence,needsStart:canStart && !queued}
}

function startDigest(project:ProjectBinding,actorId:string,subject:unknown,evidence:unknown) {
  return createHash('sha256').update(canonicalJson(['approve-design-and-build-v1',project.id,project.policyRevision,
    project.repository,project.execution,teamPolicy(project),project.team ?? [],actorId,subject,evidence])).digest('hex')
}

export function planTaskDispatchDigest(state:WorkflowState,project:ProjectBinding,plan:TaskPlan,work:FeatureRecord,actorId:string) {
  const ref=plan.tasks.find(task=>task.id===work.id)
  if (plan.projectId!==project.id || work.plan?.id!==plan.id || ref?.scopeHash!==work.currentScopeHash) return
  const review=reviewedTask(state,project,work,actorId)
  if (review) return startDigest(project,actorId,[plan.id,plan.revision,work.id],review.evidence)
}

export function planStartReview(state:WorkflowState,project:ProjectBinding,plan:TaskPlan,actorId:string) {
  if (plan.projectId !== project.id || !plan.tasks.length) return
  const reviews = []
  for (const ref of plan.tasks) {
    const work = state.features[ref.id]
    if (!work || work.plan?.id !== plan.id || work.currentScopeHash !== ref.scopeHash) return
    const review = reviewedTask(state,project,work,actorId)
    if (!review) return
    reviews.push(review)
  }
  return {planId:plan.id,title:plan.title,revision:plan.revision,taskCount:plan.tasks.length,
    tasks:reviews.map(item=>item.task),digest:startDigest(project,actorId,plan,reviews.map(item=>item.evidence)),
    approvalMode:teamPolicy(project).approvalMode,needsStart:reviews.some(item=>item.needsStart)}
}

export function taskStartReview(state:WorkflowState,project:ProjectBinding,work:FeatureRecord,actorId:string) {
  if (work.plan) return
  const review=reviewedTask(state,project,work,actorId)
  if (!review) return
  return {featureId:work.id,digest:startDigest(project,actorId,work.id,review.evidence),
    task:review.task,approvalMode:teamPolicy(project).approvalMode,needsStart:review.needsStart}
}
