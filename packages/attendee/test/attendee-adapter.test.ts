import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AttendeeAdapter,
  attendeeBotToMeetingTranscript,
  FileIdempotencyStore,
  InMemoryIdempotencyStore
} from '../src/attendee-adapter.js'
import type { MeetingTranscript } from '@nester/core'

async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T
}

const response = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
})

describe('Attendee adapter', () => {
  beforeEach(() => vi.useRealTimers())

  it('restores project-linking context from bot metadata for ingest fallback', () => {
    const transcript = attendeeBotToMeetingTranscript({
      id: 'bot-context', state: 'ended', join_at: '2026-08-12T09:00:00Z',
      events: [{ type: 'meeting_ended', created_at: '2026-08-12T09:30:00Z' }],
      metadata: {
        topic: 'Client sync',
        project_link_context: JSON.stringify({
          eventId: 'evt-1', recurringEventId: 'r-1', icalUid: 'i-1',
          organizerEmail: 'ava@example.test', attendees: [{ email: 'client@example.com' }]
        })
      }
    }, [])

    expect(transcript.projectLink).toEqual({
      eventId: 'evt-1', recurringEventId: 'r-1', icalUid: 'i-1',
      organizerEmail: 'ava@example.test', attendees: [{ email: 'client@example.com' }]
    })
  })

  it('converts recorded closed-caption JSON to a MeetingTranscript', async () => {
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const transcript = await fixture<unknown[]>('attendee-transcript.json')

    expect(attendeeBotToMeetingTranscript(bot, transcript)).toEqual({
      id: 'bot_fixture_001',
      source: 'zoom',
      topic: 'Product sync',
      start: '2026-08-12T09:00:05.000Z',
      end: '2026-08-12T09:30:00.000Z',
      participants: ['Ava', 'Ben'],
      utterances: [
        { speaker: 'Ava', ts: '2026-08-12T09:00:08.000Z', text: 'Welcome to the product sync.' },
        { speaker: 'Ben', ts: '2026-08-12T09:00:15.000Z', text: 'Thanks, Ava.' }
      ]
    })
  })

  it('normalizes explicit-offset bot instants and reads transcript milliseconds as absolute epoch time', () => {
    const transcript = attendeeBotToMeetingTranscript({
      id: 'bot-offset', state: 'ended', join_at: '2026-08-12T14:30:05+05:30',
      events: [{ type: 'meeting_ended', created_at: '2026-08-12T15:00:00+05:30' }]
    }, [{ speaker_name: 'Ava', timestamp_ms: 1786525208000, transcription: 'Hello.' }])
    expect(transcript.start).toBe('2026-08-12T09:00:05.000Z')
    expect(transcript.end).toBe('2026-08-12T09:30:00.000Z')
    if (!('utterances' in transcript)) throw new Error('expected utterances')
    expect(transcript.utterances?.[0]?.ts).toBe('2026-08-12T09:00:08.000Z')
  })

  it('rejects a relative-looking transcript timestamp instead of shifting the meeting clock', () => {
    const base = {
      id: 'bot-relative', state: 'ended', join_at: '2026-08-12T09:00:00Z',
      events: [{ type: 'meeting_ended', created_at: '2026-08-12T09:30:00Z' }]
    }
    // 3000 was previously read as "three seconds after the start"; treating it as
    // an offset silently produced a year-2083 timestamp in every meeting document.
    expect(() => attendeeBotToMeetingTranscript(base, [
      { speaker_name: 'Ava', timestamp_ms: 3000, transcription: 'Hello.' }
    ])).toThrow('outside the meeting window')
  })

  it('rejects local, impossible, or non-epoch transcript timestamps', () => {
    const base = { id: 'bot-invalid', state: 'ended', events: [{ type: 'meeting_ended', created_at: '2026-08-12T09:30:00Z' }] }
    expect(() => attendeeBotToMeetingTranscript({ ...base, join_at: '2026-08-12T09:00:00' }, [])).toThrow('explicit UTC or numeric offset')
    expect(() => attendeeBotToMeetingTranscript({ ...base, join_at: '2026-02-30T09:00:00Z' }, [])).toThrow('valid ISO-8601')
    expect(() => attendeeBotToMeetingTranscript({ ...base, join_at: '2026-08-12T09:00:00Z' }, [
      { speaker_name: 'Ava', timestamp_ms: -1, transcription: 'Before start.' }
    ])).toThrow('absolute epoch-millisecond timestamp')
  })

  it('accepts transcriber clock skew within tolerance at both ends of the meeting', () => {
    const transcript = attendeeBotToMeetingTranscript({
      id: 'bot-skew', state: 'ended', join_at: '2026-08-12T09:00:00Z',
      events: [{ type: 'meeting_ended', created_at: '2026-08-12T09:30:00Z' }]
    }, [
      { speaker_name: 'Ava', timestamp_ms: Date.parse('2026-08-12T08:56:00Z'), transcription: 'Early.' },
      { speaker_name: 'Ben', timestamp_ms: Date.parse('2026-08-12T09:34:00Z'), transcription: 'Late.' }
    ])
    if (!('utterances' in transcript)) throw new Error('expected utterances')
    expect(transcript.utterances?.map(({ ts }) => ts)).toEqual([
      '2026-08-12T08:56:00.000Z', '2026-08-12T09:34:00.000Z'
    ])
  })

  it('processes only ended state-change webhooks and hands the transcript to HulyWriter', async () => {
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const transcript = await fixture<unknown[]>('attendee-transcript.json')
    const webhook = await fixture<Record<string, unknown>>('attendee-ended-webhook.json')
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(bot))
      .mockResolvedValueOnce(response(transcript))
    const write = vi.fn<(meeting: MeetingTranscript) => Promise<string>>().mockResolvedValue('doc-1')
    const adapter = new AttendeeAdapter(
      { baseUrl: 'https://attendee.example.test', apiKey: 'test-key', maxRetries: 0 },
      { write },
      { fetch }
    )

    expect(await adapter.handleWebhook(webhook)).toBe('doc-1')
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ id: 'bot_fixture_001' }))
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://attendee.example.test/api/v1/bots/bot_fixture_001', {
      headers: { Authorization: 'Token test-key', Accept: 'application/json' }
    })
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://attendee.example.test/api/v1/bots/bot_fixture_001/transcript', {
      headers: { Authorization: 'Token test-key', Accept: 'application/json' }
    })

    expect(await adapter.handleWebhook({ ...webhook, data: { new_state: 'joining' } })).toBeUndefined()
    expect(write).toHaveBeenCalledOnce()
  })

  it('deduplicates concurrent and repeated deliveries by bot id', async () => {
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const transcript = await fixture<unknown[]>('attendee-transcript.json')
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(bot))
      .mockResolvedValueOnce(response(transcript))
    const write = vi.fn().mockResolvedValue('doc-1')
    const adapter = new AttendeeAdapter(
      { baseUrl: 'https://attendee.example.test/', apiKey: 'test-key', maxRetries: 0 },
      { write },
      { fetch, idempotencyStore: new InMemoryIdempotencyStore() }
    )

    const results = await Promise.all([adapter.processBot('bot_fixture_001'), adapter.processBot('bot_fixture_001')])
    expect(results).toEqual(['doc-1', 'doc-1'])
    expect(await adapter.processBot('bot_fixture_001')).toBe('doc-1')
    expect(write).toHaveBeenCalledOnce()
  })

  it('retries transient Attendee failures and allows a failed Huly write to be retried', async () => {
    vi.useFakeTimers()
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const transcript = await fixture<unknown[]>('attendee-transcript.json')
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ error: 'busy' }, 503))
      .mockResolvedValueOnce(response(bot))
      .mockResolvedValueOnce(response(transcript))
      .mockResolvedValueOnce(response(bot))
      .mockResolvedValueOnce(response(transcript))
    const write = vi.fn()
      .mockRejectedValueOnce(new Error('temporary Huly failure'))
      .mockResolvedValueOnce('doc-2')
    const adapter = new AttendeeAdapter(
      { baseUrl: 'https://attendee.example.test', apiKey: 'test-key', maxRetries: 1, retryDelayMs: 10 },
      { write },
      { fetch }
    )

    const first = expect(adapter.processBot('bot_fixture_001')).rejects.toThrow('temporary Huly failure')
    await vi.runAllTimersAsync()
    await first
    await expect(adapter.processBot('bot_fixture_001')).resolves.toBe('doc-2')
    expect(write).toHaveBeenCalledTimes(2)
  })

  it('persists completed bot ids across adapter restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attendee-idempotency-'))
    const path = join(directory, 'completed.json')
    try {
      const first = new FileIdempotencyStore(path)
      await first.set('bot_fixture_001', 'doc-1')

      const restarted = new FileIdempotencyStore(path)
      expect(await restarted.get('bot_fixture_001')).toBe('doc-1')
      expect(await restarted.get('unknown')).toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('proposes retention for previously completed bots during migration without rewriting Huly', async () => {
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const idempotencyStore = new InMemoryIdempotencyStore()
    await idempotencyStore.set('bot_fixture_001', 'legacy-document-id')
    const propose = vi.fn().mockResolvedValue(undefined)
    const write = vi.fn()
    const fetch = vi.fn().mockResolvedValue(response({ results: [bot], next: null }))
    const adapter = new AttendeeAdapter(
      { baseUrl: 'https://attendee.example.test', apiKey: String(1), maxRetries: 0 },
      { write },
      { fetch, idempotencyStore, retentionProposer: { propose } }
    )

    await expect(adapter.pollEndedBots()).resolves.toEqual(['legacy-document-id'])

    expect(propose).toHaveBeenCalledWith({
      recordingId: 'bot_fixture_001', endedAt: '2026-08-12T09:30:00.000Z'
    })
    expect(write).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('polls all pages of ended bots', async () => {
    const bot = await fixture<Record<string, unknown>>('attendee-ended-bot.json')
    const transcript = await fixture<unknown[]>('attendee-transcript.json')
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ results: [bot], next: 'https://attendee.example.test/api/v1/bots?cursor=next' }))
      .mockResolvedValueOnce(response(transcript))
      .mockResolvedValueOnce(response({ results: [], next: null }))
    const write = vi.fn().mockResolvedValue('doc-1')
    const adapter = new AttendeeAdapter(
      { baseUrl: 'https://attendee.example.test', apiKey: 'test-key', maxRetries: 0 },
      { write },
      { fetch }
    )

    expect(await adapter.pollEndedBots()).toEqual(['doc-1'])
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://attendee.example.test/api/v1/bots?states=ended', expect.anything())
    expect(fetch).toHaveBeenNthCalledWith(3, 'https://attendee.example.test/api/v1/bots?cursor=next', expect.anything())
  })

  it('requires Attendee configuration from the environment', () => {
    expect(() => AttendeeAdapter.fromEnv({}, { write: vi.fn() })).toThrow(
      'ATTENDEE_BASE_URL and ATTENDEE_API_KEY are required'
    )
  })

  describe('transcript settling', () => {
    const endedAt = '2026-08-12T09:30:00.000Z'
    const recentBot = {
      id: 'bot_recent', state: 'ended', join_at: '2026-08-12T09:00:00Z',
      metadata: { topic: 'Product sync' },
      events: [
        { type: 'joined_meeting', created_at: '2026-08-12T09:00:00Z' },
        { type: 'meeting_ended', created_at: endedAt },
        { type: 'post_processing_completed', created_at: endedAt }
      ]
    }
    const utterance = (text: string, at: string): unknown => ({
      speaker_name: 'Ava', timestamp_ms: Date.parse(at), transcription: text
    })
    const partial = [utterance('Hello.', '2026-08-12T09:01:00Z')]
    const complete = [...partial, utterance('And the rest.', '2026-08-12T09:20:00Z')]

    const build = (fetch: ReturnType<typeof vi.fn>, write: ReturnType<typeof vi.fn>, now: () => number) =>
      new AttendeeAdapter(
        { baseUrl: 'https://attendee.example.test', apiKey: 'test-key', maxRetries: 0 },
        { write },
        { fetch, now, transcriptSettling: { minStableMs: 60_000, maxDeferralMs: 1_800_000 } }
      )

    it('does not mistake a stalled transcript for a finished one', async () => {
      // The live failure: an eighty-seven minute workshop was written from a
      // single five-second utterance. One utterance transcribed, the rest sat
      // behind a blocked worker, and the count held still long enough to look
      // settled. Stillness only means finished once the transcript covers the
      // meeting.
      let now = Date.parse(endedAt) + 30_000
      const write = vi.fn().mockResolvedValue('doc-1')
      const fetch = vi.fn()
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(partial))
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(partial))
      const adapter = build(fetch, write, () => now)

      await adapter.pollEndedBots()
      now += 120_000                       // well past minStableMs
      await adapter.pollEndedBots()

      expect(write).not.toHaveBeenCalled()
    })

    it('writes once the transcript actually covers the meeting', async () => {
      let now = Date.parse(endedAt) + 30_000
      const write = vi.fn().mockResolvedValue('doc-1')
      const fetch = vi.fn()
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(complete))
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(complete))
      const adapter = build(fetch, write, () => now)

      await adapter.pollEndedBots()
      now += 120_000
      await adapter.pollEndedBots()

      expect(write).toHaveBeenCalledOnce()
    })

    it('still writes a stalled transcript once deferral runs out', async () => {
      // A sparse recording must not be dropped for ever; it is delayed, not lost.
      const write = vi.fn().mockResolvedValue('doc-1')
      const fetch = vi.fn()
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(partial))
      const adapter = build(fetch, write, () => Date.parse(endedAt) + 1_900_000)

      await adapter.pollEndedBots()

      expect(write).toHaveBeenCalledOnce()
    })

    it('defers a freshly ended bot whose transcript is still growing', async () => {
      let now = Date.parse(endedAt) + 30_000
      const fetch = vi.fn()
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(partial))
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(complete))
        .mockResolvedValueOnce(response({ results: [recentBot], next: null }))
        .mockResolvedValueOnce(response(complete))
      const write = vi.fn().mockResolvedValue('doc-settled')
      const adapter = build(fetch, write, () => now)

      // First sight of the transcript is never trusted: Attendee omits utterances
      // that its worker has not transcribed yet.
      expect(await adapter.pollEndedBots()).toEqual([])
      expect(write).not.toHaveBeenCalled()

      now += 300_000
      expect(await adapter.pollEndedBots()).toEqual([])
      expect(write).not.toHaveBeenCalled()

      now += 300_000
      expect(await adapter.pollEndedBots()).toEqual(['doc-settled'])
      expect(write).toHaveBeenCalledOnce()
      expect(write.mock.calls[0]?.[0]).toMatchObject({
        id: 'bot_recent',
        utterances: [
          { text: 'Hello.', ts: '2026-08-12T09:01:00.000Z' },
          { text: 'And the rest.', ts: '2026-08-12T09:20:00.000Z' }
        ]
      })
    })

    it('does not commit a deferred webhook delivery, leaving it to the poller', async () => {
      const now = Date.parse(endedAt) + 30_000
      const store = new InMemoryIdempotencyStore()
      const fetch = vi.fn()
        .mockResolvedValueOnce(response(recentBot))
        .mockResolvedValueOnce(response(partial))
      const write = vi.fn().mockResolvedValue('doc-early')
      const adapter = new AttendeeAdapter(
        { baseUrl: 'https://attendee.example.test', apiKey: 'test-key', maxRetries: 0 },
        { write },
        { fetch, now: () => now, idempotencyStore: store, transcriptSettling: { minStableMs: 60_000 } }
      )

      expect(await adapter.handleWebhook({
        bot_id: 'bot_recent', trigger: 'bot.state_change', data: { new_state: 'ended' }
      })).toBeUndefined()
      expect(write).not.toHaveBeenCalled()
      expect(await store.get('bot_recent')).toBeUndefined()
    })

    it('writes a transcript that never settles once the deferral bound is reached', async () => {
      let now = Date.parse(endedAt) + 30_000
      const fetch = vi.fn().mockImplementation((url: string) => Promise.resolve(
        url.endsWith('/transcript')
          ? response([utterance(`grew at ${now}`, '2026-08-12T09:01:00Z')])
          : response({ results: [recentBot], next: null })
      ))
      const write = vi.fn().mockResolvedValue('doc-bounded')
      const adapter = build(fetch, write, () => now)

      expect(await adapter.pollEndedBots()).toEqual([])

      now = Date.parse(endedAt) + 1_800_000
      expect(await adapter.pollEndedBots()).toEqual(['doc-bounded'])
      expect(write).toHaveBeenCalledOnce()
    })
  })
})
