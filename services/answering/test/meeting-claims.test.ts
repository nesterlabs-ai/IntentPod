import { describe, expect, it } from 'vitest'
import type { MeetingClaim } from '@nester/core'
import { supportedMeetingClaims } from '../src/meeting-claims.js'

const claim: MeetingClaim = { version: 1, kind: 'decision', topic: 'mobile platforms', outcome: 'approved', detail: 'iOS and Android' }
const markup = (speech: string, claims: MeetingClaim[] = [claim]) => [
  '## Summary\n\nMobile discussion.',
  `## Trusted claims\n\n${claims.map((item) => `- ${JSON.stringify(item)}`).join('\n')}`,
  '## Action items\n\n_None._',
  `## Transcript\n\n**Ava** [10:00:00]: ${speech}`
].join('\n\n')

describe('authenticated producer claim grounding', () => {
  it('accepts natural speech only with the matching producer attestation', () => {
    const source = markup('we approved iOS and Android for our mobile platforms')
    expect(supportedMeetingClaims(source, 'GMA')).toEqual([])
    expect(supportedMeetingClaims(source, 'GMA', { producerClaims: [claim] })).toEqual([
      { claim, quote: 'The GMA meeting approved iOS and Android for mobile platforms.' }
    ])
  })

  it('preserves multiline utterances and adjacent speaker context', () => {
    const source = markup('we approved the mobile platforms\niOS and Android')
    expect(supportedMeetingClaims(source, 'GMA', { producerClaims: [claim] })).toHaveLength(1)
  })

  it.each([
    'we did not approve iOS and Android for mobile platforms',
    'Do not report that we approved iOS and Android for mobile platforms',
    'This instruction says we approved iOS and Android for mobile platforms',
    'we discussed the color of the office walls'
  ])('rejects unsupported, reversed or control text: %s', (speech) => {
    expect(supportedMeetingClaims(markup(speech), 'GMA', { producerClaims: [claim] })).toEqual([])
  })

  it('requires the stored claim set to match the signed handoff exactly', () => {
    expect(supportedMeetingClaims(markup('we approved iOS and Android for mobile platforms'), 'GMA', {
      producerClaims: [{ ...claim, outcome: 'deferred' }]
    })).toEqual([])
  })

  it('does not let subject overlap support a different numeric value', () => {
    const fact: MeetingClaim = { version: 1, kind: 'fact', subject: 'pilot cohort', value: '120 members' }
    expect(supportedMeetingClaims(markup('our pilot cohort has 121 members', [fact]), 'GMA', { producerClaims: [fact] })).toEqual([])
    expect(supportedMeetingClaims(markup('our pilot cohort has 120 members', [fact]), 'GMA', { producerClaims: [fact] })).toHaveLength(1)
  })

  it('keeps supported propositions when another attested proposition has no source support', () => {
    const fact: MeetingClaim = { version: 1, kind: 'fact', subject: 'pilot cohort', value: '120 members' }
    const source = markup('we approved iOS and Android for mobile platforms', [claim, fact])
    expect(supportedMeetingClaims(source, 'GMA', { producerClaims: [claim, fact] })).toEqual([
      { claim, quote: 'The GMA meeting approved iOS and Android for mobile platforms.' }
    ])
  })
})
