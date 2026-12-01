export function inactiveFoundationServices(profile,env={}){
  const selected=String(profile??env.NESTERAI_COMPOSE_PROFILES??'').split(',')
  if(selected.some(value=>!['','core','workspace','meetings','foundation','participation','isolation','models','development','slack'].includes(value)))return []
  const disabledDevelopment=env.NESTERAI_CAPABILITIES!==undefined&&!env.NESTERAI_CAPABILITIES.split(',').includes('development')?['hermes','hermes-bridge','execution-supervisor']:[]
  const disabledLive=[...disabledDevelopment,...(env.NESTERAI_MODEL_GATEWAY_ENABLED==='false'&&!selected.includes('models')?['model-gateway']:[]),...(env.LIVE_MEETING_ENABLED==='false'&&!selected.includes('participation')?['live-meeting']:[]),...(env.NESTERAI_ISOLATION_ENABLED==='false'&&!selected.includes('isolation')?['execution-supervisor']:[])]
  if(selected.includes('foundation'))return disabledLive
  if(selected.includes('workspace'))return [...disabledLive,...(env.SLACK_CONNECTOR_ENABLED==='true'?[]:['slack-connector']),'answering','foundation-init',...(env.MEMBER_MEETING_CAPTURE_ENABLED==='true'?[]:['meeting-ingest','member-meetings-init'])]
  return [...disabledLive,...(env.SLACK_CONNECTOR_ENABLED==='true'?[]:['slack-connector']),...(env.MEMBER_MEETING_CAPTURE_ENABLED==='true'||selected.includes('meetings')?[]:['meeting-ingest','member-meetings-init']),'answering','foundation-init','knowledge-authority']
}
