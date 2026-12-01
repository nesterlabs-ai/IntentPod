import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import type { DeliveryStore, NormalizedSlackEvent } from './slack-events.js'
import { normalizeSlackEvent } from './slack-events.js'
import { verifySlackRequest } from './slack-signature.js'
import { isBotAlert, type BotAlert } from './bot-alert.js'
import { SlackApiError } from './slack-client.js'
import { withQuestionAcknowledgement } from './question-acknowledgement.js'
import { startSlackInboxWorker, type SlackInbox, type SlackIntake } from './durable-inbox.js'
import type { ThreadOwnershipStore } from './thread-ownership.js'
import type { SlackAttachment, UploadResult } from './upload-handler.js'

export interface SlackConnectorConfig {
  host: string
  port: number
  signingSecret: string
  appId: string
  teamId: string
  approvedChannelId: string
  authorizedSlackUserIds?: string[]
  maxBodyBytes: number
  internalToken?: string
  /**
   * The bot's own Slack user id.
   *
   * Needed to tell "@someone-else, can you check this?" from a message meant
   * for NesterAI. Without it every message in a thread it is listening to looks
   * addressed to it.
   */
  botUserId?: string
}

export interface SlackConnectorRuntimeConfig extends SlackConnectorConfig {
  deliveryFile: string
  threadOwnershipFile: string
}

export function loadSlackConnectorConfig(env: NodeJS.ProcessEnv = process.env): SlackConnectorRuntimeConfig {
  if (!env.SLACK_SIGNING_SECRET) throw new Error('SLACK_SIGNING_SECRET is required')
  const appId = requiredEnvironmentValue(env, 'SLACK_APP_ID')
  const teamId = requiredEnvironmentValue(env, 'SLACK_TEAM_ID')
  const approvedChannelId = requiredEnvironmentValue(env, 'SLACK_APPROVED_CHANNEL_ID')
  const authorizedSlackUserIds = (env.PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  const host = env.HOST ?? '127.0.0.1'
  if (!['127.0.0.1', '::1', 'localhost', '0.0.0.0', '::'].includes(host)) throw new Error('HOST must be loopback or an all-interfaces container bind')
  const port = Number(env.PORT ?? '3100')
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error('PORT must be a valid integer')
  return {
    host,
    port,
    signingSecret: env.SLACK_SIGNING_SECRET,
    appId,
    teamId,
    approvedChannelId,
    ...(authorizedSlackUserIds.length === 0 ? {} : { authorizedSlackUserIds }),
    maxBodyBytes: 1_000_000,
    deliveryFile: env.SLACK_DELIVERY_FILE ?? '.data/slack-deliveries.json',
    threadOwnershipFile: env.SLACK_THREAD_OWNERSHIP_FILE ?? '.data/slack-owned-threads.json',
    ...(env.INTERNAL_API_TOKEN ? { internalToken: env.INTERNAL_API_TOKEN } : {}),
    ...(env.SLACK_BOT_USER_ID ? { botUserId: env.SLACK_BOT_USER_ID.trim() } : {})
  }
}

export interface SlackConnectorDependencies {
  deliveries: DeliveryStore
  inbox?: SlackInbox
  deliveryInteraction?: (payload: unknown) => Promise<boolean>
  fastDeliveryInteraction?: (payload: unknown) => Promise<boolean>
  ownedThreads?: ThreadOwnershipStore
  forward(payload: NormalizedSlackEvent | { kind: 'interaction'; interactionId: string; payload: unknown }): Promise<void>
  ask?: (request: ProjectAsk) => Promise<{ delivered: boolean; channel?: string; ts?: string }>
  /**
   * Accepts a transcript posted in a channel. Absent leaves every message on the
   * question path, which is what happened before uploads existed.
   */
  uploads?: {
    handle(input: {
      workspaceId: string; channelId: string; threadTs: string; slackUserId: string
      message: string; files: SlackAttachment[]; mentioned: boolean
    }): Promise<UploadResult>
  }
  retentionNotice?: (request: RetentionNotice) => Promise<{ messageId: string }>
  /**
   * Says in the project's channel that a meeting has been written up.
   *
   * Announced rather than asked for: the people who were in the meeting are the
   * ones who want the link, and until now somebody had to notice the document
   * had appeared and paste it themselves.
   */
  meetingReady?: (request: MeetingReady) => Promise<{ posted: number }>
  /** Tells the operator channel a notetaker missed or overstayed a meeting. */
  botAlert?: (alert: BotAlert) => Promise<{ messageId: string }>
  qa?: {
    answerQuestion(input: { workspaceId: string; slackUserId: string; channelId: string; conversationId: string; mode: 'channel' | 'dm'; question: string; directlyAddressed: boolean; deliveryId: string }): Promise<{
      status: 'answered' | 'unsupported' | 'silent' | 'not_a_member' | 'channel_unlinked'
      expectsReply?: boolean
      answer: string
      citations: Array<{ evidenceId: string; displayLabel?: string; occurredAt?: string; url?: string; quote: string }>
      view?: { mode: 'text' | 'blocks' | 'unicode_chart' | 'document'; fallbackText: string; blocks?: Array<Record<string, unknown>>; documentSpec?: { title: string; filename: string; markdown: string } }
      settle?: () => Promise<void>
    }>
    postReply(input: { channelId: string; threadTs?: string; text: string; blocks?: Array<Record<string, unknown>>; clientMsgId?: string }): Promise<void>
    linkChannel?(input: { workspaceId: string; slackUserId: string; channelId: string; projectIdentifier: string }): Promise<
      | { status: 'linked'; project: { identifier: string; name: string } }
      | { status: 'not_a_member'; project: { identifier: string; name: string } }
      | { status: 'unknown_project'; available: Array<{ identifier: string; name: string }> }
    >
    uploadDocument?(input: { channelId: string; threadTs?: string; title: string; filename: string; markdown: string }): Promise<'uploaded' | 'missing_scope'>
  }
  logger?: { info(event: string, fields?: Record<string, unknown>): void; error(event: string, fields?: Record<string, unknown>): void }
}

interface ProjectAsk {
  kind: 'project-link'
  correlationId: string
  recipientEmail?: string
  attendees?: Array<{ email: string; accepted: boolean }>
  fallbackChannel: '#nesterai-testing'
  prompt: {
    title: string
    subtitle: string
    note?: string
    suggestion?: { value: string; label: string }
    options: Array<{ value: string; label: string }>
    declineLabel: string
    blocks: Array<Record<string, unknown>>
  }
}

interface RetentionNotice {
  channel: '#nesterai-testing'
  noticeId: string
  text: string
}

export function createSlackConnectorService(config: SlackConnectorConfig, dependencies: SlackConnectorDependencies): {
  start(): Promise<string>
  stop(): Promise<void>
} {
  let server: Server | undefined
  const logger = dependencies.logger ?? { info: () => undefined, error: () => undefined }
  const pending = new Set<Promise<unknown>>()
  const launch = (operation: Promise<unknown>): void => {
    pending.add(operation)
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation)
    )
  }

  const processIntake = async (job: SlackIntake): Promise<void> => {
    const payload = job.payload
    if (job.kind === 'interaction') {
      if (!isApprovedInteractionSource(payload, config) || !isRecord(payload)) throw new Error('invalid_interaction')
      const interactionId = interactionIdentity(payload)
      if (!interactionId) throw new Error('invalid_interaction')
      const deliveryId = `interaction:${interactionId}`
      if (!await dependencies.deliveries.claim(deliveryId)) return
      try {
        if (!await dependencies.deliveryInteraction?.(payload)) await dependencies.forward({ kind: 'interaction', interactionId, payload })
        await dependencies.deliveries.add(deliveryId)
      } catch (error) { await dependencies.deliveries.release(deliveryId); throw error }
      return
    }
    if (!isApprovedEventSource(payload, config)) throw new Error('unapproved_source')
    const mention = parseAppMention(payload)
    const linkRequest = mention && parseLinkCommand(mention.question)
    if (mention && linkRequest && dependencies.qa?.linkChannel) return handleLink(mention, linkRequest, dependencies.qa, dependencies.deliveries)
    if (mention && dependencies.qa) return handleIncoming(mention, dependencies, logger)
    const direct = parseDirectMessage(payload, config)
    if (direct && dependencies.qa) return handleIncoming(direct, dependencies, logger)
    const followUp = parseOwnedThreadFollowUp(payload, config)
    if (followUp && dependencies.qa && dependencies.ownedThreads) return handleIncoming(followUp, dependencies, logger, true)
    try {
      const normalized = await normalizeSlackEvent(payload, dependencies.deliveries)
      if (!normalized) return
      await dependencies.forward(normalized)
      await dependencies.deliveries.add(normalized.deliveryId)
    } catch (error) {
      if (isRecord(payload) && typeof payload.event_id === 'string') await dependencies.deliveries.release(payload.event_id)
      throw error
    }
  }
  const inboxWorker = dependencies.inbox ? startSlackInboxWorker(dependencies.inbox, processIntake,
    (event, id) => logger.error(event, { eventId: id })) : undefined
  const accept = async (job: SlackIntake, response: ServerResponse): Promise<void> => {
    if (dependencies.inbox) {
      try { await dependencies.inbox.enqueue(job) } catch { throw new RequestError(503) }
      sendJson(response, 200, job.kind==='interaction'?{}:{ accepted: true })
      inboxWorker?.kick()
      return
    }
    sendJson(response, 200, job.kind==='interaction'?{}:{ accepted: true })
    const errorEvent = job.kind === 'interaction' ? 'slack_interaction_forward_failed'
      : parseAppMention(job.payload) || parseDirectMessage(job.payload, config) ? 'slack_qa_failed' : 'slack_event_forward_failed'
    launch(processIntake(job).catch((error) => logger.error(errorEvent, { eventId: job.id, error: safeError(error) })))
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === 'GET' && request.url === '/health') return sendJson(response, 200, { status: 'ok' })
    if (request.method === 'POST' && request.url === '/internal/retention-notice') {
      if (!config.internalToken || !constantTimeEqual(header(request, 'x-internal-token') ?? '', config.internalToken)) {
        return sendJson(response, 401, { error: 'unauthorized' })
      }
      try {
        const body = await readBody(request, config.maxBodyBytes)
        const payload: unknown = JSON.parse(body.toString('utf8'))
        if (!isRetentionNotice(payload) || !dependencies.retentionNotice) {
          return sendJson(response, 400, { error: 'invalid_retention_notice' })
        }
        return sendJson(response, 200, await dependencies.retentionNotice(payload))
      } catch {
        return sendJson(response, 400, { error: 'invalid_retention_notice' })
      }
    }
    if (request.method === 'POST' && request.url === '/internal/meeting-ready') {
      if (!config.internalToken || !constantTimeEqual(header(request, 'x-internal-token') ?? '', config.internalToken)) {
        return sendJson(response, 401, { error: 'unauthorized' })
      }
      try {
        const body = await readBody(request, config.maxBodyBytes)
        const payload: unknown = JSON.parse(body.toString('utf8'))
        if (!isMeetingReady(payload) || !dependencies.meetingReady) {
          return sendJson(response, 400, { error: 'invalid_meeting_ready' })
        }
        return sendJson(response, 200, await dependencies.meetingReady(payload))
      } catch {
        return sendJson(response, 400, { error: 'invalid_meeting_ready' })
      }
    }
    if (request.method === 'POST' && request.url === '/internal/bot-alert') {
      if (!config.internalToken || !constantTimeEqual(header(request, 'x-internal-token') ?? '', config.internalToken)) {
        return sendJson(response, 401, { error: 'unauthorized' })
      }
      let payload: unknown
      try {
        payload = JSON.parse((await readBody(request, config.maxBodyBytes)).toString('utf8'))
      } catch {
        return sendJson(response, 400, { error: 'invalid_bot_alert' })
      }
      if (!isBotAlert(payload) || !dependencies.botAlert) return sendJson(response, 400, { error: 'invalid_bot_alert' })
      // A Slack failure is not a malformed alert; meeting-ingest retries on it.
      try {
        return sendJson(response, 200, await dependencies.botAlert(payload))
      } catch {
        return sendJson(response, 502, { error: 'bot_alert_not_delivered' })
      }
    }
    if (request.method === 'POST' && request.url === '/internal/ask') {
      if (!config.internalToken || !constantTimeEqual(header(request, 'x-internal-token') ?? '', config.internalToken)) {
        return sendJson(response, 401, { error: 'unauthorized' })
      }
      try {
        const body = await readBody(request, config.maxBodyBytes)
        const payload: unknown = JSON.parse(body.toString('utf8'))
        if (!isProjectAsk(payload) || !dependencies.ask) return sendJson(response, 400, { error: 'invalid_ask' })
        return sendJson(response, 202, await dependencies.ask(payload))
      } catch {
        return sendJson(response, 400, { error: 'invalid_ask' })
      }
    }
    if (request.method !== 'POST' || !['/slack/events', '/slack/interactivity'].includes(request.url ?? '')) return sendJson(response, 404, { error: 'not_found' })
    try {
      const body = await readBody(request, config.maxBodyBytes)
      const verification = verifySlackRequest({
        body,
        timestamp: header(request, 'x-slack-request-timestamp'),
        signature: header(request, 'x-slack-signature'),
        signingSecret: config.signingSecret
      })
      if (!verification.ok) {
        logger.info('slack_request_rejected', { reason: verification.reason })
        return sendJson(response, 401, { error: 'invalid_request' })
      }

      if (request.url === '/slack/events') {
        const payload: unknown = JSON.parse(body.toString('utf8'))
        if (isRecord(payload) && payload.type === 'url_verification' && typeof payload.challenge === 'string') {
          return sendJson(response, 200, { challenge: payload.challenge })
        }
        if (!isApprovedEventSource(payload, config)) {
          logger.info('slack_request_rejected', { reason: 'unapproved_source' })
          return sendJson(response, 403, { error: 'unapproved_source' })
        }
        if (!isRecord(payload) || typeof payload.event_id !== 'string') return sendJson(response, 400, { error: 'invalid_event' })
        return await accept({ id: payload.event_id, kind: 'event', payload }, response)
      }

      const params = new URLSearchParams(body.toString('utf8'))
      const payloadText = params.get('payload')
      if (!payloadText) return sendJson(response, 400, { error: 'invalid_interaction' })
      const payload: unknown = JSON.parse(payloadText)
      if (!isApprovedInteractionSource(payload, config)) {
        logger.info('slack_request_rejected', { reason: 'unapproved_source' })
        return sendJson(response, 403, { error: 'unapproved_source' })
      }
      const interactionId = isRecord(payload) ? interactionIdentity(payload) : undefined
      if (!interactionId) return sendJson(response, 400, { error: 'invalid_interaction' })
      if (await dependencies.fastDeliveryInteraction?.(payload)) return sendJson(response,200,{})
      return await accept({ id: `interaction:${interactionId}`, kind: 'interaction', payload }, response)
    } catch (error) {
      logger.error('slack_request_failed', { error: safeError(error) })
      if (!response.headersSent) sendJson(response, error instanceof RequestError ? error.status : 400, { error: 'invalid_request' })
    }
  }

  return {
    async start(): Promise<string> {
      server = createServer((request, response) => { launch(handle(request, response)) })
      await new Promise<void>((resolve, reject) => {
        server?.once('error', reject)
        server?.listen(config.port, config.host, () => resolve())
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no_tcp_address')
      return `http://${address.address}:${address.port}`
    },
    async stop(): Promise<void> {
      if (!server) return
      const current = server
      server = undefined
      await new Promise<void>((resolve, reject) => current.close((error) => error ? reject(error) : resolve()))
      // Slack is acknowledged before the durable answer/ownership path finishes.
      // A graceful restart must therefore drain accepted work or a successfully
      // posted thread can lose its ownership record between processes.
      while (pending.size > 0) await Promise.allSettled([...pending])
      await inboxWorker?.stop()
      await dependencies.inbox?.close?.()
    }
  }
}

interface AppMention {
  eventId: string
  workspaceId: string
  slackUserId: string
  channelId: string
  threadTs: string
  replyThreadTs?: string
  mode: 'channel' | 'dm'
  question: string
  /** Files attached to the message, empty for the overwhelming majority. */
  files: SlackAttachment[]
  /** The person named the bot, rather than replying inside its thread. */
  mentioned: boolean
  /**
   * Identity of the Slack message, not of the event that carried it.
   *
   * A mention inside a channel the bot is in arrives twice: once as
   * `app_mention` and once as `message.groups`, with different event ids and
   * the same `ts`. Claiming per event id let both through, and the same reply
   * was posted twice 186ms apart. Idempotency has to key on the thing a person
   * actually sent.
   */
  deliveryKey: string
}

function deliveryKeyFor(workspaceId: string, channelId: string, ts: string): string {
  return `msg:${workspaceId}:${channelId}:${ts}`
}

/**
 * Attachments, as Slack reports them.
 *
 * A file with no `url_private` cannot be fetched, so it is not carried: a name
 * alone would let the upload path claim a message it can do nothing with.
 */
function parseFiles(event: Record<string, unknown>): SlackAttachment[] {
  if (!Array.isArray(event.files)) return []
  return event.files.flatMap((file): SlackAttachment[] => {
    if (!isRecord(file) || typeof file.name !== 'string' || typeof file.url_private !== 'string') return []
    return [{
      name: file.name,
      urlPrivate: file.url_private,
      ...(typeof file.mimetype === 'string' ? { mimetype: file.mimetype } : {})
    }]
  })
}

function parseAppMention(payload: unknown): AppMention | undefined {
  if (!isRecord(payload) || payload.type !== 'event_callback' || typeof payload.event_id !== 'string'
    || typeof payload.team_id !== 'string' || !isRecord(payload.event)) return undefined
  const event = payload.event
  if (event.type !== 'app_mention' || typeof event.user !== 'string' || typeof event.channel !== 'string'
    || typeof event.ts !== 'string' || typeof event.text !== 'string' || !isHumanAuthoredSlackEvent(event)) return undefined
  const files = parseFiles(event)
  const question = event.text.replace(/<@[A-Z0-9]+>/gi, '').trim()
  // "@NesterAI" with a transcript attached and nothing typed is a complete
  // request, so an empty message is only empty when nothing came with it.
  if (!question && files.length === 0) return undefined
  return {
    eventId: payload.event_id,
    workspaceId: payload.team_id,
    slackUserId: event.user,
    channelId: event.channel,
    threadTs: typeof event.thread_ts === 'string' ? event.thread_ts : event.ts,
    replyThreadTs: typeof event.thread_ts === 'string' ? event.thread_ts : event.ts,
    mode: 'channel',
    question,
    files,
    mentioned: true,
    deliveryKey: deliveryKeyFor(payload.team_id, event.channel, event.ts)
  }
}

function parseDirectMessage(payload: unknown, config: SlackConnectorConfig): AppMention | undefined {
  if (!isRecord(payload) || payload.type !== 'event_callback' || typeof payload.event_id !== 'string'
    || payload.team_id !== config.teamId || !isRecord(payload.event)) return undefined
  const event = payload.event
  if (event.type !== 'message' || event.channel_type !== 'im' || typeof event.user !== 'string'
    || typeof event.channel !== 'string' || typeof event.ts !== 'string' || typeof event.text !== 'string'
    || !isHumanAuthoredSlackEvent(event) || !config.authorizedSlackUserIds?.includes(event.user)) return undefined
  const files = parseFiles(event)
  const question = event.text.replace(/<@[A-Z0-9]+>/gi, '').trim()
  if (!question && files.length === 0) return undefined
  return {
    eventId: payload.event_id,
    workspaceId: payload.team_id,
    slackUserId: event.user,
    channelId: event.channel,
    threadTs: typeof event.thread_ts === 'string' ? event.thread_ts : event.ts,
    ...(typeof event.thread_ts === 'string' ? { replyThreadTs: event.thread_ts } : {}),
    mode: 'dm',
    question,
    files,
    mentioned: true,
    deliveryKey: deliveryKeyFor(payload.team_id, event.channel, event.ts)
  }
}

function parseOwnedThreadFollowUp(payload: unknown, config: SlackConnectorConfig): AppMention | undefined {
  if (!isRecord(payload) || payload.type !== 'event_callback' || typeof payload.event_id !== 'string'
    || payload.team_id !== config.teamId || !isRecord(payload.event)) return undefined
  const event = payload.event
  // Any channel, public or private: ownership of the thread is the gate here, and
  // who may actually be answered is decided from Huly membership downstream.
  if (event.type !== 'message' || !['group', 'channel'].includes(String(event.channel_type))
    || typeof event.user !== 'string' || typeof event.channel !== 'string'
    || typeof event.ts !== 'string' || typeof event.thread_ts !== 'string'
    || typeof event.text !== 'string' || !isHumanAuthoredSlackEvent(event)) return undefined
  const files = parseFiles(event)
  const question = event.text.trim()
  if (!question && files.length === 0) return undefined
  // People talk to each other in threads the bot is listening to. A message
  // naming someone else and not the bot is that conversation, not this one.
  if (addressedToSomebodyElse(question, config.botUserId)) return undefined
  return {
    eventId: payload.event_id,
    workspaceId: payload.team_id,
    slackUserId: event.user,
    channelId: event.channel,
    threadTs: event.thread_ts,
    replyThreadTs: event.thread_ts,
    mode: 'channel',
    question,
    files,
    // A follow-up inside a thread the bot owns; nobody typed its name.
    mentioned: false,
    deliveryKey: deliveryKeyFor(payload.team_id, event.channel, event.ts)
  }
}

/**
 * One entry point for every message that reaches NesterAI.
 *
 * A transcript and a question arrive the same way and are told apart by what the
 * message carries, not by which command someone remembered to type. The upload
 * path is tried first and declines anything that is not about a transcript, so
 * an ordinary question is unaffected.
 *
 * The delivery is claimed once here rather than in each handler: both paths can
 * reply, and claiming twice would let a Slack retry deliver the same transcript
 * a second time.
 */
async function handleIncoming(
  mention: AppMention,
  dependencies: SlackConnectorDependencies,
  logger: NonNullable<SlackConnectorDependencies['logger']>,
  requireOwnedThread = false
): Promise<void> {
  const qa = dependencies.qa
  if (!qa) return
  const { deliveries, ownedThreads } = dependencies
  if (!await deliveries.claim(mention.deliveryKey)) return

  if (requireOwnedThread) {
    let owned: boolean
    try {
      owned = (await ownedThreads?.has(mention.workspaceId, mention.channelId, mention.threadTs)) === true
    } catch (error) {
      await deliveries.release(mention.deliveryKey)
      throw error
    }
    if (!owned) {
      await deliveries.add(mention.deliveryKey)
      return
    }
  }

  if (dependencies.uploads) {
    let outcome: UploadResult = 'not-mine'
    try {
      outcome = await dependencies.uploads.handle({
        workspaceId: mention.workspaceId, channelId: mention.channelId, threadTs: mention.threadTs,
        slackUserId: mention.slackUserId, message: mention.question, files: mention.files,
        mentioned: mention.mentioned
      })
    } catch (error) {
      // An upload that failed is still a message someone sent. Falling through to
      // the question path answers it rather than leaving them with silence.
      logger.error('slack_upload_failed', { eventId: mention.eventId, error: safeError(error) })
    }
    if (outcome !== 'not-mine') {
      // Only a question keeps the thread: the reply to "when was this meeting?"
      // will not mention the bot, so the thread has to be listening for it.
      if (outcome === 'awaiting' && mention.mode === 'channel') {
        await ownedThreads?.add(mention.workspaceId, mention.channelId, mention.threadTs).catch(() => undefined)
      }
      await deliveries.add(mention.deliveryKey)
      return
    }
  }

  await handleQuestion(mention, qa, deliveries, ownedThreads, true, logger)
}

async function handleQuestion(
  mention: AppMention,
  qa: NonNullable<SlackConnectorDependencies['qa']>,
  deliveries: DeliveryStore,
  ownedThreads?: NonNullable<SlackConnectorDependencies['ownedThreads']>,
  alreadyClaimed = false,
  logger?: NonNullable<SlackConnectorDependencies['logger']>
): Promise<void> {
  if (!alreadyClaimed && !await deliveries.claim(mention.deliveryKey)) return
  try {
    const answer = () => qa.answerQuestion({
      workspaceId: mention.workspaceId,
      slackUserId: mention.slackUserId,
      channelId: mention.channelId,
      conversationId: mention.mode === 'dm' ? mention.channelId : mention.threadTs,
      mode: mention.mode,
      question: mention.question,
      directlyAddressed: mention.mode === 'dm' || mention.mentioned,
      deliveryId: mention.deliveryKey
    })
    const result = mention.mode === 'dm' || mention.mentioned
      ? await withQuestionAcknowledgement(answer, () => qa.postReply({
        channelId: mention.channelId,
        clientMsgId: `${mention.deliveryKey}:acknowledgement`,
        ...(mention.replyThreadTs === undefined ? {} : { threadTs: mention.replyThreadTs }),
        text: 'Got your question. I’m checking the available information; this may take a few minutes.'
      }), (error) => logger?.error('slack_acknowledgement_failed', { eventId: mention.eventId, error: safeError(error) }))
      : await answer()
    if (result.status === 'silent') {
      await deliveries.add(mention.deliveryKey)
      return
    }
    const citations = result.citations.map((citation) => {
      const label = escapeSlackText(citation.displayLabel ?? 'Authorised source').replaceAll('|', '¦')
      const safeUrl = safeCitationUrl(citation.url)
      const target = safeUrl ? `<${safeUrl}|${label}>` : label
      const date = citation.occurredAt === undefined ? NaN : Date.parse(citation.occurredAt)
      const freshness = !Number.isFinite(date) || date === 0 ? '' : ` (${new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(date))})`
      return `• ${target}${freshness}`
    })
    const fallbackText = citations.length === 0 ? escapeSlackText(result.answer) : `${escapeSlackText(result.answer)}\n\nSources:\n${citations.join('\n')}`
    // Slack file uploads have no delivery-bound idempotency key. Keep document
    // views on the grounded message path so a retry after settlement failure
    // cannot create duplicate files.
    await qa.postReply({
      channelId: mention.channelId,
      clientMsgId: mention.deliveryKey,
      ...(mention.replyThreadTs === undefined ? {} : { threadTs: mention.replyThreadTs }),
      text: fallbackText,
      ...((result.view?.mode === 'blocks' || result.view?.mode === 'unicode_chart') && result.view.blocks ? { blocks: result.view.blocks } : {})
    })
    // Any reply keeps the thread. Nobody re-tags a bot they are already talking
    // to, and the earlier rule — only a successful answer counted — meant the
    // exchanges most likely to continue, a refusal or a question, were the ones
    // that stopped listening. Messages naming somebody else are filtered out
    // when the follow-up is parsed, so listening is not the same as answering
    // everything.
    if (mention.mode === 'channel') {
      await ownedThreads?.add(mention.workspaceId, mention.channelId, mention.threadTs)
    }
    await result.settle?.()
    await deliveries.add(mention.deliveryKey)
  } catch (error) {
    if (error instanceof Error && error.message === 'answering_timeout') {
      // The event worker must have a terminal outcome. Otherwise a hung
      // answering hop leaves the Slack thread silent forever and every retry
      // starts the same unbounded wait again.
      await qa.postReply({
        channelId: mention.channelId,
        clientMsgId: mention.deliveryKey,
        ...(mention.replyThreadTs === undefined ? {} : { threadTs: mention.replyThreadTs }),
        text: 'I could not finish that answer in time. Please try once more; I have not made any changes.'
      })
      if (mention.mode === 'channel') await ownedThreads?.add(mention.workspaceId, mention.channelId, mention.threadTs)
      await deliveries.add(mention.deliveryKey)
      return
    }
    await deliveries.release(mention.deliveryKey)
    throw error
  }
}

/** `@NesterAI link RETL` — the only write the connector accepts from a channel. */
function parseLinkCommand(question: string): string | undefined {
  const match = /^link\s+(.{1,128}?)\s*$/i.exec(question.trim())
  return match?.[1]
}

async function handleLink(
  mention: AppMention,
  projectIdentifier: string,
  qa: NonNullable<SlackConnectorDependencies['qa']>,
  deliveries: DeliveryStore
): Promise<void> {
  if (!qa.linkChannel) return
  if (!await deliveries.claim(mention.deliveryKey)) return
  try {
    const result = await qa.linkChannel({
      workspaceId: mention.workspaceId,
      slackUserId: mention.slackUserId,
      channelId: mention.channelId,
      projectIdentifier
    })
    const text = result.status === 'linked'
      ? `Linked this channel to *${escapeSlackText(result.project.name)}* (${escapeSlackText(result.project.identifier)}). I will answer here from that project, for anyone Space lists as a member of it.`
      : result.status === 'not_a_member'
        ? `Space does not list you as a member of *${escapeSlackText(result.project.name)}* (${escapeSlackText(result.project.identifier)}), so I cannot link this channel to it. Someone on that project can run the same command.`
        : result.available.length === 0
          ? 'I could not find that project, and Space does not list you as a member of any project I could link instead.'
          : `I could not find that project. You are on: ${result.available.map(({ identifier, name }) => `*${escapeSlackText(identifier)}* (${escapeSlackText(name)})`).join(', ')}.`
    await qa.postReply({
      channelId: mention.channelId,
      clientMsgId: mention.deliveryKey,
      ...(mention.replyThreadTs === undefined ? {} : { threadTs: mention.replyThreadTs }),
      text
    })
    await deliveries.add(mention.deliveryKey)
  } catch (error) {
    await deliveries.release(mention.deliveryKey)
    throw error
  }
}

function escapeSlackText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function safeCitationUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.toString() : undefined
  } catch { return undefined }
}

class RequestError extends Error {
  constructor(readonly status: number) { super('request_error') }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > limit) throw new RequestError(413)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  return Array.isArray(value) ? value[0] : value
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a message names other people and not the bot.
 *
 * Only ever applied to follow-ups in a thread the bot is listening to. Without
 * a known bot id nothing is assumed: answering something meant for a colleague
 * is a smaller failure than going silent in a thread that is talking to you.
 */
function addressedToSomebodyElse(text: string, botUserId?: string): boolean {
  if (!botUserId) return false
  const mentions = text.match(/<@([A-Z0-9]+)>/gi) ?? []
  if (mentions.length === 0) return false
  return !mentions.some((mention) => mention.toUpperCase().includes(botUserId.toUpperCase()))
}

export interface MeetingReady {
  projectIdentifier: string
  title: string
  url: string
  /** Tracker issues created from the meeting, so the reply can name them. */
  issueIdentifiers?: string[]
}

function isMeetingReady(value: unknown): value is MeetingReady {
  if (!isRecord(value)) return false
  const bounded = (field: unknown, max: number): boolean =>
    typeof field === 'string' && field.trim() !== '' && field.length <= max
  return bounded(value.projectIdentifier, 64) && bounded(value.title, 300) && bounded(value.url, 1_000)
    && String(value.url).startsWith('https://')
    && (value.issueIdentifiers === undefined || (Array.isArray(value.issueIdentifiers)
      && value.issueIdentifiers.length <= 25
      && value.issueIdentifiers.every((id) => typeof id === 'string' && id.length <= 32)))
}

function isHumanAuthoredSlackEvent(event: Record<string, unknown>): boolean {
  return event.subtype === undefined && event.bot_id === undefined && event.bot_profile === undefined && event.app_id === undefined
}

function requiredEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

/**
 * The app and workspace are still verified; the channel is not.
 *
 * A single approved channel used to be the access control, which meant a question
 * anywhere else was dropped with no reply and no trace. Scope now comes from the
 * channel's linked project and the asker's Huly membership, both enforced in the
 * answering service, so the transport no longer decides who may be answered.
 */
function isApprovedEventSource(payload: unknown, config: SlackConnectorConfig): boolean {
  if (!isRecord(payload) || payload.api_app_id !== config.appId || payload.team_id !== config.teamId) return false
  if (payload.type === 'url_verification') return true
  if (!isRecord(payload.event)) return false
  if (payload.event.type === 'message' && payload.event.channel_type === 'im') {
    return typeof payload.event.user === 'string' && config.authorizedSlackUserIds?.includes(payload.event.user) === true
  }
  return typeof payload.event.channel === 'string' && payload.event.channel.length > 0
}

function isApprovedInteractionSource(payload: unknown, config: SlackConnectorConfig): boolean {
  return isRecord(payload)
    && payload.api_app_id === config.appId
    && isRecord(payload.team)
    && payload.team.id === config.teamId
}

function interactionIdentity(payload: Record<string,unknown>): string | undefined {
  if (typeof payload.trigger_id==='string' && payload.trigger_id) return payload.trigger_id
  if (payload.type==='view_submission' && isRecord(payload.view) && typeof payload.view.id==='string' && isRecord(payload.user) && typeof payload.user.id==='string') {
    return `view:${payload.view.id}:${payload.user.id}:${createHash('sha256').update(JSON.stringify(payload.view.state)).digest('hex')}`
  }
  return undefined
}

/**
 * A log-safe name for a failure.
 *
 * Every downstream failure used to log as `downstream_error`, which is
 * indistinguishable from any other and cost hours: a Slack call rejecting a
 * thread timestamp looked exactly like a model outage. Machine codes from our
 * own dependencies are safe to name and are the whole diagnostic value; only
 * free-form messages, which can carry message content, stay generic.
 */
function safeError(error: unknown): string {
  if (error instanceof RequestError) return 'request_error'
  if (error instanceof SyntaxError) return 'invalid_payload'
  if (error instanceof SlackApiError) return `slack_${error.code}`
  // Our own errors are thrown with fixed identifiers, never interpolated text.
  if (error instanceof Error && /^[a-z][a-z0-9_]{2,60}$/.test(error.message)) return error.message
  return 'downstream_error'
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

function isProjectAsk(value: unknown): value is ProjectAsk {
  return isRecord(value)
    && value.kind === 'project-link'
    && typeof value.correlationId === 'string'
    && value.fallbackChannel === '#nesterai-testing'
    && (value.recipientEmail === undefined || typeof value.recipientEmail === 'string')
    && (value.attendees === undefined || (Array.isArray(value.attendees) && value.attendees.every((attendee) => (
      isRecord(attendee) && typeof attendee.email === 'string' && typeof attendee.accepted === 'boolean'
    ))))
    && isRecord(value.prompt)
    && typeof value.prompt.title === 'string'
    && typeof value.prompt.subtitle === 'string'
    && Array.isArray(value.prompt.options)
    && value.prompt.declineLabel === 'Not project work'
    && Array.isArray(value.prompt.blocks)
}

function isRetentionNotice(value: unknown): value is RetentionNotice {
  return isRecord(value)
    && Object.keys(value).sort().join(',') === 'channel,noticeId,text'
    && value.channel === '#nesterai-testing'
    && typeof value.noticeId === 'string'
    && value.noticeId.startsWith('recording-deletion-notice:')
    && typeof value.text === 'string'
    && value.text.length > 0
}
