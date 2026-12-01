import { describe, expect, it } from 'vitest'
import { InMemoryWorkflowStore } from '../src/index.js'
describe('workflow custody', () => {
  it('rolls back workflow mutation and outbound work as one transaction', async () => {
    const store = new InMemoryWorkflowStore()
    await expect(store.transaction((tx) => { tx.state.inbox.event = { digest: '1', result: {}, acceptedAt: new Date().toISOString() }; tx.enqueue({ id: 'out', kind: 'board.comment', payload: {} }); throw new Error('crash before commit') })).rejects.toThrow('crash')
    expect((await store.read()).inbox).toEqual({}); expect(await store.jobs()).toHaveLength(0)
  })
  it('allows one worker to own a lease and retains terminal failure evidence', async () => {
    const store = new InMemoryWorkflowStore()
    await store.transaction((tx) => { tx.enqueue({ id: 'send', kind: 'communication.send', payload: { message: 'example' }, maxAttempts: 1 }) })
    const claims = await Promise.all([store.claimJob('a'), store.claimJob('b')]); const job = claims.find(Boolean)!
    expect(claims.filter(Boolean)).toHaveLength(1)
    await expect(store.finishJob(job.id, 'wrong-token')).rejects.toMatchObject({ code: 'lease_lost' })
    await store.failJob(job.id, job.leaseToken!, 'delivery unavailable', 0)
    expect((await store.jobs())[0]).toMatchObject({ status: 'failed', attempts: 1, lastError: 'delivery unavailable' })
    expect(await store.claimJob('c')).toBeNull()
  })
  it('recovers an expired lease without letting the previous worker settle it', async () => {
    const store = new InMemoryWorkflowStore()
    await store.transaction((tx) => { tx.enqueue({ id: 'out', kind: 'board.comment', payload: {} }) })
    const first = (await store.claimJob('a', -1))!; const recovered = (await store.claimJob('b'))!
    expect(recovered.id).toBe(first.id); expect(recovered.leaseToken).not.toBe(first.leaseToken)
    await expect(store.finishJob(first.id, first.leaseToken!)).rejects.toMatchObject({ code: 'lease_lost' })
    await store.finishJob(recovered.id, recovered.leaseToken!)
    expect((await store.jobs())[0].status).toBe('completed')
  })
  it('fences expired workers from recording outbound side effect receipts', async () => {
    const store = new InMemoryWorkflowStore()
    await store.transaction((tx) => { tx.enqueue({ id: 'out', kind: 'board.comment', payload: {} }) })
    const stale = (await store.claimJob('old', -1))!
    await expect(store.transaction((tx) => { tx.state.inbox.stale = { digest: 'stale', result: {}, acceptedAt: new Date().toISOString() } }, { id: stale.id, token: stale.leaseToken! })).rejects.toMatchObject({ code: 'lease_lost' })
    expect((await store.read()).inbox.stale).toBeUndefined()
    const active = (await store.claimJob('new'))!
    await store.renewJob(active.id, active.leaseToken!, 60_000)
    await store.transaction((tx) => { tx.state.inbox.receipt = { digest: 'valid', result: {}, acceptedAt: new Date().toISOString() } }, { id: active.id, token: active.leaseToken! })
    expect((await store.read()).inbox.receipt).toBeTruthy()
  })
  it('stops crash recovery when the delivery attempt budget is exhausted', async () => {
    const store = new InMemoryWorkflowStore()
    await store.transaction((tx) => { tx.enqueue({ id: 'crashing', kind: 'board.comment', payload: {}, maxAttempts: 1 }) })
    expect(await store.claimJob('old', -1)).toBeTruthy()
    expect(await store.claimJob('new')).toBeNull()
    expect((await store.jobs())[0]).toMatchObject({ status: 'failed', attempts: 1, lastError: 'lease recovery budget exhausted' })
  })
})
