import { describe, expect, it } from 'vitest'
import { claimGroundedInUtterances, isMeetingClaim, type MeetingClaim } from '../src/meeting-claims.js'

const lines = (...texts: string[]) => texts.map((text) => ({ text }))

describe('claimGroundedInUtterances', () => {
  const cadence: MeetingClaim = {
    version: 1, kind: 'decision', topic: 'Cadence for reviews', outcome: 'deferred',
    detail: 'Review cycles occur on Tuesdays with feedback incorporated by Wednesdays.'
  }

  it('grounds a claim in the spoken line it paraphrases, across plural and tense', () => {
    // Real speech: no punctuation, different word forms. The previous contract
    // demanded a generated sentence nobody has ever said.
    expect(claimGroundedInUtterances(cadence, 0, lines(
      'you can see the cadence tuesday we review wednesday we get take the incorporate the'
    ))).toBe(true)
  })

  it('rejects a claim cited against an unrelated line', () => {
    expect(claimGroundedInUtterances(cadence, 0, lines(
      'i think the homepage should speak to investors and visionaries'
    ))).toBe(false)
  })

  it('reads one line either side, because a sentence can run across turns', () => {
    expect(claimGroundedInUtterances(cadence, 1, lines(
      'the cadence is tuesday we review', 'right', 'wednesday we incorporate the feedback'
    ))).toBe(true)
  })

  it('rejects an out-of-range citation instead of throwing', () => {
    expect(claimGroundedInUtterances(cadence, 99, lines('anything'))).toBe(false)
    expect(claimGroundedInUtterances(cadence, -1, lines('anything'))).toBe(false)
  })

  it('refuses an approval drawn from a negated line', () => {
    // Citation alone cannot catch this: every word of the claim appears in the
    // line that denies it.
    const approved: MeetingClaim = {
      version: 1, kind: 'decision', topic: 'mobile platforms', outcome: 'approved', detail: 'iOS and Android'
    }
    expect(claimGroundedInUtterances(approved, 0, lines(
      'we did not approve iOS and Android for mobile platforms'
    ))).toBe(false)
  })

  it('allows a deferred decision whose own wording is negative', () => {
    const deferred: MeetingClaim = {
      version: 1, kind: 'decision', topic: 'D2C landing page', outcome: 'deferred',
      detail: 'landing page kept in stealth and not linked from the main website until January'
    }
    expect(isMeetingClaim(deferred)).toBe(true)
    expect(claimGroundedInUtterances(deferred, 0, lines(
      'until january we will keep the d2c offer on the main page in stealth with no landing page link from the website'
    ))).toBe(true)
  })
})
