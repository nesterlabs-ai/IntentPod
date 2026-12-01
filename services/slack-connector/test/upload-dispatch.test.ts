import { createHmac } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSlackConnectorService } from '../src/service.js'
import { InMemoryDeliveryStore } from '../src/slack-events.js'

const services: Array<{ stop(): Promise<void> }> = []
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())) })

const config = {
  host: '127.0.0.1', port: 0, signingSecret: 'test-signing-secret', maxBodyBytes: 100_000,
  appId: 'A1', teamId: 'T1', approvedChannelId: 'C1'
} as const

function signed(body: string) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  return {
    'content-type': 'application/json',
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': `v0=${createHmac('sha256', 'test-signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`
  }
}

async function waitFor(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { assertion(); return } catch { await new Promise((resolve) => setTimeout(resolve, 5)) }
  }
  assertion()
}

const mention = (event: Record<string, unknown>, eventId: string) => JSON.stringify({
  type: 'event_callback', event_id: eventId, api_app_id: 'A1', team_id: 'T1',
  event: { type: 'app_mention', user: 'U1', channel: 'C1', channel_type: 'channel', ts: '1900.100', ...event }
})

describe('a transcript and a question arrive the same way', () => {
  const start = async (handle: ReturnType<typeof vi.fn>, answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'ok', citations: [] })) => {
    const owned = new Set<string>()
    const service = createSlackConnectorService(config, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      ownedThreads: {
        has: async (w: string, c: string, t: string) => owned.has(`${w}:${c}:${t}`),
        add: async (w: string, c: string, t: string) => { owned.add(`${w}:${c}:${t}`) }
      },
      uploads: { handle },
      qa: { answerQuestion, postReply: vi.fn().mockResolvedValue(undefined) }
    })
    services.push(service)
    return { url: await service.start(), owned, answerQuestion }
  }

  it('listens to the thread after inviting someone to paste a transcript into it', async () => {
    // The live failure: NesterAI answered "paste the transcript in this thread
    // or attach the file", did not claim the thread, and the transcript posted
    // in reply — a real one, 69,957 bytes — never reached it. An invitation the
    // connector cannot keep is worse than a refusal.
    const handle = vi.fn().mockResolvedValue('not-mine')
    const answerQuestion = vi.fn().mockResolvedValue({
      status: 'unsupported', expectsReply: true, citations: [],
      answer: 'I can do that. Paste it in this thread or attach the file.'
    })
    const { url, owned } = await start(handle, answerQuestion)
    const body = mention({ text: '<@BOT> can I give you a transcript?' }, 'Ev-INVITE')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(owned.has('T1:C1:1900.100')).toBe(true) })
  })

  it('keeps the thread even after a refusal, because nobody re-tags a bot mid-conversation', async () => {
    const handle = vi.fn().mockResolvedValue('not-mine')
    const answerQuestion = vi.fn().mockResolvedValue({
      status: 'unsupported', citations: [], answer: 'I cannot schedule meetings.'
    })
    const { url, owned } = await start(handle, answerQuestion)
    const body = mention({ text: '<@BOT> book me a meeting' }, 'Ev-NOINVITE')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(answerQuestion).toHaveBeenCalled() })
    expect(owned.has('T1:C1:1900.100')).toBe(true)
  })

  it('answers a mention in an owned thread exactly once', async () => {
    // Slack delivers one message twice when it mentions the bot in a channel
    // the bot is in: as app_mention and as message.groups, different event ids,
    // same ts. Claiming per event id let both through and the identical reply
    // was posted twice, 186ms apart, in a live client channel.
    const handle = vi.fn().mockResolvedValue('not-mine')
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'ok', citations: [] })
    const { url, owned } = await start(handle, answerQuestion)
    owned.add('T1:C1:1900.000')

    const shared = { user: 'U1', channel: 'C1', ts: '1900.100', thread_ts: '1900.000', text: '<@BOT> anything else?' }
    const asMention = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-AS-MENTION', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'app_mention', channel_type: 'channel', ...shared }
    })
    const asMessage = JSON.stringify({
      type: 'event_callback', event_id: 'Ev-AS-MESSAGE', api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'group', ...shared }
    })

    await Promise.all([
      fetch(`${url}/slack/events`, { method: 'POST', headers: signed(asMention), body: asMention }),
      fetch(`${url}/slack/events`, { method: 'POST', headers: signed(asMessage), body: asMessage })
    ])

    await waitFor(() => { expect(answerQuestion).toHaveBeenCalled() })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(answerQuestion).toHaveBeenCalledTimes(1)
  })

  it('stays out of a message in its thread that is addressed to someone else', async () => {
    // It now listens to every thread it has spoken in, so it has to tell "@Priya
    // can you check?" from a message meant for it. Otherwise it answers two
    // colleagues talking past it.
    const handle = vi.fn().mockResolvedValue('not-mine')
    const answerQuestion = vi.fn().mockResolvedValue({ status: 'answered', answer: 'ok', citations: [] })
    const owned = new Set<string>(['T1:C1:1900.000'])
    const service = createSlackConnectorService({ ...config, botUserId: 'UBOT' }, {
      deliveries: new InMemoryDeliveryStore(), forward: async () => undefined,
      ownedThreads: {
        has: async (w: string, c: string, t: string) => owned.has(`${w}:${c}:${t}`),
        add: async (w: string, c: string, t: string) => { owned.add(`${w}:${c}:${t}`) }
      },
      uploads: { handle },
      qa: { answerQuestion, postReply: vi.fn().mockResolvedValue(undefined) }
    })
    services.push(service)
    const url = await service.start()
    const reply = (text: string, id: string) => JSON.stringify({
      type: 'event_callback', event_id: id, api_app_id: 'A1', team_id: 'T1',
      event: { type: 'message', channel_type: 'group', user: 'U1', channel: 'C1', ts: `1900.${id}`, thread_ts: '1900.000', text }
    })

    const forPriya = reply('<@UPRIYA> can you check this?', '101')
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(forPriya), body: forPriya })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(answerQuestion).not.toHaveBeenCalled()

    const forNobody = reply('when was that decided?', '102')
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(forNobody), body: forNobody })
    await waitFor(() => { expect(answerQuestion).toHaveBeenCalledTimes(1) })

    const forBoth = reply('<@UBOT> and <@UPRIYA> — thoughts?', '103')
    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(forBoth), body: forBoth })
    await waitFor(() => { expect(answerQuestion).toHaveBeenCalledTimes(2) })
  })

  it('offers an attached file to the upload path', async () => {
    const handle = vi.fn().mockResolvedValue('done')
    const { url } = await start(handle)
    const body = mention({
      text: '<@BOT> here is the workshop',
      files: [{ name: 'workshop.txt', url_private: 'https://files.slack.com/f1', mimetype: 'text/plain' }]
    }, 'Ev-FILE')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => {
      expect(handle).toHaveBeenCalledWith(expect.objectContaining({
        channelId: 'C1', threadTs: '1900.100',
        files: [{ name: 'workshop.txt', urlPrivate: 'https://files.slack.com/f1', mimetype: 'text/plain' }]
      }))
    })
  })

  it('takes a mention that is only a file, with nothing typed', async () => {
    // "@NesterAI" plus the transcript is a complete request. Requiring words
    // alongside it would drop the commonest way someone sends one.
    const handle = vi.fn().mockResolvedValue('done')
    const { url } = await start(handle)
    const body = mention({ text: '<@BOT>', files: [{ name: 't.txt', url_private: 'https://files.slack.com/f2' }] }, 'Ev-BARE')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(handle).toHaveBeenCalled() })
  })

  it('answers an ordinary question, and does not let the upload path swallow it', async () => {
    const handle = vi.fn().mockResolvedValue('not-mine')
    const { url, answerQuestion } = await start(handle)
    const body = mention({ text: '<@BOT> what did we decide?' }, 'Ev-QUESTION')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(answerQuestion).toHaveBeenCalled() })
  })

  it('listens to the thread after asking a question about the upload', async () => {
    // The reply naming the meeting will not mention the bot, so the thread has
    // to be owned or the answer never arrives.
    const handle = vi.fn().mockResolvedValue('awaiting')
    const { url, owned } = await start(handle)
    const body = mention({ text: '<@BOT> transcript attached', files: [{ name: 't.txt', url_private: 'https://files.slack.com/f3' }] }, 'Ev-AWAIT')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(owned.has('T1:C1:1900.100')).toBe(true) })
  })

  it('does not keep the thread when the exchange is over', async () => {
    const handle = vi.fn().mockResolvedValue('done')
    const { url, owned } = await start(handle)
    const body = mention({ text: '<@BOT> transcript', files: [{ name: 't.txt', url_private: 'https://files.slack.com/f4' }] }, 'Ev-DONE')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(handle).toHaveBeenCalled() })
    expect(owned.has('T1:C1:1900.100')).toBe(false)
  })

  it('still answers when the upload path throws, rather than going silent', async () => {
    const handle = vi.fn().mockRejectedValue(new Error('meeting-ingest unreachable'))
    const { url, answerQuestion } = await start(handle)
    const body = mention({ text: '<@BOT> here is the transcript' }, 'Ev-BROKEN')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(answerQuestion).toHaveBeenCalled() })
  })

  it('ignores a file with no downloadable url', async () => {
    const handle = vi.fn().mockResolvedValue('not-mine')
    const { url } = await start(handle)
    const body = mention({ text: '<@BOT> look', files: [{ name: 'ghost.txt' }] }, 'Ev-GHOST')

    await fetch(`${url}/slack/events`, { method: 'POST', headers: signed(body), body })

    await waitFor(() => { expect(handle).toHaveBeenCalledWith(expect.objectContaining({ files: [] })) })
  })
})
