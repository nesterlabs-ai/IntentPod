import { claimGroundedInUtterances, isMeetingClaim, type MeetingClaim } from './meeting-claims.js'
import type { MeetingTranscript } from './meeting-transcript.js'

export interface ParticipantHighlights {
  participant: string
  bullets: string[]
}

export interface MeetingActionItem {
  owner?: string
  description: string
  /** The independently checked source that permits this item to become tracker work. */
  source: { kind: 'transcript'; utterance: number } | { kind: 'source_claim' }
}

export interface KeyDiscussion {
  topic: string
  points: string[]
}

export interface MeetingAnalysis {
  summary: string
  /** Closed, capability-limited facts; no model-authored prose crosses the evidence trust boundary. */
  claims?: MeetingClaim[]
  /** Claims not carried into the result, for whatever reason. */
  droppedClaims?: number
  /**
   * Claims that failed the closed contract itself — a bad enum, or an extra field
   * riding along as payload. Unlike a claim that merely lacks source support, which
   * is routine for transcript meetings, this is the shape a smuggling attempt takes
   * once the boundary has already held, so it is worth surfacing on its own.
   */
  contractViolations?: number
  /** Proposed action items that were not explicit, attributable commitments. */
  droppedActionItems?: number
  participantHighlights: ParticipantHighlights[]
  keyDiscussions: KeyDiscussion[]
  insights: string[]
  actionItems: MeetingActionItem[]
}

interface ProposedActionItem {
  owner?: string
  description: string
}

const NON_COMMITMENT = /\b(?:if|would|could|might|maybe|perhaps|hypothetical|example|do not|don't|did not|not|never|won't|cannot|can't)\b/iu
const COMMITMENT = /\b(?:(?:i|we)\s+(?:will|shall|commit to)|(?:i'll|we'll)|(?:i am|i'm|we are|we're)\s+(?:going to|taking|handling|owning)|next step(?:s)?\s+(?:is|are|:)|action item\s+(?:is|:)|to-?do\s+(?:is|:)|(?:need|needs|must)\s+to|(?:assign(?:ed)?|own(?:ed|s)?)\s+to)\b/iu

/**
 * Converts model-authored action prose into tracker-safe data only when an
 * independent transcript line or authority-supplied typed claim supports it.
 */
export function groundMeetingActionItem(
  proposed: ProposedActionItem,
  meeting: MeetingTranscript,
  utterance?: number
): MeetingActionItem | undefined {
  const description = proposed.description.normalize('NFKC').trim()
  const owner = proposed.owner?.normalize('NFKC').trim()
  if (!description) return undefined

  if ('notes' in meeting) {
    if (!owner) return undefined
    const supported = (meeting.sourceClaims ?? []).some((claim) => claim.kind === 'action'
      && claim.status === 'open' && sameText(claim.owner, owner) && sameText(claim.task, description))
    return supported ? { owner, description, source: { kind: 'source_claim' } } : undefined
  }

  if (!Number.isInteger(utterance) || (utterance as number) < 0 || (utterance as number) >= meeting.utterances.length) return undefined
  const cited = meeting.utterances[utterance as number]!
  if (NON_COMMITMENT.test(cited.text) || !COMMITMENT.test(cited.text)) return undefined

  const claim: MeetingClaim = owner
    ? { version: 1, kind: 'action', owner, task: description, status: 'open' }
    : { version: 1, kind: 'proposal', topic: description, detail: description }
  if (!isMeetingClaim(claim) || !claimGroundedInUtterances(claim, utterance as number, meeting.utterances)) return undefined
  if (owner && !ownerWasStated(owner, cited.speaker, meeting.utterances, utterance as number)) return undefined
  return { ...(owner ? { owner } : {}), description, source: { kind: 'transcript', utterance: utterance as number } }
}

/** Re-checks the stored attestation at the final tracker-write boundary. */
export function isGroundedMeetingActionItem(item: MeetingActionItem, meeting: MeetingTranscript): boolean {
  const checked = groundMeetingActionItem(
    { ...(item.owner ? { owner: item.owner } : {}), description: item.description },
    meeting,
    item.source.kind === 'transcript' ? item.source.utterance : undefined
  )
  return checked !== undefined && checked.source.kind === item.source.kind
}

function ownerWasStated(owner: string, speaker: string, utterances: ReadonlyArray<{ text: string }>, index: number): boolean {
  if (sameText(owner, speaker)) return true
  const source = utterances.slice(Math.max(0, index - 1), Math.min(utterances.length, index + 2))
    .map(({ text }) => text).join(' ')
  const wanted = owner.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const present = new Set(source.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  return wanted.length > 0 && wanted.every((token) => present.has(token))
}

function sameText(left: string, right: string): boolean {
  return left.normalize('NFKC').trim().toLocaleLowerCase('en-US')
    === right.normalize('NFKC').trim().toLocaleLowerCase('en-US')
}
