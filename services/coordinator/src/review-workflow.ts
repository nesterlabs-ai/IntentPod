import { DeliveryError,emptyLifecycle,gateRequirements,teamPolicy,type AcceptanceEvidence,type Assignment,type BoardAdapter,type ExecutionAdapter,type FeatureRecord,type ReviewRun } from '@nester/delivery'
import type { WorkflowStore } from '@nester/workflow-store'
import type { ProjectLifecycle } from './lifecycle.js'

export class ReviewWorkflow {
  constructor(private deps:{store:WorkflowStore;board:BoardAdapter;execution:ExecutionAdapter;lifecycle:ProjectLifecycle;now:()=>string;accept(id:string,input:{actorId:string;scopeHash:string;evidence:AcceptanceEvidence}):Promise<FeatureRecord>;changes(id:string,input:{actorId:string;scopeHash:string;codeRevision:string;feedback:string;reviewId:string}):Promise<FeatureRecord>}){}
  async tick():Promise<void>{
    const snapshot=await this.deps.store.read()
    for(const work of Object.values(snapshot.features).filter(item=>item.state==='in_review')){
      try{
      const project=snapshot.projects[work.projectId],policy=teamPolicy(project).review
      if(!policy)continue
      if(!project.reviewerIds.includes(policy.delegatedBy)||teamPolicy(project).customerActorIds.includes(policy.delegatedBy)||!await this.deps.board.checkAccess({project,actorId:policy.delegatedBy,action:'review'}))continue
      if(gateRequirements(snapshot.lifecycle??emptyLifecycle(),project,work).length)continue
      const result=[...work.results].reverse().find(item=>{const assignment=snapshot.assignments[item.assignmentId];return assignment&&!assignment.invalidatedAt&&assignment.scopeHash===work.currentScopeHash&&assignment.phase!=='review'})
      if(!result)continue
      const completed:ReviewRun[]=[]
      for(const role of policy.stages){
        const id=`review:${result.assignmentId}:${result.codeRevision}:${project.policyRevision}:${role}`
        let run=snapshot.lifecycle?.reviewRuns?.[id]
        if(!run){
          await this.deps.store.transaction(tx=>{
            const feature=tx.state.features[work.id],liveProject=tx.state.projects[work.projectId]
            if(feature.state!=='in_review'||feature.currentScopeHash!==work.currentScopeHash||liveProject.policyRevision!==project.policyRevision)return
            const life=tx.state.lifecycle??=emptyLifecycle();life.reviewRuns??={}
            if(life.reviewRuns[id])return
            const assignment:Assignment={...snapshot.assignments[result.assignmentId],id:`assignment:${id}`,generation:feature.assignmentIds.length+1,phase:'review',role,createdAt:this.deps.now(),repository:{...project.repository,baseRevision:result.codeRevision},reviewOf:{assignmentId:result.assignmentId,codeRevision:result.codeRevision,stage:role},profile:project.execution.profile}
            delete assignment.confirmedStoppedAt;delete assignment.projectCardId;delete assignment.externalTaskId;delete assignment.hermesTaskId;delete assignment.observedState;delete assignment.observedAt;delete assignment.invalidatedAt;delete assignment.memberId;delete assignment.completedAt
            this.deps.lifecycle.prepareAssignment(tx,project,feature,assignment)
            if(assignment.profile===result.implementerId)throw new DeliveryError('independent_review_required','reviewer must be a different registered member',403)
            if(project.execution.isolation!=='container')throw new DeliveryError('isolated_review_required','autonomous review requires a read-only isolated checkout')
            assignment.access={...assignment.access!,systems:[],actions:['read','test']}
            tx.state.assignments[assignment.id]=assignment;feature.assignmentIds.push(assignment.id)
            life.reviewRuns[id]={id,projectId:project.id,featureId:feature.id,scopeHash:feature.currentScopeHash,policyRevision:project.policyRevision,implementationId:result.assignmentId,codeRevision:result.codeRevision,role,assignmentId:assignment.id,state:'running',createdAt:this.deps.now()}
            tx.enqueue({id:`execution-submit:${assignment.id}`,kind:'execution.submit',payload:{assignmentId:assignment.id}})
          })
          break
        }
        if(run.state==='passed'){completed.push(run);continue}
        if(run.state==='changes'){await this.deps.changes(work.id,{actorId:policy.delegatedBy,scopeHash:work.currentScopeHash,codeRevision:result.codeRevision,feedback:run.report?.findings.join('\n')||'Independent acceptance checks failed.',reviewId:id});break}
        if(run.state!=='running')break
        const assignment=snapshot.assignments[run.assignmentId]
        if(!assignment?.externalTaskId)break
        try{
          const status=await this.deps.execution.status({assignmentId:assignment.id,externalTaskId:assignment.externalTaskId})
          await this.deps.store.transaction(tx=>{
            const live=tx.state.assignments[assignment.id]
            if(status.hermesTaskId)live.hermesTaskId=status.hermesTaskId
            live.observedState=status.state
            live.observedAt=this.deps.now()
          })
          if(status.usage)await this.deps.store.transaction(tx=>this.deps.lifecycle.recordUsage(tx,project,tx.state.features[work.id],tx.state.assignments[assignment.id],{id:`usage:${assignment.id}`,projectId:project.id,featureId:work.id,assignmentId:assignment.id,...status.usage!,occurredAt:this.deps.now()}))
          if(status.state==='failed'||status.state==='cancelled')throw new DeliveryError('review_execution_failed',status.error??'independent review did not complete')
          if(!['in_review','completed'].includes(status.state)||!status.result)break
          if(assignment.maxCostMicros!==undefined&&!status.usage&&!status.result.usage)throw new DeliveryError('usage_evidence_required','independent review needs its final trusted model meter')
          if(!status.usage&&status.result.usage)await this.deps.store.transaction(tx=>this.deps.lifecycle.recordUsage(tx,project,tx.state.features[work.id],tx.state.assignments[assignment.id],{id:`usage:${assignment.id}`,projectId:project.id,featureId:work.id,assignmentId:assignment.id,...status.result!.usage!,occurredAt:this.deps.now()}))
          const report=status.result.review,scope=work.scopes.find(item=>item.hash===work.currentScopeHash)!.scope
          if(!report||report.scopeHash!==work.currentScopeHash||report.codeRevision!==result.codeRevision||status.result.codeRevision!==result.codeRevision||!Array.isArray(report.criteria)||!Array.isArray(report.findings)||!['accept','changes'].includes(report.recommendation)||scope.acceptanceCriteria.some(criterion=>!report.criteria.some(check=>check.criterion===criterion&&typeof check.passed==='boolean'&&!!check.evidence))||report.criteria.length!==scope.acceptanceCriteria.length||new Set(report.criteria.map(item=>item.criterion)).size!==report.criteria.length)throw new DeliveryError('review_evidence_required','review must name the exact delivered code and every independently approved criterion')
          const live=await this.deps.store.read();if(live.features[work.id].currentScopeHash!==work.currentScopeHash||live.assignments[assignment.id].invalidatedAt||live.projects[project.id].policyRevision!==project.policyRevision||live.features[work.id].lastError==='execution_budget_breach')break
          const passed=report.recommendation==='accept'&&report.criteria.every(item=>item.passed)&&status.result.checks.every(item=>item.passed)
          await this.deps.store.transaction(tx=>{const current=tx.state.lifecycle!.reviewRuns![id];if(current.state!=='running')return;current.state=passed?'passed':'changes';current.report=report;current.completedAt=this.deps.now();tx.state.assignments[assignment.id].completedAt=this.deps.now();this.deps.lifecycle.settleReservation(tx,assignment.id);tx.enqueue({id:`board:${id}`,kind:'board.comment',payload:{featureId:work.id,scopeHash:work.currentScopeHash,body:`Independent ${role} review ${passed?'passed':'requested corrections'} at ${result.codeRevision}.\n${report.criteria.map(item=>`${item.criterion}: ${item.passed?'passed':'failed'} — ${item.evidence}`).join('\n')}\n${report.findings.join('\n')}`}})})
          if(!passed)await this.deps.changes(work.id,{actorId:policy.delegatedBy,scopeHash:work.currentScopeHash,codeRevision:result.codeRevision,feedback:report.findings.join('\n')||'Independent acceptance checks failed.',reviewId:id})
        }catch(error){await this.deps.store.transaction(tx=>{const current=tx.state.lifecycle!.reviewRuns![id];current.error=error instanceof DeliveryError?error.code:'review_unavailable';if(error instanceof DeliveryError&&['review_execution_failed','review_evidence_required'].includes(error.code)){current.state='failed';tx.state.features[work.id].lastError=current.error}})}
        break
      }
      if(completed.length===policy.stages.length&&policy.automaticAcceptance){
        if(!this.deps.execution.verify||!project.verification)continue
        const last=completed.at(-1)!,scope=work.scopes.find(item=>item.hash===work.currentScopeHash)!.scope
        let evidence=last.verification
        if(!evidence){evidence=await this.deps.execution.verify({assignmentId:last.assignmentId,codeRevision:result.codeRevision,criteria:scope.acceptanceCriteria});await this.deps.store.transaction(tx=>{tx.state.lifecycle!.reviewRuns![last.id].verification=evidence})}
        await this.deps.accept(work.id,{actorId:policy.delegatedBy,scopeHash:work.currentScopeHash,evidence})
      }
      }catch(error){if(error&&typeof error==='object'&&'code' in error&&error.code==='execution_pending')continue;await this.deps.store.transaction(tx=>{const live=tx.state.features[work.id];if(live.currentScopeHash===work.currentScopeHash)live.lastError=error instanceof DeliveryError?error.code:'review_workflow_unavailable'})}
    }
  }
}
