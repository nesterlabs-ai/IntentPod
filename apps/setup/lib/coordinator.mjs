import { SetupError, sanitizePublic } from './config.mjs'

export async function coordinatorRequest(env,path,body,{fetchClient=fetch}={}) {
  if(!/^\/v1\/(?:status|projects|spaces|connections)(?:\/[A-Za-z0-9_-]+(?:\/(?:discover|test|policy|setup-team))?)?$/.test(path)&&!/^\/v1\/source-imports(?:\/[A-Za-z0-9_-]+\/sync)?$/.test(path)&&!/^\/v1\/telegram\/(?:private-chats|project-chats|project-requests(?:\/[a-f0-9]{24}\/ready)?)$/.test(path))throw new SetupError('invalid_coordinator_route','Unsupported operator request.')
  const port=String(env.COORDINATOR_PORT??3500)
  if(!/^\d{1,5}$/.test(port)||Number(port)<1||Number(port)>65535)throw new SetupError('invalid_coordinator_port','The coordinator port is invalid.')
  let response
  try{response=await fetchClient(`http://127.0.0.1:${port}${path}`,{method:body===undefined?'GET':'POST',redirect:'error',headers:{authorization:`Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30000)})}catch{throw new SetupError('coordinator_unavailable','Start the core services before managing live integrations and projects.',503)}
  const raw=await response.text();if(Buffer.byteLength(raw)>2*1024*1024)throw new SetupError('coordinator_response_limit','The coordinator response exceeded the operator limit.',502)
  let result;try{result=JSON.parse(raw)}catch{throw new SetupError('coordinator_response','The coordinator returned invalid data.',502)}
  if(!response.ok)throw new SetupError('coordinator_rejected','The coordinator could not complete this request. Check the connection, mapping and project policy.',response.status>=400&&response.status<500?response.status:502)
  const secrets={...env,SOURCE_TOKEN:body?.token??'',...Object.fromEntries(Object.values(body?.headers??{}).map((value,index)=>[`CONNECTION_SECRET_${index}`,value]))}
  const scrub=value=>Array.isArray(value)?value.map(scrub):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>!['headers','token','accessToken','refreshToken','clientSecret','apiKey','password'].includes(key)).map(([key,item])=>[key,scrub(item)])):value
  let safe=sanitizePublic(scrub(result),secrets)
  // Connection credentials are not environment variables; redact their values even in provider descriptions.
  const values=[...Object.entries(body?.headers??{}).filter(([name])=>!['x-huly-url','x-huly-workspace'].includes(name.toLowerCase())).map(([,value])=>value),body?.token].filter(value=>typeof value==='string'&&value).flatMap(value=>[value,value.replace(/^(?:Bearer|Basic|Token)\s+/i,'')])
  const strip=value=>typeof value==='string'?values.reduce((text,secret)=>text.split(secret).join('[redacted]'),value):Array.isArray(value)?value.map(strip):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,strip(item)])):value
  return strip(safe)
}
