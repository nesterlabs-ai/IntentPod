import { readTranscriptIntent } from '@nester/transcript'

import type { Situation } from './situation.js'
import type { TaskConstraints } from './agents.js'

/**
 * Recognisable asks that NesterAI cannot currently satisfy.
 *
 * "I could not safely understand that request" is the wrong sentence for a
 * request that was perfectly clear. It sends someone rephrasing a question that
 * was never the problem — as one person did five times in a row, each time
 * getting the same line back — when the honest answer was "I understood you, I
 * cannot do that yet".
 *
 * Understanding and capability are different failures and deserve different
 * words. Saying which one it is costs nothing and ends the loop.
 */

export interface CapabilityResponse {
  /** What the person appears to be asking for, said back to them. */
  understood: string
  /** Whether the thing they asked for is something the system can do today. */
  available: boolean
  /** Why it will not happen right now, or that it will. */
  status: string
  /** What they can do next, when there is something. */
  next?: string
}

export interface CapabilityFlags {
  /** Whether uploaded transcripts can be ingested yet. */
  transcriptUpload: boolean
}

const WRITE_TO_SPACE = /\b(?:write|create|add|put|save|publish|make)\b[^.?!]{0,60}\b(?:document|doc|page|note|summary)\b/i
const EDIT_TRACKER = /\b(?:create|add|close|assign|update|move|reopen)\b[^.?!]{0,40}\b(?:issue|ticket|task|item)\b/i
const SCHEDULE = /\b(?:schedule|book|set up|arrange|invite)\b[^.?!]{0,40}\b(?:meeting|call|session)\b/i

/**
 * Converts a validated planner capability into product facts. This is the live
 * Slack path: semantics come from the model's closed plan, while code only
 * enforces what this deployment is actually able to do.
 */
export function plannedCapability(
  capability: TaskConstraints['capability'],
  flags: CapabilityFlags
): CapabilityResponse | undefined {
  if (capability === 'transcript_upload') {
    const understood = 'you want to give me a transcript of a meeting I was not in, so I can write it up the way I write up the meetings I attend'
    return flags.transcriptUpload
      ? { understood, available: true, status: 'I can do that.', next: 'Paste it in this thread or attach the file. If it does not say what the meeting was called or when it happened, I will ask.' }
      : { understood, available: false, status: 'I cannot do that yet — reading uploaded transcripts is built but not switched on.', next: 'For now the meeting has to be recorded with me in it. I will tell you when uploads are live.' }
  }
  if (capability === 'write_document') {
    return {
      understood: 'you want me to write something into Space', available: false,
      status: 'I only write meeting documents, and only from meetings I attended.',
      next: 'I can answer from what is already there, or summarise a meeting I recorded.'
    }
  }
  if (capability === 'edit_tracker') {
    return {
      understood: 'you want me to change something in Tracker', available: false,
      status: 'I only read Tracker. I create issues from action items in a meeting, and nothing else.',
      next: 'I can tell you what is open, overdue, or assigned to you.'
    }
  }
  if (capability === 'schedule_meeting') {
    return {
      understood: 'you want me to schedule a meeting', available: false,
      status: 'I cannot create calendar events. I join meetings I am invited to.',
      next: 'Invite the meeting calendar account configured for this installation to the event.'
    }
  }
  return undefined
}

/**
 * Matches a request against what the system can do, or returns undefined when
 * the request is not one of these — in which case it genuinely was unclear and
 * asking for a rephrase is the right answer.
 */
export function recogniseCapability(
  message: string,
  thread: readonly string[],
  flags: CapabilityFlags
): CapabilityResponse | undefined {
  // A thread is read as a whole: someone who explained their ask two messages
  // ago and then said "do you understand?" is owed an answer about that ask,
  // not about the two words they just typed.
  const whole = [...thread.slice(-6), message].join('\n')

  const transcript = readTranscriptIntent(whole)
  if (transcript.kind === 'offering' || transcript.kind === 'has-transcript' || transcript.kind === 'unsure') {
    return plannedCapability('transcript_upload', flags)
  }

  if (WRITE_TO_SPACE.test(whole)) return plannedCapability('write_document', flags)
  if (EDIT_TRACKER.test(whole)) return plannedCapability('edit_tracker', flags)
  if (SCHEDULE.test(whole)) return plannedCapability('schedule_meeting', flags)
  return undefined
}

/** The response as one Slack message. */
export function renderCapability(response: CapabilityResponse): string {
  return [`I understand — ${response.understood}.`, response.status, response.next].filter(Boolean).join(' ')
}

/**
 * The same facts, for the composer to put into its own words.
 *
 * An affirmation must never land in `because`. That slot means "the reason this
 * did not happen", and putting "I can do that" there told the model the good
 * news was the obstacle — which produced, verbatim in production: "I can do
 * that, but I can't give you a transcript of a meeting you weren't in — that's
 * what's standing in the way." Both inverted and self-contradicting, from
 * facts that were individually correct.
 */
export function situationFromCapability(response: CapabilityResponse): Situation {
  return {
    request: response.understood,
    ...(response.available ? { done: response.status } : { because: response.status }),
    ...(response.next ? { next: response.next } : {})
  }
}
