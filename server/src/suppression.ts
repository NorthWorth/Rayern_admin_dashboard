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
