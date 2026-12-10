/**
 * Public unsubscribe routes — no dashboard login.
 *
 *   GET  /unsubscribe/:token  → { state: 'valid', email } | 410 { state: 'invalid' }
 *   POST /unsubscribe/:token  → { state: 'unsubscribed', email } | 410 { state: 'invalid' }
 *
 * The token IS the credential: it signs the address, the purpose and an
 * expiry. There is no session and no cookie, and no way to target another
 * address by changing the URL. A token is consumed once.
 */
import { Router } from 'express'
import { confirmUnsubscribe, unsubscribeTokenState } from '../unsubscribe'

const router = Router()

function noStore(res: { setHeader?: (name: string, value: string) => void }): void {
  res.setHeader?.('Cache-Control', 'no-store')
}

router.get('/:token', async (req, res, next) => {
  try {
    noStore(res)
    const state = await unsubscribeTokenState(req.params.token)
    if (state.state !== 'valid') {
      res.status(410).json({ state: 'invalid' })
      return
    }
    res.json(state)
  } catch (err) {
    next(err)
  }
})

router.post('/:token', async (req, res, next) => {
  try {
    noStore(res)
    const result = await confirmUnsubscribe(req.params.token)
    if (result.status !== 'unsubscribed') {
      res.status(410).json({ state: 'invalid' })
      return
    }
    res.json({ state: 'unsubscribed', email: result.email })
  } catch (err) {
    next(err)
  }
})

export default router
