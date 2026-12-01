import { describe, expect, it } from 'vitest'

import { readSpokenDate, readSpokenTime } from '../src/when-said.js'

// Monday 2026-09-07, the day the real failure happened.
const MONDAY = Date.parse('2026-09-07T12:00:00Z')

describe('a date as somebody actually wrote it', () => {
  it.each([
    ['Meeting held on last Friday, 8:30pm', '2026-09-04'],
    ['there was a workshop last week friday', '2026-09-04'],
    ['we met on Friday', '2026-09-04'],
    ['yesterday', '2026-09-06'],
    ['today', '2026-09-07'],
    ['Date: Sep 4', '2026-09-04'],
    ['Date: September 4th', '2026-09-04'],
    ['4 Sep', '2026-09-04'],
    ['Sept. 4', '2026-09-04']
  ])('reads "%s" as %s', (message, expected) => {
    expect(readSpokenDate(message, MONDAY)).toBe(expected)
  })

  it('never dates a meeting into the future', () => {
    // "Dec 20" said in September means last December, not one still to come.
    expect(readSpokenDate('Dec 20', MONDAY)).toBe('2025-12-20')
  })

  it('reads a weekday as the last one, never today', () => {
    // Said on a Monday, "we met on Monday" means the Monday before.
    expect(readSpokenDate('we met on Monday', MONDAY)).toBe('2026-08-31')
  })

  it('leaves an ambiguous numeric date alone', () => {
    // 03/04/2026 is two different days depending on where you live. Asking
    // costs one message; guessing costs a wrong date nobody notices.
    expect(readSpokenDate('03/04/2026', MONDAY)).toBeUndefined()
  })

  it('finds nothing in a message that names no day', () => {
    expect(readSpokenDate('here is the transcript', MONDAY)).toBeUndefined()
  })

  it('resolves the same message the same way twice', () => {
    expect(readSpokenDate('last Friday', MONDAY)).toBe(readSpokenDate('last Friday', MONDAY))
  })
})

describe('a start time as somebody actually wrote it', () => {
  it.each([
    ['Meeting held on last Friday, 8:30pm', '20:30:00'],
    ['started at 8 pm', '20:00:00'],
    ['9:05am', '09:05:00'],
    ['12:00am', '00:00:00'],
    ['12:30pm', '12:30:00'],
    ['at 20:30', '20:30:00'],
    ['14:05:30', '14:05:30']
  ])('reads "%s" as %s', (message, expected) => {
    expect(readSpokenTime(message)).toBe(expected)
  })

  it('does not invent a time from a bare number', () => {
    expect(readSpokenTime('workshop 1')).toBeUndefined()
    expect(readSpokenTime('830')).toBeUndefined()
  })

  it('rejects an impossible clock reading', () => {
    expect(readSpokenTime('at 19pm')).toBeUndefined()
  })
})

describe('synthetic workshop header regression', () => {
  it('identifies itself completely, so nobody is asked anything', async () => {
    // Reproduces the colon-label and month/day parsing failures with synthetic
    // workshop text and fictional attendees.
    const { parseTranscript } = await import('../src/parse.js')
    const { identifyMeeting, missingFields } = await import('../src/identify.js')
    const file = [
      'Meeting Title: Workshop 1: Storefront Service & Customer Journey - Studio & Example Retail',
      'Date: Sep 4',
      'Meeting participants: Jamie Reed, TAYLOR JAMES, Casey',
      '',
      'Transcript:',
      'Me: Hello Riley. Is the sample storefront ready?',
      'Them: Ready for the prototype review.',
      'Me: Shall we walk through the journey?',
      'Them: Yes, lets start there.',
      'Me: Good.',
      'Them: Agreed.'
    ].join('\n')

    const identity = identifyMeeting({
      parsed: parseTranscript(file), filename: 'Untitled', now: MONDAY
    })

    expect(identity.title).toBe('Workshop 1: Storefront Service & Customer Journey - Studio & Example Retail')
    expect(identity.date).toBe('2026-09-04')
    expect(missingFields(identity)).toEqual([])
  })

  it('takes the date and the time from how he answered', async () => {
    const { parseTranscript } = await import('../src/parse.js')
    const { identifyMeeting } = await import('../src/identify.js')
    const identity = identifyMeeting({
      parsed: parseTranscript(['A: one', 'B: two', 'A: three'].join('\n')),
      filename: 'Untitled',
      message: 'Meeting held on last Friday, 8:30pm',
      now: MONDAY
    })

    expect(identity.date).toBe('2026-09-04')
    // With a start time the document shows real clock times rather than order.
    expect(identity.startTime).toBe('20:30:00')
  })
})
