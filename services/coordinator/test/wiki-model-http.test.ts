import { createServer } from 'node:http'
import { afterEach,expect,it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { GroundedMemoryCompiler,type SourceDocument } from '@nester/memory'
import { KnowledgeSpaces } from '../src/spaces.js'
const cleanups:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const close of cleanups.splice(0))await close()})

it('compiles and answers through the real HTTP model transport, and recovers a model outage without publishing raw text',async()=>{
 const owner='member:owner@example.test',reader='member:reader@example.test',store=new InMemoryWorkflowStore(),calls:string[]=[]
 let unavailable=false,invalidLayout=false,now='2026-11-16T00:00:00.000Z'
 const model=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk)
  const request=JSON.parse(Buffer.concat(chunks).toString('utf8')),system=request.messages[0].content,input=JSON.parse(request.messages[1].content)
  expect(req.headers.authorization).toBe('Bearer synthetic-model-key')
  if(unavailable){res.writeHead(503);res.end('provider diagnostics that must remain private');return}
  let result:unknown
  if(system.startsWith('Classify retained source text')){calls.push('extract');const quote=input.source.text;result={claims:[{subject:'refund-policy',title:'Refund policy',quote,start:0,end:quote.length,status:'current'}]}}
  else if(system.startsWith('Organize an evidence-backed wiki page')){calls.push('organize');result={kind:'process',sections:[{heading:'Refund requirements',claimIds:invalidLayout?['fabricated']:input.facts.map((fact:any)=>fact.id)}],links:[]}}
  else if(system.startsWith('Select source claims')){calls.push('select');const claim=input.claims.find((claim:any)=>claim.text.includes('receipt'));result=claim?{status:'supported',selected:[{id:claim.id,quote:claim.text}]}:{status:'unsupported',selected:[]}}
  else throw new Error('Unexpected model request')
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(result)}}]}))
 })
 await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));cleanups.push(()=>new Promise<void>((resolve,reject)=>model.close(error=>error?reject(error):resolve())))
 const compiler=new GroundedMemoryCompiler({baseUrl:`http://127.0.0.1:${(model.address() as {port:number}).port}/v1`,apiKey:'synthetic-model-key',model:'synthetic-grounding'})
 const spaces=new KnowledgeSpaces(store,compiler,()=>now)
 await spaces.save({id:'handbook',kind:'space',name:'Handbook',revision:0,members:[{email:'owner@example.test',role:'owner'},{email:'reader@example.test',role:'reader'}]})
 const source=(id:string,text:string):SourceDocument=>({id,projectId:'handbook',revision:'1',kind:'document',title:'Refund policy',text,owner,audience:'project',capturedAt:now,occurredAt:now})
 expect((await spaces.ingest({eventId:'first',actorId:owner,source:source('one','Refunds require an original receipt.')})).processing).toBe('completed')
 expect((await spaces.ingest({eventId:'second',actorId:owner,source:source('two','Refunds take seven days to process.')})).processing).toBe('completed')
 let view=await spaces.view('handbook',reader)
 expect(view.wiki.pages).toHaveLength(1);expect(view.wiki.pages[0].sections[0].claims).toHaveLength(2)
 expect(view.wiki.pages[0].sections[0].claims.every(claim=>claim.status==='current')).toBe(true)
 const answer=await spaces.answer('handbook',reader,'What evidence is needed for refunds?')
 expect(answer.status).toBe('answered');expect(answer.citations[0].quote).toBe('Refunds require an original receipt.')
 unavailable=true
 const receipt=await spaces.ingest({eventId:'third',actorId:owner,source:source('three','Refunds require a purchase reference.')})
 expect(receipt.processing).toBe('pending');view=await spaces.view('handbook',reader)
 expect(view.wiki.pages[0].sections[0].claims).toHaveLength(2);expect(JSON.stringify(view)).not.toContain('provider diagnostics')
 unavailable=false;now='2026-11-16T00:00:03.000Z';await spaces.knowledge.process()
 expect((await spaces.view('handbook',reader)).wiki.pages[0].sections[0].claims).toHaveLength(3)
 invalidLayout=true
 expect((await spaces.ingest({eventId:'fourth',actorId:owner,source:source('four','Refunds need review by Finance.')})).processing).toBe('pending')
 expect((await spaces.view('handbook',reader)).wiki.pages[0].sections[0].claims).toHaveLength(3)
 expect(calls.filter(call=>call==='organize').length).toBeGreaterThanOrEqual(4);expect(calls).toContain('select')
})
