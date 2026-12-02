import type { SupabaseClient } from '@supabase/supabase-js'
import { drinks, type Drink } from '@/lib/drinks'
import { TEST_CUSTOMER } from '@/lib/rewards/test-customer'

/** One product line of a past order, matched to its drink for the picture card. */
export interface OrderLine {
  drink: Pick<Drink, 'slug' | 'name' | 'flavor' | 'color' | 'colorLight' | 'colorDark' | 'canImage' | 'animalImage'> | null
  title: string
  quantity: number
  priceCents: number
}

/** One box on its way: what the carrier last told us, and where to track it. */
export interface OrderShipment {
  status: string | null
  carrier: string | null
  trackingNumber: string | null
  /** Only ever an https link, so it is safe to render as an anchor. */
  trackingLink: string | null
  cancelled: boolean
}

export interface MemberOrder {
  id: string
  /** The order number the customer saw at checkout (AccelPay's sale id). */
  orderNumber: string | null
  placedAt: string
  status: string
  totalCents: number
  packCount: number
  pointsAwarded: number
  /** False while the points wait for something (the buyer has no account yet, or a review). */
  pointsCredited: boolean
  shipments: OrderShipment[]
  lines: OrderLine[]
}

interface RawItem {
  title?: string
  quantity?: number
  listingId?: number | string
  priceCents?: number
}

const DRINK_BY_LISTING = new Map(drinks.map((d) => [d.bevCartListingId, d]))

function drinkCard(d: Drink): NonNullable<OrderLine['drink']> {
  return {
    slug: d.slug,
    name: d.name,
    flavor: d.flavor,
    color: d.color,
    colorLight: d.colorLight,
    colorDark: d.colorDark,
    canImage: d.canImage,
    animalImage: d.animalImage,
  }
}

function toLine(item: RawItem): OrderLine {
  const drink = DRINK_BY_LISTING.get(String(item.listingId ?? ''))
  return {
    drink: drink ? drinkCard(drink) : null,
    title: item.title || '12oz 4-Pack',
    quantity: Number(item.quantity) || 1,
    priceCents: Number(item.priceCents) || 0,
  }
}

/**
 * Sample history for the shared test customer, so the order gallery can be
 * reviewed without placing real orders. It never touches loyalty_orders, so
 * sales reports stay clean.
 */
function sampleOrders(): MemberOrder[] {
  const day = 86_400_000
  const ago = (days: number) => new Date(Date.now() - days * day).toISOString()
  const bySlug = (slug: string) => drinks.find((d) => d.slug === slug)!
  const order = (id: string, days: number, status: string, lines: [string, number][]): MemberOrder => {
    const orderLines = lines.map(([slug, quantity]) => ({
      drink: drinkCard(bySlug(slug)),
      title: '12oz 4-Pack',
      quantity,
      priceCents: bySlug(slug).priceCents,
    }))
    const totalCents = orderLines.reduce((sum, l) => sum + l.priceCents * l.quantity, 0)
    const packCount = lines.reduce((sum, [, q]) => sum + q, 0)
    return {
      id,
      orderNumber: null,
      placedAt: ago(days),
      status,
      totalCents,
      packCount,
      pointsAwarded: totalCents,
      pointsCredited: true,
      shipments: [],
      lines: orderLines,
    }
  }
  return [
    order('sample-3', 6, 'processing', [['cheetah', 2], ['black-panther', 1]]),
    order('sample-2', 34, 'fulfilled', [['lioness', 1], ['cougar', 1], ['black-panther', 2]]),
    order('sample-1', 81, 'complete', [['cheetah', 1]]),
  ]
}

/** The member's online orders, newest first, each line matched to its drink. */
export async function loadMemberOrders(
  admin: SupabaseClient,
  member: { id: string; email: string },
  limit = 24
): Promise<MemberOrder[]> {
  const BASE = 'id, accelpay_sale_id, created_at, status, total_cents, pack_count, points_awarded, points_claimed, items'
  const load = (columns: string) =>
    admin
      .from('loyalty_orders')
      .select(columns)
      .eq('member_id', member.id)
      .order('created_at', { ascending: false })
      .limit(limit)

  // fulfillment_status and cancelled_at arrive with migration 00043; until it
  // is applied the query falls back to the columns that have always existed.
  let { data, error } = await load(`${BASE}, fulfillment_status, cancelled_at, points_reversed_at`)
  if (error) ({ data, error } = await load(BASE))
  if (error) console.error('[rewards/orders] could not load orders:', error.message)

  const rows = (data || []) as unknown as Array<Record<string, unknown>>
  const shipments = await loadShipments(admin, rows.map((o) => o.id as string))
  const orders: MemberOrder[] = rows.map((o) => ({
    id: o.id as string,
    orderNumber: o.accelpay_sale_id != null ? String(o.accelpay_sale_id) : null,
    placedAt: o.created_at as string,
    pointsCredited: o.points_claimed === true && !o.points_reversed_at,
    shipments: shipments.get(o.id as string) ?? [],
    status: memberOrderStatus(o),
    totalCents: (o.total_cents as number) ?? 0,
    packCount: (o.pack_count as number) ?? 0,
    pointsAwarded: (o.points_awarded as number) ?? 0,
    lines: Array.isArray(o.items) ? (o.items as RawItem[]).map(toLine) : [],
  }))

  if (orders.length === 0 && member.email === TEST_CUSTOMER.email) return sampleOrders()
  return orders
}

/** Shipments for these orders (migration 00043); none when the table isn't there yet. */
async function loadShipments(admin: SupabaseClient, orderIds: string[]): Promise<Map<string, OrderShipment[]>> {
  const byOrder = new Map<string, OrderShipment[]>()
  if (orderIds.length === 0) return byOrder
  const { data, error } = await admin
    .from('loyalty_order_shipments')
    .select('order_id, status, carrier, tracking_number, tracking_link, cancelled, shipment_updated_at')
    .in('order_id', orderIds)
    .order('shipment_updated_at', { ascending: true })
  if (error) return byOrder
  for (const row of (data || []) as Array<Record<string, unknown>>) {
    const link = typeof row.tracking_link === 'string' && /^https:\/\//i.test(row.tracking_link) ? row.tracking_link : null
    const list = byOrder.get(row.order_id as string) ?? []
    list.push({
      status: (row.status as string | null) ?? null,
      carrier: (row.carrier as string | null) ?? null,
      trackingNumber: (row.tracking_number as string | null) ?? null,
      trackingLink: link,
      cancelled: row.cancelled === true,
    })
    byOrder.set(row.order_id as string, list)
  }
  return byOrder
}

/**
 * The one status a member sees for an order: cancelled if it was, otherwise
 * how far its shipment has got when the carrier has told us, otherwise
 * AccelPay's sale status.
 */
function memberOrderStatus(order: Record<string, unknown>): string {
  const sale = (order.status as string | null) || 'processing'
  if (order.cancelled_at) return /refund/i.test(sale) ? 'refunded' : 'cancelled'
  return (order.fulfillment_status as string | null) || sale
}

export const ORDER_STATUS: Record<string, { label: string; tone: string }> = {
  // AccelPay's "processing" means paid and being prepared. It used to read
  // "On its way", which told a customer their order had shipped the moment
  // they paid; shipment progress below now says when it really has.
  processing: { label: 'Being prepared', tone: '#FFD700' },
  fulfilled: { label: 'Delivered', tone: '#39FF14' },
  complete: { label: 'Delivered', tone: '#39FF14' },
  cancelled: { label: 'Cancelled', tone: '#FF6B6B' },
  refunded: { label: 'Refunded', tone: '#A0A0A0' },
  // Shipment progress (loyalty_orders.fulfillment_status).
  info_received: { label: 'Getting packed', tone: '#FFD700' },
  processed: { label: 'Getting packed', tone: '#FFD700' },
  in_transit: { label: 'On its way', tone: '#FFD700' },
  out_for_delivery: { label: 'Out for delivery', tone: '#FFD700' },
  delivery_attempt: { label: 'Delivery attempted', tone: '#FF8C2A' },
  delivered: { label: 'Delivered', tone: '#39FF14' },
}

export const formatUsd = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
