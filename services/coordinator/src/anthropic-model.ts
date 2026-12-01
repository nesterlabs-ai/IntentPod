import Anthropic from '@anthropic-ai/sdk'

const JSON_ONLY='Respond with a single JSON object only, with no Markdown fences or commentary.'
// Thinking counts against max_tokens on current Claude models, so text-only calls get room for both.
const MIN_OUTPUT_TOKENS=16_000

function failure(status:number,reason:string){return Response.json({error:'model_provider_rejected',reason},{status})}
function reasonFor(error:InstanceType<typeof Anthropic.APIError>):[number,string]{
 if(error instanceof Anthropic.AuthenticationError)return [401,'invalid_api_key']
 if(error instanceof Anthropic.PermissionDeniedError)return [403,'permission_denied']
 if(error instanceof Anthropic.NotFoundError)return [404,'model_not_found']
 if(error instanceof Anthropic.RateLimitError)return [429,'rate_limited']
 if(error instanceof Anthropic.BadRequestError)return [400,'request_rejected']
 if(error instanceof Anthropic.APIConnectionError)return [502,'provider_unreachable']
 return [error.status??502,'provider_error']
}
function unfenced(text:string){const match=/^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/i.exec(text);return match?match[1]!:text.trim()}

/** Native Anthropic Messages transport for the coordinator's text-only model calls. */
export function anthropicModelFetch(fetchClient:typeof fetch=fetch,log:(entry:Record<string,unknown>)=>void=entry=>console.error(JSON.stringify(entry))):typeof fetch {
 return async(input,init)=>{
  const url=new URL(String(input));if(!url.pathname.endsWith('/chat/completions'))throw new Error('unsupported coordinator model route')
  const baseURL=url.origin+url.pathname.replace(/\/chat\/completions$/,'').replace(/\/v1$/,'')
  const request=JSON.parse(String(init?.body)),apiKey=(new Headers(init?.headers).get('authorization')??'').replace(/^Bearer /,'')
  const json=request.response_format?.type==='json_object'
  const system=[...request.messages.filter((message:any)=>['system','developer'].includes(message.role)).map((message:any)=>String(message.content)),...(json?[JSON_ONLY]:[])].join('\n\n')
  const messages:Anthropic.MessageParam[]=request.messages.filter((message:any)=>message.role==='user'||message.role==='assistant').map((message:any)=>({role:message.role,content:String(message.content)}))
  const client=new Anthropic({apiKey,baseURL,fetch:fetchClient,maxRetries:2})
  let result:Anthropic.Message
  try{result=await client.messages.create({model:request.model,max_tokens:Math.max(request.max_tokens??0,MIN_OUTPUT_TOKENS),...(system?{system}:{}),messages},{signal:init?.signal??undefined})}
  catch(error){
   if(error instanceof Anthropic.APIUserAbortError||!(error instanceof Anthropic.APIError))throw error
   const [status,reason]=reasonFor(error);log({event:'anthropic_model_rejected',status:error.status??null,reason,model:request.model,requestId:error.requestID??null});return failure(status,reason)
  }
  if(result.stop_reason==='max_tokens')throw new Error('model response incomplete')
  if(result.stop_reason==='refusal'){log({event:'anthropic_model_refused',model:request.model,requestId:result.id});return failure(422,'refused')}
  const content=result.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('')
  return Response.json({choices:[{message:{role:'assistant',content:json?unfenced(content):content}}],usage:result.usage})
 }
}
