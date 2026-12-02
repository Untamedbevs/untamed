/**
 * Raw capture of incoming AccelPay webhook payloads.
 *
 * Stores the full body in `webhook_events` so we can inspect exactly what
 * AccelPay sends per event type, and replay it if processing had a bug. Never
 * throws (capture must not break order processing); returns whether the
 * payload was stored, so a caller that depends on the stored copy can tell.
 *
 * Only a one-line summary goes to the logs: payloads carry buyers' names,
 * emails and addresses, which don't belong in log storage.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { AccelPayJson } from '@/lib/shop/accelpay-json'

function num(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Pull a best-effort event/action label and sale id out of any shape. */
function extract(body: unknown): { eventType: string | null; saleId: number | null } {
  if (!body || typeof body !== 'object') return { eventType: null, saleId: null }
  const b = body as AccelPayJson
  const root = b.data ?? b.payload ?? b
  const sale = root?.sale ?? root?.order ?? root?.payload ?? root

  const eventType =
    (typeof b.event === 'string' && b.event) ||
    (typeof b.action === 'string' && b.action) ||
    (typeof b.type === 'string' && b.type) ||
    (typeof root?.event === 'string' && root.event) ||
    (typeof root?.status === 'string' && root.status) ||
    null

  const saleId =
    num(sale?.id) ?? num(root?.id) ?? num(b.id) ?? num(b.saleId)

  return { eventType, saleId }
}

export async function captureWebhookEvent(
  admin: SupabaseClient,
  source: string,
  body: unknown
): Promise<boolean> {
  try {
    const { eventType, saleId } = extract(body)
    console.log(`[webhooks/${source}] received event=${eventType ?? 'unknown'} sale=${saleId ?? 'unknown'}`)
    const { error } = await admin.from('webhook_events').insert({
      source,
      event_type: eventType,
      accelpay_sale_id: saleId,
      payload: body ?? null,
    })
    if (error) {
      console.error(`[webhooks/${source}] payload not stored:`, error.message)
      return false
    }
    return true
  } catch (err) {
    console.error(`[webhooks/${source}] payload not stored:`, err instanceof Error ? err.message : err)
    return false
  }
}
