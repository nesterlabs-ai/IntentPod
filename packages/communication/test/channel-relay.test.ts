import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommunicationMessage } from '@nester/delivery'
import { EmailRelayCommunicationAdapter, signRelayRequest, TeamsRelayCommunicationAdapter, verifyRelaySignature } from '../src/index.js'

const servers: Server[] = []
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })
const token = 'relay-token-at-least-sixteen', secret = 'relay-secret-at-least-thirty-two-characters'
const message: CommunicationMessage = { id: 'delivery-1', projectId: 'pilot', channelId: 'delivery-channel', kind: 'approval', featureId: 'feature-1', scopeHash: 'scope-1', text: 'Approve feature', interactionId: 'approval-1', expiresAt: '2099-01-01T00:00:00Z' }

async function relay(options: { loseResponse?: boolean } = {}) {
  const calls: Array<Record<string, unknown>> = [], receipts = new Map<string, Record<string, unknown>>()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const part of request) chunks.push(Buffer.from(part)); const body = Buffer.concat(chunks)
    expect(request.headers.authorization).toBe(`Bearer ${token}`)
    expect(verifyRelaySignature({ body, signature: request.headers['x-nester-signature'] as string, timestamp: request.headers['x-nester-timestamp'] as string, method: request.method!, path: request.url!, secret })).toBe(true)
    if (request.method === 'GET') { const item = receipts.get(decodeURIComponent(request.url!.split('/').at(-1)!)); response.writeHead(item ? 200 : 404, { 'content-type': 'application/json' }).end(item ? JSON.stringify(item) : ''); return }
    const value = JSON.parse(body.toString()) as Record<string, unknown>; calls.push(value)
    const delivery = value.delivery as CommunicationMessage
    expect(request.headers['idempotency-key']).toBe(delivery.id)
    const receipt = { v: 1, id: delivery.id, channelId: delivery.channelId, externalMessageId: 'remote-1', fingerprint: value.fingerprint, state: 'delivered' }
    receipts.set(delivery.id, receipt)
    if (options.loseResponse) { request.socket.destroy(); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt))
  })
  servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
  const config = { enabled: true, endpoint: `http://127.0.0.1:${address.port}`, token, signingSecret: secret, organizationId: 'org-1', allowInsecureHttp: true, receiptDirectory: await mkdtemp(join(tmpdir(), 'nester-relay-')) }
  return { config, calls }
}

function reply(provider: 'teams' | 'email', actor: Record<string, unknown>) {
  const value = { v: 1, provider, organizationId: 'org-1', eventId: 'event-1', actor, deliveryId: message.id, projectId: message.projectId, featureId: message.featureId, channelId: message.channelId, scopeHash: message.scopeHash, interactionId: message.interactionId, action: 'approve' }
  const body = Buffer.from(JSON.stringify(value)), timestamp = String(Math.floor(Date.now() / 1000))
  return { body, timestamp, signature: signRelayRequest({ body, timestamp, method: 'POST', path: '/events', secret }), authorization: `Bearer ${token}`, expectedMessage: message }
}

describe('experimental signed channel relays', () => {
  it('sends a Teams activity through the configured signed relay and reuses its durable receipt', async () => {
    const { config, calls } = await relay()
    const routes = { 'delivery-channel': { tenantId: 'tenant-1', teamId: 'team-1', conversationId: 'conversation-1' } }
    const adapter = new TeamsRelayCommunicationAdapter({ ...config, routes })
    expect((await adapter.send(message)).externalMessageId).toBe('remote-1')
    expect((await new TeamsRelayCommunicationAdapter({ ...config, routes }).send(message)).externalMessageId).toBe('remote-1')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.message).toMatchObject({ type: 'message', conversation: { id: 'conversation-1' } })
    expect(adapter.parseReply(reply('teams', { id: 'teams-user-1', authenticated: true, tenantId: 'tenant-1' }))).toMatchObject({ kind: 'approve', actorId: 'teams-user-1', featureId: message.featureId })
  })

  it('sends configured email recipients and requires an authenticated reply identity rather than a From header', async () => {
    const { config, calls } = await relay()
    const adapter = new EmailRelayCommunicationAdapter({ ...config, routes: { 'delivery-channel': { from: 'nester@example.test', to: ['owner@example.test'] } } })
    await adapter.send(message)
    expect(calls[0]!.message).toMatchObject({ from: 'nester@example.test', to: ['owner@example.test'], headers: { 'X-NesterAI-Scope': message.scopeHash } })
    expect(adapter.parseReply(reply('email', { id: 'email-owner', email: 'owner@example.test', authenticated: true })).actorId).toBe('email-owner')
    expect(() => adapter.parseReply(reply('email', { id: 'email-owner', email: 'owner@example.test', authenticated: false }))).toThrow('authenticated actor')
  })

  it('recovers a lost relay delivery response after an adapter restart', async () => {
    const { config, calls } = await relay({ loseResponse: true })
    const routes = { 'delivery-channel': { from: 'nester@example.test', to: ['owner@example.test'] } }
    await expect(new EmailRelayCommunicationAdapter({ ...config, routes }).send(message)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect((await new EmailRelayCommunicationAdapter({ ...config, routes }).send(message)).externalMessageId).toBe('remote-1')
    expect(calls).toHaveLength(1)
  })

  it('is disabled by default and rejects cross-tenant, expired, modified and wrong-scope replies', async () => {
    const { config } = await relay()
    const routes = { 'delivery-channel': { tenantId: 'tenant-1', teamId: 'team-1', conversationId: 'conversation-1' } }
    await expect(new TeamsRelayCommunicationAdapter({ ...config, enabled: undefined, routes }).send(message)).rejects.toMatchObject({ code: 'integration_disabled' })
    const adapter = new TeamsRelayCommunicationAdapter({ ...config, routes })
    expect(() => adapter.parseReply(reply('teams', { id: 'someone', authenticated: true, tenantId: 'other-tenant' }))).toThrow('outside')
    const signed = reply('teams', { id: 'owner', authenticated: true, tenantId: 'tenant-1' })
    expect(() => adapter.parseReply({ ...signed, body: Buffer.concat([signed.body, Buffer.from(' ')]) })).toThrow('signature')
    expect(() => adapter.parseReply({ ...signed, expectedMessage: { ...message, scopeHash: 'new-scope' } })).toThrow('scope')
    expect(() => adapter.parseReply({ ...signed, now: Date.parse('2100-01-01') })).toThrow('signature')
  })
})
