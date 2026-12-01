import {projectRemote,ProjectSourceError} from '../../tools/cli/project-source.mjs'
import {registerTelegramCallback,discoverTelegramChats,connectTelegramPrivateChat,selectedTelegramProjectChat} from './lib/mobile-channels.mjs'
import {startTelegramNgrok} from './lib/callback-tunnel.mjs'
import {OpenAIPlanAccounts,ModelAuthError} from '../model-gateway/openai-auth.mjs'
import { updateProjectRegistry, publishRuntimeRegistry, publishConsoleAddress, withDirectoryWriter } from '../../tools/cli/runtime-registry.mjs'
import { createServer } from 'node:http'
import { constants } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { access, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { createConfigStore,checkFingerprint,currentChecks, writePrivate, sanitizePublic, SetupError } from './lib/config.mjs'
import { createDeploymentManager } from './lib/deploy.mjs'
import {saveRecorderSettings,startLocalRecorder} from './lib/provider-settings.mjs'
import { providerState, prepareProvider } from './lib/providers.mjs'
import {onboardingState,saveOnboarding} from './lib/onboarding.mjs'
import {inspectHermes,probeHermes} from './lib/hermes.mjs'
import {hermesLinkScript,providerGuide,attendeeAwsScript} from './lib/provider-guides.mjs'
import { memberOperatorRequest } from './lib/members.mjs'
import { coordinatorRequest } from './lib/coordinator.mjs'
import { serveBrandAsset } from '../../tools/brand/assets.mjs'

const COOKIE='nesterai_setup'
const token=()=>randomBytes(32).toString('base64url')
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b))
function send(response,status,value){response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});response.end(JSON.stringify(value))}
async function bodyOf(request){let bytes=0;const parts=[];for await(const part of request){bytes+=part.length;if(bytes>128*1024)throw new SetupError('body_too_large','Setup request is too large.',413);parts.push(part)}let body;try{body=JSON.parse(Buffer.concat(parts).toString('utf8')||'{}')}catch{throw new SetupError('invalid_json','Setup request must be valid JSON.')};if(!body||typeof body!=='object'||Array.isArray(body))throw new SetupError('invalid_json','Setup request must be an object.');return body}
function cookieValue(request,cookieName){for(const part of String(request.headers.cookie??'').split(';')){const [name,...value]=part.trim().split('=');if(name===cookieName)return value.join('=')}return undefined}

async function consoleAccessKey(directory){
  const path=join(directory,'.setup-access-key')
  try{
    const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
    try{const info=await file.stat();if(!info.isFile()||info.size>200)throw new SetupError('invalid_console_key','Inspect the private configuration access key before reopening.',409);const value=(await file.readFile('utf8')).trim();if(!/^[A-Za-z0-9_-]{43}$/.test(value))throw new SetupError('invalid_console_key','The private configuration access key is invalid.',409);await file.chmod(0o600);return value}finally{await file.close()}
  }catch(error){
    if(error.code!=='ENOENT')throw error
    const value=token(),file=await open(path,'wx',0o600)
    try{await file.writeFile(value+'\n');return value}finally{await file.close()}
  }
}
export async function startSetupServer(options={}){
  const sourceRoot=resolve(options.sourceRoot??join(import.meta.dirname,'../..'))
  const directory=resolve(options.configDirectory??join(sourceRoot,'.nesterai'))
  const host=options.host??'127.0.0.1';const port=options.port??3710
  if(!['127.0.0.1','localhost','::1'].includes(host)||!Number.isInteger(port)||port<0||port>65535)throw new SetupError('invalid_listener','Guided setup must listen on loopback with a valid port.')
  if(directory===sourceRoot||directory===resolve('/'))throw new SetupError('invalid_configuration_directory','Use a dedicated installation directory.')
  await access(join(sourceRoot,'deploy/self-hosted/compose.yml'));await mkdir(directory,{recursive:true,mode:0o700})
  const nonce=token();const lockPath=join(directory,'.setup-server.lock')
  await withDirectoryWriter(join(directory,'.setup-lock-writers'), async () => {
    let previous
    try {
      previous = JSON.parse(await readFile(lockPath,'utf8'))
      if (!Number.isSafeInteger(previous?.pid) || previous.pid < 1) throw new Error('Invalid owner PID')
    } catch (error) {
      if (error.code !== 'ENOENT') throw new SetupError('setup_lock_invalid','Existing setup lock requires inspection.',409)
    }
    if (previous) {
      try {
        process.kill(previous.pid,0)
      } catch (error) {
        if (error.code === 'ESRCH') previous = undefined
        else if (error.code !== 'EPERM') throw error
      }
      if (previous) throw new SetupError('setup_already_running','This installation already has a setup guide running.',409)
    }
    // Replace a stale owner and publish a complete record in a single rename.
    await writePrivate(lockPath,JSON.stringify({pid:process.pid,nonce}))
  })
  const release=async()=>{try{const record=JSON.parse(await readFile(lockPath,'utf8'));if(record.nonce===nonce)await unlink(lockPath)}catch{}}
  const store=createConfigStore({directory,sourceRoot})
  let manager;let server;let origin;let calendar;let closing=false;let cookieName;let closeConsole;let stopRequested=false;let telegramTunnel;let tunnelStarting=false
  let launchToken;try{launchToken=await consoleAccessKey(directory)}catch(error){await release();throw error}
  const processMode=options.processMode??'foreground',startedAt=new Date().toISOString()
  const sessions=new Map();const streams=new Set()
  const modelAccounts=new OpenAIPlanAccounts({directory:join(directory,'model-auth'),fetchClient:options.modelFetchClient??fetch,sessionAlive:id=>sessions.has(id)&&sessions.get(id).expiresAt>Date.now()})
  const integrations=async()=>options.integrations??import('./lib/integrations.mjs')
  const getCalendar=async()=>{
    if(!calendar){const factory=options.calendarFactory??(await import('./lib/calendar.mjs')).createGoogleCalendarFlow;calendar=factory({loadConfig:async()=>(await store.load()).env,saveConfig:patch=>store.saveEnvPatch(patch),callbackUrl:`${origin}/api/setup/calendar/callback`,...(options.calendarOptions??{})})}
    return calendar
  }
  const publicState=async()=>{
    const state=await store.publicState();const {env}=await store.load();const helper=await integrations()
    const {setup}=await store.load()
    const {externalHermesFingerprint,...runtime}=setup.runtime??{}
    const publicRuntime=setup.runtime?{...runtime,externalHermesVerified:Boolean(externalHermesFingerprint&&externalHermesFingerprint===checkFingerprint(env,'hermes'))}:null
    return sanitizePublic({...state,telegramTunnel:telegramTunnel?.status()??{active:false},onboarding:onboardingState(setup),launchStage:onboardingState(setup).finishedAt&&setup.runtime?.servicesHealthy===true&&currentChecks(env,setup).models?.status==='connected'?'workspace':'setup',operation:manager.status(),runtime:publicRuntime,calendar:helper.attendeeGuidance?.(env)??{}},env)
  }
  const sessionOf=request=>{const session=sessions.get(cookieValue(request,cookieName));if(!session||session.expiresAt<Date.now())return undefined;return session}
  const assertHost=request=>{
    let parsed
    try{parsed=new URL(`http://${request.headers.host??''}`)}catch{throw new SetupError('untrusted_host','Invalid setup host.',403)}
    const address=server.address();const expectedPort=String(address.port)
    if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname)||parsed.port!==expectedPort||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)throw new SetupError('untrusted_host','Setup accepts only its loopback host.',403)
    if(request.headers.origin){let incoming;try{incoming=new URL(request.headers.origin)}catch{throw new SetupError('untrusted_origin','Invalid setup origin.',403)};if(incoming.origin!==parsed.origin)throw new SetupError('untrusted_origin','Setup requests must come from this guide.',403)}
    return parsed.origin
  }
  const assertMutation=(request,session)=>{if(stopRequested)throw new SetupError('console_stopping','The configuration console is stopping. Reopen it before making changes.',409);if(request.headers.origin!==new URL(`http://${request.headers.host}`).origin)throw new SetupError('untrusted_origin','A same-origin setup request is required.',403);if(!same(request.headers['x-csrf-token'],session.csrfToken))throw new SetupError('csrf_required','Reload the setup guide before changing configuration.',403)}
  const saveChecks=async(results,revision)=>{
    const current=await store.load();const checks={...(current.setup.checks??{})}
    for(const result of results)checks[result.kind]=sanitizePublic(current.setup.revision===revision?result:{kind:result.kind,status:'incomplete',message:'Configuration changed during verification; check this connection again.'},current.env)
    await store.saveSetupPatch({checks})
  }
  try{
    await store.initialize()
    manager=createDeploymentManager({sourceRoot,directory,store,...(options.deploymentOptions??{})});await manager.initialize()
    server=createServer(async(request,response)=>{
      try{
        const parsed=new URL(request.url??'/','http://setup.invalid')
        const callback=['/api/setup/calendar/callback','/auth/callback'].includes(parsed.pathname)&&request.method==='GET'
        // OAuth callbacks authenticate by one-time state, while normal APIs require this session and origin.
        const originalOrigin=request.headers.origin;if(callback)delete request.headers.origin
        let requestOrigin;try{requestOrigin=assertHost(request)}finally{if(callback&&originalOrigin)request.headers.origin=originalOrigin}
        response.setHeader('x-frame-options','DENY');response.setHeader('referrer-policy','no-referrer')
        response.setHeader('content-security-policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
        if(parsed.pathname==='/auth/callback'&&request.method==='GET'){try{const result=await modelAccounts.callback(Object.fromEntries(parsed.searchParams));await store.saveEnvPatch({[result.agent==='sarah'?'SARAH_SUBSCRIPTION_ACCOUNT':'COORDINATOR_SUBSCRIPTION_ACCOUNT']:result.accountId});response.writeHead(303,{location:'/?model-signin=connected#models','cache-control':'no-store'});response.end()}catch{response.writeHead(303,{location:'/?model-signin=failed#models','cache-control':'no-store'});response.end()}return}
        if(callback){
          try{const result=await(await getCalendar()).callback({code:parsed.searchParams.get('code')??undefined,state:parsed.searchParams.get('state')??undefined,error:parsed.searchParams.get('error')??undefined});await saveChecks([{kind:'calendar',status:'connected',message:'Google calendar account connected.',details:result}],(await store.load()).setup.revision);response.writeHead(303,{location:'/?calendar=connected','cache-control':'no-store'});response.end()}
          catch{response.writeHead(303,{location:'/?calendar=error','cache-control':'no-store'});response.end()}return
        }
        if(['/api/setup/instance','/api/setup/shutdown'].includes(parsed.pathname)){
          if(!same(request.headers.authorization,'Bearer '+launchToken))throw new SetupError('invalid_session','The private console access key is required.',401)
          if(request.method==='GET'&&parsed.pathname==='/api/setup/instance'){send(response,200,{kind:'intentpod-console',pid:process.pid,nonce,mode:processMode,startedAt,busy:manager.busy()});return}
          if(request.method==='POST'&&parsed.pathname==='/api/setup/shutdown'){
            const body=await bodyOf(request)
            if(body.pid!==process.pid||body.nonce!==nonce)throw new SetupError('console_changed','The console process changed. Check setup status before retrying.',409)
            if(stopRequested){send(response,202,{stopping:true});return}
            if(manager.busy())throw new SetupError('operation_running','Wait for the current configuration operation to finish before stopping the console.',409)
            if(!closeConsole)throw new SetupError('console_starting','The console is still starting.',503)
            stopRequested=true
            try{await writePrivate(lockPath,JSON.stringify({pid:process.pid,nonce,url:origin+'/#token='+launchToken,mode:processMode,startedAt,stopping:true}))}catch(error){stopRequested=false;throw error}
            send(response,202,{stopping:true})
            setImmediate(()=>void closeConsole().catch(()=>{process.exitCode=1}))
            return
          }
          throw new SetupError('not_found','Configuration process endpoint not found.',404)
        }
        if(parsed.pathname==='/api/setup/session'){
          let session=sessionOf(request)
          if(request.method==='POST'){
            if(request.headers.origin!==requestOrigin||!same(request.headers.authorization,`Bearer ${launchToken}`))throw new SetupError('invalid_session','Open the setup link printed by the launcher.',401)
            const id=token();session={id,csrfToken:token(),expiresAt:Date.now()+4*60*60*1000};sessions.set(id,session);while(sessions.size>8)sessions.delete(sessions.keys().next().value)
            response.setHeader('set-cookie',`${cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/api/setup; Max-Age=14400`)
          }else if(request.method!=='GET')throw new SetupError('not_found','Setup endpoint not found.',404)
          if(!session)throw new SetupError('invalid_session','Open the setup link printed by the launcher.',401)
          send(response,200,{csrfToken:session.csrfToken,expiresAt:new Date(session.expiresAt).toISOString()});return
        }
        if(parsed.pathname.startsWith('/api/setup/')){
          const session=sessionOf(request);if(!session)throw new SetupError('invalid_session','Open the setup link printed by the launcher.',401)
          if(request.method!=='GET')assertMutation(request,session)
          const path=parsed.pathname.slice('/api/setup'.length)
          if(request.method==='GET'){
            if(path==='/communications/telegram/options'){
              const {env}=await store.load(),selected=JSON.parse(env.TELEGRAM_PRIVATE_CHATS||'[]'),botId=env.TELEGRAM_BOT_TOKEN?.split(':')[0]
              let current;try{current=await coordinatorRequest(env,'/v1/telegram/project-chats',undefined,{fetchClient:options.coordinatorFetchClient??fetch})}catch{}
              const available=!!botId&&current?.botId===botId
              send(response,200,{available,botId,chats:selected.map(chatId=>{const row=available?current.chats?.find(row=>row.chatId===chatId):undefined;return {chatId,linked:row?.linked===true,title:typeof row?.title==='string'?row.title.slice(0,100):'Private Telegram chat'}})});return
            }
            if(path==='/communications/telegram/project-requests'){const {env}=await store.load();send(response,200,await coordinatorRequest(env,'/v1/telegram/project-requests',undefined,{fetchClient:options.coordinatorFetchClient??fetch}));return}
            if(path==='/hermes/link-script'){send(response,200,hermesLinkScript({sourceRoot,directory}));return}
            const guide=/^\/providers\/(attendee|huly|hermes)\/guide$/.exec(path)
            if(guide){send(response,200,providerGuide(guide[1]));return}
            if(path==='/providers/attendee/aws-script'){send(response,200,await attendeeAwsScript(sourceRoot));return}
            if(path==='/hermes'){send(response,200,await inspectHermes({manager,...(options.hermesOptions??{})}));return}
            if(path==='/first-use'){const {env}=await store.load();send(response,200,await memberOperatorRequest(env,'/first-use',undefined,{fetchClient:options.memberFetchClient??fetch}));return}
            if(path==='/communications/telegram/chats'){const {env}=await store.load();send(response,200,await discoverTelegramChats(env,(await integrations()).fetchJson,{...(options.integrationOptions??{}),readLocalTelegramChats:async()=>{const result=await coordinatorRequest(env,'/v1/telegram/private-chats',undefined,{fetchClient:options.coordinatorFetchClient??fetch});return result.chats??[]}}));return}
            if(path==='/providers'){send(response,200,await providerState({directory,store,sourceRoot}));return}
            if(path==='/models/subscriptions'){const result=await modelAccounts.publicState(),agent=parsed.searchParams.get('agent');if(agent){if(!['sarah','nesterai'].includes(agent))throw new SetupError('invalid_agent','Choose Sarah or NesterAI.');const {env}=await store.load(),selected=env.NESTERAI_MODELS_SHARED==='true'?(env.NESTERAI_MODELS_SHARED_FROM??'sarah'):agent;try{result.models=await modelAccounts.models(selected)}catch(error){result.models=[];result.message=error.message}}send(response,200,result);return}
            if(path==='/runtime'){
              const {env}=await store.load()
              try{
                const status=await coordinatorRequest(env,'/v1/status',undefined,{fetchClient:options.coordinatorFetchClient??fetch})
                let connections=[],projects=[],spaces=[],initialTeamSetupIds=[],integrationsSupported=true
                try{connections=(await coordinatorRequest(env,'/v1/connections',undefined,{fetchClient:options.coordinatorFetchClient??fetch})).connections??[]}catch{integrationsSupported=false}
                try{const registry=await coordinatorRequest(env,'/v1/projects',undefined,{fetchClient:options.coordinatorFetchClient??fetch});projects=registry.projects??[];initialTeamSetupIds=registry.initialTeamSetupIds??[]}catch{}
                try{spaces=(await coordinatorRequest(env,'/v1/spaces',undefined,{fetchClient:options.coordinatorFetchClient??fetch})).spaces??[]}catch{}
                send(response,200,{available:true,status,connections,projects:projects.filter(project=>project.kind!=='space'),spaces,initialTeamSetupIds,integrationsSupported})
              }catch{send(response,200,{available:false,connections:[],projects:[],message:'Deploy the core services to open live integration and project management.'})}return
            }
            if(path==='/source-imports'){const {env}=await store.load();send(response,200,await coordinatorRequest(env,'/v1/source-imports',undefined,{fetchClient:options.coordinatorFetchClient??fetch}));return}
            if(path==='/mcp/connections') {const {env}=await store.load();send(response,200,await coordinatorRequest(env,'/v1/connections',undefined,{fetchClient:options.coordinatorFetchClient??fetch}));return}
            if(path==='/members/state'){
              const {env}=await store.load()
              try{send(response,200,sanitizePublic({available:true,...await memberOperatorRequest(env,'/state',undefined,{fetchClient:options.memberFetchClient??fetch})},env))}
              catch(error){send(response,200,{available:false,message:error instanceof SetupError||error instanceof ModelAuthError?error.message:'Start the member portal to manage invitations.',portalUrl:env.MEMBER_PORTAL_PUBLIC_URL??env.PUBLIC_BASE_URL??`http://127.0.0.1:${env.MEMBER_PORTAL_PORT??3510}`})}return
            }
            const remoteProject=/^\/projects\/([A-Za-z0-9_-]+)\/remote$/.exec(path)
            if(remoteProject){const {env}=await store.load(),registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8')),project=registry.projects.find(item=>item.id===remoteProject[1]);if(!project)throw new SetupError('project_not_found','Choose a registered project.',404);try{send(response,200,await projectRemote({directory,env,project}));return}catch(error){if(error instanceof ProjectSourceError)throw new SetupError(error.code,error.message,409);throw error}}
            if(path==='/state'){send(response,200,await publicState());return}
            if(path==='/services'){send(response,200,await manager.services());return}
            if(/^\/providers\/(huly|attendee)\/script$/.test(path)){const provider=path.split('/')[2];send(response,200,{filename:`nesterai-${provider}-setup.sh`,script:await readFile(join(sourceRoot,'deploy/providers',`${provider}.sh`),'utf8')});return}
            if(path==='/preflight'){send(response,200,await manager.preflight());return}
            if(path==='/deploy/status'){const {env}=await store.load();send(response,200,sanitizePublic({operation:manager.status()},env));return}
            if(path==='/deploy/events'){
              response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive'});streams.add(response)
              const emit=async operation=>{if(!response.destroyed){const {env}=await store.load();response.write(`event: progress\ndata: ${JSON.stringify(sanitizePublic({operation},env))}\n\n`)}}
              await emit(manager.status());const unsubscribe=manager.subscribe(operation=>void emit(operation));const heartbeat=setInterval(()=>{if(!response.destroyed)response.write(': keepalive\n\n')},15_000);heartbeat.unref();request.once('close',()=>{clearInterval(heartbeat);unsubscribe();streams.delete(response)});return
            }
            if(path==='/calendar/calendars'){send(response,200,sanitizePublic(await(await getCalendar()).listCalendars(),(await store.load()).env));return}
            throw new SetupError('not_found','Setup endpoint not found.',404)
          }
          if(request.method!=='POST')throw new SetupError('not_found','Setup endpoint not found.',404)
          const body=await bodyOf(request)
          const remoteProject=/^\/projects\/([A-Za-z0-9_-]+)\/remote$/.exec(path)
          if(remoteProject){
            if(Object.keys(body).some(key=>key!=='url')||typeof body.url!=='string')throw new SetupError('invalid_git_remote','Provide a Git HTTPS or SSH address.')
            const operation=await manager.start('git-remote',async()=>{
              const {env}=await store.load(),registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8')),project=registry.projects.find(item=>item.id===remoteProject[1])
              if(!project)throw new SetupError('project_not_found','Choose a registered project.',404)
              try{const remote=await projectRemote({directory,env,project,url:body.url});return{message:'Git remote address saved. No files were uploaded.',...remote}}catch(error){if(error instanceof ProjectSourceError)throw new SetupError(error.code,error.message,409);throw error}
            })
            send(response,202,{operation});return
          }
          if(path==='/communications/telegram/chats/connect'){
            if(manager.busy())throw new SetupError('installation_busy','Wait for deployment to finish before connecting a chat.',409)
            const {env}=await store.load(),id=await connectTelegramPrivateChat(env,body,(await integrations()).fetchJson,options.integrationOptions??{})
            const ids=JSON.parse(env.TELEGRAM_PRIVATE_CHATS||'[]');if(!ids.includes(id))ids.push(id)
            await store.update({fields:{TELEGRAM_PRIVATE_CHATS:JSON.stringify(ids)}});await publishRuntimeRegistry(directory)
            send(response,200,{saved:true,chatId:id,requiresApply:true,projectAccessGranted:false});return
          }
          if(path==='/communications/telegram/chats/disconnect'){
            if(manager.busy())throw new SetupError('installation_busy','Wait for deployment to finish before disconnecting a chat.',409)
            if(typeof body.chatId!=='string'||!/^[1-9][0-9]{0,15}$/.test(body.chatId))throw new SetupError('invalid_private_chat','Choose a connected private chat.')
            const {env}=await store.load();await store.update({fields:{TELEGRAM_PRIVATE_CHATS:JSON.stringify(JSON.parse(env.TELEGRAM_PRIVATE_CHATS||'[]').filter(id=>id!==body.chatId))}});await publishRuntimeRegistry(directory)
            send(response,200,{disconnected:true});return
          }
          if(path==='/communications/telegram/secret'){
            if(manager.busy())throw new SetupError('installation_busy','Wait for deployment to finish before changing a callback secret.',409)
            const {env}=await store.load();if(!env.TELEGRAM_WEBHOOK_SECRET)await store.saveEnvPatch({TELEGRAM_WEBHOOK_SECRET:randomBytes(32).toString('hex')})
            send(response,200,{saved:true,message:'Callback secret saved privately. Apply Services before registering the callback.'});return
          }
          if(path==='/communications/telegram/tunnel/start'){
            if(Object.keys(body).length)throw new SetupError('invalid_tunnel_request','The local callback address uses this installation’s Pod API; no target override is supported.')
            if(manager.busy()||tunnelStarting)throw new SetupError('installation_busy','Wait for the current operation before creating an address.',409)
            if(telegramTunnel?.status().active){send(response,200,telegramTunnel.status());return}
            const {env}=await store.load()
            if(env.COORDINATOR_PUBLIC_URL)throw new SetupError('public_address_configured','A public address is already saved. Keep it, or clear and save that field before replacing it with a temporary address.',409)
            tunnelStarting=true;let created
            try{
              created=await(options.callbackTunnelFactory??startTelegramNgrok)({directory,coordinatorPort:Number(env.COORDINATOR_PORT??3500)})
              const current=(await store.load()).env
              if(current.COORDINATOR_PUBLIC_URL||current.COORDINATOR_PORT!==env.COORDINATOR_PORT||closing)throw new SetupError('callback_configuration_changed','The Pod address changed while ngrok was starting. Review settings and try again.',409)
              await store.saveEnvPatch({COORDINATOR_PUBLIC_URL:created.origin,...(!current.TELEGRAM_WEBHOOK_SECRET?{TELEGRAM_WEBHOOK_SECRET:randomBytes(32).toString('hex')}:{})})
              telegramTunnel=created;send(response,200,created.status());return
            }catch(error){await created?.close();throw error}finally{tunnelStarting=false}
          }
          if(path==='/communications/telegram/tunnel/stop'){
            if(tunnelStarting||manager.busy())throw new SetupError('installation_busy','Wait for the current operation before stopping the address.',409)
            const managedOrigin=telegramTunnel?.origin;await telegramTunnel?.close();telegramTunnel=undefined
            if(managedOrigin&&(await store.load()).env.COORDINATOR_PUBLIC_URL===managedOrigin)await store.saveEnvPatch({COORDINATOR_PUBLIC_URL:''})
            send(response,200,{active:false,message:'Temporary address stopped. Create a new address and register its callback before using Telegram again.'});return
          }
          const readyTelegramRequest=/^\/communications\/telegram\/project-requests\/([a-f0-9]{24})\/ready$/.exec(path)
          if(readyTelegramRequest){const {env}=await store.load();if(typeof body.projectId!=='string'||Object.keys(body).some(key=>key!=='projectId'))throw new SetupError('invalid_project_request','Choose an already connected project.');send(response,200,await coordinatorRequest(env,`/v1/telegram/project-requests/${readyTelegramRequest[1]}/ready`,{projectId:body.projectId},{fetchClient:options.coordinatorFetchClient??fetch}));return}
          if(path==='/communications/telegram/webhook'){if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before registering a callback.',409);const {env}=await store.load();send(response,200,await registerTelegramCallback(env,(await integrations()).fetchJson,options.integrationOptions??{}));return}
          if(path==='/hermes/test'){const {env,setup}=await store.load(),check=await probeHermes(env,options.hermesOptions??{});await saveChecks([check],setup.revision);send(response,200,check);return}
          if(path==='/onboarding'){send(response,200,await saveOnboarding(store,body));return}
          if(path==='/providers/attendee/settings'){if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before changing recorder settings.',409);send(response,200,await saveRecorderSettings({directory,body}));return}
          if(path==='/providers/attendee/start'){send(response,202,{operation:await startLocalRecorder({sourceRoot,directory,store,manager,fetchClient:options.providerFetchClient??fetch})});return}
          const prepareOptionalProvider=/^\/providers\/([A-Za-z0-9_-]+)\/prepare$/.exec(path)
          if(prepareOptionalProvider){send(response,202,{operation:await prepareProvider({provider:prepareOptionalProvider[1],sourceRoot,directory,store,manager,dockerCommand:options.deploymentOptions?.dockerCommand})});return}
          const initializeProject=/^\/projects\/([A-Za-z0-9_-]+)\/initialize$/.exec(path)
          if(initializeProject){send(response,202,{operation:await manager.initializeProject(initializeProject[1])});return}
          if(path==='/spaces'){if(manager.busy())throw new SetupError('installation_busy','Wait for deployment before editing spaces.',409);const {env}=await store.load();send(response,200,await coordinatorRequest(env,'/v1/spaces',body,{fetchClient:options.coordinatorFetchClient??fetch}));return}
          if(path==='/source-imports'||/^\/source-imports\/[A-Za-z0-9_-]+\/sync$/.test(path)){const {env}=await store.load();send(response,200,await coordinatorRequest(env,`/v1${path}`,body,{fetchClient:options.coordinatorFetchClient??fetch}));return}
          if(path==='/mcp/connections'||/^\/mcp\/connections\/[A-Za-z0-9_-]+\/(?:discover|test)$/.test(path)){
            if(manager.busy())throw new SetupError('installation_busy','Wait for the current installation operation before editing live connections.',409)
            const {env}=await store.load();send(response,200,await coordinatorRequest(env,path.replace('/mcp','/v1'),body,{fetchClient:options.coordinatorFetchClient??fetch}));return
          }
          if(path==='/members/slack/apply'){
            if(manager.busy())throw new SetupError('installation_busy','Wait for deployment to finish before applying a connection.',409)
            const {env}=await store.load()
            const staged=await memberOperatorRequest(env,'/slack/installation',undefined,{fetchClient:options.memberFetchClient??fetch})
            const installation=staged.installation
            if(!staged.configured||!installation?.accessToken||!installation.teamId)throw new SetupError('slack_installation_missing','Complete the authorized Slack connection before applying it.',409)
            if(!env.SLACK_TEAM_ID)throw new SetupError('slack_workspace_required','Set the expected Slack workspace ID before applying a shared connection.',409)
            if(installation.expiresAt||installation.refreshToken)throw new SetupError('slack_rotation_unsupported','This Slack installation requires token rotation that the shared connector does not yet support. Browser delivery remains available.',409)
            if(env.SLACK_TEAM_ID&&env.SLACK_TEAM_ID!==installation.teamId)throw new SetupError('slack_workspace_mismatch','The new connection belongs to another Slack workspace.',409)
            const next={...env,SLACK_BOT_TOKEN:installation.accessToken,SLACK_TEAM_ID:installation.teamId,...(installation.appId?{SLACK_APP_ID:installation.appId}:{}),...(installation.botUserId?{SLACK_BOT_USER_ID:installation.botUserId}:{})}
            const check=await(await integrations()).probeIntegration('slack',next,options.integrationOptions??{})
            if(check.status!=='connected')throw new SetupError('slack_connection_unverified','Slack did not verify this saved connection. Reconnect the correct workspace.',409)
            await store.saveEnvPatch(Object.fromEntries(['SLACK_BOT_TOKEN','SLACK_TEAM_ID','SLACK_APP_ID','SLACK_BOT_USER_ID'].filter(key=>next[key]).map(key=>[key,next[key]])))
            send(response,200,{saved:true,requiresRedeploy:true,teamId:installation.teamId,message:'Connection saved privately. Redeploy to load it, and verify Slack event delivery before using channel actions.'});return
          }
          if(path==='/members/invitations'||/^\/members\/invitations\/[A-Za-z0-9_-]+\/revoke$/.test(path)||/^\/members\/requests\/[A-Za-z0-9_-]+\/status$/.test(path)||path==='/members/slack/start'){
            const {env}=await store.load()
            if(body.status==='awaiting_provider_approval')body.status='awaiting_admin'
            send(response,200,sanitizePublic(await memberOperatorRequest(env,path.slice('/members'.length),body,{fetchClient:options.memberFetchClient??fetch}),env));return
          }
          if(/^\/projects\/[A-Za-z0-9_-]+\/(setup-team|policy)$/.test(path)){
            if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before updating project members.',409)
            const {env}=await store.load()
            if(body.project?.communication?.telegramChat){const selected=selectedTelegramProjectChat(env,body.project.communication.telegramChat.chatId);if(body.project.communication.provider!=='telegram'||body.project.communication.channelId!==`telegram:${body.project.id}`||selected.botId!==body.project.communication.telegramChat.botId)throw new SetupError('invalid_project_chat','Choose the current connected bot and private chat.',409)}else if(['telegram','whatsapp'].includes(body.project?.communication?.provider)){const provider=body.project.communication.provider,{mobileRoutes}=await import('./lib/mobile-channels.mjs');if(mobileRoutes(provider,env[provider.toUpperCase()+'_NATIVE_ROUTES'])[body.project.communication.channelId]?.projectId!==body.project.id)throw new SetupError('invalid_project_destination','Choose a saved messaging destination for this project.',409)}
            const result=await updateProjectRegistry(directory,path.split('/')[2],current=>{
              if(!current)throw new SetupError('project_not_found','Project is not registered locally.',404)
              return coordinatorRequest(env,`/v1${path}`,body,{fetchClient:options.coordinatorFetchClient??fetch})
            })
            send(response,200,result);return
          }
          if(path==='/models/subscriptions/start'){send(response,200,await modelAccounts.start({agent:body.agent,accountId:body.accountId,sessionId:session.id,origin:requestOrigin}));return}
          if(path==='/models/subscriptions/select'){await modelAccounts.select(body.agent,body.accountId);await store.saveEnvPatch({[body.agent==='sarah'?'SARAH_SUBSCRIPTION_ACCOUNT':'COORDINATOR_SUBSCRIPTION_ACCOUNT']:body.accountId});send(response,200,await modelAccounts.publicState());return}
          if(path==='/models/subscriptions/disconnect'){const before=await modelAccounts.publicState(),result=await modelAccounts.disconnect(body.accountId);await store.saveEnvPatch(Object.fromEntries(Object.entries(before.active).filter(([,id])=>id===body.accountId).map(([agent])=>[agent==='sarah'?'SARAH_SUBSCRIPTION_ACCOUNT':'COORDINATOR_SUBSCRIPTION_ACCOUNT',''])));send(response,200,result);return}
          if(path==='/config'){if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before changing configuration.',409);send(response,200,await store.update(body));return}
          if(path==='/prepare'){send(response,202,{operation:await manager.prepare()});return}
          if(path==='/resume'){send(response,202,{operation:await manager.deploy({build:false})});return}
          if(path==='/deploy'){send(response,202,{operation:await manager.deploy()});return}
          if(path==='/project'){send(response,202,{operation:await manager.project(body)});return}
          if(path==='/connections/test'||path==='/models/test'){
            const kind=path==='/models/test'?'models':body.kind??'all';if(!['all','models','model','huly','slack','telegram','whatsapp','attendee','authority'].includes(kind))throw new SetupError('unsupported_check','Unsupported connection check.')
            const operation=await manager.start('checks',async context=>{
              const {env,setup,profile}=await store.load();const module=await integrations();const kinds=kind==='all'?['models','huly','slack',profile==='foundation'?'attendee':'authority']:[kind==='model'?'models':kind];const results=[]
              for(const name of kinds){await context.step(name,`Checking ${name} connection.`);results.push(await module.probeIntegration(name,env,{...(options.integrationOptions??{}),modelAccounts}))}
              await saveChecks(results,setup.revision)
              return {message:results.every(result=>result.status==='connected')?'Connection verification completed.':'Some connections need attention. Review the connection results.',checks:results}
            },(kind==='all'?['models','huly','slack','attendee']: [kind]).map(name=>[name,`Verify ${name}`]))
            send(response,202,{operation});return
          }
          if(path==='/calendar/connect'){if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before connecting the calendar.',409);send(response,200,await(await getCalendar()).start(body));return}
          if(path==='/calendar/select'){if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before changing the calendar.',409);const result=await(await getCalendar()).selectExistingCalendar(body.calendarId,body);send(response,200,sanitizePublic(result,(await store.load()).env));return}
          if(path==='/calendar/refresh-token'){if(manager.busy())throw new SetupError('installation_busy','Wait for the current operation before changing the calendar.',409);const result=await(await getCalendar()).connectRefreshToken(body);send(response,200,sanitizePublic(result,(await store.load()).env));return}
          throw new SetupError('not_found','Setup endpoint not found.',404)
        }
        if(request.method!=='GET'&&request.method!=='HEAD')throw new SetupError('not_found','Setup resource not found.',404)
        if(await serveBrandAsset(request,response,{sourceRoot,pathname:parsed.pathname}))return
        const publicRoot=resolve(sourceRoot,'apps/setup/public');let pathname;try{pathname=decodeURIComponent(parsed.pathname)}catch{throw new SetupError('not_found','Setup resource not found.',404)}
        const file=resolve(publicRoot,pathname==='/'?'index.html':`.${pathname}`)
        if(!file.startsWith(publicRoot+sep)||pathname.split('/').some(part=>part.startsWith('.'))||!['.html','.css','.js','.svg','.png','.ico','.woff2'].includes(extname(file)))throw new SetupError('not_found','Setup resource not found.',404)
        let content;try{content=await readFile(file)}catch{throw new SetupError('not_found','Setup resource not found.',404)}
        const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'}[extname(file)]
        response.writeHead(200,{'content-type':mime,'cache-control':'no-store','x-content-type-options':'nosniff'});response.end(request.method==='HEAD'?undefined:content)
      }catch(error){if(!response.headersSent){const {env}=await store.load().catch(()=>({env:{}}));send(response,error instanceof SetupError||error instanceof ModelAuthError?error.status:500,sanitizePublic({error:error instanceof SetupError||error instanceof ModelAuthError?error.code:'setup_failed',message:error instanceof SetupError||error instanceof ModelAuthError?error.message:'Setup could not complete this operation. Saved configuration is preserved.'},env))}else response.end()}
    })
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)})
    const address=server.address();origin=`http://${host==='::1'?'[::1]':host}:${address.port}`
    await publishConsoleAddress(directory,origin)
    cookieName=`${COOKIE}_${address.port}`
    await writePrivate(lockPath,JSON.stringify({pid:process.pid,nonce,mode:processMode,startedAt,url:origin+'/#token='+launchToken}))
    closeConsole=async()=>{if(closing)return;closing=true;const managedOrigin=telegramTunnel?.origin;await telegramTunnel?.close();if(managedOrigin&&(await store.load()).env.COORDINATOR_PUBLIC_URL===managedOrigin)await store.saveEnvPatch({COORDINATOR_PUBLIC_URL:''});for(const stream of streams)stream.end();await new Promise(resolve=>server.close(resolve));await manager.close();sessions.clear();await release()}
    return {url:origin+'/#token='+launchToken,origin,store,manager,close:closeConsole}
  }catch(error){if(server?.listening)await new Promise(resolve=>server.close(resolve));await manager?.close();await release();throw error}
}
