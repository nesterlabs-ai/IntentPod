import { createHash, createHmac } from 'node:crypto'
import { mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalJson, DeliveryError, type CommunicationAdapter, type CommunicationMessage, type CommunicationReceipt } from '@nester/delivery'
import { NativeJournal, nativeEqual, type NativeDecision } from './microsoft-client.js'

type Dependencies = { fetch?: typeof fetch; now?: () => number; authorize: (projectId: string, channelId: string, email: string) => Promise<boolean> }
export interface TelegramRoute { projectId: string; chatId: string; actors: Record<string, string> }
export interface WhatsAppRoute { projectId: string; recipient: string; memberEmail: string; optedIn: boolean; templateName: string; templateLanguage: string }
interface Issue { id: string; binding: string }
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
const ref = (id: string) => hash(id).slice(0, 20)
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
const emailValid = (value: unknown): value is string => typeof value === 'string' && value.length <= 254 && /^[^\s@:\u0000-\u001f]+@[^\s@:\u0000-\u001f]+\.[^\s@:\u0000-\u001f]+$/.test(value)
const recipientValid = (value: unknown): value is string => typeof value === 'string' && (/^[1-9][0-9]{6,14}$/.test(value) || /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9_-]{1,100}$/.test(value))

/** Explicit identity bindings are configuration, never names or addresses claimed in a message. */
export function validateMobileRoutes(provider: 'telegram' | 'whatsapp', routes: unknown): void {
  if (!object(routes) || Object.keys(routes).length > 100) throw new DeliveryError('invalid_mobile_routes', 'Configure a bounded object of delivery routes.', 400)
  for (const [id, route] of Object.entries(routes)) {
    if (!new RegExp(`^${provider}:[A-Za-z0-9_-]{1,80}$`).test(id) || !object(route) || !/^[A-Za-z0-9_-]{1,80}$/.test(route.projectId ?? '')) throw new DeliveryError('invalid_mobile_route', 'Every route needs its own safe channel and Pod project reference.', 400)
    if (provider === 'telegram') {
      if (!/^-?[1-9][0-9]{0,15}$/.test(route.chatId ?? '') || !object(route.actors) || !Object.keys(route.actors).length || Object.keys(route.actors).length > 100 || Object.entries(route.actors).some(([id, email]) => !/^[1-9][0-9]{0,15}$/.test(id) || !emailValid(email)) || Number(route.chatId) > 0 && (Object.keys(route.actors).length !== 1 || !route.actors[route.chatId])) throw new DeliveryError('invalid_telegram_route', 'Map the private recipient, or each approved group actor, to their member email using numeric Telegram user IDs.', 400)
    } else if (!recipientValid(route.recipient) || !emailValid(route.memberEmail) || route.optedIn !== true || !/^[a-z][a-z0-9_]{0,511}$/.test(route.templateName ?? '') || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(route.templateLanguage ?? '')) throw new DeliveryError('invalid_whatsapp_route', 'Choose an opted-in recipient, member email and approved body-only template with one text parameter.', 400)
    const allowed = provider === 'telegram' ? ['projectId', 'chatId', 'actors'] : ['projectId', 'recipient', 'memberEmail', 'optedIn', 'templateName', 'templateLanguage']
    if (Object.keys(route).some(key => !allowed.includes(key))) throw new DeliveryError('invalid_mobile_route', 'Unsupported delivery route setting.', 400)
  }
}

async function jsonResponse(response: Response): Promise<Record<string, any>> {
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0
  if (reader) try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 512_000) throw new Error(); chunks.push(part.value) } } finally { await reader.cancel().catch(() => {}) }
  try { const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!object(body)) throw new Error(); return body } catch { throw new DeliveryError('invalid_mobile_response', 'The messaging provider returned an invalid response.', 502) }
}
function command(text: unknown): { action: NativeDecision['action']; code?: string; answer?: string } | undefined {
  if (typeof text !== 'string' || text.length > 10_200) return
  const match = /^(approve|reject|answer)(?:\s+([a-f0-9]{20}))?(?:\s+([\s\S]+))?$/i.exec(text.trim())
  if (!match || match[1].toLowerCase() !== 'answer' && match[3]) return
  return { action: match[1].toLowerCase() === 'answer' ? 'clarification' : match[1].toLowerCase() as 'approve' | 'reject', ...(match[2] ? { code: match[2].toLowerCase() } : {}), ...(match[3] ? { answer: match[3].trim() } : {}) }
}
function notification(message: CommunicationMessage, limit: number): string {
  const instructions = message.kind === 'approval' ? '\nReply to this message with APPROVE or REJECT. Execution gates still apply in Pod.' : message.kind === 'clarification' ? '\nReply to this message with ANSWER followed by your answer.' : ''
  const suffix = `${instructions}\nReference: ${ref(message.id)}${message.taskUrl ? '\nTask: ' + message.taskUrl : ''}`
  if (suffix.length >= limit) throw new DeliveryError('invalid_message', 'The task link exceeds this channel’s message limit.', 400)
  return message.text.length + suffix.length <= limit ? message.text + suffix : message.text.slice(0, limit - suffix.length - 40) + '\n… Open the task for full details.' + suffix
}

abstract class MobileAdapter<Route extends { projectId: string }> implements CommunicationAdapter {
  protected journal: NativeJournal
  protected fetch: typeof fetch
  protected now: () => number
  private active = new Map<string, Promise<CommunicationReceipt>>()
  constructor(protected provider: 'telegram' | 'whatsapp', protected account: string, protected routes: Record<string, Route>, protected directory: string, protected deps: Dependencies) {
    validateMobileRoutes(provider, routes)
    if (typeof deps.authorize !== 'function') throw new DeliveryError('mobile_authorization_required', 'Messaging requires a current project-access check.', 500)
    this.fetch = deps.fetch ?? fetch; this.now = deps.now ?? Date.now; this.journal = new NativeJournal(directory, provider)
  }
  protected abstract recipients(route: Route): string[]
  protected abstract transmit(message: CommunicationMessage, route: Route): Promise<string>
  protected async checkDestination(_route: Route): Promise<void> {}
  protected async route(message: CommunicationMessage): Promise<Route> {
    const route = Object.hasOwn(this.routes, message.channelId) ? this.routes[message.channelId] : undefined
    if (!route || route.projectId !== message.projectId) throw new DeliveryError('channel_scope_mismatch', 'The messaging destination does not match this project.', 403)
    return route
  }
  private async binding(message: CommunicationMessage) { return hash({ account: this.account, route: await this.route(message), channel: message.channelId }) }
  private path(kind: string, key: string) { return join(this.directory, `${this.provider}-${kind}-${hash(key)}.json`) }
  private async index(kind: string, key: string, issue?: Issue): Promise<Issue | undefined> {
    const path = this.path(kind, key)
    if (issue) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      try { const file = await open(path, 'wx', 0o600); try { await file.writeFile(JSON.stringify(issue)); await file.sync() } finally { await file.close() }; return issue } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    let value: unknown
    try { value = JSON.parse(await readFile(path, 'utf8')) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !issue) return; throw new DeliveryError('journal_unavailable', 'Messaging correlation is unavailable; no duplicate send was attempted.', 503) }
    if (!object(value) || typeof value.id !== 'string' || !/^[a-f0-9]{64}$/.test(value.binding ?? '') || issue && canonicalJson(value) !== canonicalJson(issue)) throw new DeliveryError('correlation_conflict', 'A messaging identity was reused with changed content or destination.', 409)
    return value as Issue
  }
  protected async issued(message: CommunicationMessage) { await this.index('request', ref(message.id), { id: message.id, binding: await this.binding(message) }) }
  protected async record(code?: string, external?: string) {
    const issue = code ? await this.index('request', code) : external ? await this.index('remote', external) : undefined
    if (!issue) return
    const record = await this.journal.read(issue.id)
    if (!record || issue.binding !== await this.binding(record.message)) throw new DeliveryError('route_changed', 'The issued destination or identity mapping changed. Use a new delivery.', 409)
    return record
  }
  protected async remote(message: CommunicationMessage, external: string) { await this.index('remote', external, { id: message.id, binding: await this.binding(message) }) }
  protected async allowed(message: CommunicationMessage, email: string) { if (!await this.deps.authorize(message.projectId, message.channelId, email.toLowerCase())) throw new DeliveryError('project_access_denied', 'Current project access is required for this messaging action.', 403) }
  send(message: CommunicationMessage): Promise<CommunicationReceipt> {
    const old = this.active.get(message.id); if (old) return old.then(() => this.send(message))
    const task = this.journal.exclusive(message.id, async () => {
      const route = await this.route(message)
      for (const email of this.recipients(route)) await this.allowed(message, email)
      await this.issued(message)
      const record = await this.journal.begin(message)
      if (record.state === 'sent' && record.externalId) { await this.remote(message, record.externalId); return { id: message.id, channelId: message.channelId, externalMessageId: record.externalId } }
      if (record.state !== 'started') throw new DeliveryError('outcome_unknown', 'The provider may have accepted this message. A duplicate send was refused.', 503)
      if(message.taskUrl){let link:URL;try{link=new URL(message.taskUrl)}catch{throw new DeliveryError('invalid_message','Use a valid canonical task link.',400)}if(!['http:','https:'].includes(link.protocol)||link.username||link.password)throw new DeliveryError('invalid_message','Use a canonical HTTP or HTTPS task link without credentials.',400)}
      if(['approval','clarification'].includes(message.kind)&&(!message.interactionId||!message.expiresAt||!Number.isFinite(Date.parse(message.expiresAt))||Date.parse(message.expiresAt)<=this.now()))throw new DeliveryError('invalid_message','Use a current issued interaction and expiry for decisions.',400)
      await this.checkDestination(route)
      for (const email of this.recipients(route)) await this.allowed(message, email)
      if(canonicalJson(route)!==canonicalJson(await this.route(message)))throw new DeliveryError('route_changed','The recipient changed during delivery. Review the project destination.',409)
      record.state = 'ready'; await this.journal.save(record)
      let external: string
      try { external = await this.transmit(message, route) } catch (error) { if (error instanceof DeliveryError && error.code === 'mobile_send_rejected') { record.state = 'started'; await this.journal.save(record) }; throw error }
      record.state = 'sent'; record.externalId = external; await this.journal.save(record); await this.remote(message, external)
      return { id: message.id, channelId: message.channelId, externalMessageId: external }
    }).finally(() => this.active.delete(message.id))
    this.active.set(message.id, task); return task
  }
  protected async post(url: string, body: unknown, headers: Record<string, string> = {}) {
    let response: Response
    try { response = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.timeout(15_000), body: JSON.stringify(body) }) } catch { throw new DeliveryError('outcome_unknown', 'Messaging delivery timed out or lost its response. Reconcile before retrying.', 503) }
    if (!response.ok) { await response.body?.cancel(); throw new DeliveryError(response.status >= 400 && response.status < 500 && response.status !== 408 ? 'mobile_send_rejected' : 'outcome_unknown', 'The provider did not confirm messaging delivery.', 503) }
    return jsonResponse(response)
  }
  protected async decision(record: Awaited<ReturnType<NativeJournal['read']>>, actor: string, eventId: string, action: ReturnType<typeof command>, external: string): Promise<NativeDecision | undefined> {
    if (!record || !action) return
    if (record.state !== 'sent' || record.externalId !== external) throw new DeliveryError('unissued_interaction', 'Reply to a message issued by this Pod.', 403)
    const message = record.message
    if (!message.expiresAt || !Number.isFinite(Date.parse(message.expiresAt)) || Date.parse(message.expiresAt) <= this.now()) throw new DeliveryError('interaction_expired', 'This decision request has expired.', 409)
    if (action.action === 'clarification' ? message.kind !== 'clarification' || !action.answer || action.answer.length > 10_000 : message.kind !== 'approval') throw new DeliveryError('invalid_decision', 'The reply does not match its issued request.', 400)
    await this.allowed(message, actor)
    return { eventId, actorId: `member:${actor.toLowerCase()}`, action: action.action, message, ...(action.answer ? { answer: action.answer } : {}) }
  }
}

export class TelegramCommunicationAdapter extends MobileAdapter<TelegramRoute> {
  constructor(private config: { botToken: string; webhookSecret: string; routes: Record<string, TelegramRoute>; journalDirectory: string; resolveRoute?: (message: CommunicationMessage) => Promise<TelegramRoute | undefined> }, deps: Dependencies) {
    super('telegram', config.botToken.split(':')[0], config.routes, config.journalDirectory, deps)
    if (!/^[0-9]+:[A-Za-z0-9_-]{20,200}$/.test(config.botToken) || !/^[A-Za-z0-9_-]{32,256}$/.test(config.webhookSecret)) throw new DeliveryError('invalid_telegram_credentials', 'Configure the bot token and a private webhook secret of at least 32 characters.', 400)
  }
  protected async route(message: CommunicationMessage): Promise<TelegramRoute> {
    const dynamic=await this.config.resolveRoute?.(message)
    if(!dynamic)return super.route(message)
    validateMobileRoutes('telegram',{[message.channelId]:dynamic})
    if(dynamic.projectId!==message.projectId)throw new DeliveryError('channel_scope_mismatch','This chat belongs to another project.',403)
    return dynamic
  }
  protected recipients(route: TelegramRoute) { return [...new Set(Object.values(route.actors))] }
  protected async checkDestination(route: TelegramRoute) {
    if (Number(route.chatId) > 0) return
    const call = async (method: string, parameters: Record<string, string>) => {
      let response: Response
      try { response = await this.fetch(`https://api.telegram.org/bot${this.config.botToken}/${method}?${new URLSearchParams(parameters)}`, { redirect: 'error', signal: AbortSignal.timeout(15_000) }) } catch { throw new DeliveryError('telegram_audience_unavailable', 'Telegram group membership could not be checked.', 503) }
      if (!response.ok) { await response.body?.cancel(); throw new DeliveryError('telegram_audience_unavailable', 'Make the bot a group administrator to verify its audience.', 503) }
      const result = await jsonResponse(response)
      if (result.ok !== true) throw new DeliveryError('telegram_audience_unavailable', 'Telegram group membership could not be verified.', 503)
      return result.result
    }
    const count = await call('getChatMemberCount', { chat_id: route.chatId })
    if (count !== Object.keys(route.actors).length + 1) throw new DeliveryError('telegram_audience_changed', 'The group audience changed. Map only current project members before sending private updates.', 403)
    for (const id of Object.keys(route.actors)) {
      const member = await call('getChatMember', { chat_id: route.chatId, user_id: id })
      if (String(member?.user?.id) !== id || member.user.is_bot !== false || !(['creator','administrator','member'].includes(member.status) || member.status === 'restricted' && member.is_member === true)) throw new DeliveryError('telegram_audience_changed', 'The mapped Telegram user is no longer in the configured group.', 403)
    }
  }
  async acknowledge(callbackId: string) {
    if (typeof callbackId !== 'string' || callbackId.length > 200) return
    await this.post(`https://api.telegram.org/bot${this.config.botToken}/answerCallbackQuery`, { callback_query_id: callbackId, text: 'Recorded for current project and approval checks.' })
  }
  protected async transmit(message: CommunicationMessage, route: TelegramRoute) {
    const result = await this.post(`https://api.telegram.org/bot${this.config.botToken}/sendMessage`, { chat_id: route.chatId, text: notification(message, 4000), link_preview_options: { is_disabled: true }, ...(message.kind === 'approval' ? { reply_markup: { inline_keyboard: [[{ text: 'Approve scope', callback_data: `approve:${ref(message.id)}` }, { text: 'Reject', callback_data: `reject:${ref(message.id)}` }]] } } : {}) })
    if (result.ok === false) throw new DeliveryError('mobile_send_rejected', 'Telegram rejected this message.', 503)
    if (result.ok !== true || !Number.isSafeInteger(result.result?.message_id) || String(result.result?.chat?.id) !== route.chatId) throw new DeliveryError('outcome_unknown', 'Telegram returned no matching message receipt.', 503)
    return `${route.chatId}:${result.result.message_id}`
  }
  async receive(secret: string, update: Record<string, any>): Promise<NativeDecision | undefined> {
    if (!nativeEqual(secret, this.config.webhookSecret)) throw new DeliveryError('untrusted_telegram_webhook', 'Telegram webhook authentication failed.', 403)
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new DeliveryError('invalid_telegram_update', 'Telegram update identity is required.', 400)
    const callback = update.callback_query, incoming = callback?.message ?? update.message
    if (!object(incoming) || !object(incoming.chat)) return
    const from = callback?.from ?? incoming.from
    if (!object(from) || from.is_bot !== false || !Number.isSafeInteger(from.id) || incoming.sender_chat || incoming.forward_origin || callback?.inline_message_id) return
    const callbackAction = typeof callback?.data === 'string' ? /^(approve|reject):([a-f0-9]{20})$/.exec(callback.data) : null
    const parsed = callbackAction ? { action: callbackAction[1] as 'approve' | 'reject', code: callbackAction[2] } : command(incoming.text)
    if (!parsed) return
    const external = `${incoming.chat.id}:${callback ? incoming.message_id : incoming.reply_to_message?.message_id}`
    const record = await this.record(parsed.code, external); if (!record) return
    const route = await this.route(record.message), actor = route.actors[String(from.id)]
    if (String(incoming.chat.id) !== route.chatId || !actor) throw new DeliveryError('telegram_actor_unmapped', 'This Telegram user or chat is not mapped to this project.', 403)
    const decision = await this.decision(record, actor, `telegram:${this.account}:${update.update_id}`, parsed, parsed.code && !callback && !incoming.reply_to_message ? record.externalId ?? '' : external)
    return decision
  }
}

export class WhatsAppCommunicationAdapter extends MobileAdapter<WhatsAppRoute> {
  constructor(private config: { accessToken: string; appSecret: string; verifyToken: string; businessAccountId: string; phoneNumberId: string; apiVersion: string; routes: Record<string, WhatsAppRoute>; journalDirectory: string }, deps: Dependencies) {
    super('whatsapp', `${config.businessAccountId}:${config.phoneNumberId}`, config.routes, config.journalDirectory, deps)
    if (!config.accessToken || config.appSecret.length < 32 || config.verifyToken.length < 32 || !/^\d{1,30}$/.test(config.businessAccountId) || !/^\d{1,30}$/.test(config.phoneNumberId) || !/^v\d{2}\.0$/.test(config.apiVersion)) throw new DeliveryError('invalid_whatsapp_credentials', 'Configure WhatsApp Business credentials, webhook secrets and a supported Graph API version.', 400)
  }
  protected recipients(route: WhatsAppRoute) { return [route.memberEmail] }
  verifyChallenge(mode: string | null, token: string | null, challenge: string | null) {
    if (mode !== 'subscribe' || !token || !nativeEqual(token, this.config.verifyToken) || !challenge || !/^\d{1,200}$/.test(challenge)) throw new DeliveryError('untrusted_whatsapp_challenge', 'WhatsApp webhook verification failed.', 403)
    return challenge
  }
  protected async transmit(message: CommunicationMessage, route: WhatsAppRoute) {
    const result = await this.post(`https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', ...(/^\d+$/.test(route.recipient) ? { to: route.recipient } : { recipient: route.recipient }), type: 'template', template: { name: route.templateName, language: { code: route.templateLanguage }, components: [{ type: 'body', parameters: [{ type: 'text', text: notification(message, 900).replace(/\s+/g, ' ').trim() }] }] }, biz_opaque_callback_data: ref(message.id) }, { authorization: `Bearer ${this.config.accessToken}` })
    if (typeof result.messages?.[0]?.id !== 'string' || !result.messages[0].id || result.messages[0].id.length > 500 || !result.contacts?.some((row: Record<string, unknown>) => row.input === route.recipient)) throw new DeliveryError('outcome_unknown', 'WhatsApp returned no matching recipient and message receipt.', 503)
    return result.messages[0].id
  }
  async receive(signature: string, raw: Buffer): Promise<NativeDecision[]> {
    const expected = 'sha256=' + createHmac('sha256', this.config.appSecret).update(raw).digest('hex')
    if (raw.length > 512_000 || !nativeEqual(signature, expected)) throw new DeliveryError('untrusted_whatsapp_webhook', 'WhatsApp webhook signature verification failed.', 403)
    let body: unknown; try { body = JSON.parse(raw.toString('utf8')) } catch { throw new DeliveryError('invalid_whatsapp_webhook', 'WhatsApp webhook JSON is invalid.', 400) }
    if (!object(body) || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry) || body.entry.length > 100) throw new DeliveryError('invalid_whatsapp_webhook', 'Expected a bounded WhatsApp Business webhook batch.', 400)
    const decisions: NativeDecision[] = []
    for (const entry of body.entry) {
      if (entry.id !== this.config.businessAccountId || !Array.isArray(entry.changes) || entry.changes.length > 100) throw new DeliveryError('whatsapp_account_mismatch', 'The webhook belongs to a different business account.', 403)
      for (const change of entry.changes) {
        if (change.field !== 'messages') continue
        const value = change.value
        if (!object(value) || value.metadata?.phone_number_id !== this.config.phoneNumberId) throw new DeliveryError('whatsapp_account_mismatch', 'The webhook belongs to a different business phone.', 403)
        if ((value.messages !== undefined && (!Array.isArray(value.messages) || value.messages.length > 100)) || (value.statuses !== undefined && (!Array.isArray(value.statuses) || value.statuses.length > 100))) throw new DeliveryError('invalid_whatsapp_webhook', 'Messages and statuses must be bounded batches.', 400)
        for (const incoming of value.messages ?? []) {
          if (!object(incoming) || typeof incoming.id !== 'string' || incoming.id.length > 500) throw new DeliveryError('invalid_whatsapp_message', 'WhatsApp message identity is required.', 400)
          if (incoming.group_id || incoming.context?.forwarded || incoming.context?.frequently_forwarded) continue
          const parsed = command(incoming.type === 'text' ? incoming.text?.body : undefined); if (!parsed) continue
          const record = await this.record(parsed.code, incoming.context?.id); if (!record) continue
          const route = await this.route(record.message)
          const identities = [incoming.from, incoming.from_user_id, incoming.from_parent_user_id]
          if (!identities.includes(route.recipient)) throw new DeliveryError('whatsapp_actor_unmapped', 'This WhatsApp sender is not mapped to the delivery recipient.', 403)
          const decision = await this.decision(record, route.memberEmail, `whatsapp:${this.account}:${incoming.id}`, parsed, parsed.code && !incoming.context?.id ? record.externalId ?? '' : incoming.context.id)
          if (decision) decisions.push(decision)
        }
        // Signed provider status can reconcile a POST whose response was lost.
        for (const status of value.statuses ?? []) {
          if (!object(status) || status.group_id) continue
          if (!/^[a-f0-9]{20}$/.test(status.biz_opaque_callback_data ?? '') || typeof status.id !== 'string' || status.id.length > 500 || !['sent','delivered','read'].includes(status.status)) continue
          const record = await this.record(status.biz_opaque_callback_data); if (!record) continue
          const route = await this.route(record.message)
          if (![status.recipient_id, status.recipient_user_id, status.recipient_parent_user_id].includes(route.recipient)) throw new DeliveryError('whatsapp_recipient_mismatch', 'Delivery status belongs to a different recipient.', 403)
          await this.journal.exclusive(record.message.id, async () => {
            const current = await this.journal.read(record.message.id)
            if (!current || current.externalId && current.externalId !== status.id) throw new DeliveryError('correlation_conflict', 'WhatsApp delivery status changed message identity.', 409)
            current.state = 'sent'; current.externalId = status.id; await this.journal.save(current); await this.remote(current.message, status.id)
          })
        }
      }
    }
    return decisions
  }
}
