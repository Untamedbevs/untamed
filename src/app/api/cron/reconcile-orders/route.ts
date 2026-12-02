import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { accelPayConfigured, fetchSalesInWindow } from '@/lib/shop/accelpay-api'
import { creditOnlineOrder, parseAccelPaySale } from '@/lib/loyalty/orders'
import {
  cancellationUnsettled,
  isCancelledStatus,
  settlePendingCancellations,
  shouldReplaceSaleStatus,
  syncSaleStatus,
} from '@/lib/loyalty/order-status'
import { sweepPendingMetaPurchases } from '@/lib/tracking/order-meta-purchase'
import { lookbackHours } from '@/lib/loyalty/reconcile-window'
import { runCron } from '@/lib/ops/cron'
import { raiseOpsAlert } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

/** Stop starting new work after this long, so the run ends inside maxDuration. */
const TIME_BUDGET_MS = 45_000
/** An order attribution with no order after this long can never count (see lib/tracking/attribution-window.ts). */
const DEAD_ATTRIBUTION_MS = 8 * 24 * 60 * 60 * 1000

/**
 * Safety-net reconciliation, hourly.
 *
 *  1. Pulls recently completed AccelPay sales and credits any the `new_order`
 *     webhook missed. Crediting is idempotent (unique sale id), so re-processing
 *     a recorded sale changes nothing but its status.
 *  2. Pulls recent sales in every status and updates the status of orders we
 *     already have, which is how a cancellation or refund is noticed. It never
 *     credits from this pass: only a completed sale, or the order webhook,
 *     creates an order.
 *  3. Finishes cancellations left half-done (a reversal that failed), sends
 *     any Meta Purchase events still waiting, and clears order attributions
 *     that can no longer belong to an order.
 */
export async function GET(request: NextRequest) {
  return runCron('cron/reconcile-orders', request, async () => {
    const admin = createAdminClient()

    if (!accelPayConfigured()) {
      const metaPurchasesSent = await sweepPendingMetaPurchases(admin)
      return { ok: true, skipped: 'ACCELPAY_API_TOKEN not set', metaPurchasesSent }
    }

    const startedAt = Date.now()
    const outOfTime = () => Date.now() - startedAt > TIME_BUDGET_MS
    const hours = lookbackHours(new URL(request.url).searchParams.get('hours'))
    // AccelPay times are UTC unix seconds.
    const endTime = Math.floor(Date.now() / 1000)
    const startTime = endTime - hours * 3600

    // 1. Credit completed sales the webhook missed. A failed fetch fails the run.
    const completed = await fetchSalesInWindow({ startTime, endTime, saleStatus: 'complete' })

    let credited = 0
    let pending = 0
    let held = 0
    let duplicate = 0
    let skipped = 0
    let notReached = 0

    for (const raw of completed.sales) {
      if (outOfTime()) {
        notReached++
        continue
      }
      const sale = parseAccelPaySale(raw)
      if (!sale) {
        skipped++
        continue
      }
      try {
        const result = await creditOnlineOrder(admin, sale)
        if (result.status === 'credited') credited++
        else if (result.status === 'pending') pending++
        else if (result.status === 'held') held++
        else duplicate++
      } catch (err) {
        console.error('[cron/reconcile-orders] credit failed for sale', sale.saleId, err)
        skipped++
      }
    }

    // 2. Status changes (including cancellations) on orders we already have.
    const statusSync = outOfTime() ? { skipped: 'out of time' } : await syncStatuses(admin, startTime, endTime, outOfTime)

    // 3. Housekeeping.
    const cancellationsSettled = outOfTime() ? 0 : await settleCancellations(admin)
    const metaPurchasesSent = outOfTime() ? 0 : await sweepPendingMetaPurchases(admin)
    const deadAttributionsRemoved = outOfTime() ? 0 : await removeDeadAttributions(admin)

    if (completed.truncated || notReached > 0) {
      await raiseOpsAlert({
        kind: 'cron_failure',
        severity: 'warning',
        scope: 'cron/reconcile-orders',
        message: completed.truncated
          ? 'Order reconciliation could not read every sale in its window (AccelPay returned a full page for a one-minute window).'
          : `Order reconciliation ran out of time with ${notReached} sales left; the next run picks them up.`,
        details: { hours, scanned: completed.sales.length, notReached },
        dedupeKey: `reconcile-incomplete:${new Date().toISOString().slice(0, 10)}`,
      })
    }

    return {
      ok: true,
      hours,
      scanned: completed.sales.length,
      requests: completed.requests,
      truncated: completed.truncated,
      credited,
      pending,
      held,
      duplicate,
      skipped,
      notReached,
      statusSync,
      cancellationsSettled,
      metaPurchasesSent,
      deadAttributionsRemoved,
    }
  })
}

/**
 * Refresh the saved status of known orders from AccelPay's current view of
 * recent sales. Its own failure is reported but never fails the run: step 1
 * (crediting) is what must not be lost.
 */
async function syncStatuses(
  admin: ReturnType<typeof createAdminClient>,
  startTime: number,
  endTime: number,
  outOfTime: () => boolean
): Promise<Record<string, unknown>> {
  try {
    const all = await fetchSalesInWindow({ startTime, endTime })
    const incoming = new Map<number, string>()
    for (const raw of all.sales) {
      const sale = parseAccelPaySale(raw)
      if (sale?.status) incoming.set(sale.saleId, sale.status)
    }
    if (incoming.size === 0) return { scanned: all.sales.length, updated: 0 }

    let updated = 0
    let failed = 0
    const ids = [...incoming.keys()]
    for (let i = 0; i < ids.length && !outOfTime(); i += 200) {
      const { data: orders, error } = await admin
        .from('loyalty_orders')
        .select('id, accelpay_sale_id, status, cancelled_at, points_claimed, points_hold_reason, points_reversed_at')
        .in('accelpay_sale_id', ids.slice(i, i + 200))
      if (error) throw new Error(`order lookup failed: ${error.message}`)
      for (const order of orders || []) {
        const status = incoming.get(order.accelpay_sale_id as number)
        const changed = shouldReplaceSaleStatus(order.status as string | null, status)
        // Until it is settled, not only the first time it is seen.
        const cancelled = isCancelledStatus(status) && cancellationUnsettled(order)
        if (!changed && !cancelled) continue
        try {
          await syncSaleStatus(admin, order.id as string, status)
          updated++
        } catch (err) {
          console.error('[cron/reconcile-orders] status sync failed for sale', order.accelpay_sale_id, err)
          failed++
        }
      }
    }
    return { scanned: all.sales.length, updated, failed }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await raiseOpsAlert({
      kind: 'cron_failure',
      severity: 'warning',
      scope: 'cron/reconcile-orders',
      message: `Order status sync failed, so cancellations and refunds are not being noticed: ${message.slice(0, 200)}`,
      dedupeKey: `reconcile-status-sync:${new Date().toISOString().slice(0, 10)}`,
    })
    return { error: message.slice(0, 200) }
  }
}

/** Finish half-done cancellations. Never fails the run; a failure is retried next hour. */
async function settleCancellations(admin: ReturnType<typeof createAdminClient>): Promise<number> {
  try {
    return await settlePendingCancellations(admin)
  } catch (err) {
    console.error('[cron/reconcile-orders] pending cancellations not settled:', err)
    return 0
  }
}

/**
 * Remove order attributions that never got an order. One posted for a sale id
 * that no order arrived for within DEAD_ATTRIBUTION_MS can never count, and
 * left in place it would block the real buyer's post if that id is ever used.
 */
async function removeDeadAttributions(admin: ReturnType<typeof createAdminClient>): Promise<number> {
  try {
    const cutoff = new Date(Date.now() - DEAD_ATTRIBUTION_MS).toISOString()
    const { data: old, error } = await admin
      .from('loyalty_order_attributions')
      .select('id, accelpay_sale_id')
      .eq('attribution_applied', false)
      .lt('created_at', cutoff)
      .limit(200)
    if (error || !old || old.length === 0) return 0

    const { data: orders, error: orderError } = await admin
      .from('loyalty_orders')
      .select('accelpay_sale_id')
      .in('accelpay_sale_id', old.map((row) => row.accelpay_sale_id))
    if (orderError) return 0
    const withOrder = new Set((orders || []).map((order) => order.accelpay_sale_id))
    const dead = old.filter((row) => !withOrder.has(row.accelpay_sale_id)).map((row) => row.id)
    if (dead.length === 0) return 0

    const { error: deleteError } = await admin.from('loyalty_order_attributions').delete().in('id', dead)
    return deleteError ? 0 : dead.length
  } catch (err) {
    console.error('[cron/reconcile-orders] attribution cleanup failed:', err)
    return 0
  }
}
