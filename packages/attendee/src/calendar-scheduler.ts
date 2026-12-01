import { delay, isRetryableStatus } from '@nester/core'

/**
 * Attendee syncs calendar events and launches bots that are already in the
 * scheduled state, but it never creates a bot from an event (see upstream
 * sync_calendar_task: "Bots for the event that are not in the scheduled state
 * cannot be changed so will be ignored"). This closes that gap: it turns a
 * calendar invitation into a scheduled bot, which Attendee's own scheduler then
 * joins at start time.
 */

export interface CalendarSchedulerConfig {
  baseUrl: string
  apiKey: string
  /** How far ahead to schedule bots. Events beyond this are left for a later run. */
  lookaheadMs: number
  /**
   * How far back to look for meetings that are already under way. Inviting the bot
   * after a meeting has started is a normal ad-hoc request, but such an event is
   * in the past and would otherwise never be seen. Zero disables ad-hoc joining.
   */
  adhocLookbehindMs: number
  botName: string
  /** Passed through to Attendee verbatim; selects the transcription provider. */
  transcriptionSettings: Record<string, unknown>
  /** Restrict to one calendar. Omit to schedule across every connected calendar. */
  calendarId?: string
  /**
   * Hard ceiling on how long a bot may stay in a meeting. Attendee's own default
   * is unbounded, and its silence and alone-in-meeting timeouts only fire while
   * the bot is still receiving media: on 2026-09-23 a bot wedged in a dead Zoom
   * session sat "recording" for two days, holding both worker slots, and every
   * meeting after it silently never got a bot.
   */
  maxUptimeMs: number
  maxRetries?: number
  retryDelayMs?: number
}

export interface CalendarEvent {
  id: string
  meetingUrl?: string
  startTime: string
  endTime?: string
  name?: string
  isDeleted: boolean
  botCount: number
  recurringEventId?: string
  icalUid?: string
  organizerEmail?: string
  attendees: Array<{ email: string; accepted?: boolean }>
}

/**
 * A bot that should have been in a meeting by now and is not, or that should
 * have left one long ago. Facts only; the connector words them.
 */
export interface StalledBot {
  botId: string
  reason: 'never_launched' | 'overstayed'
  state: string
  joinAt: string
  title?: string
}

export interface ScheduleOutcome {
  scheduled: Array<{ eventId: string; botId: string; startTime: string; name?: string; mode: 'scheduled' | 'immediate' }>
  skipped: Array<{ eventId: string; reason: string }>
}

interface EventPage {
  results: CalendarEvent[]
  next: string | null
}

export class CalendarScheduler {
  private readonly baseUrl: string
  private readonly maxRetries: number
  private readonly retryDelayMs: number

  constructor(
    private readonly config: CalendarSchedulerConfig,
    private readonly fetchClient: typeof globalThis.fetch = globalThis.fetch,
    private readonly dependencies: {
      confirmProject?: (event: {
        id: string
        recurringEventId?: string
        icalUid?: string
        title: string
        startTime: string
        organizerEmail?: string
        attendees: Array<{ email: string; accepted?: boolean }>
      }) => Promise<unknown>
    } = {}
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.maxRetries = config.maxRetries ?? 3
    this.retryDelayMs = config.retryDelayMs ?? 250
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    fetchClient: typeof globalThis.fetch = globalThis.fetch,
    dependencies: ConstructorParameters<typeof CalendarScheduler>[2] = {}
  ): CalendarScheduler | undefined {
    // Absent CALENDAR_SCHEDULING=true the service behaves exactly as before, so
    // enabling calendar joins is an explicit decision rather than a side effect
    // of connecting a calendar.
    if (env.CALENDAR_SCHEDULING !== 'true') return undefined
    if (!env.ATTENDEE_BASE_URL || !env.ATTENDEE_API_KEY) {
      throw new Error('ATTENDEE_BASE_URL and ATTENDEE_API_KEY are required for calendar scheduling')
    }

    return new CalendarScheduler({
      baseUrl: env.ATTENDEE_BASE_URL,
      apiKey: env.ATTENDEE_API_KEY,
      lookaheadMs: positiveInteger(env.CALENDAR_LOOKAHEAD_MS, 24 * 60 * 60 * 1000, 'CALENDAR_LOOKAHEAD_MS'),
      adhocLookbehindMs: nonNegativeInteger(env.CALENDAR_ADHOC_LOOKBEHIND_MS, 4 * 60 * 60 * 1000, 'CALENDAR_ADHOC_LOOKBEHIND_MS'),
      botName: env.CALENDAR_BOT_NAME ?? 'NesterAI',
      maxUptimeMs: positiveInteger(env.CALENDAR_MAX_BOT_UPTIME_MS, 3 * 60 * 60 * 1000, 'CALENDAR_MAX_BOT_UPTIME_MS'),
      transcriptionSettings: parseTranscriptionSettings(env.CALENDAR_TRANSCRIPTION_SETTINGS),
      ...(env.CALENDAR_ID ? { calendarId: env.CALENDAR_ID } : {})
    }, fetchClient, dependencies)
  }

  /**
   * Schedules a bot for every upcoming event that has a meeting URL and no bot
   * yet. Uses Attendee's own event->bots association as the dedupe key, so a
   * restart or a lost local file cannot double-book a meeting.
   */
  async scheduleUpcoming(now: Date = new Date()): Promise<ScheduleOutcome> {
    const outcome: ScheduleOutcome = { scheduled: [], skipped: [] }
    const horizon = new Date(now.getTime() + this.config.lookaheadMs)

    // Looking back as well as forward is what makes an ad-hoc invitation work: the
    // event of a meeting that is already running started in the past, so a
    // start_time_gte of "now" hides it and the bot silently never joins.
    const earliest = new Date(now.getTime() - this.config.adhocLookbehindMs)
    const query = new URLSearchParams({ start_time_gte: earliest.toISOString() })
    if (this.config.calendarId) query.set('calendar_id', this.config.calendarId)
    let url: string | null = `${this.baseUrl}/api/v1/calendar_events?${query.toString()}`

    while (url !== null) {
      const page = parseEventPage(await this.request('GET', url))
      for (const event of page.results) {
        const reason = this.skipReason(event, now, horizon)
        if (reason !== undefined) {
          outcome.skipped.push({ eventId: event.id, reason })
          continue
        }

        const inProgress = new Date(event.startTime).getTime() <= now.getTime()
        if (inProgress && await this.hasAdhocBot(event)) {
          outcome.skipped.push({ eventId: event.id, reason: 'adhoc_bot_already_exists' })
          continue
        }

        const botId = inProgress ? await this.createImmediateBot(event) : await this.createScheduledBot(event)
        outcome.scheduled.push({
          eventId: event.id,
          botId,
          startTime: event.startTime,
          mode: inProgress ? 'immediate' : 'scheduled',
          ...(event.name ? { name: event.name } : {})
        })
      }
      url = page.next
    }

    return outcome
  }

  /**
   * Bots that Attendee was meant to launch and did not, or that are still in a
   * meeting well past the uptime ceiling. Both were invisible on 2026-09-25:
   * Attendee logged "Launching scheduled bot" every tick while the launch sat
   * behind a wedged bot in the queue, and nothing anywhere said so.
   *
   * Only bots with a join time are seen; one created with no join_at (an ad-hoc
   * join) is out of reach of the listing's time filter.
   */
  async findStalledBots(now: Date = new Date()): Promise<StalledBot[]> {
    const launchGraceMs = 3 * 60 * 1000
    // The ceiling should already have removed a bot by this point; the margin
    // covers Attendee's leave and post-processing so a bot that is merely
    // finishing up is not reported.
    const overstayMs = this.config.maxUptimeMs + 30 * 60 * 1000
    const query = new URLSearchParams({
      join_at_after: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      join_at_before: new Date(now.getTime() - launchGraceMs).toISOString()
    })
    const stalled: StalledBot[] = []
    let url: string | null = `${this.baseUrl}/api/v1/bots?${query.toString()}`
    while (url !== null) {
      const page = await this.request('GET', url)
      if (!isRecord(page) || !Array.isArray(page.results)) {
        throw new Error('Attendee returned no bot list when checking for stalled bots')
      }
      for (const bot of page.results) {
        if (!isRecord(bot) || typeof bot.id !== 'string' || typeof bot.state !== 'string' || typeof bot.join_at !== 'string') continue
        const joinAt = new Date(bot.join_at).getTime()
        if (!Number.isFinite(joinAt)) continue
        const reason = bot.state === 'scheduled'
          ? 'never_launched'
          : IN_MEETING_STATES.has(bot.state) && now.getTime() - joinAt > overstayMs ? 'overstayed' : undefined
        if (reason === undefined) continue
        const title = isRecord(bot.metadata) && typeof bot.metadata.topic === 'string' ? bot.metadata.topic : undefined
        stalled.push({ botId: bot.id, reason, state: bot.state, joinAt: bot.join_at, ...(title ? { title } : {}) })
      }
      url = typeof page.next === 'string' && page.next.length > 0 ? page.next : null
    }
    return stalled
  }

  private skipReason(event: CalendarEvent, now: Date, horizon: Date): string | undefined {
    if (event.isDeleted) return 'event_deleted'
    if (!event.meetingUrl) return 'no_meeting_url'
    // Any existing bot means this event is already handled. Deliberately not
    // retrying failed bots here: re-joining a meeting that already had a bot
    // risks duplicate recordings and duplicate transcription spend.
    if (event.botCount > 0) return 'bot_already_exists'
    const start = new Date(event.startTime).getTime()
    if (start > horizon.getTime()) return 'beyond_lookahead'
    if (start > now.getTime()) return undefined

    if (this.config.adhocLookbehindMs === 0) return 'adhoc_join_disabled'
    // A meeting still in progress is worth joining late; one that has already
    // finished is not. Without an end time there is no way to tell them apart,
    // so decline rather than dial into a meeting that ended hours ago.
    if (event.endTime === undefined) return 'no_end_time'
    const end = new Date(event.endTime).getTime()
    if (!Number.isFinite(end)) return 'no_end_time'
    if (end <= now.getTime()) return 'already_ended'
    return undefined
  }

  /**
   * An ad-hoc bot is created from the meeting URL, so Attendee does not link it to
   * the calendar event and `botCount` stays zero. Its deduplication key is the
   * durable record that this event was already joined.
   */
  private async hasAdhocBot(event: CalendarEvent): Promise<boolean> {
    const query = new URLSearchParams({ deduplication_key: adhocDeduplicationKey(event.id) })
    const page = await this.request('GET', `${this.baseUrl}/api/v1/bots?${query.toString()}`)
    if (!isRecord(page) || !Array.isArray(page.results)) {
      throw new Error(`Attendee returned no bot list when checking event ${event.id}`)
    }
    return page.results.length > 0
  }

  /** A bot Attendee launches itself at the event's start time. */
  private async createScheduledBot(event: CalendarEvent): Promise<string> {
    return this.createBot(event, { calendar_event_id: event.id })
  }

  /**
   * A bot that joins right now, for a meeting already under way. Attendee derives
   * `join_at` from the event whenever `calendar_event_id` is supplied and rejects a
   * `join_at` in the past, so an in-progress meeting cannot be booked that way at
   * all. Posting the meeting URL with no `join_at` creates a READY bot instead,
   * which joins immediately.
   */
  private async createImmediateBot(event: CalendarEvent): Promise<string> {
    return this.createBot(event, {
      meeting_url: event.meetingUrl as string,
      deduplication_key: adhocDeduplicationKey(event.id)
    })
  }

  private async createBot(event: CalendarEvent, target: Record<string, unknown>): Promise<string> {
    const projectLinkContext = {
      eventId: event.id,
      ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
      ...(event.icalUid ? { icalUid: event.icalUid } : {}),
      ...(event.organizerEmail ? { organizerEmail: event.organizerEmail } : {}),
      attendees: event.attendees
    }
    if (this.dependencies.confirmProject) {
      try {
        await this.dependencies.confirmProject({
          id: event.id,
          ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
          ...(event.icalUid ? { icalUid: event.icalUid } : {}),
          title: event.name ?? event.id,
          startTime: event.startTime,
          ...(event.organizerEmail ? { organizerEmail: event.organizerEmail } : {}),
          attendees: event.attendees
        })
      } catch {
        // Slack confirmation is advisory. Bot scheduling must fail open.
      }
    }
    // The bot API exposes no link back to its calendar event, so the event name
    // is stamped into metadata.topic here. Without it the ingested Huly document
    // is titled by bot id instead of the meeting name. Attendee requires string
    // keys and values in metadata. This matters most for an ad-hoc join, which
    // carries no calendar_event_id for the pipeline to fall back on.
    const body = {
      ...target,
      bot_name: this.config.botName,
      transcription_settings: this.config.transcriptionSettings,
      // Attendee fills every other leave setting with its defaults.
      automatic_leave_settings: { max_uptime_seconds: Math.ceil(this.config.maxUptimeMs / 1000) },
      metadata: {
        calendar_event_id: event.id,
        ...(this.dependencies.confirmProject ? { project_link_context: JSON.stringify(projectLinkContext) } : {}),
        ...(event.name ? { topic: event.name } : {})
      }
    }
    const created = await this.request('POST', `${this.baseUrl}/api/v1/bots`, body)
    if (!isRecord(created) || typeof created.id !== 'string') {
      throw new Error(`Attendee returned no bot id when scheduling event ${event.id}`)
    }
    return created.id
  }

  private async request(method: 'GET' | 'POST', url: string, body?: unknown): Promise<unknown> {
    let attempt = 0
    while (true) {
      try {
        const result = await this.fetchClient(url, {
          method,
          headers: {
            Authorization: `Token ${this.config.apiKey}`,
            Accept: 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        })
        if (result.ok) return await result.json()
        if (!isRetryableStatus(result.status) || attempt >= this.maxRetries) {
          throw new Error(`Attendee request failed with HTTP ${result.status}: ${method} ${url}`)
        }
      } catch (error) {
        if (attempt >= this.maxRetries || (error instanceof Error && error.message.startsWith('Attendee request failed'))) {
          throw error
        }
      }

      await delay(this.retryDelayMs * (2 ** attempt))
      attempt += 1
    }
  }
}

function parseEventPage(value: unknown): EventPage {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new Error('Attendee calendar_events response is missing results')
  }
  return {
    results: value.results.map(parseEvent),
    next: typeof value.next === 'string' && value.next.length > 0 ? value.next : null
  }
}

function parseEvent(value: unknown): CalendarEvent {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.start_time !== 'string') {
    throw new Error('Attendee calendar event is missing id or start_time')
  }
  return {
    id: value.id,
    startTime: value.start_time,
    ...(typeof value.end_time === 'string' && value.end_time.trim() ? { endTime: value.end_time } : {}),
    isDeleted: value.is_deleted === true,
    botCount: Array.isArray(value.bots) ? value.bots.length : 0,
    attendees: Array.isArray(value.attendees) ? value.attendees.flatMap((attendee) => {
      if (!isRecord(attendee) || typeof attendee.email !== 'string') return []
      return [{ email: attendee.email, ...(typeof attendee.response_status === 'string' ? { accepted: attendee.response_status === 'accepted' } : {}) }]
    }) : [],
    ...(typeof value.recurring_event_id === 'string' ? { recurringEventId: value.recurring_event_id } : {}),
    ...(typeof value.ical_uid === 'string' ? { icalUid: value.ical_uid } : {}),
    ...(isRecord(value.organizer) && typeof value.organizer.email === 'string' ? { organizerEmail: value.organizer.email } : {}),
    ...(typeof value.meeting_url === 'string' && value.meeting_url.trim() ? { meetingUrl: value.meeting_url } : {}),
    ...(typeof value.name === 'string' && value.name.trim() ? { name: value.name } : {})
  }
}

function parseTranscriptionSettings(raw?: string): Record<string, unknown> {
  if (!raw) {
    // Zoom's native SDK defaults to Deepgram; the deployment already has a
    // Deepgram credential, so keep provider selection explicit and matching.
    return { deepgram: { language: 'multi' } }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('CALENDAR_TRANSCRIPTION_SETTINGS must be valid JSON')
  }
  if (!isRecord(parsed)) {
    throw new Error('CALENDAR_TRANSCRIPTION_SETTINGS must be a JSON object')
  }
  return parsed
}

function positiveInteger(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer of milliseconds`)
  }
  return parsed
}

function nonNegativeInteger(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer of milliseconds`)
  }
  return parsed
}

// Every state in which a bot occupies a worker slot inside a meeting.
const IN_MEETING_STATES = new Set([
  'staged', 'joining', 'waiting_room', 'joined_not_recording', 'joined_recording', 'joined_recording_paused',
  'joined_recording_permission_denied', 'joining_breakout_room', 'leaving_breakout_room', 'leaving'
])

/** Stable per-event key; Attendee enforces it as unique among non-terminal bots. */
function adhocDeduplicationKey(eventId: string): string {
  return `nesterai-adhoc:${eventId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
