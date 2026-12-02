import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { creditOnlineOrder, parseAccelPaySale } from '@/lib/loyalty/orders'
import { captureWebhookEvent } from '@/lib/shop/webhook-capture'
import { accelPayWebhookTrust } from '@/lib/shop/webhook-auth'
import { confirmWithAccelPay, unverifiedDeliveryAllowed } from '@/lib/shop/unverified-delivery'
import { sendOrderPurchaseToMeta } from '@/lib/tracking/order-meta-purchase'
import { reportError } from '@/lib/ops/alerts'
import { clientIp } from '@/lib/security/rate-limit'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/**
 * AccelPay `new_order` webhook receiver.
 *
 * Register this URL in AccelPay (event: new_order) with the shared secret as a
 * `?token=` query param, e.g.
 *   https://untamedbeverages.com/api/webhooks/untamed-orders?token=SECRET
 *
 * On each order we record the sale (idempotent) and either credit the matching
 * loyalty member immediately or hold a pending credit until they sign up.
 *
 * If ACCELPAY_WEBHOOK_SECRET is not set in production the delivery cannot be
 * authenticated. It is still accepted, but nothing in it is believed: the sale
 * it names is looked up at AccelPay and only AccelPay's own record is
 * credited (lib/shop/unverified-delivery.ts). A forged post cannot mint points.
 */
const SCOPE = 'webhooks/untamed-orders'

export async function POST(request: NextRequest) {
  const trust = accelPayWebhookTrust(request)
  if (trust === 'denied') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const unverified = trust === 'unverified'
  if (unverified && !(await unverifiedDeliveryAllowed(request))) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const admin = createAdminClient()
  // An unauthenticated delivery is kept apart, so nothing that reads stored
  // deliveries later (migration 00043's backfill, a replay) takes it as AccelPay's.
  const stored = await captureWebhookEvent(admin, unverified ? 'untamed-orders:unverified' : 'untamed-orders', body)
  // Unauthenticated, nothing but the stored copy is kept (it may not be
  // credited now): without it, ask AccelPay to send it again.
  if (unverified && !stored) return NextResponse.json({ error: 'Try again later' }, { status: 503 })

  let sale = parseAccelPaySale(body)
  if (!sale) {
    // Unparseable (e.g. an AccelPay test ping). Ack with 200 so it isn't retried
    // forever, but log the raw body so we can adapt the parser if shapes change.
    console.warn('[webhooks/untamed-orders] could not parse a sale from the payload; it is stored in webhook_events')
    return NextResponse.json({ ok: true, ignored: true })
  }

  if (unverified) {
    // From here on `sale` is AccelPay's record of the sale, not the post's.
    const confirmed = await confirmWithAccelPay(SCOPE, sale, clientIp(request.headers))
    if (!confirmed.confirmed) return confirmed.response
    sale = confirmed.sale
  }

  try {
    const result = await creditOnlineOrder(admin, sale)
    // Sends only if the browser `bc-sale` context has already landed; otherwise
    // the attribute-order endpoint (or the reconcile cron sweep) sends it.
    await sendOrderPurchaseToMeta(admin, sale.saleId, { requireBrowserContext: true })
    // An unauthenticated caller learns only that the delivery was received.
    return NextResponse.json(unverified ? { ok: true } : { ok: true, result: result.status })
  } catch (err) {
    // The delivery is stored in webhook_events; a 500 asks AccelPay to retry,
    // and the hourly reconcile picks the sale up if it doesn't.
    await reportError(SCOPE, err, { saleId: sale.saleId })
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, endpoint: 'untamed-orders' })
}
