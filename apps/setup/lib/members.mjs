import { SetupError } from './config.mjs'

export async function memberOperatorRequest(env,path,body,{fetchClient=fetch}={}){
  if(!/^\/(?:state|first-use|invitations(?:\/[A-Za-z0-9_-]+\/revoke)?|requests(?:\/[A-Za-z0-9_-]+\/status)?|slack\/(?:start|installation))$/.test(path))throw new SetupError('invalid_member_path','Unsupported member management action.')
  if(!env.MEMBER_PORTAL_INTERNAL_TOKEN||env.MEMBER_PORTAL_INTERNAL_TOKEN.length<24)throw new SetupError('member_portal_unconfigured','Run setup again to initialize member access.',409)
  const origin=env.MEMBER_PORTAL_INTERNAL_URL??`http://127.0.0.1:${env.MEMBER_PORTAL_PORT??3510}`
  let base;try{base=new URL(origin)}catch{throw new SetupError('invalid_member_url','The member portal URL is invalid.')}
  if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.search||base.hash)throw new SetupError('invalid_member_url','The member portal URL must not contain credentials or queries.')
  let response
  try{response=await fetchClient(`${base.href.replace(/\/+$/,'')}/api/operator${path}`,{method:body===undefined?'GET':'POST',redirect:'error',headers:{authorization:`Bearer ${env.MEMBER_PORTAL_INTERNAL_TOKEN}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(20_000)})}catch{throw new SetupError('member_portal_unavailable','Start or deploy the member portal, then retry.',503)}
  if(!response.body)throw new SetupError('member_portal_unavailable','The member portal returned an empty response.',502)
  const reader=response.body.getReader(),chunks=[];let size=0
  try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>1_000_000)throw new SetupError('member_response_limit','The member portal response exceeded its limit.',502);chunks.push(part.value)}}finally{await reader.cancel().catch(()=>{})}
  let result;try{result=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new SetupError('invalid_member_response','The member portal returned an invalid response.',502)}
  if(!response.ok)throw new SetupError('member_action_failed',typeof result.message==='string'?result.message:'The member action could not be completed.',response.status)
  return result
}
