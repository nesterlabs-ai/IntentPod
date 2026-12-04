import { findIdentifyingLeaks, type IdentifyingTerms } from './deidentify.js'
import { readCellDeclarations } from './declarations.js'
import { INDUSTRIES, TECHNOLOGIES } from './taxonomy.js'
import type { WikiCell, WikiCellReader } from './cell-reader.js'

/**
 * Derives portable lessons from a whole cell, once.
 *
 * Deliberately separate from meeting compilation and deliberately later. One
 * meeting cannot show consequence — a decision taken in September becomes a
 * lesson only when October reveals what it cost — so a per-meeting pass can do
 * nothing but generalise intentions into rules nobody has tested. Reading the
 * cell entire puts a decision and its aftermath in the same view.
 *
 * Two gates, both mechanical, because the model proposing a lesson is the same
 * one that would be judging whether it earned it:
 *
 * An outcome must be grounded in the cell. Without that, "we chose X" becomes
 * "X works" and the next project inherits a preference dressed as evidence.
 *
 * A lesson must carry no client, person or project name. That is what lets it be
 * read by anyone at Nester while the cell it came from stays closed, and it has
 * to hold at write time: a leak cannot be fixed later by tightening permissions.
 */

export interface LearningCandidateDraft {
  slug: string
  title: string
  lesson: string
  domain: string
  outcome: string
  contradicts?: string
}

export interface DerivationModel {
  complete(system: string, user: string): Promise<string>
}

export interface DerivationLogger {
  info(event: string, fields?: Record<string, unknown>): void
}

export interface DerivedLearning extends LearningCandidateDraft {
  cell: string
  /** The article the outcome was grounded in. */
  source: string
}

export interface DerivationResult {
  cell: string
  accepted: DerivedLearning[]
  /** Proposals refused, with why, so a silent drop is never the whole story. */
  rejected: Array<{ slug: string; reason: string }>
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const SYSTEM = [
  'You read a whole project wiki and extract lessons that would help a different project.',
  'Return only JSON: {"learnings":[{"slug":"kebab-case","title":"short noun phrase","lesson":"the portable rule, phrased for a project that has not started","domain":"one term","outcome":"what actually happened and what it cost or saved","contradicts":"the prior approach this replaced, if the project changed its mind"}]}',
  `domain must be exactly one of: ${[...INDUSTRIES, ...TECHNOLOGIES].join(', ')}`,
  'A lesson is portable. "Healthcare work needs HIPAA compliance", "use pipecat for real-time voice rather than building transport", "we moved off that model because latency was too high" are lessons. "We kept the page in stealth until January" is not — it is true only here.',
  'outcome must describe something that already happened and its consequence. If nothing has happened yet there is no lesson. Restating the decision is not an outcome.',
  'Never name the client, any person, the project, its product or its repository, and never include a link or address. Write so someone with no access to this project can read it: state the concept — what was tried, what was chosen and why — not the use case.',
  'Write in your own words. A sentence copied from the project carries its context with it and is refused.',
  'Most projects yield no lessons, especially early ones where nothing has played out. Return an empty array rather than promoting a decision into a rule.'
].join('\n')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const DOMAINS: ReadonlySet<string> = new Set([...INDUSTRIES, ...TECHNOLOGIES])

function readDraft(value: unknown): LearningCandidateDraft | undefined {
  if (!isRecord(value)) return undefined
  const { slug, title, lesson, domain, outcome } = value
  if (typeof slug !== 'string' || !SLUG.test(slug)) return undefined
  if (typeof title !== 'string' || title.trim() === '') return undefined
  if (typeof lesson !== 'string' || lesson.trim() === '') return undefined
  if (typeof outcome !== 'string' || outcome.trim() === '') return undefined
  if (typeof domain !== 'string' || !DOMAINS.has(domain.trim().toLowerCase())) return undefined
  return {
    slug, title: title.trim(), lesson: lesson.trim(), domain: domain.trim().toLowerCase(), outcome: outcome.trim(),
    ...(typeof value.contradicts === 'string' && value.contradicts.trim() !== '' ? { contradicts: value.contradicts.trim() } : {})
  }
}

/** Words worth requiring in the cell before believing an outcome happened. */
function distinctive(value: string): string[] {
  const stop = new Set(['this', 'that', 'with', 'from', 'have', 'were', 'been', 'they', 'them', 'than', 'then', 'when', 'what', 'which', 'because', 'after', 'before', 'about'])
  return [...new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((token) => token.length >= 4 && !stop.has(token)))]
}

/**
 * Whether the cell actually contains what the outcome claims.
 *
 * The same standard the compiler applies to a statement: the words must be
 * present in the source, or the model has generalised beyond what anyone wrote.
 */
function outcomeGrounded(outcome: string, cell: WikiCell): { grounded: boolean; source?: string } {
  const index = groundedIn(outcome, cell.articles.map((article) => `${article.title} ${article.body}`))
  return index === undefined ? { grounded: false } : { grounded: true, source: cell.articles[index]!.path }
}

/**
 * Which of the texts records what an outcome claims, if any: at least half of
 * its distinctive words, and never fewer than two, must appear in one text.
 * Shared with delivery lessons, whose texts are a project's own change records.
 */
export function groundedIn(outcome: string, texts: readonly string[]): number | undefined {
  const wanted = distinctive(outcome)
  if (wanted.length < 2) return undefined
  const index = texts.findIndex((text) => {
    const present = new Set(distinctive(text))
    return wanted.filter((token) => present.has(token)).length >= Math.max(2, Math.ceil(wanted.length * 0.5))
  })
  return index < 0 ? undefined : index
}

/** Where a cell records the lessons it contributed to the spine. */
export function isLearningRecord(cell: string, path: string): boolean {
  return path.startsWith(`${cell}/learnings/`)
}

/** People named across the cell, so a lesson cannot mention one. */
function peopleIn(cell: WikiCell): string[] {
  const names = new Set<string>()
  for (const article of cell.articles) {
    for (const match of article.body.matchAll(/—\s*([A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){0,3}),/gu)) names.add(match[1]!)
    for (const match of article.body.matchAll(/\*\*([A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){0,3})\*\*/gu)) names.add(match[1]!)
    const owner = article.fields.owner
    if (owner) names.add(owner)
  }
  return [...names]
}

export async function deriveLearnings(
  root: string,
  cellName: string,
  reader: WikiCellReader,
  model: DerivationModel,
  logger: DerivationLogger = { info: () => undefined }
): Promise<DerivationResult> {
  const read = await reader.read(cellName)
  // The cell's own record of lessons it contributed is the output of this pass,
  // not evidence for it; reading it back would let a lesson ground itself.
  const cell = read && { ...read, articles: read.articles.filter((article) => !isLearningRecord(cellName, article.path)) }
  if (cell === undefined || cell.articles.length === 0) return { cell: cellName, accepted: [], rejected: [] }

  const declaration = (await readCellDeclarations(root)).get(cellName)
  const terms: IdentifyingTerms = {
    clients: declaration?.client ? [declaration.client] : [],
    people: peopleIn(cell),
    cells: [cellName],
    projects: declaration?.name && declaration.name !== cellName ? [declaration.name] : [],
    repositories: declaration?.repositories ?? [],
    sources: cell.articles.map((article) => `${article.title}\n${article.body}`)
  }

  const user = [
    `Project domains: ${[...(declaration?.industry ?? []), ...(declaration?.tech ?? [])].join(', ') || 'unclassified'}`,
    '',
    ...cell.articles.map((article) => `## ${article.path}\n${article.body}`)
  ].join('\n\n')

  let drafts: unknown[]
  try {
    const raw = await model.complete(SYSTEM, user)
    const parsed: unknown = JSON.parse(raw.replace(/\/\/[^\n]*/g, '').replace(/,(\s*[}\]])/gu, '$1'))
    drafts = isRecord(parsed) && Array.isArray(parsed.learnings) ? parsed.learnings : []
  } catch {
    logger.info('learning_derivation_failed', { cell: cellName })
    return { cell: cellName, accepted: [], rejected: [] }
  }

  const accepted: DerivedLearning[] = []
  const rejected: Array<{ slug: string; reason: string }> = []
  for (const value of drafts) {
    const draft = readDraft(value)
    if (draft === undefined) {
      rejected.push({ slug: isRecord(value) && typeof value.slug === 'string' ? value.slug : '(malformed)', reason: 'does not satisfy the learning shape' })
      continue
    }
    const { grounded, source } = outcomeGrounded(draft.outcome, cell)
    if (!grounded) {
      rejected.push({ slug: draft.slug, reason: 'outcome is not grounded in the cell' })
      continue
    }
    // The slug is checked too: it becomes the lesson's path, which everyone can see.
    const leaks = [draft.slug.replace(/-/gu, ' '), draft.title, draft.lesson, draft.outcome, draft.contradicts ?? ''].flatMap((field) => findIdentifyingLeaks(field, terms))
    if (leaks.length > 0) {
      const leak = leaks[0]!
      // The copied words stay out of the reason: it is read by operators who may not be members.
      rejected.push({ slug: draft.slug, reason: leak.kind === 'quote' ? 'copies the project verbatim' : `names ${leak.kind} "${leak.term}"` })
      continue
    }
    accepted.push({ ...draft, cell: cellName, source: source! })
  }

  logger.info('learnings_derived', { cell: cellName, accepted: accepted.length, rejected: rejected.length })
  return { cell: cellName, accepted, rejected }
}
