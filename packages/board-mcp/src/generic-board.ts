import { createHash } from 'node:crypto'
import { canonicalJson, type BoardAdapter, type BoardTask, type DeliveryAction, type FeatureScope, type ProjectBinding, type WorkState } from '@nester/delivery'
import { FileMutationJournal, type MutationJournal } from './journal.js'
import { correlationMarker } from './huly-board.js'
import { McpError, record, StreamableHttpMcpClient, validateMcpSchema, type McpHttpConfig, type McpTool } from './mcp-client.js'

export type JsonTemplate = null | boolean | number | string | JsonTemplate[] | { [key: string]: JsonTemplate }
export interface GenericMcpToolMapping {
  name: string
  arguments: Record<string, JsonTemplate>
  /** Dot path into decoded tool JSON. Omit for an object or array at the root. */
  resultPath?: string
  /** nextCursorPath is relative to the original decoded response, before resultPath. */
  pagination?: { nextCursorPath: string; maxPages?: number }
}
export interface GenericMcpMapping {
  tools: {
    getTask: GenericMcpToolMapping
    createTask: GenericMcpToolMapping
    updateTask: GenericMcpToolMapping
    addComment: GenericMcpToolMapping
    checkAccess: GenericMcpToolMapping
    listProjects: GenericMcpToolMapping
    findTasks?: GenericMcpToolMapping
    listComments?: GenericMcpToolMapping
    listContext?: GenericMcpToolMapping
    syncDelivery?:GenericMcpToolMapping
    createIteration?:GenericMcpToolMapping
    findIterations?:GenericMcpToolMapping
  }
  task: { id: string; projectId: string; workspaceId?: string; title: string; description: string; state?: string; revision?: string; url?: string; correlationId?: string;assigneeId?:string;dependencyTaskIds?:string;iterationId?:string }
  iteration?:{id:string;projectId:string;title:string;startsAt:string;endsAt:string;correlationId:string}
  project: { id: string; name: string; workspaceId?: string; identifier?: string }
  access: { allowed: string; email: string; projectId: string; workspaceId?: string; action?: string }
  comment?: { body: string; taskId?: string; projectId?: string; id?: string }
  context?: { id: string; projectId: string; workspaceId?: string; revision: string; text: string; url?: string }
}
export interface GenericMcpConnection {
  id: string
  name: string
  endpoint: string
  headers?: Record<string, string>
  allowInsecureHttp?: boolean
  timeoutMs?: number
  revision?: number
  stateMap: Record<WorkState, string>
  mapping: GenericMcpMapping
}
export interface GenericMcpProject { id: string; name: string; workspaceId?: string; identifier?: string }
export interface GenericMcpProbe {
  status: 'connected'
  connectionId: string
  message: string
  tools: McpTool[]
  projects: GenericMcpProject[]
  capabilities: { read: true; create: true; update: true; comment: true; access: true; reconcileCreate: boolean; reconcileComment: boolean }
}
export interface GenericMcpDependencies {
  journal?: MutationJournal
  /** Actor IDs are internal policy identities; only the server resolves their email. */
  resolveActorEmail?(actorId: string): Promise<string | undefined> | string | undefined
  fetchClient?: typeof fetch
}

const STATES: WorkState[] = ['awaiting_approval', 'ready', 'running', 'blocked', 'in_review', 'accepted', 'released', 'pause_requested', 'paused', 'cancel_requested', 'cancelled']
const VARIABLES = new Set(['projectId', 'workspaceId', 'taskId', 'email', 'action', 'title', 'description', 'state', 'correlationId', 'scopeHash', 'body', 'expectedRevision', 'cursor', 'limit','assigneeId','dependencyTaskIds','iterationId','startsAt','endsAt'])
const REQUIRED: Record<string, string[]> = { getTask: ['taskId'], createTask: ['projectId', 'title', 'description'], updateTask: ['taskId', 'state'], addComment: ['taskId', 'body'], checkAccess: ['email', 'projectId', 'action'], findTasks: ['projectId', 'correlationId'], listComments: ['taskId'], listProjects: [], listContext: ['projectId','email'],syncDelivery:['taskId','dependencyTaskIds','assigneeId','iterationId'],createIteration:['projectId','title','startsAt','endsAt','correlationId'],findIterations:['projectId','correlationId'] }
const PAGE_SIZE = 100
type Context = Record<string, string | number | string[] | undefined>

/** Validation is independent of providers and never evaluates mapping code. */
export function validateGenericMcpConnection(value: unknown): GenericMcpConnection {
  if (!record(value) || typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value.id) || !text(value.name, 200)
    || typeof value.endpoint !== 'string' || !record(value.mapping) || !record(value.mapping.tools) || !record(value.stateMap)) invalid('Connection identity, endpoint, state map and tool mappings are required')
  const source = value as Record<string, unknown>, mapping = source.mapping as Record<string, unknown>, tools = mapping.tools as Record<string, unknown>
  for (const key of Object.keys(tools)) if (!(key in REQUIRED)) invalid('Unknown MCP operation mapping')
  for (const operation of Object.keys(REQUIRED)) {
    const optional = ['findTasks', 'listComments','listContext','syncDelivery','createIteration','findIterations'].includes(operation), tool = tools[operation]
    if (optional && tool === undefined) continue
    if (!record(tool) || !text(tool.name, 200) || !record(tool.arguments)) invalid(`Configure the ${operation} MCP tool and JSON arguments`)
    const referenced = templateVariables(tool.arguments)
    for (const variable of REQUIRED[operation]!) if (!referenced.has(variable)) invalid(`${operation} must use the {{${variable}}} context`)
    if (tool.resultPath !== undefined) validatePath(tool.resultPath)
    if (tool.pagination !== undefined) {
      if (!record(tool.pagination)) invalid('Invalid MCP cursor mapping')
      validatePath(tool.pagination.nextCursorPath)
      if (!referenced.has('cursor')) invalid('Cursor pagination must map {{cursor}} into the tool arguments')
      const max = tool.pagination.maxPages
      if (max !== undefined && (!Number.isSafeInteger(max) || (max as number) < 1 || (max as number) > 50)) invalid('MCP pagination permits 1–50 pages')
    }
  }
  for (const [group, required] of [['task', ['id', 'projectId', 'title', 'description', 'state']], ['project', ['id', 'name']], ['access', ['allowed', 'email', 'projectId']]] as const) {
    const fields = mapping[group]
    if (!record(fields) || required.some((key) => typeof fields[key] !== 'string')) invalid(`Configure the ${group} result fields`)
    for (const path of Object.values(fields)) validatePath(path)
  }
  if (tools.listComments && (!record(mapping.comment) || typeof mapping.comment.body !== 'string')) invalid('Comment reconciliation needs an exact body result field')
  if (!tools.listComments && (!record(mapping.comment) || ['body', 'taskId', 'projectId'].some((key) => typeof (mapping.comment as Record<string, unknown>)[key] !== 'string'))) invalid('Comments need a read-back tool or a mapped receipt with body, taskId and projectId')
  if (mapping.comment !== undefined) { if (!record(mapping.comment)) invalid('Invalid comment field mapping'); for (const path of Object.values(mapping.comment)) validatePath(path) }
  if(tools.syncDelivery&&(!record(mapping.task)||['assigneeId','dependencyTaskIds','iterationId'].some(key=>typeof (mapping.task as Record<string,unknown>)[key]!=='string')))invalid('Delivery synchronization requires native assignee, dependency and iteration read-back fields')
  if(tools.createIteration||tools.findIterations){if(!tools.createIteration||!tools.findIterations||!record(mapping.iteration)||['id','projectId','title','startsAt','endsAt','correlationId'].some(key=>typeof (mapping.iteration as Record<string,unknown>)[key]!=='string'))invalid('Native iterations require creation, correlation lookup and all scoped result fields')}
  if (tools.listContext) {
    const fields=mapping.context
    if (!record(fields) || ['id','projectId','revision','text'].some(key=>typeof fields[key]!=='string')) invalid('Project context requires source identity, project, revision and text paths')
    for (const path of Object.values(fields)) validatePath(path)
  }
  if (STATES.some((state) => !text((source.stateMap as Record<string, unknown>)[state], 200)) || Object.keys(source.stateMap as object).some((state) => !STATES.includes(state as WorkState))) invalid('Map every delivery state to an exact native workflow value')
  if (source.revision !== undefined && (!Number.isSafeInteger(source.revision) || (source.revision as number) < 1)) invalid('Connection revision must be a positive integer')
  if (source.allowInsecureHttp !== undefined && typeof source.allowInsecureHttp !== 'boolean') invalid('Explicit HTTP permission must be boolean')
  if (source.headers !== undefined && (!record(source.headers) || Object.entries(source.headers).some(([name, header]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || typeof header !== 'string' || header.length > 16_384 || /[\r\n\0]/.test(header)))) invalid('MCP headers must be bounded single-line strings')
  const connection = structuredClone(value) as unknown as GenericMcpConnection
  // Reuse the transport's origin, timeout and reserved-header validation without connecting.
  new StreamableHttpMcpClient(transportConfig(connection))
  return connection
}

export async function discoverGenericMcpTools(config: McpHttpConfig, dependencies: { fetchClient?: typeof fetch } = {}): Promise<McpTool[]> {
  return new StreamableHttpMcpClient({ ...config, allowedTools: [] }, dependencies.fetchClient).listTools()
}
export async function probeGenericMcpConnection(connection: GenericMcpConnection, dependencies: { fetchClient?: typeof fetch } = {}): Promise<GenericMcpProbe> {
  return new GenericMcpBoardAdapter(connection, dependencies).probe()
}

export class GenericMcpBoardAdapter implements BoardAdapter {
  readonly client: StreamableHttpMcpClient
  readonly connection: GenericMcpConnection
  private readonly journal: MutationJournal
  private readonly operations = new Map<string, Promise<unknown>>()
  private readonly correlations = new WeakMap<BoardTask, string>()
  private readonly nativeRevisions = new WeakMap<BoardTask, unknown>()
  constructor(connection: GenericMcpConnection, private readonly dependencies: GenericMcpDependencies = {}) {
    this.connection = validateGenericMcpConnection(connection)
    this.client = new StreamableHttpMcpClient(transportConfig(this.connection), dependencies.fetchClient)
    this.journal = dependencies.journal ?? new FileMutationJournal(`.data/generic-board-mcp/${this.connection.id}`)
  }

  async probe(): Promise<GenericMcpProbe> {
    const tools = await this.client.listTools()
    const projects = await this.listProjects(), project = projects[0]
    const sample: Context = { projectId: project?.id ?? 'nesterai-probe-project', workspaceId: project?.workspaceId ?? 'nesterai-probe-workspace', taskId: project?.identifier ? `${project.identifier}-1` : 'nesterai-probe-task', email: 'nesterai-probe@example.invalid', action: 'read', title: 'NesterAI compatibility probe', description: 'Schema compatibility only; no task will be created.', body: 'Schema compatibility only; no comment will be added.', correlationId: 'nesterai-compatibility-probe', scopeHash: '0'.repeat(64), expectedRevision: '1', cursor: 'nesterai-probe-cursor',assigneeId:'native-member',dependencyTaskIds:['native-dependency'],iterationId:'native-iteration',startsAt:'2026-11-12T00:00:00Z',endsAt:'2026-11-26T00:00:00Z' }
    for (const operation of Object.keys(this.connection.mapping.tools) as Array<keyof GenericMcpMapping['tools']>) {
      const mapping = this.connection.mapping.tools[operation]
      if (!mapping) continue
      const native = await this.client.tool(mapping.name)
      const revision = representativeRevision(native.inputSchema, mapping.arguments)
      const variants = operation === 'updateTask' ? [...new Set(Object.values(this.connection.stateMap))].map((state) => ({ state })) : operation === 'checkAccess' ? ['read', 'propose', 'approve', 'implement', 'review', 'release', 'control'].map((action) => ({ action })) : [{}]
      for (const variant of variants) validateMcpSchema(native.inputSchema, renderTemplate(mapping.arguments, { limit: PAGE_SIZE, ...sample, expectedRevision: revision, ...variant }))
    }
    return { status: 'connected', connectionId: this.connection.id, message: 'Mapped MCP argument schemas and project discovery verified without writes. Per-user permission results and actual mutations remain checked when used.', tools, projects, capabilities: { read: true, create: true, update: true, comment: true, access: true, reconcileCreate: !!this.connection.mapping.tools.findTasks, reconcileComment: !!this.connection.mapping.tools.listComments } }
  }
  async listProjects(input: { workspaceId?: string } = {}): Promise<GenericMcpProject[]> {
    const rows = await this.list('listProjects', { workspaceId: input.workspaceId })
    const fields = this.connection.mapping.project, projects: GenericMcpProject[] = [], ids = new Set<string>()
    for (const row of rows) {
      const id = requiredText(at(row, fields.id), 'project ID', 200), name = requiredText(at(row, fields.name), 'project name', 500)
      const workspaceId = fields.workspaceId ? requiredText(at(row, fields.workspaceId), 'workspace ID', 200) : input.workspaceId
      const identifier = fields.identifier ? requiredText(at(row, fields.identifier), 'project identifier', 200) : undefined
      const key = `${workspaceId ?? ''}:${id}`
      if (ids.has(key)) throw new McpError('ambiguous_result', 'MCP project discovery returned duplicate identities')
      if (input.workspaceId && workspaceId !== input.workspaceId) throw new McpError('project_mismatch', 'MCP project discovery crossed its workspace')
      ids.add(key); projects.push({ id, name, ...(workspaceId ? { workspaceId } : {}), ...(identifier ? { identifier } : {}) })
    }
    return projects
  }
  async getContext(input: Parameters<NonNullable<BoardAdapter['getContext']>>[0]): ReturnType<NonNullable<BoardAdapter['getContext']>> {
    if (!this.connection.mapping.tools.listContext || !this.connection.mapping.context) {
      if(input.requireComplete)throw new McpError('source_mapping_required','Configure the read-only listContext tool and scoped context result mapping before importing board knowledge')
      return []
    }
    if (!await this.checkAccess({...input,action:'read'})) throw new McpError('not_authorized','current member access is required for project context')
    const email=await this.dependencies.resolveActorEmail?.(input.actorId),fields=this.connection.mapping.context
    if (!email) throw new McpError('not_authorized','project context identity cannot be resolved')
    const rows=await this.list('listContext',{...this.context(input.project),email,action:'read'})
    const records=rows.map(row=>{
      if (!record(row)||at(row,fields.projectId)!==input.project.board.projectId||fields.workspaceId&&at(row,fields.workspaceId)!==input.project.board.workspaceId) throw new McpError('project_mismatch','project context crossed its configured boundary')
      const id=requiredText(at(row,fields.id),'context.id',500),revision=requiredText(at(row,fields.revision),'context.revision',500),text=requiredText(at(row,fields.text),'context.text',20000)
      const url=fields.url?at(row,fields.url):undefined
      return {id,revision,text,quote:text,source:`mcp:${this.connection.id}`,projectId:input.project.id,...(typeof url==='string'?{url}:{})}
    })
    if(!await this.checkAccess({...input,action:'read'}))throw new McpError('not_authorized','project access changed while loading context')
    return records
  }
  async checkAccess(input: Parameters<BoardAdapter['checkAccess']>[0]): Promise<boolean> {
    try {
      this.assertProject(input.project)
      const resolved = await this.dependencies.resolveActorEmail?.(input.actorId)
      if (typeof resolved !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resolved) || resolved.length > 254) return false
      const email = resolved.toLowerCase(), context = { ...this.context(input.project), email, action: input.action }
      const result = await this.call('checkAccess', context), fields = this.connection.mapping.access
      return record(result) && at(result, fields.allowed) === true && at(result, fields.projectId) === input.project.board.projectId
        && typeof at(result, fields.email) === 'string' && String(at(result, fields.email)).toLowerCase() === email
        && (!fields.workspaceId || at(result, fields.workspaceId) === input.project.board.workspaceId)
        && (!fields.action || at(result, fields.action) === input.action)
    } catch { return false }
  }
  async getTask(input: Parameters<BoardAdapter['getTask']>[0]): Promise<BoardTask | null> {
    this.assertProject(input.project)
    const result = await this.call('getTask', { ...this.context(input.project), taskId: requiredText(input.taskId, 'task ID', 500) })
    if (result === null) return null
    const task = this.toTask(result, input.project)
    if (task.id !== input.taskId) throw new McpError('task_mismatch', 'MCP returned another task identity')
    return task
  }
  async createTask(input: Parameters<BoardAdapter['createTask']>[0]): Promise<BoardTask> {
    this.assertProject(input.project)
    const marker = correlationMarker(requiredText(input.correlationId, 'correlation ID', 1000))
    const description = scopeDescription(input.scope, input.scopeHash, marker)
    const context = { ...this.context(input.project), title: input.scope.title, description, scopeHash: input.scopeHash, correlationId: input.correlationId }
    await this.validateArguments('createTask', context)
    const key = this.key(input.project, `create:${input.correlationId}`)
    return this.serial(key, async () => {
      const previous = await this.journal.begin(key, fingerprint({ context, scope: input.scope }))
      if (previous.record.phase === 'complete') {
        const receipt = this.receipt(previous.record.receipt, input.project)
        const current = await this.getTask({ project: input.project, taskId: receipt.id })
        if (!current || !this.matchesCreation(current, input.correlationId, marker, input.scopeHash, input.scope.title)) throw new McpError('correlation_conflict', 'Previously created task no longer matches its approved operation')
        return current
      }
      const existing = await this.findTask(input.project, context, marker)
      if (existing) { await this.journal.complete(key, existing); return existing }
      if (!previous.fresh) unknown('Previous task creation is unresolved; duplicate creation was refused')
      let accepted = false
      try {
        const result = await this.call('createTask', context, true)
        accepted = true
        const id = requiredText(at(result, this.connection.mapping.task.id), 'created task ID', 500)
        const created = await this.getTask({ project: input.project, taskId: id })
        if (!created || !this.matchesCreation(created, input.correlationId, marker, input.scopeHash, input.scope.title)) unknown('Created task does not carry a verified correlation and scope receipt')
        await this.journal.complete(key, created); return created
      } catch (error) {
        await this.journal.uncertain(key)
        const found = await this.findTask(input.project, context, marker).catch(() => null)
        if (found) { await this.journal.complete(key, found); return found }
        if (!accepted && error instanceof McpError && !error.outcomeUnknown) throw error
        unknown('Task creation outcome is unknown; reconcile before any retry')
      }
    })
  }
  async addComment(input: Parameters<BoardAdapter['addComment']>[0]): Promise<void> {
    this.assertProject(input.project)
    const task = await this.getTask(input)
    if (!task) throw new McpError('task_not_found', 'Task does not exist in this project')
    const marker = correlationMarker(requiredText(input.correlationId, 'correlation ID', 1000)), body = `${input.body}\n\n${marker}`
    const context = { ...this.context(input.project), taskId: input.taskId, body, correlationId: input.correlationId }, key = this.key(input.project, `comment:${input.correlationId}`)
    await this.validateArguments('addComment', context)
    await this.serial(key, async () => {
      const previous = await this.journal.begin(key, fingerprint(context))
      if (previous.record.phase === 'complete') return
      if (await this.hasComment(input.project, context, marker)) { await this.journal.complete(key, { taskId: input.taskId }); return }
      if (!previous.fresh) unknown('Previous comment delivery is unresolved; duplicate append was refused')
      let accepted = false
      try {
        const receipt = await this.call('addComment', context, true)
        accepted = true
        // Without a read capability a parsed provider receipt is accepted, but an
        // uncertain send remains blocked rather than being appended twice.
        if (this.connection.mapping.tools.listComments && !await this.hasComment(input.project, context, marker)) unknown('Comment receipt could not be read back')
        if (!this.connection.mapping.tools.listComments && !this.commentReceiptMatches(receipt, input.project, context, marker)) unknown('Comment returned no scoped correlation receipt')
        await this.journal.complete(key, { taskId: input.taskId })
      } catch (error) {
        await this.journal.uncertain(key)
        if (await this.hasComment(input.project, context, marker).catch(() => false)) { await this.journal.complete(key, { taskId: input.taskId }); return }
        if (!accepted && error instanceof McpError && !error.outcomeUnknown) throw error
        unknown('Comment outcome is unknown; duplicate append was refused')
      }
    })
  }
  async updateTask(input: Parameters<BoardAdapter['updateTask']>[0]): Promise<BoardTask> {
    this.assertProject(input.project)
    const desired = this.connection.stateMap[input.state]
    if (!desired) throw new McpError('capability_unavailable', 'No native state is mapped for this delivery state')
    const context: Context = { ...this.context(input.project), taskId: input.taskId, state: desired, expectedRevision: input.expectedRevision, correlationId: input.correlationId }, key = this.key(input.project, `update:${input.correlationId}`)
    return this.serial(key, async () => {
      const current = await this.getTask(input)
      if (!current) throw new McpError('task_not_found', 'Task does not exist in this project')
      // BoardTask stores revisions as strings; preserve a provider's numeric CAS
      // argument when its mapped native revision is an integer.
      if (input.expectedRevision !== undefined && typeof this.nativeRevisions.get(current) === 'number' && /^-?\d+$/.test(input.expectedRevision) && Number.isSafeInteger(Number(input.expectedRevision))) context.expectedRevision = Number(input.expectedRevision)
      await this.validateArguments('updateTask', context)
      const previous = await this.journal.begin(key, fingerprint(context))
      if (!previous.fresh) {
        if (record(previous.record.receipt) && previous.record.receipt.rejected === 'revision_conflict') throw new McpError('revision_conflict', 'The original board revision was rejected before sending; replay cannot adopt a later human state')
        if (current.state !== desired) { if (previous.record.phase === 'complete') throw new McpError('revision_conflict', 'A human changed the previously applied state; stale replay was refused'); unknown('Previous state update is unresolved') }
        await this.journal.complete(key, current); return current
      }
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) { await this.journal.complete(key, { rejected: 'revision_conflict' }); throw new McpError('revision_conflict', 'Task changed since its approved revision') }
      if (current.state === desired) { await this.journal.complete(key, current); return current }
      let accepted = false
      try {
        await this.call('updateTask', context, true)
        accepted = true
        const updated = await this.getTask(input)
        if (!updated || updated.state !== desired) unknown('The updated state could not be verified')
        await this.journal.complete(key, updated); return updated
      } catch (error) {
        await this.journal.uncertain(key)
        const current = await this.getTask(input).catch(() => null)
        if (current?.state === desired) { await this.journal.complete(key, current); return current }
        if (!accepted && error instanceof McpError && !error.outcomeUnknown) throw error
        unknown('State update outcome is unknown; automatic overwrite was refused')
      }
    })
  }

  async syncDelivery(input:Parameters<NonNullable<BoardAdapter['syncDelivery']>>[0]):Promise<BoardTask>{
    this.assertProject(input.project)
    if(!this.connection.mapping.tools.syncDelivery)throw new McpError('capability_unavailable','Map native delivery synchronization before using it')
    const context:Context={...this.context(input.project),taskId:input.taskId,assigneeId:input.assigneeId,dependencyTaskIds:input.dependencyTaskIds,iterationId:input.iterationId,correlationId:input.correlationId}
    const key=this.key(input.project,`delivery:${input.correlationId}`)
    return this.serial(key,async()=>{
      const matches=(task:BoardTask|null)=>!!task&&(input.assigneeId===undefined||task.assigneeId===input.assigneeId)&&(input.iterationId===undefined||task.iterationId===input.iterationId)&&canonicalJson([...(task.dependencyTaskIds??[])].sort())===canonicalJson([...input.dependencyTaskIds].sort())
      const current=await this.getTask(input);if(!current)throw new McpError('task_not_found','Native task is unavailable')
      for(const id of input.dependencyTaskIds)if(!await this.getTask({project:input.project,taskId:id}))throw new McpError('project_mismatch','Every native dependency must belong to this project')
      await this.validateArguments('syncDelivery',context)
      const previous=await this.journal.begin(key,fingerprint(context))
      if(matches(current)){await this.journal.complete(key,current);return current}
      if(!previous.fresh)unknown('Native delivery mutation requires reconciliation; stale writes will not be repeated')
      try{await this.call('syncDelivery',context,true);const updated=await this.getTask(input);if(!matches(updated))unknown('Native delivery fields could not be read back');await this.journal.complete(key,updated);return updated!}
      catch(error){await this.journal.uncertain(key);const updated=await this.getTask(input).catch(()=>null);if(matches(updated)){await this.journal.complete(key,updated);return updated!}throw error}
    })
  }
  async ensureIteration(input:Parameters<NonNullable<BoardAdapter['ensureIteration']>>[0]):Promise<{id:string}>{
    this.assertProject(input.project)
    if(!this.connection.mapping.iteration)throw new McpError('capability_unavailable','Map native iterations before committing a sprint')
    const context:Context={...this.context(input.project),iterationId:input.id,title:input.title,startsAt:input.startsAt,endsAt:input.endsAt,correlationId:input.correlationId},fields=this.connection.mapping.iteration,key=this.key(input.project,`iteration:${input.correlationId}`)
    const find=async()=>{const rows=await this.list('findIterations',context);const matches=rows.filter(row=>at(row,fields.correlationId)===input.correlationId);if(matches.length>1)throw new McpError('correlation_conflict','More than one native sprint has this identity');if(!matches.length)return null;const row=matches[0];if(at(row,fields.projectId)!==input.project.board.projectId||at(row,fields.title)!==input.title||Date.parse(String(at(row,fields.startsAt)))!==Date.parse(input.startsAt)||Date.parse(String(at(row,fields.endsAt)))!==Date.parse(input.endsAt))throw new McpError('project_mismatch','Native iteration differs from the approved commitment');return {id:requiredText(at(row,fields.id),'native iteration ID',500)}}
    return this.serial(key,async()=>{await this.validateArguments('createIteration',context);const previous=await this.journal.begin(key,fingerprint(context));const found=await find();if(found){await this.journal.complete(key,found);return found}if(!previous.fresh)unknown('Native iteration creation is uncertain; refusing a duplicate');try{await this.call('createIteration',context,true);const created=await find();if(!created)unknown('Created native iteration could not be read back');await this.journal.complete(key,created);return created}catch(error){await this.journal.uncertain(key);throw error}})
  }
  private async call(operation: keyof GenericMcpMapping['tools'], context: Context, mutation = false): Promise<unknown> {
    const mapping = this.connection.mapping.tools[operation]
    if (!mapping) throw new McpError('capability_unavailable', `No ${operation} MCP capability is configured`)
    const args = renderTemplate(mapping.arguments, { limit: PAGE_SIZE, ...context })
    if (!record(args)) invalid('MCP arguments must be an object')
    return at(await this.client.call(mapping.name, args, mutation), mapping.resultPath)
  }
  private async validateArguments(operation: keyof GenericMcpMapping['tools'], context: Context): Promise<void> {
    const mapping = this.connection.mapping.tools[operation]
    if (!mapping) throw new McpError('capability_unavailable', `No ${operation} MCP capability is configured`)
    validateMcpSchema((await this.client.tool(mapping.name)).inputSchema, renderTemplate(mapping.arguments, { limit: PAGE_SIZE, ...context }))
  }
  private async list(operation: keyof GenericMcpMapping['tools'], context: Context): Promise<unknown[]> {
    const mapping = this.connection.mapping.tools[operation]
    if (!mapping) throw new McpError('capability_unavailable', `No ${operation} MCP capability is configured`)
    const rows: unknown[] = [], cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < (mapping.pagination?.maxPages ?? 25); page++) {
      const args = renderTemplate(mapping.arguments, { limit: PAGE_SIZE, ...context, cursor })
      if (!record(args)) invalid('MCP arguments must be an object')
      const result = await this.client.call(mapping.name, args), items = at(result, mapping.resultPath)
      if (!Array.isArray(items) || items.length > PAGE_SIZE || rows.length + items.length > 5000) throw new McpError('scan_incomplete', 'MCP list exceeds its verified collection bound')
      rows.push(...items)
      const next = mapping.pagination ? at(result, mapping.pagination.nextCursorPath) : undefined
      if (next === undefined || next === null || next === '') {
        if ((!mapping.pagination || next === undefined) && items.length >= PAGE_SIZE) throw new McpError('scan_incomplete', 'A saturated MCP collection cannot establish a complete scan')
        return rows
      }
      if (typeof next !== 'string' || next.length > 1000 || cursors.has(next)) throw new McpError('scan_incomplete', 'MCP cursor pagination did not converge')
      cursors.add(next); cursor = next
    }
    throw new McpError('scan_incomplete', 'MCP collection exceeded its page bound')
  }
  private toTask(value: unknown, project: ProjectBinding): BoardTask {
    if (!record(value)) throw new McpError('invalid_response', 'MCP task result is not an object')
    const fields = this.connection.mapping.task
    if (at(value, fields.projectId) !== project.board.projectId) throw new McpError('project_mismatch', 'MCP task belongs to another native project')
    if (fields.workspaceId && at(value, fields.workspaceId) !== project.board.workspaceId) throw new McpError('project_mismatch', 'MCP task belongs to another native workspace')
    const id = requiredText(at(value, fields.id), 'task ID', 500), title = requiredText(at(value, fields.title), 'task title', 2000)
    const description = at(value, fields.description), state = fields.state ? at(value, fields.state) : undefined
    if (typeof description !== 'string' || description.length > 1024 * 1024 || typeof state !== 'string') throw new McpError('invalid_response', 'MCP task description/state mapping is not complete text')
    const revision = fields.revision ? scalarRevision(at(value, fields.revision)) : fingerprint({ id, title, description, state })
    const url = fields.url ? at(value, fields.url) : undefined
    if (url !== undefined && (typeof url !== 'string' || !safeHttpUrl(url))) throw new McpError('invalid_response', 'MCP task URL is not a safe HTTP address')
    const task: BoardTask = { id, projectId: project.id, title, description, state, revision, ...(typeof url === 'string' ? { url } : {}) }
    if(fields.assigneeId){const native=at(value,fields.assigneeId);if(native!==null&&native!==undefined&&typeof native!=='string')throw new McpError('invalid_response','Native assignee identity is invalid');task.assigneeId=native as string|null|undefined}
    if(fields.iterationId){const native=at(value,fields.iterationId);if(native!==null&&native!==undefined&&typeof native!=='string')throw new McpError('invalid_response','Native iteration identity is invalid');task.iterationId=native as string|null|undefined}
    if(fields.dependencyTaskIds){const ids=at(value,fields.dependencyTaskIds);if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'))throw new McpError('invalid_response','Native dependencies must be an ID array');task.dependencyTaskIds=ids}
    if (fields.revision) this.nativeRevisions.set(task, at(value, fields.revision))
    if (fields.correlationId && typeof at(value, fields.correlationId) === 'string') this.correlations.set(task, at(value, fields.correlationId) as string)
    return task
  }
  private async findTask(project: ProjectBinding, context: Context, marker: string): Promise<BoardTask | null> {
    if (!this.connection.mapping.tools.findTasks) return null
    const matches: BoardTask[] = []
    for (const row of await this.list('findTasks', context)) {
      const id = requiredText(at(row, this.connection.mapping.task.id), 'task ID', 500)
      const nativeProject = at(row, this.connection.mapping.task.projectId)
      if (nativeProject !== undefined && nativeProject !== project.board.projectId) throw new McpError('project_mismatch', 'MCP reconciliation crossed native projects')
      const task = await this.getTask({ project, taskId: id })
      if (task && (task.description.includes(marker) || this.correlations.get(task) === context.correlationId)) {
        if (!this.matchesCreation(task, String(context.correlationId), marker, String(context.scopeHash), String(context.title))) throw new McpError('correlation_conflict', 'Existing operation marker belongs to another scope or title')
        matches.push(task)
      }
    }
    if (matches.length > 1) throw new McpError('correlation_conflict', 'Multiple MCP tasks carry the same operation correlation')
    return matches[0] ?? null
  }
  private matchesCreation(task: BoardTask, correlationId: string, marker: string, hash: string, title: string): boolean { return (task.description.includes(marker) || this.correlations.get(task) === correlationId) && task.description.includes(`Scope revision: ${hash}`) && task.title === title }
  private commentReceiptMatches(receipt: unknown, project: ProjectBinding, context: Context, marker: string): boolean {
    const fields = this.connection.mapping.comment!
    return record(receipt) && !!fields.taskId && !!fields.projectId && at(receipt, fields.taskId) === context.taskId && at(receipt, fields.projectId) === project.board.projectId && typeof at(receipt, fields.body) === 'string' && String(at(receipt, fields.body)).includes(marker)
  }
  private async hasComment(project: ProjectBinding, context: Context, marker: string): Promise<boolean> {
    if (!this.connection.mapping.tools.listComments) return false
    const fields = this.connection.mapping.comment!, matches: unknown[] = []
    for (const row of await this.list('listComments', context)) {
      if (!record(row) || fields.taskId && at(row, fields.taskId) !== context.taskId || fields.projectId && at(row, fields.projectId) !== project.board.projectId) throw new McpError('project_mismatch', 'MCP comment reconciliation crossed task/project scope')
      const body = at(row, fields.body)
      if (typeof body !== 'string') throw new McpError('invalid_response', 'MCP comment has no complete mapped text')
      if (body.includes(marker)) matches.push(row)
    }
    if (matches.length > 1) throw new McpError('correlation_conflict', 'Multiple comments carry the same operation marker')
    return matches.length === 1
  }
  private context(project: ProjectBinding): Context { return { projectId: project.board.projectId, workspaceId: project.board.workspaceId } }
  private assertProject(project: ProjectBinding): void { if (project.board.connectionId !== this.connection.id || !text(project.board.projectId, 200) || !text(project.board.workspaceId, 200)) throw new McpError('project_mismatch', 'Project does not belong to this configured MCP connection') }
  private receipt(value: unknown, project: ProjectBinding): BoardTask { if (!record(value) || value.projectId !== project.id || typeof value.id !== 'string') throw new McpError('journal_unavailable', 'MCP mutation receipt does not match its logical project'); return value as unknown as BoardTask }
  private key(project: ProjectBinding, operation: string): string { return `generic:${this.connection.id}:${this.connection.revision ?? 1}:${fingerprint({ endpoint: this.connection.endpoint, mapping: this.connection.mapping })}:${project.board.workspaceId}:${project.board.projectId}:${operation}` }
  private async serial<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(key)
    const operation = (async () => { if (previous) await previous.catch(() => undefined); return action() })()
    this.operations.set(key, operation)
    try { return await operation } finally { if (this.operations.get(key) === operation) this.operations.delete(key) }
  }
}

function transportConfig(connection: GenericMcpConnection): McpHttpConfig { return { endpoint: connection.endpoint, headers: connection.headers, allowInsecureHttp: connection.allowInsecureHttp, timeoutMs: connection.timeoutMs, unwrapStructuredResult: false, allowedTools: [...new Set(Object.values(connection.mapping.tools).flatMap((tool) => tool ? [tool.name] : []))] } }
function invalid(message: string): never { throw new McpError('invalid_configuration', message) }
function unknown(message: string): never { throw new McpError('outcome_unknown', message, true) }
function text(value: unknown, limit: number): value is string { return typeof value === 'string' && !!value.trim() && value.length <= limit && !/[\r\n\0]/.test(value) }
function requiredText(value: unknown, label: string, limit: number): string { if (!text(value, limit)) throw new McpError('invalid_response', `MCP ${label} is missing or invalid`); return value }
function scalarRevision(value: unknown): string { if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value); return requiredText(value, 'task revision', 1000) }
function fingerprint(value: unknown): string { return createHash('sha256').update(canonicalJson(value)).digest('hex') }
function validatePath(value: unknown): asserts value is string { if (typeof value !== 'string' || value.length > 500 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(value) || value.split('.').some((key) => ['__proto__', 'prototype', 'constructor'].includes(key))) invalid('MCP result fields must use safe dot paths') }
function at(value: unknown, path?: string): unknown { if (!path) return value; let current = value; for (const key of path.split('.')) { if ((!record(current) && !Array.isArray(current)) || !Object.hasOwn(current, key)) return undefined; current = (current as Record<string, unknown>)[key] }; return current }
function templateVariables(value: unknown): Set<string> {
  const variables = new Set<string>(); let count = 0
  const visit = (item: unknown, depth: number) => {
    if (++count > 10_000 || depth > 15) invalid('MCP argument template exceeds its complexity bound')
    if (typeof item === 'string') { if (item.length > 100_000) invalid('MCP argument template is too long'); for (const match of item.matchAll(/\{\{([^{}]+)\}\}/g)) { if (!VARIABLES.has(match[1]!)) invalid('MCP argument template contains an unknown variable'); variables.add(match[1]!) } }
    else if (Array.isArray(item)) item.forEach((entry) => visit(entry, depth + 1))
    else if (record(item)) for (const [key, entry] of Object.entries(item)) { if (['__proto__', 'prototype', 'constructor'].includes(key)) invalid('Unsafe MCP argument key'); visit(entry, depth + 1) }
    else if (item !== null && !['number', 'boolean'].includes(typeof item) || typeof item === 'number' && !Number.isFinite(item)) invalid('MCP arguments must contain only JSON values')
  }
  visit(value, 0); return variables
}
function renderTemplate(template: JsonTemplate, context: Context): unknown {
  if (typeof template === 'string') {
    const exact = /^\{\{([^{}]+)\}\}$/.exec(template)
    if (exact) return context[exact[1]!]
    return template.replace(/\{\{([^{}]+)\}\}/g, (_match, key: string) => { const value = context[key]; if (value === undefined) throw new McpError('mapping_context_required', `MCP mapping requires ${key}`); return String(value) })
  }
  if (Array.isArray(template)) return template.map((item) => { const value = renderTemplate(item, context); if (value === undefined) throw new McpError('mapping_context_required', 'MCP array template requires unavailable context'); return value })
  if (record(template)) return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, renderTemplate(item as JsonTemplate, context)]).filter(([, item]) => item !== undefined))
  return template
}
function safeHttpUrl(value: string): boolean { try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password } catch { return false } }
function representativeRevision(schema: Record<string, unknown>, template: JsonTemplate): string | number {
  let numeric = false
  const visit = (shape: unknown, value: JsonTemplate): void => {
    if (!record(shape)) return
    if (typeof shape.$ref === 'string' && shape.$ref.startsWith('#/')) { let target: unknown = schema; for (const key of shape.$ref.slice(2).split('/')) target = record(target) ? target[key.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined; shape = target; if (!record(shape)) return }
    if (value === '{{expectedRevision}}' && (shape.type === 'integer' || shape.type === 'number')) numeric = true
    else if (record(value) && record(shape.properties)) for (const [key, child] of Object.entries(value)) visit(shape.properties[key], child as JsonTemplate)
    else if (Array.isArray(value) && record(shape.items)) value.forEach((child) => visit(shape.items, child))
  }
  visit(schema, template); return numeric ? 1 : '1'
}
function scopeDescription(scope: FeatureScope, hash: string, marker: string): string {
  if (!text(scope.title, 2000) || typeof scope.description !== 'string' || !Array.isArray(scope.acceptanceCriteria) || !Array.isArray(scope.sources) || !text(hash, 200)) throw new McpError('invalid_arguments', 'Approved scope is incomplete')
  return [scope.description, '## Acceptance criteria', ...scope.acceptanceCriteria.map((value) => `- [ ] ${value}`), '## Sources', ...scope.sources.map((source) => `- ${source.id}: ${source.source}${source.url ? ` (${source.url})` : ''}`), ...(scope.artifactReferences?.map((source) => `Approved artifact: ${source.id}: ${source.source}${source.url ? ` (${source.url})` : ''}`) ?? []), ...(scope.dependencies?.map((dependency) => `Dependency: ${dependency}`) ?? []), ...(scope.constraints?.map((constraint) => `Constraint: ${constraint}`) ?? []), `Scope revision: ${hash}`, marker].join('\n\n')
}
