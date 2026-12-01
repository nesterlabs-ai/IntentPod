import { FileDeliveryStore } from './slack-events.js'
import { composeBotAlert, type BotAlert } from './bot-alert.js'
import { AnsweringClient, answeringRequestTimeoutFromEnv } from './answering-client.js'
import { createProjectAskHandler, createProjectInteractionForwarder } from './project-link-runtime.js'
import { createRetentionInteractionForwarder, createRetentionNoticeHandler } from './recording-retention-runtime.js'
import { SlackApiError, SlackClient } from './slack-client.js'
import { createSlackConnectorService, loadSlackConnectorConfig } from './service.js'
import { FileThreadOwnershipStore } from './thread-ownership.js'
import { uploadRuntimeFromEnv } from './upload-runtime.js'
import { FileSlackInbox, PostgresSlackInbox } from './durable-inbox.js'
import { createDeliveryInteractionRuntime } from './delivery-runtime.js'

async function main(): Promise<void> {
  const config = loadSlackConnectorConfig()
  const slack = SlackClient.fromEnv(process.env)
  const answering = process.env.ANSWERING_INTERNAL_URL && process.env.ANSWERING_INTERNAL_SECRET
    ? new AnsweringClient(process.env.ANSWERING_INTERNAL_URL, process.env.ANSWERING_INTERNAL_SECRET, undefined, {
        requestTimeoutMs: answeringRequestTimeoutFromEnv()
      })
    : undefined
  const forwardProjectInteraction = slack && process.env.MEETING_INGEST_INTERNAL_URL && config.internalToken
    ? createProjectInteractionForwarder({
        meetingIngestUrl: process.env.MEETING_INGEST_INTERNAL_URL,
        internalToken: config.internalToken,
        slack
      })
    : undefined
  const forwardRetentionInteraction = slack && process.env.MEETING_INGEST_INTERNAL_URL && config.internalToken
    ? createRetentionInteractionForwarder({
        meetingIngestUrl: process.env.MEETING_INGEST_INTERNAL_URL,
        internalToken: config.internalToken,
        slack
      })
    : undefined
  // Asked once at startup rather than configured, so it cannot drift from the
  // token actually in use. Absent, the bot answers every follow-up in a thread
  // it is listening to, which is the safer of the two failures.
  const botUserId = config.botUserId ?? await slack?.ownUserId().catch(() => undefined)
  const uploads = uploadRuntimeFromEnv(process.env, slack, answering)
  const deliveryInteractions = createDeliveryInteractionRuntime(process.env)
  const inbox = process.env.SLACK_INBOX_DATABASE_URL
    ? new PostgresSlackInbox(process.env.SLACK_INBOX_DATABASE_URL)
    : new FileSlackInbox(process.env.SLACK_INBOX_FILE ?? '.data/slack-inbox.json')
  if (inbox instanceof PostgresSlackInbox) await inbox.migrate()
  const service = createSlackConnectorService({ ...config, ...(botUserId ? { botUserId } : {}) }, {
    deliveries: new FileDeliveryStore(config.deliveryFile),
    inbox,
    ...(deliveryInteractions?{deliveryInteraction:deliveryInteractions.handle,fastDeliveryInteraction:deliveryInteractions.fast}:{}),
    ...(uploads ? { uploads } : {}),
    ownedThreads: new FileThreadOwnershipStore(config.threadOwnershipFile),
    // Without this the service falls back to a no-op logger and silently discards
    // every rejection it reports, which is indistinguishable from Slack sending
    // nothing at all. Event names and reasons only; never message content.
    logger: {
      info: (event, fields = {}) => console.log(JSON.stringify({ level: 'info', event, ...fields })),
      error: (event, fields = {}) => console.error(JSON.stringify({ level: 'error', event, ...fields }))
    },
    ...(slack ? {
      ask: createProjectAskHandler(slack, (process.env.INTERNAL_EMAIL_DOMAINS ?? '').split(',').map(domain => domain.trim()).filter(Boolean)),
      retentionNotice: createRetentionNoticeHandler(slack, config.approvedChannelId),
      // The operator channel, beside retention notices: a missed meeting is an
      // operational fault, not something to announce to a project's client.
      botAlert: async (alert: BotAlert) => ({ messageId: await slack.postMessage(config.approvedChannelId, composeBotAlert(alert)) })
    } : {}),
    ...(slack && answering ? {
      meetingReady: async (request: {
        projectIdentifier: string; title: string; url: string; issueIdentifiers?: string[]
      }) => {
        // Answering owns the channel links, because linking is an
        // authorisation act; the connector only carries the message.
        const channels = await answering.projectChannels(request.projectIdentifier)
        const issues = request.issueIdentifiers ?? []
        const text = [
          `The notes for *${request.title}* are up in Space.`,
          '',
          `<${request.url}|Open the meeting document>`,
          '',
          issues.length === 0
            ? 'Ask me anything about it here and I will answer from it.'
            : `${issues.length === 1 ? 'One action item' : `${issues.length} action items`} went to Tracker: ${issues.join(', ')}. Ask me anything about the meeting here and I will answer from it.`
        ].join('\n')
        let posted = 0
        for (const channel of channels) {
          // One channel failing must not stop the others hearing about it.
          try { await slack.postMessage(channel.channelId, text); posted += 1 } catch { /* reported by count */ }
        }
        return { posted }
      }
    } : {}),
    ...(slack && answering ? {
      qa: {
        answerQuestion: async (input: { workspaceId: string; slackUserId: string; channelId: string; conversationId: string; mode: 'channel' | 'dm'; question: string; deliveryId: string }) => {
          // Slack withholds an email for guests and for workspaces that hide it.
          // Sending none leaves the asker unresolvable rather than guessing.
          const email = await slack.findEmailByUser(input.slackUserId).catch(() => undefined)
          return answering.answerQuestion({ ...input, ...(email === undefined ? {} : { email }) })
        },
        postReply: async (input: { channelId: string; threadTs?: string; text: string; blocks?: Array<Record<string, unknown>>; clientMsgId?: string }) => {
          await slack.postMessage(input.channelId, input.text, input.blocks, input.threadTs, input.clientMsgId)
        },
        linkChannel: async (input: { workspaceId: string; slackUserId: string; channelId: string; projectIdentifier: string }) => {
          const email = await slack.findEmailByUser(input.slackUserId).catch(() => undefined)
          return answering.linkChannel({ ...input, ...(email === undefined ? {} : { email }) })
        },
        uploadDocument: async (input: { channelId: string; threadTs?: string; title: string; filename: string; markdown: string }) => {
          try { await slack.uploadMarkdownDocument(input); return 'uploaded' as const }
          catch (error) { if (error instanceof SlackApiError && error.code === 'missing_scope') return 'missing_scope' as const; throw error }
        }
      }
    } : {}),
    async forward(payload): Promise<void> {
      if ('kind' in payload && payload.kind === 'interaction') {
        await forwardProjectInteraction?.(payload)
        await forwardRetentionInteraction?.(payload)
        return
      }
      // Downstream integration replaces this diagnostic boundary with the
      // authenticated internal API; no content is emitted here.
      console.log(JSON.stringify({
        level: 'info',
        event: 'slack_payload_accepted',
        kind: 'kind' in payload ? payload.kind : 'event',
        correlationId: 'interactionId' in payload ? payload.interactionId : payload.deliveryId
      }))
    }
  })
  await service.start()

  let stopping = false
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    console.log(JSON.stringify({ level: 'info', event: 'shutdown_requested', signal }))
    await service.stop()
  }
  process.once('SIGTERM', () => { void stop('SIGTERM') })
  process.once('SIGINT', () => { void stop('SIGINT') })
}

main().catch((error) => {
  console.error(JSON.stringify({ level: 'error', event: 'startup_failed', error: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 1
})
