import { describe, expect, it, vi } from 'vitest'

import { composeBotAlert, isBotAlert } from '../src/bot-alert.js'
import { createSlackConnectorService } from '../src/service.js'
import { InMemoryDeliveryStore } from '../src/slack-events.js'

const missed = {
  botId: 'bot_3rdOHSSsfAlQbBzk', reason: 'never_launched', state: 'scheduled',
  joinAt: '2026-09-25T12:00:00Z', title: 'St. Augustine HR-OPS Platform | Weekly Syncup'
} as const

describe('bot alerts', () => {
  it('tells the operator which meeting was missed, when, and the likely cause', () => {
    const text = composeBotAlert(missed)
    expect(text).toContain('NesterAI did not join *St. Augustine HR-OPS Platform | Weekly Syncup*')
    expect(text).toContain(`<!date^${Date.parse(missed.joinAt) / 1000}^`)
    expect(text).toContain('every bot worker is taken')
    expect(text).toContain('`bot_3rdOHSSsfAlQbBzk`')
  })

  it('says a bot that overstayed is holding a worker the next meeting needs', () => {
    const text = composeBotAlert({ ...missed, reason: 'overstayed', state: 'joined_recording', title: undefined })
    expect(text).toContain('in a meeting since')
    expect(text).toContain('holding a bot worker')
  })

  it('will not let a calendar title ping the channel or forge a link', () => {
    // Titles come from invites that people outside the company write.
    const text = composeBotAlert({ ...missed, title: '<!channel> <https://evil.invalid|sync>' })
    expect(text).not.toContain('<!channel>')
    expect(text).not.toContain('<https://evil.invalid')
  })

  it('accepts only well-formed facts', () => {
    expect(isBotAlert(missed)).toBe(true)
    expect(isBotAlert({ ...missed, reason: 'bored' })).toBe(false)
    expect(isBotAlert({ ...missed, joinAt: 'yesterday' })).toBe(false)
    expect(isBotAlert({ ...missed, botId: 'bot 1; rm' })).toBe(false)
  })

  describe('the internal route', () => {
    const post = async (body: string, botAlert = vi.fn().mockResolvedValue({ messageId: '1.2' }), token = 'internal-token') => {
      const service = createSlackConnectorService({
        host: '127.0.0.1', port: 0, signingSecret: 'test-signing-secret', maxBodyBytes: 100_000,
        appId: 'A1', teamId: 'T1', approvedChannelId: 'C1', internalToken: 'internal-token'
      }, { deliveries: new InMemoryDeliveryStore(), forward: async () => undefined, botAlert })
      const url = await service.start()
      const response = await fetch(`${url}/internal/bot-alert`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': token }, body
      })
      await service.stop()
      return { status: response.status, botAlert }
    }

    it('delivers an alert from the internal caller', async () => {
      const { status, botAlert } = await post(JSON.stringify(missed))
      expect(status).toBe(200)
      expect(botAlert).toHaveBeenCalledWith(missed)
    })

    it('refuses one without the internal token', async () => {
      const { status, botAlert } = await post(JSON.stringify(missed), undefined, 'wrong')
      expect(status).toBe(401)
      expect(botAlert).not.toHaveBeenCalled()
    })

    it('reports a Slack failure as undelivered, not as a bad request, so the sender retries', async () => {
      const { status } = await post(JSON.stringify(missed), vi.fn().mockRejectedValue(new Error('slack down')))
      expect(status).toBe(502)
    })

    it('refuses malformed facts', async () => {
      const { status } = await post(JSON.stringify({ ...missed, reason: 'bored' }))
      expect(status).toBe(400)
    })
  })
})
