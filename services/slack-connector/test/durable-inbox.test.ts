import { createHmac } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { FileSlackInbox, PostgresSlackInbox, type SlackIntake } from '../src/durable-inbox.js'
import { createSlackConnectorService } from '../src/service.js'
import { InMemoryDeliveryStore } from '../src/slack-events.js'

describe('durable Slack intake', () => {
  const job: SlackIntake = { id: 'event-1', kind: 'event', payload: { event_id: 'event-1' } }
  it('recovers a claimed event after process loss and rejects changed content under the same identity', async () => {
    const file = join(await mkdtemp(join(tmpdir(),'slack-intake-')), 'inbox.json')
    let now = 1000
    const first = new FileSlackInbox(file, () => now)
    await first.enqueue(job); await first.enqueue(job)
    const leased = await first.claim()
    expect(leased?.attempts).toBe(1)
    const restarted = new FileSlackInbox(file, () => now)
    expect(await restarted.claim()).toBeUndefined()
    now += 120_001
    const recovered = await restarted.claim()
    expect(recovered?.id).toBe(job.id)
    await restarted.finish(job.id, leased!.leaseToken)
    expect(await restarted.claim()).toBeUndefined()
    await restarted.finish(job.id, recovered!.leaseToken)
    await restarted.enqueue(job)
    expect(await restarted.claim()).toBeUndefined()
    await expect(restarted.enqueue({ ...job, payload: { changed: true } })).rejects.toThrow('identity_conflict')
  })

  it('returns a retryable failure when custody cannot be persisted and never forwards the event', async () => {
    const forward = vi.fn()
    const inbox = new FileSlackInbox(join(await mkdtemp(join(tmpdir(),'slack-custody-')), 'inbox.json'))
    vi.spyOn(inbox,'enqueue').mockRejectedValue(new Error('disk unavailable'))
    const service = createSlackConnectorService({host:'127.0.0.1',port:0,signingSecret:'secret',appId:'A1',teamId:'T1',approvedChannelId:'C1',maxBodyBytes:10000}, {deliveries:new InMemoryDeliveryStore(),inbox,forward})
    const url = await service.start()
    try {
      const body = JSON.stringify({type:'event_callback',event_id:'Ev1',team_id:'T1',api_app_id:'A1',event:{type:'message',user:'U1',channel:'C1',channel_type:'channel',text:'hello',ts:'1.1'}})
      const timestamp = String(Math.floor(Date.now()/1000))
      const signature = `v0=${createHmac('sha256','secret').update(`v0:${timestamp}:${body}`).digest('hex')}`
      const result = await fetch(`${url}/slack/events`,{method:'POST',headers:{'content-type':'application/json','x-slack-signature':signature,'x-slack-request-timestamp':timestamp},body})
      expect(result.status).toBe(503); expect(forward).not.toHaveBeenCalled()
    } finally { await service.stop() }
  })

  it.runIf(Boolean(process.env.DELIVERY_TEST_DATABASE_URL))('retains PostgreSQL custody across clients and excludes concurrent claims', async () => {
    const first = new PostgresSlackInbox(process.env.DELIVERY_TEST_DATABASE_URL!)
    const second = new PostgresSlackInbox(process.env.DELIVERY_TEST_DATABASE_URL!)
    await first.migrate()
    const input = { ...job,id:`pg-${Date.now()}-${Math.random()}` }
    try {
      await first.enqueue(input)
      const claims = await Promise.all([first.claim(),second.claim()])
      expect(claims.filter(item=>item?.id===input.id)).toHaveLength(1)
      const claim = claims.find(item=>item?.id===input.id)!
      await second.finish(input.id,claim.leaseToken)
      await first.enqueue(input)
      expect(await second.claim()).toBeUndefined()
    } finally { await first.close(); await second.close() }
  })
})
