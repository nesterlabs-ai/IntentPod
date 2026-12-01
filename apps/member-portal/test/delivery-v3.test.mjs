import test from 'node:test'
import assert from 'node:assert/strict'
import { renderTeamOperation,submitTeamOperation } from '../public/delivery.js'
import { createMemberState,mergeMemberState,createMemberController,renderMemberHtml } from '../public/app.js'
const model={...createMemberState(),member:{email:'reviewer@example.test'},selectedProjectId:'pilot',access:{status:'connected'},projects:[{id:'pilot',capabilities:{read:true}},{id:'second',capabilities:{read:true}}],features:[{id:'work',state:'blocked',currentScopeHash:'current-hash'}],impacts:[{id:'change',reason:'Invoice rule changed',featureIds:['work'],reconciled:{}}],improvements:[]}
test('reconciliation submits the currently reviewed scope and independent evaluation binds the member identity',async()=>{
 const calls=[],request=async(path,options)=>{calls.push({path,...options});return {ok:true}}
 await submitTeamOperation('reconcile',{impactId:'change',featureId:'work',reason:'Checked changed tax treatment'},model,request,'once')
 assert.equal(calls[0].body.scopeHash,'current-hash');assert.equal(calls[0].path,'/changes/change/reconcile')
 await submitTeamOperation('evaluate',{improvementId:'lesson',metric:'defects',baseline:'3',candidate:'0',environment:'replay',passed:'on',evidence:'https://example.test/evidence'},model,request,'evaluation')
 assert.equal(calls[1].body.evaluation.evaluatorId,'member:reviewer@example.test');assert.equal(calls[1].body.evaluation.passed,true)
})
test('customer operation renders only feedback and cannot reveal internal staffing or lesson sources',()=>{
 const html=renderTeamOperation({...model,customer:true,team:[{id:'internal-specialist-secret'}],improvements:[{proposal:'internal source quote'}],features:[{id:'released',state:'released',title:'Customer deliverable'}]})
 assert.match(html,/Customer deliverable/);assert.match(html,/data-team-operation="feedback"/);assert.doesNotMatch(html,/internal-specialist-secret|internal source quote|data-team-operation="iteration"/)
})
test('changing or losing project access clears retained internal knowledge even if the next fetch fails',async()=>{
 const initial={...model,memory:[{statement:'Private first project source'}],deliveryMetrics:{costMicros:100}}
 const changed=mergeMemberState(initial,{projects:[{id:'second'}],access:{status:'connected'}});assert.deepEqual(changed.memory,[])
 const controller=createMemberController({initial,request:async()=>{throw new Error('unavailable')}})
 await assert.rejects(controller.selectProject('second'));assert.deepEqual(controller.getState().memory,[]);assert.equal(controller.getState().deliveryMetrics,undefined)
})

test('wiki topics, source spans, proposed links and owner controls render escaped content',async()=>{
 const {renderWikiPages,submitWikiOperation}=await import('../public/delivery.js')
 const claim={id:'claim:1',status:'current',statement:'Receipt <script> is required.',span:{sourceId:'document:1',revision:'r1',start:0,end:30}}
 const wikiModel={...model,wikiCapabilities:{curate:true,write:true},wiki:{pages:[{id:'wiki:1',title:'Refunds <script>',revision:2,kind:'process',aliases:[],sections:[{heading:'Eligibility',claims:[claim]}],links:[{targetId:'wiki:1',kind:'depends_on',proposed:true}],history:[{revision:1,updatedAt:'2026-11-16',editorId:'owner'}]}]},knowledgeJobs:[{id:'job',status:'failed',sourceId:'document:1',sourceKey:'key',sourceRevision:'r1',errorCode:'model_unavailable'}]}
 const html=renderWikiPages(wikiModel)
 assert.match(html,/Refunds &lt;script&gt;/);assert.doesNotMatch(html,/<script>/);assert.match(html,/proposed depends on/);assert.match(html,/data-wiki-operation="retry"/);assert.match(html,/data-wiki-operation="edit"/);assert.match(html,/Withdraw source/)
 const calls=[];await submitWikiOperation(wikiModel,'edit',{pageId:'wiki:1',expectedRevision:'2',heading0:'Reviewed eligibility'},async(path,options)=>calls.push({path,...options}))
 assert.equal(calls[0].path,'/projects/pilot/wiki/edit');assert.deepEqual(calls[0].body.sections,[{heading:'Reviewed eligibility',claimIds:['claim:1']}]);assert.equal(calls[0].body.actorId,undefined)
 await assert.rejects(()=>submitWikiOperation(wikiModel,'restore',{pageId:'wiki:1',expectedRevision:'1',restoreRevision:'1'},async()=>{}),/Refresh/)
 const readerHtml=renderWikiPages({...wikiModel,wikiCapabilities:{write:false,curate:false},roles:{approve:false}})
 assert.doesNotMatch(readerHtml,/data-wiki-operation="(?:edit|retract|restore|resolve|retry)"/)
})

test('losing project access clears wiki pages and compilation metadata before a new fetch',async()=>{
 const initial={...model,wiki:{pages:[{title:'Private page'}]},knowledgeJobs:[{sourceId:'private-source'}],wikiCapabilities:{curate:true}}
 const changed=mergeMemberState(initial,{projects:[{id:'second'}],access:{status:'connected'}})
 assert.equal(changed.wiki,undefined);assert.deepEqual(changed.knowledgeJobs,[]);assert.equal(changed.wikiCapabilities,undefined)
 const controller=createMemberController({initial,request:async()=>{throw new Error('offline')}})
 await assert.rejects(controller.selectProject('second'));assert.equal(controller.getState().wiki,undefined)
})

test('Agents pairs each delivery measure with its value and keeps the intervention form usable',()=>{
 const workspace={roster:[],runs:[],tasks:[],attention:[],comments:[]}
 const metrics={accepted:0,seniorMinutes:65,memoryResolvedQuestions:3,totalQuestions:12,costMicros:17450000,escapedDefects:2}
 const agents=deliveryMetrics=>renderMemberHtml({...model,workspace,deliveryMetrics,
   projects:[{id:'pilot',capabilities:{read:true,development:true}}]},'agents')
 const html=agents(metrics)
 for(const [label,value] of [['Accepted outcomes','0'],['Time spent intervening','65 min'],['Questions resolved from memory','3 of 12'],['Reported model spend','$17.45'],['Escaped defects','2']]){
   assert.ok(html.includes(`<dt>${label}</dt><dd>${value}</dd>`),label)
 }
 for(const name of ['minutes','reason','notes'])assert.ok(html.includes(`name="${name}"`))
 assert.ok(agents({}).includes('<dt>Reported model spend</dt><dd>—</dd>'))
 assert.doesNotMatch(agents(undefined),/id="delivery-measures-heading"/)
})
