const EXPLICIT_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/

export function parseInstant(value: string): string {
  const match = EXPLICIT_OFFSET.exec(value)
  if (!match) {
    if (!Number.isFinite(Date.parse(value))) throw new Error('Timestamp must be valid ISO-8601')
    throw new Error('Timestamp must include an explicit UTC or numeric offset')
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offset] = match
  const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number)
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const offsetHours = offset === 'Z' ? 0 : Number(offset.slice(1, 3))
  const offsetMinutes = offset === 'Z' ? 0 : Number(offset.slice(4, 6))
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59 ||
      offsetHours > 23 || offsetMinutes > 59) {
    throw new Error('Timestamp must be valid ISO-8601')
  }
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) throw new Error('Timestamp must be valid ISO-8601')
  return new Date(milliseconds).toISOString()
}