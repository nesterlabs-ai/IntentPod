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

const lessonStates={pending_review:['','Waiting for a lead'],refused:['warn','Not shareable yet'],published:['good','Published'],rejected:['','Rejected'],withdrawn:['','Withdrawn']}
/** How much evidence a lesson has, stated as a count: "proven" would claim more than a second report shows. */
function evidenceBadge(lesson,tone=''){
  const count=`Reported by ${Number(lesson.projectCount)||0} project${lesson.projectCount===1?'':'s'}`
  return lesson.confidence==='contested'?`<span class="badge warn">Contested</span> <span class="muted">${h(count)}</span>`:`<span class="badge ${tone}">${h(count)}</span>`
}
function renderSharing(lessons){
  const sharing=lessons.sharing??{enabled:false},who=sharing.setBy?` ${sharing.enabled?'Turned on':'Turned off'} by ${h(String(sharing.setBy).replace(/^member:/,''))} on ${h(when(sharing.setAt))}.`:''
  if(sharing.enabled)return `<div class="lesson-sharing"><p><span class="badge good">Sharing on</span> This project may share de-identified lessons.${who}</p>${lessons.canSetSharing?'<button class="button ghost small" type="button" data-lesson-sharing="off">Stop sharing</button>':''}</div>`
  return `<div class="lesson-sharing"><p><span class="badge">Sharing off</span> This project shares no lessons with the company, and none are drafted from its work.${who}${lessons.canSetSharing?' Some client terms forbid reusing what was learned, so check them before turning sharing on.':' A scope approver can turn sharing on.'}</p>${lessons.canSetSharing?'<button class="button small" type="button" data-lesson-sharing="on">Allow sharing</button>':''}</div>`
}
const episodeKinds={delivery_decisions:'Decisions reported with accepted work',review_changes:'Review asked for changes',escaped_defect:'Defect found after acceptance',operating_feedback:'Problem found after release',requirement_change:'Requirements changed after approval'}
const optionLabel={chosen:'Chosen',rejected:'Rejected',tried:'Tried'}

/** The lesson as everyone at the company will read it. */
function lessonBody(lesson){
  return `<p>${h(lesson.lesson)}</p><p><strong>What happened:</strong> ${h(lesson.outcome)}</p>
${lesson.options?.length?`<ul class="lesson-options">${lesson.options.map(option=>`<li><strong>${h(optionLabel[option.outcome]??option.outcome)}:</strong> ${h(option.name)}. ${h(option.reason)}</li>`).join('')}</ul>`:''}
${lesson.tradeoffs?.length?`<p class="muted">Trade-offs: ${lesson.tradeoffs.map(h).join('; ')}</p>`:''}`
}

function renderDraft(draft,canPublish,shared=true){
  const [tone,label]=lessonStates[draft.state]??['',draft.state],open=['pending_review','refused'].includes(draft.state),content=draft.content
  return `<article class="lesson-card">
<p class="lesson-meta"><span class="badge ${tone}">${h(label)}</span> <span class="muted">${h(content.domain)} · ${h(when(draft.createdAt))}</span></p>
<h4>${h(content.title)}</h4>${lessonBody(content)}
${draft.refusal?`<p class="notice warn">${h(draft.refusal)} Edit the wording so it states the concept without identifying this project.</p>`:''}
<details class="lesson-source"><summary>What it was drafted from (only this project's members see this)</summary>${(draft.episodes??[]).map(episode=>`<p><strong>${h(episodeKinds[episode.kind]??episode.kind)}</strong>${episode.taskTitle?` · ${h(episode.taskTitle)}`:''}</p><pre>${h(episode.text)}</pre>`).join('')}</details>
${canPublish&&open?`<div class="lesson-actions">${draft.state==='pending_review'&&shared?`<button class="button primary small" type="button" data-lesson-decide="publish" data-draft="${h(draft.id)}">Publish to company</button>`:''}<button class="button ghost small" type="button" data-lesson-decide="reject" data-draft="${h(draft.id)}">Reject</button></div>
${shared?`<details class="lesson-edit"${draft.state==='refused'?' open':''}><summary>Edit wording, then publish</summary><form data-lesson-edit="${h(draft.id)}">
<div class="field"><label>Title<input name="title" required maxlength="200" value="${h(content.title)}"></label></div>
<div class="field"><label>Lesson<textarea name="lesson" required maxlength="2000" rows="3">${h(content.lesson)}</textarea></label></div>
<div class="field"><label>What happened<textarea name="outcome" required maxlength="2000" rows="3">${h(content.outcome)}</textarea></label></div>
<div class="field"><label>Trade-offs, one per line<textarea name="tradeoffs" maxlength="3000" rows="2">${h((content.tradeoffs??[]).join('\n'))}</textarea></label></div>
<p class="muted">The edited wording is checked again before it is published. It must not name a client, person, project, product, repository, ticket or link, or copy the project's records word for word.</p>
<button class="button primary small" type="submit">Publish edited lesson</button></form></details>`:''}`:''}
</article>`
}

/** Lessons drafted from this project's changes, and the company's published lessons. */
export function renderLessons(model){
  const lessons=model.lessons
  if(!lessons||model.customer)return ''
  const waiting=lessons.drafts.filter(draft=>['pending_review','refused'].includes(draft.state)),decided=lessons.drafts.filter(draft=>!['pending_review','refused'].includes(draft.state)&&draft.state!=='published')
  const company=model.companyLessons
  return `<section class="card kn-lessons" aria-labelledby="lessons-heading"><div class="kn-section-head"><h2 id="lessons-heading">Company lessons</h2><p class="muted">When work here changes after it was built, or Sarah reports what she tried, NesterAI drafts a general lesson. ${lessons.canPublish?'As a project lead you publish it':'A project lead publishes it'}; everyone at the company then reads the lesson, never which project it came from.</p></div>
${renderSharing(lessons)}
${waiting.length?`<h3>Waiting for a lead <span class="prior-count">${waiting.length}</span></h3>${waiting.map(draft=>renderDraft(draft,lessons.canPublish,lessons.sharing?.enabled===true)).join('')}`:'<p class="kn-none">No lesson drafts are waiting.</p>'}
${lessons.published.length?`<h3>Published from this project</h3>${lessons.published.map(lesson=>`<article class="lesson-card"><p class="lesson-meta">${evidenceBadge(lesson,'good')}</p><h4>${h(lesson.title)}</h4>${lessonBody(lesson)}${lessons.canPublish?`<div class="lesson-actions"><button class="button ghost small" type="button" data-lesson-withdraw="${h(lesson.id)}">Withdraw this project's support</button></div>`:''}</article>`).join('')}`:''}
${decided.length?`<details class="kn-manage"><summary>Rejected and withdrawn drafts</summary>${decided.map(draft=>renderDraft(draft,false)).join('')}</details>`:''}
${company?`<h3>All company lessons <span class="prior-count">${company.length}</span></h3>${company.length?company.map(lesson=>`<article class="lesson-card"><p class="lesson-meta">${evidenceBadge(lesson)} <span class="muted">${h(lesson.domain)}${lesson.fromYourProjects?.length?` · including ${lesson.fromYourProjects.map(item=>h(item.projectName)).join(', ')}`:''}</span></p><h4>${h(lesson.title)}</h4>${lessonBody(lesson)}</article>`).join(''):'<p class="kn-none">No lessons have been published yet.</p>'}`:'<button class="button ghost small" type="button" data-load-company-lessons>Show all company lessons</button>'}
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
${renderLessons(model)}
${renderPriorDrawer(model)}${source}`
}
