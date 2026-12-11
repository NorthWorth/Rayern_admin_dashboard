/**
 * Hard suppression list. An address in `email_suppressions` must never be
 * mailed by ANY send path — admin free-form sends, campaigns, the waitlist
 * segment, and reconciliation.
 *
 * This is separate from marketing consent: consent gates promotional mail,
 * while suppression is absolute (a person asked to receive no email at all).
 */
import { query } from './db'

/** Lowercased addresses on the hard suppression list. */
export async function unsubscribedEmails(): Promise<Set<string>> {
  const rows = await query<{ email: string }>('SELECT lower(email) AS email FROM email_suppressions')
  return new Set(rows.map((r) => r.email))
}

/**
 * Hard cap for one suppression-lookup request. The Rayern API screens a send
 * batch, not the whole table, so the lookup is bounded by an explicit limit
 * and a single indexed `= ANY(...)` query — never an unbounded scan.
 */
export const SUPPRESSION_LOOKUP_MAX = 100

export interface SuppressedAddress {
  email: string
  /** When the block started (`created_at`), ISO-8601. */
  suppressedAt: string
  /** Why the address is blocked, e.g. `unsubscribe`. */
  reason: string
}

export interface SuppressionLookup {
  suppressed: SuppressedAddress[]
  notSuppressed: string[]
}

/**
 * Answers "is this address suppressed?" for one bounded batch of addresses.
 * An address with no row is reported as not suppressed. Only the addresses the
 * caller sent are returned — never the rest of the list.
 */
export async function lookupSuppressions(emails: string[]): Promise<SuppressionLookup> {
  const requested = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]
  if (requested.length === 0) return { suppressed: [], notSuppressed: [] }
  if (requested.length > SUPPRESSION_LOOKUP_MAX) {
    throw new Error(`Suppression lookup is capped at ${SUPPRESSION_LOOKUP_MAX} addresses`)
  }

  const rows = await query<{ email: string; reason: string; created_at: Date }>(
    `SELECT lower(email) AS email, reason, created_at
       FROM email_suppressions
      WHERE lower(email) = ANY($1::text[])`,
    [requested],
  )
  const found = new Map(rows.map((r) => [r.email, r]))

  const suppressed: SuppressedAddress[] = []
  const notSuppressed: string[] = []
  for (const email of requested) {
    const row = found.get(email)
    if (row) {
      suppressed.push({
        email,
        suppressedAt: row.created_at.toISOString(),
        reason: row.reason,
      })
    } else {
      notSuppressed.push(email)
    }
  }
  return { suppressed, notSuppressed }
}

export interface RecipientScreening {
  to: string[]
  cc: string[]
  bcc: string[]
  /** Addresses removed because they are suppressed. */
  skipped: string[]
}

/**
 * Removes suppressed addresses from a recipient list before any quota check,
 * provider call or stored count. Used by every send path.
 */
export async function screenRecipients(
  to: string[],
  cc: string[],
  bcc: string[],
): Promise<RecipientScreening> {
  const suppressed = await unsubscribedEmails()
  const keep = (list: string[]): string[] => list.filter((addr) => !suppressed.has(addr.toLowerCase()))
  const screenedTo = keep(to)
  const screenedCc = keep(cc)
  const screenedBcc = keep(bcc)
  const kept = new Set([...screenedTo, ...screenedCc, ...screenedBcc].map((a) => a.toLowerCase()))
  const skipped = [...new Set([...to, ...cc, ...bcc])].filter((a) => !kept.has(a.toLowerCase()))
  return { to: screenedTo, cc: screenedCc, bcc: screenedBcc, skipped }
}

/** Records an unsubscribe that arrived by another route (kept for callers). */
export async function suppressAddress(
  email: string,
  reason: string,
  source: string,
): Promise<void> {
  await query(
    `INSERT INTO email_suppressions (email, reason, source)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE SET updated_at = now()`,
    [email.trim().toLowerCase(), reason, source],
  )
}
