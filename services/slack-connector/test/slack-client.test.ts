import { describe, expect, it, vi } from 'vitest'

import { SlackClient } from '../src/slack-client.js'

describe('SlackClient', () => {
  it('forwards a stable client message id to Slack for crash-safe notice deduplication', async () => {
    const fetchClient = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, ts: '1.2' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }))
    const client = new SlackClient({
      botToken: 'test-token',
      signingSecret: 'test-signing-secret',
      baseUrl: 'https://slack.example.test/api'
    }, fetchClient)

    await expect(client.postMessage(
      'C-APPROVED',
      'Retention notice',
      undefined,
      undefined,
      '01234567-89ab-4cde-8f01-23456789abcd'
    )).resolves.toBe('1.2')
    expect(fetchClient.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)

    expect(JSON.parse(String(fetchClient.mock.calls[0]?.[1]?.body))).toEqual({
      channel: 'C-APPROVED',
      text: 'Retention notice',
      client_msg_id: '01234567-89ab-4cde-8f01-23456789abcd'
    })
  })
})
