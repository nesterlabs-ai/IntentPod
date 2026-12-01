import {chmod,mkdir,open,readFile,rename,unlink} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {DeliveryError,memoryHash} from '@nester/delivery'
import {createSourceConnector,type SourceConnection} from './sources.js'

export interface SourceRecord {config:SourceConnection;revision:string;managedBy?:'file'}
const failure = () => new DeliveryError('invalid_source_connection','Provide a source name, destination, authorized member, retention and sync interval.',400)
export function validateSourceConnection(input:SourceConnection):SourceConnection {
  if (!input || !/^[A-Za-z0-9_-]{1,80}$/.test(input.id) || ['constructor','prototype','__proto__'].includes(input.id) || typeof input.projectId!=='string' || !/^[A-Za-z0-9_-]{1,80}$/.test(input.projectId) || typeof input.actorId!=='string' || !input.actorId.trim() || input.actorId.length>254 || input.name!==undefined&&(typeof input.name!=='string'||!input.name.trim()||input.name.length>200) || input.enabled!==undefined&&typeof input.enabled!=='boolean' || !Number.isInteger(input.retentionDays)||input.retentionDays<1||input.retentionDays>3650||!Number.isInteger(input.pollIntervalSeconds)||input.pollIntervalSeconds<60||input.pollIntervalSeconds>86400||!['project','customer'].includes(input.audience)) throw failure()
  if(input.token!==undefined&&(typeof input.token!=='string'||input.token.length>16384||/[\r\n\0]/.test(input.token)))throw failure()
  if(input.headers!==undefined&&(!input.headers||typeof input.headers!=='object'||Array.isArray(input.headers)||Object.entries(input.headers).some(([key,value])=>!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(key)||typeof value!=='string'||value.length>16384||/[\r\n\0]/.test(value))))throw failure()
  if (input.kind!=='board') createSourceConnector(input)
  if (input.kind==='board' && input.audience!=='project') throw failure()
  const clean=structuredClone(input)
  if(Buffer.byteLength(JSON.stringify(clean))>64000)throw failure()
  return clean
}
export function publicSource(record:SourceRecord) {
  const {config,revision}=record
  return {managedBy:record.managedBy,id:config.id,name:config.name??config.id,kind:config.kind,projectId:config.projectId,actorId:config.actorId,enabled:config.enabled!==false,revision,audience:config.audience,retentionDays:config.retentionDays,pollIntervalSeconds:config.pollIntervalSeconds,pageIds:config.pageIds,dataSourceIds:config.dataSourceIds,documentId:config.documentId,repository:config.repository,documentPaths:config.documentPaths,ref:config.ref,pullRequest:config.pullRequest,incidentLabel:config.incidentLabel,propertyId:config.propertyId,report:config.report,endpointConfigured:!!config.endpoint,tokenConfigured:!!config.token,headersConfigured:!!Object.keys(config.headers??{}).length}
}

/** Operator credentials live in a private file; workflow state receives only references. */
export class SourceRegistry {
  readonly directory:string
  private pending=Promise.resolve()
  constructor(directory:string,private initial:SourceConnection[]=[]) {this.directory=resolve(directory)}
  async initialize() {
    await mkdir(this.directory,{recursive:true,mode:0o700});await chmod(this.directory,0o700)
    for(const config of this.initial)validateSourceConnection(config)
    if(new Set(this.initial.map(item=>item.id)).size!==this.initial.length)throw failure()
    try {const file=await open(join(this.directory,'sources.json'),'wx',0o600);try{await file.writeFile('[]\n');await file.sync()}finally{await file.close()}}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}
    await chmod(join(this.directory,'sources.json'),0o600);await this.list()
  }
  async list():Promise<SourceRecord[]> {
    const raw=await readFile(join(this.directory,'sources.json'),'utf8')
    if(Buffer.byteLength(raw)>4*1024*1024)throw failure()
    const rows=JSON.parse(raw) as SourceConnection[]
    if(!Array.isArray(rows)||rows.length>200||new Set(rows.map(row=>row.id)).size!==rows.length)throw failure()
    const all=rows.filter(row=>!this.initial.some(initial=>initial.id===row.id)).map(config=>({config:validateSourceConnection(config),revision:memoryHash(config)}))
    return [...all,...this.initial.map(config=>({config:validateSourceConnection(config),revision:memoryHash(config),managedBy:'file' as const}))]
  }
  async save(input:SourceConnection,expectedRevision?:string) {
    const previous=this.pending;let release!:()=>void;this.pending=new Promise(resolve=>{release=resolve});await previous
    try {
      if(this.initial.some(config=>config.id===input.id))throw new DeliveryError('file_managed_source','Edit this source in its private configuration file and restart the coordinator.',409)
      const rows=await this.list(),old=rows.find(row=>row.config.id===input.id)
      if((old?.revision??'')!==(expectedRevision??''))throw new DeliveryError('source_configuration_changed','Refresh source imports before saving changes.',409)
      // A connector identity never moves retained evidence into another destination.
      if(old&&(old.config.projectId!==input.projectId||old.config.kind!==input.kind))throw new DeliveryError('source_identity_conflict','Create another import for a different provider or destination.',409)
      const config=validateSourceConnection({...old?.config,...input,token:input.token||old?.config.token,headers:input.headers??old?.config.headers,googleOAuth:input.googleOAuth??old?.config.googleOAuth})
      const next=rows.filter(row=>row.managedBy!=='file'&&row.config.id!==config.id).map(row=>row.config);next.push(config)
      if(next.length+this.initial.length>200)throw failure()
      const path=join(this.directory,'sources.json'),temporary=`${path}.${randomUUID()}.tmp`
      try{const file=await open(temporary,'wx',0o600);try{await file.writeFile(JSON.stringify(next)+'\n');await file.sync()}finally{await file.close()}await rename(temporary,path)}finally{await unlink(temporary).catch(()=>{})}
      return {config,revision:memoryHash(config)}
    }finally{release()}
  }
}
