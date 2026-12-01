import {repositoryDocsSource} from './repository-docs-source.js'
import {nativeSource} from './native-sources.js'
import {notionSource} from './notion-source.js'
import { createHash } from 'node:crypto'
import { DeliveryError, type SourceDocument, type SourceKind } from '@nester/delivery'

export interface SourceConnection { id:string;name?:string;enabled?:boolean;projectId:string;actorId:string;kind:'notion'|'board'|'github_pr'|'http'|'google_doc'|'github_incidents'|'github_repository_prs'|'github_repository_docs'|'ga4';pageIds?:string[];dataSourceIds?:string[];endpoint?:string;headers?:Record<string,string>;repository?:string;documentPaths?:string[];ref?:string;pullRequest?:number;token?:string;audience:'project'|'customer';retentionDays:number;pollIntervalSeconds:number;documentId?:string;incidentLabel?:string;propertyId?:string;report?:{dateRanges:Array<{startDate:string;endDate:string}>;metrics:Array<{name:string}>;dimensions?:Array<{name:string}>};googleOAuth?:{clientId:string;clientSecret:string;refreshToken:string} }
export interface SourceConnector { id:string;name?:string;kind?:string;revision?:string;enabled?:boolean;completeSnapshot?:boolean;projectId:string;actorId:string;pollIntervalSeconds:number;poll():Promise<SourceDocument[]> }
function revision(text:string):string{return createHash('sha256').update(text).digest('hex')}
export async function boundedJson(response:Response):Promise<any>{if(!response.ok)throw new DeliveryError([401,403,404,410].includes(response.status)?'source_access_revoked':response.status===429?'source_rate_limited':'source_unavailable','Configured source did not return authorized content.',503);const reader=response.body?.getReader();if(!reader)throw new DeliveryError('invalid_source_response','source returned no content',502);const chunks:Uint8Array[]=[];let size=0;try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>2*1024*1024)throw new DeliveryError('source_response_too_large','source response exceeded 2 MiB',413);chunks.push(part.value)}}finally{await reader.cancel().catch(()=>{})}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new DeliveryError('invalid_source_response','source returned invalid JSON',502)}}
export function createSourceConnector(config:SourceConnection,fetchClient:typeof fetch=fetch,now:()=>number=Date.now):SourceConnector {
  if(!/^[a-zA-Z0-9_-]{1,80}$/.test(config.id)||!config.projectId||!config.actorId||!['project','customer'].includes(config.audience)||!Number.isInteger(config.retentionDays)||config.retentionDays<1||config.retentionDays>3650||!Number.isInteger(config.pollIntervalSeconds)||config.pollIntervalSeconds<60||config.pollIntervalSeconds>86400)throw new DeliveryError('invalid_source_connection','configure source identity, project, authority, audience, retention and cadence',400)
  if(['constructor','prototype','__proto__'].includes(config.id))throw new DeliveryError('invalid_source_connection','Choose a unique source identity.',400)
  if(config.kind==='github_repository_docs')return repositoryDocsSource(config,fetchClient,now)
  if(config.kind==='notion')return notionSource(config,fetchClient,now)
  if(['google_doc','github_incidents','github_repository_prs','ga4'].includes(config.kind))return nativeSource(config,fetchClient,now)
  const metadata=(id:string,kind:SourceKind,title:string,text:string,owner:string,occurredAt:string,url?:string):SourceDocument=>({id:`${config.id}:${id}`,projectId:config.projectId,kind,title,text,owner,occurredAt,capturedAt:new Date(now()).toISOString(),revision:revision(JSON.stringify([kind,title,text,owner,occurredAt,url])),audience:config.audience,retainUntil:new Date(now()+config.retentionDays*86400000).toISOString(),...(url?{url}:{})})
  if(config.kind==='github_pr'){
    if(!config.repository||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)||!Number.isSafeInteger(config.pullRequest)||config.pullRequest!<1)throw new DeliveryError('invalid_github_source','configure one repository and pull request',400)
    const get=async(path:string)=>boundedJson(await fetchClient(`https://api.github.com/repos/${config.repository}${path}`,{redirect:'error',signal:AbortSignal.timeout(15000),headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',...(config.token?{authorization:`Bearer ${config.token}`}:{})}}))
    const list=async(path:string)=>{const output:any[]=[];for(let page=1;page<=10;page++){const rows=await get(`${path}?per_page=100&page=${page}`);if(!Array.isArray(rows))throw new DeliveryError('invalid_github_source','expected GitHub comment rows',502);output.push(...rows);if(rows.length<100)return output}throw new DeliveryError('source_scan_incomplete','pull request discussion exceeds the bounded scan; narrow the source')}
    return {id:config.id,projectId:config.projectId,actorId:config.actorId,pollIntervalSeconds:config.pollIntervalSeconds,poll:async()=>{
      const [pull,comments,reviews,inline]=await Promise.all([get(`/pulls/${config.pullRequest}`),list(`/issues/${config.pullRequest}/comments`),list(`/pulls/${config.pullRequest}/reviews`),list(`/pulls/${config.pullRequest}/comments`)])
      if(pull.number!==config.pullRequest||pull.base?.repo?.full_name?.toLowerCase()!==config.repository!.toLowerCase())throw new DeliveryError('source_scope_mismatch','GitHub source differs from its configured repository',403)
      const records=[metadata(`pr:${pull.number}`,'pull_request',String(pull.title),String(pull.body??''),String(pull.user?.login??'unknown'),String(pull.updated_at),String(pull.html_url))]
      for(const row of [...comments,...reviews,...inline])if(typeof row.body==='string'&&row.body.trim())records.push(metadata(`comment:${row.node_id??row.id}`,'pull_request',`${pull.title}: discussion`,row.body,String(row.user?.login??'unknown'),String(row.updated_at??row.submitted_at??row.created_at),String(row.html_url)))
      return records.filter(record=>record.text.trim())
    }}
  }
  if(config.kind!=='http'||!config.endpoint)throw new DeliveryError('invalid_source_connection','select a supported source connector',400)
  const endpoint=new URL(config.endpoint);if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.hash)throw new DeliveryError('invalid_source_endpoint','source connectors require an explicitly configured HTTPS endpoint',400)
  return {id:config.id,projectId:config.projectId,actorId:config.actorId,pollIntervalSeconds:config.pollIntervalSeconds,poll:async()=>{
    const body=await boundedJson(await fetchClient(endpoint,{redirect:'error',signal:AbortSignal.timeout(15000),headers:config.headers}))
    if(!Array.isArray(body.sources)||body.sources.length>100||body.nextCursor||body.next)throw new DeliveryError('source_scan_incomplete','source must return a complete bounded source collection')
    return body.sources.map((row:any)=>{if(row.projectId!==config.projectId||typeof row.id!=='string'||typeof row.text!=='string'||!['document','incident','feedback','analytics','operation','verification'].includes(row.kind))throw new DeliveryError('source_scope_mismatch','source identity or kind is outside its configured project',403);return metadata(row.id,row.kind,row.title,row.text,row.owner,row.occurredAt,row.url)})
  }}
}
