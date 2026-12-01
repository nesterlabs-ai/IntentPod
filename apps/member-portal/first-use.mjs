import {MemberError,digest} from './store.mjs'
const kinds=['knowledge','meetings','development']
const words=['amber','birch','cedar','dawn','elm','fern','grove','harbor','iris','juniper','lake','maple','oak','pine','river','willow']
const normalized=value=>String(value??'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()
export function testPhrase(id){return [...id.slice(0,6)].map(char=>words[parseInt(char,16)]).join(' ')}
export function testDocument(run){const phrase=testPhrase(run.id);return{id:`first-use:${run.id}`,projectId:run.projectId,kind:'document',title:`Pod first-use ${run.id.slice(0,12)}`,text:`The Pod onboarding verification phrase is ${phrase}.`,revision:'1',audience:'project',occurredAt:run.createdAt}}
const sourceReady=(view,source)=>Boolean(source&&view.knowledgeJobs?.some(job=>job.sourceKey===source.sourceKey&&job.status==='completed'))
export function codingEvidence(view,run,featureId){
 const feature=view.features?.find(row=>row.id===featureId&&row.projectId===run.projectId),scope=feature?.scopes?.find(row=>row.hash===feature.currentScopeHash)?.scope
 if(!feature||Date.parse(feature.createdAt)<Date.parse(run.createdAt)||!JSON.stringify(scope??{}).includes(run.id.slice(0,12)))return {passed:false,detail:'Create the proposed test change using this run’s marker, then follow its normal approvals.'}
 const acceptance=feature.acceptances?.find(row=>!row.invalidatedAt&&row.scopeHash===feature.currentScopeHash),result=feature.results?.find(row=>row.codeRevision===acceptance?.codeRevision&&feature.assignmentIds?.includes(row.assignmentId))
 const review=view.reviewRuns?.find(row=>row.featureId===feature.id&&row.scopeHash===feature.currentScopeHash&&row.codeRevision===acceptance?.codeRevision&&row.state==='passed'&&['reviewer','security'].includes(row.role)&&(row.report?.recommendation==='accept'||row.verification?.criteria?.length&&row.verification.criteria.every(item=>item.passed)))
 const passed=Boolean(acceptance&&result?.checks?.length&&result.checks.every(row=>row.passed===true)&&acceptance.criteria?.length&&acceptance.criteria.every(row=>row.passed===true)&&review)
 return {passed,detail:passed?'The exact delivered code revision has passing checks, independent review and current acceptance.':'Finish delivery, passing checks, independent review and acceptance of the same code revision.',...(passed?{featureId:feature.id,scopeHash:feature.currentScopeHash,codeRevision:acceptance.codeRevision}: {})}
}
export const firstUseFingerprint=config=>digest(Object.fromEntries(Object.entries(config).filter(([key])=>/^(NESTERAI_(CAPABILITIES|FIRST_USE_REVISION)|COORDINATOR_(LLM|AUTH|PROVIDER)|SARAH_|ATTENDEE_|MEETING_|CALENDAR_)/.test(key)).sort(([a],[b])=>a.localeCompare(b))))
export function createFirstUse({store,clients,authorize,capabilities,configurationFingerprint=''}){
 const permitted=kind=>{if(!kinds.includes(kind)||!capabilities.includes(kind))throw new MemberError('capability_disabled','Enable this capability before starting its first-use test.',403)}
 const owned=async(member,id)=>{const run=(await store.listFirstUse(member.id)).find(row=>row.id===id);if(!run)throw new MemberError('test_not_found','Choose your own saved test run.',404);permitted(run.metadata.testKind);await clients.requireProject(member,run.projectId);return run}
 const viewFor=async(member,run)=>{await clients.requireProject(member,run.projectId);const view=await clients.features(member,run.projectId);await authorize();return view}
 return {
  async start(member,{kind,projectId,nonce}){
   permitted(kind);const project=await clients.requireProject(member,projectId);if(kind==='development'&&project.kind==='space')throw new MemberError('development_project_required','Choose a development project for Sarah’s test.',400)
   await authorize();const result=await store.beginOperation(member.id,project.id,nonce,`first-use-${kind}`,{projectId:project.id,kind},{testKind:kind,configurationFingerprint});return {...result.operation,phrase:testPhrase(result.operation.id),marker:result.operation.id.slice(0,12)}
  },
  async sample(member,id){
   const run=await owned(member,id);if(run.metadata.testKind!=='knowledge')throw new MemberError('invalid_test','This run is not a knowledge test.')
   await clients.coordinator('/v1/memory/sources',{eventId:`first-use:${run.id}`,actorId:`member:${member.email}`,source:{...testDocument(run),owner:member.email,capturedAt:run.createdAt}},{authorize})
   await clients.requireProject(member,run.projectId);await authorize();return {queued:true,sourceId:testDocument(run).id}
  },
  async propose(member,id){
   const run=await owned(member,id);if(run.metadata.testKind!=='development')throw new MemberError('invalid_test','Choose Sarah’s coding test.')
   const marker=run.id.slice(0,12),description=`Add docs/pod-first-use.txt containing exactly: Pod verification ${marker}. Change no other files.`
   const result=await clients.coordinator('/v1/features',{eventId:`first-use-proposal:${run.id}`,projectId:run.projectId,actorId:`member:${member.email}`,scope:{title:`Pod first-use ${marker}`,description,acceptanceCriteria:[`docs/pod-first-use.txt contains the line Pod verification ${marker}.`,'No unrelated files are changed.','Repository checks pass.'],sources:[{id:`first-use:${run.id}`,source:'Authenticated member first-use test request',revision:'1',quote:description}],artifacts:['design','plan'].map(kind=>({id:`first-use-${kind}`,kind,revision:'1',title:`Proposed ${kind}`,content:kind==='design'?`Create one text file at docs/pod-first-use.txt. ${description}`:'Inspect the repository, add the one documentation file, run repository checks and submit the exact commit for independent review.',authorId:`member:${member.email}`,proposal:true,dependsOn:[],sources:[{id:`first-use:${run.id}`,source:'Authenticated member first-use request',revision:'1'}]}))}},{authorize});await clients.requireProject(member,run.projectId);await authorize();return result
  },
  async check(member,id,input={}){
   const run=await owned(member,id);if(run.metadata.configurationFingerprint!==configurationFingerprint)throw new MemberError('test_configuration_changed','Configuration changed. Start a new first-use test.',409);const kind=run.metadata.testKind,view=await viewFor(member,run);let evidence={passed:false,detail:'Waiting for test evidence.'}
   if(kind==='development')evidence=codingEvidence(view,run,input.featureId??run.result?.featureId)
   else {
    const source=view.sources?.find(row=>kind==='knowledge'?row.id===testDocument(run).id:row.sourceKey===(input.sourceKey??run.result?.sourceKey)&&row.kind==='meeting'&&Date.parse(row.capturedAt)>=Date.parse(run.createdAt))
    if(!sourceReady(view,source))evidence={passed:false,detail:'Wait for the selected test source to be retained and its wiki compilation to complete.'}
    else {
     const context=await clients.coordinator(`/v1/projects/${encodeURIComponent(run.projectId)}/sources/${source.sourceKey}?actorId=${encodeURIComponent(`member:${member.email}`)}&offset=0&length=20000`,undefined,{authorize})
     const phrase=testPhrase(run.id),hasPhrase=normalized(context.text).includes(phrase)
     if(kind==='knowledge'){
      const answer=hasPhrase?await clients.coordinator(`/v1/projects/${encodeURIComponent(run.projectId)}/answer`,{actorId:`member:${member.email}`,question:`In the document "${testDocument(run).title}", what is the Pod onboarding verification phrase?`},{authorize}):null
      const cited=answer?.status==='answered'&&answer?.citations?.some(row=>row.source===source.id&&row.revision===source.revision&&normalized(row.quote).includes(phrase)&&context.text.includes(row.quote))
      evidence={passed:Boolean(cited&&normalized(answer.answer).includes(phrase)),sourceKey:source.sourceKey,sourceRevision:source.revision,detail:cited&&normalized(answer.answer).includes(phrase)?'A source-cited answer matches the test document.':'The answer must cite the exact retained test revision and verification phrase.'}
     }else{
      const operation=(await store.listMeetingOperations(member.id,run.projectId)).find(row=>row.result?.meetingId===(input.meetingId??run.result?.meetingId)&&Date.parse(row.createdAt)>=Date.parse(run.createdAt)),bot=operation?await clients.inspectMeeting(operation,{authorize}):null
      const text=bot?.transcript?.map(row=>typeof row.transcription==='string'?row.transcription:row.transcription?.transcript??'').join(' ')
      const passed=Boolean(hasPhrase&&source.id===`attendee:${operation?.result?.meetingId}`&&bot?.state==='ended'&&normalized(text).includes(phrase))
      evidence={passed,sourceKey:source.sourceKey,sourceRevision:source.revision,meetingId:operation?.result?.meetingId,detail:passed?'The recorder’s ended-meeting transcript and the compiled destination source both contain this run’s spoken phrase.':'End the test meeting, speak its verification phrase and wait for recorder delivery and compilation. Select the bot request made by your member account.'}
     }
    }
   }
   await clients.requireProject(member,run.projectId);await authorize()
   await store.finishOperation(run.id,{...evidence,checkedAt:new Date().toISOString()})
   return {id:run.id,kind,projectId:run.projectId,...evidence}
  },
  async list(member){
   const rows=[]
   for(const run of await store.listFirstUse(member.id)){
    if(!capabilities.includes(run.metadata.testKind))continue
    try{const view=await viewFor(member,run),proof=run.result;let valid=proof?.passed===true&&run.metadata.configurationFingerprint===configurationFingerprint
     if(run.metadata.testKind==='development')valid=valid&&codingEvidence(view,run,proof.featureId).passed
     else valid=valid&&view.sources?.some(row=>row.sourceKey===proof.sourceKey&&row.revision===proof.sourceRevision&&sourceReady(view,row)&&(run.metadata.testKind!=='meetings'||row.id===`attendee:${proof.meetingId}`))
     rows.push({id:run.id,kind:run.metadata.testKind,projectId:run.projectId,createdAt:run.createdAt,phrase:testPhrase(run.id),marker:run.id.slice(0,12),status:valid?'tested':'pending',checkedAt:proof?.checkedAt,detail:valid?proof.detail:'First-use testing is pending or its retained evidence changed.'})
    }catch{ /* A revoked or unavailable destination exposes no retained evidence. */ }
   }
   return rows
  }
 }
}
