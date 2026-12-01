import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { InMemoryDeliveryStore, createSlackConnectorService, loadSlackConnectorConfig } from '../src/index.js'

const sign = (body: string, timestamp: string): string => `v0=${createHmac('sha256', 'fixture-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`
const approvedConfig = {
  host: '127.0.0.1', port: 0, signingSecret: 'fixture-secret', maxBodyBytes: 10_000,
  appId: 'A1', teamId: 'T1', approvedChannelId: 'C1'
} as const

describe('Slack connector HTTP service', () => {
  it('accepts authenticated content-free retention notices for the approved channel only', async () => {
    const retentionNotice = vi.fn().mockResolvedValue({ messageId: '1.2' })
    const service = createSlackConnectorService({
      ...approvedConfig,
      internalToken: 'internal-test-token'
    }, { deliveries: new InMemoryDeliveryStore(), forward: vi.fn(), retentionNotice })
    const base = await service.start()
    try {
      const payload = {
        channel: '#nesterai-testing',
        noticeId: 'recording-deletion-notice:bot-1:2026-04-15T12:00:00.000Z',
        text: 'Recording bot-1 is scheduled for deletion at 2026-04-15T12:00:00.000Z.'
      }
      expect((await fetch(`${base}/internal/retention-notice`, {
        method: 'POST', body: JSON.stringify(payload)
      })).status).toBe(401)
      const response = await fetch(`${base}/internal/retention-notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-test-token' },
        body: JSON.stringify(payload)
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ messageId: '1.2' })
      expect(retentionNotice).toHaveBeenCalledWith(payload)

      const disallowed = await fetch(`${base}/internal/retention-notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-test-token' },
        body: JSON.stringify({ ...payload, channel: '#other' })
      })
      expect(disallowed.status).toBe(400)
      expect(retentionNotice).toHaveBeenCalledOnce()
    } finally {
      await service.stop()
    }
  })

  it('accepts authenticated internal project asks only for the approved fallback channel', async () => {
    const ask = vi.fn().mockResolvedValue({ delivered: true, channel: 'C-TEST', ts: '1.2' })
    const service = createSlackConnectorService({
      ...approvedConfig,
      internalToken: 'internal-test-token'
    }, { deliveries: new InMemoryDeliveryStore(), forward: vi.fn(), ask })
    const base = await service.start()
    try {
      const payload = {
        kind: 'project-link', correlationId: 'ical:series-1', fallbackChannel: '#nesterai-testing',
        prompt: { title: 'Client sync', subtitle: 'no confident match', options: [], declineLabel: 'Not project work', blocks: [] }
      }
      expect((await fetch(`${base}/internal/ask`, { method: 'POST', body: JSON.stringify(payload) })).status).toBe(401)
      const response = await fetch(`${base}/internal/ask`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-test-token' },
        body: JSON.stringify(payload)
      })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ delivered: true, channel: 'C-TEST', ts: '1.2' })
      expect(ask).toHaveBeenCalledWith(payload)

      const disallowed = await fetch(`${base}/internal/ask`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-test-token' },
        body: JSON.stringify({ ...payload, fallbackChannel: '#other' })
      })
      expect(disallowed.status).toBe(400)
      expect(ask).toHaveBeenCalledOnce()
    } finally {
      await service.stop()
    }
  })

  it('loads a safe runtime config and permits an explicit container-interface bind', () => {
    expect(loadSlackConnectorConfig({
      SLACK_SIGNING_SECRET: 'fixture', SLACK_APP_ID: 'A1', SLACK_TEAM_ID: 'T1', SLACK_APPROVED_CHANNEL_ID: 'C1',
      PORT: '3100', SLACK_DELIVERY_FILE: '/data/ids.json', SLACK_THREAD_OWNERSHIP_FILE: '/data/threads.json'
    })).toEqual({
      host: '127.0.0.1', port: 3100, signingSecret: 'fixture', maxBodyBytes: 1_000_000, deliveryFile: '/data/ids.json',
      threadOwnershipFile: '/data/threads.json', appId: 'A1', teamId: 'T1', approvedChannelId: 'C1'
    })
    expect(() => loadSlackConnectorConfig({})).toThrow('SLACK_SIGNING_SECRET')
    for (const [missing, env] of [
      ['SLACK_APP_ID', { SLACK_SIGNING_SECRET: 'fixture' }],
      ['SLACK_TEAM_ID', { SLACK_SIGNING_SECRET: 'fixture', SLACK_APP_ID: 'A1' }],
      ['SLACK_APPROVED_CHANNEL_ID', { SLACK_SIGNING_SECRET: 'fixture', SLACK_APP_ID: 'A1', SLACK_TEAM_ID: 'T1' }]
    ] as const) {
      expect(() => loadSlackConnectorConfig(env)).toThrow(missing)
      expect(() => loadSlackConnectorConfig({ ...env, [missing]: ' ' })).toThrow(missing)
    }
    expect(loadSlackConnectorConfig({
      SLACK_SIGNING_SECRET: 'fixture', SLACK_APP_ID: 'A1', SLACK_TEAM_ID: 'T1', SLACK_APPROVED_CHANNEL_ID: 'C1', HOST: '0.0.0.0'
    }).host).toBe('0.0.0.0')
  })

  it('rejects unsigned events and handles challenge plus replayed events idempotently', async () => {
    const forward = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService(approvedConfig, { deliveries: new InMemoryDeliveryStore(), forward })
    const base = await service.start()
    try {
      expect((await fetch(`${base}/slack/events`, { method: 'POST', body: '{}' })).status).toBe(401)
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const challenge = JSON.stringify({ type: 'url_verification', token: 'legacy-slack-token', challenge: 'fixture-challenge' })
      const challengeResponse = await fetch(`${base}/slack/events`, { method: 'POST', headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': sign(challenge, timestamp) }, body: challenge })
      expect(await challengeResponse.json()).toEqual({ challenge: 'fixture-challenge' })

      const event = JSON.stringify({ type: 'event_callback', event_id: 'EvHttp', api_app_id: 'A1', team_id: 'T1', event: { type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'private fixture' } })
      const headers = { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': sign(event, timestamp) }
      expect((await fetch(`${base}/slack/events`, { method: 'POST', headers, body: event })).status).toBe(200)
      expect((await fetch(`${base}/slack/events`, { method: 'POST', headers, body: event })).status).toBe(200)
      await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(1))
    } finally {
      await service.stop()
    }
  })

  it('acknowledges a valid interaction before forwarding and exposes health', async () => {
    let release: (() => void) | undefined
    const forward = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const service = createSlackConnectorService(approvedConfig, { deliveries: new InMemoryDeliveryStore(), forward })
    const base = await service.start()
    try {
      expect(await (await fetch(`${base}/health`)).json()).toEqual({ status: 'ok' })
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const payload = encodeURIComponent(JSON.stringify({ type: 'block_actions', trigger_id: 'Tr1', api_app_id: 'A1', team: { id: 'T1' }, channel: { id: 'D-ORGANIZER' } }))
      const body = `payload=${payload}`
      const response = await fetch(`${base}/slack/interactivity`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': sign(body, timestamp) }, body })
      expect(response.status).toBe(200)
      release?.()
    } finally {
      release?.()
      await service.stop()
    }
  })

  it('does not lose an event when asynchronous forwarding fails and Slack retries it', async () => {
    const forward = vi.fn()
      .mockRejectedValueOnce(new Error('internal unavailable'))
      .mockResolvedValueOnce(undefined)
    const logger = { info: vi.fn(), error: vi.fn() }
    const service = createSlackConnectorService(approvedConfig, { deliveries: new InMemoryDeliveryStore(), forward, logger })
    const base = await service.start()
    try {
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const event = JSON.stringify({ type: 'event_callback', event_id: 'EvRetry', api_app_id: 'A1', team_id: 'T1', event: { type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'fixture' } })
      const headers = { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': sign(event, timestamp) }
      await fetch(`${base}/slack/events`, { method: 'POST', headers, body: event })
      await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(1))
      await fetch(`${base}/slack/events`, { method: 'POST', headers, body: event })
      await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(2))
    } finally {
      await service.stop()
    }
  })

  it('does not include arbitrary downstream error messages in diagnostics', async () => {
    const sensitiveMarker = 'private-customer-content-should-not-be-logged'
    const forward = vi.fn().mockRejectedValue(new Error(sensitiveMarker))
    const logger = { info: vi.fn(), error: vi.fn() }
    const service = createSlackConnectorService(approvedConfig, { deliveries: new InMemoryDeliveryStore(), forward, logger })
    const base = await service.start()
    try {
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const event = JSON.stringify({ type: 'event_callback', event_id: 'EvSensitiveError', api_app_id: 'A1', team_id: 'T1', event: { type: 'message', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.2', text: 'fixture' } })
      await fetch(`${base}/slack/events`, { method: 'POST', headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': sign(event, timestamp) }, body: event })
      await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(1))
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(sensitiveMarker)
      expect(logger.error).toHaveBeenCalledWith('slack_event_forward_failed', { eventId: 'EvSensitiveError', error: 'downstream_error' })
    } finally {
      await service.stop()
    }
  })

  it('forwards duplicate interactions only once', async () => {
    const forward = vi.fn().mockResolvedValue(undefined)
    const service = createSlackConnectorService(approvedConfig, { deliveries: new InMemoryDeliveryStore(), forward })
    const base = await service.start()
    try {
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const payload = encodeURIComponent(JSON.stringify({ type: 'block_actions', trigger_id: 'TrDuplicate', api_app_id: 'A1', team: { id: 'T1' }, channel: { id: 'C1' } }))
      const body = `payload=${payload}`
      const headers = { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': sign(body, timestamp) }
      await fetch(`${base}/slack/interactivity`, { method: 'POST', headers, body })
      await fetch(`${base}/slack/interactivity`, { method: 'POST', headers, body })
      await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(1))
    } finally {
      await service.stop()
    }
  })
})

describe('a failure is named in the log', () => {
  it('names the Slack error code instead of calling everything downstream_error', async () => {
    // Every failure logging as `downstream_error` cost hours: a Slack call
    // rejecting a thread timestamp looked exactly like a model outage.
    const { createSlackConnectorService: create } = await import('../src/service.js')
    const { SlackApiError } = await import('../src/slack-client.js')
    const logged: Array<{ event: string; fields?: Record<string, unknown> }> = []
    const service = create({
      host: '127.0.0.1', port: 0, signingSecret: 'test-signing-secret', maxBodyBytes: 100_000,
      appId: 'A1', teamId: 'T1', approvedChannelId: 'C1'
    }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      logger: { info: () => undefined, error: (event, fields) => { logged.push({ event, ...(fields ? { fields } : {}) }) } },
      qa: {
        answerQuestion: async () => { throw new SlackApiError('chat.postMessage', 'invalid_thread_ts') },
        postReply: async () => undefined
      }
    })
    const url = await service.start()
    const body = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-NAMED', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1.1', text: '<@BOT> hi' }
    })
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const signature = `v0=${createHmac('sha256', 'test-signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`
    await fetch(`${url}/slack/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
      body
    })
    for (let attempt = 0; attempt < 40 && logged.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await service.stop()

    expect(logged[0]?.fields).toMatchObject({ error: 'slack_invalid_thread_ts' })
  })
})

describe('announcing a written-up meeting', () => {
  const post = async (body: string, token = 'internal-token') => {
    const { createSlackConnectorService: create } = await import('../src/service.js')
    const meetingReady = vi.fn().mockResolvedValue({ posted: 1 })
    const service = create({
      host: '127.0.0.1', port: 0, signingSecret: 'test-signing-secret', maxBodyBytes: 100_000,
      appId: 'A1', teamId: 'T1', approvedChannelId: 'C1', internalToken: 'internal-token'
    }, { deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, meetingReady })
    const url = await service.start()
    const response = await fetch(`${url}/internal/meeting-ready`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': token }, body
    })
    await service.stop()
    return { status: response.status, meetingReady }
  }
  const valid = JSON.stringify({
    projectIdentifier: 'RETL', title: 'Workshop 2', url: 'https://space.example.test/workbench/nester/document/x',
    issueIdentifiers: ['RETL-9']
  })

  it('accepts an announcement from the internal caller', async () => {
    const { status, meetingReady } = await post(valid)
    expect(status).toBe(200)
    expect(meetingReady).toHaveBeenCalledWith(expect.objectContaining({ projectIdentifier: 'RETL' }))
  })

  it('refuses one without the internal token', async () => {
    const { status, meetingReady } = await post(valid, 'wrong')
    expect(status).toBe(401)
    expect(meetingReady).not.toHaveBeenCalled()
  })

  it('refuses a link that is not https, so a notice cannot carry an arbitrary target', async () => {
    const { status } = await post(JSON.stringify({
      projectIdentifier: 'RETL', title: 'Workshop 2', url: 'http://evil.invalid/x'
    }))
    expect(status).toBe(400)
  })

  it('refuses a malformed announcement', async () => {
    const { status } = await post(JSON.stringify({ projectIdentifier: '', title: '', url: '' }))
    expect(status).toBe(400)
  })
})
