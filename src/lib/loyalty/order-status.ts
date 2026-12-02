/**
 * What happens to an order after it is placed: status changes, shipments,
 * cancellations and refunds.
 *
 * AccelPay sends two kinds of event. The order webhook carries the sale (the
 * brand sale: one per checkout). The fulfillment webhook carries a SHIPMENT,
 * whose `saleId` is the retailer sale that fulfils part of the order, not the
 * brand sale. Orders are matched to shipments through
 * loyalty_orders.retailer_sale_ids (migration 00043).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { AccelPayJson } from '@/lib/shop/accelpay-json'
import { settings } from '@/lib/settings'
import { raiseOpsAlert } from '@/lib/ops/alerts'

// ---------------------------------------------------------------------------
// Sale status
// ---------------------------------------------------------------------------

/**
 * Whether a sale or shipment status means the order will not be (or was not)
 * kept. AccelPay's exact wording for these is not documented, so this matches
 * the family of words rather than one spelling.
 */
export function isCancelledStatus(status: string | null | undefined): boolean {
  return !!status && /cancel|refund|void|chargeback/i.test(status)
}

const SALE_STATUS_ORDER: Record<string, number> = {
  processing: 1,
  processed: 1,
  fulfilling: 2,
  fulfilled: 3,
  complete: 4,
  completed: 4,
}

/**
 * Whether `incoming` should replace the saved sale status. A late or repeated
 * delivery never moves an order backwards (complete -> processing) or revives
 * a cancelled one; a cancellation always applies; a status this code has not
 * seen before is taken as the newest.
 */
export function shouldReplaceSaleStatus(
  current: string | null | undefined,
  incoming: string | null | undefined
): boolean {
  const next = incoming?.trim().toLowerCase()
  const now = current?.trim().toLowerCase()
  if (!next || next === now) return false
  if (isCancelledStatus(next)) return true
  if (isCancelledStatus(now)) return false
  const a = now ? SALE_STATUS_ORDER[now] : undefined
  const b = SALE_STATUS_ORDER[next]
  if (a === undefined || b === undefined) return true
  return b > a
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/**
 * An order was cancelled or refunded. Marks it, then either reverses its
 * points (ORDERS_REVERSE_POINTS_ON_REFUND on) or tells staff, who can reverse
 * them by hand in Admin -> Orders. Safe to call repeatedly: an order is
 * marked, reversed and alerted about at most once.
 */
export async function handleOrderCancelled(admin: SupabaseClient, orderId: string, why: string): Promise<void> {
  const { data: order, error } = await admin
    .from('loyalty_orders')
    .select('id, accelpay_sale_id, cancelled_at, points_awarded, points_claimed, points_reversed_at')
    .eq('id', orderId)
    .maybeSingle()
  if (error) throw new Error(`cancelled order lookup failed: ${error.message}`)
  if (!order) return

  if (!order.cancelled_at) {
    const { error: markError } = await admin
      .from('loyalty_orders')
      .update({ cancelled_at: new Date().toISOString() })
      .eq('id', orderId)
      .is('cancelled_at', null)
    if (markError) throw new Error(`cancelled order update failed: ${markError.message}`)
  }
  if (order.points_reversed_at) return

  const saleId = order.accelpay_sale_id as number
  const points = (order.points_awarded as number) ?? 0

  if (!settings.reversePointsOnRefund()) {
    await raiseOpsAlert({
      kind: 'order',
      severity: 'warning',
      scope: 'orders',
      message: `Order #${saleId} was cancelled or refunded (${why}). Its ${points.toLocaleString('en-US')} points were not reversed, because automatic reversal is off. Review it in Admin > Orders.`,
      details: { orderId, saleId, points, pointsClaimed: order.points_claimed },
      dedupeKey: `order_cancelled:${orderId}`,
    })
    return
  }

  const { data, error: reverseError } = await admin.rpc('loyalty_reverse_order', {
    p_order_id: orderId,
    p_reason: `Automatic: ${why}`,
    p_staff_id: null,
  })
  if (reverseError) throw new Error(`loyalty_reverse_order failed: ${reverseError.message}`)
  const row = (Array.isArray(data) ? data[0] : data) as
    | { result: string; reversed: number; shortfall: number }
    | undefined

  if (row && row.shortfall > 0) {
    await raiseOpsAlert({
      kind: 'order',
      severity: 'warning',
      scope: 'orders',
      message: `Order #${saleId} was cancelled or refunded. ${row.reversed.toLocaleString('en-US')} of its points were reversed; ${row.shortfall.toLocaleString('en-US')} had already been spent and could not be taken back.`,
      details: { orderId, saleId, ...row },
      dedupeKey: `order_reversal_shortfall:${orderId}`,
    })
  }
}

/**
 * Apply a sale status from a repeat delivery to an order that is already
 * saved, and act on a cancellation. Returns the status now stored.
 */
export async function syncSaleStatus(
  admin: SupabaseClient,
  orderId: string,
  incoming: string | null | undefined
): Promise<void> {
  if (!incoming) return
  const { data: order, error } = await admin
    .from('loyalty_orders')
    .select('id, status, cancelled_at')
    .eq('id', orderId)
    .maybeSingle()
  if (error) throw new Error(`order status lookup failed: ${error.message}`)
  if (!order) return

  if (shouldReplaceSaleStatus(order.status as string | null, incoming)) {
    const { error: updateError } = await admin.from('loyalty_orders').update({ status: incoming }).eq('id', orderId)
    if (updateError) throw new Error(`order status update failed: ${updateError.message}`)
  }
  if (isCancelledStatus(incoming) && !order.cancelled_at) {
    await handleOrderCancelled(admin, orderId, `AccelPay status "${incoming}"`)
  }
}

// ---------------------------------------------------------------------------
// Shipments
// ---------------------------------------------------------------------------

export interface ParsedShipment {
  shipmentId: number
  retailerSaleId: number
  status: string | null
  cancelled: boolean
  carrier: string | null
  trackingNumber: string | null
  trackingLink: string | null
  /** AccelPay's own last-updated time, ISO, or null when it sent none. */
  updatedAt: string | null
  raw: unknown
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,16}$/.test(value.trim()) ? Number(value) : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function text(value: unknown, max = 500): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : null
}

/** AccelPay times are unix seconds (sometimes ms, and 0 when unset). */
function epochToIso(value: unknown): string | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN
  if (!Number.isFinite(n) || n <= 0) return null
  const ms = n < 1e11 ? n * 1000 : n
  if (ms < Date.UTC(2000, 0, 1) || ms > Date.UTC(2100, 0, 1)) return null
  return new Date(ms).toISOString()
}

/**
 * Whether a payload is a shipment rather than a sale. The live "Fulfill Order"
 * event is a shipment: its top-level `id` is the shipment and `saleId` is the
 * retailer sale, next to carrier and tracking fields. A shipment must never be
 * read as a sale: doing so once minted $0 "orders" keyed on shipment ids.
 */
export function isShipmentEvent(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const b = body as AccelPayJson
  return 'carrier' in b || 'trackingNumber' in b || 'trackingLink' in b || Array.isArray(b.history)
}

/** The shipment in a shipment event, or null when it lacks its ids. */
export function parseShipmentEvent(body: unknown): ParsedShipment | null {
  if (!isShipmentEvent(body)) return null
  const b = body as AccelPayJson
  const retailerSaleId = positiveInt(b.saleId)
  const shipmentId = positiveInt(b.id)
  if (retailerSaleId === null || shipmentId === null) return null
  const status = text(b.status, 100)
  return {
    shipmentId,
    retailerSaleId,
    status,
    // Only AccelPay's explicit flag: a carrier status such as a failed delivery
    // attempt or a return in transit is not a cancelled order.
    cancelled: b.cancelled === true || b.cancelled === 'true',
    carrier: text(b.carrier, 100),
    trackingNumber: text(b.trackingNumber, 200),
    trackingLink: text(b.trackingLink, 1000),
    updatedAt: epochToIso(b.updatedAt),
    raw: body,
  }
}

export type ShipmentResult =
  | { result: 'recorded'; orderId: string; fulfillmentStatus: string | null }
  | { result: 'unmatched' }
  | { result: 'stale'; orderId: string | null }

/**
 * Save a shipment event and update its order's fulfillment status, in one
 * locked call (`loyalty_record_shipment`). A shipment whose order is not
 * saved yet is kept ('unmatched') and attached when the order arrives. When
 * every shipment of an order is cancelled, the order is treated as cancelled.
 */
export async function recordShipment(admin: SupabaseClient, shipment: ParsedShipment): Promise<ShipmentResult> {
  const { data, error } = await admin.rpc('loyalty_record_shipment', {
    p_shipment: {
      accelpay_shipment_id: shipment.shipmentId,
      retailer_sale_id: shipment.retailerSaleId,
      status: shipment.status,
      cancelled: shipment.cancelled,
      carrier: shipment.carrier,
      tracking_number: shipment.trackingNumber,
      tracking_link: shipment.trackingLink,
      shipment_updated_at: shipment.updatedAt,
      raw_payload: shipment.raw ?? null,
    },
  })
  if (error) {
    throw Object.assign(new Error(`loyalty_record_shipment failed: ${error.message}`), { code: error.code })
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | { result: string; order_id: string | null; fulfillment_status: string | null; all_cancelled: boolean }
    | undefined
  if (!row) throw new Error('loyalty_record_shipment returned nothing')

  if (row.result === 'unmatched') return { result: 'unmatched' }
  if (row.result === 'stale') return { result: 'stale', orderId: row.order_id }
  if (row.all_cancelled && row.order_id) {
    await handleOrderCancelled(admin, row.order_id, 'every shipment was cancelled')
  }
  return { result: 'recorded', orderId: row.order_id as string, fulfillmentStatus: row.fulfillment_status }
}
