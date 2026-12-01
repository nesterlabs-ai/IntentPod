import { createHash } from 'node:crypto'

import { delay, isRetryableStatus } from '@nester/core'

interface RetentionNotice {
  channel: '#nesterai-testing'
  noticeId: string
  text: string
}

interface SlackNoticeClient {
  postMessage(
    channel: string,
    text: string,
    blocks?: Array<Record<string, unknown>>,
    threadTs?: string,
    clientMessageId?: string
  ): Promise<string>
}

export function createRetentionNoticeHandler(
  slack: SlackNoticeClient,
  approvedChannelId: string
): (notice: RetentionNotice) => Promise<{ messageId: string }> {
  return async (notice) => {
    const messageId = await slack.postMessage(approvedChannelId, notice.text, [
      { type: 'section', text: { type: 'mrkdwn', text: notice.text } },
      {
        type: 'actions',
        elements: [{
          type: 'button',
          style: 'danger',
          action_id: 'recording_retention_confirm',
          text: { type: 'plain_text', text: 'Confirm scheduled deletion' },
          value: notice.noticeId,
          confirm: {
            title: { type: 'plain_text', text: 'Confirm scheduled deletion?' },
            text: {
              type: 'mrkdwn',
              text: 'This records authorization only. Deletion still requires a separate operator action.'
            },
            confirm: { type: 'plain_text', text: 'Confirm' },
            deny: { type: 'plain_text', text: 'Cancel' }
          }
        }]
      }
    ], undefined, stableClientMessageId(notice.noticeId))
    if (!messageId) throw new Error('retention_notice_missing_message_id')
    return { messageId }
  }
}

interface InteractionEnvelope { kind: 'interaction'; interactionId: string; payload: unknown }
interface RetentionInteractionForwarderConfig {
  meetingIngestUrl: string
  internalToken: string
  fetchClient?: typeof globalThis.fetch
  slack: { updateMessage(channel: string, ts: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void> }
  now?: () => Date
  maxRetries?: number
  retryDelayMs?: number
}

export function createRetentionInteractionForwarder(
  config: RetentionInteractionForwarderConfig
): (envelope: InteractionEnvelope) => Promise<void> {
  const fetchClient = config.fetchClient ?? globalThis.fetch
  return async (envelope) => {
    const interaction = parseRetentionInteraction(envelope.payload)
    if (!interaction) return
    const confirmation = {
      recordingId: interaction.recordingId,
      confirmedBy: interaction.userId,
      interactionId: envelope.interactionId,
      confirmedAt: (config.now ?? (() => new Date()))().toISOString()
    }
    const maxRetries = config.maxRetries ?? 3
    let response: Response | undefined
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      response = await fetchClient(`${config.meetingIngestUrl.replace(/\/+$/, '')}/internal/retention/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-token': config.internalToken },
        body: JSON.stringify(confirmation)
      })
      if (response.ok) break
      if (!isRetryableStatus(response.status) || attempt === maxRetries) {
        throw new Error('retention_confirmation_unavailable')
      }
      await delay((config.retryDelayMs ?? 250) * (2 ** attempt))
    }
    if (!response?.ok) throw new Error('retention_confirmation_unavailable')
    if (interaction.channelId && interaction.messageTs) {
      await config.slack.updateMessage(
        interaction.channelId,
        interaction.messageTs,
        `Scheduled deletion authorization recorded for ${interaction.recordingId}.`,
        []
      )
    }
  }
}

function parseRetentionInteraction(payload: unknown): {
  recordingId: string
  userId: string
  channelId?: string
  messageTs?: string
} | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.actions) || !isRecord(payload.actions[0]) || !isRecord(payload.user)) {
    return undefined
  }
  const action = payload.actions[0]
  if (action.action_id !== 'recording_retention_confirm' || typeof action.value !== 'string'
    || typeof payload.user.id !== 'string') return undefined
  const match = /^recording-deletion-notice:(.+):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/.exec(action.value)
  if (!match?.[1]) return undefined
  const channel = isRecord(payload.channel) ? payload.channel : undefined
  const message = isRecord(payload.message) ? payload.message : undefined
  return {
    recordingId: match[1],
    userId: payload.user.id,
    ...(channel && typeof channel.id === 'string' ? { channelId: channel.id } : {}),
    ...(message && typeof message.ts === 'string' ? { messageTs: message.ts } : {})
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableClientMessageId(noticeId: string): string {
  const hex = createHash('sha256').update(noticeId).digest('hex').slice(0, 32)
  const variant = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20)}`
}
