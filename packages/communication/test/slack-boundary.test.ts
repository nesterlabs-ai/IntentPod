import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommunicationMessage } from '@nester/delivery'
import { parseSlackDeliveryInteraction, renderDeliveryBlocks, SlackCommunicationAdapter, verifySlackDeliveryRequest } from '../src/index.js'

const servers: Server[] = []
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })
const now = Date.parse('2026-10-31T00:00:00Z')
const approval = (): CommunicationMessage => ({ id: 'approval:feature:hash', projectId: 'pilot', channelId: 'C-PILOT', kind: 'approval', text: 'Approve this exact scope', featureId: 'feature', scopeHash: 'scope-hash', interactionId: 'approval:feature:scope-hash', expiresAt: '2099-10-31T00:00:00Z', taskUrl: 'https://space.example/task/1' })

async function fixture(options: { losePostResponse?: boolean; historyMissing?: boolean; logicalError?: string; rateLimits?: number } = {}) {
  const calls: Array<{ method: string; body: Record<string, unknown>; authorization: string | undefined }> = []
  let posted: Record<string, unknown> | undefined
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += String(chunk)
    const body = JSON.parse(text) as Record<string, unknown>, method = request.url!.slice(1)
    calls.push({ method, body, authorization: request.headers.authorization })
    const send = (value: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (method === 'chat.postMessage' && options.rateLimits) { options.rateLimits--; response.writeHead(429, { 'retry-after': '1' }).end(); return }
    if (options.logicalError) { send({ ok: false, error: options.logicalError }); return }
    if (method === 'chat.postMessage') {
      posted = { ...body, ts: '1000.001' }
      if (options.losePostResponse) { request.socket.destroy(); return }
      send({ ok: true, channel: body.channel, ts: '1000.001' }); return
    }
    if (method === 'conversations.history') { send({ ok: true, messages: options.historyMissing || !posted ? [] : [posted], response_metadata: { next_cursor: '' } }); return }
    if (method === 'views.open') { send({ ok: true, view: { id: 'V-1' } }); return }
    response.writeHead(404).end()
  })
  servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
  const config = { botToken: 'test-bot-token', teamId: 'T-PILOT', baseUrl: `http://127.0.0.1:${address.port}`, allowInsecureHttp: true, receiptDirectory: await mkdtemp(join(tmpdir(), 'nester-slack-test-')) }
  return { adapter: new SlackCommunicationAdapter(config), config, calls }
}

function actionPayload(action = 'approve', message = approval()): Record<string, unknown> {
  const blocks = renderDeliveryBlocks(message)
  const actions = blocks.find((block) => block.type === 'actions')!
  const button = (actions.elements as Array<Record<string, unknown>>).find((item) => item.action_id === `nesterai_delivery_${action}`)!
  return { type: 'block_actions', team: { id: 'T-PILOT' }, user: { id: 'U-OWNER' }, channel: { id: 'C-PILOT' }, message: { ts: '1000.001' }, trigger_id: 'trigger-1', actions: [button] }
}

describe('Slack delivery HTTP boundary', () => {
  it('delivers scope-bound controls once and reuses a durable receipt after process restart', async () => {
    const { adapter, config, calls } = await fixture()
    const message = approval()
    const receipt = await adapter.send(message)
    expect(receipt).toEqual({ id: message.id, channelId: message.channelId, externalMessageId: '1000.001' })
    expect(await new SlackCommunicationAdapter(config).send(message)).toEqual(receipt)
    expect(calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(1)
    expect(calls[0]!.authorization).toBe('Bearer test-bot-token')
    expect(calls[0]!.body.metadata).toMatchObject({ event_type: 'nesterai_delivery', event_payload: { scopeHash: message.scopeHash } })
    const parsed = parseSlackDeliveryInteraction(actionPayload(), { teamId: 'T-PILOT', now })
    expect(parsed).toMatchObject({ kind: 'approve', actorId: 'U-OWNER', channelId: 'C-PILOT', metadata: { featureId: 'feature', scopeHash: 'scope-hash', interactionId: message.interactionId } })
  })

  it('reconciles a lost Slack response using message metadata without posting another message', async () => {
    const { adapter, config, calls } = await fixture({ losePostResponse: true })
    await expect(adapter.send(approval())).rejects.toMatchObject({ code: 'delivery_outcome_unknown' })
    const receipt = await new SlackCommunicationAdapter(config).send(approval())
    expect(receipt.externalMessageId).toBe('1000.001')
    expect(calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(1)
    expect(calls.filter((call) => call.method === 'conversations.history')).toHaveLength(1)
  })

  it('refuses a duplicate after an uncertain delivery cannot be found in bounded history', async () => {
    const { adapter, config, calls } = await fixture({ losePostResponse: true, historyMissing: true })
    await expect(adapter.send(approval())).rejects.toMatchObject({ outcomeUnknown: true })
    await expect(new SlackCommunicationAdapter(config).send(approval())).rejects.toMatchObject({ code: 'delivery_outcome_unknown' })
    expect(calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(1)
  })

  it('treats Slack logical failures as failures even when HTTP succeeded', async () => {
    const { adapter } = await fixture({ logicalError: 'missing_scope' })
    await expect(adapter.send(approval())).rejects.toMatchObject({ code: 'missing_scope' })
  })

  it('allows a definitively rate-limited message to retry after restart without treating rejection as uncertain delivery', async () => {
    const { adapter, config, calls } = await fixture({ rateLimits: 1 })
    await expect(adapter.send(approval())).rejects.toMatchObject({ code: 'rate_limited', outcomeUnknown: false })
    expect((await new SlackCommunicationAdapter(config).send(approval())).externalMessageId).toBe('1000.001')
    expect(calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(2)
    expect(calls.filter((call) => call.method === 'conversations.history')).toHaveLength(0)
  })

  it('opens a clarification modal and carries the same task, revision and actor into the submitted answer', async () => {
    const { adapter, calls } = await fixture()
    const clarification: CommunicationMessage = { ...approval(), id: 'clarify-1', kind: 'clarification', interactionId: 'qid-1' }
    const clicked = parseSlackDeliveryInteraction(actionPayload('clarify', clarification), { teamId: 'T-PILOT', now })
    if (!clicked || clicked.kind !== 'open_clarification') throw new Error('expected clarification')
    await adapter.openClarification(clicked)
    const view = calls[0]!.body.view as Record<string, unknown>
    expect(calls[0]!.method).toBe('views.open')
    const submitted = parseSlackDeliveryInteraction({ type: 'view_submission', team: { id: 'T-PILOT' }, user: { id: 'U-OWNER' }, view: { ...view, state: { values: { nesterai_delivery_answer: { answer: { value: 'Use the approved behavior' } } } } } }, { teamId: 'T-PILOT', now })
    expect(submitted).toMatchObject({ kind: 'clarification', actorId: 'U-OWNER', answer: 'Use the approved behavior', metadata: { interactionId: 'qid-1', scopeHash: clarification.scopeHash } })
  })

  it('rejects expired, wrong-workspace, wrong-channel and bot interactions', () => {
    const payload = actionPayload()
    expect(() => parseSlackDeliveryInteraction(payload, { teamId: 'T-OTHER', now })).toThrow('identity')
    expect(() => parseSlackDeliveryInteraction({ ...payload, channel: { id: 'C-OTHER' } }, { teamId: 'T-PILOT', now })).toThrow('channel')
    expect(() => parseSlackDeliveryInteraction({ ...payload, user: { id: 'U-BOT', is_bot: true } }, { teamId: 'T-PILOT', now })).toThrow('identity')
    expect(() => parseSlackDeliveryInteraction(payload, { teamId: 'T-PILOT', now: Date.parse('2100-01-01') })).toThrow('expired')
  })

  it('verifies the raw signed body and denies stale signatures and modified bytes', () => {
    const body = Buffer.from('payload=%7B%22type%22%3A%22block_actions%22%7D'), timestamp = String(now / 1000), signingSecret = 'signing-secret'
    const signature = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:`).update(body).digest('hex')}`
    expect(verifySlackDeliveryRequest({ body, timestamp, signature, signingSecret, now })).toBe(true)
    expect(verifySlackDeliveryRequest({ body: Buffer.concat([body, Buffer.from(' ')]), timestamp, signature, signingSecret, now })).toBe(false)
    expect(verifySlackDeliveryRequest({ body, timestamp, signature, signingSecret, now: now + 301_000 })).toBe(false)
  })
})
