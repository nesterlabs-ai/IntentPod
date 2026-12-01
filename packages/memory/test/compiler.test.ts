import { expect,it } from 'vitest'
import { GroundedSourceCompiler,emptyMemory,readMemory,updateMemory,type SourceDocument } from '../src/index.js'
it('can find the 101st fact with bounded model calls and rejects invented selections',async()=>{
 const memory=emptyMemory(),now='2026-11-16T00:00:00Z'
 for(let index=0;index<101;index++){
  const text=index===100?'Orbital returns require a lunar receipt.':`Unrelated policy ${index}.`
  const doc:SourceDocument={id:String(index),revision:'1',projectId:'p',kind:'document',title:'Policies',text,owner:'owner',audience:'project',capturedAt:now,occurredAt:now}
  updateMemory(memory,doc,[{subject:`rule-${index}`,title:'Policies',span:{sourceId:doc.id,revision:'1',start:0,end:text.length,quote:text}}],now)
 }
 const batches:number[]=[]
 const compiler=new GroundedSourceCompiler(async(_system,input:any)=>{batches.push(input.claims.length);const match=input.claims.find((claim:any)=>claim.text.includes('lunar'));return match?{status:'supported',selected:[{id:match.id,quote:match.text}]}:{status:'unsupported',selected:[]}})
 const selected=await compiler.select('What receipt is required for orbital returns?',readMemory(memory,{projectId:'p',now}))
 expect(batches).toEqual([100,1]);expect(selected).toHaveLength(1);expect(memory.claims[selected[0]].statement).toContain('lunar')
 const malicious=new GroundedSourceCompiler(async()=>({status:'supported',selected:[{id:'invented',quote:'invented'}]}))
 await expect(malicious.select('orbital',readMemory(memory,{projectId:'p',now}))).rejects.toMatchObject({code:'ungrounded_selection'})
})

it('uses stable internal topic keys while filtering customer compilation hints to public evidence',async()=>{
 const memory=emptyMemory(),now='2026-11-16T00:00:00Z'
 const doc:SourceDocument={id:'customer',revision:'1',projectId:'p',kind:'document',title:'Refund policy',text:'Refunds require a receipt.',owner:'owner',audience:'customer',capturedAt:now,occurredAt:now}
 updateMemory(memory,doc,[{subject:'refund-policy',title:doc.title,span:{sourceId:doc.id,revision:'1',start:0,end:doc.text.length,quote:doc.text}}],now)
 const privateDoc={...doc,id:'private',audience:'project' as const,text:'PRIVATE escalation instructions.'}
 updateMemory(memory,privateDoc,[{subject:'refund-policy',title:doc.title,span:{sourceId:privateDoc.id,revision:'1',start:0,end:privateDoc.text.length,quote:privateDoc.text}}],now)
 const next={...doc,id:'customer-2',text:'Refunds take seven days.'}
 const compiler=new GroundedSourceCompiler(async(_system,input:any)=>{
  expect(input.existingSubjects[0].subject).toBe('refund-policy');expect(JSON.stringify(input.existingSubjects)).not.toContain('PRIVATE')
  return {claims:[{subject:input.existingSubjects[0].subject,title:doc.title,quote:next.text,status:'current'}]}
 })
 expect((await compiler.compile(next,memory,now))[0].subject).toBe('refund-policy')
})
