import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  FileRecordingRetentionStore,
  InMemoryRecordingRetentionStore,
  RecordingRetentionService
} from '../src/recording-retention.js'

describe('confirmation-gated recording retention', () => {
  it('proposes deletion three calendar months after recording end and makes notice due one day before', async () => {
    const service = new RecordingRetentionService()

    const proposal = await service.propose({
      recordingId: 'bot_jan_31',
      endedAt: '2026-01-31T10:30:00.000Z'
    })

    expect(proposal).toEqual({
      recordingId: 'bot_jan_31',
      scheduledDeletionAt: '2026-04-30T10:30:00.000Z',
      noticeDueAt: '2026-04-29T10:30:00.000Z',
      status: 'proposed'
    })
  })

  it('publishes one content-free Slack notice when due and remembers it across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recording-retention-'))
    const path = join(directory, 'retention.json')
    const publish = vi.fn().mockResolvedValue('171234.001')
    const first = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish }
    })
    await first.propose({ recordingId: 'bot_1', endedAt: '2026-01-15T12:00:00.000Z' })

    await expect(first.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))).resolves.toEqual([
      { recordingId: 'bot_1', messageId: '171234.001' }
    ])

    expect(publish).toHaveBeenCalledWith({
      channel: '#nesterai-testing',
      noticeId: 'recording-deletion-notice:bot_1:2026-04-15T12:00:00.000Z',
      text: 'Recording bot_1 is scheduled for deletion at 2026-04-15T12:00:00.000Z. An authorized operator must explicitly confirm before any deletion can be executed.'
    })
    await expect(new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish }
    }).publishDueNotices(new Date('2026-04-14T13:00:00.000Z'))).resolves.toEqual([])
    expect(publish).toHaveBeenCalledTimes(1)

    const persisted = await readFile(path, 'utf8')
    expect(persisted).not.toContain('transcript')
    expect(persisted).not.toContain('audio')
  })

  it('coalesces concurrent publication attempts for the same due notice', async () => {
    let releasePublish: (messageId: string) => void = () => undefined
    const publish = vi.fn().mockImplementation(async () => await new Promise<string>((resolve) => {
      releasePublish = resolve
    }))
    const service = new RecordingRetentionService({ noticePublisher: { publish } })
    await service.propose({ recordingId: 'bot_concurrent', endedAt: '2026-01-15T12:00:00.000Z' })
    const due = new Date('2026-04-14T12:00:00.000Z')

    const first = service.publishDueNotices(due)
    const second = service.publishDueNotices(due)
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1))
    releasePublish('171234.concurrent')

    await expect(Promise.all([first, second])).resolves.toEqual([
      [{ recordingId: 'bot_concurrent', messageId: '171234.concurrent' }],
      [{ recordingId: 'bot_concurrent', messageId: '171234.concurrent' }]
    ])
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('fails closed without publishing a notice after the scheduled deletion instant', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recording-retention-late-notice-'))
    const path = join(directory, 'retention.json')
    const publish = vi.fn().mockResolvedValue('171234.late')
    const service = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish }
    })
    await service.propose({ recordingId: 'late_notice', endedAt: '2026-01-15T12:00:00.000Z' })

    const late = new Date('2026-04-15T12:00:00.001Z')
    await expect(service.publishDueNotices(late)).resolves.toEqual([])
    await expect(new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish }
    }).publishDueNotices(late)).resolves.toEqual([])

    expect(publish).not.toHaveBeenCalled()
    await expect(new FileRecordingRetentionStore(path).get('late_notice')).resolves.toMatchObject({
      status: 'proposed'
    })
  })

  it('requires an authorized timely human confirmation and an authorized operator execution', async () => {
    let now = new Date('2026-04-14T13:00:00.000Z')
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_123' })
    const service = new RecordingRetentionService({
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.002') },
      deletionExecutor: { execute: executeDeletion },
      policy: {
        authorizedConfirmerIds: ['U_APPROVER'],
        authorizedOperatorIds: ['ops@example.test']
      },
      now: () => now
    })
    await service.propose({ recordingId: 'bot_2', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))

    await expect(service.confirm({
      recordingId: 'bot_2',
      confirmedBy: 'U_APPROVER',
      interactionId: 'interaction_1',
      confirmedAt: '2026-04-14T13:00:00.000Z'
    })).resolves.toMatchObject({ status: 'confirmed', confirmedBy: 'U_APPROVER' })

    now = new Date('2026-04-15T12:00:00.000Z')
    await expect(service.execute({
      recordingId: 'bot_2',
      operatorId: 'ops@example.test',
      operationId: 'delete_1',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).resolves.toMatchObject({ status: 'executed', providerRequestId: 'req_123' })
    expect(executeDeletion).toHaveBeenCalledWith({ recordingId: 'bot_2', operationId: 'delete_1' })
  })

  it('fails closed for missing, unauthorized, late, or premature confirmation and execution', async () => {
    let now = new Date('2026-04-14T12:00:00.000Z')
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_never' })
    const service = new RecordingRetentionService({
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.003') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => now
    })
    await service.propose({ recordingId: 'bot_3', endedAt: '2026-01-15T12:00:00.000Z' })

    await expect(service.execute({ recordingId: 'bot_3', operatorId: 'OP1', operationId: 'op_1', executedAt: '2026-04-15T12:00:00.000Z' })).rejects.toThrow('confirmation_required')
    await expect(service.confirm({ recordingId: 'bot_3', confirmedBy: 'U1', interactionId: 'i_1', confirmedAt: '2026-04-14T12:00:00.000Z' })).rejects.toThrow('notice_not_sent')
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    await expect(service.confirm({ recordingId: 'bot_3', confirmedBy: 'U-X', interactionId: 'i_2', confirmedAt: '2026-04-14T12:00:00.000Z' })).rejects.toThrow('not_authorized_to_confirm')
    now = new Date('2026-04-15T12:00:00.001Z')
    await expect(service.confirm({ recordingId: 'bot_3', confirmedBy: 'U1', interactionId: 'i_3', confirmedAt: '2026-04-15T12:00:00.001Z' })).rejects.toThrow('confirmation_too_late')
    now = new Date('2026-04-14T12:00:00.000Z')
    await service.confirm({ recordingId: 'bot_3', confirmedBy: 'U1', interactionId: 'i_4', confirmedAt: '2026-04-14T12:00:00.000Z' })
    await expect(service.execute({ recordingId: 'bot_3', operatorId: 'U-X', operationId: 'op_2', executedAt: '2026-04-15T12:00:00.000Z' })).rejects.toThrow('not_authorized_to_execute')
    now = new Date('2026-04-15T11:59:59.999Z')
    await expect(service.execute({ recordingId: 'bot_3', operatorId: 'OP1', operationId: 'op_3', executedAt: '2026-04-15T11:59:59.999Z' })).rejects.toThrow('deletion_not_due')
    expect(executeDeletion).not.toHaveBeenCalled()
  })

  it('makes duplicate confirmation and execution retries idempotent across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recording-retention-retry-'))
    const path = join(directory, 'retention.json')
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_once' })
    let now = new Date('2026-04-14T12:00:00.000Z')
    const dependencies = {
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.004') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => now
    }
    const first = new RecordingRetentionService(dependencies)
    await first.propose({ recordingId: 'bot_4', endedAt: '2026-01-15T12:00:00.000Z' })
    await first.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    const confirmation = { recordingId: 'bot_4', confirmedBy: 'U1', interactionId: 'i_same', confirmedAt: '2026-04-14T12:00:00.000Z' }
    await first.confirm(confirmation)
    await expect(first.confirm(confirmation)).resolves.toMatchObject({ status: 'confirmed', confirmationInteractionId: 'i_same' })
    const operation = { recordingId: 'bot_4', operatorId: 'OP1', operationId: 'op_same', executedAt: '2026-04-15T12:00:00.000Z' }
    now = new Date('2026-04-15T12:00:00.000Z')
    await first.execute(operation)

    const restarted = new RecordingRetentionService({ ...dependencies, store: new FileRecordingRetentionStore(path) })
    await expect(restarted.execute(operation)).resolves.toMatchObject({ status: 'executed', operationId: 'op_same' })
    expect(executeDeletion).toHaveBeenCalledTimes(1)
  })

  it('keeps confirmation retryable after provider failure and fails closed on corrupt state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recording-retention-failure-'))
    const path = join(directory, 'retention.json')
    const executeDeletion = vi.fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce({ providerRequestId: 'req_retry' })
    const service = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.005') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-14T12:00:00.000Z')
    })
    await service.propose({ recordingId: 'bot_5', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    await service.confirm({ recordingId: 'bot_5', confirmedBy: 'U1', interactionId: 'i_5', confirmedAt: '2026-04-14T12:00:00.000Z' })
    const executionService = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-15T12:00:00.000Z')
    })
    const operation = { recordingId: 'bot_5', operatorId: 'OP1', operationId: 'op_retry', executedAt: '2026-04-15T12:00:00.000Z' }

    await expect(executionService.execute(operation)).rejects.toThrow('provider unavailable')
    await expect(new FileRecordingRetentionStore(path).get('bot_5')).resolves.toMatchObject({ status: 'confirmed', operationId: 'op_retry' })
    const restarted = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-15T12:00:00.000Z')
    })
    await expect(restarted.execute({ ...operation, operationId: 'op_conflict' })).rejects.toThrow('conflicting_operation_id')
    await expect(restarted.execute(operation)).resolves.toMatchObject({ status: 'executed', providerRequestId: 'req_retry' })

    await writeFile(path, '{broken', 'utf8')
    await expect(new FileRecordingRetentionStore(path).all()).rejects.toThrow('invalid_recording_retention_store')
  })

  it('rejects malformed persisted proposals before any deletion side effect', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recording-retention-invalid-proposal-'))
    const path = join(directory, 'retention.json')
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_never' })
    const service = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-15T12:00:00.000Z')
    })
    const validBase = {
      recordingId: 'bot_invalid',
      scheduledDeletionAt: '2026-04-15T12:00:00.000Z',
      noticeDueAt: '2026-04-14T12:00:00.000Z'
    }
    const malformed = [
      { bot_invalid: { recordingId: 'bot_invalid', status: 'confirmed' } },
      { bot_invalid: { ...validBase, status: 'confirmed' } },
      { wrong_key: { ...validBase, status: 'proposed' } },
      { bot_invalid: { ...validBase, scheduledDeletionAt: 'not-a-date', status: 'proposed' } },
      { bot_invalid: { ...validBase, noticeDueAt: '2026-04-14T11:59:59.999Z', status: 'proposed' } },
      { bot_invalid: { ...validBase, status: 'notice-sent', noticeMessageId: 'm1' } },
      {
        bot_invalid: {
          ...validBase,
          status: 'executed',
          noticeMessageId: 'm1',
          noticeSentAt: '2026-04-14T12:00:00.000Z',
          confirmedBy: 'U1',
          confirmedAt: '2026-04-14T13:00:00.000Z',
          confirmationInteractionId: 'i1'
        }
      }
    ]

    for (const persisted of malformed) {
      await writeFile(path, JSON.stringify(persisted), 'utf8')
      await expect(new FileRecordingRetentionStore(path).all()).rejects.toThrow('invalid_recording_retention_store')
    }

    await writeFile(path, JSON.stringify(malformed[1]), 'utf8')
    await expect(service.execute({
      recordingId: 'bot_invalid',
      operatorId: 'OP1',
      operationId: 'op_invalid',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('invalid_recording_retention_store')
    expect(executeDeletion).not.toHaveBeenCalled()
  })

  it('uses the trusted service clock for deadline authorization and audit timestamps', async () => {
    let now = new Date('2026-04-15T12:00:00.001Z')
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_clock' })
    const service = new RecordingRetentionService({
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.clock') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => now
    })
    await service.propose({ recordingId: 'bot_clock_late', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    await expect(service.confirm({
      recordingId: 'bot_clock_late',
      confirmedBy: 'U1',
      interactionId: 'i_historical',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    })).rejects.toThrow('confirmation_too_late')

    now = new Date('2026-04-14T13:00:00.000Z')
    await service.propose({ recordingId: 'bot_clock_early', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    await expect(service.confirm({
      recordingId: 'bot_clock_early',
      confirmedBy: 'U1',
      interactionId: 'i_clock',
      confirmedAt: '2020-01-01T00:00:00.000Z'
    })).resolves.toMatchObject({ confirmedAt: '2026-04-14T13:00:00.000Z' })

    await expect(service.execute({
      recordingId: 'bot_clock_early',
      operatorId: 'OP1',
      operationId: 'op_future',
      executedAt: '2099-01-01T00:00:00.000Z'
    })).rejects.toThrow('deletion_not_due')
    expect(executeDeletion).not.toHaveBeenCalled()

    now = new Date('2026-04-15T12:00:00.000Z')
    await expect(service.execute({
      recordingId: 'bot_clock_early',
      operatorId: 'OP1',
      operationId: 'op_due',
      executedAt: '2099-01-01T00:00:00.000Z'
    })).resolves.toMatchObject({ executedAt: '2026-04-15T12:00:00.000Z' })
  })

  it('coalesces concurrent retries so an operation executes only once', async () => {
    let now = new Date('2026-04-14T12:00:00.000Z')
    let release: ((value: { providerRequestId: string }) => void) | undefined
    const executeDeletion = vi.fn(() => new Promise<{ providerRequestId: string }>((resolve) => { release = resolve }))
    const service = new RecordingRetentionService({
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.006') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => now
    })
    await service.propose({ recordingId: 'bot_6', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    await service.confirm({ recordingId: 'bot_6', confirmedBy: 'U1', interactionId: 'i_6', confirmedAt: '2026-04-14T12:00:00.000Z' })
    const operation = { recordingId: 'bot_6', operatorId: 'OP1', operationId: 'op_concurrent', executedAt: '2026-04-15T12:00:00.000Z' }

    now = new Date('2026-04-15T12:00:00.000Z')
    const first = service.execute(operation)
    const second = service.execute(operation)
    await vi.waitFor(() => expect(executeDeletion).toHaveBeenCalledTimes(1))
    release?.({ providerRequestId: 'req_concurrent' })

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ status: 'executed', providerRequestId: 'req_concurrent' }),
      expect.objectContaining({ status: 'executed', providerRequestId: 'req_concurrent' })
    ])
  })

  it('serializes execution per recording and rejects a concurrent conflicting operation id', async () => {
    let release: ((value: { providerRequestId: string }) => void) | undefined
    const executeDeletion = vi.fn(() => new Promise<{ providerRequestId: string }>((resolve) => { release = resolve }))
    const service = new RecordingRetentionService({
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.conflict') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-15T12:00:00.000Z')
    })
    await service.propose({ recordingId: 'bot_conflict', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices(new Date('2026-04-14T12:00:00.000Z'))
    await service.confirm({
      recordingId: 'bot_conflict',
      confirmedBy: 'U1',
      interactionId: 'i_conflict',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    })

    const first = service.execute({ recordingId: 'bot_conflict', operatorId: 'OP1', operationId: 'op_a', executedAt: '2026-04-15T12:00:00.000Z' })
    await vi.waitFor(() => expect(executeDeletion).toHaveBeenCalledTimes(1))
    await expect(service.execute({
      recordingId: 'bot_conflict',
      operatorId: 'OP1',
      operationId: 'op_b',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('conflicting_operation_id')
    expect(executeDeletion).toHaveBeenCalledTimes(1)
    release?.({ providerRequestId: 'req_a' })
    await expect(first).resolves.toMatchObject({ status: 'executed', operationId: 'op_a' })

    await expect(service.execute({
      recordingId: 'bot_conflict',
      operatorId: 'OP1',
      operationId: 'op_b',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('conflicting_operation_id')
    expect(executeDeletion).toHaveBeenCalledTimes(1)
  })

  it('atomically claims an operation across service instances sharing a durable store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recording-retention-shared-claim-'))
    const path = join(directory, 'retention.json')
    const seed = new RecordingRetentionService({
      store: new FileRecordingRetentionStore(path),
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.shared') },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-14T12:00:00.000Z')
    })
    await seed.propose({ recordingId: 'bot_shared', endedAt: '2026-01-15T12:00:00.000Z' })
    await seed.publishDueNotices()
    await seed.confirm({ recordingId: 'bot_shared', confirmedBy: 'U1', interactionId: 'i_shared', confirmedAt: '2026-04-14T12:00:00.000Z' })

    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_shared' })
    const dependencies = {
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-15T12:00:00.000Z')
    }
    const first = new RecordingRetentionService({ ...dependencies, store: new FileRecordingRetentionStore(path) })
    const second = new RecordingRetentionService({ ...dependencies, store: new FileRecordingRetentionStore(path) })

    const results = await Promise.allSettled([
      first.execute({ recordingId: 'bot_shared', operatorId: 'OP1', operationId: 'op_shared_a', executedAt: '2026-04-15T12:00:00.000Z' }),
      second.execute({ recordingId: 'bot_shared', operatorId: 'OP1', operationId: 'op_shared_b', executedAt: '2026-04-15T12:00:00.000Z' })
    ])

    expect(executeDeletion).toHaveBeenCalledTimes(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: new Error('conflicting_operation_id') })
  })

  it('rejects an empty operation id before claiming or executing deletion', async () => {
    let now = new Date('2026-04-14T12:00:00.000Z')
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_never' })
    const service = new RecordingRetentionService({
      noticePublisher: { publish: vi.fn().mockResolvedValue('171234.validation') },
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => now
    })
    await service.propose({ recordingId: 'bot_validation', endedAt: '2026-01-15T12:00:00.000Z' })
    await service.publishDueNotices()
    await service.confirm({
      recordingId: 'bot_validation',
      confirmedBy: 'U1',
      interactionId: 'i_validation',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    })
    now = new Date('2026-04-15T12:00:00.000Z')

    await expect(service.execute({
      recordingId: 'bot_validation',
      operatorId: 'OP1',
      operationId: '   ',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('invalid_operation_id')
    expect(executeDeletion).not.toHaveBeenCalled()
  })

  it('rejects blank command identifiers and actors at the service boundary', async () => {
    const service = new RecordingRetentionService({
      policy: {
        authorizedConfirmerIds: [' ', 'U1'],
        authorizedOperatorIds: [' ', 'OP1']
      }
    })

    await expect(service.confirm({
      recordingId: ' ',
      confirmedBy: 'U1',
      interactionId: 'i1',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    })).rejects.toThrow('invalid_recording_id')
    await expect(service.confirm({
      recordingId: 'missing',
      confirmedBy: ' ',
      interactionId: 'i1',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    })).rejects.toThrow('invalid_confirmer_id')
    await expect(service.confirm({
      recordingId: 'missing',
      confirmedBy: 'U1',
      interactionId: ' ',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    })).rejects.toThrow('invalid_interaction_id')
    await expect(service.execute({
      recordingId: 'missing',
      operatorId: ' ',
      operationId: 'op1',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('invalid_operator_id')
  })

  it('isolates in-memory durable state from caller mutation at every store boundary', async () => {
    const store = new InMemoryRecordingRetentionStore()
    const original = {
      recordingId: 'bot_isolated',
      scheduledDeletionAt: '2026-04-15T12:00:00.000Z',
      noticeDueAt: '2026-04-14T12:00:00.000Z',
      status: 'proposed' as const
    }
    await store.set(original)
    Object.assign(original, { status: 'confirmed', confirmedBy: 'forged' })
    await expect(store.get('bot_isolated')).resolves.toMatchObject({ status: 'proposed' })

    const read = await store.get('bot_isolated')
    expect(() => Object.assign(read ?? {}, { status: 'confirmed', confirmedBy: 'forged' })).toThrow(TypeError)
    const all = await store.all()
    expect(() => Object.assign(all.bot_isolated, { status: 'confirmed', confirmedBy: 'forged' })).toThrow(TypeError)
    await expect(store.get('bot_isolated')).resolves.toMatchObject({ status: 'proposed' })

    await store.set({
      ...original,
      status: 'confirmed',
      noticeMessageId: 'm1',
      noticeSentAt: '2026-04-14T12:00:00.000Z',
      confirmedBy: 'U1',
      confirmedAt: '2026-04-14T13:00:00.000Z',
      confirmationInteractionId: 'i1'
    })
    const claimed = await store.claimOperation('bot_isolated', 'op1')
    expect(() => Object.assign(claimed, { operationId: 'forged' })).toThrow(TypeError)
    await expect(store.get('bot_isolated')).resolves.toMatchObject({ operationId: 'op1' })
  })

  it('does not let a caller forge confirmation by mutating a proposed object', async () => {
    const executeDeletion = vi.fn().mockResolvedValue({ providerRequestId: 'req_never' })
    const service = new RecordingRetentionService({
      deletionExecutor: { execute: executeDeletion },
      policy: { authorizedConfirmerIds: ['U1'], authorizedOperatorIds: ['OP1'] },
      now: () => new Date('2026-04-15T12:00:00.000Z')
    })
    const proposal = await service.propose({ recordingId: 'bot_forge', endedAt: '2026-01-15T12:00:00.000Z' })
    Object.assign(proposal, {
      status: 'confirmed',
      noticeMessageId: 'forged-notice',
      noticeSentAt: '2026-04-14T12:00:00.000Z',
      confirmedBy: 'forged-confirmer',
      confirmedAt: '2026-04-14T13:00:00.000Z',
      confirmationInteractionId: 'forged-interaction'
    })

    await expect(service.execute({
      recordingId: 'bot_forge',
      operatorId: 'OP1',
      operationId: 'op_forge',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('confirmation_required')
    expect(executeDeletion).not.toHaveBeenCalled()
  })
})
