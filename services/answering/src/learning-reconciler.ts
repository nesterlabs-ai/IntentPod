/**
 * Derives learnings from a whole cell, then reconciles them across cells.
 *
 * Deliberately separate from meeting compilation, and deliberately later. A
 * single meeting cannot show consequence — a decision taken in September is only
 * a lesson once October reveals what it cost — so a per-meeting pass can do
 * nothing but generalise intentions into rules nobody has tested. Reading a
 * whole cell at once puts the decision and its aftermath in the same view.
 *
 * Reconciliation is the second reason this cannot live in the compiler. The
 * useful question is not "did this project learn something" but "does Nester
 * already know this, and does this contradict it". That is answerable only with
 * every cell's learnings in hand, which is why it runs at the org level and
 * writes to the spine.
 */

export type LearningConfidence = 'provisional' | 'proven' | 'contested'

export interface LearningEvidence {
  cell: string
  /** Article or meeting the lesson was drawn from. */
  source: string
  quote: string
  observedAt: string
}

export interface Learning {
  slug: string
  title: string
  /** The portable rule, phrased for a project that has not started. */
  lesson: string
  domain: string
  /** What actually happened. A lesson without one is a preference. */
  outcome: string
  confidence: LearningConfidence
  /** Every cell that has independently reported this. */
  learnedIn: string[]
  evidence: LearningEvidence[]
  status: 'current' | 'superseded'
  supersededBy?: string
  replaces?: string
}

/** What a cell pass proposes, before the org knows whether it is new. */
export interface LearningCandidate {
  slug: string
  title: string
  lesson: string
  domain: string
  outcome: string
  /** Set when the cell explicitly changed its mind about a prior approach. */
  contradicts?: string
  evidence: LearningEvidence
}

export type Reconciliation =
  | { action: 'create'; learning: Learning; why: string }
  | { action: 'reinforce'; slug: string; cell: string; confidence: LearningConfidence; why: string }
  | { action: 'supersede'; slug: string; by: string; why: string }
  | { action: 'skip'; slug: string; why: string }

const STOP = new Set(['that', 'this', 'with', 'from', 'have', 'when', 'they', 'were', 'been', 'will', 'your', 'them', 'than', 'then'])

function terms(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((token) => token.length >= 4 && !STOP.has(token)))
}

/** Jaccard overlap, used only to spot a lesson the org already holds. */
function overlap(left: string, right: string): number {
  const a = terms(left)
  const b = terms(right)
  if (a.size === 0 || b.size === 0) return 0
  const shared = [...a].filter((token) => b.has(token)).length
  return shared / new Set([...a, ...b]).size
}

/** Above this two lessons are treated as the same lesson. */
const SAME_LESSON = 0.45

/**
 * Folds a cell's candidates into what the org already knows.
 *
 * A second cell reporting the same lesson is the strongest signal available that
 * it generalises, so agreement across cells is what promotes a lesson to proven —
 * not the confidence any single project claimed for itself. Disagreement is kept
 * as contested rather than resolved: two projects reaching opposite conclusions
 * usually means a condition nobody has named yet, and averaging them away
 * destroys exactly the information worth having.
 */
export function reconcileLearnings(
  candidates: readonly LearningCandidate[],
  existing: readonly Learning[]
): Reconciliation[] {
  const decisions: Reconciliation[] = []
  const known = existing.map((learning) => ({ ...learning }))

  for (const candidate of candidates) {
    const match = known.find((learning) =>
      learning.status === 'current'
      && learning.domain === candidate.domain
      && (learning.slug === candidate.slug || overlap(learning.lesson, candidate.lesson) >= SAME_LESSON))

    if (match === undefined) {
      const contradicted = candidate.contradicts === undefined ? undefined
        : known.find((learning) => learning.status === 'current'
          && (learning.slug === candidate.contradicts || overlap(learning.lesson, candidate.contradicts!) >= SAME_LESSON))
      const learning: Learning = {
        slug: candidate.slug,
        title: candidate.title,
        lesson: candidate.lesson,
        domain: candidate.domain,
        outcome: candidate.outcome,
        // One cell is never enough to call something proven, however certain it
        // sounded in the room.
        confidence: 'provisional',
        learnedIn: [candidate.evidence.cell],
        evidence: [candidate.evidence],
        status: 'current',
        ...(contradicted ? { replaces: contradicted.slug } : {})
      }
      decisions.push({ action: 'create', learning, why: 'no existing learning covers this' })
      if (contradicted) {
        decisions.push({
          action: 'supersede', slug: contradicted.slug, by: candidate.slug,
          why: `${candidate.evidence.cell} changed from it and recorded the outcome`
        })
        contradicted.status = 'superseded'
      }
      known.push(learning)
      continue
    }

    if (match.learnedIn.includes(candidate.evidence.cell)) {
      decisions.push({ action: 'skip', slug: match.slug, why: `${candidate.evidence.cell} already reported this` })
      continue
    }

    // A second, independent cell is what turns a project's opinion into
    // something Nester knows.
    const confidence: LearningConfidence = match.confidence === 'contested' ? 'contested' : 'proven'
    match.learnedIn = [...match.learnedIn, candidate.evidence.cell]
    match.confidence = confidence
    decisions.push({
      action: 'reinforce', slug: match.slug, cell: candidate.evidence.cell, confidence,
      why: `${match.learnedIn.length} cells now report this`
    })
  }

  return decisions
}

/** Applies reconciliations, returning the spine's new state. */
export function applyReconciliations(
  existing: readonly Learning[],
  decisions: readonly Reconciliation[]
): Learning[] {
  const next = new Map(existing.map((learning) => [learning.slug, { ...learning }]))
  for (const decision of decisions) {
    if (decision.action === 'create') next.set(decision.learning.slug, decision.learning)
    if (decision.action === 'reinforce') {
      const learning = next.get(decision.slug)
      if (learning) {
        learning.learnedIn = [...new Set([...learning.learnedIn, decision.cell])]
        learning.confidence = decision.confidence
      }
    }
    if (decision.action === 'supersede') {
      const learning = next.get(decision.slug)
      if (learning) {
        learning.status = 'superseded'
        learning.supersededBy = decision.by
      }
    }
  }
  return [...next.values()].sort((left, right) => left.slug.localeCompare(right.slug))
}

/** Renders a learning as its spine article. */
export function renderLearning(learning: Learning): string {
  const note = learning.confidence === 'provisional'
    ? '> **Provisional.** One project has reported this. Treat it as a lead until a second engagement confirms it.\n'
    : learning.confidence === 'contested'
      ? '> **Contested.** Projects have reached opposite conclusions. There is probably a condition here nobody has named yet — read both before relying on either.\n'
      : ''
  return [
    '---',
    `title: ${learning.title}`,
    'type: learning',
    `domain: ${learning.domain}`,
    `confidence: ${learning.confidence}`,
    `status: ${learning.status}`,
    `learned_in: ${learning.learnedIn.join(', ')}`,
    ...(learning.supersededBy ? [`superseded_by: ${learning.supersededBy}`] : []),
    ...(learning.replaces ? [`replaces: ${learning.replaces}`] : []),
    '---',
    '',
    `# ${learning.title}`,
    '',
    learning.lesson,
    '',
    note,
    '## What happened',
    '',
    learning.outcome,
    '',
    '## Reported by',
    '',
    ...learning.evidence.map((item) => `- **${item.cell}** (${item.observedAt.slice(0, 10)}), ${item.source}\n  > ${item.quote}`),
    ''
  ].filter((line) => line !== '').join('\n')
}
