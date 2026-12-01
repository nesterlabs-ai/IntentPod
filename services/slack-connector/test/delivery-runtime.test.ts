import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderDeliveryBlocks } from '@nester/communication'
import type { BoardAdapter, BoardTask, CommunicationMessage, ExecutionAdapter, ExecutionReceipt, ProjectBinding } from '@nester/delivery'
import { createDeliveryInteractionRuntime } from '../src/delivery-runtime.js'
import { createSlackConnectorService } from '../src/service.js'
import { InMemoryDeliveryStore } from '../src/slack-events.js'
import { FileSlackInbox } from '../src/durable-inbox.js'

// Exercise the compiled coordinator over HTTP without importing another service's source.
const coordinatorModule = fileURLToPath(new URL('../../coordinator/dist/src/index.js', import.meta.url))
const workflowModule = '@nester/workflow-store'
const token = 'coordinator-test-token-at-least-24-characters', secret = 'slack-test-signing-secret'
const servers: Server[] = [], connectors: Array<{ stop(): Promise<void> }> = []
afterEach(async () => { for (const connector of connectors.splice(0)) await connector.stop(); for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })

const project: ProjectBinding = { id: 'pilot', name: 'Pilot', board: { provider: 'huly', workspaceId: 'workspace', projectId: 'TEST' }, repository: { url: 'https://repo.example/pilot', baseBranch: 'main', baseRevision: 'a'.repeat(40) }, execution: { profile: 'sarah', maxRetries: 1, maxRuntimeSeconds: 300 }, communication: { provider: 'slack', channelId: 'C-PILOT' }, approverIds: ['UOWNER'], reviewerIds: ['UREVIEW'], releaseApproverIds: ['UOWNER'], policyRevision: '1' }

async function listen(server: Server): Promise<string> { servers.push(server); await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) }); const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing address'); return `http://127.0.0.1:${address.port}` }

async function fixture() {
  const { DeliveryCoordinator, createCoordinatorService } = await import(coordinatorModule)
  const { InMemoryWorkflowStore } = await import(workflowModule)
  const store = new InMemoryWorkflowStore(), messages: CommunicationMessage[] = [], tasks = new Map<string, BoardTask>(), denied = new Set<string>()
  const receipts = new Map<string, ExecutionReceipt>(), answers: string[] = [], logs: string[] = [], modalRequests: Record<string, unknown>[] = [], coordinatorCalls: string[] = []
  const board: BoardAdapter = {
    checkAccess: async ({ actorId }) => !denied.has(actorId), getTask: async ({ taskId }) => structuredClone(tasks.get(taskId) ?? null),
    createTask: async ({ project, scope, correlationId }) => { const task: BoardTask = { id: correlationId, projectId: project.id, title: scope.title, description: scope.description, state: 'awaiting_approval', revision: '1' }; tasks.set(task.id, task); return structuredClone(task) },
    addComment: async () => undefined,
    updateTask: async ({ taskId, state }) => { const task = tasks.get(taskId)!; task.state = state; task.revision = String(Number(task.revision) + 1); return structuredClone(task) }
  }
  const execution: ExecutionAdapter = {
    find: async (id) => receipts.get(id) ?? null,
    submit: async (assignment) => { const receipt = { assignmentId: assignment.id, externalTaskId: 'remote-1', state: 'running' }; receipts.set(assignment.id, receipt); return receipt },
    status: async ({ assignmentId, externalTaskId }) => ({ assignmentId, externalTaskId, state: 'running' }),
    answer: async ({ answer }) => { answers.push(answer) }, control: async () => ({ state: 'cancelled' })
  }
  const coordinator = new DeliveryCoordinator({ store, board, execution, communication: { async send(message: CommunicationMessage) { messages.push(message); return { id: message.id, channelId: message.channelId, externalMessageId: '1000.1' } } }, retryDelayMs: 0 })
  const coordinatorBase = await listen(createCoordinatorService({ token, coordinator }))
  const call = async (path: string, body?: unknown): Promise<any> => { const response = await fetch(`${coordinatorBase}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); if (!response.ok) throw new Error(`fixture coordinator ${response.status}`); return response.json() }
  await call('/v1/projects', project)
  const scope = { title: 'Pilot behavior', description: 'Implement the agreed pilot.', acceptanceCriteria: ['Approved behavior works'], sources: [{ id: 'meeting:1', source: 'meeting', revision: '1' }] }
  const feature = await call('/v1/features', { eventId: 'meeting-proposal', projectId: project.id, scope })
  await call('/v1/process', {})
  const approval = messages.find((message) => message.kind === 'approval')!
  const slackBase = await listen(createServer(async (request, response) => { let text = ''; for await (const chunk of request) text += String(chunk); expect(request.url).toBe('/views.open'); expect(request.headers.authorization).toBe('Bearer fixture-slack-token'); modalRequests.push(JSON.parse(text)); response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, view: { id: 'V-MODAL' } })) }))
  const runtime = createDeliveryInteractionRuntime({ COORDINATOR_INTERNAL_URL: coordinatorBase, COORDINATOR_INTERNAL_TOKEN: token, SLACK_TEAM_ID: 'T-PILOT', SLACK_BOT_TOKEN: 'fixture-slack-token', SLACK_BASE_URL: slackBase, SLACK_ALLOW_HTTP: 'true' }, async (input, init) => { coordinatorCalls.push(String(input)); return fetch(input, init) })!
  const directory = await mkdtemp(join(tmpdir(), 'nester-delivery-runtime-')), inboxPath = join(directory, 'inbox.json')
  const connector = createSlackConnectorService({ host: '127.0.0.1', port: 0, signingSecret: secret, appId: 'A-PILOT', teamId: 'T-PILOT', approvedChannelId: 'C-PILOT', maxBodyBytes: 100_000 }, { deliveries: new InMemoryDeliveryStore(), inbox: new FileSlackInbox(inboxPath), forward: async () => { throw new Error('unexpected generic forward') }, deliveryInteraction: runtime.handle, fastDeliveryInteraction: runtime.fast, logger: { info: () => undefined, error: (event) => { logs.push(event) } } })
  connectors.push(connector); const connectorBase = await connector.start()
  const post = async (payload: unknown, validSignature = true) => { const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), timestamp = String(Math.floor(Date.now() / 1000)); return fetch(`${connectorBase}/slack/interactivity`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': validSignature ? `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}` : 'v0=wrong' }, body }) }
  return { coordinator, call, feature, approval, scope, denied, receipts, answers, messages, logs, modalRequests, coordinatorCalls, inboxPath, post }
}

function action(message: CommunicationMessage, kind: 'approve' | 'reject' | 'clarify', overrides: { actorId?: string; channelId?: string; metadata?: Record<string, unknown> } = {}): Record<string, unknown> {
  const blocks = renderDeliveryBlocks(message), actions = blocks.find((block) => block.type === 'actions')!
  const button = (actions.elements as Array<Record<string, unknown>>).find((item) => item.action_id === `nesterai_delivery_${kind}`)!
  const value = JSON.stringify({ ...JSON.parse(button.value as string), ...overrides.metadata })
  return { type: 'block_actions', trigger_id: `trigger-${kind}-${message.id}`, api_app_id: 'A-PILOT', team: { id: 'T-PILOT' }, user: { id: overrides.actorId ?? 'UOWNER' }, channel: { id: overrides.channelId ?? 'C-PILOT' }, message: { ts: '1000.1' }, actions: [{ ...button, value }] }
}

describe('signed Slack delivery workflow over HTTP', () => {
  it('approves once through signed Slack intake, delivery runtime and the real coordinator HTTP service', async () => {
    const f = await fixture(), payload = action(f.approval, 'approve')
    expect((await f.post(payload, false)).status).toBe(401)
    expect((await f.post(payload)).status).toBe(200)
    expect((await f.post(payload)).status).toBe(200)
    await vi.waitFor(async () => expect((await f.call(`/v1/features/${f.feature.id}`)).approvals).toHaveLength(1))
    await f.call('/v1/process', {})
    expect(f.receipts.size).toBe(1)
    const jobs = JSON.parse(await readFile(f.inboxPath, 'utf8')) as Record<string, { state: string }>
    await vi.waitFor(async () => expect(Object.values(JSON.parse(await readFile(f.inboxPath, 'utf8')) as typeof jobs)[0].state).toBe('done'))
  })

  it('rejects proposed scope and never submits an execution assignment', async () => {
    const f = await fixture()
    expect((await f.post(action(f.approval, 'reject'))).status).toBe(200)
    await vi.waitFor(async () => expect((await f.call(`/v1/features/${f.feature.id}`)).state).toBe('cancelled'))
    await f.call('/v1/process', {})
    expect(f.receipts.size).toBe(0)
  })

  it('opens the clarification modal on the fast path and processes a view submission without trigger_id', async () => {
    const f = await fixture()
    await f.post(action(f.approval, 'approve'))
    await vi.waitFor(async () => expect((await f.call(`/v1/features/${f.feature.id}`)).assignmentIds).toHaveLength(1))
    await f.call('/v1/process', {})
    const current = await f.call(`/v1/features/${f.feature.id}`)
    await f.call(`/v1/features/${f.feature.id}/clarifications`, { eventId: 'worker-question', assignmentId: current.assignmentIds[0], question: 'Which approved behavior should apply?' })
    await f.call('/v1/process', {})
    const clarification = f.messages.find((message) => message.kind === 'clarification')!
    const before = f.coordinatorCalls.length
    expect((await f.post(action(clarification, 'clarify'))).status).toBe(200)
    expect(f.modalRequests).toHaveLength(1)
    expect(f.coordinatorCalls).toHaveLength(before)
    const view = f.modalRequests[0].view as Record<string, unknown>
    const payload = { type: 'view_submission', api_app_id: 'A-PILOT', team: { id: 'T-PILOT' }, user: { id: 'UOWNER' }, view: { ...view, id: 'V-MODAL', state: { values: { nesterai_delivery_answer: { answer: { value: 'Use the approved behavior in the scope.' } } } } } }
    expect((await f.post(payload)).status).toBe(200)
    await vi.waitFor(async () => expect((await f.call(`/v1/features/${f.feature.id}`)).clarifications[0].answer).toBe('Use the approved behavior in the scope.'))
    await f.call('/v1/process', {})
    expect(f.answers).toEqual(['Use the approved behavior in the scope.'])
    expect((await f.post(payload)).status).toBe(200)
    await f.call('/v1/process', {})
    expect(f.answers).toHaveLength(1)
  })

  it('denies unauthorized actors, changed scope, mismatched channels and expired interactions', async () => {
    const f = await fixture()
    expect((await f.post(action(f.approval, 'approve', { channelId: 'C-OTHER' }))).status).toBe(400)
    expect((await f.post(action(f.approval, 'approve', { metadata: { expiresAt: new Date(Date.now() - 1000).toISOString() } }))).status).toBe(400)
    expect((await f.post(action(f.approval, 'approve', { actorId: 'UNOTOWNER' }))).status).toBe(200)
    await vi.waitFor(() => expect(f.logs).toContain('slack_inbox_retry'))
    expect((await f.call(`/v1/features/${f.feature.id}`)).approvals).toHaveLength(0)
    await f.call(`/v1/features/${f.feature.id}/scope`, { actorId: 'UOWNER', eventId: 'changed-requirement', scope: { ...f.scope, acceptanceCriteria: ['Revised behavior works'] } })
    const stale = action(f.approval, 'approve'); stale.trigger_id = 'trigger-stale-scope'
    expect((await f.post(stale)).status).toBe(200)
    await vi.waitFor(() => expect(f.logs.filter((item) => item === 'slack_inbox_retry').length).toBeGreaterThanOrEqual(2))
    expect((await f.call(`/v1/features/${f.feature.id}`)).approvals).toHaveLength(0)
    expect(f.receipts.size).toBe(0)
  })

  it('rechecks current board membership even for a configured project approver', async () => {
    const f = await fixture()
    f.denied.add('UOWNER')
    expect((await f.post(action(f.approval, 'approve'))).status).toBe(200)
    await vi.waitFor(() => expect(f.logs).toContain('slack_inbox_retry'))
    expect((await f.call(`/v1/features/${f.feature.id}`)).approvals).toHaveLength(0)
    expect(f.receipts.size).toBe(0)
  })
})
