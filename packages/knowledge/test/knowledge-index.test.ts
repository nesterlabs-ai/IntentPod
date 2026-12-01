import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  DerivedKnowledgeIndex,
  FileBackfillCheckpointStore,
  backfillKnowledge,
  type KnowledgeRecord
} from '../src/index.js'

const records: KnowledgeRecord[] = [
  {
    id: 'meeting:gma:1',
    projectId: 'gma',
    allowedPrincipals: ['user:ava', 'group:gma'],
    kind: 'document',
    title: 'GMA launch decision',
    text: 'The team decided to launch the GMA pilot on 30 September.',
    evidence: [{ evidenceId: 'ev_gma_launch', sourceId: 'zoom:gma:1', occurredAt: '2026-08-12T09:05:00.000Z', quote: 'Launch the pilot on 30 September.' }]
  },
  {
    id: 'meeting:harbor:1',
    projectId: 'harbor',
    allowedPrincipals: ['user:ben', 'group:harbor'],
    kind: 'issue',
    title: 'Harbor private commitment',
    text: 'Ben committed to rotate the Harbor signing key.',
    evidence: [{ evidenceId: 'ev_harbor_key', sourceId: 'zoom:harbor:1', occurredAt: '2026-08-12T10:05:00.000Z', quote: 'I will rotate the signing key.' }]
  }
]

describe('DerivedKnowledgeIndex', () => {
  it('rejects taxonomy kinds that the live Huly backfill cannot produce', () => {
    const index = new DerivedKnowledgeIndex()

    expect(() => index.upsert([{ ...records[0]!, kind: 'decision' as KnowledgeRecord['kind'] }])).toThrow('Unsupported live knowledge kind: decision')
  })

  it('filters by project and identity before ranking while preserving provenance', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert(records)

    const visible = index.search({ query: 'launch pilot signing key', projectIds: ['gma'], principals: ['user:ava'] })
    const forbidden = index.search({ query: 'signing key', projectIds: ['harbor'], principals: ['user:ava'] })

    expect(visible.map(({ record }) => record.id)).toEqual(['meeting:gma:1'])
    expect(visible[0]?.record.evidence[0]?.evidenceId).toBe('ev_gma_launch')
    expect(forbidden).toEqual([])
  })

  it('idempotently updates records and never exposes stale content', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([records[0]!])
    index.upsert([{ ...records[0]!, text: 'The GMA pilot launch moved to 7 October.' }])

    expect(index.size).toBe(1)
    expect(index.search({ query: 'October', projectIds: ['gma'], principals: ['user:ava'] })[0]?.record.text).toContain('7 October')
    expect(index.search({ query: 'September', projectIds: ['gma'], principals: ['user:ava'] })).toEqual([])
  })

  it('authorises persisted evidence references only against the current project, ACL, and revision', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([{
      ...records[0]!,
      evidence: [{ ...records[0]!.evidence[0]!, hulyRevision: 'rev2' }]
    }])
    const evidence = [{ evidenceId: 'ev_gma_launch', revision: 'rev2' }]

    expect(index.authoriseEvidence({ evidence, projectIds: ['gma'], principals: ['user:ava'] })).toEqual(evidence)
    expect(index.authoriseEvidence({ evidence, projectIds: ['harbor'], principals: ['user:ava'] })).toEqual([])
    expect(index.authoriseEvidence({ evidence, projectIds: ['gma'], principals: ['user:ben'] })).toEqual([])
    expect(index.authoriseEvidence({
      evidence: [{ evidenceId: 'ev_gma_launch', revision: 'rev1' }], projectIds: ['gma'], principals: ['user:ava']
    })).toEqual([])
  })

  it('does not retrieve unrelated evidence that shares only stop words', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([{
      ...records[0]!,
      title: 'Launch date',
      text: 'The launch date is Tuesday.'
    }])

    expect(index.search({ query: 'What is the payroll policy?', projectIds: ['gma'], principals: ['user:ava'] })).toEqual([])
    expect(index.search({ query: 'Where is the benefits handbook?', projectIds: ['gma'], principals: ['user:ava'] })).toEqual([])
    expect(index.search({ query: 'what is the', projectIds: ['gma'], principals: ['user:ava'] })).toEqual([])
    expect(index.search({ query: '?!', projectIds: ['gma'], principals: ['user:ava'] })).toEqual([])
    expect(index.search({ query: 'Tuesday', projectIds: ['gma'], principals: ['user:ava'] })).toHaveLength(1)
  })
})

describe('backfillKnowledge', () => {
  it('checkpoints completed pages and resumes without duplicating records', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nester-backfill-'))
    const checkpointPath = join(directory, 'checkpoint.json')
    const checkpoints = new FileBackfillCheckpointStore(checkpointPath)
    const index = new DerivedKnowledgeIndex()
    let fail = true
    const pages = new Map<string | undefined, { records: KnowledgeRecord[]; nextCursor?: string }>([
      [undefined, { records: [records[0]!], nextCursor: 'page-2' }],
      ['page-2', { records: [records[1]!] }]
    ])
    const source = {
      async page(cursor?: string) {
        if (cursor === 'page-2' && fail) throw new Error('temporary source failure')
        return pages.get(cursor)!
      }
    }

    await expect(backfillKnowledge(source, index, checkpoints)).rejects.toThrow('temporary source failure')
    expect(JSON.parse(await readFile(checkpointPath, 'utf8'))).toMatchObject({ nextCursor: 'page-2', completed: false })

    fail = false
    await expect(backfillKnowledge(source, index, checkpoints)).resolves.toMatchObject({ indexed: 1, completed: true })
    expect(index.size).toBe(2)
    await expect(backfillKnowledge(source, index, checkpoints)).resolves.toMatchObject({ indexed: 0, completed: true })
  })

  it('restores checkpointed records into a fresh index after process restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nester-backfill-restart-'))
    const checkpoints = new FileBackfillCheckpointStore(join(directory, 'checkpoint.json'))
    let fail = true
    const source = {
      async page(cursor?: string) {
        if (!cursor) return { records: [records[0]!], nextCursor: 'page-2' }
        if (fail) throw new Error('restart now')
        return { records: [records[1]!] }
      }
    }
    await expect(backfillKnowledge(source, new DerivedKnowledgeIndex(), checkpoints)).rejects.toThrow('restart now')

    fail = false
    const restarted = new DerivedKnowledgeIndex()
    await backfillKnowledge(source, restarted, checkpoints)

    expect(restarted.size).toBe(2)
    expect(restarted.search({ query: 'launch', projectIds: ['gma'], principals: ['user:ava'] })).toHaveLength(1)
  })
})

describe('facet filtering', () => {
  const issue = (id: string, facets: KnowledgeRecord['facets']): KnowledgeRecord => ({
    id, projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'issue',
    title: `${facets?.identifier ?? id} ExampleRetail: work item`,
    text: `ExampleRetail issue ${facets?.identifier ?? id}. Status: ${facets?.status}.`,
    evidence: [{ evidenceId: `ev_${id}`, sourceId: `huly:${id}`, occurredAt: '2026-09-02T00:00:00.000Z', quote: 'q' }],
    facets
  })
  const populated = (): DerivedKnowledgeIndex => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([
      issue('i1', { identifier: 'RETL-1', status: 'Done', assignee: 'unassigned', dueDate: '2026-09-02' }),
      issue('i2', { identifier: 'RETL-2', status: 'In Progress', assignee: 'Jordan Rivera', dueDate: '2026-09-30' }),
      issue('i3', { identifier: 'RETL-3', status: 'Todo', assignee: 'Jordan Rivera', dueDate: '2026-09-01' }),
      issue('i4', { identifier: 'RETL-4', status: 'Todo', assignee: 'Mohamed Casey Ali' })
    ])
    return index
  }
  const scope = { projectIds: ['retl'], principals: ['project:retl'] }
  const ids = (index: DerivedKnowledgeIndex, q: Parameters<DerivedKnowledgeIndex['search']>[0]): string[] =>
    index.search(q).map(({ record }) => record.id).sort()

  it('answers an overdue question that shares no words with any record', () => {
    // "overdue" appears nowhere in the corpus. The filter names the result set,
    // so the absence of a lexical signal must not cause abstention.
    expect(ids(populated(), {
      query: 'what is overdue', ...scope, filter: { statusNot: ['Done'], dueBefore: '2026-09-04' }
    })).toEqual(['i3'])
  })

  it('never reports an undated item as overdue', () => {
    expect(ids(populated(), { query: 'overdue', ...scope, filter: { dueBefore: '2027-01-01' } })).not.toContain('i4')
  })

  it('filters by assignee and excludes completed work', () => {
    expect(ids(populated(), {
      query: 'what is Jordan working on', ...scope, filter: { assignee: ['jordan rivera'], statusNot: ['Done'] }
    })).toEqual(['i2', 'i3'])
  })

  it('selects unowned work', () => {
    expect(ids(populated(), { query: 'unowned', ...scope, filter: { assignee: ['unassigned'] } })).toEqual(['i1'])
    expect(ids(populated(), { query: 'owned', ...scope, filter: { hasAssignee: true } })).toEqual(['i2', 'i3', 'i4'])
  })

  it('still abstains on a weak lexical match when no filter narrows the question', () => {
    // Only "issue" matches, and one shared word across a longer question is too
    // weak to answer from. Adding facets must not soften that.
    expect(populated().search({ query: 'quarterly budget issue', ...scope })).toEqual([])
  })

  it('applies the same weak-signal rule once a filter is present, because the filter is the signal', () => {
    expect(ids(populated(), {
      query: 'quarterly budget issue', ...scope, filter: { status: ['In Progress'] }
    })).toEqual(['i2'])
  })

  it('leaves records without facets out of a faceted query rather than guessing', () => {
    const index = populated()
    index.upsert([{
      id: 'd1', projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'document',
      title: 'ExampleRetail brief', text: 'Status: Todo appears here as prose only.',
      evidence: [{ evidenceId: 'ev_d1', sourceId: 'huly:d1', occurredAt: '2026-09-02T00:00:00.000Z', quote: 'q' }]
    }])

    expect(ids(index, { query: 'todo', ...scope, filter: { status: ['Todo'] } })).toEqual(['i3', 'i4'])
  })
})

describe('freshness ranking', () => {
  const note = (id: string, occurredAt?: string): KnowledgeRecord => ({
    id, projectId: 'retl', allowedPrincipals: ['project:retl'], kind: 'document',
    title: 'Landing page decision', text: 'The landing page decision was recorded here.',
    evidence: [{ evidenceId: `ev_${id}`, sourceId: `s_${id}`, occurredAt: occurredAt ?? '2026-01-01T00:00:00.000Z', quote: 'q' }],
    ...(occurredAt ? { facets: { occurredAt } } : {})
  })
  const scope = { projectIds: ['retl'], principals: ['project:retl'], query: 'landing page decision' }
  const now = '2026-09-04T00:00:00.000Z'

  it('puts the newer of two equally worded records first', () => {
    // Ten workshop transcripts share a vocabulary; only recency separates them.
    const index = new DerivedKnowledgeIndex()
    index.upsert([note('old', '2026-06-01T00:00:00.000Z'), note('new', '2026-09-03T00:00:00.000Z')])

    expect(index.search({ ...scope, ranking: { now } }).map(({ record }) => record.id)).toEqual(['new', 'old'])
  })

  it('leaves order to the words when no ranking is requested', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([note('old', '2026-06-01T00:00:00.000Z'), note('new', '2026-09-03T00:00:00.000Z')])

    expect(index.search(scope).map(({ record }) => record.id)).toEqual(['new', 'old'].sort())
  })

  it('does not promote a record that does not match the question', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([note('match', '2026-01-01T00:00:00.000Z'), {
      ...note('fresh-irrelevant', '2026-09-03T00:00:00.000Z'),
      title: 'Unrelated', text: 'Something else entirely about invoices.'
    }])

    expect(index.search({ ...scope, ranking: { now } }).map(({ record }) => record.id)).toEqual(['match'])
  })

  it('ranks an undated record on its words rather than penalising the silence', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([note('undated')])

    expect(index.search({ ...scope, ranking: { now } }).map(({ record }) => record.id)).toEqual(['undated'])
  })

  it('ignores a future date rather than letting clock skew reorder an answer', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([note('future', '2027-01-01T00:00:00.000Z'), note('recent', '2026-09-03T00:00:00.000Z')])

    expect(index.search({ ...scope, ranking: { now } }).map(({ record }) => record.id)).toHaveLength(2)
  })
})

describe('idContains', () => {
  const doc = (id: string, occurredAt: string): KnowledgeRecord => ({
    id, projectId: 'p', allowedPrincipals: ['project:p'], kind: 'document',
    title: 'article', text: 'body text here',
    evidence: [{ evidenceId: id, sourceId: id, occurredAt, quote: 'q' }],
    facets: { occurredAt }
  })

  it('narrows by path before the result limit truncates', () => {
    // Ten decisions would fill the top-8 and cut the meeting entirely; the
    // filter has to run first or "the newest meeting" is unfindable in a large
    // project while working in a small one.
    const index = new DerivedKnowledgeIndex()
    index.upsert([
      ...Array.from({ length: 10 }, (_, n) => doc(`wiki:P/decisions/d${n}.md`, '2026-09-01T00:00:00.000Z')),
      doc('wiki:P/meetings/2026-09-04-meeting.md', '2026-09-04T00:00:00.000Z')
    ])

    const hits = index.search({
      query: 'article', projectIds: ['p'], principals: ['project:p'], limit: 8,
      filter: { kinds: ['document'], idContains: '/meetings/' }
    })

    expect(hits).toHaveLength(1)
    expect(hits[0]!.record.id).toBe('wiki:P/meetings/2026-09-04-meeting.md')
  })

  it('matches nothing when no id contains the fragment', () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([doc('wiki:P/decisions/a.md', '2026-09-01T00:00:00.000Z')])

    expect(index.search({
      query: 'article', projectIds: ['p'], principals: ['project:p'],
      filter: { idContains: '/meetings/' }
    })).toEqual([])
  })
})
