import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { AttendeeAudienceAuthority,LiveAudioGateway,MeetingParticipant,createMeetingParticipantService,type MeetingBinding,type MeetingIdentity } from '@nester/meeting-participant'

function required(env:NodeJS.ProcessEnv,key:string):string{const value=env[key]?.trim();if(!value)throw new Error(`${key} is required`);return value}
export async function startLiveMeetingRuntime(env:NodeJS.ProcessEnv=process.env){
  const configured=JSON.parse(await readFile(required(env,'LIVE_MEETING_CONFIG_FILE'),'utf8')) as {bindings:MeetingBinding[];identities:Record<string,MeetingIdentity>}
  if(!Array.isArray(configured.bindings)||!configured.identities)throw new Error('explicit meeting bindings and verified participant identities are required')
  const coordinator=required(env,'COORDINATOR_INTERNAL_URL').replace(/\/$/,''),token=required(env,'COORDINATOR_INTERNAL_TOKEN'),streamSecret=required(env,'LIVE_MEETING_STREAM_SECRET'),attendee=required(env,'ATTENDEE_BASE_URL'),apiKey=required(env,'ATTENDEE_API_KEY')
  const coordinatorRequest=async(path:string,body:unknown,signal?:AbortSignal)=>{const response=await fetch(coordinator+path,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body),signal:signal??AbortSignal.timeout(5000)});if(!response.ok)throw new Error('current project authority is unavailable');return response.json()}
  const authority=new AttendeeAudienceAuthority({baseUrl:attendee,apiKey,identities:configured.identities,checkAccess:async(identity,binding)=>!!identity.email&&(await coordinatorRequest('/v1/access',{projectId:binding.projectId,email:identity.email,action:'read'})).allowed===true})
  let gateway:LiveAudioGateway
  const participant=new MeetingParticipant({enabled:true,attendeeBaseUrl:attendee,attendeeApiKey:apiKey,answeringBaseUrl:coordinator,answeringIdentitySecret:streamSecret,bindings:configured.bindings,output:'chat',journalDirectory:required(env,'LIVE_MEETING_JOURNAL_DIRECTORY'),allowInsecureHttp:true},{
    resolveSpeaker:async(binding,speaker)=>(await authority.snapshot(binding)).identities.get(speaker),
    authorizeAudience:async(binding,ids)=>{const current=(await authority.snapshot(binding)).audienceIds;return current.length===ids.length&&current.every(id=>ids.includes(id))},
    answer:async(binding,identity,question,signal)=>coordinatorRequest(`/v1/projects/${encodeURIComponent(binding.projectId)}/answer`,{actorId:`member:${identity.email}`,question},signal),
    ...(env.LIVE_MEETING_OUTPUT==='speech'?{output:(binding:MeetingBinding,text:string,signal:AbortSignal)=>gateway.speak(binding,text,signal),cancelOutput:(binding:MeetingBinding)=>gateway.cancel(binding)}:{})
  })
  gateway=new LiveAudioGateway({bindings:configured.bindings,streamSecret,deepgramApiKey:required(env,'DEEPGRAM_API_KEY'),host:env.LIVE_AUDIO_HOST??'0.0.0.0',port:Number(env.LIVE_AUDIO_PORT??3520),transcriptionModel:env.LIVE_TRANSCRIPTION_MODEL,speechModel:env.LIVE_SPEECH_MODEL},participant,authority)
  const control=createMeetingParticipantService(participant,{host:'0.0.0.0',port:Number(env.LIVE_MEETING_CONTROL_PORT??3521),streamSecret,token:required(env,'LIVE_MEETING_CONTROL_TOKEN')})
  await gateway.start();try{await control.start()}catch(error){await gateway.close();throw error}
  return {close:async()=>{await gateway.close();await control.stop()}}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)startLiveMeetingRuntime().then(runtime=>{for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>void runtime.close())}).catch(()=>{console.error(JSON.stringify({event:'live_meeting_start_failed'}));process.exitCode=1})
