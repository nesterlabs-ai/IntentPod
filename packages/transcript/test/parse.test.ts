import { describe, expect, it } from 'vitest'

import { parseTranscript, readDate } from '../src/index.js'

describe('parseTranscript', () => {
  it('reads WebVTT with speaker tags, joining a sentence split across cues', () => {
    const vtt = [
      'WEBVTT', '',
      '00:00:01.000 --> 00:00:04.000', '<v Sam>We do orientation every Monday,', '',
      '00:00:04.000 --> 00:00:07.000', '<v Sam>regardless of who can attend.', '',
      '00:00:08.000 --> 00:00:11.000', '<v Taylor>And the paperwork?'
    ].join('\n')
    const parsed = parseTranscript(vtt)

    // Caption formats break a sentence every few seconds; without merging, one
    // remark becomes several fragments.
    expect(parsed.format).toBe('vtt')
    expect(parsed.utterances).toEqual([
      { speaker: 'Sam', offsetMs: 1000, text: 'We do orientation every Monday, regardless of who can attend.' },
      { speaker: 'Taylor', offsetMs: 8000, text: 'And the paperwork?' }
    ])
  })

  it('reads SRT with a Name: prefix instead of a tag', () => {
    const srt = ['1', '00:00:02,000 --> 00:00:05,000', 'Jordan: I will send the tracker.', ''].join('\n')

    expect(parseTranscript(srt)).toMatchObject({
      format: 'srt', utterances: [{ speaker: 'Jordan', offsetMs: 2000, text: 'I will send the tracker.' }]
    })
  })

  it('reads plain speaker-labelled text with inline timestamps', () => {
    const text = ['[00:12:34] Alex: Let us start.', '[00:12:40] Jamie: Six week plan.'].join('\n')

    expect(parseTranscript(text)).toMatchObject({
      format: 'labelled',
      utterances: [
        { speaker: 'Alex', offsetMs: 754000, text: 'Let us start.' },
        { speaker: 'Jamie', offsetMs: 760000, text: 'Six week plan.' }
      ]
    })
  })

  it('reads untimed text and says so', () => {
    const parsed = parseTranscript(['Sam: Orientation is Monday.', 'Taylor: Understood.'].join('\n'))

    expect(parsed.untimed).toBe(true)
    expect(parsed.utterances).toHaveLength(2)
  })

  it('does not mistake prose containing a colon for a speaker', () => {
    // "So the plan is: ship on Friday" must not create a speaker called
    // "So the plan is".
    const parsed = parseTranscript(['Sam: So the plan is: ship on Friday'].join('\n'))

    expect(parsed.utterances).toEqual([{ speaker: 'Sam', text: 'So the plan is: ship on Friday' }])
  })

  it('attaches a continuation line to whoever was last speaking', () => {
    const parsed = parseTranscript(['Sam: We hold orientation', 'every single Monday.', 'Taylor: Got it.'].join('\n'))

    expect(parsed.utterances[0]).toEqual({ speaker: 'Sam', text: 'We hold orientation every single Monday.' })
    expect(parsed.utterances).toHaveLength(2)
  })

  it('reads a title and date the file declares', () => {
    const parsed = parseTranscript(['Meeting: Weekly delivery sync', 'Date: 2026-09-04', '', 'Sam: Hello.'].join('\n'))

    expect(parsed).toMatchObject({ title: 'Weekly delivery sync', date: '2026-09-04' })
  })

  it('falls back to Unknown rather than inventing a speaker', () => {
    const vtt = ['WEBVTT', '', '00:00:01.000 --> 00:00:03.000', 'and then we ship.'].join('\n')

    expect(parseTranscript(vtt).utterances[0]!.speaker).toBe('Unknown')
  })

  it('reports an unrecognisable file rather than guessing at it', () => {
    expect(parseTranscript('id,amount\n1,20\n2,30')).toMatchObject({ format: 'unknown', utterances: [] })
  })
})

describe('readDate', () => {
  it.each([
    ['recorded 2026-09-04', '2026-09-04'],
    ['4 September 2026', '2026-09-04'],
    ['Sep 4, 2026', '2026-09-04']
  ])('reads %s', (input, expected) => {
    expect(readDate(input)).toBe(expected)
  })

  it('refuses an ambiguous numeric date rather than guessing the order', () => {
    // 03/04/2026 is April to half the world and March to the other half.
    // Refusing costs one question; guessing costs a wrong date nobody notices.
    expect(readDate('03/04/2026')).toBeUndefined()
  })
})
