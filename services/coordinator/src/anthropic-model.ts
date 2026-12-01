/** Native Anthropic Messages transport for the coordinator's text-only model calls. */
export function anthropicModelFetch(fetchClient:typeof fetch=fetch):typeof fetch {
 return async(input,init)=>{
  const url=new URL(String(input));if(!url.pathname.endsWith('/chat/completions'))throw new Error('unsupported coordinator model route')
  url.pathname=url.pathname.replace(/\/chat\/completions$/,'/messages')
  const request=JSON.parse(String(init?.body)),headers=new Headers(init?.headers),authorization=headers.get('authorization')??''
  headers.delete('authorization');headers.set('x-api-key',authorization.replace(/^Bearer /,''));headers.set('anthropic-version','2023-06-01')
  const system=request.messages.filter((message:any)=>['system','developer'].includes(message.role)).map((message:any)=>message.content).join('\n\n'),messages=request.messages.filter((message:any)=>!['system','developer'].includes(message.role))
  const response=await fetchClient(url,{...init,headers,body:JSON.stringify({model:request.model,max_tokens:request.max_tokens??6000,system,messages})})
  if(!response.ok)return new Response(JSON.stringify({error:'model_provider_rejected'}),{status:response.status,headers:{'content-type':'application/json'}})
  const reader=response.body?.getReader();if(!reader)throw new Error('empty model response');const chunks:Uint8Array[]=[];let size=0
  try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>256*1024)throw new Error('model response too large');chunks.push(part.value)}}finally{await reader.cancel().catch(()=>{})}
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(result.type!=='message'||!Array.isArray(result.content)||result.stop_reason==='max_tokens')throw new Error('model response incomplete')
  const content=result.content.filter((block:any)=>block.type==='text').map((block:any)=>block.text).join('')
  return Response.json({choices:[{message:{role:'assistant',content}}],usage:result.usage})
 }
}
