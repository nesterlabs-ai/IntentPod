import {it,expect} from 'vitest'
import {anthropicModelFetch} from '../src/anthropic-model.js'
import {OpenAICompatibleScopePlanner} from '../src/planner.js'
import {GroundedMemoryCompiler} from '../src/memory-compiler.js'
const reply=(text:string,extra:Record<string,unknown>={})=>Response.json({id:'msg_fixture',type:'message',role:'assistant',model:'fixture-claude',stop_reason:'end_turn',content:[{type:'thinking',thinking:'',signature:'s'},{type:'text',text}],usage:{input_tokens:2,output_tokens:3},...extra})
const call=(transport:typeof fetch,body:Record<string,unknown>={model:'fixture-claude',messages:[{role:'system',content:'policy'},{role:'user',content:'request'}],response_format:{type:'json_object'}})=>transport('https://api.anthropic.com/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer fixture-api-key'},body:JSON.stringify(body)})
it('sends native Anthropic credentials and messages without OpenAI-only parameters',async()=>{
 let received:any
 const transport=anthropicModelFetch((async(url,init)=>{received={url:String(url),headers:new Headers(init?.headers),body:JSON.parse(String(init?.body))};return reply('{"features":[]}')}) as typeof fetch)
 const response=await call(transport)
 expect(received.url).toBe('https://api.anthropic.com/v1/messages');expect([received.headers.get('authorization'),received.headers.get('x-api-key')]).toContainEqual(expect.stringContaining('fixture-api-key'));expect(received.headers.get('anthropic-version')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
 expect(received.body).toEqual({model:'fixture-claude',max_tokens:16000,system:'policy\n\nRespond with a single JSON object only, with no Markdown fences or commentary.',messages:[{role:'user',content:'request'}]})
 expect((await response.json()).choices[0].message.content).toBe('{"features":[]}')
})
it('unwraps Markdown-fenced JSON and leaves plain text replies untouched',async()=>{
 const fenced=anthropicModelFetch((async()=>reply('```json\n{"features":[]}\n```')) as typeof fetch)
 expect(JSON.parse((await(await call(fenced)).json()).choices[0].message.content)).toEqual({features:[]})
 const prose=anthropicModelFetch((async()=>reply('```js\nx\n```')) as typeof fetch)
 expect((await(await call(prose,{model:'m',messages:[{role:'user',content:'q'}]})).json()).choices[0].message.content).toBe('```js\nx\n```')
})
it('refuses truncated completions and reports a provider reason without raw provider text',async()=>{
 const truncated=anthropicModelFetch((async()=>reply('{"fea',{stop_reason:'max_tokens'})) as typeof fetch)
 await expect(call(truncated)).rejects.toThrow('incomplete')
 for(const [status,type,reason] of [[401,'authentication_error','invalid_api_key'],[404,'not_found_error','model_not_found'],[400,'invalid_request_error','request_rejected']] as const){
  const logged:any[]=[]
  const denied=anthropicModelFetch((async()=>Response.json({type:'error',error:{type,message:'fixture-private-details'}},{status})) as typeof fetch,entry=>logged.push(entry))
  const response=await call(denied),text=await response.text()
  expect(response.status).toBe(status);expect(JSON.parse(text)).toEqual({error:'model_provider_rejected',reason});expect(text+JSON.stringify(logged)).not.toContain('fixture-private-details');expect(JSON.stringify(logged)).not.toContain('fixture-api-key');expect(logged[0]).toMatchObject({event:'anthropic_model_rejected',reason})
 }
 const refused=anthropicModelFetch((async()=>reply('',{stop_reason:'refusal'})) as typeof fetch,()=>{})
 expect((await call(refused)).status).toBe(422)
})
it('only permits the exact private model route when managed subscription transport is explicit',()=>{
 for(const Constructor of [OpenAICompatibleScopePlanner,GroundedMemoryCompiler]){
  const config={baseUrl:'http://model-gateway:3420/nesterai/v1',apiKey:'fixture',model:'m'}
  expect(()=>new Constructor(config)).toThrow();expect(()=>new Constructor({...config,managedGateway:true})).not.toThrow();expect(()=>new Constructor({...config,baseUrl:'http://other-host:3420/nesterai/v1',managedGateway:true})).toThrow()
 }
})
