import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalJson, DeliveryError, type CommunicationMessage } from '@nester/delivery'

export interface MicrosoftApplication { tenantId:string; clientId:string; clientSecret:string }
export interface NativeDecision { eventId:string; actorId:string; action:'approve'|'reject'|'clarification'; message:CommunicationMessage; answer?:string }
export interface NativeChannelDependencies { fetch?:typeof fetch; now?:()=>number }
export interface DeliveryRecord { fingerprint:string; message:CommunicationMessage; state:'started'|'ready'|'sending'|'sent'; externalId?:string }
export const nativeEqual=(left:string,right:string)=>{const a=Buffer.from(left),b=Buffer.from(right);return a.length===b.length&&timingSafeEqual(a,b)}

export class MicrosoftApplicationClient {
  private tokens=new Map<string,{value:string;until:number}>()
  readonly fetch:typeof fetch
  readonly now:()=>number
  constructor(readonly config:MicrosoftApplication,dependencies:NativeChannelDependencies={}){
    for(const value of [config.tenantId,config.clientId])if(!/^[a-f0-9-]{36}$/i.test(value))throw new DeliveryError('invalid_microsoft_application','configure an explicit tenant and application ID',400)
    if(!config.clientSecret)throw new DeliveryError('invalid_microsoft_application','configure an application credential',400)
    this.fetch=dependencies.fetch??fetch;this.now=dependencies.now??Date.now
  }
  async token(scope:string):Promise<string>{
    if(!['https://graph.microsoft.com/.default','https://api.botframework.com/.default'].includes(scope))throw new DeliveryError('invalid_oauth_scope','unsupported Microsoft application scope',400)
    const old=this.tokens.get(scope);if(old&&old.until>this.now()+60_000)return old.value
    const response=await this.fetch(`https://login.microsoftonline.com/${this.config.tenantId}/oauth2/v2.0/token`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:this.config.clientId,client_secret:this.config.clientSecret,scope})})
    if(!response.ok)throw new DeliveryError('microsoft_authentication_failed','application authentication failed',503)
    const result=await response.json() as {access_token?:string;expires_in?:number}
    if(!result.access_token||!Number.isFinite(result.expires_in)||Number(result.expires_in)<=0)throw new DeliveryError('invalid_oauth_response','application token response was invalid',502)
    this.tokens.set(scope,{value:result.access_token,until:this.now()+Math.min(result.expires_in!,3600)*1000});return result.access_token
  }
  async graph(path:string,init:RequestInit={}):Promise<Response>{
    if(!path.startsWith('/v1.0/')||path.includes('..'))throw new DeliveryError('invalid_graph_path','unsupported Microsoft Graph path',400)
    return this.fetch(`https://graph.microsoft.com${path}`,{...init,redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:`Bearer ${await this.token('https://graph.microsoft.com/.default')}`,'content-type':'application/json',Prefer:'IdType="ImmutableId"',...init.headers}})
  }
}

export class NativeJournal {
  constructor(private directory:string,private provider:string){}
  private path(id:string){return join(this.directory,`${this.provider}-${createHash('sha256').update(id).digest('hex')}.json`)}
  async exclusive<T>(id:string,operation:()=>Promise<T>):Promise<T>{
    await mkdir(this.directory,{recursive:true,mode:0o700})
    const path=`${this.path(id)}.lock`
    let handle
    try{handle=await open(path,'wx',0o600)}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new DeliveryError('native_delivery_locked','delivery is active or interrupted; reconcile the provider and remove its lock only while workers are stopped',503);throw error}
    try{await handle.writeFile(JSON.stringify({pid:process.pid,createdAt:new Date().toISOString()}));await handle.sync();return await operation()}finally{await handle.close();await unlink(path)}
  }
  async read(id:string):Promise<DeliveryRecord|undefined>{try{const value=JSON.parse(await readFile(this.path(id),'utf8')) as DeliveryRecord;if(value.message?.id!==id||value.fingerprint!==createHash('sha256').update(canonicalJson(value.message)).digest('hex')||!['started','ready','sending','sent'].includes(value.state))throw new Error('invalid journal');return value}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw new DeliveryError('journal_unavailable','native channel receipt cannot be read',503)}}
  async begin(message:CommunicationMessage):Promise<DeliveryRecord>{
    if(!message||[message.id,message.projectId,message.channelId,message.featureId,message.scopeHash,message.text].some(value=>typeof value!=='string'||!value.trim())||message.text.length>40000)throw new DeliveryError('invalid_message','a bounded scoped channel message is required',400)
    await mkdir(this.directory,{recursive:true,mode:0o700});const fingerprint=createHash('sha256').update(canonicalJson(message)).digest('hex')
    const old=await this.read(message.id);if(old){if(old.fingerprint!==fingerprint)throw new DeliveryError('idempotency_conflict','delivery identity changed');return old}
    const record:DeliveryRecord={fingerprint,message:structuredClone(message),state:'started'}
    try{const handle=await open(this.path(message.id),'wx',0o600);try{await handle.writeFile(JSON.stringify(record));await handle.sync()}finally{await handle.close()}}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;return this.begin(message)}return record
  }
  async save(record:DeliveryRecord){const path=this.path(record.message.id),temporary=`${path}.${randomUUID()}.tmp`;await writeFile(temporary,JSON.stringify(record),{mode:0o600});await rename(temporary,path)}
}
