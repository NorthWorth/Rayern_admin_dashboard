import { describe, expect, test } from 'vitest'
import {
  buildSourceBreakdown,
  normaliseSourceKey,
  sourceLabel,
} from '../lib/acquisitionSources'

/**
 * Acquisition source presentation.
 *
 * The defect this guards: the page labelled Rayern's first-touch visitor
 * buckets as "Sign-ups" and divided them by registrations, and it printed raw
 * bucket keys. An unknown bucket must stay Unknown (never Direct), UTM campaign
 * values must not be folded into the source, and an unavailable denominator must
 * produce no percentage.
 */

describe('normaliseSourceKey', () => {
  test('folds provider aliases onto the canonical bucket', () => {
    expect(normaliseSourceKey('twitter')).toBe('x')
    expect(normaliseSourceKey('X.COM')).toBe('x')
    expect(normaliseSourceKey('t.co')).toBe('x')
    expect(normaliseSourceKey('fb')).toBe('facebook')
    expect(normaliseSourceKey('ig')).toBe('instagram')
    expect(normaliseSourceKey('li')).toBe('linkedin')
    expect(normaliseSourceKey('Google')).toBe('search')
    expect(normaliseSourceKey('bing')).toBe('search')
  })

  test('keeps canonical keys and never turns an empty value into Direct', () => {
    expect(normaliseSourceKey('whatsapp')).toBe('whatsapp')
    expect(normaliseSourceKey('direct')).toBe('direct')
    expect(normaliseSourceKey('   ')).toBe('unknown')
    expect(normaliseSourceKey('unknown')).not.toBe('direct')
  })

  test('an unrecognised bucket keeps its own name instead of being reclassified', () => {
    expect(normaliseSourceKey('newsletter')).toBe('newsletter')
  })
})

describe('sourceLabel', () => {
  test('labels the unknown bucket as having no attribution evidence', () => {
    expect(sourceLabel('unknown')).toBe('Unknown — no attribution evidence')
    expect(sourceLabel('unknown')).not.toBe('Direct')
  })

  test('labels known buckets for display', () => {
    expect(sourceLabel('x')).toBe('X')
    expect(sourceLabel('linkedin')).toBe('LinkedIn')
    expect(sourceLabel('direct')).toBe('Direct')
  })
})

describe('buildSourceBreakdown', () => {
  test('uses visitors as the measure and visits as the denominator', () => {
    const rows = buildSourceBreakdown(
      [
        { source: 'x', count: 30 },
        { source: 'search', count: 10 },
      ],
      100,
    )

    expect(rows.map((r) => r.key)).toEqual(['x', 'search'])
    expect(rows[0].visitors).toBe(30)
    expect(rows[0].sharePct).toBeCloseTo(30, 5)
    expect(rows[1].sharePct).toBeCloseTo(10, 5)
  })

  test('merges alias rows instead of listing the same bucket twice', () => {
    const rows = buildSourceBreakdown(
      [
        { source: 'twitter', count: 4 },
        { source: 'x', count: 6 },
      ],
      10,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].key).toBe('x')
    expect(rows[0].visitors).toBe(10)
  })

  test('orders canonical buckets by first touch and keeps unknown last', () => {
    const rows = buildSourceBreakdown(
      [
        { source: 'unknown', count: 50 },
        { source: 'direct', count: 1 },
        { source: 'whatsapp', count: 2 },
      ],
      100,
    )
    expect(rows.map((r) => r.key)).toEqual(['whatsapp', 'direct', 'unknown'])
    expect(rows[2].label).toBe('Unknown — no attribution evidence')
  })

  test('never invents a share when the visit total is zero or unknown', () => {
    expect(buildSourceBreakdown([{ source: 'x', count: 3 }], 0)[0].sharePct).toBeNull()
    expect(buildSourceBreakdown([{ source: 'x', count: 3 }], null)[0].sharePct).toBeNull()
  })

  test('does not add a zero row for a source that was not reported', () => {
    const rows = buildSourceBreakdown([{ source: 'x', count: 3 }], 10)
    expect(rows.find((r) => r.key === 'direct')).toBeUndefined()
    expect(rows.find((r) => r.key === 'referral')).toBeUndefined()
  })
})
