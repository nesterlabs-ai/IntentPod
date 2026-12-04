import { createHash } from 'node:crypto'
export * from './memory.js'
export * from './lifecycle.js'
import { validateTeam, validateTeamPolicy, type DeliveryArtifact, type TeamMember, type TeamPolicy } from './lifecycle.js'

export const DELIVERY_SCHEMA_VERSION = 1
export { canonicalJson, DeliveryError, requiredText } from '@nester/memory'
import { canonicalJson, DeliveryError, requiredText } from '@nester/memory'
export type WorkState = 'awaiting_approval' | 'ready' | 'running' | 'blocked' | 'in_review' | 'accepted' | 'released' | 'pause_requested' | 'paused' | 'cancel_requested' | 'cancelled'
export type DeliveryAction = 'read' | 'propose' | 'approve' | 'implement' | 'review' | 'release' | 'control'
export interface EvidenceReference { id: string; source: string; url?: string; revision?: string; quote?: string }
export interface RepositoryBinding { url: string; baseBranch: string; baseRevision?: string; workspacePath?: string; localPath?: string }
export interface ProjectBinding {
  id: string
  name: string
  board: { provider: string; workspaceId: string; projectId: string; connectionId?: string; syncDelivery?:boolean }
  repository: RepositoryBinding
  execution: { profile: string; maxRuntimeSeconds: number; maxRetries: number; isolation?: 'shared' | 'container' }
  communication: { provider: string; channelId: string; telegramChat?: { botId: string; chatId: string } }
  /** Explicit current membership for the built-in Pod board. External boards retain their own authority. */
  memberIds?: string[]
  approverIds: string[]
  reviewerIds: string[]
  releaseApproverIds: string[]
  policyRevision: string
  evaluation?: {revision:string;command:string[];checksPath:string;environment:string;timeoutSeconds:number;metric:string;direction:'increase'|'decrease';minimumSamples:number}
  verification?: { revision:string; command:string[]; checksPath:string; environment:string; timeoutSeconds:number }
  team?: TeamMember[]
  approvalMode?: TeamPolicy['approvalMode']
  teamPolicy?: TeamPolicy
}
export interface FeatureScope {
  title: string
  description: string
  acceptanceCriteria: string[]
  sources: EvidenceReference[]
  artifactReferences?: EvidenceReference[]
  dependencies?: string[]
  constraints?: string[]
  repositoryRevision?: string
  artifacts?: DeliveryArtifact[]
  proposalKey?:string
  outcomeTargets?: import('./lifecycle.js').OutcomeTarget[]
  requiredRole?: TeamMember['role']
}
export interface ScopeRevision { revision: number; hash: string; scope: FeatureScope; createdAt: string }
export interface ApprovalRecord { id: string; actorId: string; scopeHash: string; policyRevision: string; approvedAt: string; invalidatedAt?: string }
export interface Assignment {
  projectCardId?:string
  confirmedStoppedAt?:string
  dependencyRevisions?: Array<{featureId:string;codeRevision:string}>
  id: string
  projectId: string
  featureId: string
  boardTaskId: string
  scopeHash: string
  scope: FeatureScope
  repository: RepositoryBinding
  profile: string
  maxRuntimeSeconds: number
  maxRetries: number
  generation: number
  createdAt: string
  externalTaskId?: string
  invalidatedAt?: string
  memberId?: string
  model?: string
  provider?: string
  maxCostMicros?: number
  isolation?: 'shared' | 'container'
  phase?: 'implementation' | 'review'
  role?: TeamMember['role']
  reviewOf?: { assignmentId:string; codeRevision:string; stage:string }
  completedAt?:string
  hermesTaskId?:string
  observedState?:ExecutionStatus['state']
  observedAt?:string
  access?: import('./lifecycle.js').AccessGrant
}
export interface ExecutionReceipt { assignmentId: string; externalTaskId: string; state: string }
export interface ExecutionCheck { name: string; passed: boolean; evidence: string }
export interface ExecutionResult {
  assignmentId: string
  codeRevision: string
  environment: string
  checks: ExecutionCheck[]
  artifactUrls: string[]
  limitations: string[]
  implementerId: string
  completedAt?: string
  review?: { scopeHash:string; codeRevision:string; recommendation:'accept'|'changes'; criteria:Array<{criterion:string;passed:boolean;evidence:string}>; findings:string[] }
  usage?: { costMicros: number; inputTokens: number; outputTokens: number; evidence: EvidenceReference }
  /** Technical choices the implementer made, reported with the result. Evidence for lessons; never authority. */
  decisions?: DecisionNote[]
}
/** One technical choice: what was tried, what was chosen and why. */
export interface DecisionNote { topic: string; tried: string[]; chosen: string; reason: string }
/** Bounds an implementer's reported decisions. They are untrusted evidence, so their shape is checked exactly. */
export function validateDecisions(value: unknown): asserts value is DecisionNote[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 10) throw new DeliveryError('invalid_decisions', 'result.decisions must list at most 10 decisions', 400)
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new DeliveryError('invalid_decisions', 'each decision must be an object', 400)
    const extra = Object.keys(item).filter((key) => !['topic', 'tried', 'chosen', 'reason'].includes(key))
    if (extra.length) throw new DeliveryError('invalid_decisions', 'a decision has only topic, tried, chosen and reason', 400)
    requiredText(item.topic, 'decision.topic', 300); requiredText(item.chosen, 'decision.chosen', 500); requiredText(item.reason, 'decision.reason', 2000)
    if (!Array.isArray(item.tried) || item.tried.length > 10) throw new DeliveryError('invalid_decisions', 'decision.tried must list at most 10 alternatives', 400)
    for (const tried of item.tried) requiredText(tried, 'decision.tried', 500)
  }
}
export interface ExecutionStatus {
  hermesTaskId?:string
  assignmentId: string
  externalTaskId: string
  state: 'queued' | 'running' | 'blocked' | 'in_review' | 'completed' | 'failed' | 'paused' | 'cancelled'
  result?: ExecutionResult
  questions?: Array<{ id: string; question: string }>
  notes?: Array<{id:string;body:string}>
  error?: string
  usage?: ExecutionResult['usage']
}
export interface ExecutionControlResult { state: 'paused' | 'cancelled' | 'running' | 'pending' | 'unknown' }
export interface AcceptanceEvidence {
  codeRevision: string
  environment: string
  criteria: Array<{ criterion: string; passed: boolean; evidence: string }>
  summary: string
}
export interface AcceptanceRecord extends AcceptanceEvidence { delegatedBy?:string;policyRevision?:string; actorId: string; scopeHash: string; acceptedAt: string; invalidatedAt?: string }
export interface ReleaseEvidence {
  codeRevision: string
  environment: string
  deploymentUrl: string
  rollbackReference: string
  operatingChecks: ExecutionCheck[]
}
export interface ReleaseRecord extends ReleaseEvidence { actorId: string; scopeHash: string; releasedAt: string; invalidatedAt?: string }
export interface DeliveryOutcome {
  id: string
  projectId: string
  featureId: string
  scopeHash: string
  kind: 'accepted' | 'released' | 'rejected' | 'review_changes' | 'clarification_resolved' | 'scope_changed'
  actorId: string
  occurredAt: string
  codeRevision?: string
  sources: EvidenceReference[]
  details: Record<string, unknown>
  knowledgeStatus: 'pending' | 'acknowledged'
  acknowledgedBy?: string
  acknowledgedAt?: string
}
export interface ClarificationRecord {
  id: string
  assignmentId: string
  featureId: string
  scopeHash: string
  question: string
  createdAt: string
  expiresAt: string
  answeredBy?: string
  answer?: string
  answeredAt?: string
  deliveredAt?: string
  evidence?: EvidenceReference[]
}
export interface FeatureRecord {
  startAuthorization?: {actorId:string;scopeHash:string;policyRevision:string;digest:string;prerequisites:Array<{id:string;scopeHash:string}>}
  hermesStateVersion?:number
  replacedByPlanId?:string
  hermesMirrorRequired?:boolean
  hermesCardId?:string
  plan?: {id:string; title:string; phase:string; key:string; queuedBy?:string; queuedPolicyRevision?:string; buildDigest?:string; dispatchDigest?:string}
  id: string
  projectId: string
  boardTaskId?: string
  boardRevision?: string
  boardFingerprint?: string
  boardConflictFingerprint?: string
  lastFollowUpAt?: string
  state: WorkState
  currentScopeHash: string
  scopes: ScopeRevision[]
  approvals: ApprovalRecord[]
  assignmentIds: string[]
  results: ExecutionResult[]
  acceptances: AcceptanceRecord[]
  releases: ReleaseRecord[]
  clarifications: ClarificationRecord[]
  reviewChanges?: Array<{ id: string; actorId: string; scopeHash: string; codeRevision: string; feedback: string; createdAt: string }>
  rejection?: { actorId: string; scopeHash: string; reason: string; rejectedAt: string }
  createdAt: string
  updatedAt: string
  lastError?: string
  impactIds?: string[]
}
/** projectId is the logical ProjectBinding.id; adapters validate physical provider identity. */
export interface BoardTask { id: string; projectId: string; title: string; description: string; state?: string; revision?: string; url?: string; assigneeId?:string|null; dependencyTaskIds?:string[];iterationId?:string|null }
export interface BoardAdapter {
  syncDelivery?(input:{project:ProjectBinding;taskId:string;assigneeId?:string;dependencyTaskIds:string[];iterationId?:string;correlationId:string}):Promise<BoardTask>
  ensureIteration?(input:{project:ProjectBinding;id:string;title:string;startsAt:string;endsAt:string;correlationId:string}):Promise<{id:string}>
  getContext?(input: { project: ProjectBinding; actorId: string; requireComplete?: boolean }): Promise<Array<EvidenceReference & { text: string; projectId: string }>>
  getTask(input: { project: ProjectBinding; taskId: string }): Promise<BoardTask | null>
  createTask(input: { project: ProjectBinding; scope: FeatureScope; correlationId: string; scopeHash: string }): Promise<BoardTask>
  addComment(input: { project: ProjectBinding; taskId: string; body: string; correlationId: string }): Promise<void>
  updateTask(input: { project: ProjectBinding; taskId: string; state: WorkState; expectedRevision?: string; correlationId: string }): Promise<BoardTask | void>
  checkAccess(input: { project: ProjectBinding; actorId: string; action: DeliveryAction }): Promise<boolean>
}
export interface CodeChanges { baseRevision:string; codeRevision:string; diff:string; truncated:boolean }
export interface WorkspaceComment { id:string; projectId:string; featureId:string; scopeHash:string; actorId:string; body:string; createdAt:string }
export interface HermesPlanCard {featureId:string;title:string;description:string;dependencies:string[]}
export interface ExecutionAdapter {
  reservePlan?(projectId:string,cards:HermesPlanCard[]):Promise<Record<string,string>>
  observePlanCard?(projectId:string,featureId:string,taskId:string,status:string,version:number):Promise<void>
  changes?(input:{assignmentId:string;codeRevision:string}):Promise<CodeChanges>
  comment?(input:{assignmentId:string;externalTaskId:string;commentId:string;body:string;actorId:string}):Promise<void>
  resolveBase?(project: ProjectBinding): Promise<string>
  submit(assignment: Assignment): Promise<ExecutionReceipt>
  find(assignmentId: string): Promise<ExecutionReceipt | null>
  status(input: { assignmentId: string; externalTaskId: string }): Promise<ExecutionStatus>
  answer(input: { assignmentId: string; externalTaskId: string; clarificationId: string; answer: string; actorId: string }): Promise<void>
  control(input: { assignmentId: string; externalTaskId: string; action: 'pause' | 'resume' | 'cancel'; reason: string }): Promise<ExecutionControlResult>
  evaluate?(input:{projectId:string;id:string;baseline:string;candidate:string}):Promise<{baseline:number;candidate:number;metric:string;environment:string;passed:boolean;evidence:EvidenceReference[]}>
  verify?(input:{assignmentId:string;codeRevision:string;criteria:string[]}):Promise<AcceptanceEvidence>
  requestChanges?(input: { assignmentId: string; externalTaskId: string; reviewId: string; feedback: string; actorId: string }): Promise<void>
}
export interface CommunicationMessage {
  id: string
  projectId: string
  channelId: string
  kind: 'approval' | 'clarification' | 'progress' | 'acceptance' | 'release' | 'blocker'
  text: string
  featureId: string
  scopeHash: string
  taskUrl?: string
  interactionId?: string
  expiresAt?: string
}
export interface CommunicationReceipt { id: string; channelId: string; externalMessageId: string }
export interface CommunicationAdapter { send(message: CommunicationMessage): Promise<CommunicationReceipt> }

export function validateEvidenceReference(source: EvidenceReference): EvidenceReference {
  return { id: requiredText(source?.id, 'source.id', 500), source: requiredText(source?.source, 'source.source', 500), ...(source.url !== undefined ? { url: requiredText(source.url, 'source.url', 2000) } : {}), ...(source.revision !== undefined ? { revision: requiredText(source.revision, 'source.revision', 500) } : {}), ...(source.quote !== undefined ? { quote: requiredText(source.quote, 'source.quote', 20_000) } : {}) }
}
export function scopeHash(scope: FeatureScope): string {
  return createHash('sha256').update(JSON.stringify({
    title: scope.title, description: scope.description, acceptanceCriteria: scope.acceptanceCriteria,
    sources: scope.sources.map(({ id, source, url, revision, quote }) => ({ id, source, url, revision, quote })),
    artifactReferences: scope.artifactReferences ?? [], dependencies: scope.dependencies ?? [], constraints: scope.constraints ?? [], repositoryRevision: scope.repositoryRevision,
    ...(scope.outcomeTargets ? { outcomeTargets: scope.outcomeTargets } : {}), ...(scope.artifacts ? { artifacts: scope.artifacts } : {}), ...(scope.requiredRole ? { requiredRole: scope.requiredRole } : {})
  })).digest('hex')
}
export function validateScope(value: unknown): FeatureScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DeliveryError('invalid_input', 'scope must be an object', 400)
  const scope = value as FeatureScope
  requiredText(scope.title, 'scope.title', 500); requiredText(scope.description, 'scope.description')
  if (!Array.isArray(scope.acceptanceCriteria) || !scope.acceptanceCriteria.length || scope.acceptanceCriteria.length > 100) throw new DeliveryError('invalid_input', 'scope.acceptanceCriteria must contain 1–100 criteria', 400)
  scope.acceptanceCriteria.forEach((item) => requiredText(item, 'acceptance criterion', 4000))
  if (new Set(scope.acceptanceCriteria.map((item) => item.trim())).size !== scope.acceptanceCriteria.length) throw new DeliveryError('invalid_input', 'acceptance criteria must be unique', 400)
  if (!Array.isArray(scope.sources) || !scope.sources.length || scope.sources.length > 100) throw new DeliveryError('missing_evidence', 'scope.sources must identify the originating evidence', 400)
  for (const source of scope.sources) { requiredText(source?.id, 'source.id', 500); requiredText(source?.source, 'source.source', 500) }
  if (scope.artifactReferences !== undefined && (!Array.isArray(scope.artifactReferences) || scope.artifactReferences.length > 100)) throw new DeliveryError('invalid_input', 'artifactReferences must be a bounded reference array', 400)
  for (const field of ['dependencies', 'constraints'] as const) if (scope[field] !== undefined && (!Array.isArray(scope[field]) || scope[field]!.length > 100 || scope[field]!.some((item) => typeof item !== 'string' || !item.trim()))) throw new DeliveryError('invalid_input', `scope.${field} must be a text array`, 400)
  if (scope.repositoryRevision !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(scope.repositoryRevision)) throw new DeliveryError('invalid_input', 'scope.repositoryRevision must identify a full commit hash', 400)
  const reference = validateEvidenceReference
  if (scope.artifacts !== undefined) {
    if (!Array.isArray(scope.artifacts) || scope.artifacts.length > 100 || new Set(scope.artifacts.map(item => item.id)).size !== scope.artifacts.length) throw new DeliveryError('invalid_artifacts', 'artifacts need unique IDs', 400)
    for (const artifact of scope.artifacts) {
      for (const field of ['id','revision','title','authorId','content'] as const) requiredText(artifact?.[field], `artifact.${field}`, field === 'content' ? 40_000 : 500)
      if (!['design','plan','contract','rule','test','release'].includes(artifact.kind) || artifact.proposal !== true || !Array.isArray(artifact.dependsOn) || artifact.dependsOn.length > 100 || artifact.dependsOn.some(id => typeof id !== 'string' || !id.trim()) || !Array.isArray(artifact.sources) || !artifact.sources.length) throw new DeliveryError('invalid_artifacts', 'artifact proposals require typed content, sources and dependency IDs', 400)
      artifact.sources.forEach(reference)
    }
  }
  if(scope.outcomeTargets!==undefined){
    if(!Array.isArray(scope.outcomeTargets)||scope.outcomeTargets.length>30||new Set(scope.outcomeTargets.map(item=>item.id)).size!==scope.outcomeTargets.length)throw new DeliveryError('invalid_outcome_targets','provide bounded unique operating targets',400)
    for(const item of scope.outcomeTargets){for(const field of ['id','metric','unit'] as const)requiredText(item[field],`outcome.${field}`,200);if(!Number.isFinite(item.baseline)||!Number.isFinite(item.target)||!['increase','decrease'].includes(item.direction)||!Number.isSafeInteger(item.minimumSamples)||item.minimumSamples<1)throw new DeliveryError('invalid_outcome_targets','targets require finite values, direction and minimum sample size',400)}
  }
  if (scope.requiredRole && !['product','lead','architect','developer','researcher','operations','security','reviewer'].includes(scope.requiredRole)) throw new DeliveryError('invalid_role', 'unsupported required role', 400)
  const clean: FeatureScope = { title: scope.title.trim(), description: scope.description.trim(), acceptanceCriteria: scope.acceptanceCriteria.map((item) => item.trim()), sources: scope.sources.map(reference), ...(scope.artifactReferences ? { artifactReferences: scope.artifactReferences.map(reference) } : {}), ...(scope.dependencies ? { dependencies: scope.dependencies.map((item) => item.trim()) } : {}), ...(scope.constraints ? { constraints: scope.constraints.map((item) => item.trim()) } : {}), ...(scope.repositoryRevision ? { repositoryRevision: scope.repositoryRevision.toLowerCase() } : {}) }
  if (scope.artifacts) clean.artifacts = structuredClone(scope.artifacts)
  if(scope.outcomeTargets)clean.outcomeTargets=structuredClone(scope.outcomeTargets)
  if (scope.requiredRole) clean.requiredRole = scope.requiredRole
  if (Buffer.byteLength(JSON.stringify(clean), 'utf8') > 80 * 1024) throw new DeliveryError('scope_context_too_large', 'scope context exceeds 80 KiB; split the feature or reference larger artifacts', 413)
  return clean
}
export function validateProject(value: ProjectBinding): ProjectBinding {
  requiredText(value?.id, 'project.id', 200); requiredText(value?.name, 'project.name', 500)
  if (['__proto__', 'constructor', 'prototype'].includes(value.id)) throw new DeliveryError('invalid_input', 'project.id is reserved', 400)
  if(value.approvalMode!==undefined&&!['scope','four_gates'].includes(value.approvalMode))throw new DeliveryError('invalid_approval_mode','Choose scope or four-gate approval.',400)
  requiredText(value?.board?.provider, 'board.provider', 100); requiredText(value?.board?.workspaceId, 'board.workspaceId', 200); requiredText(value?.board?.projectId, 'board.projectId', 200)
  if (value.board.connectionId !== undefined && (typeof value.board.connectionId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value.board.connectionId))) throw new DeliveryError('invalid_input', 'board.connectionId must be a bounded safe connection identifier', 400)
  requiredText(value?.repository?.url, 'repository.url', 2000); requiredText(value?.repository?.baseBranch, 'repository.baseBranch', 200)
  if(value.repository.localPath!==undefined&&(typeof value.repository.localPath!=='string'||!value.repository.localPath.startsWith('/')||value.repository.localPath!==value.repository.url||/[\r\n\0]/.test(value.repository.localPath)||value.repository.workspacePath!==`/workspaces/${value.id}`))throw new DeliveryError('invalid_input','local projects require their managed absolute working path and project workspace',400)
  if (value?.repository?.baseRevision !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value.repository.baseRevision)) throw new DeliveryError('invalid_input', 'repository.baseRevision must pin a full commit hash when configured', 400)
  requiredText(value?.execution?.profile, 'execution.profile', 200)
  if(value.board.syncDelivery!==undefined&&typeof value.board.syncDelivery!=='boolean')throw new DeliveryError('invalid_board_policy','native delivery synchronization must be explicit',400)
  for(const kind of ['verification','evaluation'] as const){const v=value[kind];if(!v)continue
    if(!/^[0-9a-f]{64}$/.test(v.revision)||typeof v.environment!=='string'||!v.environment.trim()||v.environment.length>500||!Array.isArray(v.command)||!v.command.length||v.command.length>40||v.command.some(x=>typeof x!=='string'||!x||x.length>4000)||v.checksPath!==`/etc/nesterai/checks/${value.id}`||!/^[a-zA-Z0-9_-]+$/.test(value.id)||!Number.isInteger(v.timeoutSeconds)||v.timeoutSeconds<1||v.timeoutSeconds>3600)throw new DeliveryError('invalid_'+kind,'configure checksum-pinned project checks, an environment and a bounded command',400)
  }
  if(value.evaluation&&(!['increase','decrease'].includes(value.evaluation.direction)||typeof value.evaluation.metric!=='string'||!value.evaluation.metric.trim()||value.evaluation.metric.length>500||!Number.isSafeInteger(value.evaluation.minimumSamples)||value.evaluation.minimumSamples<1))throw new DeliveryError('invalid_evaluation','evaluation needs a metric, direction and positive sample minimum',400)
  if(value?.execution?.isolation!==undefined&&!['shared','container'].includes(value.execution.isolation))throw new DeliveryError('invalid_isolation','select shared or container execution',400)
  if (!Number.isSafeInteger(value?.execution?.maxRuntimeSeconds) || value.execution.maxRuntimeSeconds < 1 || value.execution.maxRuntimeSeconds > 86400) throw new DeliveryError('invalid_input', 'execution.maxRuntimeSeconds must be between 1 and 86400', 400)
  if (!Number.isSafeInteger(value?.execution?.maxRetries) || value.execution.maxRetries < 0 || value.execution.maxRetries > 20) throw new DeliveryError('invalid_input', 'execution.maxRetries must be between 0 and 20', 400)
  requiredText(value?.communication?.provider, 'communication.provider', 100); requiredText(value?.communication?.channelId, 'communication.channelId', 200)
  if(['telegram','whatsapp'].includes(value.communication.provider)&&!new RegExp(`^${value.communication.provider}:[A-Za-z0-9_-]{1,80}$`).test(value.communication.channelId))throw new DeliveryError('invalid_communication_route','Use a named destination matching the selected messaging provider.',400)
  if(value.communication.telegramChat!==undefined){const chat=value.communication.telegramChat;if(value.communication.provider!=='telegram'||value.communication.channelId!==`telegram:${value.id}`||!chat||Object.keys(chat).some(key=>!['botId','chatId'].includes(key))||typeof chat.botId!=='string'||!/^\d{1,30}$/.test(chat.botId)||typeof chat.chatId!=='string'||!/^[1-9][0-9]{0,15}$/.test(chat.chatId))throw new DeliveryError('invalid_communication_route','Select a connected bot and private chat for this project.',400)}
  for (const field of ['approverIds', 'reviewerIds', 'releaseApproverIds'] as const) {
    if (!Array.isArray(value[field]) || value[field].length>100 || value[field].some((item) => typeof item !== 'string' || !item.trim())) throw new DeliveryError('invalid_input', `${field} must be a list of authorized actor IDs; it may be empty until configured`, 400)
  }
  if(value.board.provider==='pod'){
    if(value.board.connectionId||value.board.workspaceId!=='intentpod'||value.board.projectId!==value.id||value.board.syncDelivery)throw new DeliveryError('invalid_pod_board','Pod projects use their own canonical task records',400)
    if(!Array.isArray(value.memberIds)||value.memberIds.length>500||new Set(value.memberIds).size!==value.memberIds.length||value.memberIds.some(id=>!/^member:[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(id)||id!==id.toLowerCase()))throw new DeliveryError('invalid_members','Pod members must be distinct canonical member email identities',400)
    if([...value.approverIds,...value.reviewerIds,...value.releaseApproverIds,...(value.teamPolicy?.customerActorIds??[])].some(id=>!value.memberIds!.includes(id)))throw new DeliveryError('invalid_members','Every project role must belong to a current Pod member',400)
  }else if(value.memberIds!==undefined)throw new DeliveryError('invalid_members','External boards manage their own project membership',400)
  requiredText(value.policyRevision, 'policyRevision', 200)
  if (value.team !== undefined) validateTeam(value.team)
  if (value.teamPolicy !== undefined) validateTeamPolicy(value.teamPolicy)
  for(const delegation of [value.teamPolicy?.review,value.teamPolicy?.learning])if(delegation&&(!value.reviewerIds.includes(delegation.delegatedBy)||value.teamPolicy?.customerActorIds.includes(delegation.delegatedBy)))throw new DeliveryError('invalid_delegation','delegate must be a configured internal reviewer',400)
  if(value.teamPolicy?.review&&(value.execution.isolation!=='container'||value.teamPolicy.approvalMode!=='four_gates'||!value.team?.length||value.teamPolicy.review.stages.some(role=>!value.team!.some(member=>member.enabled&&member.role===role))))throw new DeliveryError('invalid_review_policy','autonomous review requires isolated four-gate execution and enabled specialists',400)
  if(value.teamPolicy?.review?.automaticAcceptance&&!value.verification)throw new DeliveryError('invalid_review_policy','automatic acceptance requires independent checks',400)
  if(value.teamPolicy?.learning?.automaticEvaluation&&!value.evaluation)throw new DeliveryError('invalid_learning_policy','automatic evaluation requires independent checks',400)
  return structuredClone(value)
}
