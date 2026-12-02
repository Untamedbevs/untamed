/**
 * Meta Conversions API Purchase for AccelPay orders.
 *
 * Checkout happens inside the AccelPay iframe, so there is no confirmation page
 * for the browser Pixel; this server event is the only Purchase signal. Its
 * match quality depends on two halves arriving from different places:
 *   - the `loyalty_orders` row (order webhook / reconcile cron): value + buyer
 *     contact details
 *   - the `loyalty_order_attributions` row (`bc-sale` in the browser): _fbp,
 *     _fbc, IP, user agent
 * Called from both paths; it sends once both are present. The reconcile cron
 * sweeps orders whose browser half never arrived and sends them without it.
 *
 * Sending is claimed with a lease (meta_purchase_claimed_at, migration
 * 00052), and meta_purchase_sent_at is written only once the outcome is
 * final. A send that fails, throws or is cut off releases or outlives its
 * lease, and the sweep sends it again. It used to be marked sent before it was
 * sent, so those orders were never retried. Meta de-duplicates on the event
 * id, so a retry of an event that did arrive is not counted twice.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { AccelPayJson } from '@/lib/shop/accelpay-json'
import { isMetaCapiConfigured, sendMetaCapiEvent } from '@/lib/tracking/meta-capi'
import { attributionBelongsToOrder } from '@/lib/tracking/attribution-window'

const MAX_EVENT_AGE_SECONDS = 7 * 86400 - 3600
/** How long one sender may hold an order before another may take it over. */
const LEASE_MS = 10 * 60 * 1000
const ORDER_FIELDS = 'total_cents, pack_count, email, created_at, raw_payload'

/**
 * What became of one order's Purchase event on this call.
 *   sent      Meta accepted it.
 *   closed    It will never be sent (too old for Meta, or no order value).
 *   waiting   Not sent yet: no order row, no browser half yet, already being
 *             sent, or Meta refused it. It stays eligible.
 *   done      Already settled by an earlier call.
 *   off       Meta is not configured.
 */
export type MetaPurchaseOutcome = 'sent' | 'closed' | 'waiting' | 'done' | 'off'

type OrderRow = Record<string, unknown>

/** Column or table not there yet (migration 00052 not applied). */
function isMissingColumn(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return error.code === '42703' || error.code === 'PGRST204' || /meta_purchase_(claimed_at|result)/.test(error.message || '')
}

interface BrowserContext {
  fbp: string | null
  fbc: string | null
  client_ip: string | null
  client_user_agent: string | null
  event_source_url: string | null
}

function str(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const t = String(value).trim()
  return t.length ? t : null
}

export async function sendOrderPurchaseToMeta(
  admin: SupabaseClient,
  accelPaySaleId: number,
  options: { requireBrowserContext?: boolean } = {}
): Promise<MetaPurchaseOutcome> {
  if (!accelPaySaleId || !isMetaCapiConfigured()) return 'off'

  let leased = false
  let legacy = false
  try {
    const { data: attached } = await admin
      .from('loyalty_order_attributions')
      .select('fbp, fbc, client_ip, client_user_agent, event_source_url, created_at')
      .eq('accelpay_sale_id', accelPaySaleId)
      .maybeSingle<BrowserContext & { created_at: string | null }>()

    let browser: BrowserContext | null = attached
    if (attached) {
      const { data: saved } = await admin
        .from('loyalty_orders')
        .select('created_at, raw_payload')
        .eq('accelpay_sale_id', accelPaySaleId)
        .maybeSingle()
      if (!saved) return 'waiting' // Order not created yet; nothing to send.
      // Browser fields attached long before this sale aren't the buyer's, so
      // they count as no browser context at all.
      if (!attributionBelongsToOrder(attached.created_at, saved)) browser = null
    }

    const hasBrowserContext = Boolean(browser?.client_ip || browser?.client_user_agent)
    if (options.requireBrowserContext && !hasBrowserContext) return 'waiting'

    // Take the lease: only one caller sends, and only while no final outcome
    // is recorded. A lease older than LEASE_MS belonged to a sender that died.
    const now = new Date()
    const claim = await admin
      .from('loyalty_orders')
      .update({ meta_purchase_claimed_at: now.toISOString() })
      .eq('accelpay_sale_id', accelPaySaleId)
      .is('meta_purchase_sent_at', null)
      .or(`meta_purchase_claimed_at.is.null,meta_purchase_claimed_at.lt.${new Date(now.getTime() - LEASE_MS).toISOString()}`)
      .select(ORDER_FIELDS)
      .maybeSingle()

    let order = claim.data as OrderRow | null
    if (claim.error && isMissingColumn(claim.error)) {
      // Before migration 00052: the one column is both claim and record, as
      // it always was. Every failure path below releases it.
      legacy = true
      const old = await admin
        .from('loyalty_orders')
        .update({ meta_purchase_sent_at: now.toISOString() })
        .eq('accelpay_sale_id', accelPaySaleId)
        .is('meta_purchase_sent_at', null)
        .select(ORDER_FIELDS)
        .maybeSingle()
      if (old.error) throw new Error(`could not claim the order: ${old.error.message}`)
      order = old.data as OrderRow | null
    } else if (claim.error) {
      throw new Error(`could not claim the order: ${claim.error.message}`)
    }
    if (!order) return 'done' // Not created yet, already settled, or being sent right now.
    leased = true

    const raw = (order.raw_payload ?? {}) as AccelPayJson
    const buyer = (raw.buyerDetail ?? raw.shippingDetail ?? {}) as Record<string, unknown>
    const shipping = (raw.shippingDetail ?? {}) as Record<string, unknown>

    const createdAt = Number(raw.createdAt)
    const eventTime = Number.isFinite(createdAt) && createdAt > 0
      ? Math.floor(createdAt)
      : Math.floor(new Date(order.created_at as string).getTime() / 1000)
    // Meta refuses events older than 7 days, and a sale with no value is not a
    // purchase to report. Both are final: closed, with the reason.
    if (Date.now() / 1000 - eventTime > MAX_EVENT_AGE_SECONDS) {
      await settle(admin, accelPaySaleId, 'too_old', legacy)
      leased = false
      return 'closed'
    }
    const totalCents = Number(order.total_cents) || 0
    if (totalCents <= 0) {
      await settle(admin, accelPaySaleId, 'no_value', legacy)
      leased = false
      return 'closed'
    }

    const [firstName, ...rest] = (str(buyer.name) ?? str(shipping.name) ?? '').split(/\s+/)

    const result = await sendMetaCapiEvent({
      eventName: 'Purchase',
      // Stable per sale: Meta counts a repeat of this id once.
      eventId: `purchase:${accelPaySaleId}`,
      eventTime,
      eventSourceUrl: browser?.event_source_url || 'https://untamedbeverages.com/shop',
      userData: {
        email: str(buyer.email) ?? str(order.email),
        phone: str(buyer.phone) ?? str(shipping.phone),
        firstName: firstName || null,
        lastName: rest.join(' ') || null,
        city: str(buyer.city) ?? str(shipping.city),
        state: str(buyer.province) ?? str(shipping.province),
        zip: str(buyer.zip) ?? str(shipping.zip),
        country: str(buyer.country) ?? str(shipping.country),
        externalId: str(raw.customerId),
        fbp: browser?.fbp ?? null,
        fbc: browser?.fbc ?? null,
        clientIpAddress: browser?.client_ip ?? null,
        clientUserAgent: browser?.client_user_agent ?? null,
      },
      customData: {
        value: totalCents / 100,
        currency: 'USD',
        content_type: 'product',
        num_items: Number(order.pack_count) || undefined,
        order_id: String(accelPaySaleId),
      },
    })

    if (!result.ok) {
      // Refused, failed or not configured after all: give the order back.
      await release(admin, accelPaySaleId, legacy)
      leased = false
      return 'waiting'
    }

    await settle(admin, accelPaySaleId, 'sent', legacy)
    leased = false
    return 'sent'
  } catch (err) {
    console.error('[sendOrderPurchaseToMeta] failed for sale', accelPaySaleId, err instanceof Error ? err.message : err)
    // A thrown send (a timeout, a network error) used to leave the order
    // marked sent. Give it back so the sweep tries again.
    if (leased) await release(admin, accelPaySaleId, legacy).catch(() => {})
    return 'waiting'
  }
}

/** Record the final outcome; the order is never picked up again. */
async function settle(admin: SupabaseClient, accelPaySaleId: number, result: 'sent' | 'too_old' | 'no_value', legacy: boolean) {
  if (legacy) return // The claim already wrote meta_purchase_sent_at.
  const { error } = await admin
    .from('loyalty_orders')
    .update({ meta_purchase_sent_at: new Date().toISOString(), meta_purchase_result: result })
    .eq('accelpay_sale_id', accelPaySaleId)
  // If this write is lost the lease expires and the event is sent once more,
  // which Meta de-duplicates; say so rather than hide it.
  if (error) console.error('[sendOrderPurchaseToMeta] could not record the outcome for sale', accelPaySaleId, error.message)
}

/** Give the order back for another attempt. */
async function release(admin: SupabaseClient, accelPaySaleId: number, legacy: boolean) {
  const { error } = await admin
    .from('loyalty_orders')
    .update(legacy ? { meta_purchase_sent_at: null } : { meta_purchase_claimed_at: null })
    .eq('accelpay_sale_id', accelPaySaleId)
  if (error) console.error('[sendOrderPurchaseToMeta] could not release sale', accelPaySaleId, error.message)
}

/**
 * Send Purchases for recent orders whose browser half never arrived, or whose
 * earlier attempt failed. Returns how many Meta accepted on this run (it used
 * to return how many orders it looked at).
 */
export async function sweepPendingMetaPurchases(admin: SupabaseClient): Promise<number> {
  if (!isMetaCapiConfigured()) return 0
  const now = Date.now()
  const { data, error } = await admin
    .from('loyalty_orders')
    .select('accelpay_sale_id')
    .is('meta_purchase_sent_at', null)
    .lt('created_at', new Date(now - 10 * 60 * 1000).toISOString())
    .gt('created_at', new Date(now - 6 * 86400 * 1000).toISOString())
    .limit(100)
  if (error) {
    console.error('[sweepPendingMetaPurchases] lookup failed:', error.message)
    return 0
  }

  let sent = 0
  for (const row of data ?? []) {
    if ((await sendOrderPurchaseToMeta(admin, Number(row.accelpay_sale_id))) === 'sent') sent++
  }
  return sent
}
