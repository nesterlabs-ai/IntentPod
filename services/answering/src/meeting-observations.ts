import type { Observation } from './authority.js'

/**
 * Turns what was said about a tracked issue into observations.
 *
 * Entity resolution is the hard part of this system and the place it would most
 * easily produce confident nonsense. So it is deliberately narrow: only an
 * explicit identifier — RETL-3 — links a remark to an issue. "That prerequisites
 * thing we discussed" resolves to nothing and is dropped, because an observation
 * attached to the wrong issue is worse than no observation at all.
 *
 * Nothing here changes tracker state. These are advisory assertions that let the
 * answer say a record looks stale, which a human then reconciles.
 */

const IDENTIFIER = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/g

/** Completion language, and the tracker value each maps to. */
const STATE_PHRASES: ReadonlyArray<{ pattern: RegExp; value: string }> = [
  { pattern: /\b(?:is |are |was |were |been |already )?(?:done|closed|complete|completed|finished|shipped|wrapped up)\b/i, value: 'Done' },
  { pattern: /\b(?:cancell?ed|dropped|abandoned|no longer doing)\b/i, value: 'Cancelled' },
  { pattern: /\b(?:in progress|underway|started|working on it|being worked)\b/i, value: 'In Progress' },
  { pattern: /\b(?:blocked|stuck|on hold|waiting on)\b/i, value: 'Blocked' }
]

/**
 * Hedged or negated speech states nothing.
 *
 * "I don't think RETL-3 is done" and "is RETL-3 done?" both contain the
 * completion phrase and neither asserts it. Rather than parse intent, anything
 * carrying a negation, a hedge or a question mark is left unrecorded.
 */
const NOT_AN_ASSERTION = new RegExp([
  '\\?',                                                     // a question asserts nothing
  // The apostrophe is required: optional made this "any word ending -nt", which
  // silently discarded every utterance containing content, current or important.
  "\\w+n['’]t\\b",
  '\\b(?:dont|isnt|arent|wasnt|werent|didnt|doesnt|wont|cant|couldnt|shouldnt|hasnt|havent)\\b',
  '\\b(?:not|never|nothing|neither|nor)\\b',                  // plain negation
  '\\b(?:maybe|might|perhaps|possibly|hope|unclear|unsure)\\b', // hedging
  '\\b(?:think|believe|guess|assume|suppose)\\b',             // reported belief, not fact
  '\\b(?:should|would|could|shall|must|need|needs)\\b',        // obligation, not state
  '\\b(?:will|going to|about to|once|when|after we)\\b'        // future, not state
].join('|'), 'i')

export interface MeetingObservationInput {
  utterances: ReadonlyArray<{ speaker: string; ts: string; text: string }>
  /** Project identifier prefixes in scope, e.g. ['RETL']; others are ignored. */
  identifierPrefixes: readonly string[]
  /** Stable id of the meeting these utterances came from. */
  meetingId: string
}

export function extractIssueObservations(input: MeetingObservationInput): Observation[] {
  const prefixes = new Set(input.identifierPrefixes.map((prefix) => prefix.toUpperCase()))
  const observations: Observation[] = []
  const seen = new Set<string>()

  for (const [index, utterance] of input.utterances.entries()) {
    const identifiers = [...utterance.text.matchAll(IDENTIFIER)]
      .map(([, identifier]) => identifier!)
      .filter((identifier) => prefixes.has(identifier.split('-')[0]!.toUpperCase()))
    if (identifiers.length === 0) continue
    if (NOT_AN_ASSERTION.test(utterance.text)) continue
    const matched = STATE_PHRASES.find(({ pattern }) => pattern.test(utterance.text))
    if (matched === undefined) continue

    for (const identifier of identifiers) {
      // One utterance naming several issues asserts the same thing about each;
      // a later utterance about the same issue supersedes rather than duplicates.
      const key = `${identifier} ${matched.value}`
      if (seen.has(key)) continue
      seen.add(key)
      observations.push({
        entityId: `issue:${identifier.toUpperCase()}`,
        claimType: 'issue.status',
        value: matched.value,
        source: 'meeting',
        observedAt: utterance.ts,
        quote: `${utterance.speaker}: ${utterance.text}`.slice(0, 400),
        evidenceId: `meeting:${input.meetingId}:utterance:${index}`
      })
    }
  }
  return observations
}
