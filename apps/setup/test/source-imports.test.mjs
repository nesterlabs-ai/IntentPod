import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,renderSetupHtml} from '../public/app.js'
import {renderSourceImports,sourceDraft,sourcePayload,changeSourceKind} from '../public/source-imports.js'
test('Notion and board imports use existing destinations and distinguish import counts from wiki compilation',()=>{
 const model={...createSetupState(),step:3,live:{available:true,projects:[{id:'pilot',name:'Pilot'}],spaces:[{id:'handbook',name:'Handbook',kind:'space'}]},sourceImports:{imports:[{id:'jira',name:'Jira rationale',projectId:'pilot',kind:'board',status:'failed',errorCode:'source_mapping_required',retained:4,compiled:2,compiling:1,compilationFailed:1} ]},ui:{page:'integrations',integration:'notion'}}
 assert.match(renderSetupHtml(model),/Notion knowledge/)
 const html=renderSourceImports({...model,sourceDraft:sourceDraft({kind:'board'})},'board')
 assert.match(html,/Configure the board’s read-only listContext/);assert.match(html,/4 · 2 compiled · 1 awaiting compilation · 1 compilation failures/)
 assert.match(html,/<option value="pilot"/);assert.doesNotMatch(html,/<option value="handbook"/)
 assert.doesNotMatch(html,/data-project-field="name"/)
})
test('source setup accepts explicit Notion links and sends blank credentials as an omitted rotation',()=>{
 const draft=sourceDraft({id:'import',kind:'notion',revision:'saved',projectId:'handbook',actorId:'member:owner@example.test',pageIds:['a'.repeat(32)]})
 draft.pageIds='https://www.notion.so/Deployment-policy-'+ 'a'.repeat(32)
 const payload=sourcePayload(draft)
 assert.deepEqual(payload.pageIds,['a'.repeat(32)]);assert.equal(payload.actorId,'member:owner@example.test');assert.equal(payload.expectedRevision,'saved');assert.equal(payload.token,undefined)
 assert.throws(()=>sourcePayload({...draft,pageIds:'all pages'}),/valid Notion/)
})
test('untrusted source labels and status errors cannot become markup or provider diagnostics',()=>{
 const html=renderSourceImports({live:{projects:[]},sourceImports:{imports:[{id:'feed',name:'<script>secret</script>',kind:'http',projectId:'p',status:'failed',errorCode:'<img src=x>',retained:0,compiled:0,compiling:0,compilationFailed:0}]}})
 assert.doesNotMatch(html,/<script>|<img/);assert.match(html,/&lt;script&gt;/);assert.match(html,/import could not finish/)
})

test('changing providers clears credentials and source selections before any new provider request',()=>{
 const notion={...sourceDraft({kind:'notion',projectId:'handbook',actorId:'member:owner@example.test',pageIds:['a'.repeat(32)]}),token:'private-notion-token',repository:'old/repo'}
 const github=changeSourceKind(notion,'github_repository_prs'),payload=sourcePayload(github)
 assert.equal(github.token,'');assert.equal(github.pageIds,'');assert.equal(payload.token,undefined);assert.equal(payload.repository,undefined);assert.equal(payload.actorId,'member:owner@example.test')
})

test('the GitHub integration opens its repository import form and keeps provider choices within GitHub',()=>{
 const model={...createSetupState(),sourceDraft:sourceDraft({kind:'github_repository_prs'}),live:{projects:[{id:'pilot',name:'Pilot'}]},sourceImports:{imports:[]}}
 const html=renderSourceImports(model,'github')
 assert.match(html,/data-source-form/)
 assert.match(html,/data-source-field="repository"/)
 assert.match(html,/<option value="github_pr"/)
 assert.doesNotMatch(html,/<option value="notion"/)
})

test('repository documentation setup carries only the selected paths and branch, preserving write-only credentials',()=>{
 const draft=sourceDraft({kind:'github_repository_docs',repository:'team/product',projectId:'handbook',actorId:'member:owner@example.test',documentPaths:['README.md','docs/setup.md'],ref:'main'})
 const payload=sourcePayload(draft)
 assert.deepEqual(payload.documentPaths,['README.md','docs/setup.md']);assert.equal(payload.ref,'main');assert.equal(payload.token,undefined)
 const html=renderSourceImports({live:{spaces:[{id:'handbook',name:'Handbook',kind:'space'}]},sourceImports:{imports:[]},sourceDraft:draft},'github')
 assert.match(html,/Document paths/);assert.match(html,/code is not run/);assert.match(html,/data-source-field="ref"/)
})
