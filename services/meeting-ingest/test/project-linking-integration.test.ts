import { describe, expect, it, vi } from 'vitest'

import {
  InMemoryBindingStore,
  HulyProjectRegistrySource,
  ProjectLinkingCoordinator,
  ProjectRegistry,
  type ProjectRegistryEntry
} from '../src/index.js'

const projects: ProjectRegistryEntry[] = [{
  projectId: 'p-gma',
  identifier: 'GMA',
  name: 'Acme Mobile App',
  aliases: ['Acme'],
  clientDomains: ['acme.example'],
  status: 'confirmed',
  teamspaceId: 'space-gma',
  parentDocumentId: 'parent-gma',
  provenance: { source: 'huly-registry', evidenceId: 'registry:gma' }
}]

const event = (overrides: Record<string, unknown> = {}) => ({
  id: 'event-1',
  icalUid: 'series-1',
  title: '[GMA] Weekly sync',
  startTime: '2026-08-13T10:00:00.000Z',
  organizerEmail: 'ava@example.test',
  attendees: [{ email: 'client@acme.example' }],
  ...overrides
})

describe('ProjectLinkingCoordinator', () => {
  it('routes into the uniquely matched active Tracker project Teamspace', async () => {
    const source = new HulyProjectRegistrySource(async () => ({
      findAll: async (objectClass) => objectClass === 'tracker:class:Project'
        ? [{ _id: '6a15c64b81e967ef647ea75d', identifier: 'PHASE', name: 'HARBOR', archived: false }]
        : [{ _id: 'space-harbor', name: 'harbor', archived: false }],
      findOne: async () => undefined,
      close: async () => undefined
    }))
    const coordinator = new ProjectLinkingCoordinator(
      await source.load(), new InMemoryBindingStore(), { ask: vi.fn().mockResolvedValue({ delivered: true }) },
      { fallbackChannel: '#nesterai-testing' }
    )

    await expect(coordinator.resolve(event({ title: '[PHASE] Weekly sync' }), 'ingest')).resolves.toMatchObject({
      routing: {
        confidence: 'high',
        project: {
          projectId: '6a15c64b81e967ef647ea75d', identifier: 'PHASE',
          teamspaceId: 'space-harbor', parentDocumentId: 'document:ids:NoParent'
        }
      }
    })
  })

  it('routes an ad-hoc recording by its title, with no calendar event at all', async () => {
    // A recording started without a calendar invite carries no event id and no
    // attendees, so it never reached the resolver and could not be filed however
    // clearly it was named. The organiser's own title is real evidence.
    const coordinator = new ProjectLinkingCoordinator(
      ProjectRegistry.fromEntries(projects), new InMemoryBindingStore(),
      { ask: vi.fn().mockResolvedValue({ delivered: true }) }, { fallbackChannel: '#nesterai-testing' }
    )

    const resolved = await coordinator.resolve({
      id: 'adhoc:bot_qYF0QzluCCU19dM9', title: '[GMA] Design review', startTime: '2026-09-04T12:02:00.000Z', attendees: []
    }, 'ingest')

    expect(resolved.routing).toMatchObject({ confidence: 'high', project: { identifier: 'GMA' } })
    expect(resolved.routing.evidence[0]!.evidenceId).toContain('adhoc:bot_qYF0QzluCCU19dM9')
  })

  it('routes an ad-hoc recording by a unique project alias, at lower confidence than an explicit key', async () => {
    const coordinator = new ProjectLinkingCoordinator(
      ProjectRegistry.fromEntries(projects), new InMemoryBindingStore(),
      { ask: vi.fn().mockResolvedValue({ delivered: true }) }, { fallbackChannel: '#nesterai-testing' }
    )

    // An explicit [GMA] is someone stating the project; an alias in prose is an
    // inference, and the confidence says so.
    await expect(coordinator.resolve({
      id: 'adhoc:bot_x', title: 'Acme catch-up', startTime: '2026-09-04T12:02:00.000Z', attendees: []
    }, 'ingest')).resolves.toMatchObject({ routing: { confidence: 'medium', project: { identifier: 'GMA' } } })
  })

  it('leaves an unnamed ad-hoc recording unrouted rather than guessing a project', async () => {
    // Guessing would file a recording into a project it was never associated
    // with. Unrouted reaches the Meetings folder, which is recoverable.
    const coordinator = new ProjectLinkingCoordinator(
      ProjectRegistry.fromEntries(projects), new InMemoryBindingStore(),
      { ask: vi.fn().mockResolvedValue({ delivered: true }) }, { fallbackChannel: '#nesterai-testing' }
    )

    await expect(coordinator.resolve({
      id: 'adhoc:bot_y', title: 'Ad-hoc recording — 2026-09-04', startTime: '2026-09-04T12:02:00.000Z', attendees: []
    }, 'ingest')).resolves.toMatchObject({ routing: { confidence: 'unlinked' } })
  })

  it('requests confirmation at scheduling and returns high-confidence project routing without blocking on Slack failure', async () => {
    const ask = vi.fn().mockRejectedValue(new Error('Slack unavailable'))
    const logger = { info: vi.fn(), error: vi.fn() }
    const coordinator = new ProjectLinkingCoordinator(
      ProjectRegistry.fromEntries(projects),
      new InMemoryBindingStore(),
      { ask },
      { fallbackChannel: '#nesterai-testing' },
      logger
    )

    await expect(coordinator.resolve(event(), 'scheduling')).resolves.toMatchObject({
      routing: {
        confidence: 'high',
        project: {
          projectId: 'p-gma',
          identifier: 'GMA',
          teamspaceId: 'space-gma',
          parentDocumentId: 'parent-gma'
        }
      },
      confirmation: 'failed-open'
    })
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'project-link',
      correlationId: 'ical:series-1',
      recipientEmail: 'ava@example.test',
      fallbackChannel: '#nesterai-testing',
      prompt: expect.objectContaining({
        suggestion: { value: 'p-gma', label: 'Acme Mobile App' }
      })
    }))
    expect(logger.error).toHaveBeenCalledWith('project_confirmation_failed', {
      phase: 'scheduling', seriesKey: 'ical:series-1', error: 'downstream_error'
    })
  })

  it('falls back to asking at ingest and marks unresolved writes needs-link', async () => {
    const ask = vi.fn().mockResolvedValue({ delivered: true })
    const coordinator = new ProjectLinkingCoordinator(
      ProjectRegistry.fromEntries(projects),
      new InMemoryBindingStore(),
      { ask },
      { fallbackChannel: '#nesterai-testing' }
    )

    await expect(coordinator.resolve(event({ title: 'Unrelated sync', attendees: [] }), 'ingest')).resolves.toMatchObject({
      routing: { confidence: 'unlinked', evidence: [{ evidenceId: 'event:event-1' }] },
      confirmation: 'requested'
    })
    expect(ask).toHaveBeenCalledOnce()
  })

  it('uses a durable human binding after restart and does not ask again', async () => {
    const bindings = new InMemoryBindingStore()
    await bindings.set('ical:series-1', {
      projectId: 'p-gma', projectIdentifier: 'GMA', projectName: 'Acme Mobile App',
      source: 'human', confirmedBy: 'U-AVA', confirmedAt: '2026-08-13T09:00:00.000Z'
    })
    const ask = vi.fn()
    const coordinator = new ProjectLinkingCoordinator(
      ProjectRegistry.fromEntries(projects), bindings, { ask }, { fallbackChannel: '#nesterai-testing' }
    )

    await expect(coordinator.resolve(event(), 'ingest')).resolves.toMatchObject({
      routing: { confidence: 'confirmed', project: { projectId: 'p-gma' } },
      confirmation: 'already-confirmed'
    })
    expect(ask).not.toHaveBeenCalled()
  })
})
