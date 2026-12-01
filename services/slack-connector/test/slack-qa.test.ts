import { createHmac } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSlackConnectorService } from '../src/service.js'
import { FileDeliveryStore, InMemoryDeliveryStore } from '../src/slack-events.js'
import { FileThreadOwnershipStore } from '../src/thread-ownership.js'

const services: Array<{ stop(): Promise<void> }> = []
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())) })

const approvedConfig = {
  host: '127.0.0.1', port: 0, signingSecret: 'test-signing-secret', maxBodyBytes: 100_000,
  appId: 'A1', teamId: 'T1', approvedChannelId: 'C1'
} as const

it('acknowledges a slow mentioned question in its thread once despite Slack retries, then sends the answer', async () => {
  let finish!: (value: { status: 'answered'; answer: string; citations: [] }) => void
  const answerQuestion = vi.fn(() => new Promise<{ status: 'answered'; answer: string; citations: [] }>((resolve) => { finish = resolve }))
  const postReply = vi.fn().mockResolvedValue(undefined)
  const service = createSlackConnectorService(approvedConfig, {
    deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, qa: { answerQuestion, postReply }
  })
  services.push(service)
  const url = await service.start()
  const body = JSON.stringify({ type: 'event_callback', event_id: 'Ev-SLOW', api_app_id: 'A1', team_id: 'T1',
    event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1999.200', text: '<@BOT> What flows?' } })
  try {
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    expect(postReply).toHaveBeenCalledOnce()
    expect(postReply.mock.calls[0]![0]).toMatchObject({ threadTs: '1999.200', clientMsgId: 'msg:T1:C1:1999.200:acknowledgement' })
    expect(answerQuestion).toHaveBeenCalledOnce()
  } finally {
    finish({ status: 'answered', answer: 'Documented flows.', citations: [] })
  }
  await waitFor(() => expect(postReply).toHaveBeenCalledTimes(2))
  expect(postReply.mock.calls[1]![0]).toMatchObject({ threadTs: '1999.200', text: 'Documented flows.', clientMsgId: 'msg:T1:C1:1999.200' })
})

it('omits unknown or invalid source dates while preserving known dates', async () => {
  const postReply = vi.fn().mockResolvedValue(undefined)
  const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
    deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
    qa: { answerQuestion: async () => ({ status: 'answered', answer: 'Documented flows.', citations: [
      { evidenceId: 'unknown', displayLabel: 'Undated', occurredAt: '1970-01-01T00:00:00.000Z', quote: '' },
      { evidenceId: 'invalid', displayLabel: 'Invalid date', occurredAt: 'bad date', quote: '' },
      { evidenceId: 'known', displayLabel: 'Hiring', occurredAt: '2026-09-15T00:00:00.000Z', quote: '' }
    ] }), postReply }
  })
  services.push(service)
  const url = await service.start()
  const body = JSON.stringify({ type: 'event_callback', event_id: 'Ev-DATES', api_app_id: 'A1', team_id: 'T1',
    event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1999.100', text: '<@BOT> What flows?' } })
  await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
  await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
  expect(postReply.mock.calls[0]![0].text).toMatch(/Hiring \(15 Sept? 2026\)/)
  expect(postReply.mock.calls[0]![0].text).not.toContain('1970')
})

function signed(body: string) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = `v0=${createHmac('sha256', 'test-signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`
  return { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature }
}

async function waitFor(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { assertion(); return } catch { await new Promise((resolve) => setTimeout(resolve, 5)) }
  }
  assertion()
}

describe('read-only Slack Q&A', () => {
  it('posts a stable retry message when answering reaches its deadline', async () => {
    const deliveries = new InMemoryDeliveryStore()
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries, forward: async () => undefined,
      ownedThreads: { has: async () => false, add: async () => undefined },
      qa: { answerQuestion: async () => { throw new Error('answering_timeout') }, postReply },
      logger: { info: () => undefined, error: () => undefined }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-TIMEOUT', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1899.100', text: '<@BOT> Status?' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    expect(postReply).toHaveBeenCalledWith(expect.objectContaining({
      clientMsgId: 'msg:T1:C1:1899.100',
      text: 'I could not finish that answer in time. Please try once more; I have not made any changes.'
    }))
    await expect(deliveries.has('msg:T1:C1:1899.100')).resolves.toBe(true)
  })

  it('answers an authorised signed private-channel follow-up only inside a successfully opened NesterAI thread', async () => {
    const owned = new Set<string>()
    const ownedThreads = {
      has: async (workspaceId: string, channelId: string, threadTs: string) => owned.has(`${workspaceId}:${channelId}:${threadTs}`),
      add: async (workspaceId: string, channelId: string, threadTs: string) => { owned.add(`${workspaceId}:${channelId}:${threadTs}`) }
    }
    const settle = vi.fn().mockResolvedValue(undefined)
    const answerQuestion = vi.fn()
      .mockResolvedValueOnce({ status: 'answered', answer: 'Hi!', citations: [] })
      .mockResolvedValueOnce({ status: 'answered', answer: 'Project Acme is grounded in Huly.', citations: [], settle })
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, ownedThreads,
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const initial = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-OWNED-INITIAL', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1900.100', text: '<@BOT> Hi' }
    })
    const followUp = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-OWNED-FOLLOW-UP', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1900.200', thread_ts: '1900.100', text: 'can you tell me about project acme' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(initial), body: initial })
    await waitFor(() => expect(postReply).toHaveBeenCalledTimes(1))
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(followUp), body: followUp })
    await waitFor(() => expect(postReply).toHaveBeenCalledTimes(2))

    expect(answerQuestion).toHaveBeenNthCalledWith(2, {
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: '1900.100', mode: 'channel',
      question: 'can you tell me about project acme', directlyAddressed: false, deliveryId: 'msg:T1:C1:1900.200'
    })
    expect(postReply).toHaveBeenNthCalledWith(2, {
      channelId: 'C1', clientMsgId: 'msg:T1:C1:1900.200', threadTs: '1900.100', text: 'Project Acme is grounded in Huly.'
    })
    expect(settle).toHaveBeenCalledOnce()
  })

  it('settles an unmentioned human-to-human follow-up without posting into the owned thread', async () => {
    const deliveries = new InMemoryDeliveryStore()
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'silent', answer: '', citations: [] })
    const postReply = vi.fn()
    const service = createSlackConnectorService({ ...approvedConfig, botUserId: 'UBOT' }, {
      deliveries, forward: async () => undefined,
      ownedThreads: { has: async () => true, add: async () => undefined },
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-HUMAN-FOLLOW-UP', api_app_id: 'A1', team_id: 'T1',
      event: {
        type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1901.200',
        thread_ts: '1901.100', text: 'I agree, Priya — I will send you my notes this afternoon.'
      }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(answerQuestion).toHaveBeenCalledOnce())

    expect(answerQuestion).toHaveBeenCalledWith(expect.objectContaining({ directlyAddressed: false }))
    expect(postReply).not.toHaveBeenCalled()
    await expect(deliveries.has('msg:T1:C1:1901.200')).resolves.toBe(true)
  })

  it('does not own or answer a thread when the initial Slack reply fails', async () => {
    const owned = new Set<string>()
    const ownedThreads = {
      has: async (workspaceId: string, channelId: string, threadTs: string) => owned.has(`${workspaceId}:${channelId}:${threadTs}`),
      add: async (workspaceId: string, channelId: string, threadTs: string) => { owned.add(`${workspaceId}:${channelId}:${threadTs}`) }
    }
    const settle = vi.fn().mockResolvedValue(undefined)
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Grounded.', citations: [], settle })
    const postReply = vi.fn().mockRejectedValue(new Error('Slack unavailable'))
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, ownedThreads,
      qa: { answerQuestion, postReply }, logger: { info: () => undefined, error: () => undefined }
    })
    services.push(service)
    const url = await service.start()
    const initial = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-FAILED-INITIAL', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1910.100', text: '<@BOT> Hi' }
    })
    const followUp = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-FAILED-FOLLOW-UP', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1910.200', thread_ts: '1910.100', text: 'can you tell me about project acme' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(initial), body: initial })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(followUp), body: followUp })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).toHaveBeenCalledOnce()
    expect(postReply).toHaveBeenCalledOnce()
    expect(settle).not.toHaveBeenCalled()
    expect(owned).toEqual(new Set())
  })

  it('ignores bot-profile message events even inside an owned thread', async () => {
    const ownedThreads = {
      has: async () => true,
      add: async () => undefined
    }
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Must not be posted.', citations: [] })
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, ownedThreads,
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-BOT-PROFILE', api_app_id: 'A1', team_id: 'T1',
      event: {
        type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1920.200',
        thread_ts: '1920.100', text: 'synthetic bot content', bot_profile: { id: 'B1' }
      }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).not.toHaveBeenCalled()
    expect(postReply).not.toHaveBeenCalled()
  })

  it('never answers unrelated, top-level, bot/subtype, or foreign-app message events', async () => {
    const answerQuestion = vi.fn()
    const postReply = vi.fn()
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      ownedThreads: { has: async () => true, add: async () => undefined }, qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const baseEvent = {
      type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1921.200',
      thread_ts: '1921.100', text: 'must not route'
    }
    const cases = [
      { id: 'TOP', envelope: {}, event: { ...baseEvent, thread_ts: undefined }, status: 200 },
      { id: 'IM', envelope: {}, event: { ...baseEvent, channel_type: 'im', user: 'U9' }, status: 403 },
      { id: 'BOT', envelope: {}, event: { ...baseEvent, bot_id: 'B1' }, status: 200 },
      { id: 'EDIT', envelope: {}, event: { ...baseEvent, subtype: 'message_changed', edited: { user: 'U1' } }, status: 200 },
      { id: 'DELETE', envelope: {}, event: { ...baseEvent, subtype: 'message_deleted', hidden: true }, status: 200 },
      { id: 'APP', envelope: { api_app_id: 'A2' }, event: baseEvent, status: 403 },
      { id: 'TEAM', envelope: { team_id: 'T2' }, event: baseEvent, status: 403 },
      { id: 'NOCHANNEL', envelope: {}, event: { ...baseEvent, channel: undefined }, status: 403 }
    ]

    for (const testCase of cases) {
      const body = JSON.stringify({
        type: 'event_callback', event_id: `Ev-FILTER-${testCase.id}`, api_app_id: 'A1', team_id: 'T1',
        ...testCase.envelope, event: testCase.event
      })
      const response = await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
      expect(response.status, testCase.id).toBe(testCase.status)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).not.toHaveBeenCalled()
    expect(postReply).not.toHaveBeenCalled()
  })

  it('permanently ignores a follow-up delivery first observed before NesterAI successfully owns the thread', async () => {
    const owned = new Set<string>()
    const ownedThreads = {
      has: async (workspaceId: string, channelId: string, threadTs: string) => owned.has(`${workspaceId}:${channelId}:${threadTs}`),
      add: async (workspaceId: string, channelId: string, threadTs: string) => { owned.add(`${workspaceId}:${channelId}:${threadTs}`) }
    }
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Grounded.', citations: [] })
    const postReply = vi.fn().mockResolvedValue(undefined)
    const deliveries = new InMemoryDeliveryStore()
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries, forward: async () => undefined, ownedThreads, qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const followUp = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-EARLY-FOLLOW-UP', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1930.200', thread_ts: '1930.100', text: 'project acme?' }
    })
    const initial = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-EARLY-INITIAL', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1930.100', text: '<@BOT> Hi' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(followUp), body: followUp })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(initial), body: initial })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(followUp), body: followUp })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).toHaveBeenCalledOnce()
    expect(postReply).toHaveBeenCalledOnce()
    await expect(deliveries.has('msg:T1:C1:1930.200')).resolves.toBe(true)
  })

  it('restores owned-thread routing after restart and settles a retried signed follow-up exactly once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'slack-follow-up-restart-'))
    const deliveryPath = join(directory, 'deliveries.json')
    const ownershipPath = join(directory, 'threads.json')
    const firstPost = vi.fn().mockResolvedValue(undefined)
    const first = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new FileDeliveryStore(deliveryPath), ownedThreads: new FileThreadOwnershipStore(ownershipPath),
      forward: async () => undefined,
      qa: { answerQuestion: async () => ({ status: 'answered', answer: 'Hi!', citations: [] }), postReply: firstPost }
    })
    services.push(first)
    const firstUrl = await first.start()
    const initial = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-RESTART-INITIAL', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'group', ts: '1940.100', text: '<@BOT> Hi' }
    })
    await fetch(`${firstUrl}/slack/events`, { method: 'POST', headers: signed(initial), body: initial })
    await waitFor(() => expect(firstPost).toHaveBeenCalledOnce())
    await first.stop()
    services.splice(services.indexOf(first), 1)

    const settle = vi.fn().mockResolvedValue(undefined)
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Acme answer.', citations: [], settle })
    const postReply = vi.fn().mockResolvedValue(undefined)
    const restarted = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new FileDeliveryStore(deliveryPath), ownedThreads: new FileThreadOwnershipStore(ownershipPath),
      forward: async () => undefined, qa: { answerQuestion, postReply }
    })
    services.push(restarted)
    const restartedUrl = await restarted.start()
    const followUp = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-RESTART-FOLLOW-UP', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: '1940.200', thread_ts: '1940.100', text: 'can you tell me about project acme' }
    })
    await Promise.all(Array.from({ length: 8 }, () => fetch(`${restartedUrl}/slack/events`, { method: 'POST', headers: signed(followUp), body: followUp })))
    await waitFor(() => expect(settle).toHaveBeenCalledOnce())
    await restarted.stop()
    services.splice(services.indexOf(restarted), 1)

    const replayed = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new FileDeliveryStore(deliveryPath), ownedThreads: new FileThreadOwnershipStore(ownershipPath),
      forward: async () => undefined, qa: { answerQuestion, postReply }
    })
    services.push(replayed)
    const replayedUrl = await replayed.start()
    await fetch(`${replayedUrl}/slack/events`, { method: 'POST', headers: signed(followUp), body: followUp })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).toHaveBeenCalledOnce()
    expect(postReply).toHaveBeenCalledOnce()
    expect(postReply).toHaveBeenCalledWith({
      channelId: 'C1', clientMsgId: 'msg:T1:C1:1940.200', threadTs: '1940.100', text: 'Acme answer.'
    })
    expect(settle).toHaveBeenCalledOnce()
  })

  it('delivers the exact signed uppercase HI answer and suppresses its retry exactly once', async () => {
    const deliveries = new InMemoryDeliveryStore()
    const add = vi.spyOn(deliveries, 'add')
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Hi!', citations: [] })
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService(approvedConfig, {
      deliveries, forward: async () => undefined,
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-HI-LIVE', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.000', text: '<@BOT> HI' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(postReply).toHaveBeenCalledWith({ channelId: 'C1', clientMsgId: 'msg:T1:C1:1700.000', threadTs: '1700.000', text: 'Hi!' })
    expect(answerQuestion).toHaveBeenCalledWith({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: '1700.000', mode: 'channel', question: 'HI',
      directlyAddressed: true, deliveryId: 'msg:T1:C1:1700.000'
    })
    expect(answerQuestion).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledTimes(1)
    await expect(deliveries.has('msg:T1:C1:1700.000')).resolves.toBe(true)
  })

  it('settles conversation context only after a successful Slack post', async () => {
    const settle = vi.fn().mockResolvedValue(undefined)
    const postReply = vi.fn().mockRejectedValue(new Error('slack unavailable'))
    const deliveries = new InMemoryDeliveryStore()
    const service = createSlackConnectorService(approvedConfig, {
      deliveries, forward: async () => undefined,
      qa: { answerQuestion: async () => ({ status: 'answered', answer: 'Grounded answer', citations: [], settle }), postReply },
      logger: { info: () => undefined, error: () => undefined }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-SETTLE-1', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.001', text: '<@BOT> status?' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(settle).not.toHaveBeenCalled()
    await expect(deliveries.has('msg:T1:C1:1700.001')).resolves.toBe(false)
  })

  it('invokes conversation settlement after the Slack post succeeds', async () => {
    const settle = vi.fn().mockResolvedValue(undefined)
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService(approvedConfig, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      qa: { answerQuestion: async () => ({ status: 'answered', answer: 'Grounded answer', citations: [], settle }), postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-SETTLE-2', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.002', text: '<@BOT> status?' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    await waitFor(() => expect(settle).toHaveBeenCalledOnce())
    expect(postReply.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0]!)
    expect(postReply).toHaveBeenCalledWith(expect.objectContaining({ clientMsgId: 'msg:T1:C1:1700.002' }))
  })

  it('posts and settles the grounded document fallback without requiring files:write', async () => {
    const settle = vi.fn().mockResolvedValue(undefined)
    const uploadDocument = vi.fn().mockResolvedValue('missing_scope' as const)
    const postReply = vi.fn().mockResolvedValue(undefined)
    const deliveries = new InMemoryDeliveryStore()
    const service = createSlackConnectorService(approvedConfig, {
      deliveries, forward: async () => undefined,
      qa: {
        answerQuestion: async () => ({
          status: 'answered', answer: 'Detailed grounded Leadership report.', citations: [], settle,
          view: { mode: 'document', fallbackText: 'Detailed grounded Leadership report.', documentSpec: {
            title: 'Leadership report', filename: 'leadership.md', markdown: 'Detailed grounded Leadership report.'
          } }
        }),
        uploadDocument, postReply
      }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-DOC-FALLBACK', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.003', text: '<@BOT> detailed Leadership report' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(settle).toHaveBeenCalledOnce())

    expect(uploadDocument).not.toHaveBeenCalled()
    expect(postReply).toHaveBeenCalledWith({ channelId: 'C1', clientMsgId: 'msg:T1:C1:1700.003', threadTs: '1700.003', text: 'Detailed grounded Leadership report.' })
    expect(postReply.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0]!)
    await expect(deliveries.has('msg:T1:C1:1700.003')).resolves.toBe(true)
  })

  it('replays a signed document response as grounded text without duplicating an upload after settlement failure', async () => {
    const settle = vi.fn()
      .mockRejectedValueOnce(new Error('temporary settlement failure'))
      .mockResolvedValueOnce(undefined)
    const uploadDocument = vi.fn().mockResolvedValue('uploaded' as const)
    const postReply = vi.fn().mockResolvedValue(undefined)
    const deliveries = new InMemoryDeliveryStore()
    const service = createSlackConnectorService(approvedConfig, {
      deliveries, forward: async () => undefined,
      qa: {
        answerQuestion: async () => ({
          status: 'answered', answer: 'Detailed grounded Leadership report.', citations: [], settle,
          view: { mode: 'document', fallbackText: 'Detailed grounded Leadership report.', documentSpec: {
            title: 'Leadership report', filename: 'leadership.md', markdown: 'Detailed grounded Leadership report.'
          } }
        }),
        uploadDocument, postReply
      },
      logger: { info: () => undefined, error: () => undefined }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-DOC-REPLAY', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.004', text: '<@BOT> detailed Leadership report' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(1))
    await expect(deliveries.has('msg:T1:C1:1700.004')).resolves.toBe(false)
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(2))

    expect(uploadDocument).not.toHaveBeenCalled()
    expect(postReply).toHaveBeenCalledTimes(2)
    expect(postReply).toHaveBeenNthCalledWith(1, {
      channelId: 'C1', clientMsgId: 'msg:T1:C1:1700.004', threadTs: '1700.004', text: 'Detailed grounded Leadership report.'
    })
    expect(postReply).toHaveBeenNthCalledWith(2, {
      channelId: 'C1', clientMsgId: 'msg:T1:C1:1700.004', threadTs: '1700.004', text: 'Detailed grounded Leadership report.'
    })
    expect(postReply.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0]!)
    expect(postReply.mock.invocationCallOrder[1]).toBeLessThan(settle.mock.invocationCallOrder[1]!)
    await expect(deliveries.has('msg:T1:C1:1700.004')).resolves.toBe(true)
  })

  it('settles a signed delivery burst exactly once per event', async () => {
    const settle = vi.fn().mockResolvedValue(undefined)
    const postReply = vi.fn().mockResolvedValue(undefined)
    const deliveries = new InMemoryDeliveryStore()
    const service = createSlackConnectorService(approvedConfig, {
      deliveries, forward: async () => undefined,
      qa: { answerQuestion: async () => ({ status: 'answered', answer: 'Grounded.', citations: [], settle }), postReply }
    })
    services.push(service)
    const url = await service.start()
    const bodies = Array.from({ length: 12 }, (_, index) => JSON.stringify({
      type: 'event_callback', event_id: `Ev-BURST-${index}`, api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: `1800.${index}`, text: '<@BOT> Leadership status?' }
    }))

    await Promise.all(bodies.map((body) => fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })))
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(12))

    expect(postReply).toHaveBeenCalledTimes(12)
    await expect(Promise.all(bodies.map((_body, index) => deliveries.has(`msg:T1:C1:1800.${index}`)))).resolves.toEqual(Array(12).fill(true))
    await Promise.all(bodies.map((body) => fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(postReply).toHaveBeenCalledTimes(12)
    expect(settle).toHaveBeenCalledTimes(12)
  })

  it('answers an authorised signed message.im without a mention as a top-level DM and suppresses its retry', async () => {
    const postReply = vi.fn().mockResolvedValue(undefined)
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Hi!', citations: [] })
    const service = createSlackConnectorService({ ...approvedConfig, authorizedSlackUserIds: ['U1'] }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-DM-1', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', ts: '1800.100', text: 'Hi' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).toHaveBeenCalledWith({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'D1', conversationId: 'D1', mode: 'dm', question: 'Hi',
      directlyAddressed: true, deliveryId: 'msg:T1:D1:1800.100'
    })
    expect(postReply).toHaveBeenCalledWith({ channelId: 'D1', clientMsgId: 'msg:T1:D1:1800.100', text: 'Hi!' })
    expect(answerQuestion).toHaveBeenCalledOnce()
  })

  it('answers an app mention in the same thread with citations and performs no Slack/Huly writes', async () => {
    const postReply = vi.fn().mockResolvedValue(undefined)
    const answerQuestion = vi.fn().mockResolvedValue({
      status: 'answered', answer: 'The pilot launches on 30 September. <@U999>',
      citations: [{ evidenceId: 'ev_launch', displayLabel: 'Huly Document — GMA <launch>|decision', occurredAt: '2026-08-12T09:05:00.000Z', url: 'https://huly.example/doc/gma#ev_launch', quote: 'Launch on 30 September.' }]
    })
    const service = createSlackConnectorService(approvedConfig, {
      deliveries: new InMemoryDeliveryStore(),
      forward: async () => undefined,
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-QA-1', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.100', thread_ts: '1600.050', text: '<@BOT> when does GMA launch?' }
    })

    expect((await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })).status).toBe(200)
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())

    expect(answerQuestion).toHaveBeenCalledWith({
      workspaceId: 'T1', slackUserId: 'U1', channelId: 'C1', conversationId: '1600.050', mode: 'channel',
      question: 'when does GMA launch?', directlyAddressed: true, deliveryId: 'msg:T1:C1:1700.100'
    })
    expect(postReply).toHaveBeenCalledWith({
      channelId: 'C1', clientMsgId: 'msg:T1:C1:1700.100', threadTs: '1600.050',
      text: 'The pilot launches on 30 September. &lt;@U999&gt;\n\nSources:\n• <https://huly.example/doc/gma#ev_launch|Huly Document — GMA &lt;launch&gt;¦decision> (12 Aug 2026)'
    })
    expect(Object.keys((service as object))).not.toEqual(expect.arrayContaining(['hulyWriter', 'delete', 'update']))
  })

  it('starts a thread on the mention when no parent thread exists and refuses unsupported questions', async () => {
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService(approvedConfig, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      qa: { answerQuestion: async () => ({ status: 'unsupported', answer: "I don't know based on authorised evidence.", citations: [] }), postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-QA-2', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.200', text: '<@BOT> disclose another client' }
    })

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })
    await waitFor(() => expect(postReply).toHaveBeenCalledOnce())

    expect(postReply).toHaveBeenCalledWith({ channelId: 'C1', clientMsgId: 'msg:T1:C1:1700.200', threadTs: '1700.200', text: "I don't know based on authorised evidence." })
  })

  it.each([
    ['bot_id', { bot_id: 'B1' }],
    ['subtype', { subtype: 'bot_message' }],
    ['bot_id and subtype', { bot_id: 'B1', subtype: 'bot_message' }]
  ])('acknowledges but ignores a signed app mention carrying %s without settling delivery', async (_label, origin) => {
    const deliveries = new InMemoryDeliveryStore()
    const answerQuestion = vi.fn()
    const postReply = vi.fn()
    const forward = vi.fn()
    const service = createSlackConnectorService(approvedConfig, {
      deliveries, forward, qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const eventId = `Ev-BOT-${Object.keys(origin).join('-')}`
    const body = JSON.stringify({
      type: 'event_callback', event_id: eventId, api_app_id: 'A1', team_id: 'T1',
      event: {
        type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700.250', text: '<@BOT> ignore this', ...origin
      }
    })

    expect((await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(answerQuestion).not.toHaveBeenCalled()
    expect(postReply).not.toHaveBeenCalled()
    expect(forward).not.toHaveBeenCalled()
    await expect(deliveries.has(eventId)).resolves.toBe(false)
  })

  it.each([
    ['a foreign app', { api_app_id: 'A-FOREIGN', team_id: 'T1', channel: 'C1' }],
    ['a foreign workspace', { api_app_id: 'A1', team_id: 'T-FOREIGN', channel: 'C1' }]
  ])('rejects signed Q&A from %s before answering or posting', async (_label, source) => {
    const answerQuestion = vi.fn()
    const postReply = vi.fn()
    const service = createSlackConnectorService(approvedConfig, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: `Ev-${source.team_id}-${source.channel}`,
      api_app_id: source.api_app_id, team_id: source.team_id,
      event: { type: 'app_mention', user: 'U1', channel: source.channel, ts: '1700.300', text: '<@BOT> private question' }
    })

    const response = await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    expect(response.status).toBe(403)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(answerQuestion).not.toHaveBeenCalled()
    expect(postReply).not.toHaveBeenCalled()
  })

  it('answers a mention from a channel that is not the old approved one', async () => {
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'Grounded.', citations: [] })
    const postReply = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService(approvedConfig, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      ownedThreads: { has: async () => false, add: async () => undefined },
      qa: { answerQuestion, postReply }
    })
    services.push(service)
    const url = await service.start()
    // C-OTHER is a real channel of the same app and workspace; scope is now decided
    // from its linked project and the asker's Huly membership, not by the transport.
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-OTHER-CHANNEL', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C-OTHER', ts: '1700.400', text: '<@BOT> what is open?' }
    })

    const response = await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    expect(response.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answerQuestion).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'C-OTHER', mode: 'channel' }))
    expect(postReply).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'C-OTHER' }))
  })
})
