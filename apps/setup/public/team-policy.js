const h=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
export function renderAutomationPolicy(project){
 const review=project.teamPolicy?.review,learning=project.teamPolicy?.learning
 return `<details class="advanced"><summary>Execution boundaries and independent review</summary><label>Worker isolation<select name="isolation"><option value="shared" ${project.execution?.isolation!=='container'?'selected':''}>Shared Hermes installation</option><option value="container" ${project.execution?.isolation==='container'?'selected':''}>Private container and credential broker</option></select></label><p>Container execution requires the installation isolation service, a metered model, and design, plan, access and go-ahead approvals.</p><label><input name="syncDelivery" type="checkbox" ${project.board?.provider==='pod'?'disabled':''} ${project.board?.syncDelivery?'checked':''}>Synchronize external board assignee, dependencies and sprint using the board connection mapping</label><label>Review stages · comma separated<input name="reviewStages" value="${h(review?.stages.join(', ')??'')}" placeholder="reviewer, security, operations"></label><label>Delegating reviewer identity<input name="reviewDelegate" value="${h(review?.delegatedBy??'')}"></label><label><input name="automaticAcceptance" type="checkbox" ${review?.automaticAcceptance?'checked':''}>Accept automatically after every independent stage and operator checks pass</label><label>Independent acceptance checks · JSON<textarea name="verification" rows="7" placeholder='{"revision":"SHA-256 manifest","checksPath":"/etc/nesterai/checks/project","command":["python3","/checks/accept.py"],"environment":"isolated checks","timeoutSeconds":120}'>${h(project.verification?JSON.stringify(project.verification,null,2):'')}</textarea></label><p>Checks must be supplied by the operator outside the worker repository. Their exact manifest checksum is part of this policy.</p><label><input name="automaticEvaluation" type="checkbox" ${learning?.automaticEvaluation?'checked':''}>Run independent practice evaluations automatically</label><label>Delegating evaluation reviewer<input name="learningDelegate" value="${h(learning?.delegatedBy??'')}"></label><label>Practice evaluation checks · JSON<textarea name="evaluation" rows="7">${h(project.evaluation?JSON.stringify(project.evaluation,null,2):'')}</textarea></label><p>Evaluation checks also require metric, direction (increase or decrease), and minimumSamples. Adoption remains an independent decision.</p></details>`
}
export function applyAutomationPolicy(project,values){
 const revised={...project,board:{...project.board,syncDelivery:project.board.provider!=='pod'&&values.syncDelivery==='on'},execution:{...project.execution,isolation:values.isolation},teamPolicy:{...project.teamPolicy}}
 const stages=String(values.reviewStages??'').split(',').map(item=>item.trim()).filter(Boolean)
 if(stages.length)revised.teamPolicy.review={stages,delegatedBy:values.reviewDelegate,automaticAcceptance:values.automaticAcceptance==='on'};else{if(values.automaticAcceptance==='on')throw new Error('Choose independent review stages before enabling automatic acceptance.');delete revised.teamPolicy.review}
 if(values.automaticEvaluation==='on')revised.teamPolicy.learning={delegatedBy:values.learningDelegate,automaticEvaluation:true};else delete revised.teamPolicy.learning
 for(const kind of ['verification','evaluation']){if(values[kind]?.trim()){try{revised[kind]=JSON.parse(values[kind])}catch{throw new Error(`Correct the ${kind} checks JSON before saving.`)}}else delete revised[kind]}
 return revised
}

// Saving member or approval changes must preserve an existing unmetered project.
export function applyExecutionApproval(project,revised){
 const policy=revised.teamPolicy
 revised.approvalMode=policy.approvalMode
 if(!project.teamPolicy && revised.execution.isolation!=='container' && !policy.maxCostMicros && !policy.assignmentReserveMicros && !policy.review && !policy.learning && !policy.autoClarify && policy.standupHourUtc===9 && !policy.customerActorIds.length){
  delete revised.teamPolicy
 }
 return revised
}
