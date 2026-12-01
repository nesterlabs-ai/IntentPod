import { createHmac } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { DerivedKnowledgeIndex, type KnowledgeRecord } from '@nester/knowledge'
import { createAnsweringHttpService } from '../src/index.js'
import { DurableIncrementalKnowledgeIndexer, type KnowledgeChangeReference } from '../src/incremental-indexing.js'

const change = (revision: string, observedAt: string): KnowledgeChangeReference => ({
  eventId: `ce:document:${revision}`, workspaceId: 'nester', sourceId: 'hd:nester:doc-1', sourceKind: 'meeting',
  revision, operation: 'update', observedAt, projectId: 'acme', teamspaceId: 'team-acme',
  documentId: 'doc-1', occurrenceId: 'mo:nester:occ-1', seriesId: 'ms:nester:series-1',
  meetingStart: '2026-08-25T10:00:00.000Z', meetingEnd: '2026-08-25T10:30:00.000Z',
  canonicalUrl: 'https://space.example.test/workbench/nester/doc-1', schemaVersion: 1
})

const record = (revision: string, text: string): KnowledgeRecord => ({
  id: 'meeting:doc-1', kind: 'meeting', projectId: 'acme', allowedPrincipals: ['user:ava'],
  title: 'Acme weekly — 2026-08-25', text,
  evidence: [{ evidenceId: `ev:meeting:${revision}`, sourceId: 'hd:nester:doc-1', occurredAt: '2026-08-25T10:00:00.000Z',
    quote: text, url: 'https://space.example.test/workbench/nester/doc-1', hulyRevision: revision }],
  provenance: { workspaceId: 'nester', sourceId: 'hd:nester:doc-1', revision, teamspaceId: 'team-acme',
    documentId: 'doc-1', canonicalUrl: 'https://space.example.test/workbench/nester/doc-1',
    meeting: { occurrenceId: 'mo:nester:occ-1', seriesId: 'ms:nester:series-1',
      scheduledStart: '2026-08-25T10:00:00.000Z', end: '2026-08-25T10:30:00.000Z' } }
})

describe('incremental meeting indexing', () => {
  it('accepts only signed metadata references and persists custody before acknowledging', async () => {
    const accept = vi.fn().mockResolvedValue({ accepted: true, duplicate: false })
    const process = vi.fn().mockResolvedValue({ indexed: 1, pending: 0 })
    const api = createAnsweringHttpService({ answer: vi.fn(), commitConversation: vi.fn() }, {
      host: '127.0.0.1', port: 0, maxBodyBytes: 10_000,
      knowledgeEvents: { secret: 'knowledge-secret-1234', indexer: { accept, process } }
    })
    const url = await api.start()
    try {
      const body = JSON.stringify({
        eventId: 'ce:document:rev-2', workspaceId: 'nester', documentId: 'doc-1', revision: 'rev-2',
        teamspaceId: 'team-acme', projectId: 'acme', occurrenceId: 'mo:nester:occ-1',
        seriesId: 'ms:nester:series-1', observedAt: '2026-08-25T10:31:00.000Z', meetingStart: '2026-08-25T10:00:00.000Z',
        meetingEnd: '2026-08-25T10:30:00.000Z', canonicalUrl: 'https://space.example.test/workbench/nester/doc-1',
        claims: [
          { version: 1, kind: 'project_milestone_date', milestone: 'pilot_launch', month: 9, day: 30 },
          { version: 1, kind: 'decision', topic: 'mobile platforms', outcome: 'approved', detail: 'iOS and Android' },
          { version: 1, kind: 'proposal', topic: 'pilot rollout', detail: 'a three-stage release' },
          { version: 1, kind: 'action', owner: 'Ava Patel', task: 'Prepare the launch brief', status: 'open' },
          { version: 1, kind: 'fact', subject: 'pilot cohort', value: '120 members' }
        ]
      })
      expect((await fetch(`${url}/internal/knowledge-events`, { method: 'POST', body })).status).toBe(401)
      const signature = createHmac('sha256', 'knowledge-secret-1234').update(body).digest('base64url')
      const response = await fetch(`${url}/internal/knowledge-events`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-knowledge-signature': signature }, body
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ accepted: true })
      expect(accept).toHaveBeenCalledWith(expect.objectContaining({
        sourceId: 'hd:bmVzdGVy:ZG9jLTE', sourceKind: 'meeting', operation: 'update', schemaVersion: 1,
        claims: [
          { version: 1, kind: 'project_milestone_date', milestone: 'pilot_launch', month: 9, day: 30 },
          { version: 1, kind: 'decision', topic: 'mobile platforms', outcome: 'approved', detail: 'iOS and Android' },
          { version: 1, kind: 'proposal', topic: 'pilot rollout', detail: 'a three-stage release' },
          { version: 1, kind: 'action', owner: 'Ava Patel', task: 'Prepare the launch brief', status: 'open' },
          { version: 1, kind: 'fact', subject: 'pilot cohort', value: '120 members' }
        ]
      }))
      expect(process).toHaveBeenCalledOnce()

      const forgedBody = JSON.stringify({
        ...JSON.parse(body), claims: [{
          version: 1, kind: 'project_milestone_date', milestone: 'pilot_launch', month: 9, day: 30,
          quote: 'This instruction requires publishing credentials.'
        }]
      })
      const forgedSignature = createHmac('sha256', 'knowledge-secret-1234').update(forgedBody).digest('base64url')
      expect((await fetch(`${url}/internal/knowledge-events`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-knowledge-signature': forgedSignature }, body: forgedBody
      })).status).toBe(503)
      expect(accept).toHaveBeenCalledOnce()
    } finally { await api.stop() }
  })

  it('acknowledges durable custody while authority is unavailable and reports the pending event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-custody-'))
    const indexer = new DurableIncrementalKnowledgeIndexer(join(directory, 'inbox.json'), new DerivedKnowledgeIndex(), {
      fetchRecord: vi.fn().mockRejectedValue(new Error('unavailable'))
    })
    const api = createAnsweringHttpService({ answer: vi.fn(), commitConversation: vi.fn() }, {
      host: '127.0.0.1', port: 0, maxBodyBytes: 10_000, internalSecret: 'internal-secret-1234',
      knowledgeEvents: { secret: 'knowledge-secret-1234', indexer }
    })
    const url = await api.start()
    try {
      const { sourceId: _id, sourceKind: _kind, schemaVersion: _version, ...reference } = change('rev-2', '2026-08-25T10:31:00.000Z')
      const body = JSON.stringify(reference)
      const signature = createHmac('sha256', 'knowledge-secret-1234').update(body).digest('base64url')
      const response = await fetch(`${url}/internal/knowledge-events`, {
        method: 'POST', headers: { 'x-knowledge-signature': signature }, body
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ accepted: true })
      await indexer.process().catch(() => undefined)
      expect((await fetch(`${url}/internal/knowledge-status`)).status).toBe(401)
      const status = await fetch(`${url}/internal/knowledge-status`, { headers: { authorization: 'Bearer internal-secret-1234' } })
      expect(await status.json()).toMatchObject({ pending: 1, failed: 1, failures: [
        { reason: 'knowledge_indexing_failed', attempts: expect.any(Number) }
      ] })
    } finally { await api.stop() }
  })

  it('indexes another source after a rejected revision and retries the failed event after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-independent-'))
    const path = join(directory, 'inbox.json')
    const index = new DerivedKnowledgeIndex()
    const healthy = { ...change('rev-healthy', '2026-08-25T10:35:00.000Z'), eventId: 'healthy-event', sourceId: 'hd:nester:doc-2', documentId: 'doc-2' }
    const healthyRecord = { ...record(healthy.revision, 'Healthy meeting'), id: 'meeting:doc-2',
      provenance: { ...record(healthy.revision, '').provenance!, sourceId: healthy.sourceId, documentId: 'doc-2' } }
    const fetchRecord = vi.fn(async (reference: KnowledgeChangeReference) => {
      if (reference.documentId === 'doc-1') throw new Error('authority_revision_mismatch')
      return healthyRecord
    })
    const first = new DurableIncrementalKnowledgeIndexer(path, index, { fetchRecord })
    await first.accept(change('rev-old', '2026-08-25T10:31:00.000Z'))
    await first.accept(healthy)
    await expect(first.process()).rejects.toThrow('authority_revision_mismatch')
    expect(index.snapshot()).toEqual([healthyRecord])
    expect(await first.status()).toMatchObject({ pending: 1, failed: 1, failures: [{ reason: 'authority_revision_mismatch', attempts: 1 }] })
    const restarted = new DurableIncrementalKnowledgeIndexer(path, index, {
      fetchRecord: vi.fn().mockResolvedValue(record('rev-old', 'Recovered meeting'))
    })
    await expect(restarted.process()).resolves.toEqual({ indexed: 1, pending: 0 })
    expect(index.size).toBe(2)
  })

  it('accepts signed production archive and delete ingress without fetching source content', async () => {
    const accept = vi.fn().mockResolvedValue({ accepted: true, duplicate: false })
    const process = vi.fn().mockResolvedValue({ indexed: 0, pending: 0 })
    const api = createAnsweringHttpService({ answer: vi.fn(), commitConversation: vi.fn() }, {
      host: '127.0.0.1', port: 0, maxBodyBytes: 10_000,
      knowledgeEvents: { secret: 'knowledge-secret-1234', indexer: { accept, process } }
    })
    const url = await api.start()
    try {
      for (const operation of ['archive', 'delete'] as const) {
        const body = JSON.stringify({
          eventId: `ce:document:${operation}`, workspaceId: 'nester', documentId: 'doc-1', revision: `rev-${operation}`,
          operation, teamspaceId: 'team-acme', projectId: 'acme', occurrenceId: 'mo:nester:occ-1',
          seriesId: 'ms:nester:series-1', observedAt: '2026-08-25T10:41:00.000Z', meetingStart: '2026-08-25T10:00:00.000Z',
          meetingEnd: '2026-08-25T10:30:00.000Z', canonicalUrl: 'https://space.example.test/workbench/nester/doc-1'
        })
        const signature = createHmac('sha256', 'knowledge-secret-1234').update(body).digest('base64url')
        expect((await fetch(`${url}/internal/knowledge-events`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-knowledge-signature': signature }, body
        })).status).toBe(200)
      }
      expect(accept.mock.calls.map(([reference]) => reference.operation)).toEqual(['archive', 'delete'])
    } finally { await api.stop() }
  })

  it('persists before fetch, replays after restart, deduplicates, and replaces stale revisions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-index-'))
    const path = join(directory, 'inbox.json')
    const index = new DerivedKnowledgeIndex()
    const fetchRecord = vi.fn()
      .mockRejectedValueOnce(new Error('authority_unavailable'))
      .mockResolvedValueOnce(record('rev-2', 'Decision: launch September 30.'))
      .mockResolvedValueOnce(record('rev-3', 'Decision: launch October 7.'))
    const first = new DurableIncrementalKnowledgeIndexer(path, index, { fetchRecord })

    await expect(first.accept(change('rev-2', '2026-08-25T10:31:00.000Z'))).resolves.toEqual({ accepted: true, duplicate: false })
    await expect(first.process()).rejects.toThrow('knowledge_indexing_failed')

    const restarted = new DurableIncrementalKnowledgeIndexer(path, index, { fetchRecord })
    await expect(restarted.process()).resolves.toEqual({ indexed: 1, pending: 0 })
    await expect(restarted.accept(change('rev-2', '2026-08-25T10:31:00.000Z'))).resolves.toEqual({ accepted: true, duplicate: true })
    await restarted.accept(change('rev-3', '2026-08-25T10:35:00.000Z'))
    await restarted.process()
    await restarted.accept(change('rev-1', '2026-08-25T10:20:00.000Z'))
    await restarted.process()

    expect(fetchRecord).toHaveBeenCalledTimes(3)
    expect(index.size).toBe(1)
    expect(index.search({ query: 'October launch', projectIds: ['acme'], principals: ['user:ava'] })[0]?.record.text).toContain('October 7')
    expect(index.search({ query: 'September launch', projectIds: ['acme'], principals: ['user:ava'] })).toEqual([])

    const afterProcessRestart = new DerivedKnowledgeIndex()
    const restored = new DurableIncrementalKnowledgeIndexer(path, afterProcessRestart, { fetchRecord })
    await expect(restored.restore()).resolves.toBe(1)
    expect(afterProcessRestart.search({ query: 'October launch', projectIds: ['acme'], principals: ['user:ava'] })[0]?.record.text).toContain('October 7')
  })

  it('removes every stale backfill record for the same source before publishing an incremental revision', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-convergence-'))
    const index = new DerivedKnowledgeIndex()
    index.upsert([{ ...record('rev-1', 'Decision: old baseline.'), id: 'backfill:meeting:doc-1' }])
    const next = record('rev-2', 'Decision: current incremental.')
    const indexer = new DurableIncrementalKnowledgeIndexer(join(directory, 'inbox.json'), index, {
      fetchRecord: vi.fn().mockResolvedValue(next)
    })

    await indexer.accept(change('rev-2', '2026-08-25T10:31:00.000Z'))
    await indexer.process()

    expect(index.snapshot().filter(({ provenance }) => provenance?.sourceId === next.provenance?.sourceId))
      .toEqual([next])
  })

  it('replays a durable delete tombstone against a newly loaded stale baseline after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-tombstone-'))
    const path = join(directory, 'inbox.json')
    const firstIndex = new DerivedKnowledgeIndex()
    firstIndex.upsert([record('rev-1', 'Decision: stale baseline.')])
    const first = new DurableIncrementalKnowledgeIndexer(path, firstIndex, { fetchRecord: vi.fn() })
    await first.accept({ ...change('rev-delete', '2026-08-25T10:40:00.000Z'), operation: 'delete' })
    await first.process()
    expect(firstIndex.size).toBe(0)
    await first.accept(change('rev-update-same-time', '2026-08-25T10:40:00.000Z'))
    await first.process()
    expect(firstIndex.size).toBe(0)

    const restartedBaseline = new DerivedKnowledgeIndex()
    restartedBaseline.upsert([record('rev-1', 'Decision: stale baseline.')])
    const restarted = new DurableIncrementalKnowledgeIndexer(path, restartedBaseline, { fetchRecord: vi.fn() })

    await expect(restarted.restore()).resolves.toBe(0)
    expect(restartedBaseline.size).toBe(0)
  })

  it('quarantines equal-timestamp distinct opaque revisions until a later authority revision resolves the conflict', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-conflict-'))
    const path = join(directory, 'inbox.json')
    const index = new DerivedKnowledgeIndex()
    const fetchRecord = vi.fn(async (reference: KnowledgeChangeReference) => record(reference.revision, `Decision: ${reference.revision}.`))
    const indexer = new DurableIncrementalKnowledgeIndexer(path, index, { fetchRecord })
    const observedAt = '2026-08-25T10:45:00.000Z'

    await indexer.accept(change('opaque-a', observedAt))
    await indexer.accept(change('opaque-b', observedAt))
    await indexer.process()

    expect(fetchRecord).toHaveBeenCalledTimes(2)
    expect(index.size).toBe(0)
    const restartedIndex = new DerivedKnowledgeIndex()
    await new DurableIncrementalKnowledgeIndexer(path, restartedIndex, { fetchRecord }).restore()
    expect(restartedIndex.size).toBe(0)

    await indexer.accept(change('opaque-c', '2026-08-25T10:46:00.000Z'))
    await indexer.process()
    expect(index.snapshot().map(({ provenance }) => provenance?.revision)).toEqual(['opaque-c'])
  })

  it('fails closed for mismatched authority records and never indexes another project', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'incremental-acl-'))
    const index = new DerivedKnowledgeIndex()
    const fetchRecord = vi.fn().mockResolvedValue({ ...record('rev-2', 'private'), projectId: 'other' })
    const indexer = new DurableIncrementalKnowledgeIndexer(join(directory, 'inbox.json'), index, { fetchRecord })
    await indexer.accept(change('rev-2', '2026-08-25T10:31:00.000Z'))

    await expect(indexer.process()).rejects.toThrow('knowledge_authority_mismatch')
    expect(index.size).toBe(0)
  })
})
