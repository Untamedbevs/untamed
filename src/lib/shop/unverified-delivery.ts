/**
 * What the AccelPay webhook receivers do with a delivery they could not
 * authenticate (ACCELPAY_WEBHOOK_SECRET unset in production).
 *
 * Nothing in such a delivery is believed. A sale it names is looked up at
 * AccelPay (lib/shop/verify-sale.ts) and only AccelPay's own record is
 * credited. When that is not possible the delivery stays in webhook_events
 * for staff, no points are credited, and an alert says so once a day.
 */

import { NextResponse } from 'next/server'
import { parseAccelPaySale, type ParsedSale } from '@/lib/loyalty/orders'
import { dayKey, raiseOpsAlert } from '@/lib/ops/alerts'
import { RATE_LIMITS, clientIp, takeRateLimit } from '@/lib/security/rate-limit'
import { lookUpSale, type SaleLookup } from '@/lib/shop/verify-sale'
import { accelPayConfigured } from '@/lib/shop/accelpay-api'

/** An unauthenticated caller is told the delivery was received, and nothing else. */
const RECEIVED = () => NextResponse.json({ ok: true })

/** Deliveries one address may send unauthenticated before it is told to slow down. */
export async function unverifiedDeliveryAllowed(request: Request): Promise<boolean> {
  return takeRateLimit(RATE_LIMITS.unverifiedWebhookPerIp, clientIp(request.headers) || 'unknown')
}

export type Confirmed =
  /** AccelPay confirms the sale; `sale` is parsed from AccelPay's record, not from the post. */
  | { confirmed: true; sale: ParsedSale }
  | { confirmed: false; response: NextResponse }

/** A real delivery is worth sending again; a forged one gains nothing. */
const SEND_AGAIN = () => NextResponse.json({ error: 'Try again later' }, { status: 503 })

/**
 * Confirm the sale an unauthenticated delivery names. `claimed` is what the
 * post says; only its sale id (and its time, to narrow the search) are used.
 * `ip` is the sender's address: each address gets its own share of the
 * site's lookups, so one source cannot use them all up.
 */
export async function confirmWithAccelPay(scope: string, claimed: ParsedSale, ip: string | null): Promise<Confirmed> {
  const claimedAt = Number((claimed.raw as { createdAt?: unknown } | null | undefined)?.createdAt)
  const lookup: SaleLookup =
    accelPayConfigured() && !(await takeRateLimit(RATE_LIMITS.verifySalePerIp, ip || 'unknown'))
      ? { state: 'limited' }
      : await lookUpSale(claimed.saleId, Number.isFinite(claimedAt) ? claimedAt : null)

  if (lookup.state === 'found') {
    const sale = parseAccelPaySale(lookup.sale)
    if (sale && sale.saleId === claimed.saleId) return { confirmed: true, sale }
  }

  if (lookup.state === 'no_token') {
    await raiseOpsAlert({
      kind: 'config',
      severity: 'critical',
      scope,
      message:
        'Order deliveries from AccelPay cannot be authenticated (ACCELPAY_WEBHOOK_SECRET is not set) and cannot be confirmed either (ACCELPAY_API_TOKEN is not set). They are being stored for review in webhook_events and no points are credited. Set either one in Vercel.',
      dedupeKey: dayKey('webhook-unverified:no-token'),
    })
    return { confirmed: false, response: RECEIVED() }
  }

  if (lookup.state === 'error') {
    await raiseOpsAlert({
      kind: 'order',
      severity: 'warning',
      scope,
      message: 'An unauthenticated order delivery could not be confirmed because AccelPay could not be reached. Nothing was credited; AccelPay was asked to send it again, and the hourly reconcile also picks up real orders.',
      details: { saleId: claimed.saleId, error: lookup.message.slice(0, 300) },
      dedupeKey: dayKey('webhook-unverified:lookup-error'),
    })
    return { confirmed: false, response: SEND_AGAIN() }
  }

  if (lookup.state === 'limited') {
    await raiseOpsAlert({
      kind: 'order',
      severity: 'warning',
      scope,
      message:
        'Unauthenticated order deliveries are arriving faster than they can be confirmed with AccelPay. They are stored and not credited yet; AccelPay is asked to send each one again, and the hourly reconcile picks up completed orders.',
      details: { saleId: claimed.saleId, state: lookup.state },
      dedupeKey: dayKey('webhook-unverified:limited'),
    })
    return { confirmed: false, response: SEND_AGAIN() }
  }

  // not_found, or a record that did not parse: stored, not credited.
  await raiseOpsAlert({
    kind: 'order',
    severity: 'warning',
    scope,
    message: 'An unauthenticated order delivery named a sale AccelPay does not list. It was stored and nothing was credited.',
    details: { saleId: claimed.saleId, state: lookup.state },
    dedupeKey: dayKey(`webhook-unverified:${lookup.state}`),
  })
  return { confirmed: false, response: RECEIVED() }
}

/** A shipment update that could not be authenticated: kept, not applied. */
export async function holdUnverifiedShipment(scope: string): Promise<NextResponse> {
  await raiseOpsAlert({
    kind: 'config',
    severity: 'warning',
    scope,
    message:
      'Shipment updates from AccelPay cannot be authenticated (ACCELPAY_WEBHOOK_SECRET is not set), so they are being stored and not applied: order statuses come from the hourly reconcile only. Set the secret and register both webhooks with ?token= to apply them.',
    dedupeKey: dayKey('webhook-unverified:shipment'),
  })
  return RECEIVED()
}
