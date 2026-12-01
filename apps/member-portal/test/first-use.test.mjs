import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createMemberStore,MemberError} from '../store.mjs'
import {createFirstUse,testDocument,testPhrase,codingEvidence} from '../first-use.mjs'
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'pod-first-use-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 const store=createMemberStore({directory});await store.initialize();const invitation=await store.createInvitation({email:'editor@example.test',projectIds:['pilot'],expiresAt:new Date(Date.now()+3600000).toISOString()}),{member}=await store.exchangeInvitation(invitation.token)
 const data={allowed:true,view:{sources:[],knowledgeJobs:[],features:[],reviewRuns:[]},posts:[],quoteValid:true,bot:null}
 const clients={requireProject:async(actor,id)=>{if(!data.allowed||id!=='pilot')throw new MemberError('project_access_denied','Access revoked.',403);return{id:'pilot',kind:'space'}},features:async()=>data.view,coordinator:async(path,body)=>{if(body)data.posts.push({path,body});if(path==='/v1/memory/sources'){data.source=body.source;return{queued:true}}if(path.includes('/sources/'))return{text:data.source.text,version:data.source.revision};if(path.endsWith('/answer'))return{status:'answered',answer:data.source.text,citations:[{source:data.source.id,revision:data.source.revision,quote:data.quoteValid?data.source.text:'A fabricated quote.'}]};return{}},inspectMeeting:async()=>data.bot}
 const options={store,clients,authorize:async()=>{if(!await store.getMember(member.id))throw new MemberError('member_access_expired','Access revoked.',401)},capabilities:['knowledge','meetings','development'],configurationFingerprint:'config-1'}
 return {directory,store,member,data,clients,options,flow:createFirstUse(options)}
}
test('knowledge testing requires completed compilation and an exact citation, persists across restart and invalidates withdrawn or revoked evidence',async t=>{
 const f=await fixture(t),run=await f.flow.start(f.member,{kind:'knowledge',projectId:'pilot',nonce:'test-one'})
 assert.equal((await f.flow.start(f.member,{kind:'knowledge',projectId:'pilot',nonce:'test-one'})).id,run.id)
 await f.flow.sample(f.member,run.id);await f.flow.sample(f.member,run.id)
 assert.equal(f.data.posts[0].body.eventId,f.data.posts[1].body.eventId);assert.equal(f.data.posts[0].body.actorId,'member:editor@example.test')
 const source={sourceKey:'a'.repeat(64),...testDocument(run),capturedAt:run.createdAt};f.data.view.sources=[source];f.data.view.knowledgeJobs=[{sourceKey:source.sourceKey,status:'pending'}]
 assert.equal((await f.flow.check(f.member,run.id,{passed:true})).passed,false)
 f.data.view.knowledgeJobs[0].status='completed';f.data.quoteValid=false
 assert.equal((await f.flow.check(f.member,run.id)).passed,false)
 f.data.quoteValid=true;assert.equal((await f.flow.check(f.member,run.id)).passed,true)
 const restarted=createMemberStore({directory:f.directory});await restarted.initialize();const flow=createFirstUse({...f.options,store:restarted})
 assert.equal((await flow.list(f.member))[0].status,'tested')
 assert.equal((await createFirstUse({...f.options,configurationFingerprint:'config-2'}).list(f.member))[0].status,'pending')
 f.data.view.sources=[];assert.equal((await flow.list(f.member))[0].status,'pending')
 f.data.allowed=false;assert.deepEqual(await flow.list(f.member),[]);await assert.rejects(flow.check(f.member,run.id),{code:'project_access_denied'})
})
test('a meeting test requires an owned recorder operation, ended provider transcript and compiled destination evidence with the spoken marker',async t=>{
 const f=await fixture(t),run=await f.flow.start(f.member,{kind:'meetings',projectId:'pilot',nonce:'meeting-test'}),phrase=testPhrase(run.id),source={id:'attendee:bot-fixture',sourceKey:'b'.repeat(64),revision:'recorded-1',kind:'meeting',capturedAt:run.createdAt}
 f.data.source={text:'Meeting notes: '+phrase,revision:'recorded-1'};f.data.view.sources=[source];f.data.view.knowledgeJobs=[{sourceKey:source.sourceKey,status:'completed'}]
 const operation=await f.store.beginOperation(f.member.id,'pilot','meeting-request','meeting',{});await f.store.finishOperation(operation.operation.id,{meetingId:'bot-fixture'})
 const input={sourceKey:source.sourceKey,meetingId:'bot-fixture'}
 assert.equal((await f.flow.check(f.member,run.id,input)).passed,false)
 f.data.bot={state:'ended',transcript:[{transcription:phrase}]};source.id='member-upload:manual';assert.equal((await f.flow.check(f.member,run.id,input)).passed,false)
 source.id='attendee:bot-fixture';assert.equal((await f.flow.check(f.member,run.id,input)).passed,true)
 assert.equal((await f.flow.check(f.member,run.id,{...input,meetingId:'foreign-bot'})).passed,false)
})
test('coding proof needs checks, independent review and uninvalidated acceptance of the exact current scope and delivered revision',()=>{
 const run={id:'a'.repeat(64),projectId:'pilot',createdAt:'2026-11-17T00:00:00Z'},feature={id:'feature',projectId:'pilot',createdAt:run.createdAt,currentScopeHash:'scope',scopes:[{hash:'scope',scope:{title:'Pod first-use '+run.id.slice(0,12)}}],assignmentIds:['assignment'],results:[{assignmentId:'assignment',codeRevision:'commit-1',checks:[{passed:true}]}],acceptances:[{scopeHash:'scope',codeRevision:'commit-1',criteria:[{passed:true}]}]},view={features:[feature],reviewRuns:[]}
 assert.equal(codingEvidence(view,run,'feature').passed,false)
 view.reviewRuns=[{featureId:'feature',scopeHash:'scope',codeRevision:'commit-1',state:'passed',role:'reviewer',report:{recommendation:'accept'}}]
 assert.equal(codingEvidence(view,run,'feature').passed,true)
 feature.acceptances[0].invalidatedAt=run.createdAt;assert.equal(codingEvidence(view,run,'feature').passed,false)
 delete feature.acceptances[0].invalidatedAt;view.reviewRuns[0].codeRevision='other-commit';assert.equal(codingEvidence(view,run,'feature').passed,false)
})
test('first-use runs cannot bypass capability selection, member ownership or coding-project requirements',async t=>{
 const f=await fixture(t)
 await assert.rejects(createFirstUse({...f.options,capabilities:['knowledge']}).start(f.member,{kind:'development',projectId:'pilot',nonce:'coding'}),{code:'capability_disabled'})
 await assert.rejects(f.flow.start(f.member,{kind:'development',projectId:'pilot',nonce:'coding'}),{code:'development_project_required'})
 await assert.rejects(f.flow.check(f.member,'0'.repeat(64),{passed:true}),{code:'test_not_found'})
 const run=await f.flow.start(f.member,{kind:'knowledge',projectId:'pilot',nonce:'only-a-proposal'})
 await assert.rejects(f.flow.propose(f.member,run.id),{code:'invalid_test'})
})

test('Sarah test proposals use the real coordinator boundary and do not approve or dispatch the requested change',async t=>{
 const f=await fixture(t),{fixture:coordinatorFixture}=await import('../../../services/coordinator/dist/test/gap-fixture.js'),runtime=await coordinatorFixture()
 f.clients.requireProject=async()=>runtime.project
 f.clients.coordinator=async(path,body)=>{assert.equal(path,'/v1/features');return runtime.c.propose(body)}
 const before=runtime.submitted.length,run=await f.flow.start(f.member,{kind:'development',projectId:'pilot',nonce:'real-proposal-boundary'})
 const proposal=await f.flow.propose(f.member,run.id);await runtime.c.process()
 assert.equal(proposal.projectId,'pilot');assert.equal(proposal.approvals.length,0);assert.equal(proposal.acceptances.length,0)
 assert.equal(proposal.scopes[0].scope.artifacts.length,2);assert.equal(runtime.submitted.length,before)
 assert.equal((await f.flow.propose(f.member,run.id)).id,proposal.id)
})
