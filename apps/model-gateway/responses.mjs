import {ModelAuthError} from './openai-auth.mjs'
export function responsesRequest(body){
 if(!body||typeof body.model!=='string'||!Array.isArray(body.messages)||!body.messages.length||body.messages.length>500)throw new ModelAuthError('invalid_model_request','Provide bounded model messages.')
 const input=[]
 const text=value=>{if(value===null||value===undefined)return '';if(typeof value==='string')return value;if(Array.isArray(value)&&value.every(part=>part&&['text','input_text','output_text'].includes(part.type)&&typeof part.text==='string'))return value.map(part=>part.text).join('\n');throw new ModelAuthError('unsupported_model_input','Subscription inference currently supports text messages and function tools.')} 
 for(const message of body.messages){
  if(!['system','developer','user','assistant','tool'].includes(message.role))throw new ModelAuthError('unsupported_model_input','Subscription inference currently supports text messages and function tools.')
  const content=text(message.content)
  if(message.role==='tool'){if(typeof message.tool_call_id!=='string')throw new ModelAuthError('invalid_tool_result','Tool results need a call identity.');input.push({type:'function_call_output',call_id:message.tool_call_id,output:content});continue}
  if(content)input.push({type:'message',role:message.role==='system'?'developer':message.role,content:[{type:message.role==='assistant'?'output_text':'input_text',text:content}]})
  for(const call of message.tool_calls??[]){if(call.type!=='function'||typeof call.id!=='string'||typeof call.function?.name!=='string'||typeof call.function.arguments!=='string')throw new ModelAuthError('invalid_tool_call','Function calls must carry exact identities and arguments.');input.push({type:'function_call',call_id:call.id,name:call.function.name,namespace:'nesterai_tools',arguments:call.function.arguments})}
 }
 const tools=(body.tools??[]).map(tool=>{if(tool.type!=='function'||typeof tool.function?.name!=='string'||!tool.function.parameters)throw new ModelAuthError('unsupported_model_tool','Only explicit function tools are supported.');return {type:'function',...tool.function}})
 if(tools.length>100)throw new ModelAuthError('model_tools_limit','Too many function tools.')
 let format
 if(body.response_format?.type==='json_object'){
  format={type:'json_object'}
  // The Responses API rejects json_object unless an input message mentions JSON; Chat Completions callers need not.
  if(!input.some(item=>item.type==='message'&&item.content.some(part=>/json/i.test(part.text))))input.unshift({type:'message',role:'developer',content:[{type:'input_text',text:'Respond with a single JSON object.'}]})
 }
 if(body.response_format?.type==='json_schema'){
  const definition=body.response_format.json_schema
  if(!definition || typeof definition.name!=='string' || !definition.schema || typeof definition.schema!=='object')throw new ModelAuthError('invalid_model_request','Structured output needs a named JSON schema.')
  format={type:'json_schema',name:definition.name,schema:definition.schema,strict:definition.strict===true}
 }
 return {model:body.model,input,store:false,stream:true,...(tools.length?{tools:[{type:'namespace',name:'nesterai_tools',description:'Tools executed by the scoped NesterAI worker.',tools}]}:{}),...(format?{text:{format}}:{}),...(body.reasoning_effort==='low'?{reasoning:{effort:'low'}}:{})}
}
export async function completedResponse(response){
 if(!response.ok)throw new ModelAuthError(response.status===401?'chatgpt_reconnect_required':response.status===429?'chatgpt_plan_limit':'model_provider_rejected','ChatGPT refused the request. Check account access and plan usage.',response.status===401?401:response.status===429?429:502)
 const reader=response.body?.getReader();if(!reader)throw new ModelAuthError('model_stream_empty','ChatGPT returned no response.',502)
 const decoder=new TextDecoder();let pending='',size=0,completed
 const consume=()=>{let index;while((index=pending.indexOf('\n\n'))>=0){const event=pending.slice(0,index);pending=pending.slice(index+2);const data=event.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');if(!data||data==='[DONE]')continue;let value;try{value=JSON.parse(data)}catch{throw new ModelAuthError('invalid_model_stream','ChatGPT returned malformed stream data.',502)};if(['error','response.failed','response.incomplete'].includes(value.type)){const failure=value.error??value.response?.error;if(failure?.code==='subscription_sharing_usage_limit_exceeded')throw new ModelAuthError('chatgpt_plan_limit','ChatGPT did not complete this request. Check plan permissions and usage.',429);if(failure?.type==='invalid_request_error')throw new ModelAuthError('model_request_rejected','ChatGPT rejected the request format. This is a gateway or caller defect, not a plan limit.',502);throw new ModelAuthError('model_inference_failed','ChatGPT did not complete this request. Check plan permissions and usage.',502)};if(value.type==='response.completed'){if(completed)throw new ModelAuthError('invalid_model_stream','Duplicate completion event.',502);completed=value.response}}}
 try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>8*1024*1024)throw new ModelAuthError('model_response_limit','The model response exceeded its bound.',502);pending=(pending+decoder.decode(part.value,{stream:true})).replace(/\r\n/g,'\n');consume()}pending+=decoder.decode();if(pending.trim()){pending+='\n\n';consume()}}finally{await reader.cancel().catch(()=>{})}
 if(!completed||completed.status!=='completed')throw new ModelAuthError('model_completion_unconfirmed','The model stream ended without confirmed completion.',502)
 const content=[],calls=[]
 for(const item of completed.output??[]){if(item.type==='message')for(const part of item.content??[])if(part.type==='output_text'&&typeof part.text==='string')content.push(part.text);if(item.type==='function_call')calls.push({id:item.call_id,type:'function',function:{name:item.name.replace(/^nesterai_tools\./,''),arguments:item.arguments}})}
 const usage=completed.usage;if(!usage||!Number.isSafeInteger(usage.input_tokens)||usage.input_tokens<0||!Number.isSafeInteger(usage.output_tokens)||usage.output_tokens<0)throw new ModelAuthError('usage_evidence_required','The completed request did not include valid usage.',502)
 return {id:completed.id,object:'chat.completion',model:completed.model,choices:[{index:0,message:{role:'assistant',content:content.length?content.join(''):null,...(calls.length?{tool_calls:calls}:{})},finish_reason:calls.length?'tool_calls':'stop'}],usage:{prompt_tokens:usage.input_tokens,completion_tokens:usage.output_tokens,total_tokens:usage.input_tokens+usage.output_tokens}}
}
export function chatStream(result){const base={id:result.id,object:'chat.completion.chunk',model:result.model},choice=result.choices[0],message=choice.message;return 'data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',content:message.content,...(message.tool_calls?{tool_calls:message.tool_calls.map((call,index)=>({...call,index}))}:{})},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:choice.finish_reason}],usage:result.usage})+'\n\ndata: [DONE]\n\n'}
