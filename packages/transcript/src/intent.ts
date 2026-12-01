import { parseTranscript } from './parse.js'

/**
 * Decides what someone meant by a message that might be about a transcript.
 *
 * Nobody types a keyword. They say "I forgot to add you to the workshop, can I
 * give you the transcript?" — which is not an upload at all, it is asking
 * whether they may. Answering that with "I could not read that transcript"
 * would be answering a question nobody asked.
 *
 * Three signals decide it, in order of how much they are worth:
 *
 * 1. **Shape.** Six or more speaker-labelled lines is a transcript whatever
 *    words surround it.
 * 2. **What they said.** People announce it — "here is the transcript", "notes
 *    from the workshop below". A person saying so outranks a line count: a
 *    short meeting is still a meeting, and refusing one because it only ran to
 *    five exchanges is the system arguing with someone about their own file.
 * 3. **Neither, quite.** Something was pasted that half looks like a transcript
 *    and nobody said what it was. That is not a refusal and not an assumption —
 *    it is a question, and asking costs one message.
 */

export type TranscriptIntent =
  /** A transcript is here, in the message body. */
  | { kind: 'has-transcript'; content: string; utterances: number }
  /** Something is here that might be one. Worth asking about, not assuming. */
  | { kind: 'unsure'; content: string; utterances: number }
  /** They are offering or asking to send one, but have not yet. */
  | { kind: 'offering' }
  /** Nothing to do with transcripts. */
  | { kind: 'none' }

/**
 * Enough lines to be a transcript on shape alone.
 *
 * Two or three "Name: text" lines happen inside ordinary questions — someone
 * quoting what was said in a meeting to ask about it. Above this the shape
 * settles it; below it, what the person said has to carry the decision.
 */
const MIN_UTTERANCES = 6

/** Below this, a paste is a quoted line rather than any kind of meeting. */
const MIN_DECLARED_UTTERANCES = 2

const MENTION = /<@[A-Z0-9]+>/g

const TRANSCRIPT_WORD = /\b(?:transcript|recording|meeting notes?|minutes|notes from)\b/i

/**
 * Wording that says something came with this message.
 *
 * Only ever tested against the preamble — what the person typed — never against
 * the transcript itself. A pasted meeting is full of ordinary conversation, and
 * reading it as if the person had said it produces exactly the wrong answer:
 * a transcript opening "Shall we walk through the intake form?" was declined as
 * someone asking permission to send one.
 */
const DELIVERING = new RegExp([
  "\\bhere(?:'s| is| are|with| you go)\\b",
  '\\b(?:have|take) a look\\b',
  '\\battach(?:ed|ing)\\b',
  '\\bbelow\\b',
  '\\bpasting\\b',
  '\\b(?:sending|sharing|posting)\\b',
  '\\bfrom\\s+(?:the|our|todays?|yesterdays?|this|last)\\b'
].join('|'), 'i')

/** A line that names a speaker, used to find where the paste begins. */
const UTTERANCE_LINE = /^\s*(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*)?[^:\n]{1,60}:\s+\S/

/**
 * What the person typed, as distinct from what they pasted.
 *
 * Everything before the first speaker line. Empty when the message is nothing
 * but the transcript, which is itself the answer: nobody said what it was.
 */
function preambleOf(body: string): string {
  const lines = body.split('\n')
  const first = lines.findIndex((line) => UTTERANCE_LINE.test(line))
  return first === -1 ? body : lines.slice(0, first).join('\n').trim()
}

function words(value: string): number {
  return value.split(/\s+/).filter((token) => token !== '').length
}

export function readTranscriptIntent(message: string): TranscriptIntent {
  const body = message.replace(MENTION, ' ').trim()
  if (body === '') return { kind: 'none' }

  const parsed = parseTranscript(body)
  const utterances = parsed.utterances.length
  if (utterances >= MIN_UTTERANCES) return { kind: 'has-transcript', content: body, utterances }
  // Speakerless notes need to be substantial before they count on shape alone,
  // since any long message parses as prose.
  if (parsed.format === 'notes' && words(parsed.notes ?? '') >= 120) {
    return { kind: 'has-transcript', content: body, utterances: 0 }
  }

  const preamble = preambleOf(body)

  // Something conversation-shaped is here. Whether it is a meeting is settled by
  // what the person typed alongside it — naming it, or handing it over.
  if (utterances >= MIN_DECLARED_UTTERANCES) {
    return TRANSCRIPT_WORD.test(preamble) || DELIVERING.test(preamble)
      ? { kind: 'has-transcript', content: body, utterances }
      : { kind: 'unsure', content: body, utterances }
  }
  // They named one but sent nothing with it, however it was phrased. Whether
  // that was an offer or an announcement, the reply is the same: send it.
  if (TRANSCRIPT_WORD.test(body)) return { kind: 'offering' }
  return { kind: 'none' }
}

/** What to say to someone asking whether they can send one. */
export function offerReply(cell: string | undefined): string {
  const where = cell ? `*${cell}*` : 'this project'
  return [
    `Yes — paste the transcript in this thread or attach the file, and I will add it to ${where} as a meeting.`,
    'Anything a note-taker exports works: VTT, SRT, or text where each line names who spoke.',
    'If the file does not say what the meeting was called or when it happened, I will ask.'
  ].join(' ')
}
