import { DeliveryError, type BoardAdapter, type CommunicationAdapter, type ExecutionAdapter, type ProjectBinding } from '@nester/delivery'
import { withPodBoard } from './pod-board.js'
import { HulyMcpBoardAdapter } from '@nester/board-mcp'
import { HermesExecutionAdapter } from '@nester/execution-hermes'
import { SlackCommunicationAdapter, MemberPortalCommunicationAdapter, TeamsBotCommunicationAdapter, GraphEmailCommunicationAdapter, TelegramCommunicationAdapter, WhatsAppCommunicationAdapter, validateMobileRoutes } from '@nester/communication'
export interface NativeChannels { teams?:TeamsBotCommunicationAdapter; email?:GraphEmailCommunicationAdapter; telegram?:TelegramCommunicationAdapter; whatsapp?:WhatsAppCommunicationAdapter }

const unavailable = (name: string): never => { throw new DeliveryError('integration_unconfigured', `${name} is not configured; run nesterai doctor`, 503) }

export function createActorEmailResolver(env: NodeJS.ProcessEnv): (actorId:string)=>Promise<string|undefined> {
  return async (actorId: string): Promise<string | undefined> => {
    if(env.COORDINATOR_MEMBER_ACTORS_ENABLED==='true'&&actorId.startsWith('member:')){
      const email=actorId.slice(7)
      if(email.length<=254&&/^[^\s@:\u0000-\u001f]+@[^\s@:\u0000-\u001f]+\.[^\s@:\u0000-\u001f]+$/.test(email))return email.toLowerCase()
      return undefined
    }
    if (env.COORDINATOR_ACTOR_EMAILS) {
      const bindings = JSON.parse(env.COORDINATOR_ACTOR_EMAILS) as Record<string, unknown>
      if (typeof bindings[actorId] === 'string') return bindings[actorId] as string
    }
    if (!env.SLACK_BOT_TOKEN || !env.SLACK_TEAM_ID || !/^[UW][A-Z0-9]+$/.test(actorId)) return undefined
    const base = new URL(env.SLACK_BASE_URL ?? 'https://slack.com/api')
    if (base.username || base.password || (base.protocol!=='https:' && !(env.SLACK_ALLOW_HTTP==='true' && base.protocol==='http:'))) return undefined
    const url = new URL(`${base.toString().replace(/\/+$/,'')}/users.info`); url.searchParams.set('user', actorId)
    const response = await fetch(url, { headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return undefined
    const result = await response.json() as { ok?: boolean; user?: { id?: string; team_id?: string; deleted?: boolean; is_bot?: boolean; profile?: { email?: string } } }
    if (!result.ok || result.user?.id !== actorId || result.user.team_id !== env.SLACK_TEAM_ID || result.user.deleted || result.user.is_bot) return undefined
    return result.user.profile?.email
  }
}

export async function createRuntimeAdapters(env: NodeJS.ProcessEnv, connections?: { board(fallback:BoardAdapter):BoardAdapter }, context?:{project:(id:string)=>Promise<ProjectBinding|undefined>;telegramRecipient?:(projectId:string,chatId:string)=>Promise<string|undefined>}): Promise<{ board: BoardAdapter; execution: ExecutionAdapter; communication: CommunicationAdapter; native:NativeChannels }> {
  const boardEnv: NodeJS.ProcessEnv = { ...env, HULY_MCP_TOKEN: env.HULY_MCP_TOKEN ?? env.HULY_MCP_GATE_TOKEN }
  const resolveActorEmail = createActorEmailResolver(env)
  const board: BoardAdapter = boardEnv.HULY_MCP_URL && boardEnv.HULY_MCP_TOKEN && boardEnv.HULY_TOKEN && boardEnv.HULY_WORKSPACE && boardEnv.HULY_URL
    ? HulyMcpBoardAdapter.fromEnv(boardEnv, async ({ project, actorId }) => {
      if (!env.KNOWLEDGE_AUTHORITY_URL || !env.KNOWLEDGE_AUTHORITY_SECRET) return false
      const email = await resolveActorEmail(actorId)
      if (!email) return false
      const response = await fetch(`${env.KNOWLEDGE_AUTHORITY_URL.replace(/\/+$/, '')}/v1/membership`, {
        method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${env.KNOWLEDGE_AUTHORITY_SECRET}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000), body: JSON.stringify({ email })
      })
      if (!response.ok) return false
      const result = await response.json() as { found?: boolean; projectIds?: unknown[] }
      return result.found === true && Array.isArray(result.projectIds) && result.projectIds.includes(project.board.projectId)
    }, {
      resolveProjectIdentifier: async(project)=>{
        if(!env.KNOWLEDGE_AUTHORITY_URL || !env.KNOWLEDGE_AUTHORITY_SECRET) return undefined
        const response=await fetch(`${env.KNOWLEDGE_AUTHORITY_URL.replace(/\/+$/,'')}/v1/projects`,{
          method:'POST',redirect:'error',headers:{authorization:`Bearer ${env.KNOWLEDGE_AUTHORITY_SECRET}`,'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(10_000)
        })
        if(!response.ok)return undefined
        const body=await response.json() as {projects?:Array<{projectId?:string;identifier?:string}>}
        const matches=body.projects?.filter(item=>item.projectId===project.board.projectId)??[]
        return matches.length===1?matches[0].identifier:undefined
      }
    })
    : { getTask: async () => unavailable('Board MCP'), createTask: async () => unavailable('Board MCP'), addComment: async () => unavailable('Board MCP'), updateTask: async () => unavailable('Board MCP'), checkAccess: async () => false }
  const execution: ExecutionAdapter = env.HERMES_BRIDGE_URL && env.HERMES_BRIDGE_TOKEN
    ? new HermesExecutionAdapter({ baseUrl: env.HERMES_BRIDGE_URL, token: env.HERMES_BRIDGE_TOKEN })
    : { submit: async () => unavailable('Hermes'), find: async () => unavailable('Hermes'), status: async () => unavailable('Hermes'), answer: async () => unavailable('Hermes'), control: async () => unavailable('Hermes') }
  const slack=env.SLACK_BOT_TOKEN&&env.SLACK_TEAM_ID?SlackCommunicationAdapter.fromEnv(env):undefined
  const portal=env.MEMBER_PORTAL_INTERNAL_URL&&env.MEMBER_PORTAL_INTERNAL_TOKEN?new MemberPortalCommunicationAdapter({baseUrl:env.MEMBER_PORTAL_INTERNAL_URL,token:env.MEMBER_PORTAL_INTERNAL_TOKEN}):undefined
  const native:NativeChannels={}
  const currentBoard=connections?connections.board(withPodBoard(board)):withPodBoard(board)
  const mobileAccess=async(projectId:string,channelId:string,email:string)=>{
    const project=await context?.project(projectId)
    if(project?.communication.telegramChat&&await context?.telegramRecipient?.(projectId,project.communication.telegramChat.chatId)!==email)return false
    return Boolean(project&&project.communication.channelId===channelId&&await currentBoard.checkAccess({project,actorId:`member:${email}`,action:'read'}))
  }
  if(env.TELEGRAM_NATIVE_ROUTES)validateMobileRoutes('telegram',JSON.parse(env.TELEGRAM_NATIVE_ROUTES))
  if(env.WHATSAPP_NATIVE_ROUTES)validateMobileRoutes('whatsapp',JSON.parse(env.WHATSAPP_NATIVE_ROUTES))
  if(env.TELEGRAM_BOT_TOKEN&&env.TELEGRAM_WEBHOOK_SECRET)native.telegram=new TelegramCommunicationAdapter({botToken:env.TELEGRAM_BOT_TOKEN??'',webhookSecret:env.TELEGRAM_WEBHOOK_SECRET??'',routes:JSON.parse(env.TELEGRAM_NATIVE_ROUTES||'{}'),journalDirectory:env.NATIVE_CHANNEL_JOURNAL_DIRECTORY??'.data/native-channels',resolveRoute:async message=>{
    const project=await context?.project(message.projectId),chat=project?.communication.telegramChat
    if(!chat)return undefined
    if(project?.communication.provider!=='telegram'||project.communication.channelId!==message.channelId||chat.botId!==env.TELEGRAM_BOT_TOKEN?.split(':')[0])throw new DeliveryError('channel_scope_mismatch','The connected bot or project destination changed.',403)
    const email=await context?.telegramRecipient?.(message.projectId,chat.chatId)
    if(!email)throw new DeliveryError('project_chat_unlinked','Link your Telegram chat to a current project member to receive project updates.',403)
    return {projectId:message.projectId,chatId:chat.chatId,actors:{[chat.chatId]:email}}
  }},{authorize:mobileAccess})
  if(env.WHATSAPP_NATIVE_ROUTES&&Object.keys(JSON.parse(env.WHATSAPP_NATIVE_ROUTES)).length)native.whatsapp=new WhatsAppCommunicationAdapter({accessToken:env.WHATSAPP_ACCESS_TOKEN??'',appSecret:env.WHATSAPP_APP_SECRET??'',verifyToken:env.WHATSAPP_VERIFY_TOKEN??'',businessAccountId:env.WHATSAPP_BUSINESS_ACCOUNT_ID??'',phoneNumberId:env.WHATSAPP_PHONE_NUMBER_ID??'',apiVersion:env.WHATSAPP_API_VERSION??'v26.0',routes:JSON.parse(env.WHATSAPP_NATIVE_ROUTES),journalDirectory:env.NATIVE_CHANNEL_JOURNAL_DIRECTORY??'.data/native-channels'},{authorize:mobileAccess})
  if(env.TEAMS_NATIVE_ROUTES)native.teams=new TeamsBotCommunicationAdapter({tenantId:env.TEAMS_TENANT_ID??'',clientId:env.TEAMS_APP_ID??'',clientSecret:env.TEAMS_APP_SECRET??'',routes:JSON.parse(env.TEAMS_NATIVE_ROUTES),journalDirectory:env.NATIVE_CHANNEL_JOURNAL_DIRECTORY??'.data/native-channels'})
  if(env.EMAIL_NATIVE_ROUTES)native.email=new GraphEmailCommunicationAdapter({tenantId:env.EMAIL_TENANT_ID??'',clientId:env.EMAIL_APP_ID??'',clientSecret:env.EMAIL_APP_SECRET??'',routes:JSON.parse(env.EMAIL_NATIVE_ROUTES),journalDirectory:env.NATIVE_CHANNEL_JOURNAL_DIRECTORY??'.data/native-channels',decisionSecret:env.EMAIL_DECISION_SECRET??'',subscriptionId:env.EMAIL_SUBSCRIPTION_ID??'',clientState:env.EMAIL_SUBSCRIPTION_SECRET??''})
  const communication: CommunicationAdapter={send:async message=>{
    if(message.channelId.startsWith('telegram:')){if(!native.telegram)return unavailable('Telegram');return native.telegram.send(message)}
    if(message.channelId.startsWith('whatsapp:')){if(!native.whatsapp)return unavailable('WhatsApp Business');return native.whatsapp.send(message)}
    if(message.channelId.startsWith('teams:')){if(!native.teams)return unavailable('Native Teams');return native.teams.send(message)}
    if(message.channelId.startsWith('email:')){if(!native.email)return unavailable('Native email');return native.email.send(message)}
    if(portal&&(message.channelId.startsWith('portal:')||!slack))return portal.send(message)
    if(slack)return slack.send(message)
    return unavailable('Communication channel')
  }}
  return { board:currentBoard, execution, communication, native }
}
