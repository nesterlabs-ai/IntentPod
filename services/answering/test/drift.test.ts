import { describe, expect, it } from 'vitest'
import type { KnowledgeRecord } from '@nester/knowledge'

import { detectDrift, renderDrift } from '../src/drift.js'

const issue = (identifier: string, status: string, occurredAt = '2026-09-02T00:00:00.000Z'): KnowledgeRecord => ({
  id: `huly:issue:${identifier}`, projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'issue',
  title: `${identifier} ExampleRetail: work`, text: `ExampleRetail issue ${identifier}. Status: ${status}.`,
  evidence: [{ evidenceId: `ev:${identifier}`, sourceId: `huly:${identifier}`, occurredAt, quote: 'q' }],
  facets: { identifier, status, occurredAt }
})

const meeting = (body: string, occurredAt = '2026-09-09T15:00:00.000Z'): KnowledgeRecord => ({
  id: 'huly:doc:kickoff', projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'document',
  title: 'Weekly review — 2026-09-09', text: body,
  evidence: [{ evidenceId: 'ev:doc', sourceId: 'huly:doc', occurredAt, quote: 'q' }]
})

describe('detectDrift', () => {
  it('reports an issue the room says is closed while tracker still shows it open', () => {
    const claims = detectDrift([
      issue('RETL-3', 'Todo'),
      meeting('**Jordan Rivera** [15:04:02]: RETL-3 is done, we closed it Friday')
    ])

    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({ entityId: 'issue:RETL-3', state: 'contested', value: 'Todo' })
  })

  it('renders the drift as a line an answer can carry', () => {
    const rendered = renderDrift(detectDrift([
      issue('RETL-3', 'Todo'),
      meeting('**Jordan Rivera** [15:04:02]: RETL-3 is done, we closed it Friday')
    ]))

    expect(rendered).toContain('Possibly out of date:')
    expect(rendered).toContain('RETL-3: tracker shows Todo as of 2026-09-02')
    expect(rendered).toContain('meeting on 2026-09-09 indicates Done')
  })

  it('stays silent when tracker and the meeting agree', () => {
    expect(detectDrift([
      issue('RETL-3', 'Done'),
      meeting('**Jordan** [15:04:02]: RETL-3 is done')
    ])).toEqual([])
  })

  it('stays silent when the meeting predates the tracker update', () => {
    expect(detectDrift([
      issue('RETL-3', 'Todo', '2026-09-20T00:00:00.000Z'),
      meeting('**Jordan** [15:04:02]: RETL-3 is done', '2026-09-09T15:00:00.000Z')
    ])).toEqual([])
  })

  it('ignores an issue the tracker never reported on', () => {
    // Without the authoritative side there is nothing to be stale against, and
    // speech alone must never establish state.
    expect(detectDrift([
      issue('RETL-1', 'Todo'),
      meeting('**Jordan** [15:04:02]: RETL-9 is done')
    ])).toEqual([])
  })

  it('reads summary prose as well as transcript lines', () => {
    expect(detectDrift([
      issue('RETL-3', 'Todo'),
      meeting('## Summary\n\nThe team confirmed RETL-3 is complete.')
    ])).toHaveLength(1)
  })

  it('does not fire on a question or a hedge in the transcript', () => {
    expect(detectDrift([
      issue('RETL-3', 'Todo'),
      meeting('**Jordan** [15:04:02]: is RETL-3 done?\n**Ben** [15:04:20]: i think RETL-3 is done')
    ])).toEqual([])
  })

  it('returns nothing when there are no tracker records at all', () => {
    expect(detectDrift([meeting('**Jordan** [15:04:02]: RETL-3 is done')])).toEqual([])
  })
})
