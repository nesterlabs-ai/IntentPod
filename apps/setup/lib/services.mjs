import {readFile, mkdir, realpath,lstat} from 'node:fs/promises'
import {join, sep} from 'node:path'
import {createHash} from 'node:crypto'
import {SetupError,writePrivate} from './config.mjs'

export const SERVICE_NAMES={
 'workflow-postgres':'Knowledge and workflow database',coordinator:'NesterAI',
 'member-portal':'Member portal',hermes:'Hermes gateway','hermes-bridge':'Sarah / Hermes bridge',
 'model-gateway':'Model gateway','execution-supervisor':'Private worker supervisor',
 'meeting-ingest':'Meeting capture','slack-connector':'Slack connector',
 'meeting-participant':'Live meeting participant','live-meeting':'Live meeting participation',answering:'Answering',
 'knowledge-authority':'Knowledge access service'
}
export function parseServiceStatus(raw){
 let rows;try{rows=JSON.parse(raw);if(!Array.isArray(rows))rows=[rows]}catch{try{rows=raw.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))}catch{throw new SetupError('service_status_invalid','Docker did not return service status.',502)}}
 return rows.filter(row=>typeof row.Service==='string').map(row=>{
  const running=row.State==='running'&&(!row.Health||row.Health==='healthy'),completed=['foundation-init','member-meetings-init'].includes(row.Service)&&row.State==='exited'&&row.ExitCode===0
  return{id:row.Service,name:SERVICE_NAMES[row.Service]??row.Service,state:completed?'completed':String(row.State??'unknown'),health:String(row.Health??''),running,ready:running||completed}
 })
}
const identityFields=project=>({id:project.id,board:project.board,repository:project.repository,profile:project.execution?.profile??'sarah'})
const sortedKeys=value=>Array.isArray(value)?value.map(sortedKeys):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sortedKeys(value[key])])):value
// Key order is not identity: the project registry may be rewritten with the same values in another order.
export const projectIdentity=project=>createHash('sha256').update(JSON.stringify(sortedKeys(identityFields(project)))).digest('hex')
// Records saved before identities ignored key order; accepted only while the registry keeps that order.
const legacyProjectIdentity=project=>createHash('sha256').update(JSON.stringify(identityFields(project))).digest('hex')
export async function projectSetupState(directory,projects){
 return Object.fromEntries(await Promise.all(projects.map(async project=>{
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(project.id))return[project.id,{status:'pending'}]
  let saved;try{saved=JSON.parse(await readFile(join(directory,'projects',project.id,'setup.json'),'utf8'))}catch{}
  return[project.id,saved&&[projectIdentity(project),legacyProjectIdentity(project)].includes(saved.identity)?saved:{status:'pending',projectId:project.id,knowledgeScope:project.id}]
 })))
}
export async function prepareProjectKnowledge(directory,project){
 if(!/^[A-Za-z0-9_-]{1,80}$/.test(project.id))throw new SetupError('invalid_project','Choose a registered project.')
 const base=await realpath(directory);let path=base
 for(const part of ['projects',project.id,'knowledge']){path=join(path,part);await mkdir(path,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error});const info=await lstat(path);if(info.isSymbolicLink()||!info.isDirectory()||!(await realpath(path)).startsWith(base+sep))throw new SetupError('invalid_project_directory','The project folder must stay inside this installation without symbolic links.',409)}
 // This folder is an operator inbox. Retained sources and compiled wiki stay in PostgreSQL.
 await writePrivate(join(path,'project.json'),JSON.stringify({projectId:project.id,board:project.board,retainedKnowledge:'Pod database',usage:'Files in this inbox must be uploaded through the member portal; they are not imported automatically.'},null,2)+'\n')
 return path
}

// Run inside the existing private bridge container; credentials never enter command arguments.
export const BRIDGE_PREPARE_SCRIPT=`import json,os,sys,urllib.request
request=urllib.request.Request('http://127.0.0.1:3400/v1/projects/'+sys.argv[1]+'/prepare',data=b'{}',headers={'Authorization':'Bearer '+os.environ['HERMES_BRIDGE_TOKEN'],'Content-Type':'application/json'})
with urllib.request.urlopen(request,timeout=60) as response: print(response.read().decode())`

export async function initializeProject({directory,project,env,execute,compose,dockerCommand='docker',fetchClient=fetch,step=async()=>{}}){
 await step('knowledge','Preparing the project knowledge folder.')
 const knowledgePath=await prepareProjectKnowledge(directory,project)
 await step('knowledge','Project knowledge folder is ready. Retained sources use current project membership.','complete')
 await step('hermes','Preparing this project’s Hermes Kanban board without dispatching work.')
 let result
 if(env.HERMES_BRIDGE_URL){
  const url=new URL(env.HERMES_BRIDGE_URL)
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new SetupError('invalid_bridge','The existing Hermes bridge URL is invalid.')
  const response=await fetchClient(`${url.href.replace(/\/$/,'')}/v1/projects/${project.id}/prepare`,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${env.HERMES_EXTERNAL_BRIDGE_TOKEN||env.HERMES_BRIDGE_TOKEN}`,'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(65000)})
  if(!response.ok)throw new SetupError('hermes_project_unavailable','Project registered. Its Hermes board still needs preparation; check the bridge and retry.',502)
  result=await response.json()
 }else{
  const output=await execute(dockerCommand,[...compose,'exec','-T','hermes-bridge','python3','-c',BRIDGE_PREPARE_SCRIPT,project.id],{timeoutMs:90000})
  try{result=JSON.parse(output.stdout)}catch{throw new SetupError('hermes_project_unverified','Project registered, but Hermes preparation could not be verified. Retry project preparation.',502)}
 }
 if(result?.projectId!==project.id||result.prepared!==true||typeof result.board!=='string'||!result.board)throw new SetupError('hermes_project_unverified','Hermes did not verify this project’s board.',502)
 const record={status:'ready',projectId:project.id,identity:projectIdentity(project),knowledgeScope:project.id,knowledgePath,hermes:{board:result.board,profile:result.profile},preparedAt:new Date().toISOString()}
 await writePrivate(join(directory,'projects',project.id,'setup.json'),JSON.stringify(record,null,2)+'\n')
 await step('hermes','Hermes board prepared. NesterAI coordinates this project; Sarah runs only approved assignments.','complete')
 return record
}
