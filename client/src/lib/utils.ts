import type { HealthStatus } from './types'

/** Formats a MAJOR-unit amount exactly as Rayern reported it (no rounding,
 * no conversion, no recalculation — only grouping for display). */
export function formatCurrencyMajor(amountMajor: number, currency?: string): string {
  const sym = currency || 'USD'
  return `${sym}${amountMajor.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatNumber(n: number): string {
  return new Intl.NumberFormat('en-US').format(n)
}

export function formatCompact(n: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
}

export function formatPct(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const d = Math.min(Math.max(0, Math.trunc(digits)), 2)
  return `${n.toFixed(d)}%`
}

/** Alias kept for callers that prefer the longer name. */
export const formatPercentage = formatPct

/**
 * Uptime is either measured (including a real 0%) or genuinely not measured.
 * A NULL measurement is never rendered as 0% or 100%.
 */
export function formatUptime(pct: number | null | undefined, digits = 2): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return 'Not measured'
  return formatPct(pct, digits)
}

/** Trims insignificant trailing zeros from a fixed-precision number string. */
function trimZeros(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value
}

/**
 * Formats a latency in milliseconds, consistently across the dashboard.
 *
 *  - below 1,000 ms: milliseconds, rounded to at most 2 decimal places
 *  - at or above 1,000 ms: seconds, rounded to at most 2 decimal places
 *  - trailing zeros are removed (5.70 → 5.7, 4.00 → 4)
 *  - null / undefined / non-finite: an em dash, never NaN or Infinity
 *
 * The unit is chosen from the *rounded* value, so a latency that rounds to
 * 1,000 ms is shown as "1 s" rather than the misleading "1000 ms".
 *
 * Presentation only: the API and database keep their original precision.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  const rounded = Number(ms.toFixed(2))
  const seconds = Math.abs(rounded) >= 1000
  const value = seconds ? rounded / 1000 : rounded
  return `${trimZeros(value.toFixed(2))} ${seconds ? 's' : 'ms'}`
}

/**
 * Provider log retention: Rayern keeps at most 7 days of log entries. A client
 * must never ask for a wider window, and the oldest moment it may request is
 * computed here (with a small safety margin) rather than trusting the clock
 * twice. Data older than this was never retained and cannot be retrieved.
 */
export const LOG_RETENTION_DAYS = 7
const LOG_RETENTION_MARGIN_MS = 60_000

export function logRetentionBoundary(now = Date.now()): number {
  return now - LOG_RETENTION_DAYS * 86_400_000
}

/**
 * ISO start for a log range, always inside the provider's retention window.
 * "All" means all RETAINED entries, not all time.
 */
export function logSinceForRange(range: '24h' | '7d' | 'all', now = Date.now()): string {
  const days = range === '24h' ? 1 : LOG_RETENTION_DAYS
  const requested = now - days * 86_400_000
  const oldestPermitted = logRetentionBoundary(now) + LOG_RETENTION_MARGIN_MS
  return new Date(Math.max(requested, oldestPermitted)).toISOString()
}

/** Alias kept for callers that prefer the shorter name. */
export const formatMs = formatDuration
export const formatMilliseconds = formatDuration
export const formatLatency = formatDuration

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/** Compact relative time like "3m ago" / "2h ago" / "5d ago". */
export function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.round(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.round(days / 30)
  if (months < 12) return `${months}mo ago`
  return `${Math.round(months / 12)}y ago`
}

export function initialsOf(name: string): string {
  return name
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('')
}

export function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** Deterministic past date offset from now, used by the demo data layer. */
export function daysAgoIso(days: number, hour = 12): string {
  const d = new Date()
  d.setDate(d.getDate() - Math.floor(days))
  d.setHours(hour, (Math.floor(days * 60) % 60), 0, 0)
  return d.toISOString()
}

export function minutesAgoIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60000).toISOString()
}

export const HEALTH_ORDER: readonly HealthStatus[] = ['healthy', 'degraded', 'failing']

export function worstStatus(statuses: readonly HealthStatus[]): HealthStatus {
  return HEALTH_ORDER[Math.max(...statuses.map((s) => HEALTH_ORDER.indexOf(s)))] ?? 'healthy'
}

export function clsx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

/* --------------------- Rayern instrumentation helpers -------------------- */

/**
 * Renders a count without ever turning "unavailable" into `0`.
 * Missing, null and not-reported all render as an em dash.
 */
export function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : formatNumber(value)
}

/**
 * Human text for Rayern's documented unavailability reasons plus the two the
 * dashboard adds when a block is missing or unrecognised. Unknown codes fall
 * back to a neutral sentence rather than being dropped silently.
 */
export function rayernReasonText(code: string | null | undefined): string {
  if (!code) return 'No data is available for this metric.'
  switch (code) {
    case 'telemetry_inactive':
      return 'Endpoint telemetry collection is switched off, so no measurements exist. Nothing was substituted for them.'
    case 'insufficient_samples':
      return 'Fewer samples than the configured minimum, so latency and availability figures are not reported.'
    case 'no_checks_run':
      return 'No checks recorded yet.'
    case 'no_activity_data_yet':
      return 'No activity events have been recorded yet, so active-user and retention figures cannot be computed.'
    case 'qualified_engagement_not_reported':
      return 'This snapshot does not include the qualified weighted-engagement block, so DAU/WAU/MAU are unavailable rather than inferred.'
    case 'qualified_engagement_failed':
      return 'Rayern could not compute qualified engagement for this snapshot; nothing was substituted.'
    case 'not_reported':
      return 'Rayern has not reported this yet — it is not present in the last synchronized payload.'
    case 'unrecognised_shape':
      return 'Rayern responded with a structure the dashboard does not recognise, so nothing is displayed rather than showing incorrect numbers.'
    default:
      return `Unavailable (${code}).`
  }
}

/** Percent of `part` in `whole`, or null when the denominator is 0/unknown. */
export function safePct(part: number | null | undefined, whole: number | null | undefined): number | null {
  if (part === null || part === undefined || whole === null || whole === undefined) return null
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return null
  return Math.round((part / whole) * 1000) / 10
}
