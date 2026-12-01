import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Slack request verification. Distinct from the Attendee webhook scheme: Slack
 * signs `v0:<timestamp>:<raw body>` and requires the timestamp to be recent, so
 * a captured request cannot be replayed indefinitely.
 *
 * The raw body bytes must be passed exactly as received — re-serialising parsed
 * JSON changes the bytes and the signature will never match.
 */

/** Slack's own guidance: reject anything older than five minutes. */
export const SLACK_MAX_SKEW_SECONDS = 60 * 5

export interface SlackVerificationInput {
  body: Buffer
  signature: string | undefined
  timestamp: string | undefined
  signingSecret: string
  /** Injectable so tests do not depend on the wall clock. */
  nowSeconds?: number
}

export type SlackVerificationResult =
  | { ok: true }
  | { ok: false; reason: 'missing_headers' | 'bad_timestamp' | 'stale_timestamp' | 'bad_signature' }

export function verifySlackRequest(input: SlackVerificationInput): SlackVerificationResult {
  const { body, signature, timestamp, signingSecret } = input
  if (!signature || !timestamp) return { ok: false, reason: 'missing_headers' }

  const sent = Number(timestamp)
  if (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(sent)) return { ok: false, reason: 'bad_timestamp' }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(now - sent) > SLACK_MAX_SKEW_SECONDS) return { ok: false, reason: 'stale_timestamp' }

  const expected = `v0=${createHmac('sha256', signingSecret)
    .update(`v0:${timestamp}:`)
    .update(body)
    .digest('hex')}`

  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signature, 'utf8')
  // Compare lengths first: timingSafeEqual throws on a length mismatch, and the
  // length of a signature is not a secret.
  if (a.length !== b.length) return { ok: false, reason: 'bad_signature' }
  return timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: 'bad_signature' }
}
