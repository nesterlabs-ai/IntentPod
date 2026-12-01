/**
 * Reads a transcript somebody exported and attached, in whatever shape their
 * tool produced.
 *
 * People forget to invite the bot. When they do, the recording still exists —
 * in Zoom, Teams, Meet, Otter, Granola — and the knowledge in it is no less
 * real for having been captured by something else. Refusing it because it did
 * not arrive through the expected door loses the meeting entirely.
 *
 * Three shapes cover almost every export: WebVTT, SRT, and speaker-labelled
 * plain text. What they share is a speaker and a line; what they disagree on is
 * how time is written, and whether it is there at all.
 */

export interface ParsedUtterance {
  speaker: string
  /** Milliseconds from the start of the recording; absent when untimed. */
  offsetMs?: number
  text: string
}

export interface ParsedTranscript {
  format: 'vtt' | 'srt' | 'labelled' | 'speaker-block' | 'notes' | 'unknown'
  utterances: ParsedUtterance[]
  /**
   * Prose with no speakers, for tools that write notes rather than a
   * transcript. Granola and Gemini often produce this, and it is knowledge even
   * without who said what — inventing speakers to force it into utterances
   * would be worse than carrying it as what it is.
   */
  notes?: string
  /** A title the file itself declares, distinct from one guessed at elsewhere. */
  title?: string
  /** A date the file itself declares, ISO-8601 calendar date. */
  date?: string
  /**
   * The date line exactly as the file wrote it.
   *
   * Kept even when it could not be parsed strictly: "Date: Sep 4" is a real
   * answer that a stricter reader threw away, leaving a dated transcript
   * looking undated and a person being asked a question the file had answered.
   */
  dateText?: string
  /** Set when the file carried no timing at all. */
  untimed: boolean
}

const VTT_CUE = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/
const INLINE_STAMP = /^\[?\(?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,]\d{1,3})?\)?\]?\s*[-–]?\s*/
/**
 * Speaker labels stop at the first colon, and only where the label looks like a
 * name rather than a sentence. Without the length and word limits, a line like
 * "So the plan is: ship on Friday" becomes a speaker called "So the plan is".
 */
const SPEAKER = /^([\p{L}][\p{L}\p{N} .'&_-]{0,48}?)\s*:\s+(.*)$/u
/** Fireflies and similar: "Dean (00:12): text" on one line. */
const SPEAKER_PAREN = /^([\p{L}][\p{L}\p{N} .'&_-]{0,48}?)\s*[([](?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[)\]]\s*:?\s*(.*)$/u
/**
 * Otter, Fathom and tl;dv put the speaker on a line of its own with the time
 * beside it, and the words underneath. Nothing before this handled that, which
 * is most of the note-takers people actually use.
 */
const SPEAKER_LINE = /^([\p{L}][\p{L}\p{N} .'&_-]{0,48}?)\s*[([]?\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[)\]]?\s*$/u

function toMs(h: string | undefined, m: string, s: string, frac = '0'): number {
  return ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(frac.padEnd(3, '0'))
}

function plausibleSpeaker(label: string): boolean {
  const words = label.trim().split(/\s+/)
  // A real speaker label is short. Anything longer is prose that happens to
  // contain a colon.
  return words.length <= 5 && label.trim().length <= 48 && !/[.!?]$/.test(label.trim())
}

/** A header some tools write above the cues, e.g. "Meeting: Weekly sync". */
function readHeader(lines: string[]): { title?: string; date?: string; dateText?: string } {
  const header: { title?: string; date?: string; dateText?: string } = {}
  for (const line of lines.slice(0, 12)) {
    // "Meeting Title:" is at least as common as "Title:", and matching only the
    // latter left a titled transcript looking untitled.
    const title = /^(?:meeting[ \t]+)?(?:meeting|title|topic|subject|name)[ \t]*[:\-][ \t]*(.+)$/i.exec(line.trim())
    if (title && header.title === undefined) header.title = title[1]!.trim()
    const date = /^(?:meeting[ \t]+)?(?:date|recorded(?:[ \t]+on)?|when|held(?:[ \t]+on)?)[ \t]*[:\-][ \t]*(.+)$/i.exec(line.trim())
    if (date && header.dateText === undefined) {
      header.dateText = date[1]!.trim()
      const parsed = readDate(date[1]!)
      if (parsed) header.date = parsed
    }
  }
  return header
}

/** Any unambiguous date. Ambiguous day/month order is refused, not guessed. */
export function readDate(value: string): string | undefined {
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const named = /(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})/i.exec(value)
  if (named) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
      .indexOf(named[2]!.toLowerCase()) + 1
    return `${named[3]}-${String(month).padStart(2, '0')}-${named[1]!.padStart(2, '0')}`
  }
  const namedFirst = /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})/i.exec(value)
  if (namedFirst) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
      .indexOf(namedFirst[1]!.toLowerCase()) + 1
    return `${namedFirst[3]}-${String(month).padStart(2, '0')}-${namedFirst[2]!.padStart(2, '0')}`
  }
  // 03/04/2026 is the third of April to half the world and the fourth of March
  // to the other half. Refusing it costs one question; guessing costs a wrong
  // date nobody notices.
  return undefined
}

export function parseTranscript(raw: string): ParsedTranscript {
  const text = raw.replace(/\r\n/g, '\n').replace(/^﻿/, '')
  const lines = text.split('\n')
  const header = readHeader(lines)

  const cued = parseCues(lines)
  if (cued.length > 0) {
    return {
      format: /^WEBVTT/i.test(text.trimStart()) ? 'vtt' : 'srt',
      utterances: cued, untimed: false, ...header
    }
  }
  const blocks = parseSpeakerBlocks(lines)
  if (blocks.length > 0) {
    return { format: 'speaker-block', utterances: blocks, untimed: false, ...header }
  }
  const labelled = parseLabelled(lines)
  if (labelled.length > 0) {
    return {
      format: 'labelled', utterances: labelled,
      untimed: labelled.every(({ offsetMs }) => offsetMs === undefined), ...header
    }
  }
  // No speakers anywhere. A note-taker that writes prose still wrote knowledge,
  // and carrying it as notes is honest where inventing speakers would not be.
  const prose = lines.map((line) => line.trim())
    .filter((line) => line !== '' && !/^WEBVTT/i.test(line))
    .join('\n').trim()
  if (prose.split(/\s+/).length >= 20) {
    return { format: 'notes', utterances: [], notes: prose, untimed: true, ...header }
  }
  return { format: 'unknown', utterances: [], untimed: true, ...header }
}

/**
 * A speaker line, then the words beneath it, until the next speaker.
 *
 * Requires at least two speaker lines before believing the shape: one line that
 * happens to end in something clock-like is a coincidence, two is a format.
 */
function parseSpeakerBlocks(lines: string[]): ParsedUtterance[] {
  const heads = lines.map((line, index) => ({ index, match: SPEAKER_LINE.exec(line.trim()) }))
    .filter((entry): entry is { index: number; match: RegExpExecArray } => entry.match !== null)
  if (heads.length < 2) return []

  const out: ParsedUtterance[] = []
  for (const [position, head] of heads.entries()) {
    const until = heads[position + 1]?.index ?? lines.length
    const body = lines.slice(head.index + 1, until).map((line) => line.trim())
      .filter((line) => line !== '').join(' ').trim()
    if (body === '') continue
    out.push({
      speaker: head.match[1]!.trim(),
      offsetMs: toMs(head.match[2], head.match[3]!, head.match[4]!),
      text: body
    })
  }
  return mergeConsecutive(out)
}

/** WebVTT and SRT differ in punctuation and numbering, not in structure. */
function parseCues(lines: string[]): ParsedUtterance[] {
  const out: ParsedUtterance[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const cue = VTT_CUE.exec(lines[index]!.trim())
    if (!cue) continue
    const offsetMs = toMs(cue[1], cue[2]!, cue[3]!, cue[4])
    const body: string[] = []
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]!.trim()
      if (line === '' || VTT_CUE.test(line)) break
      body.push(line)
    }
    if (body.length === 0) continue
    // A cue's speaker may be a <v Name> tag or a "Name:" prefix on its first line.
    const joined = body.join(' ').replace(/<\/?v[^>]*>/gi, (tag) => {
      const name = /<v\s+([^>]+)>/i.exec(tag)
      return name ? `${name[1]!.trim()}: ` : ''
    }).trim()
    const speakerMatch = SPEAKER.exec(joined)
    if (speakerMatch && plausibleSpeaker(speakerMatch[1]!)) {
      out.push({ speaker: speakerMatch[1]!.trim(), offsetMs, text: speakerMatch[2]!.trim() })
    } else {
      out.push({ speaker: 'Unknown', offsetMs, text: joined })
    }
  }
  return mergeConsecutive(out)
}

function parseLabelled(lines: string[]): ParsedUtterance[] {
  const out: ParsedUtterance[] = []
  for (const raw of lines) {
    let line = raw.trim()
    if (line === '' || /^WEBVTT/i.test(line)) continue
    let offsetMs: number | undefined
    const stamp = INLINE_STAMP.exec(line)
    if (stamp) {
      offsetMs = toMs(stamp[1], stamp[2]!, stamp[3]!)
      line = line.slice(stamp[0].length)
    }
    const paren = SPEAKER_PAREN.exec(line)
    if (paren && plausibleSpeaker(paren[1]!) && paren[5]!.trim() !== '') {
      out.push({
        speaker: paren[1]!.trim(), offsetMs: toMs(paren[2], paren[3]!, paren[4]!), text: paren[5]!.trim()
      })
      continue
    }
    const speaker = SPEAKER.exec(line)
    if (speaker && plausibleSpeaker(speaker[1]!)) {
      out.push({ speaker: speaker[1]!.trim(), ...(offsetMs === undefined ? {} : { offsetMs }), text: speaker[2]!.trim() })
      continue
    }
    // A continuation line belongs to whoever was last speaking.
    const previous = out.at(-1)
    if (previous && line !== '') previous.text = `${previous.text} ${line}`.trim()
  }
  return out.filter(({ text }) => text !== '')
}

/**
 * Joins runs from the same speaker.
 *
 * Caption formats split a sentence across cues every few seconds, which would
 * otherwise produce hundreds of fragments where a person said one thing.
 */
function mergeConsecutive(items: ParsedUtterance[]): ParsedUtterance[] {
  const out: ParsedUtterance[] = []
  for (const item of items) {
    const previous = out.at(-1)
    if (previous && previous.speaker === item.speaker) previous.text = `${previous.text} ${item.text}`.trim()
    else out.push({ ...item })
  }
  return out
}
