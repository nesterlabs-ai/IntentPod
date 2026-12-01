import { connectHuly, HulyWriter } from '@nester/huly'

import { ConfirmationService, FileBindingStore } from './project-binding.js'
import { HttpProjectConfirmationPort, ProjectLinkingCoordinator } from './project-linking.js'
import {
  FileProjectRegistryCache,
  HulyProjectRegistrySource,
  LiveProjectRegistry,
  ProjectRegistrySynchronizer,
  type ProjectRegistry,
  type ProjectRegistryEntry
} from './project-resolution.js'
import { FileUnresolvedMeetingStore } from './unresolved-meetings.js'
import type { MeetingKnowledgeReference } from './knowledge-handoff.js'
import { createMemberProjectLinkBoundary, MemberProjectLinkError, parseMemberMeetingProjectLink, type MemberMeetingProjectLink, type MemberProjectLinkReceipt } from './member-project-link.js'

interface RegistrySource { load(): Promise<ProjectRegistry> }
interface RefileWriter {
  refileMeeting(meetingId: string, actionItemCount: number, project: {
    projectId: string; identifier: string; teamspaceId: string; parentDocumentId: string
  }, identity?: { id: string; topic: string; start: string; end: string; projectLink?: {
    eventId: string; recurringEventId?: string; icalUid?: string; recurrenceAnchorStart?: string; attendees: Array<{ email: string }>
  } }): Promise<MeetingKnowledgeReference | undefined>
}

export async function createProjectLinkingRuntime(
  env: NodeJS.ProcessEnv,
  dependencies: {
    registrySource?: RegistrySource
    hulyWriter?: RefileWriter
    knowledgeHandoff?: { enqueue(reference: MeetingKnowledgeReference): Promise<void>; flush?(): Promise<unknown> }
  } = {}
): Promise<{
  coordinator: ProjectLinkingCoordinator
  confirmations: ConfirmationService
  registry: LiveProjectRegistry
  authorizedSlackUserIds: string[]
  confirmMemberMeeting(input: MemberMeetingProjectLink): Promise<MemberProjectLinkReceipt>
  stop(): void
} | undefined> {
  const memberMeetingsOnly = env.MEMBER_MEETINGS_ONLY === 'true'
  const enabled = memberMeetingsOnly || env.SLACK_CONNECTOR_INTERNAL_URL || env.INTERNAL_API_TOKEN || env.PROJECT_REGISTRY_FILE
  if (!enabled) return undefined
  if (memberMeetingsOnly && (!env.PROJECT_REGISTRY_FILE || !env.MEMBER_PORTAL_INTERNAL_TOKEN)) throw new Error('PROJECT_REGISTRY_FILE and MEMBER_PORTAL_INTERNAL_TOKEN are required for member meetings')
  if (!memberMeetingsOnly && (!env.SLACK_CONNECTOR_INTERNAL_URL || !env.INTERNAL_API_TOKEN || !env.PROJECT_REGISTRY_FILE)) {
    throw new Error('SLACK_CONNECTOR_INTERNAL_URL, INTERNAL_API_TOKEN and PROJECT_REGISTRY_FILE are required together')
  }
  const authorizedSlackUserIds = memberMeetingsOnly ? [] : requiredCsv(env.PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS)
  const synchronizer = new ProjectRegistrySynchronizer(
    dependencies.registrySource ?? hulyRegistrySourceFromEnv(env),
    new FileProjectRegistryCache(env.PROJECT_REGISTRY_FILE as string)
  )
  const registry = new LiveProjectRegistry(await synchronizer.synchronize())
  let unmappedReport = reportUnmapped(registry.all(), undefined)

  // Huly is the source of truth and people edit it during the day. Re-reading on a
  // timer is what stops "add a project" from meaning "restart the service"; the
  // whole snapshot is swapped at once, and a failed read keeps the last good one
  // rather than leaving the service with no registry at all.
  const refreshMs = intervalMs(env.PROJECT_REGISTRY_REFRESH_MS, 300_000)
  const refresh = async (): Promise<void> => {
    try {
      const next = await synchronizer.synchronize()
      registry.replace(next)
      unmappedReport = reportUnmapped(next.all(), unmappedReport)
    } catch {
      console.log(JSON.stringify({
        level: 'warn', event: 'project_registry_refresh_failed', detail: 'kept the previously loaded registry'
      }))
    }
  }
  const refreshTimer = refreshMs > 0 ? setInterval(() => { void refresh() }, refreshMs) : undefined
  refreshTimer?.unref()
  const bindings = new FileBindingStore(env.PROJECT_BINDINGS_FILE ?? '.data/project-bindings.json')
  const unresolved = new FileUnresolvedMeetingStore(env.PROJECT_UNRESOLVED_FILE ?? '.data/project-unresolved.json')

  const confirmations = new ConfirmationService(bindings)
  const baseAnswer = confirmations.answer.bind(confirmations)
  let answerMutation = Promise.resolve()
  confirmations.answer = async (answer, policy) => {
    let returned: Awaited<ReturnType<typeof baseAnswer>> | undefined
    const operation = answerMutation.then(async () => {
      const result = await baseAnswer(answer, policy)
      const project = answer.choice ? registry.get(answer.choice.projectId) : undefined
      const pending = await unresolved.list(answer.seriesKey)
      if (pending.length > 0 && project?.teamspaceId && project.parentDocumentId) {
        const writer = dependencies.hulyWriter ?? HulyWriter.fromEnv(env)
        for (const occurrence of pending) {
          const reference = await writer.refileMeeting(occurrence.meetingId, occurrence.actionItemCount, {
            projectId: project.projectId,
            identifier: project.identifier,
            teamspaceId: project.teamspaceId,
            parentDocumentId: project.parentDocumentId
          }, occurrence.identity ? { id: occurrence.meetingId, ...occurrence.identity } : undefined)
          if (occurrence.identity && dependencies.knowledgeHandoff && !reference) {
            throw new Error('missing_refile_knowledge_reference')
          }
          if (reference && dependencies.knowledgeHandoff) {
            await dependencies.knowledgeHandoff.enqueue(reference)
            if (dependencies.knowledgeHandoff.flush) await dependencies.knowledgeHandoff.flush()
          }
        }
        await unresolved.clear(answer.seriesKey)
      }
      returned = result
    })
    answerMutation = operation.catch(() => undefined)
    await operation
    return returned as Awaited<ReturnType<typeof baseAnswer>>
  }
  const confirmMemberMeeting = async (raw: MemberMeetingProjectLink): Promise<MemberProjectLinkReceipt> => {
      const input = parseMemberMeetingProjectLink(raw)
      // Share the Slack answer queue and binding store; no second writer can
      // observe an empty key and overwrite a competing confirmed identity.
      const operation = answerMutation.then(async (): Promise<MemberProjectLinkReceipt> => {
        const project = registry.get(input.projectId)
        if (!project || project.status !== 'confirmed' || !project.teamspaceId || !project.parentDocumentId) throw new MemberProjectLinkError(503, 'member_project_filing_unavailable')
        const key = `event:${input.eventId}`, actor = `member:${input.email}`
        const existing = await bindings.get(key)
        if (existing) {
          if (existing.projectId !== input.projectId || existing.confirmedBy !== actor || existing.interactionId !== input.eventId || existing.source !== 'human' || !existing.confirmedAt) throw new MemberProjectLinkError(409, 'member_project_binding_conflict')
          return { accepted: true, changed: false, duplicate: true }
        }
        await bindings.set(key, { projectId: project.projectId, projectIdentifier: project.identifier, projectName: project.name, source: 'human', confirmedBy: actor, interactionId: input.eventId, confirmedAt: new Date().toISOString() })
        return { accepted: true, changed: true }
      })
      answerMutation = operation.then(() => undefined, () => undefined)
      return operation
    }
  const coordinator = new ProjectLinkingCoordinator(
    registry, bindings,
    memberMeetingsOnly ? { ask: async () => { throw new Error('member_meeting_confirmation_required') } }
      : new HttpProjectConfirmationPort(env.SLACK_CONNECTOR_INTERNAL_URL as string, env.INTERNAL_API_TOKEN as string),
    { fallbackChannel: '#nesterai-testing' }, undefined, undefined, unresolved
  )
  if (memberMeetingsOnly) {
    const resolve = coordinator.resolve.bind(coordinator)
    coordinator.resolve = async (input, phase) => {
      // Personal calendar selection binds exactly one submitted occurrence.
      // Provider recurrence metadata must not replace that explicit event key.
      const { recurringEventId: _recurring, icalUid: _ical, ...occurrence } = input
      const binding = /^member-meeting:[a-f0-9]{64}$/.test(input.id) ? await bindings.get(`event:${input.id}`) : undefined
      if (binding?.source === 'human' && binding.confirmedBy?.startsWith('member:') && binding.confirmedAt
        && binding.interactionId === input.id && typeof binding.projectId === 'string') {
        if (!env.KNOWLEDGE_AUTHORITY_URL || !env.KNOWLEDGE_AUTHORITY_SECRET || !env.COORDINATOR_PROJECTS_FILE || !env.HULY_WORKSPACE) throw new MemberProjectLinkError(503, 'member_project_membership_unavailable')
        try {
          const authority = createMemberProjectLinkBoundary({ token: env.MEMBER_PORTAL_INTERNAL_TOKEN as string, authorityUrl: env.KNOWLEDGE_AUTHORITY_URL, authoritySecret: env.KNOWLEDGE_AUTHORITY_SECRET, projectsFile: env.COORDINATOR_PROJECTS_FILE, workspaceId: env.HULY_WORKSPACE, registry, confirm: confirmMemberMeeting })
          await authority.confirm({ eventId: input.id, projectId: binding.projectId, email: binding.confirmedBy.slice('member:'.length) })
        } catch (error) {
          if (error instanceof MemberProjectLinkError) throw error
          throw new MemberProjectLinkError(503, 'member_project_membership_unavailable')
        }
        const result = await resolve(occurrence, phase)
        if (result.confirmation === 'already-confirmed') return result
        throw new MemberProjectLinkError(503, 'member_project_binding_unavailable')
      }
      const result = await resolve(occurrence, phase)
      return { ...result, routing: { confidence: 'unlinked', evidence: [{ evidenceId: `event:${input.id}`, occurredAt: input.startTime, quote: 'explicit member project confirmation required' }] } }
    }
  }
  return {
    registry,
    authorizedSlackUserIds,
    stop: () => { if (refreshTimer) clearInterval(refreshTimer) },
    confirmations,
    confirmMemberMeeting,
    coordinator
  }
}

function hulyRegistrySourceFromEnv(env: NodeJS.ProcessEnv): RegistrySource {
  if (!env.HULY_EMAIL || !env.HULY_PASSWORD) throw new Error('HULY_EMAIL and HULY_PASSWORD are required')
  if (!env.HULY_URL || !env.HULY_WORKSPACE) throw new Error('HULY_URL and HULY_WORKSPACE are required')
  return new HulyProjectRegistrySource(() => connectHuly(env.HULY_URL as string, {
    email: env.HULY_EMAIL as string,
    password: env.HULY_PASSWORD as string,
    workspace: env.HULY_WORKSPACE as string
  }))
}

/** Logs unrouted projects on start-up and whenever the set changes, never per refresh. */
function reportUnmapped(entries: ProjectRegistryEntry[], previous: string | undefined): string {
  const projects = entries.filter(({ teamspaceId }) => teamspaceId === undefined)
    .map(({ identifier }) => identifier).sort()
  const report = projects.join(',')
  if (report !== previous && projects.length > 0) {
    console.log(JSON.stringify({
      level: 'warn',
      event: 'project_teamspace_unmapped',
      detail: 'meetings for these projects file to the Meetings teamspace with needs-link until each has exactly one matching Teamspace',
      projects
    }))
  }
  if (report !== previous && projects.length === 0 && previous !== undefined) {
    console.log(JSON.stringify({ level: 'info', event: 'project_teamspace_all_mapped' }))
  }
  return report
}

function intervalMs(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error('PROJECT_REGISTRY_REFRESH_MS must be a non-negative integer of milliseconds')
  return parsed
}

function requiredCsv(value: string | undefined): string[] {
  const entries = value?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? []
  if (entries.length === 0) throw new Error('PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS is required when project linking is enabled')
  return entries
}
