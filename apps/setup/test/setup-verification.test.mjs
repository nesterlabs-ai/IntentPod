import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,applyDraftChange} from '../public/app.js'
import {verifySetupConnections,verificationReceipt,canCreateVerifiedProject,verificationCurrent,meetingEmailReady,saveMeetingCalendarSelection} from '../public/setup-verification.js'
const ready=()=>({...createSetupState(),configRevision:7,fields:{NESTERAI_CAPABILITIES:'knowledge,development'},live:{available:true},checks:{models:{status:'connected'}},serviceStatus:{available:true,services:['coordinator','workflow-postgres','member-portal','hermes','hermes-bridge'].map(id=>({id,running:true}))},mcpConnections:[{id:'jira',revision:'r1',mappingConfigured:true}],connectionTests:{jira:{ready:true,connectionRevision:'r1'}}})

test('final verification runs actual read-check boundaries, continues after optional failures and never joins, dispatches or creates',async()=>{
 const model=ready(),calls=[],operations=[]
 model.fields={...model.fields,NESTERAI_CAPABILITIES:'knowledge,meetings,development',HERMES_BRIDGE_URL:'https://hermes.example.test',ATTENDEE_BASE_URL:'https://attendee.example.test',CALENDAR_ID:'cal_fixture',SLACK_TEAM_ID:'workspace'};model.secretFlags={ATTENDEE_API_KEY:true,SLACK_BOT_TOKEN:true}
 const results=await verifySetupConnections(model,{operation:async(path,body)=>{operations.push({path,body});assert.equal(path,'/connections/test')},request:async(path,options)=>{
  calls.push({path,options})
  if(path==='/state')return{checks:{models:{status:'connected'},attendee:{status:'connected'},slack:{status:'error'}}}
  if(path==='/mcp/connections/jira/test')return{ready:true}
  if(path==='/hermes/test')return{status:'connected'}
  if(path==='/calendar/calendars')return[{id:'cal_fixture',state:'disconnected',mailboxVerified:true}]
  if(path==='/runtime')return model.live
  if(path==='/services')return model.serviceStatus
  throw new Error(path)
 }})
 assert.equal(results.models.status,'passed');assert.equal(results.boards.status,'passed');assert.equal(results.hermes.status,'passed');assert.equal(results.attendee.status,'passed');assert.equal(results.invitation.status,'failed');assert.equal(results.slack.status,'failed');assert.equal(results.services.status,'passed')
 assert.deepEqual(operations.map(row=>row.body.kind),['models','attendee','slack'])
 assert.equal(calls.some(row=>/join|deploy|project$|calendar\/select|source-imports|assignment/.test(row.path)),false)
 assert.equal(results.boards.connections.jira.connectionRevision,'r1')
})
test('a saved address or old verification cannot unlock New project after changed configuration, access mapping or unhealthy core services',()=>{
 let model=ready();assert.equal(canCreateVerifiedProject(model),false)
 model.setupVerification=verificationReceipt(model,{models:{status:'passed'},boards:{status:'passed'},services:{status:'passed'}})
 assert.equal(canCreateVerifiedProject(model),true)
 assert.equal(canCreateVerifiedProject({...model,configRevision:8}),false)
 assert.equal(canCreateVerifiedProject(applyDraftChange(model,'HERMES_EXTERNAL_BRIDGE_TOKEN','fixture-new-key',true)),false)
 assert.equal(verificationCurrent({...model,mcpConnections:[{id:'jira',revision:'r2',mappingConfigured:true}]}),false)
 model.serviceStatus.services.find(row=>row.id==='member-portal').running=false
 assert.equal(canCreateVerifiedProject(model),false)
})
test('unmapped boards and failed model/provider probes cannot manufacture ready results',async()=>{
 const model=ready();model.mcpConnections[0].mappingConfigured=false
 const results=await verifySetupConnections(model,{operation:async()=>{throw new Error('fixture failure')},request:async path=>path==='/mcp/connections/jira/test'?{ready:true}:path==='/runtime'?model.live:model.serviceStatus})
 assert.equal(results.models.status,'failed');assert.equal(results.boards.status,'passed');assert.equal(results['board:jira'].status,'failed');assert.equal(canCreateVerifiedProject({...model,setupVerification:verificationReceipt(model,results)}),false)
})
test('calendar selection uses the verified endpoint with explicit scheduling consent and no client-supplied identity',async()=>{
 const model=ready();model.ui={...model.ui,selectedCalendarId:'cal_fixture',dedicatedAccountConfirmed:true,enableScheduling:true}
 const calls=[];await saveMeetingCalendarSelection(model,async(path,options)=>calls.push({path,options}))
 assert.deepEqual(calls,[{path:'/calendar/select',options:{method:'POST',body:{calendarId:'cal_fixture',dedicatedAccountConfirmed:true,enableScheduling:true}}}])
 await assert.rejects(saveMeetingCalendarSelection({...model,ui:{...model.ui,dedicatedAccountConfirmed:false}},async()=>{throw new Error('Must not request')}),/Confirm the dedicated/)
 const configured={...model,fields:{CALENDAR_ID:'cal_fixture',CALENDAR_ACCOUNT_EMAIL:'nesterai@example.test',CALENDAR_ACCOUNT_DEDICATED:'true',CALENDAR_SCHEDULING:'true'},checks:{attendee:{status:'connected'}}}
 assert.equal(meetingEmailReady(configured),true)
 configured.setupVerification=verificationReceipt(configured,{invitation:{status:'failed'}})
 assert.equal(meetingEmailReady(configured),false)
})
