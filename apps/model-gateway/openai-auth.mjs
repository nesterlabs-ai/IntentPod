import {randomBytes,randomUUID,createHash,createPublicKey,verify,timingSafeEqual} from 'node:crypto'
import {mkdir,readFile,writeFile,rename,chmod,chown,rm,stat} from 'node:fs/promises'
import {join} from 'node:path'
const ISSUER='https://auth.openai.com',RESOURCE='https://api.openai.com/v1',SCOPES=['openid','profile','email','offline_access','resource.invoke','chatgpt.tokens.use.direct']
export class ModelAuthError extends Error{constructor(code,message,status=400){super(message);this.code=code;this.status=status}}
const fail=(code,message,status)=>{throw new ModelAuthError(code,message,status)}
const secret=()=>randomBytes(32).toString('base64url')
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b))
export async function privateJson(path,value){await mkdir(join(path,'..'),{recursive:true,mode:0o700});const tmp=path+'.'+secret()+'.tmp';await writeFile(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});if(process.getuid?.()===0){const owner=await stat(join(path,'..'));await chown(tmp,owner.uid,owner.gid)}await rename(tmp,path);await chmod(path,0o600)}
async function readJson(path,fallback){try{return JSON.parse(await readFile(path,'utf8'))}catch(error){if(error.code==='ENOENT')return fallback;throw error}}
async function locked(directory,operation){
 await mkdir(directory,{recursive:true,mode:0o700});const lock=join(directory,'.oauth-lock'),until=Date.now()+20000
 while(true){try{await mkdir(lock,{mode:0o700});break}catch(error){if(error.code!=='EEXIST')throw error;const age=Date.now()-(await stat(lock).catch(()=>({mtimeMs:Date.now()}))).mtimeMs;if(age>90000){await rm(lock,{recursive:true,force:true});continue}if(Date.now()>until)fail('model_auth_busy','Another sign-in or token refresh is in progress.',503);await new Promise(resolve=>setTimeout(resolve,50))}}
 try{return await operation()}finally{await rm(lock,{recursive:true,force:true})}
}
export async function boundedJson(response,limit=2*1024*1024){
 if(!response.ok)fail('model_provider_rejected',`The model provider refused the request (HTTP ${response.status}).`,502)
 const reader=response.body?.getReader();if(!reader)fail('model_provider_empty','The provider returned no content.',502)
 const chunks=[];let size=0;try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>limit)fail('model_response_limit','Provider response exceeded its size limit.',502);chunks.push(part.value)}}finally{await reader.cancel().catch(()=>{})}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{fail('model_response_invalid','The provider returned invalid JSON.',502)}
}
function trustedEndpoint(value){const url=new URL(value);if(url.origin!==ISSUER||url.username||url.password||url.hash)fail('invalid_openai_metadata','OpenAI returned an unexpected authentication endpoint.',502);return url.toString()}
export class OpenAIPlanAccounts{
 constructor({directory,fetchClient=fetch,now=Date.now,sessionAlive=()=>true}){this.directory=directory;this.fetchClient=fetchClient;this.now=now;this.sessionAlive=sessionAlive;this.pending=new Map()}
 async state(){return readJson(join(this.directory,'accounts.json'),{hostId:null,accounts:{},active:{}})}
 async save(value){return privateJson(join(this.directory,'accounts.json'),value)}
 async metadata(){const data=await this.get(ISSUER+'/.well-known/openid-configuration');if(data.issuer!==ISSUER)fail('invalid_openai_issuer','OpenAI issuer metadata could not be verified.',502);for(const key of ['jwks_uri','revocation_endpoint'])trustedEndpoint(data[key]);return data}
 async get(url,init={}){return boundedJson(await this.fetchClient(url,{redirect:'error',signal:AbortSignal.timeout(15000),...init}))}
 async token(body){return this.get(ISSUER+'/api/accounts/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...body,resource:RESOURCE})})}
 async validate(token,clientId,nonce){
  if(typeof token!=='string'||token.length>20000)fail('invalid_id_token','OpenAI did not return a valid identity token.',502)
  let header,claims;const parts=token.split('.');try{header=JSON.parse(Buffer.from(parts[0],'base64url'));claims=JSON.parse(Buffer.from(parts[1],'base64url'))}catch{fail('invalid_id_token','The identity token is malformed.',502)}
  if(parts.length!==3||header.alg!=='RS256'||typeof header.kid!=='string')fail('invalid_id_token','The identity token signature algorithm is unsupported.',502)
  const metadata=await this.metadata(),jwks=await this.get(trustedEndpoint(metadata.jwks_uri)),keys=jwks.keys?.filter(key=>key.kid===header.kid&&key.kty==='RSA'&&(!key.use||key.use==='sig'))
  if(keys?.length!==1||!verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),createPublicKey({key:keys[0],format:'jwk'}),Buffer.from(parts[2],'base64url')))fail('invalid_id_token','OpenAI identity signature could not be verified.',502)
  const audience=Array.isArray(claims.aud)?claims.aud:[claims.aud],now=this.now()/1000
  if(claims.iss!==ISSUER||!audience.includes(clientId)||audience.length>1&&claims.azp!==clientId||!Number.isFinite(claims.exp)||claims.exp<=now||!Number.isFinite(claims.iat)||claims.iat>now+60||typeof claims.sub!=='string'||!claims.sub||nonce!==undefined&&!equal(claims.nonce,nonce))fail('invalid_id_token','OpenAI identity, audience, expiry or sign-in nonce did not match.',502)
  return claims
 }
 credentials(response,previous={}){
  const scopes=typeof response.scope==='string'?response.scope.split(/\s+/):previous.scopes??[]
  if(!SCOPES.every(scope=>scopes.includes(scope)))fail('chatgpt_plan_not_authorized','ChatGPT plan permission was not granted. Sign in again and authorize plan usage.',403)
  if(response.token_type?.toLowerCase()!=='bearer'||typeof response.access_token!=='string'||!response.access_token||!Number.isFinite(response.expires_in)||response.expires_in<1||response.expires_in>86400)fail('invalid_token_response','OpenAI did not return usable subscription credentials.',502)
  const refresh=response.refresh_token??previous.refresh_token;if(typeof refresh!=='string'||!refresh)fail('invalid_token_response','OpenAI did not return a renewable session.',502)
  return {...previous,access_token:response.access_token,refresh_token:refresh,id_token:response.id_token??previous.id_token,scopes,expiresAt:this.now()+response.expires_in*1000,savedAt:new Date(this.now()).toISOString()}
 }
 async start({agent,sessionId,origin,accountId}){
  if(!['sarah','nesterai'].includes(agent)||!this.sessionAlive(sessionId))fail('invalid_model_session','A current setup session is required.',403)
  const parsed=new URL(origin);if(parsed.protocol!=='http:'||parsed.hostname!=='127.0.0.1')fail('loopback_required','Subscription sign-in requires the local 127.0.0.1 setup URL.')
  const state=await locked(this.directory,async()=>{const data=await this.state();if(!data.hostId){data.hostId='urn:uuid:'+randomUUID();await this.save(data)}return data}),selected=accountId?state.accounts[accountId]:undefined
  if(accountId&&!selected)fail('account_not_found','Choose an existing ChatGPT account or add another.')
  const key=secret(),nonce=secret(),verifier=secret(),redirect=origin+'/auth/callback'
  for(const [id,request]of this.pending)if(request.expiresAt<=this.now())this.pending.delete(id)
  if(this.pending.size>=20)fail('sign_in_busy','Finish or cancel an existing sign-in first.',429)
  this.pending.set(key,{agent,sessionId,nonce,verifier,redirect,accountId,clientId:selected?.client_id,subject:selected?.subject,expiresAt:this.now()+10*60000})
  const url=new URL(ISSUER+'/api/accounts/authorize');url.search=new URLSearchParams({client_id:selected?.client_id??'dynamic_agent_client',...(!selected?{agent_name_hint:'NesterAI'}:{}),ext_agent_host_id:state.hostId,...(selected?.id_token?{id_token_hint:selected.id_token}:{}),response_type:'code',redirect_uri:redirect,scope:SCOPES.join(' '),resource:RESOURCE,state:key,nonce,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}).toString()
  return {authorizationUrl:url.toString()}
 }
 async callback(parameters){
  const key=parameters.state,request=this.pending.get(key);this.pending.delete(key)
  if(!request||request.expiresAt<=this.now()||!this.sessionAlive(request.sessionId))fail('invalid_oauth_state','This sign-in expired or belongs to another setup session.',403)
  if(parameters.error)fail('chatgpt_sign_in_declined','ChatGPT sign-in was not completed.')
  const clientId=parameters.client_id??request.clientId
  if(typeof clientId!=='string'||!clientId||clientId==='dynamic_agent_client'||clientId.length>500||request.clientId&&clientId!==request.clientId||typeof parameters.code!=='string'||!parameters.code||parameters.code.length>10000)fail('invalid_oauth_callback','The OpenAI registration callback did not match the sign-in attempt.',403)
  const response=await this.token({grant_type:'authorization_code',client_id:clientId,code:parameters.code,code_verifier:request.verifier,redirect_uri:request.redirect}),claims=await this.validate(response.id_token,clientId,request.nonce)
  if(request.subject&&claims.sub!==request.subject)fail('account_identity_changed','Sign in to the selected ChatGPT account.',403)
  const credentials=this.credentials(response),id=createHash('sha256').update(JSON.stringify([clientId,claims.sub])).digest('hex').slice(0,32)
  await locked(this.directory,async()=>{if(!this.sessionAlive(request.sessionId))fail('invalid_model_session','The setup session expired.',403);const data=await this.state();data.accounts[id]={...credentials,id,client_id:clientId,subject:claims.sub,email:typeof claims.email==='string'?claims.email:'',label:(typeof claims.email==='string'?claims.email:'ChatGPT account')+' · '+id.slice(0,6)};data.active[request.agent]=id;await this.save(data)})
  return {agent:request.agent,accountId:id}
 }
 async select(agent,id){if(!['sarah','nesterai'].includes(agent))fail('invalid_agent','Choose Sarah or NesterAI.');await locked(this.directory,async()=>{const data=await this.state();if(!data.accounts[id]?.access_token)fail('account_not_connected','Reconnect this account first.');data.active[agent]=id;await this.save(data)})}
 async publicState(){const data=await this.state();return {accounts:Object.values(data.accounts).map(account=>({id:account.id,label:account.label,email:account.email,connected:!!account.access_token})),active:data.active}}
 async access(agent){return locked(this.directory,async()=>{
  const data=await this.state(),account=data.accounts[data.active[agent]];if(!account?.access_token)fail('chatgpt_sign_in_required',`Connect a ChatGPT subscription for ${agent}.`,401)
  if(account.expiresAt>this.now()+60000)return account.access_token
  let response;try{response=await this.token({grant_type:'refresh_token',client_id:account.client_id,refresh_token:account.refresh_token})}catch(error){fail('chatgpt_reconnect_required','ChatGPT session renewal failed. Reconnect the selected account.',401)}
  if(response.id_token){const claims=await this.validate(response.id_token,account.client_id);if(claims.sub!==account.subject)fail('account_identity_changed','The refreshed account identity changed.',403)}
  data.accounts[account.id]=this.credentials(response,account);await this.save(data);return data.accounts[account.id].access_token
 })}
 async models(agent){const result=await this.get(RESOURCE+'/models',{headers:{Authorization:'Bearer '+await this.access(agent)}});if(!Array.isArray(result.models))fail('invalid_model_catalog','ChatGPT did not return its account-specific model catalog.',502);return result.models.filter(model=>model.visibility==='list'&&typeof model.slug==='string').slice(0,1000).map(model=>({id:model.slug,label:model.display_name??model.slug}))}
 async disconnect(id){return locked(this.directory,async()=>{const data=await this.state(),account=data.accounts[id];if(!account)fail('account_not_found','This account is not configured.');let revoked=false
  try{const metadata=await this.metadata(),response=await this.fetchClient(trustedEndpoint(metadata.revocation_endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:account.refresh_token,token_type_hint:'refresh_token',client_id:account.client_id})});revoked=response.status===200}catch{}
  delete account.access_token;delete account.refresh_token;delete account.id_token;for(const agent of Object.keys(data.active))if(data.active[agent]===id)delete data.active[agent];await this.save(data);return {disconnected:true,remoteRevocationConfirmed:revoked}
 })}
}
