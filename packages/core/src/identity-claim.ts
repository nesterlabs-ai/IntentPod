import { createHmac, timingSafeEqual } from 'node:crypto'

const AUDIENCE = 'nesterai-answering'
const TTL_SECONDS = 15 * 60

export function signIdentityClaim(secret: string, identity: { workspaceId: string; slackUserId: string; email?: string }, now = Date.now()): string {
  const issuedAt = Math.floor(now / 1000)
  const payload = Buffer.from(JSON.stringify({ ...identity, aud: AUDIENCE, iat: issuedAt, exp: issuedAt + TTL_SECONDS })).toString('base64url')
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`
}

export function verifyIdentityClaim(secret: string, token: string, now = Date.now()): { workspaceId: string; slackUserId: string; email?: string } {
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra || payload.length > 16_384 || !/^[A-Za-z0-9_-]{43}$/.test(signature)) throw new Error('unauthorized')
  const expected = createHmac('sha256', secret).update(payload).digest()
  const supplied = Buffer.from(signature, 'base64url')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('unauthorized')
  let value: Record<string, unknown>
  try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) } catch { throw new Error('unauthorized') }
  const seconds = Math.floor(now / 1000)
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.aud !== AUDIENCE
    || !Number.isSafeInteger(value.iat) || !Number.isSafeInteger(value.exp)
    || (value.iat as number) > seconds + 30 || (value.exp as number) <= seconds
    || (value.exp as number) <= (value.iat as number) || (value.exp as number) - (value.iat as number) > TTL_SECONDS
    || typeof value.workspaceId !== 'string' || !value.workspaceId || typeof value.slackUserId !== 'string' || !value.slackUserId
    || (value.email !== undefined && (typeof value.email !== 'string' || !value.email))) throw new Error('unauthorized')
  return { workspaceId: value.workspaceId, slackUserId: value.slackUserId, ...(value.email === undefined ? {} : { email: value.email as string }) }
}
