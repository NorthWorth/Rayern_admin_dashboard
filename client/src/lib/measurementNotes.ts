/**
 * Availability wording for the Overview funnel summary.
 *
 * Each stage has its OWN source in Rayern's aggregate snapshot, so a missing
 * funnel block must never make onboarding, activation or retention look
 * missing too. The sentence is generated from the blocks that actually
 * arrived, which also makes the wording testable.
 */
export interface FunnelAvailabilityInput {
  /** Rayern funnel block (visitor and signup-intent stages). */
  hasFunnel: boolean
  /** Rayern activation block. */
  hasActivation: boolean
  /** Rayern retention block with a usable value (or null). */
  hasRetention: boolean
  activatedUsers?: number | null
  eligibleRegistrations?: number | null
  formatNumber?: (value: number) => string
}

export function funnelAvailabilityNote(input: FunnelAvailabilityInput): string {
  const fmt = input.formatNumber ?? ((n: number) => String(n))

  const visitorStage = input.hasFunnel
    ? 'Visitor and signup-intent stages come from Rayern’s funnel block (first-party visitor beacons) — see the funnel page for exact stages and denominators.'
    : 'Visitor and signup-intent stages are unavailable until Rayern reports first-party visitor-beacon data in its funnel block.'

  const onboardingStage =
    'Onboarding completion is its own Rayern block (accounts whose checklist is fully complete), so it does not depend on the funnel block.'

  const activationStage = input.hasActivation
    ? `Activation comes from Rayern’s activation block: ${fmt(input.activatedUsers ?? 0)} of ${fmt(input.eligibleRegistrations ?? 0)} eligible registrations.`
    : 'Activation is unavailable until Rayern reports its activation block (first meaningful action within 14 days of registration).'

  const retentionStage = input.hasRetention
    ? 'Day-N retention comes from Rayern’s retention block.'
    : 'Day-N retention is unavailable until Rayern reports its retention block, or until a cohort’s observation window has fully elapsed.'

  return [visitorStage, onboardingStage, activationStage, retentionStage].join(' ')
}
