const h=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const scope=task=>task.scopes?.find(item=>item.hash===task.currentScopeHash)?.scope
const label=task=>task.title??scope(task)?.title??task.id
const states=[['Planned',['awaiting_approval']],['Ready',['ready']],['In progress',['running','pause_requested','paused','cancel_requested']],['Needs input',['blocked']],['Review',['in_review']],['Closed',['accepted','released','cancelled']]]
const time=value=>value?h(new Date(value).toLocaleString()):'Not recorded'
const open=(id,text,css='button')=>`<button type="button" class="${css}" data-open-task="${h(id)}">${h(text)}</button>`
function evidence(result){return `<div class="run-evidence"><p>Delivered commit <code>${h(result.codeRevision)}</code> · ${h(result.environment)}</p><ul>${(result.checks??[]).map(check=>`<li><strong>${check.passed?'Passed':'Failed'} · ${h(check.name)}</strong><p>${h(check.evidence)}</p></li>`).join('')}</ul>${(result.artifactUrls??[]).map(value=>{try{const url=new URL(value);return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?`<p><a href="${h(url.href)}" target="_blank" rel="noopener noreferrer">${h(url.href)}</a></p>`:''}catch{return ''}}).join('')}${result.limitations?.length?`<p>Reported limitations: ${h(result.limitations.join('; '))}</p>`:''}<p class="muted">Worker test reports are evidence for review. Acceptance and publication require their own decisions.</p></div>`}
function queuedTask(task,workspace){
 if(task.state!=='awaiting_approval')return
 const activity=workspace.tasks?.find(item=>item.id===task.id)
 if(activity?.queuedBy)return activity.waitingOn.length?'Waiting for prerequisites':'Queued for Sarah'
}
const approvalLabels = {
 design: 'Waiting for design approval',
 plan: 'Waiting for plan approval',
 access: 'Waiting for access approval',
 go_ahead: 'Waiting for final go-ahead',
 queue: 'Approved · waiting to queue',
 start: 'Waiting for scope approval'
}
export function taskStatus(task,workspace={}){
 const activity=workspace.tasks?.find(item=>item.id===task.id)
 if(task.state==='awaiting_approval'){
  const queued=queuedTask(task,workspace)
  if(queued)return queued
  const planId=activity?.planId ?? task.plan?.id
  if(planId && (activity?.approvalStage || workspace.planStarts?.some(review=>review.planId===planId)))return 'Awaiting plan review'
  return approvalLabels[activity?.approvalStage] ?? 'Awaiting approval'
 }
 if(task.state==='running' && activity?.hermes?.status==='queued')return 'Queued in Hermes'
 return task.state.replaceAll('_',' ')
}
function taskActivity(task,workspace,compact=false){
 const activity=workspace.tasks?.find(item=>item.id===task.id)
 if(!activity)return ''
 const run=activity.hermes
 const worker=activity.projectCardId?`Hermes ${activity.projectCardId} · ${run?.status??(run?'awaiting worker status':'waiting for dispatch')}`:run?.taskId?`Hermes ${run.taskId} · ${run.status??'submitted'}`:run?.receiptId?'Worker allocated · Hermes task ID pending':run?'Waiting for Hermes receipt':'Not sent to Hermes'
 if(compact){
  const cardId=activity.projectCardId??run?.taskId
  const workerLabel=cardId?['Hermes '+cardId,run?.status].filter(Boolean).join(' · '):run?worker:''
  return workerLabel?`<small class="task-worker" title="${h(workerLabel)}">${h(cardId ?? workerLabel)}</small>`:''
 }
 const decision=activity.decision
 const waiting=activity.waitingOn.length?`Waiting for ${activity.waitingOn.length} prerequisite task${activity.waitingOn.length===1?'':'s'}`:activity.queuedBy && task.state==='awaiting_approval'?'Queued for Sarah':''
 return `<small>${h(worker)}${run?.observedAt?' · '+time(run.observedAt):''}</small>${decision?`<small>${h(decision.action)} · ${h(decision.actorId.replace(/^member:/,''))}</small>`:''}${waiting?`<small>${h(waiting)}</small>`:''}`
}
function boardCardBody(task,record,{phase,identity,status,statusText,worker,comments}) {
 const dependencies=record?.dependencies
 const showPrerequisites=record?.queuedBy && task.state==='awaiting_approval' && dependencies?.length && Array.isArray(record.waitingOn)
 let prerequisites=''
 if(showPrerequisites){
  const waiting=new Set(record.waitingOn)
  const accepted=dependencies.filter(id=>!waiting.has(id)).length
  prerequisites=`<span class="prereq-line"><span>Prerequisites accepted</span><b>${accepted}/${dependencies.length}</b></span>
   <progress class="prereq-progress" max="${dependencies.length}" value="${accepted}" aria-label="Prerequisites accepted">${accepted} of ${dependencies.length}</progress>`
 }
 const name=worker?.profile==='sarah'?'Sarah':worker?.profile
 const owner=name?`<span class="card-owner" title="Worker profile: ${h(name)}"><i aria-hidden="true">${h(Array.from(name)[0].toUpperCase())}</i>${h(name)}</span>`:''
 const discussion=comments?`<span class="card-comments" title="${comments} project comments"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M13.5 7.5a5.5 5.5 0 0 1-5.5 5.2c-.9 0-1.8-.2-2.6-.5l-3 .9.8-2.6A5 5 0 0 1 2.5 7.5 5.3 5.3 0 0 1 8 2.3a5.3 5.3 0 0 1 5.5 5.2Z"/></svg><span>${comments}</span><span class="visually-hidden"> comments</span></span>`:''
 return `<span class="card-labels"><span class="task-state" title="${h(status)}">${h(statusText)}</span>${phase?`<span class="card-phase" title="${h(phase)}">${h(phase)}</span>`:''}</span>
  <strong>${h(label(task))}</strong>${prerequisites}
  <span class="task-foot">${owner}<span class="issue-identity">${identity}</span>${discussion}</span>`
}

function planSummary(tasks,workspace){
 const plans=new Map()
 for(const task of tasks){
  if(!task.plan)continue
  if(!plans.has(task.plan.id))plans.set(task.plan.id,[])
  plans.get(task.plan.id).push(task)
 }
 return [...plans.values()].map(group=>{
  const finished=group.filter(task=>['accepted','released'].includes(task.state)).length
  return `<details class="advanced"><summary>${h(group[0].plan.title)} · ${finished}/${group.length} tasks accepted</summary><ul>${group.map(task=>`<li>${h(task.plan.phase)} · ${open(task.id,label(task))} · ${h(taskStatus(task,workspace))}</li>`).join('')}</ul></details>`
 }).join('')
}
function lessonCheck(model, task) {
 if(model.customer)return ''
 const lessons=model.workspace?.lessons
 const use=lessons?.uses.find(entry=>entry.featureId===task.id && entry.scopeHash===task.currentScopeHash)
 if(use){
  const verified=use.verified
  return `<aside class="lesson-check"><strong>Check from a company lesson</strong>
   <p>${h(use.criterion)}</p><small>Added by ${h(use.actorId.replace(/^member:/,''))} · ${time(use.addedAt)}</small>
   ${verified?`<p>Independently verified by ${h(verified.actorId.replace(/^member:/,''))} on <code>${h(verified.codeRevision)}</code></p><p>${h(verified.evidence)}</p>`:'<p>Awaiting independent verification</p>'}</aside>`
 }
 const item=lessons?.suggestions.find(entry=>entry.featureId===task.id && entry.scopeHash===task.currentScopeHash)
 if(!item)return ''
 const draft=model.workspaceDrafts?.['lesson:'+item.digest]
 if(draft?.skipped)return `<button type="button" class="button ghost" data-restore-lesson="${h(item.digest)}">Show skipped suggestion</button>`
 return `<aside class="lesson-check">
   <small>Company lesson · Reported by ${item.projectCount} project${item.projectCount===1?'':'s'}</small>
   <h4>${h(item.title)}</h4><p>${h(item.lesson)}</p>
   <p><strong>What happened</strong> ${h(item.outcome)}</p>
   <form data-lesson-check="${h(item.digest)}" data-feature="${h(task.id)}" data-project="${h(model.selectedProjectId)}">
    <label>Suggested acceptance check<textarea name="criterion" rows="3" maxlength="4000" required>${h(draft?.criterion??('Verify the following with a regression test. '+item.lesson))}</textarea></label>
    <small>Edit the check for this project or skip it. Adding it creates a new proposal for review.</small>
    <div><button class="button" type="submit" ${model.busy?'disabled':''}>Add acceptance check</button>
    <button class="button ghost" type="button" data-skip-lesson>Skip</button></div>
   </form></aside>`
}

export function renderTaskDetail(model,task,decisions,orderedIds=[]){
 const current=scope(task),workspace=model.workspace??{},runs=(workspace.runs??[]).filter(run=>run.featureId===task.id).sort((a,b)=>b.generation-a.generation),comments=(workspace.comments??[]).filter(comment=>comment.featureId===task.id)
 const phase=task.plan?.phase ?? workspace.tasks?.find(item=>item.id===task.id)?.phase
 const revision=task.scopes?.find(item=>item.hash===task.currentScopeHash)?.revision
 const status=taskStatus(task,workspace)
 const lane=states.findIndex(([,group])=>group.includes(queuedTask(task,workspace)==='Queued for Sarah'?'ready':task.state))
 const discussionCount=comments.length+(task.clarifications?.length??0)
 const tabs=[['overview','Task details'],['discussion','Discussion',discussionCount],['activity','Activity',runs.length]]
 const tabBar=tabs.map(([id,title,count])=>`<button type="button" role="tab" id="task-tab-${id}" data-task-tab="${id}" aria-controls="task-panel-${id}" aria-selected="${id==='overview'}" tabindex="${id==='overview'?0:-1}">${title}${count?`<span>${count}</span>`:''}</button>`).join('')
 const actions=queuedTask(task,workspace)?'<p class="task-authorized">This scope is approved for Sarah to build.</p>':decisions({...model,features:[task],taskDetail:true})
 const record=workspace.tasks?.find(item=>item.id===task.id)
 const cardId=record?.projectCardId ?? record?.hermes?.taskId
 const position=orderedIds.indexOf(task.id)
 const navigate=(id,direction,symbol)=>`<button type="button" class="issue-nav" aria-label="${direction} task" ${id?`data-open-task="${h(id)}"`:'disabled'}>${symbol}</button>`
 const property=(name,value)=>value?`<div><dt>${name}</dt><dd>${value}</dd></div>`:''
 return `<section class="task-detail lane-${lane}" data-detail-id="${h(task.id)}" id="task-detail" tabindex="-1" aria-label="Task details">
  <div class="issue-peek-bar">
   <span class="issue-path">Project board <span aria-hidden="true">/</span> <code title="${h(task.id)}">${h(task.id)}</code></span>
   <div class="issue-navigation">${navigate(position>0 && orderedIds[position-1],'Previous','&#8593;')}${navigate(position>=0 && orderedIds[position+1],'Next','&#8595;')}<button type="button" class="task-close" data-close-task aria-label="Close details">&#215;</button></div>
  </div>
  <div class="issue-layout"><div class="issue-content">
  <header class="task-detail-head"><h2>${h(label(task))}</h2></header>
  <div class="task-tabs" role="tablist" aria-label="Task sections">${tabBar}</div>
  <section class="task-pane" role="tabpanel" tabindex="0" id="task-panel-overview" aria-labelledby="task-tab-overview">
   ${task.lastError?`<p class="notice warn">${h(task.lastError)}</p>`:''}
   <h3>Requirements</h3><p class="preserve-lines">${h(current?.description)}</p>
   ${current?.acceptanceCriteria?.length?`<h3>Acceptance criteria</h3><ul class="task-checks">${current.acceptanceCriteria.map(item=>`<li>${h(item)}</li>`).join('')}</ul>`:''}
   ${current?.dependencies?.length?`<h3>Prerequisite tasks</h3><ul>${current.dependencies.map(id=>{const dep=model.features.find(f=>f.id===id);return dep?`<li>${open(id,label(dep))} · ${h(dep.state.replaceAll('_',' '))}</li>`:''}).join('')}</ul>`:''}
   ${(current?.artifacts??[]).map(item=>`<details class="advanced"><summary>${h(item.kind)} proposal · ${h(item.title)}</summary><p class="preserve-lines">${h(item.content)}</p><small>Author ${h(item.authorId)} · revision ${h(item.revision)}</small></details>`).join('')}
   ${lessonCheck(model,task)}
   ${actions}
  </section>
  <section class="task-pane" role="tabpanel" tabindex="0" id="task-panel-discussion" aria-labelledby="task-tab-discussion" hidden>
   <h3>Discussion</h3>${discussionCount?'':'<p class="muted">No comments or questions yet.</p>'}
   <ol class="task-discussion">${comments.map(comment=>`<li><strong>${h(comment.actorId.replace(/^member:/,''))}</strong><small> ${time(comment.createdAt)}${comment.scopeHash!==task.currentScopeHash?' · earlier scope':''}</small><p class="preserve-lines">${h(comment.body)}</p></li>`).join('')}${(task.clarifications??[]).map(question=>`<li><strong>Sarah asked</strong><small> ${time(question.createdAt)}${question.scopeHash!==task.currentScopeHash?' · earlier scope':''}</small><p>${h(question.question)}</p>${question.answer?`<p><strong>${h(question.answeredBy)} answered:</strong> ${h(question.answer)}</p>`:'<span class="badge">Awaiting answer</span>'}</li>`).join('')}</ol>${workspace.canPropose?`<form data-task-comment data-feature="${h(task.id)}" data-scope="${h(task.currentScopeHash)}"><label>Add a comment<textarea name="body" rows="3" required maxlength="4000">${h(model.workspaceDrafts?.[`comment:${task.id}:${task.currentScopeHash}`]?.values.body)}</textarea></label><p class="muted">Comments on active work also reach the Hermes task. You can answer an open question in Task details.</p><button class="button primary">Post comment</button></form>`:''}
  </section>
  <section class="task-pane" role="tabpanel" tabindex="0" id="task-panel-activity" aria-labelledby="task-tab-activity" hidden>
   <h3>Task record</h3><div class="task-record"><span>Task ID</span><code>${h(task.id)}</code>${revision!=null?`<span>Scope revision</span><b>${h(revision)}</b>`:''}</div>
   <div class="task-observations">${taskActivity(task,workspace)}</div>
   <aside class="task-runs"><h3>Execution history <span class="badge">${runs.length}</span></h3><p class="muted">Worker assignments, delivered changes and independent reviews.</p>${runs.length?runs.map(run=>`<article class="execution-run"><h4>${h(run.profile)} · ${h(run.phase)} ${run.generation}</h4><p>Assignment <code>${h(run.id)}</code></p><p>${run.hermesTaskId?`Hermes task <code>${h(run.hermesTaskId)}</code> · ${h(run.observedState??'submitted')}`:run.externalTaskId?'Worker allocated · Hermes task ID pending':'Waiting for Hermes receipt'}</p><p>${run.invalidatedAt?'Superseded':run.state?h(run.state.replaceAll('_',' ')):run.result?'Delivered for review':run.completedAt?'Finished':run.observedState?h(run.observedState):run.externalTaskId?'Submitted to Hermes':'Awaiting dispatch'} · ${time(run.createdAt)}</p>${run.observedAt?`<small>Last observed ${time(run.observedAt)}</small>`:''}${run.scopeHash!==task.currentScopeHash?'<p class="muted">Earlier scope revision</p>':''}${run.review?`<p>Independent ${h(run.review.role)} review · ${h(run.review.state)} · <code>${h(run.review.codeRevision)}</code></p>${run.review.report?`<p>Recommendation: ${h(run.review.report.recommendation)}</p><ul>${run.review.report.criteria.map(item=>`<li>${item.passed?'Passed':'Failed'} · ${h(item.criterion)}: ${h(item.evidence)}</li>`).join('')}</ul><p>${h(run.review.report.findings.join('; '))}</p>`:''}`:''}${(run.results??[]).length>1?`<details class="advanced"><summary>Earlier deliveries in this run</summary>${run.results.slice(0,-1).map(result=>evidence(result)).join('')}</details>`:''}${run.result?`${evidence(run.result)}<button type="button" class="button" data-run-changes="${h(run.id)}" data-feature="${h(task.id)}">View committed changes</button>`:''}${model.codeChanges?.assignmentId===run.id?`<p><code>${h(model.codeChanges.baseRevision)}</code> → <code>${h(model.codeChanges.codeRevision)}</code></p><pre class="code-diff">${h(model.codeChanges.diff)}</pre>${model.codeChanges.truncated?'<p>Preview truncated at 200 KB. Inspect the full delivered commit in your repository.</p>':''}`:''}</article>`).join(''):'<p>No worker runs recorded yet.</p>'}</aside>
   <details class="advanced"><summary>Requirements and decision history</summary>${(task.scopes??[]).map(revision=>`<p>Scope ${h(revision.revision)} · ${time(revision.createdAt)} · <code>${h(revision.hash)}</code></p>`).join('')}${(workspace.gateApprovals??[]).filter(item=>item.featureId===task.id).map(item=>`<p>${h(item.gate)} gate · ${h(item.actorId)} · ${time(item.approvedAt)}${item.invalidatedAt?' · superseded':''}<br><code>${h(item.scopeHash)}</code> · artifact <code>${h(item.artifactHash)}</code></p>`).join('')}${[...(task.approvals??[]).map(item=>({...item,kind:'Execution approval',at:item.approvedAt})),...(task.acceptances??[]).map(item=>({...item,kind:'Independent acceptance',at:item.acceptedAt})),...(task.releases??[]).map(item=>({...item,kind:'Release',at:item.releasedAt}))].map(item=>`<p>${h(item.kind)} · ${h(item.actorId)} · ${time(item.at)}${item.invalidatedAt?' · superseded':''}<br><code>${h(item.scopeHash)}</code>${item.codeRevision?` · <code>${h(item.codeRevision)}</code>`:''}</p>`).join('')}${(task.reviewChanges??[]).map(item=>`<p>Corrections requested by ${h(item.actorId)} · ${time(item.createdAt)} · ${h(item.codeRevision)}<br>${h(item.feedback)}</p>`).join('')}</details>
  </section>
  </div>
  <aside class="issue-side">
   <details class="issue-properties" open><summary>Properties</summary><dl>
    ${property('Status',`<span class="task-status-pill">${h(status)}</span>`)}
    ${property('Phase',h(phase))}
    ${property('Plan',h(task.plan?.title))}
    ${property('Hermes card',cardId?`<code>${h(cardId)}</code>`:'')}
    ${property('Worker',h(record?.hermes?.profile))}
    ${property('Scope revision',revision!=null?h(revision):'')}
   </dl></details>
  </aside></div>
 </section>`
}
export function renderWorkspace(model,decisions,page='board',{picker='',planReview=''}={}){
 const tasks=model.features??[],workspace=model.workspace
 if(page==='board'&&(model.customer||!workspace))return decisions(model)
 if(!workspace||model.customer)return ''
 if(page==='attention'){
  const attention=workspace.attention??[]
  return `<section class="card" id="attention"><div class="card-heading"><div><h1>Needs your attention</h1><p class="muted">Questions and decisions available to your current project role.</p></div><span class="badge">${attention.length}</span></div>${attention.length?`<ul class="attention-list">${attention.map(item=>`<li><span><strong>${h(item.kind.replaceAll('_',' '))}</strong><br>${h(item.message)}</span>${open(item.featureId,'Review task')}</li>`).join('')}</ul>`:'<p>No pending decisions for you in the recorded project state.</p>'}</section>`
 }
 if(page==='agents')return `<section class="card" id="agents"><h1>Agent roster</h1><div class="roster-grid"><article class="roster-card"><h3>NesterAI</h3><p>Coordinator</p><p class="muted">Connects project context, proposals, questions and status.</p></article>${(workspace.roster??[]).map(member=>`<article class="roster-card"><h3>${h(member.id==='sarah'?'Sarah':member.id)}</h3><p>${h(member.role)} · Hermes profile ${h(member.profile)}</p><small>${member.enabled?'Enabled':'Disabled'} · ${member.capacity===null?'runtime capacity defaults':'capacity '+h(member.capacity)}</small><p>${member.runs.length?`${member.runs.length} active assignment${member.runs.length===1?'':'s'} recorded`:'No active assignment recorded'}</p>${member.blocked.length?`<p class="task-blocker">${member.blocked.length} blocked</p>`:''}${member.runs.map(run=>open(run.featureId,label(tasks.find(task=>task.id===run.featureId)??{id:run.featureId}),'button roster-task')).join('')}</article>`).join('')}</div><p class="muted">Assignments reflect the last saved coordinator observations. Check Services in configuration for runtime health.</p></section>`
 const selected=tasks.find(task=>task.id===model.selectedTaskId)
 const filter=(model.taskFilter??'').trim().toLowerCase()
 const records=new Map((workspace.tasks??[]).map(record=>[record.id,record]))
 const visible=tasks.filter(task=>{
  const record=records.get(task.id)
  return [label(task),task.id,record?.projectCardId,record?.hermes?.taskId].some(value=>value && value.toLowerCase().includes(filter))
 })
 const fourGates=model.policy?.approvalMode==='four_gates'
 const layout=model.taskLayout==='list'?'list':'board'
 const commentCounts=new Map()
 for(const comment of workspace.comments??[])commentCounts.set(comment.featureId,(commentCounts.get(comment.featureId)??0)+1)
 const workers=new Map((workspace.runs??[]).filter(run=>run.active).map(run=>[run.featureId,run]))
 const suggested=new Map(workspace.lessons?.suggestions.filter(item=>!model.workspaceDrafts?.['lesson:'+item.digest]?.skipped).map(item=>[item.featureId,item.scopeHash]))
 const orderedIds=[]
 const columns=states.map(([title,group],index)=>{
  const rows=visible.filter(task=>group.includes(queuedTask(task,workspace)==='Queued for Sarah'?'ready':task.state))
  if(layout==='list' && !rows.length)return ''
  const cards=rows.map(task=>{
   orderedIds.push(task.id)
   const record=records.get(task.id)
   const phase=task.plan?.phase ?? record?.phase
   const status=task.lastError?'Needs attention':taskStatus(task,workspace)
   const identity=(record?.projectCardId || record?.hermes?.taskId) && taskActivity(task,workspace,true) || `<small class="task-worker" title="${h(task.id)}">${h(task.id)}</small>`
   const stage=record?.approvalStage
   const shortLabels={design:'Design approval',plan:'Plan approval',access:'Access approval',go_ahead:'Go-ahead needed',queue:'Waiting to queue',start:'Scope approval'}
   const statusText=status===approvalLabels[stage]?shortLabels[stage]:status.charAt(0).toUpperCase()+status.slice(1)
   const body=layout==='board'?boardCardBody(task,record,{phase,identity,status,statusText,worker:workers.get(task.id),comments:commentCounts.get(task.id)}):
    `<span class="issue-identity">${identity}</span><strong>${h(label(task))}</strong>
     <span class="card-meta"><span class="task-state" title="${h(status)}">${h(statusText)}</span>${phase?`<span class="card-phase">${h(phase)}</span>`:''}</span>`
   const hint=task.currentScopeHash && suggested.get(task.id)===task.currentScopeHash
   return `<button type="button" class="task-card" data-open-task="${h(task.id)}" aria-pressed="${task.id===selected?.id}" title="${h(label(task))}">${body}${hint?'<span class="lesson-hint">Suggested check</span>':''}</button>`
  }).join('')
  return `<section class="board-column lane-${index}" aria-label="${title}"><div class="board-column-heading"><h3>${title}</h3><span aria-label="${rows.length} tasks">${rows.length}</span></div>${cards||`<p class="board-empty">${filter?'No matches':'No tasks yet'}</p>`}</section>`
 }).join('')
 const pending=new Set((workspace.planStarts??[]).map(plan=>plan.planId))
 const otherPlans=planSummary(tasks.filter(task=>!pending.has(task.plan?.id)),workspace)
 const planDialog=planReview||otherPlans
 const layoutControls=['board','list'].map(value=>`<button type="button" data-task-layout="${value}" aria-pressed="${layout===value}"><i class="layout-icon icon-${value}" aria-hidden="true"></i><span class="switch-label">${value==='board'?'Board':'List'}</span></button>`).join('')
 const tools=`<header class="board-toolbar"><div class="board-heading"><h1>Project board</h1>${picker}</div>
  <div class="board-actions">${planDialog?`<button type="button" class="board-action" data-board-dialog="board-plan-dialog">${planReview?'Review and build':'Plans'}</button>`:''}${workspace.canPropose?'<button type="button" class="board-action create-issue" data-board-dialog="board-new-dialog"><span aria-hidden="true">+</span> New task</button>':''}</div></header>
  <div class="issue-viewbar"><div class="layout-switch" role="group" aria-label="Task layout">${layoutControls}</div>
   <label class="board-search"><span class="visually-hidden">Find a task by title or ID</span><input data-task-filter type="search" value="${h(model.taskFilter)}" placeholder="Search tasks"></label></div>`

 const dialog=(id,title,body)=>`<dialog id="${id}" class="board-dialog" aria-labelledby="${id}-title"><div class="dialog-heading"><h2 id="${id}-title">${title}</h2><button type="button" class="board-action" data-dismiss-dialog>Close</button></div>${body}</dialog>`
 const proposal=workspace.canPropose?dialog('board-new-dialog','Propose a task',`<form data-new-task><label>Task title<input name="title" required maxlength="500" value="${h(model.workspaceDrafts?.proposal?.values.title)}"></label><label>What should be built or changed?<textarea name="description" required maxlength="12000">${h(model.workspaceDrafts?.proposal?.values.description)}</textarea></label><label>Acceptance criteria · one per line<textarea name="criteria" required maxlength="8000">${h(model.workspaceDrafts?.proposal?.values.criteria)}</textarea></label>${fourGates?`<label>Design proposal<textarea name="design" required maxlength="12000">${h(model.workspaceDrafts?.proposal?.values.design)}</textarea></label><label>Implementation plan<textarea name="plan" required maxlength="12000">${h(model.workspaceDrafts?.proposal?.values.plan)}</textarea></label><p>Your project approval policy applies to this proposal.</p>`:''}<button class="button primary">Create task proposal</button></form>`):''
 const plans=planDialog?dialog('board-plan-dialog',planReview?'Review and build':'Project plans',planReview+otherPlans):''
 const detail=selected?`<dialog id="board-task-sheet" class="board-dialog task-sheet" aria-label="Task details">${model.error?`<div class="notice error" role="alert">${h(model.error)}</div>`:''}${renderTaskDetail(model,selected,decisions,orderedIds)}</dialog>`:''
 return `<section class="kanban" id="board">${tools}<div class="project-board" data-layout="${layout}" role="region" aria-label="${layout==='board'?'Kanban columns':'Task list'}" tabindex="0">${columns||'<p class="board-empty">No matching tasks.</p>'}</div></section>${proposal}${plans}${detail}`

}
