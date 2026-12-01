import { describe, expect, it } from 'vitest'
import { emptyMemory, expireMemory, replaceProvisionalClaims, sourceKey, updateMemory, type ClaimDraft, type MemoryCompiler, type SourceDocument } from '@nester/memory'
import { editWikiPage, emptyWikiGraph, readWikiGraph, SourceWikiCompiler, synchronizeWiki, wikiPageId } from '../src/knowledge-graph.js'
const now='2026-11-16T00:00:00.000Z'
const source=(id:string,text:string,fields:Partial<SourceDocument>={}):SourceDocument=>({id,revision:'1',projectId:'p',kind:'document',title:'Refund policy',text,owner:'owner',audience:'project',capturedAt:now,occurredAt:now,...fields})
const draft=(doc:SourceDocument,fields:Partial<ClaimDraft>={}):ClaimDraft=>({subject:'refund-policy',title:'Refund policy',span:{sourceId:doc.id,revision:doc.revision,start:0,end:doc.text.length,quote:doc.text},...fields})
const organize:MemoryCompiler['completeJson']=async(_system,input:any)=>({kind:'process',sections:[{heading:'Policy',claimIds:input.facts.map((fact:any)=>fact.id)}],links:[]})

describe('evidence-backed wiki graph',()=>{
 it('accumulates compatible facts and exceptions at a stable page and keeps source-linked revisions',async()=>{
  const memory=emptyMemory(),graph=emptyWikiGraph(),a=source('a','Refunds require a receipt.'),b=source('b','Refunds take seven days.'),c=source('c','Enterprise refunds take fourteen days.')
  for(const [doc,fields] of [[a,{facet:'receipt',value:'receipt'}],[b,{facet:'duration',value:'seven days'}],[c,{facet:'duration',value:'fourteen days',context:'enterprise'}]] as const){updateMemory(memory,doc,[draft(doc,fields)],now);synchronizeWiki(graph,memory,'p',now)}
  const view=readWikiGraph(graph,memory,{projectId:'p',now}),page=view.pages[0]
  expect(page.id).toBe(wikiPageId('p','refund-policy'));expect(page.revision).toBe(3);expect(page.history).toHaveLength(2);expect(page.history[0].changes.added.map(claim=>claim.statement)).toEqual([b.text,c.text])
  expect(page.sections.flatMap(section=>section.claims).map(claim=>claim.status)).toEqual(['current','current','current'])
  expect(page.markdown).toContain(a.text);expect(page.markdown).toContain(c.text)
  const compiler=new SourceWikiCompiler({compile:async doc=>[draft(doc,{subject:'new-slug',aliases:['Money back']})],select:async()=>[],completeJson:organize})
  const d=source('d','Money back requires an original receipt.'),result=await compiler.compile(d,memory,graph,now)
  expect(result.drafts[0].subject).toBe('refund-policy')
  replaceProvisionalClaims(memory,d,result.drafts,now);synchronizeWiki(graph,memory,'p',now,'compiler',result.plans)
  expect(Object.values(graph.pages)).toHaveLength(1);expect(readWikiGraph(graph,memory,{projectId:'p',now}).pages[0].aliases).toContain('Money back')
 })
 it('tracks precise contradictions but does not let the compiler resolve authority',async()=>{
  const memory=emptyMemory(),graph=emptyWikiGraph(),a=source('a','Refunds take seven days.'),b=source('b','Refunds take fourteen days.')
  updateMemory(memory,a,[draft(a,{facet:'duration',value:'seven days'})],now);updateMemory(memory,b,[draft(b,{facet:'duration',value:'fourteen days'})],now);synchronizeWiki(graph,memory,'p',now)
  expect(Object.values(memory.claims).map(claim=>claim.status)).toEqual(['contested','contested'])
  const malicious=new SourceWikiCompiler({compile:async doc=>[draft(doc,{supersedes:[Object.keys(memory.claims)[0]]})],select:async()=>[]})
  await expect(malicious.compile(source('c','Refunds take one day.'),memory,graph,now)).rejects.toMatchObject({code:'supersession_requires_authority'})
 })
 it('bounds extraction and layout calls, shifts exact source spans and never drops facts',async()=>{
  const text=Array.from({length:130},(_,index)=>`Refund rule ${index}: use receipt ${index}.`).join('\n'),doc=source('many',text)
  const seen:number[]=[],layout:number[]=[]
  const model:MemoryCompiler={compile:async part=>{seen.push(part.text.length);return [...part.text.matchAll(/[^\n]+/g)].map(match=>draft(part,{span:{sourceId:part.id,revision:part.revision,start:match.index!,end:match.index!+match[0].length,quote:match[0]}}))},select:async()=>[],completeJson:async(system,input:any)=>{layout.push(input.facts.length);return organize!(system,input)}}
  const result=await new SourceWikiCompiler(model).compile(doc,emptyMemory(),emptyWikiGraph(),now)
  expect(seen.every(size=>size<=12000)).toBe(true);expect(layout.length).toBeGreaterThan(1);expect(layout.every(size=>size<=25)).toBe(true)
  expect(result.plans[0].sections.flatMap(section=>section.claimIds)).toHaveLength(130)
  expect(result.drafts.every(claim=>text.slice(claim.span.start,claim.span.end)===claim.span.quote)).toBe(true)
 })
 it('rejects dropped evidence, fabricated links and unknown IDs from model organization',async()=>{
  const doc=source('a','Refunds require a receipt.')
  for(const plan of [{kind:'topic',sections:[],links:[]},{kind:'topic',sections:[{heading:'Policy',claimIds:['fabricated']}],links:[]}]){
   const compiler=new SourceWikiCompiler({compile:async doc=>[draft(doc)],select:async()=>[],completeJson:async()=>plan})
   await expect(compiler.compile(doc,emptyMemory(),emptyWikiGraph(),now)).rejects.toBeDefined()
  }
  const model:MemoryCompiler={compile:async doc=>[draft(doc)],select:async()=>[],completeJson:async(_system,input:any)=>({kind:'topic',sections:[{heading:'Policy',claimIds:input.facts.map((fact:any)=>fact.id)}],links:[{targetKey:'private-other-space',kind:'depends_on',claimIds:[input.facts[0].id]}]})}
  await expect(new SourceWikiCompiler(model).compile(doc,emptyMemory(),emptyWikiGraph(),now)).rejects.toMatchObject({code:'ungrounded_wiki_link'})
 })
 it('keeps manual organization across reads, rejects stale edits and forbids rolling evidence back',()=>{
  const memory=emptyMemory(),graph=emptyWikiGraph(),a=source('a','Refunds require a receipt.')
  updateMemory(memory,a,[draft(a)],now);synchronizeWiki(graph,memory,'p',now)
  const page=Object.values(graph.pages)[0],sections=[{heading:'Eligibility',claimIds:page.sections[0].claimIds}]
  editWikiPage(graph,memory,{projectId:'p',pageId:page.id,expectedRevision:1,actorId:'owner',sections},now)
  expect(synchronizeWiki(graph,memory,'p',now)).toEqual([])
  expect(graph.pages[page.id].sections[0].heading).toBe('Eligibility')
  expect(()=>editWikiPage(graph,memory,{projectId:'p',pageId:page.id,expectedRevision:1,actorId:'owner',sections},now)).toThrow('Reload')
  const b=source('b','Refunds take seven days.');updateMemory(memory,b,[draft(b)],now);synchronizeWiki(graph,memory,'p',now)
  expect(()=>editWikiPage(graph,memory,{projectId:'p',pageId:page.id,expectedRevision:3,actorId:'owner',restoreRevision:1},now)).toThrow('omitted')
 })
 it('purges expired provenance and derived layouts while preserving other retained evidence',()=>{
  const memory=emptyMemory(),graph=emptyWikiGraph(),secret=source('secret','SECRET_POLICY_LABEL',{retainUntil:'2026-11-17T00:00:00Z'}),publicDoc=source('other','Refunds require a receipt.')
  updateMemory(memory,secret,[draft(secret,{title:'SECRET_POLICY_LABEL',context:'SECRET_POLICY_LABEL'})],now);synchronizeWiki(graph,memory,'p',now)
  updateMemory(memory,publicDoc,[draft(publicDoc)],now);synchronizeWiki(graph,memory,'p',now)
  const later='2026-11-18T00:00:00Z';expireMemory(memory,later);synchronizeWiki(graph,memory,'p',later)
  expect(JSON.stringify(graph)).not.toContain('SECRET_POLICY_LABEL');expect(JSON.stringify(graph)).not.toContain(sourceKey(secret));expect(Object.values(graph.pages)).toHaveLength(1)
 })
 it('filters page metadata, relations and history by current audience and source capability',()=>{
  const memory=emptyMemory(),graph=emptyWikiGraph(),privateDoc=source('secret','Private escalation account.'),customerDoc=source('customer','Refunds require a receipt.',{audience:'customer',kind:'meeting'})
  updateMemory(memory,privateDoc,[draft(privateDoc,{title:'PRIVATE TITLE'})],now);updateMemory(memory,customerDoc,[draft(customerDoc)],now);synchronizeWiki(graph,memory,'p',now)
  const customer=readWikiGraph(graph,memory,{projectId:'p',now,customer:true})
  expect(JSON.stringify(customer)).not.toContain('PRIVATE');expect(customer.pages[0].history).toEqual([])
  const meetings=readWikiGraph(graph,memory,{projectId:'p',now,meetingsOnly:true});expect(meetings.pages[0].sections.flatMap(section=>section.claims)).toHaveLength(1)
  expect(readWikiGraph(graph,memory,{projectId:'another',now}).pages).toEqual([])
 })
 it('creates evidence-backed related edges for distinct topics sharing a source',()=>{
  const memory=emptyMemory(),graph=emptyWikiGraph(),doc=source('a','Refunds require a receipt. Finance handles refunds.')
  updateMemory(memory,doc,[draft(doc),draft(doc,{subject:'finance',title:'Finance'})],now);synchronizeWiki(graph,memory,'p',now)
  const view=readWikiGraph(graph,memory,{projectId:'p',now});expect(view.pages).toHaveLength(2);expect(view.edges).toHaveLength(2);expect(view.edges.every(edge=>edge.kind==='related'&&!edge.proposed)).toBe(true)
 })
})

it('keeps inferred business edges explicitly proposed with retained evidence IDs',async()=>{
 const memory=emptyMemory(),graph=emptyWikiGraph(),finance=source('finance','Finance handles refunds.',{audience:'customer'})
 updateMemory(memory,finance,[draft(finance,{subject:'finance',title:'Finance'})],now);synchronizeWiki(graph,memory,'p',now)
 const model:MemoryCompiler={compile:async doc=>[draft(doc)],select:async()=>[],completeJson:async(_system,input:any)=>({kind:'process',sections:[{heading:'Policy',claimIds:input.facts.map((fact:any)=>fact.id)}],links:[{targetKey:'finance',kind:'depends_on',claimIds:[input.facts[0].id]}]})}
 const doc=source('policy','Refunds require Finance approval.',{audience:'customer'}),compiled=await new SourceWikiCompiler(model).compile(doc,memory,graph,now)
 replaceProvisionalClaims(memory,doc,compiled.drafts,now);synchronizeWiki(graph,memory,'p',now,'compiler',compiled.plans)
 const view=readWikiGraph(graph,memory,{projectId:'p',now}),edge=view.edges.find(edge=>edge.kind==='depends_on')!
 expect(edge.proposed).toBe(true);expect(edge.to).toBe(wikiPageId('p','finance'));expect(readWikiGraph(graph,memory,{projectId:'p',now,customer:true}).edges).toEqual([])
})
