import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateProject, type FeatureScope, type ProjectBinding, type WorkState } from '@nester/delivery'
import { FileMutationJournal } from '../src/journal.js'
import { GenericMcpBoardAdapter, discoverGenericMcpTools, probeGenericMcpConnection, validateGenericMcpConnection, type GenericMcpConnection } from '../src/generic-board.js'
import { validateMcpSchema } from '../src/mcp-client.js'

const stops: Array<() => Promise<void>> = []
afterEach(async () => { await Promise.all(stops.splice(0).map((stop) => stop())) })
const schema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const str = { type: 'string', minLength: 1 }, integer = { type: 'integer', minimum: 1 }, action = { type: 'string', enum: ['read', 'propose', 'approve', 'implement', 'review', 'release', 'control'] }
const TOOLS = [
  { name: 'jira_projects', inputSchema: schema({ tenant: str, limit: integer, cursor: str }, ['tenant', 'limit']) },
  { name: 'jira_get_issue', inputSchema: schema({ tenant: str, projectId: str, key: str }) },
  { name: 'jira_create_issue', inputSchema: schema({ tenant: str, fields: schema({ project: schema({ id: str }), summary: str, description: str }), clientCorrelation: str }) },
  { name: 'jira_transition_issue', inputSchema: { ...schema({ tenant: str, projectId: str, key: str, toStatus: { enum: ['Open', 'Doing', 'Done', 'Canceled'] }, expectedVersion: { $ref: '#/$defs/revision' }, requestId: str }, ['tenant', 'projectId', 'key', 'toStatus', 'requestId']), $defs: { revision: integer } } },
  { name: 'jira_comment', inputSchema: schema({ tenant: str, projectId: str, key: str, text: str, clientCorrelation: str }) },
  { name: 'jira_permissions', inputSchema: schema({ tenant: str, projectId: str, user: schema({ email: str }), capability: action }) },
  { name: 'jira_find', inputSchema: schema({ tenant: str, projectId: str, correlation: str, limit: integer, cursor: str }, ['tenant', 'projectId', 'correlation', 'limit']) },
  { name: 'jira_comments', inputSchema: schema({ tenant: str, projectId: str, key: str, limit: integer, cursor: str }, ['tenant', 'projectId', 'key', 'limit']) }
]
const stateMap = Object.fromEntries(['awaiting_approval', 'ready', 'running', 'blocked', 'in_review', 'accepted', 'released', 'pause_requested', 'paused', 'cancel_requested', 'cancelled'].map((state) => [state, state === 'running' ? 'Doing' : ['accepted', 'released'].includes(state) ? 'Done' : state === 'cancelled' || state === 'cancel_requested' ? 'Canceled' : 'Open'])) as Record<WorkState, string>
export function genericFixtureConnection(endpoint: string): GenericMcpConnection {
  return { id: 'jira-team', name: 'Team project MCP', endpoint, allowInsecureHttp: true, timeoutMs: 200, headers: { authorization: 'Bearer fixture-mcp-key' }, stateMap, mapping: {
    tools: {
      listProjects: { name: 'jira_projects', arguments: { tenant: 'tenant-a', limit: '{{limit}}', cursor: '{{cursor}}' }, resultPath: 'data.projects', pagination: { nextCursorPath: 'page.next' } },
      getTask: { name: 'jira_get_issue', arguments: { tenant: '{{workspaceId}}', projectId: '{{projectId}}', key: '{{taskId}}' }, resultPath: 'data.issue' },
      createTask: { name: 'jira_create_issue', arguments: { tenant: '{{workspaceId}}', fields: { project: { id: '{{projectId}}' }, summary: '{{title}}', description: '{{description}}' }, clientCorrelation: '{{correlationId}}' }, resultPath: 'data.issue' },
      updateTask: { name: 'jira_transition_issue', arguments: { tenant: '{{workspaceId}}', projectId: '{{projectId}}', key: '{{taskId}}', toStatus: '{{state}}', expectedVersion: '{{expectedRevision}}', requestId: '{{correlationId}}' } },
      addComment: { name: 'jira_comment', arguments: { tenant: '{{workspaceId}}', projectId: '{{projectId}}', key: '{{taskId}}', text: '{{body}}', clientCorrelation: '{{correlationId}}' }, resultPath: 'data.comment' },
      checkAccess: { name: 'jira_permissions', arguments: { tenant: '{{workspaceId}}', projectId: '{{projectId}}', user: { email: '{{email}}' }, capability: '{{action}}' }, resultPath: 'permission' },
      findTasks: { name: 'jira_find', arguments: { tenant: '{{workspaceId}}', projectId: '{{projectId}}', correlation: '{{correlationId}}', limit: '{{limit}}', cursor: '{{cursor}}' }, resultPath: 'data.issues', pagination: { nextCursorPath: 'page.next' } },
      listComments: { name: 'jira_comments', arguments: { tenant: '{{workspaceId}}', projectId: '{{projectId}}', key: '{{taskId}}', limit: '{{limit}}', cursor: '{{cursor}}' }, resultPath: 'data.comments', pagination: { nextCursorPath: 'page.next' } }
    }, task: { id: 'key', projectId: 'fields.project.id', workspaceId: 'tenant', title: 'fields.summary', description: 'fields.description', state: 'fields.status.name', revision: 'fields.version', url: 'links.web', correlationId: 'correlation' },
    project: { id: 'id', name: 'name', workspaceId: 'tenant', identifier: 'key' }, access: { allowed: 'allowed', email: 'principal.email', projectId: 'project', workspaceId: 'tenant', action: 'operation' }, comment: { body: 'body', taskId: 'issueKey', projectId: 'projectId', id: 'id' }
  } }
}
const project: ProjectBinding = { id: 'logical-pilot', name: 'Pilot', board: { provider: 'jira', connectionId: 'jira-team', workspaceId: 'tenant-a', projectId: 'p-100' }, repository: { url: 'https://repo.example.test/pilot', baseBranch: 'main' }, execution: { profile: 'sarah', maxRuntimeSeconds: 100, maxRetries: 1 }, communication: { provider: 'portal', channelId: 'portal:logical-pilot' }, approverIds: ['member:member@example.test'], reviewerIds: ['member:reviewer@example.test'], releaseApproverIds: ['member:member@example.test'], policyRevision: '1' }
const scope: FeatureScope = { title: 'Project-safe feature', description: 'Implement the explicitly approved behavior.', acceptanceCriteria: ['The result passes independent review.'], sources: [{ id: 'source-1', source: 'Project planning' }] }
interface Issue { key: string; tenant: string; fields: { project: { id: string }; summary: string; description: string; status: { name: string }; version: number }; links: { web: string }; correlation: string; unrelated?: unknown;dependencies?:string[] }
async function fixture(options: { keyOnly?: boolean; native?:boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'generic-mcp-board-')), journal = new FileMutationJournal(directory)
  const issues = new Map<string, Issue>(), comments: Array<{ id: string; issueKey: string; projectId: string; body: string }> = [], calls: Array<{ name: string; args: Record<string, any> }> = []
  const state = { revoked: false, ambiguousAccess: false, wrongAccessEmail: false, foreignTask: false, foreignWorkspace: false, hiddenTasks: false, hiddenComments: false, loseCreate: false, loseComment: false, loseUpdate: false, loopCursor: false, sseCatalog: false,loseNative:false,nativeUpdates:0,nativeCreates:0, creates: 0, transitions: 0, appends: 0 }
  const iterations:any[]=[]
  const nativeTools=[{name:'native_delivery',inputSchema:schema({projectId:str,taskId:str,assigneeId:str,dependencyTaskIds:{type:'array',items:str},iterationId:str})},{name:'native_iteration',inputSchema:schema({projectId:str,title:str,startsAt:str,endsAt:str,correlationId:str})},{name:'native_iterations',inputSchema:schema({projectId:str,correlationId:str})}]
  const server = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== 'Bearer fixture-mcp-key') { response.writeHead(401).end(); return }
    let text = ''; for await (const part of request) text += String(part)
    const rpc = JSON.parse(text)
    if (rpc.method === 'notifications/initialized') { response.writeHead(202).end(); return }
    const send = (result: unknown) => { const body = { jsonrpc: '2.0', id: rpc.id, result }; response.writeHead(200, { 'content-type': state.sseCatalog && rpc.method === 'tools/list' ? 'text/event-stream' : 'application/json', 'mcp-session-id': 'generic-session' }).end(state.sseCatalog && rpc.method === 'tools/list' ? `event: message\ndata: ${JSON.stringify(body)}\n\n` : JSON.stringify(body)) }
    if (rpc.method === 'initialize') { send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'provider-neutral-jira-fixture', version: '1' } }); return }
    if (request.headers['mcp-session-id'] !== 'generic-session') { response.writeHead(403).end(); return }
    if (rpc.method === 'tools/list') {
      const tools = options.keyOnly ? TOOLS.map((tool) => {
        if (!['jira_get_issue', 'jira_transition_issue', 'jira_comment', 'jira_comments'].includes(tool.name)) return tool
        const inputSchema = structuredClone(tool.inputSchema)
        const properties = inputSchema.properties as Record<string, unknown>
        for (const key of ['tenant', 'projectId', 'requestId', 'clientCorrelation']) delete properties[key]
        inputSchema.required = inputSchema.required.filter((key: string) => key in properties)
        return { ...tool, inputSchema }
      }) : TOOLS
      send({ tools:options.native?[...tools,...nativeTools]:tools }); return
    }
    const { name, arguments: args } = rpc.params; calls.push({ name, args })
    const result = (value: unknown) => send({ structuredContent: value })
    if(name==='native_delivery'){state.nativeUpdates++;Object.assign(issues.get(args.taskId)!,{assignee:args.assigneeId,dependencies:args.dependencyTaskIds,iteration:args.iterationId});if(state.loseNative){state.loseNative=false;response.destroy();return}result({ok:true});return}
    if(name==='native_iteration'){state.nativeCreates++;iterations.push({...args,id:'sprint-'+state.nativeCreates});if(state.loseNative){state.loseNative=false;response.destroy();return}result({ok:true});return}
    if(name==='native_iterations'){result(iterations.filter(item=>item.projectId===args.projectId&&item.correlationId===args.correlationId));return}
    if (name === 'jira_projects') { result({ data: { projects: [{ id: 'p-100', key: 'ALPHA', name: 'Pilot project', tenant: 'tenant-a' }] }, page: { next: state.loopCursor ? 'same-page' : null } }); return }
    if (name === 'jira_permissions') { const permission = { allowed: !state.revoked, project: args.projectId, principal: { email: state.wrongAccessEmail ? 'someone-else@example.test' : args.user.email }, tenant: args.tenant, operation: args.capability }; result({ permission: state.ambiguousAccess ? [permission, permission] : permission }); return }
    if (name === 'jira_get_issue') { const found = issues.get(args.key); const issue = found ? structuredClone(found) : null; if (issue && state.foreignTask) issue.fields.project.id = 'p-foreign'; if (issue && state.foreignWorkspace) issue.tenant = 'tenant-foreign'; result({ data: { issue } }); return }
    if (name === 'jira_find') { result({ data: { issues: state.hiddenTasks ? [] : [...issues.values()].filter((issue) => issue.correlation === args.correlation).map((issue) => ({ key: issue.key, fields: { project: issue.fields.project } })) }, page: { next: null } }); return }
    if (name === 'jira_create_issue') {
      state.creates++; const key = `ALPHA-${state.creates}`
      issues.set(key, { key, tenant: args.tenant, fields: { project: args.fields.project, summary: args.fields.summary, description: args.fields.description, status: { name: 'Open' }, version: 1 }, links: { web: `https://jira.example.test/browse/${key}` }, correlation: args.clientCorrelation,dependencies:[] })
      if (state.loseCreate) { state.loseCreate = false; response.destroy(); return }
      result({ data: { issue: { key } } }); return
    }
    if (name === 'jira_comments') { result({ data: { comments: state.hiddenComments ? [] : comments.filter((comment) => comment.issueKey === args.key && comment.projectId === (args.projectId ?? issues.get(args.key)?.fields.project.id)) }, page: { next: null } }); return }
    if (name === 'jira_comment') {
      state.appends++; const comment = { id: `comment-${state.appends}`, issueKey: args.key, projectId: args.projectId ?? issues.get(args.key)?.fields.project.id ?? '', body: args.text }; comments.push(comment)
      if (state.loseComment) { state.loseComment = false; response.destroy(); return }
      result({ data: { comment } }); return
    }
    if (name === 'jira_transition_issue') {
      const issue = issues.get(args.key)
      if (!issue || args.expectedVersion !== undefined && issue.fields.version !== args.expectedVersion) { response.writeHead(409).end(); return }
      state.transitions++; issue.fields.status.name = args.toStatus; issue.fields.version++
      if (state.loseUpdate) { state.loseUpdate = false; response.destroy(); return }
      result({ transitioned: true }); return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
  stops.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing_address')
  const connection = genericFixtureConnection(`http://127.0.0.1:${address.port}/mcp`)
  if(options.native){Object.assign(connection.mapping.tools,{syncDelivery:{name:'native_delivery',arguments:{projectId:'{{projectId}}',taskId:'{{taskId}}',assigneeId:'{{assigneeId}}',dependencyTaskIds:'{{dependencyTaskIds}}',iterationId:'{{iterationId}}'}},createIteration:{name:'native_iteration',arguments:{projectId:'{{projectId}}',title:'{{title}}',startsAt:'{{startsAt}}',endsAt:'{{endsAt}}',correlationId:'{{correlationId}}'}},findIterations:{name:'native_iterations',arguments:{projectId:'{{projectId}}',correlationId:'{{correlationId}}'}}});Object.assign(connection.mapping.task,{assigneeId:'assignee',dependencyTaskIds:'dependencies',iterationId:'iteration'});connection.mapping.iteration={id:'id',projectId:'projectId',title:'title',startsAt:'startsAt',endsAt:'endsAt',correlationId:'correlationId'}}
  if (options.keyOnly) for (const operation of ['getTask', 'updateTask', 'addComment', 'listComments'] as const) {
    const args = connection.mapping.tools[operation]!.arguments
    for (const key of ['tenant', 'projectId', 'requestId', 'clientCorrelation']) delete args[key]
  }
  const adapter = () => new GenericMcpBoardAdapter(connection, { journal, resolveActorEmail: (actor) => actor === 'member:member@example.test' ? 'member@example.test' : undefined })
  return { connection, adapter, journal, state, issues, calls, comments }
}

describe('provider-neutral mapped MCP board', () => {
  it('discovers native tool schemas and verifies representative mappings without issuing writes', async () => {
    const f = await fixture(); f.state.sseCatalog = true
    expect((await discoverGenericMcpTools(f.connection)).map((tool) => tool.name)).toContain('jira_create_issue')
    const probe = await probeGenericMcpConnection(f.connection)
    expect(probe.projects).toEqual([{ id: 'p-100', name: 'Pilot project', workspaceId: 'tenant-a', identifier: 'ALPHA' }])
    expect(probe.capabilities).toMatchObject({ access: true, reconcileCreate: true, reconcileComment: true })
    expect(f.calls.map((call) => call.name)).toEqual(['jira_projects'])
    expect(f.state.creates + f.state.appends + f.state.transitions).toBe(0)
  })
  it('rejects incompatible argument schemas during a read-only probe', async () => {
    const f = await fixture(), incompatible = structuredClone(f.connection)
    incompatible.mapping.tools.createTask.arguments.unsupported = 'invalid native field'
    await expect(probeGenericMcpConnection(incompatible)).rejects.toMatchObject({ code: 'invalid_arguments' })
    expect(f.state.creates).toBe(0)
  })
  it('checks native permissions for every server-resolved email and denies revoked or ambiguous identities', async () => {
    const f = await fixture(), adapter = f.adapter(), access = { project, actorId: 'member:member@example.test', action: 'approve' as const }
    expect(await adapter.checkAccess(access)).toBe(true)
    f.state.revoked = true; expect(await adapter.checkAccess(access)).toBe(false)
    f.state.revoked = false; f.state.ambiguousAccess = true; expect(await adapter.checkAccess(access)).toBe(false)
    f.state.ambiguousAccess = false; f.state.wrongAccessEmail = true; expect(await adapter.checkAccess(access)).toBe(false)
    expect(f.calls.filter((call) => call.name === 'jira_permissions')).toHaveLength(4)
    expect(await adapter.checkAccess({ ...access, actorId: 'unresolved-actor' })).toBe(false)
    expect(await adapter.checkAccess({ ...access, project: { ...project, board: { ...project.board, connectionId: 'someone-else' } } })).toBe(false)
    expect(f.calls.filter((call) => call.name === 'jira_permissions')).toHaveLength(4)
  })
  it('maps Jira-shaped create/read/comment/transition tools, preserves numeric revision guards and logical project identity', async () => {
    const f = await fixture(), adapter = f.adapter()
    const task = await adapter.createTask({ project, scope, correlationId: 'create-one', scopeHash: 'approved-scope-one' })
    expect(task).toMatchObject({ id: 'ALPHA-1', projectId: 'logical-pilot', title: scope.title, state: 'Open', revision: '1' })
    expect(task.description).toContain('Scope revision: approved-scope-one')
    await adapter.addComment({ project, taskId: task.id, body: 'Implementation started.', correlationId: 'comment-one' })
    const updated = await adapter.updateTask({ project, taskId: task.id, state: 'running', expectedRevision: '1', correlationId: 'state-one' })
    expect(updated).toMatchObject({ state: 'Doing', revision: '2' })
    expect(f.calls.find((call) => call.name === 'jira_transition_issue')?.args.expectedVersion).toBe(1)
    expect(f.state).toMatchObject({ creates: 1, appends: 1, transitions: 1 })
    expect(f.calls.every((call) => call.name === 'jira_projects' || call.args.tenant === project.board.workspaceId)).toBe(true)
  })
  it('recovers a lost create receipt after restart without sending a duplicate mutation', async () => {
    const f = await fixture(); f.state.loseCreate = true; f.state.hiddenTasks = true
    const request = { project, scope, correlationId: 'lost-create', scopeHash: 'scope-lost' }
    await expect(f.adapter().createTask(request)).rejects.toMatchObject({ code: 'outcome_unknown', outcomeUnknown: true })
    await expect(f.adapter().createTask(request)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect(f.state.creates).toBe(1)
    f.state.hiddenTasks = false
    expect(await f.adapter().createTask(request)).toMatchObject({ id: 'ALPHA-1' })
    expect(f.state.creates).toBe(1)
    await expect(f.adapter().createTask({ ...request, scope: { ...scope, title: 'Different scope' } })).rejects.toMatchObject({ code: 'correlation_conflict' })
  })
  it('reconciles unknown comment and transition outcomes without duplicating appends or overwriting a later human state', async () => {
    const f = await fixture(), adapter = f.adapter(), task = await adapter.createTask({ project, scope, correlationId: 'create-base', scopeHash: 'base-scope' })
    f.state.loseComment = true; f.state.hiddenComments = true
    const comment = { project, taskId: task.id, body: 'One durable update.', correlationId: 'lost-comment' }
    await expect(adapter.addComment(comment)).rejects.toMatchObject({ code: 'outcome_unknown' })
    await expect(f.adapter().addComment(comment)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect(f.state.appends).toBe(1)
    f.state.hiddenComments = false; await f.adapter().addComment(comment); expect(f.state.appends).toBe(1)
    f.state.loseUpdate = true
    const update = { project, taskId: task.id, state: 'running' as const, expectedRevision: '1', correlationId: 'lost-state' }
    expect(await adapter.updateTask(update)).toMatchObject({ state: 'Doing' })
    expect(f.state.transitions).toBe(1)
    f.issues.get(task.id)!.fields.status.name = 'Done'
    await expect(f.adapter().updateTask(update)).rejects.toMatchObject({ code: 'revision_conflict' })
    expect(f.state.transitions).toBe(1)
  })
  it('rejects cross-project/workspace task responses before a scoped mutation', async () => {
    const f = await fixture(), adapter = f.adapter(), task = await adapter.createTask({ project, scope, correlationId: 'scope-base', scopeHash: 'scope-base' })
    f.state.foreignTask = true
    await expect(adapter.getTask({ project, taskId: task.id })).rejects.toMatchObject({ code: 'project_mismatch' })
    await expect(adapter.addComment({ project, taskId: task.id, body: 'Must not send.', correlationId: 'no-comment' })).rejects.toMatchObject({ code: 'project_mismatch' })
    f.state.foreignTask = false; f.state.foreignWorkspace = true
    await expect(adapter.getTask({ project, taskId: task.id })).rejects.toMatchObject({ code: 'project_mismatch' })
    expect(f.state.appends).toBe(0)
  })
  it('bounds pagination and leaves scope snapshots independent of unmapped comment metadata', async () => {
    const f = await fixture(); f.state.loopCursor = true
    await expect(f.adapter().listProjects()).rejects.toMatchObject({ code: 'scan_incomplete' })
    f.state.loopCursor = false
    const connection = structuredClone(f.connection); delete connection.mapping.task.revision
    const adapter = new GenericMcpBoardAdapter(connection, { journal: f.journal })
    const task = await adapter.createTask({ project, scope, correlationId: 'synthetic-revision', scopeHash: 'snapshot-scope' })
    f.issues.get(task.id)!.unrelated = { comments: ['New human comment'], modifiedAt: new Date().toISOString() }
    expect((await adapter.getTask({ project, taskId: task.id }))?.revision).toBe(task.revision)
  })
  it('validates configuration paths/templates and native local-reference/union schemas fail closed', async () => {
    const f = await fixture(), bad = structuredClone(f.connection)
    bad.mapping.access.email = '__proto__.email'; expect(() => validateGenericMcpConnection(bad)).toThrow('safe dot paths')
    bad.mapping.access.email = 'principal.email'; bad.mapping.tools.checkAccess.arguments.user = { email: 'hardcoded@example.test' }
    expect(() => validateGenericMcpConnection(bad)).toThrow('{{email}}')
    expect(() => validateMcpSchema({ type: 'object', properties: { version: { $ref: '#/$defs/v' }, nullable: { type: ['string', 'null'] } }, required: ['version'], additionalProperties: false, $defs: { v: { type: 'integer', minimum: 1 } } }, { version: '1', nullable: null })).toThrow('wrong type')
    expect(() => validateMcpSchema({ type: 'object', properties: { version: { $ref: '#/$defs/v' } }, $defs: { v: { type: 'integer', minimum: 1 } } }, { version: 1 })).not.toThrow()
    for (const connectionId of [null, '', 42, 'unsafe/path', 'x'.repeat(81)]) expect(() => validateProject({ ...project, board: { ...project.board, connectionId } } as ProjectBinding)).toThrow('board.connectionId')
    expect(validateProject(project).board.connectionId).toBe('jira-team')
  })
  it('verifies a scoped native comment receipt without a list capability and never re-appends an unknown result', async () => {
    const f = await fixture(), connection = structuredClone(f.connection)
    delete connection.mapping.tools.listComments
    const adapter = () => new GenericMcpBoardAdapter(connection, { journal: f.journal })
    const task = await adapter().createTask({ project, scope, correlationId: 'receipt-task', scopeHash: 'receipt-scope' })
    await adapter().addComment({ project, taskId: task.id, body: 'Verified native comment receipt.', correlationId: 'receipt-comment' })
    f.state.loseComment = true
    const unknown = { project, taskId: task.id, body: 'One unknown append.', correlationId: 'receipt-comment-lost' }
    await expect(adapter().addComment(unknown)).rejects.toMatchObject({ code: 'outcome_unknown' })
    await expect(adapter().addComment(unknown)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect(f.state.appends).toBe(2)
  })
  it('does not adopt a later human status as a receipt for an earlier rejected revision', async () => {
    const f = await fixture(), adapter = f.adapter(), task = await adapter.createTask({ project, scope, correlationId: 'revision-task', scopeHash: 'revision-scope' })
    f.issues.get(task.id)!.fields.version = 2
    const update = { project, taskId: task.id, state: 'running' as const, expectedRevision: '1', correlationId: 'rejected-revision' }
    await expect(adapter.updateTask(update)).rejects.toMatchObject({ code: 'revision_conflict' })
    f.issues.get(task.id)!.fields.status.name = 'Doing'; f.issues.get(task.id)!.fields.version = 3
    await expect(f.adapter().updateTask(update)).rejects.toMatchObject({ code: 'revision_conflict' })
    expect(f.state.transitions).toBe(0)
  })
  it('supports native issue-key-only tools while blocking foreign project readback before writes', async () => {
    const f = await fixture({ keyOnly: true }), adapter = f.adapter()
    const probe = await adapter.probe()
    expect(probe.status).toBe('connected')
    const task = await adapter.createTask({ project, scope, correlationId: 'key-only-create', scopeHash: 'key-only-scope' })
    await adapter.addComment({ project, taskId: task.id, body: 'Native key-only comment.', correlationId: 'key-only-comment' })
    await adapter.updateTask({ project, taskId: task.id, state: 'running', expectedRevision: '1', correlationId: 'key-only-update' })
    const nativeCalls = f.calls.filter((call) => ['jira_get_issue', 'jira_transition_issue', 'jira_comment', 'jira_comments'].includes(call.name))
    expect(nativeCalls.length).toBeGreaterThan(0)
    expect(nativeCalls.every((call) => !('projectId' in call.args) && !('tenant' in call.args) && call.args.key === task.id)).toBe(true)
    const before = { appends: f.state.appends, transitions: f.state.transitions }
    f.state.foreignTask = true
    await expect(adapter.getTask({ project, taskId: task.id })).rejects.toMatchObject({ code: 'project_mismatch' })
    await expect(adapter.addComment({ project, taskId: task.id, body: 'Blocked foreign comment.', correlationId: 'key-only-foreign-comment' })).rejects.toMatchObject({ code: 'project_mismatch' })
    await expect(adapter.updateTask({ project, taskId: task.id, state: 'released', expectedRevision: '2', correlationId: 'key-only-foreign-update' })).rejects.toMatchObject({ code: 'project_mismatch' })
    expect(f.state).toMatchObject(before)
  })
})

it('synchronizes native assignee, sprint and dependencies and reconciles a lost mutation response without writing twice',async()=>{
 const f=await fixture({native:true}),adapter=f.adapter();const task=await adapter.createTask({project,scope,scopeHash:'scope',correlationId:'first'}),dep=await adapter.createTask({project,scope,scopeHash:'scope',correlationId:'dependency'});f.state.loseNative=true
 const input={project,taskId:task.id,assigneeId:'native-developer',dependencyTaskIds:[dep.id],iterationId:'native-sprint',correlationId:'delivery-one'};expect(await adapter.syncDelivery(input)).toMatchObject({assigneeId:'native-developer',dependencyTaskIds:[dep.id],iterationId:'native-sprint'});await f.adapter().syncDelivery(input);expect(f.state.nativeUpdates).toBe(1);await expect(adapter.syncDelivery({...input,correlationId:'foreign',dependencyTaskIds:['FOREIGN-1']})).rejects.toThrow();expect(f.state.nativeUpdates).toBe(1)
})
it('reconciles a native sprint after an uncertain create and refuses changed commitment dates',async()=>{
 const f=await fixture({native:true}),input={project,id:'iteration',title:'Iteration one',startsAt:'2026-11-12T00:00:00Z',endsAt:'2026-11-19T00:00:00Z',correlationId:'sprint-once'};f.state.loseNative=true;await expect(f.adapter().ensureIteration(input)).rejects.toThrow();expect(await f.adapter().ensureIteration(input)).toEqual({id:'sprint-1'});expect(f.state.nativeCreates).toBe(1);await expect(f.adapter().ensureIteration({...input,endsAt:'2026-11-20T00:00:00Z'})).rejects.toThrow()
})
