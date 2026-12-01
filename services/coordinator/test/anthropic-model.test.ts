import {it,expect} from 'vitest'
import {anthropicModelFetch} from '../src/anthropic-model.js'
import {OpenAICompatibleScopePlanner} from '../src/planner.js'
import {GroundedMemoryCompiler} from '../src/memory-compiler.js'
it('sends native Anthropic credentials and messages without OpenAI-only parameters',async()=>{
 let received:any
 const transport=anthropicModelFetch((async(url,init)=>{received={url:String(url),headers:new Headers(init?.headers),body:JSON.parse(String(init?.body))};return Response.json({type:'message',stop_reason:'end_turn',content:[{type:'text',text:'{"features":[]}'}],usage:{input_tokens:2,output_tokens:3}})}) as typeof fetch)
 const response=await transport('https://api.anthropic.com/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer fixture-api-key'},body:JSON.stringify({model:'fixture-claude',messages:[{role:'system',content:'policy'},{role:'user',content:'request'}],response_format:{type:'json_object'}})})
 expect(received.url).toBe('https://api.anthropic.com/v1/messages');expect(received.headers.get('authorization')).toBeNull();expect(received.headers.get('x-api-key')).toBe('fixture-api-key');expect(received.headers.get('anthropic-version')).toBe('2023-06-01');expect(received.body).toEqual({model:'fixture-claude',max_tokens:6000,system:'policy',messages:[{role:'user',content:'request'}]});expect((await response.json()).choices[0].message.content).toBe('{"features":[]}')
})
it('refuses truncated Anthropic completions and suppresses raw provider errors',async()=>{
 const truncated=anthropicModelFetch((async()=>Response.json({type:'message',content:[],stop_reason:'max_tokens'})) as typeof fetch)
 const request={body:JSON.stringify({messages:[],model:'m'})};await expect(truncated('https://api.anthropic.com/v1/chat/completions',request)).rejects.toThrow('incomplete')
 const denied=anthropicModelFetch((async()=>new Response('fixture-private-details',{status:401})) as typeof fetch);expect(await(await denied('https://api.anthropic.com/v1/chat/completions',request)).text()).not.toContain('fixture-private-details')
})
it('only permits the exact private model route when managed subscription transport is explicit',()=>{
 for(const Constructor of [OpenAICompatibleScopePlanner,GroundedMemoryCompiler]){
  const config={baseUrl:'http://model-gateway:3420/nesterai/v1',apiKey:'fixture',model:'m'}
  expect(()=>new Constructor(config)).toThrow();expect(()=>new Constructor({...config,managedGateway:true})).not.toThrow();expect(()=>new Constructor({...config,baseUrl:'http://other-host:3420/nesterai/v1',managedGateway:true})).toThrow()
 }
})
