import { describe, expect, it } from 'vitest'

import { reconcile, type Observation } from '../src/authority.js'
import { extractIssueObservations } from '../src/meeting-observations.js'

const said = (text: string, ts = '2026-09-09T15:00:00.000Z') => ({ speaker: 'Jordan Rivera', ts, text })
const extract = (...texts: string[]): Observation[] => extractIssueObservations({
  utterances: texts.map((text) => said(text)), identifierPrefixes: ['RETL'], meetingId: 'bot_x'
})

describe('extractIssueObservations', () => {
  it('records a closure stated against an explicit identifier', () => {
    expect(extract('yeah RETL-3 is done, we closed it Friday')).toMatchObject([{
      entityId: 'issue:RETL-3', claimType: 'issue.status', value: 'Done', source: 'meeting'
    }])
  })

  it('resolves nothing from an unidentified reference', () => {
    // "that prerequisites thing" is exactly the guess that would attach an
    // observation to the wrong issue.
    expect(extract('that prerequisites thing we discussed is done now')).toEqual([])
  })

  it('ignores identifiers from other projects', () => {
    expect(extract('GMA-4 is done')).toEqual([])
  })

  it.each([
    "i don't think RETL-3 is done",
    'is RETL-3 done?',
    'RETL-3 should be done by Friday',
    'we need to get RETL-3 finished',
    'RETL-3 is not done yet',
    'maybe RETL-3 is complete'
  ])('records nothing for hedged or negated speech: %s', (text) => {
    expect(extract(text)).toEqual([])
  })

  it('records nothing when an identifier appears without a state', () => {
    expect(extract('we should talk about RETL-3 next week')).toEqual([])
  })

  it.each([
    ['RETL-2 is blocked on content', 'Blocked'],
    ['RETL-2 is in progress', 'In Progress'],
    ['RETL-2 was cancelled', 'Cancelled']
  ])('maps %s', (text, value) => {
    expect(extract(text)[0]).toMatchObject({ value })
  })

  it('applies one statement to every issue it names', () => {
    expect(extract('RETL-1 and RETL-2 are both done').map(({ entityId }) => entityId))
      .toEqual(['issue:RETL-1', 'issue:RETL-2'])
  })

  it('carries the quote and a locator back to the utterance', () => {
    expect(extract('RETL-3 is done')[0]).toMatchObject({
      quote: 'Jordan Rivera: RETL-3 is done', evidenceId: 'meeting:bot_x:utterance:0'
    })
  })

  it('feeds the authority engine to produce the stale-record answer', () => {
    const tracker: Observation = {
      entityId: 'issue:RETL-3', claimType: 'issue.status', value: 'Todo',
      source: 'tracker', observedAt: '2026-09-02T00:00:00.000Z'
    }
    const [claim] = reconcile([tracker, ...extract('RETL-3 is done, we closed it Friday')])

    expect(claim).toMatchObject({ state: 'contested', value: 'Todo' })
    expect(claim!.disagreements[0]).toMatchObject({ value: 'Done', source: 'meeting' })
  })
})
