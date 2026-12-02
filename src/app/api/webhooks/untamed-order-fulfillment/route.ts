import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { creditOnlineOrder, parseAccelPaySale } from '@/lib/loyalty/orders'
import { isShipmentEvent, parseShipmentEvent, recordShipment } from '@/lib/loyalty/order-status'
import { captureWebhookEvent } from '@/lib/shop/webhook-capture'
import { accelPayWebhookTrust } from '@/lib/shop/webhook-auth'
import { confirmWithAccelPay, holdUnverifiedShipment, unverifiedDeliveryAllowed } from '@/lib/shop/unverified-delivery'
import { raiseOpsAlert, reportError } from '@/lib/ops/alerts'
import { clientIp } from '@/lib/security/rate-limit'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const SCOPE = 'webhooks/untamed-order-fulfillment'

/**
 * AccelPay order fulfillment webhook receiver ("Fulfill Order" event).
 *
 * Register this URL in AccelPay for the fulfillment event with the shared
 * secret as a `?token=` query param, e.g.
 *   https://untamedbeverages.com/api/webhooks/untamed-order-fulfillment?token=SECRET
 *
 * The event is a SHIPMENT. Its `saleId` is AccelPay's retailer sale id, not
 * the brand sale id orders are keyed on, so the shipment is matched to its
 * order through loyalty_orders.retailer_sale_ids and saved in
 * loyalty_order_shipments; the order's fulfillment status is the summary of
 * its shipments (lib/loyalty/order-status.ts). A shipment whose order is not
 * recorded yet is kept and attached when the order arrives.
 *
 * Every delivery is stored in webhook_events before anything else, and a
 * failure answers 500 so AccelPay retries. Idempotent: re-processing an event
 * is safe.
 *
 * If ACCELPAY_WEBHOOK_SECRET is not set in production the delivery cannot be
 * authenticated. A shipment update is then stored and not applied (it could
 * mark an order cancelled or delivered on anyone's say-so); a sale is
 * confirmed with AccelPay before anything is credited.
 */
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
  const stored = await captureWebhookEvent(
    admin,
    unverified ? 'untamed-order-fulfillment:unverified' : 'untamed-order-fulfillment',
    body
  )
  // Unauthenticated, nothing but the stored copy is kept (a shipment is not
  // applied, a sale may not be credited now): without it, ask for it again.
  if (unverified && !stored) return NextResponse.json({ error: 'Try again later' }, { status: 503 })

  if (isShipmentEvent(body)) {
    if (unverified) return holdUnverifiedShipment(SCOPE)
    const shipment = parseShipmentEvent(body)
    if (!shipment) {
      // A shipment without its ids can't be matched. Never read it as a sale.
      console.warn(`[${SCOPE}] shipment event without a usable id or saleId; stored in webhook_events only`)
      return NextResponse.json({ ok: true, ignored: true })
    }
    try {
      const result = await recordShipment(admin, shipment)
      return NextResponse.json({
        ok: true,
        result: result.result,
        saleId: shipment.retailerSaleId,
        status: shipment.status,
      })
    } catch (err) {
      // PGRST202 / 42883: the database has no loyalty_record_shipment yet
      // (migration 00043 not applied). The event is stored for staff (the
      // migration does not import stored events), so acknowledge it.
      const code = (err as { code?: string }).code
      if (code === 'PGRST202' || code === '42883') {
        await raiseOpsAlert({
          kind: 'config',
          severity: 'critical',
          scope: SCOPE,
          message: 'Shipment events cannot be processed: migration 00043 has not been applied. Events are being stored in webhook_events for staff, and are not applied.',
          dedupeKey: 'fulfillment:migration-00043-missing',
        })
        // Only safe to acknowledge when the stored copy exists; otherwise ask for a retry.
        return stored
          ? NextResponse.json({ ok: true, result: 'stored-only' })
          : NextResponse.json({ error: 'Processing failed' }, { status: 500 })
      }
      await reportError(SCOPE, err, { shipmentId: shipment.shipmentId, retailerSaleId: shipment.retailerSaleId })
      return NextResponse.json({ error: 'Processing failed' }, { status: 500 })
    }
  }

  let sale = parseAccelPaySale(body)
  if (!sale) {
    // Unparseable (e.g. an AccelPay test ping). Ack with 200 so it isn't retried
    // forever; the raw body is in webhook_events if the parser needs adapting.
    console.warn(`[${SCOPE}] could not parse a shipment or sale from the payload`)
    return NextResponse.json({ ok: true, ignored: true })
  }

  if (unverified) {
    // From here on `sale` is AccelPay's record of the sale, not the post's.
    const confirmed = await confirmWithAccelPay(SCOPE, sale, clientIp(request.headers))
    if (!confirmed.confirmed) return confirmed.response
    sale = confirmed.sale
  }

  try {
    // A sale-shaped payload: record and credit it if it is new, otherwise
    // refresh its status (creditOnlineOrder is idempotent and does both).
    const result = await creditOnlineOrder(admin, sale)
    return NextResponse.json(unverified ? { ok: true } : { ok: true, result: result.status })
  } catch (err) {
    await reportError(SCOPE, err, { saleId: sale.saleId })
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, endpoint: 'untamed-order-fulfillment' })
}
