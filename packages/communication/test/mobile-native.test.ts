import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommunicationMessage } from '@nester/delivery'
import { TelegramCommunicationAdapter, WhatsAppCommunicationAdapter, validateMobileRoutes } from '../src/mobile-native.js'
const folders:string[]=[]
afterEach(async()=>{await Promise.all(folders.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
async function folder(){const path=await mkdtemp(join(tmpdir(),'pod-mobile-'));folders.push(path);return path}
const message=(channelId='telegram:pilot',kind:CommunicationMessage['kind']='approval'):CommunicationMessage=>({id:'delivery-1',projectId:'pilot',channelId,featureId:'feature-1',scopeHash:'scope-1',interactionId:'scope-approval-1',expiresAt:'2026-12-01T00:00:00Z',text:'Review the proposed fixture change.',kind})
const now=()=>Date.parse('2026-11-18T10:00:00Z')
const tgConfig=(directory:string)=>({botToken:'12345:'+'a'.repeat(32),webhookSecret:'s'.repeat(32),journalDirectory:directory,routes:{'telegram:pilot':{projectId:'pilot',chatId:'101',actors:{'101':'owner@example.test'}}}})
async function telegram(){
 const config=tgConfig(await folder()),calls:Array<{url:string;body:any}>=[];let allowed=true,mode='ok'
 const fetchClient:typeof fetch=async(url,init)=>{calls.push({url:String(url),body:init?.body?JSON.parse(String(init.body)):undefined});if(mode==='lost')throw new Error('private transport detail');if(mode==='reject')return new Response('{}',{status:429});return Response.json({ok:true,result:{message_id:7,chat:{id:101}}})}
 const options={fetch:fetchClient,now,authorize:async()=>allowed},adapter=new TelegramCommunicationAdapter(config,options)
 return {adapter,config,options,calls,allow:(value:boolean)=>{allowed=value},mode:(value:string)=>{mode=value},code:()=>calls[0].body.reply_markup?.inline_keyboard[0][0].callback_data.split(':')[1],update:(code:string,from=101,chat=101)=>({update_id:9,callback_query:{id:'callback-9',from:{id:from,is_bot:false,username:'untrusted-display-name'},data:'approve:'+code,message:{message_id:7,chat:{id:chat}}}})}
}
const waRoute={projectId:'pilot',recipient:'15550000001',memberEmail:'owner@example.test',optedIn:true,templateName:'nesterai_project_update',templateLanguage:'en_US'}
async function whatsapp(recipient='15550000001'){
 const config={accessToken:'private-fixture-token',appSecret:'a'.repeat(32),verifyToken:'v'.repeat(32),businessAccountId:'123',phoneNumberId:'456',apiVersion:'v26.0',journalDirectory:await folder(),routes:{'whatsapp:pilot':{...waRoute,recipient}}},calls:any[]=[];let lost=false,allowed=true
 const options={now,authorize:async()=>allowed,fetch:(async(url,init)=>{calls.push({url:String(url),body:JSON.parse(String(init?.body)),headers:init?.headers});if(lost)throw new Error('private-fixture-token');return Response.json({contacts:[{input:recipient}],messages:[{id:'wamid.fixture'}]})}) as typeof fetch}
 const adapter=new WhatsAppCommunicationAdapter(config,options)
 const webhook=(messages:any[]=[],statuses:any[]=[])=>({object:'whatsapp_business_account',entry:[{id:'123',changes:[{field:'messages',value:{metadata:{phone_number_id:'456'},messages,statuses}}]}]})
 const receive=async(body:unknown)=>{const raw=Buffer.from(JSON.stringify(body));return adapter.receive('sha256='+createHmac('sha256',config.appSecret).update(raw).digest('hex'),raw)}
 return {adapter,config,options,calls,webhook,receive,lose:()=>{lost=true},allow:(value:boolean)=>{allowed=value}}
}
describe('native mobile delivery',()=>{
 it('resolves a reused private chat from current project identity on sends, retries and retained decision loads',async()=>{
  const f=await telegram();let linked=false
  const resolveRoute=async()=>{if(!linked)throw Object.assign(new Error('member link required'),{code:'project_chat_unlinked'});return f.config.routes['telegram:pilot']}
  const config={...f.config,routes:{},resolveRoute},adapter=new TelegramCommunicationAdapter(config,f.options)
  await expect(adapter.send(message())).rejects.toMatchObject({code:'project_chat_unlinked'});expect(f.calls).toHaveLength(0)
  linked=true;const receipt=await adapter.send(message());expect(f.calls).toHaveLength(1)
  const restarted=new TelegramCommunicationAdapter(config,f.options)
  expect(await restarted.send(message())).toEqual(receipt);expect(f.calls).toHaveLength(1)
  const decision=await restarted.receive(config.webhookSecret,f.update(f.code()));expect(decision?.actorId).toBe('member:owner@example.test')
  linked=false;await expect(restarted.send(message())).rejects.toMatchObject({code:'project_chat_unlinked'});await expect(restarted.receive(config.webhookSecret,f.update(f.code()))).rejects.toMatchObject({code:'project_chat_unlinked'});expect(f.calls).toHaveLength(1)
 })
 it('sends Telegram buttons with bounded metadata, persists receipts and rejects changed content without duplicate sends',async()=>{
  const f=await telegram(),m=message(),receipt=await f.adapter.send(m)
  expect(f.calls[0].url).toBe('https://api.telegram.org/bot'+f.config.botToken+'/sendMessage')
  expect(f.calls[0].body.reply_markup.inline_keyboard[0][0].callback_data.length).toBeLessThanOrEqual(64)
  expect(await new TelegramCommunicationAdapter(f.config,f.options).send(m)).toEqual(receipt);expect(f.calls).toHaveLength(1)
  await expect(f.adapter.send({...m,text:'Different private content'})).rejects.toMatchObject({code:'idempotency_conflict'});expect(f.calls).toHaveLength(1)
 })
 it('does not repeat a Telegram POST after losing its remote outcome, including after restart',async()=>{
  const f=await telegram();f.mode('lost')
  await expect(f.adapter.send(message())).rejects.toMatchObject({code:'outcome_unknown'})
  f.mode('ok');await expect(new TelegramCommunicationAdapter(f.config,f.options).send(message())).rejects.toMatchObject({code:'outcome_unknown'});expect(f.calls).toHaveLength(1)
 })
 it('retries only explicit provider rejection',async()=>{
  const f=await telegram();f.mode('reject');await expect(f.adapter.send(message())).rejects.toMatchObject({code:'mobile_send_rejected'})
  f.mode('ok');await f.adapter.send(message());expect(f.calls).toHaveLength(2)
 })
 it('authenticates Telegram callbacks, binds the issued message/chat and maps a stable user ID to the current member',async()=>{
  const f=await telegram();await f.adapter.send(message());const update=f.update(f.code())
  await expect(f.adapter.receive('wrong-secret',update)).rejects.toMatchObject({code:'untrusted_telegram_webhook'})
  const decision=await f.adapter.receive(f.config.webhookSecret,update)
  expect(decision).toMatchObject({eventId:'telegram:12345:9',actorId:'member:owner@example.test',action:'approve',message:{scopeHash:'scope-1'}})
  await expect(f.adapter.receive(f.config.webhookSecret,f.update(f.code(),102))).rejects.toMatchObject({code:'telegram_actor_unmapped'})
  await expect(f.adapter.receive(f.config.webhookSecret,f.update(f.code(),101,102))).rejects.toMatchObject({code:'telegram_actor_unmapped'})
  update.callback_query.message.message_id=8;await expect(f.adapter.receive(f.config.webhookSecret,update)).rejects.toMatchObject({code:'unissued_interaction'})
 })
 it('accepts a clarification only as an issued request reply and rechecks access for sends and decisions',async()=>{
  const f=await telegram();await f.adapter.send(message('telegram:pilot','clarification'))
  const update={update_id:10,message:{message_id:8,from:{id:101,is_bot:false},chat:{id:101},reply_to_message:{message_id:7},text:'ANSWER Use the existing fixture route.'}}
  expect(await f.adapter.receive(f.config.webhookSecret,update)).toMatchObject({action:'clarification',answer:'Use the existing fixture route.'})
  f.allow(false);await expect(f.adapter.receive(f.config.webhookSecret,update)).rejects.toMatchObject({code:'project_access_denied'})
  await expect(f.adapter.send(message('telegram:pilot','clarification'))).rejects.toMatchObject({code:'project_access_denied'})
 })
 it('blocks expired requests and changed destinations even with a valid provider callback',async()=>{
  const f=await telegram();await f.adapter.send(message());const update=f.update(f.code())
  await expect(new TelegramCommunicationAdapter(f.config,{...f.options,now:()=>Date.parse('2027-01-01')}).receive(f.config.webhookSecret,update)).rejects.toMatchObject({code:'interaction_expired'})
  const routes={'telegram:pilot':{projectId:'pilot',chatId:'101',actors:{'101':'new-member@example.test'}}}
  await expect(new TelegramCommunicationAdapter({...f.config,routes},f.options).receive(f.config.webhookSecret,update)).rejects.toMatchObject({code:'route_changed'})
 })
 it('checks the complete Telegram group audience before sending private project text',async()=>{
  const config=tgConfig(await folder());config.routes['telegram:pilot'].chatId='-1001';let count=3,sends=0
  const fetchClient:typeof fetch=async(url)=>{const path=String(url);if(path.includes('getChatMemberCount'))return Response.json({ok:true,result:count});if(path.includes('getChatMember?'))return Response.json({ok:true,result:{user:{id:101,is_bot:false},status:'administrator'}});sends++;return Response.json({ok:true,result:{message_id:7,chat:{id:-1001}}})}
  const adapter=new TelegramCommunicationAdapter(config,{fetch:fetchClient,now,authorize:async()=>true})
  await expect(adapter.send(message())).rejects.toMatchObject({code:'telegram_audience_changed'});expect(sends).toBe(0)
  count=2;await adapter.send(message());expect(sends).toBe(1)
 })
 it('sends WhatsApp templates to an opted-in recipient and preserves a receipt across restart',async()=>{
  const f=await whatsapp(),m=message('whatsapp:pilot'),receipt=await f.adapter.send(m)
  expect(f.calls[0].url).toBe('https://graph.facebook.com/v26.0/456/messages')
  expect(f.calls[0].body.template.components[0].parameters[0].text).not.toMatch(/[\r\n\t]| {5}/)
  expect(f.calls[0].body).toMatchObject({to:'15550000001',type:'template',template:{name:waRoute.templateName,language:{code:'en_US'}}})
  expect(await new WhatsAppCommunicationAdapter(f.config,f.options).send(m)).toEqual(receipt);expect(f.calls).toHaveLength(1)
 })
 it('supports business-scoped recipients and never trusts a sender’s display name or claimed email',async()=>{
  const f=await whatsapp('US.12345');await f.adapter.send(message('whatsapp:pilot'))
  expect(f.calls[0].body.recipient).toBe('US.12345');expect(f.calls[0].body.to).toBeUndefined()
  const input={id:'incoming-1',from_user_id:'US.12345',type:'text',text:{body:'APPROVE'},context:{id:'wamid.fixture'}}
  expect(await f.receive(f.webhook([input]))).toMatchObject([{actorId:'member:owner@example.test',action:'approve'}])
  await expect(f.receive(f.webhook([{...input,from_user_id:'US.999',email:'owner@example.test'}]))).rejects.toMatchObject({code:'whatsapp_actor_unmapped'})
 })
 it('binds parent business-scoped WhatsApp sender IDs to their configured recipient',async()=>{
  const f=await whatsapp('US.ENT.12345');await f.adapter.send(message('whatsapp:pilot'))
  const incoming={id:'incoming-parent',from_parent_user_id:'US.ENT.12345',type:'text',text:{body:'APPROVE'},context:{id:'wamid.fixture'}}
  expect(await f.receive(f.webhook([incoming]))).toMatchObject([{actorId:'member:owner@example.test',action:'approve'}])
 })
 it('ignores WhatsApp group messages and forwarded source text even from a mapped actor',async()=>{
  const f=await whatsapp();await f.adapter.send(message('whatsapp:pilot'))
  const incoming={id:'incoming-forwarded',from:'15550000001',type:'text',text:{body:'APPROVE'},context:{id:'wamid.fixture'}}
  expect(await f.receive(f.webhook([{...incoming,group_id:'unconfigured-group'}]))).toEqual([])
  expect(await f.receive(f.webhook([{...incoming,context:{...incoming.context,forwarded:true}}]))).toEqual([])
 })
 it('validates the raw WhatsApp signature, account, phone and challenge before processing a decision',async()=>{
  const f=await whatsapp();await f.adapter.send(message('whatsapp:pilot'))
  expect(f.adapter.verifyChallenge('subscribe',f.config.verifyToken,'123456')).toBe('123456')
  expect(()=>f.adapter.verifyChallenge('subscribe','wrong','123')).toThrow()
  await expect(f.adapter.receive('sha256='+'0'.repeat(64),Buffer.from('{}'))).rejects.toMatchObject({code:'untrusted_whatsapp_webhook'})
  const body=f.webhook();body.entry[0].id='foreign';await expect(f.receive(body)).rejects.toMatchObject({code:'whatsapp_account_mismatch'})
  body.entry[0].id='123';body.entry[0].changes[0].value.metadata.phone_number_id='foreign';await expect(f.receive(body)).rejects.toMatchObject({code:'whatsapp_account_mismatch'})
 })
 it('reconciles an uncertain WhatsApp send using its signed status, without repeating the POST',async()=>{
  const f=await whatsapp();f.lose();await expect(f.adapter.send(message('whatsapp:pilot'))).rejects.toMatchObject({code:'outcome_unknown'})
  const status={id:'wamid.reconciled',recipient_id:waRoute.recipient,status:'sent',biz_opaque_callback_data:f.calls[0].body.biz_opaque_callback_data}
  expect(await f.receive(f.webhook([], [status]))).toEqual([])
  expect(await f.adapter.send(message('whatsapp:pilot'))).toMatchObject({externalMessageId:'wamid.reconciled'});expect(f.calls).toHaveLength(1)
 })
 it('rejects invalid identity routes, missing opt-in and cross-project sends',async()=>{
  expect(()=>validateMobileRoutes('whatsapp',{'whatsapp:pilot':{...waRoute,optedIn:false}})).toThrow()
  expect(()=>validateMobileRoutes('telegram',{'telegram:pilot':{projectId:'pilot',chatId:'101',actors:{'102':'owner@example.test'}}})).toThrow()
  const f=await telegram();await expect(f.adapter.send({...message(),projectId:'foreign'})).rejects.toMatchObject({code:'channel_scope_mismatch'});expect(f.calls).toHaveLength(0)
 })
})
