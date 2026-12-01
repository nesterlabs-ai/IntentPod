import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { canonicalJson, DeliveryError, requiredText, type ProjectBinding, type WorkState } from '@nester/delivery'

export interface ConnectionInput {
  id: string
  name: string
  endpoint: string
  headers?: Record<string, string>
  allowInsecureHttp?: boolean
  timeoutMs?: number
  mapping?: Record<string, unknown>
  stateMap?: Record<WorkState,string>
}
export interface ConnectionRecord extends ConnectionInput { revision: string; identityRevision: string; createdAt: string; updatedAt: string }
export interface ConnectionView { id: string; name: string; endpoint: string; revision: string; createdAt: string; updatedAt: string; configuredHeaderNames: string[]; mappingConfigured: boolean; mapping?: Record<string,unknown>; stateMap?: Record<WorkState,string>; identityRevision: string; allowInsecureHttp: boolean; timeoutMs?: number }
interface Ciphertext { v: 1; nonce: string; tag: string; body: string }
interface RegistryState { version: 1; connections: Record<string, Ciphertext> }
const secretHeader=(name:string)=>/(?:authorization|auth[-_]?token|api[-_]?key|token|secret|password|credential)/i.test(name)
function identity(input:ConnectionInput):string{return hash({endpoint:input.endpoint,headers:Object.fromEntries(Object.entries(input.headers??{}).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key.toLowerCase(),secretHeader(key)?'[credential]':value])),mapping:input.mapping,stateMap:input.stateMap,allowInsecureHttp:input.allowInsecureHttp===true})}
const hash=(value: unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex')
const failure=(code:string,message:string,status=503)=>new DeliveryError(code,message,status)
export function connectionId(project: ProjectBinding): string | undefined { return (project.board as ProjectBinding['board'] & { connectionId?: string }).connectionId }
function validate(input: ConnectionInput): ConnectionInput {
  requiredText(input?.id,'connection.id',100);requiredText(input?.name,'connection.name',200)
  if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(input.id)||['constructor','prototype','__proto__'].includes(input.id))throw failure('invalid_connection','connection ID must use letters, numbers, dots, underscores or hyphens',400)
  let url:URL;try{url=new URL(input.endpoint)}catch{throw failure('invalid_connection','a valid MCP endpoint is required',400)}
  if(url.username||url.password||url.search||url.hash||url.protocol!=='https:'&&!(input.allowInsecureHttp===true&&url.protocol==='http:'))throw failure('invalid_connection','MCP endpoint requires HTTPS; private HTTP must be explicitly enabled, and URL credentials are forbidden',400)
  if(input.allowInsecureHttp!==undefined&&typeof input.allowInsecureHttp!=='boolean')throw failure('invalid_connection','allowInsecureHttp must be boolean',400)
  if(input.timeoutMs!==undefined&&(!Number.isSafeInteger(input.timeoutMs)||input.timeoutMs<100||input.timeoutMs>60000))throw failure('invalid_connection','connection timeout must be between 100 and 60000 milliseconds',400)
  const headers=input.headers??{}
  if(typeof headers!=='object'||Array.isArray(headers)||Object.keys(headers).length>30||new Set(Object.keys(headers).map(key=>key.toLowerCase())).size!==Object.keys(headers).length)throw failure('invalid_connection','MCP headers must be a bounded object with unique case-insensitive names',400)
  for(const [key,value]of Object.entries(headers))if(!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(key)||['host','content-length','content-type','connection','transfer-encoding','mcp-session-id','mcp-protocol-version','accept','cookie','set-cookie'].includes(key.toLowerCase())||typeof value!=='string'||value.length>16384||/[\r\n\u0000]/.test(value))throw failure('invalid_connection','MCP headers contain an invalid or reserved name or value',400)
  if(input.mapping!==undefined&&(!input.mapping||typeof input.mapping!=='object'||Array.isArray(input.mapping)))throw failure('invalid_connection','MCP mapping must be an object',400)
  if(!!input.mapping!==!!input.stateMap)throw failure('invalid_connection','mapping and stateMap must be supplied together',400)
  const clean:ConnectionInput={id:input.id,name:input.name.trim(),endpoint:url.href,headers:{...headers},...(input.mapping?{mapping:structuredClone(input.mapping)}:{}),...(input.stateMap?{stateMap:structuredClone(input.stateMap)}:{}),...(input.allowInsecureHttp!==undefined?{allowInsecureHttp:input.allowInsecureHttp}:{}),...(input.timeoutMs!==undefined?{timeoutMs:input.timeoutMs}:{})}
  if(Buffer.byteLength(canonicalJson(clean))>128*1024)throw failure('connection_too_large','connection configuration exceeds 128 KiB',413)
  return clean
}
// Masking routing headers would corrupt the operator's endpoint and discovered workspace IDs.
export function connectionSecrets(record:ConnectionInput):string[]{return Object.entries(record.headers??{}).filter(([name])=>!['x-huly-url','x-huly-workspace'].includes(name.toLowerCase())).flatMap(([,value])=>[value,value.replace(/^(?:Bearer|Basic|Token)\s+/i,'')]).filter(value=>value.length>0)}
export function connectionView(record:ConnectionRecord):ConnectionView {const secrets=connectionSecrets(record);const safe=(value:string)=>secrets.reduce((result,secret)=>secret.length>=4?result.split(secret).join('[redacted]'):result===secret?'[redacted]':result,value);const publicValue=(value:unknown,key=''):unknown=>typeof value==='string'?(/(?:token|secret|password|credential|api[-_]?key|authorization)/i.test(key)?'[redacted]':safe(value)):Array.isArray(value)?value.map(item=>publicValue(item)):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,publicValue(item,key)])):value;return {id:record.id,name:safe(record.name),endpoint:safe(record.endpoint),revision:record.revision,createdAt:record.createdAt,updatedAt:record.updatedAt,configuredHeaderNames:Object.keys(record.headers??{}).sort(),mappingConfigured:!!record.mapping,...(record.mapping?{mapping:publicValue(record.mapping) as Record<string,unknown>}:{}),...(record.stateMap?{stateMap:publicValue(record.stateMap) as Record<WorkState,string>}:{}),identityRevision:record.identityRevision,allowInsecureHttp:record.allowInsecureHttp===true,...(record.timeoutMs?{timeoutMs:record.timeoutMs}:{})}}
function mergeHeaders(saved:Record<string,string>={},patch:Record<string,string>):Record<string,string>{const result={...saved};for(const[key,value]of Object.entries(patch)){const existing=Object.keys(result).find(name=>name.toLowerCase()===key.toLowerCase());result[existing??key]=value}return result}
export class ConnectionRegistry {
  readonly directory:string
  private key?:Buffer
  private pending=Promise.resolve()
  constructor(directory:string,private readonly projects:()=>Promise<ProjectBinding[]>,private readonly now:()=>string=()=>new Date().toISOString()){this.directory=resolve(directory)}
  private async serial<T>(operation:()=>Promise<T>):Promise<T>{const previous=this.pending;let done!:()=>void;this.pending=new Promise(resolve=>{done=resolve});await previous;try{return await operation()}finally{done()}}
  private async exists(path:string):Promise<boolean>{try{await readFile(path);return true}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw failure('connection_store_unavailable','connection storage is unavailable')}}
  async initialize():Promise<void>{await mkdir(this.directory,{recursive:true,mode:0o700});await chmod(this.directory,0o700);const keyPath=join(this.directory,'encryption.key'),statePath=join(this.directory,'connections.json');const stateExists=await this.exists(statePath);if(!await this.exists(keyPath)){if(stateExists)throw failure('connection_key_missing','restore the connection encryption key before loading saved connections');try{const file=await open(keyPath,'wx',0o600);try{await file.writeFile(randomBytes(32));await file.sync()}finally{await file.close()}}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}}
    this.key=await readFile(keyPath);if(this.key.length!==32)throw failure('connection_key_invalid','connection encryption key is invalid');await chmod(keyPath,0o600)
    if(!stateExists){try{const file=await open(statePath,'wx',0o600);try{await file.writeFile(canonicalJson({version:1,connections:{}})+'\n');await file.sync()}finally{await file.close()}}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}}
    await chmod(statePath,0o600);await this.list()
  }
  private async state():Promise<RegistryState>{try{const state=JSON.parse(await readFile(join(this.directory,'connections.json'),'utf8')) as RegistryState;if(state.version!==1||!state.connections||typeof state.connections!=='object'||Array.isArray(state.connections)||Object.keys(state.connections).length>1000)throw new Error();return state}catch{throw failure('connection_store_unavailable','connection registry cannot be verified')}}
  private decrypt(id:string,value:Ciphertext):ConnectionRecord {try{if(!this.key||value.v!==1)throw new Error();const decipher=createDecipheriv('aes-256-gcm',this.key,Buffer.from(value.nonce,'base64'));decipher.setAAD(Buffer.from(`connection:${id}`));decipher.setAuthTag(Buffer.from(value.tag,'base64'));const record=JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.body,'base64')),decipher.final()]).toString('utf8')) as ConnectionRecord;const clean=validate(record);if(record.id!==id||hash(clean)!==record.revision||record.identityRevision&&record.identityRevision!==identity(clean))throw new Error();record.identityRevision??=identity(clean);return record}catch{throw failure('connection_decryption_failed','saved connection could not be verified; restore its matching encryption key')}}
  private encrypt(record:ConnectionRecord):Ciphertext {if(!this.key)throw failure('connection_store_unavailable','connection registry is not initialized');const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,nonce);cipher.setAAD(Buffer.from(`connection:${record.id}`));const body=Buffer.concat([cipher.update(canonicalJson(record),'utf8'),cipher.final()]);return {v:1,nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),body:body.toString('base64')}}
  private async write(state:RegistryState):Promise<void>{const path=join(this.directory,'connections.json'),temporary=`${path}.${randomBytes(12).toString('hex')}.tmp`;try{const file=await open(temporary,'wx',0o600);try{await file.writeFile(canonicalJson(state)+'\n');await file.sync()}finally{await file.close()}await rename(temporary,path);await chmod(path,0o600)}finally{await unlink(temporary).catch(()=>{})}}
  async get(id:string):Promise<ConnectionRecord>{const state=await this.state();if(!Object.hasOwn(state.connections,id))throw failure('connection_not_found','MCP connection is not configured',404);return this.decrypt(id,state.connections[id])}
  async list():Promise<ConnectionView[]>{const state=await this.state();return Object.entries(state.connections).map(([id,value])=>connectionView(this.decrypt(id,value))).sort((a,b)=>a.id.localeCompare(b.id))}
  async save(input:ConnectionInput):Promise<ConnectionView>{validate(input);return this.serial(async()=>{const state=await this.state();const previous=Object.hasOwn(state.connections,input.id)?this.decrypt(input.id,state.connections[input.id]):undefined;const clean=validate({...input,headers:input.headers===undefined?previous?.headers:Object.keys(input.headers).length?mergeHeaders(previous?.headers,input.headers):{},mapping:input.mapping??previous?.mapping,stateMap:input.stateMap??previous?.stateMap});const revision=hash(clean);if(previous&&revision===previous.revision)return connectionView(previous)
    if(previous&&previous.identityRevision!==identity(clean)&&(await this.projects()).some(project=>connectionId(project)===clean.id))throw failure('connection_in_use','a bound connection cannot be replaced; register a new identity and explicitly reconcile project work',409)
    if(!previous&&Object.keys(state.connections).length>=1000)throw failure('connection_limit','connection registry exceeds its configured limit',400)
    const record:ConnectionRecord={...clean,revision,identityRevision:identity(clean),createdAt:previous?.createdAt??this.now(),updatedAt:this.now()};state.connections[clean.id]=this.encrypt(record);await this.write(state);return connectionView(record)})}
  async withBinding<T>(project:ProjectBinding,register:()=>Promise<T>):Promise<T>{return this.serial(async()=>{const id=connectionId(project);if(id)await this.get(id);return register()})}
}
