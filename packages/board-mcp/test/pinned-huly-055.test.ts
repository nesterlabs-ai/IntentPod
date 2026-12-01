import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { BoardTask, ProjectBinding } from '@nester/delivery'
import { HulyMcpBoardAdapter } from '../src/index.js'

/**
 * Fixtures follow @firfi/huly-mcp@0.55.0's published dist, not the current website:
 * https://registry.npmjs.org/@firfi/huly-mcp/-/huly-mcp-0.55.0.tgz
 * npm shasum: 7108d5bc5e466b9f19438610b2b32badcd4f5023.
 * Source modules in that artifact: domain/schemas/{issues,issues-results,comments,documents,shared}.ts,
 * huly/operations/{issues,issues-shared,comments,projects}.ts and mcp/{tool-responses,proxy-tools}.ts.
 */
const schema = (required: string[], properties: Record<string, unknown>) => ({ type: 'object', required, properties, additionalProperties: false })
const string = { type: 'string' }, limit = { type: 'integer', exclusiveMinimum: 0, maximum: 200 }
const nativeTools = [
  { name: 'get_issue', inputSchema: schema(['project', 'identifier'], { project: string, identifier: string }) },
  { name: 'list_issues', inputSchema: schema(['project'], { project: string, limit, descriptionSearch: string, titleSearch: string }) },
  { name: 'create_issue', inputSchema: schema(['project', 'title'], { project: string, title: string, description: string }) },
  { name: 'update_issue', inputSchema: schema(['project', 'identifier'], { project: string, identifier: string, status: string }) },
  { name: 'list_comments', inputSchema: schema(['project', 'issueIdentifier'], { project: string, issueIdentifier: string, limit }) },
  { name: 'add_comment', inputSchema: schema(['project', 'issueIdentifier', 'body'], { project: string, issueIdentifier: string, body: string }) },
  { name: 'get_document', inputSchema: schema(['teamspace', 'document'], { teamspace: string, document: string }) }
]
const proxyTools = [
  { name: 'get_tool_schema', inputSchema: schema(['toolName'], { toolName: string }) },
  { name: 'invoke_tool', inputSchema: schema(['toolName'], { toolName: string, arguments: {} }) }
]
const servers: Server[] = []
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })
const project: ProjectBinding = { id: 'pilot', name: 'Pilot', board: { provider: 'huly', workspaceId: 'company', projectId: 'raw-project-object-id' }, repository: { url: 'https://git.example/pilot', baseBranch: 'main', baseRevision: 'a'.repeat(40) }, execution: { profile: 'sarah', maxRuntimeSeconds: 300, maxRetries: 1 }, communication: { provider: 'slack', channelId: 'C-PILOT' }, approverIds: ['UOWNER'], reviewerIds: ['UREVIEW'], releaseApproverIds: ['UOWNER'], policyRevision: '1' }
const scope = { title: 'A real-shaped task', description: 'Approved work.', acceptanceCriteria: ['Approved behavior works'], sources: [{ id: 'meeting-1', source: 'meeting', revision: '1' }] }

async function fixture(options: { proxy?: boolean; saturated?: boolean; unrelated?: number; renameOnLostCreate?: boolean } = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [], comments: Array<Record<string, unknown>> = []
  let issue: Record<string, unknown> | undefined, creates = 0
  const unrelated = Array.from({ length: options.unrelated ?? 0 }, (_, index) => ({ issueId: `unrelated-${index}`, identifier: `TEST-${index + 100}`, title: `Unrelated backlog item ${index}`, status: 'Backlog', priority: 'no-priority', labels: [], modifiedOn: 900 }))
  const summaries = () => [...(issue ? [{ issueId: issue.issueId, identifier: issue.identifier, title: issue.title, status: issue.status, priority: 'no-priority', labels: [], modifiedOn: issue.modifiedOn }] : []), ...unrelated]
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk)
    const rpc = JSON.parse(body)
    const send = (value: unknown) => response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'pinned-session' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: value }))
    const success = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { result: value } })
    const error = (tag: string) => ({ isError: true, content: [{ type: 'text', text: 'Provider rejected the request' }], _meta: { errorCode: -32602, errorTag: tag } })
    if (rpc.method === 'initialize') { send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'huly-mcp', version: '0.55.0' } }); return }
    if (rpc.method === 'notifications/initialized') { response.writeHead(202).end(); return }
    if (rpc.method === 'tools/list') { send({ tools: options.proxy ? proxyTools : nativeTools }); return }
    const outerName = rpc.params.name, outerArgs = rpc.params.arguments
    if (outerName === 'get_tool_schema') { const definition = nativeTools.find((tool) => tool.name === outerArgs.toolName); send(success({ ...definition, category: 'issues', description: 'Pinned tool schema', outputSchema: {}, annotations: {} })); return }
    const name = outerName === 'invoke_tool' ? outerArgs.toolName : outerName
    const args = (outerName === 'invoke_tool' ? outerArgs.arguments : outerArgs) as Record<string, unknown>
    calls.push({ name, args })
    if ('project' in args && args.project !== 'TEST') { send(error('ProjectNotFoundError')); return }
    if ('limit' in args && (typeof args.limit !== 'number' || args.limit > 200)) { send(error('InvalidParams')); return }
    let result: unknown
    if (name === 'list_issues') {
      // descriptionSearch uses fulltext in the real source; the test target has fulltext disabled.
      result = args.descriptionSearch ? [] : options.saturated ? Array.from({ length: 200 }, (_, index) => ({ issueId: `issue-${index}`, identifier: `TEST-${index}`, title: `Issue ${index}`, status: 'Backlog', labels: [], modifiedOn: index })) : summaries().filter((item) => typeof args.titleSearch !== 'string' || String(item.title).toLowerCase().includes(args.titleSearch.toLowerCase())).slice(0, Number(args.limit) || 50)
    }
    if (name === 'get_issue') {
      if (!issue || ![issue.issueId, issue.identifier].includes(args.identifier)) { send(error('IssueNotFoundError')); return }
      result = issue
    }
    if (name === 'create_issue') { creates++; issue = { issueId: 'stable-issue-id', identifier: 'TEST-1', title: args.title, description: args.description, status: 'Backlog', project: 'TEST', priority: 'no-priority', labels: [], modifiedOn: 1000, createdOn: 1000 }; if (options.renameOnLostCreate) { issue.title = 'Renamed by a human before receipt recovery'; request.socket.destroy(); return }; result = { identifier: 'TEST-1', issueId: 'stable-issue-id' } }
    if (name === 'update_issue') { issue!.status = args.status; issue!.modifiedOn = Number(issue!.modifiedOn) + 1; result = { identifier: 'TEST-1', updated: true } }
    if (name === 'list_comments') result = comments
    if (name === 'add_comment') { comments.push({ id: 'comment-1', body: args.body, authorId: 'bot-account-id', createdOn: 1001, modifiedOn: 1001 }); issue!.modifiedOn = Number(issue!.modifiedOn) + 1; result = { commentId: 'comment-1', issueIdentifier: 'TEST-1' } }
    if (name === 'get_document') result = { id: 'document-id', title: 'Approved scope', content: '', teamspace: 'Project Docs', url: 'https://space.example/document/document-id', modifiedOn: 1000, createdOn: 900 }
    send(success(outerName === 'invoke_tool' ? { toolName: name, result } : result))
  })
  servers.push(server); await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) }); const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
  const config = { endpoint: `http://127.0.0.1:${address.port}/mcp`, hulyUrl: 'https://space.example', workspace: 'company', endpointToken: 'gate-token', accountToken: 'account-token', stateMap: { running: 'In Progress' }, allowInsecureHttp: true, mutationJournalDirectory: await mkdtemp(join(tmpdir(), 'nester-pinned-huly-')) }
  const resolver = async (input: ProjectBinding) => input.board.projectId === 'raw-project-object-id' ? 'TEST' : undefined
  return { config, calls, comments, adapter: new HulyMcpBoardAdapter(config, async () => true, { resolveProjectIdentifier: resolver }), resolver, getCreates: () => creates, mutateIssue: (change: Record<string, unknown>) => { Object.assign(issue!, change) } }
}

describe('published @firfi/huly-mcp 0.55.0 compatibility', () => {
  for (const proxy of [false, true]) it(`supports ${proxy ? 'proxy-wrapped' : 'native-wrapped'} source result shapes with stable IDs and human project locators`, async () => {
    const f = await fixture({ proxy })
    const input = { project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' }
    const task = await f.adapter.createTask(input)
    expect(task.id).toBe('stable-issue-id'); expect(task.projectId).toBe('pilot')
    await f.adapter.addComment({ project, taskId: task.id, body: 'Independent review evidence', correlationId: 'review-1' })
    expect(f.calls.find((call) => call.name === 'add_comment')?.args).toMatchObject({ project: 'TEST', issueIdentifier: 'stable-issue-id' })
    const fresh = await f.adapter.getTask({ project, taskId: task.id })
    expect((await f.adapter.updateTask({ project, taskId: task.id, state: 'running', expectedRevision: fresh!.revision, correlationId: 'running-1' })).state).toBe('In Progress')
    const document = await f.adapter.getArtifact({ project, teamspace: 'Project Docs', document: 'Approved scope' })
    expect(document).toMatchObject({ id: 'document-id', content: '' })
    expect(f.calls.every((call) => call.args.project === undefined || call.args.project === 'TEST')).toBe(true)
    expect(f.calls.filter((call) => call.name === 'list_issues' || call.name === 'list_comments').every((call) => call.args.limit === 200 && !('descriptionSearch' in call.args))).toBe(true)
    // A fresh local journal can still reconcile the persisted marker using full reads, without fulltext.
    const restarted = new HulyMcpBoardAdapter({ ...f.config, mutationJournalDirectory: await mkdtemp(join(tmpdir(), 'nester-pinned-restart-')) }, async () => true, { resolveProjectIdentifier: f.resolver })
    expect((await restarted.createTask(input)).id).toBe(task.id); expect(f.getCreates()).toBe(1)
  })

  it('hydrates summary arrays for polling so comment timestamp changes do not erase or alter scope content', async () => {
    const f = await fixture(), task = await f.adapter.createTask({ project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' })
    const before = await f.adapter.pollChanges({ project })
    expect(before.tasks[0].description).toContain('Approved work.')
    await f.adapter.addComment({ project, taskId: task.id, body: 'A comment only', correlationId: 'comment-1' })
    const after = await f.adapter.pollChanges({ project, cursor: before.cursor })
    const content = (task: BoardTask) => ({ id: task.id, projectId: task.projectId, title: task.title, description: task.description, state: task.state })
    expect(content(after.tasks[0])).toEqual(content(before.tasks[0]))
    expect(after.tasks[0].revision).not.toBe(before.tasks[0].revision)
  })

  it('refuses a saturated source scan at the strict 200-item bound', async () => {
    const f = await fixture({ saturated: true })
    await expect(f.adapter.pollChanges({ project })).rejects.toMatchObject({ code: 'scan_incomplete' })
    expect(f.calls.find((call) => call.name === 'list_issues')?.args.limit).toBe(200)
  })

  it('creates and reconciles by literal title without scanning 500 unrelated backlog items or using fulltext', async () => {
    const f = await fixture({ unrelated: 500 })
    const input = { project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' }
    const task = await f.adapter.createTask(input)
    const restarted = new HulyMcpBoardAdapter({ ...f.config, mutationJournalDirectory: await mkdtemp(join(tmpdir(), 'nester-pinned-large-')) }, async () => true, { resolveProjectIdentifier: f.resolver })
    expect((await restarted.createTask(input)).id).toBe(task.id)
    expect(f.getCreates()).toBe(1)
    expect(f.calls.filter((call) => call.name === 'list_issues').every((call) => call.args.titleSearch === scope.title && !('descriptionSearch' in call.args))).toBe(true)
    expect(f.calls.filter((call) => call.name === 'get_issue').every((call) => call.args.identifier === 'stable-issue-id')).toBe(true)
  })

  it('keeps an unknown create unresolved when a concurrent human rename removes its original title from the safe lookup', async () => {
    const f = await fixture({ renameOnLostCreate: true, unrelated: 500 })
    const input = { project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' }
    await expect(f.adapter.createTask(input)).rejects.toMatchObject({ code: 'outcome_unknown' })
    const restarted = new HulyMcpBoardAdapter(f.config, async () => true, { resolveProjectIdentifier: f.resolver })
    await expect(restarted.createTask(input)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect(f.getCreates()).toBe(1)
  })

  it('fails closed for unresolved raw project IDs and detects a stable issue moved to another physical project', async () => {
    const f = await fixture()
    await expect(new HulyMcpBoardAdapter(f.config).getTask({ project, taskId: 'stable-issue-id' })).rejects.toMatchObject({ code: 'project_identifier_required' })
    const task = await f.adapter.createTask({ project, scope, correlationId: 'feature-1', scopeHash: 'scope-1' })
    f.mutateIssue({ project: 'OTHER', identifier: 'OTHER-1' })
    await expect(f.adapter.getTask({ project, taskId: task.id })).rejects.toMatchObject({ code: 'project_mismatch' })
  })
})
