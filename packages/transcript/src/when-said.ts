/**
 * Dates and times as people actually write them.
 *
 * The strict reader wanted a four-digit year, which is not how anyone answers
 * "when was this meeting?". Two real failures, in the same upload: a transcript
 * whose own header said `Date: Sep 4` was treated as undated, and the person
 * who was then asked replied "Meeting held on last Friday, 8:30pm" — which
 * parsed to nothing, so he was asked again, and again.
 *
 * Every reading here is relative to an injected instant, never to the clock, so
 * the same message resolves the same way twice.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

function iso(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/** Midnight UTC on the given instant's calendar day. */
function startOfDay(at: number): Date {
  const date = new Date(at)
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

/**
 * A date somebody wrote, resolved against `now`.
 *
 * Only ever resolves backwards for a bare weekday or a year-less date. A
 * meeting being described already happened, and reading "Sep 4" as next year's
 * would file it in the future.
 */
export function readSpokenDate(value: string, now: number): string | undefined {
  const text = value.toLowerCase()
  const today = startOfDay(now)

  if (/\btoday\b/.test(text)) return iso(today)
  if (/\byesterday\b/.test(text)) return iso(new Date(today.getTime() - 86_400_000))

  // "last Friday", "on friday", "last week friday" — all the most recent one.
  const weekday = new RegExp(`\\b(?:last\\s+week\\s+|last\\s+|this\\s+|on\\s+)?(${WEEKDAYS.join('|')})\\b`).exec(text)
  if (weekday) {
    const wanted = WEEKDAYS.indexOf(weekday[1]!)
    // Never today: "we met on Friday" said on a Friday means the one before.
    const back = ((today.getUTCDay() - wanted + 7) % 7) || 7
    return iso(new Date(today.getTime() - back * 86_400_000))
  }

  // "Sep 4", "4 Sep", "September 4th" — no year, so take the most recent.
  const monthFirst = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*,?\\s*\\d{4})`).exec(text)
  const dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS.join('|')})[a-z]*\\b(?!\\s*,?\\s*\\d{4})`).exec(text)
  const month = monthFirst ? MONTHS.indexOf(monthFirst[1]!) : dayFirst ? MONTHS.indexOf(dayFirst[2]!) : -1
  const day = monthFirst ? Number(monthFirst[2]) : dayFirst ? Number(dayFirst[1]) : 0
  if (month >= 0 && day >= 1 && day <= 31) {
    const thisYear = new Date(Date.UTC(today.getUTCFullYear(), month, day))
    const resolved = thisYear.getTime() > today.getTime()
      ? new Date(Date.UTC(today.getUTCFullYear() - 1, month, day))
      : thisYear
    if (resolved.getUTCMonth() === month && resolved.getUTCDate() === day) return iso(resolved)
  }
  return undefined
}

/**
 * A wall-clock start, when someone gave one.
 *
 * Without it every line is spaced a minute apart from midnight, and the
 * document has to say the times mean order rather than time of day. "8:30pm"
 * costs nothing to read and turns that back into real times.
 */
export function readSpokenTime(value: string): string | undefined {
  const twelve = /\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\b/i.exec(value)
  if (twelve) {
    let hour = Number(twelve[1])
    if (hour < 1 || hour > 12) return undefined
    if (twelve[3]!.toLowerCase() === 'p' && hour !== 12) hour += 12
    if (twelve[3]!.toLowerCase() === 'a' && hour === 12) hour = 0
    return `${String(hour).padStart(2, '0')}:${twelve[2] ?? '00'}:00`
  }
  // 24-hour, but only where it is unmistakably a time: a bare "830" is not.
  const twentyFour = /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\b/.exec(value)
  if (twentyFour) {
    return `${twentyFour[1]!.padStart(2, '0')}:${twentyFour[2]}:${twentyFour[3] ?? '00'}`
  }
  return undefined
}
