import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { deliveryHandoffFromEnv } from '../src/delivery-handoff.js'
import type { MeetingKnowledgeReference } from '../src/knowledge-handoff.js'

describe('meeting delivery binding',()=>{
  it('binds planning to the registered workspace/project and preserves the canonical source revision',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'meeting-delivery-')),projects=join(directory,'projects.json'),outbox=join(directory,'outbox.json')
    await writeFile(projects,JSON.stringify({projects:[{id:'pilot',board:{projectId:'native',workspaceId:'workspace'}}]}))
    const handoff=deliveryHandoffFromEnv({COORDINATOR_INTERNAL_URL:'http://127.0.0.1:1',COORDINATOR_INTERNAL_TOKEN:'s'.repeat(32),COORDINATOR_PROJECTS_FILE:projects,COORDINATOR_HANDOFF_FILE:outbox})!
    const reference={eventId:'source-event',documentId:'document',projectId:'native',workspaceId:'workspace',revision:'r1',canonicalUrl:'https://space.example/document'} as MeetingKnowledgeReference
    await handoff.enqueue({id:'meeting',source:'slack',topic:'Delivery',start:'2026-11-01T00:00:00Z',end:'2026-11-01T01:00:00Z',participants:['Owner'],notes:'Please export currency.'},reference)
    const {readFile}=await import('node:fs/promises')
    const stored=JSON.parse(await readFile(outbox,'utf8'))['source-event'].payload
    expect(stored.projectId).toBe('pilot');expect(stored.sources[0]).toMatchObject({id:'document',revision:'r1'});expect(stored.eventId).toBe('meeting:source-event')
    await expect(handoff.enqueue({id:'meeting',source:'slack',topic:'Wrong workspace',start:'2026-11-01T00:00:00Z',end:'2026-11-01T01:00:00Z',participants:[],notes:'No match'},{...reference,eventId:'other',workspaceId:'other'})).resolves.toBeUndefined()
    expect(JSON.parse(await readFile(outbox,'utf8')).other).toBeUndefined()
  })
})
