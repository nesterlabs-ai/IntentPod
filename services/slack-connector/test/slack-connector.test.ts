import { createHmac } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  FileDeliveryStore,
  InMemoryDeliveryStore,
  SlackClient,
  chooseSlackRecipient,
  normalizeSlackEvent,
  verifySlackRequest
} from '../src/index.js'

const signed = (body: Buffer, timestamp: string, secret = 'test-signing-secret'): string =>
  `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest('hex')}`

describe('Slack request authenticity and event normalization', () => {
  it('accepts the literal signed bytes and rejects replayed, altered, and malformed requests safely', () => {
    const body = Buffer.from('{"type":"event_callback","event_id":"Ev1"}')
    const timestamp = '2000000000'
    expect(verifySlackRequest({ body, timestamp, signature: signed(body, timestamp), signingSecret: 'test-signing-secret', nowSeconds: 2_000_000_001 })).toEqual({ ok: true })
    expect(verifySlackRequest({ body: Buffer.from(body.toString().replace('Ev1', 'Ev2')), timestamp, signature: signed(body, timestamp), signingSecret: 'test-signing-secret', nowSeconds: 2_000_000_001 })).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifySlackRequest({ body, timestamp, signature: signed(body, timestamp), signingSecret: 'test-signing-secret', nowSeconds: 2_000_000_301 })).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect(verifySlackRequest({ body, timestamp: '2e9', signature: 'short', signingSecret: 'test-signing-secret', nowSeconds: 2_000_000_000 })).toEqual({ ok: false, reason: 'bad_timestamp' })
  })

  it('verifies the signature over literal non-UTF-8 request bytes', () => {
    const body = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])
    const timestamp = '2000000000'
    expect(verifySlackRequest({ body, timestamp, signature: signed(body, timestamp), signingSecret: 'test-signing-secret', nowSeconds: 2_000_000_001 })).toEqual({ ok: true })
  })

  it('normalizes identity and channel provenance exactly once across Slack retries', async () => {
    const store = new InMemoryDeliveryStore()
    const envelope = {
      type: 'event_callback', event_id: 'Ev123', team_id: 'T1', event_time: 2_000_000_000,
      authorizations: [{ user_id: 'U-BOT', team_id: 'T1' }],
      event: { type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '2000000000.001', text: 'sensitive meeting content' }
    }
    const first = await normalizeSlackEvent(envelope, store)
    const retry = await normalizeSlackEvent(envelope, store)
    expect(first).toMatchObject({
      deliveryId: 'Ev123', workspaceId: 'T1', actor: { slackUserId: 'U1' },
      channel: { id: 'C1', type: 'channel' }, provenance: { source: 'slack', eventId: 'Ev123', eventTs: '2000000000.001' }
    })
    expect(first?.content).toBe('sensitive meeting content')
    expect(retry).toBeUndefined()
  })

  it('atomically claims concurrent deliveries and releases a failed forward for retry', async () => {
    const store = new InMemoryDeliveryStore()
    const envelope = {
      type: 'event_callback', event_id: 'EvConcurrent', team_id: 'T1',
      event: { type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'fixture' }
    }
    const results = await Promise.all(Array.from({ length: 20 }, () => normalizeSlackEvent(envelope, store)))
    expect(results.filter(Boolean)).toHaveLength(1)
    await store.release('EvConcurrent')
    await expect(normalizeSlackEvent(envelope, store)).resolves.toMatchObject({ deliveryId: 'EvConcurrent' })
  })

  it('fails closed for unsupported or incomplete envelopes without reserving their delivery id', async () => {
    const store = new InMemoryDeliveryStore()
    expect(await normalizeSlackEvent({ type: 'event_callback', event_id: 'EvBad', team_id: 'T1', event: { type: 'message' } }, store)).toBeUndefined()
    expect(await store.has('EvBad')).toBe(false)
  })

  it('persists delivery ids across restart', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'slack-deliveries-')), 'ids.json')
    const first = new FileDeliveryStore(path)
    await first.add('EvPersisted')
    expect(await new FileDeliveryStore(path).has('EvPersisted')).toBe(true)
  })

  it('reclaims an incomplete delivery after restart but not a completed delivery', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'slack-deliveries-')), 'ids.json')
    const first = new FileDeliveryStore(path)
    expect(await first.claim('EvCrash')).toBe(true)
    expect(await first.claim('EvCrash')).toBe(false)

    const restarted = new FileDeliveryStore(path)
    expect(await restarted.claim('EvCrash')).toBe(true)
    await restarted.add('EvCrash')
    expect(await new FileDeliveryStore(path).claim('EvCrash')).toBe(false)
  })
})

describe('Slack API reliability and recipient safety', () => {
  it('retries only ratelimited logical failures and preserves bearer authentication', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, ts: '1.2' }), { status: 200 }))
    const client = new SlackClient({ botToken: 'xoxb-fixture', signingSecret: 'fixture', retryDelayMs: 0 }, fetcher)
    await expect(client.postMessage('C1', 'hello')).resolves.toBe('1.2')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer xoxb-fixture' })
  })

  it('sends a stable client message id for exactly-once retries', async () => {
    const requestBodies: string[] = []
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestBodies.push(String(init?.body))
      return new Response(JSON.stringify({ ok: true, ts: '1.2' }), { status: 200 })
    })
    const fetcher = fetchSpy as unknown as typeof fetch
    const client = new SlackClient({ botToken: 'xoxb-fixture', signingSecret: 'fixture', retryDelayMs: 0 }, fetcher)

    await client.postMessage('C1', 'hello', undefined, undefined, 'Ev-SETTLEMENT-1')
    await client.postMessage('C1', 'hello', undefined, undefined, 'Ev-SETTLEMENT-1')

    const identifiers = requestBodies.map((body) => JSON.parse(body).client_msg_id)
    expect(identifiers[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(identifiers[1]).toBe(identifiers[0])
  })

  it('uses Slack external upload allocation, byte upload, and completion for Markdown documents', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, upload_url: 'https://uploads.slack.test/U1', file_id: 'F1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, files: [{ id: 'F1' }] }), { status: 200 }))
    const client = new SlackClient({ botToken: 'xoxb-fixture', signingSecret: 'fixture' }, fetcher)

    await client.uploadMarkdownDocument({ channelId: 'C1', threadTs: '1.2', title: 'Leadership report', filename: 'leadership.md', markdown: '# Leadership\nGrounded report.' })

    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://slack.com/api/files.getUploadURLExternal', 'https://uploads.slack.test/U1', 'https://slack.com/api/files.completeUploadExternal'
    ])
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toMatchObject({ channel_id: 'C1', thread_ts: '1.2', files: [{ id: 'F1' }] })
  })

  it('does not complete an external upload when the byte transfer fails', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, upload_url: 'https://uploads.slack.test/U1', file_id: 'F1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 500 }))
    const client = new SlackClient({ botToken: 'xoxb-fixture', signingSecret: 'fixture', maxRetries: 0 }, fetcher)
    await expect(client.uploadMarkdownDocument({ channelId: 'C1', title: 'Report', filename: 'report.md', markdown: 'safe' })).rejects.toThrow('byte upload failed')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('messages the internal organiser, then accepted internal attendee, otherwise fallback; never external users', () => {
    const attendees = [
      { email: 'client@example.com', accepted: true },
      { email: 'member@example.test', accepted: true },
      { email: 'declined@example.test', accepted: false }
    ]
    expect(chooseSlackRecipient('owner@example.test', attendees, '#fallback', 'example.test')).toEqual({ kind: 'email', value: 'owner@example.test' })
    expect(chooseSlackRecipient('client@example.com', attendees, '#fallback', 'example.test')).toEqual({ kind: 'email', value: 'member@example.test' })
    expect(chooseSlackRecipient('client@example.com', [{ email: 'other@example.com', accepted: true }], '#fallback', 'example.test')).toEqual({ kind: 'channel', value: '#fallback' })
  })
})
