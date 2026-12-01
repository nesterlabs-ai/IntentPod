import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { signIdentityClaim, verifyIdentityClaim } from '../src/identity-claim.js'

describe('bounded internal identity', () => {
  it('accepts a signed identity only for its lifetime and intended audience', () => {
    const token = signIdentityClaim('secret', { workspaceId: 'team', slackUserId: 'person', email: 'person@example.org' }, 1_000_000)
    expect(verifyIdentityClaim('secret', token, 1_000_001).email).toBe('person@example.org')
    expect(() => verifyIdentityClaim('secret', token, 1_900_000)).toThrow('unauthorized')
    const [payload] = token.split('.')
    const claim = JSON.parse(Buffer.from(payload!, 'base64url').toString())
    const wrong = Buffer.from(JSON.stringify({ ...claim, aud: 'other-service' })).toString('base64url')
    const signed = `${wrong}.${createHmac('sha256', 'secret').update(wrong).digest('base64url')}`
    expect(() => verifyIdentityClaim('secret', signed, 1_000_001)).toThrow('unauthorized')
    expect(() => verifyIdentityClaim('wrong-secret', token, 1_000_001)).toThrow('unauthorized')
  })
})
