/**
 * Central domain types shared across services and components.
 * These intentionally mirror the shapes the future dashboard backend will expose.
 */

export type ID = string

export interface Paged<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export interface PageRequest {
  page?: number
  pageSize?: number
}

/* ---------------------------------- Users --------------------------------- */

export type VerificationStatus = 'verified' | 'unverified' | 'pending'
export type AccountStatus = 'active' | 'suspended' | 'closed'

/**
 * Privacy-safe account record for administrative purposes only.
 * Deliberately contains NO links into a customer's workspace content
 * (no clients, leads, projects, tasks, documents, meetings, or activity).
 */
export interface User {
  id: ID
  name: string
  email: string
  verification: VerificationStatus
  status: AccountStatus
  createdAt: string
}

export interface UserStats {
  totalUsers: number
  newUsers7d: number
  verified: number
  unverified: number
  /** null = Rayern does not measure deletion accounting (never a fake 0). */
  deleted30d: number | null
}

export interface UserFilters {
  search?: string
  verification?: VerificationStatus | 'all'
  status?: AccountStatus | 'all'
}

/* ------------------------------- Workspaces ------------------------------- */

/**
 * Aggregate workspace registration row. Contains administrative metadata only —
 * never contents, activity, or per-workspace usage of customer data.
 */
export interface Workspace {
  id: ID
  name: string
  memberCount: number
  createdAt: string
  plan: 'free' | 'pro' | 'team'
}

export interface WorkspaceStats {
  total: number
  newWorkspaces30d: number
  avgMembersPerWorkspace: number
  proWorkspaces: number
  teamWorkspaces: number
}

export interface WorkspaceFilters {
  search?: string
  plan?: Workspace['plan'] | 'all'
}

/* ----------------------------- Platform metrics ---------------------------- */

/**
 * Privacy-safe, aggregate platform statistics.
 * Answers "how is Rayern doing as a platform?" without exposing
 * how any individual customer uses the product.
 */
export interface PlatformMetricsOverview {
  registeredAccounts: number
  newAccounts30d: number
  verifiedAccounts: number
  unverifiedAccounts: number
  /** null = not measured upstream (Rayern has no deletion accounting). */
  deletedAccounts30d: number | null
  deletionRequestsPending: number | null
  /** null = the workspaces aggregate was not part of the newest snapshot. */
  totalWorkspaces: number | null
  newWorkspaces30d: number | null
  /** null = membership was not reported (never rendered as 0 members). */
  avgMembersPerWorkspace: number | null
  registrationsTrend: Array<{ date: string; count: number }>
  planBreakdown: Array<{ plan: Workspace['plan']; count: number }>
  /** Which source served these counts: synchronized Rayern aggregates or the local registry. */
  dataSource: 'rayern-sync' | 'local-registry'
  /** When the Rayern aggregates behind this response were last pulled (null for local registry). */
  syncedAt: string | null
}

/* --------------------------------- Emails --------------------------------- */

export type EmailStatus = 'sent' | 'delivered' | 'failed' | 'bounced' | 'queued'
/**
 * Types of emails the dashboard sends. Verification and password-reset emails
 * belong to Rayern's own application flow and are never sent from here.
 */
export type EmailType = 'update' | 'announcement' | 'promotion' | 'notice'

export interface EmailMessage {
  id: ID
  resendId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  type: EmailType
  status: EmailStatus
  sentAt: string
}

export interface EmailStats {
  totalSent: number
  delivered: number
  failed: number
  bounced: number
  byType: Array<{ type: EmailType; count: number }>
  daily: Array<{ date: string; sent: number; failed: number }>
}

export interface ComposeEmailPayload {
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  message: string
}

/* --------------------------------- System --------------------------------- */

export type HealthStatus = 'healthy' | 'degraded' | 'failing'

export interface ServiceHealth {
  id: ID
  name: string
  kind: 'api' | 'database' | 'cache' | 'queue' | 'email' | 'storage'
  status: HealthStatus
  uptimePct30d: number | null
  /** null = Rayern reported no telemetry samples (not a 0ms measurement). */
  latencyMsP50: number | null
  latencyMsP95: number | null
  lastIncidentAt: string | null
}

export interface LatencyPercentiles {
  /** null = no requests in the window, so there is nothing to measure. */
  p50: number | null
  p90: number | null
  p95: number | null
  p99: number | null
}

export interface SystemOverview {
  overall: HealthStatus
  services: ServiceHealth[]
  requestVolume: Array<{ time: string; count: number; errors: number }>
  errorRatePct: number
  requestCount24h: number
  latency: LatencyPercentiles
  recentFailures: RecentFailure[]

  /**
   * Health of the Rayern snapshot transport. Rayern generates snapshots and
   * pushes them here; an optional pull worker remains as a legacy fallback.
   */
  sync: RayernSyncStatus

  /**
   * Who is expected to trigger snapshots. The dashboard has no verified
   * connection to GitHub Actions, so it reports that as unmeasured.
   */
  scheduling?: {
    triggerOwner: string
    connected: boolean
    verified: boolean
    note: string
  }
}

/**
 * Transport of the last successful sync attempt ('pull' = dashboard outbound
 * pull from Rayern; 'push' = Rayern pushing a snapshot to the dashboard).
 * A newer successful attempt supersedes an older one, whichever transport it
 * came on.
 */
/** One transport's own execution history (retired transports are historical). */
export interface RayernTransportHistory {
  configured: boolean
  retired: boolean
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
  lastHttpStatus: number | null
  lastDurationMs: number | null
}

export interface RayernSyncStatus {
  enabled: boolean
  status: HealthStatus
  lastSuccessAt: string | null
  lastSuccessTransport?: 'pull' | 'push' | null
  /** Top-level attempt/failure fields describe ONLY the current transport. */
  lastAttemptAt: string | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
  stale: boolean
  running: boolean
  /** Which transports are configured (push ingestion, legacy pull worker). */
  transport?: 'push' | 'pull' | 'both' | 'none'
  /** Which transport the attempt/failure fields above describe. */
  currentTransport?: 'push' | 'pull' | 'none'
  /** What the status is (and is not) based on. */
  evidence?: string
  pullEnabled?: boolean
  pushEnabled?: boolean
  /** Expected cadence and the window after which data counts as stale. */
  expectedIntervalMs?: number
  freshnessWindowMs?: number
  lastHttpStatus?: number | null
  dataUpdatedAt?: string | null
  rateLimitedUntil?: string | null
  /** Preserved history, never part of the current health calculation. */
  pullHistory?: RayernTransportHistory
  pushHistory?: RayernTransportHistory
}

/** Independent refresh state of one snapshot data source. */
export type RayernSourceRuntimeStatus = 'updated' | 'failed' | 'stale' | 'never_received'

export interface RayernSourceStatus {
  source: string
  status: RayernSourceRuntimeStatus
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
  recordsWritten: number
  lastSnapshotId: string | null
}

export interface RayernSnapshotReceipt {
  snapshotId: string | null
  status: 'success' | 'partial' | 'failed' | null
  generatedAt: string | null
  receivedAt: string | null
  error: string | null
  sources: Record<string, { ok: boolean; records: number; error: string | null }> | null
}

export interface RayernSourcesResponse {
  sources: RayernSourceStatus[]
  receipt: RayernSnapshotReceipt
  meta: {
    freshnessWindowMs: number
    transport: 'push' | 'pull' | 'none'
    note: string
    fetchedAt?: string
  }
}

export interface RecentFailure {
  id: ID
  service: string
  time: string
  message: string
  count: number
}

/* --------------------------------- Errors --------------------------------- */

export type ErrorSeverity = 'low' | 'medium' | 'high' | 'critical'

export interface ErrorEntry {
  id: ID
  severity: ErrorSeverity
  service: string
  endpoint: string
  method: string
  statusCode: number
  message: string
  traceId: string | null
  count: number
  firstSeenAt: string
  lastSeenAt: string
}

export interface ErrorFilters {
  search?: string
  severity?: ErrorSeverity | 'all'
}

/* ------------------------------ Observability ----------------------------- */

export interface TraceSpan {
  id: ID
  traceId: string
  spanId: string
  parentSpanId: string | null
  service: string
  operation: string
  startTime: string
  durationMs: number
  statusCode: number
  hasError: boolean
}

export interface ServiceTelemetry {
  service: string
  requestCount: number
  errorRatePct: number
  p50: number
  p95: number
  p99: number
  status: HealthStatus
}

export interface ObservabilityOverview {
  services: ServiceTelemetry[]
  recentTraces: TraceSpan[]
  slowOperations: Array<{
    id: ID
    service: string
    operation: string
    p95: number
    occurrences: number
    lastSeenAt: string
  }>
  errorRateTrend: Array<{ time: string; errorRatePct: number }>
}

/* -------------------------------- Audit log ------------------------------- */

export type AuditActorKind = 'admin' | 'system'

export interface AuditEvent {
  id: ID
  actor: string
  actorKind: AuditActorKind
  action: string
  target: string
  timestamp: string
  metadata: Record<string, string>
}

export interface AuditFilters {
  search?: string
  actorKind?: AuditActorKind | 'all'
  /** ISO date (YYYY-MM-DD) or timestamp, inclusive lower bound. */
  from?: string
  /** ISO date (YYYY-MM-DD) or timestamp, inclusive upper bound. */
  to?: string
  page?: number
  pageSize?: number
}

export interface AuditPage {
  items: AuditEvent[]
  total: number
  page: number
  pageSize: number
}

/* --------------------------------- Auth ----------------------------------- */
export interface AdminOperator {
  name: string
  email: string
  role: string
  totpEnabled?: boolean
}

/** One dashboard admin row from GET /admins. */
export interface DashboardAdmin {
  id: ID
  name: string
  email: string
  role: string
  totpEnabled: boolean
  disabled: boolean
  disabledAt: string | null
  createdAt: string
}


/* -------------------------------- Revenue --------------------------------- */

/**
 * Billing block of `GET /api/v1/admin/metrics` (docs/ADMIN_DASHBOARD_BILLING_CONTRACT.md
 * §2.3). Rayern is the source of truth: these values are rendered exactly as
 * reported — never recalculated client-side.
 */
export interface MrrByPlanEntry {
  plan: string
  subscriberCount: number
  mrrMinor: number
}

export interface PlanBreakdownEntry {
  plan: string
  userCount: number
  subscriptionCount: number
  isPaid: boolean
}

export interface AdminMetricBilling {
  currency: string
  amountUnit: string
  generatedAt: string
  activePaidSubscribers: number
  freeUsers: number
  totalAccounts: number
  mrr: { amountMinor: number; amountMajor: number; byPlan: MrrByPlanEntry[] }
  arr: { amountMinor: number; amountMajor: number; definition: string }
  planBreakdown: PlanBreakdownEntry[]
  definitions: Record<string, unknown>
}

export interface AdminMetricPayload {
  accounts: {
    totalAccounts: number
    newAccounts30d: number
    verifiedAccounts: number
    unverifiedAccounts: number
    deletedAccounts30d: number | null
    deletionRequestsPending: number | null
    registrationsTrend: Array<{ date: string; count: number }>
    planBreakdown: Array<{ plan: string; count: number }>
  } | null
  workspaces: {
    totalWorkspaces: number
    newWorkspaces30d: number
    avgMembersPerWorkspace: number
  } | null
  billing: AdminMetricBilling | null
  services: Array<Record<string, unknown>> | null
  telemetry: Record<string, unknown> | null
}

/** Envelope of `GET /api/v1/admin/metrics` (§2.3) and error responses (§1). */
export interface AdminMetricResponse {
  success: boolean
  data?: AdminMetricPayload
  error?: { code?: string; message?: string }
}

/* --------------------------- Campaigns & recipients ----------------------- */

/** Plan catalog from `GET /api/v1/admin/users` (§4). */
export type RayernPlan = 'starter' | 'pro' | 'business' | 'premium'
export const RAYERN_PLANS: RayernPlan[] = ['starter', 'pro', 'business', 'premium']

/** `subscriptionStatus` values accepted by the admin users API (§4). */
export type SubscriptionStatus = 'none' | 'active' | 'non_renewing' | 'past_due' | 'canceled' | 'expired'
export const SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
  'none', 'active', 'non_renewing', 'past_due', 'canceled', 'expired',
]

/** `consent` filter values accepted by the admin users API (§4). */
export type ConsentFilter = 'opted_in' | 'opted_out'

export interface AdminUserFilters {
  page?: number
  limit?: number
  plan?: RayernPlan | 'all'
  subscriptionStatus?: SubscriptionStatus | 'all'
  consent?: ConsentFilter | 'all'
}

/** One row of `GET /api/v1/admin/users` (§4) — fields used by the picker. */
export interface AdminUserRecord {
  id: ID
  email: string
  firstName?: string | null
  lastName?: string | null
  emailVerified?: boolean
  accountStatus?: string
  isAdmin?: boolean
  lastLoginAt?: string | null
  isCustom?: boolean
  customMonthlyAmount?: number | null
  customMaxWorkspaces?: number | null
  customMaxTeamSeats?: number | null
  createdAt?: string
  marketingConsent?: { optedIn: boolean; consentedAt?: string | null; updatedAt?: string | null; source?: string } | null
  workspace?: { id?: string; name?: string; plan?: string } | null
  subscription?: {
    plan?: string
    status?: string
    billingInterval?: string | null
    currentPeriodEnd?: string | null
    cancelAtPeriodEnd?: boolean
    hasPaidAccess?: boolean
    isCustom?: boolean
    customMonthlyAmount?: number | null
    customMaxWorkspaces?: number | null
    customMaxTeamSeats?: number | null
  } | null
}

export interface AdminUsersPage {
  pagination: { page: number; limit: number; totalResults: number; totalPages: number }
  filters: Record<string, string | null>
  currency?: string
  users: AdminUserRecord[]
}

/** Audience selector shared by preview and send (§5.1). */
export type CampaignAudience =
  | { type: 'all_eligible' }
  | { type: 'filters'; plan?: RayernPlan; subscriptionStatus?: SubscriptionStatus }
  | { type: 'manual_emails'; emails: string[] }

/** Response of `POST /api/v1/admin/campaigns/preview` (§5.2). */
export interface CampaignPreviewResponse {
  audience: CampaignAudience
  eligibleCount: number
  skippedCount: number
  sizeCap: number
  capped: boolean
  preview: Array<{ email: string }>
  previewTruncated: boolean
  skipped: Array<{ email: string; reason: SkipReason }>
}

/** Server-side skip reasons (§5.1) — mapped to human labels in the UI. */
export type SkipReason = 'unknown_address' | 'not_opted_in' | 'account_suspended' | 'consent_revoked_at_send' | string

export const SKIP_REASON_LABELS: Record<string, string> = {
  unknown_address: 'Not a known Rayern account',
  not_opted_in: 'No marketing opt-in',
  account_suspended: 'Account suspended',
  consent_revoked_at_send: 'Opted out during send',
}

export interface CampaignComposePayload {
  subject: string
  bodyHtml: string
  bodyText?: string
  audience: CampaignAudience
  idempotencyKey?: string
}

/* ------------------------------ Waitlist segment --------------------------- */

/** Sources Rayern reports for a waitlist signup. */
export type WaitlistSource =
  | 'x'
  | 'whatsapp'
  | 'facebook'
  | 'instagram'
  | 'linkedin'
  | 'search'
  | 'referral'
  | 'direct'
  | 'other'

export const WAITLIST_SOURCES: WaitlistSource[] = [
  'x', 'whatsapp', 'facebook', 'instagram', 'linkedin', 'search', 'referral', 'direct', 'other',
]

/** Filters accepted by the waitlist audience endpoint and the send path. */
export interface WaitlistFilters {
  sources?: WaitlistSource[]
  /** ISO date (YYYY-MM-DD) or datetime; inclusive. */
  joinedFrom?: string
  joinedTo?: string
  /** Free text over email or name. */
  search?: string
}

export interface WaitlistSubscriberRow {
  email: string
  name: string | null
  source: WaitlistSource
  joinedAt: string | null
  subscribed: boolean
  unsubscribedAt: string | null
}

/**
 * `GET /marketing/waitlist`. `measured: false` means the segment has never
 * arrived in a snapshot: the counts are null, never zero.
 */
export interface WaitlistAudienceResponse {
  measured: boolean
  summary: { total: number; subscribed: number; unsubscribed: number } | null
  dropped: number | null
  declared: { total: number; subscribed: number; unsubscribed: number } | null
  snapshot: { snapshotId: string | null; generatedAt: string | null; receivedAt: string | null } | null
  message: string | null
  items: WaitlistSubscriberRow[]
  recipients: {
    eligible: number
    afterDedupe: number
    overlapWithAccounts: number
    excluded: { unsubscribed: number; suppressed: number }
    includeAccounts: boolean
  } | null
}

/** Audience selector for a dashboard-sent campaign (local send path). */
export interface CampaignSegmentAudience {
  segments: Array<'accounts' | 'waitlist'>
  waitlist?: WaitlistFilters
}

/** Response of `POST /api/v1/admin/campaigns/send` (§5.3). */
export interface CampaignSendResponse {
  duplicate?: boolean
  campaign: {
    id: string
    status: string
    subject: string
    audience: CampaignAudience
    totals: { resolved: number; accepted: number; failed: number; skipped: number }
    accepted: Array<{ email: string; providerMessageId?: string }>
    failed: Array<{ email: string; error: string }>
    skipped: Array<{ email: string; reason: SkipReason }>
    /** Counts-only summary of waitlist exclusions (dashboard send path). */
    excluded?: { unsubscribed: number; suppressed: number } | null
    startedAt?: string
    completedAt?: string
    createdAt?: string
  }
}

/* ===========================================================================
 * Rayern instrumentation & monitoring (contract: Instrumentation & Monitoring)
 *
 * Mirrors the dashboard backend's normalized DTOs (server/src/instrumentation.ts).
 * `null` always means "not available / not reported" — it is never rendered as 0.
 * =========================================================================== */

export interface FunnelDailyPoint {
  date: string
  visits: number | null
  signupIntents: number | null
  registrations: number | null
  activated: number | null
}

export interface FunnelBlock {
  hasVisitorData: boolean
  visits30d: number | null
  signupIntents30d: number | null
  registrations30d: number | null
  activated30d: number | null
  attributedSignups30d: number | null
  daily: FunnelDailyPoint[]
  topSources: Array<{ source: string; count: number }>
  /** Denominators are named in the field; `null` = not computable (0 or unknown). */
  conversion: {
    visitToIntentPct: number | null
    intentToRegistrationPct: number | null
    registrationToActivationPct: number | null
    visitToRegistrationPct: number | null
  }
  attributionCoveragePct: number | null
}

/** Rayern's four client-reported error kinds (§5). */
export type ClientErrorKind = 'api_error' | 'network_error' | 'unexpected_response' | 'config_error' | string

export const CLIENT_ERROR_KIND_LABELS: Record<string, string> = {
  api_error: 'API error',
  network_error: 'Network error',
  unexpected_response: 'Unexpected response',
  config_error: 'Configuration error',
}

/** Kinds that usually indicate a wrong API base URL or frontend misconfiguration. */
export const CLIENT_ERROR_CONFIG_HINT: Record<string, string> = {
  unexpected_response: 'HTML or a non-JSON body came back where JSON was expected — often a wrong API base URL.',
  config_error: 'The browser could not build a usable API base URL at startup.',
}

export interface ClientErrorsBlock {
  total: number | null
  byKind: Array<{ kind: ClientErrorKind; count: number }>
  topEndpoints: Array<{ endpoint: string; count: number }>
  lastOccurredAt: string | null
}

export interface EndpointHealthRoute {
  key: string
  method: string
  route: string
  requests: number
  ok2xx: number
  err4xx: number
  err5xx: number
  p50Ms: number | null
  p95Ms: number | null
  samples: number | null
  unmatched: boolean
}

export interface EndpointHealthBlock {
  available: boolean
  reason: string | null
  windowMinutes: number | null
  routes: EndpointHealthRoute[]
}

export interface DependencyConfigItem {
  group: string
  name: string
  label: string
  configured: boolean | null
  detail: string | null
}

export interface DependencyConfigBlock {
  available: boolean
  items: DependencyConfigItem[]
}

export interface SyntheticCheck {
  name: string
  status: string
  httpStatus: number | null
  latencyMs: number | null
  p95Ms: number | null
  reason: string | null
  consecutiveFailures: number | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastRecoveredAt: string | null
  history: Array<{ at: string; status: string; httpStatus: number | null; latencyMs: number | null }>
}

export interface SyntheticMonitoringBlock {
  available: boolean
  reason: string | null
  lastCheckedAt: string | null
  lastSuccessfulCheckAt: string | null
  checks: SyntheticCheck[]
}

export interface ProductAdoptionModule {
  module: string
  total: number | null
  created30d: number | null
  completed: number | null
  completionReported: boolean
}

export interface ProductAdoptionBlock {
  available: boolean
  modules: ProductAdoptionModule[]
}

export interface MarketingConsentBlock {
  totalRegisteredUsers: number | null
  optedIn: number | null
  optedOut: number | null
  optedInPct: number | null
  /** False = the three figures disagree; flagged, never corrected. */
  reconciles: boolean
}

export interface EngagementCohort {
  weekStart: string
  size: number | null
  retainedNextWeek: number | null
  retentionPct: number | null
  /** False while the following week has not elapsed — not a 0% result. */
  mature: boolean
}

export interface QualifiedEngagementMetric {
  value: number | null
  denominator: number | null
  ratePct: number | null
  previousValue: number | null
  deltaPct: number | null
  rule: string | null
  periodStart: string | null
  periodEnd: string | null
  /** True while the calendar period is incomplete or coverage starts inside it. */
  provisional: boolean
  provisionalReason: string | null
}

export interface QualifiedEngagementBand {
  key: string
  label: string
  minDays: number | null
  maxDays: number | null
  users: number | null
  sharePct: number | null
}

export interface QualifiedEngagementBands {
  month: string | null
  elapsedDays: number | null
  daysInMonth: number | null
  registeredUsers: number | null
  provisional: boolean
  provisionalReason: string | null
  bands: QualifiedEngagementBand[]
}

/**
 * Qualified engagement — the authoritative DAU/WAU/MAU definition. The
 * engagement block's headline figures are derived from these values.
 */
export interface QualifiedEngagementBlock {
  available: boolean
  reason: string | null
  definitionVersion: string | null
  provisional: boolean
  timezone: string | null
  registeredUsers: number | null
  dailyThreshold: number | null
  wauMinDays: number | null
  mauMinDays: number | null
  dau: QualifiedEngagementMetric | null
  wau: QualifiedEngagementMetric | null
  mau: QualifiedEngagementMetric | null
  monthlyBands: { current: QualifiedEngagementBands | null; previous: QualifiedEngagementBands | null } | null
  daily: Array<{
    date: string
    qualifiedUsers: number | null
    registeredUsers: number | null
    qualificationRatePct: number | null
  }>
  weights: Record<string, number> | null
  caps: Record<string, number> | null
  limitations: string[]
}

export interface EngagementBlock {
  available: boolean
  reason: string | null
  /** Authoritative qualified DAU/WAU/MAU (never an any-event count). */
  dau: number | null
  wau: number | null
  mau: number | null
  definitionVersion: string | null
  qualification: {
    timezone: string | null
    dailyThreshold: number | null
    wauMinDays: number | null
    mauMinDays: number | null
  } | null
  /** Qualified users per UTC day (same series as `qualified.daily`). */
  dailyActiveUsers: Array<{ date: string; count: number | null }>
  /** Raw any-event counts for diagnostics — never shown as active users. */
  activityCounts: {
    usersWithAnyEventToday: number | null
    usersWithAnyEvent7d: number | null
    usersWithAnyEvent30d: number | null
  } | null
  cohorts: EngagementCohort[]
  qualified: QualifiedEngagementBlock | null
}

export interface ModuleAdoptionRow {
  module: string
  label: string
  workspacesUsing: number | null
  eligibleWorkspaces: number | null
  usagePct: number | null
  /** False when the module has no authoritative record to count (e.g. follow-ups). */
  available: boolean
  reason: string | null
}

export interface ModuleAdoptionBlock {
  available: boolean
  eligibleWorkspaces: number | null
  modules: ModuleAdoptionRow[]
}

export interface OnboardingBlock {
  available: boolean
  totalAccounts: number | null
  completedAccounts: number | null
  incompleteAccounts: number | null
  completed30d: number | null
  completionRatePct: number | null
}

export interface InstrumentationBlocks {
  funnel: FunnelBlock | null
  clientErrors: ClientErrorsBlock | null
  endpointHealth: EndpointHealthBlock | null
  dependencyConfig: DependencyConfigBlock | null
  syntheticMonitoring: SyntheticMonitoringBlock | null
  productAdoption: ProductAdoptionBlock | null
  /** Optional: absent from snapshots produced before these blocks existed. */
  moduleAdoption?: ModuleAdoptionBlock | null
  onboarding?: OnboardingBlock | null
  marketingConsent: MarketingConsentBlock | null
  engagement: EngagementBlock | null
}

/* ===========================================================================
 * Rayern extended analytics (definitions version 2026-11-20.v1)
 *
 * Mirrors the dashboard backend's validated storage/DTOs
 * (server/src/analytics.ts). Values are rendered exactly as Rayern reported
 * them: `null` is "not available / immature", never zero, and the dashboard
 * never recalculates any of these figures.
 * =========================================================================== */

export interface ActivationCohortRow {
  weekStart: string
  eligible: number
  activated: number
  activationRatePct: number | null
}

export interface ActivationBlock {
  definitionsVersion: string
  generatedAt: string
  window: { activationWindowDays: number; cohortDays: number }
  eligibleRegistrations: number
  activatedUsers: number
  activationRatePct: number | null
  immatureRegistrations: number
  noQualifyingAction: number
  timeToActivationDays: { median: number | null; average: number | null; p90: number | null; samples: number }
  byCohort: ActivationCohortRow[]
  definitions?: Record<string, unknown>
}

export interface ActivityDayRow {
  date: string
  newUsers: number
  returningUsers: number
  activeUsers: number
}

export interface ActivityWeekRow {
  weekStart: string
  newUsers: number
  returningUsers: number
  activeUsers: number
}

export interface UserActivityBlock {
  definitionsVersion: string
  generatedAt: string
  available: boolean
  reason: string | null
  window: { dailyDays: number; weeklyWeeks: number }
  daily: ActivityDayRow[]
  weekly: ActivityWeekRow[]
  totals: { newUsers: number | null; returningUsers: number | null; activeUsers: number | null }
  definitions?: Record<string, unknown>
}

export interface RetentionSummaryRow {
  cohortMembersConsidered: number
  retainedUsers: number | null
  retentionPct: number | null
  insufficientObservation: boolean
}

export interface RetentionCohortRow {
  weekStart: string
  cohortSize: number
  /** Per retention day (d1/d7/d30): false until that window has elapsed. */
  observationComplete: Record<string, boolean>
  retained: Record<string, number | null>
  retentionPct: Record<string, number | null>
}

export interface RetentionBlock {
  definitionsVersion: string
  generatedAt: string
  available: boolean
  reason: string | null
  window: { cohortDays: number; retentionDays: number[] }
  summary: { d1: RetentionSummaryRow; d7: RetentionSummaryRow; d30: RetentionSummaryRow }
  cohorts: RetentionCohortRow[]
  definitions?: Record<string, unknown>
}

export interface TimeToFirstActivityCohortRow {
  weekStart: string
  eligible: number
  /** null while the cohort's observation window has not elapsed. */
  withAction: number | null
  medianDays: number | null
  observationComplete: boolean
  observationCompleteAt?: string
}

export interface TimeToFirstActivityBlock {
  definitionsVersion: string
  generatedAt: string
  window: { cohortDays: number; observationDays?: number }
  eligibleUsers: number
  usersWithQualifyingAction: number
  usersWithoutQualifyingAction: number
  pendingObservationUsers: number
  medianDays: number | null
  averageDays: number | null
  p90Days: number | null
  samples: number
  byCohort: TimeToFirstActivityCohortRow[]
  definitions?: Record<string, unknown>
}

export interface WorkspaceAdoptionBlock {
  definitionsVersion: string
  generatedAt: string
  window: { activityDays: number; trendWeeks: number }
  /** Activity is owner-derived; multi-workspace owners are ambiguous. */
  attribution: string
  ambiguousOwnerWorkspaces: number
  totals: {
    eligibleWorkspaces: number
    withMeaningfulActivity: number
    withActiveProjects: number
    withOpenTasks: number
    withActiveClients: number
    withDeliverableActivity: number
    withReviewActivity: number
  }
  adoptionRatePct: number | null
  weekly: Array<{ weekStart: string; adoptingWorkspaces: number }>
  entityContext?: Record<string, { total: number; owners: number }>
  definitions?: Record<string, unknown>
}

export interface CohortAdoptionRow {
  weekStart: string
  cohortSize: number
  observationComplete: boolean
  usersWithFirstAction: number | null
  usersActivatedWithin14d: number | null
  adoptionRatePct: number | null
  medianDaysToFirstAction: number | null
  usersActiveAfterRegistration: number | null
}

export interface CohortAdoptionBlock {
  definitionsVersion: string
  generatedAt: string
  window: { cohortDays: number; milestoneDays: number }
  matureCohorts: number
  immatureCohorts: number
  overallAdoptionRatePct: number | null
  cohorts: CohortAdoptionRow[]
  definitions?: Record<string, unknown>
}

/** Exact duration buckets Rayern emits — an exhaustive partition. */
export interface WorkspaceHealthBuckets {
  active_0_7d: number
  active_8_30d: number
  inactive_31_60d: number
  inactive_61_90d: number
  inactive_over_90d: number
}

export interface WorkspaceHealthBlock {
  definitionsVersion: string
  generatedAt: string
  window: { inactivityDays: number }
  totalEligibleWorkspaces: number
  activeWorkspaces: number
  inactiveWorkspaces: number
  newWorkspacesNoActivity: number
  unknownNoActivityHistory: number
  inactivityRatePct: number | null
  byDuration: WorkspaceHealthBuckets
  monthlyTrend: Array<{ monthEnd: string; active: number; inactive: number }>
  definitions?: Record<string, unknown>
}

export interface ReconciliationCurrencyTotals {
  currency: string
  total: number
  success: number
  failed: number
  pending: number
  successAmountMinor: number
}

export interface SubscriptionReconciliationBlock {
  definitionsVersion: string
  generatedAt: string
  subscriptions: {
    totalSubscriptions: number
    activeSubscriptions: number
    nonRenewingSubscriptions: number
    pastDueSubscriptions: number
    cancelledSubscriptions: number
    expiredSubscriptions: number
    unpaidSubscriptions: number
    statusDistribution: Record<string, number>
  }
  payments: {
    totalPayments: number
    reconciledSuccess: number
    unfulfilledSuccess: number
    failedPayments: number
    stalePending: number
    byCurrency: ReconciliationCurrencyTotals[]
  }
  mismatches: {
    subscriptionWithoutSuccessfulPayment: number
    workspaceMirrorMismatch: number
    successPaymentNotFulfilled: number
  }
  lastPaymentVerifiedAt: string | null
  lastFulfillmentAt: string | null
  /** Always null today: Rayern persists no reconciliation-run history. */
  lastReconciliationAt: string | null
  lastReconciliationReason?: string
  currency: string | null
  currencies: string[]
  definitions?: Record<string, unknown>
}

export interface AnalyticsMetaBlock {
  definitionsVersion: string | null
  generatedAt: string | null
  windows?: Record<string, number>
  activityIndexStart?: string
  cohortStart?: string
  dataCoverage?: {
    entityCreationHistory: string
    eventStreamHistory: string
    instrumentationStartedAt: string | null
  }
  workspaceAttribution?: string
  duplicateProtection?: string
  [key: string]: unknown
}

export interface AnalyticsBlocks {
  activation: ActivationBlock | null
  userActivity: UserActivityBlock | null
  retention: RetentionBlock | null
  timeToFirstActivity: TimeToFirstActivityBlock | null
  workspaceAdoption: WorkspaceAdoptionBlock | null
  cohortAdoption: CohortAdoptionBlock | null
  workspaceHealth: WorkspaceHealthBlock | null
  subscriptionReconciliation: SubscriptionReconciliationBlock | null
}

export interface InstrumentationResponse {
  blocks: InstrumentationBlocks
  syncedAt: string | null
  /** Keys Rayern actually sent. Absent = never received (not "empty"). */
  received: string[]
  /** Extended analytics stored from the same snapshots. */
  analytics: AnalyticsBlocks
  analyticsMeta: AnalyticsMetaBlock | null
  /** Blocks with a stored value. */
  analyticsReceived: string[]
  /** Blocks stored as an explicit upstream null (aggregation guard fired). */
  analyticsUnavailable: string[]
  analyticsSyncedAt: string | null
  definitionsVersion: string | null
  analyticsGeneratedAt: string | null
}

/** One server log line. Sanitized upstream and allow-listed by the proxy. */
export interface RayernLogEntry {
  at: string | null
  level: string | null
  code: string | null
  message: string | null
  status: number | null
  method: string | null
  route: string | null
  requestId: string | null
}

export interface RayernLogMeta {
  source: string
  requestId: string | null
  fetchedAt: string
  level: string | null
  /** Effective window actually applied by the backend (>= retention start). */
  since: string | null
  /** What the caller asked for, preserved for transparency. */
  requestedSince?: string | null
  /** True when the requested start predates the provider's retention window. */
  requestedBeyondRetention?: boolean
  /** Nothing before this instant exists in the upstream store. */
  oldestAvailableAt?: string | null
  /** Returned entries older than retention, served from local persistence. */
  preRetentionEntries?: number
  limit: number
  retentionDays: number
  maxEntries: number
  durable: boolean
  note: string
}

export interface RayernLogsResponse {
  entries: RayernLogEntry[]
  meta: RayernLogMeta
}

export interface SyntheticResponse {
  synthetic: SyntheticMonitoringBlock
  meta: { source: string; requestId: string | null; fetchedAt: string; durable: boolean; note: string }
}

/**
 * Outbound Rayern failure diagnostics, captured on the dashboard backend at the
 * HTTP layer of the pull-sync and the internal proxies.
 */
export type SyncDiagnosticOutcome = 'http_error' | 'network_error' | 'timeout' | 'invalid_response'
export type SyncDiagnosticSource = 'sync' | 'internal'

export interface SyncDiagnostic {
  id: string
  occurredAt: string
  startedAt: string | null
  source: SyncDiagnosticSource
  /** Rayern pathname only — never a query string. */
  endpoint: string
  host: string
  method: string
  outcome: SyncDiagnosticOutcome
  status: number | null
  durationMs: number
  errorCode: string | null
  message: string
  /** Sanitized excerpt, or null when no body was returned. */
  responseBody: string | null
  finalUrl: string | null
  /** All non-sensitive response headers captured from the upstream. */
  headers: Record<string, string>
  requestId: string | null
  reachedApplication: boolean | null
}

export interface SyncDiagnosticsResponse {
  diagnostics: SyncDiagnostic[]
  meta: {
    maxEntries: number
    retention: string
    fetchedAt: string
    note: string
  }
}

/* ------------------------------- Rollback --------------------------------- */

export type RollbackService = 'backend' | 'frontend'
export type RollbackStatus = 'requested' | 'succeeded' | 'failed'

export interface RollbackDeployment {
  id: string
  label: string
  commitMessage: string | null
  commitRef: string | null
  status: string
  createdAt: string | null
  updatedAt: string | null
  url: string | null
  rollbackable: boolean
  isCurrent: boolean
}

export interface RollbackServiceState {
  service: RollbackService
  provider: 'render' | 'vercel'
  displayName: string
  configured: boolean
  missing: string[]
  current: RollbackDeployment | null
  deployments: RollbackDeployment[]
  error: string | null
  fetchedAt: string
}

export interface RollbackHealthProbe {
  endpoint: string
  ok: boolean | null
  httpStatus: number | null
  latencyMs: number | null
  checkedAt: string
  error: string | null
  payload: unknown
}

export interface RollbackHealth {
  configured: boolean
  baseUrl: string | null
  live: RollbackHealthProbe
  ready: RollbackHealthProbe
  status: RollbackHealthProbe
  checkedAt: string
}

export interface RollbackHistoryEntry {
  id: string
  service: RollbackService
  provider: string
  actor: string
  fromDeploymentId: string
  fromLabel: string
  toDeploymentId: string
  toLabel: string
  status: RollbackStatus
  error: string | null
  createdAt: string
  completedAt: string | null
}

export interface RollbackOverview {
  backend: RollbackServiceState
  frontend: RollbackServiceState
  health: RollbackHealth
  history: RollbackHistoryEntry[]
  fetchedAt: string
}

export interface RollbackResult {
  ok: boolean
  error: string | null
  service: RollbackService
  provider: string
  rollback: RollbackHistoryEntry
  health: RollbackHealth
}
