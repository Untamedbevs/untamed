/**
 * Confirming a sale with AccelPay before believing a webhook that could not
 * be authenticated (ACCELPAY_WEBHOOK_SECRET unset in production).
 *
 * The post is used for one thing only: the sale id it names. The sale itself
 * (who bought, what, for how much, its status) is read from AccelPay's API
 * with ACCELPAY_API_TOKEN, and that record is what gets credited. A forged
 * post naming a real sale credits that sale to its real buyer, once, exactly
 * as the hourly reconcile would; one naming a sale that does not exist
 * credits nothing.
 */

import type { AccelPayJson } from '@/lib/shop/accelpay-json'
import { accelPayConfigured, fetchSalesInWindow } from '@/lib/shop/accelpay-api'
import { takeRateLimit } from '@/lib/security/rate-limit'

export type SaleLookup =
  /** AccelPay has this sale; `sale` is its own record of it. */
  | { state: 'found'; sale: AccelPayJson }
  /** AccelPay was asked and does not list it in the window searched. */
  | { state: 'not_found' }
  /** There is no API token, so nothing can be confirmed. */
  | { state: 'no_token' }
  /** Too many lookups just now; the hourly reconcile will pick real sales up. */
  | { state: 'limited' }
  /** AccelPay could not be reached or answered with an error. */
  | { state: 'error'; message: string }

const HOUR = 3600
/** How far either side of the time the post claims to search first. */
const NEAR_WINDOW_SECONDS = 2 * HOUR
/** How far back to search when the post gives no usable time. */
const RECENT_WINDOW_SECONDS = 48 * HOUR
/** A claimed time is only used to narrow the search if it is this recent. */
const MAX_HINT_AGE_SECONDS = 30 * 24 * HOUR
/**
 * Each lookup is a request to AccelPay made on the word of an unauthenticated
 * caller, so they are capped site-wide. Real traffic is a handful an hour.
 */
const LOOKUPS = { bucket: 'webhook:verify-sale', limit: 60, windowSeconds: 10 * 60 }
/** Requests to AccelPay one window of one lookup may make, however full its pages. */
const MAX_REQUESTS_PER_WINDOW = 3
/** How long a whole lookup may take; past it the delivery is answered 503 and sent again. */
const LOOKUP_BUDGET_MS = 20_000

function sameId(a: unknown, b: unknown): boolean {
  return a !== null && a !== undefined && String(a) === String(b)
}

/**
 * Look the sale up at AccelPay by its id. `claimedAtSeconds` is the creation
 * time the unauthenticated post gave: it only chooses where to look first.
 */
export async function lookUpSale(
  saleId: number | string,
  claimedAtSeconds?: number | null,
  fetchWindow: typeof fetchSalesInWindow = fetchSalesInWindow,
  now: number = Date.now()
): Promise<SaleLookup> {
  if (!accelPayConfigured()) return { state: 'no_token' }
  if (!(await takeRateLimit(LOOKUPS, 'all'))) return { state: 'limited' }

  const nowSeconds = Math.floor(now / 1000)
  const windows: Array<[number, number]> = []
  const hint = Number(claimedAtSeconds)
  if (Number.isFinite(hint) && hint > nowSeconds - MAX_HINT_AGE_SECONDS && hint <= nowSeconds + HOUR) {
    windows.push([Math.floor(hint) - NEAR_WINDOW_SECONDS, Math.min(nowSeconds, Math.floor(hint) + NEAR_WINDOW_SECONDS)])
  }
  windows.push([nowSeconds - RECENT_WINDOW_SECONDS, nowSeconds])

  const deadline = Date.now() + LOOKUP_BUDGET_MS
  try {
    for (const [startTime, endTime] of windows) {
      const { sales, truncated } = await fetchWindow({ startTime, endTime, maxRequests: MAX_REQUESTS_PER_WINDOW, deadline, strict: true })
      const match = sales.find((sale) => sameId(sale?.id, saleId))
      if (match) return { state: 'found', sale: match }
      // Not every sale in this window was read: that is not a confirmed miss.
      if (truncated) return { state: 'error', message: 'AccelPay could not be read in full for this window' }
    }
    return { state: 'not_found' }
  } catch (err) {
    return { state: 'error', message: err instanceof Error ? err.message : String(err) }
  }
}
