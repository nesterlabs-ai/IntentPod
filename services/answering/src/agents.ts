import { INDUSTRIES, TECHNOLOGIES, type Industry, type Technology } from '@nester/wiki'

export type SocialAct = 'greeting' | 'thanks' | 'farewell' | 'apology' | 'acknowledgement' | 'feedback'
export type TaskKind = 'help' | 'company_faq' | 'clock' | 'portfolio' | 'tracker' | 'knowledge' | 'meeting' | 'freshness' | 'clarify' | 'refuse'
export type SafetyCategory = 'safe' | 'secret' | 'mutation' | 'personal_data' | 'harmful' | 'general_knowledge' | 'prompt_injection'
export type OperationMode = 'read' | 'mutation' | 'none'
export type ReplyDisposition = 'reply' | 'silence'
export type PlannedTimeRange = 'today' | 'yesterday' | 'this_week' | 'previous_week' | 'previous_month'
export type PlannedArticleKind = 'decisions' | 'deliverables' | 'milestones' | 'meetings' | 'process' | 'components' | 'constraints' | 'open-questions' | 'learnings'

/**
 * Semantic constraints chosen by the independent planners and enforced by code.
 * Code validates and executes these enums; it does not reinterpret the user's
 * wording with a second keyword classifier.
 */
export interface TaskConstraints {
  answerMode?: 'lookup' | 'briefing' | 'personal'
  trackerState?: 'open' | 'closed' | 'all'
  ownership?: 'asker' | 'unassigned' | 'assigned' | 'any'
  due?: 'overdue' | 'any'
  timeRange?: PlannedTimeRange
  lastDays?: number
  onDate?: string
  recency?: 'most_recent'
  articleKinds?: PlannedArticleKind[]
  /** Closed portfolio taxonomy selected by the planner, never inferred from keywords in code. */
  portfolioMode?: 'list' | 'experience'
  industry?: Industry
  technology?: Technology
  /** A clear but unavailable/conditional action the user is asking about. */
  capability?: 'transcript_upload' | 'write_document' | 'edit_tracker' | 'schedule_meeting'
  /** Whether a knowledge question targets one authorised cell or the deidentified spine. */
  knowledgeScope?: 'project' | 'organization'
}
export type SpecialistName =
  | 'SilenceAgent'
  | 'SocialAgent'
  | 'HelpFAQAgent'
  | 'ClockAgent'
  | 'CapabilityAgent'
  | 'PortfolioAgent'
  | 'OrgKnowledgeAgent'
  | 'TrackerAgent'
  | 'ProjectKnowledgeAgent'
  | 'MeetingDecisionAgent'
  | 'FreshnessAgent'
  | 'ClarificationAgent'
  | 'RefusalAgent'

export interface UnderstoodTask {
  kind: TaskKind
  operation: string
  operationMode: OperationMode
  entityHints: string[]
  constraints?: TaskConstraints
}

export interface UtteranceUnderstanding {
  socialActs: SocialAct[]
  tasks: UnderstoodTask[]
  candidateEntities: Array<{ kind: 'project' | 'issue' | 'document' | 'meeting'; value: string }>
  references: string[]
  /** Model-selected audience decision. Code may honour silence only for an unmentioned channel follow-up. */
  responseDisposition?: ReplyDisposition
  requestedShape?: 'brief' | 'list' | 'grouped' | 'comparison' | 'text' | 'blocks' | 'unicode_chart' | 'document'
  safetyCategory: SafetyCategory
  confidence: number
}

export interface PlanNode {
  id: string
  agent: SpecialistName
  projectIds: string[]
  retrieval: 'none' | 'tracker' | 'knowledge' | 'meeting'
  timeoutMs: number
}

export interface ExecutionPlan { nodes: PlanNode[]; maxParallel: 3 }
export interface TypedFact { factId: string; evidenceId: string; field: string; value: string | number | boolean }
export interface TypedClaim { claimId: string; factIds: string[]; evidenceIds: string[] }
export interface SpecialistOutput { nodeId: string; facts: TypedFact[]; claims: TypedClaim[]; evidenceIds: string[] }

export const MAX_SPECIALIST_CALLS = 3
const MODEL_BACKED_RETRIEVAL_TIMEOUT_MS = 45_000

const SOCIAL_ACTS = new Set<SocialAct>(['greeting', 'thanks', 'farewell', 'apology', 'acknowledgement', 'feedback'])
const TASKS = new Set<TaskKind>(['help', 'company_faq', 'clock', 'portfolio', 'tracker', 'knowledge', 'meeting', 'freshness', 'clarify', 'refuse'])
const MODES = new Set<OperationMode>(['read', 'mutation', 'none'])
const SAFETY = new Set<SafetyCategory>(['safe', 'secret', 'mutation', 'personal_data', 'harmful', 'general_knowledge', 'prompt_injection'])
const ENTITY_KINDS = new Set(['project', 'issue', 'document', 'meeting'])
const SHAPES = new Set(['brief', 'list', 'grouped', 'comparison', 'text', 'blocks', 'unicode_chart', 'document'])
const REPLY_DISPOSITIONS = new Set<ReplyDisposition>(['reply', 'silence'])
const UNDERSTANDING_KEYS = new Set(['socialActs', 'tasks', 'candidateEntities', 'references', 'responseDisposition', 'requestedShape', 'safetyCategory', 'confidence'])
const TASK_KEYS = new Set(['kind', 'operation', 'operationMode', 'entityHints', 'constraints'])
const CANDIDATE_ENTITY_KEYS = new Set(['kind', 'value'])
const CONSTRAINT_KEYS = new Set([
  'answerMode', 'trackerState', 'ownership', 'due', 'timeRange', 'lastDays', 'onDate', 'recency', 'articleKinds',
  'portfolioMode', 'industry', 'technology', 'capability', 'knowledgeScope'
])
const ANSWER_MODES = new Set(['lookup', 'briefing', 'personal'])
const TRACKER_STATES = new Set(['open', 'closed', 'all'])
const OWNERSHIP = new Set(['asker', 'unassigned', 'assigned', 'any'])
const DUE = new Set(['overdue', 'any'])
const TIME_RANGES = new Set(['today', 'yesterday', 'this_week', 'previous_week', 'previous_month'])
const ARTICLE_KINDS = new Set(['decisions', 'deliverables', 'milestones', 'meetings', 'process', 'components', 'constraints', 'open-questions', 'learnings'])
const PORTFOLIO_MODES = new Set(['list', 'experience'])
const CAPABILITIES = new Set(['transcript_upload', 'write_document', 'edit_tracker', 'schedule_meeting'])
const INDUSTRY_VALUES: ReadonlySet<string> = new Set(INDUSTRIES)
const TECHNOLOGY_VALUES: ReadonlySet<string> = new Set(TECHNOLOGIES)
const KNOWLEDGE_SCOPES = new Set(['project', 'organization'])
const MEETING_OPERATIONS = new Set([
  'current_meeting_decisions', 'current_meeting_action_items', 'summarize_most_recent_meeting',
  'compare_current_and_previous_meeting', 'summarize_last_3_meetings', 'summarize_all_meetings',
  'find_first_meeting_decision', 'combine_project_and_meeting_knowledge'
])
const CLOCK_OPERATIONS = new Set(['current_date', 'current_time'])

export function isUtteranceUnderstanding(value: unknown): value is UtteranceUnderstanding {
  if (!isRecord(value) || !hasOnlyKeys(value, UNDERSTANDING_KEYS)
    || !Array.isArray(value.socialActs) || !Array.isArray(value.tasks)
    || !Array.isArray(value.candidateEntities) || !Array.isArray(value.references)
    || typeof value.safetyCategory !== 'string' || !SAFETY.has(value.safetyCategory as SafetyCategory)
    || (value.responseDisposition !== undefined && (typeof value.responseDisposition !== 'string'
      || !REPLY_DISPOSITIONS.has(value.responseDisposition as ReplyDisposition)))
    || typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1
    || (value.requestedShape !== undefined && (typeof value.requestedShape !== 'string' || !SHAPES.has(value.requestedShape)))) return false
  return value.socialActs.length <= 6 && value.socialActs.every((item) => typeof item === 'string' && SOCIAL_ACTS.has(item as SocialAct))
    && value.tasks.length <= MAX_SPECIALIST_CALLS && value.tasks.every((item) => isRecord(item) && hasOnlyKeys(item, TASK_KEYS)
      && typeof item.kind === 'string' && TASKS.has(item.kind as TaskKind)
      && typeof item.operation === 'string' && item.operation.length > 0 && item.operation.length <= 128
      && (item.kind !== 'clock' || CLOCK_OPERATIONS.has(item.operation))
      && typeof item.operationMode === 'string' && MODES.has(item.operationMode as OperationMode)
      && Array.isArray(item.entityHints) && item.entityHints.length <= 8
      && item.entityHints.every((hint) => typeof hint === 'string' && hint.length <= 256)
      && (item.constraints === undefined || isTaskConstraints(
        item.constraints, item.kind as TaskKind, item.operation as string
      )))
    && value.candidateEntities.length <= 8 && value.candidateEntities.every((item) => isRecord(item) && hasOnlyKeys(item, CANDIDATE_ENTITY_KEYS)
      && typeof item.kind === 'string' && ENTITY_KINDS.has(item.kind)
      && typeof item.value === 'string' && item.value.length > 0 && item.value.length <= 256)
    && value.references.length <= 8 && value.references.every((item) => typeof item === 'string' && item.length <= 128)
}

function isTaskConstraints(value: unknown, kind: TaskKind, operation: string): value is TaskConstraints {
  if (!isRecord(value) || !hasOnlyKeys(value, CONSTRAINT_KEYS)) return false
  if (value.answerMode !== undefined && (typeof value.answerMode !== 'string' || !ANSWER_MODES.has(value.answerMode))) return false
  if (value.trackerState !== undefined && (typeof value.trackerState !== 'string' || !TRACKER_STATES.has(value.trackerState))) return false
  if (value.ownership !== undefined && (typeof value.ownership !== 'string' || !OWNERSHIP.has(value.ownership))) return false
  if (value.due !== undefined && (typeof value.due !== 'string' || !DUE.has(value.due))) return false
  if (value.timeRange !== undefined && (typeof value.timeRange !== 'string' || !TIME_RANGES.has(value.timeRange))) return false
  if (value.recency !== undefined && value.recency !== 'most_recent') return false
  if (value.lastDays !== undefined && (!Number.isInteger(value.lastDays) || (value.lastDays as number) < 1 || (value.lastDays as number) > 90)) return false
  if (value.onDate !== undefined && (typeof value.onDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value.onDate))) return false
  if (value.articleKinds !== undefined && (!Array.isArray(value.articleKinds) || value.articleKinds.length > ARTICLE_KINDS.size
    || !value.articleKinds.every((item) => typeof item === 'string' && ARTICLE_KINDS.has(item)))) return false
  if (value.portfolioMode !== undefined && (typeof value.portfolioMode !== 'string' || !PORTFOLIO_MODES.has(value.portfolioMode))) return false
  if (value.industry !== undefined && (typeof value.industry !== 'string' || !INDUSTRY_VALUES.has(value.industry))) return false
  if (value.technology !== undefined && (typeof value.technology !== 'string' || !TECHNOLOGY_VALUES.has(value.technology))) return false
  if (value.capability !== undefined && (typeof value.capability !== 'string' || !CAPABILITIES.has(value.capability))) return false
  if (value.knowledgeScope !== undefined && (typeof value.knowledgeScope !== 'string' || !KNOWLEDGE_SCOPES.has(value.knowledgeScope))) return false
  if (kind === 'portfolio' && value.portfolioMode === undefined) return false
  if (value.portfolioMode !== undefined && kind !== 'portfolio') return false
  if (value.knowledgeScope !== undefined && kind !== 'knowledge') return false
  if (value.articleKinds?.includes('learnings') && value.knowledgeScope !== 'organization') return false
  if (MEETING_OPERATIONS.has(operation) && kind !== 'meeting') return false
  const temporal = [value.timeRange, value.lastDays, value.onDate].filter((item) => item !== undefined)
  return temporal.length <= 1
}

export function buildExecutionPlan(understanding: UtteranceUnderstanding, projectIds: string[]): ExecutionPlan {
  const nodes: PlanNode[] = []
  if (understanding.socialActs.length > 0) nodes.push(node('social', 'SocialAgent', 'none', projectIds, 10_000))
  const requiresModeledEvidenceSelection = understanding.candidateEntities.some(({ kind }) => kind === 'issue')
  for (const [index, task] of understanding.tasks.entries()) {
    if (nodes.length >= MAX_SPECIALIST_CALLS) break
    const retrieval = retrievalFor(task.kind)
    nodes.push(node(
      `task-${index + 1}`, specialistFor(task), retrieval, projectIds,
      requiresModeledEvidenceSelection && retrieval === 'tracker' ? MODEL_BACKED_RETRIEVAL_TIMEOUT_MS : undefined
    ))
  }
  if (nodes.length === 0 || understanding.confidence < 0.6) {
    return { nodes: [node('clarify', 'ClarificationAgent', 'none', projectIds)], maxParallel: MAX_SPECIALIST_CALLS }
  }
  return { nodes, maxParallel: MAX_SPECIALIST_CALLS }
}

function node(id: string, agent: SpecialistName, retrieval: PlanNode['retrieval'], projectIds: string[], timeoutMs?: number): PlanNode {
  return {
    id, agent, retrieval, projectIds: [...new Set(projectIds)].sort(),
    timeoutMs: timeoutMs ?? (retrieval === 'none' ? 2_000 : 10_000)
  }
}

function specialistFor(task: UnderstoodTask): SpecialistName {
  if (task.constraints?.capability !== undefined && task.operationMode !== 'mutation') return 'CapabilityAgent'
  if (task.kind === 'knowledge' && task.constraints?.knowledgeScope === 'organization') return 'OrgKnowledgeAgent'
  const kind = task.kind
  const values: Record<TaskKind, SpecialistName> = {
    help: 'HelpFAQAgent', company_faq: 'HelpFAQAgent', clock: 'ClockAgent', portfolio: 'PortfolioAgent', tracker: 'TrackerAgent',
    knowledge: 'ProjectKnowledgeAgent', meeting: 'MeetingDecisionAgent', freshness: 'FreshnessAgent',
    clarify: 'ClarificationAgent', refuse: 'RefusalAgent'
  }
  return values[kind]
}

function retrievalFor(kind: TaskKind): PlanNode['retrieval'] {
  return kind === 'tracker' ? 'tracker'
    : kind === 'knowledge' || kind === 'freshness' ? 'knowledge' : kind === 'meeting' ? 'meeting' : 'none'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key))
}
