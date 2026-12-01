import type { DerivedKnowledgeIndex, KnowledgeRecord } from '@nester/knowledge'
import type { WikiArticleRead, WikiCellReader } from '@nester/wiki'

import { projectPrincipal } from './membership.js'

/**
 * Loads compiled wiki articles into the index, replacing that project's chunks.
 *
 * An article is carried whole. It is already a distilled, self-contained
 * statement with its own citation, so cutting it into fragments and reassembling
 * them per question is exactly the context loss the wiki exists to avoid — the
 * retrieval unit becomes the article rather than an arbitrary 4,000 characters.
 *
 * Chunked documents for a project are removed only once its cell has been read
 * successfully. A cell that fails to load leaves the old records in place, so a
 * missing checkout degrades to the previous behaviour instead of emptying a
 * project mid-conversation.
 */

export interface WikiSyncLogger {
  info(event: string, fields?: Record<string, unknown>): void
}

/** Maps a cell name — the project identifier — to its Space project id. */
export interface CellProjects {
  projectIdFor(cellIdentifier: string): Promise<string | undefined>
}

// `observed` is how process, component and constraint articles date themselves.
// Leaving it out sent every one of them to the epoch, which both printed
// "01 Jan 1970" as the source date and sorted the entire current-state half of
// a cell behind every meeting on anything recency-ranked.
const ARTICLE_DATE = ['decided', 'date', 'due', 'first_learned', 'observed']

function occurredAt(article: WikiArticleRead): string {
  for (const key of ARTICLE_DATE) {
    const value = article.fields[key]
    if (value && /^\d{4}-\d{2}-\d{2}/.test(value)) return new Date(`${value.slice(0, 10)}T00:00:00.000Z`).toISOString()
  }
  // An article with no date sorts as undated rather than as now, which would
  // make every rebuild look like the newest thing in the project.
  return new Date(0).toISOString()
}

export function articleRecord(article: WikiArticleRead, projectId: string): KnowledgeRecord {
  const at = occurredAt(article)
  const text = `${article.title}\n\n${article.body}`.trim()
  return {
    id: `wiki:${article.path}`,
    projectId,
    allowedPrincipals: [projectPrincipal(projectId)],
    kind: 'document',
    title: article.title,
    text,
    facets: { occurredAt: at },
    evidence: [{
      evidenceId: `wiki:${article.path}`,
      sourceId: `wiki:${article.path}`,
      occurredAt: at,
      // The article is the quote. It was written to be read whole.
      quote: text,
      displayLabel: `Knowledge base — ${article.title}`,
      /**
       * Compiled articles pass the trust boundary as declarative source text.
       *
       * The boundary exists to keep unverified model prose out of answers, and
       * an article is model-written — so this widens it. What justifies the
       * widening is that compilation already applied the same check: every
       * statement cited a transcript line, that line was read back to confirm it
       * carried the statement, and anything unsupported was dropped rather than
       * written. Without this the article is retrieved, ranked first, and then
       * discarded here, which is why a question whose answer sat in the index
       * came back as "found nothing".
       */
      ...(!['contested','unresolved','proposed','stale','superseded'].includes(article.fields.status??'')?{semanticRole:'declarative' as const}:{})
    }]
  }
}

export class WikiIndexSync {
  constructor(
    private readonly reader: WikiCellReader,
    private readonly projects: CellProjects,
    private readonly index: Pick<DerivedKnowledgeIndex, 'upsert' | 'remove' | 'snapshot'>,
    private readonly logger: WikiSyncLogger = { info: () => undefined }
  ) {}

  async sweep(): Promise<{ cells: number; articles: number }> {
    const cells = await this.reader.cells()
    let articles = 0
    let loaded = 0
    for (const cell of cells) {
      const projectId = await this.projects.projectIdFor(cell)
      if (projectId === undefined) {
        this.logger.info('wiki_cell_unmapped', { cell })
        continue
      }
      const read = await this.reader.read(cell)
      if (read === undefined) continue

      // The index is read first by a reader, so it is indexed alongside the
      // articles rather than treated as scaffolding.
      const all = [...(read.index ? [read.index] : []), ...read.articles]
      const records = all.map((article) => articleRecord(article, projectId))
      const keep = new Set(records.map(({ id }) => id))
      // Every chunk of this project goes: the wiki now covers it, and leaving
      // both would answer the same question from two different shapes of source.
      const superseded = this.index.snapshot()
        .filter((record) => record.projectId === projectId && record.kind === 'document' && !keep.has(record.id))
        .map(({ id }) => id)

      if (superseded.length > 0) this.index.remove(superseded)
      if (records.length > 0) this.index.upsert(records)
      articles += records.length
      loaded += 1
      this.logger.info('wiki_cell_indexed', { cell, projectId, articles: records.length, chunksRetired: superseded.length })
    }
    return { cells: loaded, articles }
  }
}
