import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { startSetupServer } from '../server.mjs'
import { coordinatorRequest } from '../lib/coordinator.mjs'

test('shared Telegram setup requests are installation protected, ready actions need CSRF and cannot grant arbitrary identity', async (t) => {
  const directory = await mkdtemp(
      join(tmpdir(), 'intentpod-telegram-requests-')
    ),
    calls = [],
    id = 'a'.repeat(24)
  const server = await startSetupServer({
    sourceRoot: resolve(import.meta.dirname, '../../..'),
    configDirectory: directory,
    port: 0,
    coordinatorFetchClient: async (url, init) => {
      calls.push({ url, init })
      return Response.json(
        init.method === 'GET'
          ? {
              requests: [
                {
                  id,
                  title: 'Shared website draft',
                  summary: 'Only deliberately shared setup context.',
                  chatId: '101',
                  status: 'pending'
                }
              ]
            }
          : { ready: true }
      )
    }
  })
  t.after(async () => {
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })
  const launch = new URL(server.url),
    origin = launch.origin
  assert.equal(
    (
      await fetch(
        origin + '/api/setup/communications/telegram/project-requests'
      )
    ).status,
    401
  )
  assert.equal(calls.length, 0)
  const login = await fetch(origin + '/api/setup/session', {
      method: 'POST',
      headers: {
        origin,
        authorization:
          'Bearer ' + new URLSearchParams(launch.hash.slice(1)).get('token')
      }
    }),
    session = await login.json(),
    cookie = login.headers.get('set-cookie').split(';')[0]
  const requests = await fetch(
    origin + '/api/setup/communications/telegram/project-requests',
    { headers: { cookie } }
  )
  assert.equal(requests.status, 200)
  assert.equal((await requests.json()).requests[0].id, id)
  const ready = async (csrf, body) =>
    fetch(
      origin +
        '/api/setup/communications/telegram/project-requests/' +
        id +
        '/ready',
      {
        method: 'POST',
        headers: {
          origin,
          cookie,
          'content-type': 'application/json',
          ...(csrf ? { 'x-csrf-token': session.csrfToken } : {})
        },
        body: JSON.stringify(body)
      }
    )
  assert.equal((await ready(false, { projectId: 'studio' })).status, 403)
  assert.equal(calls.length, 1)
  assert.equal(
    (await ready(true, { projectId: 'studio', memberId: 'forged' })).status,
    400
  )
  assert.equal(calls.length, 1)
  assert.equal((await ready(true, { projectId: 'studio' })).status, 200)
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(calls[1].init.body).projectId, 'studio')
  await assert.rejects(
    coordinatorRequest({}, '/v1/telegram/link-member', { memberId: 'forged' }),
    { code: 'invalid_coordinator_route' }
  )
})
