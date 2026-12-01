import { readDate, type ParsedTranscript } from './parse.js'
import { readSpokenDate, readSpokenTime } from './when-said.js'

/**
 * Works out what meeting a file is, from whatever the uploader gave us.
 *
 * A transcript arrives with no calendar event and no bot, so its identity has
 * to be assembled from weaker signals: something the exporting tool wrote into
 * the file, something it encoded in the filename, or something the person said
 * when they posted it. Where none of those settle it, the honest move is to ask
 * rather than to date a meeting by when it happened to be uploaded.
 */

export interface MeetingIdentity {
  title?: string
  /** ISO-8601 calendar date. */
  date?: string
  /** Local wall-clock start, when the source encoded one. */
  startTime?: string
  /** Where each field came from, so an answer can say how sure it is. */
  titleFrom?: 'file' | 'filename' | 'message'
  dateFrom?: 'file' | 'filename' | 'message'
}

/** Zoom writes the start into the filename: GMT20260904-153000_Recording… */
const ZOOM = /GMT(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/
/** Teams writes it differently: …-20260904_153000-Meeting Recording */
const TEAMS = /(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/
const NOISE = /\b(?:recording|transcript|captions?|meeting|audio|video|copy|final|export|download|untitled|new|v\d+)\b/gi

function titleFromFilename(filename: string): string | undefined {
  const stem = filename.replace(/\.[a-z0-9]+$/i, '')
  const cleaned = stem
    .replace(ZOOM, ' ').replace(TEAMS, ' ')
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    // Separators become spaces before the noise words are stripped: an
    // underscore is a word character, so "_Recording" has no word boundary
    // before it and the noise pattern would slide straight past.
    .replace(/[_.\-]+/g, ' ')
    .replace(NOISE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  // What is left after stripping the machinery is often nothing, and a title of
  // "GMT" or "" is worse than admitting we do not have one.
  return cleaned.length >= 3 && /[\p{L}]/u.test(cleaned) ? cleaned : undefined
}

function stampFromFilename(filename: string): { date: string; startTime: string } | undefined {
  const match = ZOOM.exec(filename) ?? TEAMS.exec(filename)
  if (!match) return undefined
  const [, y, mo, d, h, mi, s] = match
  return { date: `${y}-${mo}-${d}`, startTime: `${h}:${mi}:${s}` }
}

/**
 * A title from what the uploader typed, once the mention and any instruction
 * to ingest are removed.
 */
/** A title the uploader stated outright, which outranks any filename. */
function explicitTitleFromMessage(message: string): string | undefined {
  const quoted = /(?:titled?|meeting|called|for)\s*[:\-]?\s*["“]([^"”]{3,80})["”]/i.exec(message)
  if (quoted) return quoted[1]!.trim()
  const labelled = /(?:^|\s)title\s*[:\-]\s*(.{3,80}?)(?:$|\n)/i.exec(message)
  return labelled ? labelled[1]!.trim() : undefined
}

function titleFromMessage(message: string): string | undefined {
  const stripped = message
    .replace(/<@[A-Z0-9]+>/g, ' ')
    .replace(/\b(?:please\s+)?(?:ingest|add|upload|attach|process|here is|heres|here's|transcript|of|the|from)\b/gi, ' ')
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return stripped.length >= 5 && /[\p{L}]/u.test(stripped) ? stripped : undefined
}

export interface IdentifyInput {
  parsed: ParsedTranscript
  filename: string
  /** What the uploader wrote alongside the file. */
  message?: string
  /**
   * The instant "last Friday" and "Sep 4" are read against.
   *
   * Injected rather than read from the clock so the same upload resolves the
   * same way on a retry.
   */
  now?: number
}

/**
 * Resolves identity in order of how directly the source knew it: what the
 * exporting tool recorded, then what it encoded in the filename, then what a
 * person wrote in passing.
 */
export function identifyMeeting(input: IdentifyInput): MeetingIdentity {
  const identity: MeetingIdentity = {}

  if (input.parsed.title) { identity.title = input.parsed.title; identity.titleFrom = 'file' }
  if (input.parsed.date) { identity.date = input.parsed.date; identity.dateFrom = 'file' }

  const stamp = stampFromFilename(input.filename)
  if (identity.date === undefined && stamp) { identity.date = stamp.date; identity.dateFrom = 'filename' }
  if (stamp) identity.startTime = stamp.startTime
  if (identity.date === undefined) {
    const fromName = readDate(input.filename)
    if (fromName) { identity.date = fromName; identity.dateFrom = 'filename' }
  }
  // An outright statement beats a filename: "meeting \"Intake walkthrough\"" is
  // someone telling us, while export.vtt is a default nobody chose.
  if (identity.title === undefined && input.message) {
    const stated = explicitTitleFromMessage(input.message)
    if (stated) { identity.title = stated; identity.titleFrom = 'message' }
  }
  if (identity.title === undefined) {
    const fromName = titleFromFilename(input.filename)
    if (fromName) { identity.title = fromName; identity.titleFrom = 'filename' }
  }

  if (input.message) {
    if (identity.date === undefined) {
      const fromMessage = readDate(input.message)
      if (fromMessage) { identity.date = fromMessage; identity.dateFrom = 'message' }
    }
    if (identity.title === undefined) {
      const fromMessage = titleFromMessage(input.message)
      if (fromMessage) { identity.title = fromMessage; identity.titleFrom = 'message' }
    }
  }

  // Last, and only against an injected instant: what a person actually typed.
  // "last Friday" and "Sep 4" are how these are answered, and reading neither
  // is what made someone answer the same question three times.
  if (input.now !== undefined) {
    if (identity.date === undefined) {
      for (const [source, text] of [['file', input.parsed.dateText], ['message', input.message]] as const) {
        if (!text) continue
        const spoken = readSpokenDate(text, input.now)
        if (spoken) { identity.date = spoken; identity.dateFrom = source; break }
      }
    }
    // A start time only matters once there is a date to hang it on, and only
    // from a person: a stray "8:30" inside a transcript is somebody's sentence.
    if (identity.date !== undefined && identity.startTime === undefined && input.message) {
      const spoken = readSpokenTime(input.message)
      if (spoken) identity.startTime = spoken
    }
  }
  return identity
}

/** What still has to be asked for, in the order a person would answer. */
export function missingFields(identity: MeetingIdentity): Array<'title' | 'date'> {
  return [
    ...(identity.title === undefined ? ['title' as const] : []),
    ...(identity.date === undefined ? ['date' as const] : [])
  ]
}
