import { apiRequest, buildQuery, makePaged, USE_DEMO_DATA } from '../lib/api'
import type { AuditEvent, AuditFilters, AuditPage } from '../lib/types'
import { buildAuditEvents } from './demoData'

const demoEvents = buildAuditEvents()

function delay<T>(value: T, ms = 220): Promise<T> {
  return new Promise((resolve) => setTimeout(resolve, ms, value))
}

function filterEvents(list: AuditEvent[], filters: AuditFilters): AuditEvent[] {
  const search = filters.search?.trim().toLowerCase()
  const fromMs = filters.from ? new Date(filters.from).getTime() : null
  const toMs = filters.to ? new Date(filters.to).getTime() : null
  return list.filter((e) => {
    if (filters.actorKind && filters.actorKind !== 'all' && e.actorKind !== filters.actorKind) return false
    if (search) {
      const haystack = `${e.actor} ${e.action} ${e.target} ${Object.values(e.metadata).join(' ')}`.toLowerCase()
      if (!haystack.includes(search)) return false
    }
    const ts = new Date(e.timestamp).getTime()
    if (fromMs !== null && Number.isFinite(fromMs) && ts < fromMs) return false
    if (toMs !== null && Number.isFinite(toMs) && ts > toMs) return false
    return true
  })
}

export const auditService = {
  list(filters: AuditFilters = {}): Promise<AuditPage> {
    if (USE_DEMO_DATA) {
      const filtered = filterEvents(demoEvents, filters)
      const page = filters.page ?? 1
      const pageSize = filters.pageSize ?? 50
      const start = (page - 1) * pageSize
      return delay(makePaged(filtered.slice(start, start + pageSize), filtered.length, page, pageSize))
    }
    // Filters are applied server-side (actor kind, free-text search, date range,
    // pagination); the request must carry them or the table shows unfiltered rows.
    const query = buildQuery({
      search: filters.search?.trim() || undefined,
      actorKind: filters.actorKind && filters.actorKind !== 'all' ? filters.actorKind : undefined,
      from: filters.from?.trim() || undefined,
      to: filters.to?.trim() || undefined,
      page: filters.page,
      pageSize: filters.pageSize,
    })
    return apiRequest<AuditPage>(`/audit${query}`)
  },
}
