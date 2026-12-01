import { renderSituation } from './situation-text.js'
import { textFromDocx } from '@nester/transcript'
import { SlackClient } from './slack-client.js'
import { AnsweringClient } from './answering-client.js'
import { FilePendingUploadStore } from './transcript-upload.js'
import { handleUpload, type IngestOutcome, type UploadContext, type UploadResult } from './upload-handler.js'

/**
 * The upload path, assembled from the services that already exist.
 *
 * Three of them are involved and each owns exactly what it should: answering
 * knows which project a channel speaks for and whether this person is on it,
 * meeting-ingest turns a transcript into a meeting document, and Slack holds
 * the file and the thread. Nothing here decides anything — it wires them up.
 */

export interface UploadRuntimeOptions {
  slack: SlackClient
  answering: AnsweringClient
  meetingIngestUrl: string
  uploadSecret: string
  pendingFile: string
  fetchClient?: typeof globalThis.fetch
}

export function createUploadRuntime(options: UploadRuntimeOptions): {
  handle(input: Omit<UploadContext, 'uploadedBy'>): Promise<UploadResult>
} {
  const { slack, answering } = options
  const pending = new FilePendingUploadStore(options.pendingFile)
  const fetchClient = options.fetchClient ?? globalThis.fetch
  const endpoint = `${options.meetingIngestUrl.replace(/\/+$/, '')}/v1/uploaded-transcript`

  return {
    async handle(input): Promise<UploadResult> {
      // A name, not an id: this ends up in a document people read. Slack
      // withholds it for guests, and the Slack handle is a fine second best.
      const uploadedBy = await slack.findDisplayNameByUser(input.slackUserId).catch(() => undefined)
        ?? `<@${input.slackUserId}>`
      const context: UploadContext = { ...input, uploadedBy }
      return await handleUpload(context, {
        pending,
        download: (urlPrivate) => slack.downloadFile(urlPrivate),
        extractDocx: async (urlPrivate) => textFromDocx(await slack.downloadFileBytes(urlPrivate)),
        channelProject: async (workspaceId, channelId) => {
          const email = await slack.findEmailByUser(input.slackUserId).catch(() => undefined)
          return await answering.channelProject({
            workspaceId, channelId, slackUserId: input.slackUserId, ...(email ? { email } : {})
          })
        },
        ingest: async (request): Promise<IngestOutcome> => {
          const response = await fetchClient(endpoint, {
            method: 'POST',
            headers: { authorization: `Bearer ${options.uploadSecret}`, 'content-type': 'application/json' },
            body: JSON.stringify(request),
            signal: AbortSignal.timeout(120_000)
          })
          if (!response.ok) throw new Error(`upload_ingest_${response.status}`)
          return await response.json() as IngestOutcome
        },
        acknowledge: async (replyTo, text) => {
          await slack.postMessage(replyTo.channelId, text, undefined, replyTo.threadTs)
        },
        respond: async (replyTo, situation) => {
          const email = await slack.findEmailByUser(replyTo.slackUserId).catch(() => undefined)
          const text = await answering.phrase({
            workspaceId: replyTo.workspaceId, slackUserId: replyTo.slackUserId, ...(email ? { email } : {}),
            situation,
            scope: {
              workspaceId: replyTo.workspaceId, channelId: replyTo.channelId,
              conversationId: replyTo.threadTs, mode: 'channel'
            },
            fallback: renderSituation(situation)
          })
          await slack.postMessage(replyTo.channelId, text, undefined, replyTo.threadTs)
        }
      })
    }
  }
}

/**
 * Builds the runtime when everything it needs is configured, and nothing when
 * anything is missing — a half-configured upload path that accepts a transcript
 * and cannot file it is worse than one that never claimed the message.
 */
export function uploadRuntimeFromEnv(
  env: NodeJS.ProcessEnv,
  slack?: SlackClient,
  answering?: AnsweringClient
): ReturnType<typeof createUploadRuntime> | undefined {
  const meetingIngestUrl = env.MEETING_INGEST_INTERNAL_URL?.trim()
  const uploadSecret = env.TRANSCRIPT_UPLOAD_SECRET?.trim()
  if (!slack || !answering || !meetingIngestUrl || !uploadSecret || uploadSecret.length < 16) return undefined
  return createUploadRuntime({
    slack, answering, meetingIngestUrl, uploadSecret,
    pendingFile: env.SLACK_PENDING_UPLOAD_FILE ?? '.data/slack-pending-uploads.json'
  })
}
