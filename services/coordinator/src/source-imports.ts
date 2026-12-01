import {randomUUID} from 'node:crypto'
import {DeliveryError,memoryHash,sourceKey,validateSource,type BoardAdapter} from '@nester/delivery'
import type {SourcePollState,WorkflowStore} from '@nester/workflow-store'
import type {ProjectKnowledge} from './knowledge.js'
import {createSourceConnector,type SourceConnector} from './sources.js'
import {publicSource,type SourceRecord,type SourceRegistry} from './source-registry.js'

interface Dependencies {
  store:WorkflowStore; registry?:SourceRegistry; connectors?:SourceConnector[]; board?:BoardAdapter
  knowledge(projectId:string):Promise<ProjectKnowledge>; now?():string
}
const currentSources=(state:Awaited<ReturnType<WorkflowStore['read']>>,id:string)=>Object.values(state.memory?.sources??{}).filter(source=>source.origin?.connectorId===id).filter(source=>!Object.values(state.memory!.sources).some(other=>other.projectId===source.projectId&&other.id===source.id&&Date.parse(other.occurredAt)>Date.parse(source.occurredAt)))
export class SourceImports {
  private now:()=>string
  constructor(private deps:Dependencies) {this.now=deps.now??(()=>new Date().toISOString())}
  private async connectors():Promise<SourceConnector[]> {
    const configured=await this.deps.registry?.list()??[]
    return [...(this.deps.connectors??[]),...configured.map(record=>this.connector(record))]
  }
  private connector({config,revision}:SourceRecord):SourceConnector {
    const common={id:config.id,name:config.name??config.id,kind:config.kind,revision,enabled:config.enabled!==false}
    if(config.kind!=='board')return {...createSourceConnector(config),...common,completeSnapshot:['notion','http','google_doc','github_pr','github_incidents','github_repository_prs','github_repository_docs','ga4'].includes(config.kind)}
    return {...common,projectId:config.projectId,actorId:config.actorId,pollIntervalSeconds:config.pollIntervalSeconds,completeSnapshot:true,poll:async()=>{
      const project=(await this.deps.store.read()).projects[config.projectId],board=this.deps.board
      if(!project||!board?.getContext)throw new DeliveryError('source_mapping_required','Configure the board knowledge/context read mapping before syncing.',409)
      if(!await board.checkAccess({project,actorId:config.actorId,action:'read'}))throw new DeliveryError('source_access_revoked','Board source access is unavailable.',403)
      const records=await board.getContext({project,actorId:config.actorId,requireComplete:true})
      if(records.length>500)throw new DeliveryError('source_scan_incomplete','Narrow the board context import.',413)
      return records.map(record=>{
        if(record.projectId!==project.id||!record.revision||record.text.length>120000)throw new DeliveryError('source_scope_mismatch','Board returned incomplete or foreign context.',403)
        return {id:`${config.id}:${memoryHash(record.id)}`,projectId:project.id,kind:'document' as const,title:`${project.name}: ${record.id}`.slice(0,500),text:record.text,owner:config.actorId,revision:memoryHash([record.id,record.revision,record.text]),occurredAt:this.now(),capturedAt:this.now(),audience:config.audience,retainUntil:new Date(Date.parse(this.now())+config.retentionDays*86400000).toISOString(),...(record.url?.startsWith('https:')?{url:record.url}:{})}
      })
    }}
  }
  async list(projectId?:string) {
    const [connectors,state,records]=await Promise.all([this.connectors(),this.deps.store.read(),this.deps.registry?.list()??Promise.resolve([])])
    return connectors.filter(connector=>!projectId||connector.projectId===projectId).map(connector=>{
      const poll=state.sourcePolls?.[connector.id],same=!poll?.revision||poll.revision===(connector.revision??'static'),sources=currentSources(state,connector.id),jobs=sources.map(source=>state.knowledgeJobs?.[`wiki-compile:${sourceKey(source)}`])
      const config=records.find(record=>record.config.id===connector.id)
      return {...(config?publicSource(config):{id:connector.id,name:connector.name??connector.id,kind:connector.kind??'source',projectId:connector.projectId}),status:connector.enabled===false?'paused':!same?'pending':poll?.status??'pending',lastAttemptAt:poll?.lastAttemptAt,lastCompletedAt:poll?.lastCompletedAt,nextAttemptAt:same?poll?.nextAttemptAt:undefined,errorCode:same?poll?.errorCode:undefined,discovered:same?poll?.discovered:undefined,imported:same?poll?.imported:undefined,retained:sources.length,compiled:jobs.filter(job=>job?.status==='completed').length,compiling:jobs.filter(job=>job&&['pending','processing'].includes(job.status)).length,compilationFailed:jobs.filter(job=>job&&['failed','cancelled'].includes(job.status)).length,removed:same?poll?.removed:undefined,stale:!poll?.lastCompletedAt||!same||Date.parse(this.now())-Date.parse(poll.lastCompletedAt)>connector.pollIntervalSeconds*2000}
    })
  }
  async save(input:Parameters<SourceRegistry['save']>[0],expectedRevision?:string) {
    if(!this.deps.registry)throw new DeliveryError('source_configuration_unavailable','Source configuration is unavailable.',503)
    const knowledge=await this.deps.knowledge(input.projectId)
    await knowledge.check(input.projectId,input.actorId,'propose')
    if(input.kind==='board'&&!(await this.deps.store.read()).projects[input.projectId])throw new DeliveryError('invalid_board_source','Choose a connected development project for board knowledge.',400)
    const record=await this.deps.registry.save(input,expectedRevision)
    await this.deps.store.transaction(({state})=>{
      const old=state.sourcePolls?.[input.id]
      if(old?.revision===record.revision)return
      ;(state.sourcePolls??={})[input.id]={...old,revision:record.revision,status:input.enabled===false?'paused':'pending',lastScheduledAt:this.now(),nextAttemptAt:this.now(),lastCompletedAt:undefined,discovered:undefined,imported:undefined,removed:undefined,leaseToken:undefined,leaseUntil:undefined,errorCode:undefined,attempts:0}
    })
    return publicSource(record)
  }
  async retry(id:string) {
    const connector=(await this.connectors()).find(item=>item.id===id)
    if(!connector||connector.enabled===false)throw new DeliveryError('source_unconfigured','Enable a configured import before syncing.',409)
    await (await this.deps.knowledge(connector.projectId)).check(connector.projectId,connector.actorId,'propose')
    return this.deps.store.transaction(({state})=>{
      const old=state.sourcePolls?.[id]
      if(old?.status==='syncing'&&Date.parse(old.leaseUntil??'')>Date.parse(this.now()))throw new DeliveryError('source_sync_running','This source is already syncing.',409)
      ;(state.sourcePolls??={})[id]={...old,lastScheduledAt:this.now(),status:'pending',nextAttemptAt:this.now(),attempts:0}
      return {accepted:true}
    })
  }
  async tick(limit=4) {
    let processed=0
    for(const connector of await this.connectors()) {
      if(processed>=limit)break
      if(connector.enabled===false)continue
      const revision=connector.revision??'static',claimed=await this.deps.store.transaction(({state})=>{
        const old=state.sourcePolls?.[connector.id],now=this.now()
        if(old?.status==='syncing'&&Date.parse(old.leaseUntil??'')>Date.parse(now))return undefined
        if(old?.revision===revision&&old.nextAttemptAt&&Date.parse(old.nextAttemptAt)>Date.parse(now))return undefined
        const next:SourcePollState={...old,revision,status:'syncing',lastScheduledAt:now,lastAttemptAt:now,discovered:undefined,imported:0,removed:0,errorCode:undefined,leaseToken:randomUUID(),leaseUntil:new Date(Date.parse(now)+120000).toISOString(),epoch:old?.epoch??randomUUID()}
        ;(state.sourcePolls??={})[connector.id]=next;return structuredClone(next)
      })
      if(!claimed)continue
      processed++
      const update=async(operation:(state:Awaited<ReturnType<WorkflowStore['read']>>,poll:SourcePollState)=>void)=>this.deps.store.transaction(({state})=>{
        const poll=state.sourcePolls?.[connector.id]
        if(!poll||poll.leaseToken!==claimed.leaseToken||poll.status!=='syncing'||Date.parse(poll.leaseUntil??'')<=Date.parse(this.now()))throw new DeliveryError('source_lease_lost','A stale source reader cannot publish.',409)
        operation(state,poll)
      })
      let lost=false
      const heartbeat=setInterval(()=>{void update((_,poll)=>{poll.leaseUntil=new Date(Date.parse(this.now())+120000).toISOString()}).catch(()=>{lost=true})},20000);heartbeat.unref()
      const active=async()=>{
        if(lost)throw new DeliveryError('source_lease_lost','Source lease expired.',409)
        const live=(await this.connectors()).find(item=>item.id===connector.id)
        if(!live||live.enabled===false||(live.revision??'static')!==revision)throw new DeliveryError('source_configuration_changed','Source configuration changed during import.',409)
        await update(()=>{})
      }
      try {
        const knowledge=await this.deps.knowledge(connector.projectId)
        await knowledge.check(connector.projectId,connector.actorId,'propose')
        const sources=await connector.poll()
        if(!Array.isArray(sources)||sources.length>1000||new Set(sources.map(source=>source.id)).size!==sources.length||sources.reduce((sum,source)=>sum+Buffer.byteLength(source.text??''),0)>8*1024*1024)throw new DeliveryError('source_scan_incomplete','Source collection is incomplete or exceeds the import bound.',413)
        sources.forEach(source=>{validateSource(source);if(source.projectId!==connector.projectId)throw new DeliveryError('source_scope_mismatch','Source collection crossed its configured destination.',403)})
        await active();await update((_,poll)=>{poll.discovered=sources.length})
        const keys:string[]=[]
        for(const source of sources) {
          await active()
          const state=await this.deps.store.read(),old=currentSources(state,connector.id).find(item=>item.id===source.id)
          const retained={...source,origin:{connectorId:connector.id,provider:connector.kind??'source'},revision:memoryHash([source.revision,source.owner,source.audience,claimed.epoch]),...(old?.revision===memoryHash([source.revision,source.owner,source.audience,claimed.epoch])?{occurredAt:old.occurredAt}:{} )}
          const result=await knowledge.ingest({eventId:`import:${connector.id}:${sourceKey(retained)}`,actorId:connector.actorId,source:retained},true,state=>{
            const poll=state.sourcePolls?.[connector.id]
            if(poll?.leaseToken!==claimed.leaseToken||poll?.revision!==revision||poll.status!=='syncing'||Date.parse(poll.leaseUntil??'')<=Date.parse(this.now()))throw new DeliveryError('source_lease_lost','Source configuration or lease changed before custody.',409)
          })
          keys.push(result.sourceKey);await update((_,poll)=>{poll.imported=keys.length;poll.sourceKeys=keys})
        }
        await active()
        const removed=connector.completeSnapshot?await knowledge.withdrawImported(connector.projectId,connector.id,new Set(sources.map(source=>source.id))):0
        await active();await update((_,poll)=>{poll.status='ready';poll.count=sources.length;poll.lastCompletedAt=this.now();poll.nextAttemptAt=new Date(Date.parse(this.now())+connector.pollIntervalSeconds*1000).toISOString();poll.attempts=0;poll.removed=removed;delete poll.leaseToken;delete poll.leaseUntil})
      }catch(error) {
        const code=error instanceof DeliveryError?error.code:error&&typeof error==='object'&&'code'in error&&typeof error.code==='string'&&/^[a-z0-9_]{1,80}$/.test(error.code)?error.code:'source_unavailable'
        try {
          await active()
          if(['source_access_revoked','source_authority_changed','not_authorized','space_access_denied'].includes(code)) {
            await (await this.deps.knowledge(connector.projectId)).withdrawImported(connector.projectId,connector.id,new Set())
            await update((_,poll)=>{poll.epoch=randomUUID()})
          }
          await update((_,poll)=>{poll.status='failed';poll.errorCode=code;poll.attempts=(poll.attempts??0)+1;poll.nextAttemptAt=new Date(Date.parse(this.now())+Math.min(3600000,30000*2**Math.min(poll.attempts,7))).toISOString();delete poll.leaseToken;delete poll.leaseUntil})
        }catch{ /* A replaced configuration or lease owns subsequent recovery. */ }
      }finally{clearInterval(heartbeat)}
    }
    return processed
  }
}
