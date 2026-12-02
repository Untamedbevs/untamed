/**
 * The state of the things that run without anyone watching: scheduled jobs,
 * queues and configuration. One function builds the report; it is shown on
 * /admin/system, returned by /api/ops/health, and read by the watchdog cron,
 * which raises an alert for anything that needs a person.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { CRON_JOBS, type CronJob } from '@/lib/ops/cron'
import { isDeployedBuild } from '@/lib/auth/shared-secret'
import { settings } from '@/lib/settings'

export interface CronHealth extends CronJob {
  lastStarted: string | null
  lastSucceeded: string | null
  lastFailed: string | null
  lastError: string | null
  lastDurationMs: number | null
  /** Whether the latest run succeeded (null while it is still running or if none). */
  lastOk: boolean | null
  /** 'ok', 'failing' (the latest run failed), 'stale' (no success within staleAfterMinutes) or 'never' (no run recorded). */
  state: 'ok' | 'failing' | 'stale' | 'never'
}

export interface QueueHealth {
  key: string
  label: string
  count: number
  oldest: string | null
  /** True when the oldest item has waited longer than this queue should take. */
  stuck: boolean
}

export interface ConfigIssue {
  severity: 'critical' | 'warning'
  message: string
}

export interface HealthReport {
  ok: boolean
  generatedAt: string
  /** False while the database has no cron_runs / ops_alerts tables (migration 00044). */
  monitoringInstalled: boolean
  crons: CronHealth[]
  queues: QueueHealth[]
  config: ConfigIssue[]
  openAlerts: number
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

interface QueueCheck {
  key: string
  label: string
  table: string
  filter: [column: string, values: string[]]
  dateColumn: string
  /** Older than this means stuck. */
  stuckAfterMs: number
}

/** Machine queues: things a job should drain on its own. People's queues are in work-queue.ts. */
const QUEUES: QueueCheck[] = [
  { key: 'email_queue', label: 'Emails waiting to send', table: 'scheduled_messages', filter: ['status', ['pending', 'processing']], dateColumn: 'scheduled_for', stuckAfterMs: 26 * HOUR },
  { key: 'posts_publishing', label: 'Posts stuck mid-publish', table: 'scheduled_posts', filter: ['status', ['publishing']], dateColumn: 'updated_at', stuckAfterMs: 2 * HOUR },
  { key: 'posts_overdue', label: 'Scheduled posts past their time', table: 'scheduled_posts', filter: ['status', ['scheduled']], dateColumn: 'scheduled_at', stuckAfterMs: 2 * HOUR },
  { key: 'video_processing', label: 'Videos still processing', table: 'ugc_submission_assets', filter: ['processing_status', ['uploaded', 'processing']], dateColumn: 'created_at', stuckAfterMs: 3 * HOUR },
]

async function cronHealth(admin: SupabaseClient, now: number): Promise<{ crons: CronHealth[]; installed: boolean }> {
  const since = new Date(now - 3 * 24 * HOUR).toISOString()
  const { data, error } = await admin
    .from('cron_runs')
    .select('job, started_at, finished_at, ok, duration_ms, error')
    .gte('started_at', since)
    .order('started_at', { ascending: false })
    .limit(5000)
  const installed = !error
  const runs = (data || []) as Array<{ job: string; started_at: string; finished_at: string | null; ok: boolean | null; duration_ms: number | null; error: string | null }>

  const crons = CRON_JOBS.map((job): CronHealth => {
    const mine = runs.filter((run) => run.job === job.job)
    const latest = mine[0]
    const lastSuccess = mine.find((run) => run.ok === true)
    const lastFailure = mine.find((run) => run.ok === false)
    let state: CronHealth['state'] = 'ok'
    if (!latest) state = 'never'
    else if (!lastSuccess || now - new Date(lastSuccess.started_at).getTime() > job.staleAfterMinutes * MINUTE) state = 'stale'
    else if (latest.ok === false) state = 'failing'
    return {
      ...job,
      lastStarted: latest?.started_at ?? null,
      lastSucceeded: lastSuccess?.started_at ?? null,
      lastFailed: lastFailure?.started_at ?? null,
      lastError: lastFailure?.error ?? null,
      lastDurationMs: lastSuccess?.duration_ms ?? null,
      lastOk: latest ? latest.ok : null,
      state,
    }
  })
  return { crons, installed }
}

async function queueHealth(admin: SupabaseClient, now: number): Promise<QueueHealth[]> {
  return Promise.all(
    QUEUES.map(async (queue): Promise<QueueHealth> => {
      const [column, values] = queue.filter
      // "Overdue" and "waiting" only count items whose time has come.
      const due = new Date(now).toISOString()
      try {
        const [counted, oldest] = await Promise.all([
          admin.from(queue.table).select('id', { count: 'exact', head: true }).in(column, values).lte(queue.dateColumn, due),
          admin.from(queue.table).select(queue.dateColumn).in(column, values).lte(queue.dateColumn, due).order(queue.dateColumn, { ascending: true }).limit(1),
        ])
        const first = (oldest.data as unknown as Array<Record<string, string>> | null)?.[0]?.[queue.dateColumn] ?? null
        const count = counted.error ? 0 : counted.count ?? 0
        return {
          key: queue.key,
          label: queue.label,
          count,
          oldest: first,
          stuck: count > 0 && !!first && now - new Date(first).getTime() > queue.stuckAfterMs,
        }
      } catch {
        return { key: queue.key, label: queue.label, count: 0, oldest: null, stuck: false }
      }
    })
  )
}

/** Settings that are missing or contradict each other. Names only, never values. */
export function configIssues(env: NodeJS.ProcessEnv = process.env): ConfigIssue[] {
  const has = (name: string) => !!env[name]?.trim()
  const issues: ConfigIssue[] = []
  const critical = (message: string) => issues.push({ severity: 'critical', message })
  const warning = (message: string) => issues.push({ severity: 'warning', message })

  if (!has('CRON_SECRET')) {
    warning('CRON_SECRET not set: jobs running in open mode. Anyone can call a scheduled job, but each job runs at most once per slot of its schedule (claimed in the database), so it cannot be made to run early or more often than scheduled. Set CRON_SECRET in Vercel to require Vercel Cron.')
    if (!has('LINK_SIGNING_SECRET')) warning('Neither LINK_SIGNING_SECRET nor CRON_SECRET is set: email links (sign-up confirmation, unsubscribe, preferences) are signed with a key derived from SUPABASE_SERVICE_ROLE_KEY. They work, but would stop working if that key were rotated. Set LINK_SIGNING_SECRET.')
  }
  if (!has('ACCELPAY_WEBHOOK_SECRET')) {
    if (has('ACCELPAY_API_TOKEN')) {
      warning('ACCELPAY_WEBHOOK_SECRET is not set: order deliveries cannot be authenticated, so each one is confirmed with AccelPay before any points are credited, and shipment updates are stored but not applied (statuses come from the hourly reconcile).')
    } else {
      critical('ACCELPAY_WEBHOOK_SECRET and ACCELPAY_API_TOKEN are both unset: order deliveries can be neither authenticated nor confirmed, so they are stored for review and no points are credited.')
    }
  }
  if (!has('ACCELPAY_API_TOKEN')) warning('ACCELPAY_API_TOKEN is not set: the hourly order reconcile cannot run, so a missed webhook is a missed order.')
  if (!has('CE_OPS_SECRET')) warning('CE_OPS_SECRET is not set: /api/ops/health and /api/ops/snapshot answer 503.')
  if (!has('LINK_SIGNING_SECRET') && has('CRON_SECRET')) warning('LINK_SIGNING_SECRET is not set: email links are signed with CRON_SECRET, which then cannot be rotated without breaking links already sent.')
  if (!has('IP_HASH_SECRET')) warning('IP_HASH_SECRET is not set: IP hashes are keyed with CRON_SECRET.')
  if (!has('EMAIL_POSTAL_ADDRESS')) warning('EMAIL_POSTAL_ADDRESS is not set: marketing email carries only the city and ZIP.')
  if (has('NEXT_PUBLIC_TURNSTILE_SITE_KEY') !== has('TURNSTILE_SECRET_KEY')) {
    warning('Only one of NEXT_PUBLIC_TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY is set: the bot check either shows a widget that is never verified, or rejects every submission.')
  }
  if (!has('DECK_SHARE_TOKEN')) warning('DECK_SHARE_TOKEN is not set: /pitch and /briefing open for signed-in staff only.')
  if (settings.notify.ops().length === 0) warning('No alert recipients (OPS_ALERT_RECIPIENTS or EMAIL_ALERT_RECIPIENTS): alerts are stored but emailed to nobody.')
  if (settings.blastStream() === 'marketing' && !has('SES_CONFIGURATION_SET_MARKETING') && env.EMAIL_ALLOW_SMTP_MARKETING !== 'true') {
    critical('EMAIL_BLAST_STREAM is marketing but Amazon SES is not configured: blasts cannot send.')
  }
  // Outside a deployed build most of these are expected to be unset.
  return isDeployedBuild() ? issues : issues.map((issue) => ({ ...issue, severity: 'warning' as const }))
}

export async function buildHealthReport(admin: SupabaseClient, now: number = Date.now()): Promise<HealthReport> {
  const [{ crons, installed }, queues, alerts] = await Promise.all([
    cronHealth(admin, now),
    queueHealth(admin, now),
    admin.from('ops_alerts').select('id', { count: 'exact', head: true }).is('resolved_at', null),
  ])
  const config = configIssues()
  // Before the monitoring tables exist nothing is recorded, so "never ran" says nothing about the jobs.
  const cronProblem = installed && crons.some((cron) => cron.state === 'stale' || cron.state === 'failing')
  return {
    ok: !cronProblem && !queues.some((queue) => queue.stuck) && !config.some((issue) => issue.severity === 'critical'),
    generatedAt: new Date(now).toISOString(),
    monitoringInstalled: installed,
    crons,
    queues,
    config,
    openAlerts: alerts.error ? 0 : alerts.count ?? 0,
  }
}
