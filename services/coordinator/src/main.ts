import {TelegramProjectConversation} from './telegram-projects.js'
import {createConversationModel} from './conversation-model.js'
import {TelegramPrivateChat,privateChatResponder,assistantDisplayName} from './telegram-chat.js'
import {PortalProjectChat,isPortalChatId} from './portal-chat.js'
import { KnowledgeSpaces } from './spaces.js'
import {anthropicModelFetch} from './anthropic-model.js'
import type {AutomationConnection} from './automation.js'
import {GroundedMemoryCompiler} from './memory-compiler.js'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { PostgresWorkflowStore } from '@nester/workflow-store'
import { canonicalJson, type ProjectBinding } from '@nester/delivery'
import { DeliveryCoordinator } from './engine.js'
import { OpenAICompatibleScopePlanner } from './planner.js'
import { createCoordinatorService } from './service.js'
import { HttpProjectContextProvider } from './context.js'
import { ConnectionRegistry } from './connections.js'
import { ConnectionRuntime } from './connection-runtime.js'
import {type SourceConnection} from './sources.js'
import {SourceRegistry} from './source-registry.js'
import {SourceImports} from './source-imports.js'
import {join} from 'node:path'

function required(env: NodeJS.ProcessEnv, key: string): string { const value = env[key]?.trim(); if (!value) throw new Error(`${key} is required`); return value }
export async function startCoordinator(env: NodeJS.ProcessEnv = process.env): Promise<{ close(): Promise<void>; port: number }> {
  const capabilities = env.NESTERAI_CAPABILITIES?.split(',').filter(Boolean)
  if(capabilities && (!capabilities.length || capabilities.some(value=>!['meetings','knowledge','development'].includes(value))))throw new Error('invalid capabilities')
  const development = !capabilities || capabilities.includes('development')
  const token = required(env, 'COORDINATOR_INTERNAL_TOKEN')
  if (token.length < 24) throw new Error('COORDINATOR_INTERNAL_TOKEN must contain at least 24 characters')
  const databaseUrl = env.COORDINATOR_DATABASE_URL ?? required(env, 'DATABASE_URL')
  const host = env.COORDINATOR_HOST ?? '127.0.0.1'
  if (!['127.0.0.1', '::1', 'localhost', '0.0.0.0', '::'].includes(host)) throw new Error('COORDINATOR_HOST must be loopback or a container bind')
  const port = Number(env.COORDINATOR_PORT ?? 3500)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('COORDINATOR_PORT is invalid')
  const intervalMs = Number(env.COORDINATOR_POLL_INTERVAL_MS ?? 5000)
  if (!Number.isFinite(intervalMs) || intervalMs < 100 || intervalMs > 3_600_000) throw new Error('COORDINATOR_POLL_INTERVAL_MS must be between 100 and 3600000')
  const modelFetch=env.COORDINATOR_LLM_PROVIDER==='anthropic'&&env.COORDINATOR_AUTH_MODE!=='chatgpt_subscription'?anthropicModelFetch():fetch
  const planner = development && env.COORDINATOR_LLM_BASE_URL ? new OpenAICompatibleScopePlanner({ baseUrl: env.COORDINATOR_LLM_BASE_URL, apiKey: required(env, 'COORDINATOR_LLM_API_KEY'), model: required(env, 'COORDINATOR_LLM_MODEL'), timeoutMs: Number(env.COORDINATOR_LLM_TIMEOUT_MS ?? 60_000),managedGateway:env.COORDINATOR_AUTH_MODE==='chatgpt_subscription' },modelFetch) : undefined
  const memoryCompiler=env.COORDINATOR_LLM_BASE_URL?new GroundedMemoryCompiler({baseUrl:env.COORDINATOR_LLM_BASE_URL,apiKey:required(env,'COORDINATOR_LLM_API_KEY'),model:required(env,'COORDINATOR_LLM_MODEL'),managedGateway:env.COORDINATOR_AUTH_MODE==='chatgpt_subscription'},modelFetch):undefined
  const contextProvider = env.KNOWLEDGE_AUTHORITY_URL && env.KNOWLEDGE_AUTHORITY_SECRET ? new HttpProjectContextProvider({ baseUrl: env.KNOWLEDGE_AUTHORITY_URL, secret: env.KNOWLEDGE_AUTHORITY_SECRET }) : undefined
  let projects: ProjectBinding[] = []
  if (env.COORDINATOR_PROJECTS_FILE) {
    const parsed = JSON.parse(await readFile(env.COORDINATOR_PROJECTS_FILE, 'utf8')) as { projects?: ProjectBinding[] } | ProjectBinding[]
    const configured = Array.isArray(parsed) ? parsed : parsed.projects
    if (!Array.isArray(configured)) throw new Error('COORDINATOR_PROJECTS_FILE must contain an array or a projects array')
    projects = configured
  }
  const store = new PostgresWorkflowStore(databaseUrl, env.COORDINATOR_NAMESPACE ?? 'default')
  let telegramChat:TelegramPrivateChat|undefined;let telegramProjects:TelegramProjectConversation|undefined;let chatStore:PostgresWorkflowStore|undefined;let portalStore:PostgresWorkflowStore|undefined;let portalChat:PortalProjectChat|undefined;let portalProjects:TelegramProjectConversation|undefined
  const privateChats=JSON.parse(env.TELEGRAM_PRIVATE_CHATS||'[]') as unknown
  if(!Array.isArray(privateChats)||privateChats.length>100||privateChats.some(id=>typeof id!=='string'||!/^[1-9][0-9]{0,15}$/.test(id)))throw new Error('Invalid Telegram private chats')
  const sourceConnections=env.COORDINATOR_SOURCES_FILE?JSON.parse(await readFile(env.COORDINATOR_SOURCES_FILE,'utf8')) as SourceConnection[]:[]
  if(!Array.isArray(sourceConnections)||new Set(sourceConnections.map(item=>item.id)).size!==sourceConnections.length)throw new Error('source connections need unique identities')
  const automations=development&&env.COORDINATOR_AUTOMATIONS_FILE?JSON.parse(await readFile(env.COORDINATOR_AUTOMATIONS_FILE,'utf8')) as AutomationConnection[]:[]
  const sourceRegistry=new SourceRegistry(env.COORDINATOR_SOURCES_DIRECTORY??join(env.COORDINATOR_CONNECTIONS_DIRECTORY??'.data/connections','source-imports'),sourceConnections)
  const spaces = new KnowledgeSpaces(store,memoryCompiler)
  let sourceImports:SourceImports
  // Runtime wiring is isolated so integrations can evolve without changing workflow ownership.
  const wiringPath = './runtime-wiring.js'
  let coordinator: DeliveryCoordinator
  let connections: ConnectionRuntime
  let board: import('@nester/delivery').BoardAdapter
  let native:import('./runtime-wiring.js').NativeChannels={}
  try {
    await store.migrate()
    await sourceRegistry.initialize()
    const { createRuntimeAdapters, createActorEmailResolver } = await import(wiringPath) as typeof import('./runtime-wiring.js')
    const listProjects=async()=>Object.values((await store.read()).projects)
    const registry=new ConnectionRegistry(env.COORDINATOR_CONNECTIONS_DIRECTORY??'.data/connections',listProjects)
    await registry.initialize()
    const adapterEnv:NodeJS.ProcessEnv=development?env:{MEMBER_PORTAL_INTERNAL_URL:env.MEMBER_PORTAL_INTERNAL_URL,MEMBER_PORTAL_INTERNAL_TOKEN:env.MEMBER_PORTAL_INTERNAL_TOKEN,COORDINATOR_MEMBER_ACTORS_ENABLED:env.COORDINATOR_MEMBER_ACTORS_ENABLED,TELEGRAM_BOT_TOKEN:env.TELEGRAM_BOT_TOKEN,TELEGRAM_WEBHOOK_SECRET:env.TELEGRAM_WEBHOOK_SECRET,TELEGRAM_NATIVE_ROUTES:'{}'}
    connections=new ConnectionRuntime(registry,listProjects,createActorEmailResolver(adapterEnv))
    const adapters = await createRuntimeAdapters(adapterEnv,development?connections:undefined,{project:async id=>(await store.read()).projects[id],telegramRecipient:async(projectId,chatId)=>telegramProjects?.deliveryRecipient(projectId,chatId)})
    board=adapters.board
    native=adapters.native
    sourceImports=new SourceImports({store,registry:sourceRegistry,board,knowledge:async id=>await spaces.has(id)?spaces.knowledge:coordinator.lifecycle.knowledge})
    coordinator = new DeliveryCoordinator({ store, ...adapters, planner, automations,memoryCompiler,contextProvider,sourceImports,...(native.email?{nativeEmail:(id:string)=>native.email!.receiveMessage(id)}:{}) })
    for (const project of development ? projects : []) {
      const current=(await store.read()).projects[project.id]
      if(current){if(canonicalJson(current.board)!==canonicalJson(project.board)||canonicalJson(current.repository)!==canonicalJson(project.repository))throw new Error('configured project identity differs from its durable registry');continue}
      await connections.register(project,()=>coordinator.registerProject(project))
    }
    const assistantName=async()=>{if(env.NESTERAI_ASSISTANT_CONFIG_FILE){try{return assistantDisplayName(JSON.parse(await readFile(env.NESTERAI_ASSISTANT_CONFIG_FILE,'utf8')).name)}catch{}}return assistantDisplayName(env.NESTERAI_ASSISTANT_NAME)}
    const verifyMember=async(memberId:string)=>{if(!env.MEMBER_PORTAL_INTERNAL_URL||!env.MEMBER_PORTAL_INTERNAL_TOKEN)return undefined;try{const response=await fetch(env.MEMBER_PORTAL_INTERNAL_URL.replace(/\/$/,'')+'/api/operator/telegram-identity',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{authorization:'Bearer '+env.MEMBER_PORTAL_INTERNAL_TOKEN,'content-type':'application/json'},body:JSON.stringify({memberId})});if(!response.ok){await response.body?.cancel();return undefined}const body=await response.json() as {member?:{id:string;email:string;projectIds:string[]}};return body.member}catch{return undefined}}
    const config=env.COORDINATOR_LLM_BASE_URL?{baseUrl:env.COORDINATOR_LLM_BASE_URL,apiKey:required(env,'COORDINATOR_LLM_API_KEY'),model:required(env,'COORDINATOR_LLM_MODEL'),managedGateway:env.COORDINATOR_AUTH_MODE==='chatgpt_subscription',assistantName}:undefined
    if(development&&env.MEMBER_PORTAL_INTERNAL_URL&&env.MEMBER_PORTAL_INTERNAL_TOKEN){
      portalStore=new PostgresWorkflowStore(databaseUrl,(env.COORDINATOR_NAMESPACE??'default')+':portal-project-chat');await portalStore.migrate()
      // The portal has no chat list; it owns the chat identities it derives from signed-in members.
      portalProjects=new TelegramProjectConversation({store:portalStore,coordinator,board,account:'portal',model:config?createConversationModel(config,modelFetch):undefined,allowedChats:()=>[],selectChat:isPortalChatId,verifyMember,memberPortalUrl:env.MEMBER_PORTAL_PUBLIC_URL||'http://127.0.0.1:'+(env.MEMBER_PORTAL_BROWSER_PORT||'3510'),assistantName,development:()=>development})
      portalChat=new PortalProjectChat(portalStore,portalProjects)
    }
    if(env.TELEGRAM_BOT_TOKEN&&env.TELEGRAM_WEBHOOK_SECRET){
      chatStore=new PostgresWorkflowStore(databaseUrl,(env.COORDINATOR_NAMESPACE??'default')+':telegram-private-chat');await chatStore.migrate()
      const policy=async()=>{if(!env.TELEGRAM_PRIVATE_CHATS_FILE)return undefined;try{const value=JSON.parse(await readFile(env.TELEGRAM_PRIVATE_CHATS_FILE,'utf8'));return value.botId===env.TELEGRAM_BOT_TOKEN?.split(':')[0]?value:null}catch{return null}}
      const allowedChats=async()=>{const value=await policy();return value===undefined?privateChats:Array.isArray(value?.allowedChats)?value.allowedChats.filter((id:unknown)=>typeof id==='string'&&/^[1-9][0-9]{0,15}$/.test(id)):[]}
      const configuredIdentities=async()=>{const value=await policy();if(value!==undefined)return Array.isArray(value?.projectIdentities)?value.projectIdentities:[];const rows:Array<{chatId:string;actorId:string;projectIds:string[]}>=[];for(const route of Object.values(JSON.parse(env.TELEGRAM_NATIVE_ROUTES||'{}')) as Array<{projectId:string;actors:Record<string,string>}>)for(const [chatId,email]of Object.entries(route.actors))rows.push({chatId,actorId:'member:'+email.toLowerCase(),projectIds:[route.projectId]});return rows}
      telegramProjects=new TelegramProjectConversation({store:chatStore,coordinator,board,account:env.TELEGRAM_BOT_TOKEN.split(':')[0],model:config?createConversationModel(config,modelFetch):undefined,allowedChats,configuredIdentities,verifyMember,memberPortalUrl:env.MEMBER_PORTAL_PUBLIC_URL||'http://127.0.0.1:'+(env.MEMBER_PORTAL_BROWSER_PORT||'3510'),assistantName,development:()=>development})
      telegramChat=new TelegramPrivateChat(chatStore,{botToken:env.TELEGRAM_BOT_TOKEN,webhookSecret:env.TELEGRAM_WEBHOOK_SECRET,allowedChats,assistantName,conversation:telegramProjects,reply:config?privateChatResponder(config,modelFetch):async()=> 'Connect the assistant AI account in Pod setup to enable brainstorming.'})
    }
  } catch (error) { await chatStore?.close();await portalStore?.close();await store.close(); throw error }
  const server = createCoordinatorService({ token, coordinator, connections, board, native,telegramChat,telegramProjects,portalChat, capabilities, spaces, sourceImports:sourceImports!, memoryCompiler })
  try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) }) } catch (error) { await chatStore?.close();await portalStore?.close();await store.close(); throw error }
  let closing = false; let work: Promise<unknown> | undefined;let chatWork:Promise<unknown>|undefined
  const tick = () => {
    if (closing || work) return
    work = (async()=>{await spaces.knowledge.process();await spaces.expire();if(development)await coordinator.process(100);else if(!capabilities||capabilities.includes('knowledge'))await sourceImports.tick()})().catch(() => console.error(JSON.stringify({ event: 'coordinator_tick_failed' }))).finally(() => { work = undefined })
  }
  const chatTick=()=>{if(closing||chatWork||!telegramChat&&!portalChat)return;chatWork=(async()=>{
    if(telegramChat){try{await telegramChat.process(1);await telegramProjects?.tick((id,chatId,answer)=>telegramChat!.notify(id,chatId,answer))}catch{console.error(JSON.stringify({event:'telegram_chat_tick_failed'}))}}
    // Portal chat receives the same project updates and Sarah's questions as Telegram.
    if(portalChat&&portalProjects){try{await portalProjects.tick((id,chatId,answer)=>portalChat!.notify(id,chatId,answer))}catch{console.error(JSON.stringify({event:'portal_chat_tick_failed'}))}}
  })().finally(()=>{chatWork=undefined})}
  const chatTimer=setInterval(chatTick,Math.min(intervalMs,1000));chatTimer.unref();chatTick()
  const timer = setInterval(tick, intervalMs); timer.unref(); tick()
  const close = async () => {
    closing = true; clearInterval(timer);clearInterval(chatTimer)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await work;await chatWork
    await chatStore?.close();await portalStore?.close();await store.close()
  }
  const address = server.address()
  return { close, port: typeof address === 'object' && address ? address.port : port }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startCoordinator().then((runtime) => {
    console.log(JSON.stringify({ event: 'coordinator_listening', port: runtime.port }))
    let stopping = false
    const stop = () => { if (stopping) return; stopping = true; const timeout = setTimeout(() => process.exit(1), 25_000); timeout.unref(); void runtime.close().then(() => { clearTimeout(timeout); process.exitCode = 0 }) }
    process.once('SIGINT', stop); process.once('SIGTERM', stop)
  }).catch(() => { console.error(JSON.stringify({ event: 'coordinator_start_failed', because: 'configuration or dependency initialization failed' })); process.exitCode = 1 })
}
