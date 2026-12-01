import { createHash } from 'node:crypto'

import type { MeetingTranscript } from '@nester/core'

import type { MeetingIdentity } from './identify.js'
import type { ParsedTranscript } from './parse.js'

/**
 * Turns an uploaded transcript into the same shape a recorded meeting takes,
 * so everything downstream is unchanged.
 *
 * Two things differ from a captured meeting and both are recorded rather than
 * smoothed over. Its identity came from a person, not a calendar. And its
 * clock may be relative — a caption file counts from zero, so without a start
 * time the wall-clock times are constructed, and an article that presents them
 * as observed would be asserting precision nobody has.
 */

export interface AssembleInput {
  parsed: ParsedTranscript
  identity: MeetingIdentity & { title: string; date: string }
  /** Raw file bytes, hashed for a stable id. */
  content: string
  uploadedBy: string
  filename: string
}

export interface AssembledMeeting {
  meeting: MeetingTranscript
  /** True when times were anchored to midnight for want of a start time. */
  timesApproximate: boolean
  /** Stable across re-uploads of the same file, so ingest is idempotent. */
  meetingId: string
}

/**
 * A content hash, not the Slack file id.
 *
 * The same transcript posted twice, or in two channels, is one meeting. Keying
 * on the upload would make it two, and a duplicate meeting is worse than a
 * rejected re-upload.
 */
export function uploadMeetingId(content: string): string {
  return `upload:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`
}

export function assembleUploadedMeeting(input: AssembleInput): AssembledMeeting {
  const { parsed, identity } = input
  const anchor = Date.parse(`${identity.date}T${identity.startTime ?? '00:00:00'}Z`)
  const timesApproximate = identity.startTime === undefined

  // An untimed transcript still has an order, and order is what a reader needs.
  // Spacing untimed lines a minute apart keeps them sortable without implying
  // anyone measured the gaps.
  const utterances = parsed.utterances.map((utterance, index) => ({
    speaker: utterance.speaker,
    ts: new Date(anchor + (utterance.offsetMs ?? index * 60_000)).toISOString(),
    text: utterance.text
  }))

  const last = utterances.at(-1)
  const meetingId = uploadMeetingId(input.content)
  return {
    meetingId,
    timesApproximate,
    meeting: {
      id: meetingId,
      source: 'zoom',
      topic: identity.title,
      start: utterances[0]?.ts ?? new Date(anchor).toISOString(),
      end: last?.ts ?? new Date(anchor).toISOString(),
      participants: [...new Set(utterances.map(({ speaker }) => speaker))].filter((name) => name !== 'Unknown'),
      utterances
    }
  }
}

/** A line for the meeting article saying where this came from and how sure we are. */
export function provenanceNote(input: {
  uploadedBy: string; filename: string; identity: MeetingIdentity; timesApproximate: boolean
}): string {
  const guessed = [
    input.identity.titleFrom && input.identity.titleFrom !== 'file' ? `title from the ${input.identity.titleFrom}` : '',
    input.identity.dateFrom && input.identity.dateFrom !== 'file' ? `date from the ${input.identity.dateFrom}` : ''
  ].filter((part) => part !== '')
  return [
    `Transcript uploaded by ${input.uploadedBy} (\`${input.filename}\`) rather than recorded by NesterAI.`,
    guessed.length > 0 ? ` ${guessed.join(', ')}.` : '',
    input.timesApproximate
      ? ' The file carried no start time, so timestamps show order rather than clock time.'
      : ''
  ].join('')
}
