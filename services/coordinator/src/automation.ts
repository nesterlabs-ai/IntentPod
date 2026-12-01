import {createHash} from 'node:crypto'
import {DeliveryError,emptyLifecycle,teamPolicy,type BoardAdapter,type ExecutionAdapter} from '@nester/delivery'
import type {WorkflowJob,WorkflowStore} from '@nester/workflow-store'
import type {ProjectLifecycle} from './lifecycle.js'
import {createSourceConnector,type SourceConnection} from './sources.js'
export interface AutomationConnection {
 id:string;projectId:string;actorId:string;pollIntervalSeconds:number;kind:'billing_csv'|'infrastructure_csv'|'metrics_json'|'prometheus'|'ga4_outcomes';endpoint?:string;headers?:Record<string,string>;provider?:string
 columns?:Partial<Record<'id'|'projectId'|'assignmentId'|'amount'|'currency'|'startsAt'|'endsAt',string>>
 featureId?:string;targetId?:string;query?:string;stepSeconds?:number;windowSeconds?:number;aggregation?:'mean'|'max'|'last';projectLabel?:string;ga4?:SourceConnection;metricName?:string;sampleMetric?:string
}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function usdMicros(value:string):number{const match=/^(0|[1-9]\d*)(?:\.(\d{1,6}))?$/.exec(value);if(!match)throw new DeliveryError('invalid_money','billing amounts must be nonnegative decimal USD with at most six fractional digits',400);const amount=BigInt(match[1])*1000000n+BigInt((match[2]??'').padEnd(6,'0'));if(amount>BigInt(Number.MAX_SAFE_INTEGER))throw new DeliveryError('invalid_money','billing amount exceeds the integer bound',400);return Number(amount)}
export function csvRows(text:string):Record<string,string>[] {
 const rows:string[][]=[]
 let row:string[]=[],value='',quoted=false,closed=false
 const finishField=()=>{row.push(value.replace(/\r$/,''));value='';closed=false}
 const finishRow=()=>{finishField();if(row.some(item=>item))rows.push(row);row=[]}
 for(let i=0;i<text.length;i++){
  const char=text[i]
  if(quoted){
   if(char==='"'&&text[i+1]==='"'){value+='"';i++}
   else if(char==='"'){quoted=false;closed=true}
   else value+=char
  }else{
   if(closed&&![',','\n','\r'].includes(char))throw new DeliveryError('invalid_csv','characters after a quoted field',400)
   if(char==='"'){if(value)throw new DeliveryError('invalid_csv','misplaced CSV quote',400);quoted=true}
   else if(char===',')finishField()
   else if(char==='\n')finishRow()
   else value+=char
  }
  if(rows.length>10001||row.length>100)throw new DeliveryError('csv_too_large','billing input exceeds its row or column bound',413)
 }
 if(quoted)throw new DeliveryError('invalid_csv','unterminated CSV field',400)
 if(value||row.length||closed)finishRow()
 const header=rows.shift()
 if(!header||new Set(header).size!==header.length||header.some(name=>!name||['__proto__','constructor','prototype'].includes(name)))throw new DeliveryError('invalid_csv','CSV needs unique safe headers',400)
 return rows.map(fields=>{if(fields.length!==header.length)throw new DeliveryError('invalid_csv','CSV row does not match its header',400);return Object.fromEntries(header.map((key,index)=>[key,fields[index]]))})
}

async function bounded(response:Response):Promise<string>{if(!response.ok||!response.body)throw new DeliveryError('automation_source_unavailable','operating evidence is unavailable',503);const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>2*1024*1024)throw new DeliveryError('automation_source_too_large','operating evidence exceeds 2 MiB',413);parts.push(part.value)}}finally{await reader.cancel().catch(()=>{})}return Buffer.concat(parts).toString('utf8')}
export class OperatingAutomation {
 constructor(private deps:{store:WorkflowStore;board:BoardAdapter;execution:ExecutionAdapter;lifecycle:ProjectLifecycle;now:()=>string;connections:AutomationConnection[];fetchClient?:typeof fetch}){
  const ids=new Set<string>();for(const item of deps.connections){if(!/^[a-zA-Z0-9_-]{1,80}$/.test(item.id)||ids.has(item.id)||['__proto__','constructor','prototype'].includes(item.id)||!item.projectId||!item.actorId||!Number.isInteger(item.pollIntervalSeconds)||item.pollIntervalSeconds<60||item.pollIntervalSeconds>86400)throw new Error('bounded unique operating connections required');ids.add(item.id);if(item.endpoint){const url=new URL(item.endpoint);if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)throw new Error('operating endpoints require fixed HTTPS origins without embedded credentials or queries')}}
 }
 async schedule(){await this.deps.store.transaction(tx=>{const now=this.deps.now(),life=tx.state.lifecycle??=emptyLifecycle();tx.state.sourcePolls??={}
  for(const item of this.deps.connections){const key=`automation:${item.id}`,old=tx.state.sourcePolls[key];if(old&&Date.parse(now)-Date.parse(old.lastScheduledAt)<item.pollIntervalSeconds*1000)continue;const slot=Math.floor(Date.parse(now)/1000/item.pollIntervalSeconds);tx.enqueue({id:`automation:${item.id}:${slot}`,kind:'automation.poll',payload:{connectionId:item.id}});tx.state.sourcePolls[key]={lastScheduledAt:now}}
  for(const project of Object.values(tx.state.projects)){const policy=teamPolicy(project).learning;if(!policy?.automaticEvaluation||!project.evaluation)continue;for(const item of Object.values(life.improvements).filter(item=>item.projectId===project.id&&item.state==='proposed'))tx.enqueue({id:`evaluation:${item.id}:${project.policyRevision}:${project.evaluation.revision}`,kind:'practice.evaluate',payload:{improvementId:item.id,policyRevision:project.policyRevision}})}
 })}
 private async authority(projectId:string,actorId:string,action:'review'|'control'){
  const project=(await this.deps.store.read()).projects[projectId];if(!project||(action==='review'?!project.reviewerIds.includes(actorId):!project.approverIds.includes(actorId))||teamPolicy(project).customerActorIds.includes(actorId)||!await this.deps.board.checkAccess({project,actorId,action}))throw new DeliveryError('not_authorized','current operating evidence authority is required',403);return project
 }
 async execute(job:WorkflowJob){
  if(job.kind==='practice.evaluate'){
   const snapshot=await this.deps.store.read(),item=snapshot.lifecycle?.improvements[job.payload.improvementId as string]
   if(!item||item.state!=='proposed')return
   const project=snapshot.projects[item.projectId],policy=teamPolicy(project).learning
   if(!policy?.automaticEvaluation||project.policyRevision!==job.payload.policyRevision||!project.evaluation)throw new DeliveryError('evaluation_policy_changed','evaluation delegation changed')
   await this.authority(project.id,policy.delegatedBy,'review');if(!this.deps.execution.evaluate)throw new DeliveryError('evaluation_unavailable','configure the independent evaluation runner')
   const previous=item.previousId?snapshot.lifecycle?.improvements[item.previousId]?.proposal:''
   const result=await this.deps.execution.evaluate({projectId:project.id,id:job.id,baseline:previous??'',candidate:item.proposal})
   if(result.metric!==project.evaluation.metric)throw new DeliveryError('evaluation_metric_mismatch','runner measured another metric')
   const live=await this.authority(project.id,policy.delegatedBy,'review')
   if(live.policyRevision!==project.policyRevision||JSON.stringify(live.evaluation)!==JSON.stringify(project.evaluation)||JSON.stringify(live.teamPolicy?.learning)!==JSON.stringify(policy))throw new DeliveryError('evaluation_policy_changed','evaluation policy changed while checks ran')
   await this.deps.lifecycle.reviewImprovement(item.id,{actorId:policy.delegatedBy,action:'evaluate',evaluation:{...result,evaluatorId:policy.delegatedBy}},true);return
  }
  const config=this.deps.connections.find(item=>item.id===job.payload.connectionId);if(!config)throw new DeliveryError('automation_not_found','operating connection is unavailable',404)
  await this.authority(config.projectId,config.actorId,['billing_csv','infrastructure_csv'].includes(config.kind)?'control':'review')
  const fetcher=this.deps.fetchClient??fetch,get=async(url:string)=>bounded(await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(15000),headers:config.headers})),now=this.deps.now();let count=0
  const observe=async(raw:any,revision:string,url:string)=>{const work=(await this.deps.store.read()).features[raw.featureId],release=work?.releases.find(item=>!item.invalidatedAt&&item.scopeHash===work.currentScopeHash);if(!work||work.projectId!==config.projectId||!release)throw new DeliveryError('released_target_required','operating import needs current released work');await this.deps.lifecycle.observeOutcome({id:`operating:${config.id}:${raw.id??hash(raw)}`,projectId:config.projectId,actorId:config.actorId,featureId:work.id,scopeHash:raw.scopeHash??work.currentScopeHash,codeRevision:raw.codeRevision??release.codeRevision,targetId:raw.targetId,value:raw.value,samples:raw.samples,windowStart:raw.windowStart,windowEnd:raw.windowEnd,evidence:[{id:`source:${config.id}:${revision}`,source:config.kind,url,revision}]});count++}
  if(config.kind==='billing_csv'||config.kind==='infrastructure_csv'){
   if(!config.endpoint||!config.provider)throw new DeliveryError('billing_configuration_required','configure a provider and private CSV endpoint',400)
   const raw=await get(config.endpoint),revision=hash(raw),rows=csvRows(raw),columns={id:'id',projectId:'projectId',assignmentId:'assignmentId',amount:'amount',currency:'currency',startsAt:'startsAt',endsAt:'endsAt',...config.columns},invoices=new Map<string,any>()
   for(const row of rows){if(row[columns.projectId]!==config.projectId||row[columns.currency]!=='USD'||!row[columns.id])throw new DeliveryError('billing_scope_mismatch','billing rows must name this project, a stable invoice ID and USD',403);const amount=usdMicros(row[columns.amount]??'')
    if(config.kind==='infrastructure_csv'){await this.deps.lifecycle.cost({id:`infra:${config.id}:${row[columns.id]}`,projectId:config.projectId,actorId:config.actorId,kind:'infrastructure',costMicros:amount,evidence:{id:row[columns.id],source:config.provider,url:config.endpoint,revision:hash(row)}});count++;continue}
    const key=row[columns.id],item=invoices.get(key)??{id:`invoice:${config.id}:${key}`,projectId:config.projectId,actorId:config.actorId,provider:config.provider,startsAt:row[columns.startsAt],endsAt:row[columns.endsAt],assignmentIds:[],actualCostMicros:0,evidence:{id:key,source:config.provider,url:config.endpoint,revision}}
    if(item.startsAt!==row[columns.startsAt]||item.endsAt!==row[columns.endsAt])throw new DeliveryError('invoice_period_mismatch','invoice rows disagree about their period',400)
    item.actualCostMicros+=amount;if(!Number.isSafeInteger(item.actualCostMicros))throw new DeliveryError('invalid_money','invoice total exceeds its integer bound',400);if(row[columns.assignmentId]&&!item.assignmentIds.includes(row[columns.assignmentId]))item.assignmentIds.push(row[columns.assignmentId]);invoices.set(key,item)
   }
   for(const item of invoices.values()){item.evidence.revision=hash([item.id,item.startsAt,item.endsAt,item.assignmentIds,item.actualCostMicros]);await this.deps.lifecycle.reconcileBilling(item);count++}
  }else if(config.kind==='metrics_json'){
   if(!config.endpoint)throw new DeliveryError('metric_source_required','configure an operating endpoint',400);const raw=await get(config.endpoint),body=JSON.parse(raw);if(body.projectId!==config.projectId||!Array.isArray(body.observations)||body.observations.length>100||body.nextCursor)throw new DeliveryError('metric_scope_mismatch','operating data must be a complete bounded project collection',403);for(const row of body.observations)await observe(row,hash(row),config.endpoint)
  }else if(config.kind==='prometheus'){
   if(!config.endpoint||!config.query||!config.featureId||!config.targetId)throw new DeliveryError('metric_configuration_required','configure a project query and target',400)
   const window=config.windowSeconds??3600,step=config.stepSeconds??60;if(!Number.isInteger(window)||window<60||window>31*86400||!Number.isInteger(step)||step<1||Math.ceil(window/step)>10000)throw new DeliveryError('metric_window_invalid','configure a bounded observation window',400)
   const end=Math.floor(Date.parse(now)/1000/step)*step,start=end-window,url=new URL(config.endpoint.replace(/\/$/,'')+'/api/v1/query_range');url.search=new URLSearchParams({query:config.query,start:String(start),end:String(end),step:String(step)}).toString()
   const body=JSON.parse(await get(url.toString())),series=body.data?.result;if(body.status!=='success'||body.data?.resultType!=='matrix'||!Array.isArray(series)||series.length!==1||series[0].metric?.[config.projectLabel??'project_id']!==config.projectId||!Array.isArray(series[0].values)||!series[0].values.length||series[0].values.length>10000)throw new DeliveryError('metric_scope_mismatch','query must return one complete project-bound time series',403)
   const points=series[0].values;if(points.some((point:any)=>!Array.isArray(point)||point.length!==2||!Number.isFinite(point[0])||point[0]<start||point[0]>end||typeof point[1]!=='string'||!Number.isFinite(Number(point[1]))))throw new DeliveryError('metric_sample_invalid','query returned invalid samples',502)
   const values=points.map((point:any)=>Number(point[1])),value=config.aggregation==='max'?Math.max(...values):config.aggregation==='last'?values.at(-1):values.reduce((sum:number,value:number)=>sum+value,0)/values.length
   await observe({id:hash([config.query,start,end,points]),featureId:config.featureId,targetId:config.targetId,value,samples:values.length,windowStart:new Date(start*1000).toISOString(),windowEnd:new Date(end*1000).toISOString()},hash(points),config.endpoint)
  }else if(config.kind==='ga4_outcomes'){
   if(!config.ga4||config.ga4.projectId!==config.projectId||!config.featureId||!config.targetId||!config.metricName||!config.sampleMetric)throw new DeliveryError('analytics_binding_required','bind a Google property report, result metric and sample metric to released work',400)
   const [source]=await createSourceConnector({...config.ga4,kind:'ga4'},fetcher,()=>Date.parse(now)).poll(),data=JSON.parse(source.text),row=data.rows
   if(row.length!==1)throw new DeliveryError('analytics_aggregation_required','operating import requires one aggregate analytics row',400)
   const metric=(name:string)=>{const index=data.metricHeaders.findIndex((item:any)=>item.name===name);if(index<0)throw new DeliveryError('analytics_metric_missing','configured report metric is unavailable',502);const value=Number(row[0].metricValues[index]?.value);if(!Number.isFinite(value))throw new DeliveryError('analytics_sample_invalid','metric is not finite',502);return value}
   const dates=config.ga4.report!.dateRanges[0],date=(value:string)=>{if(/^\d{4}-\d{2}-\d{2}$/.test(value))return value;const days=value==='today'?0:value==='yesterday'?1:/^\d+daysAgo$/.test(value)?Number(value.slice(0,-7)):NaN;if(!Number.isInteger(days)||days<0||days>3650)throw new DeliveryError('analytics_window_invalid','use explicit dates or bounded day-relative dates',400);return new Date(Date.parse(now)-days*86400000).toISOString().slice(0,10)}
   await observe({id:hash([source.text,date(dates.startDate),date(dates.endDate)]),featureId:config.featureId,targetId:config.targetId,value:metric(config.metricName),samples:metric(config.sampleMetric),windowStart:date(dates.startDate)+'T00:00:00Z',windowEnd:date(dates.endDate)+'T23:59:59Z'},source.revision,source.url!)
  }
  await this.deps.store.transaction(tx=>{const life=tx.state.lifecycle??=emptyLifecycle();(life.automationRuns??={})[config.id]={projectId:config.projectId,lastCompletedAt:now,records:count}})
 }
}
