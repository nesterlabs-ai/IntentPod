import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {startSetupServer} from '../server.mjs'
import {probeIntegration,fetchJson} from '../lib/integrations.mjs'
import {registerTelegramCallback,discoverTelegramChats,validateConfiguredMobile,selectedTelegramProjectChat} from '../lib/mobile-channels.mjs'
import {validateValue,checkFingerprint} from '../lib/config.mjs'
import {createSetupState,renderSetupHtml,applyDraftChange} from '../public/app.js'
import {renderProjectTelegramGuide,mobileRoutePayload,renderProjectCommunication,projectCommunicationChange,projectUpdateChoice,telegramBot} from '../public/mobile-channels.js'
import {registerProject} from '../public/mcp.js'
const token='12345:'+'t'.repeat(32),secret='s'.repeat(32),waRoute={projectId:'pilot',recipient:'15550000001',memberEmail:'owner@example.test',optedIn:true,templateName:'pod_update',templateLanguage:'en_US'}
const env={TELEGRAM_BOT_TOKEN:token,TELEGRAM_WEBHOOK_SECRET:secret,TELEGRAM_NATIVE_ROUTES:JSON.stringify({'telegram:pilot':{projectId:'pilot',chatId:'101',actors:{'101':'owner@example.test'}}}),COORDINATOR_PUBLIC_URL:'https://pod.example.test'}
function provider(){const calls=[],state={webhook:'https://pod.example.test/webhooks/telegram',approved:true};const fetchClient=async(url,options={})=>{url=String(url);calls.push({url,method:options.method??'GET',body:options.body});if(url.endsWith('/getMe'))return Response.json({ok:true,result:{id:12345,is_bot:true,username:'fixture_bot'}});if(url.endsWith('/getWebhookInfo'))return Response.json({ok:true,result:{url:state.webhook}});if(url.endsWith('/setWebhook'))return Response.json({ok:true,result:true});if(url.includes('/getUpdates?'))return Response.json({ok:true,result:[{message:{chat:{id:101,first_name:'Fixture'},from:{id:101,is_bot:false},text:'Private fixture text must not be returned'}}]});if(url.includes('/phone_numbers?'))return Response.json({data:[{id:'456'}]});if(url.includes('/message_templates?'))return Response.json({data:[{name:'pod_update',language:'en_US',status:state.approved?'APPROVED':'PENDING',components:[{type:'BODY',text:'Pod update: {{1}}'}]}]});throw new Error('Unexpected provider call')};return{calls,state,options:{fetchClient}}}
test('Telegram checks are read-only, callback registration preserves pending updates, and discovery returns IDs without message text',async()=>{
 const f=provider(),result=await probeIntegration('telegram',env,f.options)
 assert.equal(result.status,'connected');assert.equal(result.details.deliveryVerified,false);assert.equal(f.calls.every(row=>row.method==='GET'),true)
 await registerTelegramCallback(env,fetchJson,f.options)
 const body=JSON.parse(f.calls.find(row=>row.url.endsWith('setWebhook')).body);assert.equal(body.secret_token,secret);assert.equal(body.drop_pending_updates,false)
 f.state.webhook='https://other.example.test/webhook';await assert.rejects(registerTelegramCallback(env,fetchJson,f.options),{code:'telegram_callback_in_use'})
 f.state.webhook='';const chats=await discoverTelegramChats(env,fetchJson,f.options);assert.equal(chats.chats[0].userId,'101');assert.equal(JSON.stringify(chats).includes('Private fixture text'),false);assert.equal(f.calls.some(row=>row.url.includes('offset=')),false)
})
test('WhatsApp checks verify the Business phone and exact approved template without sending a message',async()=>{
 const f=provider(),config={WHATSAPP_ACCESS_TOKEN:'fixture-private-access',WHATSAPP_APP_SECRET:'a'.repeat(32),WHATSAPP_VERIFY_TOKEN:'v'.repeat(32),WHATSAPP_BUSINESS_ACCOUNT_ID:'123',WHATSAPP_PHONE_NUMBER_ID:'456',WHATSAPP_NATIVE_ROUTES:JSON.stringify({'whatsapp:pilot':waRoute})}
 const result=await probeIntegration('whatsapp',config,f.options);assert.equal(result.status,'connected');assert.equal(result.details.callbackVerified,false)
 f.state.approved=false;assert.equal((await probeIntegration('whatsapp',config,f.options)).status,'incomplete')
 assert.equal(f.calls.every(row=>row.method==='GET'&&!row.url.endsWith('/messages')),true)
})
test('secret and route validation reject malformed identities and destination changes invalidate saved connection checks',()=>{
 const route=mobileRoutePayload('telegram',{id:'Engineering',chatId:'101',actors:'101 = OWNER@example.test'});assert.deepEqual(route,{id:'telegram:engineering',route:{projectId:'engineering',chatId:'101',actors:{'101':'owner@example.test'}}})
 assert.throws(()=>mobileRoutePayload('telegram',{id:'team',chatId:'101',actors:'102 = owner@example.test'}))
 assert.throws(()=>validateValue('TELEGRAM_NATIVE_ROUTES',JSON.stringify({'telegram:pilot':{projectId:'pilot',chatId:'bad101',actors:{'101':'owner@example.test'}}})))
 assert.throws(()=>validateValue('WHATSAPP_NATIVE_ROUTES',JSON.stringify({'whatsapp:pilot':{...waRoute,optedIn:false}})))
 assert.doesNotThrow(()=>validateConfiguredMobile({}));assert.throws(()=>validateConfiguredMobile({...env,TELEGRAM_BOT_TOKEN:''}),{code:'missing_telegram_credentials'});assert.throws(()=>validateConfiguredMobile({WHATSAPP_NATIVE_ROUTES:JSON.stringify({'whatsapp:pilot':waRoute})}),{code:'messaging_configuration_missing'})
 assert.notEqual(checkFingerprint(env,'telegram'),checkFingerprint({...env,TELEGRAM_WEBHOOK_SECRET:'changed'},'telegram'))
 const model=applyDraftChange(createSetupState(),'COORDINATOR_PUBLIC_URL','https://new.example.test');assert.equal(model.dirtyKinds.includes('telegram')&&model.dirtyKinds.includes('whatsapp'),true)
})
test('setup exposes both providers and project registration preserves the chosen destination and current email identities',async()=>{
 const model={...createSetupState(),step:3,fields:{NESTERAI_CAPABILITIES:'knowledge,development',TELEGRAM_NATIVE_ROUTES:env.TELEGRAM_NATIVE_ROUTES},mcpConnections:[{id:'board',name:'Board'}],discoveries:{board:{projects:[{id:'PAY',name:'Payments',workspaceId:'org'}]}},connectionTests:{board:{ready:true}},projectDraft:{id:'pilot',communicationProvider:'telegram',channelId:'telegram:pilot',connectionId:'board',boardProjectId:'PAY',workspaceId:'org',repository:'https://example.test/repo.git',approverIds:['owner@example.test'],reviewerIds:['reviewer@example.test'],releaseApproverIds:[]}}
 for(const integration of ['telegram','whatsapp']){model.ui={...model.ui,page:'integrations',integration};const html=renderSetupHtml(model);assert.match(html,integration==='telegram'?/BotFather token/:/Business access token/);assert.doesNotMatch(html,new RegExp(token))}
 assert.match(renderProjectCommunication(model),/Telegram/);assert.match(renderProjectCommunication(model),/WhatsApp Business/)
 let recorded;await registerProject(model,{operation:async(_path,body)=>{recorded=body},request:async()=>({projects:[{id:'pilot'}]})})
 assert.equal(recorded.communicationProvider,'telegram');assert.equal(recorded.channelId,'telegram:pilot');assert.deepEqual(recorded.approverIds,['member:owner@example.test'])
 assert.deepEqual(projectCommunicationChange(model,{id:'pilot',communication:{provider:'portal',channelId:'portal:pilot'}},'telegram|telegram:pilot'),{provider:'telegram',channelId:'telegram:pilot'})
 assert.throws(()=>projectCommunicationChange(model,{id:'other',communication:{provider:'portal',channelId:'portal:other'}},'telegram|telegram:pilot'))
})
test('setup HTTP protects private messaging settings and callback registration with its session and CSRF boundary',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-mobile-setup-http-')),f=provider(),server=await startSetupServer({sourceRoot:resolve(import.meta.dirname,'../../..'),configDirectory:directory,port:0,integrationOptions:f.options})
 t.after(async()=>{await server.close();await rm(directory,{recursive:true,force:true})})
 const launch=new URL(server.url),origin=launch.origin
 assert.equal((await fetch(origin+'/api/setup/communications/telegram/chats')).status,401)
 const response=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+new URLSearchParams(launch.hash.slice(1)).get('token')}}),cookie=response.headers.get('set-cookie').split(';')[0],session=await response.json()
 const request=async(path,body,csrf=true)=>fetch(origin+'/api/setup'+path,{method:body?'POST':'GET',headers:{cookie,...(body?{origin,'content-type':'application/json',...(csrf?{'x-csrf-token':session.csrfToken}:{})}:{})},...(body?{body:JSON.stringify(body)}:{})})
 const config={fields:{TELEGRAM_NATIVE_ROUTES:env.TELEGRAM_NATIVE_ROUTES,COORDINATOR_PUBLIC_URL:env.COORDINATOR_PUBLIC_URL},secrets:{TELEGRAM_BOT_TOKEN:token,TELEGRAM_WEBHOOK_SECRET:secret}}
 assert.equal((await request('/config',config)).status,200)
 assert.equal((await request('/communications/telegram/webhook',{},false)).status,403);assert.equal(f.calls.length,0)
 const registered=await request('/communications/telegram/webhook',{});assert.equal(registered.status,200);assert.equal((await registered.json()).registered,true)
 const state=await(await request('/state')).json();assert.equal(JSON.stringify(state).includes(token),false);assert.equal(JSON.stringify(state).includes(secret),false);assert.equal(state.config.secrets.TELEGRAM_BOT_TOKEN,true)
 const file=await readFile(join(directory,'.env'),'utf8');assert.equal(file.includes(token),true)
})

test('bot connection and an operator-selected private chat do not require a project or email',async()=>{
 const f=provider();const result=await probeIntegration('telegram',{...env,TELEGRAM_NATIVE_ROUTES:''},f.options)
 assert.equal(result.status,'connected');assert.equal(result.details.projectDeliveryConfigured,false);assert.equal(result.details.deliveryVerified,false)
 const {connectTelegramPrivateChat}=await import('../lib/mobile-channels.mjs');const calls=[]
 const verified=await connectTelegramPrivateChat(env,{chatId:'101',userId:'101'},async url=>{calls.push(url);return{ok:true,result:{id:101,type:'private'}}})
 assert.equal(verified,'101');assert.match(calls[0],/\/getChat\?chat_id=101$/)
 await assert.rejects(connectTelegramPrivateChat(env,{chatId:'101',userId:'102'},async()=>{throw new Error('must not call provider')}),{code:'invalid_private_chat'})
 await assert.rejects(connectTelegramPrivateChat(env,{chatId:'101',userId:'101'},async()=>({ok:true,result:{id:101,type:'group'}})),{code:'private_chat_unverified'})
 assert.doesNotThrow(()=>validateValue('TELEGRAM_PRIVATE_CHATS','["101"]'));assert.throws(()=>validateValue('TELEGRAM_PRIVATE_CHATS','["-101"]'))
 const model={...createSetupState(),step:3,fields:{COORDINATOR_PUBLIC_URL:'https://pod.example.test',TELEGRAM_PRIVATE_CHATS:'["101"]'},ui:{...createSetupState().ui,page:'integrations',integration:'telegram',telegramChats:{chats:[{chatId:'101',userId:'101',title:'Private chat'}]}}}
 const html=renderSetupHtml(model);assert.match(html,/Start chatting with NesterAI/);assert.match(html,/No email or project is needed/);assert.match(html,/data-telegram-connect-chat="101"/)
})

test('new projects reuse the verified bot and connected private chat without a separate destination or email mapping',async()=>{
 const model=createSetupState();model.fields.TELEGRAM_PRIVATE_CHATS='["101"]';model.secretFlags.TELEGRAM_BOT_TOKEN=true;model.checks.telegram={status:'connected',details:{botId:'12345',botName:'Fixture Bot',botUsername:'fixture_bot'}};model.ui.telegramOptions={botId:'12345',chats:[{chatId:'101',linked:false}]}
 model.projectDraft={...model.projectDraft,name:'New studio',repository:'https://git.example.test/studio.git',approverIds:['owner@example.test'],reviewerIds:['reviewer@example.test']}
 assert.equal(projectUpdateChoice(model).provider,'telegram')
 const html=renderProjectCommunication(model);assert.match(html,/Fixture Bot \(@fixture_bot\)/);assert.match(html,/already connected/);assert.match(html,/Change · optional/);assert.match(html,/\/link/);assert.doesNotMatch(html,/Communication channel|Saved destination|Telegram chat ID|Your project email/)
 let saved;await registerProject(model,{operation:async(_path,input)=>{saved=input},request:async()=>({projects:[{id:'new-studio'}]})})
 assert.equal(saved.telegramChatId,'101');assert.equal(saved.channelId,'telegram:new-studio');assert.equal(saved.communicationProvider,'telegram');assert.equal(saved.id,'new-studio')
 assert.deepEqual(projectCommunicationChange(model,{id:'new-studio',communication:{provider:'portal',channelId:'portal:new-studio'}},'telegram-private|101'),{provider:'telegram',channelId:'telegram:new-studio',telegramChat:{botId:'12345',chatId:'101'}})
 model.projectDraft.communicationExplicit=true;model.projectDraft.communicationProvider='portal';assert.equal(projectUpdateChoice(model).provider,'portal')
 model.projectDraft.communicationExplicit=false;model.fields.TELEGRAM_PRIVATE_CHATS='["101","202"]';assert.equal(projectUpdateChoice(model).provider,'portal')
 model.fields.TELEGRAM_PRIVATE_CHATS='["101"]';model.dirtyKinds=['telegram'];assert.equal(projectUpdateChoice(model).provider,'portal')
 model.checks.telegram.details.botName='<script>fixture</script>';assert.doesNotMatch(renderProjectCommunication(model),/<script>/);assert.equal(telegramBot(model).connected,false)
})

test('connected chat suggestions are operator-only, account-bound and never establish membership themselves',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-project-chat-options-')),calls=[]
 const server=await startSetupServer({sourceRoot:resolve(import.meta.dirname,'../../..'),configDirectory:directory,port:0,coordinatorFetchClient:async(url)=>{calls.push(String(url));return Response.json({botId:'12345',chats:[{chatId:'101',linked:true,title:'Fixture member'},{chatId:'202',linked:true,title:'Another private chat'}]})}})
 t.after(async()=>{await server.close();await rm(directory,{recursive:true,force:true})})
 await server.store.saveEnvPatch({...env,TELEGRAM_PRIVATE_CHATS:'["101"]'})
 const origin=new URL(server.url).origin,path='/api/setup/communications/telegram/options'
 assert.equal((await fetch(origin+path)).status,401);assert.equal(calls.length,0)
 const login=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+new URL(server.url).hash.slice(7)}}),cookie=login.headers.get('set-cookie').split(';')[0]
 const result=await(await fetch(origin+path,{headers:{cookie}})).json()
 assert.deepEqual(result,{available:true,botId:'12345',chats:[{chatId:'101',linked:true,title:'Fixture member'}]})
 assert.equal(JSON.stringify(result).includes(token),false)
 await server.store.saveEnvPatch({TELEGRAM_BOT_TOKEN:'99999:'+'x'.repeat(32)})
 const rotated=await(await fetch(origin+path,{headers:{cookie}})).json();assert.equal(rotated.available,false);assert.equal(rotated.chats[0].linked,false)
 assert.deepEqual(selectedTelegramProjectChat({...env,TELEGRAM_PRIVATE_CHATS:'["101"]'},'101'),{botId:'12345',chatId:'101'})
 assert.throws(()=>selectedTelegramProjectChat({...env,TELEGRAM_PRIVATE_CHATS:'["101"]'},'202'),{code:'invalid_project_chat'})
})

test('saved private Telegram destinations show the next project-specific step',()=>{
 const model=createSetupState()
 const project={id:'pilot',name:'Pilot',board:{provider:'pod'},memberIds:[],communication:{provider:'telegram',telegramChat:{botId:'12345',chatId:'101'}}}
 const status=()=>renderProjectTelegramGuide(model,project)
 assert.match(status(),/data-project-team="pilot"/)
 assert.doesNotMatch(status(),/send <code>\/link/i)
 project.memberIds=['member:owner@example.test']
 assert.match(status(),/could not verify/)
 const chat={chatId:'101',linked:false}
 model.ui.telegramOptions={botId:'12345',available:true,chats:[chat]}
 assert.match(status(),/Open Members/)
 assert.match(status(),/confirm the code/)
 chat.linked=true
 assert.match(status(),/already linked|linked to a member account/)
 assert.doesNotMatch(status(),/<code>\/link<\/code>/)
 model.ui.telegramOptions.botId='54321'
 assert.match(status(),/different Telegram bot/)
 assert.equal(renderProjectTelegramGuide(model,{communication:{provider:'portal'}}),'')
})
