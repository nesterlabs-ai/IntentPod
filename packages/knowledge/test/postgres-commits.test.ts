import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { PostgresKnowledgeCommitStore, type KnowledgeRecord } from '../src/index.js'

// Requires a real database. Unset in the release pipeline, where the in-memory
// contract test covers the same semantics; set locally to exercise the driver.
const url = process.env.NESTERAI_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip

const record = (id: string, title = id): KnowledgeRecord => ({
  id, projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'document',
  title, text: `body of ${id}`,
  evidence: [{ evidenceId: `ev_${id}`, sourceId: `s_${id}`, occurredAt: '2026-09-01T00:00:00.000Z', quote: 'q' }]
})

suite('PostgresKnowledgeCommitStore', () => {
  const store = new PostgresKnowledgeCommitStore(url!, () => '2026-09-04T00:00:00.000Z')

  beforeEach(async () => {
    await store.migrate()
    // Truncate rather than drop so the schema migration stays idempotent under test.
    await (store as unknown as { pool: { query: (sql: string) => Promise<unknown> } }).pool
      .query('truncate knowledge_record_version, knowledge_commit restart identity cascade')
  })
  afterAll(async () => { await store.close() })

  it('publishes a patch as one visible unit', async () => {
    const commit = await store.commit({ upsert: [record('a'), record('b')], label: 'sync retl' })

    expect(commit).toMatchObject({ sequence: 1, upserted: ['a', 'b'], removed: [] })
    expect((await store.snapshot()).map(({ id }) => id).sort()).toEqual(['a', 'b'])
    expect(await store.watermark()).toBe(1)
  })

  it('survives being read back through a second connection', async () => {
    await store.commit({ upsert: [record('a')], label: 'seed' })
    const reader = new PostgresKnowledgeCommitStore(url!)

    expect((await reader.snapshot()).map(({ id }) => id)).toEqual(['a'])
    await reader.close()
  })

  it('restores the previous version when a replacement is rolled back', async () => {
    await store.commit({ upsert: [record('a', 'original')], label: 'seed' })
    const replaced = await store.commit({ upsert: [record('a', 'replacement')], label: 'replace' })
    await store.rollback(replaced.id)

    const snapshot = await store.snapshot()
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]!.title).toBe('original')
  })

  it('restores a record that a commit removed', async () => {
    await store.commit({ upsert: [record('a')], label: 'seed' })
    const removal = await store.commit({ remove: ['a'], label: 'retire' })
    expect(await store.snapshot()).toEqual([])

    await store.rollback(removal.id)
    expect((await store.snapshot()).map(({ id }) => id)).toEqual(['a'])
  })

  it('retires a record the commit introduced', async () => {
    const added = await store.commit({ upsert: [record('a')], label: 'add' })
    await store.rollback(added.id)

    expect(await store.snapshot()).toEqual([])
  })

  it('refuses to roll the same commit back twice', async () => {
    const added = await store.commit({ upsert: [record('a')], label: 'add' })
    await store.rollback(added.id)

    await expect(store.rollback(added.id)).rejects.toThrow('already been rolled back')
  })

  it('refuses an unknown commit', async () => {
    await expect(store.rollback('commit:999')).rejects.toThrow('unknown commit')
  })

  it('keeps history rather than rewriting it', async () => {
    const added = await store.commit({ upsert: [record('a')], label: 'add' })
    await store.rollback(added.id)

    const history = await store.history()
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({ compensates: added.id, label: 'rollback add' })
  })

  it('records only what it actually retired', async () => {
    expect((await store.commit({ remove: ['never-existed'], label: 'noop' })).removed).toEqual([])
  })

  it('rejects a patch publishing one record twice', async () => {
    await expect(store.commit({ upsert: [record('a'), record('a')], label: 'dupe' }))
      .rejects.toThrow('cannot publish the same record twice')
  })

  it('leaves no partial state when a patch fails mid-transaction', async () => {
    await store.commit({ upsert: [record('a')], label: 'seed' })
    const broken = { ...record('b'), id: null as unknown as string }
    await expect(store.commit({ upsert: [record('c'), broken], label: 'bad' })).rejects.toThrow()

    expect((await store.snapshot()).map(({ id }) => id)).toEqual(['a'])
    expect(await store.watermark()).toBe(1)
  })
})
