import { readTaxonomy, unrecognisedTerms, type CellTaxonomy, type Industry, type Technology } from './taxonomy.js'
import type { WikiCellReader } from './cell-reader.js'

/**
 * What Nester knows about its own projects, independent of their contents.
 *
 * "How many healthcare projects have we done" and "have we built voice AI
 * before" are answered here, without opening a cell. That separation is the
 * point: the existence of a project, the industry it served and what was built
 * are facts about Nester, while the meeting notes belong to whoever is on it.
 * Someone can learn that three healthcare projects exist and still only be able
 * to read the one they work on.
 *
 * Generated from the cells rather than maintained by hand, because a registry
 * that drifts from what exists answers domain questions by silently omitting
 * projects, and nothing about the answer looks wrong.
 */

export interface RegisteredCell {
  cell: string
  name: string
  industry: Industry[]
  tech: Technology[]
  /** Date of the earliest and latest article, as evidence of the project's span. */
  firstSeen?: string
  lastSeen?: string
  articleCount: number
  meetingCount: number
  /** Terms the cell declared that the vocabulary does not recognise. */
  unrecognised: string[]
}

export interface CellRegistry {
  generatedAt: string
  cells: RegisteredCell[]
}

const DATE_FIELDS = ['date', 'decided', 'due', 'first_learned']

function articleDate(fields: Record<string, string>): string | undefined {
  for (const key of DATE_FIELDS) {
    const value = fields[key]
    if (value && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10)
  }
  return undefined
}

export async function buildCellRegistry(reader: WikiCellReader, now: () => string = () => new Date().toISOString()): Promise<CellRegistry> {
  const cells: RegisteredCell[] = []
  for (const cell of await reader.cells()) {
    const read = await reader.read(cell)
    if (read === undefined) continue
    // The index declares the taxonomy; articles supply the dates. Neither is
    // inferred from prose, so an unclassified cell is visibly unclassified
    // rather than quietly filed under a guess.
    const indexFields = read.index?.fields ?? {}
    const taxonomy: CellTaxonomy = readTaxonomy(indexFields)
    const dates = read.articles.map(({ fields }) => articleDate(fields)).filter((d): d is string => d !== undefined).sort()
    cells.push({
      cell,
      name: indexFields.name ?? indexFields.title ?? cell,
      industry: taxonomy.industry,
      tech: taxonomy.tech,
      ...(dates[0] ? { firstSeen: dates[0] } : {}),
      ...(dates.at(-1) ? { lastSeen: dates.at(-1)! } : {}),
      articleCount: read.articles.length,
      meetingCount: read.articles.filter(({ path }) => path.includes('/meetings/')).length,
      unrecognised: unrecognisedTerms(indexFields)
    })
  }
  return { generatedAt: now(), cells: cells.sort((left, right) => left.cell.localeCompare(right.cell)) }
}

export interface RegistryQuery {
  industry?: Industry
  tech?: Technology
}

/** Cells matching a domain cut, newest activity first. */
export function selectCells(registry: CellRegistry, query: RegistryQuery): RegisteredCell[] {
  return registry.cells
    .filter((entry) => query.industry === undefined || entry.industry.includes(query.industry))
    .filter((entry) => query.tech === undefined || entry.tech.includes(query.tech))
    .sort((left, right) => (right.lastSeen ?? '').localeCompare(left.lastSeen ?? ''))
}

/**
 * Renders the registry for a reader who may not be on any of these projects.
 *
 * Deliberately contains no project content — a name, its domains and when it ran.
 * That is what makes it answerable for any employee while the cells stay closed.
 */
export function renderRegistry(registry: CellRegistry, matching?: RegisteredCell[]): string {
  const rows = matching ?? registry.cells
  if (rows.length === 0) return 'No projects match.'
  return rows.map((entry) => {
    const domains = [...entry.industry, ...entry.tech].join(', ') || 'unclassified'
    const span = entry.firstSeen && entry.lastSeen && entry.firstSeen !== entry.lastSeen
      ? `${entry.firstSeen} to ${entry.lastSeen}`
      : entry.lastSeen ?? 'no dated activity'
    return `- **${entry.name}** (${entry.cell}) — ${domains}; ${span}; ${entry.meetingCount} meeting(s)`
  }).join('\n')
}
