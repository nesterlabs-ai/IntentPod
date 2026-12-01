import { describe, expect, it } from 'vitest'

import { plannedWhenFilter, resolveWhen, whenFilter } from '../src/when.js'

// A Friday, so week boundaries are unambiguous.
const now = '2026-09-04T09:30:00.000Z'

describe('resolveWhen', () => {
  it('resolves yesterday to that calendar day alone', () => {
    expect(resolveWhen("what happened in yesterday's meeting", now)).toEqual({
      occurredAfter: '2026-09-03T00:00:00.000Z', occurredBefore: '2026-09-04T00:00:00.000Z', phrase: 'yesterday'
    })
  })

  it('resolves today without being shadowed by yesterday', () => {
    expect(resolveWhen('what did we decide today', now)?.phrase).toBe('today')
    expect(resolveWhen("yesterday's decisions, not today's", now)?.phrase).toBe('yesterday')
  })

  it('resolves this week from Monday', () => {
    expect(resolveWhen('what changed this week', now)).toMatchObject({
      occurredAfter: '2026-08-31T00:00:00.000Z', occurredBefore: '2026-09-05T00:00:00.000Z'
    })
  })

  it('resolves last week to the week before, not the trailing seven days', () => {
    expect(resolveWhen('what did we agree last week', now)).toMatchObject({
      occurredAfter: '2026-08-24T00:00:00.000Z', occurredBefore: '2026-08-31T00:00:00.000Z'
    })
  })

  it('resolves an explicit number of days', () => {
    expect(resolveWhen('anything in the last 3 days', now)).toMatchObject({
      occurredAfter: '2026-09-02T00:00:00.000Z', occurredBefore: '2026-09-05T00:00:00.000Z'
    })
  })

  it('resolves an explicit date, which beats a relative phrase', () => {
    expect(resolveWhen('what did we discuss on 2026-09-03', now)).toMatchObject({
      occurredAfter: '2026-09-03T00:00:00.000Z', occurredBefore: '2026-09-04T00:00:00.000Z', phrase: '2026-09-03'
    })
  })

  it('resolves last month across a month boundary', () => {
    expect(resolveWhen('what shipped last month', now)).toMatchObject({
      occurredAfter: '2026-08-01T00:00:00.000Z', occurredBefore: '2026-09-01T00:00:00.000Z'
    })
  })

  it('returns nothing when no date phrase is present', () => {
    expect(resolveWhen('summarise the ExampleRetail kickoff', now)).toBeUndefined()
    expect(whenFilter('who owns the homepage', now)).toBeUndefined()
  })

  it('returns nothing rather than a wrong window for an unusable clock', () => {
    expect(resolveWhen('yesterday', 'not-a-date')).toBeUndefined()
  })

  it('executes planner-selected time meaning without reading the question wording', () => {
    expect(plannedWhenFilter({ timeRange: 'previous_week' }, now)).toEqual({
      occurredAfter: '2026-08-24T00:00:00.000Z', occurredBefore: '2026-08-31T00:00:00.000Z'
    })
    expect(plannedWhenFilter({ lastDays: 3 }, now)).toEqual({
      occurredAfter: '2026-09-02T00:00:00.000Z', occurredBefore: '2026-09-05T00:00:00.000Z'
    })
  })
})
