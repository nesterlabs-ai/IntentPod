import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeetingTranscript } from '@nester/core'

import { createMemberProjectLinkBoundary, parseMemberMeetingProjectLink } from '../src/member-project-link.js'
import { FileBindingStore } from '../src/project-binding.js'
import { createProjectLinkingRuntime } from '../src/project-link-runtime.js'
import { ProjectRegistry } from '../src/project-resolution.js'
import { createMeetingIngestService, createPipelineWriter } from '../src/service.js'

const eventId = `member-meeting:${'a'.repeat(64)}`
const input = { eventId, projectId: 'native-one', email: 'member@example.test' }
const token = 'separate-member-portal-test-token'
const stops: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop() })
const logger = { info: () => undefined, error: () => undefined }

const registry = () => ProjectRegistry.fromEntries(['one', 'two'].map((id) => ({ projectId: `native-${id}`, identifier: id.toUpperCase(), name: `Project ${id}`, teamspaceId: `teamspace-${id}`, parentDocumentId: `parent-${id}`, aliases: [], clientDomains: [], status: 'confirmed' as const, provenance: { source: 'huly-tracker', evidenceId: `native-${id}` } })))
async function startServer(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
  stops.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing_address')
  return `http://127.0.0.1:${address.port}`
}
async function fixture(options: { authorityDelay?: number; timeoutMs?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'member-meeting-link-'))
  const projectsFile = join(directory, 'projects.json'), bindingsFile = join(directory, 'bindings.json')
  const configured = ['one', 'two'].map((id) => ({ id: `logical-${id}`, board: { provider: 'huly', workspaceId: 'workspace', projectId: `native-${id}` } }))
  await writeFile(projectsFile, JSON.stringify({ projects: configured }))
  const env: NodeJS.ProcessEnv = { MEMBER_MEETINGS_ONLY: 'true', MEMBER_PORTAL_INTERNAL_TOKEN: token, PROJECT_REGISTRY_FILE: join(directory, 'registry.json'), PROJECT_BINDINGS_FILE: bindingsFile, PROJECT_UNRESOLVED_FILE: join(directory, 'unresolved.json'), PROJECT_REGISTRY_REFRESH_MS: '0' }
  const runtime = await createProjectLinkingRuntime(env, { registrySource: { load: async () => registry() } })
  if (!runtime) throw new Error('runtime_missing')
  stops.push(() => runtime.stop())
  const calls: Array<{ email: string }> = []
  let membership: unknown = { found: true, projectIds: ['native-one', 'native-two'] }, authorityStatus = 200
  const authority = await startServer(createServer(async (request, response) => {
    if (request.url !== '/v1/membership' || request.method !== 'POST' || request.headers.authorization !== 'Bearer authority-test-token') { response.writeHead(401).end(); return }
    let text = ''; for await (const part of request) text += String(part)
    calls.push(JSON.parse(text))
    if (options.authorityDelay) await new Promise((resolve) => setTimeout(resolve, options.authorityDelay))
    response.writeHead(authorityStatus, { 'content-type': 'application/json' }).end(JSON.stringify(membership))
  }))
  Object.assign(env, { KNOWLEDGE_AUTHORITY_URL: authority, KNOWLEDGE_AUTHORITY_SECRET: 'authority-test-token', COORDINATOR_PROJECTS_FILE: projectsFile, HULY_WORKSPACE: 'workspace' })
  const boundary = createMemberProjectLinkBoundary({ token, authorityUrl: authority, authoritySecret: 'authority-test-token', projectsFile, workspaceId: 'workspace', registry: runtime.registry, confirm: (value) => runtime.confirmMemberMeeting(value), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) })
  const service = createMeetingIngestService({ webhookSecret: 'webhook-test', internalToken: 'legacy-slack-test-token', host: '127.0.0.1', port: 0, pollIntervalMs: 0, maxBodyBytes: 32_768 }, { handleWebhook: vi.fn(), pollEndedBots: vi.fn() }, logger, undefined, undefined, undefined, undefined, undefined, undefined, boundary)
  const address = await service.start(); stops.push(() => service.stop())
  const post = (body: unknown, authorization: string | undefined = `Bearer ${token}`) => fetch(`${address}/internal/member-project-link`, { method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  return { runtime, env, projectsFile, bindingsFile, configured, boundary, post, calls, setMembership(value: unknown, status = 200) { membership = value; authorityStatus = status } }
}

describe('explicit member meeting project link', () => {
  it('validates the exact narrow request and never accepts project names or forged Slack identities', () => {
    expect(parseMemberMeetingProjectLink({ ...input, email: 'Member@Example.Test' })).toEqual(input)
    for (const value of [{ ...input, identifier: 'ONE' }, { ...input, projectName: 'One' }, { ...input, slackUserId: 'UADMIN' }, { ...input, eventId: 'calendar-event' }, { ...input, eventId: `member-meeting:${'a'.repeat(65)}` }, { ...input, email: 'invalid' }]) expect(() => parseMemberMeetingProjectLink(value)).toThrow('invalid_member_project_link')
  })

  it('authenticates with the portal bearer only and derives durable project labels from the same runtime registry', async () => {
    const f = await fixture()
    expect((await f.post(input, '')).status).toBe(401)
    expect((await f.post(input, 'Bearer legacy-slack-test-token')).status).toBe(401)
    expect(f.calls).toHaveLength(0)
    const response = await f.post({ ...input, email: 'Member@Example.Test' })
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ accepted: true, changed: true })
    expect(f.calls).toEqual([{ email: 'member@example.test' }])
    const saved = await new FileBindingStore(f.bindingsFile).get(`event:${eventId}`)
    expect(saved).toMatchObject({ projectId: 'native-one', projectIdentifier: 'ONE', projectName: 'Project one', source: 'human', confirmedBy: 'member:member@example.test', interactionId: eventId })
    expect(Number.isFinite(Date.parse(saved?.confirmedAt ?? ''))).toBe(true)
    expect((await stat(f.bindingsFile)).mode & 0o777).toBe(0o600)
  })

  it('rechecks membership even for a retry and preserves the immutable project and member after restart', async () => {
    const f = await fixture()
    expect((await f.post(input)).status).toBe(200)
    const before = await readFile(f.bindingsFile, 'utf8')
    expect(await (await f.post(input)).json()).toMatchObject({ duplicate: true, changed: false })
    f.setMembership({ found: true, projectIds: [] })
    expect((await f.post(input)).status).toBe(403)
    f.setMembership({ found: true, projectIds: ['native-one', 'native-two'] })
    expect((await f.post({ ...input, projectId: 'native-two' })).status).toBe(409)
    expect((await f.post({ ...input, email: 'another@example.test' })).status).toBe(409)
    expect(await readFile(f.bindingsFile, 'utf8')).toBe(before)
    const restarted = await createProjectLinkingRuntime(f.env, { registrySource: { load: async () => registry() } })
    stops.push(() => restarted?.stop())
    expect(await restarted?.confirmMemberMeeting(input)).toMatchObject({ duplicate: true, changed: false })
    expect(f.calls).toHaveLength(5)
  })

  it('serializes competing member confirmations without overwriting the first confirmed identity', async () => {
    const f = await fixture()
    const results = await Promise.all([f.post(input), f.post({ ...input, email: 'other@example.test' })])
    expect(results.map((value) => value.status).sort()).toEqual([200, 409])
    const saved = await new FileBindingStore(f.bindingsFile).get(`event:${eventId}`)
    expect(['member:member@example.test', 'member:other@example.test']).toContain(saved?.confirmedBy)
  })

  it('fails closed on authority failures, malformed responses, removed configuration and unavailable project filing', async () => {
    const f = await fixture()
    f.setMembership({ found: true, projectIds: ['native-one'] }, 503)
    expect((await f.post(input)).status).toBe(503)
    f.setMembership({ found: true, projectIds: 'native-one' })
    expect((await f.post(input)).status).toBe(503)
    f.setMembership({ found: false, projectIds: [] })
    expect((await f.post(input)).status).toBe(403)
    f.setMembership({ found: true, projectIds: ['native-one'] })
    await writeFile(f.projectsFile, JSON.stringify({ projects: [] }))
    expect((await f.post(input)).status).toBe(403)
    await writeFile(f.projectsFile, JSON.stringify({ projects: [{ ...f.configured[0], board: { ...f.configured[0]?.board, workspaceId: 'other-workspace' } }] }))
    expect((await f.post(input)).status).toBe(403)
    await writeFile(f.projectsFile, '{invalid')
    expect((await f.post(input)).status).toBe(503)
    await writeFile(f.projectsFile, JSON.stringify({ projects: f.configured }))
    f.runtime.registry.replace(ProjectRegistry.fromEntries([]))
    expect((await f.post(input)).status).toBe(503)
    expect(await new FileBindingStore(f.bindingsFile).all()).toEqual({})
  })

  it('bounds the authority call and HTTP JSON before any write', async () => {
    const f = await fixture({ timeoutMs: 5, authorityDelay: 50 })
    expect((await f.post(input)).status).toBe(503)
    const before = f.calls.length
    expect((await f.post('{broken')).status).toBe(400)
    expect((await f.post({ ...input, projectName: 'client cannot choose label' })).status).toBe(400)
    expect((await f.post('x'.repeat(9000))).status).toBe(413)
    expect(f.calls).toHaveLength(before)
    expect(await new FileBindingStore(f.bindingsFile).all()).toEqual({})
  })

  it('leaves the route unavailable when the authenticated membership boundary was not configured', async () => {
    const service = createMeetingIngestService({ webhookSecret: 'webhook-test', host: '127.0.0.1', port: 0, pollIntervalMs: 0, maxBodyBytes: 1024 }, { handleWebhook: vi.fn(), pollEndedBots: vi.fn() }, logger)
    const address = await service.start(); stops.push(() => service.stop())
    const response = await fetch(`${address}/internal/member-project-link`, { method: 'POST', body: JSON.stringify(input) })
    expect(response.status).toBe(503)
  })

  it('routes only a preconfirmed member occurrence without any Slack account and keeps title guesses unlinked', async () => {
    const f = await fixture()
    expect(f.runtime.authorizedSlackUserIds).toEqual([])
    expect((await f.post(input)).status).toBe(200)
    const write = vi.fn().mockResolvedValue('written-document')
    const pipeline = createPipelineWriter({ write }, undefined, logger, f.runtime.coordinator)
    const meeting: MeetingTranscript = { id: 'attendee-one', source: 'zoom', topic: '[ONE] Planning', start: new Date().toISOString(), end: new Date().toISOString(), participants: [], utterances: [], projectLink: { eventId, icalUid: 'provider-recurrence-cannot-override-explicit-event', attendees: [] } }
    await pipeline.write(meeting)
    expect(write.mock.calls[0]?.[2]).toMatchObject({ confidence: 'confirmed', project: { projectId: 'native-one', identifier: 'ONE', teamspaceId: 'teamspace-one' } })
    await pipeline.write({ ...meeting, id: 'unconfirmed-bot', projectLink: { eventId: `member-meeting:${'b'.repeat(64)}`, attendees: [] } })
    expect(write.mock.calls[1]?.[2]).toMatchObject({ confidence: 'unlinked' })
    expect(write.mock.calls[1]?.[2]).not.toHaveProperty('project')
    const { projectLink: _projectLink, ...adhoc } = meeting
    await pipeline.write({ ...adhoc, id: 'ad-hoc-bot' })
    expect(write.mock.calls[2]?.[2]?.project).toBeUndefined()
  })

  it('keeps legacy linking startup strict when member-only mode is absent', async () => {
    await expect(createProjectLinkingRuntime({ PROJECT_REGISTRY_FILE: '/unused' })).rejects.toThrow('SLACK_CONNECTOR_INTERNAL_URL, INTERNAL_API_TOKEN and PROJECT_REGISTRY_FILE are required together')
  })

  it('rechecks the confirmed member at capture time and blocks every write after access or authority is lost', async () => {
    const f = await fixture()
    expect((await f.post(input)).status).toBe(200)
    const saved = await readFile(f.bindingsFile, 'utf8')
    const write = vi.fn().mockResolvedValue('written-document')
    const pipeline = createPipelineWriter({ write }, undefined, logger, f.runtime.coordinator)
    const meeting: MeetingTranscript = { id: 'scheduled-attendee-bot', source: 'zoom', topic: '[ONE] Scheduled planning', start: new Date().toISOString(), end: new Date().toISOString(), participants: [], utterances: [], projectLink: { eventId, attendees: [] } }
    f.setMembership({ found: true, projectIds: [] })
    await expect(pipeline.write(meeting)).rejects.toThrow('member_project_forbidden')
    f.setMembership({ found: true, projectIds: ['native-one'] }, 503)
    await expect(pipeline.write(meeting)).rejects.toThrow('member_project_membership_unavailable')
    f.setMembership({ found: true, projectIds: ['native-one'] })
    await writeFile(f.projectsFile, JSON.stringify({ projects: [] }))
    await expect(pipeline.write(meeting)).rejects.toThrow('member_project_not_configured')
    await writeFile(f.projectsFile, JSON.stringify({ projects: f.configured }))
    const authority = f.env.KNOWLEDGE_AUTHORITY_URL
    delete f.env.KNOWLEDGE_AUTHORITY_URL
    await expect(pipeline.write(meeting)).rejects.toThrow('member_project_membership_unavailable')
    expect(write).not.toHaveBeenCalled()
    expect(await readFile(f.bindingsFile, 'utf8')).toBe(saved)
    f.env.KNOWLEDGE_AUTHORITY_URL = authority
    await pipeline.write(meeting)
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0]?.[2]).toMatchObject({ confidence: 'confirmed', project: { projectId: 'native-one' } })
  })

  it('atomically persists concurrent binding updates and recovers its queue after a failed write', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'member-link-atomic-')), path = join(directory, 'bindings.json')
    const store = new FileBindingStore(path), binding = { projectId: 'native-one', projectIdentifier: 'ONE', projectName: 'One', source: 'human' as const, confirmedBy: 'member:member@example.test' }
    await writeFile(path, '{corrupt')
    await expect(store.set('event:failed', binding)).rejects.toThrow('invalid_binding_store')
    expect(await readFile(path, 'utf8')).toBe('{corrupt')
    await writeFile(path, '{}')
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.set(`event:${index}`, binding)))
    expect(Object.keys(await store.all())).toHaveLength(20)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})
