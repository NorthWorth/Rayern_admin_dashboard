import { describe, expect, it } from 'vitest'
import { normalizeEngagement, normalizeQualifiedEngagement } from '../instrumentation'

/**
 * The dashboard passes qualified-engagement figures through exactly as Rayern
 * reports them. These tests pin the two things that could silently go wrong:
 * a missing value becoming a zero, and an incomplete period losing its
 * provisional marking.
 */

function raynerPayload(overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    definitionVersion: '2026-12-04.v1',
    provisional: true,
    timezone: 'UTC',
    registeredUsers: 9,
    dailyThreshold: 5,
    wauMinDays: 3,
    mauMinDays: 15,
    dau: {
      value: 2,
      denominator: 9,
      ratePct: 22.22,
      previousPeriod: { value: 1, deltaPct: 100 },
      rule: 'qualifying users on the current UTC day',
      period: { start: '2026-12-04', end: '2026-12-04', provisional: true, provisionalReason: 'calendar_period_in_progress' },
    },
    wau: { value: 1, denominator: 9, ratePct: 11.11, period: { provisional: true } },
    mau: { value: null, denominator: 9, ratePct: null, period: { provisional: true } },
    monthlyBands: {
      current: {
        month: '2026-12',
        elapsedDays: 4,
        daysInMonth: 31,
        registeredUsers: 9,
        provisional: true,
        provisionalReason: 'calendar_period_in_progress',
        bands: [
          { key: 'very_consistent', label: 'Very consistent', minDays: 25, maxDays: null, users: 0, sharePct: 0 },
          { key: 'below_threshold', label: 'Below threshold', minDays: 0, maxDays: 14, users: 9, sharePct: 100 },
        ],
      },
      previous: null,
    },
    daily: [{ date: '2026-12-04', qualifiedUsers: 2, registeredUsers: 9, qualificationRatePct: 22.22 }],
    weights: { 'client.created': 5, 'user.logged_in': 1 },
    caps: { 'client.created': 5 },
    limitations: ['Weights are provisional.'],
    ...overrides,
  }
}

describe('normalizeQualifiedEngagement', () => {
  it('passes reported values through unchanged', () => {
    const qualified = normalizeQualifiedEngagement(raynerPayload())

    expect(qualified).not.toBeNull()
    expect(qualified!.available).toBe(true)
    expect(qualified!.registeredUsers).toBe(9)
    expect(qualified!.dau!.value).toBe(2)
    expect(qualified!.dau!.ratePct).toBe(22.22)
    expect(qualified!.dau!.previousValue).toBe(1)
    expect(qualified!.dau!.deltaPct).toBe(100)
    expect(qualified!.daily).toHaveLength(1)
    expect(qualified!.weights).toEqual({ 'client.created': 5, 'user.logged_in': 1 })
  })

  it('keeps a null count null — never zero', () => {
    const qualified = normalizeQualifiedEngagement(raynerPayload())

    expect(qualified!.mau!.value).toBeNull()
    expect(qualified!.mau!.ratePct).toBeNull()
  })

  it('treats a period as provisional unless Rayern says it is complete', () => {
    const absent = normalizeQualifiedEngagement(
      raynerPayload({ dau: { value: 3 }, wau: { value: 2, period: { provisional: false } } })
    )

    expect(absent!.dau!.provisional).toBe(true)
    expect(absent!.wau!.provisional).toBe(false)
    expect(absent!.monthlyBands!.current!.provisional).toBe(true)
  })

  it('reports an unavailable block with its reason instead of counts', () => {
    const qualified = normalizeQualifiedEngagement({
      available: false,
      reason: 'no_activity_data_yet',
      registeredUsers: 4,
      monthlyBands: null,
      daily: [],
    })

    expect(qualified!.available).toBe(false)
    expect(qualified!.reason).toBe('no_activity_data_yet')
    expect(qualified!.registeredUsers).toBe(4)
    expect(qualified!.dau).toBeNull()
    expect(qualified!.monthlyBands).toBeNull()
  })

  it('is absent when the snapshot predates the block', () => {
    expect(normalizeQualifiedEngagement(undefined)).toBeNull()
    expect(normalizeQualifiedEngagement(null)).toBeNull()
  })
})

describe('normalizeEngagement', () => {
  it('uses the qualified figures as the headline, never the any-event counts', () => {
    const engagement = normalizeEngagement({
      // Legacy any-event counts (include logins) must not leak into the
      // headline once a qualified block exists.
      dau: 7,
      wau: 11,
      mau: 20,
      dailyActiveUsers: [{ date: '2026-12-04', users: 7 }],
      cohorts: [],
      qualifiedEngagement: raynerPayload(),
    })

    expect(engagement.dau).toBe(2)
    expect(engagement.wau).toBe(1)
    expect(engagement.mau).toBeNull()
    expect(engagement.qualified!.dau!.value).toBe(2)
    expect(engagement.dailyActiveUsers).toEqual([{ date: '2026-12-04', count: 2 }])
    expect(engagement.qualification).toMatchObject({ timezone: 'UTC', dailyThreshold: 5, wauMinDays: 3, mauMinDays: 15 })
  })

  it('does not fall back to a legacy any-event block when qualified data is absent', () => {
    const engagement = normalizeEngagement({
      dau: 7,
      wau: 11,
      mau: 20,
      dailyActiveUsers: [{ date: '2026-12-04', users: 7 }],
    })

    expect(engagement.qualified).toBeNull()
    expect(engagement.dau).toBeNull()
    expect(engagement.wau).toBeNull()
    expect(engagement.mau).toBeNull()
    expect(engagement.dailyActiveUsers).toEqual([])
    expect(engagement.available).toBe(false)
    expect(engagement.reason).toBe('qualified_engagement_not_reported')
  })

  it('keeps raw any-event counts separate as diagnostics', () => {
    const engagement = normalizeEngagement({
      qualifiedEngagement: raynerPayload(),
      activityCounts: {
        usersWithAnyEventToday: 7,
        usersWithAnyEvent7d: 11,
        usersWithAnyEvent30d: 20,
      },
    })

    expect(engagement.activityCounts).toEqual({
      usersWithAnyEventToday: 7,
      usersWithAnyEvent7d: 11,
      usersWithAnyEvent30d: 20,
    })
    expect(engagement.dau).toBe(2)
  })
})
