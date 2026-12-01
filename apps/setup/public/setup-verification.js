import {selectedCapabilities} from './setup-stages.js'
const connected=(model,kind)=>model.checks?.[kind]?.status==='connected'&&!model.dirtyKinds?.includes(kind)&&!(model.setupVerification?.configRevision===model.configRevision&&model.setupVerification?.results?.[kind]?.status==='failed')
export const serviceRunning=(model,id)=>Boolean(model.serviceStatus?.services?.some(row=>row.id===id&&row.running===true))
export function codingReady(model){return (model.fields.NESTERAI_CAPABILITIES??'knowledge,development').split(',').includes('development')&&model.live?.available===true&&(model.fields.HERMES_BRIDGE_URL?model.runtime?.externalHermesVerified===true&&connected(model,'hermes'):serviceRunning(model,'hermes')&&serviceRunning(model,'hermes-bridge'))&&connected(model,'models')}
export function boardReady(model){return model.live?.available===true&&['coordinator','member-portal','workflow-postgres'].every(id=>serviceRunning(model,id))||(model.mcpConnections??[]).some(connection=>{const test=model.connectionTests?.[connection.id];return connection.mappingConfigured&&test?.ready===true&&(!connection.revision||test.connectionRevision===connection.revision)})}
export function recorderReady(model){return connected(model,'attendee')&&Boolean(model.fields.MEETING_INGEST_PUBLIC_URL&&model.secretFlags.ATTENDEE_WEBHOOK_SECRET&&model.fields.ATTENDEE_WEBHOOK_CONFIGURED==='true')}
export function meetingReady(model){return (model.fields.NESTERAI_CAPABILITIES??'').split(',').includes('meetings')&&recorderReady(model)&&model.fields.MEMBER_MEETING_CAPTURE_ENABLED==='true'&&serviceRunning(model,'meeting-ingest')}
export function meetingEmailReady(model){return !(model.setupVerification?.configRevision===model.configRevision&&model.setupVerification?.results?.invitation?.status==='failed')&&connected(model,'attendee')&&Boolean(model.fields.CALENDAR_ID&&model.fields.CALENDAR_ACCOUNT_EMAIL&&model.fields.CALENDAR_ACCOUNT_DEDICATED==='true'&&model.fields.CALENDAR_SCHEDULING==='true')}
export async function saveMeetingCalendarSelection(model,request){
 const calendarId=model.ui.selectedCalendarId??model.fields.CALENDAR_ID
 if(!/^cal_[a-zA-Z0-9_-]+$/.test(calendarId??''))throw new Error('Connect or select NesterAI’s calendar first.')
 if(model.ui.enableScheduling&&!model.ui.dedicatedAccountConfirmed)throw new Error('Confirm the dedicated meeting account before enabling invitation attendance.')
 return request('/calendar/select',{method:'POST',body:{calendarId,dedicatedAccountConfirmed:model.ui.dedicatedAccountConfirmed===true,enableScheduling:model.ui.enableScheduling===true}})
}
export function setupChecks(model){const capabilities=selectedCapabilities(model),development=capabilities.includes('development'),meetings=capabilities.includes('meetings');return [
 {id:'knowledge',label:'Pod core and knowledge service',required:true,ready:model.live?.available===true&&['coordinator','member-portal','workflow-postgres'].every(id=>serviceRunning(model,id)),page:'deploy'},
 {id:'models',label:development?'NesterAI and Sarah’s AI accounts':'NesterAI AI account',required:true,ready:connected(model,'models'),page:'models'},
 {id:'coding',label:'Sarah and Hermes',required:true,ready:codingReady(model),page:'coding'},
 {id:'boards',label:'Included project board',required:true,ready:boardReady(model),integration:'boards'},
 {id:'meetings',label:'Meeting recorder and receiver',required:false,ready:meetingReady(model),integration:'attendee'},
 {id:'invitation',label:'NesterAI meeting invitation email',required:false,ready:meetingEmailReady(model),integration:'google'},
 {id:'integrations',label:'Optional project chat',required:false,ready:connected(model,'telegram')||connected(model,'whatsapp')||connected(model,'slack')&&model.fields.SLACK_CONNECTOR_ENABLED==='true'&&serviceRunning(model,'slack-connector'),integration:model.fields.TELEGRAM_NATIVE_ROUTES?'telegram':model.fields.WHATSAPP_NATIVE_ROUTES?'whatsapp':'slack'}
].filter(row=>!(['coding','boards'].includes(row.id)&&!development||['meetings','invitation'].includes(row.id)&&!meetings||row.id==='integrations'&&!development))}
const boardRevisions=model=>JSON.stringify((selectedCapabilities(model).includes('development')?model.mcpConnections??[]:[]).map(row=>[row.id,row.revision??'']).sort(([a],[b])=>a.localeCompare(b)))
export function verificationReceipt(model,results,checkedAt=new Date().toISOString()){return {checkedAt,configRevision:model.configRevision,boardRevisions:boardRevisions(model),results}}
export function verificationCurrent(model){const receipt=model.setupVerification;return Boolean(receipt&&receipt.configRevision===model.configRevision&&receipt.boardRevisions===boardRevisions(model)&&!Object.keys(model.dirtyFields??{}).length&&!Object.keys(model.secretDraft??{}).some(key=>model.secretDraft[key]))}
export function canCreateVerifiedProject(model){return selectedCapabilities(model).includes('development')&&verificationCurrent(model)&&setupChecks(model).filter(row=>row.required).every(row=>row.ready)&&model.setupVerification.results.models?.status==='passed'&&model.setupVerification.results.services?.status==='passed'&&model.setupVerification.results.boards?.status==='passed'}

export function canFinishVerifiedSetup(model){return verificationCurrent(model)&&setupChecks(model).filter(row=>row.required).every(row=>row.ready)&&model.setupVerification.results.models?.status==='passed'&&model.setupVerification.results.services?.status==='passed'&&(!selectedCapabilities(model).includes('development')||canCreateVerifiedProject(model))}

/** Read checks only: no membership changes, Slack joins, meetings or code jobs. */
export async function verifySetupConnections(model,{request,operation,onProgress=()=>{}}){
 const results={},run=async(id,action)=>{onProgress(id);try{results[id]={status:'passed',...await action()}}catch{results[id]={status:'failed'}}}
 await run('models',async()=>{await operation('/connections/test',{kind:'models'});const remote=await request('/state');if(remote.checks?.models?.status!=='connected')throw new Error('Model check failed.')})
 const boards={}
 for(const connection of selectedCapabilities(model).includes('development')?model.mcpConnections??[]:[]){boards[connection.id]={ready:false,connectionRevision:connection.revision};await run(`board:${connection.id}`,async()=>{const test=await request(`/mcp/connections/${encodeURIComponent(connection.id)}/test`,{method:'POST',body:{}});boards[connection.id]={...test,ready:test.ready===true&&connection.mappingConfigured===true,connectionRevision:connection.revision};if(!boards[connection.id].ready)throw new Error('Board check failed.')})}
 results.boards={status:'pending',connections:boards}
 if(selectedCapabilities(model).includes('development')&&model.fields.HERMES_BRIDGE_URL)await run('hermes',async()=>{const check=await request('/hermes/test',{method:'POST',body:{}});if(check.status!=='connected')throw new Error('Bridge check failed.')})
 if(selectedCapabilities(model).includes('meetings')&&model.fields.ATTENDEE_BASE_URL&&model.secretFlags.ATTENDEE_API_KEY)await run('attendee',async()=>{await operation('/connections/test',{kind:'attendee'});const remote=await request('/state');if(remote.checks?.attendee?.status!=='connected')throw new Error('Recorder check failed.')})
 if(selectedCapabilities(model).includes('meetings')&&model.fields.CALENDAR_ID)await run('invitation',async()=>{const response=await request('/calendar/calendars');const rows=Array.isArray(response)?response:response.calendars??[];const selected=rows.find(row=>row.id===model.fields.CALENDAR_ID);if(selected?.state!=='connected'||selected.mailboxVerified!==true)throw new Error('Calendar check failed.');return{calendarId:selected.id}})
 if(selectedCapabilities(model).includes('development')&&model.fields.SLACK_TEAM_ID&&model.secretFlags.SLACK_BOT_TOKEN)await run('slack',async()=>{await operation('/connections/test',{kind:'slack'});const remote=await request('/state');if(remote.checks?.slack?.status!=='connected')throw new Error('Slack check failed.')})
 for(const kind of selectedCapabilities(model).includes('development')?['telegram','whatsapp']:[]){if(model.fields[kind.toUpperCase()+'_NATIVE_ROUTES'])await run(kind,async()=>{await operation('/connections/test',{kind});const remote=await request('/state');if(remote.checks?.[kind]?.status!=='connected')throw new Error('Messaging connection check failed.')})}
 await run('services',async()=>{const [live,services]=await Promise.all([request('/runtime'),request('/services')]);if(!live.available||!services.available||!['coordinator','member-portal','workflow-postgres'].every(id=>serviceRunning({serviceStatus:services},id)))throw new Error('Pod is unavailable.');return{checkedAt:services.checkedAt}})
 results.boards={...results.boards,status:results.services?.status==='passed'?'passed':'failed',provider:'pod'}
 return results
}
