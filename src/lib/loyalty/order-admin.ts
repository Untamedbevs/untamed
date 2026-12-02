/**
 * Reading and acting on orders for the admin Orders page
 * (src/app/admin/orders, src/app/api/admin/orders).
 */

import type { SupabaseClient } from '@supabase/supabase-js'

export const ORDER_FILTERS = ['all', 'held', 'cancelled', 'unclaimed', 'not_shipped'] as const
export type OrderFilter = (typeof ORDER_FILTERS)[number]

export const ORDER_PAGE_SIZE = 50
/** An order with no shipment after this many days is listed under "Not shipped". */
export const NOT_SHIPPED_AFTER_DAYS = 5

/**
 * "Cancelled": the sale was cancelled or refunded, or every shipment known
 * for it was cancelled. Shipments never change points; staff decide.
 */
const CANCELLED_OR_SHIPMENTS_CANCELLED = 'cancelled_at.not.is.null,fulfillment_status.eq.cancelled'

/** Columns that exist before migration 00043. */
const BASE_COLUMNS =
  'id, accelpay_sale_id, member_id, email, status, subtotal_cents, total_cents, pack_count, points_awarded, points_claimed, points_hold_reason, ship_state, created_at'
/** Columns migration 00043 adds. */
const FULFILLMENT_COLUMNS =
  'retailer_sale_ids, fulfillment_status, fulfillment_updated_at, cancelled_at, points_reversed, points_reversed_at, points_note'

export interface AdminOrder {
  id: string
  accelpay_sale_id: number
  member_id: string | null
  email: string
  status: string | null
  subtotal_cents: number
  total_cents: number
  pack_count: number
  points_awarded: number
  points_claimed: boolean
  points_hold_reason: string | null
  ship_state: string | null
  created_at: string
  retailer_sale_ids?: number[]
  fulfillment_status?: string | null
  fulfillment_updated_at?: string | null
  cancelled_at?: string | null
  points_reversed?: number
  points_reversed_at?: string | null
  points_note?: string | null
  shipments?: AdminShipment[]
}

export interface AdminShipment {
  id: string
  order_id: string
  accelpay_shipment_id: number
  status: string | null
  cancelled: boolean
  carrier: string | null
  tracking_number: string | null
  tracking_link: string | null
  shipment_updated_at: string | null
}

export interface OrderListResult {
  orders: AdminOrder[]
  total: number
  page: number
  pageSize: number
  counts: Record<string, number>
  /** True while the database is missing migration 00043: no fulfillment data, no actions. */
  migrationPending: boolean
}

/** Escapes the characters LIKE treats as wildcards, so a search for "a_b" means exactly that. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/** What a search box value means: an AccelPay sale number, or part of an email. */
export function parseOrderSearch(raw: string | null | undefined): { saleId: number } | { email: string } | null {
  const value = (raw || '').trim().slice(0, 200)
  if (!value) return null
  if (/^#?\d{1,16}$/.test(value)) return { saleId: Number(value.replace('#', '')) }
  return { email: value.toLowerCase() }
}

export function parseOrderFilter(raw: string | null | undefined): OrderFilter {
  return (ORDER_FILTERS as readonly string[]).includes(raw || '') ? (raw as OrderFilter) : 'all'
}

/** 42703: undefined column. PGRST204/PGRST205: PostgREST can't find the column or table. */
function isMissingSchema(error: { code?: string } | null): boolean {
  return !!error && ['42703', '42P01', 'PGRST204', 'PGRST205'].includes(error.code || '')
}

export async function listOrders(
  admin: SupabaseClient,
  options: { filter: OrderFilter; search: string | null; page: number }
): Promise<OrderListResult> {
  const page = Number.isInteger(options.page) && options.page > 0 ? options.page : 1
  const from = (page - 1) * ORDER_PAGE_SIZE
  const search = parseOrderSearch(options.search)

  async function run(columns: string, withFulfillment: boolean) {
    let query = admin.from('loyalty_orders').select(columns, { count: 'exact' })
    if (search && 'saleId' in search) query = query.eq('accelpay_sale_id', search.saleId)
    if (search && 'email' in search) query = query.ilike('email', `%${escapeLike(search.email)}%`)
    if (options.filter === 'held') query = query.not('points_hold_reason', 'is', null)
    if (options.filter === 'unclaimed') query = query.eq('points_claimed', false).is('points_hold_reason', null)
    if (withFulfillment && options.filter === 'cancelled') query = query.or(CANCELLED_OR_SHIPMENTS_CANCELLED)
    if (withFulfillment && options.filter === 'not_shipped') {
      const cutoff = new Date(Date.now() - NOT_SHIPPED_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString()
      query = query.is('fulfillment_status', null).is('cancelled_at', null).lt('created_at', cutoff)
    }
    return query.order('created_at', { ascending: false }).range(from, from + ORDER_PAGE_SIZE - 1)
  }

  let migrationPending = false
  let result = await run(`${BASE_COLUMNS}, ${FULFILLMENT_COLUMNS}`, true)
  if (isMissingSchema(result.error)) {
    migrationPending = true
    result = await run(BASE_COLUMNS, false)
  }
  if (result.error) throw new Error(`order list failed: ${result.error.message}`)
  const orders = (result.data || []) as unknown as AdminOrder[]

  if (!migrationPending && orders.length > 0) {
    const { data: shipments, error } = await admin
      .from('loyalty_order_shipments')
      .select('id, order_id, accelpay_shipment_id, status, cancelled, carrier, tracking_number, tracking_link, shipment_updated_at')
      .in('order_id', orders.map((order) => order.id))
    if (error && !isMissingSchema(error)) throw new Error(`shipment list failed: ${error.message}`)
    const byOrder = new Map<string, AdminShipment[]>()
    for (const shipment of (shipments || []) as AdminShipment[]) {
      byOrder.set(shipment.order_id, [...(byOrder.get(shipment.order_id) || []), shipment])
    }
    for (const order of orders) order.shipments = byOrder.get(order.id) || []
  }

  return {
    orders,
    total: result.count ?? orders.length,
    page,
    pageSize: ORDER_PAGE_SIZE,
    counts: await orderCounts(admin, migrationPending),
    migrationPending,
  }
}

async function orderCounts(admin: SupabaseClient, migrationPending: boolean): Promise<Record<string, number>> {
  const base = () => admin.from('loyalty_orders').select('id', { count: 'exact', head: true })
  const cutoff = new Date(Date.now() - NOT_SHIPPED_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const none = { count: 0, error: null }
  const [all, held, unclaimed, cancelled, notShipped] = await Promise.all([
    base(),
    base().not('points_hold_reason', 'is', null),
    base().eq('points_claimed', false).is('points_hold_reason', null),
    migrationPending ? none : base().or(CANCELLED_OR_SHIPMENTS_CANCELLED),
    migrationPending ? none : base().is('fulfillment_status', null).is('cancelled_at', null).lt('created_at', cutoff),
  ])
  const n = (result: { count: number | null; error: unknown }) => (result.error ? 0 : result.count ?? 0)
  return { all: n(all), held: n(held), unclaimed: n(unclaimed), cancelled: n(cancelled), not_shipped: n(notShipped) }
}

export type OrderActionResult =
  | { ok: true; result: string; points?: number; shortfall?: number }
  | { ok: false; status: number; error: string }

/** Release a held order's points (`loyalty_release_order_hold`). */
export async function releaseOrderHold(admin: SupabaseClient, orderId: string, staffId: string): Promise<OrderActionResult> {
  const { data, error } = await admin.rpc('loyalty_release_order_hold', { p_order_id: orderId, p_staff_id: staffId })
  if (error) throw new Error(`loyalty_release_order_hold failed: ${error.message}`)
  const row = (Array.isArray(data) ? data[0] : data) as { result: string; points: number } | undefined
  if (!row) throw new Error('loyalty_release_order_hold returned nothing')
  if (row.result === 'not_found') return { ok: false, status: 404, error: 'Order not found' }
  if (row.result === 'not_held') return { ok: false, status: 409, error: 'This order has no hold to release.' }
  if (row.result === 'already_credited') return { ok: false, status: 409, error: 'This order was already credited.' }
  if (row.result === 'cancelled') return { ok: false, status: 409, error: 'This order was cancelled or refunded, so its points stay held.' }
  return { ok: true, result: row.result, points: row.points }
}

/** Take back the points an order earned (`loyalty_reverse_order`). */
export async function reverseOrderPoints(
  admin: SupabaseClient,
  orderId: string,
  staffId: string,
  note: string
): Promise<OrderActionResult> {
  const { data, error } = await admin.rpc('loyalty_reverse_order', {
    p_order_id: orderId,
    p_reason: note,
    p_staff_id: staffId,
  })
  if (error) throw new Error(`loyalty_reverse_order failed: ${error.message}`)
  const row = (Array.isArray(data) ? data[0] : data) as { result: string; reversed: number; shortfall: number } | undefined
  if (!row) throw new Error('loyalty_reverse_order returned nothing')
  if (row.result === 'not_found') return { ok: false, status: 404, error: 'Order not found' }
  if (row.result === 'already_reversed') return { ok: false, status: 409, error: 'This order was already reversed.' }
  return { ok: true, result: row.result, points: row.reversed, shortfall: row.shortfall }
}
