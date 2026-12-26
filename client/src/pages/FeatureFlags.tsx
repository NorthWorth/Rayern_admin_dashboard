import { useState } from 'react'
import { PageHeader } from '../components/PageHeader'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { EmptyState, ErrorState, LoadingBlock } from '../components/ui/states'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { featureFlagsService, type FeatureFlagRecord } from '../services/featureFlags'
import { errorMessage } from '../lib/api'

export function FeatureFlagsPage() {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const listQ = useQuery(() => featureFlagsService.list(), [])
  usePageRefresh([listQ])
  const flags = listQ.data ?? []

  async function toggle(flag: FeatureFlagRecord) {
    setBusyKey(flag.key)
    setError(null)
    try {
      await featureFlagsService.set(flag.key, { enabled: !flag.enabled, confirm: true, description: flag.description })
      await listQ.refetch()
    } catch (e) {
      setError(errorMessage(e, 'The feature flag could not be updated.'))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6">
      <PageHeader title="Feature flags" description="Toggle runtime feature flags (audited, requires confirm)." />

      <Card>
        <CardHeader title="Flags" />
        {listQ.loading ? (
          <CardBody><LoadingBlock rows={6} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} errorInfo={listQ.errorInfo} onRetry={listQ.refetch} />
        ) : flags.length === 0 ? (
          <EmptyState title="No flags" description="No feature flags." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  <th className="px-4 py-2.5">Key</th>
                  <th className="px-3 py-2.5">Description</th>
                  <th className="px-3 py-2.5">Enabled</th>
                  <th className="px-3 py-2.5">Default</th>
                  <th className="px-3 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody>
                {flags.map((f: FeatureFlagRecord) => (
                  <tr key={f.key} className="border-b border-ink-100 last:border-0">
                    <td className="px-4 py-2.5 font-mono text-xs">{f.key}</td>
                    <td className="px-3 py-2.5">{f.description}</td>
                    <td className="px-3 py-2.5"><Badge tone={f.enabled ? 'green' : 'neutral'}>{String(f.enabled)}</Badge></td>
                    <td className="px-3 py-2.5">{f.isDefault ? 'yes' : 'no'}</td>
                    <td className="px-3 py-2.5">
                      <Button variant="secondary" onClick={() => void toggle(f)} disabled={busyKey === f.key}>
                        {busyKey === f.key ? 'Saving…' : (f.enabled ? 'Disable' : 'Enable')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {error ? <p className="px-4 py-2 text-xs text-red-600">{error}</p> : null}
          </div>
        )}
      </Card>
    </div>
  )
}