import { useEffect, useMemo, useState } from 'react'
import { Card, CardBody, CardHeader } from './ui/Card'
import { Button } from './ui/Button'
import { Modal } from './ui/Modal'
import { Field, Input, Select, Textarea } from './ui/Input'
import { Badge } from './ui/Badge'
import { EmptyState, ErrorState, LoadingBlock } from './ui/states'
import { useToast } from './ui/Toast'
import { AudienceFreshness } from './AudienceFreshness'
import { useQuery } from '../hooks/useQuery'
import { campaignsService } from '../services/campaigns'
import { audienceService } from '../services/audience'
import { emailsService } from '../services/emails'
import { DEFAULT_FROM } from '../lib/api'
import {
  RAYERN_PLANS,
  SKIP_REASON_LABELS,
  SUBSCRIPTION_STATUSES,
  WAITLIST_SOURCES,
  type AdminUserFilters,
  type AdminUserRecord,
  type AdminUsersPage,
  type CampaignAudience,
  type CampaignPreviewResponse,
  type CampaignSegmentAudience,
  type CampaignSendResponse,
  type ConsentFilter,
  type RayernPlan,
  type SubscriptionStatus,
  type WaitlistAudienceResponse,
  type WaitlistFilters,
  type WaitlistSource,
} from '../lib/types'
import { formatDateTime } from '../lib/utils'

/**
 * Email category. The category decides WHICH users may be selected and HOW the
 * send is delivered — promotional consent never bleeds into other categories:
 *
 *  - `promotional` — marketing email. Only accounts that opted in (and are
 *    active) are selectable, and Rayern revalidates consent again inside the
 *    send call, so this UI can never widen the audience.
 *  - `service_notice` — non-promotional, legally permitted service message.
 *    Consent is not required, recipients are chosen explicitly, and delivery
 *    goes through the dashboard's existing individual-recipient email pipeline.
 */
export type CampaignCategory = 'promotional' | 'service_notice'

type AudienceMode = 'all_eligible' | 'filters' | 'manual' | 'waitlist'

const CATEGORY_LABELS: Record<CampaignCategory, string> = {
  promotional: 'Promotional (marketing consent required)',
  service_notice: 'Service notice (non-promotional)',
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function consentOf(user: AdminUserRecord): boolean {
  return user.marketingConsent?.optedIn === true
}

/** Promotional eligibility contract: opted in AND active AND email verified. */
function isEligible(user: AdminUserRecord): boolean {
  return consentOf(user) && (user.accountStatus ?? 'active') === 'active' && user.emailVerified === true
}

/** Human-readable reasons a synchronized recipient cannot receive promotional mail. */
function exclusionReasons(user: AdminUserRecord): string[] {
  const reasons: string[] = []
  if ((user.accountStatus ?? 'active') !== 'active') reasons.push('account suspended')
  if (user.emailVerified !== true) reasons.push('email not verified')
  if (!consentOf(user)) reasons.push('not opted in')
  return reasons
}

function reasonLabel(reason: string): string {
  return SKIP_REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')
}

export function CampaignComposer({
  open,
  onClose,
  onSent,
}: {
  open: boolean
  onClose: () => void
  onSent?: () => void
}) {
  const { showToast } = useToast()

  const [category, setCategory] = useState<CampaignCategory>('promotional')
  const [mode, setMode] = useState<AudienceMode>('all_eligible')
  const [plan, setPlan] = useState<RayernPlan | 'all'>('all')
  const [subscriptionStatus, setSubscriptionStatus] = useState<SubscriptionStatus | 'all'>('all')
  const [consent, setConsent] = useState<ConsentFilter | 'all'>('opted_in')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<string[]>([])

  // Waitlist segment filters. They are sent to the dashboard's own send path,
  // which resolves and re-checks suppression server-side.
  const [waitlistSource, setWaitlistSource] = useState<WaitlistSource | 'all'>('all')
  const [waitlistFrom, setWaitlistFrom] = useState('')
  const [waitlistTo, setWaitlistTo] = useState('')
  const [waitlistSearch, setWaitlistSearch] = useState('')

  const [subject, setSubject] = useState('')
  const [message, setMessage] = useState('')

  const [previewing, setPreviewing] = useState(false)
  const [preview, setPreview] = useState<CampaignPreviewResponse | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [result, setResult] = useState<CampaignSendResponse | null>(null)

  const [idempotencyKey] = useState(newIdempotencyKey)

  const promotional = category === 'promotional'
  const consentFilter: ConsentFilter | 'all' = promotional ? 'opted_in' : consent

  const filters: AdminUserFilters = useMemo(
    () => ({
      page,
      limit: 50,
      plan,
      subscriptionStatus,
      consent: consentFilter,
    }),
    [page, plan, subscriptionStatus, consentFilter],
  )

  const waitlistSelected = promotional && mode === 'waitlist'
  const waitlistFilters: WaitlistFilters = useMemo(
    () => ({
      sources: waitlistSource === 'all' ? undefined : [waitlistSource],
      joinedFrom: waitlistFrom || undefined,
      joinedTo: waitlistTo || undefined,
      search: waitlistSearch.trim() || undefined,
    }),
    [waitlistSource, waitlistFrom, waitlistTo, waitlistSearch],
  )

  const audienceQ = useQuery<import('../services/audience').SyncedAudienceResponse | null>(
    () => (open ? audienceService.list() : Promise.resolve(null)),
    [open],
  )

  // Live waitlist segment: summary + recipient count after exclusions and
  // dedupe. Fetched only when the waitlist audience is selected.
  const waitlistQ = useQuery<WaitlistAudienceResponse | null>(
    () =>
      open && waitlistSelected
        ? campaignsService.waitlistAudience(waitlistFilters)
        : Promise.resolve(null),
    [open, waitlistSelected, waitlistSource, waitlistFrom, waitlistTo, waitlistSearch],
  )
  const allSynced = audienceQ.data?.items ?? []
  const syncedUsers: AdminUserRecord[] = allSynced.map((r) => audienceService.toAdminUserRecord(r))
  const filteredSynced = syncedUsers.filter((u) => {
    // Filters use the actual synchronized values: a record without a plan or
    // subscription never matches a specific plan/status filter.
    const planVal = u.subscription?.plan as RayernPlan | undefined
    const statusVal = u.subscription?.status as SubscriptionStatus | undefined
    const opted = consentOf(u)
    if (plan !== 'all' && planVal !== plan) return false
    if (subscriptionStatus !== 'all' && statusVal !== subscriptionStatus) return false
    if (consentFilter === 'opted_in' && !opted) return false
    if (consentFilter === 'opted_out' && opted) return false
    return true
  })
  const users = filteredSynced
  const pagination = null
  const totalSynced = allSynced.length
  const eligibleCount = allSynced.filter(
    (r) => r.consentOptedIn && r.status === 'active' && r.emailVerified,
  ).length
  const ineligibleCount = totalSynced - eligibleCount
  const lastSyncedAt = audienceQ.data?.lastSyncedAt ?? null

  // Rayern-side audience sync status (present on the System page). Kept local;
  useEffect(() => {
    // Auto-selection is a promotional convenience: seed manual mode with the
    // recipients that satisfy the full eligibility contract. Service notices
    // start empty because their recipients must be chosen explicitly.
    if (!promotional) return
    if (mode === 'manual' && users.length > 0 && selected.length === 0) {
      setSelected(users.filter(isEligible).map((u) => u.email))
    }
  }, [promotional, mode, users.length])

  const audience: CampaignAudience | null = useMemo(() => {
    if (!promotional) {
      return selected.length > 0 ? { type: 'manual_emails', emails: selected } : null
    }
    // The waitlist segment travels on the dashboard's own send path, never
    // through the Rayern campaign proxy.
    if (mode === 'waitlist') return null
    if (mode === 'all_eligible') return { type: 'all_eligible' }
    if (mode === 'filters') {
      const selector: { type: 'filters'; plan?: RayernPlan; subscriptionStatus?: SubscriptionStatus } = {
        type: 'filters',
      }
      if (plan !== 'all') selector.plan = plan
      if (subscriptionStatus !== 'all') selector.subscriptionStatus = subscriptionStatus
      return selector
    }
    return selected.length > 0 ? { type: 'manual_emails', emails: selected } : null
  }, [promotional, mode, plan, subscriptionStatus, selected])

  const waitlistCount = waitlistQ.data?.recipients?.afterDedupe ?? 0
  const audienceReady = waitlistSelected ? waitlistCount > 0 : audience !== null
  const canPreview = !waitlistSelected && audience !== null && !previewing
  const canSend =
    subject.trim().length > 0 && message.trim().length > 0 && audienceReady && !sending

  const toggleSelected = (email: string): void => {
    setSelected((prev) => (prev.includes(email) ? prev.filter((e) => e !== email) : [...prev, email]))
  }

  const handleCategoryChange = (next: CampaignCategory): void => {
    setCategory(next)
    setSelected([])
    setPreview(null)
    setPreviewError(null)
    setResult(null)
    setSendError(null)
    if (next === 'promotional') setConsent('opted_in')
    if (next === 'service_notice') setMode('manual')
    if (next === 'promotional') setMode('all_eligible')
  }

  const handlePreview = async (): Promise<void> => {
    if (!audience) return
    setPreviewing(true)
    setPreviewError(null)
    setPreview(null)
    try {
      const response = await campaignsService.preview(audience)
      setPreview(response)
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Audience preview failed')
    } finally {
      setPreviewing(false)
    }
  }

  const reset = (): void => {
    setSelected([])
    setSubject('')
    setMessage('')
    setPreview(null)
    setPreviewError(null)
    setSendError(null)
    setResult(null)
  }

  const handleSend = async (): Promise<void> => {
    if (!audience && !waitlistSelected) return
    setSending(true)
    setSendError(null)
    try {
      if (waitlistSelected) {
        const segmentAudience: CampaignSegmentAudience = {
          segments: ['waitlist'],
          waitlist: waitlistFilters,
        }
        const response = await campaignsService.sendSegment({
          subject: subject.trim(),
          message,
          bodyType: 'html',
          type: 'promotion',
          audience: segmentAudience,
          idempotencyKey,
        })
        setResult(response)
        showToast(
          'success',
          `Campaign accepted for ${response.campaign.totals.accepted} recipient(s); ${response.campaign.totals.skipped} skipped.`,
        )
        onSent?.()
      } else if (promotional) {
        if (!audience) return
        const response = await campaignsService.send({
          subject: subject.trim(),
          bodyHtml: message,
          audience,
          idempotencyKey,
        })
        setResult(response)
        showToast(
          'success',
          `Campaign accepted for ${response.campaign.totals.accepted} recipient(s); ${response.campaign.totals.skipped} skipped.`,
        )
        onSent?.()
      } else {
        await emailsService.send({
          from: DEFAULT_FROM,
          to: [],
          cc: [],
          bcc: selected,
          subject: subject.trim(),
          message,
          type: 'notice',
        })
        showToast('success', `Service notice queued for ${selected.length} recipient(s).`)
        reset()
        onSent?.()
        onClose()
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : 'Send failed'
      setSendError(text)
      showToast('error', text)
    } finally {
      setSending(false)
    }
  }

  if (!open) return null

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Campaign composer"
      description="Choose who receives this email, preview the audience, then send. Promotional sends are consent-gated server-side."
      width="xl"
    >
      <div className="space-y-4">
        <Field label="Email category" hint="Consent rules differ per category">
          <Select value={category} onChange={(e) => handleCategoryChange(e.target.value as CampaignCategory)} aria-label="Email category">
            <option value="promotional">{CATEGORY_LABELS.promotional}</option>
            <option value="service_notice">{CATEGORY_LABELS.service_notice}</option>
          </Select>
        </Field>

        <Card>
          <CardHeader
            title="Recipients"
            subtitle={
              promotional
                ? 'Promotional email reaches opted-in accounts only — the server revalidates consent at send time'
                : 'Non-promotional service notice — pick any account explicitly'
            }
          />
          <CardBody className="space-y-4">
            {promotional ? (
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">Audience selection</p>
                <div className="space-y-1.5">
                  {(
                    [
                      ['all_eligible', 'All eligible users (server resolves opt-ins)'],
                      ['filters', 'Filtered segment (plan / subscription status)'],
                      ['waitlist', 'Waitlist subscribers (from the snapshot)'],
                      ['manual', 'Choose individuals'],
                    ] as Array<[AudienceMode, string]>
                  ).map(([value, label]) => (
                    <label key={value} className="flex items-center gap-2 text-sm text-ink-700">
                      <input
                        type="radio"
                        name="audience-mode"
                        value={value}
                        checked={mode === value}
                        onChange={() => {
                          setMode(value)
                          setPreview(null)
                          setPreviewError(null)
                        }}
                        className="h-4 w-4 border-ink-300 text-emerald-600 focus:ring-emerald-500"
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-sm text-ink-600">
                Select the accounts that should receive this non-promotional notice
                {selected.length > 0 ? ` — ${selected.length} selected.` : '.'}
              </p>
            )}

            {!waitlistSelected ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="Plan">
                <Select
                  value={plan}
                  onChange={(e) => {
                    setPlan(e.target.value as RayernPlan | 'all')
                    setPage(1)
                    setPreview(null)
                  }}
                  aria-label="Filter by plan"
                >
                  <option value="all">All plans</option>
                  {RAYERN_PLANS.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Subscription status">
                <Select
                  value={subscriptionStatus}
                  onChange={(e) => {
                    setSubscriptionStatus(e.target.value as SubscriptionStatus | 'all')
                    setPage(1)
                    setPreview(null)
                  }}
                  aria-label="Filter by subscription status"
                >
                  <option value="all">Any status</option>
                  {SUBSCRIPTION_STATUSES.map((s) => (
                    <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>
                  ))}
                </Select>
              </Field>
              <Field
                label="Marketing consent"
                hint={promotional ? 'Locked to opted-in for promotional sends' : undefined}
              >
                <Select
                  value={consentFilter}
                  disabled={promotional}
                  onChange={(e) => {
                    setConsent(e.target.value as ConsentFilter | 'all')
                    setPage(1)
                    setPreview(null)
                  }}
                  aria-label="Filter by marketing consent"
                >
                  <option value="opted_in">Opted in</option>
                  <option value="opted_out">Not opted in / opted out</option>
                  <option value="all">Any consent state</option>
                </Select>
              </Field>
            </div>
            ) : null}

            {waitlistSelected ? (
              <WaitlistSegmentPanel
                query={waitlistQ}
                source={waitlistSource}
                onSource={setWaitlistSource}
                from={waitlistFrom}
                onFrom={setWaitlistFrom}
                to={waitlistTo}
                onTo={setWaitlistTo}
                search={waitlistSearch}
                onSearch={setWaitlistSearch}
              />
            ) : (
            <AudienceFreshness lastSyncedAt={lastSyncedAt} className="mb-3" />
            )}

            {waitlistSelected ? null : audienceQ.loading ? (
              <LoadingBlock rows={4} />
            ) : audienceQ.error ? (
              <ErrorState message={audienceQ.error} onRetry={() => audienceQ.refetch()} />
            ) : users.length === 0 ? (
              <EmptyState
                title={totalSynced === 0 ? 'Audience not synchronized yet' : 'No matching users'}
                description={
                  totalSynced === 0
                    ? 'No recipients have been received from Rayern. Campaigns stay empty until Rayern pushes the synchronized audience — no unverified or unsynchronized records are substituted.'
                    : 'No synchronized accounts match these filters. Widen the filters to see recipients.'
                }
              />
            ) : (
              <div className="overflow-x-auto rounded-md border border-ink-200">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-3 py-2"><span className="sr-only">Select</span></th>
                      <th scope="col" className="px-3 py-2.5">Email</th>
                      <th scope="col" className="px-3 py-2.5">Name</th>
                      <th scope="col" className="px-3 py-2.5">Plan</th>
                      <th scope="col" className="px-3 py-2.5">Subscription</th>
                      <th scope="col" className="px-3 py-2.5">Consent</th>
                      {promotional ? <th scope="col" className="px-3 py-2.5">Eligibility</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((user) => {
                      const opted = consentOf(user)
                      const selectable = !promotional || isEligible(user)
                      return (
                        <tr key={user.id} className="border-b border-ink-100 last:border-0 hover:bg-ink-50/70">
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              aria-label={`Select ${user.email}`}
                              disabled={!selectable || mode !== 'manual'}
                              checked={selected.includes(user.email)}
                              onChange={() => toggleSelected(user.email)}
                              className="h-4 w-4 rounded border-ink-300 text-emerald-600 focus:ring-emerald-500 disabled:opacity-40"
                            />
                          </td>
                          <td className="px-3 py-2 font-medium text-ink-800">{user.email}</td>
                          <td className="px-3 py-2 text-ink-600">
                            {[user.firstName, user.lastName].filter(Boolean).join(' ') || '—'}
                          </td>
                          <td className="px-3 py-2">
                            {user.subscription?.plan ? (
                              <Badge tone={user.subscription.plan === 'starter' ? 'neutral' : 'blue'}>
                                {user.subscription.plan}
                              </Badge>
                            ) : (
                              <span className="text-ink-400">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-ink-600">
                            {user.subscription?.status?.replace(/_/g, ' ') ?? '—'}
                          </td>
                          <td className="px-3 py-2">
                            {opted ? (
                              <Badge tone="green">opted in</Badge>
                            ) : user.marketingConsent ? (
                              <Badge tone="red">opted out</Badge>
                            ) : (
                              <Badge tone="neutral">no consent</Badge>
                            )}
                          </td>
                          {promotional ? (
                            <td className="px-3 py-2">
                              {isEligible(user) ? (
                                <Badge tone="green">eligible</Badge>
                              ) : (
                                <span className="text-xs text-amber-700">
                                  {exclusionReasons(user).join(' · ')}
                                </span>
                              )}
                            </td>
                          ) : null}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {!waitlistSelected ? (
            <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2 text-xs text-ink-600">
              <span className="font-semibold text-ink-800">Counts:</span>{' '}
              total synchronised {totalSynced} · eligible (opted in + active + verified) {eligibleCount} · not
              eligible {ineligibleCount} · selected {selected.length} · not selected{' '}
              {totalSynced - selected.length}
            </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-500">
              <span>
                {users.length} matching user(s) · {allSynced.length} total synchronised
                {selected.length > 0 ? ` · ${selected.length} selected` : ''}
              </span>
              <span className="flex items-center gap-2">
                <Button variant="ghost" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                  Previous
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={true}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </span>
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Audience preview"
            subtitle={promotional ? 'Resolved and consent-checked by the server before anything is sent' : 'Recipients you selected'}
            actions={
              promotional && !waitlistSelected ? (
                <Button variant="secondary" size="sm" onClick={() => void handlePreview()} disabled={!canPreview}>
                  {previewing ? 'Previewing…' : 'Preview audience'}
                </Button>
              ) : undefined
            }
          />
          <CardBody className="space-y-3">
            {waitlistSelected ? (
              <WaitlistPreview query={waitlistQ} />
            ) : !promotional ? (
              selected.length === 0 ? (
                <p className="text-sm text-ink-500">No recipients selected yet.</p>
              ) : (
                <ul className="flex flex-wrap gap-1.5">
                  {selected.map((email) => (
                    <li key={email}>
                      <Badge tone="neutral">{email}</Badge>
                    </li>
                  ))}
                </ul>
              )
            ) : previewError ? (
              <ErrorState message={previewError} onRetry={() => void handlePreview()} />
            ) : preview ? (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
                    <p className="text-[11px] uppercase tracking-wide text-ink-500">Eligible</p>
                    <p className="text-lg font-semibold text-ink-900">{preview.eligibleCount}</p>
                  </div>
                  <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
                    <p className="text-[11px] uppercase tracking-wide text-ink-500">Skipped</p>
                    <p className="text-lg font-semibold text-ink-900">{preview.skippedCount}</p>
                  </div>
                  <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
                    <p className="text-[11px] uppercase tracking-wide text-ink-500">Size cap</p>
                    <p className="text-lg font-semibold text-ink-900">{preview.sizeCap}</p>
                  </div>
                  <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
                    <p className="text-[11px] uppercase tracking-wide text-ink-500">Capped</p>
                    <p className="text-lg font-semibold text-ink-900">{preview.capped ? 'yes' : 'no'}</p>
                  </div>
                </div>

                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">Will receive</p>
                  {preview.preview.length === 0 ? (
                    <p className="mt-1 text-sm text-ink-500">Nobody is eligible for this audience.</p>
                  ) : (
                    <ul className="mt-1 flex flex-wrap gap-1.5">
                      {preview.preview.map((row) => (
                        <li key={row.email}>
                          <Badge tone="green">{row.email}</Badge>
                        </li>
                      ))}
                      {preview.previewTruncated ? (
                        <li className="text-xs text-ink-500">…more not shown</li>
                      ) : null}
                    </ul>
                  )}
                </div>

                {preview.skipped.length > 0 ? (
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">Skipped by the server</p>
                    <ul className="mt-1 space-y-1">
                      {preview.skipped.map((row) => (
                        <li key={row.email} className="flex flex-wrap items-center gap-2 text-sm text-ink-600">
                          <span>{row.email}</span>
                          <Badge tone="amber">{reasonLabel(row.reason)}</Badge>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-ink-500">
                {audience
                  ? 'Preview the audience to see exactly who is eligible before sending.'
                  : 'Select recipients (or choose an audience mode) to preview the audience.'}
              </p>
            )}
          </CardBody>
        </Card>

        <Field label="Subject" hint={promotional ? 'Sent by Rayern’s campaign backend' : 'Sent through the dashboard email pipeline'}>
          <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" />
        </Field>
        <Field label="Message" hint={promotional ? 'HTML' : 'Plain text or HTML'}>
          <Textarea value={message} onChange={(e) => setMessage(e.target.value)} placeholder="<p>Hello, …</p>" className="min-h-32" />
        </Field>

        {result ? (
          <div className="rounded-md border border-ink-200 bg-ink-50/60 p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-ink-900">
                Campaign {result.campaign.status.replace(/_/g, ' ')}
                {result.duplicate ? ' (duplicate — already sent)' : ''}
              </p>
              <span className="text-xs text-ink-500">
                accepted = accepted by the email provider, not a delivery confirmation
              </span>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <span className="text-ink-700">Resolved: <strong>{result.campaign.totals.resolved}</strong></span>
              <span className="text-ink-700">Accepted: <strong>{result.campaign.totals.accepted}</strong></span>
              <span className="text-ink-700">Failed: <strong>{result.campaign.totals.failed}</strong></span>
              <span className="text-ink-700">Skipped: <strong>{result.campaign.totals.skipped}</strong></span>
            </div>
            {result.campaign.failed.length > 0 ? (
              <ul className="mt-3 space-y-1">
                {result.campaign.failed.map((row) => (
                  <li key={row.email} className="flex flex-wrap items-center gap-2 text-sm text-ink-700">
                    <span>{row.email}</span>
                    <Badge tone="red">failed: {row.error}</Badge>
                  </li>
                ))}
              </ul>
            ) : null}
            {result.campaign.skipped.length > 0 ? (
              <ul className="mt-3 space-y-1">
                {result.campaign.skipped.map((row) => (
                  <li key={row.email} className="flex flex-wrap items-center gap-2 text-sm text-ink-700">
                    <span>{row.email}</span>
                    <Badge tone="amber">{reasonLabel(row.reason)}</Badge>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {sendError ? (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
            {sendError}
          </div>
        ) : null}

        <div className="flex items-center justify-end gap-2 border-t border-ink-200 pt-4">
          <Button variant="ghost" onClick={onClose} disabled={sending}>
            Close
          </Button>
          <Button variant="primary" onClick={() => void handleSend()} disabled={!canSend}>
            {sending ? 'Sending…' : promotional ? 'Send campaign' : 'Send notice'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

/** The subset of a useQuery result these waitlist views need. */
interface WaitlistQueryView {
  data: WaitlistAudienceResponse | null
  loading: boolean
  error: string | null
  refetch: () => void
}

function waitlistSnapshotDate(data: WaitlistAudienceResponse | null): string | null {
  const value = data?.snapshot?.generatedAt ?? data?.snapshot?.receivedAt ?? null
  return value ? formatDateTime(value) : null
}

/**
 * Waitlist segment summary and filters. A segment that has never arrived is
 * reported as "not measured" — its counts are never shown as zero.
 */
function WaitlistSegmentPanel({
  query,
  source,
  onSource,
  from,
  onFrom,
  to,
  onTo,
  search,
  onSearch,
}: {
  query: WaitlistQueryView
  source: WaitlistSource | 'all'
  onSource: (value: WaitlistSource | 'all') => void
  from: string
  onFrom: (value: string) => void
  to: string
  onTo: (value: string) => void
  search: string
  onSearch: (value: string) => void
}) {
  const data = query.data

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Source">
          <Select
            value={source}
            onChange={(e) => onSource(e.target.value as WaitlistSource | 'all')}
            aria-label="Filter by waitlist source"
          >
            <option value="all">All sources</option>
            {WAITLIST_SOURCES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </Select>
        </Field>
        <Field label="Joined from">
          <Input type="date" value={from} onChange={(e) => onFrom(e.target.value)} aria-label="Filter by joined date from" />
        </Field>
        <Field label="Joined to">
          <Input type="date" value={to} onChange={(e) => onTo(e.target.value)} aria-label="Filter by joined date to" />
        </Field>
        <Field label="Search email or name">
          <Input
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="ada@example.com or Ada"
            aria-label="Search waitlist by email or name"
          />
        </Field>
      </div>

      {query.loading ? (
        <LoadingBlock rows={2} />
      ) : query.error ? (
        <ErrorState message={query.error} onRetry={query.refetch} />
      ) : !data || !data.measured ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {data?.message ??
            'The latest snapshot did not include the waitlist segment, so waitlist counts are not measured.'}
          {' '}They are not shown as zero.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-ink-500">Waitlist total</p>
              <p className="text-lg font-semibold text-ink-900">{data.summary?.total ?? 0}</p>
            </div>
            <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-ink-500">Subscribed</p>
              <p className="text-lg font-semibold text-ink-900">{data.summary?.subscribed ?? 0}</p>
            </div>
            <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-ink-500">Unsubscribed</p>
              <p className="text-lg font-semibold text-ink-900">{data.summary?.unsubscribed ?? 0}</p>
            </div>
            <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-ink-500">Snapshot</p>
              <p className="text-sm font-semibold text-ink-900">{waitlistSnapshotDate(data) ?? 'Not reported'}</p>
            </div>
          </div>

          <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2 text-xs text-ink-600">
            <span className="font-semibold text-ink-800">Will receive this email:</span>{' '}
            {data.recipients?.afterDedupe ?? 0}
            {data.recipients
              ? ` · excluded: ${data.recipients.excluded.unsubscribed} unsubscribed, ${data.recipients.excluded.suppressed} suppressed`
              : ''}
            {` · ${data.items.length} matching row(s)`}
            {(data.dropped ?? 0) > 0 ? ` · ${data.dropped} row(s) dropped at intake` : ''}
          </div>

          {data.snapshot?.snapshotId ? (
            <p className="text-[11px] text-ink-400">Counts come from snapshot {data.snapshot.snapshotId}.</p>
          ) : null}
        </>
      )}
    </div>
  )
}

/** Preview card content for the waitlist segment (counts only, never a list). */
function WaitlistPreview({ query }: { query: WaitlistQueryView }) {
  const data = query.data
  if (query.loading) return <LoadingBlock rows={2} />
  if (query.error) return <ErrorState message={query.error} onRetry={query.refetch} />
  if (!data || !data.measured) {
    return (
      <p className="text-sm text-ink-500">
        {data?.message ??
          'The waitlist segment has not arrived in a snapshot yet, so no recipient count can be shown.'}
      </p>
    )
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-ink-700">
        <span className="text-lg font-semibold text-ink-900">{data.recipients?.afterDedupe ?? 0}</span>{' '}
        recipient(s) will receive this email, after dedupe, unsubscribes and suppression.
      </p>
      <p className="text-xs text-ink-500">
        Snapshot {waitlistSnapshotDate(data) ?? 'date not reported'} ·{' '}
        {data.summary?.subscribed ?? 0} subscribed of {data.summary?.total ?? 0}. Recipient addresses are resolved by the
        server and are never listed here.
      </p>
    </div>
  )
}
