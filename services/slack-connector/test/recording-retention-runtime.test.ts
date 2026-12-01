import { describe, expect, it, vi } from 'vitest'

import {
  createRetentionInteractionForwarder,
  createRetentionNoticeHandler
} from '../src/recording-retention-runtime.js'

describe('recording-retention Slack runtime', () => {
  it('posts an explicit confirmation button only to the configured approved channel', async () => {
    const slack = { postMessage: vi.fn().mockResolvedValue('1.2') }
    const handle = createRetentionNoticeHandler(slack, 'C-APPROVED')
    const notice = {
      channel: '#nesterai-testing' as const,
      noticeId: 'recording-deletion-notice:bot-1:2026-04-15T12:00:00.000Z',
      text: 'Recording bot-1 is scheduled for deletion at 2026-04-15T12:00:00.000Z.'
    }

    await expect(handle(notice)).resolves.toEqual({ messageId: '1.2' })

    expect(slack.postMessage).toHaveBeenCalledWith(
      'C-APPROVED',
      notice.text,
      [
        { type: 'section', text: { type: 'mrkdwn', text: notice.text } },
        {
          type: 'actions',
          elements: [{
            type: 'button', style: 'danger', action_id: 'recording_retention_confirm',
            text: { type: 'plain_text', text: 'Confirm scheduled deletion' },
            value: notice.noticeId,
            confirm: {
              title: { type: 'plain_text', text: 'Confirm scheduled deletion?' },
              text: { type: 'mrkdwn', text: 'This records authorization only. Deletion still requires a separate operator action.' },
              confirm: { type: 'plain_text', text: 'Confirm' },
              deny: { type: 'plain_text', text: 'Cancel' }
            }
          }]
        }
      ],
      undefined,
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    )
  })

  it('forwards a verified confirmation actor to the authenticated ingest boundary and settles the message', async () => {
    const fetchClient = vi.fn().mockResolvedValue(new Response(JSON.stringify({ proposal: { status: 'confirmed' } }), {
      status: 200
    }))
    const slack = { updateMessage: vi.fn().mockResolvedValue(undefined) }
    const forward = createRetentionInteractionForwarder({
      meetingIngestUrl: 'http://meeting-ingest:3000', internalToken: 'internal-token', fetchClient, slack,
      now: () => new Date('2026-04-14T12:00:00.000Z')
    })
    const payload = {
      user: { id: 'U_APPROVER' }, channel: { id: 'C-APPROVED' }, message: { ts: '1.2' },
      actions: [{
        action_id: 'recording_retention_confirm',
        value: 'recording-deletion-notice:bot-1:2026-04-15T12:00:00.000Z'
      }]
    }

    await forward({ kind: 'interaction', interactionId: 'Tr1', payload })

    expect(fetchClient).toHaveBeenCalledWith('http://meeting-ingest:3000/internal/retention/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': 'internal-token' },
      body: JSON.stringify({
        recordingId: 'bot-1', confirmedBy: 'U_APPROVER', interactionId: 'Tr1',
        confirmedAt: '2026-04-14T12:00:00.000Z'
      })
    })
    expect(slack.updateMessage).toHaveBeenCalledWith(
      'C-APPROVED', '1.2', 'Scheduled deletion authorization recorded for bot-1.', []
    )
  })
})
