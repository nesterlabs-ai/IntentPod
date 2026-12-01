import { describe, expect, it } from 'vitest'

import { plannedTrackerFilter, trackerFilter } from '../src/tracker-filter.js'

const now = '2026-09-04T09:00:00.000Z'

describe('trackerFilter', () => {
  it('turns an overdue question into a date comparison over unfinished work', () => {
    expect(trackerFilter('what is overdue?', { now })).toEqual({
      kinds: ['issue', 'project'], statusNot: ['Done', 'Cancelled'], dueBefore: '2026-09-04'
    })
  })

  it.each(['anything past due', 'what has slipped', 'which items are late'])('recognises %s', (question) => {
    expect(trackerFilter(question, { now })?.dueBefore).toBe('2026-09-04')
  })

  it('never treats completed work as overdue', () => {
    // Terminal statuses are excluded, so a late-but-finished issue cannot appear.
    expect(trackerFilter('overdue', { now })?.statusNot).toEqual(['Done', 'Cancelled'])
  })

  it.each([
    ['what is still open', 'statusNot'],
    ['what is outstanding before Sep 30', 'statusNot'],
    ['what is Jordan working on', 'statusNot'],
    ['what is left to do', 'statusNot']
  ])('constrains %s to live work', (question) => {
    const filter = trackerFilter(question, { now })
    expect(filter?.statusNot).toEqual(['Done', 'Cancelled'])
    expect(filter?.dueBefore).toBeUndefined()
  })

  it.each(['what is done', 'what have we completed', 'what is finished'])('selects terminal work for %s', (question) => {
    expect(trackerFilter(question, { now })?.status).toEqual(['Done', 'Cancelled'])
  })

  it('selects unowned work, and combines it with a state constraint', () => {
    expect(trackerFilter('which open issues are unassigned', { now })).toEqual({
      kinds: ['issue', 'project'], statusNot: ['Done', 'Cancelled'], assignee: ['unassigned']
    })
  })

  it('falls through to lexical retrieval when no structural constraint is named', () => {
    // Adding a filter to every tracker question would silently narrow ordinary
    // lookups; an unrecognised question must behave exactly as it does today.
    expect(trackerFilter('what is the prerequisites issue about', { now })).toBeUndefined()
    expect(trackerFilter('tell me about RETL-1', { now })).toBeUndefined()
  })

  it('accepts project-configured terminal statuses', () => {
    expect(trackerFilter('what is open', { now, terminalStatuses: ['Shipped'] })?.statusNot).toEqual(['Shipped'])
  })
})

describe('project lifecycle questions', () => {
  it.each([
    'is the project closed and delivered',
    'has the project been delivered?',
    'is the engagement complete',
    'is the D2C deliverable accepted',
    'has this project shipped'
  ])('refuses to answer %s from issue status', (question) => {
    // RETL has four Done issues that are all kickoff admin. Filtering to them
    // would produce "4 of 4 complete" for a project that has not started building.
    expect(trackerFilter(question, { now })).toBeUndefined()
  })

  it('still filters issue-level closure questions', () => {
    expect(trackerFilter('which issues are done', { now })?.status).toEqual(['Done', 'Cancelled'])
  })
})

describe('typed planner constraints', () => {
  it('executes meaning without depending on the request vocabulary', () => {
    expect(plannedTrackerFilter({ due: 'overdue', ownership: 'unassigned' }, { now })).toEqual({
      kinds: ['issue', 'project'], statusNot: ['Done', 'Cancelled'], dueBefore: '2026-09-04', assignee: ['unassigned']
    })
  })

  it('represents assigned work structurally', () => {
    expect(plannedTrackerFilter({ ownership: 'assigned' }, { now })).toEqual({
      kinds: ['issue', 'project'], hasAssignee: true
    })
  })
})
