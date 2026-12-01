import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  createRecordingRetentionRuntime,
  HttpRecordingRetentionNoticePublisher
} from '../src/recording-retention-runtime.js'

describe('production recording-retention runtime', () => {
  it('publishes a content-free notice through the authenticated Slack connector boundary', async () => {
    const fetchClient = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messageId: '1.2' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }))
    const publisher = new HttpRecordingRetentionNoticePublisher(
      'http://slack-connector:3100/', 'internal-token', fetchClient
    )

    await expect(publisher.publish({
      channel: '#nesterai-testing',
      noticeId: 'recording-deletion-notice:bot-1:2026-04-15T12:00:00.000Z',
      text: 'Recording bot-1 is scheduled for deletion at 2026-04-15T12:00:00.000Z.'
    })).resolves.toBe('1.2')

    expect(fetchClient).toHaveBeenCalledWith('http://slack-connector:3100/internal/retention-notice', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-token' },
      body: JSON.stringify({
        channel: '#nesterai-testing',
        noticeId: 'recording-deletion-notice:bot-1:2026-04-15T12:00:00.000Z',
        text: 'Recording bot-1 is scheduled for deletion at 2026-04-15T12:00:00.000Z.'
      })
    })
  })

  it('persists proposals and confirmations but has no production deletion executor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'retention-runtime-'))
    const now = new Date('2026-04-14T12:00:00.000Z')
    const runtime = createRecordingRetentionRuntime({
      RECORDING_RETENTION_FILE: join(directory, 'retention.json'),
      SLACK_CONNECTOR_INTERNAL_URL: 'http://slack-connector:3100',
      INTERNAL_API_TOKEN: 'internal-token',
      PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS: 'U_APPROVER'
    }, vi.fn(), () => now)

    await runtime.propose({ recordingId: 'bot-1', endedAt: '2026-01-15T12:00:00.000Z' })

    await expect(runtime.execute({
      recordingId: 'bot-1', operatorId: 'U_APPROVER', operationId: 'delete-1',
      executedAt: '2026-04-15T12:00:00.000Z'
    })).rejects.toThrow('not_authorized_to_execute')
    expect(() => createRecordingRetentionRuntime({})).toThrow(
      'RECORDING_RETENTION_FILE, SLACK_CONNECTOR_INTERNAL_URL, INTERNAL_API_TOKEN and PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS are required'
    )
  })
})
