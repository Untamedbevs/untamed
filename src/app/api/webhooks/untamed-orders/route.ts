import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { creditOnlineOrder, parseAccelPaySale } from '@/lib/loyalty/orders'
import { captureWebhookEvent } from '@/lib/shop/webhook-capture'
import { isAccelPayWebhookAuthorized } from '@/lib/shop/webhook-auth'
import { sendOrderPurchaseToMeta } from '@/lib/tracking/order-meta-purchase'
import { reportError } from '@/lib/ops/alerts'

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
 */
export async function POST(request: NextRequest) {
  if (!isAccelPayWebhookAuthorized(request, 'webhooks/untamed-orders')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const admin = createAdminClient()
  await captureWebhookEvent(admin, 'untamed-orders', body)

  const sale = parseAccelPaySale(body)
  if (!sale) {
    // Unparseable (e.g. an AccelPay test ping). Ack with 200 so it isn't retried
    // forever, but log the raw body so we can adapt the parser if shapes change.
    console.warn('[webhooks/untamed-orders] could not parse a sale from the payload; it is stored in webhook_events')
    return NextResponse.json({ ok: true, ignored: true })
  }

  try {
    const result = await creditOnlineOrder(admin, sale)
    // Sends only if the browser `bc-sale` context has already landed; otherwise
    // the attribute-order endpoint (or the reconcile cron sweep) sends it.
    await sendOrderPurchaseToMeta(admin, sale.saleId, { requireBrowserContext: true })
    return NextResponse.json({ ok: true, result: result.status })
  } catch (err) {
    // The delivery is stored in webhook_events; a 500 asks AccelPay to retry,
    // and the hourly reconcile picks the sale up if it doesn't.
    await reportError('webhooks/untamed-orders', err, { saleId: sale.saleId })
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, endpoint: 'untamed-orders' })
}
