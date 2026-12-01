import { describe, expect, it } from 'vitest'

import { AuthorizedKnowledgeBroker, DerivedKnowledgeIndex, type KnowledgeRecord } from '../src/index.js'

function meeting(id: string, start: string, principals = ['user:ava']): KnowledgeRecord {
  return {
    id, kind: 'meeting', projectId: 'acme', allowedPrincipals: principals,
    title: `Acme weekly — ${start.slice(0, 10)}`, text: `Accepted decision in ${id}`,
    evidence: [{ evidenceId: `ev:${id}`, sourceId: `hd:nester:${id}`, occurredAt: start, quote: `Accepted decision in ${id}`,
      url: `https://space.example.test/workbench/nester/${id}`, hulyRevision: `rev-${id}` }],
    provenance: { workspaceId: 'nester', sourceId: `hd:nester:${id}`, revision: `rev-${id}`, teamspaceId: 'team-acme',
      documentId: id, canonicalUrl: `https://space.example.test/workbench/nester/${id}`,
      meeting: { occurrenceId: `mo:nester:${id}`, seriesId: 'ms:nester:acme-weekly', scheduledStart: start,
        end: new Date(Date.parse(start) + 3_600_000).toISOString() } }
  }
}

describe('AuthorizedKnowledgeBroker', () => {
  it('selects exact recurring windows chronologically without substituting denied meetings', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([
      meeting('m1', '2026-08-04T10:00:00.000Z'), meeting('m2', '2026-08-11T10:00:00.000Z'),
      meeting('m3', '2026-08-18T10:00:00.000Z', ['user:other']), meeting('m4', '2026-08-25T10:00:00.000Z')
    ])
    const broker = new AuthorizedKnowledgeBroker(index)

    expect(broker.retrieve({ workspaceId: 'nester', projectIds: ['acme'], principals: ['user:ava'],
      scope: { kind: 'series', id: 'ms:nester:acme-weekly' }, window: { kind: 'last', count: 2 } })).toEqual({ status: 'abstain' })
    const previous = broker.retrieve({ workspaceId: 'nester', projectIds: ['acme'], principals: ['user:ava'],
      scope: { kind: 'series', id: 'ms:nester:acme-weekly' }, window: { kind: 'previous', anchorOccurrenceId: 'mo:nester:m4' } })
    expect(previous).toEqual({ status: 'abstain' })
  })

  it('keeps explicit project retrieval bounded and excludes unauthorized records before scoring', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([meeting('m1', '2026-08-04T10:00:00.000Z'), {
      ...meeting('foreign', '2026-08-25T10:00:00.000Z'), projectId: 'foreign',
      provenance: { ...meeting('foreign', '2026-08-25T10:00:00.000Z').provenance!, workspaceId: 'other' }
    }])
    const broker = new AuthorizedKnowledgeBroker(index)
    const result = broker.retrieve({ workspaceId: 'nester', projectIds: ['acme'], principals: ['user:ava'],
      scope: { kind: 'project', id: 'acme' }, query: 'accepted decision', limit: 8 })

    expect(result.status).toBe('ok')
    if (result.status === 'ok') expect(result.records.map(({ id }) => id)).toEqual(['m1'])
  })
})
