import {expect,it} from 'vitest'
import {mkdtemp,readFile,stat,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DeliveryError,sectionClaims,sourceKey,type SourceDocument} from '@nester/delivery'
import {InMemoryWorkflowStore} from '@nester/workflow-store'
import {KnowledgeSpaces} from '../src/spaces.js'
import {SourceImports} from '../src/source-imports.js'
import {SourceRegistry,publicSource} from '../src/source-registry.js'
import {createSourceConnector,type SourceConnection,type SourceConnector} from '../src/sources.js'
import {createCoordinatorService} from '../src/service.js'
import {fixture as development} from './gap-fixture.js'
const owner='member:owner@example.test',reader='member:reader@example.test',initial='2026-11-17T00:00:00.000Z'
const binding={id:'handbook',kind:'space' as const,name:'Handbook',revision:0,members:[{email:'owner@example.test',role:'owner' as const},{email:'reader@example.test',role:'reader' as const}]}
const source=(id='policy',text='Deployments need approval.\n\nEmergency fixes require the incident lead.'):SourceDocument=>({id,projectId:binding.id,kind:'document',title:'Deployment policy',text,owner,revision:'1',audience:'project',occurredAt:initial,capturedAt:initial})
async function fixture(model=false){const store=new InMemoryWorkflowStore();let now=initial;const spaces=new KnowledgeSpaces(store,model?{compile:async doc=>sectionClaims(doc),select:async()=>[]}:undefined,()=>now);await spaces.save(binding);return{store,spaces,now:()=>now,advance:(ms=61000)=>{now=new Date(Date.parse(now)+ms).toISOString()}}}

it('distinguishes retained sources from wiki compilation and preserves sync receipts across runtime restart',async()=>{
 const f=await fixture(true),connector:SourceConnector={id:'docs',kind:'http',projectId:binding.id,actorId:owner,pollIntervalSeconds:60,poll:async()=>[source()]}
 const deps={store:f.store,connectors:[connector],knowledge:async()=>f.spaces.knowledge,now:f.now},imports=new SourceImports(deps)
 expect((await imports.list())[0].discovered).toBeUndefined()
 await imports.tick();expect((await imports.list())[0]).toMatchObject({status:'ready',discovered:1,imported:1,retained:1,compiled:0,compiling:1,lastCompletedAt:initial})
 await f.spaces.knowledge.process();expect((await new SourceImports(deps).list())[0]).toMatchObject({compiled:1,compiling:0})
 f.advance();await imports.tick();expect(Object.values((await f.store.read()).memory!.sources)).toHaveLength(1)
})

it('withdraws deleted and revoked source evidence, and permits fresh authorized restoration without replaying tombstones',async()=>{
 const f=await fixture();let docs=[source(),source('other','All releases need a review.')],denied=false
 const connector:SourceConnector={id:'docs',kind:'http',completeSnapshot:true,projectId:binding.id,actorId:owner,pollIntervalSeconds:60,poll:async()=>{if(denied)throw new DeliveryError('source_access_revoked','private provider body',403);return docs}}
 const imports=new SourceImports({store:f.store,connectors:[connector],knowledge:async()=>f.spaces.knowledge,now:f.now})
 await imports.tick();const original=Object.values((await f.store.read()).memory!.sources)[0]
 docs=[source()];f.advance();await imports.tick();expect((await imports.list())[0]).toMatchObject({retained:1,removed:1})
 denied=true;f.advance();await imports.tick();expect((await imports.list())[0]).toMatchObject({status:'failed',errorCode:'source_access_revoked',retained:0})
 await expect(f.spaces.knowledge.source(binding.id,reader,{sourceKey:sourceKey(original)})).rejects.toMatchObject({code:'source_not_found'})
 denied=false;await imports.retry('docs');await imports.tick();expect((await imports.list())[0]).toMatchObject({retained:1,status:'ready'})
 expect(Object.values((await f.store.read()).memory!.sources)[0].revision).not.toBe(original.revision)
})

it('does not infer deletion or claim successful completion after a failed or foreign snapshot',async()=>{
 const f=await fixture();let fail=false,foreign=false
 const connector:SourceConnector={id:'docs',kind:'http',completeSnapshot:true,projectId:binding.id,actorId:owner,pollIntervalSeconds:60,poll:async()=>{if(fail)throw new Error('provider credential must not escape');return foreign?[{...source(),projectId:'other'}]:[source()]}}
 const imports=new SourceImports({store:f.store,connectors:[connector],knowledge:async()=>f.spaces.knowledge,now:f.now})
 await imports.tick();f.advance();fail=true;await imports.tick();const row=(await imports.list())[0]
 expect(row).toMatchObject({status:'failed',retained:1,lastCompletedAt:initial,errorCode:'source_unavailable'});expect(JSON.stringify(row)).not.toContain('credential')
 fail=false;foreign=true;await imports.retry('docs');await imports.tick();expect((await imports.list())[0]).toMatchObject({status:'failed',errorCode:'source_scope_mismatch',retained:1})
})

it('fences competing importers and abandons a snapshot when its configuration changes during provider I/O',async()=>{
 const f=await fixture();let release!:()=>void,started!:()=>void
 const waiting=new Promise<void>(resolve=>started=resolve),gate=new Promise<void>(resolve=>release=resolve)
 const connector:SourceConnector={id:'docs',revision:'1',projectId:binding.id,actorId:owner,pollIntervalSeconds:60,poll:async()=>{started();await gate;return[source()]}}
 const deps={store:f.store,connectors:[connector],knowledge:async()=>f.spaces.knowledge,now:f.now},imports=new SourceImports(deps),pending=imports.tick();await waiting
 expect(await new SourceImports(deps).tick()).toBe(0)
 connector.revision='2';release();await pending;expect(Object.values((await f.store.read()).memory?.sources??{})).toEqual([])
 f.advance(121000);await imports.tick();expect((await imports.list())[0].retained).toBe(1)
})

it('stores source credentials privately, redacts reads and rejects lost updates or moving an import to another project',async()=>{
 const path=await mkdtemp(join(tmpdir(),'pod-source-registry-'))
 try{
  const registry=new SourceRegistry(path);await registry.initialize()
  const input:SourceConnection={id:'notion',kind:'notion',name:'Handbook',projectId:binding.id,actorId:owner,audience:'project',retentionDays:90,pollIntervalSeconds:3600,token:'fixture-private-token',pageIds:['a'.repeat(32)]}
  const saved=await registry.save(input)
  expect(JSON.stringify(publicSource(saved))).not.toContain(input.token);expect((await stat(join(path,'sources.json'))).mode&0o777).toBe(0o600)
  const restarted=new SourceRegistry(path);await restarted.initialize();expect((await restarted.list())[0].config.token).toBe(input.token)
  await expect(registry.save({...input,name:'Lost update'})).rejects.toMatchObject({code:'source_configuration_changed'})
  await expect(registry.save({...input,projectId:'other'},saved.revision)).rejects.toMatchObject({code:'source_identity_conflict'})
  expect(await readFile(join(path,'sources.json'),'utf8')).toContain('fixture-private-token')
 }finally{await rm(path,{recursive:true,force:true})}
})

it('imports board context through the selected project adapter and reports missing mappings as a setup gap',async()=>{
 const f=await development(),path=await mkdtemp(join(tmpdir(),'pod-board-import-'))
 try{
  const registry=new SourceRegistry(path);await registry.initialize()
  await registry.save({id:'jira',kind:'board',projectId:f.project.id,actorId:'owner',audience:'project',retentionDays:30,pollIntervalSeconds:60})
  let missing=true,calls=0
  f.board.getContext=async input=>{expect(input.project.board.projectId).toBe('native');expect(input.requireComplete).toBe(true);calls++;if(missing)throw new DeliveryError('source_mapping_required','Configure listContext',409);return [{id:'JIRA-7',projectId:f.project.id,source:'jira',revision:'1',text:'Release requires an independent review.'}]}
  const imports=new SourceImports({store:f.store,registry,board:f.board,knowledge:async()=>f.c.lifecycle.knowledge})
  await imports.tick();expect((await imports.list())[0]).toMatchObject({status:'failed',errorCode:'source_mapping_required',retained:0})
  missing=false;await imports.retry('jira');await imports.tick();expect((await imports.list())[0]).toMatchObject({status:'ready',retained:1,compiled:1});expect(calls).toBe(2)
 }finally{await rm(path,{recursive:true,force:true})}
})

it('expands version-bound original context with fresh membership, project isolation and expiry checks',async()=>{
 const f=await fixture(),doc=source();await f.spaces.ingest({eventId:'one',actorId:owner,source:doc});const key=sourceKey(doc)
 const first=await f.spaces.knowledge.source(binding.id,reader,{sourceKey:key,length:25})
 expect(first.text).toBe(doc.text.slice(0,25));expect(first.nextOffset).toBe(25)
 const second=await f.spaces.knowledge.source(binding.id,reader,{sourceKey:key,offset:first.nextOffset,version:first.version})
 expect(first.text+second.text).toBe(doc.text)
 await expect(f.spaces.knowledge.source(binding.id,reader,{sourceKey:key,version:'wrong'})).rejects.toMatchObject({code:'source_revision_changed'})
 await expect(f.spaces.knowledge.source('other',reader,{sourceKey:key})).rejects.toMatchObject({status:403})
 await f.spaces.save({...binding,expectedRevision:1,members:[binding.members[0]]})
 await expect(f.spaces.knowledge.source(binding.id,reader,{sourceKey:key})).rejects.toMatchObject({status:403})
 await f.spaces.knowledge.retract(binding.id,owner,key,'Withdrawn by the source owner.')
 await expect(f.spaces.knowledge.source(binding.id,owner,{sourceKey:key})).rejects.toMatchObject({code:'source_not_found'})
})

it('does not expose internal source context to customers or superseded evidence through old pointers',async()=>{
 const f=await development({teamPolicy:{approvalMode:'scope',maxCostMicros:100000,assignmentReserveMicros:1000,autoClarify:false,standupHourUtc:9,customerActorIds:['customer']}}),wiki=f.c.lifecycle.knowledge,doc={...source(),projectId:f.project.id,owner:'owner'}
 await wiki.ingest({eventId:'private',actorId:'owner',source:doc})
 await expect(wiki.source(f.project.id,'customer',{sourceKey:sourceKey(doc)})).rejects.toMatchObject({code:'source_not_found'})
 const next={...doc,revision:'2',text:'Deployments require approval by the release owner.',occurredAt:'2026-11-18T00:00:00.000Z'}
 await wiki.ingest({eventId:'new',actorId:'owner',source:next})
 await expect(wiki.source(f.project.id,'owner',{sourceKey:sourceKey(doc)})).rejects.toMatchObject({code:'source_revision_changed'})
})

it('serves source expansion through authenticated HTTP and rechecks access on each request',async()=>{
 const f=await development(),doc={...source(),projectId:f.project.id,owner:'owner'};await f.c.lifecycle.ingest({eventId:'one',actorId:'owner',source:doc})
 const token='fixture-internal-token-long-enough',server=createCoordinatorService({token,coordinator:f.c})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address() as {port:number},url=`http://127.0.0.1:${address.port}/v1/projects/pilot/sources/${sourceKey(doc)}?actorId=owner&length=40`
 try{expect((await fetch(url)).status).toBe(401);expect((await fetch(url,{headers:{authorization:`Bearer ${token}`}})).status).toBe(200);f.denied.add('owner');expect((await fetch(url,{headers:{authorization:`Bearer ${token}`}})).status).toBe(403)}finally{await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

it('reads only selected Notion pages, retains properties and rejects incomplete markdown or foreign page identities',async()=>{
 const id='a'.repeat(32),config:SourceConnection={id:'notion',kind:'notion',projectId:binding.id,actorId:owner,audience:'project',retentionDays:30,pollIntervalSeconds:3600,token:'fixture-token',pageIds:[id]};let incomplete=false,foreign=false
 const paths:string[]=[],connector=createSourceConnector(config,async(input,init)=>{const path=new URL(String(input)).pathname;paths.push(path);expect((init?.headers as any)['Notion-Version']).toBe('2026-03-11');return Response.json(path.endsWith('/markdown')?{markdown:'Emergency fixes need the incident lead.',truncated:incomplete,unknown_block_ids:[]}:{id:foreign?'b'.repeat(32):id,last_edited_time:initial,properties:{Name:{type:'title',title:[{plain_text:'Deployment policy'}]},Status:{type:'status',status:{name:'Approved'}}}})})
 expect((await connector.poll())[0]).toMatchObject({title:'Deployment policy',kind:'document'});expect((await connector.poll())[0].text).toContain('Status: Approved');expect(paths.some(path=>path.includes('/search'))).toBe(false)
 incomplete=true;await expect(connector.poll()).rejects.toMatchObject({code:'source_scan_incomplete'})
 incomplete=false;foreign=true;await expect(connector.poll()).rejects.toMatchObject({code:'source_scope_mismatch'})
})

it('rejects Notion cursor cycles and revoked API access without accepting a partial collection',async()=>{
 const config:SourceConnection={id:'notion',kind:'notion',projectId:binding.id,actorId:owner,audience:'project',retentionDays:30,pollIntervalSeconds:3600,token:'fixture-token',dataSourceIds:['c'.repeat(32)]}
 await expect(createSourceConnector(config,async()=>Response.json({results:[],has_more:true,next_cursor:'repeat'})).poll()).rejects.toMatchObject({code:'source_scan_incomplete'})
 await expect(createSourceConnector(config,async()=>new Response('',{status:403})).poll()).rejects.toMatchObject({code:'source_access_revoked'})
})


it.skipIf(!process.env.WORKFLOW_TEST_DATABASE_URL)('keeps standalone source configuration, receipts and exact context across a PostgreSQL runtime restart',async()=>{
 const {startCoordinator}=await import('../src/main.js'),path=await mkdtemp(join(tmpdir(),'pod-source-runtime-'))
 const env={COORDINATOR_DATABASE_URL:process.env.WORKFLOW_TEST_DATABASE_URL,COORDINATOR_NAMESPACE:`sources-${crypto.randomUUID()}`,COORDINATOR_CONNECTIONS_DIRECTORY:join(path,'connections'),COORDINATOR_INTERNAL_TOKEN:'fixture-private-token-long-enough',NESTERAI_CAPABILITIES:'knowledge',COORDINATOR_PORT:'0'}
 let runtime=await startCoordinator(env)
 const request=async(endpoint:string,body?:unknown)=>{const response=await fetch(`http://127.0.0.1:${runtime.port}${endpoint}`,{method:body?'POST':'GET',headers:{authorization:`Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});expect(response.status).toBeLessThan(300);return response.json()}
 try{
  await request('/v1/spaces',binding)
  const configured=await request('/v1/source-imports',{id:'notion',kind:'notion',name:'Handbook',enabled:false,projectId:binding.id,actorId:owner,audience:'project',retentionDays:90,pollIntervalSeconds:3600,token:'fixture-token',pageIds:['a'.repeat(32)]})
  expect(JSON.stringify(configured)).not.toContain('fixture-token')
  await request('/v1/memory/sources',{eventId:'one',actorId:owner,source:source()})
  const before=await request(`/v1/projects/${binding.id}/sources/${sourceKey(source())}?actorId=${encodeURIComponent(reader)}`)
  await runtime.close();runtime=await startCoordinator(env)
  const after=await request(`/v1/projects/${binding.id}/sources/${sourceKey(source())}?actorId=${encodeURIComponent(reader)}`)
  expect(after.text).toBe(before.text);expect((await request('/v1/source-imports')).imports[0]).toMatchObject({id:'notion',status:'paused',retained:0})
 }finally{await runtime.close();await rm(path,{recursive:true,force:true})}
})


it('keeps file-managed credentials authoritative on restart and refuses console overrides',async()=>{
 const path=await mkdtemp(join(tmpdir(),'pod-file-sources-'))
 try{
  const config:SourceConnection={id:'docs',kind:'google_doc',documentId:'fixture-doc',projectId:binding.id,actorId:owner,audience:'project',retentionDays:30,pollIntervalSeconds:60,token:'first-private-token'}
  const first=new SourceRegistry(path,[config]);await first.initialize()
  await expect(first.save(config,(await first.list())[0].revision)).rejects.toMatchObject({code:'file_managed_source'})
  const next=new SourceRegistry(path,[{...config,token:'rotated-private-token'}]);await next.initialize()
  expect((await next.list())[0].config.token).toBe('rotated-private-token');expect(publicSource((await next.list())[0]).managedBy).toBe('file')
  expect(await readFile(join(path,'sources.json'),'utf8')).not.toContain('private-token')
 }finally{await rm(path,{recursive:true,force:true})}
})

it('paginates selected Notion data-source rows and validates each row parent before importing content',async()=>{
 const database='c'.repeat(32),first='a'.repeat(32),second='b'.repeat(32),config:SourceConnection={id:'notion',kind:'notion',projectId:binding.id,actorId:owner,audience:'project',retentionDays:30,pollIntervalSeconds:3600,token:'fixture-token',dataSourceIds:[database]}
 const pages:string[]=[],connector=createSourceConnector(config,async(input,init)=>{
  const path=new URL(String(input)).pathname
  if(path.endsWith('/query')){const cursor=JSON.parse(String(init?.body)).start_cursor;pages.push(cursor??'first');const id=cursor?second:first;return Response.json({results:[{object:'page',id,parent:{type:'data_source_id',data_source_id:database}}],has_more:!cursor,next_cursor:cursor?null:'next'})}
  const id=path.split('/')[3]
  return Response.json(path.endsWith('/markdown')?{markdown:'Release needs an independent review.',truncated:false,unknown_block_ids:[]}:{id,last_edited_time:initial,properties:{Name:{type:'title',title:[{plain_text:id===first?'Policy A':'Policy B'}]}}})
 })
 const sources=await connector.poll();expect(sources).toHaveLength(2);expect(pages).toEqual(['first','next']);expect(sources.map(source=>source.title)).toEqual(['Policy A','Policy B'])
 await expect(createSourceConnector(config,async()=>Response.json({results:[{object:'page',id:first,parent:{type:'data_source_id',data_source_id:'d'.repeat(32)}}],has_more:false})).poll()).rejects.toMatchObject({code:'source_scope_mismatch'})
})

it('repository document imports retain authorized evidence and withdraw deleted files and revoked repository access',async()=>{
 const f=await fixture(),path=await mkdtemp(join(tmpdir(),'pod-repo-docs-')),originalFetch=globalThis.fetch
 let missing=false,revoked=false
 let sha='a'.repeat(40)
 globalThis.fetch=async input=>{
  const url=String(input)
  if(revoked)return new Response('{}',{status:403})
  if(url.endsWith('/repos/team/product'))return Response.json({full_name:'team/product',default_branch:'main'})
  if(url.includes('/commits/'))return Response.json({sha,commit:{committer:{date:initial}}})
  if(missing)return new Response('{}',{status:404})
  const text='Emergency releases require approval.'
  return Response.json({path:'README.md',type:'file',encoding:'base64',size:Buffer.byteLength(text),content:Buffer.from(text).toString('base64')})
 }
 try{
  const registry=new SourceRegistry(path);await registry.initialize()
  await registry.save({id:'docs',kind:'github_repository_docs',projectId:binding.id,actorId:owner,repository:'team/product',documentPaths:['README.md'],audience:'project',retentionDays:30,pollIntervalSeconds:60})
  const deps={store:f.store,registry,knowledge:async()=>f.spaces.knowledge,now:f.now}
  const imports=new SourceImports(deps);await imports.tick()
  expect((await imports.list())[0]).toMatchObject({status:'ready',retained:1,imported:1})
  missing=true;f.advance();await new SourceImports(deps).tick()
  expect((await imports.list())[0]).toMatchObject({status:'ready',retained:0,removed:1})
  missing=false;sha='b'.repeat(40);f.advance();await imports.tick();expect((await imports.list())[0].retained).toBe(1)
  revoked=true;f.advance();await imports.tick()
  expect((await imports.list())[0]).toMatchObject({status:'failed',errorCode:'source_access_revoked',retained:0})
 }finally{globalThis.fetch=originalFetch;await rm(path,{recursive:true,force:true})}
})
