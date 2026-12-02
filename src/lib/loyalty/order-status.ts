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

/**
 * Whether a saved order is cancelled or refunded, by any of the ways that is
 * recorded: its sale status, the cancelled mark, or a 'cancelled' hold. One
 * rule for everything an order earns (its own points, a referral bonus).
 */
export function orderIsCancelled(order: { status?: unknown; cancelled_at?: unknown; points_hold_reason?: unknown }): boolean {
  return (
    isCancelledStatus(typeof order.status === 'string' ? order.status : null) ||
    !!order.cancelled_at ||
    order.points_hold_reason === 'cancelled'
  )
}

/**
 * Statuses that show AccelPay took the payment. Every order on the live site
 * carries one of the first five (checked 2026-12-01). Which statuses AccelPay
 * really treats as paid is to be confirmed with AccelPay; until then a sale
 * with any other status (or none) is held for staff, never credited.
 */
const PAID_STATUSES = new Set(['processing', 'processed', 'fulfilled', 'complete', 'completed', 'fulfilling', 'paid'])

export function isPaidStatus(status: string | null | undefined): boolean {
  return !!status && PAID_STATUSES.has(status.trim().toLowerCase())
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

interface CancellationState {
  cancelled_at: string | null
  points_claimed: boolean
  points_hold_reason: string | null
  points_reversed_at: string | null
}

/**
 * Whether a cancelled order still has something to do: it is not marked yet,
 * it has not earned and is not held yet (so it could still be credited), or
 * automatic reversal is on and its points have not been reversed yet. The
 * cancelled mark alone is not "done": a reversal that failed after the mark
 * was written must be tried again (by the next delivery, or by
 * settlePendingCancellations).
 */
export function cancellationUnsettled(order: CancellationState): boolean {
  if (!order.cancelled_at) return true
  if (!order.points_claimed && !order.points_hold_reason) return true
  return settings.reversePointsOnRefund() && !order.points_reversed_at
}

/**
 * An order was cancelled or refunded. If it has not earned yet, it is held so
 * it never does. It is marked, then either its points are reversed
 * (ORDERS_REVERSE_POINTS_ON_REFUND on) or, if it had earned, staff are told,
 * and can reverse them by hand in Admin -> Orders. Safe to call repeatedly: an
 * order is marked, reversed and alerted about at most once. Throws when a step
 * fails, so the caller can answer with an error and be called again.
 */
export async function handleOrderCancelled(admin: SupabaseClient, orderId: string, why: string): Promise<void> {
  const { data: order, error } = await admin
    .from('loyalty_orders')
    .select('id, accelpay_sale_id, cancelled_at, points_awarded, points_claimed, points_hold_reason, points_reversed_at')
    .eq('id', orderId)
    .maybeSingle()
  if (error) throw new Error(`cancelled order lookup failed: ${error.message}`)
  if (!order || !cancellationUnsettled(order as CancellationState)) return

  let mayHaveEarned = !!order.points_claimed
  if (!order.points_claimed && !order.points_hold_reason) {
    // Not credited yet: hold it, so a later sign-in or retry cannot credit it.
    const { data: held, error: holdError } = await admin
      .from('loyalty_orders')
      .update({ points_hold_reason: 'cancelled' })
      .eq('id', orderId)
      .eq('points_claimed', false)
      .is('points_hold_reason', null)
      .select('id')
    if (holdError) throw new Error(`cancelled order hold failed: ${holdError.message}`)
    // Changed since it was read (credited at the same moment, perhaps): treat
    // it as credited, so it is reversed or staff are told.
    if (!held || held.length === 0) mayHaveEarned = true
  }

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
    // Nothing was credited, so there is nothing for staff to reverse.
    if (!mayHaveEarned) return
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

const ORDER_STATE_COLUMNS = 'id, status, cancelled_at, points_claimed, points_hold_reason, points_reversed_at'

/**
 * Apply a sale status from a delivery to an order that is saved, and act on a
 * cancellation of the sale. A cancellation is acted on until it is settled (see
 * cancellationUnsettled), so one that failed half-way is finished by the next
 * delivery. Throws when a step fails, so the delivery can be retried.
 */
export async function syncSaleStatus(
  admin: SupabaseClient,
  orderId: string,
  incoming: string | null | undefined
): Promise<void> {
  const { data: order, error } = await admin.from('loyalty_orders').select(ORDER_STATE_COLUMNS).eq('id', orderId).maybeSingle()
  if (error && error.code === '42703') {
    // Migration 00043 is not applied: no cancellation columns yet. Keep the
    // status up to date, as before; cancellations wait for the migration.
    const { data: base, error: baseError } = await admin.from('loyalty_orders').select('id, status').eq('id', orderId).maybeSingle()
    if (baseError) throw new Error(`order status lookup failed: ${baseError.message}`)
    if (base && incoming && shouldReplaceSaleStatus(base.status as string | null, incoming)) {
      const { error: updateError } = await admin.from('loyalty_orders').update({ status: incoming }).eq('id', orderId)
      if (updateError) throw new Error(`order status update failed: ${updateError.message}`)
    }
    return
  }
  if (error) throw new Error(`order status lookup failed: ${error.message}`)
  if (!order) return

  if (incoming && shouldReplaceSaleStatus(order.status as string | null, incoming)) {
    const { error: updateError } = await admin.from('loyalty_orders').update({ status: incoming }).eq('id', orderId)
    if (updateError) throw new Error(`order status update failed: ${updateError.message}`)
  }

  // Only the sale's own status cancels an order. Shipments never do (see
  // recordShipment): staff are shown those.
  const why = isCancelledStatus(incoming)
    ? `AccelPay status "${incoming}"`
    : isCancelledStatus(order.status as string | null)
      ? `AccelPay status "${order.status}"`
      : null
  if (why && cancellationUnsettled(order as CancellationState)) {
    await handleOrderCancelled(admin, orderId, why)
  }
}

/**
 * Finish cancellations left half-done (a reversal that failed after the order
 * was marked, a hold that was not placed). Run by the hourly reconcile.
 * Returns how many orders were settled.
 */
export async function settlePendingCancellations(admin: SupabaseClient, limit = 50): Promise<number> {
  const pending = new Map<string, string>()
  const unheld = await admin
    .from('loyalty_orders')
    .select('id, status')
    .not('cancelled_at', 'is', null)
    .eq('points_claimed', false)
    .is('points_hold_reason', null)
    .limit(limit)
  if (unheld.error) throw new Error(`pending cancellation lookup failed: ${unheld.error.message}`)
  for (const row of unheld.data || []) pending.set(row.id as string, row.status as string)

  if (settings.reversePointsOnRefund()) {
    const unreversed = await admin
      .from('loyalty_orders')
      .select('id, status')
      .not('cancelled_at', 'is', null)
      .is('points_reversed_at', null)
      .limit(limit)
    if (unreversed.error) throw new Error(`pending reversal lookup failed: ${unreversed.error.message}`)
    for (const row of unreversed.data || []) pending.set(row.id as string, row.status as string)
  }

  let settled = 0
  for (const [orderId, status] of pending) {
    try {
      await handleOrderCancelled(admin, orderId, isCancelledStatus(status) ? `AccelPay status "${status}"` : 'cancelled')
      settled++
    } catch (err) {
      console.error('[orders] pending cancellation not settled for order', orderId, err)
    }
  }
  return settled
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
 * Staff are told that every shipment known for an order is cancelled. A
 * retailer can cancel one label and ship a replacement, and a second box can
 * still be on its way, so this never cancels the order or touches its points:
 * staff check the order in AccelPay and reverse its points if it was refunded.
 * The order is listed under "Cancelled" in Admin > Orders meanwhile.
 */
async function flagCancelledShipments(admin: SupabaseClient, orderId: string): Promise<void> {
  const { data: order } = await admin.from('loyalty_orders').select('accelpay_sale_id').eq('id', orderId).maybeSingle()
  const saleId = (order?.accelpay_sale_id as number | undefined) ?? null
  await raiseOpsAlert({
    kind: 'order',
    severity: 'warning',
    scope: 'orders',
    message: `Every shipment known for order #${saleId ?? orderId} is marked cancelled by the retailer. Its points were not changed. Check the order in AccelPay; if it was cancelled or refunded, reverse its points in Admin > Orders.`,
    details: { orderId, saleId },
    dedupeKey: `order_shipments_cancelled:${orderId}`,
  })
}

/**
 * Save a shipment event and update its order's fulfillment status, in one
 * locked call (`loyalty_record_shipment`). A shipment whose order is not
 * saved yet is kept ('unmatched') and attached when the order arrives (or by
 * the next delivery of either). Shipments never change points; when every
 * shipment known for an order is cancelled, staff are told.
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
  if (row.all_cancelled && row.order_id) await flagCancelledShipments(admin, row.order_id)
  return { result: 'recorded', orderId: row.order_id as string, fulfillmentStatus: row.fulfillment_status }
}
