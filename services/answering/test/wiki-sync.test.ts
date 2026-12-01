import { describe, expect, it, vi } from 'vitest'
import { DerivedKnowledgeIndex, type KnowledgeRecord } from '@nester/knowledge'
import type { WikiArticleRead, WikiCell } from '@nester/wiki'

import { WikiIndexSync, articleRecord } from '../src/wiki-sync.js'

const article = (path: string, fields: Record<string, string> = {}, body = 'The team decided to keep it in stealth.'): WikiArticleRead =>
  ({ path, title: fields.title ?? 'Stealth until January', fields, body })

const reader = (cells: string[], cell: WikiCell | undefined) => ({
  cells: async () => cells,
  read: async () => cell,
  spine: async () => []
}) as unknown as ConstructorParameters<typeof WikiIndexSync>[0]

const chunk = (id: string, projectId: string): KnowledgeRecord => ({
  id, projectId, allowedPrincipals: [`project:${projectId}`], kind: 'document',
  title: 'chunk', text: 'a fragment of a transcript',
  evidence: [{ evidenceId: id, sourceId: id, occurredAt: '2026-09-01T00:00:00.000Z', quote: 'q' }]
})

describe('WikiIndexSync', () => {
  it('indexes each article whole rather than in fragments', async () => {
    const index = new DerivedKnowledgeIndex()
    const sync = new WikiIndexSync(
      reader(['WEB'], { cell: 'WEB', articles: [article('WEB/decisions/a.md'), article('WEB/decisions/b.md')] }),
      { projectIdFor: async () => 'p-web' }, index
    )

    expect(await sync.sweep()).toEqual({ cells: 1, articles: 2 })
    const stored = index.snapshot()
    expect(stored).toHaveLength(2)
    expect(stored[0]!.text).toContain('The team decided to keep it in stealth.')
  })

  it('retires the project chunks the wiki now covers', async () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([chunk('huly:doc:1:chunk:0001', 'p-web'), chunk('huly:doc:1:chunk:0002', 'p-web')])
    const logger = { info: vi.fn() }
    const sync = new WikiIndexSync(
      reader(['WEB'], { cell: 'WEB', articles: [article('WEB/decisions/a.md')] }),
      { projectIdFor: async () => 'p-web' }, index, logger
    )

    await sync.sweep()
    expect(index.snapshot().map(({ id }) => id)).toEqual(['wiki:WEB/decisions/a.md'])
    expect(logger.info).toHaveBeenCalledWith('wiki_cell_indexed', expect.objectContaining({ chunksRetired: 2 }))
  })

  it('leaves another project untouched', async () => {
    const index = new DerivedKnowledgeIndex()
    index.upsert([chunk('huly:doc:other', 'p-retl')])
    const sync = new WikiIndexSync(
      reader(['WEB'], { cell: 'WEB', articles: [article('WEB/decisions/a.md')] }),
      { projectIdFor: async () => 'p-web' }, index
    )

    await sync.sweep()
    expect(index.snapshot().map(({ id }) => id).sort()).toEqual(['huly:doc:other', 'wiki:WEB/decisions/a.md'])
  })

  it('indexes the cell index alongside the articles, since a reader opens it first', async () => {
    const index = new DerivedKnowledgeIndex()
    const sync = new WikiIndexSync(
      reader(['WEB'], {
        cell: 'WEB', index: article('WEB/_index.md', { title: 'WEB' }, '# WEB'),
        articles: [article('WEB/decisions/a.md')]
      }),
      { projectIdFor: async () => 'p-web' }, index
    )

    expect((await sync.sweep()).articles).toBe(2)
    expect(index.snapshot().map(({ id }) => id)).toContain('wiki:WEB/_index.md')
  })

  it('leaves the existing records alone when a cell maps to no project', async () => {
    // Guessing which project an unmapped cell belongs to would file one
    // project's knowledge under another.
    const index = new DerivedKnowledgeIndex()
    index.upsert([chunk('huly:doc:1', 'p-retl')])
    const logger = { info: vi.fn() }
    const sync = new WikiIndexSync(
      reader(['MYSTERY'], { cell: 'MYSTERY', articles: [article('MYSTERY/decisions/a.md')] }),
      { projectIdFor: async () => undefined }, index, logger
    )

    expect(await sync.sweep()).toEqual({ cells: 0, articles: 0 })
    expect(index.snapshot()).toHaveLength(1)
    expect(logger.info).toHaveBeenCalledWith('wiki_cell_unmapped', { cell: 'MYSTERY' })
  })

  it('dates an article from its front matter, and undated articles do not look newest', () => {
    const dated = articleRecord(article('a.md', { decided: '2026-09-03' }), 'p')
    const undated = articleRecord(article('b.md'), 'p')

    expect(dated.facets?.occurredAt).toBe('2026-09-03T00:00:00.000Z')
    expect(undated.facets?.occurredAt).toBe('1970-01-01T00:00:00.000Z')
  })

  it('dates a process article from when it was observed', () => {
    // process, component and constraint articles date themselves with `observed`,
    // which was not read: every one of them fell to the epoch, printed
    // "01 Jan 1970" as its source date and sorted behind every meeting.
    const observed = articleRecord(article('process/new-hire-entry.md', { observed: '2026-09-10' }), 'p')

    expect(observed.facets?.occurredAt).toBe('2026-09-10T00:00:00.000Z')
  })

  it('scopes every article to its project', () => {
    expect(articleRecord(article('a.md'), 'p-web')).toMatchObject({
      projectId: 'p-web', allowedPrincipals: ['project:p-web']
    })
  })
})

describe('meeting questions over compiled articles', () => {
  it('recognises a compiled meeting article by its path', async () => {
    const { articleRecord: build } = await import('../src/wiki-sync.js')
    const meeting = build({ path: 'WEB/meetings/2026-09-04-meeting.md', title: 'Intake walkthrough', fields: { type: 'meeting', date: '2026-09-04' }, body: 'The team walked through intake.' }, 'p')
    const decision = build({ path: 'WEB/decisions/orientation.md', title: 'Orientation', fields: { type: 'decision' }, body: 'Mondays.' }, 'p')

    // The meeting path keeps articles under meetings/ and drops the rest, so a
    // "summarise today's meeting" question is answered by the meeting article
    // rather than by five decision articles.
    expect(meeting.id).toBe('wiki:WEB/meetings/2026-09-04-meeting.md')
    expect(/\/meetings\//u.test(meeting.id)).toBe(true)
    expect(/\/meetings\//u.test(decision.id)).toBe(false)
  })

  it('dates a meeting article from its front matter so "today" can select it', async () => {
    const { articleRecord: build } = await import('../src/wiki-sync.js')
    const record = build({ path: 'WEB/meetings/2026-09-04-meeting.md', title: 'x', fields: { date: '2026-09-04' }, body: 'b' }, 'p')

    expect(record.facets?.occurredAt).toBe('2026-09-04T00:00:00.000Z')
  })
})

describe('compiled articles and the trust boundary', () => {
  it('marks article evidence declarative so it is not discarded as untrusted prose', async () => {
    const { articleRecord: build } = await import('../src/wiki-sync.js')
    const { sanitizeSourceEvidence } = await import('../src/source-evidence.js')
    const record = build({
      path: 'WEB/decisions/orientation.md', title: 'Orientation is held Mondays',
      fields: { type: 'decision', decided: '2026-09-04' }, body: 'Orientation runs every Monday.'
    }, 'p-web')

    // Without this the article is retrieved, ranked first, then dropped here —
    // which is exactly why a question whose answer was in the index came back
    // as "found nothing".
    const survived = sanitizeSourceEvidence({ ...record.evidence[0]!, title: record.title, text: record.text })
    expect(survived).toBeDefined()
    expect(survived!.text).toContain('Orientation runs every Monday.')
  })

  it('still drops evidence that carries no trusted marker at all', async () => {
    const { sanitizeSourceEvidence } = await import('../src/source-evidence.js')

    expect(sanitizeSourceEvidence({
      evidenceId: 'x', sourceId: 'x', occurredAt: '2026-09-04T00:00:00.000Z',
      quote: 'unverified model prose', title: 't', text: 'unverified model prose'
    })).toBeUndefined()
  })
})
it('does not admit a contested subject as a declarative fact',async()=>{
 const {articleRecord}=await import('../src/wiki-sync.js'),{sanitizeSourceEvidence}=await import('../src/source-evidence.js')
 const record=articleRecord({path:'P/decisions/tax.md',title:'Tax',fields:{status:'contested'},body:'Sources disagree about tax.'},'p')
 expect(record.evidence[0].semanticRole).toBeUndefined();expect(sanitizeSourceEvidence({...record.evidence[0],title:record.title,text:record.text})).toBeUndefined()
})
