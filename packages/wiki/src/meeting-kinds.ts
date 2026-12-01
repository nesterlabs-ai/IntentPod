/**
 * What kind of meeting this was, and therefore what is worth extracting.
 *
 * One extraction schema for every meeting is why a process walkthrough compiled
 * to almost nothing. Asked for decisions, deliverables and milestones, a meeting
 * that spent an hour describing how hiring works today has none to give — so
 * background checks, drug tests and fingerprinting were discussed at length and
 * appear nowhere in the wiki.
 *
 * The fix is not a longer prompt. A design review yields rejected alternatives, a
 * retro yields lessons, a walkthrough yields current-state description, and a
 * standup mostly yields nothing worth keeping because Tracker already holds it.
 * Classify first, then ask for what that kind of meeting actually produces.
 */

export const ARTICLE_KINDS = [
  'decisions', 'deliverables', 'milestones',
  // How something works today. A walkthrough is mostly this, and without it the
  // most common kind of meeting compiles to an empty cell.
  'process',
  // What a system is made of and how it behaves.
  'components',
  // Rules that must hold: compliance, legal, technical limits. Rarely decided in
  // the meeting that states them, so they are not decisions.
  'constraints',
  // What is unresolved. Nothing else captures this, and it is the first thing
  // anyone walking into the next meeting needs.
  'open-questions'
] as const

export type ArticleKind = typeof ARTICLE_KINDS[number]

export const MEETING_KINDS = [
  'kickoff', 'walkthrough', 'design-review', 'standup', 'retro', 'presentation', 'working-session'
] as const

export type MeetingKind = typeof MEETING_KINDS[number]

/**
 * What each kind of meeting is asked to produce.
 *
 * Deliberately narrow per kind. Asking every meeting for everything is how a
 * model invents a decision from a status update: given a slot it will fill it.
 */
export const KIND_SCHEMA: Readonly<Record<MeetingKind, readonly ArticleKind[]>> = {
  kickoff: ['decisions', 'deliverables', 'milestones', 'open-questions'],
  walkthrough: ['process', 'components', 'constraints', 'open-questions'],
  'design-review': ['decisions', 'components', 'constraints', 'open-questions'],
  // A standup's content belongs in Tracker. Only what is blocked and unresolved
  // is worth an article; the rest is status that goes stale within the day.
  standup: ['open-questions'],
  retro: ['open-questions'],
  presentation: ['decisions', 'deliverables', 'open-questions'],
  'working-session': ['decisions', 'process', 'open-questions']
}

/** Whether a retro should also feed the learning derivation pass. */
export function yieldsLearnings(kind: MeetingKind): boolean {
  return kind === 'retro'
}

const KIND_HINTS: ReadonlyArray<readonly [RegExp, MeetingKind]> = [
  [/\b(?:kick[- ]?off|kickoff|project start|initiation)\b/i, 'kickoff'],
  [/\b(?:retro|retrospective|post[- ]?mortem|lessons learned)\b/i, 'retro'],
  [/\b(?:stand[- ]?up|daily|scrum|status call)\b/i, 'standup'],
  [/\b(?:walk[- ]?through|walkthrough|demo|orientation|onboarding|intake|process review|as[- ]is)\b/i, 'walkthrough'],
  [/\b(?:design review|architecture|tech(?:nical)? review|adr|rfc)\b/i, 'design-review'],
  [/\b(?:presentation|readout|showcase|steering|review with)\b/i, 'presentation']
]

/**
 * A first guess from the title, refined by the model reading the transcript.
 *
 * A title is a weak signal — plenty of meetings are called "Sync" — so this only
 * seeds the classification rather than deciding it.
 */
export function kindFromTitle(title: string): MeetingKind | undefined {
  return KIND_HINTS.find(([pattern]) => pattern.test(title))?.[1]
}

export function isMeetingKind(value: string): value is MeetingKind {
  return (MEETING_KINDS as readonly string[]).includes(value)
}

export function isArticleKind(value: string): value is ArticleKind {
  return (ARTICLE_KINDS as readonly string[]).includes(value)
}
