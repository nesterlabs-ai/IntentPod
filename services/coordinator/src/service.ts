import type {TelegramPrivateChat} from './telegram-chat.js'
import type {TelegramProjectConversation} from './telegram-projects.js'
import type { KnowledgeSpaces } from './spaces.js'
import { PriorWork } from './prior-work.js'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { DeliveryError, type ProjectBinding } from '@nester/delivery'
import type { DeliveryCoordinator } from './engine.js'
import type { ConnectionRuntime } from './connection-runtime.js'
import type { BoardAdapter } from '@nester/delivery'

export interface CoordinatorServiceConfig { token: string; sourceImports?:import('./source-imports.js').SourceImports; spaces?: KnowledgeSpaces; capabilities?: string[]; coordinator: DeliveryCoordinator; maxBodyBytes?: number; connections?: ConnectionRuntime; board?: BoardAdapter; native?:import('./runtime-wiring.js').NativeChannels; telegramChat?:TelegramPrivateChat;telegramProjects?:TelegramProjectConversation; portalChat?: import('./portal-chat.js').PortalProjectChat; now?: () => string; memoryCompiler?: import('./memory-compiler.js').MemoryCompiler }
function matches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false
  const left = Buffer.from(actual); const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}
async function readRaw(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > maxBytes) throw new DeliveryError('body_too_large', 'request body exceeds the configured limit', 413)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}
async function readBody(request: IncomingMessage, maxBytes: number): Promise<Record<string, any>> {
  let body: unknown
  try { body = JSON.parse((await readRaw(request,maxBytes)).toString('utf8') || '{}') } catch(error) { if(error instanceof DeliveryError)throw error;throw new DeliveryError('invalid_json', 'request body is not valid JSON', 400) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DeliveryError('invalid_input', 'request body must be an object', 400)
  return body as Record<string, any>
}
function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  response.end(JSON.stringify(body))
}
export function createCoordinatorService(config: CoordinatorServiceConfig): Server {
  if (!config.token || config.token.length < 24) throw new Error('coordinator internal token must contain at least 24 characters')
  const priorWork = new PriorWork({ store: config.coordinator.store, lifecycle: config.coordinator.lifecycle, spaces: config.spaces, compiler: config.memoryCompiler, now: config.now ?? (() => new Date().toISOString()) })
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://coordinator.internal')
      if (request.method === 'GET' && url.pathname === '/health') {
        try { await config.coordinator.store.read(); send(response, 200, { status: 'ok' }) } catch { send(response, 503, { status: 'unavailable' }) }
        return
      }
      if(url.pathname==='/webhooks/telegram'&&request.method==='POST'&&config.native?.telegram){
        const secret=request.headers['x-telegram-bot-api-secret-token']
        const update=await readBody(request,Math.min(config.maxBodyBytes??512000,512000))
        const ownCallback=typeof update.callback_query?.data==='string'&&update.callback_query.data.startsWith('tp:')
        const decision=ownCallback?undefined:await config.native.telegram.receive(typeof secret==='string'?secret:'',update)
        if(decision){if(config.capabilities&&!config.capabilities.includes('development'))throw new DeliveryError('capability_disabled','Development project messaging is disabled.',403);await config.coordinator.receiveNativeDecision(decision)}
        else if(config.telegramChat)await config.telegramChat.receive(typeof secret==='string'?secret:'',update)
        send(response,200,{ok:true})
        if((decision||ownCallback)&&typeof update.callback_query?.id==='string')void config.native.telegram.acknowledge(update.callback_query.id).catch(()=>{})
        return
      }
      if(url.pathname==='/webhooks/whatsapp'&&config.native?.whatsapp){
        if(config.capabilities&&!config.capabilities.includes('development'))throw new DeliveryError('capability_disabled','Development project messaging is disabled.',403)
        if(request.method==='GET'){
          const challenge=config.native.whatsapp.verifyChallenge(url.searchParams.get('hub.mode'),url.searchParams.get('hub.verify_token'),url.searchParams.get('hub.challenge'))
          response.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});response.end(challenge);return
        }
        if(request.method==='POST'){
          const signature=request.headers['x-hub-signature-256']
          const decisions=await config.native.whatsapp.receive(typeof signature==='string'?signature:'',await readRaw(request,Math.min(config.maxBodyBytes??512000,512000)))
          for(const decision of decisions)await config.coordinator.receiveNativeDecision(decision)
          send(response,200,{ok:true});return
        }
      }
      if(request.method==='POST'&&url.pathname==='/webhooks/email'&&config.native?.email){
        const validation=url.searchParams.get('validationToken')
        if(validation!==null){if(validation.length>1024)throw new DeliveryError('invalid_validation_token','validation token is too long',400);response.writeHead(200,{'content-type':'text/plain; charset=utf-8','x-content-type-options':'nosniff'});response.end(validation);return}
        const body=await readBody(request,config.maxBodyBytes??512000)
        if(!Array.isArray(body.value)||body.value.length>100)throw new DeliveryError('invalid_notification','email notifications must be a bounded batch',400)
        const notifications=body.value.map(item=>config.native!.email!.validateNotification(item))
        for(const item of notifications)await config.coordinator.receiveNativeEmail(item.id)
        send(response,202,{status:'queued'});return
      }
      if(request.method==='POST'&&url.pathname==='/webhooks/teams'&&config.native?.teams){const body=await readBody(request,config.maxBodyBytes??512000);const decision=await config.native.teams.receive(request.headers.authorization??'',body);send(response,202,await config.coordinator.receiveNativeDecision(decision));return}
      if (!matches(request.headers.authorization, `Bearer ${config.token}`)) { send(response, 401, { code: 'unauthorized', because: 'valid internal identity is required' }); return }
      if(request.method==='GET'&&url.pathname==='/v1/telegram/private-chats'){send(response,200,{chats:await config.telegramChat?.discoveredChats()??[]});return}
      if(request.method==='GET'&&url.pathname==='/v1/telegram/project-chats'){send(response,200,await config.telegramProjects?.projectChats()??{chats:[]});return}
      if(url.pathname==='/v1/portal-chat'||url.pathname==='/v1/portal-chat/turns'){
        if(!config.portalChat)throw new DeliveryError('portal_chat_unavailable','Chat needs Development enabled and the member portal connected.',503)
        if(request.method==='GET'&&url.pathname==='/v1/portal-chat'){send(response,200,await config.portalChat.transcript(url.searchParams.get('memberId')??''));return}
        if(request.method==='POST'&&url.pathname==='/v1/portal-chat/turns'){const body=await readBody(request,config.maxBodyBytes??512000);send(response,200,await config.portalChat.send({memberId:body.memberId,projectId:body.projectId,id:body.id,text:body.text,action:body.action}));return}
        throw new DeliveryError('not_found','Chat endpoint not found.',404)
      }
      if(request.method==='GET'&&url.pathname==='/v1/telegram/project-requests'&&config.telegramProjects){send(response,200,{requests:await config.telegramProjects.setupRequests()});return}
      const coordinator = config.coordinator
      const development = !config.capabilities || config.capabilities.includes('development')
      const knowledge = !config.capabilities || config.capabilities.includes('knowledge')
      const meetings = !config.capabilities || config.capabilities.includes('meetings')
      if(url.pathname==='/v1/source-imports'&&config.sourceImports){
        if(!knowledge)throw new DeliveryError('capability_disabled','Enable knowledge to configure source imports.',403)
        if(request.method==='GET'){send(response,200,{imports:await config.sourceImports.list()});return}
        if(request.method==='POST'){const body=await readBody(request,config.maxBodyBytes??512000);const {expectedRevision,...input}=body;send(response,200,{source:await config.sourceImports.save(input as any,expectedRevision)});return}
      }
      const syncSource=/^\/v1\/source-imports\/([A-Za-z0-9_-]+)\/sync$/.exec(url.pathname)
      if(request.method==='POST'&&syncSource&&config.sourceImports){if(!knowledge)throw new DeliveryError('capability_disabled','Enable knowledge to sync sources.',403);send(response,202,await config.sourceImports.retry(syncSource[1]));return}
      const sourceContext=/^\/v1\/projects\/([^/]+)\/sources\/([a-f0-9]{64})$/.exec(url.pathname)
      if(request.method==='GET'&&sourceContext){
        if(!knowledge&&!meetings)throw new DeliveryError('capability_disabled','Enable knowledge or meetings to inspect retained evidence.',403)
        const id=decodeURIComponent(sourceContext[1]),isSpace=await config.spaces?.has(id)
        if(!isSpace&&!development)throw new DeliveryError('capability_disabled','Development is disabled.',403)
        const wiki=isSpace?config.spaces!.knowledge:coordinator.lifecycle.knowledge
        if(!knowledge&&(await coordinator.store.read()).memory?.sources[sourceContext[2]]?.kind!=='meeting')throw new DeliveryError('capability_disabled','Enable knowledge to inspect document sources.',403)
        send(response,200,await wiki.source(id,url.searchParams.get('actorId')??'',{sourceKey:sourceContext[2],offset:url.searchParams.has('offset')?Number(url.searchParams.get('offset')):undefined,length:url.searchParams.has('length')?Number(url.searchParams.get('length')):undefined,version:url.searchParams.get('version')??undefined}));return
      }
      const importStatus=async(id:string,customer:boolean)=>customer?[]:(await config.sourceImports?.list(id)??[]).map(row=>({id:row.id,name:row.name,kind:row.kind,status:row.status,lastAttemptAt:row.lastAttemptAt,lastCompletedAt:row.lastCompletedAt,nextAttemptAt:row.nextAttemptAt,errorCode:row.errorCode,discovered:row.discovered,imported:row.imported,retained:row.retained,compiled:row.compiled,compiling:row.compiling,compilationFailed:row.compilationFailed,stale:row.stale}))
      if(request.method==='GET'&&url.pathname==='/v1/status'){send(response,200,{...await coordinator.status(),capabilities:config.capabilities});return}
      const knowledgeView = /^\/v1\/projects\/([^/]+)\/view$/.exec(url.pathname)
      if(request.method === 'GET' && knowledgeView) {
        const id=decodeURIComponent(knowledgeView[1]),actor=url.searchParams.get('actorId')??'',isSpace=await config.spaces?.has(id)
        if(!isSpace&&!development)throw new DeliveryError('capability_disabled','Development is disabled.',403)
        const view=isSpace?await config.spaces!.view(id,actor,knowledge):await coordinator.lifecycle.view(id,actor,url.searchParams.get('at')??undefined)
        const imports=knowledge?await importStatus(id,view.customer):[]
        // Refresh membership after loading connector metadata too.
        await (isSpace?config.spaces!.knowledge:coordinator.lifecycle.knowledge).check(id,actor)
        send(response,200,{...view,sources:knowledge||meetings?view.sources:[],sourceImports:knowledge?imports:[],memory:knowledge||meetings?view.memory:[],wiki:knowledge||meetings?view.wiki:{pages:[],edges:[]},knowledgeJobs:knowledge||meetings?view.knowledgeJobs:[]});return
      }
      if(request.method === 'GET' && url.pathname === '/v1/spaces' && config.spaces){send(response,200,{spaces:await config.spaces.list()});return}
      if(request.method === 'GET' && url.pathname === '/v1/projects'){send(response,200,{projects:[...(development?Object.values((await coordinator.store.read()).projects):[]),...(await config.spaces?.list()??[])],initialTeamSetupIds:development?await coordinator.initialTeamSetupIds():[]});return}
      if(request.method === 'POST' && (['/v1/spaces','/v1/access','/v1/memory/sources','/v1/meetings'].includes(url.pathname) || /^\/v1\/projects\/[^/]+\/answer$/.test(url.pathname))) {
        const body=await readBody(request,config.maxBodyBytes??512000)
        if(url.pathname==='/v1/memory/sources'&&body.source)delete body.source.origin
        if(url.pathname==='/v1/spaces'&&config.spaces){send(response,200,await config.spaces.save(body as any));return}
        const id=body.source?.projectId??body.projectId??decodeURIComponent(url.pathname.split('/')[3]??'')
        if(config.spaces&&await config.spaces.has(id)){
          if(url.pathname==='/v1/access'){send(response,200,await config.spaces.access(body as any));return}
          if(url.pathname==='/v1/memory/sources'&&knowledge){send(response,202,await config.spaces.ingest(body as any,true));return}
          if(url.pathname==='/v1/meetings'&&meetings){send(response,202,await config.spaces.meeting(body as any,true));return}
          if(url.pathname.endsWith('/answer')&&knowledge){send(response,200,await config.spaces.answer(id,body.actorId,body.question));return}
          throw new DeliveryError('capability_disabled','Enable this capability in setup before using it.',403)
        }
        if(!development)throw new DeliveryError('capability_disabled','Development is disabled for this installation.',403)
        if(url.pathname==='/v1/access'&&config.connections&&config.board){send(response,200,await config.connections.access(body,config.board));return}
        if(url.pathname==='/v1/memory/sources'&&knowledge){send(response,202,await coordinator.lifecycle.ingest(body as any,true));return}
        if(url.pathname==='/v1/meetings'&&meetings){send(response,202,await coordinator.receiveMeeting(body as any));return}
        if(url.pathname.endsWith('/answer')&&knowledge){send(response,200,await coordinator.lifecycle.answer(id,body.actorId,body.question));return}
        throw new DeliveryError('capability_disabled','Enable this capability in setup before using it.',403)
      }
      if (request.method === 'POST' && url.pathname === '/v1/prior-work') {
        if (!knowledge) throw new DeliveryError('capability_disabled', 'Enable knowledge in setup before searching prior work.', 403)
        const body = await readBody(request, config.maxBodyBytes ?? 512000)
        send(response, 200, await priorWork.find({ actorId: body.actorId, question: body.question, projectIds: body.projectIds }, { development })); return
      }
      const wikiAction = /^\/v1\/projects\/([^/]+)\/wiki\/(edit|resolve|retry|retract)$/.exec(url.pathname)
      if (request.method === 'POST' && wikiAction) {
        if (!knowledge) throw new DeliveryError('capability_disabled', 'Enable knowledge in setup before using wiki actions.', 403)
        const id = decodeURIComponent(wikiAction[1]), body = await readBody(request, config.maxBodyBytes ?? 512000)
        const isSpace = config.spaces && await config.spaces.has(id)
        if (!isSpace && !development) throw new DeliveryError('capability_disabled', 'Development is disabled for this installation.', 403)
        const wiki = isSpace ? config.spaces!.knowledge : coordinator.lifecycle.knowledge
        const result = wikiAction[2] === 'edit' ? await wiki.edit(id, body.actorId, body as any)
          : wikiAction[2] === 'resolve' ? await wiki.resolve(id, body.actorId, body as any)
          : wikiAction[2] === 'retry' ? await wiki.retry(id, body.actorId, body.jobId,true)
          : await wiki.retract(id, body.actorId, body.sourceKey, body.reason)
        send(response, 200, result); return
      }
      if(!development)throw new DeliveryError('capability_disabled','Development is disabled for this installation.',403)
      // Company lessons: drafted from delivery changes, published by a project lead, readable by internal members.
      const projectLessons = /^\/v1\/projects\/([^/]+)\/lessons$/.exec(url.pathname)
      if (request.method === 'GET' && projectLessons) { send(response, 200, await coordinator.lessons.forProject(decodeURIComponent(projectLessons[1]), url.searchParams.get('actorId') ?? '')); return }
      const lessonSharing = /^\/v1\/projects\/([^/]+)\/lesson-sharing$/.exec(url.pathname)
      if (request.method === 'POST' && lessonSharing) { const body = await readBody(request, config.maxBodyBytes ?? 512000); send(response, 200, await coordinator.lessons.setSharing(decodeURIComponent(lessonSharing[1]), { actorId: body.actorId, enabled: body.enabled })); return }
      const lessonDecision = /^\/v1\/lesson-drafts\/([^/]+)\/decision$/.exec(url.pathname)
      if (request.method === 'POST' && lessonDecision) { const body = await readBody(request, config.maxBodyBytes ?? 512000); send(response, 200, await coordinator.lessons.decide(decodeURIComponent(lessonDecision[1]), { actorId: body.actorId, action: body.action, content: body.content })); return }
      if (request.method === 'POST' && url.pathname === '/v1/company-lessons') { const body = await readBody(request, config.maxBodyBytes ?? 512000); send(response, 200, await coordinator.lessons.list({ actorId: body.actorId, projectIds: body.projectIds })); return }
      const lessonWithdraw = /^\/v1\/company-lessons\/([^/]+)\/withdraw$/.exec(url.pathname)
      if (request.method === 'POST' && lessonWithdraw) { const body = await readBody(request, config.maxBodyBytes ?? 512000); send(response, 200, await coordinator.lessons.withdraw(decodeURIComponent(lessonWithdraw[1]), { actorId: body.actorId, projectId: body.projectId })); return }
      if (request.method === 'GET') {
        const workspace=/^\/v1\/projects\/([^/]+)\/workspace$/.exec(url.pathname)
        if(workspace){send(response,200,await coordinator.workspace.view(decodeURIComponent(workspace[1]),url.searchParams.get('actorId')??''));return}
        const history=/^\/v1\/features\/([^/]+)\/history$/.exec(url.pathname)
        if(history){if(!knowledge)throw new DeliveryError('capability_disabled','Enable knowledge in setup before reading decision history.',403);send(response,200,await priorWork.history(decodeURIComponent(history[1]),url.searchParams.get('actorId')??''));return}
        const changes=/^\/v1\/features\/([^/]+)\/runs\/([^/]+)\/changes$/.exec(url.pathname)
        if(changes){send(response,200,await coordinator.workspace.changes(decodeURIComponent(changes[1]),decodeURIComponent(changes[2]),url.searchParams.get('actorId')??''));return}
        if (url.pathname === '/v1/connections' && config.connections) { send(response, 200, { connections: await config.connections.list() }); return }
        if (url.pathname === '/v1/jobs') { send(response, 200, { jobs: await coordinator.store.jobs() }); return }
        if (url.pathname === '/v1/features') {const id=url.searchParams.get('projectId'),actor=url.searchParams.get('actorId');if(id&&actor){const view=await coordinator.lifecycle.view(id,actor),sourceImports=knowledge?await importStatus(id,view.customer):[];await coordinator.lifecycle.knowledge.check(id,actor);send(response,200,{...view,sourceImports,...(!view.customer?{workspace:await coordinator.workspace.view(id,actor)}:{})})}else send(response,200,{features:await coordinator.listFeatures(id??undefined)});return}
        const projectView = /^\/v1\/projects\/([^/]+)\/(view|metrics)$/.exec(url.pathname)
        if (projectView) { const id=decodeURIComponent(projectView[1]),actor=url.searchParams.get('actorId')??'';send(response,200,projectView[2]==='view'?await coordinator.lifecycle.view(id,actor,url.searchParams.get('at')??undefined):await coordinator.lifecycle.metrics(id,actor));return }
        const gates = /^\/v1\/features\/([^/]+)\/gates$/.exec(url.pathname)
        if (gates) {send(response,200,await coordinator.lifecycle.gates(decodeURIComponent(gates[1]),url.searchParams.get('actorId')??''));return}
        if (url.pathname === '/v1/outcomes') { send(response, 200, { outcomes: await coordinator.listOutcomes({ projectId: url.searchParams.get('projectId') ?? undefined, includeAcknowledged: url.searchParams.get('includeAcknowledged') === 'true' }) }); return }
        const featureMatch = /^\/v1\/features\/([^/]+)$/.exec(url.pathname)
        if (featureMatch) { send(response, 200, await coordinator.getFeature(decodeURIComponent(featureMatch[1]))); return }
        const eventMatch = /^\/v1\/events\/(.+)$/.exec(url.pathname)
        if (eventMatch) {
          const inbox = (await coordinator.store.read()).inbox
          const eventId = decodeURIComponent(eventMatch[1])
          const event = Object.hasOwn(inbox, eventId) ? inbox[eventId] : undefined
          if (!event) throw new DeliveryError('event_not_found', 'event does not exist', 404)
          send(response, 200, event); return
        }
      }
      if (request.method !== 'POST') { send(response, 404, { code: 'not_found' }); return }
      const body = await readBody(request, config.maxBodyBytes ?? 512_000)
      const lessonCheck = /^\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/lesson-check$/.exec(url.pathname)
      if (lessonCheck) {
        const result = await coordinator.addLessonCheck(decodeURIComponent(lessonCheck[1]), decodeURIComponent(lessonCheck[2]),
          { actorId: body.actorId, digest: body.digest, criterion: body.criterion })
        send(response, 200, result)
        return
      }
      const reviewedStart = /^\/v1\/projects\/([^/]+)\/(plans|tasks)\/([^/]+)\/start$/.exec(url.pathname)
      if (reviewedStart) {
        if (typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest) || typeof body.actorId !== 'string')
          throw new DeliveryError('invalid_plan_start','Refresh the project board and review the current design.',400)
        const projectId = decodeURIComponent(reviewedStart[1])
        const targetId = decodeURIComponent(reviewedStart[3])
        const result = reviewedStart[2] === 'plans'
          ? await coordinator.startReviewedPlan(projectId,targetId,body.actorId,body.digest)
          : await coordinator.startReviewedTask(targetId,body.actorId,body.digest,projectId)
        send(response,200,result)
        return
      }
      const initialTeam=/^\/v1\/projects\/([A-Za-z0-9_-]{1,80})\/setup-team$/.exec(url.pathname)
      if(initialTeam){send(response,200,await coordinator.configureInitialTeam(initialTeam[1],body as any));return}
      if(url.pathname==='/v1/telegram/link-member'&&config.telegramProjects){send(response,200,await config.telegramProjects.linkMember({code:body.code,memberId:body.memberId}));return}
      const readyRequest=/^\/v1\/telegram\/project-requests\/([a-f0-9]{24})\/ready$/.exec(url.pathname)
      if(readyRequest&&config.telegramProjects){send(response,200,await config.telegramProjects.completeSetupRequest(readyRequest[1],body.projectId));return}
      if (url.pathname === '/v1/connections' && config.connections) { send(response, 200, { connection: await config.connections.save(body as any) }); return }
      const connectionAction = /^\/v1\/connections\/([^/]+)\/(discover|test)$/.exec(url.pathname)
      if (connectionAction && config.connections) { const id=decodeURIComponent(connectionAction[1]); send(response, 200, connectionAction[2]==='discover'?await config.connections.discover(id):await config.connections.test(id)); return }
      if (url.pathname === '/v1/projects') { const project=body as unknown as ProjectBinding; send(response, 200, config.connections?await config.connections.register(project,()=>coordinator.registerProject(project)):await coordinator.registerProject(project)); return }
      const comment=/^\/v1\/features\/([^/]+)\/comments$/.exec(url.pathname)
      if(comment){send(response,200,await coordinator.workspace.comment(decodeURIComponent(comment[1]),body as any));return}
      if (url.pathname === '/v1/features') { send(response, 202, await coordinator.propose(body as any)); return }
      if (url.pathname === '/v1/process') { send(response, 200, await coordinator.process(typeof body.limit === 'number' ? body.limit : 100)); return }
      if (url.pathname === '/v1/changes') {send(response,200,await coordinator.lifecycle.changeImpact(body as any));return}
      if(url.pathname==='/v1/billing'){send(response,200,await coordinator.lifecycle.reconcileBilling(body as any));return}
      const billingReview=/^\/v1\/billing\/([^/]+)\/review$/.exec(url.pathname);if(billingReview){send(response,200,await coordinator.lifecycle.reviewBilling(decodeURIComponent(billingReview[1]),body as any));return}
      if(url.pathname==='/v1/costs'){send(response,200,await coordinator.lifecycle.cost(body as any));return}
      if(url.pathname==='/v1/outcome-observations'){send(response,200,await coordinator.lifecycle.observeOutcome(body as any));return}
      const practicePromotion=/^\/v1\/improvements\/([^/]+)\/promote$/.exec(url.pathname)
      if(practicePromotion){send(response,200,await coordinator.lifecycle.promotePractice(decodeURIComponent(practicePromotion[1]),body as any));return}
      const practiceRevert=/^\/v1\/practices\/([^/]+)\/revert$/.exec(url.pathname)
      if(practiceRevert){send(response,200,await coordinator.lifecycle.revertPractice(decodeURIComponent(practiceRevert[1]),body as any));return}
      if (url.pathname === '/v1/attention') {send(response,200,await coordinator.lifecycle.attention(body as any));return}
      if (url.pathname === '/v1/defects') {send(response,200,await coordinator.lifecycle.defect(body as any));return}
      if (url.pathname === '/v1/iterations') {send(response,200,await coordinator.lifecycle.iteration(body as any));return}
      if (url.pathname === '/v1/feedback') {send(response,202,await coordinator.lifecycle.feedback(body as any));return}
      if (url.pathname === '/v1/improvements') {send(response,202,await coordinator.lifecycle.improvement(body as any));return}
      const lifecycleProject=/^\/v1\/projects\/([^/]+)\/(policy|baseline)$/.exec(url.pathname)
      if(lifecycleProject){const id=decodeURIComponent(lifecycleProject[1]);send(response,200,lifecycleProject[2]==='policy'?await coordinator.lifecycle.configure(id,body as any):await coordinator.lifecycle.metrics(id,body.actorId,true));return}
      const gateApproval=/^\/v1\/features\/([^/]+)\/gates$/.exec(url.pathname)
      if(gateApproval){send(response,200,await coordinator.lifecycle.approveGate(decodeURIComponent(gateApproval[1]),body as any));return}
      const impact=/^\/v1\/changes\/([^/]+)\/reconcile$/.exec(url.pathname)
      if(impact){send(response,200,await coordinator.lifecycle.reconcileImpact(decodeURIComponent(impact[1]),body as any));return}
      const improvement=/^\/v1\/improvements\/([^/]+)\/review$/.exec(url.pathname)
      if(improvement){send(response,200,await coordinator.lifecycle.reviewImprovement(decodeURIComponent(improvement[1]),body as any));return}
      const outcome = /^\/v1\/outcomes\/(.+)\/ack$/.exec(url.pathname)
      if (outcome) { send(response, 200, await coordinator.acknowledgeOutcome(decodeURIComponent(outcome[1]), body.consumerId)); return }
      const route = /^\/v1\/features\/([^/]+)\/(approve|reject|clarifications|result|accept|release|scope|control|changes|reconcile-board)$/.exec(url.pathname)
      if (route) {
        const featureId = decodeURIComponent(route[1]); let result: unknown
        switch (route[2]) {
          case 'approve': result = await coordinator.approve(featureId, body as any); break
          case 'reject': result = await coordinator.reject(featureId, body as any); break
          case 'clarifications': result = await coordinator.clarification(featureId, body as any); break
          case 'result': result = await coordinator.recordResult(featureId, body as any); break
          case 'accept': result = await coordinator.accept(featureId, body as any); break
          case 'release': result = await coordinator.release(featureId, body as any); break
          case 'scope': result = await coordinator.changeScope(featureId, body as any); break
          case 'control': result = await coordinator.control(featureId, body as any); break
          case 'changes': result = await coordinator.requestChanges(featureId, body as any); break
          case 'reconcile-board': result = await coordinator.reconcileBoard(featureId, body as any); break
        }
        send(response, 200, result); return
      }
      const answer = /^\/v1\/features\/([^/]+)\/clarifications\/([^/]+)\/answer$/.exec(url.pathname)
      if (answer) { send(response, 200, await coordinator.answerClarification(decodeURIComponent(answer[1]), decodeURIComponent(answer[2]), body as any)); return }
      send(response, 404, { code: 'not_found' })
    } catch (error) {
      if (error instanceof DeliveryError) send(response, error.status, { code: error.code, because: error.message, next: error.status === 400 ? 'correct the request and retry' : 'inspect the current task and resolve the stated condition' })
      else send(response, 500, { code: 'operation_failed', because: 'operation could not be completed', next: 'inspect service health and retry with the same event identity' })
    }
  })
}
