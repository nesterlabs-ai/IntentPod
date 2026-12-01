import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startMemberServer } from '../server.mjs'
import { MemberError } from '../store.mjs'
import { renderAssistantChat, unseenUpdates } from '../public/chat.js'

const projects = [{ id: 'studio', name: 'Example Studio', board: { provider: 'pod', projectId: 'studio', workspaceId: 'fixture' } }, { id: 'other', name: 'Other', board: { provider: 'pod', projectId: 'other', workspaceId: 'fixture' } }]

async function portalFixture(t, capabilities = 'knowledge,development') {
  const directory = await mkdtemp(join(tmpdir(), 'intentpod-chat-')), token = 'fixture-operator-private-' + 'o'.repeat(40), calls = []
  const portal = await startMemberServer({
    port: 0,
    env: { MEMBER_PORTAL_INTERNAL_TOKEN: token, MEMBER_PORTAL_STATE_DIRECTORY: directory, NESTERAI_CAPABILITIES: capabilities },
    clients: {
      projects: async () => projects,
      allowedProjects: async member => projects.filter(project => member.projectIds.includes(project.id)),
      requireProject: async (member, id) => { const project = projects.find(item => item.id === id && member.projectIds.includes(id)); if (!project) throw new MemberError('project_access_denied', 'You do not currently have access to this project.', 403); return project },
      coordinator: async (path, body, { authorize } = {}) => {
        await authorize?.(); calls.push({ path, body })
        if (path === '/v1/portal-chat/turns') return { entry: { id: body.id, at: '2026-12-01T00:00:00Z', text: body.text ?? 'Pressed', answer: 'Draft brief v1: Studio website', buttons: [[{ text: 'Project status', action: 'tp:' + 'a'.repeat(32) }]] } }
        if (path.startsWith('/v1/portal-chat?')) return { entries: [{ id: 'x', at: '2026-12-01T00:00:00Z', text: 'hi', answer: 'hello', buttons: [] }] }
        throw new Error('unexpected coordinator path ' + path)
      }
    }
  })
  t.after(async () => { await portal.close(); await rm(directory, { recursive: true, force: true }) })
  const invitation = await (await fetch(portal.origin + '/api/operator/invitations', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.test', projectIds: ['studio'], expiresInHours: 24 }) })).json()
  const inviteToken = new URLSearchParams(new URL(invitation.inviteUrl).hash.slice(1)).get('invite')
  const response = await fetch(portal.origin + '/api/member/session', { method: 'POST', headers: { origin: portal.origin, 'content-type': 'application/json' }, body: JSON.stringify({ inviteToken }) })
  const session = await response.json(), cookie = response.headers.get('set-cookie').split(';')[0]
  const send = async body => { const r = await fetch(portal.origin + '/api/member/chat', { method: 'POST', headers: { origin: portal.origin, cookie, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
  const list = async () => { const r = await fetch(portal.origin + '/api/member/chat', { headers: { origin: portal.origin, cookie } }); return { status: r.status, body: await r.json() } }
  return { calls, send, list }
}

test('chat sends the session member and checked project, never a caller-supplied identity', async t => {
  const { calls, send, list } = await portalFixture(t)
  const sent = await send({ id: 'message-0001', projectId: 'studio', text: 'Build a studio website\nwith a contact page', memberId: 'someone-else', actorId: 'member:intruder@example.test' })
  assert.equal(sent.status, 200)
  assert.equal(sent.body.entry.answer, 'Draft brief v1: Studio website')
  const call = calls.at(-1)
  assert.equal(call.path, '/v1/portal-chat/turns')
  assert.notEqual(call.body.memberId, 'someone-else'); assert.equal(call.body.projectId, 'studio'); assert.equal(call.body.text, 'Build a studio website\nwith a contact page'); assert.equal(call.body.actorId, undefined)

  await send({ id: 'message-0002', projectId: 'studio', action: 'tp:' + 'a'.repeat(32) })
  assert.deepEqual(Object.keys(calls.at(-1).body).sort(), ['action', 'id', 'memberId', 'projectId'])

  const denied = await send({ id: 'message-0003', projectId: 'other', text: 'hello' })
  assert.equal(denied.status, 403)
  assert.equal(calls.filter(item => item.body?.projectId === 'other').length, 0)

  assert.equal((await send({ id: 'message-0004', projectId: 'studio', text: '   ' })).status, 400)
  const listed = await list()
  assert.equal(listed.status, 200); assert.equal(listed.body.entries[0].answer, 'hello')
  assert.equal(calls.at(-1).path, `/v1/portal-chat?memberId=${encodeURIComponent(call.body.memberId)}`)
})

test('chat is unavailable when Development is disabled', async t => {
  const { send, list } = await portalFixture(t, 'knowledge')
  assert.equal((await send({ id: 'message-0001', projectId: 'studio', text: 'hello' })).status, 403)
  assert.equal((await list()).status, 403)
})

test('chat view shows the project, offers only the latest actions and escapes replies', () => {
  const model = {
    capabilities: { enabled: ['development'] }, projects, selectedProjectId: 'studio',
    chat: { loaded: true, entries: [
      { id: 'one', text: 'first', answer: 'Old <b>reply</b>', buttons: [[{ text: 'Old action', action: 'tp:' + 'b'.repeat(32) }]] },
      { id: 'two', text: 'second', answer: 'Draft brief v1\n\n• A responsive home page\n• A contact link', buttons: [[{ text: 'Project status', action: 'tp:' + 'a'.repeat(32) }, { text: 'Open portal', url: 'javascript:alert(1)' }]] },
      { id: 'three', text: 'third', answer: 'Hidden because your access to this project changed.', buttons: [], hidden: true }
    ] }
  }
  globalThis.location ??= { origin: 'http://127.0.0.1:3510' }
  const html = renderAssistantChat(model)
  assert.match(html, /Example Studio/)
  assert.match(html, /Old &lt;b&gt;reply&lt;\/b&gt;/)
  assert.doesNotMatch(html, /Old action/, 'actions from earlier replies are not offered again')
  assert.match(html, /data-chat-action="tp:a{32}"/)
  assert.doesNotMatch(html, /javascript:/)
  assert.match(html, /<li>A responsive home page<\/li>/)
  const rich = renderAssistantChat({ ...model, chat: { loaded: true, entries: [{ id: 'r', text: 'q', answer: 'Includes:\n• one\n• two\n\n**One decision:** pick\n1. **Skip** it\n2. Block <it>', buttons: [] }] } })
  assert.match(rich, /<p>Includes:<\/p><ul><li>one<\/li><li>two<\/li><\/ul>/)
  assert.match(rich, /<p><strong>One decision:<\/strong> pick<\/p><ol><li><strong>Skip<\/strong> it<\/li><li>Block &lt;it&gt;<\/li><\/ol>/)
  assert.match(renderAssistantChat({ ...model, selectedProjectId: undefined }), /Choose a development project/)
})

test('chat errors from the coordinator become clear messages without echoing service text', async () => {
  const { jsonRequest } = await import('../clients.mjs')
  const reply = (status, code) => async () => Response.json({ code, message: 'fixture-internal-detail' }, { status })
  await assert.rejects(jsonRequest('http://coordinator.internal/v1/portal-chat/turns', { fetchClient: reply(429, 'portal_chat_rate_limited') }), error => error.status === 429 && /20 messages per minute/.test(error.message) && !/fixture-internal-detail/.test(error.message))
  await assert.rejects(jsonRequest('http://coordinator.internal/v1/portal-chat/turns', { fetchClient: reply(403, 'unissued_chat_action') }), error => error.status === 403 && /no longer available/.test(error.message))
})

test('project updates appear as assistant messages without a member bubble and count as unread until seen', () => {
  globalThis.location ??= { origin: 'http://127.0.0.1:3510' }
  const update = { id: 'notice~one', at: '2026-12-01T10:00:00.000Z', text: '', notice: true, answer: 'Fixture booking page · Example Studio\n\nApprove the design to queue this task.', buttons: [[{ text: 'Approve design and build', action: 'tp:' + 'c'.repeat(32) }]] }
  const model = { capabilities: { enabled: ['development'] }, projects, selectedProjectId: 'studio', chat: { loaded: true, seenAt: '2026-12-01T09:00:00.000Z', entries: [{ id: 'mine', at: '2026-12-01T08:00:00.000Z', text: 'Add a booking page', answer: 'Draft brief v1', buttons: [] }, update] } }
  const html = renderAssistantChat(model)
  assert.equal((html.match(/kn-msg user/g) ?? []).length, 1, 'only the member’s own message has a member bubble')
  assert.match(html, /notice-msg[\s\S]*Project update[\s\S]*Fixture booking page/)
  assert.match(html, /data-chat-action="tp:c{32}"[^>]*>Approve design and build/)
  assert.equal(unseenUpdates(model), 1)
  assert.equal(unseenUpdates({ ...model, chat: { ...model.chat, seenAt: update.at } }), 0)
  assert.equal(unseenUpdates({ ...model, chat: { ...model.chat, entries: [{ ...update, hidden: true }] } }), 0, 'hidden updates are not announced')
})
