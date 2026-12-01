import type { KnowledgeRecord } from '@nester/knowledge'
import { ARTICLE_KINDS, type WikiCellReader } from '@nester/wiki'

import { articleRecord } from './wiki-sync.js'

/**
 * Chooses which articles answer a question by reading the cell's index.
 *
 * This replaces scoring candidates by word overlap. Ranking text was never the
 * right mechanism for a corpus this size, and every failure it produced was the
 * same one: the article existed, was correct, and was not selected — because
 * "summarise last meeting" shares one word with its answer, because "what is
 * overdue" shares none, because a project with twenty-eight records cut the
 * meeting article out of the top eight before a filter could see it.
 *
 * A cell index is around forty lines and a whole cell a few thousand tokens, so
 * there is nothing to rank around. The model reads the map and names what it
 * needs, which is comprehension rather than term frequency, and the questions
 * that kept failing — a briefing, a person, a date, an ordinal — are all obvious
 * from an index and invisible to a scorer.
 *
 * Every path the model returns is checked against the articles actually present.
 * A model naming a file that does not exist gets nothing, not a guess.
 */

export interface CellSelectionModel {
  complete(system: string, user: string): Promise<string>
}

export interface CellSelectorLogger {
  info(event: string, fields?: Record<string, unknown>): void
}

const SYSTEM = [
  'You choose which wiki articles answer a question about a project.',
  'You are given the project index and the exact list of article paths that exist.',
  'Return only JSON: {"paths":["decisions/x.md"],"includeKinds":[],"reason":"one short sentence"}',
  'Choose only paths from the list given. Never invent a path.',
  'For a focused question choose the relevant paths. For an inventory, overview, or question asking what flows/processes exist, include ALL relevant article kinds in includeKinds; the server opens every article in those sections, not a sample. Add individual paths for supporting context as needed.',
  `includeKinds may contain only: ${ARTICLE_KINDS.join(', ')}, meetings. Use process for a user-flow inventory, plus constraints or components when needed. There is no four-article limit.`,
  'For the last or latest meeting, choose the newest dated meeting matching any requested type, topic or series. A latest standup is not the latest discovery session. For dated requests choose matching paths, not entire categories spanning unrelated dates.',
  'Use the index as a map only, never as answer evidence. For a briefing choose the newest meeting and relevant decisions.',
  'For a question about a person, choose the articles naming them.',
  'Return an empty paths array only when nothing in the list could answer the question.'
].join('\n')

/** Model output is JSON but models annotate it; the parser tolerates that. */
function parsePaths(raw: string): { paths: string[]; includeKinds: string[]; reason: string } {
  const cleaned = raw.replace(/\/\/[^\n]*/g, '').replace(/,(\s*[}\]])/gu, '$1')
  const value: unknown = JSON.parse(cleaned)
  if (typeof value !== 'object' || value === null) throw new Error('cell selection did not return an object')
  const paths = (value as { paths?: unknown }).paths
  const reason = (value as { reason?: unknown }).reason
  const kinds = (value as { includeKinds?: unknown }).includeKinds
  const allowedKinds = new Set<string>([...ARTICLE_KINDS, 'meetings'])
  return {
    paths: Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [],
    includeKinds: Array.isArray(kinds) ? [...new Set(kinds.filter((kind): kind is string => typeof kind === 'string' && allowedKinds.has(kind)))] : [],
    reason: typeof reason === 'string' ? reason : ''
  }
}

export class CellSelector {
  constructor(
    private readonly reader: WikiCellReader,
    private readonly model: CellSelectionModel,
    private readonly logger: CellSelectorLogger = { info: () => undefined }
  ) {}

  /**
   * Articles the model chose, as records the rest of the pipeline already
   * understands, so the trust boundary and citation guard are unchanged.
   *
   * Returns undefined when the cell does not exist or the model chose nothing,
   * which lets the caller fall back rather than answer from an empty selection.
   */
  async select(cell: string, projectId: string, question: string): Promise<KnowledgeRecord[] | undefined> {
    const read = await this.reader.read(cell).catch(() => undefined)
    if (read === undefined || read.articles.length === 0) return undefined

    const available = read.articles.map(({ path }) => path.replace(`${cell}/`, ''))
    const user = [
      `Project: ${cell}`,
      '',
      '## Index',
      read.index?.body ?? '(no index yet)',
      '',
      '## Available article paths and context',
      ...available.map((path, index) => {
        const article = read.articles[index]!
        const context = ['type', 'kind', 'date', 'observed', 'decided', 'status'].flatMap((key) => article.fields[key] ? [`${key}: ${article.fields[key]}`] : [])
        return `- ${path} | ${article.title} | ${context.join(' | ')}`
      }),
      '',
      `## Question`,
      question
    ].join('\n')

    let chosen: { paths: string[]; includeKinds: string[]; reason: string }
    try {
      chosen = parsePaths(await this.model.complete(SYSTEM, user))
    } catch {
      // A selection failure falls back to the previous behaviour rather than
      // failing the question outright.
      this.logger.info('cell_selection_failed', { cell })
      return undefined
    }

    const byPath = new Map(read.articles.map((article) => [article.path.replace(`${cell}/`, ''), article]))
    const explicit = chosen.paths
      .map((path) => byPath.get(path.replace(/^\.?\//, '')))
      .filter((article): article is NonNullable<typeof article> => article !== undefined)
    const invented = chosen.paths.length - explicit.length
    const expanded = read.articles.filter(({ path }) => chosen.includeKinds.includes(path.replace(`${cell}/`, '').split('/')[0]!))
    const articles = [...new Map([...expanded, ...explicit].map((article) => [article.path, article])).values()]

    if (articles.length === 0) {
      this.logger.info('cell_selected_nothing', { cell, proposed: chosen.paths.length, invented })
      return undefined
    }
    this.logger.info('cell_selected', {
      cell, chose: articles.map(({ path }) => path), invented, reason: chosen.reason.slice(0, 120)
    })
    // Navigation instructions and corpus counts are not facts about the project.
    return articles.map((article) => articleRecord(article, projectId))
  }
}
