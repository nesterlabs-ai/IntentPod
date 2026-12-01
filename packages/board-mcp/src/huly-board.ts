import { createHash } from 'node:crypto'
import { type BoardAdapter, type BoardTask, type DeliveryAction, type FeatureScope, type ProjectBinding, type WorkState } from '@nester/delivery'
import { FileMutationJournal, type MutationJournal } from './journal.js'
import { McpError, record, StreamableHttpMcpClient, type McpHttpConfig } from './mcp-client.js'

export interface HulyMcpConfig extends McpHttpConfig {
  hulyUrl: string
  workspace: string
  endpointToken: string
  accountToken: string
  stateMap?: Partial<Record<WorkState, string>>
  mutationJournalDirectory?: string
  pageSize?: number
  maxScanItems?: number
  projectIdentifiers?: Record<string, string>
  toolNames?: Partial<Record<'getTask' | 'listTasks' | 'createTask' | 'updateTask' | 'listComments' | 'addComment' | 'getDocument', string>>
}
export type BoardAuthority = (input: { project: ProjectBinding; actorId: string; action: DeliveryAction }) => Promise<boolean>
export interface BoardChanges { tasks: BoardTask[]; cursor: { modifiedAt: number; seen: string[] }; truncated: boolean }
export interface HulyMcpDependencies {
  fetch?: typeof fetch
  journal?: MutationJournal
  /** The pinned issue tools require a human project identifier, not a raw Huly object ID. */
  resolveProjectIdentifier?(project: ProjectBinding): Promise<string | undefined>
}

export class HulyMcpBoardAdapter implements BoardAdapter {
  async getContext(input: {project:ProjectBinding;actorId:string;requireComplete?:boolean}) {
    if(!await this.checkAccess({...input,action:'read'}))throw new McpError('source_access_revoked','Current project access is required to import board knowledge')
    const tasks=await this.listTasks(input.project)
    const records=tasks.map(({task})=>{
      const text=[`# ${task.title}`,task.description,task.state?`Board state at capture: ${task.state}`:''].filter(Boolean).join('\n\n')
      return {id:task.id,projectId:input.project.id,source:'huly',revision:task.revision??createHash('sha256').update(text).digest('hex'),text,...(task.url?{url:task.url}:{})}
    })
    if(!await this.checkAccess({...input,action:'read'}))throw new McpError('source_access_revoked','Project access changed while importing board knowledge')
    return records
  }
  readonly client: StreamableHttpMcpClient
  private readonly journal: MutationJournal
  private readonly tools: Record<string, string>
  private readonly operations = new Map<string, Promise<unknown>>()

  constructor(private readonly config: HulyMcpConfig, private readonly authority?: BoardAuthority, private readonly dependencies: HulyMcpDependencies = {}) {
    const huly = new URL(config.hulyUrl)
    if (huly.username || huly.password || huly.search || huly.hash || !config.workspace.trim() || !config.endpointToken.trim() || !config.accountToken.trim()) throw new McpError('invalid_configuration', 'Huly MCP requires a workspace and separate endpoint/account credentials')
    if (huly.protocol !== 'https:' && !(config.allowInsecureHttp && huly.protocol === 'http:')) throw new McpError('invalid_configuration', 'Huly requires HTTPS or explicit internal HTTP configuration')
    this.client = new StreamableHttpMcpClient({ ...config, headers: { ...config.headers, authorization: `Bearer ${config.endpointToken}`, 'x-huly-url': config.hulyUrl, 'x-huly-workspace': config.workspace, 'x-huly-token': config.accountToken } }, dependencies.fetch)
    this.journal = dependencies.journal ?? new FileMutationJournal(config.mutationJournalDirectory ?? '.data/board-mcp-mutations')
    this.tools = { getTask: 'get_issue', listTasks: 'list_issues', createTask: 'create_issue', updateTask: 'update_issue', listComments: 'list_comments', addComment: 'add_comment', getDocument: 'get_document', ...config.toolNames }
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env, authority?: BoardAuthority, dependencies: HulyMcpDependencies = {}): HulyMcpBoardAdapter {
    const required = (name: string) => { const value = env[name]?.trim(); if (!value) throw new McpError('invalid_configuration', `${name} is required`); return value }
    let stateMap: Partial<Record<WorkState, string>> = {}
    if (env.HULY_STATE_MAP) { try { stateMap = JSON.parse(env.HULY_STATE_MAP) as Partial<Record<WorkState, string>> } catch { throw new McpError('invalid_configuration', 'HULY_STATE_MAP must be JSON') } }
    if (!record(stateMap) || Object.values(stateMap).some((value) => typeof value !== 'string' || !value.trim())) throw new McpError('invalid_configuration', 'HULY_STATE_MAP must map delivery states to exact workflow status names')
    let projectIdentifiers: Record<string, string> | undefined
    if (env.HULY_PROJECT_IDENTIFIERS) {
      try { const value: unknown = JSON.parse(env.HULY_PROJECT_IDENTIFIERS); if (!record(value) || Object.values(value).some((item) => typeof item !== 'string' || !item.trim())) throw new Error('invalid map'); projectIdentifiers = value as Record<string, string> } catch { throw new McpError('invalid_configuration', 'HULY_PROJECT_IDENTIFIERS must map stable project IDs to human identifiers') }
    }
    return new HulyMcpBoardAdapter({ endpoint: required('HULY_MCP_URL'), hulyUrl: required('HULY_URL'), workspace: required('HULY_WORKSPACE'), endpointToken: required('HULY_MCP_TOKEN'), accountToken: required('HULY_TOKEN'), stateMap, projectIdentifiers, allowInsecureHttp: env.HULY_MCP_ALLOW_HTTP === 'true', mutationJournalDirectory: env.HULY_MCP_JOURNAL_DIRECTORY }, authority, dependencies)
  }

  async checkAccess(input: Parameters<BoardAdapter['checkAccess']>[0]): Promise<boolean> {
    if (!input.actorId || !this.matches(input.project) || !this.authority) return false
    try { return await this.authority(input) === true } catch { return false }
  }

  async getTask(input: Parameters<BoardAdapter['getTask']>[0]): Promise<BoardTask | null> {
    this.assertProject(input.project)
    const args = await this.taskArguments(this.tools.getTask, input.project, input.taskId)
    let response: unknown
    try { response = await this.client.call(this.tools.getTask, args) } catch (error) { if (error instanceof McpError && ['IssueNotFound', 'IssueNotFoundError'].includes(error.providerTag ?? '')) return null; throw error }
    const value = unwrap(response, 'issue')
    if (value === null || record(value) && value.found === false) return null
    return this.toTask(value, input.project, args.project as string)
  }

  async createTask(input: Parameters<BoardAdapter['createTask']>[0]): Promise<BoardTask> {
    this.assertProject(input.project)
    const marker = correlationMarker(input.correlationId)
    const description = renderScope(input.scope, input.scopeHash, marker)
    const args = { project: await this.projectIdentifier(input.project), title: input.scope.title, description }
    await this.client.tool(this.tools.createTask)
    const key = this.key(input.project, `create:${input.correlationId}`)
    return this.serial(key, async () => {
      const previous = await this.journal.begin(key, fingerprint(args))
      if (previous.record.phase === 'complete') {
        if (!record(previous.record.receipt) || previous.record.receipt.projectId !== input.project.id) throw new McpError('journal_unavailable', 'Board receipt does not match its project')
        return previous.record.receipt as unknown as BoardTask
      }
      const existing = await this.findMarkedTask(input.project, marker, input.scopeHash, input.scope.title)
      if (existing) { await this.journal.complete(key, existing); return existing }
      if (!previous.fresh) throw new McpError('outcome_unknown', 'Previous board task creation is unresolved; reconciliation found no receipt and a new create was refused', true)
      try {
        const result = await this.client.call(this.tools.createTask, args, true)
        const raw = unwrap(result, 'issue')
        let created: BoardTask
        if (record(raw) && typeof raw.title === 'string' && (typeof raw.issueId === 'string' || typeof raw.id === 'string' || typeof raw._id === 'string' || typeof raw.identifier === 'string')) created = this.toTask({ ...raw, description: typeof raw.description === 'string' ? raw.description : description }, input.project, args.project)
        else {
          const id = record(raw) ? firstText(raw.issueId, raw.id, raw._id, raw.identifier) : undefined
          const found = id ? await this.getTask({ project: input.project, taskId: id }) : await this.findMarkedTask(input.project, marker, input.scopeHash, input.scope.title)
          if (!found) throw new McpError('outcome_unknown', 'Task creation returned no verifiable identity', true)
          created = found
        }
        await this.journal.complete(key, created)
        return created
      } catch (error) {
        await this.journal.uncertain(key)
        const found = await this.findMarkedTask(input.project, marker, input.scopeHash, input.scope.title).catch(() => null)
        if (found) { await this.journal.complete(key, found); return found }
        if (error instanceof McpError && !error.outcomeUnknown) throw error
        throw new McpError('outcome_unknown', 'Board task creation outcome is unresolved; duplicate creation was refused', true)
      }
    })
  }

  async addComment(input: Parameters<BoardAdapter['addComment']>[0]): Promise<void> {
    this.assertProject(input.project)
    const marker = correlationMarker(input.correlationId)
    const body = `${input.body}\n\n${marker}`
    const tool = await this.client.tool(this.tools.addComment)
    const fields = record(tool.inputSchema.properties) ? tool.inputSchema.properties : {}
    const contentField = ['body', 'message', 'comment'].find((field) => field in fields)
    if (!contentField) throw new McpError('capability_unavailable', 'Huly add_comment schema exposes no supported comment field')
    const args = { ...await this.taskArguments(this.tools.addComment, input.project, input.taskId), [contentField]: body }
    const key = this.key(input.project, `comment:${input.correlationId}`)
    await this.serial(key, async () => {
      const previous = await this.journal.begin(key, fingerprint(args))
      if (previous.record.phase === 'complete') return
      if (await this.hasComment(input.project, input.taskId, marker)) { await this.journal.complete(key, { taskId: input.taskId }); return }
      if (!previous.fresh) throw new McpError('outcome_unknown', 'Previous board comment is unresolved; duplicate append was refused', true)
      try { await this.client.call(this.tools.addComment, args, true); await this.journal.complete(key, { taskId: input.taskId }) }
      catch (error) {
        await this.journal.uncertain(key)
        if (await this.hasComment(input.project, input.taskId, marker).catch(() => false)) { await this.journal.complete(key, { taskId: input.taskId }); return }
        throw error
      }
    })
  }

  async updateTask(input: Parameters<BoardAdapter['updateTask']>[0]): Promise<BoardTask> {
    this.assertProject(input.project)
    const status = this.config.stateMap?.[input.state]
    if (!status) throw new McpError('capability_unavailable', `Configure an exact Huly workflow status for delivery state ${input.state}`)
    const args = { ...await this.taskArguments(this.tools.updateTask, input.project, input.taskId), status }
    const key = this.key(input.project, `update:${input.correlationId}`)
    return this.serial(key, async () => {
      const current = await this.getTask(input)
      if (!current) throw new McpError('task_not_found', 'Board task does not exist')
      const previous = await this.journal.begin(key, fingerprint(args))
      if (previous.record.phase === 'complete') {
        if (current.state !== status) throw new McpError('revision_conflict', 'A previously applied board status was changed; stale replay cannot overwrite it')
        return current
      }
      if (!previous.fresh && current.state === status) { await this.journal.complete(key, current); return current }
      if (!previous.fresh) throw new McpError('outcome_unknown', 'Previous board status write is unresolved; automatic overwrite was refused', true)
      if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) throw new McpError('revision_conflict', 'Board task changed after its approved revision')
      if (current.state === status) { await this.journal.complete(key, current); return current }
      try {
        await this.client.call(this.tools.updateTask, args, true)
        const updated = await this.getTask(input)
        if (!updated || updated.state !== status) throw new McpError('outcome_unknown', 'Board status could not be verified after writing', true)
        await this.journal.complete(key, updated)
        return updated
      } catch (error) { await this.journal.uncertain(key); throw error }
    })
  }

  async getArtifact(input: { project: ProjectBinding; teamspace: string; document: string }): Promise<{ id: string; content: string; revision: string; url?: string }> {
    this.assertProject(input.project)
    const result = unwrap(await this.client.call(this.tools.getDocument, { teamspace: input.teamspace, document: input.document }), 'document')
    if (!record(result)) throw new McpError('invalid_response', 'Huly document result is invalid')
    const id = firstText(result.id, result._id), content = typeof result.content === 'string' ? result.content : typeof result.markdown === 'string' ? result.markdown : undefined
    if (!id || content === undefined) throw new McpError('invalid_response', 'Huly document has no identity or Markdown content')
    return { id, content, revision: revision(result), ...(typeof result.url === 'string' ? { url: result.url } : {}) }
  }

  /** Callers persist this cursor only after committing custody of all returned tasks. */
  async pollChanges(input: { project: ProjectBinding; cursor?: { modifiedAt: number; seen: string[] }; overlapMs?: number }): Promise<BoardChanges> {
    const tasks = await this.listTasks(input.project)
    const since = Math.max(0, (input.cursor?.modifiedAt ?? 0) - (input.overlapMs ?? 60_000))
    const seen = new Set(input.cursor?.seen ?? [])
    const changed = tasks.filter((item) => item.modifiedAt >= since && !seen.has(`${item.task.id}:${item.task.revision}`))
    const high = Math.max(input.cursor?.modifiedAt ?? 0, ...tasks.map((item) => item.modifiedAt))
    const window = tasks.filter((item) => item.modifiedAt >= Math.max(0, high - (input.overlapMs ?? 60_000))).map((item) => `${item.task.id}:${item.task.revision}`)
    return { tasks: changed.map((item) => item.task), cursor: { modifiedAt: high, seen: window }, truncated: false }
  }

  private async findMarkedTask(project: ProjectBinding, marker: string, expectedScopeHash?: string, expectedTitle?: string): Promise<BoardTask | null> {
    const tasks = await this.listTasks(project, expectedTitle)
    const complete: BoardTask[] = []
    for (const { task } of tasks) {
      if (task.description) complete.push(task)
      else { const full = await this.getTask({ project, taskId: task.id }); if (full) complete.push(full) }
    }
    const found = complete.filter((task) => task.description.includes(marker))
    if (found.length > 1) throw new McpError('correlation_conflict', 'Multiple board tasks carry the same correlation marker')
    if (found[0] && (expectedScopeHash && !found[0].description.includes(`Scope revision: ${expectedScopeHash}`) || expectedTitle && found[0].title !== expectedTitle)) throw new McpError('correlation_conflict', 'Board operation marker does not match its approved scope')
    return found[0] ?? null
  }

  private async listTasks(project: ProjectBinding, exactTitle?: string): Promise<Array<{ task: BoardTask; modifiedAt: number }>> {
    this.assertProject(project)
    const tool = await this.client.tool(this.tools.listTasks)
    const props = record(tool.inputSchema.properties) ? tool.inputSchema.properties : {}
    const size = this.scanLimit(tool.inputSchema)
    const identifier = await this.projectIdentifier(project)
    const args: Record<string, unknown> = { project: identifier }
    if ('limit' in props) args.limit = size
    // In 0.55.0 titleSearch becomes escaped SQL LIKE; descriptionSearch becomes fulltext $search.
    // A narrowed title scan avoids unrelated large backlogs while keeping uncertain old titles unresolved.
    if (exactTitle !== undefined) {
      if ('titleSearch' in props) args.titleSearch = exactTitle
      else if ('titleRegex' in props) args.titleRegex = exactTitle.replace(/[\\%_()|*+?\[\]{}]/g, '\\$&')
    }
    const result = await this.client.call(this.tools.listTasks, args)
    const items = list(result, ['issues', 'items', 'results'])
    const total = record(result) && typeof result.total === 'number' ? result.total : record(result) && typeof result.count === 'number' ? result.count : undefined
    // The pinned server is limit-based, not a stable paginated change stream. A full page is an explicit gap.
    if (items.length >= size || total !== undefined && total > items.length) throw new McpError('scan_incomplete', 'Board task scan is incomplete; narrow the project or increase the verified scan bound')
    const tasks: Array<{ task: BoardTask; modifiedAt: number }> = []
    for (const item of items) {
      const summary = this.toTask(item, project, identifier)
      if (exactTitle !== undefined && summary.title !== exactTitle) continue
      // The published list_issues result omits description and project. Hydrate before exposing a scope snapshot.
      const task = await this.getTask({ project, taskId: summary.id })
      if (!task) continue
      const raw = record(item) ? item : {}
      const date = firstText(raw.modifiedAt, raw.updatedAt)
      const modifiedAt = typeof raw.modifiedOn === 'number' ? raw.modifiedOn : date ? Date.parse(date) : 0
      tasks.push({ task, modifiedAt: Number.isFinite(modifiedAt) ? modifiedAt : 0 })
    }
    return tasks
  }

  private async hasComment(project: ProjectBinding, taskId: string, marker: string): Promise<boolean> {
    const tool = await this.client.tool(this.tools.listComments)
    const properties = record(tool.inputSchema.properties) ? tool.inputSchema.properties : {}
    const limit = this.scanLimit(tool.inputSchema)
    const args = { ...await this.taskArguments(this.tools.listComments, project, taskId), ...('limit' in properties ? { limit } : {}) }
    const result = await this.client.call(this.tools.listComments, args)
    const comments = list(result, ['comments', 'items', 'results'])
    const total = record(result) && typeof result.total === 'number' ? result.total : record(result) && typeof result.count === 'number' ? result.count : undefined
    if (comments.length >= limit || total !== undefined && total > comments.length) throw new McpError('scan_incomplete', 'Board comment scan is incomplete; refusing an unverified append')
    return comments.some((item) => record(item) && [item.body, item.message, item.content].some((body) => typeof body === 'string' && body.includes(marker)))
  }

  private toTask(value: unknown, project: ProjectBinding, identifier: string): BoardTask {
    if (!record(value)) throw new McpError('invalid_response', 'Huly issue returned no task object')
    const id = firstText(value.issueId, value.id, value._id, value.identifier), title = typeof value.title === 'string' ? value.title : firstText(value.name)
    if (!id || title === undefined) throw new McpError('invalid_response', 'Huly issue has no stable identity or title')
    const actualProjects = record(value.project) ? [value.project.identifier, value.project.id, value.project._id].filter((item): item is string => typeof item === 'string') : [value.projectId, value.project].filter((item): item is string => typeof item === 'string')
    if (actualProjects.length && !actualProjects.some((value) => value === project.board.projectId || value === identifier)) throw new McpError('project_mismatch', 'Huly issue belongs to a different project')
    const state = record(value.status) ? firstText(value.status.name, value.status.label, value.status.id) : firstText(value.status, value.state)
    return { id, projectId: project.id, title, description: typeof value.description === 'string' ? value.description : '', revision: typeof value.revision === 'string' ? value.revision : revision(value), ...(state ? { state } : {}), ...(typeof value.url === 'string' ? { url: value.url } : {}) }
  }

  private matches(project: ProjectBinding): boolean { return ['huly', 'space'].includes(project.board.provider) && project.board.workspaceId === this.config.workspace }
  private async taskArguments(toolName: string, project: ProjectBinding, taskId: string): Promise<Record<string, unknown>> {
    const tool = await this.client.tool(toolName)
    const properties = record(tool.inputSchema.properties) ? tool.inputSchema.properties : {}
    const identifier = ['identifier', 'issueIdentifier', 'issue', 'issueId'].find((key) => key in properties)
    if (!identifier) throw new McpError('capability_unavailable', `MCP tool ${toolName} has no supported issue identifier parameter`)
    return { project: await this.projectIdentifier(project), [identifier]: taskId }
  }
  private async projectIdentifier(project: ProjectBinding): Promise<string> {
    const explicit = this.config.projectIdentifiers?.[project.id] ?? this.config.projectIdentifiers?.[project.board.projectId]
    const resolved = this.dependencies.resolveProjectIdentifier ? await this.dependencies.resolveProjectIdentifier(project) : explicit ?? project.board.projectId
    if (typeof resolved !== 'string' || !resolved.trim() || resolved.length > 200 || /[\r\n]/.test(resolved)) throw new McpError('project_identifier_required', 'Resolve the stable Huly project ID to its current human identifier before using the pinned MCP tools')
    if (!this.dependencies.resolveProjectIdentifier && !explicit && !/^[A-Z][A-Z0-9_]{0,19}$/.test(resolved)) throw new McpError('project_identifier_required', 'Pinned Huly tools require a human project identifier; configure a verified project identifier resolver')
    return resolved
  }
  private scanLimit(schema: Record<string, unknown>): number {
    const properties = record(schema.properties) ? schema.properties : {}
    let limit = record(properties.limit) ? properties.limit : {}
    if (typeof limit.$ref === 'string' && limit.$ref.startsWith('#/')) {
      let resolved: unknown = schema
      for (const part of limit.$ref.slice(2).split('/')) resolved = record(resolved) ? resolved[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined
      if (record(resolved)) limit = resolved
    }
    // 0.55.0 has a strict max of 200 and no pagination cursor. A saturated scan must fail visibly.
    const cap = typeof limit.maximum === 'number' ? limit.maximum : 200
    const size = Math.min(this.config.maxScanItems ?? cap, cap)
    if (!Number.isSafeInteger(size) || size < 1) throw new McpError('invalid_configuration', 'Board scan bound must be a positive integer')
    return size
  }
  private assertProject(project: ProjectBinding): void { if (!this.matches(project)) throw new McpError('project_mismatch', 'Project is outside the configured board provider or workspace') }
  private key(project: ProjectBinding, suffix: string): string { return `${project.board.workspaceId}:${project.board.projectId}:${suffix}` }
  private async serial<T>(key: string, callback: () => Promise<T>): Promise<T> {
    const existing = this.operations.get(key)
    if (existing) { await existing; return callback() }
    const run = callback(); this.operations.set(key, run)
    try { return await run } finally { if (this.operations.get(key) === run) this.operations.delete(key) }
  }
}

function unwrap(value: unknown, field: string): unknown {
  if (record(value) && field in value) return value[field]
  if (record(value) && 'result' in value && record(value.result)) return unwrap(value.result, field)
  return value
}
function list(value: unknown, fields: string[]): unknown[] {
  if (Array.isArray(value)) return value
  if (record(value)) for (const field of fields) if (Array.isArray(value[field])) return value[field] as unknown[]
  throw new McpError('invalid_response', 'Huly list result has no structured item collection')
}
function firstText(...values: unknown[]): string | undefined { return values.find((value): value is string => typeof value === 'string' && value.length > 0) }
function revision(value: Record<string, unknown>): string { return fingerprint(value) }
function fingerprint(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
export function correlationMarker(value: string): string { return `NesterAI operation: ${fingerprint(value)}` }
function renderScope(scope: FeatureScope, scopeHash: string, marker: string): string {
  const references = (items: NonNullable<FeatureScope['sources']>) => items.map((source) => `- ${source.id}: ${source.source}${source.url ? ` (${source.url})` : ''}${source.revision ? ` @ ${source.revision}` : ''}`)
  return [scope.description, '## Acceptance criteria', ...scope.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`), '## Sources', ...references(scope.sources), ...(scope.artifactReferences?.length ? ['## Approved artifacts', ...references(scope.artifactReferences)] : []), ...(scope.dependencies?.length ? ['## Dependencies', ...scope.dependencies.map((dependency) => `- ${dependency}`)] : []), ...(scope.constraints?.length ? ['## Constraints', ...scope.constraints.map((constraint) => `- ${constraint}`)] : []), `Scope revision: ${scopeHash}`, marker].join('\n\n')
}
