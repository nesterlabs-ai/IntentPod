import { describe, expect, it } from 'vitest'

import { parseTranscript } from '../src/index.js'

describe('note-taker formats', () => {
  it('reads Otter, where the speaker and time sit on their own line', () => {
    const parsed = parseTranscript('Sam  0:12\nWe do orientation every Monday.\n\nTaylor  1:45\nAnd the paperwork?')

    expect(parsed.format).toBe('speaker-block')
    expect(parsed.utterances).toEqual([
      { speaker: 'Sam', offsetMs: 12000, text: 'We do orientation every Monday.' },
      { speaker: 'Taylor', offsetMs: 105000, text: 'And the paperwork?' }
    ])
  })

  it('reads Fathom, which parenthesises the time', () => {
    const parsed = parseTranscript('Sam (00:01:23)\nOrientation is Monday.\n\nTaylor (00:02:04)\nUnderstood.')

    expect(parsed.utterances[0]).toEqual({ speaker: 'Sam', offsetMs: 83000, text: 'Orientation is Monday.' })
  })

  it('reads an inline parenthesised time on the same line', () => {
    const parsed = parseTranscript('Sam (00:12): Orientation is Monday.\nTaylor (01:45): Understood.')

    expect(parsed.utterances).toEqual([
      { speaker: 'Sam', offsetMs: 12000, text: 'Orientation is Monday.' },
      { speaker: 'Taylor', offsetMs: 105000, text: 'Understood.' }
    ])
  })

  it('carries speakerless notes as notes rather than inventing who spoke', () => {
    // Granola and Gemini often write prose. It is knowledge without attribution,
    // and forcing it into utterances would attribute it to nobody, loudly.
    const parsed = parseTranscript(
      '# Weekly sync\n\n- Orientation happens every Monday for all new starters\n- Paperwork is due the same day before anyone leaves the building'
    )

    expect(parsed.format).toBe('notes')
    expect(parsed.utterances).toEqual([])
    expect(parsed.notes).toContain('Orientation happens every Monday')
  })

  it('needs two speaker lines before believing the shape', () => {
    // One line ending in something clock-like is a coincidence; two is a format.
    const parsed = parseTranscript('Agenda 3:00\nSome long paragraph of prose that goes on for a while and says a number of things worth keeping.')

    expect(parsed.format).not.toBe('speaker-block')
  })

  it('still reports an unusable file rather than guessing', () => {
    expect(parseTranscript('id,amount\n1,20')).toMatchObject({ format: 'unknown', utterances: [] })
  })
})
