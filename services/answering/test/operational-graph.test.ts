import { describe, expect, it } from 'vitest'

import { buildOperationalKnowledgeGraph } from '../src/operational-graph.js'

describe('operational knowledge graph', () => {
  it('derives exact entities and cited owner relations only from typed Tracker facts', () => {
    const graph = buildOperationalKnowledgeGraph([{
      id: 'tracker-issue:gma:GMA-12', projectId: 'gma', allowedPrincipals: ['project:gma'], kind: 'issue',
      title: 'GMA-12 Prepare launch', text: 'typed record',
      evidence: [{
        evidenceId: 'ev-gma-12', sourceId: 'huly:GMA-12', occurredAt: '2026-09-08T00:00:00.000Z', quote: 'typed record',
        trackerIssueFacts: {
          projectName: 'GMA', identifier: 'GMA-12', title: 'Prepare launch', status: 'Todo', priority: 'High',
          assignee: { state: 'assigned', displayName: 'Ava Patel' }
        }
      }]
    }])

    const project = graph.entities.resolve('GMA', { kind: 'project' })!.entity
    const issue = graph.entities.resolve('GMA-12', { kind: 'issue' })!.entity
    const owner = graph.entities.resolve('Ava Patel', { kind: 'person' })!.entity
    expect(project.projectIds).toEqual(['gma'])
    expect(graph.recordIdsByEntity.get(issue.id)).toEqual(['tracker-issue:gma:GMA-12'])
    expect(graph.relations.edgesTo(issue.id, ['owns'])).toEqual([expect.objectContaining({
      from: owner.id, evidenceId: 'ev-gma-12'
    })])
  })

  it('does not derive entities or relations from untyped prose', () => {
    const graph = buildOperationalKnowledgeGraph([{
      id: 'note', projectId: 'gma', allowedPrincipals: ['project:gma'], kind: 'document',
      title: 'Ava owns GMA-12', text: 'Ava owns GMA-12', evidence: [{
        evidenceId: 'ev-note', sourceId: 'note', occurredAt: '2026-09-08T00:00:00.000Z', quote: 'Ava owns GMA-12'
      }]
    }])
    expect(graph.entities.resolve('GMA-12', { kind: 'issue' })).toBeUndefined()
    expect(graph.relations.edgesTo('issue:gma-12')).toEqual([])
  })
})
