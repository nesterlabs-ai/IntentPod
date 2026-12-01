import { createHash } from 'node:crypto'
import { canonicalJson, DeliveryError } from '@nester/delivery'
import type { WorkflowStore, WorkflowTransaction } from '@nester/workflow-store'
import type { PersonalChatMessage } from './telegram-chat.js'
import type { ProjectChatGuard, TelegramAnswer, TelegramButton } from './telegram-conversation-types.js'
import type { TelegramProjectConversation } from './telegram-projects.js'

/** A chat action shown in the portal. Actions are issued tickets; they never carry authority themselves. */
export interface PortalChatButton { text: string; action?: string; url?: string }
/** `notice` entries are updates the assistant sent on its own, such as Sarah's questions; they have no member message. */
export interface PortalChatEntry { id: string; at: string; text: string; answer: string; buttons: PortalChatButton[][]; hidden?: boolean; timedOut?: boolean; notice?: boolean }
interface Row { id: string; chatId: string; at: string; text: string; action?: string; answer: string; buttons?: TelegramButton[][]; guards?: ProjectChatGuard[]; timedOut?: boolean; failed?: boolean; notice?: boolean }

const MINUTE = 60_000, DAY = 86_400_000, RETENTION = 30 * DAY, KEEP = 200
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
export const portalChatId = (memberId: string) => 'web:' + createHash('sha256').update('portal-chat:' + memberId).digest('hex').slice(0, 32)
export const isPortalChatId = (chatId: string) => /^web:[a-f0-9]{32}$/.test(chatId)

/**
 * The member portal's conversation with the assistant. It drives the same project
 * conversation as Telegram, so drafts, project selection, approvals and status
 * behave identically and every action is re-authorized when it runs.
 */
export class PortalProjectChat {
  private queues = new Map<string, Promise<unknown>>()
  constructor(private store: WorkflowStore, private conversation: TelegramProjectConversation, private now: () => number = Date.now) {}
  private prefix(chatId: string) { return `portal-chat:${chatId}:` }
  private async rows(chatId: string): Promise<Row[]> {
    const state = await this.store.read(), prefix = this.prefix(chatId), cutoff = this.now() - RETENTION
    return Object.entries(state.inbox).filter(([key]) => key.startsWith(prefix)).map(([, row]) => row.result as Row)
      .filter(row => Date.parse(row.at) > cutoff).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  }
  private async visible(row: Row) { return !row.guards?.length || await this.conversation.authorize(row.guards) }
  private view(row: Row, visible: boolean): PortalChatEntry {
    const notice = row.notice ? { notice: true } : {}
    if (!visible) return { id: row.id, at: row.at, text: row.text, answer: 'Hidden because your access to this project changed.', buttons: [], hidden: true, ...notice }
    return { id: row.id, at: row.at, text: row.text, answer: row.answer, buttons: (row.buttons ?? []).map(line => line.map(button => button.url ? { text: button.text, url: button.url } : { text: button.text, action: button.callbackData })), ...(row.timedOut ? { timedOut: true } : {}), ...notice }
  }
  /** Keeps each member's chat within its retention window and size. */
  private prune(tx: WorkflowTransaction, chatId: string) {
    const prefix = this.prefix(chatId), cutoff = this.now() - RETENTION
    const mine = Object.entries(tx.state.inbox).filter(([id]) => id.startsWith(prefix)).sort(([, a], [, b]) => String(a.acceptedAt).localeCompare(String(b.acceptedAt)))
    for (const [index, [id, item]] of mine.entries()) if (Date.parse(item.acceptedAt) < cutoff || index < mine.length - KEEP) delete tx.state.inbox[id]
  }
  /** One turn at a time per member keeps drafts and tickets in order. */
  private serial<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(chatId) ?? Promise.resolve(), next = previous.catch(() => {}).then(work)
    const tail = next.catch(() => {}); this.queues.set(chatId, tail); void tail.then(() => { if (this.queues.get(chatId) === tail) this.queues.delete(chatId) })
    return next
  }
  async transcript(memberId: string): Promise<{ entries: PortalChatEntry[] }> {
    if (typeof memberId !== 'string' || !memberId) throw new DeliveryError('invalid_member', 'A member identity is required.', 400)
    const rows = (await this.rows(portalChatId(memberId))).slice(-50), entries: PortalChatEntry[] = []
    for (const row of rows) entries.push(this.view(row, await this.visible(row)))
    return { entries }
  }
  async send(input: { memberId: string; projectId?: string; id: string; text?: string; action?: string }): Promise<{ entry: PortalChatEntry }> {
    if (typeof input.memberId !== 'string' || !input.memberId) throw new DeliveryError('invalid_member', 'A member identity is required.', 400)
    if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(input.id)) throw new DeliveryError('invalid_message', 'Each message needs a stable identifier.', 400)
    if (input.projectId !== undefined && (typeof input.projectId !== 'string' || !input.projectId)) throw new DeliveryError('invalid_project', 'Choose a project.', 400)
    const action = input.action, text = input.text?.trim()
    if (action !== undefined ? typeof action !== 'string' || !/^tp:[a-f0-9]{32}$/.test(action) || text !== undefined : !text || text.length > 4000)
      throw new DeliveryError('invalid_message', 'Write a message of up to 4000 characters.', 400)
    const chatId = portalChatId(input.memberId)
    return this.serial(chatId, async () => {
      const key = this.prefix(chatId) + input.id, fingerprint = digest({ chatId, action: action ?? null, text: text ?? null })
      const existing = (await this.store.read()).inbox[key]
      if (existing) {
        if (existing.digest !== fingerprint) throw new DeliveryError('idempotency_conflict', 'That message identifier was already used for different content.', 409)
        const row = existing.result as Row
        return { entry: this.view(row, await this.visible(row)) }
      }
      const rows = await this.rows(chatId), recent = rows.filter(row => !row.notice && Date.parse(row.at) > this.now() - DAY)
      if (recent.length >= 100 || recent.filter(row => Date.parse(row.at) > this.now() - MINUTE).length >= 20)
        throw new DeliveryError('portal_chat_rate_limited', 'Chat is limited to 20 messages per minute and 100 per day.', 429)
      // Only actions this chat was actually offered can be pressed.
      const issued = action ? rows.flatMap(row => row.buttons ?? []).flat().find(button => button.callbackData === action) : undefined
      if (action && !issued) throw new DeliveryError('unissued_chat_action', 'That button is no longer available. Ask again for current options.', 403)
      await this.conversation.bindPortalMember({ chatId, memberId: input.memberId, projectId: input.projectId })
      let answer: TelegramAnswer
      if (!action && /^\/(?:link|unlink)(?:@\w+)?\s*$/i.test(text!))
        answer = { text: 'You’re signed in to the team portal, so this chat already uses your member account. Use /projects to switch project.' }
      else {
        const history: PersonalChatMessage[] = []
        for (const row of rows.filter(row => !row.notice && !row.action && !row.timedOut && !row.failed && Date.parse(row.at) > this.now() - DAY).slice(-5))
          if (!row.guards?.length || await this.conversation.allowHistory(chatId, row.guards)) history.push({ role: 'user', content: row.text }, { role: 'assistant', content: row.answer })
        answer = await this.conversation.reply({ id: key, chatId, userId: chatId, text: action ?? text!, ...(action ? { callbackData: action } : {}) }, history)
      }
      if (typeof answer.text !== 'string' || !answer.text.trim()) throw new DeliveryError('portal_chat_unavailable', 'The assistant returned no reply. Try again.', 502)
      const row: Row = { id: input.id, chatId, at: new Date(this.now()).toISOString(), text: issued ? issued.text : text!, ...(action ? { action } : {}), answer: answer.text.slice(0, 16000), ...(answer.buttons?.length ? { buttons: answer.buttons.slice(0, 8).map(line => line.slice(0, 3)) } : {}), ...(answer.guards?.length ? { guards: answer.guards } : {}), ...(answer.modelTimedOut ? { timedOut: true } : {}) }
      await this.store.transaction(tx => {
        if (tx.state.inbox[key]) return
        tx.state.inbox[key] = { digest: fingerprint, result: row, acceptedAt: row.at }
        this.prune(tx, chatId)
      })
      return { entry: this.view(row, true) }
    })
  }
  /**
   * Records an update the project conversation sends on its own, such as Sarah's
   * question or a status change. Each event is stored once. Its guards hide it
   * again if the member loses access, and its buttons stay issued tickets.
   */
  async notify(eventId: string, chatId: string, answer: TelegramAnswer): Promise<void> {
    if (!isPortalChatId(chatId) || typeof answer.text !== 'string' || !answer.text.trim()) return
    // '~' never appears in member message identifiers, so a notice cannot collide with one.
    const id = 'notice~' + digest({ eventId, chatId }).slice(0, 40), key = this.prefix(chatId) + id
    await this.serial(chatId, () => this.store.transaction(tx => {
      if (tx.state.inbox[key]) return
      const row: Row = { id, chatId, at: new Date(this.now()).toISOString(), text: '', answer: answer.text.slice(0, 16000), notice: true, ...(answer.buttons?.length ? { buttons: answer.buttons.slice(0, 8).map(line => line.slice(0, 3)) } : {}), ...(answer.guards?.length ? { guards: answer.guards } : {}) }
      tx.state.inbox[key] = { digest: digest({ eventId, chatId }), result: row, acceptedAt: row.at }
      this.prune(tx, chatId)
    }))
  }
}
