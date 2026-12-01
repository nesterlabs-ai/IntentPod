import { describe, expect, it } from 'vitest'

import { readTranscriptIntent } from '../src/intent.js'

const lines = (count: number) => Array.from({ length: count }, (_, n) =>
  `${n % 2 === 0 ? 'Sam Ross' : 'Priya Nair'}: ${['we should drop the second GP field', 'I will pick that up by Friday', 'still waiting on the pharmacy sign off'][n % 3]}`
).join('\n')

describe('what someone meant by a message about a transcript', () => {
  it('takes six speaker lines as a transcript whatever the wording', () => {
    expect(readTranscriptIntent(lines(6)).kind).toBe('has-transcript')
  })

  it('takes a short paste when the person says it is a transcript', () => {
    // The bug this was found by: five exchanges is a short meeting, not a
    // non-meeting, and refusing it argues with someone about their own file.
    expect(readTranscriptIntent(`here is the transcript\n${lines(5)}`).kind).toBe('has-transcript')
  })

  it.each([
    'can I give you the transcript of the workshop?',
    'I forgot to add you to our first workshop, could I send you the transcript',
    'do you want the meeting notes from yesterday',
    'shall I paste the transcript here'
  ])('treats "%s" as an offer, not a delivery', (message) => {
    expect(readTranscriptIntent(message).kind).toBe('offering')
  })

  it('does not take the word alone as a transcript', () => {
    expect(readTranscriptIntent('the transcript was useless').kind).toBe('offering')
  })

  it('reads the wording from what was typed, not from what was pasted', () => {
    // A pasted meeting is full of ordinary conversation. Read as if the person
    // had said it, a transcript opening "Shall we walk through the intake form?"
    // was declined as someone asking permission to send one.
    const asksInside = [
      'Sam Ross: Shall we walk through the resident intake form?',
      'Priya Nair: The current one asks for GP details twice.',
      'Sam Ross: Agreed, drop the second.',
      'Priya Nair: I will take that and close it by Friday.',
      'Sam Ross: Anything on the medication list?'
    ].join('\n')

    expect(readTranscriptIntent(`here is the transcript\n${asksInside}`).kind).toBe('has-transcript')
    expect(readTranscriptIntent(asksInside).kind).toBe('unsure')
  })

  it('takes a transcript sent alongside the question that offered it', () => {
    // Someone who asks and pastes in the same breath has still pasted it.
    const body = ['Sam: drop the second field', 'Priya: I will take that', 'Sam: good'].join('\n')

    expect(readTranscriptIntent(`can I give you this transcript?\n${body}`).kind).toBe('has-transcript')
  })

  it('asks about a paste nobody labelled', () => {
    // Three exchanges with no explanation: not a refusal, not an assumption.
    expect(readTranscriptIntent(lines(3)).kind).toBe('unsure')
  })

  it('takes an unlabelled paste when the wording delivers it', () => {
    expect(readTranscriptIntent(`here you go\n${lines(3)}`).kind).toBe('has-transcript')
  })

  it('leaves an ordinary question alone', () => {
    expect(readTranscriptIntent('what did we decide about the intake form?').kind).toBe('none')
  })

  it('leaves a quoted line inside a question alone', () => {
    expect(readTranscriptIntent('Sam said: we should drop the second field — is that still the plan?').kind).toBe('none')
  })

  it('takes long speakerless notes', () => {
    const notes = Array.from({ length: 130 }, (_, n) => `word${n}`).join(' ')
    expect(readTranscriptIntent(notes).kind).toBe('has-transcript')
  })

  it('ignores the mention when reading the message', () => {
    expect(readTranscriptIntent('<@U123>').kind).toBe('none')
  })
})
