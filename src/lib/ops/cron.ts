/**
 * Wrapper for scheduled jobs: decides whether the call may run the job,
 * records the run in `cron_runs` (migration 00044) and raises an alert when a
 * run fails, so a broken job is visible on /admin/system and in someone's
 * inbox instead of only in Vercel's logs.
 *
 * Who may run a job (lib/auth/cron-auth.ts):
 *   - a call carrying CRON_SECRET (Vercel Cron), as always;
 *   - a super admin pressing "Run now" in the admin (lib/ops/cron-manual.ts);
 *   - when CRON_SECRET is not set in production, any call, but each job runs
 *     at most once per slot of its own schedule. The slot is worked out from
 *     the job's cron expression and claimed in Postgres (cron_claim_slot,
 *     migration 00054), so a call can only claim a slot whose time has come:
 *     an early call finds the last slot already used and does nothing, and
 *     Vercel's scheduled call still runs the job on time.
 *
 * `CRON_JOBS` is the list the watchdog checks: a job that has not finished
 * successfully within `staleAfterMinutes` raises a "has stopped running" alert.
 */

import { NextResponse } from 'next/server'
import { cronAccess } from '@/lib/auth/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { dayKey, raiseOpsAlert } from '@/lib/ops/alerts'
import { currentManualRun } from '@/lib/ops/cron-manual'

export interface CronJob {
  /** The name stored in cron_runs.job. */
  job: string
  path: string
  /** From vercel.json, for display. */
  schedule: string
  /** No successful run for this long means the job has stopped. */
  staleAfterMinutes: number
  /** Every route allows 60 s; an unreported run holds its slot for this long. */
  maxRunSeconds: number
}

/** Keep in step with vercel.json (tests/ops.test.mjs checks that it is). */
export const CRON_JOBS: CronJob[] = [
  { job: 'messaging/process-scheduled', path: '/api/admin/messaging/process-scheduled', schedule: '* * * * *', staleAfterMinutes: 15, maxRunSeconds: 90 },
  { job: 'cron/reconcile-ugc', path: '/api/cron/reconcile-ugc', schedule: '*/2 * * * *', staleAfterMinutes: 20, maxRunSeconds: 90 },
  { job: 'cron/email-flows', path: '/api/cron/email-flows', schedule: '*/10 * * * *', staleAfterMinutes: 45, maxRunSeconds: 90 },
  { job: 'cron/gmail-sync', path: '/api/cron/gmail-sync', schedule: '*/10 * * * *', staleAfterMinutes: 45, maxRunSeconds: 90 },
  { job: 'cron/publish-scheduled', path: '/api/cron/publish-scheduled', schedule: '*/15 * * * *', staleAfterMinutes: 60, maxRunSeconds: 90 },
  { job: 'cron/outreach', path: '/api/cron/outreach', schedule: '*/15 * * * *', staleAfterMinutes: 60, maxRunSeconds: 90 },
  { job: 'cron/ops-watch', path: '/api/cron/ops-watch', schedule: '*/15 * * * *', staleAfterMinutes: 60, maxRunSeconds: 90 },
  { job: 'cron/reconcile-orders', path: '/api/cron/reconcile-orders', schedule: '0 * * * *', staleAfterMinutes: 180, maxRunSeconds: 90 },
  { job: 'cron/email-daily', path: '/api/cron/email-daily', schedule: '0 14 * * *', staleAfterMinutes: 26 * 60, maxRunSeconds: 90 },
]

/** Runs allowed in one slot when the earlier ones failed or were cut off. */
export const MAX_ATTEMPTS_PER_SLOT = 3

/**
 * A schedule as slots: one every `periodSeconds`, starting `offsetSeconds`
 * after the period boundary (UTC, as Vercel Cron runs). Covers the forms
 * vercel.json uses: every minute, every N minutes (N dividing 60), at a given
 * minute every hour, and at a given time every day. Anything else throws, so
 * a new schedule cannot silently get the wrong slots (a test parses them all).
 */
export interface ScheduleSlots {
  periodSeconds: number
  offsetSeconds: number
}

export function scheduleSlots(schedule: string): ScheduleSlots {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error(`unsupported cron schedule: ${schedule}`)
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields
  if (dayOfMonth !== '*' || month !== '*' || dayOfWeek !== '*') throw new Error(`unsupported cron schedule: ${schedule}`)
  const number = (value: string, max: number) => (/^\d+$/.test(value) && Number(value) <= max ? Number(value) : null)

  if (hour === '*') {
    if (minute === '*') return { periodSeconds: 60, offsetSeconds: 0 }
    const every = /^\*\/(\d+)$/.exec(minute)
    if (every && Number(every[1]) >= 1 && 60 % Number(every[1]) === 0) return { periodSeconds: Number(every[1]) * 60, offsetSeconds: 0 }
    const at = number(minute, 59)
    if (at !== null) return { periodSeconds: 3600, offsetSeconds: at * 60 }
  } else {
    const h = number(hour, 23)
    const m = number(minute, 59)
    if (h !== null && m !== null) return { periodSeconds: 86400, offsetSeconds: h * 3600 + m * 60 }
  }
  throw new Error(`unsupported cron schedule: ${schedule}`)
}

/** The start of the slot `at` falls in. */
export function slotStart(slots: ScheduleSlots, at: number): Date {
  const seconds = Math.floor((at / 1000 - slots.offsetSeconds) / slots.periodSeconds) * slots.periodSeconds + slots.offsetSeconds
  return new Date(seconds * 1000)
}

/** What an unauthenticated call learns: that it was received, nothing about the job. */
const OPEN_NOT_DUE = { ok: true, ran: false }

type OpenClaim =
  /** This call holds the current slot. `runId` is the cron_runs row it was recorded in (null on the fallback). */
  | { claimed: true; runId: number | null }
  | { claimed: false }
  /** The shared guard could not be asked, so a run cannot be bounded: refuse. */
  | { claimed: 'unavailable' }

const MISSING_FUNCTION = new Set(['PGRST202', '42883'])

/**
 * Claim the current slot of this job's schedule for an unauthenticated call.
 *
 * Uses cron_claim_slot (migration 00054), which takes the time from the
 * database. Before that migration is applied the shared rate limiter
 * (rate_limit_take, live since 00042) stands in: one run per slot, keyed by
 * the slot's start, with no retries. If neither can be asked, nothing runs.
 */
async function claimOpenSlot(definition: CronJob): Promise<OpenClaim> {
  const slots = scheduleSlots(definition.schedule)
  const admin = createAdminClient()
  try {
    const { data, error } = await admin.rpc('cron_claim_slot', {
      p_job: definition.job,
      p_period_seconds: slots.periodSeconds,
      p_offset_seconds: slots.offsetSeconds,
      p_max_attempts: MAX_ATTEMPTS_PER_SLOT,
      p_running_grace_seconds: definition.maxRunSeconds,
    })
    if (!error) return data === null || data === undefined ? { claimed: false } : { claimed: true, runId: Number(data) }
    if (!MISSING_FUNCTION.has(error.code ?? '')) return { claimed: 'unavailable' }

    const slot = slotStart(slots, Date.now()).toISOString()
    const fallback = await admin.rpc('rate_limit_take', {
      p_bucket: 'cron:slot',
      p_key: `${definition.job}@${slot}`,
      p_limit: 1,
      p_window_seconds: slots.periodSeconds,
    })
    if (fallback.error) return { claimed: 'unavailable' }
    return fallback.data === false ? { claimed: false } : { claimed: true, runId: null }
  } catch {
    return { claimed: 'unavailable' }
  }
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
    // An unknown job has no schedule to hold it to, and a query string could
    // steer a job (a lookback window, say): neither is accepted unauthenticated.
    if (!definition || new URL(request.url).search) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const claim = await claimOpenSlot(definition)
    if (claim.claimed === 'unavailable') {
      // The shared guard cannot be asked, so a run could not be bounded: do not run.
      return NextResponse.json({ error: 'Unavailable' }, { status: 503 })
    }
    if (!claim.claimed) return NextResponse.json(OPEN_NOT_DUE)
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
