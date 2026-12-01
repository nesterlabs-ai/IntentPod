import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Record kinds produced by the live Huly backfill and incremental meeting feed. */
export const LIVE_KNOWLEDGE_KINDS = ['project', 'issue', 'document', 'meeting'] as const
export type KnowledgeKind = typeof LIVE_KNOWLEDGE_KINDS[number]

export interface KnowledgeEvidence {
  evidenceId: string
  sourceId: string
  occurredAt: string
  quote: string
  url?: string
  /** Human-facing source name. Immutable IDs remain available for audit only. */
  displayLabel?: string
  /** Grammatical role asserted by a trusted typed producer, never inferred from source prose. */
  semanticRole?: 'declarative'
  trackerFacts?: {
    projectName: string
    totalCount: number
    pendingItems: Array<{
      identifier?: string
      title: string
      status: string
      priority: string
      assignee?: { state: 'assigned'; displayName: string } | { state: 'unassigned' } | { state: 'unresolved' }
      dueDate?: string
    }>
    triageInbox?: {
      measuredAt: string
      staleAfterDays: number
      staleCount: number
      oldestPendingAgeDays: number
    }
  }
  trackerIssueFacts?: {
    projectName: string
    identifier: string
    title: string
    status: string
    priority: string
    assignee: { state: 'assigned'; displayName: string } | { state: 'unassigned' } | { state: 'unresolved' }
    dueDate?: string
  }
  hulyObjectId?: string
  hulyRevision?: string
  hulyTeamspaceId?: string
  hulyProjectId?: string
}

/**
 * Source-declared attributes a question can filter on directly.
 *
 * These already existed inside evidence, where only a lexical scan could reach
 * them: a due date rendered as "Due: 2026-09-02." in prose cannot be compared to
 * today. Lifting them onto the record is what makes "what is overdue" a filter
 * rather than a hopeful term match. Every field is optional and source-declared;
 * nothing here is inferred.
 */
export interface KnowledgeFacets {
  /** Workflow state exactly as the source names it, e.g. an issue status. */
  status?: string
  /** Resolved owner display name, or 'unassigned' when the source says so. */
  assignee?: string
  priority?: string
  /** ISO-8601 calendar date the work is due. */
  dueDate?: string
  /** Stable human-facing identifier, e.g. RETL-1. */
  identifier?: string
  /** ISO-8601 timestamp of the underlying change; the start of the temporal spine. */
  occurredAt?: string
}

export interface KnowledgeRecord {
  id: string
  projectId: string
  allowedPrincipals: string[]
  kind: KnowledgeKind
  title: string
  text: string
  evidence: KnowledgeEvidence[]
  provenance?: KnowledgeProvenance
  facets?: KnowledgeFacets
}

export interface KnowledgeProvenance {
  workspaceId: string
  sourceId: string
  revision: string
  teamspaceId?: string
  documentId?: string
  canonicalUrl: string
  meeting?: {
    occurrenceId: string
    seriesId?: string
    scheduledStart: string
    end: string
    cancelled?: boolean
  }
}

/**
 * Structured narrowing applied before ranking.
 *
 * A filter changes how abstention works. Without one, a weak lexical score means
 * the index has not found an answer and stays silent. With one, the filter itself
 * is the evidence of relevance — "every open issue past its due date" names its
 * result set exactly, and none of those records need contain the word "overdue" —
 * so the score only orders what the filter already selected.
 */
export interface KnowledgeFilter {
  kinds?: KnowledgeKind[]
  /** Case-insensitive status match. */
  status?: string[]
  /** Case-insensitive status exclusion, for "not done" style questions. */
  statusNot?: string[]
  /** Case-insensitive assignee match; 'unassigned' selects unowned work. */
  assignee?: string[]
  /** Select work with or without a resolved assignee without naming a person. */
  hasAssignee?: boolean
  /** Inclusive ISO-8601 date bounds on dueDate. */
  dueBefore?: string
  dueAfter?: string
  hasDueDate?: boolean
  /** ISO-8601 bounds on when the underlying thing happened. */
  occurredAfter?: string
  occurredBefore?: string
  /**
   * Substring the record id must contain, applied before the result limit.
   *
   * Selecting "the newest meeting" by taking the top matches and then keeping
   * the meeting ones fails as soon as a project has more records than the limit:
   * the article is cut before the filter ever sees it. Narrowing first makes the
   * selection independent of how much else the project holds.
   */
  idContains?: string
}

/**
 * Ranking inputs beyond term overlap.
 *
 * Similarity alone is the wrong sort order for a project that meets weekly: ten
 * workshop transcripts share almost all their vocabulary, so the lexical score
 * cannot separate last Tuesday's decision from the one it replaced. Recency
 * breaks that tie using what the source declared, never a guess — a record with
 * no date is ranked on its words alone rather than penalised for silence.
 */
export interface KnowledgeRanking {
  /** ISO-8601 instant treated as now. */
  now: string
  /** Age at which a record's recency bonus has fully decayed. */
  halfLifeDays?: number
  /** Share of the final score recency may contribute, 0 to 1. */
  weight?: number
}

export interface KnowledgeQuery {
  query: string
  projectIds: string[]
  principals: string[]
  limit?: number
  filter?: KnowledgeFilter
  ranking?: KnowledgeRanking
}

/**
 * Seam for semantic retrieval.
 *
 * Nothing implements this yet: embeddings need a vector store, and this host has
 * no room for one. Declaring the shape now keeps the decision to add it a
 * configuration change at the edge rather than a rewrite of the query path.
 */
export interface Embedder {
  embed(text: string): Promise<number[]>
}

export interface KnowledgeSearchResult {
  record: KnowledgeRecord
  score: number
}

export interface KnowledgeEvidenceReference {
  evidenceId: string
  revision?: string
}

export interface KnowledgeEvidenceAuthorizationQuery {
  evidence: KnowledgeEvidenceReference[]
  projectIds: string[]
  principals: string[]
}

export class DerivedKnowledgeIndex {
  private readonly records = new Map<string, KnowledgeRecord>()

  get size(): number { return this.records.size }

  upsert(records: KnowledgeRecord[]): void {
    for (const record of records) {
      validateRecord(record)
      this.records.set(record.id, structuredClone(record))
    }
  }

  remove(ids: string[]): void {
    for (const id of ids) this.records.delete(id)
  }

  snapshot(): KnowledgeRecord[] {
    return [...this.records.values()].map((record) => structuredClone(record))
  }

  search(query: KnowledgeQuery): KnowledgeSearchResult[] {
    const projectIds = new Set(query.projectIds)
    const principals = new Set(query.principals)
    if (projectIds.size === 0 || principals.size === 0) return []
    const terms = tokenize(query.query).filter((term) => !STOP_WORDS.has(term))
    const filter = query.filter
    if (terms.length === 0 && filter === undefined) return []
    const authorised = [...this.records.values()]
      .filter((record) => projectIds.has(record.projectId) && record.allowedPrincipals.some((principal) => principals.has(principal)))
      .filter((record) => matchesFilter(record, filter))
    return authorised
      .map((record) => ({
        record, score: score(record, terms),
        matched: matchedTerms(record, terms) + (titleMatches(record, terms) ? 1 : 0)
      }))
      // A single discriminative term has only one possible lexical signal. For
      // longer questions a lone shared word (for example "project") is too weak
      // to support an answer, so require two distinct words and abstain by
      // default. Distinct is what matters: counting total occurrences instead let
      // one common word repeated often stand in for the words that were actually
      // discriminative. A filter replaces the gate entirely, having already named
      // the result set.
      .filter(({ matched }) => filter !== undefined || matched >= (terms.length === 1 ? 1 : 2))
      .map(({ record, score: lexical }) => ({ record, score: rank(record, lexical, query.ranking) }))
      .sort((left, right) => right.score - left.score || left.record.id.localeCompare(right.record.id))
      .slice(0, query.limit ?? 8)
      .map(({ record, score }) => ({ record: structuredClone(record), score }))
  }

  authoriseEvidence(query: KnowledgeEvidenceAuthorizationQuery): KnowledgeEvidenceReference[] {
    const projectIds = new Set(query.projectIds)
    const principals = new Set(query.principals)
    if (projectIds.size === 0 || principals.size === 0 || query.evidence.length === 0) return []
    const requested = new Map(query.evidence.map((reference) => [evidenceReferenceKey(reference), reference]))
    const authorised = new Set<string>()
    for (const record of this.records.values()) {
      if (!projectIds.has(record.projectId) || !record.allowedPrincipals.some((principal) => principals.has(principal))) continue
      for (const evidence of record.evidence) {
        for (const [referenceKey, reference] of requested) {
          if (reference.evidenceId === evidence.evidenceId
            && (reference.revision === undefined || reference.revision === evidence.hulyRevision)) authorised.add(referenceKey)
        }
      }
    }
    return query.evidence.filter((reference) => authorised.has(evidenceReferenceKey(reference))).map((reference) => structuredClone(reference))
  }
}

export type KnowledgeScope =
  | { kind: 'project'; id: string }
  | { kind: 'series'; id: string }
  | { kind: 'occurrence'; id: string }

export type KnowledgeWindow =
  | { kind: 'all' }
  | { kind: 'last'; count: number }
  | { kind: 'previous'; anchorOccurrenceId: string }

export interface BrokerQuery {
  workspaceId: string
  projectIds: string[]
  principals: string[]
  scope: KnowledgeScope
  query?: string
  window?: KnowledgeWindow
  limit?: number
}

export type BrokerResult = { status: 'ok'; records: KnowledgeRecord[] } | { status: 'abstain' }

/** Deterministic policy/chronology broker for an LLM-selected typed scope. */
export class AuthorizedKnowledgeBroker {
  constructor(private readonly index: Pick<DerivedKnowledgeIndex, 'search'> & Partial<Pick<DerivedKnowledgeIndex, 'snapshot'>>) {}

  /** Authorized lexical retrieval used by specialist agents before evidence leaves the broker. */
  search(query: KnowledgeQuery): KnowledgeSearchResult[] {
    return this.index.search(query)
  }

  retrieve(query: BrokerQuery): BrokerResult {
    if (!this.index.snapshot) return { status: 'abstain' }
    const allowedProjects = new Set(query.projectIds)
    const principals = new Set(query.principals)
    const limit = query.limit ?? 8
    if (!query.workspaceId || allowedProjects.size === 0 || principals.size === 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 8) return { status: 'abstain' }
    const scoped = this.index.snapshot().filter((record) => record.provenance?.workspaceId === query.workspaceId
      && scopeMatches(record, query.scope))
    if (scoped.length === 0) return { status: 'abstain' }

    if (query.scope.kind === 'series' || query.scope.kind === 'occurrence') {
      const chronological = scoped.filter((record) => record.kind === 'meeting' && !record.provenance?.meeting?.cancelled)
        .sort(compareMeetings)
      const selected = selectWindow(chronological, query.window)
      if (!selected || selected.some((record) => !recordAuthorised(record, allowedProjects, principals))) return { status: 'abstain' }
      return { status: 'ok', records: selected.slice(0, limit).map((record) => structuredClone(record)) }
    }

    const authorised = scoped.filter((record) => recordAuthorised(record, allowedProjects, principals))
    const terms = tokenize(query.query ?? '').filter((term) => !STOP_WORDS.has(term))
    const ranked = (terms.length === 0 ? authorised.map((record) => ({ record, score: 0 }))
      : authorised.map((record) => ({ record, score: score(record, terms) })).filter(({ score: value }) => value > 0))
      .sort((left, right) => right.score - left.score || left.record.id.localeCompare(right.record.id))
      .slice(0, limit).map(({ record }) => structuredClone(record))
    return ranked.length > 0 ? { status: 'ok', records: ranked } : { status: 'abstain' }
  }
}

export interface BackfillCheckpoint {
  nextCursor?: string
  completed: boolean
  records?: KnowledgeRecord[]
  sourceVersion?: string
}

export interface BackfillCheckpointStore {
  load(): Promise<BackfillCheckpoint | undefined>
  save(checkpoint: BackfillCheckpoint): Promise<void>
}

export class FileBackfillCheckpointStore implements BackfillCheckpointStore {
  constructor(private readonly path: string) {}

  async load(): Promise<BackfillCheckpoint | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(value) || typeof value.completed !== 'boolean' || (value.nextCursor !== undefined && typeof value.nextCursor !== 'string')) {
        throw new Error('invalid_backfill_checkpoint')
      }
      if (value.records !== undefined && !Array.isArray(value.records)) throw new Error('invalid_backfill_checkpoint')
      if (value.sourceVersion !== undefined && typeof value.sourceVersion !== 'string') throw new Error('invalid_backfill_checkpoint')
      return {
        completed: value.completed,
        ...(value.nextCursor === undefined ? {} : { nextCursor: value.nextCursor }),
        ...(value.records === undefined ? {} : { records: value.records as KnowledgeRecord[] }),
        ...(value.sourceVersion === undefined ? {} : { sourceVersion: value.sourceVersion })
      }
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return undefined
      if (error instanceof Error && error.message === 'invalid_backfill_checkpoint') throw error
      throw new Error('invalid_backfill_checkpoint', { cause: error })
    }
  }

  async save(checkpoint: BackfillCheckpoint): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(checkpoint)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.path)
  }
}

export interface KnowledgeBackfillSource {
  version?: string
  page(cursor?: string): Promise<{ records: KnowledgeRecord[]; nextCursor?: string }>
}

export async function backfillKnowledge(
  source: KnowledgeBackfillSource,
  index: Pick<DerivedKnowledgeIndex, 'upsert'>,
  checkpoints: BackfillCheckpointStore
): Promise<{ indexed: number; completed: boolean }> {
  const loaded = await checkpoints.load()
  const checkpoint = source.version !== undefined && loaded?.sourceVersion !== source.version ? undefined : loaded
  if (checkpoint?.records) index.upsert(checkpoint.records)
  if (checkpoint?.completed) return { indexed: 0, completed: true }
  let cursor = checkpoint?.nextCursor
  const persisted = new Map((checkpoint?.records ?? []).map((record) => [record.id, record]))
  let indexed = 0
  for (;;) {
    const page = await source.page(cursor)
    index.upsert(page.records)
    for (const record of page.records) persisted.set(record.id, record)
    indexed += page.records.length
    if (page.nextCursor === undefined) {
      await checkpoints.save({ completed: true, records: [...persisted.values()], ...(source.version === undefined ? {} : { sourceVersion: source.version }) })
      return { indexed, completed: true }
    }
    cursor = page.nextCursor
    await checkpoints.save({ nextCursor: cursor, completed: false, records: [...persisted.values()], ...(source.version === undefined ? {} : { sourceVersion: source.version }) })
  }
}

function validateRecord(record: KnowledgeRecord): void {
  if (!(LIVE_KNOWLEDGE_KINDS as readonly string[]).includes(record.kind)) {
    throw new Error(`Unsupported live knowledge kind: ${String(record.kind)}`)
  }
  if (!record.id || !record.projectId || record.allowedPrincipals.length === 0 || record.evidence.length === 0) {
    throw new Error('Knowledge records require id, project, principals, and evidence')
  }
  if (record.evidence.some(({ evidenceId, sourceId, occurredAt, quote }) => !evidenceId || !sourceId || !occurredAt || !quote)) {
    throw new Error('Knowledge evidence is incomplete')
  }
  if (record.provenance && (!record.provenance.workspaceId || !record.provenance.sourceId
    || !record.provenance.revision || !isHttpsUrl(record.provenance.canonicalUrl))) {
    throw new Error('Knowledge provenance is incomplete')
  }
  if (record.kind === 'meeting' && (!record.provenance?.meeting?.occurrenceId
    || !record.provenance.meeting.scheduledStart || !record.provenance.meeting.end)) {
    throw new Error('Meeting knowledge requires occurrence provenance')
  }
}

function scopeMatches(record: KnowledgeRecord, scope: KnowledgeScope): boolean {
  if (scope.kind === 'project') return record.projectId === scope.id
  if (scope.kind === 'series') return record.provenance?.meeting?.seriesId === scope.id
  return record.provenance?.meeting?.occurrenceId === scope.id
}

function recordAuthorised(record: KnowledgeRecord, projects: Set<string>, principals: Set<string>): boolean {
  return projects.has(record.projectId) && record.allowedPrincipals.some((principal) => principals.has(principal))
}

function compareMeetings(left: KnowledgeRecord, right: KnowledgeRecord): number {
  const leftMeeting = left.provenance?.meeting
  const rightMeeting = right.provenance?.meeting
  return (leftMeeting?.scheduledStart ?? '').localeCompare(rightMeeting?.scheduledStart ?? '')
    || (leftMeeting?.occurrenceId ?? '').localeCompare(rightMeeting?.occurrenceId ?? '')
}

function selectWindow(records: KnowledgeRecord[], window?: KnowledgeWindow): KnowledgeRecord[] | undefined {
  if (!window || window.kind === 'all') return records.length <= 12 ? records : undefined
  if (window.kind === 'last') {
    if (!Number.isSafeInteger(window.count) || window.count < 1 || window.count > 12 || records.length < window.count) return undefined
    return records.slice(-window.count)
  }
  const anchor = records.findIndex((record) => record.provenance?.meeting?.occurrenceId === window.anchorOccurrenceId)
  return anchor > 0 ? records.slice(anchor - 1, anchor + 1) : undefined
}

function isHttpsUrl(value: string): boolean {
  try { return new URL(value).protocol === 'https:' } catch { return false }
}

const DAY_MS = 86_400_000

/**
 * Blends term overlap with how recent the record is.
 *
 * The recency term scales the lexical score rather than adding to it, so a
 * record that does not match the question cannot be promoted by being new.
 */
function rank(record: KnowledgeRecord, lexical: number, ranking?: KnowledgeRanking): number {
  const observed = record.facets?.occurredAt
  if (ranking === undefined || observed === undefined) return lexical
  const age = Date.parse(ranking.now) - Date.parse(observed)
  if (!Number.isFinite(age)) return lexical
  const halfLife = (ranking.halfLifeDays ?? 30) * DAY_MS
  const weight = Math.min(Math.max(ranking.weight ?? 0.3, 0), 1)
  // Future-dated records get no bonus and no penalty; a clock skew should not
  // reorder an answer.
  const freshness = age <= 0 ? 1 : Math.pow(0.5, age / halfLife)
  return lexical * (1 - weight + weight * freshness)
}

function sameText(left: string | undefined, candidates: string[]): boolean {
  return left !== undefined && candidates.some((candidate) => candidate.toLowerCase() === left.toLowerCase())
}

function matchesFilter(record: KnowledgeRecord, filter?: KnowledgeFilter): boolean {
  if (filter === undefined) return true
  const facets = record.facets ?? {}
  if (filter.kinds && !filter.kinds.includes(record.kind)) return false
  if (filter.status && !sameText(facets.status, filter.status)) return false
  if (filter.statusNot && sameText(facets.status, filter.statusNot)) return false
  if (filter.assignee && !sameText(facets.assignee, filter.assignee)) return false
  if (filter.hasAssignee !== undefined) {
    const assigned = facets.assignee !== undefined
      && !['unassigned', 'unresolved'].includes(facets.assignee.toLocaleLowerCase('en-US'))
    if (assigned !== filter.hasAssignee) return false
  }
  if (filter.hasDueDate !== undefined && (facets.dueDate !== undefined) !== filter.hasDueDate) return false
  // An absent due date is not "before" any bound; unknown must never be reported
  // as overdue.
  if (filter.dueBefore && (facets.dueDate === undefined || facets.dueDate >= filter.dueBefore)) return false
  if (filter.dueAfter && (facets.dueDate === undefined || facets.dueDate <= filter.dueAfter)) return false
  // A record with no date is not "within" any window. An undated record must
  // never be presented as having happened yesterday.
  if (filter.occurredAfter && (facets.occurredAt === undefined || facets.occurredAt < filter.occurredAfter)) return false
  if (filter.occurredBefore && (facets.occurredAt === undefined || facets.occurredAt >= filter.occurredBefore)) return false
  if (filter.idContains && !record.id.includes(filter.idContains)) return false
  return true
}

function score(record: KnowledgeRecord, terms: string[]): number {
  const title = tokenize(record.title)
  const body = tokenize(record.text)
  return terms.reduce((total, term) => total + (title.includes(term) ? 3 : 0) + body.filter((token) => token === term).length, 0)
}

/**
 * How many of the question's words the record actually contains.
 *
 * Distinct from the score, which sums how often each appears. Repetition tells
 * you a record dwells on a word; it does not tell you the record is about the
 * question. Asked "LeftLane mobile app", an ExampleRetail transcript saying
 * "mobile" seven times outscored the threshold while matching neither
 * distinctive word — the right answer there is silence.
 */
function matchedTerms(record: KnowledgeRecord, terms: string[]): number {
  const haystack = new Set([...tokenize(record.title), ...tokenize(record.text)])
  return terms.filter((term) => haystack.has(term)).length
}

/**
 * Whether the record's own title answers to one of the question's words.
 *
 * A title states what a record is about, so matching one word there is a real
 * signal even when nothing else lands — "GMA" against "GMA meeting claims"
 * should not abstain merely because "meetings" and "meeting" differ by a letter.
 * Frequency in the body carries no such claim, which is the case this separates.
 */
function titleMatches(record: KnowledgeRecord, terms: string[]): boolean {
  const title = new Set(tokenize(record.title))
  return terms.some((term) => title.has(term))
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have',
  'how', 'if', 'in', 'into', 'is', 'it', 'its', 'may', 'might', 'of', 'on',
  'or', 'our', 'should', 'than', 'that', 'the', 'their', 'then', 'there',
  'these', 'they', 'this', 'those', 'to', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your'
])

function tokenize(value: string): string[] {
  return value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

function evidenceReferenceKey(value: KnowledgeEvidenceReference): string {
  return JSON.stringify([value.evidenceId, value.revision ?? null])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNodeError(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

export {
  InMemoryKnowledgeCommitStore,
  type KnowledgeCommit,
  type KnowledgeCommitPatch,
  type KnowledgeCommitStore
} from './commits.js'

export {
  KNOWLEDGE_SCHEMA,
  PostgresKnowledgeCommitStore,
  type AsyncKnowledgeCommitStore
} from './postgres-commits.js'
