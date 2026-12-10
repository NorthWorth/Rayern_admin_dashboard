import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { HttpError } from '../lib/api'
import { unsubscribeService } from '../services/unsubscribe'
import { Button } from '../components/ui/Button'

type PageState =
  | { kind: 'loading' }
  | { kind: 'invalid' }
  | { kind: 'valid'; email: string; alreadySuppressed: boolean }
  | { kind: 'done'; email: string }
  | { kind: 'error'; message: string }

/**
 * Public unsubscribe page. Reached from an email link, never from the
 * dashboard shell: no login, no cookie, no navigation.
 *
 * One line states what will happen, one click confirms, and a used, expired
 * or tampered token shows the plain invalid state. The address comes from the
 * signed token only, so a guessed URL cannot unsubscribe someone else.
 */
export function UnsubscribePage() {
  const { token = '' } = useParams()
  const [state, setState] = useState<PageState>({ kind: 'loading' })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    unsubscribeService
      .check(token, controller.signal)
      .then((result) => {
        if (cancelled) return
        setState({ kind: 'valid', email: result.email, alreadySuppressed: result.alreadySuppressed })
      })
      .catch((err: unknown) => {
        if (cancelled) return
        if (err instanceof HttpError && (err.status === 410 || err.status === 400)) {
          setState({ kind: 'invalid' })
          return
        }
        setState({ kind: 'error', message: 'We could not check this link. Please try again.' })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [token])

  async function confirm(): Promise<void> {
    setBusy(true)
    try {
      const result = await unsubscribeService.confirm(token)
      setState({ kind: 'done', email: result.email })
    } catch (err: unknown) {
      if (err instanceof HttpError && (err.status === 410 || err.status === 400)) {
        setState({ kind: 'invalid' })
      } else {
        setState({ kind: 'error', message: 'We could not complete this request. Please try again.' })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-ivory-100 px-4 py-10">
      <main className="w-full max-w-md rounded-lg border border-ink-200 bg-white px-6 py-8 shadow-sm">
        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-champagne-700">Rayern</p>

        {state.kind === 'loading' ? (
          <p className="mt-4 text-sm text-ink-500">Checking this link…</p>
        ) : null}

        {state.kind === 'invalid' ? (
          <>
            <h1 className="mt-3 text-lg font-semibold text-ink-900">This link is invalid</h1>
            <p className="mt-2 text-sm text-ink-600">
              It may have expired or already been used. No change was made.
            </p>
          </>
        ) : null}

        {state.kind === 'error' ? (
          <>
            <h1 className="mt-3 text-lg font-semibold text-ink-900">Something went wrong</h1>
            <p className="mt-2 text-sm text-ink-600">{state.message}</p>
          </>
        ) : null}

        {state.kind === 'valid' ? (
          <>
            <h1 className="mt-3 text-lg font-semibold text-ink-900">Stop email from Rayern</h1>
            <p className="mt-2 text-sm text-ink-600">
              {state.email} will get no more email from Rayern.
            </p>
            {state.alreadySuppressed ? (
              <p className="mt-2 text-sm text-ink-600">This address is already unsubscribed.</p>
            ) : (
              <Button variant="primary" className="mt-5" onClick={confirm} disabled={busy}>
                {busy ? 'Unsubscribing…' : 'Unsubscribe'}
              </Button>
            )}
          </>
        ) : null}

        {state.kind === 'done' ? (
          <>
            <h1 className="mt-3 text-lg font-semibold text-ink-900">You are unsubscribed</h1>
            <p className="mt-2 text-sm text-ink-600">
              {state.email} will get no more email from Rayern.
            </p>
          </>
        ) : null}
      </main>
    </div>
  )
}
