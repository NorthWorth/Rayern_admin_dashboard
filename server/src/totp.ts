/**
 * Minimal dependency-free TOTP (RFC 6238) built on node:crypto.
 *  - 30 second time step, 6 digits, HMAC-SHA1 (authenticator app default).
 *  - Accepts the previous/current/next step to tolerate small clock skew.
 *  - `verifyTotp` returns the matched step so callers can reject replays.
 * Secrets are never logged anywhere in this module.
 */
import crypto from 'node:crypto'

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const TOTP_PERIOD_SEC = 30
export const TOTP_DIGITS = 6
export const TOTP_WINDOW = 1

export function base32Encode(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[=\s-]/g, '')
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const char of clean) {
    const idx = BASE32.indexOf(char)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

/** New 160-bit secret, base32 encoded (32 characters). */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20))
}

export function hotp(secret: string, counter: number, digits = TOTP_DIGITS): string {
  const key = base32Decode(secret)
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const mac = crypto.createHmac('sha1', key).update(buf).digest()
  const offset = mac[mac.length - 1] & 0x0f
  const code =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff)
  return String(code % 10 ** digits).padStart(digits, '0')
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

export function verifyTotp(
  secret: string,
  token: string,
  opts: { now?: number; window?: number } = {},
): { valid: boolean; step?: number } {
  if (!secret) return { valid: false }
  const code = token.replace(/\s+/g, '')
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(code)) return { valid: false }
  const now = opts.now ?? Date.now()
  const window = opts.window ?? TOTP_WINDOW
  const current = Math.floor(now / 1000 / TOTP_PERIOD_SEC)
  for (let delta = -window; delta <= window; delta += 1) {
    const step = current + delta
    if (step < 0) continue
    if (safeEqual(hotp(secret, step), code)) return { valid: true, step }
  }
  return { valid: false }
}

export function totpUri(secret: string, accountEmail: string, issuer = 'Rayern Dashboard'): string {
  const label = encodeURIComponent(`${issuer}:${accountEmail}`)
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  })
  return `otpauth://totp/${label}?${params.toString()}`
}
