import { expect,it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { sourceKey,type ClaimDraft,type MemoryCompiler,type SourceDocument } from '@nester/memory'
import { KnowledgeSpaces } from '../src/spaces.js'
const owner='member:owner@example.test',reader='member:reader@example.test'
const initial='2026-11-16T00:00:00.000Z'
const binding={id:'handbook',kind:'space' as const,name:'Handbook',revision:0,members:[{email:'owner@example.test',role:'owner' as const},{email:'reader@example.test',role:'reader' as const}]}
const source=(id:string,text='Refunds take seven days.',fields:Partial<SourceDocument>={}):SourceDocument=>({id,revision:'1',projectId:binding.id,kind:'document',title:'Refund policy',text,owner,audience:'project',capturedAt:initial,occurredAt:initial,...fields})
const draft=(doc:SourceDocument,fields:Partial<ClaimDraft>={}):ClaimDraft=>({subject:'refund',title:'Refund policy',span:{sourceId:doc.id,revision:doc.revision,start:0,end:doc.text.length,quote:doc.text},...fields})
const compiler=(compile:MemoryCompiler['compile']):MemoryCompiler=>({compile,select:async()=>[]})
async function fixture(model?:MemoryCompiler){const store=new InMemoryWorkflowStore();let now=initial;const spaces=new KnowledgeSpaces(store,model,()=>now);await spaces.save(binding);return {store,spaces,advance:(ms:number)=>{now=new Date(Date.parse(now)+ms).toISOString()},now:()=>now}}

it('persists custody before the model, retries across a runtime restart and deduplicates both event and revision',async()=>{
 let fail=true,calls=0
 const model=compiler(async doc=>{calls++;if(fail)throw new Error('secret provider response');return [draft(doc)]})
 const f=await fixture(model),doc=source('a'),input={eventId:'one',actorId:owner,source:doc}
 const accepted=await f.spaces.ingest(input);expect(accepted.processing).toBe('pending')
 expect((await f.spaces.view(binding.id,reader)).wiki.pages).toEqual([])
 expect(Object.values((await f.store.read()).memory!.sources)).toHaveLength(1)
 const restarted=new KnowledgeSpaces(f.store,model,f.now);fail=false;f.advance(2001)
 expect(await restarted.knowledge.process()).toBe(1)
 expect((await restarted.view(binding.id,reader)).wiki.pages[0].markdown).toContain(doc.text)
 expect((await restarted.ingest(input)).processing).toBe('completed')
 expect((await restarted.ingest({...input,eventId:'two'})).processing).toBe('completed');expect(calls).toBe(2)
 await expect(restarted.ingest({...input,source:{...doc,text:'Changed text.'}})).rejects.toMatchObject({code:'idempotency_conflict'})
})

it('marks exhausted jobs failed, recovers the final expired lease and allows an authorized retry',async()=>{
 let fail=true
 const f=await fixture(compiler(async doc=>{if(fail)throw new Error('temporary');return [draft(doc)]})),accepted=await f.spaces.ingest({eventId:'one',actorId:owner,source:source('a')})
 for(let index=1;index<6;index++){f.advance(61000);await f.spaces.knowledge.process()}
 let state=await f.store.read();expect(state.knowledgeJobs![accepted.jobId]).toMatchObject({status:'failed',attempts:6,lastError:'wiki_compilation_unavailable'})
 await expect(f.spaces.knowledge.retry(binding.id,reader,accepted.jobId)).rejects.toMatchObject({status:403})
 await f.store.transaction(({state})=>Object.assign(state.knowledgeJobs![accepted.jobId],{status:'processing',leaseToken:'abandoned',leaseUntil:initial}))
 await f.spaces.knowledge.maintain();expect((await f.store.read()).knowledgeJobs![accepted.jobId].status).toBe('failed')
 fail=false;await f.spaces.knowledge.retry(binding.id,owner,accepted.jobId)
 expect((await f.store.read()).knowledgeJobs![accepted.jobId].status).toBe('completed')
})

it('fences stale model work when another revision or editor changes the graph',async()=>{
 let release!:()=>void,started!:()=>void
 const gate=new Promise<void>(resolve=>release=resolve),waiting=new Promise<void>(resolve=>started=resolve)
 const f=await fixture(compiler(async doc=>{started();await gate;return [draft(doc)]}))
 const pending=f.spaces.ingest({eventId:'one',actorId:owner,source:source('a')});await waiting
 await new KnowledgeSpaces(f.store,undefined,f.now).ingest({eventId:'two',actorId:owner,source:source('b','Refunds require a receipt.')})
 release();const result=await pending
 expect(result.processing).toBe('pending');expect((await f.store.read()).knowledgeJobs![result.jobId].lastError).toBe('wiki_revision_changed')
 f.advance(2001);await f.spaces.knowledge.process()
 expect((await f.spaces.view(binding.id,owner)).wiki.pages.flatMap(page=>page.sections.flatMap(section=>section.claims))).toHaveLength(2)
})

it('does not publish after source withdrawal during a model call and prevents replay',async()=>{
 let release!:()=>void,started!:()=>void
 const gate=new Promise<void>(resolve=>release=resolve),waiting=new Promise<void>(resolve=>started=resolve)
 const f=await fixture(compiler(async doc=>{started();await gate;return [draft(doc)]})),doc=source('a')
 const pending=f.spaces.ingest({eventId:'one',actorId:owner,source:doc});await waiting
 await f.spaces.knowledge.retract(binding.id,owner,sourceKey(doc),'Source was withdrawn by its owner.')
 release();await pending
 const state=await f.store.read();expect(state.memory!.sources).toEqual({});expect(Object.values(state.wiki!.pages)).toEqual([]);expect(Object.values(state.knowledgeJobs!)[0].status).toBe('cancelled')
 await expect(f.spaces.ingest({eventId:'replay',actorId:owner,source:doc})).rejects.toMatchObject({code:'source_expired'})
})

it('supports owner curation and explicit conflict resolution with revision and role checks',async()=>{
 const f=await fixture(compiler(async doc=>[draft(doc,{facet:'duration',value:doc.text.includes('seven')?'seven days':'fourteen days'})]))
 await f.spaces.ingest({eventId:'one',actorId:owner,source:source('a')})
 await f.spaces.ingest({eventId:'two',actorId:owner,source:source('b','Refunds take fourteen days.')})
 let page=(await f.spaces.view(binding.id,reader)).wiki.pages[0]
 const keep=page.sections.flatMap(section=>section.claims)[0],input={pageId:page.id,expectedRevision:page.revision,keepClaimId:keep.id,reason:'Reviewed both policies with their owner; the seven day rule applies.'}
 await expect(f.spaces.knowledge.resolve(binding.id,reader,input)).rejects.toMatchObject({status:403})
 await expect(f.spaces.knowledge.resolve(binding.id,owner,{...input,expectedRevision:page.revision-1})).rejects.toMatchObject({code:'wiki_revision_changed'})
 await f.spaces.knowledge.resolve(binding.id,owner,input)
 page=(await f.spaces.view(binding.id,reader)).wiki.pages[0];expect(page.sections.flatMap(section=>section.claims).map(claim=>claim.status)).toEqual(['current'])
 await f.spaces.knowledge.edit(binding.id,owner,{pageId:page.id,expectedRevision:page.revision,sections:[{heading:'Reviewed timing',claimIds:[keep.id]}]})
 const edited=(await f.spaces.view(binding.id,reader)).wiki.pages[0];expect(edited.sections[0].heading).toBe('Reviewed timing')
 expect(edited.revision).toBe(page.revision+1)
})

it('withdraws all source revisions, removes orphaned graph edges and keeps compatible contributions',async()=>{
 const f=await fixture(compiler(async doc=>[draft(doc)])),a=source('a'),b=source('b','Refunds require a receipt.')
 await f.spaces.ingest({eventId:'one',actorId:owner,source:a});await f.spaces.ingest({eventId:'two',actorId:owner,source:b})
 await expect(f.spaces.knowledge.retract(binding.id,reader,sourceKey(a),'Withdraw source.')).rejects.toMatchObject({status:403})
 await f.spaces.knowledge.retract(binding.id,owner,sourceKey(a),'Obsolete policy document.')
 const view=await f.spaces.view(binding.id,owner);expect(view.wiki.pages[0].markdown).not.toContain(a.text);expect(view.wiki.pages[0].markdown).toContain(b.text)
 expect(JSON.stringify((await f.store.read()).wiki)).not.toContain(sourceKey(a))
})

it('physically removes retained source text, pending drafts and page history on expiry',async()=>{
 const f=await fixture(compiler(async()=>{throw new Error('offline')})),doc=source('a','SECRET_PENDING_SOURCE',{retainUntil:'2026-11-16T00:00:01.000Z'})
 const accepted=await f.spaces.ingest({eventId:'one',actorId:owner,source:doc})
 await f.store.transaction(({state})=>{state.knowledgeJobs![accepted.jobId].suppliedDrafts=[draft(doc)]})
 f.advance(2000);await f.spaces.view(binding.id,owner)
 const state=await f.store.read();expect(JSON.stringify(state)).not.toContain('SECRET_PENDING_SOURCE');expect(state.knowledgeJobs![accepted.jobId].status).toBe('cancelled')
})

it('recovers pre-upgrade unresolved sources and rejects a worker whose lease expired during compilation',async()=>{
 const {emptyMemory,sectionClaims,updateMemory}=await import('@nester/memory')
 const f=await fixture(),doc=source('legacy')
 await f.store.transaction(({state})=>updateMemory(state.memory??=emptyMemory(),doc,sectionClaims(doc).map(claim=>({...claim,status:'unresolved'})),initial))
 const model=compiler(async doc=>{f.advance(120001);return [draft(doc)]}),worker=new KnowledgeSpaces(f.store,model,f.now)
 await worker.knowledge.process()
 let state=await f.store.read(),job=Object.values(state.knowledgeJobs!)[0]
 expect(job.status).toBe('pending');expect(job.lastError).toBe('knowledge_lease_lost');expect(Object.values(state.wiki!.pages)).toEqual([])
 f.advance(2001)
 await new KnowledgeSpaces(f.store,compiler(async doc=>[draft(doc)]),f.now).knowledge.process()
 state=await f.store.read();expect(Object.values(state.knowledgeJobs!)[0].status).toBe('completed')
 expect((await worker.view(binding.id,reader)).wiki.pages[0].markdown).toContain(doc.text)
})

it('projects pre-upgrade classified evidence without reclassifying its immutable source on replay',async()=>{
 const {emptyMemory,updateMemory}=await import('@nester/memory'),f=await fixture(compiler(async()=>{throw new Error('existing classified evidence must not be recompiled')})),doc=source('legacy-current')
 await f.store.transaction(({state})=>updateMemory(state.memory??=emptyMemory(),doc,[draft(doc)],initial))
 expect((await f.spaces.ingest({eventId:'replayed-legacy-event',actorId:owner,source:doc})).processing).toBe('completed')
 expect((await f.spaces.view(binding.id,reader)).wiki.pages[0].sections[0].claims).toHaveLength(1)
})
