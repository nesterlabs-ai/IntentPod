import { describe, expect, it, vi } from 'vitest'

import { DerivedKnowledgeIndex, type KnowledgeRecord } from '@nester/knowledge'

import { InMemoryChannelProjectStore } from '../src/channel-projects.js'
import { HttpProjectRecordReader, LinkedProjectSync } from '../src/project-sync.js'
import { projectPrincipal } from '../src/membership.js'

const record = (projectId: string, id: string, text: string): KnowledgeRecord => ({
  id, projectId, allowedPrincipals: [projectPrincipal(projectId)], kind: 'document', title: text, text,
  evidence: [{ evidenceId: `ev-${id}`, sourceId: `s-${id}`, occurredAt: '2026-09-03T00:00:00.000Z', quote: text }]
})

const linked = async (...projects: string[]) => {
  const channels = new InMemoryChannelProjectStore()
  for (const [n, projectId] of projects.entries()) {
    await channels.set({
      workspaceId: 'T1', channelId: `C${n}`, projectId, projectIdentifier: `P${n}`,
      projectName: `Project ${n}`, linkedBy: 'U1', linkedAt: '2026-09-03T10:00:00.000Z'
    })
  }
  return channels
}

describe('linked project sync', () => {
  it('indexes a document added after the last deploy', async () => {
    const index = new DerivedKnowledgeIndex()
    const channels = await linked('p-retl')
    const sync = new LinkedProjectSync(channels, {
      recordsFor: async () => [record('p-retl', 'doc-1', 'ExampleRetail launch plan')]
    }, index)

    await sync.sweep()

    expect(index.snapshot().map(({ id }) => id)).toEqual(['doc-1'])
  })

  it('drops a record that no longer exists upstream', async () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([record('p-retl', 'doc-old', 'deleted upstream')])
    const sync = new LinkedProjectSync(await linked('p-retl'), {
      recordsFor: async () => [record('p-retl', 'doc-1', 'still here')]
    }, index)

    await sync.sweep()

    expect(index.snapshot().map(({ id }) => id)).toEqual(['doc-1'])
  })

  it('keeps the previous records when Space cannot be read', async () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([record('p-retl', 'doc-1', 'previously indexed')])
    const sync = new LinkedProjectSync(await linked('p-retl'), {
      recordsFor: async () => { throw new Error('project_records_unavailable') }
    }, index)

    await sync.sweep()

    // A blip must not empty a project a channel is answering from.
    expect(index.snapshot().map(({ id }) => id)).toEqual(['doc-1'])
  })

  it('never touches a project no channel is linked to', async () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([record('p-leade', 'leade-1', 'leadership record')])
    const recordsFor = vi.fn(async () => [record('p-retl', 'doc-1', 'retl record')])

    await new LinkedProjectSync(await linked('p-retl'), { recordsFor }, index).sweep()

    expect(recordsFor).toHaveBeenCalledExactlyOnceWith('p-retl')
    expect(index.snapshot().map(({ id }) => id).sort()).toEqual(['doc-1', 'leade-1'])
  })

  it('sweeps each linked project once even across several channels', async () => {
    const recordsFor = vi.fn(async (projectId: string) => [record(projectId, `${projectId}-1`, 'x')])
    const channels = new InMemoryChannelProjectStore()
    for (const [n, projectId] of ['p-retl', 'p-retl', 'p-leade'].entries()) {
      await channels.set({
        workspaceId: 'T1', channelId: `C${n}`, projectId, projectIdentifier: 'P',
        projectName: 'P', linkedBy: 'U1', linkedAt: '2026-09-03T10:00:00.000Z'
      })
    }

    const result = await new LinkedProjectSync(channels, { recordsFor }, new DerivedKnowledgeIndex()).sweep()

    expect(recordsFor).toHaveBeenCalledTimes(2)
    expect(result.projects).toBe(2)
  })

  it('stops sweeping once stopped', async () => {
    vi.useFakeTimers()
    try {
      const recordsFor = vi.fn(async () => [])
      const sync = new LinkedProjectSync(await linked('p-retl'), { recordsFor }, new DerivedKnowledgeIndex())
      sync.start(1000)
      await vi.advanceTimersByTimeAsync(2500)
      const during = recordsFor.mock.calls.length
      expect(during).toBeGreaterThan(0)
      sync.stop()
      await vi.advanceTimersByTimeAsync(5000)
      expect(recordsFor.mock.calls.length).toBe(during)
    } finally { vi.useRealTimers() }
  })

  it('treats an authority outage as an error rather than an empty project', async () => {
    const fetchClient = vi.fn().mockResolvedValue(new Response('', { status: 503 }))
    const reader = new HttpProjectRecordReader('http://authority:3300', 'a-secret-of-16ch', fetchClient as unknown as typeof fetch)
    await expect(reader.recordsFor('p-retl')).rejects.toThrow('project_records_unavailable')
  })
})
