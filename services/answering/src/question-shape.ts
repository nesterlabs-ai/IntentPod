import type { KnowledgeFilter } from '@nester/knowledge'

import { trackerFilter } from './tracker-filter.js'
import { whenFilter } from './when.js'

/**
 * Works out what a question is actually asking for, before anything is retrieved.
 *
 * Every retrieval failure this system has had is the same shape: the signal that
 * identifies the answer is not a word in the answer. "What is overdue" matches no
 * record containing that word; "summarise today's meeting" shares only "meeting"
 * with the article that answers it; "what is pending on me" names a person the
 * document never mentions. Ranking documents by vocabulary can only ever serve
 * the questions whose vocabulary already appears in them.
 *
 * So constraints are extracted first and words rank what survives, rather than
 * words deciding what is even considered.
 */

/**
 * How an answer should be produced.
 *
 * A briefing is not a search. "Brief me before the meeting" wants the last
 * meeting, what is still open, what is due next and what the asker owes —
 * assembled, not matched. A cell is small enough to read whole, which is the
 * point of compiling it.
 */
export type AnswerShape = 'lookup' | 'briefing' | 'personal'

export interface QuestionShape {
  shape: AnswerShape
  /**
   * Set by "the last meeting", "latest call", "most recent standup".
   *
   * Ordinal recency, not a calendar window. "Summarise last meeting" shares only
   * the word "meeting" with the article answering it — one term, correctly below
   * the threshold — and no date is named, so neither vocabulary nor a window can
   * find it. What the asker means is simply the newest one.
   */
  mostRecentOfKind?: string
  /** Structured narrowing, when the question named any. */
  filter?: KnowledgeFilter
  /** Set when the question is about the asker rather than the project. */
  aboutAsker: boolean
  /** Article kinds the question is asking after, by directory. */
  articleKinds: string[]
  /** Why this shape was chosen, for the answer to explain itself. */
  reason: string
}

const BRIEFING = new RegExp([
  '\\b(?:brief|briefing|catch me up|bring me up to speed|get me up to speed)\\b',
  '\\bprep(?:are|ping)?\\s+(?:me\\s+)?(?:for|before)\\b',
  '\\bbefore (?:the|our|my|tomorrow|next)\\b.*\\bmeeting\\b',
  '\\b(?:project|current) status\\b',
  "\\bwhere (?:are|do) we (?:at|stand)\\b",
  "\\bwhat(?:'s| is) (?:the )?(?:latest|status|going on|next)\\b",
  '\\bhow(?:\\047s| is) (?:the |it )?(?:project |going)\\b',
  '\\boverview of\\b'
].join('|'), 'i')

/**
 * First person, and only where it means the asker rather than the group.
 *
 * "What is on me" is personal; "what did we decide" is not. Treating "we" as
 * personal would turn every project question into a question about one person.
 */
const ABOUT_ASKER = new RegExp([
  '\\b(?:on me|for me|to me|my|mine|assigned to me)\\b',
  '\\b(?:am|did|do|should|must) i\\b',
  '\\bi (?:own|owe|owns|commit|committed|need|should|must|have to|took on)\\b'
].join('|'), 'i')

const MOST_RECENT = /\b(?:last|latest|previous|most recent|the recent)\s+(?:meeting|call|session|standup|workshop|sync|review)\b/i

const ARTICLE_KIND = [
  { dir: 'decisions', pattern: /\b(?:decision|decided|decide|agreed|agreement)\b/i },
  { dir: 'deliverables', pattern: /\b(?:deliverable|deliver|produce|building|artifact)\b/i },
  { dir: 'milestones', pattern: /\b(?:milestone|due|deadline|delivery date|when is .* due)\b/i },
  { dir: 'meetings', pattern: /\b(?:meeting|call|session|standup|workshop|kickoff|kick[- ]off|discussed)\b/i }
] as const

export interface QuestionShapeOptions {
  /** ISO-8601 instant used as now, so the same question resolves twice alike. */
  now: string
}

export function resolveQuestionShape(question: string, options: QuestionShapeOptions): QuestionShape {
  const aboutAsker = ABOUT_ASKER.test(question)
  const mostRecent = MOST_RECENT.test(question) ? 'meetings' : undefined
  const articleKinds = ARTICLE_KIND.filter(({ pattern }) => pattern.test(question)).map(({ dir }) => dir)

  const when = whenFilter(question, options.now)
  const tracker = trackerFilter(question, { now: options.now })
  const filter = when || tracker
    ? { ...(tracker ?? {}), ...(when ?? {}) } as KnowledgeFilter
    : undefined

  // A briefing wins over the others: "brief me before the meeting" mentions a
  // meeting and the asker, but wants the assembled picture, not one article.
  if (BRIEFING.test(question)) {
    return { shape: 'briefing', ...(filter ? { filter } : {}), ...(mostRecent ? { mostRecentOfKind: mostRecent } : {}), aboutAsker, articleKinds, reason: 'asked for a briefing or project status' }
  }
  if (aboutAsker) {
    return { shape: 'personal', ...(filter ? { filter } : {}), ...(mostRecent ? { mostRecentOfKind: mostRecent } : {}), aboutAsker, articleKinds, reason: 'asked about the person asking' }
  }
  return {
    shape: 'lookup',
    ...(filter ? { filter } : {}),
    ...(mostRecent ? { mostRecentOfKind: mostRecent } : {}),
    aboutAsker,
    articleKinds,
    reason: filter ? 'named a structural constraint' : 'answered by matching the question to article text'
  }
}

/** Whether a record's path is one of the article kinds the question asked after. */
export function matchesArticleKind(recordId: string, kinds: readonly string[]): boolean {
  if (kinds.length === 0) return true
  return kinds.some((kind) => recordId.includes(`/${kind}/`))
}
