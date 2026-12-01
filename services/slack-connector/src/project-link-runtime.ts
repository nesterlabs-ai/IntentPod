import { delay, isRetryableStatus } from '@nester/core'

interface ProjectAsk {
  recipientEmail?: string
  attendees?: Array<{ email: string; accepted: boolean }>
  fallbackChannel: '#nesterai-testing'
  prompt: { title: string; blocks: Array<Record<string, unknown>> }
}

interface SlackAskClient {
  findUserByEmail(email: string): Promise<string | undefined>
  openDirectMessage(userId: string): Promise<string>
  postMessage(channel: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<string>
}

export function createProjectAskHandler(slack: SlackAskClient, internalDomains: readonly string[] = []): (request: ProjectAsk) => Promise<{
  delivered: true
  channel: string
  ts: string
}> {
  return async (request) => {
    const candidates = [request.recipientEmail, ...(request.attendees ?? [])
      .filter(({ accepted }) => accepted).map(({ email }) => email)]
      .filter((email): email is string => typeof email === 'string')
      .filter(email => internalDomains.some(domain => normalizeEmail(email).endsWith(`@${domain.trim().toLowerCase()}`)))
      .filter((email, index, all) => all.findIndex((candidate) => normalizeEmail(candidate) === normalizeEmail(email)) === index)
    let channel = request.fallbackChannel
    for (const internalEmail of candidates) {
      const userId = await slack.findUserByEmail(internalEmail)
      if (!userId) continue
      channel = await slack.openDirectMessage(userId) as '#nesterai-testing'
      break
    }
    const ts = await slack.postMessage(channel, request.prompt.title, request.prompt.blocks)
    return { delivered: true, channel, ts }
  }
}

interface InteractionEnvelope { kind: 'interaction'; interactionId: string; payload: unknown }
interface InteractionForwarderConfig {
  meetingIngestUrl: string
  internalToken: string
  fetchClient?: typeof globalThis.fetch
  slack: { updateMessage(channel: string, ts: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void> }
  maxRetries?: number
  retryDelayMs?: number
}

export function createProjectInteractionForwarder(config: InteractionForwarderConfig): (envelope: InteractionEnvelope) => Promise<void> {
  const fetchClient = config.fetchClient ?? globalThis.fetch
  return async (envelope) => {
    const interaction = parseProjectInteraction(envelope.payload)
    if (!interaction) return
    const answer = {
      kind: 'project-link',
      correlationId: interaction.seriesKey,
      choice: interaction.projectId ? { projectId: interaction.projectId } : null,
      answeredBy: {
        slackUserId: interaction.userId,
        ...(interaction.userName ? { name: interaction.userName } : {})
      },
      interactionId: envelope.interactionId
    }
    const maxRetries = config.maxRetries ?? 3
    let response: Response | undefined
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      response = await fetchClient(`${config.meetingIngestUrl.replace(/\/+$/, '')}/internal/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-token': config.internalToken },
        body: JSON.stringify(answer)
      })
      if (response.ok) break
      if (!isRetryableStatus(response.status) || attempt === maxRetries) throw new Error('project_answer_unavailable')
      await delay((config.retryDelayMs ?? 250) * (2 ** attempt))
    }
    if (!response?.ok) throw new Error('project_answer_unavailable')
    if (interaction.channelId && interaction.messageTs) {
      await config.slack.updateMessage(
        interaction.channelId,
        interaction.messageTs,
        interaction.projectId ? `Project link saved: ${interaction.projectId}` : 'Saved as not project work',
        []
      )
    }
  }
}

function parseProjectInteraction(payload: unknown): {
  seriesKey: string
  projectId?: string
  userId: string
  userName?: string
  channelId?: string
  messageTs?: string
} | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.actions) || !isRecord(payload.actions[0]) || !isRecord(payload.user)) return undefined
  const action = payload.actions[0]
  if (!['project_confirm', 'project_select', 'project_none'].includes(String(action.action_id)) || typeof payload.user.id !== 'string') return undefined
  let seriesKey: string | undefined
  let projectId: string | undefined
  if (typeof action.value === 'string') {
    try {
      const decoded: unknown = JSON.parse(action.value)
      if (isRecord(decoded)) {
        if (typeof decoded.seriesKey === 'string') seriesKey = decoded.seriesKey
        if (typeof decoded.projectId === 'string') projectId = decoded.projectId
      }
    } catch { /* invalid values are rejected below */ }
  }
  if (!seriesKey && typeof action.block_id === 'string' && action.block_id.startsWith('project_link:')) seriesKey = action.block_id.slice(13)
  if (isRecord(action.selected_option) && typeof action.selected_option.value === 'string') projectId = action.selected_option.value
  if (!seriesKey) return undefined
  const channel = isRecord(payload.channel) ? payload.channel : undefined
  const message = isRecord(payload.message) ? payload.message : undefined
  return {
    seriesKey,
    ...(projectId ? { projectId } : {}),
    userId: payload.user.id,
    ...(typeof payload.user.name === 'string' ? { userName: payload.user.name } : {}),
    ...(channel && typeof channel.id === 'string' ? { channelId: channel.id } : {}),
    ...(message && typeof message.ts === 'string' ? { messageTs: message.ts } : {})
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
