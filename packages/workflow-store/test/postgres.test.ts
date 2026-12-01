import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { PostgresWorkflowStore } from '../src/index.js'

const url = process.env.WORKFLOW_TEST_DATABASE_URL ?? process.env.DELIVERY_TEST_DATABASE_URL
describe.skipIf(!url)('PostgreSQL workflow integration', () => {
  const stores: PostgresWorkflowStore[] = []
  afterEach(async () => { await Promise.all(stores.splice(0).map((store) => store.close())) })
  async function create(namespace: string) { const store = new PostgresWorkflowStore(url!, namespace); stores.push(store); await store.migrate(); return store }
  it('commits inbox and outbox together and survives opening a fresh store', async () => {
    const namespace = `test-${randomUUID()}`; const first = await create(namespace)
    await expect(first.transaction((tx) => { tx.state.inbox.lost = { digest: 'lost', result: {}, acceptedAt: new Date().toISOString() }; tx.enqueue({ id: 'lost', kind: 'board.comment', payload: {} }); throw new Error('abort before custody') })).rejects.toThrow('abort')
    expect((await first.read()).inbox.lost).toBeUndefined(); expect(await first.jobs()).toHaveLength(0)
    await first.transaction((tx) => { tx.state.inbox.saved = { digest: 'saved', result: { ok: true }, acceptedAt: new Date().toISOString() }; tx.enqueue({ id: 'saved', kind: 'board.comment', payload: { featureId: 'one' } }) })
    const restarted = await create(namespace)
    expect((await restarted.read()).inbox.saved.result).toEqual({ ok: true }); expect(await restarted.jobs()).toHaveLength(1)
  })
  it('serializes concurrent state mutation from independent connection pools', async () => {
    const namespace = `test-${randomUUID()}`; const left = await create(namespace); const right = await create(namespace)
    await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? left : right).transaction((tx) => {
      const previous = Number(tx.state.inbox.counter?.result ?? 0)
      tx.state.inbox.counter = { digest: 'count', result: previous + 1, acceptedAt: new Date().toISOString() }
      tx.enqueue({ id: `operation-${index}`, kind: 'board.comment', payload: { index } })
    })))
    expect((await right.read()).inbox.counter.result).toBe(20); expect(await left.jobs()).toHaveLength(20)
    const claimed = await Promise.all([left.claimJob('left'), right.claimJob('right')])
    expect(claimed[0]!.id).not.toBe(claimed[1]!.id)
  })
  it('recovers an expired lease and rejects a stale worker completion', async () => {
    const namespace = `test-${randomUUID()}`; const left = await create(namespace); const right = await create(namespace)
    await left.transaction((tx) => { tx.enqueue({ id: 'work', kind: 'communication.send', payload: { id: 'message' } }) })
    const stale = (await left.claimJob('old', -1))!; const recovered = (await right.claimJob('new', 60_000))!
    expect(recovered.id).toBe(stale.id); expect(recovered.attempts).toBe(2)
    await expect(left.finishJob(stale.id, stale.leaseToken!)).rejects.toMatchObject({ code: 'lease_lost' })
    await right.finishJob(recovered.id, recovered.leaseToken!)
    expect((await left.jobs())[0].status).toBe('completed')
  })
  it('rejects reused outbound identity and preserves the previously committed state', async () => {
    const store = await create(`test-${randomUUID()}`)
    await store.transaction((tx) => { tx.enqueue({ id: 'same', kind: 'board.comment', payload: { a: 1, b: 2 } }) })
    await store.transaction((tx) => { tx.enqueue({ id: 'same', kind: 'board.comment', payload: { b: 2, a: 1 } }) })
    await expect(store.transaction((tx) => { tx.state.inbox.bad = { digest: 'bad', result: {}, acceptedAt: new Date().toISOString() }; tx.enqueue({ id: 'same', kind: 'board.comment', payload: { a: 3 } }) })).rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect((await store.read()).inbox.bad).toBeUndefined(); expect(await store.jobs()).toHaveLength(1)
  })
  it('fences expired PostgreSQL workers from committing state after a side effect', async () => {
    const store = await create(`test-${randomUUID()}`)
    await store.transaction((tx) => { tx.enqueue({ id: 'out', kind: 'board.comment', payload: {} }) })
    const stale = (await store.claimJob('old', -1))!
    await expect(store.transaction((tx) => { tx.state.inbox.stale = { digest: 'stale', result: {}, acceptedAt: new Date().toISOString() } }, { id: stale.id, token: stale.leaseToken! })).rejects.toMatchObject({ code: 'lease_lost' })
    const active = (await store.claimJob('new'))!
    await store.renewJob(active.id, active.leaseToken!, 60_000)
    await store.transaction((tx) => { tx.state.inbox.valid = { digest: 'valid', result: {}, acceptedAt: new Date().toISOString() } }, { id: active.id, token: active.leaseToken! })
    expect((await store.read()).inbox.stale).toBeUndefined(); expect((await store.read()).inbox.valid).toBeTruthy()
  })
})
