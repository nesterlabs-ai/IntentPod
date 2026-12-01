import { createServer } from 'node:http'

import { describe, expect, it, vi } from 'vitest'
import { verifyIdentityClaim } from '@nester/core'

import { AnsweringClient, createSlackIdentityToken, answeringRequestTimeoutFromEnv } from '../src/answering-client.js'

describe('authenticated internal answering client', () => {
  it('derives the outer wait from synthesis and rejects a shorter explicit budget', () => {
    expect(answeringRequestTimeoutFromEnv({})).toBe(720_000)
    expect(answeringRequestTimeoutFromEnv({ ANSWERING_LLM_TIMEOUT_MS: '1200000' })).toBe(1_320_000)
    expect(answeringRequestTimeoutFromEnv({ ANSWERING_LLM_TIMEOUT_MS: '600000', ANSWERING_LLM_RETRIES: '2' })).toBe(1_320_000)
    expect(() => answeringRequestTimeoutFromEnv({ ANSWERING_LLM_TIMEOUT_MS: '1200000', ANSWERING_REQUEST_TIMEOUT_MS: '240000' })).toThrow('must allow synthesis')
  })
  it('signs the Slack identity and calls only the internal answer route', async () => {
    let received: { url?: string; authorization?: string; body?: string } = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        received = { url: request.url, authorization: request.headers.authorization, body: Buffer.concat(chunks).toString('utf8') }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ status: 'unsupported', answer: "I don't know based on authorised evidence.", citations: [] }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    try {
      const client = new AnsweringClient(`http://127.0.0.1:${address.port}`, 'shared-secret-long-enough')
      await expect(client.answerQuestion({
        workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?',
        directlyAddressed: false, deliveryId: 'Ev-ANSWER-1'
      })).resolves.toMatchObject({ status: 'unsupported' })
      expect(received.url).toBe('/v1/answer')
      // Signing and receipt may cross a wall-clock second under suite load.
      expect(verifyIdentityClaim('shared-secret-long-enough',received.authorization!.replace(/^Bearer /,''))).toEqual({workspaceId:'T1',slackUserId:'U1'})
      expect(received.body).toBe(JSON.stringify({
        question: 'Status?', context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel' },
        directlyAddressed: false, deferCommit: true, deliveryId: 'Ev-ANSWER-1'
      }))
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('accepts a bounded silent result for an unmentioned channel follow-up', async () => {
    const fetchClient = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'silent', answer: '', citations: []
    }), { status: 200 })) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient)

    await expect(client.answerQuestion({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel',
      question: 'I will send that to Priya.', directlyAddressed: false
    })).resolves.toEqual({ status: 'silent', answer: '', citations: [] })
  })

  it('returns a post-delivery settlement callback that commits the opaque conversation payload', async () => {
    const requests: Array<{ url?: string; body: string }> = []
    const commit = { context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel' }, turn: { commitId: 'commit-1', at: 1, question: 'Status?', projectIds: ['p1'], intents: ['tracker_status'], evidence: [] } }
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        requests.push({ url: request.url, body: Buffer.concat(chunks).toString('utf8') })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(request.url === '/v1/answer'
          ? JSON.stringify({ status: 'answered', answer: 'Grounded.', citations: [], conversationCommit: commit })
          : JSON.stringify({ settled: true }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    try {
      const client = new AnsweringClient(`http://127.0.0.1:${address.port}`, 'shared-secret-long-enough')
      const result = await client.answerQuestion({ workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?' })
      expect(result.settle).toBeTypeOf('function')
      await result.settle?.()
      expect(requests.map(({ url }) => url)).toEqual(['/v1/answer', '/v1/conversation/commit'])
      expect(requests[1]?.body).toBe(JSON.stringify(commit))
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('retries transient post-delivery settlement failures within a strict bound', async () => {
    const commit = { context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel' }, turn: { commitId: 'commit-1' } }
    const fetchClient = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'answered', answer: 'Grounded.', citations: [], conversationCommit: commit }), { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ settled: true }), { status: 200 })) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient, { settlementAttempts: 3, retryDelayMs: 0 })
    const result = await client.answerQuestion({ workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?' })

    await expect(result.settle?.()).resolves.toBeUndefined()
    expect(fetchClient).toHaveBeenCalledTimes(4)
  })

  it('stops settlement retries at the configured bound', async () => {
    const fetchClient = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'answered', answer: 'Grounded.', citations: [], conversationCommit: { opaque: true } }), { status: 200 }))
      .mockResolvedValue(new Response('', { status: 429 })) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient, { settlementAttempts: 3, retryDelayMs: 0 })
    const result = await client.answerQuestion({ workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?' })

    await expect(result.settle?.()).rejects.toThrow('answering_settlement_429')
    expect(fetchClient).toHaveBeenCalledTimes(4)
  })

  it('rate-limits a settlement burst with bounded shared concurrency', async () => {
    let activeSettlements = 0
    let maximumSettlements = 0
    let answerIndex = 0
    const fetchClient = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/v1/answer')) {
        answerIndex += 1
        return new Response(JSON.stringify({
          status: 'answered', answer: 'Grounded.', citations: [], conversationCommit: { turn: { commitId: `commit-${answerIndex}` } }
        }), { status: 200 })
      }
      activeSettlements += 1
      maximumSettlements = Math.max(maximumSettlements, activeSettlements)
      await new Promise((resolve) => setTimeout(resolve, 5))
      activeSettlements -= 1
      return new Response(JSON.stringify({ settled: true }), { status: 200 })
    }) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient, {
      settlementAttempts: 2, settlementConcurrency: 2, retryDelayMs: 0
    })
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => client.answerQuestion({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: `thread-${index}`, mode: 'channel', question: 'Status?'
    })))

    await Promise.all(results.map(({ settle }) => settle?.()))

    expect(maximumSettlements).toBe(2)
    expect(fetchClient).toHaveBeenCalledTimes(16)
  })

  it('settles one opaque conversation commit once across concurrent callback replays', async () => {
    const fetchClient = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 'answered', answer: 'Grounded.', citations: [], conversationCommit: { turn: { commitId: 'commit-once' } }
      }), { status: 200 }))
      .mockResolvedValue(new Response(JSON.stringify({ settled: true }), { status: 200 })) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient, { retryDelayMs: 0 })
    const result = await client.answerQuestion({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?'
    })

    await Promise.all([result.settle?.(), result.settle?.(), result.settle?.()])

    expect(fetchClient).toHaveBeenCalledTimes(2)
  })

  it('allows an answer beyond four minutes and still aborts at its configured deadline', async () => {
    vi.useFakeTimers()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    try {
      const fetchClient = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        setTimeout(() => resolve(new Response(JSON.stringify({ status: 'answered', answer: 'Flows summarized.', citations: [] }))), 400_000)
      })) as unknown as typeof fetch
      const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient)
      const input = { workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel' as const, question: 'What are the flows?' }
      const answer = client.answerQuestion(input)
      await vi.advanceTimersByTimeAsync(400_000)
      await expect(answer).resolves.toMatchObject({ answer: 'Flows summarized.' })

      const hungFetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })) as unknown as typeof fetch
      const hungClient = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', hungFetch)
      const failure = expect(hungClient.answerQuestion(input)).rejects.toThrow('answering_timeout')
      await vi.advanceTimersByTimeAsync(720_000)
      await failure
    } finally {
      timeout.mockRestore()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('aborts a hung answer request with a stable machine error', async () => {
    const fetchClient = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient, { requestTimeoutMs: 10 })

    await expect(client.answerQuestion({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?'
    })).rejects.toThrow('answering_timeout')
    expect(vi.mocked(fetchClient).mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('puts deadlines on answer, settlement, channel, link, and phrasing calls', async () => {
    const calls: RequestInit[] = []
    const fetchClient = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {})
      const path = String(url)
      if (path.endsWith('/v1/answer')) return new Response(JSON.stringify({
        status: 'answered', answer: 'Grounded.', citations: [], conversationCommit: { opaque: true }
      }), { status: 200 })
      if (path.endsWith('/v1/channel-link')) return new Response(JSON.stringify({ status: 'linked', project: { identifier: 'GMA', name: 'GMA' } }), { status: 200 })
      if (path.endsWith('/v1/channel-project')) return new Response(JSON.stringify({ status: 'unlinked' }), { status: 200 })
      if (path.endsWith('/v1/phrase')) return new Response(JSON.stringify({ text: 'Done.' }), { status: 200 })
      return new Response(JSON.stringify({ settled: true }), { status: 200 })
    }) as unknown as typeof fetch
    const client = new AnsweringClient('http://answering.test', 'shared-secret-long-enough', fetchClient)
    const answer = await client.answerQuestion({ workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel', question: 'Status?' })
    await answer.settle?.()
    await client.linkChannel({ workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', projectIdentifier: 'GMA' })
    await client.channelProject({ workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1' })
    await client.phrase({ workspaceId: 'T1', slackUserId: 'U1', situation: { request: 'x', done: 'y' }, fallback: 'fallback' })

    expect(calls).toHaveLength(5)
    expect(calls.every(({ signal }) => signal instanceof AbortSignal)).toBe(true)
  })
})
