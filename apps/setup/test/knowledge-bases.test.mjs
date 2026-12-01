import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {newKnowledgeBaseDraft,knowledgeBasePayload,editKnowledgeBaseDraft,knowledgeBaseDraft,renderKnowledgeBases,saveKnowledgeBase,NEW_KNOWLEDGE_BASE} from '../public/knowledge-bases.js'
import {createSetupState,dashboardNav,renderSetupHtml} from '../public/app.js'
import {PAGE_HELP,infoHelp,helpForField} from '../public/help.js'
const uuid='cc89a73d-8c6b-4b22-b869-46365bb401a6'
const draft=()=>({...newKnowledgeBaseDraft(),name:'Company Handbook',members:[{email:'Owner@example.test',role:'owner'}]})

test('a knowledge-base name generates a stable safe reference while existing references remain unchanged',()=>{
 const payload=knowledgeBasePayload(draft(),()=>uuid)
 assert.equal(payload.id,'company-handbook-cc89a73d8c6b4b22b86946365bb401a6');assert.equal(payload.kind,'space');assert.equal(payload.expectedRevision,0);assert.equal(payload.members[0].email,'owner@example.test')
 const existing={id:'original-space',name:'Old handbook',revision:7,members:payload.members},renamed={...newKnowledgeBaseDraft(existing),name:'Renamed handbook'}
 assert.equal(knowledgeBasePayload(renamed,()=>{throw new Error('Must preserve existing identity')}).id,'original-space');assert.equal(knowledgeBasePayload(renamed).expectedRevision,7)
 for(const name of ['知识资料库','🗂️','A'.repeat(500),'  Équipe équipe  '])assert.match(knowledgeBasePayload({...draft(),name},()=>uuid).id,/^[a-z0-9][a-z0-9_-]{0,79}$/)
})
test('email, duplicate membership and owner validation fail before any access is saved',()=>{
 for(const members of [[{email:'invalid',role:'owner'}],[{email:'a@example.test',role:'reader'}],[{email:'a@example.test',role:'owner'},{email:'A@example.test',role:'editor'}],[{email:'a@example.test',role:'admin'}],[]])assert.throws(()=>knowledgeBasePayload({...draft(),members},()=>uuid))
 assert.throws(()=>knowledgeBasePayload({...draft(),name:' '}))
})
test('adding a member preserves unsaved names and access without changing the live record or its revision',()=>{
 const live={id:'handbook',name:'Old handbook',revision:4,members:[{email:'owner@example.test',role:'owner'}]},model={...createSetupState(),live:{spaces:[live]}}
 let edited=editKnowledgeBaseDraft(model,'handbook',draft=>{draft.name='New handbook';draft.members.push({email:'reader@example.test',role:'reader'})})
 assert.equal(knowledgeBaseDraft(edited,'handbook').name,'New handbook');assert.equal(knowledgeBaseDraft(edited,'handbook').expectedRevision,4);assert.equal(live.members.length,1);assert.equal(live.name,'Old handbook')
 edited=editKnowledgeBaseDraft(edited,'handbook',draft=>draft.members.splice(1,1));assert.equal(knowledgeBaseDraft(edited,'handbook').name,'New handbook')
 edited=editKnowledgeBaseDraft(edited,NEW_KNOWLEDGE_BASE,draft=>draft.name='Unsaved new base');assert.equal(knowledgeBaseDraft(edited,NEW_KNOWLEDGE_BASE).name,'Unsaved new base')
})
test('the dashboard explains knowledge bases, shows email and role controls, and hides generated references under Advanced',()=>{
 const model={...createSetupState(),step:3,ui:{...createSetupState().ui,page:'knowledge-bases',knowledgeView:'shared',knowledgeAction:'create'}}
 assert.equal(dashboardNav(model).find(([id])=>id==='knowledge-bases')[1],'Knowledge bases')
 assert.doesNotMatch(renderSetupHtml({...model,ui:{...model.ui,knowledgeAction:'list'}}),/data-kb-name/)
 const html=renderSetupHtml(model)
 assert.match(html,/Knowledge base name/);assert.match(html,/type="email"/);assert.match(html,/data-kb-role="0"/);assert.match(html,/Advanced: reference ID/);assert.match(html,/Generated automatically/);assert.match(html,/aria-label="About Knowledge bases"/);assert.match(html,/data-kb-add/);assert.doesNotMatch(html,/Space ID|one email and role per line|<textarea/)
 const legacy=renderSetupHtml({...model,ui:{...model.ui,page:'spaces'}});assert.match(legacy,/New shared knowledge base/)
 const populated=renderKnowledgeBases({...model,ui:{...model.ui,knowledgeAction:'list'},live:{spaces:[{id:'existing',name:'<script>unsafe</script>',revision:1,members:[{email:'owner@example.test',role:'owner'}]}]}})
 assert.match(populated,/&lt;script&gt;unsafe/);assert.doesNotMatch(populated,/<script>/)
})
test('every dashboard destination has contextual help and helper markup escapes source text',()=>{
 for(const [id]of dashboardNav(createSetupState()))assert.ok(PAGE_HELP[id],id)
 const html=infoHelp('<img onerror=bad>','<script>bad</script>');assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>/);assert.match(html,/src="\/info.svg"/)
 assert.match(helpForField({dataset:{helpKey:'kb-id'}},'Reference'),/generates it automatically/)
 assert.match(helpForField({dataset:{helpKey:'kb-role'}},'Access role'),/Reader: read and ask questions/)
})
test('successful deployment progress clears after completion while active and failed operations remain visible',()=>{
 const model={...createSetupState(),step:3,operation:{type:'deploy',status:'succeeded',message:'Deployment trace',steps:[]},ui:{...createSetupState().ui,page:'knowledge-bases'}}
 assert.doesNotMatch(renderSetupHtml(model),/Operation progress/)
 assert.doesNotMatch(renderSetupHtml({...model,ui:{...model.ui,page:'deploy'}}),/Operation progress/)
 assert.match(renderSetupHtml({...model,busy:true,ui:{...model.ui,page:'deploy'}}),/Operation progress/)
 assert.match(renderSetupHtml({...model,operation:{...model.operation,status:'failed'}}),/Operation progress/)
})
test('uncertain saves reconcile the exact reference, revision and membership through real HTTP without duplicating a creation',async t=>{
 const saved=new Map();let writes=0,loseResponse=true
 const server=createServer(async(req,res)=>{
  if(req.method==='POST'){let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);writes++;saved.set(body.id,{...body,revision:body.expectedRevision+1});if(loseResponse){loseResponse=false;req.socket.destroy();return}res.end(JSON.stringify(saved.get(body.id)));return}
  res.setHeader('content-type','application/json');res.end(JSON.stringify({spaces:[...saved.values()]}))
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
 const request=async(path,options={})=>{const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:options.method??'GET',headers:{'content-type':'application/json'},body:options.body?JSON.stringify(options.body):undefined});return response.json()}
 const payload=knowledgeBasePayload(draft(),()=>uuid),result=await saveKnowledgeBase(request,payload)
 assert.equal(result.id,payload.id);assert.equal(result.revision,1);assert.equal(writes,1)
 await assert.rejects(saveKnowledgeBase(async(path)=>{if(path==='/spaces')throw new Error('revision changed');return{spaces:[{...result,revision:2,members:[{email:'other@example.test',role:'owner'}]}]}},payload),/revision changed/)
})
