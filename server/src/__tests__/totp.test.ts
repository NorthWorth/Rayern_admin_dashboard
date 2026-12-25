import { describe, expect, it } from 'vitest'
import { base32Decode, base32Encode, generateTotpSecret, hotp, totpUri, verifyTotp } from '../totp'

describe('TOTP (RFC 6238, dependency-free)', () => {
  it('base32 round-trips bytes', () => {
    const buf = Buffer.from('hello totp secret')
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true)
  })

  it('matches the RFC 6238 SHA1 test vector (secret "12345678901234567890", T=59s)', () => {
    // RFC test vector for 8 digits; our 6-digit code is the last 6 digits.
    const secret = base32Encode(Buffer.from('12345678901234567890'))
    const eight = hotp(secret, Math.floor(59 / 30), 8)
    expect(eight).toBe('94287082')
    expect(hotp(secret, Math.floor(59 / 30), 6)).toBe('287082')
  })

  it('accepts the current step and one step either side, rejects others', () => {
    const secret = generateTotpSecret()
    const now = 1_700_000_000_000
    const step = Math.floor(now / 1000 / 30)
    expect(verifyTotp(secret, hotp(secret, step), { now })).toEqual({ valid: true, step })
    expect(verifyTotp(secret, hotp(secret, step - 1), { now }).valid).toBe(true)
    expect(verifyTotp(secret, hotp(secret, step + 1), { now }).valid).toBe(true)
    expect(verifyTotp(secret, hotp(secret, step + 5), { now }).valid).toBe(false)
    expect(verifyTotp(secret, 'abcdef', { now }).valid).toBe(false)
  })

  it('builds an otpauth URI without leaking anything extra', () => {
    const uri = totpUri('ABCDEF', 'ops@rayern.test')
    expect(uri).toMatch(/^otpauth:\/\/totp\//)
    expect(uri).toContain('secret=ABCDEF')
    expect(uri).toContain('issuer=Rayern+Dashboard')
  })
})
