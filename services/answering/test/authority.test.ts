import { describe, expect, it } from 'vitest'

import { DEFAULT_AUTHORITY, describeConflict, reconcile, type Observation } from '../src/authority.js'

const trackerOpen: Observation = {
  entityId: 'issue:RETL-3', claimType: 'issue.status', value: 'Todo',
  source: 'tracker', observedAt: '2026-09-02T00:00:00.000Z', evidenceId: 'huly:issue:3'
}
const jordanSaysDone: Observation = {
  entityId: 'issue:RETL-3', claimType: 'issue.status', value: 'Done',
  source: 'meeting', observedAt: '2026-09-09T15:00:00.000Z', quote: 'that one is done, we closed it Friday'
}

describe('reconcile', () => {
  it('keeps the system of record current while surfacing a newer disagreement', () => {
    // A workshop remark is evidence the tracker is stale, never a state change.
    const [claim] = reconcile([trackerOpen, jordanSaysDone])

    expect(claim).toMatchObject({ state: 'contested', value: 'Todo' })
    expect(claim!.observation.source).toBe('tracker')
    expect(claim!.disagreements).toEqual([jordanSaysDone])
  })

  it('never lets an advisory source rewrite the record', () => {
    expect(reconcile([trackerOpen, jordanSaysDone])[0]!.value).not.toBe('Done')
  })

  it('says what a reader should do about the drift', () => {
    expect(describeConflict(reconcile([trackerOpen, jordanSaysDone])[0]!))
      .toBe('tracker shows Todo as of 2026-09-02; meeting on 2026-09-09 indicates Done. The tracker record looks stale.')
  })

  it('is not contested when the advisory source agrees', () => {
    const agrees: Observation = { ...jordanSaysDone, value: 'todo' }
    const [claim] = reconcile([trackerOpen, agrees])

    expect(claim!.state).toBe('current')
    expect(claim!.disagreements).toEqual([])
  })

  it('is not contested when the disagreement predates the record', () => {
    // Tracker was updated after the meeting, so the meeting is simply out of date.
    const earlier: Observation = { ...jordanSaysDone, observedAt: '2026-08-01T00:00:00.000Z' }

    expect(reconcile([trackerOpen, earlier])[0]!.state).toBe('current')
  })

  it('marks an advisory-only assertion proposed rather than fact', () => {
    const [claim] = reconcile([jordanSaysDone])

    expect(claim).toMatchObject({ state: 'proposed', value: 'Done' })
    expect(describeConflict(claim!)).toBeUndefined()
  })

  it('supersedes an earlier assertion from the same source', () => {
    const older: Observation = { ...trackerOpen, value: 'Backlog', observedAt: '2026-08-20T00:00:00.000Z' }
    const [claim] = reconcile([older, trackerOpen])

    expect(claim!.value).toBe('Todo')
    expect(claim!.superseded).toEqual([older])
  })

  it('gives the meeting authority over decisions and the document over the spec', () => {
    const decided: Observation = {
      entityId: 'decision:stealth', claimType: 'decision', value: 'stealth until January',
      source: 'meeting', observedAt: '2026-09-03T00:00:00.000Z'
    }
    const docSays: Observation = { ...decided, source: 'document', value: 'stealth until March', observedAt: '2026-09-05T00:00:00.000Z' }
    const [claim] = reconcile([decided, docSays])

    expect(claim).toMatchObject({ state: 'contested', value: 'stealth until January' })
    expect(DEFAULT_AUTHORITY['spec.content']!.authority).toBe('document')
  })

  it('reconciles each entity and property independently', () => {
    const assignee: Observation = {
      entityId: 'issue:RETL-3', claimType: 'issue.assignee', value: 'Jordan Rivera',
      source: 'tracker', observedAt: '2026-09-02T00:00:00.000Z'
    }

    expect(reconcile([trackerOpen, jordanSaysDone, assignee]).map(({ claimType, state }) => ({ claimType, state })))
      .toEqual([{ claimType: 'issue.assignee', state: 'current' }, { claimType: 'issue.status', state: 'contested' }])
  })

  it('honours a project-specific matrix over the default', () => {
    const [claim] = reconcile([trackerOpen, jordanSaysDone], {
      'issue.status': { authority: 'meeting', advisory: ['tracker'] }
    })

    expect(claim).toMatchObject({ state: 'current', value: 'Done' })
  })
})
