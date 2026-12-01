import type { KnowledgeFilter } from '@nester/knowledge'
import type { TaskConstraints } from './agents.js'

/**
 * Turns a date phrase in a question into a window over when things happened.
 *
 * Retrieval is lexical, so "yesterday" matches no record and contributes nothing
 * to the score. A project with one meeting still answers "what happened in
 * yesterday's meeting" correctly, because there is only one thing it could mean —
 * and answers it exactly as wrongly once there are two. Resolving the phrase to a
 * bounded window is what makes the word carry meaning.
 *
 * Windows are computed in UTC from an injected instant, so the same question
 * asked twice in a test resolves identically.
 */

const DAY_MS = 86_400_000

function startOfUtcDay(instant: number): number {
  return Math.floor(instant / DAY_MS) * DAY_MS
}

/** Monday-based week start, matching how project cadence is usually discussed. */
function startOfUtcWeek(instant: number): number {
  const day = startOfUtcDay(instant)
  const weekday = (new Date(day).getUTCDay() + 6) % 7
  return day - weekday * DAY_MS
}

const iso = (instant: number): string => new Date(instant).toISOString()

export interface WhenWindow {
  occurredAfter: string
  occurredBefore: string
  /** The phrase that produced it, for explaining the answer. */
  phrase: string
}

const RELATIVE_DAYS = /\b(?:in |over |during )?the (?:last|past) (\d{1,2}) days?\b/i
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2})\b/

export function resolveWhen(question: string, now: string): WhenWindow | undefined {
  const instant = Date.parse(now)
  if (!Number.isFinite(instant)) return undefined
  const today = startOfUtcDay(instant)

  const isoDate = ISO_DATE.exec(question)
  if (isoDate) {
    const day = Date.parse(`${isoDate[1]!}T00:00:00.000Z`)
    if (Number.isFinite(day)) {
      return { occurredAfter: iso(day), occurredBefore: iso(day + DAY_MS), phrase: isoDate[1]! }
    }
  }

  const relative = RELATIVE_DAYS.exec(question)
  if (relative) {
    const days = Number(relative[1])
    if (days > 0) return { occurredAfter: iso(today - (days - 1) * DAY_MS), occurredBefore: iso(today + DAY_MS), phrase: relative[0] }
  }

  // Order matters: "yesterday" before "today" so the longer phrase is not
  // shadowed, and "last week" before "week".
  if (/\byesterday(?:'s|’s)?\b/i.test(question)) {
    return { occurredAfter: iso(today - DAY_MS), occurredBefore: iso(today), phrase: 'yesterday' }
  }
  if (/\btoday(?:'s|’s)?\b|\bthis morning\b/i.test(question)) {
    return { occurredAfter: iso(today), occurredBefore: iso(today + DAY_MS), phrase: 'today' }
  }
  if (/\b(?:last|previous) week\b/i.test(question)) {
    const start = startOfUtcWeek(instant)
    return { occurredAfter: iso(start - 7 * DAY_MS), occurredBefore: iso(start), phrase: 'last week' }
  }
  if (/\bthis week\b/i.test(question)) {
    return { occurredAfter: iso(startOfUtcWeek(instant)), occurredBefore: iso(today + DAY_MS), phrase: 'this week' }
  }
  if (/\b(?:last|previous) month\b/i.test(question)) {
    const start = new Date(Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth(), 1)).getTime()
    const previous = new Date(Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth() - 1, 1)).getTime()
    return { occurredAfter: iso(previous), occurredBefore: iso(start), phrase: 'last month' }
  }
  return undefined
}

/** The window as a knowledge filter, or undefined when no phrase was found. */
export function whenFilter(question: string, now: string): KnowledgeFilter | undefined {
  const window = resolveWhen(question, now)
  if (window === undefined) return undefined
  return { occurredAfter: window.occurredAfter, occurredBefore: window.occurredBefore }
}

/** Executes a planner-selected temporal meaning without classifying words again. */
export function plannedWhenFilter(constraints: TaskConstraints | undefined, now: string): KnowledgeFilter | undefined {
  if (!constraints) return undefined
  const instant = Date.parse(now)
  if (!Number.isFinite(instant)) return undefined
  const today = startOfUtcDay(instant)
  let after: number | undefined
  let before: number | undefined

  if (constraints.onDate) {
    const day = Date.parse(`${constraints.onDate}T00:00:00.000Z`)
    if (!Number.isFinite(day) || iso(day).slice(0, 10) !== constraints.onDate) return undefined
    after = day
    before = day + DAY_MS
  } else if (constraints.lastDays !== undefined) {
    after = today - (constraints.lastDays - 1) * DAY_MS
    before = today + DAY_MS
  } else if (constraints.timeRange === 'today') {
    after = today
    before = today + DAY_MS
  } else if (constraints.timeRange === 'yesterday') {
    after = today - DAY_MS
    before = today
  } else if (constraints.timeRange === 'this_week') {
    after = startOfUtcWeek(instant)
    before = today + DAY_MS
  } else if (constraints.timeRange === 'previous_week') {
    before = startOfUtcWeek(instant)
    after = before - 7 * DAY_MS
  } else if (constraints.timeRange === 'previous_month') {
    before = new Date(Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth(), 1)).getTime()
    after = new Date(Date.UTC(new Date(before).getUTCFullYear(), new Date(before).getUTCMonth() - 1, 1)).getTime()
  }
  return after === undefined || before === undefined ? undefined : { occurredAfter: iso(after), occurredBefore: iso(before) }
}
