// Should-fix 5: a failed or silent background job, a stuck queue or an unhandled error must leave
// something a person will see.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { resetWorld, withEnv, world } from './world.mjs'

const { runCron, CRON_JOBS } = await import('@/lib/ops/cron')
const { raiseOpsAlert, reportError, dayKey } = await import('@/lib/ops/alerts')
const { buildHealthReport, configIssues } = await import('@/lib/ops/health')
const watch = await import('@/app/api/cron/ops-watch/route')
const systemRoute = await import('@/app/api/admin/system/route')
const { NextResponse } = await import('next/server')

const SECRET = 'cron-secret-for-tests'
const cronRequest = (auth = `Bearer ${SECRET}`) => new Request('https://site.test/api/cron/x', { headers: { authorization: auth } })
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const withCron = (fn, extra = {}) => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET, ...extra }, fn))

function setup(tables = {}) {
  const db = resetWorld({
    tables: { cron_runs: [], ops_alerts: [], scheduled_messages: [], scheduled_posts: [], ugc_submission_assets: [], staff_audit_log: [], ...tables },
    unique: { ops_alerts: [['dedupe_key']] },
  })
  // Stand-in for ops_record_alert (the real SQL is checked in supabase/tests/ops-and-cleanup.test.mjs).
  db.functions.ops_record_alert = (fake, args) => {
    const rows = fake.rows('ops_alerts')
    const existing = args.p_dedupe_key ? rows.find((r) => r.dedupe_key === args.p_dedupe_key) : null
    if (existing) {
      const wasResolved = !!existing.resolved_at
      Object.assign(existing, { occurrences: existing.occurrences + 1, last_seen_at: new Date().toISOString(), resolved_at: null })
      return [{ alert_id: existing.id, is_new: wasResolved }]
    }
    const row = { id: `alert-${rows.length + 1}`, kind: args.p_kind, severity: args.p_severity, scope: args.p_scope, message: args.p_message, details: args.p_details, dedupe_key: args.p_dedupe_key, occurrences: 1, resolved_at: null, notified_at: null, last_seen_at: new Date().toISOString(), created_at: new Date().toISOString() }
    rows.push(row)
    return [{ alert_id: row.id, is_new: true }]
  }
  return db
}

test('the job list matches vercel.json exactly, so no scheduled job goes unwatched', () => {
  const vercel = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../vercel.json'), 'utf8'))
  const scheduled = Object.fromEntries(vercel.crons.map((c) => [c.path, c.schedule]))
  const watched = Object.fromEntries(CRON_JOBS.map((c) => [c.path, c.schedule]))
  assert.deepEqual(watched, scheduled)
  assert.equal(new Set(CRON_JOBS.map((c) => c.job)).size, CRON_JOBS.length)
})

test('every scheduled route exists, is recorded through runCron under its own name, and sets a time limit', () => {
  const src = path.resolve(import.meta.dirname, '../src/app')
  for (const job of CRON_JOBS) {
    const file = path.join(src, job.path, 'route.ts')
    assert.ok(fs.existsSync(file), `${job.path} has no route`)
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(text.includes(`runCron('${job.job}'`), `${job.path} is not recorded as ${job.job}`)
    assert.match(text, /export const maxDuration = \d+/, `${job.path} has no maxDuration`)
  }
})

test('a run without the cron secret is refused and leaves no trace', async () => {
  const db = setup()
  let ran = false
  const response = await withCron(() => runCron('cron/test', cronRequest('Bearer wrong'), async () => { ran = true; return {} }))
  assert.equal(response.status, 401)
  assert.equal(ran, false)
  assert.deepEqual(db.tables.cron_runs, [])
})

test('a successful run is recorded with what it reported', async () => {
  const db = setup()
  const response = await withCron(() => runCron('cron/test', cronRequest(), async () => ({ ok: true, credited: 3 })))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, credited: 3 })
  const [run] = db.tables.cron_runs
  assert.equal(run.job, 'cron/test')
  assert.equal(run.ok, true)
  assert.deepEqual(run.summary, { ok: true, credited: 3 })
  assert.ok(run.finished_at)
  assert.equal(db.tables.ops_alerts.length, 0)
})

test('a run that throws is recorded as failed, answers 500 and alerts once a day', async () => {
  const db = setup()
  for (let i = 0; i < 3; i++) {
    const response = await withCron(() => runCron('cron/test', cronRequest(), async () => { throw new Error('AccelPay sales fetch failed (500)') }), { OPS_ALERT_RECIPIENTS: 'dev@example.com' })
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: 'Job failed' }, 'no internal detail in the response')
  }
  assert.deepEqual(db.tables.cron_runs.map((r) => r.ok), [false, false, false])
  assert.match(db.tables.cron_runs[0].error, /AccelPay sales fetch failed/)
  assert.equal(db.tables.ops_alerts.length, 1, 'one alert row for the day')
  assert.equal(db.tables.ops_alerts[0].occurrences, 3)
  assert.equal(world.emails.length, 1, 'and one email, not three')
  assert.deepEqual(world.emails[0].to, ['dev@example.com'])
  assert.match(world.emails[0].subject, /cron\/test failed/)
})

test('a handler that answers 5xx is a failed run too; a 2xx NextResponse is a success', async () => {
  const db = setup()
  await withCron(() => runCron('cron/a', cronRequest(), async () => NextResponse.json({ error: 'Processing failed', sent: 2 }, { status: 500 })))
  await withCron(() => runCron('cron/b', cronRequest(), async () => NextResponse.json({ sent: 5 })))
  assert.deepEqual(db.tables.cron_runs.map((r) => [r.job, r.ok]), [['cron/a', false], ['cron/b', true]])
  assert.equal(db.tables.ops_alerts.length, 1)
})

test('recording a run never breaks the job: with no monitoring tables the job still runs', async () => {
  const db = setup()
  const original = db.from.bind(db)
  db.from = (table) => {
    const query = original(table)
    if (table === 'cron_runs') query.execute = () => ({ data: null, error: { code: '42P01', message: 'relation "cron_runs" does not exist' } })
    return query
  }
  const response = await withCron(() => runCron('cron/test', cronRequest(), async () => ({ ok: true })))
  assert.equal(response.status, 200)
})

test('alerts are stored, deduplicated, emailed once, and never carry secrets', async () => {
  const db = setup()
  await quiet(() => withEnv({ OPS_ALERT_RECIPIENTS: 'dev@example.com' }, async () => {
    assert.equal(await raiseOpsAlert({ kind: 'order', scope: 'orders', message: 'Order #1 cancelled', dedupeKey: 'order:1', details: { authorization: 'Bearer abc', nested: { apiKey: 'k', saleId: 1 }, token: 't' } }), true)
    assert.equal(await raiseOpsAlert({ kind: 'order', scope: 'orders', message: 'Order #1 cancelled', dedupeKey: 'order:1' }), false)
  }))
  assert.equal(world.emails.length, 1)
  const stored = JSON.stringify(db.tables.ops_alerts[0].details)
  assert.equal(/Bearer abc|"k"|"t"/.test(stored), false, stored)
  assert.match(stored, /"saleId":1/)
  assert.equal(/Bearer abc/.test(world.emails[0].html), false)
  assert.ok(db.tables.ops_alerts[0].notified_at)
})

test('an alert still logs, and never throws, when it cannot be stored or emailed', async () => {
  const db = setup()
  db.functions.ops_record_alert = () => { throw Object.assign(new Error('function ops_record_alert does not exist'), { code: '42883' }) }
  assert.equal(await quiet(() => raiseOpsAlert({ kind: 'error', scope: 'x', message: 'boom' })), false)
  setup()
  world.emailFailure = new Error('SMTP down')
  assert.equal(await quiet(() => withEnv({ OPS_ALERT_RECIPIENTS: 'dev@example.com' }, () => raiseOpsAlert({ kind: 'error', scope: 'x', message: 'boom' }))), true)
})

test('the same error in the same place is one alert a day, whatever ids it mentions', async () => {
  const db = setup()
  await quiet(async () => {
    await reportError('api/contact', new Error('insert failed for row 11111111-2222-4333-8444-555555555555'))
    await reportError('api/contact', new Error('insert failed for row 99999999-8888-4777-8666-555555555555'))
    await reportError('api/other', new Error('insert failed for row 11111111-2222-4333-8444-555555555555'))
  })
  assert.equal(db.tables.ops_alerts.length, 2)
  assert.equal(db.tables.ops_alerts[0].occurrences, 2)
  assert.match(dayKey('x', new Date('2026-12-01T10:00:00Z')), /^x:2026-12-01$/)
})

test('health: a job with no recent success is stale, one whose last run failed is failing', async () => {
  const now = Date.parse('2026-12-01T12:00:00Z')
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString()
  const db = setup({
    cron_runs: [
      { job: 'messaging/process-scheduled', started_at: at(2), ok: true, duration_ms: 900 },
      { job: 'cron/reconcile-orders', started_at: at(30), ok: false, error: 'AccelPay 500' },
      { job: 'cron/reconcile-orders', started_at: at(90), ok: true },
      { job: 'cron/publish-scheduled', started_at: at(10), ok: false, error: 'Meta 400' },
      { job: 'cron/publish-scheduled', started_at: at(600), ok: true },
    ],
  })
  const report = await quiet(() => buildHealthReport(db, now))
  const state = Object.fromEntries(report.crons.map((c) => [c.job, c.state]))
  assert.equal(state['messaging/process-scheduled'], 'ok')
  assert.equal(state['cron/reconcile-orders'], 'failing')
  assert.equal(state['cron/publish-scheduled'], 'stale', 'last success was 10 hours ago')
  assert.equal(state['cron/email-daily'], 'never')
  assert.equal(report.monitoringInstalled, true)
  assert.equal(report.ok, false)
})

test('health: queues count only what is due, and flag what has waited too long', async () => {
  const now = Date.parse('2026-12-01T12:00:00Z')
  const hoursAgo = (h) => new Date(now - h * 3_600_000).toISOString()
  const db = setup({
    scheduled_messages: [
      { id: 'm1', status: 'pending', scheduled_for: hoursAgo(30) },
      { id: 'm2', status: 'pending', scheduled_for: hoursAgo(-24) }, // scheduled for tomorrow: not waiting
      { id: 'm3', status: 'sent', scheduled_for: hoursAgo(40) },
    ],
    scheduled_posts: [{ id: 'p1', status: 'publishing', updated_at: hoursAgo(1), scheduled_at: hoursAgo(1) }],
  })
  const report = await quiet(() => buildHealthReport(db, now))
  const queues = Object.fromEntries(report.queues.map((q) => [q.key, q]))
  assert.deepEqual([queues.email_queue.count, queues.email_queue.stuck], [1, true])
  assert.deepEqual([queues.posts_publishing.count, queues.posts_publishing.stuck], [1, false], 'an hour is not yet stuck')
  assert.deepEqual([queues.video_processing.count, queues.video_processing.stuck], [0, false])
})

test('config: missing secrets are critical on a deployed build, and values are never included', () => {
  const env = { NODE_ENV: 'production', CRON_SECRET: 'super-secret-value', NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'site-key' }
  const issues = withEnvSync(env, () => configIssues(env))
  const text = JSON.stringify(issues)
  assert.equal(text.includes('super-secret-value'), false)
  assert.ok(issues.some((i) => i.severity === 'critical' && /ACCELPAY_WEBHOOK_SECRET/.test(i.message)))
  assert.equal(issues.some((i) => /CRON_SECRET is not set/.test(i.message)), false)
  assert.ok(issues.some((i) => /Only one of NEXT_PUBLIC_TURNSTILE_SITE_KEY/.test(i.message)))
  const local = withEnvSync({ NODE_ENV: 'development' }, () => configIssues({}))
  assert.equal(local.some((i) => i.severity === 'critical'), false, 'nothing is critical on a developer machine')
})
function withEnvSync(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try { return fn() } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}

test('the watchdog alerts once a day for a stopped job and a stuck queue, and trims history', async () => {
  const now = Date.now()
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString()
  const db = setup({
    cron_runs: [
      { id: 1, job: 'cron/reconcile-orders', started_at: at(60 * 20), ok: true },
      { id: 2, job: 'messaging/process-scheduled', started_at: at(1), ok: true },
      { id: 3, job: 'cron/old', started_at: at(60 * 24 * 20), ok: true },
    ],
    scheduled_messages: [{ id: 'm1', status: 'pending', scheduled_for: at(60 * 30) }],
  })
  const run = () => withCron(() => watch.GET(new Request('https://site.test/api/cron/ops-watch', { headers: { authorization: `Bearer ${SECRET}` } })), { OPS_ALERT_RECIPIENTS: 'dev@example.com', ACCELPAY_WEBHOOK_SECRET: 's', ACCELPAY_API_TOKEN: 't' })
  const first = await (await run()).json()
  assert.equal(first.healthy, false)
  assert.deepEqual(first.staleJobs, ['cron/reconcile-orders'])
  assert.deepEqual(first.stuckQueues, ['email_queue'])
  assert.equal(first.alertsRaised, 2)
  const second = await (await run()).json()
  assert.equal(second.alertsRaised, 0, 'the same problems do not alert again today')
  assert.equal(world.emails.length, 2)
  assert.equal(db.tables.cron_runs.some((r) => r.job === 'cron/old'), false, 'runs older than two weeks are trimmed')
  assert.ok(db.tables.cron_runs.some((r) => r.job === 'cron/ops-watch' && r.ok === true), 'the watchdog records its own run')
})

test('the System page data is for admins only, and resolving an alert is audit-logged', async () => {
  const seed = (role) => {
    const db = setup({ staff: role ? [{ id: 's1', auth_user_id: 'u1', email: 's@example.com', full_name: 'S', role, is_active: true }] : [], ops_alerts: [{ id: '11111111-1111-4111-8111-111111111111', kind: 'error', severity: 'warning', scope: 'x', message: 'boom', occurrences: 1, resolved_at: null, last_seen_at: new Date().toISOString() }] })
    world.user = { id: 'u1', email: 's@example.com' }
    return db
  }
  for (const role of [null, 'contractor_limited', 'contractor_full']) {
    seed(role)
    assert.equal((await systemRoute.GET()).status, 401, String(role))
  }
  const db = seed('admin')
  const body = await (await quiet(() => systemRoute.GET())).json()
  assert.equal(body.alerts.length, 1)
  assert.equal(body.report.openAlerts, 1)
  const patch = (payload) => systemRoute.PATCH(new Request('https://site.test/api/admin/system', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }))
  assert.equal((await patch({ alertId: 'nope', resolved: true })).status, 400)
  assert.equal((await patch({ alertId: '22222222-2222-4222-8222-222222222222', resolved: true })).status, 404)
  assert.equal((await patch({ alertId: '11111111-1111-4111-8111-111111111111', resolved: true })).status, 200)
  assert.ok(db.tables.ops_alerts[0].resolved_at)
  assert.equal(db.tables.ops_alerts[0].resolved_by, 's1')
  assert.deepEqual(db.tables.staff_audit_log.map((r) => r.action), ['ops_alert.resolve'])
})
