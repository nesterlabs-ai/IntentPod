import {createServer} from 'node:http'
import {timingSafeEqual} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {OpenAIPlanAccounts,ModelAuthError} from './openai-auth.mjs'
import {responsesRequest,completedResponse,chatStream} from './responses.mjs'
export function createModelGateway({directory,tokens,fetchClient=fetch}){
 if(!tokens||['sarah','nesterai'].some(agent=>typeof tokens[agent]!=='string'||tokens[agent].length<32))throw new Error('Dedicated model gateway token required')
 const accounts=new OpenAIPlanAccounts({directory,fetchClient})
 return createServer(async(request,response)=>{
  const send=(status,value)=>{const data=JSON.stringify(value);response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(data)}
  try{
   if(request.url==='/health'&&request.method==='GET'){send(200,{status:'ok'});return}
   const match=/^\/(sarah|nesterai)\/v1\/(models|chat\/completions)$/.exec(request.url??'');if(!match)throw new ModelAuthError('not_found','Model route not found.',404)
   const expected=Buffer.from('Bearer '+tokens[match[1]]),actual=Buffer.from(request.headers.authorization??'');if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new ModelAuthError('model_gateway_identity_required','Service authentication is required.',403)
   const configuration=JSON.parse(await readFile(directory+'/models.json','utf8')),agent=configuration.shared?(configuration.sharedFrom??'sarah'):match[1],settings=configuration[agent]
   if(settings?.authMode!=='chatgpt_subscription')throw new ModelAuthError('subscription_not_selected','Choose subscription authentication for this agent.',409)
   if(match[2]==='models'&&request.method==='GET'){send(200,{data:(await accounts.models(agent)).map(model=>({id:model.id,object:'model',name:model.label}))});return}
   if(match[2]!=='chat/completions'||request.method!=='POST')throw new ModelAuthError('invalid_method','Unsupported model operation.',405)
   const chunks=[];let size=0;for await(const part of request){size+=part.length;if(size>1024*1024)throw new ModelAuthError('model_request_limit','Model context exceeds 1 MiB.',413);chunks.push(part)}
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!settings.model||body.model!==settings.model)throw new ModelAuthError('model_not_authorized','The requested model differs from this agent’s configured model.',403)
   const disconnected=new AbortController()
   response.once('close',()=>{if(!response.writableFinished)disconnected.abort()})
   if(response.destroyed)disconnected.abort()
   const upstream=await fetchClient('https://api.openai.com/v1/responses',{method:'POST',redirect:'error',signal:AbortSignal.any([disconnected.signal,AbortSignal.timeout(300000)]),headers:{Authorization:'Bearer '+await accounts.access(agent),'content-type':'application/json'},body:JSON.stringify(responsesRequest(body))})
   const result=await completedResponse(upstream)
   if(body.stream){response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});response.end(chatStream(result))}else send(200,result)
  }catch(error){if(!response.destroyed)send(error instanceof ModelAuthError?error.status:502,{code:error instanceof ModelAuthError?error.code:'model_gateway_unavailable',error:error instanceof ModelAuthError?error.message:'The model gateway could not complete this request.'})}
 })
}
if(import.meta.url===pathToFileURL(process.argv[1]??'').href)createModelGateway({directory:process.env.NESTERAI_MODEL_AUTH_DIRECTORY??'/var/lib/model-auth',tokens:{sarah:process.env.SARAH_MODEL_GATEWAY_TOKEN,nesterai:process.env.COORDINATOR_MODEL_GATEWAY_TOKEN}}).listen(3420,'0.0.0.0')
