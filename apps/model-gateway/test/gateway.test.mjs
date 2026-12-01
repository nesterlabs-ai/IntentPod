import test from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,sign} from 'node:crypto'
import {mkdtemp,rm,stat,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {OpenAIPlanAccounts,privateJson} from '../openai-auth.mjs'
import {responsesRequest,completedResponse,chatStream} from '../responses.mjs'
import {createModelGateway} from '../server.mjs'
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),jwk={...publicKey.export({format:'jwk'}),kid:'fixture',use:'sig'}
const scopes='openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'nester-model-auth-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 let now=Date.now(),nonce,subject='subject-one',refreshes=0,badScope=false,revoke=true
 const issued='oaiapp_fixture',calls=[]
 function jwt(){const h=Buffer.from(JSON.stringify({alg:'RS256',kid:'fixture'})).toString('base64url'),b=Buffer.from(JSON.stringify({iss:'https://auth.openai.com',aud:issued,sub:subject,iat:Math.floor(now/1000),exp:Math.floor(now/1000)+3600,nonce,email:'fixture@example.test'})).toString('base64url');return h+'.'+b+'.'+sign('RSA-SHA256',Buffer.from(h+'.'+b),privateKey).toString('base64url')}
 const fetchClient=async(url,init={})=>{
  calls.push({url:String(url),init});const path=new URL(url).pathname
  if(path==='/.well-known/openid-configuration')return Response.json({issuer:'https://auth.openai.com',jwks_uri:'https://auth.openai.com/jwks',revocation_endpoint:'https://auth.openai.com/revoke'})
  if(path==='/jwks')return Response.json({keys:[jwk]})
  if(path==='/revoke')return new Response('',{status:revoke?200:503})
  if(path==='/api/accounts/oauth/token'){
   const form=new URLSearchParams(init.body);assert.equal(form.get('resource'),'https://api.openai.com/v1');assert.equal(form.get('client_id'),issued)
   if(form.get('grant_type')==='refresh_token'){assert.equal(form.get('scope'),null);refreshes++;await new Promise(resolve=>setTimeout(resolve,20));return Response.json({access_token:'fixture-access-refreshed',refresh_token:'fixture-rotated',token_type:'Bearer',expires_in:3600})}
   assert.ok(form.get('code_verifier'));assert.equal(form.get('redirect_uri'),'http://127.0.0.1:43210/auth/callback');return Response.json({access_token:'fixture-access-private',refresh_token:'fixture-refresh-private',id_token:jwt(),token_type:'Bearer',expires_in:3600,scope:badScope?'openid':scopes})
  }
  if(path==='/v1/models')return Response.json({models:[{slug:'fixture-model',display_name:'Fixture',visibility:'list'},{slug:'hidden',visibility:'hidden'}]})
  if(path==='/v1/responses'){const body=JSON.parse(init.body);assert.equal(body.store,false);assert.equal(body.stream,true);assert.equal(body.max_output_tokens,undefined);return stream({type:'response.completed',response:{id:'r1',status:'completed',model:'fixture-model',output:[{type:'message',content:[{type:'output_text',text:'fixture answer'}]}],usage:{input_tokens:7,output_tokens:3}}})}
  throw new Error('Unexpected fixture URL '+url)
 }
 const manager=new OpenAIPlanAccounts({directory,fetchClient,now:()=>now,sessionAlive:id=>id==='live'})
 async function start(agent='sarah',accountId){const result=await manager.start({agent,accountId,sessionId:'live',origin:'http://127.0.0.1:43210'}),url=new URL(result.authorizationUrl);nonce=url.searchParams.get('nonce');return url}
 async function connect(agent='sarah',accountId){const url=await start(agent,accountId);return manager.callback({state:url.searchParams.get('state'),code:'fixture-code',client_id:issued})}
 return {directory,manager,fetchClient,calls,start,connect,issued,advance:()=>{now+=3600000},subject:value=>subject=value,badScope:()=>badScope=true,revokeFail:()=>revoke=false,refreshes:()=>refreshes}
}
function stream(...events){return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})}
test('PKCE registration validates identity, keeps credentials private and survives restart',async t=>{
 const f=await fixture(t),url=await f.start();assert.equal(url.origin,'https://auth.openai.com');assert.equal(url.searchParams.get('client_id'),'dynamic_agent_client');assert.equal(url.searchParams.get('code_challenge_method'),'S256');assert.match(url.searchParams.get('ext_agent_host_id'),/^urn:uuid:/)
 const connected=await f.manager.callback({state:url.searchParams.get('state'),code:'fixture-code',client_id:f.issued});assert.equal(connected.agent,'sarah');assert.equal((await stat(join(f.directory,'accounts.json'))).mode&0o777,0o600)
 const state=await f.manager.publicState();assert.equal(state.active.sarah,connected.accountId);assert.doesNotMatch(JSON.stringify(state),/fixture-access|fixture-refresh|id_token|subject-one/)
 await assert.rejects(f.manager.callback({state:url.searchParams.get('state'),code:'replay',client_id:f.issued}),{code:'invalid_oauth_state'})
 assert.equal(await new OpenAIPlanAccounts({directory:f.directory,fetchClient:f.fetchClient}).access('sarah'),'fixture-access-private')
 assert.deepEqual(await f.manager.models('sarah'),[{id:'fixture-model',label:'Fixture'}])
 const next=await f.start('sarah',connected.accountId);assert.equal(next.searchParams.get('client_id'),f.issued);assert.ok(next.searchParams.get('id_token_hint'))
})
test('invalid state, registration, nonce, subject and missing plan consent cannot connect an account',async t=>{
 const f=await fixture(t);await assert.rejects(f.manager.start({agent:'sarah',sessionId:'expired',origin:'http://127.0.0.1:43210'}),{code:'invalid_model_session'})
 await assert.rejects(f.manager.callback({state:'guessed',code:'x'}),{code:'invalid_oauth_state'})
 let url=await f.start();await assert.rejects(f.manager.callback({state:url.searchParams.get('state'),code:'x',client_id:'dynamic_agent_client'}),{code:'invalid_oauth_callback'})
 url=await f.start();await f.start();await assert.rejects(f.manager.callback({state:url.searchParams.get('state'),code:'x',client_id:f.issued}),{code:'invalid_id_token'})
 const connected=await f.connect();f.subject('another-subject');await assert.rejects(f.connect('sarah',connected.accountId),{code:'account_identity_changed'});assert.equal((await f.manager.publicState()).accounts.length,1)
 f.badScope();await assert.rejects(f.connect('nesterai'),{code:'chatgpt_plan_not_authorized'});assert.equal((await f.manager.publicState()).active.nesterai,undefined)
})
test('independent processes serialize rotating refresh and disconnect clears both active roles',async t=>{
 const f=await fixture(t),{accountId}=await f.connect();await f.manager.select('nesterai',accountId);f.advance()
 const second=new OpenAIPlanAccounts({directory:f.directory,fetchClient:f.fetchClient,now:()=>Date.now()+3600000})
 assert.deepEqual(await Promise.all([f.manager.access('sarah'),second.access('nesterai')]),['fixture-access-refreshed','fixture-access-refreshed']);assert.equal(f.refreshes(),1)
 f.revokeFail();assert.equal((await f.manager.disconnect(accountId)).remoteRevocationConfirmed,false);await assert.rejects(f.manager.access('sarah'),{code:'chatgpt_sign_in_required'});assert.deepEqual((await f.manager.publicState()).active,{})
 assert.doesNotMatch(await readFile(join(f.directory,'accounts.json'),'utf8'),/fixture-access|fixture-refresh|fixture-rotated/)
})
test('Responses translation preserves full function history, namespaces tools and omits unsupported plan parameters',()=>{
 const result=responsesRequest({model:'m',max_tokens:99,temperature:1,messages:[{role:'system',content:'policy'},{role:'assistant',tool_calls:[{id:'c1',type:'function',function:{name:'read',arguments:'{}'}}]},{role:'tool',tool_call_id:'c1',content:'found'}],tools:[{type:'function',function:{name:'read',parameters:{type:'object'}}}]})
 assert.equal(result.input[0].role,'developer');assert.equal(result.input[1].namespace,'nesterai_tools');assert.equal(result.input[2].call_id,'c1');assert.equal(result.tools[0].type,'namespace');assert.equal(result.max_tokens,undefined);assert.equal(result.temperature,undefined)
})
test('partial output, plan errors, incomplete and unmetered completions never become successful replies',async()=>{
 for(const event of [{type:'response.output_text.delta',delta:'unfinished'},{type:'response.incomplete',response:{}},{type:'response.completed',response:{status:'completed',output:[]}}])await assert.rejects(completedResponse(stream(event)))
 await assert.rejects(completedResponse(stream({type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}})),{code:'chatgpt_plan_limit',status:429})
 const event={type:'response.completed',response:{id:'r',status:'completed',model:'m',output:[{type:'function_call',call_id:'c',name:'nesterai_tools.read',arguments:'{}'}],usage:{input_tokens:1,output_tokens:2}}},raw='data: '+JSON.stringify(event)+'\r\n\r\n'
 const bytes=new TextEncoder().encode(raw),response=new Response(new ReadableStream({start(controller){for(const byte of bytes)controller.enqueue(Uint8Array.of(byte));controller.close()}})),result=await completedResponse(response)
 assert.equal(result.choices[0].message.tool_calls[0].function.name,'read');assert.match(chatStream(result),/\[DONE\]/)
})
test('actual HTTP gateway enforces service identity, selected model and independent subscription role',async t=>{
 const f=await fixture(t);await f.connect();await privateJson(join(f.directory,'models.json'),{shared:false,sarah:{authMode:'chatgpt_subscription',model:'fixture-model'},nesterai:{authMode:'api_key',model:'fixture-model'}})
 const tokens={sarah:'s'.repeat(48),nesterai:'n'.repeat(48)},server=createModelGateway({directory:f.directory,tokens,fetchClient:f.fetchClient});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}))
 const origin='http://127.0.0.1:'+server.address().port,body={model:'fixture-model',messages:[{role:'user',content:'hello'}],max_tokens:123}
 const call=(role,token,patch={})=>fetch(origin+'/'+role+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({...body,...patch})})
 assert.equal((await call('nesterai',tokens.sarah)).status,403);assert.equal((await call('nesterai',tokens.nesterai)).status,409);assert.equal((await call('sarah',tokens.sarah,{model:'other-model'})).status,403)
 const good=await call('sarah',tokens.sarah);assert.equal(good.status,200);assert.equal((await good.json()).choices[0].message.content,'fixture answer')
 await privateJson(join(f.directory,'models.json'),{shared:true,sarah:{authMode:'chatgpt_subscription',model:'fixture-model'}});assert.equal((await call('nesterai',tokens.nesterai)).status,200)
 assert.equal(f.calls.filter(call=>call.url.endsWith('/responses')).length,2)
})
test('text content blocks remain usable by Hermes and attachments fail before inference',()=>{
 const request=responsesRequest({model:'m',messages:[{role:'system',content:[{type:'text',text:'cached policy',cache_control:{type:'ephemeral'}}]},{role:'user',content:[{type:'text',text:'hello'},{type:'text',text:'world'}]}]})
 assert.equal(request.input[1].content[0].text,'hello\nworld');assert.equal(request.input[0].role,'developer')
 assert.throws(()=>responsesRequest({model:'m',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.test/image'}}]}]}),{code:'unsupported_model_input'})
})
test('shared Sarah route uses NesterAI subscription identity and model without requiring a Sarah sign-in',async t=>{
 const f=await fixture(t);await f.connect('nesterai');await privateJson(join(f.directory,'models.json'),{shared:true,sharedFrom:'nesterai',nesterai:{authMode:'chatgpt_subscription',model:'fixture-model'},sarah:{authMode:'api_key',model:'old-sarah'}})
 const tokens={sarah:'s'.repeat(48),nesterai:'n'.repeat(48)},server=createModelGateway({directory:f.directory,tokens,fetchClient:f.fetchClient});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}))
 const origin='http://127.0.0.1:'+server.address().port
 const response=await fetch(origin+'/sarah/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+tokens.sarah,'content-type':'application/json'},body:JSON.stringify({model:'fixture-model',messages:[{role:'user',content:'hello'}]})})
 assert.equal(response.status,200);assert.equal((await response.json()).choices[0].message.content,'fixture answer');assert.equal((await f.manager.publicState()).active.sarah,undefined)
 assert.equal((await fetch(origin+'/nesterai/v1/models',{headers:{authorization:'Bearer '+tokens.sarah}})).status,403)
})
test('preserves strict conversation output and requested reasoning effort for subscription calls',()=>{
 const schema={type:'object',properties:{reply:{type:'string'}},required:['reply'],additionalProperties:false}
 const result=responsesRequest({model:'fixture',messages:[{role:'user',content:'hello'}],response_format:{type:'json_schema',json_schema:{name:'decision',strict:true,schema}},reasoning_effort:'low'})
 assert.deepEqual(result.text.format,{type:'json_schema',name:'decision',strict:true,schema})
 assert.deepEqual(result.reasoning,{effort:'low'})
})

test('disconnecting a waiting caller cancels the in-flight model request', {timeout:5000}, async t => {
 const f=await fixture(t)
 await f.connect('nesterai')
 await privateJson(join(f.directory,'models.json'),{nesterai:{authMode:'chatgpt_subscription',model:'fixture-model'}})
 const tokens={sarah:'s'.repeat(48),nesterai:'n'.repeat(48)}
 const started=Promise.withResolvers(), stopped=Promise.withResolvers()
 const fetchClient=async(url,init)=>{
  if(!String(url).endsWith('/responses'))return f.fetchClient(url,init)
  started.resolve()
  await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>{stopped.resolve();reject(init.signal.reason)},{once:true}))
 }
 const server=createModelGateway({directory:f.directory,tokens,fetchClient})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}))
 const caller=new AbortController()
 const call=fetch('http://127.0.0.1:'+server.address().port+'/nesterai/v1/chat/completions',{
  method:'POST',headers:{authorization:'Bearer '+tokens.nesterai,'content-type':'application/json'},
  body:JSON.stringify({model:'fixture-model',messages:[{role:'user',content:'Plan the fixture'}]}),signal:caller.signal
 })
 await started.promise
 caller.abort()
 await assert.rejects(call,{name:'AbortError'})
 await stopped.promise
})

test('json_object requests always mention JSON, and request-format rejections are not reported as plan limits',async()=>{
 const without=responsesRequest({model:'m',response_format:{type:'json_object'},messages:[{role:'system',content:'Return {status:"supported"}'},{role:'user',content:'{"question":"q"}'}]})
 assert.deepEqual(without.input[0],{type:'message',role:'developer',content:[{type:'input_text',text:'Respond with a single JSON object.'}]})
 const already=responsesRequest({model:'m',response_format:{type:'json_object'},messages:[{role:'system',content:'Return JSON.'}]})
 assert.equal(already.input.length,1)
 assert.equal(responsesRequest({model:'m',messages:[{role:'user',content:'hello'}]}).input.length,1)
 const stream=event=>new Response('data: '+JSON.stringify(event)+'\n\n',{status:200})
 await assert.rejects(completedResponse(stream({type:'error',error:{type:'invalid_request_error',message:"must contain the word 'json'"}})),{code:'model_request_rejected'})
 await assert.rejects(completedResponse(stream({type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}})),{code:'chatgpt_plan_limit',status:429})
 await assert.rejects(completedResponse(stream({type:'response.failed',response:{error:{code:'server_error'}}})),{code:'model_inference_failed'})
})
