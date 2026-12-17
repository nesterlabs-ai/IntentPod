import { canonicalJson, DeliveryError, requiredText, type EvidenceReference, type FeatureRecord, type ProjectBinding } from './index.js'
import { memoryHash } from './memory.js'

export type ApprovalGate = 'design' | 'plan' | 'access' | 'go_ahead'
export const APPROVAL_GATES: readonly ApprovalGate[] = ['design', 'plan', 'access', 'go_ahead']
export interface DeliveryArtifact {
  id: string; kind: 'design' | 'plan' | 'contract' | 'rule' | 'test' | 'release'; revision: string
  title: string; content: string; authorId: string; proposal: true
  dependsOn: string[]; sources: EvidenceReference[]
}
export interface GateApproval { id: string; featureId: string; scopeHash: string; gate: ApprovalGate; artifactHash: string; policyRevision: string; actorId: string; approvedAt: string; invalidatedAt?: string }
export interface AccessGrant { repositories: string[]; systems: string[]; actions: string[]; maxCostMicros: number }
export interface TeamMember { id: string; role: 'product' | 'lead' | 'architect' | 'developer' | 'researcher' | 'operations' | 'security' | 'reviewer'; profile: string; model: string; provider?: string; capacity: number; enabled: boolean; boardUserId?:string }
export interface TeamPolicy { approvalMode: 'four_gates' | 'scope'; maxCostMicros: number; assignmentReserveMicros: number; autoClarify: boolean; standupHourUtc: number; customerActorIds: string[];learning?:{delegatedBy:string;automaticEvaluation:boolean}; review?:{ stages:Array<'reviewer'|'security'|'operations'|'architect'>; automaticAcceptance:boolean; delegatedBy:string } }
export interface AttentionRecord { id: string; projectId: string; featureId?: string; actorId: string; reason: 'missing_context' | 'stale_context' | 'ambiguous_scope' | 'verification_failure' | 'product_judgment' | 'approval'; minutes: number; occurredAt: string; notes: string }
export interface UsageRecord { id: string; projectId: string; featureId: string; assignmentId: string; costMicros: number; inputTokens: number; outputTokens: number; occurredAt: string; evidence: EvidenceReference }
export interface DefectRecord { id: string; projectId: string; featureId: string; codeRevision: string; severity: 'low' | 'medium' | 'high' | 'critical'; evidence: EvidenceReference; occurredAt: string; resolvedAt?: string }
export interface Iteration { id: string; projectId: string; title: string; startsAt: string; endsAt: string; featureIds: string[]; approvedBy: string; createdAt: string; state: 'planned' | 'active' | 'closed';nativeId?:string;syncState?:'pending'|'synchronized';nativeSync?:boolean }
export interface ImpactRecord { id: string; projectId: string; changedIds: string[]; featureIds: string[]; artifactIds: string[]; actorId: string; reason: string; createdAt: string; reconciled: Record<string, { actorId: string; at: string }> }
export interface FeedbackRecord { id: string; projectId: string; featureId: string; kind: 'incident' | 'reliability' | 'performance' | 'security' | 'customer' | 'outcome'; expected: string; observed: string; sources: EvidenceReference[]; createdAt: string; followUpFeatureId?: string }
export interface Improvement { id: string; projectId: string; title: string; proposal: string; authorId: string; sources: EvidenceReference[]; state: 'proposed' | 'evaluated' | 'adopted' | 'reverted'; evaluation?: { baseline: number; candidate: number; metric: string; environment: string; evidence: EvidenceReference[]; evaluatorId: string; passed: boolean;delegatedBy?:string }; approvedBy?: string; approvedAt?: string; previousId?: string; revertedBy?: string; revertedAt?: string }
export interface OutcomeTarget { id:string; metric:string; unit:string; baseline:number; target:number; direction:'increase'|'decrease'; minimumSamples:number }
export interface OutcomeObservation { id:string; projectId:string; featureId:string; scopeHash:string; codeRevision:string; targetId:string; value:number; samples:number; windowStart:string; windowEnd:string; actorId:string; evidence:EvidenceReference[]; recordedAt:string; result:'met'|'missed'|'insufficient' }
export interface CostRecord { id:string; projectId:string; featureId?:string; kind:'infrastructure'|'verification'|'human'; costMicros:number; actorId:string; occurredAt:string; evidence:EvidenceReference }
export interface CompanyPractice { id:string; title:string; guidance:string; revision:string; publishedBy:string; publishedAt:string; state:'active'|'reverted'; revertedAt?:string; revertedBy?:string }
export interface ReviewRun { id:string;projectId:string;featureId:string;scopeHash:string;policyRevision:string;implementationId:string;codeRevision:string;role:TeamMember['role'];assignmentId:string;state:'running'|'passed'|'changes'|'failed';createdAt:string;completedAt?:string;report?:import('./index.js').ExecutionResult['review'];error?:string;verification?:import('./index.js').AcceptanceEvidence }
/**
 * A change worth learning from, recorded from a project's own delivery records:
 * what was built, what happened to it, and what replaced it. Project evidence,
 * readable only by the project's members. Its text is assembled from records,
 * never written by a model.
 */
export interface ChangeEpisode {
  id: string; projectId: string; featureId: string
  kind: 'delivery_decisions' | 'review_changes' | 'escaped_defect' | 'operating_feedback' | 'requirement_change'
  /** The record text a lesson must be grounded in. */
  text: string
  evidence: EvidenceReference[]
  recordedAt: string
  /** Lesson drafting: a record is read by the model once, retried a bounded number of times. */
  drafting: { status: 'pending' | 'drafted' | 'failed'; attempts: number; lastError?: string }
}
export interface LessonOption { name: string; outcome: 'chosen' | 'rejected' | 'tried'; reason: string }
/** What a company lesson says. Everyone at the company may read it, so it names no project, client, person or identifier. */
export interface LessonContent { slug: string; title: string; lesson: string; domain: string; outcome: string; options: LessonOption[]; tradeoffs: string[]; contradicts?: string }
/**
 * A lesson drafted from one project's change episodes. It reaches the company
 * only when a project lead publishes it; until then only project members see it.
 * A draft that fails the mechanical checks is kept as refused, with the reason.
 */
export interface LessonDraft {
  id: string; projectId: string; episodeIds: string[]
  content: LessonContent
  state: 'pending_review' | 'refused' | 'published' | 'rejected' | 'withdrawn'
  refusal?: string
  createdAt: string
  decidedBy?: string; decidedAt?: string
  /** Set when a lead changed the drafted wording before publishing. */
  editedBy?: string
  lessonId?: string
}
/** A company lesson. Which projects taught it is private provenance, held separately. */
export interface CompanyLesson extends LessonContent {
  id: string
  confidence: 'provisional' | 'proven' | 'contested'
  status: 'current' | 'superseded' | 'withdrawn'
  supersededBy?: string; replaces?: string
  projectCount: number
  firstLearned: string
  updatedAt: string
}
export interface LessonContribution { projectId: string; draftIds: string[]; episodeIds: string[]; publishedBy: string; publishedAt: string }
/**
 * Whether a project may contribute de-identified lessons to the company. Client
 * terms can forbid reuse, so a project shares nothing until a scope approver
 * turns this on. Turning it off withdraws everything the project contributed.
 */
export interface LessonSharing { enabled: boolean; setBy: string; setAt: string }
export interface LifecycleState {
  /** Private to the adopting project. Verification comes from current independent acceptance. */
  lessonUses?: Record<string, { lessonId: string; lessonRevision: string; scopeHash: string; criterion: string; actorId: string; addedAt: string }>
  changeEpisodes?:Record<string,ChangeEpisode>; lessonDrafts?:Record<string,LessonDraft>
  companyLessons?:Record<string,CompanyLesson>; lessonProvenance?:Record<string,Record<string,LessonContribution>>
  lessonSharing?:Record<string,LessonSharing>
  billing?:Record<string,{id:string;projectId:string;provider:string;startsAt:string;endsAt:string;assignmentIds:string[];actualCostMicros:number;meterCostMicros:number;varianceMicros:number;state:'matched'|'needs_review'|'disputed';actorId:string;recordedAt:string;evidence:EvidenceReference;reviewedBy?:string;reviewReason?:string}>
  automationRuns?:Record<string,{projectId:string;lastCompletedAt:string;records:number}>
  reviewRuns?:Record<string,ReviewRun>
  outcomeObservations?:Record<string,OutcomeObservation>; costs?:Record<string,CostRecord>
  companyPractices?:Record<string,CompanyPractice>; practiceProvenance?:Record<string,{projectId:string;improvementId:string;sources:EvidenceReference[];redactionReason:string}>
  gateApprovals: Record<string, GateApproval>; access: Record<string, AccessGrant>
  attention: Record<string, AttentionRecord>; usage: Record<string, UsageRecord>; defects: Record<string, DefectRecord>
  iterations: Record<string, Iteration>; impacts: Record<string, ImpactRecord>; feedback: Record<string, FeedbackRecord>; improvements: Record<string, Improvement>
  reservations: Record<string, { projectId: string; featureId: string; amountMicros: number; settled: boolean }>
  standups: Record<string, { projectId: string; day: string; createdAt: string; featureIds: string[] }>
  memoryResolutions: Record<string, { projectId: string; featureId: string; questionId: string; claimIds: string[]; at: string }>
  baselines: Record<string, { actorId: string; at: string; metrics: Record<string, number | null> }>
  learningRuns: Record<string, { projectId: string; day: string; candidateIds: string[] }>
}
export const emptyLifecycle = (): LifecycleState => ({ gateApprovals: {}, access: {}, attention: {}, usage: {}, defects: {}, iterations: {}, impacts: {}, feedback: {}, improvements: {}, reservations: {}, standups: {}, memoryResolutions: {}, baselines: {}, learningRuns: {} })
export const teamPolicy = (project: ProjectBinding): TeamPolicy => project.teamPolicy ?? { approvalMode: project.approvalMode ?? 'scope', maxCostMicros: 0, assignmentReserveMicros: 0, autoClarify: false, standupHourUtc: 9, customerActorIds: [] }
export function validateTeamPolicy(value: TeamPolicy): TeamPolicy {
  if (!value || !['four_gates','scope'].includes(value.approvalMode) || typeof value.autoClarify !== 'boolean' || !Number.isInteger(value.standupHourUtc) || value.standupHourUtc < 0 || value.standupHourUtc > 23 || !Array.isArray(value.customerActorIds) || value.customerActorIds.length > 100 || value.customerActorIds.some(id => typeof id !== 'string' || !id.trim())) throw new DeliveryError('invalid_team_policy', 'explicit approval, clarification, cadence and customer policy are required', 400)
  for (const field of ['maxCostMicros','assignmentReserveMicros'] as const) if (!Number.isSafeInteger(value[field]) || value[field] < 0) throw new DeliveryError('invalid_budget', 'cost limits must be nonnegative integer USD millionths', 400)
  if(value.learning&&(!value.learning.delegatedBy||typeof value.learning.automaticEvaluation!=='boolean'))throw new DeliveryError('invalid_learning_policy','learning automation requires an explicit reviewer delegation',400)
  if(value.review&&(!Array.isArray(value.review.stages)||!value.review.stages.length||value.review.stages.length>4||new Set(value.review.stages).size!==value.review.stages.length||value.review.stages.some(role=>!['reviewer','security','operations','architect'].includes(role))||typeof value.review.automaticAcceptance!=='boolean'||!value.review.delegatedBy))throw new DeliveryError('invalid_review_policy','review needs unique independent stages and a named delegating reviewer',400)
  if (value.assignmentReserveMicros > value.maxCostMicros) throw new DeliveryError('invalid_budget', 'assignment reserve exceeds the project budget', 400)
  return structuredClone(value)
}
export function validateTeam(members: TeamMember[]): TeamMember[] {
  if (!Array.isArray(members) || members.length > 100 || new Set(members.map(item => item.id)).size !== members.length) throw new DeliveryError('invalid_team', 'team must contain at most 100 uniquely identified members', 400)
  for (const member of members) {
    for (const field of ['id','profile','model'] as const) requiredText(member[field], `member.${field}`, 200)
    if(!/^[a-z][a-z0-9_-]{0,63}$/.test(member.profile)||member.provider&&!/^[a-zA-Z0-9_-]{1,100}$/.test(member.provider))throw new DeliveryError('invalid_team','member profile and provider must be safe identifiers',400)
    if (!['product','lead','architect','developer','researcher','operations','security','reviewer'].includes(member.role) || typeof member.enabled !== 'boolean' || !Number.isSafeInteger(member.capacity) || member.capacity < 1 || member.capacity > 100) throw new DeliveryError('invalid_team', 'member role, enabled flag and bounded capacity are required', 400)
  }
  return structuredClone(members)
}
export function artifactDigest(feature: FeatureRecord, gate: ApprovalGate, access?: AccessGrant): string {
  const scope = feature.scopes.find(item => item.hash === feature.currentScopeHash)!.scope
  return memoryHash({ scopeHash: feature.currentScopeHash, gate, artifacts: scope.artifacts?.filter(item => gate === 'go_ahead' || gate === 'access' || item.kind === (gate === 'plan' ? 'plan' : 'design')) ?? [], ...(gate === 'access' ? { access } : {}) })
}
export function gateRequirements(state: LifecycleState, project: ProjectBinding, feature: FeatureRecord): ApprovalGate[] {
  if (teamPolicy(project).approvalMode !== 'four_gates') return []
  const access = state.access[`${feature.id}:${feature.currentScopeHash}`]
  return APPROVAL_GATES.filter(gate => !Object.values(state.gateApprovals).some(item => item.featureId === feature.id && item.scopeHash === feature.currentScopeHash && item.gate === gate && item.policyRevision === project.policyRevision && !item.invalidatedAt && item.artifactHash === artifactDigest(feature, gate, access)))
}
export function affectedWork(features: FeatureRecord[], projectId: string, changedIds: string[]): { featureIds: string[]; artifactIds: string[] } {
  const changed = new Set(changedIds), affected = new Set<string>(), artifacts = new Set<string>()
  let progress = true
  while (progress) {
    progress = false
    for (const feature of features.filter(item => item.projectId === projectId)) {
      const scope = feature.scopes.find(item => item.hash === feature.currentScopeHash)!.scope
      for (const artifact of scope.artifacts ?? []) if (changed.has(artifact.id) || artifact.dependsOn.some(id => changed.has(id)) || artifact.sources.some(item => changed.has(item.id))) {
        if (!changed.has(artifact.id)) progress = true
        changed.add(artifact.id); artifacts.add(artifact.id)
      }
      if (!affected.has(feature.id) && (changed.has(feature.id) || changed.has(feature.currentScopeHash) || (scope.dependencies ?? []).some(id => changed.has(id)) || [...scope.sources, ...(scope.artifactReferences ?? [])].some(item => changed.has(item.id) || changed.has(item.revision ?? '')) || (scope.artifacts ?? []).some(item => changed.has(item.id)))) { affected.add(feature.id); changed.add(feature.id); progress = true }
    }
  }
  // Propagate through historical dependencies, but only reopen actionable work.
  const actionable = features.filter(item => affected.has(item.id) && !['cancelled', 'cancel_requested'].includes(item.state))
  return { featureIds: actionable.map(item => item.id).sort(), artifactIds: [...artifacts].sort() }
}
export function metricsFor(state: LifecycleState, projectId: string, features: FeatureRecord[], now: string): Record<string, number | null> {
  const work = features.filter(item => item.projectId === projectId), accepted = work.filter(item => item.acceptances.some(record => !record.invalidatedAt)), delivered = work.filter(item => item.results.length)
  const attention = Object.values(state.attention).filter(item => item.projectId === projectId), usage = Object.values(state.usage).filter(item => item.projectId === projectId)
  const cost = usage.reduce((sum, item) => sum + item.costMicros, 0)
  const durations = accepted.map(item => Date.parse(item.acceptances.find(record => !record.invalidatedAt)!.acceptedAt) - Date.parse(item.createdAt))
  const overhead=Object.values(state.costs??{}).filter(item=>item.projectId===projectId).reduce((sum,item)=>sum+item.costMicros,0)
  const outcomes=Object.values(state.outcomeObservations??{}).filter(item=>item.projectId===projectId)
  const billing=Object.values(state.billing??{}).filter(item=>item.projectId===projectId&&item.state==='matched'),billingAdjustment=billing.reduce((sum,item)=>sum+item.actualCostMicros-item.meterCostMicros,0)
  return { reconciledCostMicros:billing.reduce((sum,item)=>sum+item.actualCostMicros,0),billingVarianceMicros:billingAdjustment,totalCostMicros:cost+overhead+billingAdjustment,totalCostPerAcceptedMicros:accepted.length?(cost+overhead+billingAdjustment)/accepted.length:null,productOutcomesMet:outcomes.filter(item=>item.result==='met').length,productOutcomesMissed:outcomes.filter(item=>item.result==='missed').length,productOutcomesInsufficient:outcomes.filter(item=>item.result==='insufficient').length, features: work.length, accepted: accepted.length, acceptanceRate: delivered.length ? accepted.length / delivered.length : null, firstPassAcceptanceRate: accepted.length ? accepted.filter(item => !item.reviewChanges?.length).length / accepted.length : null, escapedDefects: Object.values(state.defects).filter(item => item.projectId === projectId).length, seniorMinutes: attention.reduce((sum,item) => sum + item.minutes,0), interventions: attention.length, costMicros: cost, costPerAcceptedMicros: accepted.length ? cost / accepted.length : null, meanDeliveryHours: durations.length ? durations.reduce((sum,value) => sum + value,0) / durations.length / 3_600_000 : null, reworkRounds: work.reduce((sum,item) => sum + (item.reviewChanges?.length ?? 0) + Math.max(0,item.scopes.length - 1),0), memoryResolvedQuestions: Object.values(state.memoryResolutions).filter(item => item.projectId === projectId).length, totalQuestions: work.reduce((sum,item) => sum + item.clarifications.length,0), operatingObservations: Object.values(state.feedback).filter(item => item.projectId === projectId).length, ageHours: work.length ? (Date.parse(now) - Math.min(...work.map(item => Date.parse(item.createdAt)))) / 3_600_000 : 0 }
}
