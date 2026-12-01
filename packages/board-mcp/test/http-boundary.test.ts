import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FeatureScope, ProjectBinding } from '@nester/delivery'
import { createHttpBoardAuthority, HulyMcpBoardAdapter, McpError, StreamableHttpMcpClient } from '../src/index.js'

const servers: Server[] = []
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })
const project: ProjectBinding = { id: 'pilot', name: 'Pilot', board: { provider: 'huly', workspaceId: 'workspace', projectId: 'TEST' }, repository: { url: 'https://git.example/repo', baseBranch: 'main' }, execution: { profile: 'sarah', maxRetries: 1, maxRuntimeSeconds: 300 }, communication: { provider: 'slack', channelId: 'C-PILOT' }, approverIds: ['U-OWNER'], reviewerIds: ['U-REVIEW'], releaseApproverIds: ['U-OWNER'], policyRevision: 'v1' }
const scope: FeatureScope = { title: 'Deliver a feature', description: 'Approved behavior', acceptanceCriteria: ['It works'], sources: [{ id: 'meeting:1', source: 'project meeting' }] }
const schema = (required: string[], properties: Record<string, unknown>) => ({ type: 'object', properties: Object.fromEntries(Object.entries(properties).map(([key, type]) => [key, typeof type === 'string' ? { type } : type])), required, additionalProperties: false })
const tools = [
  { name: 'list_issues', inputSchema: schema(['project'], { project: 'string', limit: 'integer' }) },
  { name: 'get_issue', inputSchema: schema(['project', 'identifier'], { project: 'string', identifier: 'string' }) },
  { name: 'create_issue', inputSchema: schema(['project', 'title', 'description'], { project: 'string', title: 'string', description: 'string' }) },
  { name: 'update_issue', inputSchema: schema(['project', 'identifier', 'status'], { project: 'string', identifier: 'string', status: 'string' }) },
  { name: 'list_comments', inputSchema: schema(['project', 'identifier'], { project: 'string', identifier: 'string' }) },
  { name: 'add_comment', inputSchema: schema(['project', 'identifier', 'body'], { project: 'string', identifier: 'string', body: 'string' }) }
]

async function fixture(options: { lostCreate?: 'persisted' | 'missing'; sse?: boolean; badAuth?: boolean } = {}) {
  const state = { tasks: [] as Array<Record<string, unknown>>, comments: [] as Array<Record<string, unknown>>, creates: 0, updates: 0, names: [] as string[], headers: [] as Record<string, unknown>[] }
  const server = createServer(async (request, response) => {
    state.headers.push(request.headers)
    let body = ''; for await (const part of request) body += String(part)
    const rpc = JSON.parse(body)
    if (options.badAuth) { response.writeHead(401).end(); return }
    if (rpc.method !== 'initialize') expect(request.headers['mcp-session-id']).toBe('session-1')
    const send = (result: unknown) => {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })
      if (options.sse) { response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' }); response.write(': heartbeat\n\n'); response.end(`event: message\ndata: ${payload}\n\n`) }
      else { response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' }); response.end(payload) }
    }
    if (rpc.method === 'initialize') { send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'huly-test', version: '0.55.0' } }); return }
    if (rpc.method === 'notifications/initialized') { response.writeHead(202).end(); return }
    if (rpc.method === 'tools/list') { send({ tools }); return }
    const name = rpc.params.name as string, args = rpc.params.arguments as Record<string, unknown>
    state.names.push(name)
    let result: unknown
    if (name === 'list_issues') result = { issues: state.tasks, total: state.tasks.length }
    if (name === 'get_issue') result = { issue: state.tasks.find((task) => task.id === args.identifier) ?? null }
    if (name === 'create_issue') {
      state.creates++
      const task = { id: `TEST-${state.creates}`, project: 'TEST', title: args.title, description: args.description, status: 'Backlog', modifiedOn: 1000 }
      if (options.lostCreate !== 'missing') state.tasks.push(task)
      if (options.lostCreate) { request.socket.destroy(); return }
      result = { identifier: task.id }
    }
    if (name === 'update_issue') { state.updates++; const task = state.tasks.find((item) => item.id === args.identifier)!; task.status = args.status; task.modifiedOn = Number(task.modifiedOn) + 1; result = { updated: true } }
    if (name === 'list_comments') result = { comments: state.comments }
    if (name === 'add_comment') { state.comments.push({ id: `comment-${state.comments.length}`, body: args.body }); result = { id: 'comment' } }
    send({ content: [{ type: 'text', text: JSON.stringify(result) }] })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
  const directory = await mkdtemp(join(tmpdir(), 'nester-board-test-'))
  const config = { endpoint: `http://127.0.0.1:${address.port}/mcp`, hulyUrl: 'https://space.example', workspace: 'workspace', endpointToken: 'endpoint-secret', accountToken: 'account-secret', stateMap: { running: 'In Progress' }, mutationJournalDirectory: directory, allowInsecureHttp: true }
  return { state, config, adapter: new HulyMcpBoardAdapter(config, async () => true) }
}

describe('Huly MCP HTTP integration', () => {
  it('keeps endpoint and account identity on every request and recovers receipts after restart', async () => {
    const { adapter, config, state } = await fixture({ sse: true })
    const input = { project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' }
    const [one, duplicate] = await Promise.all([adapter.createTask(input), adapter.createTask(input)])
    expect(one.id).toBe('TEST-1'); expect(duplicate.id).toBe(one.id); expect(state.creates).toBe(1)
    const restarted = new HulyMcpBoardAdapter(config, async () => true)
    expect((await restarted.createTask(input)).id).toBe(one.id)
    await restarted.addComment({ project, taskId: one.id, body: 'Reviewed result', correlationId: 'review-1' })
    await restarted.addComment({ project, taskId: one.id, body: 'Reviewed result', correlationId: 'review-1' })
    expect(state.comments).toHaveLength(1)
    const updated = await restarted.updateTask({ project, taskId: one.id, state: 'running', expectedRevision: one.revision, correlationId: 'running-1' })
    expect(updated.state).toBe('In Progress'); expect(state.updates).toBe(1)
    expect(state.headers.every((headers) => headers.authorization === 'Bearer endpoint-secret' && headers['x-huly-token'] === 'account-secret' && headers['x-huly-workspace'] === 'workspace')).toBe(true)
    expect(state.names).not.toContain('fulltext_search')
  })

  it('reconciles a task persisted remotely before the create response was lost', async () => {
    const { adapter, config, state } = await fixture({ lostCreate: 'persisted' })
    const input = { project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' }
    expect((await adapter.createTask(input)).id).toBe('TEST-1')
    expect((await new HulyMcpBoardAdapter(config).createTask(input)).id).toBe('TEST-1')
    expect(state.creates).toBe(1)
  })

  it('never blindly repeats an unresolved create after a restart', async () => {
    const { adapter, config, state } = await fixture({ lostCreate: 'missing' })
    const input = { project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' }
    await expect(adapter.createTask(input)).rejects.toMatchObject({ code: 'outcome_unknown' })
    await expect(new HulyMcpBoardAdapter(config).createTask(input)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect(state.creates).toBe(1)
  })

  it('refuses a status overwrite when the board revision changed', async () => {
    const { adapter, state } = await fixture()
    const task = await adapter.createTask({ project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' })
    state.tasks[0]!.title = 'Human edited this'
    await expect(adapter.updateTask({ project, taskId: task.id, state: 'running', expectedRevision: task.revision, correlationId: 'running-1' })).rejects.toMatchObject({ code: 'revision_conflict' })
    expect(state.updates).toBe(0)
  })

  it('fails closed without current authority and refuses other workspaces', async () => {
    const { config } = await fixture()
    const adapter = new HulyMcpBoardAdapter(config)
    expect(await adapter.checkAccess({ project, actorId: 'U-OWNER', action: 'approve' })).toBe(false)
    await expect(adapter.getTask({ project: { ...project, board: { ...project.board, workspaceId: 'other' } }, taskId: 'TEST-1' })).rejects.toMatchObject({ code: 'project_mismatch' })
  })

  it('reports authentication failures without leaking response secrets', async () => {
    const { config } = await fixture({ badAuth: true })
    await expect(new StreamableHttpMcpClient({ endpoint: config.endpoint, allowInsecureHttp: true }).connect()).rejects.toMatchObject({ code: 'authentication_failed', outcomeUnknown: false, status: 401 })
  })

  it('polls overlapping revisions without losing a changed task or claiming a truncated scan is complete', async () => {
    const { adapter, config, state } = await fixture()
    await adapter.createTask({ project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' })
    const initial = await adapter.pollChanges({ project })
    expect(initial.tasks).toHaveLength(1)
    expect((await adapter.pollChanges({ project, cursor: initial.cursor })).tasks).toHaveLength(0)
    state.tasks[0]!.description = 'Newer requirement'
    expect((await adapter.pollChanges({ project, cursor: initial.cursor })).tasks).toHaveLength(1)
    await expect(new HulyMcpBoardAdapter({ ...config, maxScanItems: 1 }).pollChanges({ project })).rejects.toBeInstanceOf(McpError)
  })

  it('rechecks authoritative membership for every decision and denies revoked access', async () => {
    let active = true
    const server = createServer(async (request, response) => {
      let text = ''; for await (const part of request) text += String(part)
      expect(request.url).toBe('/v1/membership'); expect(request.headers.authorization).toBe('Bearer authority-secret-long')
      expect(JSON.parse(text)).toEqual({ email: 'owner@example.test' })
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ found: true, projectIds: active ? ['huly-project-id'] : [] }))
    })
    servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
    const authority = createHttpBoardAuthority({ url: `http://127.0.0.1:${address.port}`, token: 'authority-secret-long', allowInsecureHttp: true, resolveActorEmail: async () => 'owner@example.test', resolveProjectId: async () => 'huly-project-id' })
    expect(await authority({ project, actorId: 'U-OWNER', action: 'approve' })).toBe(true)
    active = false
    expect(await authority({ project, actorId: 'U-OWNER', action: 'approve' })).toBe(false)
  })
})
