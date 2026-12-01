import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { delay, isRetryableStatus, parseInstant } from '@nester/core'
import type { MeetingTranscript, MeetingUtterance } from '@nester/core'

/** Allowance for clock skew between the bot's event stream and the transcriber. */
const TRANSCRIPT_CLOCK_TOLERANCE_MS = 5 * 60_000

export interface AttendeeConfig {
  baseUrl: string
  apiKey: string
  maxRetries?: number
  retryDelayMs?: number
}

export interface MeetingWriter {
  write(meeting: MeetingTranscript): Promise<string>
}

export interface IdempotencyStore {
  get(botId: string): Promise<string | undefined>
  set(botId: string, documentId: string): Promise<void>
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly completed = new Map<string, string>()

  async get(botId: string): Promise<string | undefined> {
    return this.completed.get(botId)
  }

  async set(botId: string, documentId: string): Promise<void> {
    this.completed.set(botId, documentId)
  }
}

export class FileIdempotencyStore implements IdempotencyStore {
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly path: string) {}

  async get(botId: string): Promise<string | undefined> {
    await this.writeQueue
    return (await this.readAll())[botId]
  }

  async set(botId: string, documentId: string): Promise<void> {
    this.writeQueue = this.writeQueue.then(async () => {
      const completed = await this.readAll()
      completed[botId] = documentId
      await mkdir(dirname(this.path), { recursive: true })
      const temporaryPath = `${this.path}.${process.pid}.tmp`
      await writeFile(temporaryPath, `${JSON.stringify(completed, null, 2)}\n`, { mode: 0o600 })
      await rename(temporaryPath, this.path)
    })
    return this.writeQueue
  }

  private async readAll(): Promise<Record<string, string>> {
    try {
      const value: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(value) || !Object.values(value).every(isString)) {
        throw new Error(`Invalid idempotency store at ${this.path}`)
      }
      return value as Record<string, string>
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return {}
      throw error
    }
  }
}

interface AttendeeBotEvent {
  type: string
  created_at: string
}

interface AttendeeBot {
  id: string
  metadata?: Record<string, unknown>
  meeting_url?: string
  state: string
  events?: AttendeeBotEvent[]
  join_at?: string
}

interface AttendeeTranscriptEntry {
  speaker_name: string
  timestamp_ms: number
  duration_ms?: number
  transcription: string | { transcript?: string }
}

interface AttendeeWebhook {
  bot_id: string
  trigger: string
  data: { new_state?: string }
}

interface BotPage {
  results: AttendeeBot[]
  next: string | null
}

/**
 * Attendee reports a bot as `ended` the moment post-processing completes, but its
 * worker keeps transcribing utterances for minutes afterwards, and the transcript
 * endpoint silently omits the ones that are not ready yet
 * (`generate_aggregated_utterances` skips `transcription IS NULL`). A bot whose
 * transcription was still running when the recording terminated is even reported
 * as `transcription_state: "failed"` while it goes on to complete normally, so no
 * single field distinguishes "done" from "still working".
 *
 * The only reliable signal available through the public API is that the transcript
 * stops growing, so an ended bot is written once its utterance count holds steady
 * across consecutive observations. Deferral is bounded so a transcript that never
 * settles is still written rather than dropped.
 *
 * This relies on the ended-bot poller: a deferred webhook delivery is retried by
 * `pollEndedBots`, not by Attendee. Disabling polling disables the retry.
 */
export interface TranscriptSettlingOptions {
  /** How long an unchanged utterance count must hold before the transcript is written. */
  minStableMs?: number
  /** Upper bound on deferral, measured from when the bot ended. */
  maxDeferralMs?: number
}

export interface AdapterDependencies {
  fetch?: typeof globalThis.fetch
  /** Dedicated capture modes admit only explicitly bound bots before reading transcripts. */
  acceptBot?(bot: { id: string; metadata?: Record<string, unknown> }): Promise<boolean>
  idempotencyStore?: IdempotencyStore
  retentionProposer?: {
    propose(recording: { recordingId: string; endedAt: string }): Promise<unknown>
  }
  transcriptSettling?: TranscriptSettlingOptions
  now?: () => number
}

export class AttendeeAdapter {
  private readonly fetch: typeof globalThis.fetch
  private readonly idempotencyStore: IdempotencyStore
  private readonly retentionProposer?: NonNullable<AdapterDependencies['retentionProposer']>
  private readonly inFlight = new Map<string, Promise<string | undefined>>()
  private readonly transcriptObservations = new Map<string, { count: number; observedAt: number }>()
  private readonly baseUrl: string
  private readonly maxRetries: number
  private readonly retryDelayMs: number
  private readonly minStableMs: number
  private readonly maxDeferralMs: number
  private readonly now: () => number
  private readonly acceptBot?: AdapterDependencies['acceptBot']

  constructor(
    private readonly config: AttendeeConfig,
    private readonly writer: MeetingWriter,
    dependencies: AdapterDependencies = {}
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.maxRetries = config.maxRetries ?? 3
    this.retryDelayMs = config.retryDelayMs ?? 250
    this.fetch = dependencies.fetch ?? globalThis.fetch
    this.idempotencyStore = dependencies.idempotencyStore ?? new InMemoryIdempotencyStore()
    this.retentionProposer = dependencies.retentionProposer
    this.minStableMs = dependencies.transcriptSettling?.minStableMs ?? 60_000
    this.maxDeferralMs = dependencies.transcriptSettling?.maxDeferralMs ?? 1_800_000
    this.now = dependencies.now ?? Date.now
    this.acceptBot = dependencies.acceptBot
  }

  static fromEnv(
    env: NodeJS.ProcessEnv,
    writer: MeetingWriter,
    dependencies: AdapterDependencies = {}
  ): AttendeeAdapter {
    if (!env.ATTENDEE_BASE_URL || !env.ATTENDEE_API_KEY) {
      throw new Error('ATTENDEE_BASE_URL and ATTENDEE_API_KEY are required')
    }

    return new AttendeeAdapter({
      baseUrl: env.ATTENDEE_BASE_URL,
      apiKey: env.ATTENDEE_API_KEY
    }, writer, {
      ...dependencies,
      idempotencyStore: dependencies.idempotencyStore ?? new FileIdempotencyStore(
        env.ATTENDEE_IDEMPOTENCY_FILE ?? '.data/attendee-completed.json'
      )
    })
  }

  async handleWebhook(payload: unknown): Promise<string | undefined> {
    const webhook = parseWebhook(payload)
    if (webhook.trigger !== 'bot.state_change' || webhook.data.new_state !== 'ended') {
      return undefined
    }
    return this.processBot(webhook.bot_id)
  }

  async processBot(botId: string): Promise<string | undefined> {
    const completed = await this.idempotencyStore.get(botId)
    if (completed !== undefined) return completed

    const existing = this.inFlight.get(botId)
    if (existing !== undefined) return existing

    const operation = this.fetchBot(botId).then((bot) => this.processEndedBot(bot))
    this.inFlight.set(botId, operation)
    try {
      return await operation
    } finally {
      this.inFlight.delete(botId)
    }
  }

  async pollEndedBots(): Promise<string[]> {
    const documentIds: string[] = []
    let url: string | null = `${this.baseUrl}/api/v1/bots?states=ended`

    while (url !== null) {
      const page: BotPage = parseBotPage(await this.getJson(url))
      for (const bot of page.results) {
        const documentId = await this.processKnownBot(bot)
        if (documentId !== undefined) documentIds.push(documentId)
      }
      url = page.next
    }

    return documentIds
  }

  private async processKnownBot(bot: AttendeeBot): Promise<string | undefined> {
    await this.proposeRetention(bot)
    const completed = await this.idempotencyStore.get(bot.id)
    if (completed !== undefined) return completed

    const existing = this.inFlight.get(bot.id)
    if (existing !== undefined) return existing

    const operation = this.processEndedBot(bot, true)
    this.inFlight.set(bot.id, operation)
    try {
      return await operation
    } finally {
      this.inFlight.delete(bot.id)
    }
  }

  private async processEndedBot(bot: AttendeeBot, retentionProposed = false): Promise<string | undefined> {
    if (bot.state !== 'ended') {
      throw new Error(`Attendee bot ${bot.id} is ${bot.state}, not ended`)
    }
    if (this.acceptBot && !await this.acceptBot(bot)) return undefined
    if (!retentionProposed) await this.proposeRetention(bot)

    const transcript = parseTranscript(await this.getJson(
      `${this.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/transcript`
    ))
    if (!this.transcriptSettled(bot, transcript)) return undefined
    const documentId = await this.writer.write(attendeeBotToMeetingTranscript(bot, transcript))
    await this.idempotencyStore.set(bot.id, documentId)
    this.transcriptObservations.delete(bot.id)
    return documentId
  }

  /**
   * True once the utterance count has held steady long enough to treat the
   * transcript as complete, or once the bot is old enough that waiting longer
   * would lose the meeting rather than improve it.
   */
  private transcriptSettled(bot: AttendeeBot, transcript: AttendeeTranscriptEntry[]): boolean {
    const count = transcript.length
    const now = this.now()
    const endedAt = eventTime(bot, 'post_processing_completed') ?? eventTime(bot, 'meeting_ended')
    const endedMs = endedAt === undefined ? undefined : Date.parse(endedAt)
    if (endedMs !== undefined && Number.isFinite(endedMs) && now - endedMs >= this.maxDeferralMs) {
      this.transcriptObservations.delete(bot.id)
      return true
    }
    // A count that stops changing can mean the work finished or that it never
    // started. An eighty-seven minute workshop was written from a single
    // five-second utterance, because one utterance transcribed and the rest sat
    // behind a blocked worker: unchanged for a minute, so taken as complete.
    // Stillness is only evidence of completion once the transcript covers the
    // meeting it came from.
    if (!coversMeeting(bot, transcript)) {
      this.transcriptObservations.set(bot.id, { count, observedAt: now })
      return false
    }
    const prior = this.transcriptObservations.get(bot.id)
    if (prior === undefined || prior.count !== count) {
      this.transcriptObservations.set(bot.id, { count, observedAt: now })
      return false
    }
    return now - prior.observedAt >= this.minStableMs
  }

  private async proposeRetention(bot: AttendeeBot): Promise<void> {
    if (!this.retentionProposer) return
    const endedAt = eventTime(bot, 'meeting_ended') ?? eventTime(bot, 'post_processing_completed')
    if (!endedAt) throw new Error(`Attendee bot ${bot.id} does not contain a meeting end timestamp`)
    await this.retentionProposer.propose({ recordingId: bot.id, endedAt })
  }

  private async fetchBot(botId: string): Promise<AttendeeBot> {
    return parseBot(await this.getJson(
      `${this.baseUrl}/api/v1/bots/${encodeURIComponent(botId)}`
    ))
  }

  private async getJson(url: string): Promise<unknown> {
    let attempt = 0
    while (true) {
      try {
        const result = await this.fetch(url, {
          headers: { Authorization: `Token ${this.config.apiKey}`, Accept: 'application/json' }
        })
        if (result.ok) return await result.json()
        if (!isRetryableStatus(result.status) || attempt >= this.maxRetries) {
          throw new Error(`Attendee request failed with HTTP ${result.status}: ${url}`)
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

export function attendeeBotToMeetingTranscript(botValue: unknown, transcriptValue: unknown): MeetingTranscript {
  const bot = parseBot(botValue)
  const transcript = parseTranscript(transcriptValue)
  const start = eventTime(bot, 'joined_meeting') ?? bot.join_at
  const end = eventTime(bot, 'meeting_ended') ?? eventTime(bot, 'post_processing_completed')
  if (start === undefined || end === undefined) {
    throw new Error(`Attendee bot ${bot.id} does not contain meeting start and end timestamps`)
  }

  const normalizedStart = parseInstant(start)
  const normalizedEnd = parseInstant(end)
  const startMs = Date.parse(normalizedStart)
  const endMs = Date.parse(normalizedEnd)

  const utterances: MeetingUtterance[] = transcript.map((entry) => {
    // Attendee stamps every utterance with an absolute Unix epoch millisecond
    // value (bots/transcription_providers/utterance_handler.py), not an offset
    // from the meeting start. Adding it to the start silently pushed every
    // transcript clock ~57 years into the future, so the window check below
    // turns any future change in that contract into a loud failure.
    if (!Number.isInteger(entry.timestamp_ms) || entry.timestamp_ms <= 0) {
      throw new Error('Attendee transcript entries require an absolute epoch-millisecond timestamp')
    }
    if (entry.timestamp_ms < startMs - TRANSCRIPT_CLOCK_TOLERANCE_MS ||
      entry.timestamp_ms > endMs + TRANSCRIPT_CLOCK_TOLERANCE_MS) {
      throw new Error('Attendee transcript timestamp falls outside the meeting window')
    }
    return {
      speaker: entry.speaker_name,
      ts: new Date(entry.timestamp_ms).toISOString(),
      text: transcriptionText(entry)
    }
  }).filter((entry) => entry.text.length > 0)

  return {
    id: bot.id,
    source: 'zoom',
    topic: topicFor(bot),
    start: normalizedStart,
    end: normalizedEnd,
    participants: [...new Set(utterances.map(({ speaker }) => speaker))],
    ...(projectLinkFor(bot) ? { projectLink: projectLinkFor(bot) } : {}),
    utterances
  }
}

function parseBot(value: unknown): AttendeeBot {
  if (!isRecord(value) || !isString(value.id) || !isString(value.state)) {
    throw new Error('Invalid Attendee bot response')
  }
  if (value.events !== undefined && !Array.isArray(value.events)) {
    throw new Error('Invalid Attendee bot events')
  }
  return value as unknown as AttendeeBot
}

function parseTranscript(value: unknown): AttendeeTranscriptEntry[] {
  if (!Array.isArray(value)) throw new Error('Invalid Attendee transcript response')
  return value.map((entry) => {
    if (!isRecord(entry) || !isString(entry.speaker_name) || typeof entry.timestamp_ms !== 'number' ||
      !(isString(entry.transcription) || isRecord(entry.transcription))) {
      throw new Error('Invalid Attendee transcript entry')
    }
    return entry as unknown as AttendeeTranscriptEntry
  })
}

function parseWebhook(value: unknown): AttendeeWebhook {
  if (!isRecord(value) || !isString(value.bot_id) || !isString(value.trigger) || !isRecord(value.data)) {
    throw new Error('Invalid Attendee webhook payload')
  }
  return value as unknown as AttendeeWebhook
}

function parseBotPage(value: unknown): BotPage {
  if (!isRecord(value) || !Array.isArray(value.results) || !(value.next === null || isString(value.next))) {
    throw new Error('Invalid Attendee bot list response')
  }
  return { results: value.results.map(parseBot), next: value.next }
}

/**
 * Whether the transcript spans enough of the meeting to be believable.
 *
 * Deliberately generous: people join early, sit in silence, and a transcript
 * legitimately covers less than the wall clock. The bar is only meant to catch
 * a transcript that is obviously a fragment of its meeting, and it is bounded by
 * maxDeferralMs, so a genuinely sparse recording is still written rather than
 * dropped — just not within the first minute of looking complete.
 */
const MIN_TRANSCRIPT_COVERAGE = 0.25

function coversMeeting(bot: AttendeeBot, transcript: AttendeeTranscriptEntry[]): boolean {
  if (transcript.length === 0) return false
  const joined = eventTime(bot, 'joined_meeting') ?? eventTime(bot, 'join_requested')
  const ended = eventTime(bot, 'meeting_ended') ?? eventTime(bot, 'post_processing_completed')
  const meetingMs = joined && ended ? Date.parse(ended) - Date.parse(joined) : Number.NaN
  // Without both ends there is nothing to compare against, so the older
  // stability signal decides on its own rather than blocking the write.
  if (!Number.isFinite(meetingMs) || meetingMs <= 0) return true
  const starts = transcript.map(({ timestamp_ms }) => timestamp_ms)
  const ends = transcript.map((entry) => entry.timestamp_ms + (entry.duration_ms ?? 0))
  const spanMs = Math.max(...ends) - Math.min(...starts)
  return spanMs >= meetingMs * MIN_TRANSCRIPT_COVERAGE
}

function eventTime(bot: AttendeeBot, type: string): string | undefined {
  return bot.events?.find((event) => event.type === type)?.created_at
}

function topicFor(bot: AttendeeBot): string {
  const topic = bot.metadata?.topic
  if (isString(topic) && topic.trim().length > 0) return topic.trim()
  return `Zoom meeting ${bot.id}`
}

function projectLinkFor(bot: AttendeeBot): MeetingTranscript['projectLink'] {
  const raw = bot.metadata?.project_link_context
  if (!isString(raw)) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || !isString(value.eventId) || !Array.isArray(value.attendees)) return undefined
    const attendees = value.attendees.flatMap((attendee) => {
      if (!isRecord(attendee) || !isString(attendee.email)) return []
      return [{ email: attendee.email, ...(typeof attendee.accepted === 'boolean' ? { accepted: attendee.accepted } : {}) }]
    })
    return {
      eventId: value.eventId,
      ...(isString(value.recurringEventId) ? { recurringEventId: value.recurringEventId } : {}),
      ...(isString(value.icalUid) ? { icalUid: value.icalUid } : {}),
      ...(isString(value.organizerEmail) ? { organizerEmail: value.organizerEmail } : {}),
      attendees
    }
  } catch {
    return undefined
  }
}

function transcriptionText(entry: AttendeeTranscriptEntry): string {
  return (typeof entry.transcription === 'string'
    ? entry.transcription
    : entry.transcription.transcript ?? '').trim()
}

export { delay, isRetryableStatus } from '@nester/core'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && 'code' in value
}
