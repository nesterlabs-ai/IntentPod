import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startSetupServer } from '../server.mjs'

const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url))
const operatorToken = 'fixture-member-operator-token-that-is-private'
const providerSecret = 'fixture-existing-provider-secret'
const previousSlackToken = 'xoxb-fixture-previous-private-token'
const stagedSlackToken = 'xoxb-fixture-staged-private-token'
const inviteToken = 'fixture-invitation-displayed-once'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'setup-member-management-'))
  const requests = [], probes = []
  const state = { mode: 'normal', probeStatus: 'connected', installation: { configured: true, installation: { accessToken: stagedSlackToken, teamId: 'TCONFIGURED', appId: 'AAPP', botUserId: 'UBOT' } }, invitations: [] }
  const upstream = createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += String(part)
    const body = text ? JSON.parse(text) : undefined
    requests.push({ path: request.url, method: request.method, headers: request.headers, body })
    const send = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
    if (state.mode === 'unavailable') return send({ message: 'Synthetic member portal unavailable.' }, 503)
    if (state.mode === 'redirect') { response.writeHead(302, { location: '/redirect-target' }).end(); return }
    if (state.mode === 'oversized') return send({ message: 'x'.repeat(1_000_001) })
    if (request.url === '/api/operator/state') return send({ invitations: state.invitations, requests: [], projects: [{ id: 'pilot', name: 'Pilot' }], reflectedInternalToken: operatorToken, reflectedProviderValue: providerSecret })
    if (request.url === '/api/operator/invitations') {
      const invitation = { id: 'invite-one', email: body.email, projectIds: body.projectIds, expiresAt: '2026-12-01T00:00:00Z' }
      state.invitations.push(invitation)
      return send({ invitation, inviteUrl: `https://members.example.test/members#invite=${inviteToken}`, reflectedInternalToken: operatorToken, reflectedProviderValue: providerSecret }, 201)
    }
    if (request.url === '/api/operator/slack/installation') return send(state.installation)
    if (request.url === '/api/operator/invitations/invite-one/revoke') return send({ invitation: { ...state.invitations[0], revokedAt: new Date().toISOString() } })
    if (request.url === '/api/operator/requests/request-one/status') return send({ request: { id: 'request-one', ...body } })
    return send({ error: 'not_found' }, 404)
  })
  await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', () => { upstream.off('error', reject); resolve() }) })
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`
  let server
  try {
    server = await startSetupServer({ sourceRoot, configDirectory: directory, port: 0, integrations: {
      attendeeGuidance: () => ({}),
      async probeIntegration(kind, env) {
        assert.equal(kind, 'slack')
        probes.push({ token: env.SLACK_BOT_TOKEN, teamId: env.SLACK_TEAM_ID, appId: env.SLACK_APP_ID, botUserId: env.SLACK_BOT_USER_ID })
        return { kind, status: state.probeStatus, message: 'Synthetic Slack HTTP-boundary probe result.' }
      }
    } })
    await server.store.saveEnvPatch({ MEMBER_PORTAL_INTERNAL_URL: upstreamOrigin, MEMBER_PORTAL_INTERNAL_TOKEN: operatorToken, OPENAI_API_KEY: providerSecret, SLACK_TEAM_ID: 'TCONFIGURED', SLACK_BOT_TOKEN: previousSlackToken })
    const origin = new URL(server.url).origin, token = new URLSearchParams(new URL(server.url).hash.slice(1)).get('token')
    const response = await fetch(`${origin}/api/setup/session`, { method: 'POST', headers: { origin, authorization: `Bearer ${token}` } })
    assert.equal(response.status, 200)
    const session = await response.json(), cookie = response.headers.get('set-cookie').split(';')[0]
    const api = async (path, body, overrides = {}) => {
      const response = await fetch(`${origin}/api/setup${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, ...(body === undefined ? {} : { origin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' }), ...overrides }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const data = await response.json()
      return { response, data }
    }
    return { server, state, api, origin, cookie, directory, upstreamOrigin, requests, probes, async close() { await server.close(); upstream.closeAllConnections(); await new Promise((resolve) => upstream.close(resolve)); await rm(directory, { recursive: true, force: true }) } }
  } catch (error) { await server?.close(); upstream.closeAllConnections(); await new Promise((resolve) => upstream.close(resolve)); await rm(directory, { recursive: true, force: true }); throw error }
}

const noPrivateCredentials = (value) => { const rendered = JSON.stringify(value); for (const secret of [operatorToken, providerSecret, previousSlackToken, stagedSlackToken]) assert.equal(rendered.includes(secret), false, 'Private credentials must not be returned by the setup API') }

test('member-management proxy requires the operator session, origin and CSRF before contacting the private portal', async () => {
  const f = await fixture()
  try {
    for (const [path, method] of [['/members/state', 'GET'], ['/members/invitations', 'POST'], ['/members/slack/apply', 'POST']]) {
      const response = await fetch(`${f.origin}/api/setup${path}`, { method, headers: { origin: f.origin, cookie: 'nesterai_member_fixture=member-session', 'x-csrf-token': 'member-csrf', 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) })
      assert.equal(response.status, 401)
    }
    assert.equal((await f.api('/members/invitations', {}, { 'x-csrf-token': '' })).response.status, 403)
    assert.equal((await f.api('/members/invitations', {}, { origin: 'https://member.example.test' })).response.status, 403)
    assert.equal(f.requests.length, 0)
  } finally { await f.close() }
})

test('operator invitation creation uses private upstream identity and exposes the invitation only in its create response', async () => {
  const f = await fixture()
  try {
    const body = { email: 'member@example.test', projectIds: ['pilot'], expiresInHours: 24 }
    const created = await f.api('/members/invitations', body, { authorization: 'Bearer untrusted-caller-value', 'x-forwarded-host': 'member.example.test' })
    assert.equal(created.response.status, 200)
    assert.equal(created.data.inviteUrl, `https://members.example.test/members#invite=${inviteToken}`)
    noPrivateCredentials(created.data)
    const forwarded = f.requests[0]
    assert.equal(forwarded.path, '/api/operator/invitations')
    assert.deepEqual(forwarded.body, body)
    assert.equal(forwarded.headers.authorization, `Bearer ${operatorToken}`)
    assert.equal(forwarded.headers.origin, undefined)
    assert.equal(forwarded.headers.cookie, undefined)
    assert.equal(forwarded.headers['x-forwarded-host'], undefined)
    assert.equal(forwarded.headers.host, new URL(f.upstreamOrigin).host)
    assert.notEqual(forwarded.headers.host, new URL(f.origin).host)
    const state = await f.api('/members/state')
    assert.equal(state.data.available, true)
    assert.equal(state.data.invitations.length, 1)
    assert.equal(JSON.stringify(state.data).includes(inviteToken), false)
    noPrivateCredentials(state.data)
    assert.equal((await f.api('/members/invitations/invite-one/revoke', {})).response.status, 200)
    const request = await f.api('/members/requests/request-one/status', { status: 'awaiting_provider_approval' })
    assert.equal(request.response.status, 200)
    assert.equal(f.requests.at(-1).body.status, 'awaiting_admin')
  } finally { await f.close() }
})

test('member management reports an unavailable upstream and rejects redirects and oversized private responses safely', async () => {
  const f = await fixture()
  try {
    for (const mode of ['unavailable', 'redirect', 'oversized']) {
      f.state.mode = mode
      const response = await f.api('/members/state')
      assert.equal(response.response.status, 200)
      assert.equal(response.data.available, false)
      assert.equal(typeof response.data.message, 'string')
      noPrivateCredentials(response.data)
    }
    assert.equal(f.requests.some((request) => request.path === '/redirect-target'), false)
  } finally { await f.close() }
})

test('Slack staging cannot apply a missing, foreign-workspace, rotating or unverified installation', async () => {
  const f = await fixture()
  try {
    const original = await readFile(join(f.directory, '.env'), 'utf8')
    const staged = { accessToken: stagedSlackToken, teamId: 'TCONFIGURED', appId: 'AAPP', botUserId: 'UBOT' }
    for (const [installation, expectedError] of [
      [{ configured: false }, 'slack_installation_missing'],
      [{ configured: true, installation: { ...staged, teamId: 'TOTHER' } }, 'slack_workspace_mismatch'],
      [{ configured: true, installation: { ...staged, expiresAt: Date.now() + 60000 } }, 'slack_rotation_unsupported'],
      [{ configured: true, installation: { ...staged, refreshToken: 'fixture-private-rotation-token' } }, 'slack_rotation_unsupported']
    ]) {
      f.state.installation = installation
      const response = await f.api('/members/slack/apply', {})
      assert.equal(response.response.status, 409)
      assert.equal(response.data.error, expectedError)
      noPrivateCredentials(response.data)
      assert.equal(await readFile(join(f.directory, '.env'), 'utf8'), original)
    }
    assert.equal(f.probes.length, 0)
    f.state.installation = { configured: true, installation: staged }; f.state.probeStatus = 'error'
    const failed = await f.api('/members/slack/apply', {})
    assert.equal(failed.response.status, 409)
    assert.equal(failed.data.error, 'slack_connection_unverified')
    assert.equal(f.probes.length, 1)
    assert.equal(await readFile(join(f.directory, '.env'), 'utf8'), original)
  } finally { await f.close() }
})

test('Slack staging applies only freshly verified matching credentials to the private environment and requires redeployment', async () => {
  const f = await fixture()
  try {
    const applied = await f.api('/members/slack/apply', {})
    assert.equal(applied.response.status, 200)
    assert.equal(applied.data.saved, true)
    assert.equal(applied.data.requiresRedeploy, true)
    assert.equal(applied.data.teamId, 'TCONFIGURED')
    noPrivateCredentials(applied.data)
    assert.deepEqual(f.probes, [{ token: stagedSlackToken, teamId: 'TCONFIGURED', appId: 'AAPP', botUserId: 'UBOT' }])
    const { env } = await f.server.store.load()
    assert.equal(env.SLACK_BOT_TOKEN === stagedSlackToken, true)
    assert.equal(env.SLACK_TEAM_ID, 'TCONFIGURED')
    assert.equal(env.SLACK_APP_ID, 'AAPP')
    assert.equal(env.SLACK_BOT_USER_ID, 'UBOT')
    assert.equal(env.OPENAI_API_KEY === providerSecret, true)
    assert.equal((await stat(join(f.directory, '.env'))).mode & 0o777, 0o600)
    const publicState = await f.api('/state')
    assert.equal(publicState.data.config.secrets.SLACK_BOT_TOKEN, true)
    noPrivateCredentials(publicState.data)
  } finally { await f.close() }
})
