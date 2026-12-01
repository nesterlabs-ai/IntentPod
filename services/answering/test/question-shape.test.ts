import { describe, expect, it } from 'vitest'

import { matchesArticleKind, resolveQuestionShape } from '../src/question-shape.js'

const now = '2026-09-04T21:47:00.000Z'
const shape = (question: string) => resolveQuestionShape(question, { now })

describe('resolveQuestionShape', () => {
  it.each([
    'brief me before the meeting',
    'can you brief me up about the last meeting and current project status',
    'catch me up',
    'prepare me for tomorrow',
    'what is the current status',
    'where do we stand',
    'how is the project going'
  ])('treats "%s" as a briefing, not a search', (question) => {
    // A briefing is assembled from the whole cell; no single article answers it.
    expect(shape(question).shape).toBe('briefing')
  })

  it('prefers briefing over the meeting and asker signals it also contains', () => {
    const result = shape('brief me before the meeting')

    expect(result.shape).toBe('briefing')
    expect(result.articleKinds).toContain('meetings')
  })

  it.each(['what is pending on me', 'what are my action items', 'what did i commit to', 'what is assigned to me'])(
    'treats "%s" as personal', (question) => {
      expect(shape(question)).toMatchObject({ shape: 'personal', aboutAsker: true })
    })

  it('does not treat "we" as the asker', () => {
    // Otherwise every project question becomes a question about one person.
    expect(shape('what did we decide about the landing page')).toMatchObject({ shape: 'lookup', aboutAsker: false })
  })

  it('carries a date window so a temporal question can retrieve, not just narrow', () => {
    expect(shape("summarise today's meeting").filter).toMatchObject({
      occurredAfter: '2026-09-04T00:00:00.000Z', occurredBefore: '2026-09-05T00:00:00.000Z'
    })
  })

  it('combines a date window with a status constraint', () => {
    const result = shape('what is still open from last week')

    expect(result.filter?.statusNot).toEqual(['Done', 'Cancelled'])
    expect(result.filter?.occurredAfter).toBe('2026-08-24T00:00:00.000Z')
  })

  it('identifies which article kinds a question is after', () => {
    expect(shape('what did we decide').articleKinds).toEqual(['decisions'])
    expect(shape('when is the design system due').articleKinds).toContain('milestones')
    expect(shape('summarise the kickoff call').articleKinds).toContain('meetings')
  })

  it('leaves an ordinary lookup unconstrained rather than inventing a filter', () => {
    const result = shape('what is the design system')

    expect(result.shape).toBe('lookup')
    expect(result.filter).toBeUndefined()
  })
})

describe('matchesArticleKind', () => {
  it('accepts everything when the question named no kind', () => {
    expect(matchesArticleKind('wiki:WEB/decisions/a.md', [])).toBe(true)
  })

  it('keeps only the kinds asked for', () => {
    expect(matchesArticleKind('wiki:WEB/meetings/2026-09-04-meeting.md', ['meetings'])).toBe(true)
    expect(matchesArticleKind('wiki:WEB/decisions/a.md', ['meetings'])).toBe(false)
  })
})

describe('personal questions need a resolvable identity', () => {
  it('recognises the shape even when the name cannot be resolved', () => {
    // The shape is recognised so the gap is visible; the graph then declines to
    // answer rather than answering for the wrong person.
    expect(shape('what is pending on me')).toMatchObject({ shape: 'personal', aboutAsker: true })
  })

  it('defaults a personal question to unfinished work', () => {
    // "What is on me" means what is outstanding, not everything ever assigned.
    const result = shape('what is on me')
    expect(result.shape).toBe('personal')
    expect(result.filter?.status).toBeUndefined()
  })

  it('keeps an explicit state constraint when the asker gives one', () => {
    expect(shape('what have i completed').filter?.status).toEqual(['Done', 'Cancelled'])
  })
})

describe('ordinal recency', () => {
  it.each([
    'summarise last meeting',
    'what happened in the latest call',
    'brief me on the most recent session',
    'the previous standup'
  ])('recognises "%s" as asking for the newest of its kind', (question) => {
    // Not a calendar window: "last meeting" means the newest one, whenever it was.
    expect(shape(question).mostRecentOfKind).toBe('meetings')
  })

  it('does not fire on a plain mention of a meeting', () => {
    expect(shape('what was decided in the kickoff meeting').mostRecentOfKind).toBeUndefined()
  })

  it('does not confuse "last week" with "last meeting"', () => {
    const week = shape('what changed last week')
    expect(week.mostRecentOfKind).toBeUndefined()
    expect(week.filter?.occurredAfter).toBeDefined()
  })
})
