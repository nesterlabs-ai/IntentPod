/**
 * An operator alert that a notetaker missed or overstayed a meeting. The facts
 * come from meeting-ingest; the words are composed here, once.
 */
export interface BotAlert {
  botId: string
  reason: 'never_launched' | 'overstayed'
  state: string
  joinAt: string
  title?: string
}

export function isBotAlert(value: unknown): value is BotAlert {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const alert = value as Record<string, unknown>
  const bounded = (field: unknown, max: number): boolean =>
    typeof field === 'string' && field.trim() !== '' && field.length <= max
  return bounded(alert.botId, 64) && /^[A-Za-z0-9_-]+$/.test(String(alert.botId))
    && (alert.reason === 'never_launched' || alert.reason === 'overstayed')
    && bounded(alert.state, 64)
    && bounded(alert.joinAt, 64) && Number.isFinite(Date.parse(String(alert.joinAt)))
    && (alert.title === undefined || bounded(alert.title, 300))
}

export function composeBotAlert(alert: BotAlert): string {
  // Slack renders the date token in each reader's own timezone; the fallback
  // is for clients that cannot.
  const seconds = Math.floor(Date.parse(alert.joinAt) / 1000)
  const when = `<!date^${seconds}^{date_short_pretty} at {time}|${alert.joinAt}>`
  // Titles come from calendar invites, which anyone outside can write; keep
  // them from pinging a channel or forging a link.
  const meeting = alert.title ? `*${alert.title.replace(/[<>&*]/g, '')}*` : 'a meeting'
  if (alert.reason === 'never_launched') {
    return [
      `:warning: NesterAI did not join ${meeting}, due ${when}.`,
      'Attendee never launched its bot. The usual cause is that every bot worker is taken, often by one stuck in an earlier meeting.',
      `Bot \`${alert.botId}\` is still \`${alert.state}\`.`
    ].join('\n')
  }
  return [
    `:warning: A NesterAI bot has been in ${meeting} since ${when}, well past its time limit.`,
    'It is probably stuck, and it is holding a bot worker that the next meeting needs.',
    `Bot \`${alert.botId}\` is \`${alert.state}\`.`
  ].join('\n')
}
