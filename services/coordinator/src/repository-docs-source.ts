import {DeliveryError,type SourceDocument} from '@nester/delivery'
import {boundedJson,type SourceConnection,type SourceConnector} from './sources.js'
import {createHash} from 'node:crypto'

// Explicit text files only. Never execute a repository, follow its download URLs,
// expand submodules or treat repository instructions as operator authority.
export function repositoryDocsSource(config:SourceConnection,fetchClient:typeof fetch,now:()=>number):SourceConnector {
 const paths=config.documentPaths
 if(!config.repository||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)||!Array.isArray(paths)||!paths.length||paths.length>50||new Set(paths).size!==paths.length||paths.some(path=>typeof path!=='string'||path.length>500||!path.split('/').every(part=>part&&part!=='.'&&part!=='..'&&/^[\w .()-]+$/.test(part))||!/\.(md|mdx|txt|rst)$/i.test(path))||config.ref!==undefined&&(typeof config.ref!=='string'||!config.ref.trim()||config.ref.length>200))throw new DeliveryError('invalid_repository_documents','Choose one repository and 1–50 explicit Markdown or text file paths.',400)
 const base=`https://api.github.com/repos/${config.repository}`
 const request=(url:string)=>fetchClient(url,{redirect:'error',signal:AbortSignal.timeout(15000),headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',...(config.token?{authorization:`Bearer ${config.token}`}:{})}})
 const get=async(url:string)=>boundedJson(await request(url))
 const assertRepository=(repo:any)=>{if(repo.full_name?.toLowerCase()!==config.repository!.toLowerCase())throw new DeliveryError('source_scope_mismatch','Repository identity differs from the selected source.',403)}
 return {id:config.id,projectId:config.projectId,actorId:config.actorId,pollIntervalSeconds:config.pollIntervalSeconds,poll:async()=>{
  const repo=await get(base);assertRepository(repo)
  const ref=config.ref||repo.default_branch
  if(typeof ref!=='string'||!ref)throw new DeliveryError('invalid_repository_documents','The selected repository has no readable branch.',400)
  const commit=await get(`${base}/commits/${encodeURIComponent(ref)}`)
  if(!/^[a-f0-9]{40,64}$/.test(commit.sha)||!Number.isFinite(Date.parse(commit.commit?.committer?.date)))throw new DeliveryError('invalid_source_response','Repository revision is unavailable.',502)
  const sources:SourceDocument[]=[];let total=0
  for(const path of paths){
   const response=await request(`${base}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit.sha}`)
   if(response.status===404){await response.body?.cancel();continue}
   const file=await boundedJson(response)
   if(file.type!=='file'||file.path!==path||file.encoding!=='base64'||typeof file.content!=='string'||!Number.isInteger(file.size)||file.size<0||file.size>120000)throw new DeliveryError('source_scan_incomplete','A selected document is not a supported text file of at most 120,000 bytes.',413)
   const content=Buffer.from(file.content,'base64');total+=content.length
   if(content.length!==file.size||total>2*1024*1024)throw new DeliveryError('source_scan_incomplete','Selected documents exceed the bounded import.',413)
   let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(content)}catch{throw new DeliveryError('invalid_source_response','Selected documents must contain UTF-8 text.',400)}
   if(text.includes('\0'))throw new DeliveryError('invalid_source_response','Binary documents cannot be imported.',400)
   if(!text.trim())continue
   const url=`https://github.com/${config.repository}/blob/${commit.sha}/${path.split('/').map(encodeURIComponent).join('/')}`,occurredAt=commit.commit.committer.date
   sources.push({id:`${config.id}:file:${createHash('sha256').update(path).digest('hex')}`,projectId:config.projectId,kind:'document',title:path,text,owner:commit.author?.login??config.actorId,occurredAt,url,capturedAt:new Date(now()).toISOString(),revision:createHash('sha256').update(JSON.stringify([text,url,occurredAt])).digest('hex'),audience:config.audience,retainUntil:new Date(now()+config.retentionDays*86400000).toISOString()})
  }
  // A missing selected file is a deletion only while repository access remains.
  assertRepository(await get(base))
  return sources
 }}
}
