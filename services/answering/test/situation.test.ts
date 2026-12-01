import { describe, expect, it, vi } from 'vitest'

import { composeSituation, renderSituation } from '../src/situation.js'

const unlinked = {
  request: 'answer that here',
  because: 'this channel is not linked to a Space project yet',
  next: 'Anyone on the project can link it with `@NesterAI link <PROJECT>`.'
}

describe('renderSituation', () => {
  it('reads as a reply, not an error code', () => {
    expect(renderSituation(unlinked)).toBe(
      'This channel is not linked to a Space project yet, so I could not answer that here.'
      + ' Anyone on the project can link it with `@NesterAI link <PROJECT>`.')
  })

  it('reports success as success rather than as a blocked request', () => {
    expect(renderSituation({ request: 'write that up', done: 'I have written it up.', next: 'Ask me about it.' }))
      .toBe('I have written it up. Ask me about it.')
  })
})

describe('composeSituation', () => {
  it('prefers the composed reply', async () => {
    const model = { compose: vi.fn().mockResolvedValue('Hey — the transcript is fine, the channel just is not linked yet.') }

    expect(await composeSituation(unlinked, { model })).toContain('the channel just is not linked')
  })

  it('gives the model the thread, so the reply answers what was actually asked', async () => {
    const model = { compose: vi.fn().mockResolvedValue('ok') }
    await composeSituation(unlinked, { model, recent: ['can I send you a transcript?'] })

    expect(model.compose.mock.calls[0]![1]).toEqual(['can I send you a transcript?'])
  })

  it('falls back rather than going silent when the model fails', async () => {
    const model = { compose: vi.fn().mockRejectedValue(new Error('503')) }

    expect(await composeSituation(unlinked, { model })).toBe(renderSituation(unlinked))
  })

  it('rejects a reply that invents a command', async () => {
    // Sending someone to `@NesterAI link RETL` when nobody said RETL files
    // their meeting into the wrong project, confidently.
    const model = { compose: vi.fn().mockResolvedValue('Run `@NesterAI link RETL` to fix it.') }

    expect(await composeSituation(unlinked, { model })).toBe(renderSituation(unlinked))
  })

  it('keeps a reply that quotes a command it was given', async () => {
    const model = { compose: vi.fn().mockResolvedValue('Not linked yet — try `@NesterAI link <PROJECT>`.') }

    expect(await composeSituation(unlinked, { model })).toContain('@NesterAI link <PROJECT>')
  })

  it('uses the caller’s own sentence as the floor when it has a better one', async () => {
    const model = { compose: vi.fn().mockRejectedValue(new Error('nope')) }

    expect(await composeSituation(unlinked, { model, fallback: 'I understand — uploads are not on yet.' }))
      .toBe('I understand — uploads are not on yet.')
  })

  it('says the facts when there is no model at all', async () => {
    expect(await composeSituation(unlinked)).toBe(renderSituation(unlinked))
  })
})

describe('a reply may not contradict the fact it was given', () => {
  it('rejects cheerfulness where there is a blocker', async () => {
    // Verbatim from the first live run: told the channel was not linked, the
    // model reported the blocker and then announced nothing was blocking it.
    const model = { compose: vi.fn().mockResolvedValue(
      'You wanted that transcript filed. Good news: nothing is blocking it now. Have someone link the channel.') }

    expect(await composeSituation(unlinked, { model })).toBe(renderSituation(unlinked))
  })

  it('leaves good news alone when the news really is good', async () => {
    const done = { request: 'write that up', done: 'I have written it up.', next: 'Ask me about it.' }
    const model = { compose: vi.fn().mockResolvedValue('Done — good news, it is written up. Ask me about it.') }

    expect(await composeSituation(done, { model })).toContain('good news')
  })
})
