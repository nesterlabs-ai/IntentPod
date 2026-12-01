import {projectSourcePayload} from './project-source.js'
import {savedMobileRoutes,projectUpdateChoice} from './mobile-channels.js'
const STATES=['awaiting_approval','ready','running','blocked','in_review','accepted','released','pause_requested','paused','cancel_requested','cancelled']
export const MCP_CONTEXT_VARIABLES=['projectId','workspaceId','taskId','email','action','title','description','state','correlationId','scopeHash','body','expectedRevision','cursor','limit','assigneeId','dependencyTaskIds','iterationId','startsAt','endsAt']
/** Import the common HTTP mcpServers configuration without executing local commands. */
export function importMcpConfiguration(raw,empty,serverName=''){
 let config;try{config=JSON.parse(raw)}catch{throw new Error('Paste valid MCP connection JSON.')}
 if(!config||typeof config!=='object'||Array.isArray(config))throw new Error('Use an MCP server object or an mcpServers object.')
 let name=serverName.trim(),server=config
 if(config.mcpServers){const names=Object.keys(config.mcpServers);if(!name&&names.length===1)name=names[0];if(!name||!Object.hasOwn(config.mcpServers,name))throw new Error('Enter the server name to select one entry from mcpServers.');server=config.mcpServers[name]}
 if(!server||typeof server!=='object'||Array.isArray(server)||server.command||server.args||server.env)throw new Error('Pod connects to hosted HTTP MCP servers. Run a stdio server through an HTTP bridge first; local commands and environment settings are not executed.')
 if(server.type&&!['http','streamable-http','streamableHttp'].includes(server.type))throw new Error('Use an HTTP / Streamable HTTP MCP endpoint. Legacy SSE and stdio transports are not supported by this connection.')
 const url=server.url??server.endpoint
 if(typeof url!=='string')throw new Error('The MCP server needs a url.')
 let parsed;try{parsed=new URL(url)}catch{throw new Error('The MCP url is invalid.')}
 if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password||parsed.search||parsed.hash)throw new Error('Use an HTTP(S) MCP URL without embedded credentials, query or fragment.')
 const headers=server.headers??{}
 if(!headers||typeof headers!=='object'||Array.isArray(headers)||Object.values(headers).some(value=>typeof value!=='string'||/[\r\n\0]/.test(value)||/\$\{|\{\{/.test(value)))throw new Error('Use literal single-line header values. Environment placeholders must be resolved privately before importing.')
 const id=(name||empty.id||'board').toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)
 return{...empty,id:id||'board',name:name||empty.name||'Board MCP',endpoint:parsed.href,headers:JSON.stringify(headers,null,2),bearerToken:'',hulyToken:'',allowInsecureHttp:false}
}
export function updateToolArgument(tool,key,mode,literal='',type='string'){
  let args;try{args=JSON.parse(tool.arguments)}catch{throw new Error('Correct the advanced argument JSON before changing mapped fields.')}
  if(mode==='omit')delete args[key]
  else if(mode==='literal'){if(type==='number'||type==='integer'){if(literal===''||!Number.isFinite(Number(literal))||type==='integer'&&!Number.isInteger(Number(literal)))throw new Error('Enter a valid numeric argument.');args[key]=Number(literal)}else args[key]=type==='boolean'?literal==='true':literal}
  else{if(!MCP_CONTEXT_VARIABLES.includes(mode))throw new Error('Choose a supported context value.');args[key]=`{{${mode}}}`}
  return {...tool,arguments:JSON.stringify(args,null,2)}
}
export function restoreConnectionDraft(empty,saved){
  const mapping=saved.mapping??{}
  const tools={...empty.tools}
  for(const[key,value]of Object.entries(mapping.tools??{}))tools[key]={...value,name:value.name,arguments:JSON.stringify(value.arguments??{},null,2),resultPath:value.resultPath??''}
  return {...empty,...saved,headers:'',tools,task:{...empty.task,...mapping.task},project:{...empty.project,...mapping.project},access:{...empty.access,...mapping.access},comment:{...empty.comment,...mapping.comment},iteration:{id:'id',projectId:'projectId',title:'title',startsAt:'startsAt',endsAt:'endsAt',correlationId:'correlationId',...mapping.iteration},context:{id:'id',projectId:'projectId',revision:'revision',text:'text',...mapping.context},stateMap:{...saved.stateMap}}
}
export function connectionPayload(draft,mapped=false){
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(draft.id)||!draft.name?.trim()||!draft.endpoint?.trim())throw new Error('Choose a connection ID, name and MCP endpoint.')
  const payload={id:draft.id,name:draft.name.trim(),endpoint:draft.endpoint.trim(),allowInsecureHttp:draft.allowInsecureHttp===true}
  const headers={}
  if(draft.headers?.trim()){let advanced;try{advanced=JSON.parse(draft.headers)}catch{throw new Error('Connection headers must be a JSON object of header names and secret text values.')};if(!advanced||typeof advanced!=='object'||Array.isArray(advanced)||Object.values(advanced).some(value=>typeof value!=='string'||/[\r\n\0]/.test(value)))throw new Error('Connection headers must contain single-line text values.');Object.assign(headers,advanced)}
  if(draft.bearerToken?.trim())headers.Authorization=`Bearer ${draft.bearerToken.trim()}`
  for(const[field,header]of [['hulyUrl','x-huly-url'],['hulyWorkspace','x-huly-workspace'],['hulyToken','x-huly-token']])if(draft[field]?.trim())headers[header]=draft[field].trim()
  if(Object.keys(headers).length)payload.headers=headers
  if(mapped){
    const tools={}
    for(const [key,value]of Object.entries(draft.tools)){
      if(!value.name?.trim()){if(['findTasks','listComments','listContext','syncDelivery','createIteration','findIterations'].includes(key))continue;throw new Error(`Choose the ${key} tool from the discovered catalog.`)}
      let args;try{args=JSON.parse(value.arguments)}catch{throw new Error(`${key} arguments must be a JSON object.`)}
      if(!args||typeof args!=='object'||Array.isArray(args))throw new Error(`${key} arguments must be a JSON object.`)
      tools[key]={name:value.name,arguments:args,...(value.resultPath?{resultPath:value.resultPath}:{}),...(value.pagination?{pagination:value.pagination}:{})}
    }
    if(STATES.some(name=>!draft.stateMap[name]?.trim()))throw new Error('Map every delivery state to an exact status supported by your board.')
    const fields=group=>Object.fromEntries(Object.entries(group).filter(([,value])=>typeof value==='string'&&value.trim()))
    payload.mapping={tools,task:fields(draft.task),project:fields(draft.project),access:fields(draft.access),comment:fields(draft.comment??{})}
    if(tools.createIteration||tools.findIterations)payload.mapping.iteration=fields(draft.iteration??{})
    if(tools.listContext)payload.mapping.context=fields(draft.context??{id:'id',projectId:'projectId',revision:'revision',text:'text'})
    payload.stateMap={...draft.stateMap}
  }
  return payload
}
export async function saveMcpConnection(model,request,{mapped=false}={}){
  const payload=connectionPayload(model.connectionDraft,mapped)
  await request('/mcp/connections',{method:'POST',body:payload})
  const discovery=await request(`/mcp/connections/${payload.id}/discover`,{method:'POST',body:{}})
  const listing=await request('/mcp/connections')
  return {...model,mcpConnections:listing.connections??[],connectionTests:Object.fromEntries(Object.entries(model.connectionTests??{}).filter(([id])=>id!==payload.id)),discoveries:{...model.discoveries,[payload.id]:discovery},connectionDraft:{...model.connectionDraft,headers:'',bearerToken:'',hulyToken:''}}
}
export async function testMcpConnection(model,id,request){
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(id))throw new Error('Choose a saved connection.')
  const revision=model.mcpConnections?.find(connection=>connection.id===id)?.revision
  const result={...await request(`/mcp/connections/${id}/test`,{method:'POST',body:{}}),...(revision?{connectionRevision:revision}:{})}
  return {...model,connectionTests:{...model.connectionTests,[id]:result},discoveries:{...model.discoveries,[id]:{...model.discoveries[id],...(Array.isArray(result.projects)?{projects:result.projects}:{})}}}
}
export function selectedBoardProjects(model){return model.discoveries?.[model.projectDraft.connectionId]?.projects??[]}
export async function registerProject(model,{request,operation}){
  const choice=projectUpdateChoice(model),draft={...model.projectDraft,communicationProvider:choice.provider}
  if(choice.provider==='telegram'&&!choice.legacy){if(!choice.bot.connected)throw new Error('Verify your saved Telegram bot in Integrations before choosing it for updates.');if(!choice.chatId||!choice.chats.some(chat=>chat.chatId===choice.chatId))throw new Error('Choose your connected private Telegram chat.');draft.telegramChatId=choice.chatId}else delete draft.telegramChatId
  const native=draft.boardProvider==='pod'
  if(native){
    if(!draft.name?.trim())throw new Error('Give your project a name.')
    draft.name=draft.name.trim();draft.connectionId='';draft.workspaceId='intentpod'
    draft.id ||=draft.name.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)
    draft.boardProjectId=draft.id
  }else{
    const project=selectedBoardProjects(model).find(item=>item.id===draft.boardProjectId)
    if(!draft.connectionId||!project)throw new Error('Choose a saved MCP connection and one of its discovered projects.')
    draft.name=(typeof project.name==='string'?project.name.trim():'')||project.id
    draft.id ||=draft.name.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)
    if(model.connectionTests[draft.connectionId]?.ready!==true)throw new Error('Test this connection and finish its capability and access mapping before linking a project.')
    draft.workspaceId ||=project.workspaceId
    if(!draft.workspaceId)throw new Error('Enter the native workspace ID for the selected board project.')
  }
  if(!['portal','slack','telegram','whatsapp'].includes(draft.communicationProvider))throw new Error('Choose a supported project communication channel.')
  if(draft.communicationProvider==='portal')draft.channelId=`portal:${draft.id}`
  if(draft.telegramChatId)draft.channelId=`telegram:${draft.id}`
  else if(['telegram','whatsapp'].includes(draft.communicationProvider)){const route=savedMobileRoutes(model,draft.communicationProvider)[draft.channelId];if(!route||route.projectId!==draft.id)throw new Error('Choose a saved destination whose project reference matches this project.')}
  const actors=items=>items.map(value=>{const address=value.replace(/^member:/i,'').toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))throw new Error('Use invited email identities for project approvers and independent reviewers.');return `member:${address}`})
  if(native||draft.communicationProvider!=='slack'){draft.approverIds=actors(draft.approverIds);draft.reviewerIds=actors(draft.reviewerIds);draft.releaseApproverIds=actors(draft.releaseApproverIds.length?draft.releaseApproverIds:draft.approverIds)}
  if(native)draft.memberIds=[...new Set([...actors(draft.memberIds??[]),...draft.approverIds,...draft.reviewerIds,...draft.releaseApproverIds])]
  const source=projectSourcePayload(draft);delete draft.repository;delete draft.folder;Object.assign(draft,source)
  if(draft.reviewerIds.some(id=>id==='sarah'))throw new Error('Choose a human reviewer independent from Sarah.')
  await operation('/project',draft)
  const remote=await request('/state')
  if(!remote.projects?.some(project=>project.id===draft.id))throw new Error('Project registration did not return a saved project. Review the coordinator connection.')
  return {draft,remote}
}
