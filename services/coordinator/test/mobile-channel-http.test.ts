import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { TelegramCommunicationAdapter, WhatsAppCommunicationAdapter } from '@nester/communication'
import type { BoardAdapter, BoardTask, CommunicationMessage, ExecutionAdapter, ProjectBinding } from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'
import { createCoordinatorService } from '../src/service.js'
import { createRuntimeAdapters } from '../src/runtime-wiring.js'
const servers:Server[]=[],folders:string[]=[]
afterEach(async()=>{await Promise.all(servers.splice(0).map(server=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve())})));await Promise.all(folders.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
async function fixture(provider:'telegram'|'whatsapp',fourGates=false){
 const directory=await mkdtemp(join(tmpdir(),'pod-mobile-http-'));folders.push(directory)
 let allowed=true,submitted=0;const sent:Array<{message:CommunicationMessage;body:any}>=[],tasks=new Map<string,BoardTask>()
 const board:BoardAdapter={checkAccess:async()=>allowed,getTask:async({taskId})=>tasks.get(taskId)??null,createTask:async({project,scope,correlationId})=>{const task={id:correlationId,projectId:project.id,title:scope.title,description:scope.description,revision:'1',state:'awaiting_approval' as const};tasks.set(task.id,task);return task},addComment:async()=>{},updateTask:async({taskId,state})=>{const task=tasks.get(taskId)!;task.state=state;return task}}
 const execution:ExecutionAdapter={submit:async assignment=>{submitted++;return{assignmentId:assignment.id,externalTaskId:'remote-1',state:'queued'}},find:async()=>null,status:async input=>({...input,state:'running'}),answer:async()=>{},control:async()=>({state:'cancelled'})}
 const channelId=provider+':pilot',project:ProjectBinding={id:'pilot',name:'Pilot',board:{provider:'mcp',workspaceId:'fixture-org',projectId:'fixture-board'},repository:{url:'https://example.test/fixture.git',baseBranch:'main',baseRevision:'a'.repeat(40)},execution:{profile:'sarah',maxRuntimeSeconds:120,maxRetries:1},communication:{provider,channelId},approverIds:['member:owner@example.test'],reviewerIds:['member:reviewer@example.test'],releaseApproverIds:['member:owner@example.test'],policyRevision:'1',...(fourGates?{teamPolicy:{approvalMode:'four_gates' as const,maxCostMicros:10000,assignmentReserveMicros:1000,autoClarify:false,standupHourUtc:9,customerActorIds:[]}}:{})}
 const telegramSecret='s'.repeat(32),appSecret='a'.repeat(32),verifyToken='v'.repeat(32),store=new InMemoryWorkflowStore(),fetchClient=(async(_url,init)=>{const body=JSON.parse(String(init?.body));sent.push({message:{} as CommunicationMessage,body});return provider==='telegram'?Response.json({ok:true,result:{message_id:7,chat:{id:101}}}):Response.json({contacts:[{input:'15550000001'}],messages:[{id:'wamid.fixture'}]})}) as typeof fetch
 const authorize=async()=>allowed
 const adapter=provider==='telegram'?new TelegramCommunicationAdapter({botToken:'12345:'+'t'.repeat(32),webhookSecret:telegramSecret,journalDirectory:directory,routes:{[channelId]:{projectId:'pilot',chatId:'101',actors:{'101':'owner@example.test'}}}},{fetch:fetchClient,authorize}):new WhatsAppCommunicationAdapter({accessToken:'fixture-token',appSecret,verifyToken,businessAccountId:'123',phoneNumberId:'456',apiVersion:'v26.0',journalDirectory:directory,routes:{[channelId]:{projectId:'pilot',recipient:'15550000001',memberEmail:'owner@example.test',optedIn:true,templateName:'fixture_update',templateLanguage:'en_US'}}},{fetch:fetchClient,authorize})
 const coordinator=new DeliveryCoordinator({store,board,execution,communication:{send:async message=>{const result=await adapter.send(message);sent[sent.length-1].message=message;return result}},retryDelayMs:0})
 await coordinator.registerProject(project)
 const work=await coordinator.propose({eventId:'fixture-proposal',projectId:'pilot',scope:{title:'Proposed fixture change',description:'Add the reviewed documentation marker.',acceptanceCriteria:['The marker is retained.'],sources:[{id:'fixture-request',source:'Synthetic test request',revision:'1'}]}});await coordinator.process()
 const server=createCoordinatorService({token:'fixture-internal-identity'.repeat(2),coordinator,capabilities:['development'],native:provider==='telegram'?{telegram:adapter as TelegramCommunicationAdapter}:{whatsapp:adapter as WhatsAppCommunicationAdapter}});servers.push(server);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+(server.address() as {port:number}).port
 const tgUpdate={update_id:10,callback_query:{id:'callback-10',from:{id:101,is_bot:false},data:sent[0].body.reply_markup?.inline_keyboard[0][0].callback_data,message:{message_id:7,chat:{id:101}}}}
 const waUpdate={object:'whatsapp_business_account',entry:[{id:'123',changes:[{field:'messages',value:{metadata:{phone_number_id:'456'},messages:[{id:'incoming-1',from:'15550000001',context:{id:'wamid.fixture'},type:'text',text:{body:'APPROVE'}}]}}]}]}
 const post=async(override?:any,valid=true)=>{const body=JSON.stringify(override??(provider==='telegram'?tgUpdate:waUpdate));return fetch(origin+'/webhooks/'+provider,{method:'POST',headers:{'content-type':'application/json',...(provider==='telegram'?{'x-telegram-bot-api-secret-token':valid?telegramSecret:'invalid'}:{'x-hub-signature-256':valid?'sha256='+createHmac('sha256',appSecret).update(body).digest('hex'):'sha256=invalid'})},body})}
 return{origin,store,coordinator,work,post,telegramSecret,verifyToken,deny:()=>{allowed=false},submitted:()=>submitted,sent}
}
for(const provider of ['telegram','whatsapp'] as const)it(`${provider} authenticates callbacks and commits one durable decision before ACK; a repeated callback cannot duplicate approval or execution`,async()=>{
 const f=await fixture(provider)
 expect((await f.post(undefined,false)).status).toBe(403)
 expect(Object.keys((await f.store.read()).inbox).some(key=>key.startsWith(provider+':'))).toBe(false)
 expect((await f.post()).status).toBe(200)
 const state=await f.store.read();expect(Object.keys(state.inbox).filter(key=>key.startsWith(provider+':'))).toHaveLength(1)
 expect((await f.coordinator.getFeature(f.work.id)).approvals).toHaveLength(0)
 expect((await f.post()).status).toBe(200)
 expect((await f.store.jobs()).filter(job=>job.kind==='native.decision')).toHaveLength(1)
 await f.coordinator.process();expect((await f.coordinator.getFeature(f.work.id)).approvals).toHaveLength(1);expect(f.submitted()).toBe(1)
})
for(const provider of ['telegram','whatsapp'] as const)it(`${provider} rechecks membership when a durable decision resumes`,async()=>{
 const f=await fixture(provider);expect((await f.post()).status).toBe(200);f.deny();await f.coordinator.process()
 expect((await f.coordinator.getFeature(f.work.id)).approvals).toHaveLength(0);expect(f.submitted()).toBe(0)
})
it('WhatsApp webhook verification is public only for the configured token and does not grant internal API access',async()=>{
 const f=await fixture('whatsapp')
 const url=f.origin+'/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=123456&hub.verify_token='
 const result=await fetch(url+f.verifyToken);expect(result.status).toBe(200);expect(await result.text()).toBe('123456')
 expect((await fetch(url+'invalid')).status).toBe(403);expect((await fetch(f.origin+'/v1/projects')).status).toBe(401)
})
it('an unconfigured native messaging destination never silently falls back to a portal or Slack send',async()=>{
 const adapters=await createRuntimeAdapters({MEMBER_PORTAL_INTERNAL_URL:'https://portal.example.test',MEMBER_PORTAL_INTERNAL_TOKEN:'p'.repeat(32)})
 for(const provider of ['telegram','whatsapp'])await expect(adapters.communication.send({id:'notice',projectId:'pilot',featureId:'feature',scopeHash:'scope',kind:'progress',channelId:provider+':pilot',text:'Fixture update.'})).rejects.toMatchObject({code:'integration_unconfigured'})
})

it('a Telegram scope reply cannot bypass missing design, plan, access or go-ahead gates',async()=>{
 const f=await fixture('telegram',true);expect((await f.post()).status).toBe(200);await f.coordinator.process()
 expect((await f.coordinator.getFeature(f.work.id)).approvals).toHaveLength(0);expect(f.submitted()).toBe(0)
})
