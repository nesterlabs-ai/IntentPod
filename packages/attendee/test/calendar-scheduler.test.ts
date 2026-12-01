import { describe, expect, it, vi } from 'vitest'

import { CalendarScheduler } from '../src/calendar-scheduler.js'

const NOW = new Date('2026-08-13T09:00:00.000Z')

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt_1',
    calendar_id: 'cal_1',
    meeting_url: 'https://us06web.zoom.us/j/123?pwd=abc',
    start_time: '2026-08-13T10:00:00Z',
    end_time: '2026-08-13T11:00:00Z',
    is_deleted: false,
    name: 'Product sync',
    bots: [],
    ...overrides
  }
}

function scheduler(fetchMock: typeof globalThis.fetch, overrides: Record<string, unknown> = {}) {
  return new CalendarScheduler({
    baseUrl: 'https://attendee.example/',
    apiKey: 'test-key',
    lookaheadMs: 24 * 60 * 60 * 1000,
    adhocLookbehindMs: 4 * 60 * 60 * 1000,
    botName: 'NesterAI',
    transcriptionSettings: { deepgram: { language: 'multi' } },
    maxUptimeMs: 3 * 60 * 60 * 1000,
    retryDelayMs: 0,
    ...overrides
  } as never, fetchMock)
}

describe('CalendarScheduler', () => {
  it('requests project confirmation before scheduling and embeds resolution context for ingest fallback', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ results: [event({
        recurring_event_id: 'recurring-1',
        ical_uid: 'ical-1',
        organizer: { email: 'ava@example.test' },
        attendees: [{ email: 'client@acme.example', response_status: 'accepted' }]
      })], next: null }))
      .mockResolvedValueOnce(json({ id: 'bot_new' }))
    const confirmProject = vi.fn().mockRejectedValue(new Error('Slack unavailable'))

    const outcome = await new CalendarScheduler({
      baseUrl: 'https://attendee.example/', apiKey: 'test-key', lookaheadMs: 86_400_000,
      adhocLookbehindMs: 4 * 60 * 60 * 1000,
      botName: 'NesterAI', transcriptionSettings: {}, maxUptimeMs: 10_800_000, retryDelayMs: 0
    }, fetchMock as never, { confirmProject }).scheduleUpcoming(NOW)

    expect(outcome.scheduled).toHaveLength(1)
    expect(confirmProject).toHaveBeenCalledWith(expect.objectContaining({
      id: 'evt_1', recurringEventId: 'recurring-1', icalUid: 'ical-1',
      organizerEmail: 'ava@example.test', attendees: [{ email: 'client@acme.example', accepted: true }]
    }))
    const body = JSON.parse((vi.mocked(fetchMock).mock.calls[1][1] as RequestInit).body as string)
    expect(JSON.parse(body.metadata.project_link_context)).toMatchObject({
      eventId: 'evt_1', recurringEventId: 'recurring-1', icalUid: 'ical-1', organizerEmail: 'ava@example.test'
    })
  })

  it('schedules a bot for an upcoming event that has no bot yet', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ results: [event()], next: null }))
      .mockResolvedValueOnce(json({ id: 'bot_new' }))

    const outcome = await scheduler(fetchMock as never).scheduleUpcoming(NOW)

    const listUrl = vi.mocked(fetchMock).mock.calls[0][0] as string
    expect(listUrl).toContain('https://attendee.example/api/v1/calendar_events?')
    expect(listUrl).toContain(`start_time_gte=${encodeURIComponent(new Date(NOW.getTime() - 4 * 60 * 60 * 1000).toISOString())}`)

    const [createUrl, createInit] = vi.mocked(fetchMock).mock.calls[1] as [string, RequestInit]
    expect(createUrl).toBe('https://attendee.example/api/v1/bots')
    expect(createInit.method).toBe('POST')
    expect(JSON.parse(createInit.body as string)).toEqual({
      calendar_event_id: 'evt_1',
      bot_name: 'NesterAI',
      transcription_settings: { deepgram: { language: 'multi' } },
      automatic_leave_settings: { max_uptime_seconds: 10_800 },
      // metadata.topic is what makes the Huly document title read as the meeting
      // name rather than the bot id.
      metadata: { calendar_event_id: 'evt_1', topic: 'Product sync' }
    })
    expect(outcome.scheduled).toEqual([
      { eventId: 'evt_1', botId: 'bot_new', startTime: '2026-08-13T10:00:00Z', name: 'Product sync', mode: 'scheduled' }
    ])
  })

  it('omits the topic when the event has no name, keeping metadata valid', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ results: [event({ name: '' })], next: null }))
      .mockResolvedValueOnce(json({ id: 'bot_new' }))

    await scheduler(fetchMock as never).scheduleUpcoming(NOW)

    const [, createInit] = vi.mocked(fetchMock).mock.calls[1] as [string, RequestInit]
    // Attendee rejects empty metadata objects, so calendar_event_id must remain.
    expect(JSON.parse(createInit.body as string).metadata).toEqual({ calendar_event_id: 'evt_1' })
  })

  it('never double-books an event that already has a bot', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      json({ results: [event({ bots: [{ id: 'bot_existing', state: 'scheduled' }] })], next: null })
    )

    const outcome = await scheduler(fetchMock as never).scheduleUpcoming(NOW)

    expect(outcome.scheduled).toEqual([])
    expect(outcome.skipped).toEqual([{ eventId: 'evt_1', reason: 'bot_already_exists' }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('skips deleted events, events without a meeting URL, and events beyond the lookahead', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({
      results: [
        event({ id: 'evt_deleted', is_deleted: true }),
        event({ id: 'evt_no_url', meeting_url: '' }),
        event({ id: 'evt_far', start_time: '2026-08-20T10:00:00Z' })
      ],
      next: null
    }))

    const outcome = await scheduler(fetchMock as never).scheduleUpcoming(NOW)

    expect(outcome.scheduled).toEqual([])
    expect(outcome.skipped).toEqual([
      { eventId: 'evt_deleted', reason: 'event_deleted' },
      { eventId: 'evt_no_url', reason: 'no_meeting_url' },
      { eventId: 'evt_far', reason: 'beyond_lookahead' }
    ])
  })

  it('follows cursor pagination across pages', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ results: [event({ id: 'evt_a' })], next: 'https://attendee.example/api/v1/calendar_events?cursor=2' }))
      .mockResolvedValueOnce(json({ id: 'bot_a' }))
      .mockResolvedValueOnce(json({ results: [event({ id: 'evt_b' })], next: null }))
      .mockResolvedValueOnce(json({ id: 'bot_b' }))

    const outcome = await scheduler(fetchMock as never).scheduleUpcoming(NOW)

    expect(outcome.scheduled.map(({ botId }) => botId)).toEqual(['bot_a', 'bot_b'])
    expect(vi.mocked(fetchMock).mock.calls[2][0]).toBe('https://attendee.example/api/v1/calendar_events?cursor=2')
  })

  it('filters to a single calendar when configured', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ results: [], next: null }))

    await scheduler(fetchMock as never, { calendarId: 'cal_only' }).scheduleUpcoming(NOW)

    expect(vi.mocked(fetchMock).mock.calls[0][0]).toContain('calendar_id=cal_only')
  })

  it('surfaces a clear error when Attendee rejects the bot creation', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ results: [event()], next: null }))
      .mockResolvedValue(json({ error: 'Zoom App credentials are required' }, 400))

    await expect(scheduler(fetchMock as never).scheduleUpcoming(NOW)).rejects.toThrow(
      'Attendee request failed with HTTP 400: POST https://attendee.example/api/v1/bots'
    )
  })

  it('caps how long every bot it creates may stay in a meeting', async () => {
    // Without a ceiling, one bot wedged in a dead Zoom session held both Attendee
    // worker slots for two days and no later meeting got a bot.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ results: [event(), event({ id: 'evt_live', start_time: '2026-08-13T08:30:00Z' })], next: null }))
      .mockResolvedValueOnce(json({ id: 'bot_scheduled' }))
      .mockResolvedValueOnce(json({ results: [] }))
      .mockResolvedValueOnce(json({ id: 'bot_immediate' }))

    await scheduler(fetchMock as never, { maxUptimeMs: 2 * 60 * 60 * 1000 }).scheduleUpcoming(NOW)

    const creates = vi.mocked(fetchMock).mock.calls
      .filter(([, init]) => (init as RequestInit).method === 'POST')
      .map(([, init]) => JSON.parse((init as RequestInit).body as string))
    expect(creates).toHaveLength(2)
    for (const body of creates) expect(body.automatic_leave_settings).toEqual({ max_uptime_seconds: 7_200 })
  })

  it('reports a scheduled bot that was never launched and one that never left, and nothing healthy', async () => {
    // On 2026-09-25 a scheduled bot sat unlaunched past its join time while
    // Attendee logged "Launching" every tick; nothing said so until someone asked.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({
        results: [
          { id: 'bot_missed', state: 'scheduled', join_at: '2026-08-13T08:50:00Z', metadata: { topic: 'Weekly sync' } },
          { id: 'bot_stuck', state: 'joined_recording', join_at: '2026-08-11T03:30:00Z', metadata: null },
          { id: 'bot_live', state: 'joined_recording', join_at: '2026-08-13T08:00:00Z' },
          { id: 'bot_done', state: 'ended', join_at: '2026-08-12T03:30:00Z' },
          { id: 'bot_adhoc', state: 'joined_recording', join_at: null }
        ],
        next: 'https://attendee.example/api/v1/bots?cursor=2'
      }))
      .mockResolvedValueOnce(json({ results: [{ id: 'bot_left', state: 'leaving', join_at: '2026-08-12T01:00:00Z' }], next: null }))

    const stalled = await scheduler(fetchMock as never).findStalledBots(NOW)

    const listUrl = new URL(vi.mocked(fetchMock).mock.calls[0][0] as string)
    expect(listUrl.pathname).toBe('/api/v1/bots')
    expect(listUrl.searchParams.get('join_at_before')).toBe('2026-08-13T08:57:00.000Z')
    expect(listUrl.searchParams.get('join_at_after')).toBe('2026-08-06T09:00:00.000Z')
    expect(stalled).toEqual([
      { botId: 'bot_missed', reason: 'never_launched', state: 'scheduled', joinAt: '2026-08-13T08:50:00Z', title: 'Weekly sync' },
      { botId: 'bot_stuck', reason: 'overstayed', state: 'joined_recording', joinAt: '2026-08-11T03:30:00Z' },
      { botId: 'bot_left', reason: 'overstayed', state: 'leaving', joinAt: '2026-08-12T01:00:00Z' }
    ])
  })

  it('stays disabled unless CALENDAR_SCHEDULING is explicitly true', () => {
    expect(CalendarScheduler.fromEnv({})).toBeUndefined()
    expect(CalendarScheduler.fromEnv({
      CALENDAR_SCHEDULING: 'false',
      ATTENDEE_BASE_URL: 'https://attendee.example',
      ATTENDEE_API_KEY: 'k'
    })).toBeUndefined()
    expect(CalendarScheduler.fromEnv({
      CALENDAR_SCHEDULING: 'true',
      ATTENDEE_BASE_URL: 'https://attendee.example',
      ATTENDEE_API_KEY: 'k'
    })).toBeInstanceOf(CalendarScheduler)
  })

  it('rejects malformed scheduling configuration instead of guessing', () => {
    expect(() => CalendarScheduler.fromEnv({
      CALENDAR_SCHEDULING: 'true',
      ATTENDEE_BASE_URL: 'https://attendee.example',
      ATTENDEE_API_KEY: 'k',
      CALENDAR_LOOKAHEAD_MS: '-5'
    })).toThrow('CALENDAR_LOOKAHEAD_MS must be a positive integer of milliseconds')

    expect(() => CalendarScheduler.fromEnv({
      CALENDAR_SCHEDULING: 'true',
      ATTENDEE_BASE_URL: 'https://attendee.example',
      ATTENDEE_API_KEY: 'k',
      CALENDAR_MAX_BOT_UPTIME_MS: '0'
    })).toThrow('CALENDAR_MAX_BOT_UPTIME_MS must be a positive integer of milliseconds')

    expect(() => CalendarScheduler.fromEnv({
      CALENDAR_SCHEDULING: 'true',
      ATTENDEE_BASE_URL: 'https://attendee.example',
      ATTENDEE_API_KEY: 'k',
      CALENDAR_TRANSCRIPTION_SETTINGS: '{not json'
    })).toThrow('CALENDAR_TRANSCRIPTION_SETTINGS must be valid JSON')

    expect(() => CalendarScheduler.fromEnv({
      CALENDAR_SCHEDULING: 'true',
      ATTENDEE_API_KEY: 'k'
    })).toThrow('ATTENDEE_BASE_URL and ATTENDEE_API_KEY are required for calendar scheduling')
  })

  describe('ad-hoc invitation to a meeting already under way', () => {
    // Invited at 10:30 to a meeting that runs 10:00-11:00.
    const DURING = new Date('2026-08-13T10:30:00.000Z')

    it('joins immediately by meeting URL rather than booking a past start time', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ results: [event()], next: null }))
        .mockResolvedValueOnce(json({ results: [], next: null }))
        .mockResolvedValueOnce(json({ id: 'bot_adhoc' }))

      const outcome = await scheduler(fetchMock as never).scheduleUpcoming(DURING)

      expect(outcome.scheduled).toEqual([
        { eventId: 'evt_1', botId: 'bot_adhoc', startTime: '2026-08-13T10:00:00Z', name: 'Product sync', mode: 'immediate' }
      ])
      const [createUrl, createInit] = vi.mocked(fetchMock).mock.calls[2] as [string, RequestInit]
      expect(createUrl).toBe('https://attendee.example/api/v1/bots')
      const body = JSON.parse(createInit.body as string)
      // calendar_event_id would make Attendee derive join_at from the event and
      // reject it as being in the past; no join_at at all means "join now".
      expect(body.calendar_event_id).toBeUndefined()
      expect(body.join_at).toBeUndefined()
      expect(body.meeting_url).toBe('https://us06web.zoom.us/j/123?pwd=abc')
      expect(body.deduplication_key).toBe('nesterai-adhoc:evt_1')
      // The ad-hoc bot has no calendar link, so metadata is the only carrier of
      // the meeting name and project context.
      expect(body.metadata).toMatchObject({ calendar_event_id: 'evt_1', topic: 'Product sync' })
    })

    it('looks back far enough to see an event that already started', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ results: [], next: null }))

      await scheduler(fetchMock as never).scheduleUpcoming(DURING)

      const listUrl = vi.mocked(fetchMock).mock.calls[0][0] as string
      const earliest = new Date(DURING.getTime() - 4 * 60 * 60 * 1000).toISOString()
      expect(listUrl).toContain(`start_time_gte=${encodeURIComponent(earliest)}`)
    })

    it('does not join the same in-progress event twice', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ results: [event()], next: null }))
        .mockResolvedValueOnce(json({ results: [{ id: 'bot_adhoc' }], next: null }))

      const outcome = await scheduler(fetchMock as never).scheduleUpcoming(DURING)

      expect(outcome.scheduled).toEqual([])
      expect(outcome.skipped).toEqual([{ eventId: 'evt_1', reason: 'adhoc_bot_already_exists' }])
      const dedupeUrl = vi.mocked(fetchMock).mock.calls[1][0] as string
      expect(dedupeUrl).toContain(`deduplication_key=${encodeURIComponent('nesterai-adhoc:evt_1')}`)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('does not dial into a meeting that has already finished', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ results: [event()], next: null }))

      const outcome = await scheduler(fetchMock as never)
        .scheduleUpcoming(new Date('2026-08-13T11:30:00.000Z'))

      expect(outcome.scheduled).toEqual([])
      expect(outcome.skipped).toEqual([{ eventId: 'evt_1', reason: 'already_ended' }])
    })

    it('declines a started event with no end time rather than guessing', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ results: [event({ end_time: null })], next: null }))

      const outcome = await scheduler(fetchMock as never).scheduleUpcoming(DURING)

      expect(outcome.skipped).toEqual([{ eventId: 'evt_1', reason: 'no_end_time' }])
    })

    it('leaves an in-progress event alone when ad-hoc joining is disabled', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ results: [event()], next: null }))

      const outcome = await scheduler(fetchMock as never, { adhocLookbehindMs: 0 }).scheduleUpcoming(DURING)

      expect(outcome.scheduled).toEqual([])
      expect(outcome.skipped).toEqual([{ eventId: 'evt_1', reason: 'adhoc_join_disabled' }])
    })

    it('still books a future event through the calendar event association', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ results: [event()], next: null }))
        .mockResolvedValueOnce(json({ id: 'bot_scheduled' }))

      const outcome = await scheduler(fetchMock as never).scheduleUpcoming(NOW)

      expect(outcome.scheduled[0]?.mode).toBe('scheduled')
      const body = JSON.parse((vi.mocked(fetchMock).mock.calls[1][1] as RequestInit).body as string)
      expect(body.calendar_event_id).toBe('evt_1')
      expect(body.deduplication_key).toBeUndefined()
    })

    it('rejects a negative ad-hoc lookbehind', () => {
      expect(() => CalendarScheduler.fromEnv({
        CALENDAR_SCHEDULING: 'true',
        ATTENDEE_BASE_URL: 'https://attendee.example',
        ATTENDEE_API_KEY: 'k',
        CALENDAR_ADHOC_LOOKBEHIND_MS: '-1'
      })).toThrow('CALENDAR_ADHOC_LOOKBEHIND_MS must be a non-negative integer of milliseconds')
    })
  })
})
