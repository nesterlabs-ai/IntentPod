import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  scopeHash, type Assignment, type BoardAdapter, type BoardTask, type CommunicationAdapter, type CommunicationMessage,
  type ExecutionAdapter, type ExecutionReceipt, type ExecutionResult, type ExecutionStatus, type FeatureScope, type ProjectBinding
} from '@nester/delivery'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { DeliveryCoordinator } from '../src/engine.js'
import { createCoordinatorService } from '../src/service.js'
import type { ProjectContext } from '../src/context.js'

const project: ProjectBinding = {
  id: 'pilot', name: 'Pilot', board: { provider: 'huly', workspaceId: 'company', projectId: 'PROJECT' },
  repository: { url: 'https://example.test/repo.git', baseBranch: 'main', baseRevision: 'a'.repeat(40), workspacePath: '/repos/pilot' },
  execution: { profile: 'sarah', maxRuntimeSeconds: 120, maxRetries: 2 }, communication: { provider: 'slack', channelId: 'C-PILOT' },
  approverIds: ['owner'], reviewerIds: ['reviewer', 'sarah'], releaseApproverIds: ['owner'], policyRevision: '1'
}
const scope: FeatureScope = { title: 'Export invoices', description: 'Proposed invoice export with stable totals.', acceptanceCriteria: ['Export includes the invoice total'], sources: [{ id: 'meeting:1:10', source: 'meeting', revision: '1', quote: 'We need invoice export.' }] }
class Board implements BoardAdapter {
  readonly tasks = new Map<string, BoardTask>(); readonly correlations = new Map<string, string>(); readonly comments: string[] = []
  denied = new Set<string>(); creates = 0
  async checkAccess(input: { actorId: string }): Promise<boolean> { return !this.denied.has(input.actorId) }
  async getTask(input: { taskId: string }): Promise<BoardTask | null> { return structuredClone(this.tasks.get(input.taskId) ?? null) }
  async createTask(input: Parameters<BoardAdapter['createTask']>[0]): Promise<BoardTask> {
    const existing = this.correlations.get(input.correlationId)
    if (existing) return this.tasks.get(existing)!
    this.creates++
    const task: BoardTask = { id: `task-${this.creates}`, projectId: input.project.id, title: input.scope.title, description: input.scope.description, revision: '1', state: 'awaiting_approval' }
    this.tasks.set(task.id, task); this.correlations.set(input.correlationId, task.id); return task
  }
  async addComment(input: Parameters<BoardAdapter['addComment']>[0]): Promise<void> { if (!this.comments.includes(input.correlationId)) this.comments.push(input.correlationId) }
  async updateTask(input: Parameters<BoardAdapter['updateTask']>[0]): Promise<BoardTask> {
    const task = this.tasks.get(input.taskId)!
    if (input.expectedRevision && task.revision !== input.expectedRevision) throw new Error('board changed')
    task.state = input.state; task.revision = String(Number(task.revision) + 1); return structuredClone(task)
  }
}
class Execution implements ExecutionAdapter {
  resolveBase?: (project: ProjectBinding) => Promise<string>
  readonly assignments = new Map<string, ExecutionReceipt>(); readonly statuses = new Map<string, ExecutionStatus>(); readonly answers: string[] = []; readonly controls: string[] = []; readonly reviewIds: string[] = []
  submitted = 0; loseNextResponse = false; unknownControl = false
  async find(id: string): Promise<ExecutionReceipt | null> { return this.assignments.get(id) ?? null }
  async submit(assignment: Assignment): Promise<ExecutionReceipt> {
    this.submitted++
    const receipt = { assignmentId: assignment.id, externalTaskId: `remote-${this.submitted}`, state: 'queued' }
    this.assignments.set(assignment.id, receipt); this.statuses.set(assignment.id, { ...receipt, state: 'running' })
    if (this.loseNextResponse) { this.loseNextResponse = false; throw new Error('connection lost after remote task commit') }
    return receipt
  }
  async status(input: { assignmentId: string }): Promise<ExecutionStatus> { return this.statuses.get(input.assignmentId)! }
  async answer(input: Parameters<ExecutionAdapter['answer']>[0]): Promise<void> { if (!this.answers.includes(input.clarificationId)) this.answers.push(input.clarificationId) }
  async requestChanges(input: { reviewId: string }): Promise<void> { if (!this.reviewIds.includes(input.reviewId)) this.reviewIds.push(input.reviewId) }
  async control(input: Parameters<ExecutionAdapter['control']>[0]): ReturnType<ExecutionAdapter['control']> {
    this.controls.push(input.action)
    if (this.unknownControl) return { state: 'unknown' }
    const state = input.action === 'pause' ? 'paused' : input.action === 'cancel' ? 'cancelled' : 'running'
    const status = this.statuses.get(input.assignmentId); if (status) status.state = state
    return { state }
  }
}
class Communication implements CommunicationAdapter {
  messages = new Map<string, CommunicationMessage>()
  async send(message: CommunicationMessage) { this.messages.set(message.id, message); return { id: message.id, channelId: message.channelId, externalMessageId: message.id } }
}
async function fixture() {
  const store = new InMemoryWorkflowStore(); const board = new Board(); const execution = new Execution(); const communication = new Communication()
  const coordinator = new DeliveryCoordinator({ store, board, execution, communication, retryDelayMs: 0 })
  await coordinator.registerProject(project)
  return { store, board, execution, communication, coordinator }
}
async function approved() {
  const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'meeting-proposal', projectId: project.id, scope })
  await f.coordinator.process()
  const assignment = await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash })
  await f.coordinator.process()
  return { ...f, feature, assignment }
}
function resultFor(assignment: Assignment): ExecutionResult { return { assignmentId: assignment.id, codeRevision: 'b'.repeat(40), environment: 'test', checks: [{ name: 'invoice behavior', passed: true, evidence: 'invoice-export.spec: total matches invoice amount' }], artifactUrls: ['https://example.test/pr/1'], limitations: [], implementerId: 'sarah' } }

describe('delivery lifecycle', () => {
  it('keeps an answered task blocked until Hermes reports running and surfaces later runtime expiry', async () => {
    const f = await approved()
    const status = f.execution.statuses.get(f.assignment.id)!
    status.state = 'blocked'
    const work = await f.coordinator.clarification(f.feature.id, {eventId:'late-question', assignmentId:f.assignment.id, question:'Which fixture should we use?'})
    await f.coordinator.answerClarification(work.id, work.clarifications[0].id, {actorId:'owner', scopeHash:work.currentScopeHash, answer:'Use the fictional fixture.'})
    await f.coordinator.process()
    const waiting = await f.coordinator.getFeature(work.id)
    expect(waiting.clarifications[0].deliveredAt).toBeTruthy()
    expect(waiting.state).toBe('blocked')
    status.state = 'running'
    await f.coordinator.reconcile()
    expect((await f.coordinator.getFeature(work.id)).state).toBe('running')
    status.state = 'blocked'
    status.error = 'execution_runtime_expired; termination remains unconfirmed'
    await f.coordinator.reconcile()
    expect(await f.coordinator.getFeature(work.id)).toMatchObject({state:'blocked',lastError:expect.stringContaining('Waiting for Hermes')})
    status.state = 'cancelled'
    status.error = 'execution_runtime_expired'
    await f.coordinator.process()
    expect(await f.coordinator.getFeature(work.id)).toMatchObject({state:'blocked',lastError:expect.stringContaining('confirmed that this run stopped'),results:[]})
    expect(f.execution.submitted).toBe(1)
  })
  it('carries one approved scope through clarification, independent acceptance and release', async () => {
    const f = await approved()
    const blocked = await f.coordinator.clarification(f.feature.id, { eventId: 'question-1', assignmentId: f.assignment.id, question: 'Should totals include tax?' })
    expect(blocked.state).toBe('blocked')
    await f.coordinator.answerClarification(f.feature.id, blocked.clarifications[0].id, { actorId: 'owner', scopeHash: f.feature.currentScopeHash, answer: 'Use the invoice total including its existing tax.' })
    await f.coordinator.process()
    expect(f.execution.answers).toHaveLength(1)
    const result = resultFor(f.assignment)
    expect((await f.coordinator.recordResult(f.feature.id, { eventId: 'result-1', result })).state).toBe('in_review')
    await f.coordinator.accept(f.feature.id, { actorId: 'reviewer', scopeHash: f.feature.currentScopeHash, evidence: { codeRevision: result.codeRevision, environment: 'test', criteria: [{ criterion: scope.acceptanceCriteria[0], passed: true, evidence: 'Independent browser export shows exact invoice total.' }], summary: 'Observed the approved behavior at the delivered commit.' } })
    const released = await f.coordinator.release(f.feature.id, { actorId: 'owner', scopeHash: f.feature.currentScopeHash, evidence: { codeRevision: result.codeRevision, environment: 'staging', deploymentUrl: 'https://example.test/releases/1', rollbackReference: 'release-0', operatingChecks: [{ name: 'export canary', passed: true, evidence: 'Downloaded and compared the deployed export.' }] } })
    await f.coordinator.process()
    expect(released.state).toBe('released'); expect(f.board.tasks.get('task-1')?.state).toBe('released')
    expect(f.execution.submitted).toBe(1)
    expect([...f.communication.messages.values()].some((message) => message.kind === 'release')).toBe(true)
    const outcomes = await f.coordinator.listOutcomes()
    expect(outcomes.map((item) => item.kind).sort()).toEqual(['accepted', 'clarification_resolved', 'released'])
    const releasedOutcome = outcomes.find((item) => item.kind === 'released')!
    expect(releasedOutcome.sources.some((item) => item.revision === result.codeRevision)).toBe(true)
    await f.coordinator.acknowledgeOutcome(releasedOutcome.id, 'knowledge-consumer')
    expect(await f.coordinator.listOutcomes()).toHaveLength(2)
    expect(await f.coordinator.listOutcomes({ includeAcknowledged: true })).toHaveLength(3)
  })
  it('deduplicates concurrent event intake and approval into one assignment', async () => {
    const f = await fixture()
    const proposals = await Promise.all(Array.from({ length: 8 }, () => f.coordinator.propose({ eventId: 'same-event', projectId: project.id, scope })))
    expect(new Set(proposals.map((item) => item.id)).size).toBe(1)
    await f.coordinator.process()
    const assignments = await Promise.all(Array.from({ length: 8 }, () => f.coordinator.approve(proposals[0].id, { actorId: 'owner', scopeHash: proposals[0].currentScopeHash })))
    expect(new Set(assignments.map((item) => item.id)).size).toBe(1)
    await f.coordinator.process()
    expect(f.board.creates).toBe(1); expect(f.execution.submitted).toBe(1)
    await expect(f.coordinator.propose({ eventId: 'same-event', projectId: project.id, scope: { ...scope, title: 'Different content' } })).rejects.toMatchObject({ code: 'idempotency_conflict' })
  })
  it('recovers a committed remote assignment after the response is lost', async () => {
    const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'proposal', projectId: project.id, scope }); await f.coordinator.process()
    await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash })
    f.execution.loseNextResponse = true
    expect((await f.coordinator.process(1)).failed).toBe(1)
    const restarted = new DeliveryCoordinator({ store: f.store, board: f.board, execution: f.execution, communication: f.communication, retryDelayMs: 0 })
    await restarted.process()
    expect(f.execution.submitted).toBe(1)
    expect((await restarted.getFeature(feature.id)).state).toBe('running')
    expect(Object.values((await f.store.read()).assignments)[0].externalTaskId).toBe('remote-1')
  })
  it('rechecks current membership at dispatch and blocks revoked approval authority', async () => {
    const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'proposal', projectId: project.id, scope }); await f.coordinator.process()
    await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash }); f.board.denied.add('owner')
    await f.coordinator.process(1)
    expect(f.execution.submitted).toBe(0)
    expect((await f.store.jobs()).find((job) => job.kind === 'execution.submit')?.lastError).toContain('not_a_member')
  })
  it('invalidates only changed work and rejects obsolete approvals and results', async () => {
    const f = await approved(); const other = await f.coordinator.propose({ eventId: 'other', projectId: project.id, scope: { ...scope, title: 'Other feature' } }); await f.coordinator.process()
    const changed = await f.coordinator.changeScope(f.feature.id, { actorId: 'owner', eventId: 'changed-rule', scope: { ...scope, acceptanceCriteria: ['Export includes invoice total and currency'] } })
    expect(changed.state).toBe('awaiting_approval'); expect(changed.approvals[0].invalidatedAt).toBeTruthy()
    await expect(f.coordinator.approve(changed.id, { actorId: 'owner', scopeHash: f.feature.currentScopeHash })).rejects.toMatchObject({ code: 'stale_scope' })
    await expect(f.coordinator.recordResult(changed.id, { eventId: 'obsolete-result', result: resultFor(f.assignment) })).rejects.toMatchObject({ code: 'assignment_not_current' })
    await f.coordinator.process()
    expect(f.execution.controls).toContain('cancel'); expect((await f.coordinator.getFeature(other.id)).currentScopeHash).toBe(scopeHash({ ...scope, title: 'Other feature', repositoryRevision: project.repository.baseRevision }))
    expect((await f.coordinator.getFeature(other.id)).approvals).toHaveLength(0)
  })
  it('requires complete independent evidence before acceptance or release', async () => {
    const f = await approved(); const result = resultFor(f.assignment)
    await f.coordinator.recordResult(f.feature.id, { eventId: 'result', result })
    const evidence = { codeRevision: result.codeRevision, environment: 'test', criteria: [{ criterion: scope.acceptanceCriteria[0], passed: true, evidence: 'independent observed behavior' }], summary: 'verified' }
    await expect(f.coordinator.accept(f.feature.id, { actorId: 'sarah', scopeHash: f.feature.currentScopeHash, evidence })).rejects.toMatchObject({ code: 'independent_review_required' })
    await expect(f.coordinator.accept(f.feature.id, { actorId: 'reviewer', scopeHash: f.feature.currentScopeHash, evidence: { ...evidence, criteria: [] } })).rejects.toMatchObject({ code: 'missing_evidence' })
    await expect(f.coordinator.release(f.feature.id, { actorId: 'owner', scopeHash: f.feature.currentScopeHash, evidence: { codeRevision: result.codeRevision, environment: 'staging', deploymentUrl: 'https://example.test', rollbackReference: 'prior', operatingChecks: [{ name: 'health', passed: true, evidence: 'ok' }] } })).rejects.toMatchObject({ code: 'acceptance_required' })
  })
  it('keeps cancellation pending when the worker has not confirmed it stopped', async () => {
    const f = await approved(); f.execution.unknownControl = true
    const cancelling = await f.coordinator.control(f.feature.id, { actorId: 'owner', action: 'cancel' }); expect(cancelling.state).toBe('cancel_requested')
    await f.coordinator.process(4)
    expect((await f.coordinator.getFeature(f.feature.id)).state).toBe('cancel_requested')
    f.execution.unknownControl = false; await f.coordinator.process()
    expect((await f.coordinator.getFeature(f.feature.id)).state).toBe('cancelled')
  })
  it('enqueues meeting planning before returning accepted and replays its derived proposals safely', async () => {
    const f = await fixture(); let calls = 0
    const coordinator = new DeliveryCoordinator({ ...f, planner: { async plan() { calls++; return [scope] } }, retryDelayMs: 0 })
    const input = { eventId: 'meeting-captured', projectId: project.id, transcript: 'We need an invoice export.', sources: scope.sources }
    expect(await coordinator.receiveMeeting(input)).toMatchObject({ status: 'queued' }); expect(calls).toBe(0)
    await coordinator.process()
    expect(calls).toBe(1); expect(await coordinator.listFeatures()).toHaveLength(1)
    await coordinator.receiveMeeting(input); await coordinator.process()
    expect(calls).toBe(1); expect(f.board.creates).toBe(1)
  })
  it('detects a human board edit, stops obsolete work and requires reconciliation and reapproval', async () => {
    const f = await approved(); const task = f.board.tasks.get('task-1')!
    task.title = 'Changed by the team'; task.revision = '99'
    await f.coordinator.process()
    const conflicted = await f.coordinator.getFeature(f.feature.id)
    expect(conflicted.state).toBe('blocked'); expect(conflicted.boardConflictFingerprint).toBeTruthy(); expect(conflicted.approvals[0].invalidatedAt).toBeTruthy()
    await expect(f.coordinator.recordResult(f.feature.id, { eventId: 'obsolete', result: resultFor(f.assignment) })).rejects.toMatchObject({ code: 'assignment_not_current' })
    await f.coordinator.process()
    expect(f.execution.controls).toContain('cancel')
    const reconciled = await f.coordinator.reconcileBoard(f.feature.id, { actorId: 'owner', scopeHash: conflicted.currentScopeHash })
    expect(reconciled.state).toBe('awaiting_approval')
    const replacement = await f.coordinator.approve(f.feature.id, { actorId: 'owner', scopeHash: conflicted.currentScopeHash })
    expect(replacement.id).not.toBe(f.assignment.id); expect(replacement.generation).toBe(2)
  })
  it('records rejected scope without creating a worker assignment', async () => {
    const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'reject-me', projectId: project.id, scope }); await f.coordinator.process()
    const rejected = await f.coordinator.reject(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash, reason: 'Not in this sprint' }); await f.coordinator.process()
    expect(rejected.state).toBe('cancelled'); expect(rejected.rejection?.reason).toBe('Not in this sprint'); expect(f.execution.submitted).toBe(0)
  })
  it('routes bounded independent review changes and refuses acceptance of the rejected revision', async () => {
    const f = await approved(); const result = resultFor(f.assignment); await f.coordinator.recordResult(f.feature.id, { eventId: 'first-result', result }); await f.coordinator.process()
    await f.coordinator.requestChanges(f.feature.id, { eventId: 'review-1', actorId: 'reviewer', scopeHash: f.feature.currentScopeHash, codeRevision: result.codeRevision, feedback: 'The empty-invoice edge case has the wrong total.' })
    await f.coordinator.process()
    expect(f.execution.reviewIds).toHaveLength(1); expect((await f.coordinator.getFeature(f.feature.id)).state).toBe('running')
    await f.coordinator.recordResult(f.feature.id, { eventId: 'same-result-again', result })
    await expect(f.coordinator.accept(f.feature.id, { actorId: 'reviewer', scopeHash: f.feature.currentScopeHash, evidence: { codeRevision: result.codeRevision, environment: 'test', criteria: [{ criterion: scope.acceptanceCriteria[0], passed: true, evidence: 'same output' }], summary: 'review' } })).rejects.toMatchObject({ code: 'review_changes_pending' })
  })
  it('waits for dependencies without consuming the worker failure budget', async () => {
    const f = await fixture(); const dependency = await f.coordinator.propose({ eventId: 'dependency', projectId: project.id, scope })
    const feature = await f.coordinator.propose({ eventId: 'dependent', projectId: project.id, scope: { ...scope, dependencies: [dependency.id] } }); await f.coordinator.process()
    await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash }); await f.coordinator.process(20)
    const job = (await f.store.jobs()).find((item) => item.kind === 'execution.submit')!
    expect(job.status).toBe('pending'); expect(job.attempts).toBe(0); expect(f.execution.submitted).toBe(0)
  })
  it('does not confirm cancellation while remote task creation is still in flight', async () => {
    const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'race', projectId: project.id, scope }); await f.coordinator.process()
    await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash })
    let entered!: () => void; let release!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve }); const gate = new Promise<void>((resolve) => { release = resolve })
    const submit = f.execution.submit.bind(f.execution)
    f.execution.submit = async (assignment) => { entered(); await gate; return submit(assignment) }
    const dispatch = f.coordinator.process(1); await started
    await f.coordinator.control(feature.id, { actorId: 'owner', action: 'cancel' }); await f.coordinator.process(20)
    expect((await f.coordinator.getFeature(feature.id)).state).toBe('cancel_requested')
    release(); await dispatch; await f.coordinator.process()
    expect((await f.coordinator.getFeature(feature.id)).state).toBe('cancelled'); expect(f.execution.controls).toContain('cancel')
  })
  it('can resume work paused before its first worker was dispatched', async () => {
    const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'pause-before-submit', projectId: project.id, scope }); await f.coordinator.process()
    await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash })
    await f.coordinator.control(feature.id, { actorId: 'owner', action: 'pause' }); await f.coordinator.process()
    expect((await f.coordinator.getFeature(feature.id)).state).toBe('paused'); expect(f.execution.submitted).toBe(0)
    await f.coordinator.control(feature.id, { actorId: 'owner', action: 'resume' }); await f.coordinator.process()
    expect((await f.coordinator.getFeature(feature.id)).state).toBe('running'); expect(f.execution.submitted).toBe(1)
  })
  it('pins the resolved repository base in the approved scope even when its branch advances', async () => {
    const f = await fixture(); let branchRevision = 'c'.repeat(40)
    f.execution.resolveBase = async () => branchRevision
    const first = await f.coordinator.propose({ eventId: 'base-first', projectId: project.id, scope }); await f.coordinator.process()
    expect(first.scopes[0].scope.repositoryRevision).toBe(branchRevision)
    branchRevision = 'd'.repeat(40)
    const assignment = await f.coordinator.approve(first.id, { actorId: 'owner', scopeHash: first.currentScopeHash })
    expect(assignment.repository.baseRevision).toBe('c'.repeat(40))
    const next = await f.coordinator.propose({ eventId: 'base-second', projectId: project.id, scope })
    expect(next.scopes[0].scope.repositoryRevision).toBe(branchRevision); expect(next.currentScopeHash).not.toBe(first.currentScopeHash)
    const changed = await f.coordinator.changeScope(first.id, { eventId: 'rebase', actorId: 'owner', scope })
    expect(changed.currentScopeHash).toBe(next.currentScopeHash); expect(changed.approvals[0].invalidatedAt).toBeTruthy()
  })
  it('checks the canonical board scope again before starting a worker', async () => {
    const f = await fixture(); const feature = await f.coordinator.propose({ eventId: 'edit-before-dispatch', projectId: project.id, scope }); await f.coordinator.process()
    await f.coordinator.approve(feature.id, { actorId: 'owner', scopeHash: feature.currentScopeHash })
    f.board.tasks.get('task-1')!.description = 'Human changed the requirement before dispatch'
    await f.coordinator.process()
    expect(f.execution.submitted).toBe(0); expect((await f.coordinator.getFeature(feature.id)).state).toBe('blocked')
    expect(Object.values((await f.store.read()).assignments)[0].invalidatedAt).toBeTruthy()
  })
  it('preserves idempotency for event IDs that match JavaScript prototype property names', async () => {
    const f = await fixture(); const first = await f.coordinator.propose({ eventId: '__proto__', projectId: project.id, scope }); await f.coordinator.process()
    await f.coordinator.approve(first.id, { actorId: 'owner', scopeHash: first.currentScopeHash })
    const replay = await f.coordinator.propose({ eventId: '__proto__', projectId: project.id, scope })
    expect(replay.id).toBe(first.id)
    expect((await f.coordinator.getFeature(first.id)).assignmentIds).toHaveLength(1)
    expect(Object.hasOwn((await f.store.read()).inbox, '__proto__')).toBe(true)
    await expect(f.coordinator.acknowledgeOutcome('__proto__', 'consumer')).rejects.toMatchObject({ code: 'outcome_not_found' })
  })
  it('plans with authorized project knowledge, outstanding scopes and accepted operating observations', async () => {
    const f = await approved(); const result = resultFor(f.assignment)
    await f.coordinator.recordResult(f.feature.id, { eventId: 'context-result', result })
    await f.coordinator.accept(f.feature.id, { actorId: 'reviewer', scopeHash: f.feature.currentScopeHash, evidence: { codeRevision: result.codeRevision, environment: 'independent-browser', criteria: [{ criterion: scope.acceptanceCriteria[0], passed: true, evidence: 'Independent invoice export matched total.' }], summary: 'Accepted' } })
    await f.coordinator.propose({ eventId: 'outstanding-scope', projectId: project.id, scope: { ...scope, title: 'Pending related work' } })
    let captured: ProjectContext | undefined
    const coordinator = new DeliveryCoordinator({ ...f, retryDelayMs: 0, contextProvider: { async getContext() { return { entries: [{ id: 'knowledge:1', projectId: project.id, source: 'business-rule', revision: 'rule-rev-2', text: 'Invoice totals include tax.', kind: 'knowledge', status: 'current' }], omittedCount: 0, externalStatus: 'available' } } }, planner: { async plan(input) { captured = input.context; return [] } } })
    await coordinator.receiveMeeting({ eventId: 'new-contextual-meeting', projectId: project.id, transcript: 'What related work remains?', sources: scope.sources }); await coordinator.process()
    expect(new Set(captured?.entries.map((entry) => entry.kind))).toEqual(new Set(['scope', 'outcome', 'knowledge']))
    expect(captured?.entries.every((entry) => entry.projectId === project.id && !!entry.revision)).toBe(true)
    expect(captured?.entries.find((entry) => entry.kind === 'outcome')?.text).toContain(result.codeRevision)
  })
  it('announces a terminal planning failure without falsely creating approved work', async () => {
    const f = await fixture()
    const coordinator = new DeliveryCoordinator({ ...f, retryDelayMs: 0, planner: { async plan() { throw new Error('provider unavailable') } } })
    await coordinator.receiveMeeting({ eventId: 'unavailable-planning', projectId: project.id, transcript: 'Discuss the next feature.', sources: scope.sources }); await coordinator.process(30)
    expect(await coordinator.listFeatures()).toHaveLength(0)
    expect((await f.store.jobs()).find((job) => job.kind === 'meeting.plan')?.status).toBe('failed')
    expect([...f.communication.messages.values()].some((message) => message.kind === 'blocker' && message.text.includes('no execution was approved'))).toBe(true)
  })
})

describe('coordinator HTTP boundary', () => {
  const servers: Server[] = []
  afterEach(async () => { await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); servers.length = 0 })
  it('requires internal authentication and returns typed validation failures', async () => {
    const f = await fixture(); const token = 'test-coordinator-token-long-enough'
    const server = createCoordinatorService({ coordinator: f.coordinator, token }); servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    expect((await fetch(`${url}/v1/status`)).status).toBe(401)
    expect((await fetch(`${url}/health`)).status).toBe(200)
    const malformed = await fetch(`${url}/v1/features`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.id, eventId: 'x', scope: {} }) })
    expect(malformed.status).toBe(400); expect(await malformed.json()).toMatchObject({ code: 'invalid_input' })
    const accepted = await fetch(`${url}/v1/features`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.id, eventId: 'valid', scope }) })
    expect(accepted.status).toBe(202)
  })
})
