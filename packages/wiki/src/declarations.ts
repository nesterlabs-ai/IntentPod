import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { isIndustry, isTechnology, type Industry, type Technology } from './taxonomy.js'

/**
 * What each cell is, declared rather than inferred.
 *
 * Industry and technology could be guessed from a transcript, and guessing is
 * precisely wrong here: a wrong industry does not produce a visible error, it
 * produces a domain question that quietly returns the wrong set of projects.
 * Someone asking what compliance applies to healthcare work should not be
 * answered from a project a model decided was healthcare.
 *
 * Held in the spine because it describes the shape of Nester's portfolio, not
 * the contents of any project, and copied into each cell index at compile time
 * so a cell is self-describing without becoming a second source of truth.
 */

export interface CellDeclaration {
  name: string
  industry: Industry[]
  tech: Technology[]
  /**
   * Who the work was for.
   *
   * Declared per cell but belonging to the spine: a client outlives the
   * engagement, and a second project for the same client should link to what is
   * already known rather than restate it. Absent for internal work.
   */
  client?: string
  /**
   * Repositories the work lives in, e.g. "acme/invoice-import". Never shown;
   * held so a lesson derived from the cell cannot name one.
   */
  repositories?: string[]
}

const DECLARATIONS = '_spine/cells.yaml'

/**
 * Minimal reader for the declaration file.
 *
 * A YAML parser is a dependency this needs no part of: the file is a flat map of
 * cell to three scalar fields, and keeping it hand-editable matters more than
 * supporting the rest of the format.
 */
export function parseDeclarations(text: string): Map<string, CellDeclaration> {
  const cells = new Map<string, CellDeclaration>()
  let current: string | undefined
  for (const raw of text.split('\n')) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue
    const top = /^([A-Za-z0-9][A-Za-z0-9._-]*):\s*$/.exec(raw)
    if (top) {
      current = top[1]!
      cells.set(current, { name: current, industry: [], tech: [] })
      continue
    }
    const field = /^\s+([a-z]+):\s*(.+)$/.exec(raw)
    if (!field || current === undefined) continue
    const [, key, value] = field
    const entry = cells.get(current)!
    const list = (value ?? '').replace(/^\[|\]$/g, '').split(/[,\s]+/)
      .map((term) => term.trim().replace(/^["']|["']$/g, '').toLowerCase()).filter((term) => term !== '')
    if (key === 'name') entry.name = value!.trim().replace(/^["']|["']$/g, '')
    if (key === 'client') entry.client = value!.trim().replace(/^["']|["']$/g, '')
    if (key === 'repositories') entry.repositories = list
    // Unrecognised terms are dropped here too, so the declaration cannot invent
    // a domain that no question will ever match.
    if (key === 'industry') entry.industry = list.filter(isIndustry)
    if (key === 'tech') entry.tech = list.filter(isTechnology)
  }
  return cells
}

export async function readCellDeclarations(root: string): Promise<Map<string, CellDeclaration>> {
  try {
    return parseDeclarations(await readFile(resolve(root, DECLARATIONS), 'utf8'))
  } catch {
    // No declarations yet means cells are unclassified, which the registry
    // reports honestly rather than filling in.
    return new Map()
  }
}
