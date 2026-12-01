import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { MeetingClaim } from '@nester/core'
import type { DerivedKnowledgeIndex, KnowledgeRecord } from '@nester/knowledge'

export interface KnowledgeChangeReference {
  eventId: string
  workspaceId: string
  sourceId: string
  sourceKind: 'project' | 'issue' | 'document' | 'meeting'
  revision: string
  operation: 'create' | 'update' | 'archive' | 'delete'
  observedAt: string
  projectId: string
  teamspaceId?: string
  documentId?: string
  occurrenceId?: string
  seriesId?: string
  meetingStart?: string
  meetingEnd?: string
  claims?: MeetingClaim[]
  canonicalUrl: string
  schemaVersion: 1
}

interface InboxEvent {
  reference: KnowledgeChangeReference
  status: 'pending' | 'completed'
  attempts?: number
  lastError?: string
  lastAttemptAt?: string
}
interface CurrentSource {
  observedAt: string
  revision: string
  operation?: KnowledgeChangeReference['operation']
  conflictRevisions?: string[]
  recordId?: string
  record?: KnowledgeRecord
}
interface InboxState { events: InboxEvent[]; current: Record<string, CurrentSource> }

export interface KnowledgeAuthorityReader {
  fetchRecord(reference: KnowledgeChangeReference): Promise<KnowledgeRecord>
}

export class HttpKnowledgeAuthorityReader implements KnowledgeAuthorityReader {
  private readonly endpoint: URL

  constructor(endpoint: string, private readonly secret: string, private readonly request: typeof fetch = fetch) {
    this.endpoint = new URL('/v1/fetch-revision', endpoint)
    if (!['http:', 'https:'].includes(this.endpoint.protocol) || secret.length < 16) throw new Error('invalid_knowledge_authority_config')
  }

  async fetchRecord(reference: KnowledgeChangeReference): Promise<KnowledgeRecord> {
    const response = await this.request(this.endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.secret}` },
      body: JSON.stringify(reference), signal: AbortSignal.timeout(30_000)
    })
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (!response.ok) {
      if (response.status === 409) {
        const rejection = await response.json().catch(() => undefined) as { reason?: unknown } | undefined
        if (typeof rejection?.reason === 'string' && AUTHORITY_REJECTION_REASONS.has(rejection.reason)) {
          throw new Error(rejection.reason)
        }
      }
      throw new Error('knowledge_authority_unavailable')
    }
    if (declared > 8 * 1024 * 1024) throw new Error('knowledge_authority_oversize')
    const body = await response.text()
    if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw new Error('knowledge_authority_oversize')
    try { return JSON.parse(body) as KnowledgeRecord } catch { throw new Error('knowledge_authority_invalid') }
  }
}

export class DurableIncrementalKnowledgeIndexer {
  private serial: Promise<void> = Promise.resolve()
  private processing?: Promise<{ indexed: number; pending: number }>

  constructor(
    private readonly path: string,
    private readonly index: Pick<DerivedKnowledgeIndex, 'upsert' | 'remove' | 'snapshot'>,
    private readonly authority: KnowledgeAuthorityReader,
    private readonly maxEvents = 10_000
  ) {
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > 10_000) throw new Error('invalid_incremental_index_limit')
  }

  accept(reference: KnowledgeChangeReference): Promise<{ accepted: true; duplicate: boolean }> {
    return this.exclusive(() => this.acceptUnlocked(reference))
  }

  private async acceptUnlocked(reference: KnowledgeChangeReference): Promise<{ accepted: true; duplicate: boolean }> {
    validateReference(reference)
    const state = await this.load()
    if (state.events.some(({ reference: prior }) => prior.eventId === reference.eventId)) {
      return { accepted: true, duplicate: true }
    }
    state.events = boundedEvents(state.events, this.maxEvents - 1)
    if (state.events.filter(({ status }) => status === 'pending').length >= this.maxEvents) {
      throw new Error('incremental_index_capacity')
    }
    state.events.push({ reference: structuredClone(reference), status: 'pending' })
    await this.save(state)
    return { accepted: true, duplicate: false }
  }

  restore(): Promise<number> {
    return this.exclusive(() => this.restoreUnlocked())
  }

  private async restoreUnlocked(): Promise<number> {
    const state = await this.load()
    for (const sourceId of Object.keys(state.current)) this.removeSourceRecords(sourceId)
    const records = Object.values(state.current).flatMap(({ record }) => record ? [record] : [])
    if (records.length > 0) this.index.upsert(records)
    return records.length
  }

  process(): Promise<{ indexed: number; pending: number }> {
    if (!this.processing) {
      this.processing = this.exclusive(() => this.processUnlocked()).finally(() => { this.processing = undefined })
    }
    return this.processing
  }

  async status(): Promise<{ pending: number; failed: number; oldestPendingAt?: string; failures: Array<{ eventId: string; reason: string; attempts: number }> }> {
    const state = await this.load()
    const pending = state.events.filter(({ status }) => status === 'pending')
    const oldestPendingAt = pending.map(({ reference }) => reference.observedAt).sort()[0]
    const failures = pending.flatMap((event) => event.lastError
      ? [{ eventId: event.reference.eventId, reason: event.lastError, attempts: event.attempts ?? 0 }] : [])
    return { pending: pending.length, failed: failures.length, ...(oldestPendingAt ? { oldestPendingAt } : {}), failures }
  }

  private async processUnlocked(): Promise<{ indexed: number; pending: number }> {
    const state = await this.load()
    let indexed = 0
    let failure: string | undefined
    const failed = async (event: InboxEvent, error: unknown): Promise<void> => {
      const reason = error instanceof Error && (AUTHORITY_REJECTION_REASONS.has(error.message)
        || error.message === 'knowledge_authority_mismatch') ? error.message : 'knowledge_indexing_failed'
      event.attempts = (event.attempts ?? 0) + 1
      event.lastError = reason
      event.lastAttemptAt = new Date().toISOString()
      failure ??= reason
      await this.save(state)
    }
    const pending = state.events.filter(({ status }) => status === 'pending')
      .sort((left, right) => compareEvent(left.reference, right.reference))
    for (const event of pending) {
      const reference = event.reference
      const current = state.current[reference.sourceId]
      const version = current ? compareVersion(reference, current) : 1
      if (current && (version < 0 || (version === 0 && (current.revision === reference.revision
        || current.conflictRevisions?.includes(reference.revision))))) {
        event.status = 'completed'
        await this.save(state)
        continue
      }
      if (current && version === 0 && reference.operation === 'update'
        && (current.operation === 'archive' || current.operation === 'delete')) {
        event.status = 'completed'
        await this.save(state)
        continue
      }
      if (current && version === 0 && reference.operation === 'update' && current.operation !== 'archive'
        && current.operation !== 'delete') {
        let conflictingRecord: KnowledgeRecord
        try {
          conflictingRecord = await this.authority.fetchRecord(structuredClone(reference))
          validateAuthorityRecord(reference, conflictingRecord)
        } catch (error) {
          await failed(event, error)
          continue
        }
        const revisions = [...new Set([current.revision, ...(current.conflictRevisions ?? []), reference.revision])].sort()
        this.removeSourceRecords(reference.sourceId)
        state.current[reference.sourceId] = {
          observedAt: reference.observedAt, revision: revisions[0]!, operation: 'update', conflictRevisions: revisions
        }
        event.status = 'completed'
        await this.save(state)
        continue
      }
      if (reference.operation === 'archive' || reference.operation === 'delete') {
        this.removeSourceRecords(reference.sourceId)
        state.current[reference.sourceId] = {
          observedAt: reference.observedAt, revision: reference.revision, operation: reference.operation
        }
        event.status = 'completed'
        await this.save(state)
        continue
      }
      let record: KnowledgeRecord
      try {
        record = await this.authority.fetchRecord(structuredClone(reference))
        validateAuthorityRecord(reference, record)
      } catch (error) {
        await failed(event, error)
        continue
      }
      this.removeSourceRecords(reference.sourceId)
      this.index.upsert([record])
      state.current[reference.sourceId] = {
        observedAt: reference.observedAt, revision: reference.revision, operation: reference.operation, recordId: record.id,
        record: structuredClone(record)
      }
      event.status = 'completed'
      indexed += 1
      await this.save(state)
    }
    state.events = boundedEvents(state.events, this.maxEvents)
    await this.save(state)
    if (failure) throw new Error(failure)
    return { indexed, pending: state.events.filter(({ status }) => status === 'pending').length }
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.serial.then(action, action)
    this.serial = result.then(() => undefined, () => undefined)
    return result
  }

  private removeSourceRecords(sourceId: string): void {
    this.index.remove(this.index.snapshot()
      .filter(({ provenance }) => provenance?.sourceId === sourceId)
      .map(({ id }) => id))
  }

  private async load(): Promise<InboxState> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(parsed) || !Array.isArray(parsed.events) || !isRecord(parsed.current)) throw new Error()
      for (const event of parsed.events) {
        if (!isRecord(event) || (event.status !== 'pending' && event.status !== 'completed')) throw new Error()
        validateReference(event.reference)
      }
      return structuredClone(parsed) as unknown as InboxState
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return { events: [], current: {} }
      throw new Error('invalid_incremental_index_state')
    }
  }

  private async save(state: InboxState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.path)
  }
}

const AUTHORITY_REJECTION_REASONS = new Set([
  'invalid_reference', 'authority_mismatch', 'authority_revision_mismatch', 'authority_project_name_invalid',
  'authority_url_mismatch', 'authority_claims_unsupported', 'invalid_meeting_markup', 'meeting_analysis_oversize'
])

function validateAuthorityRecord(reference: KnowledgeChangeReference, record: KnowledgeRecord): void {
  const provenance = record.provenance
  if (!provenance || provenance.workspaceId !== reference.workspaceId || provenance.sourceId !== reference.sourceId
    || provenance.revision !== reference.revision || record.projectId !== reference.projectId
    || (reference.teamspaceId !== undefined && provenance.teamspaceId !== reference.teamspaceId)
    || (reference.documentId !== undefined && provenance.documentId !== reference.documentId)
    || provenance.canonicalUrl !== reference.canonicalUrl
    || (reference.occurrenceId !== undefined && provenance.meeting?.occurrenceId !== reference.occurrenceId)
    || (reference.seriesId !== undefined && provenance.meeting?.seriesId !== reference.seriesId)) {
    throw new Error('knowledge_authority_mismatch')
  }
}

function validateReference(value: unknown): asserts value is KnowledgeChangeReference {
  if (!isRecord(value)) throw new Error('invalid_knowledge_change')
  const required = ['eventId', 'workspaceId', 'sourceId', 'sourceKind', 'revision', 'operation', 'observedAt', 'projectId', 'canonicalUrl']
  if (!required.every((field) => typeof value[field] === 'string' && (value[field] as string).length > 0)
    || value.schemaVersion !== 1
    || !['project', 'issue', 'document', 'meeting'].includes(value.sourceKind as string)
    || !['create', 'update', 'archive', 'delete'].includes(value.operation as string)) throw new Error('invalid_knowledge_change')
  try {
    if (new URL(value.canonicalUrl as string).protocol !== 'https:' || !Number.isFinite(Date.parse(value.observedAt as string))) throw new Error()
  } catch { throw new Error('invalid_knowledge_change') }
}

function compareEvent(left: KnowledgeChangeReference, right: KnowledgeChangeReference): number {
  return left.observedAt.localeCompare(right.observedAt) || left.revision.localeCompare(right.revision) || left.eventId.localeCompare(right.eventId)
}
function compareVersion(reference: KnowledgeChangeReference, current: CurrentSource): number {
  const observed = reference.observedAt.localeCompare(current.observedAt)
  if (observed !== 0) return observed
  // Differing opaque revisions at one authority timestamp have no safe ordering; first settled state wins.
  return 0
}
function boundedEvents(events: InboxEvent[], limit: number): InboxEvent[] {
  const pending = events.filter(({ status }) => status === 'pending')
  const completed = events.filter(({ status }) => status === 'completed')
  return [...completed.slice(-Math.max(0, limit - pending.length)), ...pending]
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isNodeError(value: unknown, code: string): boolean { return isRecord(value) && value.code === code }
