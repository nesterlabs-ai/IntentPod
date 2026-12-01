import { AttendeeAdapter, CalendarScheduler, FileIdempotencyStore } from '@nester/attendee'
import { wikiCellReaderFromEnv } from '@nester/wiki'
import { HulyWriter } from '@nester/huly'
import { MeetingSummarizer } from './meeting-summarizer.js'
import { compileModelFromEnv, wikiPublisherFromEnv } from './wiki-publish.js'
import { ingestUploadedTranscript } from './uploaded-meeting.js'
import { createMeetingIngestService, createPipelineWriter, loadServiceConfig } from './service.js'
import { createKnowledgeHandoffSender, DurableKnowledgeHandoff } from './knowledge-handoff.js'
import { createProjectLinkingRuntime } from './project-link-runtime.js'
import { createRecordingRetentionRuntime } from './recording-retention-runtime.js'
import { deliveryHandoffFromEnv } from './delivery-handoff.js'
import { createMemberProjectLinkBoundary } from './member-project-link.js'
import { createMemberCapture } from './member-capture.js'

async function startMemberCapture(config: ReturnType<typeof loadServiceConfig>): Promise<void> {
  const env = process.env
  if (!env.COORDINATOR_INTERNAL_URL || !env.COORDINATOR_INTERNAL_TOKEN || !env.MEMBER_PORTAL_INTERNAL_TOKEN) throw new Error('member_capture_requires_coordinator')
  const capture = createMemberCapture({ token: env.MEMBER_PORTAL_INTERNAL_TOKEN, coordinatorUrl: env.COORDINATOR_INTERNAL_URL, coordinatorToken: env.COORDINATOR_INTERNAL_TOKEN, stateFile: env.MEMBER_CAPTURE_BINDINGS_FILE ?? '.data/member-capture-bindings.json' })
  const adapter = new AttendeeAdapter({ baseUrl: config.attendeeBaseUrl, apiKey: config.attendeeApiKey }, capture, { idempotencyStore: new FileIdempotencyStore(config.idempotencyFile), acceptBot: capture.acceptBot })
  const service = createMeetingIngestService(config, adapter, undefined, undefined, undefined, undefined, undefined, undefined, undefined, capture.boundary)
  let closing = false
  const stop = () => {
    if (closing) return
    closing = true
    const timer = setTimeout(() => process.exit(1), 25_000); timer.unref()
    void service.stop().then(() => { clearTimeout(timer); process.exitCode = 0 }).catch(() => { process.exitCode = 1 })
  }
  process.once('SIGTERM', stop); process.once('SIGINT', stop)
  await service.start()
}

/**
 * Posts the write-up into the project's Slack channel, when the connector hop
 * is configured. Absent configuration simply means no announcement.
 */
function announceMeetingFromEnv(env: NodeJS.ProcessEnv) {
  const url = env.SLACK_CONNECTOR_INTERNAL_URL?.trim()
  const token = env.INTERNAL_API_TOKEN?.trim()
  if (!url || !token) return undefined
  return async (notice: { projectIdentifier: string; title: string; url: string; issueIdentifiers?: string[] }) => {
    const response = await fetch(`${url.replace(/\/+$/, '')}/internal/meeting-ready`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': token },
      body: JSON.stringify(notice),
      signal: AbortSignal.timeout(20_000)
    })
    if (!response.ok) throw new Error(`meeting_ready_${response.status}`)
  }
}

/**
 * Tells the operator channel a bot missed or overstayed a meeting. Facts only;
 * the connector words them. Absent configuration leaves the logs as the record.
 */
function alertOperatorFromEnv(env: NodeJS.ProcessEnv) {
  const url = env.SLACK_CONNECTOR_INTERNAL_URL?.trim()
  const token = env.INTERNAL_API_TOKEN?.trim()
  if (!url || !token) return undefined
  return async (alert: { botId: string; reason: string; state: string; joinAt: string; title?: string }) => {
    const response = await fetch(`${url.replace(/\/+$/, '')}/internal/bot-alert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': token },
      body: JSON.stringify(alert),
      signal: AbortSignal.timeout(20_000)
    })
    if (!response.ok) throw new Error(`bot_alert_${response.status}`)
  }
}

async function main(): Promise<void> {
  const memberMeetingsOnly = process.env.MEMBER_MEETINGS_ONLY === 'true'
  const config = loadServiceConfig(process.env)
  if (memberMeetingsOnly) return startMemberCapture(config)
  const recordingRetention = createRecordingRetentionRuntime(process.env)
  const delivery = deliveryHandoffFromEnv(process.env)
  const hulyWriter = HulyWriter.fromEnv()
  const handoffUrl = memberMeetingsOnly ? undefined : process.env.ANSWERING_KNOWLEDGE_URL?.trim()
  const handoffSecret = memberMeetingsOnly ? undefined : process.env.KNOWLEDGE_HANDOFF_SECRET?.trim()
  if (Boolean(handoffUrl) !== Boolean(handoffSecret)) throw new Error('incomplete_knowledge_handoff_config')
  const handoff = handoffUrl && handoffSecret ? new DurableKnowledgeHandoff(
    process.env.KNOWLEDGE_HANDOFF_OUTBOX_FILE ?? '.data/knowledge-handoff-outbox.json',
    createKnowledgeHandoffSender(handoffUrl, handoffSecret)
  ) : undefined
  const linking = await createProjectLinkingRuntime(process.env, { hulyWriter, ...(handoff ? { knowledgeHandoff: handoff } : {}) })
  const memberProjectLink = linking && process.env.MEMBER_PORTAL_INTERNAL_TOKEN && process.env.KNOWLEDGE_AUTHORITY_URL && process.env.KNOWLEDGE_AUTHORITY_SECRET && process.env.COORDINATOR_PROJECTS_FILE && process.env.HULY_WORKSPACE
    ? createMemberProjectLinkBoundary({ token: process.env.MEMBER_PORTAL_INTERNAL_TOKEN, authorityUrl: process.env.KNOWLEDGE_AUTHORITY_URL, authoritySecret: process.env.KNOWLEDGE_AUTHORITY_SECRET, projectsFile: process.env.COORDINATOR_PROJECTS_FILE, workspaceId: process.env.HULY_WORKSPACE, registry: linking.registry, confirm: (input) => linking.confirmMemberMeeting(input) })
    : undefined
  const writer = createPipelineWriter({
    write: (meeting, analysis, routing) => hulyWriter.writeWithKnowledgeReceipt(meeting, analysis, routing)
  }, MeetingSummarizer.fromEnv(), undefined, linking?.coordinator, handoff,
    wikiPublisherFromEnv(process.env, {
      info: (event, fields = {}) => console.log(JSON.stringify({ level: 'info', event, ...fields })),
      error: (event, fields = {}) => console.error(JSON.stringify({ level: 'error', event, ...fields }))
    }),
    memberMeetingsOnly ? undefined : announceMeetingFromEnv(process.env), delivery ? (meeting,reference,analysis)=>delivery.enqueue(meeting,reference,analysis) : undefined)
  const adapter = new AttendeeAdapter({
    baseUrl: config.attendeeBaseUrl,
    apiKey: config.attendeeApiKey
  }, writer, {
    idempotencyStore: new FileIdempotencyStore(config.idempotencyFile),
    retentionProposer: recordingRetention
  })
  const scheduler = memberMeetingsOnly ? undefined : CalendarScheduler.fromEnv(process.env, globalThis.fetch, linking
    ? { confirmProject: (event) => linking.coordinator.resolve(event, 'scheduling') }
    : {})
  // Uploads need a compiled cell to judge relevance against and a model to judge
  // with. Without either the route stays closed rather than filing every
  // transcript into whatever channel it was posted in.
  const cells = wikiCellReaderFromEnv(process.env)
  const relevanceModel = compileModelFromEnv(process.env)
  const uploadSecret = process.env.TRANSCRIPT_UPLOAD_SECRET?.trim()
  const uploads = cells && relevanceModel && uploadSecret && uploadSecret.length >= 16
    ? async (request: Parameters<typeof ingestUploadedTranscript>[0]) => await ingestUploadedTranscript(request, {
      cells,
      model: relevanceModel,
      otherCells: async () => (await cells.cells().catch(() => [])).filter((cell) => cell !== request.cell),
      // The same pipeline a recorded meeting takes: summary, Space document,
      // Tracker issues, wiki compilation. An uploaded meeting is a meeting.
      ingest: async (meeting, note) => await writer.write({ ...meeting, provenance: note })
    })
    : undefined

  const service = createMeetingIngestService(config, adapter, undefined, scheduler, linking ? {
    answer: async (answer) => {
      const project = answer.choice ? linking.registry.get(answer.choice.projectId) : undefined
      if (answer.choice && !project) throw new Error('invalid_project')
      return await linking.confirmations.answer({
        ...answer,
        choice: answer.choice
          ? { projectId: project!.projectId, identifier: project!.identifier, name: project!.name }
          : null
      }, {
        authorizedSlackUserIds: linking.authorizedSlackUserIds,
        allowedProjectIds: linking.registry.all().map(({ projectId }) => projectId),
        allowRebind: process.env.PROJECT_CONFIRMATION_ALLOW_REBIND === 'true'
      })
    }
  } : undefined, recordingRetention, uploads, uploadSecret, memberMeetingsOnly ? undefined : alertOperatorFromEnv(process.env), memberProjectLink)

  let shuttingDown = false

  const handoffTimer = handoff ? setInterval(() => { void handoff.flush().catch(() => undefined) }, 30_000) : undefined
  const deliveryTimer = delivery ? setInterval(()=>{void delivery.flush().then(result=>{if(result.pending) console.error(JSON.stringify({event:'coordinator_handoff_pending',pending:result.pending}))}).catch(()=>console.error(JSON.stringify({event:'coordinator_handoff_failed'})))},5000) : undefined
  deliveryTimer?.unref()
  if (delivery) void delivery.flush().catch(()=>undefined)
  handoffTimer?.unref()
  if (handoff) void handoff.flush().catch(() => undefined)
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    if (handoffTimer) clearInterval(handoffTimer)
    if (deliveryTimer) clearInterval(deliveryTimer)
    linking?.stop()
    console.log(JSON.stringify({ level: 'info', event: 'shutdown_requested', signal }))
    const forceExit = setTimeout(() => process.exit(1), 25_000)
    forceExit.unref()
    try {
      await service.stop()
      clearTimeout(forceExit)
      process.exitCode = 0
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error', event: 'shutdown_failed', error: error instanceof Error ? error.message : String(error)
      }))
      process.exitCode = 1
    }
  }

  process.once('SIGTERM', () => { void shutdown('SIGTERM') })
  process.once('SIGINT', () => { void shutdown('SIGINT') })
  await service.start()
}


main().catch((error) => {
  console.error(JSON.stringify({
    level: 'error', event: 'startup_failed', error: error instanceof Error ? error.message : String(error)
  }))
  process.exitCode = 1
})
