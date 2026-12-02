/**
 * Wrapper for scheduled jobs: decides whether the call may run the job,
 * records the run in `cron_runs` (migration 00044) and raises an alert when a
 * run fails, so a broken job is visible on /admin/system and in someone's
 * inbox instead of only in Vercel's logs.
 *
 * Who may run a job (lib/auth/cron-auth.ts):
 *   - a call carrying CRON_SECRET (Vercel Cron), as always;
 *   - a super admin pressing "Run now" in the admin (lib/ops/cron-manual.ts);
 *   - when CRON_SECRET is not set in production, any call, but only when the
 *     job is due. That is decided in the database from the job's last
 *     successful run and its `minIntervalSeconds`, so a call that is not from
 *     the schedule can at most stand in for the scheduled one.
 *
 * `CRON_JOBS` is the list the watchdog checks: a job that has not finished
 * successfully within `staleAfterMinutes` raises a "has stopped running" alert.
 */

import { NextResponse } from 'next/server'
import { cronAccess } from '@/lib/auth/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { dayKey, raiseOpsAlert } from '@/lib/ops/alerts'
import { currentManualRun } from '@/lib/ops/cron-manual'
import { takeRateLimit } from '@/lib/security/rate-limit'

export interface CronJob {
  /** The name stored in cron_runs.job. */
  job: string
  path: string
  /** From vercel.json, for display. */
  schedule: string
  /** No successful run for this long means the job has stopped. */
  staleAfterMinutes: number
  /**
   * The least time between two runs when calls are not authenticated
   * (CRON_SECRET unset). A little under the schedule's period, so the
   * scheduled call itself is never refused for arriving a few seconds early.
   */
  minIntervalSeconds: number
  /** Every route allows 60 s; an unreported run blocks the next open-mode run for this long. */
  maxRunSeconds: number
}

/** Keep in step with vercel.json (tests/ops.test.mjs checks that it is). */
export const CRON_JOBS: CronJob[] = [
  { job: 'messaging/process-scheduled', path: '/api/admin/messaging/process-scheduled', schedule: '* * * * *', staleAfterMinutes: 15, minIntervalSeconds: 45, maxRunSeconds: 90 },
  { job: 'cron/reconcile-ugc', path: '/api/cron/reconcile-ugc', schedule: '*/2 * * * *', staleAfterMinutes: 20, minIntervalSeconds: 100, maxRunSeconds: 90 },
  { job: 'cron/email-flows', path: '/api/cron/email-flows', schedule: '*/10 * * * *', staleAfterMinutes: 45, minIntervalSeconds: 540, maxRunSeconds: 90 },
  { job: 'cron/gmail-sync', path: '/api/cron/gmail-sync', schedule: '*/10 * * * *', staleAfterMinutes: 45, minIntervalSeconds: 540, maxRunSeconds: 90 },
  { job: 'cron/publish-scheduled', path: '/api/cron/publish-scheduled', schedule: '*/15 * * * *', staleAfterMinutes: 60, minIntervalSeconds: 840, maxRunSeconds: 90 },
  { job: 'cron/outreach', path: '/api/cron/outreach', schedule: '*/15 * * * *', staleAfterMinutes: 60, minIntervalSeconds: 840, maxRunSeconds: 90 },
  { job: 'cron/ops-watch', path: '/api/cron/ops-watch', schedule: '*/15 * * * *', staleAfterMinutes: 60, minIntervalSeconds: 840, maxRunSeconds: 90 },
  { job: 'cron/reconcile-orders', path: '/api/cron/reconcile-orders', schedule: '0 * * * *', staleAfterMinutes: 180, minIntervalSeconds: 3300, maxRunSeconds: 90 },
  { job: 'cron/email-daily', path: '/api/cron/email-daily', schedule: '0 14 * * *', staleAfterMinutes: 26 * 60, minIntervalSeconds: 23 * 3600, maxRunSeconds: 90 },
]

/** The schedule's period in seconds, for the simple patterns vercel.json uses. */
export function schedulePeriodSeconds(schedule: string): number {
  const [minute, hour] = schedule.trim().split(/\s+/)
  if (minute === '*') return 60
  const everyN = /^\*\/(\d+)$/.exec(minute)
  if (everyN) return Number(everyN[1]) * 60
  if (hour === '*') return 3600
  return 86400
}

/** What an unauthenticated call learns: that it was received, nothing about the job. */
const OPEN_NOT_DUE = { ok: true, ran: false }

type OpenClaim =
  /** Due, and recorded as started (the id is the cron_runs row), or gated another way (no row yet). */
  | { due: true; runId: number | null }
  | { due: false }
  /** The database could not be asked, so the interval cannot be enforced. */
  | { due: 'unknown' }

/**
 * Decide in the database whether an unauthenticated call may start this job.
 * Uses cron_claim_run (migration 00054). Before that migration is applied it
 * falls back to the shared rate limiter, which has been live since 00042: one
 * run per interval, counted per attempt rather than from the last success.
 */
async function claimOpenRun(definition: CronJob): Promise<OpenClaim> {
  try {
    const { data, error } = await createAdminClient().rpc('cron_claim_run', {
      p_job: definition.job,
      p_min_interval_seconds: definition.minIntervalSeconds,
      p_running_grace_seconds: definition.maxRunSeconds,
    })
    if (!error) return data === null || data === undefined ? { due: false } : { due: true, runId: Number(data) }
    if (error.code !== 'PGRST202' && error.code !== '42883' && error.code !== '42P01') return { due: 'unknown' }
  } catch {
    return { due: 'unknown' }
  }
  const allowed = await takeRateLimit(
    { bucket: 'cron:open', limit: 1, windowSeconds: definition.minIntervalSeconds },
    definition.job
  )
  return allowed ? { due: true, runId: null } : { due: false }
}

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
  const manual = currentManualRun()
  const access = manual ? 'manual' : cronAccess(request)
  if (access === 'denied') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let claimedRunId: number | null | undefined
  if (access === 'open') {
    const definition = CRON_JOBS.find((entry) => entry.job === job)
    // An unknown job has no interval to hold it to, and a query string could
    // steer a job (a lookback window, say): neither is accepted unauthenticated.
    if (!definition || new URL(request.url).search) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const claim = await claimOpenRun(definition)
    if (claim.due === 'unknown') {
      // Not able to enforce the interval: do not run.
      return NextResponse.json({ error: 'Unavailable' }, { status: 503 })
    }
    if (!claim.due) return NextResponse.json(OPEN_NOT_DUE)
    claimedRunId = claim.runId
  }

  const startedAt = Date.now()
  const runId = claimedRunId ?? (await startRun(job))
  /** An unauthenticated caller is told only whether the job ran, never its details. */
  const respond = (response: NextResponse) =>
    access === 'open' ? NextResponse.json({ ok: response.status < 500, ran: true }, { status: response.status < 500 ? 200 : 500 }) : response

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
    if (manual && summary && typeof summary === 'object') (summary as Record<string, unknown>).startedBy = `staff:${manual.staffId}`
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
    return respond(response)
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
    return respond(NextResponse.json({ error: 'Job failed' }, { status: 500 }))
  }
}
