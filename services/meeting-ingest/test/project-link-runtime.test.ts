import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { createProjectLinkingRuntime } from '../src/project-link-runtime.js'
import { HulyProjectRegistrySource, ProjectRegistry } from '../src/project-resolution.js'

describe('meeting-ingest project-link startup', () => {
  it('starts from active Tracker projects and teamspaces when no Project Registry Document exists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tracker-runtime-'))
    const findAll = vi.fn(async (objectClass: string) => {
      if (objectClass === 'tracker:class:Project') return [
        { _id: 'project-one', identifier: 'ONE', name: 'Project One', archived: false },
        { _id: 'project-archived', identifier: 'OLD', name: 'Old Project', archived: true }
      ]
      if (objectClass === 'document:class:Teamspace') return [
        { _id: 'teamspace-one', name: ' project one ', archived: false },
        { _id: 'teamspace-archived', name: 'Old Project', archived: true }
      ]
      if (objectClass === 'document:class:Document') return []
      return []
    })
    const runtime = await createProjectLinkingRuntime({
      SLACK_CONNECTOR_INTERNAL_URL: 'http://slack:3100', INTERNAL_API_TOKEN: 'token',
      PROJECT_REGISTRY_FILE: join(directory, 'registry.json'),
      PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS: 'U1'
    }, {
      registrySource: new HulyProjectRegistrySource(async () => ({
        findAll,
        findOne: async () => undefined,
        close: async () => undefined
      }))
    })

    expect(runtime?.registry.all()).toEqual([expect.objectContaining({
      projectId: 'project-one', identifier: 'ONE', name: 'Project One',
      teamspaceId: 'teamspace-one', parentDocumentId: 'document:ids:NoParent', status: 'confirmed'
    })])
    expect(findAll).not.toHaveBeenCalledWith('document:class:Document', expect.anything(), expect.anything())
  })

  it('synchronizes the cache from Huly before constructing the runtime', async () => {
    const cacheFile = join(await mkdtemp(join(tmpdir(), 'registry-runtime-')), 'registry.json')
    const authoritative = ProjectRegistry.fromEntries([{
      projectId: 'p1', identifier: 'ONE', name: 'One', aliases: [], clientDomains: [], status: 'confirmed',
      provenance: { source: 'huly-registry', evidenceId: 'registry:one' }
    }])
    const source = { load: vi.fn().mockResolvedValue(authoritative) }

    const runtime = await createProjectLinkingRuntime({
      SLACK_CONNECTOR_INTERNAL_URL: 'http://slack:3100', INTERNAL_API_TOKEN: 'token',
      PROJECT_REGISTRY_FILE: cacheFile, PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS: 'U1'
    }, { registrySource: source })

    expect(source.load).toHaveBeenCalledOnce()
    expect(runtime?.registry.get('p1')?.status).toBe('confirmed')
    expect(JSON.parse(await readFile(cacheFile, 'utf8'))).toEqual(authoritative.all())
  })

  it('durably hands off every confirmed late refile before clearing unresolved work', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'late-answer-runtime-'))
    const registrySource = new HulyProjectRegistrySource(async () => ({
      findAll: async (objectClass) => objectClass === 'tracker:class:Project'
        ? [{ _id: 'p1', identifier: 'ONE', name: 'One', archived: false }]
        : [{ _id: 'space-one', name: 'One', archived: false }],
      findOne: async () => undefined,
      close: async () => undefined
    }))
    const reference = {
      eventId: 'ce:document:refile-rev-2', workspaceId: 'nester', documentId: 'doc-1', revision: 'rev-2',
      operation: 'update' as const, teamspaceId: 'space-one', projectId: 'p1', occurrenceId: 'mo:nester:occ-1',
      seriesId: 'ms:nester:series-1', observedAt: '2026-08-25T10:31:00.000Z',
      meetingStart: '2026-08-25T10:00:00.000Z', meetingEnd: '2026-08-25T10:30:00.000Z',
      canonicalUrl: 'https://space.example.test/workbench/nester/document/meeting-doc-1'
    }
    const hulyWriter = { refileMeeting: vi.fn().mockResolvedValue(reference) }
    const knowledgeHandoff = { enqueue: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue({ delivered: 1, pending: 0 }) }
    const runtime = await createProjectLinkingRuntime({
      SLACK_CONNECTOR_INTERNAL_URL: 'http://slack:3100', INTERNAL_API_TOKEN: 'token',
      PROJECT_REGISTRY_FILE: join(dir, 'registry.json'), PROJECT_BINDINGS_FILE: join(dir, 'bindings.json'),
      PROJECT_UNRESOLVED_FILE: join(dir, 'unresolved.json'), PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS: 'U1'
    }, { registrySource, hulyWriter, knowledgeHandoff })
    await runtime?.coordinator.recordUnresolved('ical:series-1', 'meeting-1', 2, {
      topic: 'One weekly', start: reference.meetingStart, end: reference.meetingEnd,
      projectLink: { eventId: 'event-1', icalUid: 'series-1', attendees: [] }
    })

    await runtime?.confirmations.answer({
      seriesKey: 'ical:series-1', choice: { projectId: 'p1', identifier: 'ONE', name: 'One' },
      answeredBy: { slackUserId: 'U1' }, interactionId: 'I1'
    }, { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1'] })

    expect(hulyWriter.refileMeeting).toHaveBeenCalledWith('meeting-1', 2, {
      projectId: 'p1', identifier: 'ONE', teamspaceId: 'space-one', parentDocumentId: 'document:ids:NoParent'
    }, expect.objectContaining({ id: 'meeting-1', topic: 'One weekly' }))
    expect(knowledgeHandoff.enqueue).toHaveBeenCalledWith(reference)
    expect(knowledgeHandoff.flush).toHaveBeenCalledOnce()
    expect(JSON.parse(await readFile(join(dir, 'unresolved.json'), 'utf8'))).toEqual({})
  })

  it('retries a failed late refile after restart for the same Slack interaction and clears pending work once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'late-answer-retry-'))
    const env = {
      SLACK_CONNECTOR_INTERNAL_URL: 'http://slack:3100', INTERNAL_API_TOKEN: 'token',
      PROJECT_REGISTRY_FILE: join(dir, 'registry.json'), PROJECT_BINDINGS_FILE: join(dir, 'bindings.json'),
      PROJECT_UNRESOLVED_FILE: join(dir, 'unresolved.json'), PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS: 'U1'
    }
    const registry = ProjectRegistry.fromEntries([{
      projectId: 'p1', identifier: 'ONE', name: 'One', aliases: [], clientDomains: [], status: 'confirmed',
      teamspaceId: 'space-one', parentDocumentId: 'parent-one',
      provenance: { source: 'huly-registry', evidenceId: 'registry:one' }
    }])
    const answer = {
      seriesKey: 'ical:series-1', choice: { projectId: 'p1', identifier: 'ONE', name: 'One' },
      answeredBy: { slackUserId: 'U1' }, interactionId: 'I-retry'
    }
    const policy = { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1'] }
    const failingWriter = { refileMeeting: vi.fn().mockRejectedValueOnce(new Error('transient_huly_failure')) }
    const first = await createProjectLinkingRuntime(env, {
      registrySource: { load: vi.fn().mockResolvedValue(registry) }, hulyWriter: failingWriter
    })
    await first?.coordinator.recordUnresolved('ical:series-1', 'meeting-1', 2)

    await expect(first?.confirmations.answer(answer, policy)).rejects.toThrow('transient_huly_failure')
    expect(JSON.parse(await readFile(env.PROJECT_UNRESOLVED_FILE, 'utf8'))).toHaveProperty('ical:series-1')

    const succeedingWriter = { refileMeeting: vi.fn().mockResolvedValue(undefined) }
    const restarted = await createProjectLinkingRuntime(env, {
      registrySource: { load: vi.fn().mockResolvedValue(registry) }, hulyWriter: succeedingWriter
    })
    await expect(restarted?.confirmations.answer(answer, policy)).resolves.toMatchObject({ duplicate: true, changed: false })
    expect(succeedingWriter.refileMeeting).toHaveBeenCalledOnce()
    expect(JSON.parse(await readFile(env.PROJECT_UNRESOLVED_FILE, 'utf8'))).toEqual({})

    await restarted?.confirmations.answer(answer, policy)
    expect(succeedingWriter.refileMeeting).toHaveBeenCalledOnce()
  })
})
describe('project registry refresh', () => {
  const entry = (projectId: string, identifier: string, name: string, teamspaceId?: string) => ({
    projectId, identifier, name,
    ...(teamspaceId === undefined ? {} : { teamspaceId, parentDocumentId: 'document:ids:NoParent' }),
    aliases: [name], clientDomains: [], status: 'confirmed' as const,
    provenance: { source: 'huly-tracker', evidenceId: projectId }
  })

  // The refresh writes the registry cache to disk, so it settles on real I/O
  // rather than on the timer alone.
  const until = async (condition: () => boolean, deadlineMs = 3000): Promise<void> => {
    const expiry = Date.now() + deadlineMs
    while (!condition()) {
      if (Date.now() > expiry) throw new Error('condition never held')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  const env = (directory: string) => ({
    SLACK_CONNECTOR_INTERNAL_URL: 'http://slack:3100', INTERNAL_API_TOKEN: 'token',
    PROJECT_REGISTRY_FILE: join(directory, 'registry.json'),
    PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS: 'U1',
    PROJECT_REGISTRY_REFRESH_MS: '20'
  })

  it('picks up a project added after startup without a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'registry-refresh-'))
    let projects = [entry('p1', 'ONE', 'One', 't1')]
    const runtime = await createProjectLinkingRuntime(env(directory), {
      registrySource: { load: async () => ProjectRegistry.fromEntries(projects) }
    })
    try {
      expect(runtime?.registry.all().map(({ identifier }) => identifier)).toEqual(['ONE'])

      // A project created in Huly while the service is running.
      projects = [...projects, entry('p2', 'TWO', 'Two', 't2')]
      await until(() => runtime?.registry.all().length === 2)

      expect(runtime?.registry.all().map(({ identifier }) => identifier).sort()).toEqual(['ONE', 'TWO'])
      expect(runtime?.registry.get('p2')?.teamspaceId).toBe('t2')
    } finally { runtime?.stop() }
  })

  it('keeps the last good registry when a refresh read fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'registry-refresh-fail-'))
    let failing = false
    let attempts = 0
    const runtime = await createProjectLinkingRuntime(env(directory), {
      registrySource: {
        load: async () => {
          attempts += 1
          if (failing) throw new Error('huly_read_timeout')
          return ProjectRegistry.fromEntries([entry('p1', 'ONE', 'One', 't1')])
        }
      }
    })
    try {
      failing = true
      const seen = attempts
      await until(() => attempts > seen + 2)

      // A Huly blip must never leave the service with an empty registry.
      expect(runtime?.registry.all().map(({ identifier }) => identifier)).toEqual(['ONE'])
      expect(runtime?.registry.get('p1')?.teamspaceId).toBe('t1')
    } finally { runtime?.stop() }
  })

  it('stops refreshing once the runtime is stopped', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'registry-refresh-stop-'))
    let attempts = 0
    const runtime = await createProjectLinkingRuntime(env(directory), {
      registrySource: { load: async () => { attempts += 1; return ProjectRegistry.fromEntries([entry('p1', 'ONE', 'One', 't1')]) } }
    })
    await until(() => attempts >= 3)
    runtime?.stop()
    const afterStop = attempts
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(attempts).toBe(afterStop)
  })

  it('leaves the registry static when refresh is disabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'registry-refresh-off-'))
    let attempts = 0
    const runtime = await createProjectLinkingRuntime({ ...env(directory), PROJECT_REGISTRY_REFRESH_MS: '0' }, {
      registrySource: { load: async () => { attempts += 1; return ProjectRegistry.fromEntries([entry('p1', 'ONE', 'One', 't1')]) } }
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(attempts).toBe(1)
    runtime?.stop()
  })
})
