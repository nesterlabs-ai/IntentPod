import { delay, isRetryableStatus, longWaitFetch, signIdentityClaim } from '@nester/core'

export function answeringRequestTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const synthesisMs = Number(env.ANSWERING_LLM_TIMEOUT_MS?.trim() || '600000')
  const attempts = Number(env.ANSWERING_LLM_RETRIES || '1')
  const required = synthesisMs * attempts + 120_000
  const timeout = !env.ANSWERING_REQUEST_TIMEOUT_MS?.trim() ? required : Number(env.ANSWERING_REQUEST_TIMEOUT_MS)
  if (!Number.isSafeInteger(synthesisMs) || synthesisMs < 100 || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 3
    || !validTimeout(timeout, required, 2_147_483_647)) {
    throw new Error('ANSWERING_REQUEST_TIMEOUT_MS must allow synthesis attempts plus 120000ms for planning and rendering')
  }
  return timeout
}

export type ChannelLinkResult =
  | { status: 'linked'; project: { identifier: string; name: string } }
  | { status: 'not_a_member'; project: { identifier: string; name: string } }
  | { status: 'unknown_project'; available: Array<{ identifier: string; name: string }> }

export interface AnsweringClientResult {
  status: 'answered' | 'unsupported' | 'silent' | 'not_a_member' | 'channel_unlinked'
  /** The reply asked the person to do something in this thread. */
  expectsReply?: boolean
  answer: string
  citations: Array<{ evidenceId: string; displayLabel?: string; occurredAt?: string; url?: string; quote: string }>
  view?: {
    mode: 'text' | 'blocks' | 'unicode_chart' | 'document'
    fallbackText: string
    blocks?: Array<Record<string, unknown>>
    chartSpec?: { title: string; rows: Array<{ label: string; value: number }>; width: number }
    documentSpec?: { title: string; filename: string; markdown: string }
  }
  settle?: () => Promise<void>
}

/**
 * The connector is the only component that can read an email from Slack, and the
 * email is what joins the asker to a Huly account. Signing it here means the
 * answering service can trust it without talking to Slack itself.
 */
export function createSlackIdentityToken(secret: string, workspaceId: string, slackUserId: string, email?: string): string {
  return signIdentityClaim(secret, { workspaceId, slackUserId, ...(email === undefined ? {} : { email }) })
}

export class AnsweringClient {
  private readonly settlementAttempts: number
  private readonly settlementConcurrency: number
  private readonly retryDelayMs: number
  private readonly requestTimeoutMs: number
  private readonly settlementTimeoutMs: number
  private readonly auxiliaryTimeoutMs: number
  private activeSettlements = 0
  private readonly settlementWaiters: Array<() => void> = []

  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly fetchClient: typeof fetch = longWaitFetch,
    options: {
      settlementAttempts?: number; settlementConcurrency?: number; retryDelayMs?: number
      requestTimeoutMs?: number; settlementTimeoutMs?: number; auxiliaryTimeoutMs?: number
    } = {}
  ) {
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('ANSWERING_INTERNAL_URL must be an HTTP URL')
    if (secret.length < 16) throw new Error('ANSWERING_INTERNAL_SECRET must be at least 16 characters')
    this.settlementAttempts = options.settlementAttempts ?? 3
    this.settlementConcurrency = options.settlementConcurrency ?? 4
    this.retryDelayMs = options.retryDelayMs ?? 250
    // Slack has already been acknowledged; allow synthesis plus planning and rendering.
    this.requestTimeoutMs = options.requestTimeoutMs ?? 720_000
    this.settlementTimeoutMs = options.settlementTimeoutMs ?? 10_000
    this.auxiliaryTimeoutMs = options.auxiliaryTimeoutMs ?? 15_000
    if (!Number.isSafeInteger(this.settlementAttempts) || this.settlementAttempts < 1 || this.settlementAttempts > 5
      || !Number.isSafeInteger(this.settlementConcurrency) || this.settlementConcurrency < 1 || this.settlementConcurrency > 16
      || !Number.isSafeInteger(this.retryDelayMs) || this.retryDelayMs < 0 || this.retryDelayMs > 10_000
      || !validTimeout(this.requestTimeoutMs, 10, 2_147_483_647) || !validTimeout(this.settlementTimeoutMs, 10, 60_000)
      || !validTimeout(this.auxiliaryTimeoutMs, 10, 60_000)) throw new Error('invalid_answering_client_options')
  }

  async answerQuestion(input: { workspaceId: string; slackUserId: string; channelId: string; conversationId: string; mode: 'channel' | 'dm'; question: string; directlyAddressed?: boolean; deliveryId?: string; email?: string }): Promise<AnsweringClientResult> {
    const authorization = `Bearer ${createSlackIdentityToken(this.secret, input.workspaceId, input.slackUserId, input.email)}`
    const response = await this.request(`${this.baseUrl.replace(/\/$/, '')}/v1/answer`, {
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        question: input.question,
        context: { workspaceId: input.workspaceId, channelId: input.channelId, conversationId: input.conversationId, mode: input.mode },
        directlyAddressed: input.directlyAddressed ?? true,
        deferCommit: true,
        ...(input.deliveryId === undefined ? {} : { deliveryId: input.deliveryId })
      }),
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    }, 'answering_timeout')
    if (!response.ok) throw new Error(`answering_api_${response.status}`)
    const body: unknown = await response.json()
    if (!isResult(body)) throw new Error('invalid_answering_response')
    const { conversationCommit, ...result } = body
    if (!conversationCommit) return result
    let settlement: Promise<void> | undefined
    return {
      ...result,
      settle: () => settlement ??= this.withSettlementSlot(async () => {
        let lastError: unknown
        for (let attempt = 0; attempt < this.settlementAttempts; attempt += 1) {
          try {
            const settlement = await this.request(`${this.baseUrl.replace(/\/$/, '')}/v1/conversation/commit`, {
              method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(conversationCommit),
              signal: AbortSignal.timeout(this.settlementTimeoutMs)
            }, 'answering_settlement_timeout')
            if (settlement.ok) return
            const error = new Error(`answering_settlement_${settlement.status}`)
            if (!isRetryableStatus(settlement.status)) throw error
            lastError = error
          } catch (error) {
            lastError = error
            if (error instanceof Error && error.message !== 'answering_settlement_timeout'
              && error.message.startsWith('answering_settlement_')
              && !isRetryableStatus(Number(error.message.slice('answering_settlement_'.length)))) throw error
          }
          if (attempt + 1 < this.settlementAttempts) await delay(this.retryDelayMs * (2 ** attempt))
        }
        throw lastError
      })
    }
  }

  /** Points a channel at a Huly project; the answering service checks membership. */
  async linkChannel(input: { workspaceId: string; slackUserId: string; email?: string; channelId: string; projectIdentifier: string }): Promise<ChannelLinkResult> {
    const authorization = `Bearer ${createSlackIdentityToken(this.secret, input.workspaceId, input.slackUserId, input.email)}`
    const response = await this.request(`${this.baseUrl.replace(/\/$/, '')}/v1/channel-link`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: input.workspaceId, channelId: input.channelId, projectIdentifier: input.projectIdentifier
      }),
      signal: AbortSignal.timeout(this.auxiliaryTimeoutMs)
    }, 'answering_link_timeout')
    if (!response.ok) throw new Error(`answering_link_${response.status}`)
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null
      || !['linked', 'not_a_member', 'unknown_project'].includes(String((body as { status?: unknown }).status))) {
      throw new Error('invalid_link_response')
    }
    return body as ChannelLinkResult
  }

  /**
   * The project a channel speaks for, for this asker.
   *
   * Answered by the same service that owns the link and the membership check, so
   * the upload path cannot file a transcript into a project the person is not on.
   */
  async channelProject(input: { workspaceId: string; slackUserId: string; email?: string; channelId: string }): Promise<
    | { status: 'linked'; projectIdentifier: string; projectName: string }
    | { status: 'not_a_member'; projectIdentifier: string; projectName: string }
    | { status: 'unlinked' }
  > {
    const authorization = `Bearer ${createSlackIdentityToken(this.secret, input.workspaceId, input.slackUserId, input.email)}`
    const response = await this.request(`${this.baseUrl.replace(/\/$/, '')}/v1/channel-project`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: input.workspaceId, channelId: input.channelId }),
      signal: AbortSignal.timeout(this.auxiliaryTimeoutMs)
    }, 'answering_channel_project_timeout')
    if (!response.ok) throw new Error(`answering_channel_project_${response.status}`)
    const body: unknown = await response.json()
    const status = isRecord(body) ? body.status : undefined
    if (status === 'unlinked') return { status: 'unlinked' }
    if ((status === 'linked' || status === 'not_a_member') && isRecord(body)
      && typeof body.projectIdentifier === 'string' && typeof body.projectName === 'string') {
      return { status, projectIdentifier: body.projectIdentifier, projectName: body.projectName }
    }
    throw new Error('invalid_channel_project_response')
  }

  /**
   * Turns facts into a reply in the assistant's own voice.
   *
   * Falls back to the caller's own sentence rather than failing: a phrasing
   * round-trip that times out must not cost someone their answer.
   */
  async phrase(input: {
    workspaceId: string; slackUserId: string; email?: string
    situation: { request: string; because?: string; next?: string; done?: string }
    scope?: { workspaceId: string; channelId: string; conversationId: string; mode: 'channel' | 'dm' }
    fallback: string
  }): Promise<string> {
    try {
      const authorization = `Bearer ${createSlackIdentityToken(this.secret, input.workspaceId, input.slackUserId, input.email)}`
      const response = await this.request(`${this.baseUrl.replace(/\/$/, '')}/v1/phrase`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ ...input.situation, ...(input.scope ? { scope: input.scope } : {}) }),
        signal: AbortSignal.timeout(this.auxiliaryTimeoutMs)
      }, 'answering_phrase_timeout')
      if (!response.ok) return input.fallback
      const body: unknown = await response.json()
      const text = isRecord(body) && typeof body.text === 'string' ? body.text.trim() : ''
      return text === '' ? input.fallback : text
    } catch {
      return input.fallback
    }
  }

  /**
   * Slack channels linked to a project.
   *
   * Uses the service secret rather than an identity token: nobody is asking,
   * meeting-ingest is announcing, and the answer says only where a link exists.
   */
  async projectChannels(projectIdentifier: string): Promise<Array<{ workspaceId: string; channelId: string }>> {
    const response = await this.fetchClient(`${this.baseUrl.replace(/\/$/, '')}/internal/project-channels`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ projectIdentifier }),
      signal: AbortSignal.timeout(this.auxiliaryTimeoutMs)
    })
    if (!response.ok) throw new Error(`answering_project_channels_${response.status}`)
    const body: unknown = await response.json()
    const channels = isRecord(body) ? body.channels : undefined
    if (!Array.isArray(channels)) throw new Error('invalid_project_channels_response')
    return channels.flatMap((entry) =>
      isRecord(entry) && typeof entry.workspaceId === 'string' && typeof entry.channelId === 'string'
        ? [{ workspaceId: entry.workspaceId, channelId: entry.channelId }] : [])
  }

  private async withSettlementSlot<T>(operation: () => Promise<T>): Promise<T> {
    if (this.activeSettlements >= this.settlementConcurrency) {
      await new Promise<void>((resolve) => { this.settlementWaiters.push(resolve) })
    } else this.activeSettlements += 1
    try { return await operation() } finally {
      const next = this.settlementWaiters.shift()
      if (next) next()
      else this.activeSettlements -= 1
    }
  }

  private async request(url: string, init: RequestInit, timeoutCode: string): Promise<Response> {
    try {
      return await this.fetchClient(url, init)
    } catch (error) {
      if (isAbort(error) || init.signal?.aborted) throw new Error(timeoutCode)
      throw error
    }
  }
}

type WireResult = Omit<AnsweringClientResult, 'settle'> & { conversationCommit?: unknown }

function isResult(value: unknown): value is WireResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return ['answered', 'unsupported', 'silent', 'not_a_member', 'channel_unlinked'].includes(String(record.status))
    && typeof record.answer === 'string' && Array.isArray(record.citations)
    && (record.view === undefined || isView(record.view))
}

function isView(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const view = value as Record<string, unknown>
  return ['text', 'blocks', 'unicode_chart', 'document'].includes(String(view.mode)) && typeof view.fallbackText === 'string'
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function validTimeout(value: number, minimum: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}
