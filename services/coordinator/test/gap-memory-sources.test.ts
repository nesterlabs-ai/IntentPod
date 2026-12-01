import {expect,it} from 'vitest'
import {emptyMemory,readMemory,updateMemory,sectionClaims,sourceKey,type SourceDocument} from '@nester/delivery'
import {GroundedMemoryCompiler} from '../src/memory-compiler.js'
import {createSourceConnector,type SourceConnection} from '../src/sources.js'
const now='2026-11-12T12:00:00Z',source:SourceDocument={id:'rule',projectId:'pilot',kind:'document',revision:'1',title:'Invoice totals',text:'Invoice totals do not change after approval.',owner:'owner',audience:'project',capturedAt:now,occurredAt:now}
const model=(value:unknown)=>new GroundedMemoryCompiler({baseUrl:'https://model.example.test/v1',apiKey:'fixture',model:'configured'},async()=>Response.json({choices:[{message:{content:JSON.stringify(value)}}]}))
it('compiles exact negative claims across source kinds into one stable subject without synthesized facts',async()=>{
 const memory=emptyMemory(),compiler=model({claims:[{subject:'invoice-totals',title:'Invoice totals',quote:source.text,status:'current'}]});const drafts=await compiler.compile(source,memory,now);updateMemory(memory,source,drafts,now)
 const second={...source,id:'pr',kind:'pull_request' as const,text:'Invoice totals do not change after approval.'};updateMemory(memory,second,await compiler.compile(second,memory,now),now);expect(Object.values(memory.subjects)).toHaveLength(1);expect(Object.values(memory.claims).every(claim=>claim.statement.includes('do not'))).toBe(true)
 const observations=readMemory(memory,{projectId:'pilot',now}),claim=observations[0].claims[0];expect(await model({status:'supported',selected:[{id:claim.id,quote:claim.statement}]}).select('Can an approved total be recalculated?',observations)).toEqual([claim.id]);await expect(model({status:'supported',selected:[{id:claim.id,quote:'Totals may change.'}]}).select('Can totals change?',observations)).rejects.toMatchObject({code:'ungrounded_selection'})
})
it('rejects fabricated, ambiguous and superseding quotes and marks proposals and code observations conservatively',async()=>{
 for(const claim of [{quote:'Totals may change.'},{quote:source.text,supersedes:['old']}])await expect(model({claims:[{subject:'invoice',title:'Invoice',status:'current',...claim}]}).compile(source,emptyMemory(),now)).rejects.toMatchObject({code:'ungrounded_classification'})
 await expect(model({claims:[{subject:'invoice',title:'Invoice',status:'current',quote:'same'}]}).compile({...source,text:'same same'},emptyMemory(),now)).rejects.toThrow()
 const proposal={...source,text:'Proposed: invoice totals include tax.'};expect((await model({claims:[{subject:'invoice',title:'Invoice',quote:proposal.text,status:'current'}]}).compile(proposal,emptyMemory(),now))[0].status).toBe('proposed');expect((await model({claims:[{subject:'invoice',title:'Invoice',quote:source.text,status:'current'}]}).compile({...source,kind:'code'},emptyMemory(),now))[0].status).toBe('historical')
})
it('keeps future and internal subject titles and claim identities out of customer memory',()=>{
 const memory=emptyMemory();updateMemory(memory,{...source,audience:'customer'},[{subject:'invoice',title:'Invoice totals',span:{sourceId:'rule',revision:'1',start:0,end:source.text.length,quote:source.text},status:'current'}],now)
 updateMemory(memory,{...source,id:'private',text:'Secret roadmap acquisition.'},[{subject:'invoice',title:'Secret acquisition',span:{sourceId:'private',revision:'1',start:0,end:27,quote:'Secret roadmap acquisition.'},status:'current'}],'2026-11-12T13:00:00Z')
 const visible=readMemory(memory,{projectId:'pilot',now,customer:true});expect(JSON.stringify(visible)).not.toContain('Secret');expect(visible[0].subject.claimIds).toHaveLength(1)
})
const config:SourceConnection={id:'native',projectId:'pilot',actorId:'owner',kind:'google_doc',documentId:'doc-id',audience:'project',retentionDays:30,pollIntervalSeconds:60,googleOAuth:{clientId:'client',clientSecret:'private-secret',refreshToken:'private-refresh'}}
it('reads Google document tabs and nested tables with refreshed private credentials and stable source revisions',async()=>{
 const urls:string[]=[];const connector=createSourceConnector(config,async(input,init)=>{const url=String(input);urls.push(url);expect(init?.redirect).toBe('error');if(url.includes('/token'))return Response.json({access_token:'access',expires_in:3600});expect((init?.headers as any).authorization).toBe('Bearer access');return url.includes('docs.googleapis.com')?Response.json({documentId:'doc-id',tabs:[{tabProperties:{title:'Rules'},documentTab:{body:{content:[{table:{tableRows:[{tableCells:[{content:[{paragraph:{elements:[{textRun:{content:source.text}}]}}]}]}]}}]}}}]}):Response.json({id:'doc-id',name:'Rules',modifiedTime:now,owners:[{emailAddress:'owner@example.test'}]})},()=>Date.parse(now));const [first]=await connector.poll();expect(first.text).toContain(source.text);expect(first.owner).toBe('owner@example.test');expect((await connector.poll())[0].revision).toBe(first.revision);expect(urls.filter(url=>url.includes('/token'))).toHaveLength(1)
})
it('rejects foreign native documents and incomplete or sampled analytics reports',async()=>{
 await expect(createSourceConnector({...config,token:'token'},async()=>Response.json({id:'foreign',documentId:'foreign'})).poll()).rejects.toMatchObject({code:'source_scope_mismatch'})
 const ga4={...config,token:'token',kind:'ga4' as const,propertyId:'123',report:{dateRanges:[{startDate:'2026-11-01',endDate:'2026-11-11'}],metrics:[{name:'activeUsers'}]}}
 await expect(createSourceConnector(ga4,async()=>Response.json({rows:[],metricHeaders:[],rowCount:1001})).poll()).rejects.toMatchObject({code:'source_scan_incomplete'});await expect(createSourceConnector(ga4,async()=>Response.json({rows:[{}],metricHeaders:[],rowCount:1,metadata:{dataLossFromOtherRow:true}})).poll()).rejects.toMatchObject({code:'analytics_incomplete'})
})
it('retains repository-wide PR rationale, review comments and inline discussion with repository identity checks',async()=>{
 const paths:string[]=[];const pr={number:7,title:'Retain totals',body:'Do not recalculate approved totals.',base:{repo:{full_name:'org/repo'}},user:{login:'author'},updated_at:now,html_url:'https://github.com/org/repo/pull/7'}
 const connector=createSourceConnector({...config,token:'token',kind:'github_repository_prs',repository:'org/repo'},async input=>{const path=new URL(String(input)).pathname;paths.push(path);return Response.json(path.endsWith('/pulls')?[pr]:[{user:{login:'reviewer'},body:path.endsWith('/reviews')?'Review rationale':'Inline rationale'}])});const [record]=await connector.poll();expect(record.text).toContain('Review rationale');expect(record.text).toContain('Inline rationale');expect(paths).toContain('/repos/org/repo/pulls/7/comments')
})

it('reclassifies provisional extraction without admitting a conflicting claim as current',async()=>{
 const {fixture}=await import('./gap-fixture.js'),{ProjectLifecycle}=await import('../src/lifecycle.js'),f=await fixture(),memory=emptyMemory(),fallback=sectionClaims(source)[0],other={...source,id:'existing',text:'Invoice totals may change after approval.'}
 updateMemory(memory,other,[{subject:fallback.subject,title:'Invoice totals',status:'current',span:{sourceId:other.id,revision:other.revision,start:0,end:other.text.length,quote:other.text}}],now)
 updateMemory(memory,source,[{...fallback,status:'unresolved'}],now);await f.store.transaction(tx=>{tx.state.memory=memory})
 const lifecycle=new ProjectLifecycle({store:f.store,board:f.board,now:()=>now,propose:input=>f.c.propose(input),answer:(id,question,input)=>f.c.answerClarification(id,question,input),compiler:{compile:async()=>[{...fallback,status:'current'}],select:async()=>[]}})
 await lifecycle.classifyRetained(sourceKey(source),'owner');expect(Object.values((await f.store.read()).memory!.claims).every(claim=>claim.status==='contested')).toBe(true)
})
