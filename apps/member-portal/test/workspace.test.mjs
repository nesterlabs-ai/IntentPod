import test from 'node:test'
import assert from 'node:assert/strict'
import {createMemberClients} from '../clients.mjs'
import {createMemberState,mergeMemberState} from '../public/app.js'
import {renderWorkspace} from '../public/workspace.js'

test('native project access intersects current Pod membership and invitation without a Huly service',async()=>{
 const project={id:'studio',board:{provider:'pod',projectId:'studio',workspaceId:'intentpod'}},member={email:'owner@example.test',projectIds:['studio']};let allowed=true;const calls=[]
 const clients=createMemberClients({loadProjects:async()=>[project],loadConfig:async()=>({COORDINATOR_INTERNAL_URL:'http://fixture.test',COORDINATOR_INTERNAL_TOKEN:'synthetic-token'}),fetchClient:async(url,init)=>{calls.push(url);assert.match(url,/\/v1\/access$/);assert.equal(JSON.parse(init.body).email,member.email);return new Response(JSON.stringify({allowed}),{headers:{'content-type':'application/json'}})}})
 assert.deepEqual(await clients.allowedProjects(member),[project]);assert.deepEqual(await clients.allowedProjects({...member,projectIds:[]}),[]);allowed=false;assert.deepEqual(await clients.allowedProjects(member),[]);assert.ok(calls.every(url=>!url.includes('membership')))
})
test('board groups stable tasks and renders exact-run evidence and escaped shared discussion',()=>{
 const task={id:'task1',state:'running',currentScopeHash:'scope',scopes:[{hash:'scope',revision:1,scope:{title:'Build <website>',description:'Requirements',acceptanceCriteria:['Works']}}],clarifications:[],approvals:[],assignmentIds:['run1','run2']},model={...createMemberState(),selectedTaskId:'task1',features:[task],workspace:{canPropose:true,roster:[{id:'sarah',role:'developer',profile:'sarah',capacity:2,enabled:true,runs:[],blocked:[]}],attention:[{featureId:'task1',kind:'question',message:'Which page?'}],comments:[{featureId:'task1',scopeHash:'scope',actorId:'member:owner@example.test',body:'<script>alert(1)</script>'}],runs:[{id:'run1',featureId:'task1',generation:1,phase:'implementation',profile:'sarah',scopeHash:'scope',invalidatedAt:'2026-11-24T00:00:00Z'},{id:'run2',featureId:'task1',generation:2,phase:'implementation',profile:'sarah',scopeHash:'scope',result:{codeRevision:'b'.repeat(40),checks:[{name:'Check',passed:true,evidence:'Output'}],environment:'fixture',artifactUrls:['javascript:alert(1)']}}]}}
 const decisions=()=>'<p>Authorized decisions</p>'
 const board=renderWorkspace({...model,selectedTaskId:''},decisions)
 assert.match(board,/Project board/);assert.doesNotMatch(board,/id="attention"|id="agents"|id="task-detail"/)
 assert.equal((board.match(/class="task-card"/g)??[]).length,1)
 assert.match(renderWorkspace(model,decisions,'attention'),/Needs your attention/)
 assert.match(renderWorkspace(model,decisions,'agents'),/Agent roster/)
 const html=renderWorkspace(model,decisions)
 assert.match(html,/<section[^>]+id="task-panel-overview"[^>]*>[^]*?Authorized decisions[^]*?<\/section>/)
 for(const section of ['discussion','activity']){
  assert.match(html,new RegExp(`role="tab"[^>]+id="task-tab-${section}"[^>]+aria-controls="task-panel-${section}"[^>]+aria-selected="false"`))
  assert.match(html,new RegExp(`role="tabpanel"[^>]+id="task-panel-${section}"[^>]+hidden`))
 }
 for(const text of ['Execution history','Superseded','View committed changes','Authorized decisions'])assert.ok(html.includes(text),text)
 assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>|href="javascript:/)
 const cleared=mergeMemberState({...model,selectedProjectId:'studio'}, {projects:[],access:{status:'unavailable'}});assert.equal(cleared.workspace,undefined);assert.equal(cleared.codeChanges,undefined);assert.equal(cleared.selectedTaskId,'')
})

test('one card per deliverable combines plan phase, recorded decisions and native Hermes identity',()=>{
 const make=(id,state)=>({id,state,plan:{id:'p',phase:'Build',title:'Website'},currentScopeHash:'s',scopes:[{hash:'s',scope:{title:'A page'}}]})
 const model={features:[make('a','running'),make('b','awaiting_approval')],workspace:{tasks:[
  {id:'a',waitingOn:[],decision:{actorId:'member:owner@example.test',action:'Execution approved'},hermes:{taskId:'t_432',status:'running',observedAt:'2026-11-25T11:00:00Z'}},
  {id:'b',projectCardId:'t_wait',waitingOn:['a'],approvalStage:'go_ahead'}],runs:[{id:'run-a',generation:1,featureId:'a',phase:'implementation',profile:'sarah',scopeHash:'s',externalTaskId:'isolated-worker',hermesTaskId:'t_432',observedState:'running'}]}}
 const board=renderWorkspace(model,()=>'')
 assert.equal((board.match(/class="task-card"/g)??[]).length,2)
 for(const value of ['Build','Awaiting plan review','Hermes t_432 · running','Hermes t_wait'])assert.ok(board.includes(value),value)
 assert.doesNotMatch(board,/Go-ahead needed/)
 const list=renderWorkspace({...model,taskLayout:'list',taskFilter:'t_432'},()=>'')
 assert.match(list,/data-layout="list"/)
 assert.match(list,/data-task-layout="list" aria-pressed="true"/)
 assert.match(list,/data-open-task="a"/)
 assert.doesNotMatch(list,/data-open-task="b" aria-pressed=/)
 const active=renderWorkspace({...model,selectedTaskId:'a'},()=>'')
 for(const value of ['Execution approved · owner@example.test','Hermes task <code>t_432</code>'])assert.ok(active.includes(value),value)
 const waiting=renderWorkspace({...model,selectedTaskId:'b'},()=>'')
 for(const value of ['Waiting for 1 prerequisite task','Hermes t_wait · waiting for dispatch','Awaiting plan review'])assert.ok(waiting.includes(value),value)

})

test('board cards show recorded prerequisites, current workers, and project comments',()=>{
 const task={id:'delivery',title:'Publish the sign-up page',state:'awaiting_approval'}
 const record={id:task.id,queuedBy:'member:owner@example.test',dependencies:['design','review'],waitingOn:['review']}
 const workspace={tasks:[record],runs:[{featureId:task.id,profile:'old-worker',active:false}],comments:[]}
 const view=()=>renderWorkspace({features:[task],workspace},()=>'')
 assert.match(view(),/aria-label="Prerequisites accepted"/)
 assert.match(view(),/max="2" value="1"/)
 assert.doesNotMatch(view(),/class="card-owner"|class="card-comments"/)
 workspace.comments.push({featureId:task.id})
 workspace.runs.push({featureId:task.id,profile:'sarah',active:true})
 assert.match(view(),/title="Worker profile: Sarah"/)
 assert.match(view(),/class="card-comments"/)
 record.queuedBy=undefined
 assert.doesNotMatch(view(),/<progress/)
})

test('operator tools accept only the configured loopback published port when a separate public domain is used',async(t)=>{
 const {startMemberServer}=await import('../server.mjs'),{mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path'),{request}=await import('node:http'),directory=await mkdtemp(join(tmpdir(),'pod-workspace-host-')),token='synthetic-private-'+'x'.repeat(32)
 const portal=await startMemberServer({port:0,env:{MEMBER_PORTAL_STATE_DIRECTORY:directory,MEMBER_PORTAL_INTERNAL_TOKEN:token,MEMBER_PORTAL_PUBLIC_URL:'https://members.example.test',MEMBER_PORTAL_BROWSER_PORT:'45123'},clients:{projects:async()=>[]}})
 t.after(async()=>{await portal.close();await rm(directory,{recursive:true,force:true})})
 const call=host=>new Promise((resolve,reject)=>{const req=request('http://127.0.0.1:'+portal.port+'/api/operator/invitations',{headers:{host,authorization:'Bearer '+token}},res=>{res.resume();resolve(res.statusCode)});req.on('error',reject);req.end()})
 assert.equal(await call('127.0.0.1:45123'),200);assert.equal(await call('127.0.0.1:45124'),403);assert.equal(await call('attacker.example.test:45123'),403)
})

test('a lost workspace response retains the reviewed text and reuses its identity after repaint and refresh',async()=>{
 const {createMemberController}=await import('../public/app.js');let lose=true,counter=0;const sent=[],remote={member:{email:'owner@example.test'},projects:[{id:'studio',capabilities:{read:true}}],access:{status:'connected'},capabilities:{},connections:{}}
 const controller=createMemberController({initial:{...createMemberState(),...remote,selectedProjectId:'studio',features:[{id:'task',currentScopeHash:'scope'}]},nonce:()=>`stable-${++counter}`,request:async(path,options)=>{if(options?.method==='POST'){sent.push(options.body);if(lose){lose=false;throw new Error('response lost after commit')}return{id:'task'}}if(path==='/state')return remote;return{features:[{id:'task',currentScopeHash:'scope'}]}}})
 await assert.rejects(controller.submitWorkspace('comment',{body:'Reviewed context'},{featureId:'task',scopeHash:'scope'}),/response lost/)
 assert.equal(controller.getState().workspaceDrafts['comment:task:scope'].values.body,'Reviewed context');await controller.refresh();await controller.submitWorkspace('comment',{body:'Reviewed context'},{featureId:'task',scopeHash:'scope'})
 assert.equal(sent.length,2);assert.equal(sent[0].eventId,sent[1].eventId);assert.equal(counter,1);assert.deepEqual(controller.getState().workspaceDrafts,{})
})

test('a suggested check is editable and escaped and its verification belongs to the current scope',()=>{
 const task={id:'task1',state:'awaiting_approval',currentScopeHash:'scope',scopes:[{hash:'scope',revision:1,scope:{title:'Invoice totals',acceptanceCriteria:['Total matches']}}]}
 const item={featureId:'task1',scopeHash:'scope',projectCount:2,title:'Read tables',lesson:'Preserve rows </textarea><script>',outcome:'Missing totals',digest:'reviewed'}
 const lessons={suggestions:[item],uses:[]}
 const render=()=>renderWorkspace({...createMemberState(),selectedProjectId:'billing',selectedTaskId:task.id,features:[task],workspace:{lessons}},()=>'')
 const html=render()
 assert.match(html,/Suggested check/)
 assert.match(html,/Reported by 2 projects/)
 assert.match(html,/data-lesson-check="reviewed"/)
 assert.match(html,/name="criterion"[^>]*>[^<]*Preserve rows &lt;/)
 assert.doesNotMatch(html,/<script>/)
 lessons.suggestions=[]
 lessons.uses=[{...item,actorId:'owner',criterion:'Check every row'}]
 assert.match(render(),/Awaiting independent verification/)
 lessons.uses[0].verified={codeRevision:'abc123',actorId:'reviewer',evidence:'All <rows> verified'}
 assert.match(render(),/Independently verified by reviewer on <code>abc123<\/code>[^]*All &lt;rows&gt; verified/)
 task.currentScopeHash='new'
 assert.doesNotMatch(render(),/abc123|Check every row/)
})

test('a skipped lesson can be restored and retrying a lost response keeps the exact edited check',async()=>{
 const {createMemberController}=await import('../public/app.js')
 const task={id:'rows',state:'awaiting_approval',currentScopeHash:'v1',scopes:[{hash:'v1',scope:{title:'Invoice totals'}}]}
 const item={featureId:task.id,scopeHash:'v1',projectCount:1,title:'Read tables',lesson:'Preserve rows',digest:'reviewed'}
 const workspace={lessons:{suggestions:[item],uses:[]}}
 const remote={member:{email:'lead@example.test'},projects:[{id:'billing',capabilities:{read:true}}],access:{status:'connected'}}
 const initial={...createMemberState(),...remote,features:[task],selectedTaskId:task.id,selectedProjectId:'billing',workspace}
 const sent=[]
 const controller=createMemberController({initial,request:async(path,options)=>{
  if(path==='/state')return remote
  if(path==='/projects/billing/features')return {features:[task],workspace}
  sent.push({path,...options})
  if(sent.length===1)throw new Error('response lost')
  return {revision:2}
 }})
 const render=()=>renderWorkspace(controller.getState(),()=>'')
 const criterion='Compare rows on pages 1 & 2'
 controller.editLessonCheck(item.digest,criterion,true)
 assert.match(render(),/Show skipped suggestion/)
 assert.doesNotMatch(render(),/Suggested check|Add acceptance check/)
 controller.editLessonCheck(item.digest,criterion,false)
 const add=()=>controller.addLessonCheck('billing',task.id,item.digest,criterion)
 await assert.rejects(add(),/response lost/)
 await controller.refresh()
 assert.match(render(),/Compare rows on pages 1 &amp; 2/)
 await add()
 assert.deepEqual(sent[0],{path:'/projects/billing/tasks/rows/lesson-check',method:'POST',body:{digest:item.digest,criterion}})
 assert.deepEqual(sent[1],sent[0])
 assert.deepEqual(controller.getState().workspaceDrafts,{})
})
