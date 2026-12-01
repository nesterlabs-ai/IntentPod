/**
 * Whether a lesson is safe to read without the project that taught it.
 *
 * This is the property that makes learnings org-readable while cells stay
 * closed. "Pipecat cut latency from 900ms to 400ms" discloses nothing; "we told
 * ExampleRetail to stay in stealth" discloses a client's commercial position, and
 * no amount of access control at read time fixes a lesson that carries the
 * disclosure in its own text.
 *
 * So it is enforced when the learning is written. Getting this wrong is not
 * recoverable by tightening permissions later — it would mean recompiling every
 * learning ever derived.
 *
 * Mechanical rather than asked of the model: the model proposing the learning is
 * the same one that would be judging whether it leaked, and a check that can be
 * talked out of is not a check.
 */

export interface IdentifyingTerms {
  /** Client name, its words, and any obvious variants. */
  clients: string[]
  /** People named anywhere in the cell. */
  people: string[]
  /** The cell identifier itself, e.g. RETL. */
  cells: string[]
}

const SHORT_WORDS = new Set(['the', 'and', 'for', 'inc', 'ltd', 'llc', 'co', 'of', 'st'])

/** Distinct words worth protecting from a name, ignoring generic ones. */
function nameTokens(value: string): string[] {
  return (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((token) => token.length >= 3 && !SHORT_WORDS.has(token))
}

export interface LeakFinding {
  term: string
  kind: 'client' | 'person' | 'cell'
}

/**
 * Identifying terms appearing in a lesson.
 *
 * Whole words only: a lesson about "care pathways" must not trip on a client
 * called Care Systems, and one about "voice" must not trip on a person named
 * Joyce. Surnames and forenames are checked separately because a lesson naming
 * only "Kyle" identifies him just as well as the full name would.
 */
export function findIdentifyingLeaks(text: string, terms: IdentifyingTerms): LeakFinding[] {
  const haystack = new Set(nameTokens(text))
  const found: LeakFinding[] = []
  const check = (values: string[], kind: LeakFinding['kind']): void => {
    for (const value of values) {
      for (const token of nameTokens(value)) {
        if (haystack.has(token)) found.push({ term: token, kind })
      }
    }
  }
  check(terms.clients, 'client')
  check(terms.people, 'person')
  // A cell identifier is short and often an acronym, so it is matched exactly
  // rather than tokenised, to avoid rejecting an unrelated three-letter word.
  for (const cell of terms.cells) {
    if (new RegExp(`\\b${cell.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'iu').test(text)) {
      found.push({ term: cell, kind: 'cell' })
    }
  }
  return found
}

export function isDeidentified(text: string, terms: IdentifyingTerms): boolean {
  return findIdentifyingLeaks(text, terms).length === 0
}
