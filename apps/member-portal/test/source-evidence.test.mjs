import test from 'node:test'
import assert from 'node:assert/strict'
import {createMemberController,createMemberState} from '../public/app.js'
import {renderKnowledgeSources} from '../public/source-evidence.js'
test('expansion binds a source revision and discards context after the selected project changes',async()=>{
 let resolve;const request=new Promise(done=>resolve=done),calls=[]
 const controller=createMemberController({initial:{...createMemberState(),selectedProjectId:'pilot',projects:[{id:'pilot',capabilities:{read:true}}],access:{status:'connected'}},request:async path=>{calls.push(path);return request}})
 const pending=controller.openSource('a'.repeat(64),100,'revision-one')
 controller.update({selectedProjectId:'other',sourceContext:undefined});resolve({text:'Original project private text.'});await pending
 assert.equal(controller.getState().sourceContext,undefined);assert.match(calls[0],/offset=100&length=6000&version=revision-one/)
})
test('source context escapes provider content and shows pagination and separate import progress',()=>{
 const html=renderKnowledgeSources({sourceImports:[{name:'Notion handbook',status:'ready',retained:8,compiled:6,compiling:2,compilationFailed:0}],sourceContext:{sourceKey:'a'.repeat(64),title:'<script>Title</script>',text:'<img src=x onerror=alert(1)>',offset:0,end:6000,totalChars:8000,nextOffset:6000,version:'one'}})
 assert.match(html,/8 current sources · 6 compiled · 2 awaiting compilation/);assert.match(html,/Continue reading/);assert.match(html,/&lt;img/);assert.doesNotMatch(html,/<img|<script>/)
})
