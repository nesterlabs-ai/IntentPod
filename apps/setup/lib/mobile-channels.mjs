import {SetupError} from './config.mjs'
const email=value=>typeof value==='string'&&value.length<=254&&/^[^\s@:\u0000-\u001f]+@[^\s@:\u0000-\u001f]+\.[^\s@:\u0000-\u001f]+$/.test(value)
export function mobileRoutes(provider,value){
 let routes;try{routes=JSON.parse(value||'{}')}catch{throw new SetupError('invalid_mobile_routes','Delivery destinations must be a JSON object.')}
 if(!routes||typeof routes!=='object'||Array.isArray(routes)||Object.keys(routes).length>100)throw new SetupError('invalid_mobile_routes','Configure up to 100 named destinations.')
 for(const [key,route]of Object.entries(routes)){
  if(!new RegExp(`^${provider}:[A-Za-z0-9_-]{1,80}$`).test(key)||!route||typeof route!=='object'||Array.isArray(route)||!/^[A-Za-z0-9_-]{1,80}$/.test(route.projectId??''))throw new SetupError('invalid_mobile_route','Each destination needs its safe route and Pod project references.')
  const fields=provider==='telegram'?['projectId','chatId','actors']:['projectId','recipient','memberEmail','optedIn','templateName','templateLanguage']
  if(Object.keys(route).some(key=>!fields.includes(key)))throw new SetupError('invalid_mobile_route','Unsupported destination field. Store credentials in the separate private fields.')
  if(provider==='telegram'){
   const actors=route.actors
   if(typeof route.chatId!=='string'||!/^-?[1-9][0-9]{0,15}$/.test(route.chatId)||!actors||typeof actors!=='object'||Array.isArray(actors)||!Object.keys(actors).length||Object.keys(actors).length>100||Object.entries(actors).some(([id,value])=>!/^[1-9][0-9]{0,15}$/.test(id)||!email(value))||Number(route.chatId)>0&&(Object.keys(actors).length!==1||!actors[route.chatId]))throw new SetupError('invalid_mobile_route','Use numeric Telegram chat/user IDs and current member email addresses.')
  }else if(typeof route.recipient!=='string'||!(/^[1-9][0-9]{6,14}$/.test(route.recipient)||/^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9_-]{1,100}$/.test(route.recipient))||!email(route.memberEmail)||route.optedIn!==true||!/^[a-z][a-z0-9_]{0,511}$/.test(route.templateName??'')||!/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(route.templateLanguage??''))throw new SetupError('invalid_mobile_route','Use an opted-in WhatsApp number or business-scoped user ID, member email and approved template.')
 }
 return routes
}
export function telegramCallback(env){
 let url;try{url=new URL(env.COORDINATOR_PUBLIC_URL)}catch{throw new SetupError('missing_public_callback','Enter your Pod API’s public HTTPS origin for incoming messages.')}
 if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new SetupError('invalid_public_callback','Use your Pod API’s HTTPS origin, without a path or credentials.')
 return url.origin+'/webhooks/telegram'
}
function requireTelegram(env){if(!/^[0-9]+:[A-Za-z0-9_-]{20,200}$/.test(env.TELEGRAM_BOT_TOKEN??'')||!/^[A-Za-z0-9_-]{32,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET??''))throw new SetupError('missing_telegram_credentials','Save the BotFather token and a private webhook secret of 32–256 letters, digits, underscores or hyphens.')}
export function selectedTelegramProjectChat(env,chatId){
 requireTelegram(env)
 let selected;try{selected=JSON.parse(env.TELEGRAM_PRIVATE_CHATS||'[]')}catch{selected=[]}
 if(typeof chatId!=='string'||!/^[1-9][0-9]{0,15}$/.test(chatId)||!Array.isArray(selected)||!selected.includes(chatId))throw new SetupError('invalid_project_chat','Choose a private chat already connected to this Pod bot.',409)
 return {botId:env.TELEGRAM_BOT_TOKEN.split(':')[0],chatId}
}
export async function probeMobile(provider,env,fetchJson,options){
 const routes=mobileRoutes(provider,env[provider.toUpperCase()+'_NATIVE_ROUTES'])
 if(provider==='telegram'){
  requireTelegram(env);const base='https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN
  const me=await fetchJson(base+'/getMe',{},options),webhook=await fetchJson(base+'/getWebhookInfo',{},options)
  if(me.ok!==true||me.result?.is_bot!==true||String(me.result?.id)!==env.TELEGRAM_BOT_TOKEN.split(':')[0]||webhook.ok!==true)throw new SetupError('telegram_rejected','Telegram could not verify this bot.',502)
  const registered=webhook.result?.url===telegramCallback(env),ready=registered
  return {kind:provider,status:ready?'connected':'incomplete',message:ready?'Telegram bot and callback are connected. Keep using your existing chat. Project updates become available after your member identity is linked.':'Bot verified. Apply Services and register its Pod callback. Project recipients can be added later.',details:{botId:String(me.result.id),botName:typeof me.result.first_name==='string'?me.result.first_name.slice(0,100):undefined,botUsername:me.result.username,callbackRegistered:registered,destinations:Object.keys(routes).length,projectDeliveryConfigured:Object.keys(routes).length>0,deliveryVerified:false}}
 }
 if(!env.WHATSAPP_ACCESS_TOKEN||!env.WHATSAPP_APP_SECRET||!env.WHATSAPP_VERIFY_TOKEN||!/^\d{1,30}$/.test(env.WHATSAPP_BUSINESS_ACCOUNT_ID??'')||!/^\d{1,30}$/.test(env.WHATSAPP_PHONE_NUMBER_ID??''))throw new SetupError('missing_whatsapp_credentials','Save the WhatsApp Business account, phone number and private app/webhook credentials.')
 const version=env.WHATSAPP_API_VERSION||'v26.0';if(!/^v\d{2}\.0$/.test(version))throw new SetupError('invalid_whatsapp_version','Enter a supported Graph version such as v26.0.')
 const base='https://graph.facebook.com/'+version,headers={authorization:'Bearer '+env.WHATSAPP_ACCESS_TOKEN}
 const phones=await fetchJson(`${base}/${env.WHATSAPP_BUSINESS_ACCOUNT_ID}/phone_numbers?fields=id&limit=100`,{headers},options)
 if(!phones.data?.some(row=>row.id===env.WHATSAPP_PHONE_NUMBER_ID))throw new SetupError('whatsapp_phone_unverified','This phone number was not verified in the selected Business account.',502)
 let ready=Object.keys(routes).length>0;const checked=new Map()
 for(const route of Object.values(routes)){
  const key=route.templateName+':'+route.templateLanguage
  if(!checked.has(key)){
   const templates=await fetchJson(`${base}/${env.WHATSAPP_BUSINESS_ACCOUNT_ID}/message_templates?name=${encodeURIComponent(route.templateName)}&fields=name,status,language,components&limit=100`,{headers},options)
   checked.set(key,templates.data?.some(row=>row.name===route.templateName&&row.language===route.templateLanguage&&row.status==='APPROVED'&&row.components?.length===1&&row.components[0].type==='BODY'&&(row.components[0].text?.match(/\{\{[^}]+\}\}/g)??[]).join('')==='{{1}}')===true)
  }
  ready=ready&&checked.get(key)
 }
 return {kind:provider,status:ready?'connected':'incomplete',message:ready?'Business phone and approved templates verified. Configure the signed callback, apply Services, then test a real delivery and reply.':'Business phone verified. Add a destination and an approved body-only template with one {{1}} text parameter.',details:{destinations:Object.keys(routes).length,templatesVerified:[...checked.values()].every(Boolean),deliveryVerified:false,callbackVerified:false}}
}
export async function registerTelegramCallback(env,fetchJson,options={}){
 requireTelegram(env);const url=telegramCallback(env),base='https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN
 const old=await fetchJson(base+'/getWebhookInfo',{},options)
 if(old.ok!==true)throw new SetupError('telegram_rejected','Telegram did not return the bot’s current callback.',502)
 if(old.result?.url&&old.result.url!==url)throw new SetupError('telegram_callback_in_use','This bot already sends updates to another service. Use a dedicated Pod bot before registering its callback.',409)
 const result=await fetchJson(base+'/setWebhook',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url,secret_token:env.TELEGRAM_WEBHOOK_SECRET,allowed_updates:['message','callback_query'],drop_pending_updates:false})},options)
 if(result.ok!==true)throw new SetupError('telegram_rejected','Telegram did not accept the callback registration.',502)
 return {registered:true,deliveryVerified:false}
}
export async function connectTelegramPrivateChat(env,body,fetchJson,options={}){
 if(!body||Object.keys(body).some(key=>!['chatId','userId'].includes(key))||typeof body.chatId!=='string'||body.userId!==body.chatId||!/^[1-9][0-9]{0,15}$/.test(body.chatId))throw new SetupError('invalid_private_chat','Choose your own private Telegram chat from discovery.')
 if(!/^[0-9]+:[A-Za-z0-9_-]{20,200}$/.test(env.TELEGRAM_BOT_TOKEN??''))throw new SetupError('missing_telegram_credentials','Save the BotFather token first.')
 const result=await fetchJson('https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN+'/getChat?'+new URLSearchParams({chat_id:body.chatId}),{},options)
 if(result.ok!==true||result.result?.type!=='private'||String(result.result.id)!==body.chatId)throw new SetupError('private_chat_unverified','Telegram could not verify this private chat. Send /start to the bot and find your chat again.',409)
 return body.chatId
}
export async function discoverTelegramChats(env,fetchJson,options={}){
 requireTelegram(env);const base='https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN
 const webhook=await fetchJson(base+'/getWebhookInfo',{},options)
 if(webhook.ok!==true)throw new SetupError('telegram_rejected','Telegram did not verify this bot.',502)
 if(webhook.result?.url){if(webhook.result.url!==telegramCallback(env)||!options.readLocalTelegramChats)throw new SetupError('telegram_polling_unavailable','Send /start to this Pod bot and retry chat discovery after applying Services.',409);return {chats:await options.readLocalTelegramChats(),messageTextReturned:false,updatesConfirmed:false}}
 // No offset is supplied: discovery neither confirms nor discards pending updates.
 const updates=await fetchJson(base+'/getUpdates?limit=100&timeout=0',{},options)
 if(updates.ok!==true||!Array.isArray(updates.result)||updates.result.length>100)throw new SetupError('telegram_rejected','Telegram did not return a bounded set of chat metadata.',502)
 const chats=[]
 for(const update of updates.result){const message=update.message,chat=message?.chat,user=message?.from;if(message.sender_chat||!chat||!user||!Number.isSafeInteger(chat.id)||!Number.isSafeInteger(user.id)||user.is_bot!==false)continue;const id=String(chat.id),userId=String(user.id);if(!chats.some(row=>row.chatId===id&&row.userId===userId))chats.push({chatId:id,userId,title:String(chat.title??chat.first_name??'Private chat').slice(0,100)})}
 return{chats,messageTextReturned:false,updatesConfirmed:false}
}
export function validateConfiguredMobile(env){
 for(const provider of ['telegram','whatsapp']){
  const routes=mobileRoutes(provider,env[provider.toUpperCase()+'_NATIVE_ROUTES']);if(!Object.keys(routes).length&&!(provider==='telegram'&&JSON.parse(env.TELEGRAM_PRIVATE_CHATS||'[]').length))continue
  if(provider==='telegram'){requireTelegram(env);telegramCallback(env);continue}
  if(!env.WHATSAPP_ACCESS_TOKEN||String(env.WHATSAPP_APP_SECRET??'').length<32||String(env.WHATSAPP_VERIFY_TOKEN??'').length<32||!/^\d{1,30}$/.test(env.WHATSAPP_BUSINESS_ACCOUNT_ID??'')||!/^\d{1,30}$/.test(env.WHATSAPP_PHONE_NUMBER_ID??'')||!/^v\d{2}\.0$/.test(env.WHATSAPP_API_VERSION||'v26.0'))throw new SetupError('messaging_configuration_missing','Complete the WhatsApp Business credentials and callback secrets in Integrations before applying Services.',409)
  telegramCallback(env) // Both native callbacks use the same explicit public API origin.
 }
}
