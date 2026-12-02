import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveAdmin } from '@/lib/auth/resolve-staff'
import { buildHealthReport } from '@/lib/ops/health'
import { logStaffAction } from '@/lib/audit'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/system: job health, queues, configuration and alerts.
 * Admins only: it shows which settings are missing.
 */
export async function GET() {
  const staff = await resolveAdmin()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const admin = createAdminClient()
  const [report, alerts] = await Promise.all([
    buildHealthReport(admin),
    admin
      .from('ops_alerts')
      .select('id, kind, severity, scope, message, details, occurrences, last_seen_at, notified_at, resolved_at, created_at')
      .order('resolved_at', { ascending: true, nullsFirst: true })
      .order('last_seen_at', { ascending: false })
      .limit(100),
  ])

  return NextResponse.json({
    report,
    alerts: alerts.error ? [] : alerts.data || [],
    // "Run now" is for the developer role only (POST /api/admin/system/cron checks it again).
    canRunJobs: staff.role === 'super_admin',
  })
}

const resolveSchema = z.object({ alertId: z.string().uuid(), resolved: z.boolean() })

/** PATCH /api/admin/system { alertId, resolved }: mark an alert dealt with (or reopen it). */
export async function PATCH(request: NextRequest) {
  const staff = await resolveAdmin()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const parsed = resolveSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const { alertId, resolved } = parsed.data
  const { data, error } = await createAdminClient()
    .from('ops_alerts')
    .update({ resolved_at: resolved ? new Date().toISOString() : null, resolved_by: resolved ? staff.id : null })
    .eq('id', alertId)
    .select('id')
    .maybeSingle()
  if (error) return NextResponse.json({ error: 'Could not update the alert' }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'Alert not found' }, { status: 404 })

  await logStaffAction(staff.id, resolved ? 'ops_alert.resolve' : 'ops_alert.reopen', 'ops_alert', alertId)
  return NextResponse.json({ ok: true })
}
