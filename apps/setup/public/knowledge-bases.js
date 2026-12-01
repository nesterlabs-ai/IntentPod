import {infoHelp} from './help.js'
const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
export const NEW_KNOWLEDGE_BASE='$new'
export function newKnowledgeBaseDraft(record){return{id:record?.id??'',name:record?.name??'',expectedRevision:record?.revision??0,members:record?.members.map(member=>({...member}))??[{email:'',role:'owner'}]}}
export function knowledgeBaseDraft(model,key){return model.knowledgeBaseDrafts?.[key]??newKnowledgeBaseDraft((model.live?.spaces??[]).find(item=>item.id===key))}
export function editKnowledgeBaseDraft(model,key,edit){const draft=structuredClone(knowledgeBaseDraft(model,key));edit(draft);return{...model,knowledgeBaseDrafts:{...model.knowledgeBaseDrafts,[key]:draft}}}
export function knowledgeBasePayload(draft,generateId=()=>crypto.randomUUID()){
 const name=draft.name.trim();if(!name||name.length>500)throw new Error('Enter a knowledge-base name with at most 500 characters.')
 if(!Array.isArray(draft.members)||!draft.members.length||draft.members.length>1000)throw new Error('Add at least one member and an owner.')
 const members=draft.members.map(member=>{const email=member.email.trim().toLowerCase();if(!/^[^\s@:\u0000-\u001f]+@[^\s@:\u0000-\u001f]+\.[^\s@:\u0000-\u001f]+$/.test(email))throw new Error('Enter a complete email address for each member.');if(!['reader','editor','owner'].includes(member.role))throw new Error('Choose Owner, Editor or Reader for each member.');return{email,role:member.role}})
 if(new Set(members.map(member=>member.email)).size!==members.length)throw new Error('Each member email can appear only once.')
 if(!members.some(member=>member.role==='owner'))throw new Error('Keep at least one Owner for this knowledge base.')
 const prefix=name.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,40)||'knowledge-base'
 const id=draft.id||`${prefix}-${generateId().replace(/-/g,'')}`
 return{id,kind:'space',name,members,expectedRevision:draft.expectedRevision}
}
export async function saveKnowledgeBase(request,payload){
 try{return await request('/spaces',{method:'POST',body:payload})}
 catch(error){
  // A lost save response must be reconciled before another creation is attempted.
  const live=await request('/runtime').catch(()=>null),saved=live?.spaces?.find(item=>item.id===payload.id)
  const membership=members=>JSON.stringify([...members].map(item=>[item.email.toLowerCase(),item.role]).sort((a,b)=>a[0].localeCompare(b[0])))
  if(saved&&saved.revision===payload.expectedRevision+1&&saved.name===payload.name&&membership(saved.members)===membership(payload.members))return saved
  throw error
 }
}
export function renderKnowledgeBases(model){
 const records=model.live?.spaces??[]
 const form=(key,record)=>{
  const draft=knowledgeBaseDraft(model,key),prefix=`kb-${record?.id??'new'}`
  return `<form class="kb-form" data-knowledge-base-form="${h(key)}"><div class="field"><label for="${h(prefix)}-name">Knowledge base name</label><input id="${h(prefix)}-name" name="name" data-kb-name data-help-key="kb-name" value="${h(draft.name)}" required maxlength="500" placeholder="For example, Company Handbook" autocomplete="off"><small>A name your members will recognize.</small></div><fieldset class="kb-members"><legend>Members</legend>${infoHelp('Knowledge-base membership','Add the email people will use to sign in, then choose their access. Saving membership and creating their private invitation are separate steps. You can create invitations from Members after saving.')}<p class="field-hint">Add at least one owner. Invite these same emails from Members after saving.</p><div class="kb-member-list">${draft.members.map((member,index)=>`<div class="kb-member-row"><div class="field"><label for="${h(prefix)}-email-${index}">Email address</label><input id="${h(prefix)}-email-${index}" name="email-${index}" type="email" data-kb-email="${index}" data-help-key="kb-email" value="${h(member.email)}" placeholder="teammate@company.com" required autocomplete="off"></div><div class="field"><label for="${h(prefix)}-role-${index}">Access role</label><select id="${h(prefix)}-role-${index}" name="role-${index}" data-kb-role="${index}" data-help-key="kb-role">${['owner','editor','reader'].map(role=>`<option value="${role}" ${member.role===role?'selected':''}>${role[0].toUpperCase()+role.slice(1)}</option>`).join('')}</select></div><button class="button ghost small kb-remove" type="button" data-kb-remove="${index}" aria-label="Remove member ${index+1}" ${draft.members.length===1?'disabled':''}>Remove</button></div>`).join('')}</div><button class="button secondary small" type="button" data-kb-add>Add member</button></fieldset><details class="advanced kb-reference"><summary>Advanced: reference ID</summary><div class="field top-gap"><label for="${h(prefix)}-reference">Knowledge base reference</label><input id="${h(prefix)}-reference" data-help-key="kb-id" value="${h(draft.id)}" readonly placeholder="Generated automatically when you create this knowledge base"><small>Generated by Pod. It stays the same when the name changes.</small></div></details><div class="connection-actions"><button class="button primary" type="submit">${record?'Save name and members':'Create knowledge base'}</button>${record?'<button class="button secondary" type="button" data-nav="members">Invite members</button>':''}</div></form>`
 }
 if(model.ui?.knowledgeAction==='create')return `<section class="card"><div class="card-header"><div><h2 class="card-title">New shared knowledge base</h2><p class="card-subtitle">For shared documents such as a company handbook. Choose its name and members here.</p></div><button class="button ghost" type="button" data-kb-list>Back to shared knowledge bases</button></div>${form(NEW_KNOWLEDGE_BASE)}</section>`
 return `<section class="card"><div class="card-header"><div><h2 class="card-title">Shared knowledge bases</h2><p class="card-subtitle">Shared documents with their own member list. Create one when the knowledge belongs to a team rather than a board project.</p></div><button class="button primary" type="button" data-kb-new>New shared knowledge base</button></div>${records.length?`<div aria-label="Existing shared knowledge bases" class="kb-records">${records.map(record=>`<details class="kb-record"><summary><span>${h(record.name)}</span><span class="badge">${record.members.length} ${record.members.length===1?'member':'members'}</span></summary>${form(record.id,record)}</details>`).join('')}</div>`:'<p class="field-hint">No shared knowledge bases yet.</p>'}</section>`
}
