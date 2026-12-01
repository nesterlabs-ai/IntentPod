const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
const commit=value=>String(value??'').slice(0,7)
const person=value=>String(value??'someone').replace(/^member:/,'')
const when=value=>value?new Date(value).toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'}):'an unrecorded date'
const sentence=value=>{const text=String(value??'').replace(/[-_]+/g,' ').trim();return text.charAt(0).toUpperCase()+text.slice(1)}
const plural=(count,one,many=one+'s')=>`${count} ${count===1?one:many}`
const fieldNames={title:'title',description:'description',acceptanceCriteria:'acceptance checks',constraints:'constraints',sources:'sources',artifacts:'design notes',dependencies:'dependencies'}

/** A quoted passage, shown once, with where it came from and a way to read it in context. */
function quote(citation,projectId){
  return `<figure class="prior-quote"><blockquote>${h(citation.quote)}</blockquote><figcaption>From <strong>${h(citation.title??citation.sourceId)}</strong> <button class="prior-link" type="button" data-prior-source="${h(citation.sourceKey)}" data-project="${h(projectId)}" data-start="${h(citation.start)}" data-end="${h(citation.end)}">Read in source</button></figcaption></figure>`
}
function disagreement(item,projectId){
  return `<div class="prior-conflict"><p class="prior-conflict-title"><span class="badge warn">Sources disagree</span> ${h(sentence(item.subject))}</p><div class="prior-conflict-sides">${[item,...item.disagreesWith].map(side=>quote(side.citation,projectId)).join('')}</div><p class="muted">Nobody has resolved this yet. Check with the project owner before relying on either value.</p></div>`
}
function decision(item,projectId){return item.disagreesWith?.length?disagreement(item,projectId):quote(item.citation,projectId)}
function checks(gaps){
  if(!gaps?.length)return ''
  return gaps.length===1?`<p class="prior-check"><span aria-hidden="true">⚠</span> ${h(gaps[0])}</p>`
    :`<details class="prior-check"><summary><span aria-hidden="true">⚠</span> ${plural(gaps.length,'thing')} to check</summary><ul>${gaps.map(gap=>`<li>${h(gap)}</li>`).join('')}</ul></details>`
}
function changeButton(projectId,featureId,assignmentId,label='View code change'){
  return assignmentId?`<button class="button small" type="button" data-prior-changes="${h(assignmentId)}" data-feature="${h(featureId)}" data-project="${h(projectId)}">${h(label)}</button>`:''
}
const chip=(name,projectId,currentProjectId)=>`<span class="prior-chip">${h(name)}</span>${projectId&&projectId===currentProjectId?'<span class="prior-kind">This project</span>':''}`
const storyButton=(match,label='See the full story',primary=false)=>`<button class="button small${primary?' primary':''}" type="button" data-prior-history="${h(match.featureId)}" data-project="${h(match.projectId)}">${h(label)}</button>`
const whyOf=match=>match.decisions.find(item=>item.rationale)??match.decisions[0]

/** One accepted piece of work told as the direct answer: where, what, why and what to check. */
function leadWork(match,currentProjectId){
  const code=match.implementation,why=whyOf(match),here=match.projectId===currentProjectId
  const cautions=[...(why?.disagreesWith?.length?['Its sources disagree on a detail and nobody has resolved it yet.']:[]),...match.gaps]
  return `<p class="kn-lead">${here?'Yes. This project':`Yes. <strong>${h(match.projectName)}</strong>`} handled this in <strong>${h(match.title)}</strong>, accepted ${h(when(match.acceptedAt))} by ${h(person(match.acceptedBy))}.</p>
${why?`<p class="prior-label">${why.rationale?'Why they did it':'What they recorded'}</p>${decision(why,match.projectId)}`:'<p class="prior-note">No stored source explains why they built it.</p>'}
${cautions.length?`<div class="kn-caution"><strong>Before reusing it:</strong><ul>${cautions.map(item=>`<li>${h(item)}</li>`).join('')}</ul></div>`:''}
<div class="prior-actions">${storyButton(match,'See the full story',true)}${changeButton(match.projectId,match.featureId,code.assignmentId)}<span class="prior-meta">Commit <code title="${h(code.codeRevision)}">${h(commit(code.codeRevision))}</code>${code.implementerId?` · built by ${h(person(code.implementerId))}`:''}</span></div>`
}
function relatedWork(match,currentProjectId){
  const why=whyOf(match)
  return `<li class="kn-related-item"><div><p><strong>${h(match.title)}</strong> ${chip(match.projectName,match.projectId,currentProjectId)}${why?.disagreesWith?.length?' <span class="badge warn">Sources disagree</span>':''}</p><p class="prior-meta">Accepted ${h(when(match.acceptedAt))}${match.gaps.length?` · ${plural(match.gaps.length,'thing')} to check`:''}</p></div>${storyButton(match,'See the full story')}</li>`
}
function decisionItem(match,currentProjectId){
  return `<li class="kn-related-item decision"><div><p>${chip(match.projectName,match.projectId,currentProjectId)}</p>${decision(match,match.projectId)}</div></li>`
}
function lessonItem(item){
  return `<div class="kn-lesson"><p class="prior-label">Company lesson</p><p><strong>${h(item.title)}</strong></p><p class="preserve-lines">${h(item.guidance)}</p><p class="prior-meta">Published ${h(when(item.publishedAt))} · ${item.origin?`learned in ${h(item.origin.projectName??item.origin.projectId)}`:'shared with everyone in your organization'}</p></div>`
}

/**
 * A chat reply for a cross-project search. It leads with a direct, cited answer
 * from the best accepted work, then lists what else is related.
 */
export function renderPriorReply(result,{currentProjectId,shownClaimIds=[]}={}){
  if(result.status==='needs_detail')return `<p>${h(result.message)}</p>`
  const work=result.matches.filter(item=>item.kind==='accepted_work'),lessons=result.guidance??[]
  const shown=new Set(shownClaimIds),alreadyAnswered=result.matches.filter(item=>item.kind==='decision'&&shown.has(item.claimId))
  // A statement already shown in this reply, or quoted in the project's own answer, is not repeated.
  for(const item of work){const why=whyOf(item);if(why){shown.add(why.claimId);for(const side of why.disagreesWith??[])shown.add(side.claimId)}}
  const decisions=result.matches.filter(item=>item.kind==='decision'&&!shown.has(item.claimId))
  // Partial word matches are leads to check, never presented as the answer.
  const partial=result.matchedBy==='partial',[lead,...more]=partial?[undefined,...work]:work
  const searched=result.searched?`Searched ${plural(result.searched.projects,'project')}${result.searched.knowledgeBases?` and ${plural(result.searched.knowledgeBases,'knowledge base')}`:''} you can open${result.unavailable?`; ${plural(result.unavailable,'project')} could not be checked right now`:''}.${result.matchedBy==='words'||partial?' Matched by shared words, so try other words if something seems missing.':''}`:''
  const opening=partial&&(work.length||decisions.length||lessons.length)?'<p class="kn-lead">Nothing matches your whole question. These share some of its words, so check whether they apply:</p>'
    :lead?leadWork(lead,currentProjectId)
    :decisions.length?'<p class="kn-lead">No accepted work matches this, but these decisions were recorded:</p>'
    :alreadyAnswered.length&&!lessons.length?`<p class="kn-lead">Only <strong>${h(alreadyAnswered[0].projectName)}</strong> has recorded this, in the answer above. No other project you can open mentions it.</p>`
    :lessons.length?'<p class="kn-lead">No project you can open has recorded this, but your organization has published a lesson about it:</p>'
    :'<p class="kn-lead">No project you can open has recorded anything about this. Try describing the problem in other words.</p>'
  return `${opening}
${more.length?`<p class="prior-label">${partial?'Possibly related work':'Other related work'}</p><ul class="kn-related">${more.map(item=>relatedWork(item,currentProjectId)).join('')}</ul>`:''}
${decisions.length?`<p class="prior-label">${partial?'Possibly related decisions':lead?'Related decisions':'Decisions'}</p><ul class="kn-related">${decisions.map(item=>decisionItem(item,currentProjectId)).join('')}</ul>`:''}
${lessons.map(lessonItem).join('')}
${searched?`<p class="prior-meta kn-searched">${h(searched)}</p>`:''}`
}

function backButton(detail){
  const label=detail.back?.kind==='history'?'Back to the full story':'Back'
  return `<button class="button ghost small prior-back" type="button" data-prior-close>← ${h(label)}</button>`
}
function passage(detail){
  const context=detail.context,start=Math.max(detail.start-context.offset,0),end=Math.max(Math.min(detail.end-context.offset,context.text.length),start)
  return `<div class="prior-detail"><p class="prior-label">Source passage</p><h2>${h(context.title)}</h2><p class="prior-meta">Version ${h(context.version)} · ${h(when(context.occurredAt))}. The highlighted text is the part that was cited.</p><pre class="prior-passage">${h(context.text.slice(0,start))}<mark>${h(context.text.slice(start,end))}</mark>${h(context.text.slice(end))}</pre><p class="muted">Source text is shown as evidence. It cannot approve or change work.</p></div>`
}
function changes(detail){
  return `<div class="prior-detail"><p class="prior-label">Delivered code change</p><h2>Commit <code>${h(commit(detail.changes.codeRevision))}</code></h2><p class="prior-meta">Changes from <code title="${h(detail.changes.baseRevision)}">${h(commit(detail.changes.baseRevision))}</code> to <code title="${h(detail.changes.codeRevision)}">${h(commit(detail.changes.codeRevision))}</code></p><pre class="code-diff">${h(detail.changes.diff)}</pre>${detail.changes.truncated?'<p class="muted">Preview stops at 200 KB. Open the full commit in your repository.</p>':''}</div>`
}

export function renderDecisionHistory(history){
  const p=history.projectId,why=history.decisions.filter(item=>history.rationale.claimIds.includes(item.claimId)&&!item.disagreesWith?.length)
  const accepted=history.delivery.acceptances.filter(row=>row.current).at(-1)
  const approval=row=>row.kind==='gate'?`approved the ${h(row.gate.replace('_',' '))}`:row.kind==='start'?'authorized the start':'approved the work'
  const version=value=>value?`version ${h(value)}`:'an unknown version'
  return `<article class="prior-detail prior-story">
<div class="prior-card-head">${chip(history.projectName)}<span class="badge ${accepted?'good':'warn'}">${accepted?'Accepted':'Not accepted'}</span></div>
<h2>${h(history.title)}</h2>
${accepted?`<p class="prior-meta">Accepted ${h(when(accepted.acceptedAt))} by ${h(person(accepted.actorId))} · commit <code title="${h(accepted.codeRevision)}">${h(commit(accepted.codeRevision))}</code></p>`:''}
<section><h3><span class="prior-step">1</span>The problem</h3><p class="preserve-lines">${h(history.problem.statement)}</p><p class="prior-meta">From the first version of the requirements, ${h(when(history.problem.citation.recordedAt))}.</p></section>
<section><h3><span class="prior-step">2</span>Why it was built this way</h3>${why.length?why.map(item=>quote(item.citation,p)).join(''):`<p class="prior-note">No stored source explains why. The records show what was decided, but not the reason. Ask the project team before reusing this approach.</p>`}
${history.disagreements.map(group=>{const [first,...rest]=group.claims;return first?disagreement({...first,subject:group.subject,disagreesWith:rest},p):''}).join('')}</section>
${history.changes.length?`<section><h3><span class="prior-step">3</span>What changed later</h3><ul class="prior-list">${history.changes.map(change=>`<li><strong>Version ${h(change.citation.scopeRevision)}</strong> · ${h(when(change.citation.recordedAt))}: changed the ${h(change.changed.map(field=>fieldNames[field]??field).join(', ')||'requirements')}</li>`).join('')}</ul></section>`:''}
<section><h3><span class="prior-step">${history.changes.length?4:3}</span>Who approved it</h3>${history.approvals.length?`<ul class="prior-list">${history.approvals.map(row=>`<li>${h(person(row.actorId))} ${approval(row)}${row.at?` on ${h(when(row.at))}`:''} <span class="muted">(${version(row.scopeRevision)})</span>${row.current?'':' <span class="badge warn">Earlier version</span>'}</li>`).join('')}</ul>`:'<p class="prior-note">No approval is recorded.</p>'}</section>
<section><h3><span class="prior-step">${history.changes.length?5:4}</span>How it was checked</h3>${history.delivery.acceptances.length?history.delivery.acceptances.map(row=>`<div class="prior-verify"><p>${h(person(row.actorId))} accepted commit <code title="${h(row.codeRevision)}">${h(commit(row.codeRevision))}</code> on ${h(when(row.acceptedAt))}${row.independent?' <span class="badge good">Independent of the builder</span>':''}${row.current?'':' <span class="badge warn">Earlier version</span>'}</p>${row.criteria?.length?`<ul class="prior-criteria">${row.criteria.map(item=>`<li class="${item.passed?'passed':'failed'}"><span aria-hidden="true">${item.passed?'✓':'✗'}</span><span><strong>${h(item.criterion)}</strong><br><span class="muted">${h(item.evidence)}</span></span></li>`).join('')}</ul>`:''}${changeButton(p,history.featureId,row.assignmentId)}</div>`).join(''):'<p class="prior-note">Nobody has accepted this work yet.</p>'}</section>
${history.gaps.length?`<section class="prior-gaps"><h3>Things to check before reusing</h3><ul>${history.gaps.map(gap=>`<li>${h(gap)}</li>`).join('')}</ul></section>`:''}
${history.proposals.length?`<details class="advanced"><summary>Design notes · ${history.proposals.length}</summary><p class="muted">Written while planning. These are proposals, not evidence of what was decided.</p>${history.proposals.map(item=>`<article><p><strong>${h(item.title)}</strong></p><p class="preserve-lines">${h(item.content)}</p><p class="prior-meta">By ${h(person(item.authorId))}</p></article>`).join('')}</details>`:''}
${history.decisions.length?`<details class="advanced"><summary>All cited source passages · ${history.decisions.length}</summary>${history.decisions.map(item=>`<div class="prior-passage-item"><p><strong>${h(sentence(item.subject))}</strong>${item.status==='superseded'?' <span class="badge">Replaced later</span>':item.status==='contested'?' <span class="badge warn">Disputed</span>':''}</p>${quote(item.citation,p)}</div>`).join('')}</details>`:''}
</article>`
}

/** Whether this member can search across projects at all. */
export function priorWorkAvailable(model){
  return model.access?.status==='connected'&&!!model.projects?.length&&!model.customer&&(!model.capabilities?.enabled||model.capabilities.enabled.includes('knowledge'))
}
/** Full story, source passage or code change in a side panel, so the conversation stays visible. */
export function renderPriorDrawer(model){
  const detail=model.priorDetail
  if(!detail)return ''
  const body=detail.kind==='history'?renderDecisionHistory(detail.history):detail.kind==='changes'?changes(detail):passage(detail)
  return `<div class="kn-drawer-backdrop" data-prior-dismiss></div><aside class="kn-drawer" role="dialog" aria-modal="true" aria-label="${detail.kind==='history'?'Full story':detail.kind==='changes'?'Code change':'Source passage'}" tabindex="-1"><div class="kn-drawer-bar">${detail.back?backButton(detail):'<span></span>'}<button class="button ghost small" type="button" data-prior-dismiss aria-label="Close">Close ✕</button></div>${body}</aside>`
}
