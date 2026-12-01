import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  FileProjectRegistryCache,
  HulyProjectRegistrySource,
  ProjectRegistry,
  ProjectRegistrySynchronizer,
  ProjectResolver,
  type ProjectRegistryEntry
} from '../src/project-resolution.js'
import { InMemoryBindingStore } from '../src/project-binding.js'

const projects: ProjectRegistryEntry[] = [
  { projectId: 'p-gma', identifier: 'GMA', name: 'Acme Mobile App', aliases: ['Acme', 'Personlisation'], clientDomains: ['acme.example'], status: 'confirmed', provenance: { source: 'huly-tracker', evidenceId: 'tracker:gma' } },
  { projectId: 'p-phase', identifier: 'PHASE', name: 'HARBOR', aliases: ['Harbor', 'security'], clientDomains: [], status: 'confirmed', provenance: { source: 'huly-tracker', evidenceId: 'tracker:phase' } },
  { projectId: 'p-sec', identifier: 'SEC', name: 'Security', aliases: ['security'], clientDomains: [], status: 'proposed', provenance: { source: 'meeting', evidenceId: 'meeting:sec' } }
]
const event = (overrides: Record<string, unknown> = {}) => ({ id: 'evt-1', icalUid: 'ical-1', title: 'Weekly sync', attendees: [], agenda: '', transcript: '', ...overrides })

function trackerSource(
  projectRows: Array<{ _id: string; [key: string]: unknown }>,
  teamspaceRows: Array<{ _id: string; [key: string]: unknown }>,
  options: { pageSize?: number } = {}
): { source: HulyProjectRegistrySource; findAll: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  const rows = (objectClass: string) => objectClass === 'tracker:class:Project' ? projectRows : teamspaceRows
  const findAll = vi.fn(async (objectClass: string, query: Record<string, unknown>, request?: Record<string, unknown>) => {
    const after = typeof query._id === 'object' && query._id !== null && '$gt' in query._id
      ? String((query._id as { $gt: unknown }).$gt)
      : ''
    return rows(objectClass).filter(({ _id }) => _id > after).slice(0, Number(request?.limit ?? 100))
  })
  const close = vi.fn().mockResolvedValue(undefined)
  return {
    source: new HulyProjectRegistrySource(async () => ({ findAll, findOne: async () => undefined, close }), options),
    findAll,
    close
  }
}

describe('Tracker-native Project Registry', () => {
  it('discovers active projects and unique normalized Teamspaces without reading ordinary Documents', async () => {
    const { source, findAll, close } = trackerSource([
      { _id: 'project-active', identifier: ' GMA ', name: 'Acme Mobile App', archived: false },
      { _id: 'project-old', identifier: 'OLD', name: 'Old', archived: true }
    ], [
      { _id: 'team-active', name: '  acme mobile app ', archived: false },
      { _id: 'team-old', name: 'Old', archived: true }
    ])

    await expect(source.load()).resolves.toSatisfy((registry: ProjectRegistry) => {
      expect(registry.all()).toEqual([{
        projectId: 'project-active', identifier: 'GMA', name: 'Acme Mobile App',
        teamspaceId: 'team-active', parentDocumentId: 'document:ids:NoParent',
        aliases: ['Acme Mobile App'], clientDomains: [], status: 'confirmed',
        provenance: { source: 'huly-tracker', evidenceId: 'tracker-project:project-active' }
      }])
      return true
    })
    expect(findAll).toHaveBeenCalledWith('tracker:class:Project', { archived: false }, { limit: 100, sort: { _id: 1 } })
    expect(findAll).toHaveBeenCalledWith('document:class:Teamspace', { archived: false }, { limit: 100, sort: { _id: 1 } })
    expect(findAll.mock.calls.some(([objectClass]) => objectClass === 'document:class:Document')).toBe(false)
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    ['no active project', [], [{ _id: 'team-one', name: 'One', archived: false }], 'active_huly_projects_not_found'],
    ['duplicate normalized project identifier', [
      { _id: 'project-one', identifier: 'ONE', name: 'One', archived: false },
      { _id: 'project-two', identifier: ' one ', name: 'Two', archived: false }
    ], [
      { _id: 'team-one', name: 'One', archived: false }, { _id: 'team-two', name: 'Two', archived: false }
    ], 'invalid_huly_project']
  ])('fails closed on %s', async (_case, projectRows, teamspaceRows, error) => {
    await expect(trackerSource(projectRows, teamspaceRows).source.load()).rejects.toThrow(error)
  })

  it.each([
    ['no Teamspace matches the project', [] as Array<{ _id: string; [key: string]: unknown }>],
    ['two Teamspaces match the project', [
      { _id: 'team-one-a', name: 'One', archived: false }, { _id: 'team-one-b', name: ' one ', archived: false }
    ]]
  ])('keeps the project resolvable but unrouted when %s', async (_case, teamspaceRows) => {
    // Refusing to start over a workspace edit turned an added project into an
    // outage at the next restart; an unrouted project degrades to the Meetings
    // teamspace instead, and is never guessed into a candidate teamspace.
    const registry = await trackerSource(
      [{ _id: 'project-one', identifier: 'ONE', name: 'One', archived: false }], teamspaceRows
    ).source.load()

    expect(registry.all()).toEqual([expect.objectContaining({
      projectId: 'project-one', identifier: 'ONE', name: 'One', status: 'confirmed'
    })])
    expect(registry.get('project-one')?.teamspaceId).toBeUndefined()
    expect(registry.get('project-one')?.parentDocumentId).toBeUndefined()
  })

  it('still routes the projects that do have exactly one Teamspace', async () => {
    const registry = await trackerSource([
      { _id: 'project-one', identifier: 'ONE', name: 'One', archived: false },
      { _id: 'project-two', identifier: 'TWO', name: 'Two', archived: false }
    ], [{ _id: 'team-one', name: 'One', archived: false }]).source.load()

    expect(registry.get('project-one')?.teamspaceId).toBe('team-one')
    expect(registry.get('project-two')?.teamspaceId).toBeUndefined()
  })

  it('paginates both aggregate classes deterministically', async () => {
    const { source, findAll } = trackerSource([
      { _id: 'project-a', identifier: 'A', name: 'Alpha', archived: false },
      { _id: 'project-b', identifier: 'B', name: 'Beta', archived: false }
    ], [
      { _id: 'team-a', name: 'Alpha', archived: false },
      { _id: 'team-b', name: 'Beta', archived: false }
    ], { pageSize: 1 })

    await expect(source.load()).resolves.toSatisfy((registry: ProjectRegistry) => registry.all().length === 2)
    expect(findAll).toHaveBeenCalledWith('tracker:class:Project', { archived: false, _id: { $gt: 'project-a' } }, { limit: 1, sort: { _id: 1 } })
    expect(findAll).toHaveBeenCalledWith('document:class:Teamspace', { archived: false, _id: { $gt: 'team-a' } }, { limit: 1, sort: { _id: 1 } })
  })

  it('persists the rebuildable cache atomically across restart and fails closed on corruption', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'registry-cache-'))
    const path = join(directory, 'project-registry.json')
    const cache = new FileProjectRegistryCache(path)
    await cache.save(ProjectRegistry.fromEntries(projects))
    expect((await new FileProjectRegistryCache(path).load()).get('p-gma')).toMatchObject({ identifier: 'GMA' })
    expect((await readdir(directory)).filter((name) => name.includes('.tmp-'))).toEqual([])
    await writeFile(path, '{broken', 'utf8')
    await expect(new FileProjectRegistryCache(path).load()).rejects.toThrow('invalid_project_registry_cache')
  })

  it('rebuilds the cache from Tracker aggregates while preserving authoritative confirmed rows', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'project-registry-sync-')), 'registry.json')
    const source = { load: vi.fn().mockResolvedValue(ProjectRegistry.fromEntries(projects)) }
    const rebuilt = await new ProjectRegistrySynchronizer(source, new FileProjectRegistryCache(path)).synchronize([{
      ...projects[0]!, name: 'Bot guessed wrong', status: 'proposed'
    }])
    expect(rebuilt.get('p-gma')?.name).toBe('Acme Mobile App')
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(rebuilt.all())
  })
})

describe('six-layer project resolution cascade', () => {
  it('uses confirmed series binding before every other signal', async () => {
    const bindings = new InMemoryBindingStore()
    await bindings.set('ical:ical-1', { projectId: 'p-phase', projectIdentifier: 'PHASE', projectName: 'HARBOR', source: 'human', confirmedBy: 'U1', confirmedAt: '2026-08-13T00:00:00.000Z' })
    const result = await new ProjectResolver(ProjectRegistry.fromEntries(projects), bindings).resolve(event({ title: '[GMA] Acme' }))
    expect(result).toMatchObject({ state: 'matched', layer: 1, project: { projectId: 'p-phase' }, needsConfirmation: false })
  })

  it('treats a confirmed not-project binding as settled rather than asking again', async () => {
    const bindings = new InMemoryBindingStore()
    await bindings.set('ical:ical-1', { projectId: null, projectIdentifier: null, projectName: null, source: 'human', confirmedBy: 'U1', confirmedAt: '2026-08-13T00:00:00.000Z' })
    const result = await new ProjectResolver(ProjectRegistry.fromEntries(projects), bindings).resolve(event({ title: '[GMA] Acme' }))
    expect(result).toMatchObject({ state: 'not-project', layer: 1, needsConfirmation: false })
  })

  it.each([
    ['title key', event({ title: '[GMA] Planning' }), 2, 'p-gma'],
    ['external attendee domain', event({ attendees: [{ email: 'person@acme.example' }] }), 3, 'p-gma'],
    ['unique alias', event({ title: 'Acme roadmap' }), 4, 'p-gma']
  ])('resolves %s at its deterministic precedence layer', async (_name, input, layer, projectId) => {
    const result = await new ProjectResolver(ProjectRegistry.fromEntries(projects), new InMemoryBindingStore()).resolve(input)
    expect(result).toMatchObject({ state: 'matched', layer, project: { projectId }, needsConfirmation: true })
  })

  it('uses injected semantic matching only after deterministic layers and keeps its rationale provenance', async () => {
    const resolver = new ProjectResolver(ProjectRegistry.fromEntries(projects), new InMemoryBindingStore(), async () => ({ projectId: 'p-phase', score: 0.91, rationale: 'agenda context', evidenceId: 'semantic:fixture' }))
    const result = await resolver.resolve(event({ agenda: 'threat model' }))
    expect(result).toMatchObject({ state: 'matched', layer: 5, project: { projectId: 'p-phase' }, needsConfirmation: true, evidence: [{ evidenceId: 'semantic:fixture' }] })
  })

  it('does not guess on ambiguous aliases and falls through to human confirmation', async () => {
    const result = await new ProjectResolver(ProjectRegistry.fromEntries(projects), new InMemoryBindingStore()).resolve(event({ title: 'Security review' }))
    expect(result).toMatchObject({ state: 'confirmation-required', layer: 6, reason: 'ambiguous', candidates: [{ projectId: 'p-phase' }, { projectId: 'p-sec' }] })
  })

  it('returns unresolved layer six when no signal matches or semantic matching fails', async () => {
    const resolver = new ProjectResolver(ProjectRegistry.fromEntries(projects), new InMemoryBindingStore(), async () => { throw new Error('model unavailable') })
    await expect(resolver.resolve(event())).resolves.toMatchObject({ state: 'confirmation-required', layer: 6, reason: 'unresolved' })
  })
})