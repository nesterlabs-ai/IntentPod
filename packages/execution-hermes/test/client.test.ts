import { createServer, type Server, type RequestListener } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Assignment, ProjectBinding } from '@nester/delivery'
import { HermesExecutionAdapter } from '../src/index.js'

const servers: Server[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))) })
async function fixture(handler: RequestListener) {
  const server = createServer(handler); servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
describe('Hermes bridge HTTP adapter', () => {
  it('preserves assignment identity across HTTP submission, lookup and status', async () => {
    const requests: Array<{ method?: string; path?: string; authorization?: string; body: unknown }> = []
    const baseUrl = await fixture(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ assignmentId: 'assignment/1', externalTaskId: 't_one', state: req.url?.includes('/status?') ? 'running' : 'queued' }))
    })
    const adapter = new HermesExecutionAdapter({ baseUrl, token: 's'.repeat(32) })
    const assignment = { id: 'assignment/1', projectId: 'p' } as Assignment
    expect(await adapter.submit(assignment)).toMatchObject({ assignmentId: assignment.id, externalTaskId: 't_one' })
    await adapter.find(assignment.id)
    expect((await adapter.status({ assignmentId: assignment.id, externalTaskId: 't_one' })).state).toBe('running')
    expect(requests[0].body).toEqual(assignment)
    expect(requests.every((request) => request.authorization === `Bearer ${'s'.repeat(32)}`)).toBe(true)
    expect(requests[1].path).toBe('/v1/assignments/assignment%2F1')
  })
  it('rejects an unrelated result instead of attaching it to another task', async () => {
    const baseUrl = await fixture((_req, res) => res.end(JSON.stringify({ assignmentId: 'wrong', externalTaskId: 't_wrong', state: 'queued' })))
    const adapter = new HermesExecutionAdapter({ baseUrl, token: 's'.repeat(32) })
    await expect(adapter.find('expected')).rejects.toMatchObject({ code: 'invalid_bridge_response' })
  })
  it('reports uncertain delivery on an HTTP timeout without creating a replacement identity', async () => {
    const baseUrl = await fixture((_req, _res) => {})
    const adapter = new HermesExecutionAdapter({ baseUrl, token: 's'.repeat(32), timeoutMs: 10 })
    await expect(adapter.submit({ id: 'stable' } as Assignment)).rejects.toMatchObject({ code: 'bridge_unavailable' })
  })
  it('passes unknown cancellation outcomes to the coordinator without inventing success', async () => {
    const baseUrl = await fixture((_req, res) => res.end(JSON.stringify({ state: 'pending' })))
    const adapter = new HermesExecutionAdapter({ baseUrl, token: 's'.repeat(32) })
    expect(await adapter.control({ assignmentId: 'a', externalTaskId: 't', action: 'cancel', reason: 'scope changed' })).toEqual({ state: 'pending' })
  })
  it('resolves only the configured project base to a full immutable commit', async () => {
    const revision = 'a'.repeat(40)
    const baseUrl = await fixture((req, res) => {
      expect(req.url).toBe('/v1/projects/example/base')
      res.end(JSON.stringify({ projectId: 'example', baseRevision: revision }))
    })
    const adapter = new HermesExecutionAdapter({ baseUrl, token: 's'.repeat(32) })
    expect(await adapter.resolveBase({ id: 'example' } as ProjectBinding)).toBe(revision)
  })
})
