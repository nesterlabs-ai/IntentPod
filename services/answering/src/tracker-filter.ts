import type { KnowledgeFilter } from '@nester/knowledge'
import type { TaskConstraints } from './agents.js'

/**
 * Tracker states that mean the work has stopped.
 *
 * Space lets a project configure its own statuses, so this is a default rather
 * than a closed set. A project whose statuses differ will need these supplied as
 * configuration alongside its authority matrix; until then an unknown status is
 * treated as live, which keeps unfinished work visible instead of hiding it.
 */
export const TERMINAL_STATUSES = ['Done', 'Cancelled'] as const

/**
 * Question shapes that name a result set structurally.
 *
 * These are matched mechanically rather than asked of the model. A filter decides
 * which records an answer may draw on, so it belongs on the deterministic side of
 * the trust boundary: "overdue" must mean a date comparison every time, not
 * whatever the model inferred on this run. The vocabulary is deliberately small —
 * an unmatched question simply falls through to lexical retrieval, which is the
 * behaviour that exists today.
 */
const OVERDUE = /\b(?:overdue|past due|late|slipped|missed (?:the )?(?:due|deadline))\b/i
const UNOWNED = /\b(?:unassigned|unowned|no owner|nobody owns|without an owner)\b/i
const OPEN = /\b(?:open|outstanding|remaining|pending|unfinished|incomplete|still (?:to do|open)|not done|working on|in progress|left to do)\b/i
const CLOSED = /\b(?:done|completed|complete|closed|finished)\b/i
/**
 * Delivery and closure asked of the project, not of its issues.
 *
 * These questions must never become an issue-status filter. RETL today has four
 * issues, all Done, all kickoff admin — a "4 of 4 complete" result set would read
 * as delivered while no build work is tracked at all. Project lifecycle is a
 * declared state with its own authority, so until that exists these questions
 * fall through rather than borrow a misleading answer from issue counts.
 */
const LIFECYCLE = /\b(?:project|engagement|milestone|deliverable)\b[^?]{0,60}?\b(?:delivered|deliver|closed|close|complete|completed|done|finished|shipped|accepted|signed off|wrapped)\b/i

export interface TrackerFilterOptions {
  /** ISO-8601 instant used as "now" for due-date comparison. */
  now: string
  terminalStatuses?: readonly string[]
}

/**
 * Derives a structured filter from a tracker question, or undefined when the
 * question names no structural constraint and lexical retrieval should stand.
 */
export function trackerFilter(question: string, options: TrackerFilterOptions): KnowledgeFilter | undefined {
  const terminal = [...(options.terminalStatuses ?? TERMINAL_STATUSES)]
  const today = options.now.slice(0, 10)
  if (LIFECYCLE.test(question)) return undefined
  // Project summaries answer status questions as well as issues do, and carry no
  // issue facets to match on, so they must stay in scope. Document chunks are
  // excluded: a structural question about work is not asking about prose.
  const filter: KnowledgeFilter = { kinds: ['issue', 'project'] }
  let constrained = false

  if (OVERDUE.test(question)) {
    // Overdue is unfinished work whose date has passed. Completed work is never
    // overdue however late it was, and undated work is excluded by the index
    // rather than guessed at.
    filter.statusNot = terminal
    filter.dueBefore = today
    constrained = true
  } else if (OPEN.test(question)) {
    filter.statusNot = terminal
    constrained = true
  } else if (CLOSED.test(question)) {
    filter.status = terminal
    constrained = true
  }

  if (UNOWNED.test(question)) {
    filter.assignee = ['unassigned']
    constrained = true
  }

  return constrained ? filter : undefined
}

/** Executes the model-adjudicated tracker constraint enums. */
export function plannedTrackerFilter(constraints: TaskConstraints | undefined, options: TrackerFilterOptions): KnowledgeFilter | undefined {
  if (!constraints) return undefined
  const terminal = [...(options.terminalStatuses ?? TERMINAL_STATUSES)]
  const filter: KnowledgeFilter = { kinds: ['issue', 'project'] }
  let constrained = false

  if (constraints.due === 'overdue') {
    filter.statusNot = terminal
    filter.dueBefore = options.now.slice(0, 10)
    constrained = true
  } else if (constraints.trackerState === 'open') {
    filter.statusNot = terminal
    constrained = true
  } else if (constraints.trackerState === 'closed') {
    filter.status = terminal
    constrained = true
  }

  if (constraints.ownership === 'unassigned') {
    filter.assignee = ['unassigned']
    constrained = true
  } else if (constraints.ownership === 'assigned') {
    filter.hasAssignee = true
    constrained = true
  }
  return constrained ? filter : undefined
}
