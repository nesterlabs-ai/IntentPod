import { describe, expect, it } from 'vitest'

import { InMemoryKnowledgeCommitStore, type KnowledgeRecord } from '../src/index.js'

const record = (id: string, text = 'body'): KnowledgeRecord => ({
  id, projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'document',
  title: id, text, evidence: [{ evidenceId: `ev_${id}`, sourceId: `s_${id}`, occurredAt: '2026-09-01T00:00:00.000Z', quote: 'q' }]
})

const store = () => new InMemoryKnowledgeCommitStore(() => '2026-09-04T00:00:00.000Z')

describe('knowledge commits', () => {
  it('publishes every record of a patch together', () => {
    const s = store()
    const commit = s.commit({ upsert: [record('a'), record('b')], label: 'sync retl' })

    expect(commit).toMatchObject({ sequence: 1, upserted: ['a', 'b'], removed: [] })
    expect(s.snapshot().map(({ id }) => id).sort()).toEqual(['a', 'b'])
  })

  it('reports a watermark a projection can carry', () => {
    const s = store()
    expect(s.watermark()).toBe(0)
    s.commit({ upsert: [record('a')], label: 'first' })
    s.commit({ upsert: [record('b')], label: 'second' })
    expect(s.watermark()).toBe(2)
  })

  it('undoes a commit by adding its inverse, never by deleting history', () => {
    const s = store()
    const added = s.commit({ upsert: [record('a')], label: 'add a' })
    const undo = s.rollback(added.id)

    expect(s.snapshot()).toEqual([])
    expect(undo).toMatchObject({ compensates: added.id, removed: ['a'] })
    expect(s.history().map(({ id }) => id)).toEqual(['commit:1', 'commit:2'])
  })

  it('restores what a commit replaced rather than only removing what it added', () => {
    const s = store()
    s.commit({ upsert: [record('a', 'original')], label: 'seed' })
    const replaced = s.commit({ upsert: [record('a', 'replacement')], label: 'replace' })
    s.rollback(replaced.id)

    expect(s.snapshot()).toHaveLength(1)
    expect(s.snapshot()[0]!.id).toBe('a')
  })

  it('restores a record the commit removed', () => {
    const s = store()
    s.commit({ upsert: [record('a')], label: 'seed' })
    const removal = s.commit({ remove: ['a'], label: 'retire a' })

    expect(s.snapshot()).toEqual([])
    s.rollback(removal.id)
    expect(s.snapshot().map(({ id }) => id)).toEqual(['a'])
  })

  it('refuses to roll the same commit back twice', () => {
    const s = store()
    const added = s.commit({ upsert: [record('a')], label: 'add' })
    s.rollback(added.id)

    expect(() => s.rollback(added.id)).toThrow('already been rolled back')
  })

  it('refuses an unknown commit', () => {
    expect(() => store().rollback('commit:99')).toThrow('unknown commit')
  })

  it('records only what it actually retired, so the inverse stays exact', () => {
    const s = store()
    expect(s.commit({ remove: ['never-existed'], label: 'noop' }).removed).toEqual([])
  })

  it('rejects a patch that publishes one record twice', () => {
    expect(() => store().commit({ upsert: [record('a'), record('a')], label: 'dupe' }))
      .toThrow('cannot publish the same record twice')
  })

  it('requires a label so history stays readable', () => {
    expect(() => store().commit({ upsert: [record('a')], label: '  ' })).toThrow('requires a label')
  })

  it('hands out copies so a caller cannot mutate committed state', () => {
    const s = store()
    s.commit({ upsert: [record('a')], label: 'add' })
    s.snapshot()[0]!.title = 'tampered'

    expect(s.snapshot()[0]!.title).toBe('a')
  })
})
