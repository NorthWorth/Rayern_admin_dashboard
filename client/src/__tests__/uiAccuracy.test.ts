/**
 * UI accuracy regressions found in the integration audit:
 *
 *  1. Overview availability wording must describe each stage's OWN source —
 *     a missing funnel block can no longer make onboarding, activation and
 *     retention look unavailable too.
 *  2. The demo fixture must not claim a successful snapshot transport while
 *     its per-source board reports that nothing has been received.
 *  3. The pending-deletion count must render grammatically for 0 / 1 / many.
 */
import { describe, it, expect } from 'vitest'
import { funnelAvailabilityNote } from '../lib/measurementNotes'
import { buildSystemOverview } from '../services/demoData'
import { pendingRequestsLabel } from '../pages/Metrics'

describe('Overview availability note', () => {
  it('does not tie onboarding, activation or retention to the funnel block', () => {
    const note = funnelAvailabilityNote({
      hasFunnel: false,
      hasActivation: false,
      hasRetention: false,
    })

    expect(note).toMatch(/visitor-beacon data in its funnel block/i)
    // Onboarding has its own block and is never described as blocked by funnel.
    expect(note).toMatch(/onboarding completion is its own rayern block/i)
    expect(note).not.toMatch(/visitor, onboarding, activation and retention stages are shown as unavailable/i)
    expect(note).toMatch(/activation is unavailable until rayern reports its activation block/i)
    expect(note).toMatch(/day-n retention is unavailable until rayern reports its retention block/i)
  })

  it('reports each available stage from its own block', () => {
    const note = funnelAvailabilityNote({
      hasFunnel: true,
      hasActivation: true,
      hasRetention: true,
      activatedUsers: 7,
      eligibleRegistrations: 20,
    })

    expect(note).toMatch(/rayern’s funnel block/i)
    expect(note).toMatch(/activation comes from rayern’s activation block: 7 of 20 eligible registrations/i)
    expect(note).toMatch(/day-n retention comes from rayern’s retention block/i)
    expect(note).not.toMatch(/unavailable/i)
  })

  it('keeps activation wording when only the funnel block is missing', () => {
    const note = funnelAvailabilityNote({
      hasFunnel: false,
      hasActivation: true,
      hasRetention: true,
      activatedUsers: 3,
      eligibleRegistrations: 4,
    })

    expect(note).toMatch(/activation comes from rayern’s activation block: 3 of 4/i)
    expect(note).toMatch(/day-n retention comes from rayern’s retention block/i)
  })
})

describe('demo snapshot transport fixture', () => {
  it('never claims a received snapshot the source board contradicts', () => {
    const overview = buildSystemOverview()
    const sync = overview.sync

    expect(sync.transport).toBe('push')
    expect(sync.currentTransport).toBe('push')
    expect(sync.pushEnabled).toBe(true)
    expect(sync.lastSuccessAt).toBeNull()
    expect(sync.lastSuccessTransport).toBeNull()
    expect(sync.lastAttemptAt).toBeNull()
    expect(sync.status).toBe('degraded')
  })

  it('labels a last-success transport only when a success exists', () => {
    const sync = buildSystemOverview().sync
    if (sync.lastSuccessAt === null) {
      expect(sync.lastSuccessTransport).toBeNull()
    }
  })
})

describe('pending deletion requests label', () => {
  it('renders zero, one and many grammatically', () => {
    expect(pendingRequestsLabel(0)).toBe('No requests pending')
    expect(pendingRequestsLabel(1)).toBe('1 request pending')
    expect(pendingRequestsLabel(2)).toBe('2 requests pending')
    expect(pendingRequestsLabel(1500)).toBe('1,500 requests pending')
  })
})
