import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PostgresWorkflowStore } from '@nester/workflow-store'
import type { ProjectBinding } from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'

const url = process.env.WORKFLOW_TEST_DATABASE_URL ?? process.env.DELIVERY_TEST_DATABASE_URL
describe.skipIf(!url)('PostgreSQL coordinator restart', () => {
  it('accepts the same project configuration after PostgreSQL has reordered JSON object keys', async () => {
    const namespace = `coordinator-test-${randomUUID()}`
    const first = new PostgresWorkflowStore(url!, namespace); const second = new PostgresWorkflowStore(url!, namespace)
    const unavailable = async (): Promise<never> => { throw new Error('adapter should not be invoked') }
    const dependencies = { board: { getTask: unavailable, createTask: unavailable, addComment: unavailable, updateTask: unavailable, checkAccess: async () => false }, execution: { submit: unavailable, find: unavailable, status: unavailable, answer: unavailable, control: unavailable }, communication: { send: unavailable } }
    const project: ProjectBinding = { id: 'pilot', name: 'Pilot', board: { provider: 'huly', workspaceId: 'company', projectId: 'PROJECT' }, repository: { url: 'https://example.test/repo.git', baseBranch: 'main', baseRevision: 'a'.repeat(40) }, execution: { profile: 'sarah', maxRuntimeSeconds: 120, maxRetries: 2 }, communication: { provider: 'slack', channelId: 'C-PILOT' }, approverIds: ['owner'], reviewerIds: ['reviewer'], releaseApproverIds: ['owner'], policyRevision: '1' }
    try {
      await first.migrate(); const original = new DeliveryCoordinator({ store: first, ...dependencies })
      await original.registerProject(project)
      await second.migrate(); const restarted = new DeliveryCoordinator({ store: second, ...dependencies })
      expect(await restarted.registerProject(project)).toEqual(project)
      await expect(restarted.registerProject({ ...project, policyRevision: '2' })).rejects.toMatchObject({ code: 'project_configuration_conflict' })
    } finally { await Promise.all([first.close(), second.close()]) }
  })
})

import { KnowledgeSpaces } from '../src/spaces.js'
import { sectionClaims } from '@nester/memory'
describe.skipIf(!url)('PostgreSQL wiki restart',()=>{
 it('recovers a persisted compile job in a second runtime and atomically publishes one page revision',async()=>{
  const namespace=`wiki-test-${randomUUID()}`,owner='member:owner@example.test',first=new PostgresWorkflowStore(url!,namespace),second=new PostgresWorkflowStore(url!,namespace)
  let now='2026-11-16T00:00:00.000Z'
  try{
   await first.migrate();await second.migrate()
   const original=new KnowledgeSpaces(first,{compile:async()=>{throw new Error('offline')},select:async()=>[]},()=>now)
   await original.save({id:'handbook',kind:'space',name:'Handbook',revision:0,members:[{email:'owner@example.test',role:'owner'}]})
   const input={eventId:'policy:1',actorId:owner,source:{id:'policy',revision:'1',projectId:'handbook',kind:'document' as const,title:'Refund policy',text:'Refunds require an original receipt.',owner,audience:'project' as const,capturedAt:now,occurredAt:now}}
   const receipt=await original.ingest(input);expect(receipt.processing).toBe('pending')
   now='2026-11-16T00:00:03.000Z'
   let calls=0
   const model={compile:async(doc:any)=>{calls++;return sectionClaims(doc)},select:async()=>[]}
   const restarted=new KnowledgeSpaces(second,model,()=>now),competing=new KnowledgeSpaces(first,model,()=>now)
   await Promise.all([restarted.knowledge.process(),competing.knowledge.process()])
   expect(calls).toBe(1)
   const view=await restarted.view('handbook',owner);expect(view.wiki.pages).toHaveLength(1);expect(view.wiki.pages[0].revision).toBe(1)
   expect((await original.ingest(input)).processing).toBe('completed');expect(calls).toBe(1)
  }finally{await Promise.all([first.close(),second.close()])}
 })
})
