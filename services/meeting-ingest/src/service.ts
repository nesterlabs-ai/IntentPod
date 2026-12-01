import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import type { MeetingAnalysis, MeetingTranscript } from '@nester/core'
import type { HulyWriteRouting } from '@nester/huly'
import type { MeetingKnowledgeReference } from './knowledge-handoff.js'
import type { UnresolvedMeetingIdentity } from './unresolved-meetings.js'
import type { UploadOutcome, UploadRequest } from './uploaded-meeting.js'
import { MemberProjectLinkError, parseMemberMeetingProjectLink, type MemberProjectLinkBoundary } from './member-project-link.js'

export interface ServiceConfig {
  webhookSecret: string
  host: string
  port: number
  pollIntervalMs: number
  maxBodyBytes: number
  internalToken?: string
}

export interface RuntimeConfig extends ServiceConfig {
  attendeeBaseUrl: string
  attendeeApiKey: string
  idempotencyFile: string
}

export interface ServiceAdapter {
  handleWebhook(payload: unknown): Promise<string | undefined>
  pollEndedBots(): Promise<string[]>
}

export interface CalendarSchedulerPort {
  scheduleUpcoming(now?: Date): Promise<{
    scheduled: Array<{ eventId: string; botId: string; startTime: string; name?: string }>
    skipped: Array<{ eventId: string; reason: string }>
  }>
  findStalledBots?(now?: Date): Promise<StalledBotReport[]>
}

export interface StalledBotReport {
  botId: string
  reason: 'never_launched' | 'overstayed'
  state: string
  joinAt: string
  title?: string
}

export interface ServiceLogger {
  info(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
}

export interface MeetingIngestService {
  start(): Promise<string>
  stop(): Promise<void>
}

export interface RecordingRetentionBoundary {
  publishDueNotices(): Promise<Array<{ recordingId: string; messageId: string }>>
  confirm(input: {
    recordingId: string
    confirmedBy: string
    interactionId: string
    confirmedAt: string
  }): Promise<unknown>
}

export function createPipelineWriter(
  writer: { write(meeting: MeetingTranscript, analysis?: MeetingAnalysis, routing?: HulyWriteRouting): Promise<string | {
    documentId: string
    knowledgeReference?: MeetingKnowledgeReference
  }> },
  summarizer?: { summarize(meeting: MeetingTranscript): Promise<MeetingAnalysis> },
  logger: ServiceLogger = consoleLogger,
  projectLinking?: {
    resolve(input: {
      id: string
      recurringEventId?: string
      icalUid?: string
      title: string
      startTime: string
      organizerEmail?: string
      attendees: Array<{ email: string }>
    }, phase: 'ingest'): Promise<{ routing: HulyWriteRouting }>
    recordUnresolved?(seriesKey: string, meetingId: string, actionItemCount: number, identity?: UnresolvedMeetingIdentity): Promise<void>
  },
  knowledgeHandoff?: {
    enqueue(reference: MeetingKnowledgeReference): Promise<void>
    flush?(): Promise<unknown>
  },
  // Last so every existing positional caller is unaffected. Compilation is
  // optional: without a configured knowledge base the pipeline is unchanged.
  wikiPublisher?: { publish(cell: string, meeting: MeetingTranscript, projectName: string): Promise<void> },
  /**
   * Tells the project's Slack channel the write-up exists.
   *
   * Announced rather than waited for: until now somebody had to notice the
   * document had appeared and paste the link themselves, which meant the people
   * who were in the meeting were the last to know it had been written up.
   */
  announce?: (notice: {
    projectIdentifier: string; title: string; url: string; issueIdentifiers?: string[]
  }) => Promise<unknown>,
  deliveryHandoff?: (meeting: MeetingTranscript, reference: MeetingKnowledgeReference, analysis?: MeetingAnalysis) => Promise<void>
): { write(meeting: MeetingTranscript): Promise<string> } {
  return {
    async write(meeting): Promise<string> {
      // Analysis is additive. A model outage, rate limit, or malformed response
      // must not cost us the transcript, so degrade to a transcript-only
      // document instead of failing the whole ingest.
      let analysis: MeetingAnalysis | undefined
      if (summarizer) {
        try {
          analysis = await summarizer.summarize(meeting)
          // Only a contract violation is worth a line. A claim dropped for lacking
          // source support is routine on every transcript meeting, and an alert that
          // fires every time is not an alert.
          if (analysis.contractViolations) {
            logger.info('analysis_claim_contract_violation', {
              violations: analysis.contractViolations, meetingId: meeting.id
            })
          }
        } catch (error) {
          logger.error('analysis_failed', { error: safeError(error), meetingId: meeting.id })
        }
      }
      let routing: HulyWriteRouting | undefined
      if (meeting.projectLink && projectLinking) {
        try {
          routing = (await projectLinking.resolve({
            id: meeting.projectLink.eventId,
            ...(meeting.projectLink.recurringEventId ? { recurringEventId: meeting.projectLink.recurringEventId } : {}),
            ...(meeting.projectLink.icalUid ? { icalUid: meeting.projectLink.icalUid } : {}),
            title: meeting.topic,
            startTime: meeting.start,
            ...(meeting.projectLink.organizerEmail ? { organizerEmail: meeting.projectLink.organizerEmail } : {}),
            attendees: meeting.projectLink.attendees
          }, 'ingest')).routing
          if (routing.confidence === 'unlinked') {
            const seriesKey = meeting.projectLink.recurringEventId
              ? `recurring:${meeting.projectLink.recurringEventId}`
              : meeting.projectLink.icalUid
                ? `ical:${meeting.projectLink.icalUid}`
                : `event:${meeting.projectLink.eventId}`
            if (meeting.id) await projectLinking.recordUnresolved?.(seriesKey, meeting.id, analysis?.actionItems.length ?? 0, {
              topic: meeting.topic, start: meeting.start, end: meeting.end,
              ...(meeting.projectLink ? { projectLink: {
                eventId: meeting.projectLink.eventId,
                ...(meeting.projectLink.recurringEventId ? { recurringEventId: meeting.projectLink.recurringEventId } : {}),
                ...(meeting.projectLink.icalUid ? { icalUid: meeting.projectLink.icalUid } : {}),
                ...(meeting.projectLink.recurrenceAnchorStart ? { recurrenceAnchorStart: meeting.projectLink.recurrenceAnchorStart } : {}),
                attendees: []
              } } : {})
            })
          }
        } catch (error) {
          // A confirmed member capture has an explicit identity and project.
          // Revoked or unavailable live authority must block every write rather
          // than move its private context into a generic Meetings folder.
          if (error instanceof MemberProjectLinkError) throw error
          logger.error('project_linking_failed', { meetingId: meeting.id, error: 'downstream_error' })
          routing = {
            confidence: 'unlinked',
            evidence: [{ evidenceId: `event:${meeting.projectLink.eventId}`, occurredAt: meeting.start, quote: 'project link unresolved' }]
          }
        }
      }
      // An ad-hoc recording carries no calendar event, so the resolver was never
      // reached and the meeting could not be filed however clearly it was named.
      // The organiser's own title is real evidence, and "[WEB] Design review"
      // is explicit intent — project-key-in-title is already a first-class
      // strategy, it was simply unreachable this way. Attendees are truthfully
      // empty, so domain matching cannot fire and only the title strategies can.
      if (routing === undefined && projectLinking && meeting.id) {
        try {
          const byTitle = await projectLinking.resolve({
            id: `adhoc:${meeting.id}`, title: meeting.topic, startTime: meeting.start, attendees: []
          }, 'ingest')
          // Only a positive match is taken. An unnamed recording stays unrouted
          // and reaches the Meetings folder rather than being guessed into a
          // project it was never associated with.
          if (byTitle.routing.confidence !== 'unlinked') {
            routing = byTitle.routing
            logger.info('routed_by_title', { meetingId: meeting.id, confidence: byTitle.routing.confidence })
          }
        } catch {
          logger.error('title_routing_failed', { meetingId: meeting.id, error: 'downstream_error' })
        }
      }
      const settled = await (routing ? writer.write(meeting, analysis, routing) : writer.write(meeting, analysis))
      // Compile into the knowledge base once the meeting is safely in Space.
      // A failure here must not fail the ingest: the notes are already written
      // and recoverable, and the next compile of this meeting replaces whatever
      // this one would have produced.
      if (wikiPublisher && routing?.project) {
        try {
          await wikiPublisher.publish(routing.project.identifier, meeting, routing.project.identifier)
        } catch (error) {
          logger.error('wiki_compile_failed', { meetingId: meeting.id, error: safeError(error) })
        }
      }
      if (typeof settled === 'string') return settled
      if (settled.knowledgeReference) await deliveryHandoff?.(meeting, settled.knowledgeReference, analysis)
      // Only once the document is really there, and never at the cost of it: a
      // Slack outage must not fail an ingest whose work is already saved.
      if (announce && routing?.project && settled.knowledgeReference) {
        try {
          await announce({
            projectIdentifier: routing.project.identifier,
            title: meeting.topic,
            url: settled.knowledgeReference.canonicalUrl
          })
        } catch (error) {
          logger.error('meeting_announcement_failed', { meetingId: meeting.id, error: safeError(error) })
        }
      }
      if (settled.knowledgeReference) await knowledgeHandoff?.enqueue(settled.knowledgeReference)
      if (settled.knowledgeReference && knowledgeHandoff?.flush) {
        try { await knowledgeHandoff.flush() } catch {
          logger.error('knowledge_handoff_deferred', { eventId: settled.knowledgeReference.eventId })
        }
      }
      return settled.documentId
    }
  }
}

const consoleLogger: ServiceLogger = {
  info: (event, fields = {}) => console.log(JSON.stringify({ level: 'info', event, ...fields })),
  error: (event, fields = {}) => console.error(JSON.stringify({ level: 'error', event, ...fields }))
}

export function loadServiceConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  const required = ['ATTENDEE_API_KEY', 'ATTENDEE_BASE_URL', 'ATTENDEE_WEBHOOK_SECRET', ...(env.MEMBER_MEETINGS_ONLY === 'true' ? [] : ['HULY_EMAIL', 'HULY_PASSWORD'])]
  const missing = required.filter((name) => !env[name]?.trim())
  if (missing.length > 0) throw new Error(`Missing required environment variables: ${missing.join(', ')}`)

  validateHttpUrl('ATTENDEE_BASE_URL', env.ATTENDEE_BASE_URL as string)
  if (env.MEMBER_MEETINGS_ONLY !== 'true' && env.HULY_URL) validateHttpUrl('HULY_URL', env.HULY_URL)
  if (env.OPENAI_BASE_URL) validateHttpUrl('OPENAI_BASE_URL', env.OPENAI_BASE_URL)

  return {
    attendeeBaseUrl: env.ATTENDEE_BASE_URL as string,
    attendeeApiKey: env.ATTENDEE_API_KEY as string,
    webhookSecret: env.ATTENDEE_WEBHOOK_SECRET as string,
    idempotencyFile: env.ATTENDEE_IDEMPOTENCY_FILE ?? '.data/attendee-completed.json',
    ...(env.INTERNAL_API_TOKEN ? { internalToken: env.INTERNAL_API_TOKEN } : {}),
    host: env.HOST ?? '0.0.0.0',
    port: integerEnv(env.PORT, 3000, 0, 65535),
    pollIntervalMs: integerEnv(env.POLL_INTERVAL_MS, 300_000, 0, 86_400_000),
    maxBodyBytes: integerEnv(env.MAX_WEBHOOK_BODY_BYTES, 1_048_576, 1, 10_485_760)
  }
}

/** The shape the connector posts. Anything optional is an answer already given. */
function isUploadRequest(value: unknown): value is UploadRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const required = ['content', 'filename', 'uploadedBy', 'cell'] as const
  if (!required.every((key) => typeof record[key] === 'string' && (record[key] as string) !== '')) return false
  if (!(['message', 'title', 'date'] as const).every((key) => record[key] === undefined || typeof record[key] === 'string')) return false
  return record.confirmedRelated === undefined || typeof record.confirmedRelated === 'boolean'
}

export function createMeetingIngestService(
  config: ServiceConfig,
  adapter: ServiceAdapter,
  logger: ServiceLogger = consoleLogger,
  calendarScheduler?: CalendarSchedulerPort,
  confirmationAnswers?: {
    answer(input: {
      seriesKey: string
      choice: { projectId: string } | null
      answeredBy: { slackUserId: string; name?: string }
      interactionId?: string
    }): Promise<{ accepted: true; changed: boolean; duplicate?: true }>
  },
  recordingRetention?: RecordingRetentionBoundary,
  /** Ingests a transcript the connector received; absent leaves the route closed. */
  uploads?: (request: UploadRequest) => Promise<UploadOutcome>,
  uploadSecret?: string,
  /** Tells an operator a bot missed or overstayed a meeting; absent means logs only. */
  alertOperator?: (alert: StalledBotReport) => Promise<void>,
  /** Separate portal identity and live membership boundary; absent fails closed. */
  memberProjectLink?: MemberProjectLinkBoundary
): MeetingIngestService {
  let server: Server | undefined
  // Once per bot and reason for the life of the process: a missed meeting is one
  // event, not one every poll. A restart may repeat an alert, never lose one.
  const alerted = new Set<string>()
  let pollTimer: NodeJS.Timeout | undefined
  let polling = false
  let stopping = false

  const poll = async (): Promise<void> => {
    if (polling || stopping) return
    polling = true
    try {
      // Scheduling runs before ingestion and is isolated from it: a calendar or
      // scheduling failure must not stop ended meetings from reaching Huly.
      if (calendarScheduler !== undefined) {
        try {
          const outcome = await calendarScheduler.scheduleUpcoming()
          if (outcome.scheduled.length > 0) {
            logger.info('calendar_scheduled', {
              count: outcome.scheduled.length,
              bots: outcome.scheduled.map(({ eventId, botId, startTime }) => ({ eventId, botId, startTime }))
            })
          }
          const unexpected = outcome.skipped.filter(({ reason }) => reason !== 'bot_already_exists' && reason !== 'beyond_lookahead')
          if (unexpected.length > 0) {
            logger.info('calendar_events_skipped', { skipped: unexpected })
          }
        } catch (error) {
          logger.error('calendar_scheduling_failed', { error: safeError(error) })
        }

        if (calendarScheduler.findStalledBots !== undefined) {
          try {
            for (const stalled of await calendarScheduler.findStalledBots()) {
              logger.error('bot_stalled', { ...stalled })
              const key = `${stalled.botId}:${stalled.reason}`
              if (alertOperator === undefined || alerted.has(key)) continue
              try {
                await alertOperator(stalled)
                alerted.add(key)
              } catch (error) {
                logger.error('bot_stalled_alert_failed', { botId: stalled.botId, error: safeError(error) })
              }
            }
          } catch (error) {
            logger.error('stalled_bot_check_failed', { error: safeError(error) })
          }
        }
      }

      const documents = await adapter.pollEndedBots()
      logger.info('poll_completed', { processed: documents.length })
    } catch (error) {
      logger.error('poll_failed', { error: safeError(error) })
    } finally {
      polling = false
    }
  }

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const startedAt = Date.now()
    try {
      if (request.method === 'GET' && request.url === '/health') {
        sendJson(response, stopping ? 503 : 200, { status: stopping ? 'stopping' : 'ok' })
        return
      }
      if (request.method === 'POST' && request.url === '/internal/member-project-link') {
        if (!memberProjectLink?.token) { sendJson(response, 503, { error: 'member_project_link_unavailable' }); return }
        if (!constantTimeEqual(firstHeader(request, ['authorization']) ?? '', `Bearer ${memberProjectLink.token}`)) { sendJson(response, 401, { error: 'unauthorized' }); return }
        let payload: unknown
        try { payload = JSON.parse((await readBody(request, Math.min(config.maxBodyBytes, 8192))).toString('utf8')) }
        catch (error) { sendJson(response, error instanceof RequestError ? error.status : 400, { error: error instanceof RequestError ? error.message : 'invalid_json' }); return }
        try { sendJson(response, 200, await memberProjectLink.confirm(parseMemberMeetingProjectLink(payload))) }
        catch (error) { sendJson(response, error instanceof MemberProjectLinkError ? error.status : 503, { error: error instanceof MemberProjectLinkError ? error.code : 'member_project_link_unavailable' }) }
        return
      }
      if (request.method === 'POST' && request.url === '/internal/retention/notices') {
        if (!config.internalToken || !constantTimeEqual(firstHeader(request, ['x-internal-token']) ?? '', config.internalToken)) {
          sendJson(response, 401, { error: 'unauthorized' })
          return
        }
        if (!recordingRetention) {
          sendJson(response, 503, { error: 'retention_not_configured' })
          return
        }
        sendJson(response, 200, { notices: await recordingRetention.publishDueNotices() })
        return
      }
      if (request.method === 'POST' && request.url === '/internal/retention/confirm') {
        if (!config.internalToken || !constantTimeEqual(firstHeader(request, ['x-internal-token']) ?? '', config.internalToken)) {
          sendJson(response, 401, { error: 'unauthorized' })
          return
        }
        const body = await readBody(request, config.maxBodyBytes)
        const payload: unknown = JSON.parse(body.toString('utf8'))
        if (!recordingRetention || !isRetentionConfirmation(payload)) {
          sendJson(response, 400, { error: 'invalid_retention_confirmation' })
          return
        }
        sendJson(response, 200, { proposal: await recordingRetention.confirm(payload) })
        return
      }
      if (request.method === 'POST' && request.url === '/internal/answer') {
        if (!config.internalToken || !constantTimeEqual(firstHeader(request, ['x-internal-token']) ?? '', config.internalToken)) {
          sendJson(response, 401, { error: 'unauthorized' })
          return
        }
        const body = await readBody(request, config.maxBodyBytes)
        const payload: unknown = JSON.parse(body.toString('utf8'))
        if (!isConfirmationAnswer(payload) || !confirmationAnswers) {
          sendJson(response, 400, { error: 'invalid_answer' })
          return
        }
        const result = await confirmationAnswers.answer({
          seriesKey: payload.correlationId,
          choice: payload.choice,
          answeredBy: payload.answeredBy,
          ...(payload.interactionId ? { interactionId: payload.interactionId } : {})
        })
        sendJson(response, 200, result)
        return
      }
      if (request.method === 'POST' && request.url === '/v1/uploaded-transcript') {
        // Authorised by shared secret rather than webhook signature: the caller
        // is the connector on the internal network, not Attendee.
        const authorization = firstHeader(request, ['authorization'])
        if (!uploads || !uploadSecret || authorization !== `Bearer ${uploadSecret}`) {
          sendJson(response, uploads && uploadSecret ? 401 : 404, { error: 'unauthorized' })
          return
        }
        const uploadBody = await readBody(request, config.maxBodyBytes)
        let uploadPayload: unknown
        try { uploadPayload = JSON.parse(uploadBody.toString('utf8')) } catch {
          sendJson(response, 400, { error: 'invalid_json' }); return
        }
        if (!isUploadRequest(uploadPayload)) { sendJson(response, 400, { error: 'invalid_upload' }); return }
        try {
          const outcome = await uploads(uploadPayload)
          logger.info('uploaded_transcript', { status: outcome.status, cell: uploadPayload.cell })
          sendJson(response, 200, outcome)
        } catch (error) {
          logger.error('uploaded_transcript_failed', { error: safeError(error) })
          sendJson(response, 500, { error: 'ingest_failed' })
        }
        return
      }
      if (request.method !== 'POST' || request.url !== '/webhooks/attendee/bot-state-change') {
        sendJson(response, 404, { error: 'not_found' })
        return
      }

      const body = await readBody(request, config.maxBodyBytes)
      const signature = firstHeader(request, ['x-attendee-signature', 'x-webhook-signature'])
      if (!signature || !verifyWebhookSignature(body, signature, config.webhookSecret)) {
        logger.info('webhook_rejected', { reason: 'invalid_signature' })
        sendJson(response, 401, { error: 'invalid_signature' })
        return
      }

      let payload: unknown
      try {
        payload = JSON.parse(body.toString('utf8'))
      } catch {
        sendJson(response, 400, { error: 'invalid_json' })
        return
      }

      const documentId = await adapter.handleWebhook(payload)
      logger.info('webhook_processed', { processed: documentId !== undefined, durationMs: Date.now() - startedAt })
      sendJson(response, 200, { status: 'processed', documentId: documentId ?? null })
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 500
      logger.error('webhook_failed', { error: safeError(error), durationMs: Date.now() - startedAt })
      if (!response.headersSent) sendJson(response, status, { error: status === 500 ? 'processing_failed' : error instanceof Error ? error.message : 'bad_request' })
      else response.destroy()
    }
  }

  return {
    async start(): Promise<string> {
      if (server !== undefined) throw new Error('Service is already started')
      stopping = false
      server = createServer((request, response) => { void handleRequest(request, response) })
      await new Promise<void>((resolve, reject) => {
        server?.once('error', reject)
        server?.listen(config.port, config.host, () => {
          server?.off('error', reject)
          resolve()
        })
      })
      if (config.pollIntervalMs > 0) pollTimer = setInterval(() => { void poll() }, config.pollIntervalMs)
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('HTTP server has no TCP address')
      const displayHost = address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address
      const url = `http://${displayHost}:${address.port}`
      logger.info('service_started', { host: config.host, port: address.port, pollIntervalMs: config.pollIntervalMs })
      return url
    },

    async stop(): Promise<void> {
      if (server === undefined) return
      stopping = true
      if (pollTimer !== undefined) clearInterval(pollTimer)
      pollTimer = undefined
      const activeServer = server
      server = undefined
      await new Promise<void>((resolve, reject) => activeServer.close((error) => error ? reject(error) : resolve()))
      logger.info('service_stopped')
    }
  }
}

export function verifyWebhookSignature(body: Buffer, supplied: string, secret: string): boolean {
  const candidate = supplied.trim().replace(/^sha256=/i, '')
  const expected = createHmac('sha256', secret).update(body).digest()

  let received: Buffer
  if (/^[a-f0-9]{64}$/i.test(candidate)) {
    received = Buffer.from(candidate, 'hex')
  } else if (/^[A-Za-z0-9+/]{43}=$/.test(candidate)) {
    received = Buffer.from(candidate, 'base64')
  } else {
    return false
  }

  return received.length === expected.length && timingSafeEqual(received, expected)
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > limit) throw new RequestError(413, 'request_too_large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function firstHeader(request: IncomingMessage, names: string[]): string | undefined {
  for (const name of names) {
    const value = request.headers[name]
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value[0]
  }
  return undefined
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function integerEnv(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Invalid numeric environment value (expected integer ${minimum}-${maximum})`)
  }
  return parsed
}

function validateHttpUrl(name: string, value: string): void {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
  } catch {
    throw new Error(`${name} must be an http(s) URL`)
  }
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

function isConfirmationAnswer(value: unknown): value is {
  kind: 'project-link'
  correlationId: string
  choice: { projectId: string } | null
  answeredBy: { slackUserId: string; name?: string }
  interactionId?: string
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const payload = value as Record<string, unknown>
  if (payload.kind !== 'project-link' || typeof payload.correlationId !== 'string') return false
  if (typeof payload.answeredBy !== 'object' || payload.answeredBy === null || Array.isArray(payload.answeredBy)
    || typeof (payload.answeredBy as Record<string, unknown>).slackUserId !== 'string') return false
  if (payload.choice === null) return payload.interactionId === undefined || typeof payload.interactionId === 'string'
  if (typeof payload.choice !== 'object' || Array.isArray(payload.choice)) return false
  const choice = payload.choice as Record<string, unknown>
  return typeof choice.projectId === 'string'
}

function isRetentionConfirmation(value: unknown): value is {
  recordingId: string
  confirmedBy: string
  interactionId: string
  confirmedAt: string
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const payload = value as Record<string, unknown>
  return ['recordingId', 'confirmedBy', 'interactionId', 'confirmedAt']
    .every((field) => typeof payload[field] === 'string' && (payload[field] as string).length > 0)
}
