const h=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const input=(name,label,value='',type='text',required=true)=>`<label>${label}<input name="${name}" type="${type}" value="${h(value)}" ${type==='number'?'step="any"':''} ${required?'required':''}></label>`
const area=(name,label,value='')=>`<label>${label}<textarea name="${name}" required maxlength="20000">${h(value)}</textarea></label>`
const form=(action,title,fields,id='')=>`<details class="advanced"><summary>${title}</summary><form data-workflow="${action}" data-feature="${h(id)}">${fields}<button class="button">${title}</button></form></details>`
export function renderFeatureWorkflow(feature){
 const scope=feature.scopes?.find(item=>item.hash===feature.currentScopeHash)?.scope,actions=feature.actions??{},result=[...(feature.results??[])].reverse()[0]
 if(!scope)return ''
 let html=(scope.outcomeTargets??[]).map(item=>`<p>Outcome ${h(item.id)}: ${h(item.metric)} target ${h(item.target)} ${h(item.unit)} · minimum ${h(item.minimumSamples)} samples</p>`).join('')
 for(const question of feature.clarifications??[])if(!question.answer&&question.scopeHash===feature.currentScopeHash&&actions.clarify)html+=form('clarify','Answer clarification',`<p>${h(question.question)}</p><input type="hidden" name="clarificationId" value="${h(question.id)}">${area('answer','Answer with the decision and supporting context')}`,feature.id)
 if(actions.accept&&result)html+=form('accept','Record independent acceptance',`<p>Delivered commit: ${h(result.codeRevision)}</p>${input('environment','Independent verification environment')}${area('summary','What was verified independently')}${scope.acceptanceCriteria.map((criterion,index)=>`<label><input name="passed-${index}" type="checkbox" required>${h(criterion)}</label>${area(`evidence-${index}`,'Evidence for this criterion')}`).join('')}`,feature.id)
 if(actions.changes&&result)html+=form('changes','Request implementation corrections',`<p>Revision ${h(result.codeRevision)}</p>${area('feedback','What failed and what behavior is required')}`,feature.id)
 if(actions.release&&result)html+=form('release','Record release evidence',`${input('environment','Released environment')}${input('deploymentUrl','Deployed service or artifact URL','','url')}${input('rollbackReference','Rollback reference')}${input('checkName','Operating check')}${area('checkEvidence','Observed operating check result')}<label><input name="checkPassed" type="checkbox" required>The operating check passed</label>`,feature.id)
 if(actions.control)html+=form('control','Control execution',`<label>Action<select name="action">${(feature.state==='paused'?['resume','cancel']:['pause','cancel']).map(value=>`<option>${value}</option>`).join('')}</select></label>${area('reason','Reason')}`,feature.id)
 if(actions.scope)html+=form('scope','Revise feature scope',`${input('title','Title',scope.title)}${area('description','Intended behavior and boundaries',scope.description)}${area('criteria','Acceptance criteria · one per line',scope.acceptanceCriteria.join('\n'))}${input('dependencies','Dependent feature IDs · comma separated',(scope.dependencies??[]).join(', '),'text',false)}${(scope.artifacts??[]).map((artifact,index)=>`<h4>${h(artifact.title)}</h4>${input(`revision-${index}`,'New artifact revision',artifact.revision)}${area(`artifact-${index}`,'Revised artifact proposal',artifact.content)}`).join('')}${area('reason','Reason for scope change')}`,feature.id)
 if(actions.scope)html+=form('target','Add operating outcome target',`${input('id','Target ID')}${input('metric','Metric')}${input('unit','Unit')}${input('baseline','Baseline',0,'number')}${input('target','Target',1,'number')}<label>Direction<select name="direction"><option value="increase">Increase</option><option value="decrease">Decrease</option></select></label>${input('minimumSamples','Minimum sample size',100,'number')}${area('reason','Why this outcome is required')}`,feature.id)
 return html
}
function renderBaselineChanges(delta) {
 const rows=Object.entries(delta??{}).map(([key,change])=>{
  const currency=key.endsWith('Micros'),rate=key.endsWith('Rate')
  const words=key.replace(/Micros$/,'').replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase()
  const label=words.charAt(0).toUpperCase()+words.slice(1)
  let value='Not enough evidence'
  if(Number.isFinite(change)){
   if(currency)value=(change/1_000_000).toLocaleString('en-US',{style:'currency',currency:'USD',signDisplay:'exceptZero'})
   else if(rate)value=(change*100).toLocaleString('en-US',{maximumFractionDigits:2,signDisplay:'exceptZero'})+' percentage points'
   else value=change.toLocaleString('en-US',{maximumFractionDigits:2,signDisplay:'exceptZero'})
  }
  return `<div><dt>${h(label)}</dt><dd>${h(value)}</dd></div>`
 })
 return `<h3>Change since baseline</h3><dl class="baseline-changes">${rows.join('')}</dl>`
}
export function renderMeasurementForms(model){
 if(model.customer||model.access?.status!=='connected')return ''
 const work=model.features??[],options=rows=>rows.map(item=>`<option value="${h(item.id)}">${h(item.scopes?.find(s=>s.hash===item.currentScopeHash)?.scope.title??item.id)}</option>`).join(''),select=(name,title,rows)=>`<label>${title}<select name="${name}" required>${options(rows)}</select></label>`
 return `<section class="card"><h2>Quality, costs and outcomes</h2>${form('defect','Record an escaped defect',select('featureId','Accepted work',work.filter(item=>item.acceptances?.some(record=>!record.invalidatedAt)))+input('codeRevision','Affected accepted commit')+'<label>Severity<select name="severity">'+['low','medium','high','critical'].map(value=>`<option>${value}</option>`).join('')+'</select></label>'+input('evidence','Defect evidence URL','','url'))}${model.roles?.approve?form('cost','Record outcome cost','<label>Category<select name="kind">'+['infrastructure','verification','human'].map(value=>`<option>${value}</option>`).join('')+'</select></label>'+input('amount','Cost · USD',0,'number')+input('evidence','Billing or effort evidence URL','','url')):''}${model.roles?.review?form('observation','Record a product outcome',select('featureId','Released work',work.filter(item=>item.state==='released'))+input('targetId','Approved target ID')+input('value','Observed value',0,'number')+input('samples','Sample size',100,'number')+input('windowStart','Window start','','datetime-local')+input('windowEnd','Window end','','datetime-local')+input('evidence','Measurement evidence URL','','url')):''}${(model.billing??[]).map(item=>`<article><h3>Provider invoice · ${h(item.provider)}</h3><p>${h(item.id)} · ${h(item.state)} · $${h((item.actualCostMicros/1e6).toFixed(6))} · variance $${h((item.varianceMicros/1e6).toFixed(6))}</p>${item.state==='needs_review'&&model.roles?.approve?form('billing','Review provider invoice',`<input type="hidden" name="invoiceId" value="${h(item.id)}"><label>Decision<select name="decision"><option value="accept">Accept allocated actual charge</option><option value="dispute">Dispute invoice</option></select></label>${area('reason','Reconciliation evidence and reason')}`):''}</article>`).join('')}${(model.reviewRuns??[]).map(item=>`<p>Independent ${h(item.role)} review · ${h(item.state)} · ${h(item.codeRevision)}${item.error?' · '+h(item.error):''}</p>`).join('')}${(model.automationRuns??[]).map(item=>`<p>Operating import: ${h(item.records)} records · ${h(item.lastCompletedAt)}</p>`).join('')}${model.metricComparison?.baseline?renderBaselineChanges(model.metricComparison.delta):'<p>Record a baseline snapshot to compare subsequent delivery measures.</p>'}</section>`
}
export async function submitWorkflow(action,values,model,request,eventId){
 const projectId=model.selectedProjectId,feature=model.features.find(item=>item.id===(values.featureId??values.idFeature)),scope=feature?.scopes?.find(item=>item.hash===feature.currentScopeHash)?.scope,result=[...(feature?.results??[])].reverse()[0]
 const evidence=url=>{const parsed=new URL(url);if(parsed.protocol!=='https:'||parsed.username||parsed.password)throw new Error('Use an HTTPS evidence link.');return {id:`evidence:${eventId}`,source:'independent evidence',url:parsed.toString()}}
 let path,body={projectId,eventId}
 if(['accept','changes','release','control','scope','target','clarify'].includes(action)){
  if(!feature||!scope)throw new Error('Refresh the current feature before acting.')
  body.scopeHash=feature.currentScopeHash;path=`/features/${encodeURIComponent(feature.id)}/${action}`
  if(action==='accept')body.evidence={codeRevision:result.codeRevision,environment:values.environment,summary:values.summary,criteria:scope.acceptanceCriteria.map((criterion,index)=>({criterion,passed:values[`passed-${index}`]==='on',evidence:values[`evidence-${index}`]}))}
  if(action==='changes')Object.assign(body,{codeRevision:result.codeRevision,feedback:values.feedback})
  if(action==='release')body.evidence={codeRevision:feature.acceptances.find(item=>!item.invalidatedAt)?.codeRevision,environment:values.environment,deploymentUrl:values.deploymentUrl,rollbackReference:values.rollbackReference,operatingChecks:[{name:values.checkName,passed:values.checkPassed==='on',evidence:values.checkEvidence}]}
  if(action==='control')Object.assign(body,{action:values.action,reason:values.reason})
  if(action==='clarify'){path=`/features/${encodeURIComponent(feature.id)}/clarifications/${encodeURIComponent(values.clarificationId)}/answer`;body.answer=values.answer}
  if(action==='scope'){body.scope={...scope,title:values.title,description:values.description,acceptanceCriteria:values.criteria.split('\n').map(item=>item.trim()).filter(Boolean),dependencies:values.dependencies.split(',').map(item=>item.trim()).filter(Boolean),artifacts:scope.artifacts?.map((artifact,index)=>({...artifact,content:values[`artifact-${index}`],revision:values[`revision-${index}`]}))};body.reason=values.reason}
  if(action==='target'){path=`/features/${encodeURIComponent(feature.id)}/scope`;body.scope={...scope,outcomeTargets:[...(scope.outcomeTargets??[]),{id:values.id,metric:values.metric,unit:values.unit,baseline:Number(values.baseline),target:Number(values.target),direction:values.direction,minimumSamples:Number(values.minimumSamples)}]};body.reason=values.reason}
 }else if(action==='defect'){path='/defects';Object.assign(body,{id:eventId,featureId:values.featureId,codeRevision:values.codeRevision,severity:values.severity,evidence:evidence(values.evidence)})}
 else if(action==='cost'){path='/costs';Object.assign(body,{id:eventId,kind:values.kind,costMicros:Math.round(Number(values.amount)*1e6),evidence:evidence(values.evidence)})}
 else if(action==='observation'){if(!feature)throw new Error('Choose released work.');path='/outcome-observations';Object.assign(body,{id:eventId,featureId:feature.id,scopeHash:feature.currentScopeHash,codeRevision:feature.releases.find(item=>!item.invalidatedAt)?.codeRevision,targetId:values.targetId,value:Number(values.value),samples:Number(values.samples),windowStart:new Date(values.windowStart).toISOString(),windowEnd:new Date(values.windowEnd).toISOString(),evidence:[evidence(values.evidence)]})}
 else if(action==='billing'){path=`/billing/${encodeURIComponent(values.invoiceId)}/review`;Object.assign(body,{decision:values.decision,reason:values.reason})}
 else throw new Error('Unsupported workflow action.')
 return request(path,{method:'POST',body})
}
