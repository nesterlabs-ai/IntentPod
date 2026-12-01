import { parseSlackDeliveryInteraction, SlackCommunicationAdapter } from '@nester/communication'

export function createDeliveryInteractionRuntime(env: NodeJS.ProcessEnv, fetchClient: typeof fetch = fetch): {
  fast(payload: unknown): Promise<boolean>
  handle(payload: unknown): Promise<boolean>
} | undefined {
  const url=env.COORDINATOR_INTERNAL_URL, token=env.COORDINATOR_INTERNAL_TOKEN, teamId=env.SLACK_TEAM_ID
  if (!url && !token) return undefined
  if (!url || !token || !teamId || !env.SLACK_BOT_TOKEN) throw new Error('incomplete_delivery_interaction_configuration')
  const communication=SlackCommunicationAdapter.fromEnv(env)
  const call=async(path:string,body?:unknown):Promise<any>=>{
    const response=await fetchClient(`${url.replace(/\/+$/,'')}${path}`,{method:body===undefined?'GET':'POST',redirect:'error',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15_000)})
    if (!response.ok) throw new Error(`coordinator_interaction_${response.status}`)
    return response.json()
  }
  const verifyScope=async(input:NonNullable<ReturnType<typeof parseSlackDeliveryInteraction>>)=>{
    const feature=await call(`/v1/features/${encodeURIComponent(input.metadata.featureId)}`)
    const {projects}=await call('/v1/projects')
    const project=projects.find((item:{id:string})=>item.id===feature.projectId)
    if (feature.projectId!==input.metadata.projectId || feature.currentScopeHash!==input.metadata.scopeHash || project?.communication?.channelId!==input.channelId) throw new Error('delivery_interaction_scope_changed')
  }
  return {
    async fast(payload) {
      const input=parseSlackDeliveryInteraction(payload,{teamId})
      if (!input || input.kind!=='open_clarification') return false
      await communication.openClarification(input)
      return true
    },
    async handle(payload) {
      const input=parseSlackDeliveryInteraction(payload,{teamId})
      if (!input) return false
      if (input.kind==='open_clarification') throw new Error('clarification_trigger_expired')
      await verifyScope(input)
      const base=`/v1/features/${encodeURIComponent(input.metadata.featureId)}`
      if (input.kind==='approve') await call(`${base}/approve`,{actorId:input.actorId,scopeHash:input.metadata.scopeHash,interactionId:input.metadata.interactionId,expiresAt:input.metadata.expiresAt})
      else if (input.kind==='clarification') await call(`${base}/clarifications/${encodeURIComponent(input.metadata.interactionId)}/answer`,{actorId:input.actorId,scopeHash:input.metadata.scopeHash,answer:input.answer})
      else await call(`${base}/reject`,{actorId:input.actorId,scopeHash:input.metadata.scopeHash,reason:'Scope rejected in Slack'})
      return true
    }
  }
}
