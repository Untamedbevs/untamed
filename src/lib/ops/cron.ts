/**
 * Wrapper for scheduled jobs: checks the cron secret, records the run in
 * `cron_runs` (migration 00044) and raises an alert when a run fails, so a
 * broken job is visible on /admin/system and in someone's inbox instead of
 * only in Vercel's logs.
 *
 * `CRON_JOBS` is the list the watchdog checks: a job that has not finished
 * successfully within `staleAfterMinutes` raises a "has stopped running" alert.
 */

import { NextResponse } from 'next/server'
import { isCronAuthorized } from '@/lib/auth/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { dayKey, raiseOpsAlert } from '@/lib/ops/alerts'

export interface CronJob {
  /** The name stored in cron_runs.job. */
  job: string
  path: string
  /** From vercel.json, for display. */
  schedule: string
  /** No successful run for this long means the job has stopped. */
  staleAfterMinutes: number
}

/** Keep in step with vercel.json (tests/ops-cron.test.mjs checks that it is). */
export const CRON_JOBS: CronJob[] = [
  { job: 'messaging/process-scheduled', path: '/api/admin/messaging/process-scheduled', schedule: '* * * * *', staleAfterMinutes: 15 },
  { job: 'cron/reconcile-ugc', path: '/api/cron/reconcile-ugc', schedule: '*/2 * * * *', staleAfterMinutes: 20 },
  { job: 'cron/email-flows', path: '/api/cron/email-flows', schedule: '*/10 * * * *', staleAfterMinutes: 45 },
  { job: 'cron/gmail-sync', path: '/api/cron/gmail-sync', schedule: '*/10 * * * *', staleAfterMinutes: 45 },
  { job: 'cron/publish-scheduled', path: '/api/cron/publish-scheduled', schedule: '*/15 * * * *', staleAfterMinutes: 60 },
  { job: 'cron/outreach', path: '/api/cron/outreach', schedule: '*/15 * * * *', staleAfterMinutes: 60 },
  { job: 'cron/ops-watch', path: '/api/cron/ops-watch', schedule: '*/15 * * * *', staleAfterMinutes: 60 },
  { job: 'cron/reconcile-orders', path: '/api/cron/reconcile-orders', schedule: '0 * * * *', staleAfterMinutes: 180 },
  { job: 'cron/email-daily', path: '/api/cron/email-daily', schedule: '0 14 * * *', staleAfterMinutes: 26 * 60 },
]

type CronResult = NextResponse | Record<string, unknown>

async function startRun(job: string): Promise<number | null> {
  try {
    const { data, error } = await createAdminClient().from('cron_runs').insert({ job }).select('id').single()
    if (error) return null
    return (data?.id as number) ?? null
  } catch {
    return null
  }
}

async function finishRun(id: number | null, startedAt: number, ok: boolean, summary: unknown, error: string | null) {
  if (id === null) return
  try {
    await createAdminClient()
      .from('cron_runs')
      .update({
        finished_at: new Date().toISOString(),
        ok,
        duration_ms: Date.now() - startedAt,
        summary: summary && typeof summary === 'object' ? summary : null,
        error: error ? error.slice(0, 2000) : null,
      })
      .eq('id', id)
  } catch {
    // Recording the run must never fail the job.
  }
}

/**
 * Run a scheduled job. The handler returns the JSON to respond with, or a
 * NextResponse; a thrown error or a 5xx response counts as a failed run.
 */
export async function runCron(job: string, request: Request, handler: () => Promise<CronResult>): Promise<NextResponse> {
  if (!isCronAuthorized(request, job)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const startedAt = Date.now()
  const runId = await startRun(job)

  try {
    const result = await handler()
    const response = result instanceof NextResponse ? result : NextResponse.json(result)
    let summary: unknown = null
    try {
      summary = await response.clone().json()
    } catch {
      summary = null
    }
    const failed = response.status >= 500
    await finishRun(runId, startedAt, !failed, summary, failed ? `HTTP ${response.status}` : null)
    if (failed) {
      await raiseOpsAlert({
        kind: 'cron_failure',
        severity: 'warning',
        scope: job,
        message: `Scheduled job ${job} failed (HTTP ${response.status}).`,
        details: { summary },
        dedupeKey: dayKey(`cron_failure:${job}`),
      })
    }
    return response
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await finishRun(runId, startedAt, false, null, message)
    await raiseOpsAlert({
      kind: 'cron_failure',
      severity: 'warning',
      scope: job,
      message: `Scheduled job ${job} failed: ${message.slice(0, 300)}`,
      details: { stack: err instanceof Error ? err.stack?.split('\n').slice(0, 8).join('\n') : undefined },
      dedupeKey: dayKey(`cron_failure:${job}`),
    })
    return NextResponse.json({ error: 'Job failed' }, { status: 500 })
  }
}
