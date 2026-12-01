import type { MeetingClaim } from './meeting-claims.js'

export interface MeetingUtterance {
  speaker: string
  /** ISO-8601 timestamp for the utterance. */
  ts: string
  text: string
}

interface MeetingTranscriptBase {
  /** Stable upstream identifier; adapters should populate it for idempotent ingest. */
  id?: string
  source: 'zoom' | 'slack'
  topic: string
  /** ISO-8601 meeting start. */
  start: string
  /** ISO-8601 meeting end. */
  end: string
  participants: string[]
  /**
   * Where this transcript came from, when it did not come from a recording.
   *
   * A reader opening the document has to be able to tell an uploaded transcript
   * from one the bot captured: the times may be approximate and the speaker
   * labels are whatever the other note-taker wrote.
   */
  provenance?: string
  projectLink?: {
    eventId: string
    recurringEventId?: string
    icalUid?: string
    /** Immutable calendar RECURRENCE-ID/original DTSTART when available. */
    recurrenceAnchorStart?: string
    organizerEmail?: string
    attendees: Array<{ email: string; accepted?: boolean }>
  }
}

export type MeetingTranscript = MeetingTranscriptBase & (
  | { utterances: MeetingUtterance[]; notes?: never; sourceClaims?: never }
  | {
    notes: string
    utterances?: never
    /**
     * Authority-maintained typed assertions supplied independently of raw
     * human-authored notes. Raw notes never establish claim trust by themselves.
     */
    sourceClaims?: MeetingClaim[]
  }
)
