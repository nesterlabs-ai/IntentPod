import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { MeetingTranscript } from '@nester/core'
import { MemberProjectLinkError, parseMemberMeetingProjectLink, type MemberProjectLinkBoundary } from './member-project-link.js'

type Project = { id: string; kind?: 'space'; board?: { provider: string; workspaceId: string; projectId: string; connectionId?: string } }
type Binding = { eventId: string; projectId: string; email: string; boardHash: string }
type State = { version: 1; bindings: Record<string, Binding> }
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const boardHash = (project: Project) => hash(Object.fromEntries(Object.entries(project.kind==='space'?{id:project.id,kind:'space'}:project.board!).sort(([a], [b]) => a.localeCompare(b))))

/** A member meeting enters the delivery inbox without a provider-specific document write. */
export function createMemberCapture(options: {
  token: string; coordinatorUrl: string; coordinatorToken: string; stateFile: string; fetchClient?: typeof fetch
}): {
  boundary: MemberProjectLinkBoundary
  acceptBot(bot: { id: string; metadata?: Record<string, unknown> }): Promise<boolean>
  write(meeting: MeetingTranscript): Promise<string>
} {
  const url = new URL(options.coordinatorUrl)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || options.token.length < 24 || options.coordinatorToken.length < 24) throw new Error('invalid_member_capture_configuration')
  const base = url.toString().replace(/\/+$/, '')
  const fetchClient = options.fetchClient ?? fetch
  let pending: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const work = pending.then(fn); pending = work.catch(() => undefined); return work }
  const read = async (): Promise<State> => {
    try {
      const text = await readFile(options.stateFile, 'utf8')
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('state_limit')
      const state: unknown = JSON.parse(text)
      if (!record(state) || state.version !== 1 || !record(state.bindings) || Object.entries(state.bindings).some(([key, binding]) => !record(binding) || key !== binding.eventId || !/^member-meeting:[a-f0-9]{64}$/.test(key) || typeof binding.projectId !== 'string' || typeof binding.email !== 'string' || !/^[a-f0-9]{64}$/.test(binding.boardHash))) throw new Error('invalid_state')
      return state as State
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, bindings: {} }; throw new MemberProjectLinkError(503, 'member_capture_state_unavailable') }
  }
  const save = async (state: State) => {
    await mkdir(dirname(options.stateFile), { recursive: true, mode: 0o700 })
    const temporary = `${options.stateFile}.${randomBytes(8).toString('hex')}.tmp`
    await writeFile(temporary, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temporary, options.stateFile)
  }
  const api = async (path: string, body?: unknown): Promise<Record<string, any>> => {
    try {
      const response = await fetchClient(base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${options.coordinatorToken}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const reader = response.body?.getReader(); const parts: Uint8Array[] = []; let length = 0
      if (reader) try { for (;;) { const part = await reader.read(); if (part.done) break; length += part.value.byteLength; if (length > 2 * 1024 * 1024) throw new Error('response_limit'); parts.push(part.value) } } finally { await reader.cancel().catch(() => undefined) }
      if (!response.ok) throw new MemberProjectLinkError(response.status === 403 ? 403 : 503, response.status === 403 ? 'member_project_forbidden' : 'member_capture_coordinator_unavailable')
      const result: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
      if (!record(result)) throw new Error('invalid_response')
      return result
    } catch (error) { if (error instanceof MemberProjectLinkError) throw error; throw new MemberProjectLinkError(503, 'member_capture_coordinator_unavailable') }
  }
  const project = async (id: string, logicalOnly = false): Promise<Project> => {
    const result = await api('/v1/projects')
    if (!Array.isArray(result.projects)) throw new MemberProjectLinkError(503, 'member_project_registry_unavailable')
    const matches = result.projects.filter((row: unknown) => record(row) && (row.kind==='space'||record(row.board)) && (row.id === id || !logicalOnly && row.board && !row.board.connectionId && row.board.projectId === id))
    if (matches.length !== 1) throw new MemberProjectLinkError(403, 'member_project_not_configured')
    return matches[0] as Project
  }
  const authorize = async (selected: Project, email: string) => {
    const access = await api('/v1/access', { projectId: selected.id, email, action: 'propose' })
    if (access.allowed !== true) throw new MemberProjectLinkError(403, 'member_project_forbidden')
  }
  const admitted = async (eventId: string): Promise<Binding | undefined> => {
    await pending
    const state = await read()
    if (!Object.hasOwn(state.bindings, eventId)) return undefined
    const binding = state.bindings[eventId]!
    const selected = await project(binding.projectId, true)
    if (boardHash(selected) !== binding.boardHash) throw new MemberProjectLinkError(403, 'member_project_binding_changed')
    await authorize(selected, binding.email)
    return binding
  }
  return {
    boundary: {
      token: options.token,
      async confirm(raw) {
        const input = parseMemberMeetingProjectLink(raw)
        const selected = await project(input.projectId)
        await authorize(selected, input.email)
        const binding: Binding = { eventId: input.eventId, projectId: selected.id, email: input.email, boardHash: boardHash(selected) }
        return serial(async () => {
          const state = await read()
          const previous = Object.hasOwn(state.bindings, input.eventId) ? state.bindings[input.eventId] : undefined
          if (previous) {
            if (JSON.stringify(previous) !== JSON.stringify(binding)) throw new MemberProjectLinkError(409, 'member_project_link_conflict')
            return { accepted: true as const, changed: false, duplicate: true as const }
          }
          state.bindings[input.eventId] = binding
          await save(state)
          return { accepted: true as const, changed: true }
        })
      }
    },
    async acceptBot(bot) {
      let context: unknown = bot.metadata?.project_link_context
      try { if (typeof context === 'string') context = JSON.parse(context) } catch { return false }
      if (!record(context) || typeof context.eventId !== 'string' || !/^member-meeting:[a-f0-9]{64}$/.test(context.eventId)) return false
      try { return !!await admitted(context.eventId) } catch (error) { if (error instanceof MemberProjectLinkError && error.status === 403) return false; throw error }
    },
    async write(meeting) {
      const eventId = meeting.projectLink?.eventId
      if (!eventId || !/^member-meeting:[a-f0-9]{64}$/.test(eventId)) throw new MemberProjectLinkError(403, 'member_meeting_unconfirmed')
      const binding = await admitted(eventId)
      if (!binding) throw new MemberProjectLinkError(403, 'member_meeting_unconfirmed')
      const transcript = meeting.utterances?.map(item => `${item.speaker}: ${item.text}`).join('\n') || meeting.notes || ''
      if (!transcript.trim() || transcript.length > 120_000 || Buffer.byteLength(transcript) > 256 * 1024) throw new MemberProjectLinkError(413, 'member_transcript_requires_bounded_context')
      const receipt = await api('/v1/meetings', { eventId, projectId: binding.projectId, actorId: `member:${binding.email}`, transcript, sources: [{ id: `attendee:${meeting.id}`, source: meeting.topic, revision: hash({ id: meeting.id, transcript }) }] })
      if (receipt.eventId !== eventId || !['queued', 'planned'].includes(receipt.status)) throw new MemberProjectLinkError(503, 'member_capture_receipt_unverified')
      return `coordinator:${eventId}`
    }
  }
}
