import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startMemberServer } from '../server.mjs'

test('Telegram linking requires a member session and CSRF, derives identity from that session, and rechecks live invitation/access', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'intentpod-telegram-member-')),
    token = 'fixture-operator-private-' + 'o'.repeat(40),
    calls = []
  let permitted = true
  const projects = [
    {
      id: 'studio',
      name: 'Fixture Studio',
      board: {
        provider: 'mcp',
        connectionId: 'fixture',
        projectId: 'native-studio',
        workspaceId: 'fixture'
      }
    }
  ]
  const portal = await startMemberServer({
    env: {
      MEMBER_PORTAL_INTERNAL_TOKEN: token,
      MEMBER_PORTAL_STATE_DIRECTORY: directory,
      NESTERAI_CAPABILITIES: 'development'
    },
    port: 0,
    clients: {
      projects: async () => projects,
      allowedProjects: async (member) =>
        permitted
          ? projects.filter((project) => member.projectIds.includes(project.id))
          : [],
      coordinator: async (path, body, { authorize } = {}) => {
        await authorize?.()
        calls.push({ path, body })
        return { linked: true }
      }
    }
  })
  t.after(async () => {
    await portal.close()
    await rm(directory, { recursive: true, force: true })
  })
  const operator = async (path, body) => {
    const r = await fetch(portal.origin + '/api/operator' + path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body)
    })
    return { status: r.status, body: await r.json() }
  }
  const invitation = await operator('/invitations', {
    email: 'owner@example.test',
    projectIds: ['studio'],
    expiresInHours: 24
  })
  assert.equal(invitation.status, 201)
  const inviteToken = new URLSearchParams(
      new URL(invitation.body.inviteUrl).hash.slice(1)
    ).get('invite'),
    sessionResponse = await fetch(portal.origin + '/api/member/session', {
      method: 'POST',
      headers: { origin: portal.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ inviteToken })
    }),
    session = await sessionResponse.json(),
    cookie = sessionResponse.headers.get('set-cookie').split(';')[0]
  const link = async (csrf, withCookie = true) =>
    fetch(portal.origin + '/api/member/telegram/link', {
      method: 'POST',
      headers: {
        origin: portal.origin,
        'content-type': 'application/json',
        ...(withCookie ? { cookie } : {}),
        ...(csrf ? { 'x-csrf-token': csrf } : {})
      },
      body: JSON.stringify({
        code: 'a'.repeat(40),
        memberId: 'foreign-member',
        email: 'foreign@example.test'
      })
    })
  assert.equal((await link(undefined, false)).status, 401)
  assert.equal((await link(undefined)).status, 403)
  assert.equal(calls.length, 0)
  const response = await link(session.csrfToken)
  assert.equal(response.status, 200)
  assert.equal(calls[0].path, '/v1/telegram/link-member')
  assert.equal(calls[0].body.memberId, session.member.id)
  assert.equal(Object.hasOwn(calls[0].body, 'email'), false)
  const proof = await operator('/telegram-identity', {
    memberId: session.member.id
  })
  assert.equal(proof.status, 200)
  assert.deepEqual(proof.body.member.projectIds, ['studio'])
  assert.equal(proof.body.member.email, 'owner@example.test')
  permitted = false
  assert.deepEqual(
    (await operator('/telegram-identity', { memberId: session.member.id })).body
      .member.projectIds,
    []
  )
  await operator(
    '/invitations/' + invitation.body.invitation.id + '/revoke',
    {}
  )
  assert.equal((await link(session.csrfToken)).status, 401)
  assert.equal(
    (await operator('/telegram-identity', { memberId: session.member.id }))
      .status,
    403
  )
})
