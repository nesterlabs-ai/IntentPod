import { describe, expect, it } from 'vitest'

import { RelationGraph, type Relation } from '../src/relations.js'

const edge = (from: string, to: string, kind: Relation['kind'], observedAt = '2026-09-03T00:00:00.000Z'): Relation =>
  ({ from, to, kind, observedAt })

const delivery = (): RelationGraph => {
  const g = new RelationGraph()
  g.add(edge('milestone:sep-30', 'deliverable:d2c-page', 'depends-on'))
  g.add(edge('deliverable:d2c-page', 'issue:RETL-7', 'depends-on'))
  g.add(edge('issue:RETL-7', 'issue:RETL-9', 'blocks'))
  g.add(edge('person:jordan-rivera', 'deliverable:d2c-content', 'owns'))
  g.add(edge('decision:stealth', 'meeting:kickoff', 'discussed-in'))
  return g
}

describe('RelationGraph', () => {
  it('walks a dependency chain the records could never contain individually', () => {
    expect(delivery().blockers('milestone:sep-30').map(({ relation, depth }) => `${depth} ${relation.to}`))
      .toEqual(['1 deliverable:d2c-page', '2 issue:RETL-7', '3 issue:RETL-9'])
  })

  it('bounds traversal by hops', () => {
    expect(delivery().blockers('milestone:sep-30', 1).map(({ relation }) => relation.to))
      .toEqual(['deliverable:d2c-page'])
  })

  it('caps an unreasonable hop request rather than walking the whole graph', () => {
    expect(delivery().traverse('milestone:sep-30', { maxHops: 9999 }).length).toBeLessThanOrEqual(6)
  })

  it('filters by relation kind', () => {
    expect(delivery().traverse('person:jordan-rivera', { kinds: ['owns'] }).map(({ relation }) => relation.to))
      .toEqual(['deliverable:d2c-content'])
    expect(delivery().traverse('person:jordan-rivera', { kinds: ['depends-on'] })).toEqual([])
  })

  it('terminates on a cycle', () => {
    const g = new RelationGraph()
    g.add(edge('a', 'b', 'depends-on'))
    g.add(edge('b', 'c', 'depends-on'))
    g.add(edge('c', 'a', 'depends-on'))

    expect(g.reachable('a', { kinds: ['depends-on'] })).toEqual(['b', 'c'])
  })

  it('follows edges backwards only when asked', () => {
    expect(delivery().reachable('meeting:kickoff')).toEqual([])
    expect(delivery().reachable('meeting:kickoff', { undirected: true })).toEqual(['decision:stealth'])
  })

  it('keeps the earliest observation when an edge is re-asserted', () => {
    const g = new RelationGraph()
    g.add(edge('a', 'b', 'owns', '2026-09-10T00:00:00.000Z'))
    g.add(edge('a', 'b', 'owns', '2026-09-01T00:00:00.000Z'))

    expect(g.edgesFrom('a')).toHaveLength(1)
    expect(g.edgesFrom('a')[0]!.observedAt).toBe('2026-09-01T00:00:00.000Z')
  })
})
