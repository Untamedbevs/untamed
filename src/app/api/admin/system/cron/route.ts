import { NextRequest, NextResponse } from 'next/server'
import { resolveStaff } from '@/lib/auth/resolve-staff'
import { CRON_JOBS } from '@/lib/ops/cron'
import { runManually } from '@/lib/ops/cron-manual'
import { logStaffAction } from '@/lib/audit'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

type RouteModule = { GET: (request: NextRequest) => Promise<Response> }

/** Each scheduled job's own handler, run exactly as Vercel Cron runs it. */
const HANDLERS: Record<string, () => Promise<RouteModule>> = {
  'messaging/process-scheduled': () => import('@/app/api/admin/messaging/process-scheduled/route'),
  'cron/reconcile-ugc': () => import('@/app/api/cron/reconcile-ugc/route'),
  'cron/email-flows': () => import('@/app/api/cron/email-flows/route'),
  'cron/gmail-sync': () => import('@/app/api/cron/gmail-sync/route'),
  'cron/publish-scheduled': () => import('@/app/api/cron/publish-scheduled/route'),
  'cron/outreach': () => import('@/app/api/cron/outreach/route'),
  'cron/ops-watch': () => import('@/app/api/cron/ops-watch/route'),
  'cron/reconcile-orders': () => import('@/app/api/cron/reconcile-orders/route'),
  'cron/email-daily': () => import('@/app/api/cron/email-daily/route'),
}

/**
 * Only a request the admin page itself sent: the browser marks it same-origin
 * and its Origin is this site. A form or script on another site cannot make a
 * signed-in developer's browser start a job.
 */
function isSameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  let originHost: string
  try {
    originHost = new URL(origin).host
  } catch {
    return false
  }
  // The host the browser addressed. Next's own idea of its origin can differ
  // behind a proxy or a bind address, so the request's Host headers decide.
  const hosts = [request.headers.get('x-forwarded-host'), request.headers.get('host'), request.nextUrl.host].filter(Boolean)
  if (!hosts.includes(originHost)) return false
  const site = request.headers.get('sec-fetch-site')
  return !site || site === 'same-origin'
}

/**
 * POST /api/admin/system/cron { job }: run one scheduled job now.
 *
 * For the developer role only (super admin), checked here on the server; the
 * button on /admin/system is shown to no one else. The run goes through the
 * job's own handler and the usual cron wrapper, so it is recorded in
 * cron_runs (with who started it) and alerts like any other run. It does not
 * need CRON_SECRET, and it neither checks nor uses up the open-mode schedule
 * slot, so a manual run never stops the scheduled one. Both the start and the
 * outcome go in the staff audit log.
 */
export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const staff = await resolveStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (staff.role !== 'super_admin') return NextResponse.json({ error: 'Only the developer role can run jobs by hand.' }, { status: 403 })

  const body = (await request.json().catch(() => null)) as { job?: unknown } | null
  const job = typeof body?.job === 'string' ? body.job : ''
  const definition = CRON_JOBS.find((entry) => entry.job === job)
  const load = HANDLERS[job]
  if (!definition || !load) return NextResponse.json({ error: 'Unknown job' }, { status: 400 })

  // Logged before the run too, so a run that never finishes still leaves a record.
  await logStaffAction(staff.id, 'cron.run_now', 'cron_job', job)
  const route = await load()
  const startedAt = Date.now()
  const response = await runManually({ staffId: staff.id }, () => route.GET(new NextRequest(new URL(definition.path, request.nextUrl.origin))))
  const summary = await response.clone().json().catch(() => null)
  const result = { ok: response.status < 400, status: response.status, durationMs: Date.now() - startedAt }
  await logStaffAction(staff.id, 'cron.run_now.finished', 'cron_job', job, result)
  return NextResponse.json({ ...result, summary })
}
