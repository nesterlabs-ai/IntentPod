export {renderProjectKnowledge,renderWikiPages} from './knowledge.js'
const h=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
export function renderApprovalGates(feature){
  if(!feature.gates)return ''
  const scope=feature.scopes?.find(item=>item.hash===feature.currentScopeHash)?.scope
  const labels={design:'Design',plan:'Implementation plan',access:'Repository access',go_ahead:'Go-ahead'}
  return `<details class="advanced" open><summary>Review and authorize delivery</summary>${(scope?.artifacts??[]).map(artifact=>`<article><h3>${h(artifact.title)}</h3><p>${h(artifact.content)}</p><small>Proposed by ${h(artifact.authorId)} · revision ${h(artifact.revision)}</small></article>`).join('')}<ol>${feature.gates.gates.map((item,index)=>`<li><strong>${h(labels[item.gate])}</strong> ${item.approval?`Approved by ${h(item.approval.actorId)}`:`${item.gate==='access'?`<p>Repository: ${h(feature.gates.proposedAccess.repositories.join(', '))}<br>Actions: ${h(feature.gates.proposedAccess.actions.join(', '))}<br>${feature.gates.proposedAccess.maxCostMicros?'Assignment budget: $'+h(feature.gates.proposedAccess.maxCostMicros/1000000):'This grant authorizes no metered model spend.'}</p>`:''}<button class="button small" type="button" data-approve-gate="${h(item.gate)}" data-feature-id="${h(feature.id)}" ${feature.gates.gates.slice(0,index).some(prior=>!prior.approval)?'disabled':''}>Approve ${h(labels[item.gate].toLowerCase())}</button>`}</li>`).join('')}</ol><small>Each decision applies to the reviewed scope and artifact revision.</small></details>`
}
export function renderDeliveryMeasures(model) {
  const metrics = model.deliveryMetrics
  if (!metrics) return ''
  const count = value => Number.isFinite(value) ? value.toLocaleString('en-US') : '—'
  const questions = Number.isFinite(metrics.memoryResolvedQuestions) && Number.isFinite(metrics.totalQuestions)
    ? `${count(metrics.memoryResolvedQuestions)} of ${count(metrics.totalQuestions)}` : '—'
  const spend = Number.isFinite(metrics.costMicros)
    ? (metrics.costMicros / 1_000_000).toLocaleString('en-US', {style:'currency',currency:'USD'}) : '—'
  const measures = [
    ['Accepted outcomes', count(metrics.accepted)],
    ['Time spent intervening', Number.isFinite(metrics.seniorMinutes) ? count(metrics.seniorMinutes)+' min' : '—'],
    ['Questions resolved from memory', questions],
    ['Reported model spend', spend],
    ['Escaped defects', count(metrics.escapedDefects)]
  ]
  const reasons = [['missing_context','Missing context'],['stale_context','Wrong or stale context'],['ambiguous_scope','Ambiguous scope'],['verification_failure','Verification failure'],['product_judgment','Product judgment'],['approval','Approval']]
  return `<section class="card delivery-measures" aria-labelledby="delivery-measures-heading">
    <h2 id="delivery-measures-heading">Delivery measures</h2>
    <dl class="metric-grid">${measures.map(([label,value])=>`<div><dt>${h(label)}</dt><dd>${h(value)}</dd></div>`).join('')}</dl>
    <details class="advanced"><summary>Record time spent intervening</summary>
      <form data-add-attention>
        <div class="intervention-fields">
          <label>Reason<select name="reason">${reasons.map(([id,title])=>`<option value="${id}">${title}</option>`).join('')}</select></label>
          <label>Minutes<input name="minutes" type="number" min="0" max="1440" required></label>
        </div>
        <label>What needed your attention<textarea name="notes" required maxlength="4000"></textarea></label>
        <button class="button">Record intervention</button>
      </form>
    </details>
  </section>`
}

const evidenceFrom=(value,id)=>{const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password)throw new Error('Evidence must be an HTTPS link without credentials.');return {id:`evidence:${id}`,source:'independent operating evidence',url:url.toString()}}
export async function submitTeamOperation(action,values,model,request,id){
  const projectId=model.selectedProjectId,actorId=`member:${model.member.email}`,evidence=values.evidence?[evidenceFrom(values.evidence,id)]:[]
  let path,body={id,projectId}
  if(action==='baseline'){path=`/projects/${encodeURIComponent(projectId)}/baseline`}
  else if(action==='iteration'){path='/iterations';body={...body,title:values.title,startsAt:new Date(values.startsAt).toISOString(),endsAt:new Date(values.endsAt).toISOString(),featureIds:values.featureIds,nativeSync:values.nativeSync==='on'}}
  else if(action==='feedback'){path='/feedback';body={...body,featureId:values.featureId,kind:values.kind,expected:values.expected,observed:values.observed,sources:evidence}}
  else if(action==='improvement'){path='/improvements';body={...body,title:values.title,proposal:values.proposal,sources:evidence}}
  else if(action==='reconcile'){const work=model.features.find(item=>item.id===values.featureId);if(!work)throw new Error('Refresh current affected work.');path=`/changes/${encodeURIComponent(values.impactId)}/reconcile`;body={...body,featureId:work.id,scopeHash:work.currentScopeHash,reason:values.reason}}
  else if(action==='evaluate'||action==='adopt'||action==='revert'){path=`/improvements/${encodeURIComponent(values.improvementId)}/review`;body={...body,action,...(action==='evaluate'?{evaluation:{baseline:Number(values.baseline),candidate:Number(values.candidate),metric:values.metric,environment:values.environment,evaluatorId:actorId,passed:values.passed==='on',evidence}}:{})}}
  else if(action==='promote'){path=`/improvements/${encodeURIComponent(values.improvementId)}/promote`;body={...body,title:values.title,guidance:values.guidance,redactionReason:values.redactionReason,customerMaterialRemoved:values.customerMaterialRemoved==='on'}}
  else throw new Error('Choose a supported team action.')
  return request(path,{method:'POST',body})
}
export function renderTeamOperation(model){
  if(!model.selectedProjectId||model.access?.status!=='connected')return ''
  if(model.projects.find(project=>project.id===model.selectedProjectId)?.capabilities?.development===false)return ''
  if(model.customer)return `<section class="card"><h2>Share operating feedback</h2><form data-team-operation="feedback"><label>Released work<select name="featureId" required>${(model.features??[]).filter(item=>item.state==='released').map(item=>`<option value="${h(item.id)}">${h(item.title)}</option>`).join('')}</select></label><input type="hidden" name="kind" value="customer"><label>Expected result<textarea name="expected" required></textarea></label><label>Observed result<textarea name="observed" required></textarea></label><label>Evidence link<input name="evidence" type="url" required></label><button class="button">Send feedback for review</button></form></section>`
  const input=(name,label,type='text')=>`<label>${label}<input name="${name}" type="${type}" required></label>`,area=(name,label)=>`<label>${label}<textarea name="${name}" required maxlength="10000"></textarea></label>`,proof=input('evidence','Independent evidence link','url'),form=(action,title,fields)=>`<details class="advanced"><summary>${title}</summary><form data-team-operation="${action}">${fields}<button class="button">Save ${title.toLowerCase()}</button></form></details>`
  const work=model.features??[],improvements=model.improvements??[],options=rows=>rows.map(item=>`<option value="${h(item.id)}">${h(item.title??item.scopes?.find(s=>s.hash===item.currentScopeHash)?.scope.title??item.id)}</option>`).join('')
  return `<section class="card"><h2>Team operation</h2>${(model.team??[]).map(item=>`<p>${h(item.role)} · ${h(item.id)} · ${h(item.model)} · capacity ${h(item.capacity)} · ${item.enabled?'enabled':'disabled'}</p>`).join('')}${(model.iterations??[]).map(item=>`<p>${h(item.title)} · ${h(item.state)} · ${h(item.featureIds.length)} commitments</p>`).join('')}${form('iteration','Iteration commitment',input('title','Iteration title')+input('startsAt','Starts','datetime-local')+input('endsAt','Ends','datetime-local')+(model.projects.find(project=>project.id===model.selectedProjectId)?.board?.provider==='pod'?'':'<label><input name="nativeSync" type="checkbox">Synchronize this commitment to the external board sprint</label>')+work.filter(item=>!['released','cancelled'].includes(item.state)).map(item=>`<label><input type="checkbox" name="featureIds" value="${h(item.id)}">${h(item.scopes?.find(s=>s.hash===item.currentScopeHash)?.scope.title)}</label>`).join(''))}${form('baseline','Baseline snapshot','<p>Snapshot the current delivery measures for comparison with subsequent work.</p>')}${(model.impacts??[]).flatMap(impact=>impact.featureIds.filter(id=>!impact.reconciled[id]).map(id=>form('reconcile',`Reconcile affected work: ${h(id)}`,`<p>${h(impact.reason)}</p><input type="hidden" name="impactId" value="${h(impact.id)}"><input type="hidden" name="featureId" value="${h(id)}">${area('reason','What changed and why this scope is ready for fresh review')}`))).join('')}</section><section class="card"><h2>Operating feedback and lessons</h2>${form('feedback','Operating observation',`<label>Released work<select name="featureId" required>${options(work.filter(item=>item.state==='released'))}</select></label><label>Kind<select name="kind">${['incident','reliability','performance','security','customer','outcome'].map(kind=>`<option>${kind}</option>`).join('')}</select></label>${area('expected','Expected result')}${area('observed','Observed result')}${proof}`)}${form('improvement','Practice proposal',input('title','Title')+area('proposal','Proposed practice and its assumptions')+proof)}${improvements.map(item=>`<article><h3>${h(item.title)}</h3><p>${h(item.proposal)}</p><small>${h(item.state)} · proposed by ${h(item.authorId)}</small>${item.state==='proposed'?form('evaluate','Independent evaluation',`<input type="hidden" name="improvementId" value="${h(item.id)}">${input('metric','Metric')}${input('environment','Evaluation environment')}${input('baseline','Baseline','number')}${input('candidate','Candidate','number')}${proof}<label><input name="passed" type="checkbox">The evaluation passed its stated criteria</label>`):''}${item.state==='evaluated'?form('adopt','Adopt evaluated practice',`<input type="hidden" name="improvementId" value="${h(item.id)}"><p>A passing evaluation and independent authority are required.</p>`):''}${item.state==='adopted'?form('revert','Revert practice',`<input type="hidden" name="improvementId" value="${h(item.id)}"><p>Preserves the evaluation and adoption history and withdraws derived company guidance.</p>`)+form('promote','Promote sanitized company guidance',`<input type="hidden" name="improvementId" value="${h(item.id)}">${input('title','General practice title')}${area('guidance','Reusable guidance without customer material')}${area('redactionReason','Customer material removed during review')}<label><input type="checkbox" name="customerMaterialRemoved" required>I reviewed the guidance and removed customer material</label>`):''}</article>`).join('')}${(model.companyPractices??[]).map(item=>`<article><h3>${h(item.title)}</h3><p>${h(item.guidance)}</p><small>Reviewed company guidance · revision ${h(item.revision)}</small></article>`).join('')}</section>`
}



export async function submitWikiOperation(model,action,fields,request) {
  const projectId=model.selectedProjectId
  let body={...fields}
  if(['edit','restore','resolve'].includes(action)){
    const page=model.wiki?.pages.find(page=>page.id===fields.pageId)
    if(!page||page.revision!==Number(fields.expectedRevision))throw new Error('Refresh the wiki before reviewing this page.')
    body={pageId:page.id,expectedRevision:page.revision}
    if(action==='edit')body.sections=page.sections.map((section,index)=>({heading:fields[`heading${index}`],claimIds:section.claims.map(claim=>claim.id)}))
    else if(action==='restore')body.restoreRevision=Number(fields.restoreRevision)
    else body={...body,keepClaimId:fields.keepClaimId,reason:fields.reason}
  }
  return request(`/projects/${encodeURIComponent(projectId)}/wiki/${action==='restore'?'edit':action}`,{method:'POST',body})
}
