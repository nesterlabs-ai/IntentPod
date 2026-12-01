import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'
import { readDate } from '@nester/transcript'

import { FilePendingUploadStore, pendingKey, readAnswer } from '../src/transcript-upload.js'

const pending = (over = {}) => ({
  threadTs: '1788.1', channelId: 'C1', workspaceId: 'T1', slackUserId: 'U1',
  content: 'Sam: hello', filename: 'x.vtt', uploadedBy: 'Ava', askedAt: 1000, ...over
})

describe('FilePendingUploadStore', () => {
  let path: string
  beforeEach(async () => { path = join(await mkdtemp(join(tmpdir(), 'pu-')), 'pending.json') })

  it('keeps a transcript across the gap while its details are asked for', async () => {
    // Someone answers four minutes later, or tomorrow. Re-uploading the file
    // should not be the price of that.
    const store = new FilePendingUploadStore(path, () => 1000)
    const key = pendingKey('T1', 'C1', '1788.1')
    await store.put(key, pending())

    expect((await store.get(key))?.content).toBe('Sam: hello')
  })

  it('forgets an upload nobody came back to', async () => {
    let now = 1000
    const store = new FilePendingUploadStore(path, () => now, 60_000)
    await store.put(pendingKey('T1', 'C1', '1788.1'), pending())
    now = 1000 + 61_000

    expect(await store.get(pendingKey('T1', 'C1', '1788.1'))).toBeUndefined()
  })

  it('keeps threads apart', async () => {
    const store = new FilePendingUploadStore(path, () => 1000)
    await store.put(pendingKey('T1', 'C1', 'a'), pending({ content: 'first' }))
    await store.put(pendingKey('T1', 'C1', 'b'), pending({ content: 'second' }))

    expect((await store.get(pendingKey('T1', 'C1', 'a')))?.content).toBe('first')
    expect((await store.get(pendingKey('T1', 'C1', 'b')))?.content).toBe('second')
  })

  it('drops it once ingested', async () => {
    const store = new FilePendingUploadStore(path, () => 1000)
    const key = pendingKey('T1', 'C1', '1788.1')
    await store.put(key, pending())
    await store.remove(key)

    expect(await store.get(key)).toBeUndefined()
  })

  it('does not lose one of two replies arriving together', async () => {
    const store = new FilePendingUploadStore(path, () => 1000)
    await Promise.all([
      store.put(pendingKey('T1', 'C1', 'a'), pending({ content: 'first' })),
      store.put(pendingKey('T1', 'C1', 'b'), pending({ content: 'second' }))
    ])

    expect(await store.get(pendingKey('T1', 'C1', 'a'))).toBeDefined()
    expect(await store.get(pendingKey('T1', 'C1', 'b'))).toBeDefined()
  })
})

describe('readAnswer', () => {
  it('reads the form it asked for', () => {
    expect(readAnswer('title: Weekly delivery sync\ndate: 2026-09-04', readDate))
      .toMatchObject({ title: 'Weekly delivery sync', date: '2026-09-04' })
  })

  it('reads how people actually reply', () => {
    // Told to write `title: X`, someone will write a sentence. Refusing that
    // restarts the loop the asking was meant to end.
    expect(readAnswer('it was the "Intake walkthrough", 4 September 2026', readDate))
      .toMatchObject({ title: 'Intake walkthrough', date: '2026-09-04' })
  })

  it('takes a bare yes as confirmation', () => {
    expect(readAnswer('yes', readDate).confirmed).toBe(true)
    expect(readAnswer('go ahead', readDate).confirmed).toBe(true)
  })

  it('does not take a yes buried in something else as confirmation', () => {
    expect(readAnswer('I think yes is what they said in the meeting', readDate).confirmed).toBeUndefined()
  })

  it('returns nothing usable from an unrelated reply', () => {
    expect(readAnswer('hmm let me check', readDate)).toEqual({})
  })
})

describe('downloading an attachment', () => {
  const client = async (response: Response) => {
    const { SlackClient } = await import('../src/slack-client.js')
    return new SlackClient(
      { botToken: 'xoxb-test', signingSecret: 's'.repeat(16) } as never,
      (async () => response) as unknown as typeof fetch
    )
  }

  it('reads a transcript with the bot token', async () => {
    const slack = await client(new Response('WEBVTT\n\nSam: hi', { status: 200, headers: { 'content-type': 'text/vtt' } }))

    expect(await slack.downloadFile('https://files.slack.com/files-pri/T1-F1/x.vtt')).toContain('WEBVTT')
  })

  it('refuses an HTML body, which is how a missing scope actually looks', async () => {
    // Slack answers an unauthorised file request with a sign-in page rather
    // than an error, so a plausible body can be no file at all.
    const slack = await client(new Response('<html>sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } }))

    await expect(slack.downloadFile('https://files.slack.com/files-pri/T1-F1/x.vtt')).rejects.toThrow('forbidden')
  })

  it('refuses a URL that is not Slack', async () => {
    const slack = await client(new Response('anything', { status: 200 }))

    await expect(slack.downloadFile('https://evil.example.com/x.vtt')).rejects.toThrow('untrusted')
  })
})
