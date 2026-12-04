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
 *
 * Names are not the only way a lesson identifies its project. A link or address
 * points straight at the client, a repository name is often the product's own,
 * and a sentence copied from the project carries its context with it. A lesson
 * states the concept — what was tried, what was chosen and why — in its own words.
 */

export interface IdentifyingTerms {
  /** Client name, its words, and any obvious variants. */
  clients: string[]
  /** People named anywhere in the cell. */
  people: string[]
  /** The cell identifier itself, e.g. RETL. */
  cells: string[]
  /**
   * Project and product names, matched as whole phrases. Unlike a client name
   * these are often built from ordinary words ("Clinic Voice"), so matching one
   * word alone would refuse every lesson about voice.
   */
  projects?: string[]
  /** Repository names, e.g. "acme/invoice-import" or "invoice-import". */
  repositories?: string[]
  /** The project's own text. A lesson must not copy a run of it verbatim. */
  sources?: string[]
}

const SHORT_WORDS = new Set(['the', 'and', 'for', 'inc', 'ltd', 'llc', 'co', 'of', 'st'])

/** Consecutive words shared with the project before a lesson counts as a copy. */
export const VERBATIM_RUN = 8

/** Distinct words worth protecting from a name, ignoring generic ones. */
function nameTokens(value: string): string[] {
  return (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((token) => token.length >= 3 && !SHORT_WORDS.has(token))
}

const words = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** A whole phrase, bounded so "voice" never matches inside "invoice". */
function containsPhrase(text: string, phrase: string): boolean {
  const trimmed = phrase.trim()
  if (trimmed.length < 3) return false
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(trimmed)}(?![\\p{L}\\p{N}])`, 'iu').test(text)
}

// Bare domains are matched only for the endings businesses use for their own
// sites. Tool names such as socket.io or pipecat.ai are what a lesson is about.
const LINK = /\bhttps?:\/\/[^\s)>\]]+|\bwww\.[^\s)>\]]+|\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:com|net|org|co|health|in|uk|de|us|eu)\b/giu
const CONTACT = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu

/**
 * Tracker and version-control identifiers: ticket keys (ABC-123), issue and pull
 * request numbers (#123) and commit hashes. Each points straight back at one
 * project. Standards that share the ticket-key shape (UTF-8, ISO-8601) are not
 * identifiers.
 */
const TICKET = /\b([A-Z][A-Z0-9]{1,9})-\d+\b/gu
const STANDARDS = new Set(['UTF', 'ISO', 'SHA', 'RFC', 'GPT', 'AES', 'TLS', 'SSL', 'HTTP', 'IPV', 'ES', 'ECMA', 'PEP', 'CVE', 'OWASP', 'PCI', 'SOC', 'WCAG', 'IEEE', 'ANSI', 'MP', 'H', 'X'])
const ISSUE = /(?<![\p{L}\p{N}&])#\d+\b/gu
const COMMIT = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gu
/** A repository path such as src/import/validate.ts. Paths name a project's own structure. */
const PATH = /(?<![\p{L}\p{N}])(?:\.{1,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7}\b/gu

export interface LeakFinding {
  term: string
  kind: 'client' | 'person' | 'cell' | 'project' | 'repository' | 'link' | 'contact' | 'reference' | 'path' | 'quote'
}

/** The first run of VERBATIM_RUN or more words the text shares with any source, if one exists. */
function verbatimRun(text: string, sources: readonly string[]): string | undefined {
  const own = words(text)
  if (own.length < VERBATIM_RUN) return undefined
  const grams = new Set<string>()
  for (const source of sources) {
    const tokens = words(source)
    for (let index = 0; index + VERBATIM_RUN <= tokens.length; index++) grams.add(tokens.slice(index, index + VERBATIM_RUN).join(' '))
  }
  for (let index = 0; index + VERBATIM_RUN <= own.length; index++) {
    const gram = own.slice(index, index + VERBATIM_RUN).join(' ')
    if (grams.has(gram)) return gram
  }
  return undefined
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
    if (new RegExp(`\\b${escape(cell)}\\b`, 'iu').test(text)) {
      found.push({ term: cell, kind: 'cell' })
    }
  }
  for (const project of terms.projects ?? []) {
    if (containsPhrase(text, project)) found.push({ term: project, kind: 'project' })
  }
  for (const repository of terms.repositories ?? []) {
    // "owner/name" is checked whole and by its name, since a lesson is more
    // likely to say "the invoice-import service" than the full path.
    const name = repository.split('/').at(-1) ?? repository
    if (containsPhrase(text, repository) || containsPhrase(text, name)) found.push({ term: repository, kind: 'repository' })
  }
  for (const match of text.matchAll(CONTACT)) found.push({ term: match[0], kind: 'contact' })
  const withoutContacts = text.replace(CONTACT, ' ')
  for (const match of withoutContacts.matchAll(LINK)) found.push({ term: match[0], kind: 'link' })
  const withoutLinks = withoutContacts.replace(LINK, ' ')
  for (const match of withoutLinks.matchAll(TICKET)) if (!STANDARDS.has(match[1]!)) found.push({ term: match[0], kind: 'reference' })
  for (const match of withoutLinks.matchAll(ISSUE)) found.push({ term: match[0], kind: 'reference' })
  for (const match of withoutLinks.matchAll(COMMIT)) found.push({ term: match[0], kind: 'reference' })
  for (const match of withoutLinks.matchAll(PATH)) found.push({ term: match[0], kind: 'path' })
  const copied = verbatimRun(text, terms.sources ?? [])
  if (copied !== undefined) found.push({ term: copied, kind: 'quote' })
  return found
}

export function isDeidentified(text: string, terms: IdentifyingTerms): boolean {
  return findIdentifyingLeaks(text, terms).length === 0
}
