import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type CommunicationAdapter, type CommunicationMessage, type CommunicationReceipt } from '@nester/delivery'
export { MemberPortalCommunicationAdapter } from './member-portal.js'
export { GraphEmailCommunicationAdapter, type GraphMailRoute, type GraphNotification } from './email-native.js'
export { TeamsBotCommunicationAdapter, type TeamsNativeRoute } from './teams-native.js'
export { MicrosoftApplicationClient, type MicrosoftApplication, type NativeDecision } from './microsoft-client.js'
export { TelegramCommunicationAdapter, WhatsAppCommunicationAdapter, validateMobileRoutes, type TelegramRoute, type WhatsAppRoute } from './mobile-native.js'

export class CommunicationError extends Error {
  constructor(public readonly code: string, message: string, public readonly outcomeUnknown = false) { super(message); this.name = 'CommunicationError' }
}
export interface SlackCommunicationConfig {
  botToken: string
  teamId: string
  baseUrl?: string
  timeoutMs?: number
  allowInsecureHttp?: boolean
  receiptDirectory?: string
  maxHistoryPages?: number
}
export interface DeliveryInteractionMetadata {
  v: 1
  id: string
  projectId: string
  featureId: string
  scopeHash: string
  interactionId: string
  expiresAt: string
  channelId: string
}
export type SlackDeliveryInteraction =
  | { kind: 'approve' | 'reject'; actorId: string; teamId: string; channelId: string; messageTs: string; metadata: DeliveryInteractionMetadata }
  | { kind: 'open_clarification'; actorId: string; teamId: string; channelId: string; messageTs: string; triggerId: string; metadata: DeliveryInteractionMetadata }
  | { kind: 'clarification'; actorId: string; teamId: string; channelId: string; metadata: DeliveryInteractionMetadata; answer: string }

interface ReceiptRecord { fingerprint: string; message: CommunicationMessage; phase: 'started' | 'retryable' | 'complete'; attempt: number; receipt?: CommunicationReceipt }
const ACTION_PREFIX = 'nesterai_delivery_'

export class SlackCommunicationAdapter implements CommunicationAdapter {
  private readonly baseUrl: string
  private readonly directory: string
  private readonly active = new Map<string, Promise<CommunicationReceipt>>()
  constructor(private readonly config: SlackCommunicationConfig, private readonly fetchClient: typeof fetch = globalThis.fetch) {
    const url = new URL(config.baseUrl ?? 'https://slack.com/api')
    if (url.username || url.password || url.hash || url.search || (url.protocol !== 'https:' && !(url.protocol === 'http:' && config.allowInsecureHttp))) throw new CommunicationError('invalid_configuration', 'Slack API requires a trusted HTTPS endpoint or explicit internal HTTP configuration')
    if (!config.botToken.trim() || !config.teamId.trim()) throw new CommunicationError('invalid_configuration', 'Slack token and team ID are required')
    this.baseUrl = url.toString().replace(/\/+$/, '')
    this.directory = config.receiptDirectory ?? '.data/slack-delivery-receipts'
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): SlackCommunicationAdapter {
    if (!env.SLACK_BOT_TOKEN || !env.SLACK_TEAM_ID) throw new CommunicationError('invalid_configuration', 'SLACK_BOT_TOKEN and SLACK_TEAM_ID are required')
    return new SlackCommunicationAdapter({ botToken: env.SLACK_BOT_TOKEN, teamId: env.SLACK_TEAM_ID, baseUrl: env.SLACK_BASE_URL, receiptDirectory: env.SLACK_COORDINATOR_RECEIPTS_DIRECTORY, allowInsecureHttp: env.SLACK_ALLOW_HTTP === 'true' })
  }

  async send(message: CommunicationMessage): Promise<CommunicationReceipt> {
    validateMessage(message)
    const running = this.active.get(message.id)
    if (running) { await running; return this.deliver(message) }
    const task = this.deliver(message); this.active.set(message.id, task)
    try { return await task } finally { if (this.active.get(message.id) === task) this.active.delete(message.id) }
  }

  private async deliver(message: CommunicationMessage): Promise<CommunicationReceipt> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const fingerprint = digest(message)
    let fresh = false
    let attempt = 1
    try {
      const file = await open(this.path(message.id), 'wx', 0o600)
      try { await file.writeFile(JSON.stringify({ fingerprint, message, phase: 'started', attempt } satisfies ReceiptRecord)); await file.sync() } finally { await file.close() }
      fresh = true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!fresh) {
      const previous = await this.readReceipt(message.id)
      if (previous.fingerprint !== fingerprint) throw new CommunicationError('correlation_conflict', 'A communication ID was reused for different content')
      if (previous.phase === 'complete' && previous.receipt) return previous.receipt
      if (previous.phase === 'retryable') {
        attempt = previous.attempt + 1
        try { const claim = await open(`${this.path(message.id)}.attempt-${attempt}`, 'wx', 0o600); await claim.close() }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new CommunicationError('delivery_outcome_unknown', 'Another Slack delivery attempt owns this receipt; reconcile before retrying', true); throw error }
        await this.saveRecord(message, { fingerprint, message, phase: 'started', attempt })
      } else {
        const reconciled = await this.findDelivered(message)
        if (reconciled) { await this.saveReceipt(message, reconciled, previous.attempt); return reconciled }
        throw new CommunicationError('delivery_outcome_unknown', 'A prior Slack delivery is unresolved; a duplicate message was refused', true)
      }
    }
    try {
      const result = await this.call('chat.postMessage', {
        channel: message.channelId, text: message.text, blocks: renderDeliveryBlocks(message),
        client_msg_id: stableMessageId(message.id), unfurl_links: false, unfurl_media: false,
        metadata: { event_type: 'nesterai_delivery', event_payload: { id: message.id, featureId: message.featureId, projectId: message.projectId, scopeHash: message.scopeHash } }
      }, true)
      if (typeof result.channel !== 'string' || result.channel !== message.channelId || typeof result.ts !== 'string' || !result.ts) throw new CommunicationError('delivery_outcome_unknown', 'Slack did not return a verifiable delivery receipt', true)
      const receipt: CommunicationReceipt = { id: message.id, channelId: message.channelId, externalMessageId: result.ts }
      await this.saveReceipt(message, receipt, attempt)
      return receipt
    } catch (error) {
      if (error instanceof CommunicationError && !error.outcomeUnknown) {
        await this.saveRecord(message, { fingerprint, message, phase: 'retryable', attempt })
        throw error
      }
      throw new CommunicationError('delivery_outcome_unknown', 'Slack delivery is uncertain; reconcile before retrying', true)
    }
  }

  async openClarification(input: Extract<SlackDeliveryInteraction, { kind: 'open_clarification' }>): Promise<void> {
    validateMetadata(input.metadata)
    if (input.teamId !== this.config.teamId || input.channelId !== input.metadata.channelId) throw new CommunicationError('interaction_scope_mismatch', 'Slack clarification is outside its project channel')
    await this.call('views.open', {
      trigger_id: input.triggerId,
      view: {
        type: 'modal', callback_id: 'nesterai_delivery_clarification', private_metadata: JSON.stringify(input.metadata),
        title: { type: 'plain_text', text: 'Answer Sarah' }, submit: { type: 'plain_text', text: 'Send answer' }, close: { type: 'plain_text', text: 'Cancel' },
        blocks: [{ type: 'input', block_id: 'nesterai_delivery_answer', label: { type: 'plain_text', text: 'Clarification answer' }, element: { type: 'plain_text_input', action_id: 'answer', multiline: true, max_length: 10_000 } }]
      }
    }, false)
  }

  private async findDelivered(message: CommunicationMessage): Promise<CommunicationReceipt | null> {
    let cursor: string | undefined
    const maximum = this.config.maxHistoryPages ?? 10
    for (let page = 0; page < maximum; page++) {
      const result = await this.call('conversations.history', { channel: message.channelId, limit: 100, include_all_metadata: true, ...(cursor ? { cursor } : {}) }, false)
      if (!Array.isArray(result.messages)) throw new CommunicationError('invalid_response', 'Slack history did not return messages')
      for (const item of result.messages) {
        if (!isRecord(item)) continue
        const metadata = isRecord(item.metadata) && isRecord(item.metadata.event_payload) ? item.metadata.event_payload : undefined
        if ((item.client_msg_id === stableMessageId(message.id) || metadata?.id === message.id) && typeof item.ts === 'string') return { id: message.id, channelId: message.channelId, externalMessageId: item.ts }
      }
      const next = isRecord(result.response_metadata) && typeof result.response_metadata.next_cursor === 'string' ? result.response_metadata.next_cursor : undefined
      if (!next) return null
      cursor = next
    }
    throw new CommunicationError('delivery_outcome_unknown', 'Slack delivery reconciliation exceeded its history bound', true)
  }

  private async call(method: string, body: Record<string, unknown>, mutation: boolean): Promise<Record<string, unknown>> {
    let response: Response
    try { response = await this.fetchClient(`${this.baseUrl}/${method}`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${this.config.botToken}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000), body: JSON.stringify(body) }) }
    catch { throw new CommunicationError(mutation ? 'delivery_outcome_unknown' : 'transport_error', 'Slack request failed or timed out', mutation) }
    if (!response.ok) { await response.body?.cancel(); throw new CommunicationError(response.status === 429 ? 'rate_limited' : response.status === 401 || response.status === 403 ? 'authentication_failed' : 'http_error', 'Slack API rejected the request', mutation && response.status >= 500) }
    let result: unknown
    try { result = await response.json() } catch { throw new CommunicationError('invalid_response', 'Slack returned an invalid JSON response', mutation) }
    if (!isRecord(result) || result.ok !== true) {
      const error = isRecord(result) && typeof result.error === 'string' ? result.error : 'invalid_response'
      throw new CommunicationError(error, 'Slack API did not accept the operation')
    }
    return result
  }

  private path(id: string): string { return join(this.directory, `${digest(id)}.json`) }
  private async readReceipt(id: string): Promise<ReceiptRecord> {
    try { const value = JSON.parse(await readFile(this.path(id), 'utf8')) as ReceiptRecord; if (!value.fingerprint || !value.message || !Number.isSafeInteger(value.attempt) || value.attempt < 1 || !['started', 'retryable', 'complete'].includes(value.phase)) throw new Error('invalid record'); return value }
    catch { throw new CommunicationError('receipt_unavailable', 'Slack delivery record is unreadable; refusing a duplicate delivery') }
  }
  private async saveReceipt(message: CommunicationMessage, receipt: CommunicationReceipt, attempt: number): Promise<void> {
    await this.saveRecord(message, { fingerprint: digest(message), message, phase: 'complete', receipt, attempt })
  }
  private async saveRecord(message: CommunicationMessage, record: ReceiptRecord): Promise<void> {
    const temporary = `${this.path(message.id)}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await rename(temporary, this.path(message.id))
  }
}

export function renderDeliveryBlocks(message: CommunicationMessage): Array<Record<string, unknown>> {
  validateMessage(message)
  const blocks: Array<Record<string, unknown>> = [{ type: 'section', text: { type: 'mrkdwn', text: escapeSlack(message.text).slice(0, 2900) } }]
  if (message.taskUrl) {
    const url = new URL(message.taskUrl)
    if (!['https:', 'http:'].includes(url.protocol)) throw new CommunicationError('invalid_message', 'Task link must be HTTP or HTTPS')
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${url.toString().replace(/[<>|]/g, encodeURIComponent)}|Open canonical task>` }] })
  }
  if (message.kind === 'approval' || message.kind === 'clarification') {
    const metadata = messageMetadata(message)
    const button = (action: string, text: string, style?: string) => ({ type: 'button', action_id: `${ACTION_PREFIX}${action}`, text: { type: 'plain_text', text }, value: JSON.stringify(metadata), ...(style ? { style } : {}) })
    blocks.push({ type: 'actions', elements: message.kind === 'approval' ? [button('approve', 'Approve scope', 'primary'), button('reject', 'Reject', 'danger')] : [button('clarify', 'Answer clarification')] })
  }
  return blocks
}

/** Call only after the connector verifies Slack's signature over the exact raw bytes. */
export function parseSlackDeliveryInteraction(payload: unknown, options: { teamId: string; now?: number }): SlackDeliveryInteraction | null {
  if (!isRecord(payload)) return null
  const teamId = isRecord(payload.team) && typeof payload.team.id === 'string' ? payload.team.id : undefined
  const actorId = isRecord(payload.user) && typeof payload.user.id === 'string' ? payload.user.id : undefined
  if (teamId !== options.teamId || !actorId || isRecord(payload.user) && payload.user.is_bot === true) throw new CommunicationError('untrusted_interaction', 'Slack interaction identity is invalid')
  if (payload.type === 'block_actions') {
    if (!Array.isArray(payload.actions) || payload.actions.length !== 1 || !isRecord(payload.actions[0])) return null
    const action = payload.actions[0]
    if (typeof action.action_id !== 'string' || !action.action_id.startsWith(ACTION_PREFIX)) return null
    const metadata = parseMetadata(action.value, options.now)
    const channelId = isRecord(payload.channel) && typeof payload.channel.id === 'string' ? payload.channel.id : undefined
    const messageTs = isRecord(payload.message) && typeof payload.message.ts === 'string' ? payload.message.ts : undefined
    if (channelId !== metadata.channelId || !messageTs) throw new CommunicationError('interaction_scope_mismatch', 'Slack interaction does not match its delivery channel')
    if (action.action_id === `${ACTION_PREFIX}approve` || action.action_id === `${ACTION_PREFIX}reject`) return { kind: action.action_id === `${ACTION_PREFIX}approve` ? 'approve' : 'reject', actorId, teamId, channelId, messageTs, metadata }
    if (action.action_id === `${ACTION_PREFIX}clarify` && typeof payload.trigger_id === 'string') return { kind: 'open_clarification', actorId, teamId, channelId, messageTs, triggerId: payload.trigger_id, metadata }
    throw new CommunicationError('invalid_interaction', 'Unsupported NesterAI delivery action')
  }
  if (payload.type === 'view_submission' && isRecord(payload.view) && payload.view.callback_id === 'nesterai_delivery_clarification') {
    const metadata = parseMetadata(payload.view.private_metadata, options.now)
    const state = isRecord(payload.view.state) && isRecord(payload.view.state.values) ? payload.view.state.values : undefined
    const block = state && isRecord(state.nesterai_delivery_answer) ? state.nesterai_delivery_answer : undefined
    const input = block && isRecord(block.answer) ? block.answer : undefined
    if (!input || typeof input.value !== 'string' || !input.value.trim() || input.value.length > 10_000) throw new CommunicationError('invalid_interaction', 'Clarification answer must contain 1–10000 characters')
    return { kind: 'clarification', actorId, teamId, channelId: metadata.channelId, metadata, answer: input.value.trim() }
  }
  return null
}

export function verifySlackDeliveryRequest(input: { body: Buffer; signature?: string; timestamp?: string; signingSecret: string; now?: number }): boolean {
  if (!input.signature || !input.timestamp || !/^\d+$/.test(input.timestamp) || !Number.isSafeInteger(Number(input.timestamp))) return false
  if (Math.abs((input.now ?? Date.now()) / 1000 - Number(input.timestamp)) > 300) return false
  const expected = `v0=${createHmac('sha256', input.signingSecret).update(`v0:${input.timestamp}:`).update(input.body).digest('hex')}`
  const actual = Buffer.from(input.signature), wanted = Buffer.from(expected)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

function messageMetadata(message: CommunicationMessage): DeliveryInteractionMetadata {
  const metadata = { v: 1, id: message.id, projectId: message.projectId, featureId: message.featureId, scopeHash: message.scopeHash, interactionId: message.interactionId ?? message.id, expiresAt: message.expiresAt ?? '', channelId: message.channelId } as const
  validateMetadata(metadata)
  if (JSON.stringify(metadata).length > 1900) throw new CommunicationError('invalid_message', 'Delivery action metadata exceeds the Slack value limit')
  return metadata
}
function parseMetadata(value: unknown, now?: number): DeliveryInteractionMetadata {
  if (typeof value !== 'string' || value.length > 3000) throw new CommunicationError('invalid_interaction', 'Slack action has no bounded delivery metadata')
  let metadata: unknown
  try { metadata = JSON.parse(value) } catch { throw new CommunicationError('invalid_interaction', 'Slack action metadata is invalid') }
  validateMetadata(metadata, now)
  return metadata
}
function validateMetadata(value: unknown, now = Date.now()): asserts value is DeliveryInteractionMetadata {
  if (!isRecord(value) || value.v !== 1 || ['id', 'projectId', 'featureId', 'scopeHash', 'interactionId', 'expiresAt', 'channelId'].some((key) => typeof value[key] !== 'string' || !(value[key] as string).trim())) throw new CommunicationError('invalid_interaction', 'Delivery metadata is incomplete')
  const expiry = Date.parse(value.expiresAt as string)
  if (!Number.isFinite(expiry) || expiry <= now) throw new CommunicationError('interaction_expired', 'Delivery interaction has expired')
}
function validateMessage(message: CommunicationMessage): void {
  if (!message || ['id', 'projectId', 'channelId', 'text', 'featureId', 'scopeHash'].some((key) => typeof message[key as keyof CommunicationMessage] !== 'string' || !(message[key as keyof CommunicationMessage] as string).trim()) || message.text.length > 40_000) throw new CommunicationError('invalid_message', 'Delivery message is invalid')
  if (message.kind === 'approval' || message.kind === 'clarification') messageMetadata(message)
}
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
function stableMessageId(value: string): string { const bytes = createHash('sha256').update(value).digest().subarray(0, 16); bytes[6] = (bytes[6]! & 15) | 80; bytes[8] = (bytes[8]! & 63) | 128; const h = bytes.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function escapeSlack(value: string): string { return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }

export * from './channel-relay.js'
