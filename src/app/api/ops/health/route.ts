import { NextResponse } from 'next/server'
import { authorizeOps } from '@/lib/ops/auth'
import { buildUntamedSnapshot } from '@/lib/ops/snapshot'
import { buildHealthReport } from '@/lib/ops/health'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'

/**
 * GET /api/ops/health (CE_OPS_SECRET)
 *
 * The business snapshot's own health, plus the state of every scheduled job,
 * machine queue and required setting. 200 when everything is healthy, 503
 * when something needs a person, so an uptime monitor can watch it.
 */
export async function GET(request: Request) {
  const denied = authorizeOps(request)
  if (denied) return denied
  try {
    const [snapshot, system] = await Promise.all([buildUntamedSnapshot(), buildHealthReport(createAdminClient())])
    const ok = snapshot.health.ok && system.ok
    return NextResponse.json({ ...snapshot.health, ok, system }, { status: ok ? 200 : 503 })
  } catch (err) {
    console.error('[ops/health] failed:', err)
    return NextResponse.json({ ok: false, notes: ['Health check failed'] }, { status: 500 })
  }
}
