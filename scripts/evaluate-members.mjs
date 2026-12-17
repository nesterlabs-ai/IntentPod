import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {randomBytes} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {PostgresWorkflowStore} from '@nester/workflow-store'
import {MemberPortalCommunicationAdapter} from '@nester/communication'
import {DeliveryCoordinator,createCoordinatorService} from '../services/coordinator/dist/src/index.js'
import {createMemberProjectLinkBoundary} from '../services/meeting-ingest/dist/src/member-project-link.js'
import {startMemberServer} from '../apps/member-portal/server.mjs'

const directory=await mkdtemp(join(tmpdir(),'nesterai-member-evaluation-'))
const secret=randomBytes(32).toString('hex'),authoritySecret=randomBytes(32).toString('hex')
const email='member@example.test',actor=`member:${email}`,granted=new Set([email]),tasks=new Map(),receipts=new Map(),bindings=new Map(),bots=[]
const project={id:'pilot',name:'Pilot',board:{provider:'huly',workspaceId:'workspace',projectId:'native-pilot'},repository:{url:'https://git.example.test/pilot.git',baseBranch:'main',baseRevision:'a'.repeat(40),workspacePath:'/workspaces/pilot'},execution:{profile:'sarah',maxRuntimeSeconds:120,maxRetries:2},communication:{provider:'portal',channelId:'portal:pilot'},approverIds:[actor],reviewerIds:[actor],releaseApproverIds:[actor],policyRevision:'1'}
const second={...project,id:'ledger',name:'Ledger',board:{...project.board,projectId:'native-ledger'},
  repository:{...project.repository,url:'https://git.example.test/ledger.git',workspacePath:'/workspaces/ledger'},
  communication:{provider:'portal',channelId:'portal:ledger'}}
const projectsFile=join(directory,'projects.json');await writeFile(projectsFile,JSON.stringify({projects:[project,second]}),{mode:0o600})
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${server.address().port}`))})
const close=server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)})
let boundary,portal,coordinatorServer,store,fixture,channel
const report={kind:'member-onboarding-connected-evaluation',externalSystems:'Local membership, board, lesson drafting, meeting capture, implementation and review fixtures with real PostgreSQL, coordinator, member server and encrypted member store.',startedAt:new Date().toISOString(),stages:[]}
try{
  fixture=createServer(async(req,res)=>{
    try{
      let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw||'{}');res.setHeader('content-type','application/json')
      if(req.url==='/v1/membership'){assert.equal(req.headers.authorization,`Bearer ${authoritySecret}`);res.end(JSON.stringify({found:granted.has(body.email),projectIds:granted.has(body.email)?['native-pilot','native-ledger']:[]}));return}
      if(req.url==='/v1/projects'){res.end(JSON.stringify({projects:[{projectId:'native-pilot',identifier:'PILOT',name:'Pilot'}]}));return}
      if(req.url==='/internal/member-project-link'){assert.equal(req.headers.authorization,`Bearer ${secret}`);res.end(JSON.stringify(await boundary.confirm(body)));return}
      if(req.url==='/api/v1/bots'&&req.method==='POST'){
        assert.equal(req.headers.authorization,'Token fixture-attendee-key')
        const context=JSON.parse(body.metadata.project_link_context);assert.equal(bindings.get(context.eventId),email)
        assert.equal(context.organizerEmail,undefined);assert.equal(context.attendees[0].email,email)
        const bot={id:`bot_${bots.length+1}`,deduplication_key:body.deduplication_key,...body};bots.push(bot);res.end(JSON.stringify(bot));return
      }
      if(req.url.startsWith('/api/v1/bots?')){res.end(JSON.stringify({results:bots}));return}
      res.writeHead(404).end('{}')
    }catch(error){res.writeHead(error.status??500).end(JSON.stringify({error:error.code??'fixture_failed'}))}
  })
  const fixtureUrl=await listen(fixture)
  boundary=createMemberProjectLinkBoundary({token:secret,authorityUrl:fixtureUrl,authoritySecret,projectsFile,workspaceId:'workspace',registry:{get:id=>id==='native-pilot'?{projectId:id,identifier:'PILOT',name:'Pilot',status:'confirmed',teamspaceId:'meetings',parentDocumentId:'notes'}:undefined,all:()=>[]},confirm:async input=>{const previous=bindings.get(input.eventId);if(previous&&previous!==input.email)throw Error('Conflicting binding');bindings.set(input.eventId,input.email);return {accepted:true,changed:!previous}}})
  const board={checkAccess:async({actorId})=>granted.has(actorId.replace(/^member:/,'')),getTask:async({taskId})=>structuredClone(tasks.get(taskId)??null),createTask:async({project,scope,correlationId})=>{if(!tasks.has(correlationId))tasks.set(correlationId,{id:correlationId,projectId:project.id,title:scope.title,description:scope.description,revision:'1',state:'awaiting_approval'});return structuredClone(tasks.get(correlationId))},addComment:async()=>{},updateTask:async({taskId,state})=>{const task=tasks.get(taskId);task.state=state;task.revision=String(Number(task.revision)+1);return structuredClone(task)}}
  const submitted=[]
  const execution={find:async id=>receipts.get(id)??null,submit:async assignment=>{submitted.push(assignment);const receipt={assignmentId:assignment.id,externalTaskId:`fixture:${assignment.id}`,state:'queued'};receipts.set(assignment.id,receipt);return receipt},status:async({assignmentId})=>({...receipts.get(assignmentId),state:'running'}),answer:async()=>{},control:async()=>({state:'paused'})}
  store=new PostgresWorkflowStore(process.env.DELIVERY_TEST_DATABASE_URL??'postgresql://nesterai:nesterai-local-test@127.0.0.1:55439/nesterai',`members-${randomBytes(8).toString('hex')}`);await store.migrate()
  const memoryCompiler={
    compile:async()=>[],select:async()=>[],
    completeJson:async(_system,{record})=>({lessons:record?.includes('fractional cents')?[{
      slug:'invoice-rounding',title:'Invoice totals and rounding',domain:'data',
      lesson:'Check the sum of rounded invoice lines against the exported total.',
      outcome:'Rounding fractional cents after summing caused incorrect invoice totals.'
    }]:[]})
  }
  const coordinator=new DeliveryCoordinator({store,board,execution,memoryCompiler,communication:{send:message=>channel.send(message)},planner:{plan:async input=>[{title:'Export totals',description:'Add the requested invoice totals export.',acceptanceCriteria:['Export includes the invoice total.'],sources:input.sources}]},retryDelayMs:0})
  await coordinator.registerProject(second)
  await coordinator.registerProject(project);coordinatorServer=createCoordinatorService({token:secret,coordinator});const coordinatorUrl=await listen(coordinatorServer)
  const env={MEMBER_PORTAL_INTERNAL_TOKEN:secret,MEMBER_PORTAL_STATE_DIRECTORY:join(directory,'members'),COORDINATOR_INTERNAL_URL:coordinatorUrl,COORDINATOR_INTERNAL_TOKEN:secret,KNOWLEDGE_AUTHORITY_URL:fixtureUrl,KNOWLEDGE_AUTHORITY_SECRET:authoritySecret,HULY_WORKSPACE:'workspace',NESTERAI_PROJECTS_FILE:projectsFile,ATTENDEE_BASE_URL:fixtureUrl,ATTENDEE_API_KEY:'fixture-attendee-key',MEETING_INGEST_INTERNAL_URL:fixtureUrl,MEMBER_MEETING_CAPTURE_ENABLED:'true'}
  portal=await startMemberServer({env,host:'127.0.0.1',port:0});channel=new MemberPortalCommunicationAdapter({baseUrl:portal.origin,token:secret})
  const operator=async(path,body)=>{const response=await fetch(`${portal.origin}/api/operator${path}`,{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${secret}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.ok(response.ok,`Operator ${path}: ${response.status}`);return response.json()}
  const invite=await operator('/invitations',{email,projectIds:['pilot','ledger'],expiresInHours:72})
  const invitation=new URL(invite.inviteUrl),token=new URLSearchParams(invitation.hash.slice(1)).get('invite')??new URLSearchParams(invitation.hash.slice(1)).get('token')
  assert.ok(token,'Invitation URL must contain its private bootstrap fragment')
  const exchange=await fetch(`${portal.origin}/api/member/session`,{method:'POST',headers:{origin:portal.origin,'content-type':'application/json'},body:JSON.stringify({invitationToken:token,token})})
  assert.equal(exchange.status,200);const session=await exchange.json(),cookie=exchange.headers.get('set-cookie').split(';')[0]
  const member=async(path,body,expected=200)=>{const response=await fetch(`${portal.origin}/api/member${path}`,{method:body===undefined?'GET':'POST',headers:{origin:portal.origin,cookie,'x-csrf-token':session.csrfToken,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert.equal(response.status,expected,`${path}: ${JSON.stringify(value)}`);return value}
  const initial=await member('/state');assert.equal(initial.projects.length,2);assert.equal(JSON.stringify(initial).includes(secret),false)
  await member('/connections/slack/request',{message:'Please review the workspace app.'},201);assert.equal((await member('/state')).requests[0].status,'pending');report.stages.push('member joins with no Slack or Google setup; progress persists while approval is pending')
  const payload={projectId:'pilot',title:'Planning',transcript:'Please export each invoice total.',nonce:'transcript-one',actorId:'operator'}
  await member('/transcripts',payload,202);await member('/transcripts',payload,202)
  for(let i=0;i<5;i++)await coordinator.process()
  const features=await member('/projects/pilot/features');assert.equal(features.features.length,1);assert.equal(tasks.size,1)
  assert.ok((await member('/state')).messages.some(message=>message.kind==='approval'));report.stages.push('transcript -> PostgreSQL custody -> proposal -> board fixture -> durable browser approval without Slack')
  const feature=features.features[0]
  await member(`/features/${encodeURIComponent(feature.id)}/approve`,{projectId:'pilot',scopeHash:feature.currentScopeHash},200)
  for(let i=0;i<4;i++)await coordinator.process()
  assert.equal(receipts.size,1);report.stages.push('member scope decision uses server-derived identity and reaches implementation fixture')
  // A recorded model response and synthetic deliveries exercise the actual portal and coordinator.
  await member('/lesson-sharing',{projectId:project.id,enabled:true})
  const deliver=async(run,codeRevision,decisions)=>coordinator.recordResult(run.featureId,{eventId:'result-'+run.id,result:{
    assignmentId:run.id,codeRevision,environment:'fixture',implementerId:'sarah',decisions,
    checks:[{name:'Export totals',passed:true,evidence:'Synthetic invoices exported.'}],limitations:[],artifactUrls:[]
  }})
  const accept=async(run,codeRevision,criteria,expected=200)=>member('/features/'+run.featureId+'/accept',{
    projectId:run.projectId,scopeHash:run.scopeHash,evidence:{codeRevision,environment:'review-fixture',criteria,summary:'Compared exported totals with fixture invoices.'}
  },expected)
  const firstRun=submitted[0],firstRevision='b'.repeat(40)
  await deliver(firstRun,firstRevision,[{topic:'Invoice rounding',tried:['Rounding after summing'],chosen:'Round each line',
    reason:'Summing fractional cents before rounding produced incorrect invoice totals.'}])
  const original={criterion:firstRun.scope.acceptanceCriteria[0],passed:true,evidence:'Invoice total column present.'}
  await accept(firstRun,firstRevision,[original])
  await coordinator.process()
  const [draft]=(await member('/projects/pilot/lessons')).drafts
  assert.equal(draft.state,'pending_review')
  const proposal=await member('/tasks',{projectId:second.id,eventId:'export',title:'Export invoice totals',
    description:'Include invoice totals in the report.',criteria:original.criterion},202)
  await coordinator.process()
  const boardView=async()=>(await member('/projects/ledger/features')).workspace
  assert.deepEqual((await boardView()).lessons.suggestions,[])
  await member('/lesson-drafts/'+encodeURIComponent(draft.id),{projectId:project.id,action:'publish'})
  const initialReview=await boardView(),[suggestion]=initialReview.lessons.suggestions
  assert.equal(suggestion.featureId,proposal.id)
  assert.equal(JSON.stringify(suggestion).includes(project.id),false)
  const path='/projects/ledger/tasks/'+proposal.id
  const criterion='Round half up per line.\nTwo lines of 1.005 must export a total of 2.02.'
  const check={criterion,digest:suggestion.digest}
  const revised=await member(path+'/lesson-check',check)
  assert.deepEqual(await member(path+'/lesson-check',check),revised)
  await member(path+'/start',{digest:initialReview.taskStarts[0].digest},409)
  assert.equal(submitted.length,1)
  await member(path+'/start',{digest:(await boardView()).taskStarts[0].digest})
  await coordinator.process()
  assert.equal(submitted.length,2)
  const run=submitted[1],revision='c'.repeat(40)
  assert.deepEqual(run.scope.acceptanceCriteria,[original.criterion,criterion])
  assert.equal(run.scopeHash,revised.scopeHash)
  await deliver(run,revision)
  await accept(run,revision,[original],409)
  const proof={criterion,passed:true,evidence:'Both rounded lines were 1.01 and the export showed 2.02.'}
  await accept(run,revision,[original,proof])
  const [use]=(await boardView()).lessons.uses
  assert.deepEqual(use.verified,{codeRevision:revision,actorId:actor,evidence:proof.evidence})
  report.lessonCheck={lesson:suggestion.title,originalChecks:firstRun.scope.acceptanceCriteria,
    revisedChecks:run.scope.acceptanceCriteria,scopeRevision:revised.revision,verification:use.verified}
  report.stages.push('published lesson from the first project revised a second proposal and required independent evidence for its approved check')
  const capture={projectId:'pilot',title:'Planning',meetingUrl:'https://meet.google.com/abc-defg-hij',nonce:'meeting-one',hostPermissionConfirmed:true}
  await member('/meetings',capture,202);await member('/meetings',capture,202);assert.equal(bots.length,1);assert.equal(bindings.size,1);report.stages.push('explicit meeting -> live project confirmation -> one remote bot; no calendar required')
  granted.delete(email);assert.equal((await member('/state')).projects.length,0)
  await member('/projects/pilot/features',undefined,403);await member('/meetings',{...capture,nonce:'meeting-revoked'},403);assert.equal(bots.length,1);report.stages.push('membership revocation immediately removes project data and blocks attendance')
  await operator(`/invitations/${invite.invitation.id}/revoke`,{});await member('/state',undefined,401);report.stages.push('invitation revocation invalidates accepted member sessions')
  report.passed=true;report.finishedAt=new Date().toISOString()
}finally{await portal?.close();if(coordinatorServer)await close(coordinatorServer);if(fixture)await close(fixture);await store?.close()}
const output=resolve(process.argv[2]??'.data/evidence/member-onboarding.json');await mkdir(resolve(output,'..'),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:report.passed,report:output,stages:report.stages.length}))
