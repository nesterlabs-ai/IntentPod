import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startMemberServer } from '../server.mjs'
import { MemberError } from '../store.mjs'
import { renderLessons } from '../public/knowledge.js'

const projects = ['intake-a', 'scanner-b'].map(id => ({ id, name: `Fixture ${id}`, approverIds: ['member:lead@example.test'], board: { provider: 'pod', projectId: id, workspaceId: 'fixture' } }))
const content = { slug: 'pdf-table-extraction', title: 'Reading tables from PDF documents', lesson: 'Use a text-layer parser and reserve OCR for scanned pages.', domain: 'data', outcome: 'OCR misread table rows.', options: [{ name: 'Tesseract OCR', outcome: 'rejected', reason: 'Misread rows.' }], tradeoffs: ['Two extraction paths.'] }
const lesson = { ...content, id: 'pdf-table-extraction', confidence: 'provisional', status: 'current', projectCount: 1, firstLearned: '2026-11-30', updatedAt: '2026-11-30T00:00:00Z' }

test('company lessons derive identity from the session, keep decisions with the coordinator and drop sources revoked while reading', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'intentpod-lessons-')), token = 'fixture-operator-private-' + 'o'.repeat(40), calls = []
  const revoked = new Set(); let revokeDuringRead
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
        if (path.endsWith('/lesson-check')) return { revision: 2 }
        if (path.startsWith('/v1/projects/intake-a/lessons')) return { projectId: 'intake-a', canPublish: true, drafts: [], published: [] }
        if (path === '/v1/company-lessons') { revokeDuringRead?.(); return { lessons: [{ ...lesson, fromYourProjects: [{ projectId: 'intake-a', projectName: 'Fixture intake-a' }] }] } }
        if (path.startsWith('/v1/lesson-drafts/')) return { id: 'draft-1', projectId: 'intake-a', state: body.action === 'publish' ? 'published' : 'rejected' }
        if (path === '/v1/projects/intake-a/lesson-sharing') return { projectId: 'intake-a', sharing: { enabled: body.enabled, setBy: body.actorId, setAt: '2026-12-04T00:00:00Z' }, withdrawn: 0 }
        if (path.startsWith('/v1/company-lessons/')) return { ...lesson, projectCount: 0, status: 'withdrawn' }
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
    const post = async (path, body) => { const r = await fetch(portal.origin + '/api/member' + path, { method: 'POST', headers: { origin: portal.origin, cookie, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
    const get = async path => { const r = await fetch(portal.origin + '/api/member' + path, { headers: { origin: portal.origin, cookie } }); return { status: r.status, body: await r.json() } }
    return { post, get }
  }
  const lead = await signIn('lead@example.test', ['intake-a', 'scanner-b']), outsider = await signIn('outsider@example.test', ['scanner-b'])

  const check = { digest: 'a'.repeat(64), criterion: 'Test the scanned invoice.\nCompare every row.' }
  const route = '/projects/scanner-b/tasks/t1/lesson-check'
  for (const criterion of ['  ', 'a'.repeat(4001), 'bad\0check']) assert.equal((await lead.post(route, { ...check, criterion })).status, 400)
  assert.equal((await lead.post(route, { ...check, actorId: 'forged', projectId: 'intake-a', approve: true })).status, 200)
  assert.deepEqual(calls.at(-1), { path: '/v1' + route, body: { ...check, actorId: 'member:lead@example.test' } })
  assert.equal((await outsider.post(route, check)).status, 403)

  assert.equal((await lead.get('/projects/intake-a/lessons')).status, 200)
  assert.equal(calls.at(-1).path, '/v1/projects/intake-a/lessons?actorId=member%3Alead%40example.test')
  assert.equal((await outsider.get('/projects/intake-a/lessons')).status, 403, 'a non-member cannot open another project\'s drafts')

  // The acting identity comes from the session, never the request body.
  await lead.post('/lesson-drafts/draft-1', { projectId: 'intake-a', action: 'publish', actorId: 'member:someone-else@example.test', content })
  assert.deepEqual(calls.at(-1), { path: '/v1/lesson-drafts/draft-1/decision', body: { actorId: 'member:lead@example.test', action: 'publish', content } })
  assert.equal((await lead.post('/lesson-drafts/draft-1', { projectId: 'intake-a', action: 'approve' })).status, 400)
  assert.equal((await outsider.post('/lesson-drafts/draft-1', { projectId: 'intake-a', action: 'publish' })).status, 403)

  // Sharing is set for the project in the body, as the session's member; the coordinator checks the approver role.
  await lead.post('/lesson-sharing', { projectId: 'intake-a', enabled: true, actorId: 'member:someone-else@example.test' })
  assert.deepEqual(calls.at(-1), { path: '/v1/projects/intake-a/lesson-sharing', body: { actorId: 'member:lead@example.test', enabled: true } })
  assert.equal((await lead.post('/lesson-sharing', { projectId: 'intake-a', enabled: 'yes' })).status, 400)
  assert.equal((await outsider.post('/lesson-sharing', { projectId: 'intake-a', enabled: true })).status, 403)

  await lead.post('/company-lessons/pdf-table-extraction/withdraw', { projectId: 'intake-a' })
  assert.deepEqual(calls.at(-1), { path: '/v1/company-lessons/pdf-table-extraction/withdraw', body: { actorId: 'member:lead@example.test', projectId: 'intake-a' } })

  const read = await lead.post('/company-lessons', {})
  assert.deepEqual(calls.at(-1).body, { actorId: 'member:lead@example.test', projectIds: ['intake-a', 'scanner-b'] })
  assert.deepEqual(read.body.lessons[0].fromYourProjects, [{ projectId: 'intake-a', projectName: 'Fixture intake-a' }])
  // Access to the source project is revoked while lessons are read: the lesson stays, its source does not.
  revokeDuringRead = () => revoked.add('lead@example.test:intake-a')
  const after = await lead.post('/company-lessons', {})
  assert.equal(after.body.lessons[0].title, content.title)
  assert.deepEqual(after.body.lessons[0].fromYourProjects, [])
})

test('the lessons section shows lead actions only to leads, and the source records only inside the project', () => {
  const draft = { id: 'draft-1', projectId: 'intake-a', state: 'pending_review', content, createdAt: '2026-11-30T00:00:00Z', episodes: [{ kind: 'delivery_decisions', taskTitle: 'Import supplier invoices', text: 'Task: Import supplier invoices <script>' }] }
  const refused = { ...draft, id: 'draft-2', state: 'refused', refusal: 'It names a project: "Fixture intake-a".' }
  const lead = renderLessons({ lessons: { sharing: { enabled: true }, canPublish: true, drafts: [draft, refused], published: [{ ...lesson, contribution: {} }] } })
  assert.match(lead, /data-lesson-decide="publish" data-draft="draft-1"/)
  assert.doesNotMatch(lead, /data-lesson-decide="publish" data-draft="draft-2"/, 'a refused draft is published only through corrected wording')
  assert.match(lead, /data-lesson-edit="draft-2"/)
  assert.match(lead, /data-lesson-withdraw="pdf-table-extraction"/)
  assert.match(lead, /Rejected:<\/strong> Tesseract OCR/)
  assert.match(lead, /&lt;script&gt;/, 'record text is escaped')
  const member = renderLessons({ lessons: { canPublish: false, drafts: [draft], published: [] } })
  assert.doesNotMatch(member, /data-lesson-decide|data-lesson-edit|data-lesson-withdraw/)
  assert.equal(renderLessons({ customer: true, lessons: { canPublish: false, drafts: [draft], published: [] } }), '')
  const company = renderLessons({ lessons: { canPublish: false, drafts: [], published: [] }, companyLessons: [{ ...lesson, fromYourProjects: [] }] })
  assert.match(company, /All company lessons/)
  assert.match(company, /Reported by 1 project</)
})

test('the lessons section states evidence as a count and shows the sharing choice only to scope approvers', () => {
  const draft = { id: 'draft-1', projectId: 'intake-a', state: 'pending_review', content, createdAt: '2026-11-30T00:00:00Z', episodes: [] }
  const proven = renderLessons({ lessons: { sharing: { enabled: true }, canPublish: false, drafts: [], published: [] }, companyLessons: [{ ...lesson, confidence: 'proven', projectCount: 2, fromYourProjects: [] }, { ...lesson, id: 'disputed', confidence: 'contested', projectCount: 3, fromYourProjects: [] }] })
  assert.match(proven, /<span class="badge ">Reported by 2 projects<\/span>/)
  assert.doesNotMatch(proven, /Proven|Provisional/)
  assert.match(proven, /badge warn">Contested<\/span> <span class="muted">Reported by 3 projects/)

  // Sharing off: a lead may still reject a leftover draft, but nothing can be published.
  const off = renderLessons({ lessons: { sharing: { enabled: false }, canSetSharing: false, canPublish: true, drafts: [draft], published: [] } })
  assert.match(off, /Sharing off/)
  assert.match(off, /A scope approver can turn sharing on/)
  assert.doesNotMatch(off, /data-lesson-decide="publish"|data-lesson-edit|data-lesson-sharing/)
  assert.match(off, /data-lesson-decide="reject"/)
  assert.match(renderLessons({ lessons: { canSetSharing: true, canPublish: false, drafts: [], published: [] } }), /data-lesson-sharing="on"/)
  const on = renderLessons({ lessons: { sharing: { enabled: true, setBy: 'member:owner@example.test', setAt: '2026-12-01T00:00:00Z' }, canSetSharing: true, canPublish: false, drafts: [], published: [] } })
  assert.match(on, /Turned on by owner@example\.test/)
  assert.match(on, /data-lesson-sharing="off"/)
})
