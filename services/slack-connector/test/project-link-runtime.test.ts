import { describe, expect, it, vi } from 'vitest'

import { createProjectAskHandler, createProjectInteractionForwarder } from '../src/project-link-runtime.js'

const ask = (overrides: Record<string, unknown> = {}) => ({
  kind: 'project-link' as const,
  correlationId: 'ical:series-1',
  recipientEmail: 'external@client.test',
  attendees: [
    { email: 'other@client.test', accepted: true },
    { email: 'ava@example.test', accepted: true }
  ],
  fallbackChannel: '#nesterai-testing' as const,
  prompt: { title: 'Client sync', subtitle: 'no confident match', options: [], declineLabel: 'Not project work', blocks: [] },
  ...overrides
})

describe('project-link Slack runtime', () => {
  it('uses the approved fallback when no internal domains are configured', async () => {
    const slack = { findUserByEmail: vi.fn(), openDirectMessage: vi.fn(), postMessage: vi.fn().mockResolvedValue('1.2') }
    await createProjectAskHandler(slack)(ask())
    expect(slack.findUserByEmail).not.toHaveBeenCalled()
    expect(slack.postMessage).toHaveBeenCalledWith('#nesterai-testing', 'Client sync', [])
  })
  it('continues from a missing internal organizer to the first accepted internal attendee that resolves', async () => {
    const slack = {
      findUserByEmail: vi.fn(async (email: string) => email === 'second@example.test' ? 'U-second' : undefined),
      openDirectMessage: vi.fn(async (user: string) => `D-${user}`),
      postMessage: vi.fn().mockResolvedValue('1.2')
    }
    const handle = createProjectAskHandler(slack, ['example.test'])

    await handle(ask({
      recipientEmail: 'missing-organizer@example.test',
      attendees: [
        { email: 'external@client.test', accepted: true },
        { email: 'missing-attendee@example.test', accepted: true },
        { email: 'second@example.test', accepted: true },
        { email: 'declined@example.test', accepted: false }
      ]
    }))

    expect(slack.findUserByEmail.mock.calls.map(([email]) => email)).toEqual([
      'missing-organizer@example.test',
      'missing-attendee@example.test',
      'second@example.test'
    ])
    expect(slack.openDirectMessage).toHaveBeenCalledWith('U-second')
    expect(slack.postMessage).toHaveBeenCalledWith('D-U-second', 'Client sync', [])
    expect(JSON.stringify(slack.postMessage.mock.calls)).not.toContain('external@client.test')
    expect(JSON.stringify(slack.findUserByEmail.mock.calls)).not.toContain('declined@example.test')
  })

  it('uses the sole fallback only after every eligible internal lookup misses without leaking recipients', async () => {
    const slack = {
      findUserByEmail: vi.fn().mockResolvedValue(undefined),
      openDirectMessage: vi.fn(),
      postMessage: vi.fn().mockResolvedValue('1.2')
    }
    const handle = createProjectAskHandler(slack, ['example.test'])

    await handle(ask({
      recipientEmail: 'missing@example.test',
      attendees: [
        { email: 'external@client.test', accepted: true },
        { email: 'also-missing@example.test', accepted: true }
      ]
    }))

    expect(slack.findUserByEmail.mock.calls.map(([email]) => email)).toEqual([
      'missing@example.test', 'also-missing@example.test'
    ])
    expect(slack.openDirectMessage).not.toHaveBeenCalled()
    expect(slack.postMessage).toHaveBeenCalledWith('#nesterai-testing', 'Client sync', [])
    expect(JSON.stringify(slack.postMessage.mock.calls)).not.toContain('external@client.test')
  })

  it('DMs the internal organizer, otherwise an accepted internal attendee, otherwise only the approved fallback', async () => {
    const slack = {
      findUserByEmail: vi.fn(async (email: string) => email.endsWith('@example.test') ? `U-${email.split('@')[0]}` : undefined),
      openDirectMessage: vi.fn(async (user: string) => `D-${user}`),
      postMessage: vi.fn().mockResolvedValue('1.2')
    }
    const handle = createProjectAskHandler(slack, ['example.test'])

    await handle(ask({ recipientEmail: 'owner@example.test' }))
    await handle(ask())
    await handle(ask({ attendees: [{ email: 'external@client.test', accepted: true }] }))

    expect(slack.findUserByEmail.mock.calls.map(([email]) => email)).toEqual([
      'owner@example.test', 'ava@example.test'
    ])
    expect(slack.postMessage.mock.calls.map(([channel]) => channel)).toEqual([
      'D-U-owner', 'D-U-ava', '#nesterai-testing'
    ])
    expect(JSON.stringify(slack.postMessage.mock.calls)).not.toContain('external@client.test')
  })

  it('forwards a verified project interaction with auth, retries transient failure, then settles the source message', async () => {
    const fetchClient = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true, changed: true }), { status: 200 }))
    const slack = { updateMessage: vi.fn().mockResolvedValue(undefined) }
    const forward = createProjectInteractionForwarder({
      meetingIngestUrl: 'http://meeting-ingest:3000', internalToken: 'internal-token', fetchClient, slack,
      maxRetries: 2, retryDelayMs: 0
    })
    const payload = {
      user: { id: 'U-AVA', name: 'Ava' }, channel: { id: 'C1' }, message: { ts: '1.2' },
      actions: [{ action_id: 'project_select', block_id: 'project_link:ical:series-1', selected_option: { value: 'p-gma' } }]
    }

    await forward({ kind: 'interaction', interactionId: 'Tr1', payload })

    expect(fetchClient).toHaveBeenCalledTimes(2)
    expect(fetchClient).toHaveBeenLastCalledWith('http://meeting-ingest:3000/internal/answer', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'x-internal-token': 'internal-token' }),
      body: JSON.stringify({
        kind: 'project-link', correlationId: 'ical:series-1', choice: { projectId: 'p-gma' },
        answeredBy: { slackUserId: 'U-AVA', name: 'Ava' }, interactionId: 'Tr1'
      })
    }))
    expect(slack.updateMessage).toHaveBeenCalledWith('C1', '1.2', 'Project link saved: p-gma', [])
  })

  it('does not settle a message when forwarding fails, so Slack can retry the interaction', async () => {
    const slack = { updateMessage: vi.fn() }
    const forward = createProjectInteractionForwarder({
      meetingIngestUrl: 'http://meeting-ingest:3000', internalToken: 'internal-token',
      fetchClient: vi.fn().mockResolvedValue(new Response('{}', { status: 503 })), slack,
      maxRetries: 1, retryDelayMs: 0
    })
    await expect(forward({
      kind: 'interaction', interactionId: 'Tr2',
      payload: { user: { id: 'U1' }, actions: [{ action_id: 'project_none', value: JSON.stringify({ seriesKey: 'ical:series-1' }) }] }
    })).rejects.toThrow('project_answer_unavailable')
    expect(slack.updateMessage).not.toHaveBeenCalled()
  })
})
