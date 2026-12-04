import { describe, expect, it } from 'vitest'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import { type BoardAdapter, type BoardTask, type DecisionNote, type FeatureScope, type ProjectBinding } from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'
import { lessonRefusal, readLessonContent } from '../src/lessons.js'

// Fictional scenario: two projects each learn how to read tables from PDF documents.
const leadA = 'member:priya@example.test', leadB = 'member:tomas@example.test', memberA = 'member:ana@example.test', onlyB = 'member:bo@example.test', customer = 'member:buyer@client.example'
const binding = (id: string, name: string, lead: string, extra: Partial<ProjectBinding> = {}): ProjectBinding => ({
  id, name, board: { provider: 'mcp', workspaceId: 'studio', projectId: id }, repository: { url: `https://example.test/acme/${id}.git`, baseBranch: 'main', baseRevision: 'a'.repeat(40) },
  execution: { profile: 'sarah', maxRuntimeSeconds: 120, maxRetries: 1 }, communication: { provider: 'member', channelId: `portal:${id}` },
  approverIds: ['owner'], reviewerIds: ['reviewer'], releaseApproverIds: [lead], policyRevision: 'v1', ...extra
})
const A = binding('supplier-intake', 'Supplier Intake', leadA, { approvalMode: 'scope', teamPolicy: { approvalMode: 'scope', maxCostMicros: 100_000_000, assignmentReserveMicros: 1_000_000, autoClarify: false, standupHourUtc: 9, customerActorIds: [customer] } })
const B = binding('expense-scanner', 'Expense Scanner', leadB)
const scope = (title: string): FeatureScope => ({ title, description: 'Read line items from uploaded PDF documents into the ledger.', acceptanceCriteria: ['Line items from the fixture PDFs match the ledger totals.'], sources: [{ id: 'brief', source: 'document', revision: '1', quote: 'Read line items from PDFs.' }] })
const decisions: DecisionNote[] = [{ topic: 'Reading tables from PDF', tried: ['Tesseract OCR'], chosen: 'pdfplumber with cloud OCR for scanned pages', reason: 'Tesseract misread table rows' }]

const pdfLesson = {
  slug: 'pdf-table-extraction', title: 'Reading tables from PDF documents', domain: 'data',
  lesson: 'Use a text-layer parser for digital PDFs and reserve OCR for scanned pages.',
  outcome: 'Tesseract misread table rows; pdfplumber plus cloud OCR on scanned pages read them correctly.',
  options: [{ name: 'Tesseract OCR', outcome: 'rejected', reason: 'Misread table rows.' }, { name: 'pdfplumber with cloud OCR for scanned pages', outcome: 'chosen', reason: 'Correct rows at lower cost.' }],
  tradeoffs: ['Two extraction paths to maintain.']
}

async function scenario({ share = true } = {}) {
  const store = new InMemoryWorkflowStore(), tasks = new Map<string, BoardTask>()
  const members = new Map([[A.id, new Set(['owner', 'reviewer', leadA, memberA, customer])], [B.id, new Set(['owner', 'reviewer', leadB, onlyB])]])
  const board: BoardAdapter = {
    checkAccess: async ({ project, actorId }) => !!members.get(project.id)?.has(actorId),
    getTask: async ({ taskId }) => tasks.get(taskId) ?? null,
    createTask: async ({ scope, project, correlationId }) => { const task = { id: correlationId, projectId: project.id, title: scope.title, description: scope.description, revision: '1' }; tasks.set(task.id, task); return task },
    addComment: async () => {},
    updateTask: async ({ taskId, state }) => { const task = { ...tasks.get(taskId)!, state }; tasks.set(taskId, task); return task }
  }
  // The model's reply depends only on the record it is shown, like a real call.
  const replies: Array<(record: string) => unknown | undefined> = []
  const seen: string[] = []
  const compiler = {
    compile: async () => [], select: async () => [],
    completeJson: async (_system: string, input: any) => { seen.push(input.record); for (const reply of replies) { const value = reply(input.record); if (value !== undefined) return value } return { lessons: [] } }
  }
  const c = new DeliveryCoordinator({ store, board, retryDelayMs: 0, memoryCompiler: compiler as never,
    execution: { submit: async assignment => ({ assignmentId: assignment.id, externalTaskId: 'remote', state: 'queued' }), find: async () => null, status: async ({ assignmentId, externalTaskId }) => ({ assignmentId, externalTaskId, state: 'running' }), answer: async () => {}, control: async () => ({ state: 'cancelled' }) },
    communication: { send: async message => ({ id: message.id, channelId: message.channelId, externalMessageId: message.id }) } })
  await c.registerProject(A); await c.registerProject(B)
  if (share) for (const project of [A, B]) await c.lessons.setSharing(project.id, { actorId: 'owner', enabled: true })
  const deliver = async (project: ProjectBinding, title: string, revision: string, reported?: DecisionNote[]) => {
    const work = await c.propose({ eventId: `${project.id}:${title}`, projectId: project.id, scope: scope(title) }); await c.process()
    const assignment = await c.approve(work.id, { actorId: 'owner', scopeHash: work.currentScopeHash }); await c.process()
    await c.recordResult(work.id, { eventId: `${project.id}:${title}:result`, result: { assignmentId: assignment.id, codeRevision: revision, environment: 'test', checks: [{ name: 'fixture totals', passed: true, evidence: 'Totals matched.' }], artifactUrls: [], limitations: [], implementerId: 'sarah', usage: { costMicros: 1000, inputTokens: 10, outputTokens: 10, evidence: { id: `meter:${revision}`, source: 'model meter' } }, ...(reported ? { decisions: reported } : {}) } })
    await c.accept(work.id, { actorId: 'reviewer', scopeHash: work.currentScopeHash, evidence: { codeRevision: revision, environment: 'test', criteria: [{ criterion: scope(title).acceptanceCriteria[0], passed: true, evidence: 'Totals matched on the fixture invoices.' }], summary: 'Totals matched on the fixture invoices.' } })
    return { work, assignment }
  }
  return { c, store, replies, seen, deliver }
}

describe('company lessons from delivery changes', () => {
  it('drafts a lesson from reported decisions, publishes it only through a project lead, and shows it without its project', async () => {
    const f = await scenario()
    f.replies.push(record => record.includes('Tesseract') ? { lessons: [pdfLesson] } : undefined)
    await f.deliver(A, 'Import supplier invoices', 'c'.repeat(40), decisions)
    await f.c.process()

    // The model saw the project's record; the record holds the implementer's reported decisions.
    expect(f.seen[0]).toContain('tried Tesseract OCR; chose pdfplumber with cloud OCR for scanned pages, because Tesseract misread table rows')
    const view = await f.c.lessons.forProject(A.id, leadA)
    expect(view.canPublish).toBe(true)
    expect(view.drafts).toEqual([expect.objectContaining({ state: 'pending_review', content: expect.objectContaining({ slug: 'pdf-table-extraction', options: pdfLesson.options }) })])
    expect(view.drafts[0]!.episodes[0]).toMatchObject({ kind: 'delivery_decisions', taskTitle: 'Import supplier invoices' })
    expect((await f.c.lessons.forProject(A.id, memberA)).canPublish).toBe(false)

    // Nothing reaches the company until a lead acts, and only a lead may.
    await expect(f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })).resolves.toEqual({ lessons: [] })
    await expect(f.c.lessons.decide(view.drafts[0]!.id, { actorId: memberA, action: 'publish' })).rejects.toMatchObject({ status: 403 })
    await expect(f.c.lessons.decide(view.drafts[0]!.id, { actorId: leadB, action: 'publish' })).rejects.toMatchObject({ status: 403 })
    await f.c.lessons.decide(view.drafts[0]!.id, { actorId: leadA, action: 'publish' })

    const outside = await f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })
    expect(outside.lessons).toEqual([expect.objectContaining({ title: 'Reading tables from PDF documents', confidence: 'provisional', projectCount: 1, fromYourProjects: [] })])
    for (const hidden of [A.id, A.name, 'Import supplier invoices', 'Totals matched', 'episode', 'draft']) expect(JSON.stringify(outside)).not.toContain(hidden)
    expect((await f.c.lessons.list({ actorId: memberA, projectIds: [A.id] })).lessons[0]!.fromYourProjects).toEqual([{ projectId: A.id, projectName: A.name }])
    await expect(f.c.lessons.list({ actorId: customer, projectIds: [A.id] })).rejects.toMatchObject({ status: 403 })
    await expect(f.c.lessons.forProject(A.id, customer)).rejects.toMatchObject({ status: 403 })
  })

  it('refuses a draft that identifies the project, and lets a lead publish only corrected wording that passes the same checks', async () => {
    const f = await scenario()
    f.replies.push(record => record.includes('defect') ? { lessons: [{ ...pdfLesson, slug: 'check-totals', title: 'Supplier Intake totals', lesson: 'Check totals after extraction.', outcome: 'Rows split across pages were dropped, so multi-page totals were wrong.', options: [], tradeoffs: [] }] } : undefined)
    const { work } = await f.deliver(A, 'Import supplier invoices', 'c'.repeat(40))
    await f.c.lifecycle.defect({ id: 'defect-1', projectId: A.id, featureId: work.id, codeRevision: 'c'.repeat(40), severity: 'high', actorId: 'reviewer', occurredAt: '',
      evidence: { id: 'defect-report', source: 'bug report', quote: 'Totals were wrong on multi-page invoices because rows split across pages were dropped.' } })
    await f.c.process()

    const [draft] = (await f.c.lessons.forProject(A.id, leadA)).drafts
    expect(draft).toMatchObject({ state: 'refused', refusal: 'It names a project: "Supplier Intake".' })
    expect(draft!.episodes[0]).toMatchObject({ kind: 'escaped_defect' })
    await expect(f.c.lessons.decide(draft!.id, { actorId: leadA, action: 'publish' })).rejects.toMatchObject({ code: 'lesson_not_shareable' })
    // An edit that still identifies the project, names a teammate, or cites a ticket is refused like the draft was.
    for (const title of ['Supplier Intake totals', 'Totals check Priya added', 'Totals check from SUP-142'])
      await expect(f.c.lessons.decide(draft!.id, { actorId: leadA, action: 'publish', content: { ...draft!.content, title } })).rejects.toMatchObject({ code: 'lesson_not_shareable' })
    const published = await f.c.lessons.decide(draft!.id, { actorId: leadA, action: 'publish', content: { ...draft!.content, title: 'Check totals after PDF extraction' } })
    expect(published).toMatchObject({ state: 'published', editedBy: leadA, lessonId: 'check-totals' })
    expect((await f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })).lessons.map(item => item.title)).toEqual(['Check totals after PDF extraction'])
  })

  it('a second project confirms the lesson, and withdrawing support returns it to provisional', async () => {
    const f = await scenario()
    f.replies.push(record => record.includes('Tesseract') ? { lessons: [pdfLesson] } : undefined)
    await f.deliver(A, 'Import supplier invoices', 'c'.repeat(40), decisions)
    await f.deliver(B, 'Scan expense receipts', 'd'.repeat(40), decisions)
    await f.c.process()
    for (const [project, lead] of [[A, leadA], [B, leadB]] as const) {
      const [draft] = (await f.c.lessons.forProject(project.id, lead)).drafts
      await f.c.lessons.decide(draft!.id, { actorId: lead, action: 'publish' })
    }
    const both = await f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })
    expect(both.lessons).toEqual([expect.objectContaining({ id: 'pdf-table-extraction', confidence: 'proven', projectCount: 2, fromYourProjects: [{ projectId: B.id, projectName: B.name }] })])

    await expect(f.c.lessons.withdraw('pdf-table-extraction', { actorId: leadA, projectId: B.id })).rejects.toMatchObject({ status: 403 })
    expect(await f.c.lessons.withdraw('pdf-table-extraction', { actorId: leadB, projectId: B.id })).toMatchObject({ confidence: 'provisional', projectCount: 1, status: 'current' })
    expect((await f.c.lessons.forProject(B.id, leadB)).drafts[0]).toMatchObject({ state: 'withdrawn' })
    await f.c.lessons.withdraw('pdf-table-extraction', { actorId: leadA, projectId: A.id })
    expect((await f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })).lessons).toEqual([])
  })

  it('records each change once and waits, rather than guessing, when no model answers', async () => {
    const f = await scenario()
    f.replies.push(() => { throw new Error('model offline') })
    await f.deliver(A, 'Import supplier invoices', 'c'.repeat(40), decisions)
    for (let round = 0; round < 4; round++) await f.c.process()
    const episodes = Object.values((await f.store.read()).lifecycle!.changeEpisodes!)
    expect(episodes).toEqual([expect.objectContaining({ kind: 'delivery_decisions', drafting: { status: 'failed', attempts: 3, lastError: 'model_unavailable' } })])
    expect((await f.c.lessons.forProject(A.id, leadA)).drafts).toEqual([])
  })

  it('shares nothing until a scope approver allows it, and turning sharing off withdraws what the project contributed', async () => {
    const f = await scenario({ share: false })
    const second = { ...pdfLesson, slug: 'scanned-page-detection', title: 'Detecting scanned pages', lesson: 'Detect scanned pages before choosing an extractor.', outcome: 'Only scanned pages needed OCR.', options: [], tradeoffs: [] }
    f.replies.push(record => record.includes('Tesseract') ? { lessons: [pdfLesson, second] } : undefined)
    await f.deliver(A, 'Import supplier invoices', 'c'.repeat(40), decisions)
    await f.c.process()

    // Off by default: the change is recorded inside the project, but the model never drafts from it.
    expect(f.seen).toEqual([])
    expect(await f.c.lessons.forProject(A.id, 'owner')).toMatchObject({ sharing: { enabled: false }, canSetSharing: true, drafts: [] })
    expect(Object.values((await f.store.read()).lifecycle!.changeEpisodes!)).toEqual([expect.objectContaining({ drafting: { status: 'pending', attempts: 0 } })])

    // Only a scope approver decides; a release lead, a member and a customer cannot.
    for (const actorId of [leadA, memberA, customer]) await expect(f.c.lessons.setSharing(A.id, { actorId, enabled: true })).rejects.toMatchObject({ status: 403 })
    await expect(f.c.lessons.setSharing(A.id, { actorId: 'owner', enabled: 'yes' as never })).rejects.toMatchObject({ code: 'invalid_sharing' })
    expect(await f.c.lessons.setSharing(A.id, { actorId: 'owner', enabled: true })).toMatchObject({ sharing: { enabled: true, setBy: 'owner' }, withdrawn: 0 })

    // Turned on, the waiting change is drafted, and a lead publishes one lesson.
    await f.c.process()
    const view = await f.c.lessons.forProject(A.id, leadA)
    expect(view).toMatchObject({ sharing: { enabled: true }, canSetSharing: false, canPublish: true })
    const [first, other] = [pdfLesson.slug, second.slug].map(slug => view.drafts.find(draft => draft.content.slug === slug)!)
    await f.c.lessons.decide(first!.id, { actorId: leadA, action: 'publish' })
    expect((await f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })).lessons.map(item => item.id)).toEqual([pdfLesson.slug])

    // Turned off: the published lesson is withdrawn, and the other draft can no longer be published, only rejected.
    expect(await f.c.lessons.setSharing(A.id, { actorId: 'owner', enabled: false })).toMatchObject({ sharing: { enabled: false, setBy: 'owner' }, withdrawn: 1 })
    expect((await f.c.lessons.list({ actorId: onlyB, projectIds: [B.id] })).lessons).toEqual([])
    await expect(f.c.lessons.decide(other!.id, { actorId: leadA, action: 'publish' })).rejects.toMatchObject({ code: 'lesson_sharing_off', status: 409 })
    expect(await f.c.lessons.decide(other!.id, { actorId: leadA, action: 'reject' })).toMatchObject({ state: 'rejected' })
    expect((await f.c.lessons.forProject(A.id, leadA)).drafts.find(draft => draft.id === first!.id)).toMatchObject({ state: 'withdrawn' })
    // Repeating the same choice changes nothing.
    expect(await f.c.lessons.setSharing(A.id, { actorId: 'owner', enabled: false })).toMatchObject({ withdrawn: 0 })
  })

  it('rejects malformed reported decisions at the result boundary', async () => {
    const f = await scenario()
    const work = await f.c.propose({ eventId: 'bad', projectId: A.id, scope: scope('Bad decisions') }); await f.c.process()
    const assignment = await f.c.approve(work.id, { actorId: 'owner', scopeHash: work.currentScopeHash }); await f.c.process()
    for (const bad of [[{ topic: 'x', tried: 'Tesseract', chosen: 'y', reason: 'z' }], [{ topic: 'x', tried: [], chosen: 'y', reason: 'z', approved: true }], Array.from({ length: 11 }, () => decisions[0])])
      await expect(f.c.recordResult(work.id, { eventId: `bad-${JSON.stringify(bad).length}`, result: { assignmentId: assignment.id, codeRevision: 'e'.repeat(40), environment: 'test', checks: [{ name: 'x', passed: true, evidence: 'x' }], artifactUrls: [], limitations: [], implementerId: 'sarah', decisions: bad as never } })).rejects.toMatchObject({ code: 'invalid_decisions' })
  })
})

describe('lesson checks', () => {
  const terms = { clients: [], people: ['priya'], cells: [], projects: ['Supplier Intake', 'supplier-intake'], repositories: ['acme/supplier-intake'], sources: ['Totals were wrong on multi-page invoices because rows split across pages were dropped.'] }
  const content = readLessonContent({ ...pdfLesson, outcome: 'Rows split across pages were dropped, so multi-page totals were wrong.' })!

  it('accepts a grounded, de-identified lesson and refuses an ungrounded one', () => {
    expect(lessonRefusal(content, terms, terms.sources)).toBeUndefined()
    expect(lessonRefusal({ ...content, outcome: 'Throughput tripled overnight.' }, terms, terms.sources)).toContain('not recorded')
  })

  it('checks every field, including options and trade-offs', () => {
    expect(lessonRefusal({ ...content, options: [{ name: 'pdfplumber', outcome: 'chosen', reason: 'See src/import/pdf.ts' }] }, terms, terms.sources)).toContain('path')
    expect(lessonRefusal({ ...content, tradeoffs: ['Tracked in #42'] }, terms, terms.sources)).toContain('reference')
    expect(lessonRefusal({ ...content, lesson: 'Totals were wrong on multi-page invoices because rows split across pages.' }, terms, terms.sources)).toContain('word for word')
  })

  it('accepts only the exact shape, so model output cannot smuggle fields', () => {
    expect(readLessonContent({ ...pdfLesson, domain: 'telephony' })).toBeUndefined()
    expect(readLessonContent({ ...pdfLesson, options: [{ name: 'x', outcome: 'approved', reason: 'y' }] })).toBeUndefined()
    expect(readLessonContent({ ...pdfLesson, slug: 'Not A Slug' })).toBeUndefined()
    expect(readLessonContent({ ...pdfLesson, publish: true })).not.toHaveProperty('publish')
  })
})
