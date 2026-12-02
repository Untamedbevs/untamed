/**
 * Operations alerts: one place for "something went wrong and a person should
 * know". Every alert is logged, stored in `ops_alerts` (migration 00044, shown
 * on /admin/system) and, the first time its dedupe key is seen, emailed to
 * OPS_ALERT_RECIPIENTS (falling back to EMAIL_ALERT_RECIPIENTS).
 *
 * Best-effort by design: reporting a problem must never cause another one, so
 * nothing here throws, and it still logs when the table isn't there yet.
 */

import { createHash } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/email/transport'
import { escapeHtml } from '@/lib/email/blocks'
import { getSiteOrigin } from '@/lib/email/config'
import { settings } from '@/lib/settings'

export type OpsAlertKind = 'error' | 'cron_failure' | 'cron_stale' | 'queue_stuck' | 'order' | 'config' | 'other'
export type OpsSeverity = 'info' | 'warning' | 'critical'

export interface OpsAlert {
  kind: OpsAlertKind
  severity?: OpsSeverity
  /** Where it happened, e.g. 'cron/reconcile-orders'. */
  scope: string
  message: string
  details?: Record<string, unknown>
  /** Repeats with the same key are counted on one row and emailed once. */
  dedupeKey?: string
}

/** `prefix:2026-12-01`, for alerts that should repeat at most once a day. */
export function dayKey(prefix: string, date = new Date()): string {
  return `${prefix}:${date.toISOString().slice(0, 10)}`
}

/** Details safe to store and email: no secrets, bounded size. */
function cleanDetails(details: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!details) return {}
  try {
    const json = JSON.stringify(details, (key, value) =>
      /secret|token|password|authorization|api[_-]?key/i.test(key) ? '[removed]' : value
    )
    return json.length <= 8000 ? JSON.parse(json) : { truncated: json.slice(0, 8000) }
  } catch {
    return { note: 'details could not be serialized' }
  }
}

/** Returns true when the alert was recorded as new (and so notified). */
export async function raiseOpsAlert(alert: OpsAlert): Promise<boolean> {
  const severity = alert.severity || 'warning'
  const details = cleanDetails(alert.details)
  const line = `[ops:${alert.kind}] ${alert.scope}: ${alert.message}`
  if (severity === 'info') console.warn(line, details)
  else console.error(line, details)

  try {
    const admin = createAdminClient()
    const { data, error } = await admin.rpc('ops_record_alert', {
      p_kind: alert.kind,
      p_severity: severity,
      p_scope: alert.scope,
      p_message: alert.message,
      p_details: details,
      p_dedupe_key: alert.dedupeKey ?? null,
    })
    if (error) {
      console.error('[ops] alert not stored:', error.message)
      return false
    }
    const row = (Array.isArray(data) ? data[0] : data) as { alert_id: string; is_new: boolean } | undefined
    if (!row?.is_new) return false

    const to = settings.notify.ops()
    if (to.length === 0) return true
    try {
      const origin = getSiteOrigin()
      await sendEmail({
        to,
        subject: `[Untamed ${severity}] ${alert.message.slice(0, 140)}`,
        html: `<p><strong>${escapeHtml(alert.scope)}</strong></p>
<p>${escapeHtml(alert.message)}</p>
<pre style="font-size:12px;white-space:pre-wrap;">${escapeHtml(JSON.stringify(details, null, 2))}</pre>
<p><a href="${escapeHtml(origin)}/admin/system">Open the system page</a></p>`,
        text: `${alert.scope}\n\n${alert.message}\n\n${JSON.stringify(details, null, 2)}\n\n${origin}/admin/system`,
        stream: 'transactional',
      })
      await admin.from('ops_alerts').update({ notified_at: new Date().toISOString() }).eq('id', row.alert_id)
    } catch (err) {
      console.error('[ops] alert email failed:', err instanceof Error ? err.message : err)
    }
    return true
  } catch (err) {
    console.error('[ops] alert failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * Report an unexpected error. The same error in the same place is emailed
 * once a day; later occurrences only bump the count.
 */
export async function reportError(
  scope: string,
  error: unknown,
  context: Record<string, unknown> = {}
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  const fingerprint = createHash('sha256').update(`${scope}|${message.replace(/[0-9a-f-]{8,}|\d+/gi, '#')}`).digest('hex').slice(0, 16)
  await raiseOpsAlert({
    kind: 'error',
    severity: 'warning',
    scope,
    message: message.slice(0, 500),
    details: {
      ...context,
      stack: error instanceof Error && error.stack ? error.stack.split('\n').slice(0, 8).join('\n') : undefined,
    },
    dedupeKey: dayKey(`error:${scope}:${fingerprint}`),
  })
}
