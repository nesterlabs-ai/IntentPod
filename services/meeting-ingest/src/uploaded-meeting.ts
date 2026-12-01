import {
  assembleUploadedMeeting, confirmationPrompt, createRelevanceChecker, identifyMeeting,
  missingFields, parseTranscript, provenanceNote,
  type Refusal, type RelevanceModel
} from '@nester/transcript'
import type { WikiCellReader } from '@nester/wiki'
import type { MeetingTranscript } from '@nester/core'

/**
 * Ingests a transcript somebody pasted or attached in Slack.
 *
 * Stateless on purpose. Two things can stop an upload — a missing title or date,
 * and a transcript that does not look like it belongs to this project — and both
 * are answered by a person, in a Slack thread, over an unknown span of time.
 * Holding that half-finished state here would put a conversation's memory in the
 * service furthest from the conversation. This reports what it needs; the
 * connector asks, remembers, and comes back.
 */

export interface UploadRequest {
  /** The transcript itself, whether pasted or read from a file. */
  content: string
  filename: string
  uploadedBy: string
  /** Project identifier of the channel it was posted in. */
  cell: string
  /** What the uploader typed alongside it. */
  message?: string
  /** Supplied on a second attempt, once the person has answered. */
  title?: string
  date?: string
  /** Set once the uploader has confirmed it belongs here despite the check. */
  confirmedRelated?: boolean
}

/**
 * What stopped the upload, as facts rather than a sentence.
 *
 * The connector composes the reply in the assistant's voice with the Slack
 * thread in view, which it can only do if what reaches it is what is true.
 */
export type UploadOutcome =
  | { status: 'ingested'; documentId: string; meetingId: string; note: string }
  | ({ status: 'needs_input'; missing: Array<'title' | 'date'> } & Refusal)
  | ({ status: 'needs_confirmation'; suggests?: string } & Refusal)
  | ({ status: 'unreadable' } & Refusal)

export interface UploadDependencies {
  cells: WikiCellReader
  model: RelevanceModel
  otherCells: () => Promise<string[]>
  /** Runs the same pipeline a recorded meeting takes. */
  ingest: (meeting: MeetingTranscript, note: string) => Promise<string>
  /** The instant relative dates are read against. */
  now?: () => number
}

function askFor(missing: Array<'title' | 'date'>): Refusal {
  const wanted = missing.map((field) => field === 'title' ? 'what the meeting was called' : 'when it happened')
  const example = missing.map((field) => field === 'title' ? '`title: Weekly delivery sync`' : '`date: 2026-09-04`')
  return {
    because: `the transcript reads fine but it does not say ${wanted.join(' or ')}`,
    next: `Reply here with ${example.join(' and ')} and I will write it up.`
  }
}

export async function ingestUploadedTranscript(
  request: UploadRequest,
  dependencies: UploadDependencies
): Promise<UploadOutcome> {
  const parsed = parseTranscript(request.content)
  if (parsed.format === 'unknown') {
    return {
      status: 'unreadable',
      because: 'I could not read that as a meeting transcript',
      next: 'I understand VTT, SRT, and text where each line names who spoke — most note-takers export one of those.'
    }
  }

  // An answer already given overrides what could be guessed, so a second attempt
  // never re-derives a field the person has just corrected.
  const derived = identifyMeeting({
    parsed, filename: request.filename,
    ...(request.message ? { message: request.message } : {}),
    // "last Friday" and "Sep 4" are how people answer. Injected so a retry of
    // the same upload resolves to the same day.
    now: dependencies.now?.() ?? Date.now()
  })
  const identity = {
    ...derived,
    ...(request.title ? { title: request.title, titleFrom: 'message' as const } : {}),
    ...(request.date ? { date: request.date, dateFrom: 'message' as const } : {})
  }

  const missing = missingFields(identity)
  if (missing.length > 0) return { status: 'needs_input', missing, ...askFor(missing) }

  if (request.confirmedRelated !== true) {
    const verdict = await createRelevanceChecker(dependencies.cells, dependencies.model)
      .check(request.cell, request.content, await dependencies.otherCells().catch(() => []))
    const doubt = confirmationPrompt(request.cell, verdict)
    if (doubt !== undefined) {
      return { status: 'needs_confirmation', ...doubt, ...(verdict.related === false && verdict.suggests ? { suggests: verdict.suggests } : {}) }
    }
  }

  const { meeting, timesApproximate, meetingId } = assembleUploadedMeeting({
    parsed, identity: identity as typeof identity & { title: string; date: string },
    content: request.content, uploadedBy: request.uploadedBy, filename: request.filename
  })
  // Speakerless notes carry no utterances, and the transcript shape is a union:
  // one or the other, never both.
  const forPipeline: MeetingTranscript = parsed.notes !== undefined && meeting.utterances?.length === 0
    ? { ...meeting, utterances: undefined, notes: parsed.notes } as unknown as MeetingTranscript
    : meeting
  const note = provenanceNote({ uploadedBy: request.uploadedBy, filename: request.filename, identity, timesApproximate })
  return { status: 'ingested', documentId: await dependencies.ingest(forPipeline, note), meetingId, note }
}
