import {planStartReview,taskStartReview} from './start-review.js'
import { lessonReview } from './lesson-review.js'
import { createHash } from 'node:crypto'
import { canonicalJson, DeliveryError, emptyLifecycle, gateRequirements, requiredText, teamPolicy, type BoardAdapter, type ExecutionAdapter, type ProjectBinding, type WorkspaceComment } from '@nester/delivery'
import type { WorkflowStore } from '@nester/workflow-store'

const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex')
export class ProjectWorkspace {
  constructor(private readonly dependencies:{store:WorkflowStore;board:BoardAdapter;execution:ExecutionAdapter;now:()=>string}){}
  private async access(projectId:string,actorId:string,write=false):Promise<ProjectBinding>{
    requiredText(actorId,'actorId',300)
    const project=(await this.dependencies.store.read()).projects[projectId]
    if(!project)throw new DeliveryError('project_not_found','Project is unavailable',404)
    if(teamPolicy(project).customerActorIds.includes(actorId)||!await this.dependencies.board.checkAccess({project,actorId,action:write?'propose':'read'}))throw new DeliveryError('not_authorized','Current internal project membership is required',403)
    return project
  }
  async view(projectId:string,actorId:string){
    const project=await this.access(projectId,actorId),state=await this.dependencies.store.read()
    const features=Object.values(state.features).filter(work=>work.projectId===projectId)
    const runs=Object.values(state.assignments).filter(run=>run.projectId===projectId).map(run=>{
      const work=state.features[run.featureId],results=work?.results.filter(result=>result.assignmentId===run.id)??[],result=results.at(-1)
      const active=!run.invalidatedAt&&!run.completedAt&&(!result||['ready','running','blocked','paused','pause_requested','cancel_requested'].includes(work.state))
      return {id:run.id,featureId:run.featureId,scopeHash:run.scopeHash,profile:run.profile,memberId:run.memberId,role:run.role??'developer',phase:run.phase??'implementation',generation:run.generation,createdAt:run.createdAt,completedAt:run.completedAt,invalidatedAt:run.invalidatedAt,externalTaskId:run.externalTaskId,hermesTaskId:run.hermesTaskId??(run.isolation==='container'?undefined:run.externalTaskId),observedState:run.observedState,observedAt:run.observedAt,result,results,review:Object.values(state.lifecycle?.reviewRuns??{}).find(review=>review.assignmentId===run.id),active,state:run.invalidatedAt?'superseded':active?work.state:result?'delivered':run.completedAt?'finished':'awaiting dispatch'}
    })
    const gateApprovals=Object.values(state.lifecycle?.gateApprovals??{}).filter(item=>state.features[item.featureId]?.projectId===projectId)
    const life = state.lifecycle ?? emptyLifecycle()
    const finalStage = teamPolicy(project).approvalMode === 'four_gates' ? 'queue' : 'start'
    const tasks=features.map(work=>{
      const scope=work.scopes.find(revision=>revision.hash===work.currentScopeHash)!.scope
      const currentRuns=runs.filter(run=>run.featureId===work.id && run.scopeHash===work.currentScopeHash && !run.invalidatedAt)
      const run=currentRuns.sort((a,b)=>b.generation-a.generation || b.createdAt.localeCompare(a.createdAt))[0]
      const decisions=[
        ...gateApprovals.filter(item=>item.featureId===work.id).map(item=>({...item,action:item.gate+' approved',at:item.approvedAt})),
        ...work.approvals.map(item=>({...item,action:'Execution approved',at:item.approvedAt})),
        ...work.acceptances.map(item=>({...item,action:'Revision accepted',at:item.acceptedAt})),
        ...work.releases.map(item=>({...item,action:'Release approved',at:item.releasedAt})),
        ...(work.reviewChanges??[]).map(item=>({...item,invalidatedAt:undefined,action:'Changes requested',at:item.createdAt}))
      ].filter(item=>item.scopeHash===work.currentScopeHash && !item.invalidatedAt).sort((a,b)=>b.at.localeCompare(a.at))
      const decision=decisions[0]
      const queuedBy = work.plan?.queuedPolicyRevision === project.policyRevision ? work.plan?.queuedBy : work.startAuthorization?.policyRevision === project.policyRevision && work.startAuthorization.scopeHash === work.currentScopeHash ? work.startAuthorization.actorId : undefined
      const approvalStage = work.state === 'awaiting_approval' && !queuedBy ? (gateRequirements(life,project,work)[0] ?? finalStage) : undefined
      return {id:work.id,title:scope.title,boardTaskId:work.boardTaskId,state:work.state,phase:work.plan?.phase,planId:work.plan?.id,
        dependencies:scope.dependencies??[],waitingOn:(scope.dependencies??[]).filter(id=>!['accepted','released'].includes(state.features[id]?.state)),
        queuedBy,approvalStage,
        projectCardId:work.hermesCardId,
        decision:decision && {action:decision.action,actorId:decision.actorId,at:decision.at},
        hermes:run && {assignmentId:run.id,taskId:run.hermesTaskId,receiptId:run.externalTaskId,profile:run.profile,phase:run.phase,status:run.observedState,observedAt:run.observedAt}}
    })
    const roster=(project.team?.length?project.team:[{id:'sarah',role:'developer',profile:project.execution.profile,capacity:null,enabled:true}]).map(member=>({...member,runs:runs.filter(run=>(run.memberId??'sarah')===member.id&&run.active),blocked:runs.filter(run=>(run.memberId??'sarah')===member.id&&run.active&&state.features[run.featureId]?.state==='blocked').map(run=>run.featureId)}))
    const planStarts = project.approverIds.includes(actorId) ? Object.values(state.taskPlans ?? {})
      .map(plan => planStartReview(state,project,plan,actorId)).filter((review): review is NonNullable<typeof review> => !!review?.needsStart) : []
    const taskStarts = project.approverIds.includes(actorId) ? features.filter(work => !work.plan && work.state === 'awaiting_approval')
      .map(work => taskStartReview(state,project,work,actorId)).filter((review): review is NonNullable<typeof review> => !!review?.needsStart) : []
    const pendingPlans=new Set<string>()
    const attention=features.flatMap(work=>{
      const items:Array<{id:string;featureId:string;kind:string;message:string}>=[]
      const add=(kind:string,message:string,id=kind)=>items.push({id:`${work.id}:${id}`,featureId:work.id,kind,message})
      if (work.state === 'awaiting_approval' && work.plan?.queuedPolicyRevision !== project.policyRevision && work.startAuthorization?.policyRevision !== project.policyRevision && project.approverIds.includes(actorId)) {
        const plan = planStarts.find(item => item.planId === work.plan?.id)
        if (!work.plan) add('approval','Review the requirements and authorize this scope')
        else if (!pendingPlans.has(work.plan.id)) {
          pendingPlans.add(work.plan.id)
          add('approval',plan ? `Review the design once to start the ${plan.taskCount}-task plan.` : 'Check the current plan and resolve any scope changes before starting work.',work.plan.id)
        }
      }
      if(project.approverIds.includes(actorId))for(const question of work.clarifications.filter(q=>q.scopeHash===work.currentScopeHash&&!q.answeredAt&&Date.parse(q.expiresAt)>Date.parse(this.dependencies.now())))add('question',question.question,question.id)
      if(work.state==='in_review'&&project.reviewerIds.includes(actorId))add('review','Inspect the delivered revision and test evidence')
      if(work.state==='accepted'&&project.releaseApproverIds.includes(actorId))add('release','Review whether to publish the accepted revision')
      if(work.state==='blocked'&&project.approverIds.includes(actorId))add('blocked',work.lastError??'Review the blocker before continuing')
      return items
    })
    const lessons = lessonReview(state,project,features,actorId)
    const current = await this.access(projectId,actorId)
    if (hash(current) !== hash(project)) throw new DeliveryError('policy_changed','Refresh the board after a project access change.',409)
    return {tasks,runs,roster,attention,planStarts,taskStarts,gateApprovals,lessons,comments:Object.values(state.workspaceComments??{}).filter(item=>item.projectId===projectId).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)),canPropose:true,boardProvider:project.board.provider}
  }
  async comment(featureId:string,input:{eventId:string;actorId:string;scopeHash:string;body:string}):Promise<WorkspaceComment>{
    requiredText(input.eventId,'eventId',200);requiredText(input.body,'comment',4000)
    const work=(await this.dependencies.store.read()).features[featureId]
    if(!work)throw new DeliveryError('feature_not_found','Task is unavailable',404)
    const project=await this.access(work.projectId,input.actorId,true),fingerprint=hash({featureId,...input}),id=`comment:${hash([input.actorId,input.eventId])}`
    return this.dependencies.store.transaction(tx=>{
      if(canonicalJson(tx.state.projects[project.id])!==canonicalJson(project))throw new DeliveryError('policy_changed','Refresh current project membership')
      const live=tx.state.features[featureId]
      if(live.currentScopeHash!==input.scopeHash)throw new DeliveryError('stale_scope','The task requirements changed. Review the latest revision',409)
      const prior=tx.state.inbox[id]
      if(prior){if(prior.digest!==fingerprint)throw new DeliveryError('idempotency_conflict','Comment identity was reused with different content');return prior.result as WorkspaceComment}
      const comment:WorkspaceComment={id,projectId:project.id,featureId,scopeHash:input.scopeHash,actorId:input.actorId,body:input.body.trim(),createdAt:this.dependencies.now()}
      ;(tx.state.workspaceComments??={})[id]=comment
      tx.state.inbox[id]={digest:fingerprint,result:comment,acceptedAt:comment.createdAt}
      const assignment=[...live.assignmentIds].reverse().map(key=>tx.state.assignments[key]).find(run=>!run.invalidatedAt&&!run.completedAt&&run.externalTaskId&&run.scopeHash===input.scopeHash&&!live.results.some(result=>result.assignmentId===run.id))
      if(assignment&&this.dependencies.execution.comment)tx.enqueue({id:`execution:${id}`,kind:'execution.comment',payload:{assignmentId:assignment.id,commentId:id}})
      return comment
    })
  }
  async changes(featureId:string,assignmentId:string,actorId:string){
    const state=await this.dependencies.store.read(),work=state.features[featureId],run=state.assignments[assignmentId]
    if(!work||!run||run.featureId!==featureId||!work.assignmentIds.includes(assignmentId))throw new DeliveryError('run_not_found','Run does not belong to this task',404)
    const project=await this.access(work.projectId,actorId),result=work.results.filter(item=>item.assignmentId===assignmentId).at(-1)
    if(!result)throw new DeliveryError('result_required','A delivered commit is required before viewing code changes')
    if(!this.dependencies.execution.changes)throw new DeliveryError('changes_unavailable','This Hermes bridge does not expose committed changes',503)
    const changes=await this.dependencies.execution.changes({assignmentId,codeRevision:result.codeRevision})
    await this.access(project.id,actorId)
    if(changes.codeRevision!==result.codeRevision||changes.baseRevision!==run.scope.repositoryRevision||typeof changes.diff!=='string'||Buffer.byteLength(changes.diff)>210000)throw new DeliveryError('changes_mismatch','Changes do not match this exact execution revision',502)
    return changes
  }
}
