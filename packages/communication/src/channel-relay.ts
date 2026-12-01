import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CommunicationAdapter, CommunicationMessage, CommunicationReceipt } from '@nester/delivery'

export interface TeamsRelayRoute { tenantId: string; teamId: string; conversationId: string }
export interface EmailRelayRoute { from: string; to: string[]; replyTo?: string }
export interface ChannelRelayConfig<Route> {
  enabled?: boolean
  endpoint: string
  token: string
  signingSecret: string
  organizationId: string
  routes: Record<string, Route>
  timeoutMs?: number
  allowInsecureHttp?: boolean
  receiptDirectory?: string
}
export interface RelayInteraction {
  eventId: string
  actorId: string
  kind: 'approve' | 'reject' | 'clarification'
  deliveryId: string
  projectId: string
  channelId: string
  featureId: string
  scopeHash: string
  interactionId: string
  answer?: string
}
export class ChannelRelayError extends Error {
  constructor(public readonly code: string, message: string, public readonly outcomeUnknown = false) { super(message); this.name = 'ChannelRelayError' }
}

interface JournalRecord { message: CommunicationMessage; fingerprint: string; state: 'started' | 'retryable' | 'complete'; attempt: number; receipt?: CommunicationReceipt }

/** Experimental transport boundary for a registered Teams bot or authenticated mail relay. */
abstract class SignedChannelRelayAdapter<Route> implements CommunicationAdapter {
  private readonly endpoint: string
  private readonly directory: string
  private readonly active = new Map<string, Promise<CommunicationReceipt>>()
  protected abstract readonly provider: 'teams' | 'email'

  constructor(protected readonly config: ChannelRelayConfig<Route>, private readonly fetchClient: typeof fetch = globalThis.fetch) {
    const endpoint = new URL(config.endpoint)
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.protocol !== 'https:' && !(config.allowInsecureHttp && endpoint.protocol === 'http:') || config.token.length < 16 || config.signingSecret.length < 32 || !config.organizationId.trim()) throw new ChannelRelayError('invalid_configuration', 'Channel relay requires a trusted endpoint, organization and dedicated credentials')
    this.endpoint = endpoint.toString().replace(/\/+$/, '')
    this.directory = config.receiptDirectory ?? '.data/channel-relay-receipts'
  }

  protected abstract nativeMessage(message: CommunicationMessage, route: Route): Record<string, unknown>
  protected abstract verifyActorRoute(actor: Record<string, unknown>, route: Route): boolean

  async send(message: CommunicationMessage): Promise<CommunicationReceipt> {
    if (this.config.enabled !== true) throw new ChannelRelayError('integration_disabled', 'Experimental channel relay is disabled')
    this.validateMessage(message)
    const active = this.active.get(message.id)
    if (active) { await active; return this.deliver(message) }
    const task = this.deliver(message); this.active.set(message.id, task)
    try { return await task } finally { if (this.active.get(message.id) === task) this.active.delete(message.id) }
  }

  private async deliver(message: CommunicationMessage): Promise<CommunicationReceipt> {
    const route = this.config.routes[message.channelId]
    if (!route) throw new ChannelRelayError('unconfigured_route', 'Channel has no configured relay destination')
    const native = this.nativeMessage(message, route)
    const fingerprint = digest({ provider: this.provider, message, route })
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    let fresh = false, attempt = 1
    try { const file = await open(this.path(message.id), 'wx', 0o600); try { await file.writeFile(JSON.stringify({ message, fingerprint, state: 'started', attempt } satisfies JournalRecord)); await file.sync() } finally { await file.close() }; fresh = true }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!fresh) {
      const prior = await this.readJournal(message.id)
      if (prior.fingerprint !== fingerprint) throw new ChannelRelayError('correlation_conflict', 'Channel delivery ID was reused with different content or destination')
      if (prior.state === 'complete' && prior.receipt) return prior.receipt
      if (prior.state === 'retryable') {
        attempt = prior.attempt + 1
        try { const claim = await open(`${this.path(message.id)}.attempt-${attempt}`, 'wx', 0o600); await claim.close() }
        catch { throw new ChannelRelayError('outcome_unknown', 'Another channel delivery attempt owns this receipt', true) }
        await this.saveJournal(message.id, { message, fingerprint, state: 'started', attempt })
      } else {
        const lookup = await this.request('GET', `/deliveries/${encodeURIComponent(message.id)}`, undefined, false)
        if (lookup === null) throw new ChannelRelayError('outcome_unknown', 'Prior channel delivery has no receipt; duplicate send was refused', true)
        const receipt = this.receipt(lookup, message, fingerprint)
        await this.saveJournal(message.id, { message, fingerprint, state: 'complete', attempt: prior.attempt, receipt })
        return receipt
      }
    }
    try {
      const result = await this.request('POST', '/deliveries', { v: 1, provider: this.provider, organizationId: this.config.organizationId, fingerprint, delivery: message, destination: route, message: native }, true, message.id)
      const receipt = this.receipt(result, message, fingerprint)
      await this.saveJournal(message.id, { message, fingerprint, state: 'complete', attempt, receipt })
      return receipt
    } catch (error) {
      if (error instanceof ChannelRelayError && !error.outcomeUnknown) { await this.saveJournal(message.id, { message, fingerprint, state: 'retryable', attempt }); throw error }
      throw new ChannelRelayError('outcome_unknown', 'Channel delivery is uncertain; reconcile before retrying', true)
    }
  }

  /** The relay must attest an authenticated actor; raw Teams display names or email From fields are insufficient. */
  parseReply(input: { body: Buffer; signature?: string; timestamp?: string; authorization?: string; expectedMessage: CommunicationMessage; now?: number; path?: string }): RelayInteraction {
    if (this.config.enabled !== true) throw new ChannelRelayError('integration_disabled', 'Experimental channel relay is disabled')
    if (!secureEqual(input.authorization ?? '', `Bearer ${this.config.token}`) || !verifyRelaySignature({ body: input.body, signature: input.signature, timestamp: input.timestamp, method: 'POST', path: input.path ?? '/events', secret: this.config.signingSecret, now: input.now })) throw new ChannelRelayError('untrusted_reply', 'Channel relay signature or authentication is invalid')
    let value: unknown
    try { value = JSON.parse(input.body.toString('utf8')) } catch { throw new ChannelRelayError('invalid_reply', 'Channel relay reply is invalid JSON') }
    if (!record(value) || value.v !== 1 || value.provider !== this.provider || value.organizationId !== this.config.organizationId || !record(value.actor) || value.actor.authenticated !== true || typeof value.actor.id !== 'string' || !value.actor.id.trim()) throw new ChannelRelayError('untrusted_reply', 'Channel relay did not attest an authenticated actor')
    const expected = input.expectedMessage
    this.validateMessage(expected)
    const route = this.config.routes[expected.channelId]
    if (!route || !this.verifyActorRoute(value.actor, route)) throw new ChannelRelayError('untrusted_reply', 'Channel reply actor is outside the configured destination')
    for (const field of ['projectId', 'channelId', 'featureId', 'scopeHash'] as const) if (value[field] !== expected[field]) throw new ChannelRelayError('reply_scope_mismatch', 'Channel reply does not match its expected project and scope')
    if (value.deliveryId !== expected.id || value.interactionId !== (expected.interactionId ?? expected.id) || typeof value.eventId !== 'string' || !value.eventId.trim() || !['approve', 'reject', 'clarification'].includes(String(value.action))) throw new ChannelRelayError('reply_scope_mismatch', 'Channel reply does not match its expected interaction')
    const expiry = Date.parse(expected.expiresAt ?? '')
    if (!Number.isFinite(expiry) || expiry <= (input.now ?? Date.now())) throw new ChannelRelayError('interaction_expired', 'Channel interaction has expired')
    if (value.action === 'clarification' && (typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 10_000)) throw new ChannelRelayError('invalid_reply', 'Channel clarification answer is invalid')
    return { eventId: value.eventId, actorId: value.actor.id, kind: value.action as RelayInteraction['kind'], deliveryId: expected.id, projectId: expected.projectId, channelId: expected.channelId, featureId: expected.featureId, scopeHash: expected.scopeHash, interactionId: expected.interactionId ?? expected.id, ...(typeof value.answer === 'string' ? { answer: value.answer.trim() } : {}) }
  }

  private async request(method: 'POST' | 'GET', suffix: string, value: unknown, mutation: boolean, id?: string): Promise<unknown> {
    const url = new URL(`${this.endpoint}${suffix}`)
    const body = value === undefined ? '' : JSON.stringify(value)
    const timestamp = String(Math.floor(Date.now() / 1000))
    let response: Response
    try { response = await this.fetchClient(url, { method, redirect: 'error', signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000), headers: { authorization: `Bearer ${this.config.token}`, 'content-type': 'application/json', 'x-nester-timestamp': timestamp, 'x-nester-signature': signRelayRequest({ body: Buffer.from(body), timestamp, method, path: url.pathname, secret: this.config.signingSecret }), ...(id ? { 'idempotency-key': id } : {}) }, ...(method === 'POST' ? { body } : {}) }) }
    catch { throw new ChannelRelayError(mutation ? 'outcome_unknown' : 'relay_unavailable', 'Channel relay request failed or timed out', mutation) }
    if (response.status === 404 && method === 'GET') { await response.body?.cancel(); return null }
    if (!response.ok) { await response.body?.cancel(); throw new ChannelRelayError(response.status === 429 ? 'rate_limited' : 'relay_rejected', 'Channel relay rejected the request', mutation && (response.status >= 500 || response.status === 408)) }
    try { return await response.json() } catch { throw new ChannelRelayError('invalid_receipt', 'Channel relay returned no valid receipt', mutation) }
  }
  private receipt(value: unknown, message: CommunicationMessage, fingerprint: string): CommunicationReceipt {
    if (!record(value) || value.v !== 1 || value.id !== message.id || value.fingerprint !== fingerprint || value.channelId !== message.channelId || value.state !== 'delivered' || typeof value.externalMessageId !== 'string' || !value.externalMessageId) throw new ChannelRelayError('outcome_unknown', 'Channel relay receipt does not prove the requested delivery', true)
    return { id: message.id, channelId: message.channelId, externalMessageId: value.externalMessageId }
  }
  private validateMessage(message: CommunicationMessage): void {
    if (!message || ['id', 'projectId', 'channelId', 'text', 'featureId', 'scopeHash'].some((field) => typeof message[field as keyof CommunicationMessage] !== 'string' || !(message[field as keyof CommunicationMessage] as string).trim()) || message.text.length > 40_000 || ['id', 'projectId', 'channelId', 'featureId', 'scopeHash'].some((field) => !/^[^\r\n]{1,500}$/.test(message[field as keyof CommunicationMessage] as string))) throw new ChannelRelayError('invalid_message', 'Channel delivery message is invalid')
  }
  private path(id: string): string { return join(this.directory, `${this.provider}-${digest(id)}.json`) }
  private async readJournal(id: string): Promise<JournalRecord> {
    try { const value = JSON.parse(await readFile(this.path(id), 'utf8')) as JournalRecord; if (!value.message || !value.fingerprint || !Number.isSafeInteger(value.attempt) || !['started', 'retryable', 'complete'].includes(value.state)) throw new Error('invalid journal'); return value }
    catch { throw new ChannelRelayError('journal_unavailable', 'Channel delivery journal is unreadable; duplicate send was refused') }
  }
  private async saveJournal(id: string, value: JournalRecord): Promise<void> {
    const temporary = `${this.path(id)}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 }); await rename(temporary, this.path(id))
  }
}

export class TeamsRelayCommunicationAdapter extends SignedChannelRelayAdapter<TeamsRelayRoute> {
  protected readonly provider = 'teams' as const
  protected nativeMessage(message: CommunicationMessage, route: TeamsRelayRoute): Record<string, unknown> {
    if (![route.tenantId, route.teamId, route.conversationId].every((value) => typeof value === 'string' && value.trim())) throw new ChannelRelayError('invalid_route', 'Teams relay requires tenant, team and conversation IDs')
    return { type: 'message', text: message.text, conversation: { id: route.conversationId }, channelData: { tenant: { id: route.tenantId }, team: { id: route.teamId } }, attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: message.text, wrap: true }], actions: message.kind === 'approval' ? ['approve', 'reject'].map((action) => ({ type: 'Action.Submit', title: action === 'approve' ? 'Approve scope' : 'Reject', data: { action, deliveryId: message.id, interactionId: message.interactionId ?? message.id, projectId: message.projectId, featureId: message.featureId, scopeHash: message.scopeHash } })) : [] } }] }
  }
  protected verifyActorRoute(actor: Record<string, unknown>, route: TeamsRelayRoute): boolean { return actor.tenantId === route.tenantId }
}

export class EmailRelayCommunicationAdapter extends SignedChannelRelayAdapter<EmailRelayRoute> {
  protected readonly provider = 'email' as const
  protected nativeMessage(message: CommunicationMessage, route: EmailRelayRoute): Record<string, unknown> {
    const address = /^[^\s<>@\r\n]+@[^\s<>@\r\n]+\.[^\s<>@\r\n]+$/
    if (!address.test(route.from) || !Array.isArray(route.to) || !route.to.length || route.to.some((value) => !address.test(value)) || route.replyTo !== undefined && !address.test(route.replyTo)) throw new ChannelRelayError('invalid_route', 'Email relay destinations must be configured mailbox addresses')
    return { from: route.from, to: route.to, ...(route.replyTo ? { replyTo: route.replyTo } : {}), subject: `NesterAI ${message.kind}: ${message.featureId}`.replace(/[\r\n]/g, ' '), text: message.text, headers: { 'X-NesterAI-Delivery-ID': message.id, 'X-NesterAI-Interaction-ID': message.interactionId ?? message.id, 'X-NesterAI-Scope': message.scopeHash } }
  }
  protected verifyActorRoute(actor: Record<string, unknown>, route: EmailRelayRoute): boolean { return typeof actor.email === 'string' && route.to.some((email) => email.toLowerCase() === (actor.email as string).toLowerCase()) }
}

export function signRelayRequest(input: { body: Buffer; timestamp: string; method: string; path: string; secret: string }): string {
  return `v1=${createHmac('sha256', input.secret).update(`v1:${input.timestamp}:${input.method.toUpperCase()}:${input.path}:`).update(input.body).digest('hex')}`
}
export function verifyRelaySignature(input: { body: Buffer; timestamp?: string; signature?: string; method: string; path: string; secret: string; now?: number }): boolean {
  if (!input.timestamp || !/^\d+$/.test(input.timestamp) || !Number.isSafeInteger(Number(input.timestamp)) || !input.signature || input.body.byteLength > 1_000_000 || Math.abs((input.now ?? Date.now()) / 1000 - Number(input.timestamp)) > 300) return false
  return secureEqual(input.signature, signRelayRequest({ ...input, timestamp: input.timestamp }))
}
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
function secureEqual(left: string, right: string): boolean { const a = Buffer.from(left), b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b) }
