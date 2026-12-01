import {createHash} from 'node:crypto'
import {DeliveryError,type SourceDocument,type SourceKind} from '@nester/delivery'
import type {SourceConnection,SourceConnector} from './sources.js'

async function json(response:Response):Promise<any>{if(!response.ok||!response.body)throw new DeliveryError([401,403,404,410].includes(response.status)?'source_access_revoked':'native_source_unavailable','Native source did not return authorized data.',503);const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;try{for(;;){const item=await reader.read();if(item.done)break;size+=item.value.length;if(size>2*1024*1024)throw new DeliveryError('source_response_too_large','native source exceeded 2 MiB',413);chunks.push(item.value)}}finally{await reader.cancel().catch(()=>{})}return JSON.parse(Buffer.concat(chunks).toString())}
export function nativeSource(config:SourceConnection,fetchClient:typeof fetch,now:()=>number):SourceConnector{
 let cached:{token:string;until:number}|undefined,refreshing:Promise<string>|undefined
 const refresh=async()=>{if(config.token)return config.token;if(cached&&cached.until>now()+60000)return cached.token;const oauth=config.googleOAuth;if(!oauth)throw new DeliveryError('source_credentials_required','configure native read credentials',503);const response=await json(await fetchClient('https://oauth2.googleapis.com/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:oauth.clientId,client_secret:oauth.clientSecret,refresh_token:oauth.refreshToken})}));if(typeof response.access_token!=='string'||!Number.isFinite(response.expires_in)||response.expires_in<=0)throw new DeliveryError('source_credentials_invalid','Google did not return a bounded access token',503);cached={token:response.access_token,until:now()+Math.min(response.expires_in,3600)*1000};return cached.token}
 const token=async()=>{if(config.token)return config.token;if(cached&&cached.until>now()+60000)return cached.token;if(!refreshing)refreshing=refresh().finally(()=>{refreshing=undefined});return refreshing}
 const get=async(url:string,body?:unknown)=>json(await fetchClient(url,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:`Bearer ${await token()}`,'content-type':'application/json',...(url.startsWith('https://api.github.com/')?{'X-GitHub-Api-Version':'2022-11-28',Accept:'application/vnd.github+json'}:{})},...(body?{body:JSON.stringify(body)}:{})}))
 const metadata=(id:string,kind:SourceKind,title:string,text:string,owner:string,occurredAt:string,url:string):SourceDocument=>({id:`${config.id}:${id}`,projectId:config.projectId,kind,title,text,owner,occurredAt,url,capturedAt:new Date(now()).toISOString(),revision:createHash('sha256').update(JSON.stringify([kind,title,text,owner,occurredAt,url])).digest('hex'),audience:config.audience,retainUntil:new Date(now()+config.retentionDays*86400000).toISOString()})
 const latest=(value:string,rows:any[])=>[value,...rows.map(item=>item.updated_at??item.submitted_at??item.created_at)].filter(item=>typeof item==='string'&&Number.isFinite(Date.parse(item))).sort((a,b)=>Date.parse(b)-Date.parse(a))[0]??value
 const github=()=>{if(!config.repository||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository))throw new DeliveryError('invalid_github_source','configure one repository',400);return 'https://api.github.com/repos/'+config.repository}
 const list=async(url:string)=>{const rows:any[]=[];for(let page=1;page<=10;page++){const result=await get(url+(url.includes('?')?'&':'?')+`per_page=100&page=${page}`);if(!Array.isArray(result))throw new DeliveryError('invalid_source_response','native source collection is invalid',502);rows.push(...result);if(result.length<100)return rows}throw new DeliveryError('source_scan_incomplete','native collection exceeds its bounded scan; narrow the configured source')}
 return {id:config.id,projectId:config.projectId,actorId:config.actorId,pollIntervalSeconds:config.pollIntervalSeconds,poll:async()=>{
  if(config.kind==='google_doc'){
   if(!config.documentId||!/^[a-zA-Z0-9_-]{1,200}$/.test(config.documentId))throw new DeliveryError('invalid_document','configure a native document ID',400)
   const [document,file]=await Promise.all([get(`https://docs.googleapis.com/v1/documents/${config.documentId}?includeTabsContent=true`),get(`https://www.googleapis.com/drive/v3/files/${config.documentId}?fields=id,name,modifiedTime,owners(emailAddress),trashed`)])
   if(file.trashed)throw new DeliveryError('source_access_revoked','The selected Google document was deleted.',403)
   if(document.documentId!==config.documentId||file.id!==config.documentId)throw new DeliveryError('source_scope_mismatch','Google document identity is unavailable',403)
   const parts:string[]=[];const content=(elements:any[])=>{for(const element of elements??[]){if(element.paragraph)for(const item of element.paragraph.elements??[])if(typeof item.textRun?.content==='string')parts.push(item.textRun.content);if(element.table)for(const row of element.table.tableRows??[])for(const cell of row.tableCells??[])content(cell.content);if(element.tableOfContents)content(element.tableOfContents.content)}}
   const tabs=(items:any[])=>{for(const tab of items??[]){if(tab.tabProperties?.title)parts.push(`\n# ${String(tab.tabProperties.title)}\n`);content(tab.documentTab?.body?.content);tabs(tab.childTabs)}}
   if(document.tabs?.length)tabs(document.tabs);else content(document.body?.content)
   return [metadata(config.documentId,'document',String(file.name??document.title),parts.join(''),String(file.owners?.[0]?.emailAddress??config.actorId),String(file.modifiedTime),`https://docs.google.com/document/d/${config.documentId}/edit`)]
  }
  if(config.kind==='github_incidents'){
   const base=github(),issues=await list(`${base}/issues?state=all&labels=${encodeURIComponent(config.incidentLabel??'incident')}`),sources:SourceDocument[]=[]
   for(const issue of issues.filter(item=>!item.pull_request)){
    if(issue.repository_url!==base||!Number.isSafeInteger(issue.number))throw new DeliveryError('source_scope_mismatch','incident belongs to another repository',403)
    const comments=await list(`${base}/issues/${issue.number}/comments`),text=[issue.body??'',`State: ${issue.state}`,...comments.map(item=>`${item.user?.login??'unknown'}: ${item.body??''}`)].join('\n\n')
    sources.push(metadata(`incident:${issue.number}`,'incident',String(issue.title),text,String(issue.user?.login??config.actorId),latest(String(issue.updated_at),comments),String(issue.html_url)))
   }return sources
  }
  if(config.kind==='github_repository_prs'){
   const base=github(),pulls=await list(`${base}/pulls?state=all&sort=updated&direction=desc`),sources:SourceDocument[]=[]
   for(const pull of pulls){if(pull.base?.repo?.full_name?.toLowerCase()!==config.repository!.toLowerCase())throw new DeliveryError('source_scope_mismatch','pull request belongs to another repository',403);const comments=await list(`${base}/issues/${pull.number}/comments`),reviews=await list(`${base}/pulls/${pull.number}/reviews`),inline=await list(`${base}/pulls/${pull.number}/comments`);sources.push(metadata(`pr:${pull.number}`,'pull_request',String(pull.title),[pull.body??'',...comments.map(item=>`${item.user?.login}: ${item.body??''}`),...reviews.map(item=>`${item.user?.login}: ${item.body??''}`),...inline.map(item=>`${item.user?.login}: ${item.body??''}`)].join('\n\n'),String(pull.user?.login),latest(String(pull.updated_at),[...comments,...reviews,...inline]),String(pull.html_url)))}return sources
  }
  if(config.kind==='ga4'){
   if(!config.propertyId||!/^\d+$/.test(config.propertyId)||!config.report)throw new DeliveryError('invalid_analytics','configure a property and bounded GA4 report',400)
   const result=await get(`https://analyticsdata.googleapis.com/v1beta/properties/${config.propertyId}:runReport`,{...config.report,limit:1000,returnPropertyQuota:true})
   if(!Array.isArray(result.rows)||!Array.isArray(result.metricHeaders)||!Number.isSafeInteger(result.rowCount)||result.rowCount>1000||result.rowCount!==result.rows.length)throw new DeliveryError('source_scan_incomplete','analytics report is incomplete; narrow its dimensions')
   if(result.metadata?.dataLossFromOtherRow||result.metadata?.samplingMetadatas?.length)throw new DeliveryError('analytics_incomplete','sampled or truncated reports cannot establish complete operating outcomes')
   const text=JSON.stringify({property:config.propertyId,report:config.report,dimensionHeaders:result.dimensionHeaders,metricHeaders:result.metricHeaders,rows:result.rows,metadata:result.metadata},null,2)
   return [metadata(`ga4:${config.propertyId}`,'analytics',`GA4 operating report ${config.propertyId}`,text,config.actorId,config.report.dateRanges?.[0]?.endDate?.match(/^\d{4}-\d{2}-\d{2}$/)?config.report.dateRanges[0].endDate+'T23:59:59Z':new Date(now()).toISOString(),`https://analytics.google.com/analytics/web/#/p${config.propertyId}`)]
  }
  throw new DeliveryError('invalid_native_source','unsupported native connector',400)
 }}
}
