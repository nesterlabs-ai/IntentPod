/**
 * Two axes, because the questions come along both.
 *
 * "How many healthcare projects have we done" and "have we built voice AI
 * before" are different cuts through the same set of cells, so a cell carries
 * what business it was in and what was built, independently. A voice product for
 * a hospital is healthcare and voice; classifying it as one or the other loses
 * whichever question comes second.
 *
 * Both lists are closed. An open vocabulary drifts — "health", "healthcare",
 * "medical" — until a domain question silently misses whole projects, and the
 * failure is invisible because an answer still comes back.
 */

export const INDUSTRIES = [
  'healthcare', 'fintech', 'retail', 'education', 'nonprofit',
  'logistics', 'media', 'public-sector', 'internal'
] as const

export const TECHNOLOGIES = [
  'voice', 'web', 'mobile', 'agents', 'data', 'infra', 'design', 'integration'
] as const

export type Industry = typeof INDUSTRIES[number]
export type Technology = typeof TECHNOLOGIES[number]

export interface CellTaxonomy {
  industry: Industry[]
  tech: Technology[]
}

const INDUSTRY_SET: ReadonlySet<string> = new Set(INDUSTRIES)
const TECHNOLOGY_SET: ReadonlySet<string> = new Set(TECHNOLOGIES)

export function isIndustry(value: string): value is Industry {
  return INDUSTRY_SET.has(value)
}

export function isTechnology(value: string): value is Technology {
  return TECHNOLOGY_SET.has(value)
}

/**
 * Reads a cell's declared taxonomy, keeping only recognised terms.
 *
 * An unrecognised term is dropped rather than carried through, so a typo cannot
 * create a domain nobody will ever query and nobody will notice is empty.
 */
export function readTaxonomy(fields: Record<string, string>): CellTaxonomy {
  const split = (value: string | undefined): string[] =>
    (value ?? '').split(/[,\s]+/).map((term) => term.trim().toLowerCase()).filter((term) => term !== '')
  return {
    industry: split(fields.industry).filter(isIndustry),
    tech: split(fields.tech).filter(isTechnology)
  }
}

/** Terms a cell declared that this vocabulary does not recognise. */
export function unrecognisedTerms(fields: Record<string, string>): string[] {
  const split = (value: string | undefined): string[] =>
    (value ?? '').split(/[,\s]+/).map((term) => term.trim().toLowerCase()).filter((term) => term !== '')
  return [
    ...split(fields.industry).filter((term) => !isIndustry(term)),
    ...split(fields.tech).filter((term) => !isTechnology(term))
  ]
}
