import {renderSourceContext,renderSourceImports} from './source-evidence.js'
import {priorWorkAvailable,renderPriorDrawer,renderPriorReply} from './prior-work.js'
const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
const when=value=>value?new Date(value).toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'}):''
const sentence=value=>{const text=String(value??'').replace(/[-_]+/g,' ').trim();return text.charAt(0).toUpperCase()+text.slice(1)}
const hidden=(name,value)=>`<input type="hidden" name="${h(name)}" value="${h(value)}">`
const kinds={document:'Document',meeting:'Meeting',pull_request:'Pull request',incident:'Incident report',feedback:'Customer feedback',analytics:'Measurement',code:'Code',verification:'Verification',operation:'Operation'}
const claimStatus={contested:['warn','Sources disagree'],proposed:['','Proposed'],unresolved:['warn','Unresolved'],superseded:['','Replaced'],historical:['','Historical'],stale:['warn','Out of date']}

function sourceTitle(model,sourceId){return (model.sources??[]).find(source=>source.id===sourceId)?.title??sourceId}
/** Opens the existing original-source viewer a little before the cited span. */
function readButton(sourceKey,start,revision,label='Read in source'){
  return sourceKey?`<button class="prior-link" type="button" data-source-key="${h(sourceKey)}" data-source-offset="${Math.max(0,Number(start??0)-1500)}"${revision?` data-source-version="${h(revision)}"`:''}>${h(label)}</button>`:''
}

function permissions(model){
  const selected=model.projects.find(project=>project.id===model.selectedProjectId)
  return {selected,curate:!model.customer&&!!(model.wikiCapabilities?.curate||model.roles?.approve),write:!model.customer&&!!(model.wikiCapabilities?.write||selected?.capabilities?.source)}
}

function projectReply(model,message,checked){
  const answer=message.result
  const quotes=(answer.citations??[]).map(item=>`<figure class="prior-quote"><blockquote>${h(item.quote)}</blockquote><figcaption>From <strong>${h(sourceTitle(model,item.source))}</strong> ${readButton(item.sourceKey,item.start,item.revision)}</figcaption></figure>`).join('')
  const offer=priorWorkAvailable(model)&&!checked?`<div class="kn-followup"><button class="button small${answer.status==='answered'?'':' primary'}" type="button" data-check-prior data-question="${h(message.question)}">${answer.status==='answered'?'Check previous projects too':'Check previous projects'}</button></div>`:''
  return answer.status==='answered'?`<p>Here is what ${h(message.projectName)} has recorded:</p>${quotes}${offer}`
    :`<p>${h(message.projectName)} has nothing recorded about this yet.${priorWorkAvailable(model)&&!checked?' Another project may have dealt with it.':''}</p>${offer}`
}

/** A conversation: questions keep their context across follow-ups and project switches. */
function renderThread(model,name){
  const thread=model.knowledgeThread??[],topics=(model.wiki?.pages??[]).slice(0,3)
  const bot=(label,body)=>`<div class="kn-msg bot"><span class="kn-avatar" aria-hidden="true">N</span><div class="kn-bubble"><p class="kn-msg-meta">${label}</p>${body}</div></div>`
  if(!thread.length)return bot('NesterAI',`<p>Ask me what your team has recorded in <strong>${h(name)}</strong>. I quote the passage each answer comes from.${priorWorkAvailable(model)?' If this project has not dealt with something, I can check your previous projects.':''}</p>${topics.length?`<div class="kn-suggestions">${topics.map(page=>`<button class="kn-suggestion" type="button" data-suggest="${h(`What do we know about ${sentence(page.title).toLowerCase()}?`)}">What do we know about ${h(sentence(page.title).toLowerCase())}?</button>`).join('')}</div>`:''}`)
  return thread.map((message,index)=>{
    if(message.role==='user')return `<div class="kn-msg user"><div class="kn-bubble">${message.followUp?'Check my previous projects too':h(message.question)}</div><p class="kn-msg-meta">${message.scope==='all'?'Searching all my projects':`Asking ${h(message.projectName)}`}</p></div>`
    if(message.role==='project'){const checked=thread.slice(index+1).some(item=>item.role==='prior'&&item.question===message.question);return bot(`From ${h(message.projectName)}`,projectReply(model,message,checked))}
    const answered=[...thread.slice(0,index)].reverse().find(item=>item.role==='project'&&item.question===message.question)
    return bot('From all your projects',renderPriorReply(message.result,{currentProjectId:model.selectedProjectId,shownClaimIds:(answered?.result.citations??[]).map(item=>item.id)}))
  }).join('')+(model.busy&&thread.at(-1)?.role==='user'?bot('NesterAI','<p class="kn-typing" aria-label="Searching">Searching<span>.</span><span>.</span><span>.</span></p>'):'')
}

function renderComposer(model,name){
  const prior=priorWorkAvailable(model),scope=model.knowledgeScope==='all'&&prior?'all':'project'
  return `<form data-ask-knowledge class="kn-composer">
${prior?`<div class="kn-scope" role="radiogroup" aria-label="Search in"><span class="kn-scope-label">Search in</span><label><input type="radio" name="scope" value="project" ${scope==='project'?'checked':''}> This project</label><label><input type="radio" name="scope" value="all" ${scope==='all'?'checked':''}> All my projects</label></div>`:''}
<div class="kn-composer-row"><label class="visually-hidden" for="knowledge-question">Your question</label><input id="knowledge-question" name="question" required maxlength="4000" autocomplete="off" placeholder="${scope==='all'?'Ask across all your projects…':`Ask about ${h(name)}…`}"><button class="button primary">Send</button></div>
</form>`
}

function renderTopic(model,page,curate,titles){
  const claim=item=>{const [tone,label]=claimStatus[item.status]??[]
    return `<li class="kn-fact"><p>${h(item.statement)}${label?` <span class="badge ${tone}">${h(label)}</span>`:''}</p><p class="kn-from">From ${h(sourceTitle(model,item.span.sourceId))} ${readButton(item.sourceKey,item.span.start,item.span.revision)}</p>${curate&&item.status==='contested'?`<details class="kn-resolve"><summary>Resolve this disagreement</summary><form data-wiki-operation="resolve">${hidden('pageId',page.id)}${hidden('expectedRevision',page.revision)}${hidden('keepClaimId',item.id)}<label>Why is this the correct statement?<input name="reason" required maxlength="2000"></label><button class="button small">Keep this statement and replace the others</button></form></details>`:''}</li>`}
  const changes=revision=>revision.changes?`<details><summary>What changed in this version</summary>${revision.changes.added.map(item=>`<p>Added</p><blockquote>${h(item.statement)}</blockquote>`).join('')}${revision.changes.removed.map(item=>`<p>Removed</p><blockquote>${h(item.statement)}</blockquote>`).join('')}<p>${revision.changes.organizationChanged?'The page layout changed.':'The page layout is unchanged.'}</p></details>`:''
  return `<article id="${h(page.id)}" class="kn-topic">
<h3>${h(sentence(page.title))}</h3>${page.aliases?.length?`<p class="kn-from">Also called ${h(page.aliases.join(', '))}</p>`:''}
${page.sections.map(section=>`<section>${page.sections.length>1||section.heading!==page.title?`<h4>${h(section.heading)}</h4>`:''}<ul class="kn-facts">${section.claims.map(claim).join('')}</ul></section>`).join('')}
${page.links?.length?`<p class="kn-from">Related topics: ${page.links.map(link=>`<a href="#${h(link.targetId)}">${h(titles.get(link.targetId))}</a> (${link.proposed?'proposed ':''}${h(link.kind.replaceAll('_',' '))})`).join(' · ')}</p>`:''}
<details class="kn-manage"><summary>Page history${curate?' and layout':''}</summary>${page.history?.map(revision=>`<p>Version ${h(revision.revision)} · ${h(when(revision.updatedAt))} · ${h(String(revision.editorId??'').replace(/^member:/,''))}</p>${changes(revision)}${curate?`<form data-wiki-operation="restore">${hidden('pageId',page.id)}${hidden('expectedRevision',page.revision)}${hidden('restoreRevision',revision.revision)}<button class="button small">Restore this layout using current evidence</button></form>`:''}`).join('')||'<p>This is the first version of this page.</p>'}${curate?`<form data-wiki-operation="edit">${hidden('pageId',page.id)}${hidden('expectedRevision',page.revision)}${page.sections.map((section,index)=>`<label>Section ${index+1} heading<input name="heading${index}" value="${h(section.heading)}" required maxlength="160"></label>`).join('')}<button class="button small">Save section headings</button></form>`:''}</details>
</article>`
}

/** Topics built from the project's sources, followed by any processing problems. */
export function renderWikiPages(model){
  const pages=model.wiki?.pages??[],{curate,write}=permissions(model),titles=new Map(pages.map(page=>[page.id,page.title]))
  const topics=pages.length?`${pages.length>1?`<nav class="kn-topic-nav" aria-label="Topics">${pages.map(page=>`<a href="#knowledge/${encodeURIComponent(page.id)}">${h(sentence(page.title))}</a>`).join('')}</nav>`:''}${pages.map(page=>renderTopic(model,page,curate,titles)).join('')}`
    :`<p class="kn-none">Nothing has been recorded here yet.${write?' Add a document below to get started.':''}</p>`
  return topics+renderProcessing(model,{curate,write})
}

function renderProcessing(model,{curate,write}){
  const jobs=model.knowledgeJobs??[],busy=jobs.filter(job=>['pending','processing'].includes(job.status)),problems=jobs.filter(job=>!['pending','processing','completed'].includes(job.status))
  const message=code=>code==='wiki_source_too_dense'?'Split this source into smaller documents.':['source_authority_changed','space_access_denied','not_authorized'].includes(code)?'Someone who can still add documents must retry it.':code?'Processing could not finish. Retry when the model is available.':''
  const row=job=>`<li><strong>${h(sourceTitle(model,job.sourceId)??'Withdrawn source')}</strong> · ${h(job.status)}${job.errorCode?` · ${h(message(job.errorCode))}`:''}${write&&['pending','failed','cancelled'].includes(job.status)&&job.sourceId?`<form data-wiki-operation="retry">${hidden('jobId',job.id)}<button class="button small">Retry</button></form>`:''}${curate&&job.sourceId?`<details><summary>Withdraw this source</summary><form data-wiki-operation="retract">${hidden('sourceKey',job.sourceKey)}<label>Why are you withdrawing it? All its versions will be removed.<input name="reason" required maxlength="2000"></label><button class="button small">Withdraw source</button></form></details>`:''}</li>`
  return `${busy.length?`<p class="notice info kn-busy">${busy.length===1?'1 document is':`${busy.length} documents are`} still being processed. Refresh in a minute to see new topics.</p>`:''}${problems.length||(curate&&jobs.length)?`<details class="kn-manage" ${problems.length?'open':''}><summary>${problems.length?`${problems.length} document${problems.length===1?'':'s'} could not be processed`:'Processed documents'}</summary><ul class="kn-jobs">${(problems.length?problems:jobs).map(row).join('')}</ul></details>`:''}`
}

function renderSources(model){
  const sources=model.sources??[],{write}=permissions(model),canAdd=write&&!model.customer
  return `<section class="card kn-sources" aria-labelledby="knowledge-sources-heading"><div class="kn-section-head"><h2 id="knowledge-sources-heading">Sources <span class="prior-count">${sources.length}</span></h2><p class="muted">The documents and meetings this knowledge comes from.</p></div>
${sources.length?`<ul class="kn-source-list">${sources.map(source=>`<li><button class="prior-link" type="button" data-source-key="${h(source.sourceKey)}">${h(source.title)}</button><span class="muted">${h(kinds[source.kind]??source.origin?.provider??source.kind)} · ${h(when(source.occurredAt??source.capturedAt))}</span></li>`).join('')}</ul>`:'<p class="kn-none">No sources yet.</p>'}
${renderSourceImports(model)}
${canAdd?`<details class="kn-add"><summary class="button small">Add a document</summary><form data-add-source><div class="field"><label>Title<input name="title" required maxlength="500"></label></div><div class="field"><label>Type<select name="kind"><option value="document">Company document</option><option value="pull_request">Pull request discussion</option><option value="incident">Incident report</option><option value="feedback">Customer feedback</option><option value="analytics">Operating measurement</option></select></label></div><div class="field"><label>Date it was written<input name="occurredAt" type="datetime-local" required></label></div><div class="field"><label>Text<textarea name="text" required maxlength="120000" rows="8"></textarea></label></div><p class="muted">IntentPod turns the document into topics. Each statement keeps a link back to this text.</p><button class="button primary">Add document</button></form></details>`:''}
</section>`
}

export function renderProjectKnowledge(model){
  if(!model.selectedProjectId||model.access?.status!=='connected')return ''
  const {selected}=permissions(model),knowledge=selected?.capabilities?.knowledge!==false,name=selected?.name??'this project'
  if(!knowledge)return ''
  const source=model.sourceContext?`<button class="kn-drawer-backdrop" type="button" aria-label="Close source" data-source-close></button><aside class="kn-drawer" role="dialog" aria-modal="true" aria-label="Source passage" tabindex="-1">${renderSourceContext(model)}</aside>`:''
  return `<section id="knowledge" class="card kn-chat-card" aria-labelledby="knowledge-heading">
<div class="kn-chat-head"><div><p class="prior-label">Knowledge and notes</p><h1 id="knowledge-heading">${h(name)}</h1></div>${(model.knowledgeThread??[]).length?'<button class="button ghost small" type="button" data-clear-thread>New conversation</button>':''}</div>
<div class="kn-thread" role="log" aria-live="polite" aria-label="Conversation">${renderThread(model,name)}</div>
${renderComposer(model,name)}
</section>
<section class="card kn-topics" aria-labelledby="knowledge-topics-heading"><div class="kn-section-head"><h2 id="knowledge-topics-heading">Topics</h2><p class="muted">Built from this project's documents and meetings. Disagreements stay visible until someone resolves them.</p></div>${renderWikiPages(model)}</section>
${renderSources(model)}
${renderPriorDrawer(model)}${source}`
}
