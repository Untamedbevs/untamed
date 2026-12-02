'use client'

import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'

interface CronHealth {
  job: string
  schedule: string
  staleAfterMinutes: number
  lastStarted: string | null
  lastSucceeded: string | null
  lastFailed: string | null
  lastError: string | null
  lastDurationMs: number | null
  lastOk: boolean | null
  state: 'ok' | 'failing' | 'stale' | 'never'
}

interface QueueHealth {
  key: string
  label: string
  count: number
  oldest: string | null
  stuck: boolean
}

interface Alert {
  id: string
  kind: string
  severity: 'info' | 'warning' | 'critical'
  scope: string
  message: string
  details: Record<string, unknown>
  occurrences: number
  last_seen_at: string
  notified_at: string | null
  resolved_at: string | null
  created_at: string
}

interface SystemResponse {
  report: {
    ok: boolean
    generatedAt: string
    monitoringInstalled: boolean
    crons: CronHealth[]
    queues: QueueHealth[]
    config: { severity: 'critical' | 'warning'; message: string }[]
    openAlerts: number
  }
  alerts: Alert[]
  canRunJobs?: boolean
}

interface RunResult {
  ok: boolean
  message: string
}

const STATE_STYLE: Record<CronHealth['state'], { label: string; tone: string }> = {
  ok: { label: 'Running', tone: '#39FF14' },
  failing: { label: 'Last run failed', tone: '#FF8C2A' },
  stale: { label: 'Stopped', tone: '#FF6B6B' },
  never: { label: 'No run recorded yet', tone: '#A0A0A0' },
}

const SEVERITY_TONE: Record<Alert['severity'], string> = { info: '#A0A0A0', warning: '#FF8C2A', critical: '#FF6B6B' }

function ago(iso: string | null): string {
  if (!iso) return 'never'
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} days ago`
}

export default function AdminSystemPage() {
  const [data, setData] = useState<SystemResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [runningJob, setRunningJob] = useState<string | null>(null)
  const [runResults, setRunResults] = useState<Record<string, RunResult>>({})

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/api/admin/system')
      const body = await res.json()
      if (!res.ok) throw new Error(body.error || 'Failed to load')
      setData(body)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function setResolved(alert: Alert, resolved: boolean) {
    setBusyId(alert.id)
    try {
      const res = await fetch('/api/admin/system', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, resolved }),
      })
      if (!res.ok) throw new Error((await res.json()).error || 'Could not update the alert')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the alert')
    } finally {
      setBusyId(null)
    }
  }

  async function runNow(job: string) {
    setRunningJob(job)
    try {
      const res = await fetch('/api/admin/system/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job }),
      })
      const body = await res.json().catch(() => ({}))
      const message = res.ok
        ? `${body.ok ? 'Finished' : `Failed (HTTP ${body.status})`} in ${Math.round((body.durationMs || 0) / 100) / 10} s`
        : body.error || `Could not start (HTTP ${res.status})`
      setRunResults((prev) => ({ ...prev, [job]: { ok: res.ok && body.ok, message } }))
      await load()
    } catch {
      setRunResults((prev) => ({ ...prev, [job]: { ok: false, message: 'Could not reach the server' } }))
    } finally {
      setRunningJob(null)
    }
  }

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <Loader2 className="w-8 h-8 animate-spin text-[#FFD700]" />
      </div>
    )
  }

  const report = data?.report
  const alerts = (data?.alerts || []).filter((alert) => showResolved || !alert.resolved_at)

  return (
    <div className="max-w-6xl mx-auto px-4 py-10 space-y-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-white">System</h1>
          <p className="text-untamed-white-muted text-sm mt-1">
            Scheduled jobs, queues, settings and alerts. Problems here are also emailed to the alert recipients.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          className="inline-flex items-center gap-2 rounded-xl border border-card-border px-3 py-2 text-sm text-white hover:bg-white/5"
        >
          <RefreshCw className={cn('w-4 h-4', loading && 'animate-spin')} /> Refresh
        </button>
      </div>

      {error && <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">{error}</div>}

      {report && (
        <>
          <div
            className={cn(
              'flex items-center gap-3 rounded-xl border px-4 py-3 text-sm',
              report.ok ? 'border-[#39FF14]/30 bg-[#39FF14]/10 text-[#9CFF8A]' : 'border-[#FF8C2A]/40 bg-[#FF8C2A]/10 text-[#FFB877]'
            )}
          >
            {report.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
            {report.ok ? 'Everything that runs on its own is healthy.' : 'Something needs attention. See below.'}
            <span className="ml-auto text-xs opacity-70">checked {ago(report.generatedAt)}</span>
          </div>

          {!report.monitoringInstalled && (
            <div className="rounded-xl border border-[#FF8C2A]/40 bg-[#FF8C2A]/10 px-4 py-3 text-sm text-[#FFB877]">
              Job runs and alerts are not being recorded yet: database migration 00044 has not been applied.
            </div>
          )}

          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-untamed-white-muted">
              Alerts ({report.openAlerts} open)
            </h2>
            <label className="mb-3 flex items-center gap-2 text-xs text-untamed-white-muted">
              <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} />
              Show resolved
            </label>
            <div className="space-y-2">
              {alerts.length === 0 && <p className="text-sm text-untamed-white-muted">No alerts.</p>}
              {alerts.map((alert) => (
                <div key={alert.id} className={cn('rounded-xl border border-card-border bg-untamed-black-card px-4 py-3', alert.resolved_at && 'opacity-60')}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="font-semibold uppercase" style={{ color: SEVERITY_TONE[alert.severity] }}>
                      {alert.severity}
                    </span>
                    <span className="text-untamed-white-muted">{alert.scope}</span>
                    <span className="text-untamed-white-muted/60">
                      last seen {ago(alert.last_seen_at)}
                      {alert.occurrences > 1 ? ` · ${alert.occurrences} times` : ''}
                      {alert.notified_at ? ' · emailed' : ' · not emailed'}
                    </span>
                    <button
                      type="button"
                      disabled={busyId === alert.id}
                      onClick={() => setResolved(alert, !alert.resolved_at)}
                      className="ml-auto rounded-lg border border-card-border px-2.5 py-1 text-white hover:bg-white/5 disabled:opacity-50"
                    >
                      {alert.resolved_at ? 'Reopen' : 'Mark resolved'}
                    </button>
                  </div>
                  <p className="mt-1.5 text-sm text-white">{alert.message}</p>
                </div>
              ))}
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-untamed-white-muted">Scheduled jobs</h2>
            <div className="overflow-x-auto rounded-xl border border-card-border">
              <table className="w-full text-left text-sm">
                <thead className="bg-untamed-black-card text-xs uppercase tracking-wider text-untamed-white-muted">
                  <tr>
                    <th className="px-4 py-2 font-medium">Job</th>
                    <th className="px-4 py-2 font-medium">Schedule</th>
                    <th className="px-4 py-2 font-medium">State</th>
                    <th className="px-4 py-2 font-medium">Last run</th>
                    <th className="px-4 py-2 font-medium">Last success</th>
                    <th className="px-4 py-2 font-medium">Last failure</th>
                    {data?.canRunJobs && <th className="px-4 py-2 font-medium" />}
                  </tr>
                </thead>
                <tbody>
                  {report.crons.map((cron) => (
                    <tr key={cron.job} className="border-t border-card-border">
                      <td className="px-4 py-2 text-white">{cron.job}</td>
                      <td className="px-4 py-2 font-mono text-xs text-untamed-white-muted">{cron.schedule}</td>
                      <td className="px-4 py-2" style={{ color: STATE_STYLE[cron.state].tone }}>
                        {STATE_STYLE[cron.state].label}
                      </td>
                      <td className="px-4 py-2 text-untamed-white-muted">
                        {cron.lastStarted
                          ? `${ago(cron.lastStarted)} · ${cron.lastOk === true ? 'succeeded' : cron.lastOk === false ? 'failed' : 'running or cut off'}`
                          : 'never'}
                      </td>
                      <td className="px-4 py-2 text-untamed-white-muted">{ago(cron.lastSucceeded)}</td>
                      <td className="px-4 py-2 text-untamed-white-muted" title={cron.lastError || undefined}>
                        {cron.lastFailed ? `${ago(cron.lastFailed)}${cron.lastError ? `: ${cron.lastError.slice(0, 80)}` : ''}` : 'none'}
                      </td>
                      {data?.canRunJobs && (
                        <td className="px-4 py-2 text-right">
                          <button
                            type="button"
                            disabled={runningJob !== null}
                            onClick={() => runNow(cron.job)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-card-border px-2.5 py-1 text-xs text-white hover:bg-white/5 disabled:opacity-50"
                          >
                            {runningJob === cron.job && <Loader2 className="w-3 h-3 animate-spin" />}
                            Run now
                          </button>
                          {runResults[cron.job] && (
                            <p className={cn('mt-1 text-xs', runResults[cron.job].ok ? 'text-[#9CFF8A]' : 'text-[#FF8C2A]')}>
                              {runResults[cron.job].message}
                            </p>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-untamed-white-muted">Queues</h2>
            <ul className="grid gap-2 sm:grid-cols-2">
              {report.queues.map((queue) => (
                <li
                  key={queue.key}
                  className={cn(
                    'flex items-center justify-between gap-3 rounded-xl border bg-untamed-black-card px-4 py-3 text-sm',
                    queue.stuck ? 'border-[#FF6B6B]/50' : 'border-card-border'
                  )}
                >
                  <span className="text-white">{queue.label}</span>
                  <span className={queue.stuck ? 'text-[#FF6B6B]' : 'text-untamed-white-muted'}>
                    {queue.count}
                    {queue.count > 0 && queue.oldest ? ` · oldest ${ago(queue.oldest)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-untamed-white-muted">Settings to check</h2>
            {report.config.length === 0 ? (
              <p className="text-sm text-untamed-white-muted">Nothing is missing.</p>
            ) : (
              <ul className="space-y-2">
                {report.config.map((issue) => (
                  <li key={issue.message} className="flex gap-3 rounded-xl border border-card-border bg-untamed-black-card px-4 py-3 text-sm text-white">
                    <span className="shrink-0 text-xs font-semibold uppercase" style={{ color: issue.severity === 'critical' ? '#FF6B6B' : '#FF8C2A' }}>
                      {issue.severity}
                    </span>
                    {issue.message}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  )
}
