import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runCron } from '@/lib/ops/cron'
import { buildHealthReport } from '@/lib/ops/health'
import { dayKey, raiseOpsAlert } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The watchdog, every 15 minutes. A failed job alerts on its own (runCron);
 * this catches what a failing job cannot report: a job that has stopped
 * running, a queue nothing is draining, and settings that are missing. Each
 * problem alerts once a day. It also trims the run history.
 */
export async function GET(request: NextRequest) {
  return runCron('cron/ops-watch', request, async () => {
    const admin = createAdminClient()
    const report = await buildHealthReport(admin)
    let raised = 0

    if (report.monitoringInstalled) {
      for (const cron of report.crons) {
        // 'never' right after this ships just means the job has not had its first run yet.
        if (cron.state !== 'stale' || cron.job === 'cron/ops-watch') continue
        const isNew = await raiseOpsAlert({
          kind: 'cron_stale',
          severity: 'critical',
          scope: cron.job,
          message: `Scheduled job ${cron.job} has not finished successfully in over ${cron.staleAfterMinutes} minutes. Check Vercel's cron and function logs.`,
          details: { schedule: cron.schedule, lastSucceeded: cron.lastSucceeded, lastFailed: cron.lastFailed, lastError: cron.lastError },
          dedupeKey: dayKey(`cron_stale:${cron.job}`),
        })
        if (isNew) raised++
      }
    }

    for (const queue of report.queues.filter((q) => q.stuck)) {
      const isNew = await raiseOpsAlert({
        kind: 'queue_stuck',
        severity: 'warning',
        scope: queue.key,
        message: `${queue.label}: ${queue.count} waiting, the oldest since ${queue.oldest}.`,
        details: { count: queue.count, oldest: queue.oldest },
        dedupeKey: dayKey(`queue_stuck:${queue.key}`),
      })
      if (isNew) raised++
    }

    for (const issue of report.config.filter((c) => c.severity === 'critical')) {
      const isNew = await raiseOpsAlert({
        kind: 'config',
        severity: 'critical',
        scope: 'configuration',
        message: issue.message,
        dedupeKey: dayKey(`config:${issue.message.slice(0, 60)}`),
      })
      if (isNew) raised++
    }

    // Housekeeping: two weeks of run history, ninety days of resolved alerts.
    await admin.from('cron_runs').delete().lt('started_at', new Date(Date.now() - 14 * DAY_MS).toISOString())
    await admin.from('ops_alerts').delete().not('resolved_at', 'is', null).lt('resolved_at', new Date(Date.now() - 90 * DAY_MS).toISOString())

    return {
      ok: true,
      healthy: report.ok,
      alertsRaised: raised,
      staleJobs: report.crons.filter((c) => c.state === 'stale').map((c) => c.job),
      stuckQueues: report.queues.filter((q) => q.stuck).map((q) => q.key),
    }
  })
}
