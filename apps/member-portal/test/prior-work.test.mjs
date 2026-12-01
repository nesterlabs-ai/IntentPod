import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startMemberServer } from '../server.mjs'
import { MemberError } from '../store.mjs'
import { renderDecisionHistory, renderPriorDrawer, renderPriorReply } from '../public/prior-work.js'
import { renderProjectKnowledge } from '../public/knowledge.js'

const projects = ['invoices-a', 'invoices-b'].map(id => ({ id, name: `Fixture ${id}`, board: { provider: 'pod', projectId: id, workspaceId: 'fixture' } }))
const citation = { kind: 'source', projectId: 'invoices-a', sourceKey: 'a'.repeat(64), sourceId: 'provider-dedupe', title: 'Import provider incident review', revision: '1', start: 0, end: 20, quote: 'Private Project A reason.' }
const coordinatorResult = () => ({
  status: 'found',
  matches: [{ kind: 'accepted_work', projectId: 'invoices-a', projectName: 'Fixture invoices-a', featureId: 'feature-a', title: 'Reject duplicate invoice imports', acceptedAt: '2026-10-02T00:00:00Z', acceptedBy: 'reviewer', scopeRevision: 1, implementation: { codeRevision: 'c'.repeat(40), assignmentId: 'run-a' }, decisions: [{ claimId: 'claim-a', subject: 'Duplicates', statement: 'Private Project A reason.', status: 'current', rationale: true, citation }], gaps: [] }],
  guidance: [{ id: 'practice', title: 'Deduplicate imported invoices', guidance: 'Reject repeated provider invoice IDs.', revision: '1', publishedAt: '2026-10-05T00:00:00Z', origin: { projectId: 'invoices-a', projectName: 'Fixture invoices-a', improvementId: 'improvement-a' } }],
  searched: { projects: 2, knowledgeBases: 0 }, unavailable: []
})

test('prior-work search derives identity from the session, sends only readable projects and drops results revoked during the search', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'intentpod-prior-work-')), token = 'fixture-operator-private-' + 'o'.repeat(40), calls = []
  const revoked = new Set(); let revokeDuringSearch
  const allowed = member => projects.filter(project => member.projectIds.includes(project.id) && !revoked.has(`${member.email}:${project.id}`))
  const portal = await startMemberServer({
    port: 0,
    env: { MEMBER_PORTAL_INTERNAL_TOKEN: token, MEMBER_PORTAL_STATE_DIRECTORY: directory, NESTERAI_CAPABILITIES: 'knowledge,development' },
    clients: {
      projects: async () => projects,
      allowedProjects: async member => allowed(member),
      requireProject: async (member, id) => { const project = allowed(member).find(item => item.id === id); if (!project) throw new MemberError('project_access_denied', 'You do not currently have access to this project.', 403); return project },
      coordinator: async (path, body, { authorize } = {}) => {
        await authorize?.(); calls.push({ path, body })
        if (path === '/v1/prior-work') { revokeDuringSearch?.(); return { ...coordinatorResult(), matchedBy: 'partial' } }
        if (path === '/v1/features/feature-a') return { id: 'feature-a', projectId: 'invoices-a' }
        if (path.startsWith('/v1/features/feature-a/history')) return { projectId: 'invoices-a', featureId: 'feature-a' }
        throw new Error('unexpected coordinator path ' + path)
      }
    }
  })
  t.after(async () => { await portal.close(); await rm(directory, { recursive: true, force: true }) })
  const operator = async (path, body) => { const r = await fetch(portal.origin + '/api/operator' + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.json() }
  const signIn = async (email, projectIds) => {
    const invitation = await operator('/invitations', { email, projectIds, expiresInHours: 24 })
    const inviteToken = new URLSearchParams(new URL(invitation.inviteUrl).hash.slice(1)).get('invite')
    const response = await fetch(portal.origin + '/api/member/session', { method: 'POST', headers: { origin: portal.origin, 'content-type': 'application/json' }, body: JSON.stringify({ inviteToken }) })
    const session = await response.json(), cookie = response.headers.get('set-cookie').split(';')[0]
    return {
      search: async (question, projectId) => { const r = await fetch(portal.origin + '/api/member/prior-work', { method: 'POST', headers: { origin: portal.origin, cookie, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' }, body: JSON.stringify({ question, projectId, actorId: 'member:someone-else@example.test', projectIds: ['invoices-a'] }) }); return { status: r.status, body: await r.json() } },
      history: async (featureId, projectId) => { const r = await fetch(`${portal.origin}/api/member/features/${featureId}/history?projectId=${projectId}`, { headers: { origin: portal.origin, cookie } }); return { status: r.status, body: await r.json() } }
    }
  }
  const both = await signIn('both@example.test', ['invoices-a', 'invoices-b']), bOnly = await signIn('b-only@example.test', ['invoices-b'])

  const found = await both.search('duplicate invoice files')
  assert.equal(found.status, 200)
  assert.deepEqual(calls.at(-1).body, { actorId: 'member:both@example.test', question: 'duplicate invoice files', projectIds: ['invoices-a', 'invoices-b'] })
  assert.equal(found.body.matches[0].featureId, 'feature-a')
  assert.equal(found.body.guidance[0].origin.projectId, 'invoices-a')
  assert.equal(found.body.matchedBy, 'partial', 'the portal keeps how results were matched, so partial matches are never shown as answers')

  // The portal sends only Project B for a Project B member, and filters anything else the coordinator returns.
  const limited = await bOnly.search('duplicate invoice files')
  assert.deepEqual(calls.at(-1).body.projectIds, ['invoices-b'])
  assert.deepEqual(limited.body.matches, [])
  assert.equal(limited.body.guidance[0].title, 'Deduplicate imported invoices')
  assert.ok(!JSON.stringify(limited.body).includes('invoices-a'))

  // "Search in" narrows to one readable project and cannot reach a project the member cannot open.
  await both.search('duplicate invoice files', 'invoices-b')
  assert.deepEqual(calls.at(-1).body.projectIds, ['invoices-b'])
  const searches = calls.filter(call => call.path === '/v1/prior-work').length
  assert.equal((await bOnly.search('duplicate invoice files', 'invoices-a')).status, 403)
  assert.equal(calls.filter(call => call.path === '/v1/prior-work').length, searches)

  // Access to Project A is revoked while the coordinator is searching.
  revokeDuringSearch = () => revoked.add('both@example.test:invoices-a')
  const raced = await both.search('duplicate invoice files')
  assert.equal(raced.status, 200)
  assert.deepEqual(raced.body.matches, [])
  assert.equal(raced.body.guidance[0].origin, undefined)
  assert.ok(!JSON.stringify(raced.body).includes('Private Project A reason'))
  revokeDuringSearch = undefined; revoked.clear()

  assert.equal((await both.history('feature-a', 'invoices-a')).status, 200)
  const historyCalls = calls.length
  assert.equal((await bOnly.history('feature-a', 'invoices-a')).status, 403)
  assert.equal((await bOnly.history('feature-a', 'invoices-b')).status, 403)
  assert.ok(calls.slice(historyCalls).every(call => !call.path.includes('/history')), 'history is never requested for a project the member cannot read')
})

test('a cross-project reply leads with a direct cited answer and keeps the rest compact', () => {
  const second = { ...coordinatorResult().matches[0], featureId: 'feature-b', title: 'Expire markers', acceptedAt: '2026-09-11T00:00:00Z', gaps: ['Nobody approved the final requirements.'], decisions: [] }
  const result = { ...coordinatorResult(), matches: [{ ...coordinatorResult().matches[0], title: '<img src=x onerror=alert(1)>' }, second], guidance: [{ ...coordinatorResult().guidance[0], origin: undefined }] }
  const html = renderPriorReply(result, { currentProjectId: 'invoices-b' })
  for (const text of ['Yes. <strong>Fixture invoices-a</strong> handled this in', 'Why they did it', 'From <strong>Import provider incident review</strong>', 'See the full story', 'View code change', 'Other related work', 'Expire markers', '1 thing to check', 'Company lesson', 'shared with everyone in your organization', 'Searched 2 projects you can open'])
    assert.ok(html.includes(text), text)
  assert.equal((html.match(/Private Project A reason\./g) ?? []).length, 1, 'each passage is shown once')
  assert.doesNotMatch(html, /member:|learned in|<img/)
  assert.match(renderPriorReply(coordinatorResult(), { currentProjectId: 'invoices-a' }), /Yes\. This project handled this/)

  const disputed = { ...coordinatorResult().matches[0], decisions: [{ claimId: 'w', subject: 'window', statement: '24 hours', status: 'contested', rationale: false, citation, disagreesWith: [{ claimId: 'v', statement: '7 days', citation }] }] }
  assert.match(renderPriorReply({ ...coordinatorResult(), matches: [disputed] }), /Before reusing it:[\s\S]*sources disagree on a detail/)
  assert.match(renderPriorReply({ status: 'none', matches: [], guidance: [], searched: { projects: 2, knowledgeBases: 0 } }), /No project you can open has recorded anything about this/)
  assert.match(renderPriorReply({ status: 'found', matches: [], guidance: coordinatorResult().guidance, searched: { projects: 1, knowledgeBases: 0 } }), /has published a lesson/)
  const onlyHere = { status: 'found', guidance: [], searched: { projects: 2, knowledgeBases: 0 }, matchedBy: 'meaning', matches: [{ kind: 'decision', projectId: 'invoices-b', projectName: 'Project B', claimId: 'claim-b', subject: 'delivery', status: 'current', citation }] }
  const here = renderPriorReply(onlyHere, { currentProjectId: 'invoices-b', shownClaimIds: ['claim-b'] })
  assert.match(here, /Only <strong>Project B<\/strong> has recorded this, in the answer above\. No other project you can open mentions it\./)
  assert.doesNotMatch(here, /has recorded anything about this|Matched by shared words/)
  assert.match(renderPriorReply({ ...onlyHere, matchedBy: 'words', matches: [] }), /Matched by shared words/)
  const partial = renderPriorReply({ ...coordinatorResult(), matchedBy: 'partial' })
  assert.match(partial, /Nothing matches your whole question\. These share some of its words/)
  assert.match(partial, /Possibly related work[\s\S]*Reject duplicate invoice imports/)
  assert.doesNotMatch(partial, /Yes\.|handled this/, 'a partial match is never presented as the answer')
  assert.match(renderPriorReply({ status: 'needs_detail', message: 'Describe the problem.', matches: [], guidance: [] }), /Describe the problem\./)

  const decision = (id, sourceId, status, extra = {}) => ({ claimId: id, subject: 'retention-window', statement: id, status, rationale: false, recordedAt: '2026-10-01T00:00:00Z', citation: { ...citation, sourceId, title: sourceId, quote: id }, ...extra })
  const story = { projectId: 'invoices-a', projectName: 'A', featureId: 'feature-a', title: 'Expire markers', problem: { statement: 'Markers accumulate.', citation: { scopeRevision: 1, recordedAt: '2026-10-01T00:00:00Z' } }, decisions: [decision('24 hours', 'rule', 'contested'), decision('7 days', 'ops', 'contested')], rationale: { status: 'missing', claimIds: [], message: 'missing' }, disagreements: [{ subject: 'retention-window', claims: [decision('24 hours', 'rule', 'contested'), decision('7 days', 'ops', 'contested')] }], proposals: [{ title: 'Design', content: 'Use a job', revision: '1', authorId: 'planner' }], changes: [{ changed: ['acceptanceCriteria'], citation: { scopeRevision: 2, recordedAt: '2026-10-03T00:00:00Z' } }], approvals: [{ kind: 'execution', actorId: 'member:lead@example.test', at: '2026-10-02T00:00:00Z', scopeRevision: 1, current: false }], delivery: { results: [], acceptances: [], releases: [] }, gaps: ['The current requirements have not been accepted.'] }
  const history = renderDecisionHistory(story)
  for (const text of ['The problem', 'No stored source explains why', 'Sources disagree', 'Retention window', 'What changed later', 'Version 2', 'acceptance checks', 'lead@example.test approved the work', 'Earlier version', 'Nobody has accepted this work yet', 'Things to check before reusing', 'proposals, not evidence'])
    assert.ok(history.includes(text), text)
  const drawer = renderPriorDrawer({ priorDetail: { kind: 'history', history: story } })
  assert.match(drawer, /role="dialog" aria-modal="true" aria-label="Full story"/)
  assert.match(drawer, /data-prior-dismiss/)
  assert.doesNotMatch(drawer, /data-prior-close/, 'a panel opened from the conversation has nothing to go back to')
  assert.match(renderPriorDrawer({ priorDetail: { kind: 'passage', start: 0, end: 4, context: { offset: 0, text: 'Text here', title: 'Doc', sourceKey: 'k', version: '1' }, back: { kind: 'history' } } }), /Back to the full story/)
  assert.equal(renderPriorDrawer({}), '')
})

test('the knowledge conversation keeps the question, offers previous projects and does not repeat answered statements', () => {
  const base = { access: { status: 'connected' }, member: { email: 'both@example.test' }, capabilities: { enabled: ['knowledge', 'development'] }, selectedProjectId: 'invoices-b',
    projects: [{ id: 'invoices-a', name: 'Project A', capabilities: { read: true, knowledge: true, source: true } }, { id: 'invoices-b', name: 'Project B', capabilities: { read: true, knowledge: true, source: true } }],
    sources: [{ sourceKey: 'b'.repeat(64), id: 'contract', title: 'Billing contract notes', kind: 'document', occurredAt: '2026-11-20T00:00:00Z' }], wiki: { pages: [{ id: 'p', title: 'billing-delivery', revision: 1, kind: 'process', sections: [] }] }, knowledgeJobs: [] }
  const empty = renderProjectKnowledge(base)
  for (const text of ['role="log"', 'Ask me what your team has recorded in <strong>Project B</strong>', 'What do we know about billing delivery?', 'value="project" checked> This project', 'value="all" > All my projects', 'Ask about Project B…', '>Send</button>', 'Topics', 'Billing contract notes', 'Add a document'])
    assert.ok(empty.includes(text), text)

  const user = { role: 'user', question: 'duplicate invoice files', scope: 'project', projectId: 'invoices-b', projectName: 'Project B' }
  const unanswered = renderProjectKnowledge({ ...base, knowledgeThread: [user, { role: 'project', question: 'duplicate invoice files', projectId: 'invoices-b', projectName: 'Project B', result: { status: 'unsupported', citations: [] } }] })
  assert.match(unanswered, /<div class="kn-bubble">duplicate invoice files<\/div><p class="kn-msg-meta">Asking Project B/)
  assert.match(unanswered, /Project B has nothing recorded about this yet\. Another project may have dealt with it\./)
  assert.match(unanswered, /class="button small primary" type="button" data-check-prior data-question="duplicate invoice files"/, 'the same question carries to previous projects in one click')
  assert.match(unanswered, /New conversation/)

  const answered = { role: 'project', question: 'q', projectId: 'invoices-b', projectName: 'Project B', result: { status: 'answered', citations: [{ id: 'claim-b', source: 'contract', sourceKey: 'b'.repeat(64), revision: '1', start: 0, end: 5, quote: 'Batches arrive monthly.' }] } }
  const prior = { role: 'prior', question: 'q', projectId: 'invoices-b', result: { status: 'found', guidance: [], searched: { projects: 2, knowledgeBases: 0 }, matches: [{ kind: 'decision', projectId: 'invoices-b', projectName: 'Project B', projectKind: 'project', claimId: 'claim-b', subject: 'delivery', statement: 'Batches arrive monthly.', status: 'current', citation: { ...citation, quote: 'Batches arrive monthly.' } }] } }
  const thread = renderProjectKnowledge({ ...base, knowledgeThread: [{ ...user, question: 'q' }, answered, { ...user, question: 'q', scope: 'all', followUp: true }, prior] })
  assert.match(thread, /<div class="kn-bubble">Check my previous projects too<\/div>/, 'a one-click follow-up reads as its own message')
  assert.match(thread, /From <strong>Billing contract notes<\/strong>/)
  assert.match(thread, /Searching all my projects/)
  assert.match(thread, /From all your projects/)
  assert.equal((thread.match(/Batches arrive monthly\./g) ?? []).length, 1, 'a statement already in the project answer is not repeated')
  assert.doesNotMatch(thread, /data-check-prior/, 'the offer disappears once previous projects were checked')

  const customer = renderProjectKnowledge({ ...base, customer: true })
  assert.doesNotMatch(customer, /All my projects|data-add-source/)
  const reader = renderProjectKnowledge({ ...base, projects: base.projects.map(project => ({ ...project, capabilities: { ...project.capabilities, source: false } })) })
  assert.doesNotMatch(reader, /data-add-source/)
})

test('a disagreement shown in accepted work is not repeated as a separate decision', () => {
  const side = id => ({ claimId: id, statement: id, citation: { ...citation, quote: `quote ${id}` } })
  const work = { ...coordinatorResult().matches[0], decisions: [{ ...side('claim-24h'), subject: 'window', status: 'contested', rationale: false, disagreesWith: [side('claim-7d')] }] }
  const html = renderPriorReply({ status: 'found', matches: [work, { kind: 'decision', projectId: 'invoices-a', projectName: 'A', projectKind: 'project', subject: 'window', status: 'contested', ...side('claim-7d'), disagreesWith: [side('claim-24h')] }], guidance: [], searched: { projects: 1, knowledgeBases: 0 } })
  assert.equal((html.match(/quote claim-7d/g) ?? []).length, 1)
  assert.doesNotMatch(html, /Related decisions/)
})
