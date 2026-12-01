import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { emptyLifecycle, type BoardAdapter, type BoardTask, type ClaimDraft, type FeatureScope, type ProjectBinding, type SourceDocument } from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'
import { PriorWork, searchTerms } from '../src/prior-work.js'
import { createCoordinatorService } from '../src/service.js'

// Fictional two-project scenario: Project A solved duplicate invoice files; Project B is building a similar import.
const both = 'member:both@example.test', bOnly = 'member:b-only@example.test'
const binding = (id: string, name: string): ProjectBinding => ({ id, name, board: { provider: 'mcp', workspaceId: 'studio', projectId: id }, repository: { url: `https://example.test/${id}.git`, baseBranch: 'main', baseRevision: 'a'.repeat(40) }, execution: { profile: 'sarah', maxRuntimeSeconds: 120, maxRetries: 1 }, communication: { provider: 'member', channelId: `portal:${id}` }, approverIds: ['owner'], reviewerIds: ['reviewer'], releaseApproverIds: ['owner'], policyRevision: 'v1' })
const A = binding('invoices-a', 'Invoice import A'), B = binding('invoices-b', 'Invoice import B')
const reason = 'Invoice imports reject a file whose provider invoice ID was already imported, because the provider sometimes sends the same file twice.'
const document = (projectId: string, id: string, text: string, title = id): SourceDocument => ({ id, projectId, revision: '1', kind: 'document', title, text, owner: 'owner', audience: 'project', capturedAt: '2026-10-01T00:00:00Z', occurredAt: '2026-10-01T00:00:00Z' })
const claim = (source: SourceDocument, subject: string, extra: Partial<ClaimDraft> = {}): ClaimDraft => ({ subject, title: subject, span: { sourceId: source.id, revision: source.revision, start: 0, end: source.text.length, quote: source.text }, ...extra })
const dedupeScope: FeatureScope = { title: 'Reject duplicate invoice imports', description: 'The invoice import accepts the same provider file twice and creates duplicate invoices.', acceptanceCriteria: ['A file with an already imported provider invoice ID is rejected.'], sources: [{ id: 'provider-dedupe', source: 'document', revision: '1' }] }
const shutdown: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of shutdown.splice(0)) await close() })

async function scenario() {
  const store = new InMemoryWorkflowStore(), tasks = new Map<string, BoardTask>()
  const members = new Map([[A.id, new Set(['owner', 'reviewer', both])], [B.id, new Set(['owner', both, bOnly])]])
  // Simulates a membership change that lands after the first authorization of a request.
  const revokeAfterCheck = new Map<string, number>()
  const board: BoardAdapter = {
    checkAccess: async ({ project, actorId }) => {
      const key = `${project.id}:${actorId}`, remaining = revokeAfterCheck.get(key)
      const allowed = !!members.get(project.id)?.has(actorId)
      if (remaining !== undefined) { if (remaining <= 0) members.get(project.id)!.delete(actorId); else revokeAfterCheck.set(key, remaining - 1) }
      return allowed
    },
    getTask: async ({ taskId }) => tasks.get(taskId) ?? null,
    createTask: async ({ scope, project, correlationId }) => { const task = { id: correlationId, projectId: project.id, title: scope.title, description: scope.description, revision: '1' }; tasks.set(task.id, task); return task },
    addComment: async () => {},
    updateTask: async ({ taskId, state }) => { const task = { ...tasks.get(taskId)!, state }; tasks.set(taskId, task); return task }
  }
  const c = new DeliveryCoordinator({ store, board, retryDelayMs: 0,
    execution: { submit: async assignment => ({ assignmentId: assignment.id, externalTaskId: 'remote', state: 'queued' }), find: async () => null, status: async ({ assignmentId, externalTaskId }) => ({ assignmentId, externalTaskId, state: 'running' }), answer: async () => {}, control: async () => ({ state: 'cancelled' }) },
    communication: { send: async message => ({ id: message.id, channelId: message.channelId, externalMessageId: message.id }) } })
  await c.registerProject(A); await c.registerProject(B)
  const source = document(A.id, 'provider-dedupe', reason, 'Import provider resends')
  await c.lifecycle.ingest({ eventId: 'dedupe-decision', actorId: 'owner', source, claims: [claim(source, 'duplicate-invoice-files')] })
  const work = await c.propose({ eventId: 'dedupe-work', projectId: A.id, scope: dedupeScope }); await c.process()
  const assignment = await c.approve(work.id, { actorId: 'owner', scopeHash: work.currentScopeHash }); await c.process()
  const codeRevision = 'c'.repeat(40)
  await c.recordResult(work.id, { eventId: 'dedupe-result', result: { assignmentId: assignment.id, codeRevision, environment: 'test', checks: [{ name: 'duplicate import', passed: true, evidence: 'Second import of the fixture file was rejected.' }], artifactUrls: [], limitations: [], implementerId: 'sarah' } })
  await c.accept(work.id, { actorId: 'reviewer', scopeHash: work.currentScopeHash, evidence: { codeRevision, environment: 'test', criteria: [{ criterion: dedupeScope.acceptanceCriteria[0], passed: true, evidence: 'Imported the same fixture file twice; the second import was rejected.' }], summary: 'Verified at the delivered commit.' } })
  // A deliberately promoted company lesson that retains private provenance in Project A.
  await store.transaction(tx => {
    const life = tx.state.lifecycle ??= emptyLifecycle()
    life.companyPractices = { 'practice-dedupe': { id: 'practice-dedupe', title: 'Deduplicate imported invoices', guidance: 'When a provider can resend an invoice file, reject rows whose stable provider invoice identifier was already imported.', revision: '1', publishedBy: 'owner', publishedAt: '2026-10-05T00:00:00Z', state: 'active' } }
    life.practiceProvenance = { 'practice-dedupe': { projectId: A.id, improvementId: 'improvement-dedupe', sources: [{ id: 'provider-dedupe', source: 'document' }], redactionReason: 'Customer names removed.' } }
  })
  const prior = new PriorWork({ store, lifecycle: c.lifecycle, now: () => new Date().toISOString() })
  return { c, store, prior, work, assignment, codeRevision, members, revokeAfterCheck }
}
const question = 'Have we handled duplicate invoice files from the import provider before?'

describe('prior work across projects', () => {
  it('finds the accepted feature, its exact implementation and cited reason for a member of both projects', async () => {
    const f = await scenario()
    const found = await f.prior.find({ actorId: both, question, projectIds: [A.id, B.id] }, { development: true })
    expect(found.status).toBe('found')
    expect(found.searched).toEqual({ projects: 2, knowledgeBases: 0 })
    const match = found.matches[0]
    expect(match).toMatchObject({ kind: 'accepted_work', projectId: A.id, featureId: f.work.id, title: dedupeScope.title, acceptedBy: 'reviewer', implementation: { codeRevision: f.codeRevision, assignmentId: f.assignment.id, implementerId: 'sarah', baseRevision: 'a'.repeat(40) }, gaps: [] })
    expect(match.kind === 'accepted_work' && match.decisions[0]).toMatchObject({ rationale: true, citation: { kind: 'source', projectId: A.id, sourceId: 'provider-dedupe', title: 'Import provider resends', revision: '1', quote: reason } })
    // The linked decision is reported once, inside its feature, not again as a standalone match.
    expect(found.matches).toHaveLength(1)
    expect(found.guidance[0]).toMatchObject({ id: 'practice-dedupe', origin: { projectId: A.id, projectName: A.name, improvementId: 'improvement-dedupe' } })

    const history = await f.prior.history(f.work.id, both)
    expect(history.problem).toMatchObject({ statement: dedupeScope.description, citation: { kind: 'scope', scopeRevision: 1, scopeHash: f.work.currentScopeHash } })
    expect(history.rationale).toMatchObject({ status: 'cited' })
    expect(history.decisions.filter(item => history.rationale.claimIds.includes(item.claimId)).map(item => item.citation.quote)).toEqual([reason])
    expect(history.sources).toEqual([expect.objectContaining({ id: 'provider-dedupe', retained: true, sourceKey: expect.stringMatching(/^[a-f0-9]{64}$/) })])
    expect(history.approvals).toEqual([expect.objectContaining({ kind: 'execution', actorId: 'owner', scopeRevision: 1, current: true })])
    expect(history.delivery.acceptances).toEqual([expect.objectContaining({ actorId: 'reviewer', codeRevision: f.codeRevision, independent: true, current: true, assignmentId: f.assignment.id })])
    expect(history.gaps).toEqual([])
  })

  it('gives a member of Project B only the company lesson, without Project A details', async () => {
    const f = await scenario()
    const found = await f.prior.find({ actorId: bOnly, question, projectIds: [A.id, B.id] }, { development: true })
    expect(found.searched).toEqual({ projects: 1, knowledgeBases: 0 })
    expect(found.matches).toEqual([])
    expect(found.guidance).toEqual([expect.objectContaining({ id: 'practice-dedupe', title: 'Deduplicate imported invoices' })])
    expect(found.guidance[0]).not.toHaveProperty('origin')
    const serialized = JSON.stringify(found)
    for (const secret of [A.id, A.name, 'provider-dedupe', reason, f.work.id, f.codeRevision, 'improvement-dedupe']) expect(serialized).not.toContain(secret)
    await expect(f.prior.history(f.work.id, bOnly)).rejects.toMatchObject({ status: 403 })
  })

  it('drops evidence when access is revoked during the search and before a history is returned', async () => {
    const f = await scenario()
    f.revokeAfterCheck.set(`${A.id}:${both}`, 0)
    const found = await f.prior.find({ actorId: both, question, projectIds: [A.id, B.id] }, { development: true })
    expect(found.matches).toEqual([])
    expect(found.searched).toEqual({ projects: 1, knowledgeBases: 0 })
    expect(found.guidance).toHaveLength(1)
    expect(found.guidance[0]).not.toHaveProperty('origin')
    expect(JSON.stringify(found)).not.toContain(reason)

    f.members.get(A.id)!.add(both); f.revokeAfterCheck.set(`${A.id}:${both}`, 0)
    await expect(f.prior.history(f.work.id, both)).rejects.toMatchObject({ status: 403 })
    // A member with no readable internal project receives no company guidance either.
    f.members.get(B.id)!.delete(bOnly)
    expect(await f.prior.find({ actorId: bOnly, question, projectIds: [A.id, B.id] }, { development: true })).toMatchObject({ status: 'none', matches: [], guidance: [] })
  })

  it('states a missing reason, shows unresolved disagreements, requirement changes and evidence gaps', async () => {
    const f = await scenario()
    const rule = document(A.id, 'retention-window', 'Duplicate invoice detection keeps imported provider invoice IDs for 24 hours.')
    const conflict = document(A.id, 'ops-note', 'Duplicate invoice detection keeps imported provider invoice IDs for 7 days.')
    await f.c.lifecycle.ingest({ eventId: 'window-rule', actorId: 'owner', source: rule, claims: [claim(rule, 'duplicate-window', { facet: 'window', value: '24 hours' })] })
    await f.c.lifecycle.ingest({ eventId: 'window-ops', actorId: 'owner', source: conflict, claims: [claim(conflict, 'duplicate-window', { facet: 'window', value: '7 days' })] })
    const scope: FeatureScope = { title: 'Expire duplicate invoice markers', description: 'Remove stored provider invoice IDs after the agreed window.', acceptanceCriteria: ['Markers older than the window are removed.'], sources: [{ id: 'retention-window', source: 'document', revision: '1' }, { id: 'missing-email', source: 'email', revision: '3' }] }
    const work = await f.c.propose({ eventId: 'window-work', projectId: A.id, scope }); await f.c.process()
    const changed = await f.c.changeScope(work.id, { eventId: 'window-change', actorId: 'owner', scope: { ...scope, acceptanceCriteria: [...scope.acceptanceCriteria, 'Removal is logged.'] } })
    const history = await f.prior.history(work.id, both)
    expect(history.rationale).toEqual({ status: 'missing', claimIds: [], message: expect.stringContaining('no cited passage explains why') })
    expect(history.disagreements).toEqual([{ subject: 'duplicate-window', claims: expect.arrayContaining([expect.objectContaining({ status: 'contested', citation: expect.objectContaining({ sourceId: 'retention-window' }) }), expect.objectContaining({ status: 'contested', citation: expect.objectContaining({ sourceId: 'ops-note' }) })]) }])
    expect(history.changes).toEqual([expect.objectContaining({ changed: ['acceptanceCriteria'], citation: expect.objectContaining({ scopeRevision: 2, scopeHash: changed.currentScopeHash }) })])
    expect(history.gaps).toEqual(expect.arrayContaining(['The requirements cite “missing-email”, but that source is not stored, so it cannot be checked.', 'The current requirements have not been accepted.']))
    // A disputed statement carries the opposing statement and its source title, so both sides can be shown together.
    const window = history.decisions.find(item => item.citation.sourceId === 'retention-window')!
    expect(window.disagreesWith).toEqual([expect.objectContaining({ statement: conflict.text, citation: expect.objectContaining({ sourceId: 'ops-note', title: 'ops-note' }) })])
  })

  it('ranks work whose title matches the question above newer work that only mentions it', async () => {
    const f = await scenario()
    const scope: FeatureScope = { title: 'Expire stored duplicate markers', description: 'Stored provider invoice IDs grow without limit.', acceptanceCriteria: ['Old markers are removed.'], sources: [{ id: 'cleanup-request', source: 'document', revision: '1' }] }
    const later = await f.c.propose({ eventId: 'markers-work', projectId: A.id, scope }); await f.c.process()
    const run = await f.c.approve(later.id, { actorId: 'owner', scopeHash: later.currentScopeHash }); await f.c.process()
    await f.c.recordResult(later.id, { eventId: 'markers-result', result: { assignmentId: run.id, codeRevision: 'd'.repeat(40), environment: 'test', checks: [{ name: 'cleanup', passed: true, evidence: 'Old markers removed.' }], artifactUrls: [], limitations: [], implementerId: 'sarah' } })
    await f.c.accept(later.id, { actorId: 'reviewer', scopeHash: later.currentScopeHash, evidence: { codeRevision: 'd'.repeat(40), environment: 'test', criteria: [{ criterion: scope.acceptanceCriteria[0], passed: true, evidence: 'Observed cleanup.' }], summary: 'Verified.' } })
    const found = await f.prior.find({ actorId: both, question: 'how to handle duplicate invoice', projectIds: [A.id] }, { development: true })
    expect(found.matches.map(match => match.kind === 'accepted_work' ? match.title : match.kind)).toEqual(['Reject duplicate invoice imports', 'Expire stored duplicate markers'])
    expect(found.matches[0]).not.toHaveProperty('rank')
  })

  it('uses the configured model to match paraphrases, only over evidence the member can read', async () => {
    const f = await scenario(), seen: string[][] = []
    const compiler = { compile: async () => [], select: async (_question: string, memory: Array<{ claims: Array<{ id: string; statement: string }> }>) => {
      const ids = memory.flatMap(item => item.claims.map(claim => claim.id)); seen.push(memory.flatMap(item => item.claims.map(claim => claim.statement)))
      return ids.filter(id => id === `feature:${f.work.id}`)
    } }
    const prior = new PriorWork({ store: f.store, lifecycle: f.c.lifecycle, compiler, now: () => new Date().toISOString() })
    // Without a model, a question no result fully matches falls back to partial matches, labelled as such.
    const words = await f.prior.find({ actorId: both, question: 'How to handle duplicate billing', projectIds: [A.id, B.id] }, { development: true })
    expect(words).toMatchObject({ matchedBy: 'partial', matches: [{ featureId: f.work.id }] })
    expect((await f.prior.find({ actorId: both, question: 'quarterly payroll rounding', projectIds: [A.id, B.id] }, { development: true })).matches).toEqual([])
    const meaning = await prior.find({ actorId: both, question: 'How to handle duplicate billing', projectIds: [A.id, B.id] }, { development: true })
    expect(meaning).toMatchObject({ status: 'found', matchedBy: 'meaning', matches: [{ kind: 'accepted_work', featureId: f.work.id, decisions: [{ citation: { quote: reason } }] }] })
    // The model's order decides ranking, including work it reached through one of that work's decisions.
    const markers = await f.c.propose({ eventId: 'model-markers', projectId: A.id, scope: { title: 'Expire stored duplicate markers', description: 'Stored provider invoice IDs grow without limit.', acceptanceCriteria: ['Old markers are removed.'], sources: [{ id: 'cleanup-request', source: 'document', revision: '1' }] } }); await f.c.process()
    const run = await f.c.approve(markers.id, { actorId: 'owner', scopeHash: markers.currentScopeHash }); await f.c.process()
    await f.c.recordResult(markers.id, { eventId: 'model-markers-result', result: { assignmentId: run.id, codeRevision: 'e'.repeat(40), environment: 'test', checks: [{ name: 'cleanup', passed: true, evidence: 'Removed.' }], artifactUrls: [], limitations: [], implementerId: 'sarah' } })
    await f.c.accept(markers.id, { actorId: 'reviewer', scopeHash: markers.currentScopeHash, evidence: { codeRevision: 'e'.repeat(40), environment: 'test', criteria: [{ criterion: 'Old markers are removed.', passed: true, evidence: 'Observed.' }], summary: 'Verified.' } })
    const reasonId = Object.values((await f.store.read()).memory!.claims).find(claim => claim.span.sourceId === 'provider-dedupe')!.id
    const ordered = new PriorWork({ store: f.store, lifecycle: f.c.lifecycle, now: () => new Date().toISOString(), compiler: { compile: async () => [], select: async () => [reasonId, `feature:${markers.id}`] } })
    expect((await ordered.find({ actorId: both, question: 'How to handle duplicate billing', projectIds: [A.id] }, { development: true })).matches.map(match => match.kind === 'accepted_work' ? match.title : match.kind))
      .toEqual(['Reject duplicate invoice imports', 'Expire stored duplicate markers'])
    // A Project B member's model call never contains Project A evidence.
    await prior.find({ actorId: bOnly, question: 'How to handle duplicate billing', projectIds: [A.id, B.id] }, { development: true })
    expect(seen.at(-1)!.join(' ')).not.toMatch(/provider invoice ID|duplicate invoice imports/)
    // A failed or invalid model selection falls back to the word match.
    const failing = new PriorWork({ store: f.store, lifecycle: f.c.lifecycle, compiler: { ...compiler, select: async () => { throw new Error('model unavailable') } }, now: () => new Date().toISOString() })
    const fallback = await failing.find({ actorId: both, question, projectIds: [A.id, B.id] }, { development: true })
    expect(fallback.matchedBy).toBe('words')
    expect(fallback.matches[0]).toMatchObject({ featureId: f.work.id })
  })

  it('asks for a description instead of searching on meta words alone', async () => {
    const f = await scenario()
    expect(searchTerms('Have we handled this before, and can we reuse it?')).toEqual([])
    expect(await f.prior.find({ actorId: both, question: 'Have we handled this before, and can we reuse it?', projectIds: [A.id] }, { development: true })).toMatchObject({ status: 'needs_detail', matches: [] })
    await expect(f.prior.find({ actorId: both, question, projectIds: 'all' as any }, { development: true })).rejects.toMatchObject({ code: 'invalid_projects' })
  })

  it('serves search and history over authenticated HTTP only with knowledge enabled', async () => {
    const f = await scenario(), token = 'test-service-identity'.repeat(3)
    const serve = async (capabilities: string[]) => {
      const server = createCoordinatorService({ token, coordinator: f.c, capabilities })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      shutdown.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      return (path: string, body?: unknown, auth = true) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    }
    const request = await serve(['knowledge', 'development'])
    expect((await request('/v1/prior-work', { actorId: both, question, projectIds: [A.id, B.id] }, false)).status).toBe(401)
    const found = await (await request('/v1/prior-work', { actorId: both, question, projectIds: [A.id, B.id] })).json()
    expect(found.matches[0]).toMatchObject({ featureId: f.work.id, implementation: { codeRevision: f.codeRevision } })
    expect((await request(`/v1/features/${f.work.id}/history?actorId=${encodeURIComponent(both)}`)).status).toBe(200)
    expect((await request(`/v1/features/${f.work.id}/history?actorId=${encodeURIComponent(bOnly)}`)).status).toBe(403)
    const withoutKnowledge = await serve(['development'])
    expect((await withoutKnowledge('/v1/prior-work', { actorId: both, question, projectIds: [A.id] })).status).toBe(403)
    expect((await withoutKnowledge(`/v1/features/${f.work.id}/history?actorId=${encodeURIComponent(both)}`)).status).toBe(403)
  })
})
