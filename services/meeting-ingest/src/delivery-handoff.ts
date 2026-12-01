import { readFile } from 'node:fs/promises'
import { DurableHttpOutbox, type MeetingTranscript, type MeetingAnalysis } from '@nester/core'
import type { MeetingKnowledgeReference } from './knowledge-handoff.js'

export function deliveryHandoffFromEnv(env: NodeJS.ProcessEnv): {
  enqueue(meeting: MeetingTranscript, reference: MeetingKnowledgeReference, analysis?: MeetingAnalysis): Promise<void>
  flush(): Promise<{pending:number;delivered:number}>
} | undefined {
  const url = env.COORDINATOR_INTERNAL_URL, token = env.COORDINATOR_INTERNAL_TOKEN, projectsFile = env.COORDINATOR_PROJECTS_FILE
  if (![url,token,projectsFile].some(Boolean)) return undefined
  if (!url || !token || token.length<24 || !projectsFile) throw new Error('incomplete_coordinator_handoff_configuration')
  const destination = new URL(url)
  if (destination.username || destination.password || !['http:','https:'].includes(destination.protocol)) throw new Error('invalid_coordinator_url')
  const outbox = new DurableHttpOutbox(env.COORDINATOR_HANDOFF_FILE ?? '.data/coordinator-handoff.json',async payload=>{
    const response = await fetch(`${destination.toString().replace(/\/+$/,'')}/v1/meetings`, {method:'POST',redirect:'error',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(15_000)})
    if (!response.ok) throw new Error(`coordinator_handoff_${response.status}`)
    await response.body?.cancel()
  })
  return {
    async enqueue(meeting,reference,analysis) {
      const parsed = JSON.parse(await readFile(projectsFile,'utf8')) as {projects:Array<{id:string;board:{projectId:string;workspaceId:string}}>} | Array<{id:string;board:{projectId:string;workspaceId:string}}>
      const projects = Array.isArray(parsed)?parsed:parsed.projects
      if (!Array.isArray(projects)) throw new Error('invalid_coordinator_projects')
      const matches = projects.filter(project=>project.board.projectId===reference.projectId && project.board.workspaceId===reference.workspaceId)
      if (matches.length===0) return
      if (matches.length!==1) throw new Error('ambiguous_coordinator_project_binding')
      let transcript = meeting.utterances?.map(item=>`${item.speaker}: ${item.text}`).join('\n') ?? meeting.notes ?? ''
      if (transcript.length>120_000 && analysis) transcript=`Grounded analysis of ${meeting.topic}; full transcript is retained in the source document.\n${JSON.stringify(analysis)}`
      if (!transcript.trim() || transcript.length>120_000) throw new Error('meeting_requires_bounded_delivery_context')
      await outbox.enqueue(reference.eventId,{eventId:`meeting:${reference.eventId}`,projectId:matches[0].id,transcript,sources:[{id:reference.documentId,source:meeting.topic,url:reference.canonicalUrl,revision:reference.revision}]})
    },
    flush:()=>outbox.flush()
  }
}
