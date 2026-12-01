import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { HulyMcpBoardAdapter, StreamableHttpMcpClient } from '@nester/board-mcp'
import { connectHuly } from '@nester/huly'

const args=process.argv.slice(2),at=args.indexOf('--desktop-config')
let endpoint=process.env.HULY_MCP_URL,headers={}
if(at>=0){
  const config=JSON.parse(await readFile(resolve(args[at+1]),'utf8'))
  const selected=Object.values(config.mcpServers??{}).find(value=>(value.args??[]).some(item=>typeof item==='string'&&item.includes('/mcp')&&item.startsWith('https://')))
  if(!selected)throw new Error('No hosted MCP configuration found')
  endpoint=selected.args.find(item=>typeof item==='string'&&item.startsWith('https://')&&item.includes('/mcp'))
  for(let index=0;index<selected.args.length;index++)if(selected.args[index]==='--header'){
    const value=selected.args[++index],separator=value.indexOf(':');headers[value.slice(0,separator).trim().toLowerCase()]=value.slice(separator+1).trim()
  }
}else{
  headers={authorization:`Bearer ${process.env.HULY_MCP_TOKEN??process.env.HULY_MCP_GATE_TOKEN??''}`,'x-huly-url':process.env.HULY_URL??'','x-huly-workspace':process.env.HULY_WORKSPACE??'','x-huly-token':process.env.HULY_TOKEN??''}
}
if(!endpoint)throw new Error('Configure the hosted MCP endpoint')
const client=new StreamableHttpMcpClient({endpoint,headers,allowedTools:['get_huly_context','get_version','list_projects','get_project','list_issues','get_issue','list_comments','get_document'],timeoutMs:30000})
const report={kind:'read-only-hosted-mcp-probe',endpointHost:new URL(endpoint).hostname}
const isRecord=value=>value&&typeof value==='object'&&!Array.isArray(value)
function unwrap(value,field){if(isRecord(value)&&field in value)return value[field];if(isRecord(value)&&'result'in value)return unwrap(value.result,field);return value}
function rows(value,field){const unwrapped=unwrap(value,field);return Array.isArray(unwrapped)?unwrapped:isRecord(unwrapped)&&Array.isArray(unwrapped.items)?unwrapped.items:[]}
try{
  const tools=await client.listTools();report.tools=tools.length
  const selected=tools.filter(tool=>['get_project','get_issue','list_issues','create_issue','update_issue','list_comments','add_comment','get_document'].includes(tool.name))
  report.schemas=selected.map(tool=>({name:tool.name,inputSchema:tool.inputSchema}))
  report.version=await client.call('get_version',{})
  const projectsResult=await client.call('list_projects',{})
  const projects=rows(projectsResult,'projects');report.projectCount=projects.length
  const first=projects[0]
  if(first){
    report.projectShape=Object.fromEntries(Object.entries(first).map(([key,value])=>[key,Array.isArray(value)?'array':typeof value]))
    const stable=first.id??first._id,identifier=first.identifier
    const project=stable??identifier
    const issues=rows(await client.call('list_issues',{project,limit:1}),'issues')
    report.issueSampleCount=issues.length
    if(issues[0]){
      const issue=issues[0]
      report.issueShape=Object.fromEntries(Object.entries(issue).map(([key,value])=>[key,Array.isArray(value)?'array':typeof value]))
      report.projectReference={matchesStable:stable!==undefined&&issue.project===stable,matchesIdentifier:identifier!==undefined&&issue.project===identifier,projectIdMatchesStable:stable!==undefined&&issue.projectId===stable}
      const detail=unwrap(await client.call('get_issue',{project,identifier:issue.id??issue._id??issue.identifier}),'issue')
      report.detailShape=isRecord(detail)?Object.fromEntries(Object.entries(detail).map(([key,value])=>[key,Array.isArray(value)?'array':typeof value])):typeof detail
      const envFileIndex=args.indexOf('--environment')
      if(envFileIndex>=0){
        report.stage='authority_configuration'
        const env=Object.fromEntries((await readFile(resolve(args[envFileIndex+1]),'utf8')).split('\n').map(line=>/^\s*([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)).filter(Boolean).map(match=>[match[1],match[2].trim().replace(/^(['"])(.*)\1$/,'$2')]))
        if(env.HULY_URL.replace(/\/+$/,'')!==headers['x-huly-url'].replace(/\/+$/,'')||env.HULY_WORKSPACE!==headers['x-huly-workspace'])throw new Error('Authority and MCP workspace do not match')
        report.stage='authority_connection'
        // The upstream SDK accepts the same account token as the hosted MCP.
        const authority=await connectHuly(env.HULY_URL,{token:headers['x-huly-token'],workspace:env.HULY_WORKSPACE})
        let projectRows
        try{projectRows=await authority.findAll('tracker:class:Project',{identifier})}finally{await authority.close()}
        report.stage='project_identity'
        if(projectRows.length!==1)throw new Error('Project identity could not be reconciled')
        const project={id:'probe',board:{provider:'huly',workspaceId:env.HULY_WORKSPACE,projectId:projectRows[0]._id}}
        const adapter=new HulyMcpBoardAdapter({endpoint,hulyUrl:env.HULY_URL,workspace:env.HULY_WORKSPACE,endpointToken:headers.authorization.replace(/^Bearer\s+/i,''),accountToken:headers['x-huly-token'],mutationJournalDirectory:'.data/evidence/probe-journal'},undefined,{resolveProjectIdentifier:async()=>identifier})
        report.stage='adapter_read'
        const task=await adapter.getTask({project,taskId:detail.issueId??detail.identifier})
        report.adapterReadPassed=Boolean(task&&task.id&&task.projectId==='probe'&&task.revision)
        if(!report.adapterReadPassed)throw new Error('Board adapter did not verify the native issue response')
      }
    }
  }
  report.passed=true
}catch(error){report.passed=false;report.errorCode=error.code??error.name;process.exitCode=1}
await mkdir('.data/evidence',{recursive:true})
await writeFile('.data/evidence/hosted-mcp-probe.json',JSON.stringify(report,null,2)+'\n',{mode:0o600})
console.log(JSON.stringify({...report,schemas:report.schemas?.map(tool=>({name:tool.name,fields:Object.keys(tool.inputSchema.properties??{}),required:tool.inputSchema.required}))},null,2))
