import { afterEach, expect, it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { sectionClaims, type MemoryCompiler, type SourceDocument } from '@nester/memory'
import { KnowledgeSpaces } from '../src/spaces.js'
import { DeliveryCoordinator } from '../src/engine.js'
import { createCoordinatorService } from '../src/service.js'
import { createRuntimeAdapters } from '../src/runtime-wiring.js'

const owner = 'member:owner@example.test', reader = 'member:reader@example.test'
const input = { id: 'handbook', kind: 'space' as const, name: 'Handbook', revision: 0, members: [{ email: 'owner@example.test', role: 'owner' as const }, { email: 'reader@example.test', role: 'reader' as const }] }
const source: SourceDocument = { id: 'policy', projectId: 'handbook', revision: '1', kind: 'document', title: 'Refund policy', text: 'Refunds are available within thirty days of purchase.', owner, audience: 'project', capturedAt: '2026-01-01T00:00:00Z', occurredAt: '2026-01-01T00:00:00Z' }
const shutdown: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of shutdown.splice(0)) await close() })

it('stores knowledge without a repository or tracker and rechecks membership after restart and revocation', async () => {
  const store = new InMemoryWorkflowStore(), spaces = new KnowledgeSpaces(store)
  const saved = await spaces.save(input)
  expect(saved).not.toHaveProperty('repository'); expect(saved).not.toHaveProperty('board')
  await spaces.ingest({ eventId: 'document:1', actorId: owner, source })
  expect((await spaces.answer(input.id, reader, 'What is the refund policy?')).citations[0].quote).toBe(source.text)
  const restarted = new KnowledgeSpaces(store)
  expect((await restarted.view(input.id, reader)).memory).toHaveLength(1)
  await restarted.save({ ...saved, members: saved.members.slice(0, 1), expectedRevision: 1 })
  await expect(restarted.view(input.id, reader)).rejects.toMatchObject({ status: 403 })
  await expect(restarted.save({ ...saved, expectedRevision: 1 })).rejects.toMatchObject({ code: 'space_revision_changed' })
  const meetingsOnly=await spaces.view(input.id,owner,false)
  expect(meetingsOnly.memory).toEqual([]);expect(meetingsOnly.wiki.pages).toEqual([]);expect(meetingsOnly.knowledgeJobs).toEqual([])
  expect((await store.read()).projects).toEqual({}); expect(await store.jobs()).toEqual([])
})

it('denies reader writes, cross-space reads and revoked writers during classification', async () => {
  const store = new InMemoryWorkflowStore()
  let spaces: KnowledgeSpaces
  const compiler: MemoryCompiler = { compile: async doc => { const current = (await spaces.list())[0]; await spaces.save({ ...current, members: [{ email: 'other@example.test', role: 'owner' }], expectedRevision: current.revision }); return sectionClaims(doc) }, select: async () => [] }
  spaces = new KnowledgeSpaces(store, compiler)
  await spaces.save(input)
  await expect(spaces.ingest({ eventId: 'read-only', actorId: reader, source })).rejects.toMatchObject({ status: 403 })
  await expect(spaces.view('other', owner)).rejects.toMatchObject({ status: 403 })
  await expect(spaces.ingest({ eventId: 'revoked', actorId: owner, source })).rejects.toMatchObject({ status: 403 })
  const state=await store.read()
  expect(Object.values(state.memory?.sources ?? {})).toHaveLength(1)
  expect(Object.values(state.memory?.claims ?? {}).every(claim=>claim.status==='unresolved')).toBe(true)
  expect(Object.values(state.wiki?.pages ?? {})).toEqual([])
  expect(Object.values(state.knowledgeJobs ?? {})[0].status).toBe('cancelled')
})

it('rechecks access after answer selection and removes expired source text', async () => {
  const store = new InMemoryWorkflowStore(), plain = new KnowledgeSpaces(store)
  await plain.save(input); await plain.ingest({ eventId: 'policy', actorId: owner, source: { ...source, retainUntil: '2030-01-01T00:00:00Z' } })
  const guarded = new KnowledgeSpaces(store, { compile: async () => [], select: async (_question, memory) => { await plain.save({ ...input, members: input.members.slice(0, 1), expectedRevision: 1 }); return [memory[0].claims[0].id] } })
  await expect(guarded.answer(input.id, reader, 'refund policy')).rejects.toMatchObject({ status: 403 })
  const expired = new KnowledgeSpaces(store, undefined, () => '2031-01-01T00:00:00Z')
  expect((await expired.view(input.id, owner)).memory).toEqual([])
  expect((await store.read()).memory?.sources).toEqual({})
})

it('deduplicates meeting transcripts without creating delivery work', async () => {
  const store = new InMemoryWorkflowStore(), spaces = new KnowledgeSpaces(store)
  await spaces.save(input)
  const meeting = { eventId: 'meeting:1', projectId: input.id, actorId: owner, transcript: source.text }
  expect(await spaces.meeting(meeting)).toMatchObject({ eventId: meeting.eventId, status: 'planned' })
  await new Promise(resolve => setTimeout(resolve, 2))
  await spaces.meeting(meeting)
  expect((await spaces.view(input.id, owner)).memory).toHaveLength(1)
  expect((await store.read()).features).toEqual({}); expect(await store.jobs()).toEqual([])
})

it.each([['meetings'], ['knowledge'], ['development'], ['meetings', 'knowledge'], ['meetings', 'knowledge', 'development']])('enforces enabled capabilities over real HTTP: %j', async (...args) => {
  const capabilities = args as string[], store = new InMemoryWorkflowStore(), spaces = new KnowledgeSpaces(store)
  const adapters = await createRuntimeAdapters({}), coordinator = new DeliveryCoordinator({ store, ...adapters })
  const token = 'test-service-identity'.repeat(3), server = createCoordinatorService({ token, coordinator, spaces, capabilities })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  shutdown.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address() as { port: number }, base = `http://127.0.0.1:${address.port}`
  const request = (path: string, body?: unknown) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  expect((await fetch(base + '/v1/spaces')).status).toBe(401)
  expect((await request('/v1/spaces', input)).status).toBe(200)
  await spaces.ingest({eventId:'retained-document',actorId:owner,source})
  await spaces.meeting({eventId:'retained-meeting',projectId:input.id,actorId:owner,transcript:'Meeting participants agreed to record decisions.'})
  expect((await request('/v1/status')).status).toBe(200)
  expect((await (await request('/v1/projects')).json()).projects[0]).toMatchObject({ kind: 'space', id: input.id })
  expect((await request('/v1/access', { projectId: input.id, email: 'reader@example.test', action: 'propose' })).status).toBe(200)
  const doc = await request('/v1/memory/sources', { eventId: 'doc:1', actorId: owner, source })
  expect(doc.status).toBe(capabilities.includes('knowledge') ? 202 : 403)
  const meeting = await request('/v1/meetings', { eventId: 'meeting:1', projectId: input.id, actorId: owner, transcript: source.text })
  expect(meeting.status).toBe(capabilities.includes('meetings') ? 202 : 403)
  expect((await request(`/v1/projects/${input.id}/answer`, { actorId: reader, question: 'refund policy' })).status).toBe(capabilities.includes('knowledge') ? 200 : 403)
  if (!capabilities.includes('development')) expect((await request('/v1/features', {})).status).toBe(403)
  const visible=await(await request(`/v1/projects/${input.id}/view?actorId=${encodeURIComponent(owner)}`)).json()
  if(!capabilities.includes('knowledge')){
    expect(visible.knowledgeJobs.some((job:any)=>job.sourceId===source.id)).toBe(false)
    expect(visible.wiki.pages.flatMap((page:any)=>page.sections.flatMap((section:any)=>section.claims)).some((claim:any)=>claim.span.sourceId===source.id)).toBe(false)
  }
  if(!capabilities.includes('knowledge')&&!capabilities.includes('meetings')){expect(visible.memory).toEqual([]);expect(visible.wiki.pages).toEqual([]);expect(visible.knowledgeJobs).toEqual([])}
  expect((await store.read()).features).toEqual({})
})

it('exposes revision-bound wiki actions over authenticated HTTP without requiring development',async()=>{
 const store=new InMemoryWorkflowStore(),spaces=new KnowledgeSpaces(store),adapters=await createRuntimeAdapters({}),coordinator=new DeliveryCoordinator({store,...adapters}),token='wiki-http-identity'.repeat(3)
 await spaces.save(input);await spaces.ingest({eventId:'wiki-http-doc',actorId:owner,source})
 const server=createCoordinatorService({token,coordinator,spaces,capabilities:['knowledge']})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));shutdown.push(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())))
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`
 const post=(action:string,body:any)=>fetch(`${base}/v1/projects/handbook/wiki/${action}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body)})
 const page=(await spaces.view('handbook',owner)).wiki.pages[0],body={actorId:owner,pageId:page.id,expectedRevision:page.revision,sections:[{heading:'Eligibility',claimIds:page.sections.flatMap(section=>section.claims.map(claim=>claim.id))}]}
 expect((await post('edit',{...body,actorId:reader})).status).toBe(403)
 expect((await post('edit',body)).status).toBe(200)
 expect((await post('edit',body)).status).toBe(409)
 const view=await(await fetch(`${base}/v1/projects/handbook/view?actorId=${encodeURIComponent(reader)}`,{headers:{authorization:`Bearer ${token}`}})).json()
 expect(view.wiki.pages[0].sections[0].heading).toBe('Eligibility');expect(view.knowledgeJobs[0].status).toBe('completed')
 expect((await post('retract',{actorId:owner,sourceKey:view.knowledgeJobs[0].sourceKey,reason:'Document withdrawn by its author.'})).status).toBe(200)
 expect((await spaces.view('handbook',reader)).wiki.pages).toEqual([])
})

it('acknowledges model-backed HTTP source custody without waiting for compilation',async()=>{
 const store=new InMemoryWorkflowStore();let calls=0
 const compiler:MemoryCompiler={compile:async doc=>{calls++;return sectionClaims(doc)},select:async()=>[]},spaces=new KnowledgeSpaces(store,compiler)
 await spaces.save(input)
 const adapters=await createRuntimeAdapters({}),coordinator=new DeliveryCoordinator({store,...adapters}),token='async-wiki-http-identity'.repeat(3),server=createCoordinatorService({token,coordinator,spaces,capabilities:['knowledge']})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));shutdown.push(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())))
 const response=await fetch(`http://127.0.0.1:${(server.address() as {port:number}).port}/v1/memory/sources`,{method:'POST',signal:AbortSignal.timeout(2000),headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({eventId:'async-doc',actorId:owner,source})})
 expect(response.status).toBe(202);expect((await response.json()).processing).toBe('pending');expect(calls).toBe(0)
 expect((await spaces.view('handbook',reader)).wiki.pages).toEqual([])
 await spaces.knowledge.process();expect(calls).toBe(1)
 expect((await spaces.view('handbook',reader)).wiki.pages[0].markdown).toContain(source.text)
})
