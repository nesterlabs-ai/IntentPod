import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Bindings from a recurring meeting series to a Huly project.
 *
 * The unit of binding is the *series*, not the meeting. Google gives every
 * instance of a recurring event the same `iCalUID` and a `recurringEventId`
 * pointing at the parent, so one confirmation covers every future occurrence.
 * A one-off meeting is bound by its own uid, which still helps when the same
 * title recurs informally.
 *
 * Confirmation is always requested — but a confirmed series is never asked
 * about again, so the interruption rate decays toward zero as the calendar
 * stabilises.
 */

export type BindingSource = 'series' | 'title-key' | 'client-domain' | 'alias' | 'semantic' | 'human'

export interface ProjectBinding {
  /** Huly project _id; null means confirmed non-project work. */
  projectId: string | null
  /** Human-readable identifier, e.g. GMA — kept for diagnostics. */
  projectIdentifier: string | null
  projectName: string | null
  /** Which cascade layer produced this, so trust level is auditable. */
  source: BindingSource
  /** Set when a human confirmed it; unconfirmed bindings stay advisory. */
  confirmedBy?: string
  confirmedAt?: string
  /** Durable idempotency key for the Slack interaction that wrote this binding. */
  interactionId?: string
}

export interface BindingStore {
  get(seriesKey: string): Promise<ProjectBinding | undefined>
  set(seriesKey: string, binding: ProjectBinding): Promise<void>
  all(): Promise<Record<string, ProjectBinding>>
}

export class InMemoryBindingStore implements BindingStore {
  private readonly entries = new Map<string, ProjectBinding>()
  async get(seriesKey: string): Promise<ProjectBinding | undefined> { return this.entries.get(seriesKey) }
  async set(seriesKey: string, binding: ProjectBinding): Promise<void> { this.entries.set(seriesKey, binding) }
  async all(): Promise<Record<string, ProjectBinding>> { return Object.fromEntries(this.entries) }
}

export class FileBindingStore implements BindingStore {
  private mutation = Promise.resolve()

  constructor(private readonly path: string) {}

  async get(seriesKey: string): Promise<ProjectBinding | undefined> {
    return (await this.read())[seriesKey]
  }

  async set(seriesKey: string, binding: ProjectBinding): Promise<void> {
    const operation = this.mutation.then(async () => {
      const current = await this.read()
      current[seriesKey] = binding
      await mkdir(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${randomBytes(8).toString('hex')}.tmp`
      try {
        await writeFile(temporary, `${JSON.stringify(current, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        await rename(temporary, this.path)
      } finally { await unlink(temporary).catch(() => undefined) }
    })
    this.mutation = operation.catch(() => undefined)
    await operation
  }

  async all(): Promise<Record<string, ProjectBinding>> {
    return this.read()
  }

  private async read(): Promise<Record<string, ProjectBinding>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('invalid_binding_store')
      return parsed as Record<string, ProjectBinding>
    } catch (error) {
      if (isMissingFile(error)) return {}
      if (error instanceof Error && error.message === 'invalid_binding_store') throw error
      throw new Error('invalid_binding_store', { cause: error })
    }
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/**
 * Stable key for a meeting series. Prefers the recurrence parent, then the
 * shared iCalUID, then the event's own id — most stable identifier available.
 */
export function seriesKeyFor(event: {
  recurringEventId?: string
  icalUid?: string
  id: string
}): string {
  if (event.recurringEventId) return `recurring:${event.recurringEventId}`
  if (event.icalUid) return `ical:${event.icalUid}`
  return `event:${event.id}`
}

export interface ProjectOption {
  projectId: string
  identifier: string
  name: string
}

export interface ConfirmationAnswer {
  seriesKey: string
  choice: ProjectOption | null
  answeredBy: { slackUserId: string; name?: string }
  interactionId?: string
}

export interface ConfirmationPolicy {
  authorizedSlackUserIds: string[]
  allowedProjectIds?: string[]
  allowRebind?: boolean
}

export class ConfirmationService {
  constructor(
    private readonly store: BindingStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async answer(answer: ConfirmationAnswer, policy: ConfirmationPolicy): Promise<{
    accepted: true
    changed: boolean
    duplicate?: true
  }> {
    if (!policy.authorizedSlackUserIds.includes(answer.answeredBy.slackUserId)) throw new Error('not_authorized')
    if (answer.choice !== null && policy.allowedProjectIds && !policy.allowedProjectIds.includes(answer.choice.projectId)) {
      throw new Error('invalid_project')
    }
    const existing = await this.store.get(answer.seriesKey)
    if (answer.interactionId && existing?.interactionId === answer.interactionId) {
      return { accepted: true, changed: false, duplicate: true }
    }
    const nextProjectId = answer.choice?.projectId ?? null
    if (existing && existing.projectId !== nextProjectId && !policy.allowRebind) throw new Error('rebind_not_allowed')
    const changed = existing?.projectId !== nextProjectId
    if (changed || !existing) {
      await this.store.set(answer.seriesKey, {
        projectId: nextProjectId,
        projectIdentifier: answer.choice?.identifier ?? null,
        projectName: answer.choice?.name ?? null,
        source: 'human',
        confirmedBy: answer.answeredBy.slackUserId,
        confirmedAt: this.now().toISOString(),
        ...(answer.interactionId ? { interactionId: answer.interactionId } : {})
      })
    }
    return { accepted: true, changed }
  }
}

export interface ConfirmationRequest {
  meetingName: string
  startTime: string
  seriesKey: string
  /** Present when the cascade produced a candidate; absent means "no idea". */
  suggestion?: { option: ProjectOption; source: BindingSource; rationale: string }
  options: ProjectOption[]
  isRecurring: boolean
}

/** Slack's static_select caps options at 100. */
const MAX_SELECT_OPTIONS = 100

/**
 * Block Kit payload for the confirmation prompt. A suggested match renders as
 * a one-click Confirm plus an override picker; no suggestion renders as the
 * picker alone, so the two cases share one message shape.
 */
export function buildConfirmationBlocks(request: ConfirmationRequest): Array<Record<string, unknown>> {
  const when = new Date(request.startTime)
  const whenText = Number.isFinite(when.getTime())
    ? when.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
    : request.startTime

  const header = request.suggestion
    ? `*${escapeMrkdwn(request.meetingName)}* — I think this belongs to *${escapeMrkdwn(request.suggestion.option.name)}*.`
    : `*${escapeMrkdwn(request.meetingName)}* — I could not work out which project this belongs to.`

  const context = request.suggestion
    ? `${whenText} · matched by ${request.suggestion.source} · ${escapeMrkdwn(request.suggestion.rationale)}`
    : `${whenText} · no confident match`

  const blocks: Array<Record<string, unknown>> = [
    { type: 'section', text: { type: 'mrkdwn', text: header } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: context }] }
  ]

  if (request.isRecurring) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_Recurring meeting — I will only ask once for this series._' }]
    })
  }

  const selectOptions = request.options.slice(0, MAX_SELECT_OPTIONS).map((option) => ({
    text: { type: 'plain_text', text: `${option.identifier} · ${option.name}`.slice(0, 75) },
    value: option.projectId
  }))

  const elements: Array<Record<string, unknown>> = []
  if (request.suggestion) {
    elements.push({
      type: 'button',
      style: 'primary',
      text: { type: 'plain_text', text: 'Confirm' },
      action_id: 'project_confirm',
      value: JSON.stringify({ seriesKey: request.seriesKey, projectId: request.suggestion.option.projectId })
    })
  }
  elements.push({
    type: 'static_select',
    placeholder: { type: 'plain_text', text: request.suggestion ? 'Choose a different project' : 'Choose a project' },
    action_id: 'project_select',
    options: selectOptions
  })
  elements.push({
    type: 'button',
    text: { type: 'plain_text', text: 'Not project work' },
    action_id: 'project_none',
    value: JSON.stringify({ seriesKey: request.seriesKey })
  })

  blocks.push({ type: 'actions', block_id: `project_link:${request.seriesKey}`, elements })
  return blocks
}

/**
 * Reads the pieces we need out of a Slack interactivity payload without
 * pulling in the whole envelope shape.
 */
export interface ParsedInteraction {
  action: 'project_confirm' | 'project_select' | 'project_none'
  seriesKey: string
  projectId?: string
  userId: string
  userName?: string
  channelId?: string
  messageTs?: string
  responseUrl?: string
}

export function parseInteraction(payload: unknown): ParsedInteraction | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.actions) || payload.actions.length === 0) return undefined
  const action = payload.actions[0]
  if (!isRecord(action) || typeof action.action_id !== 'string') return undefined
  if (!['project_confirm', 'project_select', 'project_none'].includes(action.action_id)) return undefined

  const user = isRecord(payload.user) ? payload.user : {}
  if (typeof user.id !== 'string') return undefined

  // Confirm/none carry their context in the button value; the select carries the
  // chosen project in selected_option and the series in the block_id.
  let seriesKey: string | undefined
  let projectId: string | undefined

  if (typeof action.value === 'string') {
    try {
      const decoded: unknown = JSON.parse(action.value)
      if (isRecord(decoded)) {
        if (typeof decoded.seriesKey === 'string') seriesKey = decoded.seriesKey
        if (typeof decoded.projectId === 'string') projectId = decoded.projectId
      }
    } catch { /* fall through to block_id */ }
  }
  if (seriesKey === undefined && typeof action.block_id === 'string' && action.block_id.startsWith('project_link:')) {
    seriesKey = action.block_id.slice('project_link:'.length)
  }
  if (isRecord(action.selected_option) && typeof action.selected_option.value === 'string') {
    projectId = action.selected_option.value
  }
  if (seriesKey === undefined) return undefined

  const channel = isRecord(payload.channel) ? payload.channel : {}
  const message = isRecord(payload.message) ? payload.message : {}

  return {
    action: action.action_id as ParsedInteraction['action'],
    seriesKey,
    ...(projectId ? { projectId } : {}),
    userId: user.id,
    ...(typeof user.name === 'string' ? { userName: user.name } : {}),
    ...(typeof channel.id === 'string' ? { channelId: channel.id } : {}),
    ...(typeof message.ts === 'string' ? { messageTs: message.ts } : {}),
    ...(typeof payload.response_url === 'string' ? { responseUrl: payload.response_url } : {})
  }
}

function escapeMrkdwn(text: string): string {
  return text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char] as string)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
