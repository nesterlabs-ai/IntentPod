import { createHash } from 'node:crypto'

import { delay, isRetryableStatus } from '@nester/core'

/**
 * Minimal Slack Web API client — only the calls the project-confirmation flow
 * needs. Deliberately not the official SDK: three endpoints, one auth header,
 * and the same retry policy as the Attendee client.
 *
 * Slack answers HTTP 200 even for logical failures, carrying `ok: false` and an
 * `error` code in the body, so every response is checked on `ok` rather than on
 * status alone.
 */

export interface SlackConfig {
  botToken: string
  signingSecret: string
  baseUrl?: string
  maxRetries?: number
  retryDelayMs?: number
}

export interface SlackBlock {
  [key: string]: unknown
}

export class SlackClient {
  private readonly baseUrl: string
  private readonly maxRetries: number
  private readonly retryDelayMs: number

  constructor(
    private readonly config: SlackConfig,
    private readonly fetchClient: typeof globalThis.fetch = globalThis.fetch
  ) {
    this.baseUrl = (config.baseUrl ?? 'https://slack.com/api').replace(/\/+$/, '')
    this.maxRetries = config.maxRetries ?? 3
    this.retryDelayMs = config.retryDelayMs ?? 250
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    fetchClient: typeof globalThis.fetch = globalThis.fetch
  ): SlackClient | undefined {
    if (!env.SLACK_BOT_TOKEN || !env.SLACK_SIGNING_SECRET) return undefined
    return new SlackClient({
      botToken: env.SLACK_BOT_TOKEN,
      signingSecret: env.SLACK_SIGNING_SECRET,
      ...(env.SLACK_BASE_URL ? { baseUrl: env.SLACK_BASE_URL } : {})
    }, fetchClient)
  }

  get signingSecret(): string {
    return this.config.signingSecret
  }

  /**
   * The bot's own user id, so it can tell a message meant for it from one
   * naming a colleague.
   */
  async ownUserId(): Promise<string | undefined> {
    try {
      const result = await this.call('auth.test', {}, 'GET')
      return typeof result.user_id === 'string' ? result.user_id : undefined
    } catch {
      return undefined
    }
  }

  /** Resolve a Slack user from the email on a calendar invite. */
  /**
   * Downloads a file a person attached.
   *
   * url_private is not public despite the name: it needs the bot token, and
   * without files:read Slack answers with an HTML sign-in page rather than an
   * error, so a plausible-looking body can be no file at all.
   */
  async downloadFile(urlPrivate: string, maxBytes = 4 * 1024 * 1024): Promise<string> {
    return (await this.downloadFileBytes(urlPrivate, maxBytes)).toString('utf8')
  }

  async downloadFileBytes(urlPrivate: string, maxBytes = 16 * 1024 * 1024): Promise<Buffer> {
    const url = new URL(urlPrivate)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.slack.com') || url.username || url.password) {
      throw new Error('slack_file_url_untrusted')
    }
    const response = await this.fetchClient(url, {
      headers: { authorization: `Bearer ${this.config.botToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    if (!response.ok) throw new Error(`slack_file_${response.status}`)
    const type = response.headers.get('content-type') ?? ''
    if (type.includes('text/html')) throw new Error('slack_file_forbidden')
    const chunks: Buffer[] = []; let size = 0
    if (!response.body) throw new Error('slack_file_empty')
    const reader = response.body.getReader()
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > maxBytes) throw new Error('slack_file_too_large'); chunks.push(Buffer.from(part.value)) }
    } catch (error) { await reader.cancel(); throw error }
    return Buffer.concat(chunks)
  }

  async findUserByEmail(email: string): Promise<string | undefined> {
    try {
      const result = await this.call('users.lookupByEmail', { email }, 'GET')
      const user = result.user
      return isRecord(user) && typeof user.id === 'string' ? user.id : undefined
    } catch (error) {
      // A missing Slack account is an expected outcome for external organisers,
      // not a failure worth aborting the meeting pipeline over.
      if (error instanceof SlackApiError && error.code === 'users_not_found') return undefined
      throw error
    }
  }

  /**
   * The email a Slack account is registered under, which is the only key that
   * joins a Slack user to a Huly account. Undefined when Slack withholds it —
   * a guest, a bot, or a workspace that hides profile email.
   */
  async findEmailByUser(userId: string): Promise<string | undefined> {
    try {
      const result = await this.call('users.info', { user: userId }, 'GET')
      const user = result.user
      if (!isRecord(user) || user.is_bot === true) return undefined
      const profile = user.profile
      if (!isRecord(profile) || typeof profile.email !== 'string') return undefined
      const email = profile.email.trim()
      return email.length > 0 ? email : undefined
    } catch (error) {
      if (error instanceof SlackApiError && ['users_not_found', 'missing_scope'].includes(error.code)) return undefined
      throw error
    }
  }

  /**
   * A person's name as their profile shows it.
   *
   * Used where a name is written into something durable, so the fallback is the
   * caller's problem rather than a guess made here: a wrong name in a meeting
   * document outlives the conversation that produced it.
   */
  async findDisplayNameByUser(userId: string): Promise<string | undefined> {
    try {
      const result = await this.call('users.info', { user: userId }, 'GET')
      const user = result.user
      if (!isRecord(user)) return undefined
      const profile = isRecord(user.profile) ? user.profile : {}
      for (const candidate of [profile.real_name, profile.display_name, user.real_name, user.name]) {
        if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
      }
      return undefined
    } catch (error) {
      if (error instanceof SlackApiError && ['users_not_found', 'missing_scope'].includes(error.code)) return undefined
      throw error
    }
  }

  /** Open (or reuse) a DM channel with a user. */
  async openDirectMessage(userId: string): Promise<string> {
    const result = await this.call('conversations.open', { users: userId })
    const channel = result.channel
    if (!isRecord(channel) || typeof channel.id !== 'string') {
      throw new Error('Slack conversations.open returned no channel id')
    }
    return channel.id
  }

  async postMessage(
    channel: string,
    text: string,
    blocks?: SlackBlock[],
    threadTs?: string,
    clientMessageId?: string
  ): Promise<string> {
    // `text` is still required alongside blocks: it is what notifications and
    // screen readers use.
    const result = await this.call('chat.postMessage', {
      channel,
      text,
      ...(blocks ? { blocks } : {}),
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(clientMessageId ? { client_msg_id: normalizeClientMessageId(clientMessageId) } : {})
    })
    return typeof result.ts === 'string' ? result.ts : ''
  }

  async uploadMarkdownDocument(input: { channelId: string; threadTs?: string; title: string; filename: string; markdown: string }): Promise<void> {
    const bytes = Buffer.from(input.markdown, 'utf8')
    if (bytes.length === 0 || bytes.length > 1_000_000 || !/^[A-Za-z0-9._-]{1,80}\.md$/.test(input.filename)) throw new Error('invalid_slack_document')
    const allocation = await this.call('files.getUploadURLExternal', { filename: input.filename, length: bytes.length })
    if (typeof allocation.upload_url !== 'string' || typeof allocation.file_id !== 'string') throw new Error('Slack upload allocation was incomplete')
    const upload = await this.fetchClient(allocation.upload_url, {
      method: 'POST', headers: { 'content-type': 'text/markdown; charset=utf-8' }, body: bytes
    })
    if (!upload.ok) throw new Error(`Slack byte upload failed with HTTP ${upload.status}`)
    await this.call('files.completeUploadExternal', {
      files: [{ id: allocation.file_id, title: input.title }], channel_id: input.channelId,
      ...(input.threadTs ? { thread_ts: input.threadTs } : {})
    })
  }

  /** Replace an existing message — used to show the resolved choice in place. */
  async updateMessage(channel: string, ts: string, text: string, blocks?: SlackBlock[]): Promise<void> {
    await this.call('chat.update', { channel, ts, text, ...(blocks ? { blocks } : {}) })
  }

  private async call(
    method: string,
    payload: Record<string, unknown>,
    verb: 'GET' | 'POST' = 'POST'
  ): Promise<Record<string, unknown>> {
    let attempt = 0
    while (true) {
      try {
        const url = verb === 'GET'
          ? `${this.baseUrl}/${method}?${new URLSearchParams(payload as Record<string, string>).toString()}`
          : `${this.baseUrl}/${method}`
        const response = await this.fetchClient(url, {
          method: verb,
          signal: AbortSignal.timeout(10_000),
          headers: {
            Authorization: `Bearer ${this.config.botToken}`,
            Accept: 'application/json',
            ...(verb === 'POST' ? { 'Content-Type': 'application/json; charset=utf-8' } : {})
          },
          ...(verb === 'POST' ? { body: JSON.stringify(payload) } : {})
        })

        if (!response.ok) {
          if (!isRetryableStatus(response.status) || attempt >= this.maxRetries) {
            throw new Error(`Slack ${method} failed with HTTP ${response.status}`)
          }
        } else {
          const body: unknown = await response.json()
          if (!isRecord(body)) throw new Error(`Slack ${method} returned a non-object body`)
          if (body.ok === true) return body
          const code = typeof body.error === 'string' ? body.error : 'unknown_error'
          // ratelimited is the one logical error worth retrying.
          if (code === 'ratelimited' && attempt < this.maxRetries) {
            await delay(this.retryDelayMs * (2 ** attempt))
            attempt += 1
            continue
          }
          throw new SlackApiError(method, code)
        }
      } catch (error) {
        const fatal = error instanceof SlackApiError
          || (error instanceof Error && error.message.startsWith('Slack '))
        if (fatal || attempt >= this.maxRetries) throw error
      }

      await delay(this.retryDelayMs * (2 ** attempt))
      attempt += 1
    }
  }
}

export class SlackApiError extends Error {
  constructor(public readonly method: string, public readonly code: string) {
    super(`Slack ${method} returned ok=false: ${code}`)
    this.name = 'SlackApiError'
  }
}

function deterministicClientMessageId(value: string): string {
  const bytes = createHash('sha256').update(value).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function normalizeClientMessageId(value: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : deterministicClientMessageId(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
