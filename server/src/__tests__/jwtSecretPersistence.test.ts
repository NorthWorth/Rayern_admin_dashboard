import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

/**
 * Generated JWT secret durability.
 *
 * The defect this guards: with ADMIN_JWT_SECRET unset, config.ts generates a
 * random secret per process. On a real deployment that makes every restart (or
 * every second instance) reject tokens the other process issued — the operator
 * is signed out with "the server rejected the token", signs in again, and the
 * loop repeats. The generated secret is now persisted once so it stays stable.
 */

const KEY = 'admin_jwt_secret'

interface Store {
  rows: Map<string, string>
  queries: Array<{ text: string; params?: unknown[] }>
  query<T>(text: string, params?: unknown[]): Promise<T[]>
}

function storeWith(initial: string | null): Store {
  const rows = new Map<string, string>()
  if (initial !== null) rows.set(KEY, initial)
  const queries: Array<{ text: string; params?: unknown[] }> = []
  return {
    rows,
    queries,
    async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
      queries.push({ text, params })
      if (text.startsWith('SELECT')) {
        const value = rows.get(String(params[0]))
        return (value === undefined ? [] : [{ value }]) as T[]
      }
      if (text.startsWith('INSERT')) {
        const key = String(params[0])
        if (!rows.has(key)) rows.set(key, String(params[1]))
        return [] as T[]
      }
      return [] as T[]
    },
  }
}

const ORIGINAL_SECRET = process.env.ADMIN_JWT_SECRET

async function load() {
  vi.resetModules()
  const [{ ensureStableJwtSecret }, { config }] = await Promise.all([
    import('../jwtSecret'),
    import('../config'),
  ])
  return { ensureStableJwtSecret, config }
}

beforeEach(() => {
  delete process.env.ADMIN_JWT_SECRET
})

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.ADMIN_JWT_SECRET
  else process.env.ADMIN_JWT_SECRET = ORIGINAL_SECRET
})

describe('ensureStableJwtSecret', () => {
  test('a configured ADMIN_JWT_SECRET wins and no database work happens', async () => {
    process.env.ADMIN_JWT_SECRET = 'configured-secret'
    const { ensureStableJwtSecret, config } = await load()
    const store = storeWith(null)

    const result = await ensureStableJwtSecret(store)

    expect(result.source).toBe('environment')
    expect(result.value).toBe('configured-secret')
    expect(config.jwtSecret).toBe('configured-secret')
    expect(store.queries).toHaveLength(0)
  })

  test('an unset secret is generated once and persisted', async () => {
    const { ensureStableJwtSecret, config } = await load()
    const store = storeWith(null)

    const result = await ensureStableJwtSecret(store)

    expect(result.source).toBe('generated')
    expect(result.value).toHaveLength(64)
    expect(store.rows.get(KEY)).toBe(result.value)
    expect(config.jwtSecret).toBe(result.value)
    // 1 read, 1 conditional insert, 1 confirmation read.
    expect(store.queries).toHaveLength(3)
  })

  test('a second instance reuses the stored secret instead of minting a new one', async () => {
    const { ensureStableJwtSecret, config } = await load()
    const store = storeWith('stored-secret-value')

    const result = await ensureStableJwtSecret(store)

    expect(result.source).toBe('reused')
    expect(result.value).toBe('stored-secret-value')
    expect(config.jwtSecret).toBe('stored-secret-value')
    expect(store.queries.some((q) => q.text.startsWith('INSERT'))).toBe(false)
  })

  test('a restart keeps verifying tokens because the value does not change', async () => {
    const first = await load()
    const store = storeWith(null)
    const issued = (await first.ensureStableJwtSecret(store)).value

    // Simulate a restart: fresh modules, same database.
    const second = await load()
    const afterRestart = await second.ensureStableJwtSecret(store)

    expect(afterRestart.value).toBe(issued)
    expect(second.config.jwtSecret).toBe(issued)
  })
})
