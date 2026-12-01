import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { AttendeeAdapter, FileIdempotencyStore } from '@nester/attendee'
import {
  createMeetingIngestService,
  createPipelineWriter,
  loadServiceConfig,
  verifyWebhookSignature
} from '../src/service.js'
import type { MeetingTranscript } from '@nester/core'

const services: Array<{ stop: () => Promise<void> }> = []
afterEach(async () => {
  await Promise.all(services.splice(0).map(async (service) => service.stop()))
  vi.useRealTimers()
})

async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function sign(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

describe('meeting-ingest service', () => {
  it('exposes only authenticated manual retention notice and confirmation boundaries', async () => {
    const publishDueNotices = vi.fn().mockResolvedValue([{ recordingId: 'bot-1', messageId: '1.2' }])
    const confirm = vi.fn().mockResolvedValue({ recordingId: 'bot-1', status: 'confirmed' })
    const service = createMeetingIngestService({
      webhookSecret: 'test-secret', internalToken: 'internal-test-token', port: 0, host: '127.0.0.1',
      pollIntervalMs: 0, maxBodyBytes: 1024
    }, { handleWebhook: vi.fn(), pollEndedBots: vi.fn() }, undefined, undefined, undefined, {
      publishDueNotices,
      confirm
    })
    services.push(service)
    const address = await service.start()

    expect((await fetch(`${address}/internal/retention/notices`, { method: 'POST' })).status).toBe(401)
    const notices = await fetch(`${address}/internal/retention/notices`, {
      method: 'POST', headers: { 'x-internal-token': 'internal-test-token' }
    })
    expect(notices.status).toBe(200)
    expect(await notices.json()).toEqual({ notices: [{ recordingId: 'bot-1', messageId: '1.2' }] })

    const confirmation = {
      recordingId: 'bot-1', confirmedBy: 'U_APPROVER', interactionId: 'Tr1',
      confirmedAt: '2026-04-14T12:00:00.000Z'
    }
    const confirmed = await fetch(`${address}/internal/retention/confirm`, {
      method: 'POST', headers: {
        'content-type': 'application/json', 'x-internal-token': 'internal-test-token'
      }, body: JSON.stringify(confirmation)
    })
    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toEqual({ proposal: { recordingId: 'bot-1', status: 'confirmed' } })
    expect(confirm).toHaveBeenCalledWith(confirmation)
  })

  it('accepts authenticated internal confirmation answers and rejects unauthorized callers', async () => {
    const answer = vi.fn().mockResolvedValue({ accepted: true, changed: true })
    const service = createMeetingIngestService({
      webhookSecret: 'test-secret', internalToken: 'internal-test-token', port: 0, host: '127.0.0.1',
      pollIntervalMs: 0, maxBodyBytes: 1024
    }, { handleWebhook: vi.fn(), pollEndedBots: vi.fn() }, undefined, undefined, { answer })
    services.push(service)
    const address = await service.start()
    const body = JSON.stringify({
      kind: 'project-link', correlationId: 'ical:series-1', choice: null,
      answeredBy: { slackUserId: 'U-AVA', name: 'ava' }, interactionId: 'Tr1'
    })

    expect((await fetch(`${address}/internal/answer`, { method: 'POST', body })).status).toBe(401)
    const response = await fetch(`${address}/internal/answer`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-test-token' }, body
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: true, changed: true })
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ seriesKey: 'ical:series-1', interactionId: 'Tr1' }))
  })

  it('passes optional meeting analysis to HulyWriter', async () => {
    const meeting = { id: 'bot-1' } as MeetingTranscript
    const analysis = { summary: 'Summary', participantHighlights: [], actionItems: [] }
    const summarize = vi.fn().mockResolvedValue(analysis)
    const write = vi.fn().mockResolvedValue('doc-1')

    await expect(createPipelineWriter({ write }, { summarize }).write(meeting)).resolves.toBe('doc-1')
    expect(summarize).toHaveBeenCalledWith(meeting)
    expect(write).toHaveBeenCalledWith(meeting, analysis)
  })

  it('resolves embedded project context at ingest and passes routing to HulyWriter', async () => {
    const meeting = {
      id: 'bot-1', topic: 'Client sync', start: '2026-08-13T10:00:00.000Z',
      end: '2026-08-13T10:30:00.000Z', source: 'zoom', participants: [], utterances: [],
      projectLink: { eventId: 'evt-1', icalUid: 'ical-1', attendees: [] }
    } as MeetingTranscript
    const routing = { confidence: 'unlinked', evidence: [{ evidenceId: 'event:evt-1', occurredAt: meeting.start, quote: 'unresolved' }] }
    const resolve = vi.fn().mockResolvedValue({ routing, confirmation: 'requested' })
    const write = vi.fn().mockResolvedValue('doc-1')

    await expect(createPipelineWriter({ write }, undefined, undefined, { resolve }).write(meeting)).resolves.toBe('doc-1')
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      id: 'evt-1', icalUid: 'ical-1', title: 'Client sync', startTime: meeting.start
    }), 'ingest')
    expect(write).toHaveBeenCalledWith(meeting, undefined, routing)
  })

  it('keeps ingesting ended meetings when calendar scheduling fails', async () => {
    const adapter = {
      handleWebhook: vi.fn(),
      pollEndedBots: vi.fn().mockResolvedValue(['doc-1'])
    }
    const calendarScheduler = { scheduleUpcoming: vi.fn().mockRejectedValue(new Error('calendar unreachable')) }
    const logger = { info: vi.fn(), error: vi.fn() }
    const service = createMeetingIngestService(
      { webhookSecret: 's', host: '127.0.0.1', port: 0, pollIntervalMs: 50, maxBodyBytes: 1024 },
      adapter,
      logger,
      calendarScheduler
    )

    await service.start()
    await vi.waitFor(() => expect(adapter.pollEndedBots).toHaveBeenCalled())
    await service.stop()

    expect(logger.error).toHaveBeenCalledWith('calendar_scheduling_failed', expect.objectContaining({
      error: expect.stringContaining('calendar unreachable')
    }))
    expect(logger.info).toHaveBeenCalledWith('poll_completed', { processed: 1 })
  })

  it('tells the operator once about a bot that missed its meeting, retrying only if the alert failed', async () => {
    // A missed launch used to be visible only by grepping Attendee's scheduler
    // log; the meeting was simply gone by the time anyone looked.
    const adapter = { handleWebhook: vi.fn(), pollEndedBots: vi.fn().mockResolvedValue([]) }
    const missed = { botId: 'bot_missed', reason: 'never_launched' as const, state: 'scheduled', joinAt: '2026-09-25T12:00:00Z', title: 'Weekly sync' }
    const calendarScheduler = {
      scheduleUpcoming: vi.fn().mockResolvedValue({ scheduled: [], skipped: [] }),
      findStalledBots: vi.fn().mockResolvedValue([missed])
    }
    const alertOperator = vi.fn().mockRejectedValueOnce(new Error('connector down')).mockResolvedValue(undefined)
    const logger = { info: vi.fn(), error: vi.fn() }
    const service = createMeetingIngestService(
      { webhookSecret: 's', host: '127.0.0.1', port: 0, pollIntervalMs: 20, maxBodyBytes: 1024 },
      adapter, logger, calendarScheduler, undefined, undefined, undefined, undefined, alertOperator
    )

    await service.start()
    await vi.waitFor(() => expect(calendarScheduler.findStalledBots.mock.calls.length).toBeGreaterThanOrEqual(4))
    await service.stop()

    expect(alertOperator).toHaveBeenCalledTimes(2)
    expect(alertOperator).toHaveBeenLastCalledWith(missed)
    expect(logger.error).toHaveBeenCalledWith('bot_stalled_alert_failed', expect.objectContaining({ botId: 'bot_missed' }))
    expect(logger.error).toHaveBeenCalledWith('bot_stalled', missed)
  })

  it('keeps ingesting ended meetings when the stalled-bot check fails', async () => {
    const adapter = { handleWebhook: vi.fn(), pollEndedBots: vi.fn().mockResolvedValue(['doc-1']) }
    const calendarScheduler = {
      scheduleUpcoming: vi.fn().mockResolvedValue({ scheduled: [], skipped: [] }),
      findStalledBots: vi.fn().mockRejectedValue(new Error('attendee unreachable'))
    }
    const logger = { info: vi.fn(), error: vi.fn() }
    const service = createMeetingIngestService(
      { webhookSecret: 's', host: '127.0.0.1', port: 0, pollIntervalMs: 50, maxBodyBytes: 1024 },
      adapter, logger, calendarScheduler
    )

    await service.start()
    await vi.waitFor(() => expect(adapter.pollEndedBots).toHaveBeenCalled())
    await service.stop()

    expect(logger.error).toHaveBeenCalledWith('stalled_bot_check_failed', expect.objectContaining({
      error: expect.stringContaining('attendee unreachable')
    }))
    expect(logger.info).toHaveBeenCalledWith('poll_completed', { processed: 1 })
  })

  it('still writes the transcript when analysis fails', async () => {
    const meeting = { id: 'bot-1' } as MeetingTranscript
    const summarize = vi.fn().mockRejectedValue(new Error('model unavailable'))
    const write = vi.fn().mockResolvedValue('doc-1')
    const logger = { info: vi.fn(), error: vi.fn() }

    await expect(createPipelineWriter({ write }, { summarize }, logger).write(meeting)).resolves.toBe('doc-1')
    expect(write).toHaveBeenCalledWith(meeting, undefined)
    expect(logger.error).toHaveBeenCalledWith('analysis_failed', expect.objectContaining({ meetingId: 'bot-1' }))
  })

  it('validates required service configuration without exposing values', () => {
    expect(() => loadServiceConfig({})).toThrow(
      'Missing required environment variables: ATTENDEE_API_KEY, ATTENDEE_BASE_URL, ATTENDEE_WEBHOOK_SECRET, HULY_EMAIL, HULY_PASSWORD'
    )
    expect(() => loadServiceConfig({
      ATTENDEE_API_KEY: 'key', ATTENDEE_BASE_URL: 'not-a-url', ATTENDEE_WEBHOOK_SECRET: 'secret',
      HULY_EMAIL: 'bot@example.test', HULY_PASSWORD: 'password'
    })).toThrow('ATTENDEE_BASE_URL must be an http(s) URL')
  })

  it('accepts Attendee webhook signatures encoded as base64', () => {
    const body = Buffer.from('{"trigger":"bot.state_change"}')
    const signature = createHmac('sha256', 'test-secret').update(body).digest('base64')

    expect(verifyWebhookSignature(body, signature, 'test-secret')).toBe(true)
  })

  it('serves health and rejects unsigned or incorrectly signed webhooks', async () => {
    const handleWebhook = vi.fn()
    const service = createMeetingIngestService({
      webhookSecret: 'test-secret', port: 0, host: '127.0.0.1', pollIntervalMs: 0, maxBodyBytes: 1024
    }, { handleWebhook, pollEndedBots: vi.fn() })
    services.push(service)
    const address = await service.start()

    const health = await fetch(`${address}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok' })

    const body = JSON.stringify(await fixture('attendee-ended-webhook.json'))
    const unsigned = await fetch(`${address}/webhooks/attendee/bot-state-change`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body
    })
    expect(unsigned.status).toBe(401)

    const invalid = await fetch(`${address}/webhooks/attendee/bot-state-change`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-attendee-signature': 'sha256=bad' }, body
    })
    expect(invalid.status).toBe(401)
    expect(handleWebhook).not.toHaveBeenCalled()
  })

  it('acknowledges a signed webhook only after durable processing and deduplicates retries', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'meeting-ingest-service-'))
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const transcript = await fixture<unknown[]>('attendee-transcript.json')
    const webhook = await fixture<Record<string, unknown>>('attendee-ended-webhook.json')
    const attendeeFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(bot)).mockResolvedValueOnce(jsonResponse(transcript))
      .mockResolvedValueOnce(jsonResponse(bot)).mockResolvedValueOnce(jsonResponse(transcript))
    const write = vi.fn<(meeting: MeetingTranscript) => Promise<string>>()
      .mockRejectedValueOnce(new Error('temporary Huly failure')).mockResolvedValueOnce('doc-1')
    const adapter = new AttendeeAdapter(
      { baseUrl: 'https://attendee.example.test', apiKey: 'key', maxRetries: 0 },
      { write },
      { fetch: attendeeFetch, idempotencyStore: new FileIdempotencyStore(join(directory, 'completed.json')) }
    )
    const service = createMeetingIngestService({
      webhookSecret: 'test-secret', port: 0, host: '127.0.0.1', pollIntervalMs: 0, maxBodyBytes: 1024 * 1024
    }, adapter)
    services.push(service)

    try {
      const address = await service.start()
      const body = JSON.stringify(webhook)
      const request = (): Promise<Response> => fetch(`${address}/webhooks/attendee/bot-state-change`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-attendee-signature': sign(body, 'test-secret') },
        body
      })

      expect((await request()).status).toBe(500)
      expect((await request()).status).toBe(200)
      expect((await request()).status).toBe(200)
      expect(write).toHaveBeenCalledTimes(2)
      expect(JSON.parse(await readFile(join(directory, 'completed.json'), 'utf8'))).toEqual({ bot_fixture_001: 'doc-1' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('runs polling on a non-overlapping schedule and stops cleanly', async () => {
    vi.useFakeTimers()
    let resolvePoll: (() => void) | undefined
    const pollEndedBots = vi.fn(() => new Promise<string[]>((resolve) => {
      resolvePoll = () => resolve([])
    }))
    const service = createMeetingIngestService({
      webhookSecret: 'test-secret', port: 0, host: '127.0.0.1', pollIntervalMs: 1000, maxBodyBytes: 1024
    }, { handleWebhook: vi.fn(), pollEndedBots })
    services.push(service)
    await service.start()

    await vi.advanceTimersByTimeAsync(1000)
    expect(pollEndedBots).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(3000)
    expect(pollEndedBots).toHaveBeenCalledOnce()
    resolvePoll?.()
    await vi.advanceTimersByTimeAsync(1000)
    expect(pollEndedBots).toHaveBeenCalledTimes(2)
  })
})
