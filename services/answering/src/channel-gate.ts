import { readTranscriptIntent } from '@nester/transcript'

/**
 * What a person was trying to do, so a channel-level refusal answers *that*.
 *
 * The unlinked and not-a-member gates run before anything has read the message,
 * so they used to describe every request as "answer that here". Someone asking
 * "can I share a meeting transcript with you?" was told the channel is not
 * linked "so I do not know which project to answer from" — true, and about a
 * question they had not asked. They wanted to send something, not receive
 * something, and never found out whether sending was even possible.
 *
 * The gate still refuses. It just has to refuse the right request.
 */

export interface GateSubject {
  /** What they wanted, in their terms, for the reply to lead with. */
  request: string
  /** The fact in the way, phrased for this request. */
  because(detail: string): string
  /** What becomes possible once the channel is sorted out. */
  then: string
}

const ANSWER: GateSubject = {
  request: 'answer that here',
  because: (detail) => detail,
  then: 'ask me again'
}

const TRANSCRIPT: GateSubject = {
  request: 'take that transcript',
  // Leads with the capability, because they asked whether it exists. Being told
  // only what is in the way leaves the actual question unanswered.
  because: (detail) => `I can take meeting transcripts, but ${detail}`,
  then: 'paste it here or attach the file'
}

export function gateSubject(question: string): GateSubject {
  const intent = readTranscriptIntent(question).kind
  return intent === 'none' ? ANSWER : TRANSCRIPT
}
