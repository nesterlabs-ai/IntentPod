import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface RecordingRetentionProposal {
  recordingId: string
  scheduledDeletionAt: string
  noticeDueAt: string
  status: 'proposed' | 'notice-sent' | 'confirmed' | 'executed'
  noticeMessageId?: string
  noticeSentAt?: string
  confirmedBy?: string
  confirmedAt?: string
  confirmationInteractionId?: string
  operatorId?: string
  operationId?: string
  executedAt?: string
  providerRequestId?: string
}

export interface RecordingRetentionStore {
  get(recordingId: string): Promise<RecordingRetentionProposal | undefined>
  all(): Promise<Record<string, RecordingRetentionProposal>>
  set(proposal: RecordingRetentionProposal): Promise<void>
  claimOperation(recordingId: string, operationId: string): Promise<RecordingRetentionProposal>
}

export class InMemoryRecordingRetentionStore implements RecordingRetentionStore {
  private readonly entries = new Map<string, RecordingRetentionProposal>()
  async get(recordingId: string): Promise<RecordingRetentionProposal | undefined> {
    const proposal = this.entries.get(recordingId)
    return proposal ? freezeProposal(proposal) : undefined
  }
  async all(): Promise<Record<string, RecordingRetentionProposal>> {
    return Object.fromEntries([...this.entries].map(([recordingId, proposal]) => [recordingId, freezeProposal(proposal)]))
  }
  async set(proposal: RecordingRetentionProposal): Promise<void> {
    assertValidProposal(proposal, proposal.recordingId)
    this.entries.set(proposal.recordingId, freezeProposal(proposal))
  }
  async claimOperation(recordingId: string, operationId: string): Promise<RecordingRetentionProposal> {
    assertCommandIdentifier(operationId, 'invalid_operation_id')
    const proposal = this.entries.get(recordingId)
    if (!proposal) throw new Error('recording_not_found')
    const claimed = await claimProposal(
      proposal,
      operationId,
      (value) => this.entries.set(recordingId, freezeProposal(value))
    )
    return freezeProposal(claimed)
  }
}

export class FileRecordingRetentionStore implements RecordingRetentionStore {
  private static readonly mutations = new Map<string, Promise<void>>()

  constructor(private readonly path: string) {}

  async get(recordingId: string): Promise<RecordingRetentionProposal | undefined> {
    return (await this.read())[recordingId]
  }

  async all(): Promise<Record<string, RecordingRetentionProposal>> { return this.read() }

  async set(proposal: RecordingRetentionProposal): Promise<void> {
    assertValidProposal(proposal, proposal.recordingId)
    await this.mutate(async () => {
      const current = await this.read()
      current[proposal.recordingId] = proposal
      await this.write(current)
    })
  }

  async claimOperation(recordingId: string, operationId: string): Promise<RecordingRetentionProposal> {
    assertCommandIdentifier(operationId, 'invalid_operation_id')
    let claimed: RecordingRetentionProposal | undefined
    await this.mutate(async () => {
      const current = await this.read()
      const proposal = current[recordingId]
      if (!proposal) throw new Error('recording_not_found')
      claimed = await claimProposal(proposal, operationId, (value) => { current[recordingId] = value })
      await this.write(current)
    })
    if (!claimed) throw new Error('invalid_recording_retention_store')
    return claimed
  }

  private async read(): Promise<Record<string, RecordingRetentionProposal>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(parsed)) throw new Error('invalid_recording_retention_store')
      for (const [recordingId, proposal] of Object.entries(parsed)) assertValidProposal(proposal, recordingId)
      return parsed as Record<string, RecordingRetentionProposal>
    } catch (error) {
      if (isMissingFile(error)) return {}
      if (error instanceof Error && error.message === 'invalid_recording_retention_store') throw error
      throw new Error('invalid_recording_retention_store', { cause: error })
    }
  }

  private async write(current: Record<string, RecordingRetentionProposal>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(current, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.path)
  }

  private async mutate(action: () => Promise<void>): Promise<void> {
    const previous = FileRecordingRetentionStore.mutations.get(this.path) ?? Promise.resolve()
    const mutation = previous.then(action, action)
    FileRecordingRetentionStore.mutations.set(this.path, mutation)
    try {
      await mutation
    } finally {
      if (FileRecordingRetentionStore.mutations.get(this.path) === mutation) {
        FileRecordingRetentionStore.mutations.delete(this.path)
      }
    }
  }
}

export interface RecordingRetentionNoticePublisher {
  publish(message: { channel: string; noticeId: string; text: string }): Promise<string>
}

export interface RecordingDeletionExecutor {
  execute(operation: { recordingId: string; operationId: string }): Promise<{ providerRequestId: string }>
}

export interface RecordingRetentionPolicy {
  authorizedConfirmerIds: string[]
  authorizedOperatorIds: string[]
}

export class RecordingRetentionService {
  private readonly store: RecordingRetentionStore
  private readonly noticePublisher?: RecordingRetentionNoticePublisher
  private readonly deletionExecutor?: RecordingDeletionExecutor
  private readonly policy: RecordingRetentionPolicy
  private readonly now: () => Date
  private readonly noticePublications = new Map<string, Promise<{ recordingId: string; messageId: string }>>()
  private readonly executions = new Map<string, {
    operationId: string
    promise: Promise<RecordingRetentionProposal>
  }>()

  constructor(dependencies: {
    store?: RecordingRetentionStore
    noticePublisher?: RecordingRetentionNoticePublisher
    deletionExecutor?: RecordingDeletionExecutor
    policy?: RecordingRetentionPolicy
    now?: () => Date
  } = {}) {
    this.store = dependencies.store ?? new InMemoryRecordingRetentionStore()
    this.noticePublisher = dependencies.noticePublisher
    this.deletionExecutor = dependencies.deletionExecutor
    this.policy = dependencies.policy ?? { authorizedConfirmerIds: [], authorizedOperatorIds: [] }
    this.now = dependencies.now ?? (() => new Date())
  }

  async propose(recording: { recordingId: string; endedAt: string }): Promise<RecordingRetentionProposal> {
    if (!recording.recordingId.trim()) throw new Error('invalid_recording_id')
    const existing = await this.store.get(recording.recordingId)
    if (existing) return existing

    const endedAt = parseDate(recording.endedAt, 'invalid_ended_at')
    const scheduledDeletionAt = addUtcMonths(endedAt, 3)
    const proposal: RecordingRetentionProposal = {
      recordingId: recording.recordingId,
      scheduledDeletionAt: scheduledDeletionAt.toISOString(),
      noticeDueAt: new Date(scheduledDeletionAt.getTime() - 24 * 60 * 60 * 1000).toISOString(),
      status: 'proposed'
    }
    await this.store.set(proposal)
    return proposal
  }

  async publishDueNotices(now: Date = this.now()): Promise<Array<{ recordingId: string; messageId: string }>> {
    if (!this.noticePublisher) throw new Error('notice_publisher_not_configured')
    const published: Array<{ recordingId: string; messageId: string }> = []
    for (const [recordingId, proposal] of Object.entries(await this.store.all())) {
      assertValidProposal(proposal, recordingId)
      if (proposal.status !== 'proposed' || new Date(proposal.noticeDueAt).getTime() > now.getTime()) continue
      if (now.getTime() > new Date(proposal.scheduledDeletionAt).getTime()) continue
      const active = this.noticePublications.get(recordingId)
      if (active) {
        published.push(await active)
        continue
      }
      const publication = this.publishNotice(proposal, now)
      this.noticePublications.set(recordingId, publication)
      try {
        published.push(await publication)
      } finally {
        this.noticePublications.delete(recordingId)
      }
    }
    return published
  }

  private async publishNotice(
    proposal: RecordingRetentionProposal,
    now: Date
  ): Promise<{ recordingId: string; messageId: string }> {
    const publisher = this.noticePublisher
    if (!publisher) throw new Error('notice_publisher_not_configured')
    const messageId = await publisher.publish({
      channel: '#nesterai-testing',
      noticeId: `recording-deletion-notice:${proposal.recordingId}:${proposal.scheduledDeletionAt}`,
      text: `Recording ${proposal.recordingId} is scheduled for deletion at ${proposal.scheduledDeletionAt}. An authorized operator must explicitly confirm before any deletion can be executed.`
    })
    await this.store.set({
      ...proposal,
      status: 'notice-sent',
      noticeMessageId: messageId,
      noticeSentAt: now.toISOString()
    })
    return { recordingId: proposal.recordingId, messageId }
  }

  async confirm(input: {
    recordingId: string
    confirmedBy: string
    interactionId: string
    confirmedAt: string
  }): Promise<RecordingRetentionProposal> {
    assertCommandIdentifier(input.recordingId, 'invalid_recording_id')
    assertCommandIdentifier(input.confirmedBy, 'invalid_confirmer_id')
    assertCommandIdentifier(input.interactionId, 'invalid_interaction_id')
    parseDate(input.confirmedAt, 'invalid_confirmation_time')
    if (!this.policy.authorizedConfirmerIds.includes(input.confirmedBy)) throw new Error('not_authorized_to_confirm')
    const proposal = await this.required(input.recordingId)
    if (proposal.confirmationInteractionId === input.interactionId && (proposal.status === 'confirmed' || proposal.status === 'executed')) {
      return proposal
    }
    if (proposal.status !== 'notice-sent') throw new Error('notice_not_sent')
    const confirmedAt = trustedNow(this.now)
    if (confirmedAt.getTime() > new Date(proposal.scheduledDeletionAt).getTime()) throw new Error('confirmation_too_late')
    const confirmed: RecordingRetentionProposal = {
      ...proposal,
      status: 'confirmed',
      confirmedBy: input.confirmedBy,
      confirmedAt: confirmedAt.toISOString(),
      confirmationInteractionId: input.interactionId
    }
    await this.store.set(confirmed)
    return confirmed
  }

  async execute(input: {
    recordingId: string
    operatorId: string
    operationId: string
    executedAt: string
  }): Promise<RecordingRetentionProposal> {
    assertCommandIdentifier(input.recordingId, 'invalid_recording_id')
    assertCommandIdentifier(input.operatorId, 'invalid_operator_id')
    assertCommandIdentifier(input.operationId, 'invalid_operation_id')
    parseDate(input.executedAt, 'invalid_execution_time')
    if (!this.policy.authorizedOperatorIds.includes(input.operatorId)) throw new Error('not_authorized_to_execute')
    if (!this.deletionExecutor) throw new Error('deletion_executor_not_configured')
    const active = this.executions.get(input.recordingId)
    if (active) {
      if (active.operationId !== input.operationId) throw new Error('conflicting_operation_id')
      return active.promise
    }
    const execution = this.executeOnce(input)
    this.executions.set(input.recordingId, { operationId: input.operationId, promise: execution })
    try {
      return await execution
    } finally {
      this.executions.delete(input.recordingId)
    }
  }

  private async executeOnce(input: {
    recordingId: string
    operatorId: string
    operationId: string
    executedAt: string
  }): Promise<RecordingRetentionProposal> {
    const executor = this.deletionExecutor
    if (!executor) throw new Error('deletion_executor_not_configured')
    const proposal = await this.required(input.recordingId)
    if (proposal.status === 'executed') {
      if (proposal.operationId !== input.operationId) throw new Error('conflicting_operation_id')
      return proposal
    }
    if (proposal.status !== 'confirmed') throw new Error('confirmation_required')
    const executedAt = trustedNow(this.now)
    if (executedAt.getTime() < new Date(proposal.scheduledDeletionAt).getTime()) throw new Error('deletion_not_due')
    const claimed = await this.store.claimOperation(input.recordingId, input.operationId)
    const result = await executor.execute({ recordingId: input.recordingId, operationId: input.operationId })
    const executed: RecordingRetentionProposal = {
      ...claimed,
      status: 'executed',
      operatorId: input.operatorId,
      operationId: input.operationId,
      executedAt: executedAt.toISOString(),
      providerRequestId: result.providerRequestId
    }
    await this.store.set(executed)
    return executed
  }

  private async required(recordingId: string): Promise<RecordingRetentionProposal> {
    const proposal = await this.store.get(recordingId)
    if (!proposal) throw new Error('recording_not_found')
    assertValidProposal(proposal, recordingId)
    return proposal
  }
}

const proposalFields = new Set([
  'recordingId', 'scheduledDeletionAt', 'noticeDueAt', 'status', 'noticeMessageId', 'noticeSentAt',
  'confirmedBy', 'confirmedAt', 'confirmationInteractionId', 'operatorId', 'operationId', 'executedAt',
  'providerRequestId'
])

function assertValidProposal(value: unknown, recordKey: string): asserts value is RecordingRetentionProposal {
  if (!isRecord(value) || Object.keys(value).some((field) => !proposalFields.has(field))) invalidStore()
  if (!isNonEmptyString(value.recordingId) || value.recordingId !== recordKey) invalidStore()
  const scheduledDeletionAt = persistedDate(value.scheduledDeletionAt)
  const noticeDueAt = persistedDate(value.noticeDueAt)
  if (scheduledDeletionAt.getTime() - noticeDueAt.getTime() !== 24 * 60 * 60 * 1000) invalidStore()
  if (!['proposed', 'notice-sent', 'confirmed', 'executed'].includes(String(value.status))) invalidStore()

  const noticeFields = ['noticeMessageId', 'noticeSentAt'] as const
  const confirmationFields = ['confirmedBy', 'confirmedAt', 'confirmationInteractionId'] as const
  const executionFields = ['operatorId', 'operationId', 'executedAt', 'providerRequestId'] as const
  const status = value.status as RecordingRetentionProposal['status']
  if (status === 'proposed') {
    if ([...noticeFields, ...confirmationFields, ...executionFields].some((field) => field in value)) invalidStore()
    return
  }

  if (!noticeFields.every((field) => isNonEmptyString(value[field]))) invalidStore()
  const noticeSentAt = persistedDate(value.noticeSentAt)
  if (noticeSentAt.getTime() > scheduledDeletionAt.getTime()) invalidStore()
  if (status === 'notice-sent') {
    if ([...confirmationFields, ...executionFields].some((field) => field in value)) invalidStore()
    return
  }

  if (!confirmationFields.every((field) => isNonEmptyString(value[field]))) invalidStore()
  const confirmedAt = persistedDate(value.confirmedAt)
  if (confirmedAt.getTime() < noticeSentAt.getTime() || confirmedAt.getTime() > scheduledDeletionAt.getTime()) invalidStore()
  if (status === 'confirmed') {
    if ('operationId' in value && !isNonEmptyString(value.operationId)) invalidStore()
    if (['operatorId', 'executedAt', 'providerRequestId'].some((field) => field in value)) invalidStore()
    return
  }

  if (!executionFields.every((field) => isNonEmptyString(value[field]))) invalidStore()
  const executedAt = persistedDate(value.executedAt)
  if (executedAt.getTime() < scheduledDeletionAt.getTime() || executedAt.getTime() < confirmedAt.getTime()) invalidStore()
}

function persistedDate(value: unknown): Date {
  if (!isNonEmptyString(value)) invalidStore()
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) invalidStore()
  return parsed
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function assertCommandIdentifier(value: string, errorCode: string): void {
  if (!isNonEmptyString(value)) throw new Error(errorCode)
}

function cloneProposal(proposal: RecordingRetentionProposal): RecordingRetentionProposal {
  return { ...proposal }
}

function freezeProposal(proposal: RecordingRetentionProposal): RecordingRetentionProposal {
  return Object.freeze(cloneProposal(proposal))
}

function invalidStore(): never {
  throw new Error('invalid_recording_retention_store')
}

async function claimProposal(
  proposal: RecordingRetentionProposal,
  operationId: string,
  persist: (claimed: RecordingRetentionProposal) => void
): Promise<RecordingRetentionProposal> {
  assertValidProposal(proposal, proposal.recordingId)
  if (proposal.status !== 'confirmed') throw new Error('confirmation_required')
  if (proposal.operationId && proposal.operationId !== operationId) throw new Error('conflicting_operation_id')
  if (proposal.operationId) return proposal
  const claimed = { ...proposal, operationId }
  persist(claimed)
  return claimed
}

function addUtcMonths(value: Date, months: number): Date {
  const result = new Date(value.getTime())
  const originalDay = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + months)
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate()
  result.setUTCDate(Math.min(originalDay, lastDay))
  return result
}

function parseDate(value: string, errorCode: string): Date {
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) throw new Error(errorCode)
  return parsed
}

function trustedNow(now: () => Date): Date {
  const value = now()
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error('invalid_service_clock')
  return new Date(value.getTime())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
