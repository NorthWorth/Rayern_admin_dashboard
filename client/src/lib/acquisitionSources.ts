/**
 * Acquisition source presentation.
 *
 * Rayern normalises first-touch attribution server-side
 * (`server/src/utils/acquisitionSource.js`) and reports
 * `funnel.topSources` as `{ source, count }` buckets, where `count` is
 * DISTINCT VISITORS in the 30-day window and `source` is one of the canonical
 * keys below. This module only maps those keys to display labels and order —
 * it never re-derives, re-weights or re-interprets attribution.
 *
 * Two rules are deliberately enforced here:
 *  1. An unknown bucket is never displayed as "Direct". Direct means the
 *     visitor's own site referred them; a visitor with no attribution evidence
 *     is `unknown` and is labelled as such.
 *  2. UTM campaign values (source/medium/campaign) are not merged into these
 *     buckets. The source bucket is the normalised first-touch source; campaign
 *     is a separate dimension.
 */

/** Canonical buckets in display order (matches Rayern's normaliser). */
export const ACQUISITION_SOURCES = [
  'x',
  'whatsapp',
  'facebook',
  'instagram',
  'linkedin',
  'search',
  'referral',
  'direct',
  'other',
] as const

export type AcquisitionSourceKey = (typeof ACQUISITION_SOURCES)[number]

const LABELS: Record<AcquisitionSourceKey, string> = {
  x: 'X',
  whatsapp: 'WhatsApp',
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  search: 'Search',
  referral: 'Referral',
  direct: 'Direct',
  other: 'Other',
}

/**
 * Aliases accepted for display robustness. Rayern already emits the canonical
 * key; these only prevent a provider name or domain from being shown raw when
 * an older snapshot carries it.
 */
const ALIASES: Record<string, AcquisitionSourceKey> = {
  twitter: 'x',
  'x.com': 'x',
  't.co': 'x',
  fb: 'facebook',
  'facebook.com': 'facebook',
  ig: 'instagram',
  'instagram.com': 'instagram',
  li: 'linkedin',
  'linkedin.com': 'linkedin',
  google: 'search',
  'google.com': 'search',
  bing: 'search',
  duckduckgo: 'search',
  yahoo: 'search',
  'search engine': 'search',
}

/**
 * Folds a raw bucket name onto a known key. Anything unrecognised keeps its own
 * lower-cased value so it is still shown honestly (never forced into Direct).
 */
export function normaliseSourceKey(raw: string): string {
  const key = raw.trim().toLowerCase()
  if (!key) return 'unknown'
  return ALIASES[key] ?? key
}

/** Display label for a source bucket. Unknown buckets say exactly that. */
export function sourceLabel(key: string): string {
  if (key in LABELS) return LABELS[key as AcquisitionSourceKey]
  if (key === 'unknown' || key === 'unattributed') return 'Unknown — no attribution evidence'
  return key.charAt(0).toUpperCase() + key.slice(1)
}

export interface SourceBreakdownRow {
  /** Normalised bucket key. */
  key: string
  label: string
  /** Distinct visitors in the window. */
  visitors: number
  /** Share of all visits, or null when the visit total is 0 / unknown. */
  sharePct: number | null
}

/**
 * Builds the ordered source table.
 *
 * - Merges alias rows onto one canonical bucket (duplicates are summed once).
 * - Orders the canonical buckets as Rayern defines them, then any extra buckets
 *   by visitor count.
 * - Share is `visitors / visits30d`; when the visit total is unknown or 0 the
 *   share is null (`—`) rather than an invented percentage.
 * - Buckets with no visitors are omitted: a source is never shown as a
 *   measured zero when it was not reported.
 */
export function buildSourceBreakdown(
  topSources: ReadonlyArray<{ source: string; count: number }>,
  visits30d: number | null,
): SourceBreakdownRow[] {
  const counts = new Map<string, number>()
  for (const entry of topSources) {
    const key = normaliseSourceKey(entry.source)
    if (!Number.isFinite(entry.count) || entry.count < 0) continue
    counts.set(key, (counts.get(key) ?? 0) + entry.count)
  }

  const order = (key: string): number => {
    const index = (ACQUISITION_SOURCES as readonly string[]).indexOf(key)
    return index === -1 ? ACQUISITION_SOURCES.length : index
  }

  return [...counts.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]) || b[1] - a[1])
    .map(([key, visitors]) => ({
      key,
      label: sourceLabel(key),
      visitors,
      sharePct: visits30d !== null && visits30d > 0 ? (visitors / visits30d) * 100 : null,
    }))
}
