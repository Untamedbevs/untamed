/**
 * Online order loyalty crediting (AccelPay / BevCart).
 *
 * Online purchases earn points automatically — no receipt upload. The AccelPay
 * `new_order` webhook (and a reconciliation cron) funnel sales through
 * `creditOnlineOrder`, which records each sale exactly once (idempotent on the
 * AccelPay sale id) and either credits the matching member immediately or holds
 * the points as a pending credit until someone signs up with that email.
 *
 * Saving the order and crediting its points happen in one locked database call
 * (`loyalty_credit_online_order`, migration 00032), so a redemption landing at
 * the same time is never overwritten, and an order is never left saved without
 * its points. docs/statecharts/order-points/ has the model this was checked with.
 *
 * Receipt uploads are now reserved for IN-STORE / ON-PREMISE purchases.
 *
 * An order can also be saved with its points HELD instead of credited (see
 * lib/loyalty/purchase-eligibility.ts). That only happens when
 * REWARDS_ELIGIBILITY_ENFORCED is on; by default every order is credited.
 */

import { randomUUID } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ensureReferralParticipant } from '@/lib/referral/helpers'
import { applyOrderAttribution } from '@/lib/tracking/order-attribution'
import { attributionBelongsToOrder, isUuid } from '@/lib/tracking/attribution-window'
import { recordCheckoutConsent } from '@/lib/messaging/checkout-consent'
import type { AccelPayJson } from '@/lib/shop/accelpay-json'
import { purchaseHoldReason, type PurchaseHoldReason } from '@/lib/loyalty/purchase-eligibility'
import { isCancelledStatus, isPaidStatus, syncSaleStatus } from '@/lib/loyalty/order-status'
import { normalizeStateCode } from '@/lib/rewards/states'
import { raiseOpsAlert } from '@/lib/ops/alerts'

export interface ParsedSaleItem {
  listingId?: number
  variantId?: number
  title?: string
  quantity: number
  priceCents?: number
}

export interface ParsedSale {
  saleId: number
  email: string | null
  name: string | null
  status?: string | null
  subtotalCents: number
  totalCents: number
  taxCents: number
  deliveryCents: number
  discountCents: number
  items: ParsedSaleItem[]
  packCount: number
  /** The checkout marketing checkbox (`buyerAcceptsMarketing`); null when absent. */
  acceptsMarketing: boolean | null
  /** Two-letter ship-to state (AccelPay's `shippingDetail.province`), or null when unknown. */
  shipState?: string | null
  /**
   * AccelPay's retailer sale ids for this order. Shipment events carry these,
   * not the brand sale id, so they are how a shipment finds its order.
   */
  retailerSaleIds?: number[]
  /** Original payload, stored for debugging since AccelPay shapes can change. */
  raw?: unknown
}

export type CreditResult =
  | { status: 'credited'; orderId: string; memberId: string; points: number }
  | { status: 'pending'; orderId: string; points: number }
  /** Saved, with its points held (not credited) for `reason`. */
  | { status: 'held'; orderId: string; reason: PurchaseHoldReason }
  | { status: 'duplicate' }

// ---------------------------------------------------------------------------
// Points math
// ---------------------------------------------------------------------------
export function packCountFromItems(items: ParsedSaleItem[]): number {
  return items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0)
}

/**
 * Credit-card style earning: 100 points per $1 of merchandise subtotal,
 * which conveniently means 1 point per cent.
 */
export function pointsForSubtotalCents(subtotalCents: number): number {
  return Math.max(0, Math.round(subtotalCents))
}

// ---------------------------------------------------------------------------
// Payload parsing (defensive — AccelPay payloads "are subject to change")
// ---------------------------------------------------------------------------
function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** AccelPay money fields are dollar amounts; store them as integer cents. */
function toCents(value: unknown): number {
  return Math.round(num(value) * 100)
}

function bool(value: unknown): boolean | null {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  return null
}

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = value.trim()
  return t.length ? t : null
}

/**
 * The ship-to state of a sale: AccelPay's `shippingDetail.province` (a
 * two-letter code on live orders), on the sale or on one of its retailer
 * sales. Null when absent or not a US state.
 */
export function shipStateFromSale(sale: AccelPayJson | null | undefined): string | null {
  if (!sale || typeof sale !== 'object') return null
  const candidates: unknown[] = [sale.shippingDetail]
  if (Array.isArray(sale.retailerSales)) {
    for (const retailerSale of sale.retailerSales) candidates.push(retailerSale?.shippingDetail)
  }
  for (const detail of candidates) {
    if (!detail || typeof detail !== 'object') continue
    const d = detail as AccelPayJson
    const country = str(d.country)?.toUpperCase()
    if (country && country !== 'US' && country !== 'USA') continue
    const state = normalizeStateCode(d.province ?? d.state ?? d.stateCode)
    if (state) return state
  }
  return null
}

/** The retailer sale ids on a sale payload (`retailerSales[].id`). */
export function retailerSaleIdsFromSale(sale: AccelPayJson | null | undefined): number[] {
  if (!sale || !Array.isArray(sale.retailerSales)) return []
  const ids = new Set<number>()
  for (const retailerSale of sale.retailerSales) {
    const id = num(retailerSale?.id)
    if (Number.isSafeInteger(id) && id > 0) ids.add(id)
  }
  return [...ids]
}

/**
 * Pull a normalized sale out of whatever AccelPay sends. Handles the documented
 * `bc-sale` value ({ payload: Sale, items }) plus common webhook envelopes
 * ({ event, data }, { sale }, { order }, or the sale object at the root).
 */
export function parseAccelPaySale(body: unknown): ParsedSale | null {
  if (!body || typeof body !== 'object') return null
  const b = body as AccelPayJson

  const root = b.data ?? b.payload ?? b
  const sale = root?.sale ?? root?.order ?? root?.payload ?? root

  const saleId = num(sale?.id ?? root?.id ?? b.id ?? b.saleId)
  if (!saleId) return null

  // The live webhook uses AccelPay's `brandsale` shape, where line items live in
  // `saleListings` (and prices are integer cents). The documented `bc-sale`
  // client event uses `items` (dollar prices). Support both.
  let rawItems: AccelPayJson[] = []
  let priceIsCents = false
  if (Array.isArray(sale?.saleListings)) {
    rawItems = sale.saleListings
    priceIsCents = true
  } else if (Array.isArray(root?.saleListings)) {
    rawItems = root.saleListings
    priceIsCents = true
  } else if (Array.isArray(root?.items)) {
    rawItems = root.items
  } else if (Array.isArray(sale?.items)) {
    rawItems = sale.items
  } else if (Array.isArray(b.items)) {
    rawItems = b.items
  }

  const items: ParsedSaleItem[] = rawItems.map((it) => {
    const quantity = num(it?.quantity)
    // brandsale `saleListings[].price` is the LINE TOTAL in integer cents
    // (price 4800, qty 2 => two $24 packs) — divide by qty for the unit price.
    // The documented `items` shape carries unit prices in dollars.
    let priceCents: number
    if (priceIsCents) {
      const lineTotalCents = Math.round(num(it?.price))
      priceCents = quantity > 0 ? Math.round(lineTotalCents / quantity) : lineTotalCents
    } else {
      priceCents = toCents(it?.price)
    }
    return {
      listingId: num(it?.listingId ?? it?.variant?.listingId) || undefined,
      variantId: num(it?.variantId ?? it?.variant?.id) || undefined,
      title:
        str(it?.title) ??
        str(it?.variantTitle) ??
        str(it?.listingTitle) ??
        undefined,
      quantity,
      priceCents,
    }
  })

  // Buyer email lives in `buyerDetail` (brandsale) -- fall back to shipping and
  // the older flat/`customer` shapes.
  const email =
    str(sale?.buyerDetail?.email) ??
    str(sale?.shippingDetail?.email) ??
    str(sale?.email) ??
    str(sale?.customerEmail) ??
    str(sale?.customer?.email) ??
    str(root?.buyerDetail?.email) ??
    str(root?.email) ??
    str(root?.customer?.email) ??
    str(root?.address?.email) ??
    str(b.email)

  const name =
    str(sale?.buyerDetail?.name) ??
    str(sale?.shippingDetail?.name) ??
    str(sale?.customer?.name) ??
    str(sale?.name) ??
    str(root?.buyerDetail?.name) ??
    str(root?.customer?.name) ??
    str(root?.address?.name)

  // The brandsale webhook omits order totals, so fall back to the line-item sum
  // (merchandise subtotal) when an explicit subtotal/total isn't provided.
  const lineItemsSubtotalCents = items.reduce(
    (sum, it) => sum + (it.priceCents || 0) * (it.quantity || 0),
    0
  )
  const subtotalCents = toCents(sale?.subtotal) || lineItemsSubtotalCents
  const totalCents = toCents(sale?.total) || subtotalCents

  return {
    saleId,
    email: email ? email.toLowerCase() : null,
    name,
    status: str(sale?.status) ?? str(root?.status),
    subtotalCents,
    totalCents,
    taxCents: toCents(sale?.tax),
    deliveryCents: toCents(sale?.deliveryFee ?? sale?.delivery_fee),
    discountCents: toCents(sale?.discountAmount ?? sale?.discount_amount),
    items,
    packCount: packCountFromItems(items),
    acceptsMarketing: bool(sale?.buyerAcceptsMarketing ?? root?.buyerAcceptsMarketing ?? b.buyerAcceptsMarketing),
    shipState: shipStateFromSale(sale) ?? shipStateFromSale(root),
    retailerSaleIds: retailerSaleIdsFromSale(Array.isArray(sale?.retailerSales) ? sale : root),
    raw: body,
  }
}

// ---------------------------------------------------------------------------
// Customer provisioning
// ---------------------------------------------------------------------------
/**
 * Find or create a customer (loyalty_member) for an online order. Unlike the
 * portal front door, this provisions a member WITHOUT a signup bonus (that
 * remains an incentive for creating an actual portal account -- see
 * `ensureMemberForAuthUser`). When the buyer's visitor fingerprint is known,
 * the member inherits the visitor's first-touch UTM attribution and the visitor
 * is linked back to the new member. Idempotent on the unique email.
 */
interface OrderMember {
  id: string
  /** Alcohol licensees and their staff can never earn (migration 00028). */
  isTradeAccount: boolean
}

async function ensureMemberForOrder(
  admin: SupabaseClient,
  args: { email: string; firstName: string | null; visitorFingerprint: string | null }
): Promise<OrderMember | null> {
  const normalized = args.email.toLowerCase().trim()
  if (!normalized) return null

  const existing = await admin
    .from('loyalty_members')
    .select('id, is_trade_account')
    .eq('email', normalized)
    .maybeSingle()
  if (existing.data) {
    return { id: existing.data.id as string, isTradeAccount: existing.data.is_trade_account === true }
  }

  // First-touch attribution waterfall when we know the visitor.
  let visitor:
    | {
        id: string
        first_utm_source: string | null
        first_utm_medium: string | null
        first_utm_campaign: string | null
        first_landing_page: string | null
        first_referrer: string | null
        first_seen_at: string | null
      }
    | null = null
  if (args.visitorFingerprint) {
    const { data } = await admin
      .from('visitors')
      .select(
        'id, first_utm_source, first_utm_medium, first_utm_campaign, first_landing_page, first_referrer, first_seen_at'
      )
      .eq('fingerprint', args.visitorFingerprint)
      .maybeSingle()
    visitor = data || null
  }

  const insertData: Record<string, unknown> = {
    email: normalized,
    first_name: args.firstName,
    // visitor_id is UUID NOT NULL: only a real (UUID) fingerprint may fill it.
    visitor_id:
      visitor && isUuid(args.visitorFingerprint) ? args.visitorFingerprint : randomUUID(),
    points_balance: 0,
  }
  if (visitor) {
    insertData.first_utm_source = visitor.first_utm_source
    insertData.first_utm_medium = visitor.first_utm_medium
    insertData.first_utm_campaign = visitor.first_utm_campaign
    insertData.first_landing_page = visitor.first_landing_page
    insertData.first_referrer = visitor.first_referrer
    insertData.first_seen_at = visitor.first_seen_at
  }

  const { data: created, error } = await admin
    .from('loyalty_members')
    .insert(insertData)
    .select('id')
    .single()

  if (error) {
    // Unique-email race: another request created it first. Re-fetch.
    if ((error as { code?: string }).code === '23505') {
      const { data: raced } = await admin
        .from('loyalty_members')
        .select('id, is_trade_account')
        .eq('email', normalized)
        .maybeSingle()
      if (raced) return { id: raced.id as string, isTradeAccount: raced.is_trade_account === true }
    }
    console.error('[ensureMemberForOrder] insert failed:', error)
    return null
  }

  const memberId = created.id as string

  if (visitor) {
    await admin
      .from('visitors')
      .update({ loyalty_member_id: memberId })
      .eq('id', visitor.id)
      .is('loyalty_member_id', null)
  }

  // Every customer gets a referral link. Best-effort so it never blocks crediting.
  try {
    await ensureReferralParticipant(admin, {
      loyaltyMemberId: memberId,
      email: normalized,
      displayName: args.firstName,
    })
  } catch (err) {
    console.error('[ensureMemberForOrder] referral participant failed:', err)
  }

  return { id: memberId, isTradeAccount: false }
}

// ---------------------------------------------------------------------------
// Crediting
// ---------------------------------------------------------------------------
interface CreditRow {
  result: CreditResult['status']
  order_id: string
  points: number
}

/**
 * Why this sale's points must be held rather than credited, or null. A sale
 * that is already cancelled or refunded never earns, and one whose status
 * does not confirm payment waits for staff (isPaidStatus). The eligibility
 * holds apply only when a setting asks for them (lib/settings.ts).
 */
function holdReasonForSale(sale: ParsedSale, member: OrderMember | null): PurchaseHoldReason | null {
  if (isCancelledStatus(sale.status)) return 'cancelled'
  if (!isPaidStatus(sale.status)) return 'payment_unconfirmed'
  return purchaseHoldReason({ purchaseState: sale.shipState, isTradeAccount: member?.isTradeAccount })
}

/**
 * Record an AccelPay sale and credit points. Idempotent: a sale id we've
 * already stored is a no-op (`duplicate`), unless an earlier delivery left
 * that order unclaimed, in which case this delivery credits it. For any order
 * with an email we provision a customer immediately; `pending` is only
 * returned for the rare sale with no buyer email (or no points). `held` means
 * the order was saved but a setting keeps its points back (see
 * holdReasonForSale); staff release it in Admin -> Orders (except a
 * cancelled order's). A duplicate delivery refreshes the saved status and
 * acts on a cancellation. Always applies order attribution (UTM/visitor +
 * referral) before returning.
 */
export async function creditOnlineOrder(
  admin: SupabaseClient,
  sale: ParsedSale
): Promise<CreditResult> {
  const email = sale.email ? sale.email.toLowerCase().trim() : null
  const packCount = sale.packCount || packCountFromItems(sale.items)
  const points = pointsForSubtotalCents(sale.subtotalCents)
  const firstName = sale.name ? sale.name.trim().split(/\s+/)[0] || null : null

  // The visitor fingerprint may already be stashed (client posted before the
  // webhook); use it so the new customer inherits first-touch UTM at creation.
  // Ignored when it was attached long before this sale (not the buyer's).
  let visitorFingerprint: string | null = null
  const { data: priorAttribution } = await admin
    .from('loyalty_order_attributions')
    .select('visitor_fingerprint, created_at')
    .eq('accelpay_sale_id', sale.saleId)
    .maybeSingle()
  if (
    priorAttribution?.visitor_fingerprint &&
    attributionBelongsToOrder(priorAttribution.created_at, {
      created_at: new Date().toISOString(),
      raw_payload: sale.raw ?? null,
    })
  ) {
    visitorFingerprint = priorAttribution.visitor_fingerprint as string
  }

  const member = email
    ? await ensureMemberForOrder(admin, { email, firstName, visitorFingerprint })
    : null
  const memberId = member?.id ?? null
  const holdReason = holdReasonForSale(sale, member)

  // Save the order and credit it (or hold its points) in one locked,
  // all-or-nothing call.
  const { data, error } = await admin.rpc('loyalty_credit_online_order', {
    p_order: {
      accelpay_sale_id: sale.saleId,
      email: email || 'unknown',
      status: sale.status ?? null,
      subtotal_cents: sale.subtotalCents,
      total_cents: sale.totalCents,
      tax_cents: sale.taxCents,
      delivery_cents: sale.deliveryCents,
      discount_cents: sale.discountCents,
      pack_count: packCount,
      points_awarded: points,
      items: sale.items,
      raw_payload: sale.raw ?? null,
      ship_state: sale.shipState ?? null,
      retailer_sale_ids: sale.retailerSaleIds ?? [],
      points_hold_reason: holdReason,
    },
    p_member_id: memberId,
  })
  if (error) throw new Error(`loyalty_credit_online_order failed: ${error.message}`)
  const row = (Array.isArray(data) ? data[0] : data) as CreditRow | undefined
  if (!row) throw new Error('loyalty_credit_online_order returned nothing')

  // Record the checkout marketing opt-in, if counsel has approved its wording.
  // Never lets a consent problem stop the order from being credited.
  if (row.result !== 'duplicate') {
    try {
      await recordCheckoutConsent({ saleId: sale.saleId, email, acceptsMarketing: sale.acceptsMarketing })
    } catch (err) {
      console.error('[orders] checkout consent not recorded:', err)
    }
  }

  // A hold was asked for but the order was credited: the database is still on
  // the function from before migration 00043, which ignores holds. Say so
  // loudly rather than let an eligibility rule fail silently.
  if (holdReason && row.result === 'credited') {
    await raiseOpsAlert({
      kind: 'config',
      severity: 'critical',
      scope: 'orders',
      message: `Order #${sale.saleId} was credited although its points should have been held (${holdReason}). Migration 00043 has not been applied to this database.`,
      details: { saleId: sale.saleId, holdReason },
      dedupeKey: 'orders:hold-ignored:migration-00043',
    })
  }

  // Not credited because payment is not confirmed: a person decides.
  if (row.result === 'held' && holdReason === 'payment_unconfirmed') {
    await raiseOpsAlert({
      kind: 'order',
      severity: 'warning',
      scope: 'orders',
      message: `Order #${sale.saleId} arrived with AccelPay status "${sale.status ?? 'none'}", which does not confirm payment, so its points are held. Check it in AccelPay; if it was paid, release the hold in Admin > Orders.`,
      details: { saleId: sale.saleId, status: sale.status ?? null },
      dedupeKey: `order_payment_unconfirmed:${row.order_id}`,
    })
  }

  // A repeat delivery can carry a newer status (processing -> complete, or a
  // cancellation), and an order can be cancelled by its shipments before it
  // arrives. Act on it here. A failure is thrown, not logged and dropped, so
  // the webhook answers 500 and AccelPay sends the delivery again.
  await syncSaleStatus(admin, row.order_id, sale.status)

  // Attribution is idempotent, so a duplicate delivery still applies it in
  // case it arrived after the original processing run.
  await applyOrderAttribution(admin, sale.saleId)

  if (row.result === 'held') {
    // Held with no reason of the app's own: its shipments showed it cancelled.
    return { status: 'held', orderId: row.order_id, reason: holdReason ?? 'cancelled' }
  }
  if (row.result === 'duplicate') return { status: 'duplicate' }
  if (row.result === 'credited' && memberId) {
    return { status: 'credited', orderId: row.order_id, memberId, points: row.points }
  }
  return { status: 'pending', orderId: row.order_id, points: row.points }
}

/**
 * Credit this member's unclaimed online orders for `email`: orders banked
 * before they had an account (member_id NULL), and any of their own orders an
 * interrupted delivery left unclaimed. Called whenever a member is provisioned
 * or linked. Each order is claimed and credited under a lock, once
 * (`loyalty_claim_pending_orders`, migration 00032). Returns the points added.
 */
export async function claimPendingOrdersForMember(
  admin: SupabaseClient,
  memberId: string,
  email: string
): Promise<number> {
  const normalized = email.toLowerCase().trim()
  if (!normalized) return 0

  const { data, error } = await admin.rpc('loyalty_claim_pending_orders', {
    p_member_id: memberId,
    p_email: normalized,
  })
  if (error) throw new Error(`loyalty_claim_pending_orders failed: ${error.message}`)
  return (data as number | null) ?? 0
}
