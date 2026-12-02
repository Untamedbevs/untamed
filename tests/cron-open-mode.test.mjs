// Scheduled jobs when CRON_SECRET may be missing in production (Eric, 2026-12-01): with the secret set
// it is required; without it a job runs only when due, enforced in the database, so an extra call is
// a no-op. A developer can also run any job by hand from the admin.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world } from './world.mjs'

const { runCron, CRON_JOBS, schedulePeriodSeconds } = await import('@/lib/ops/cron')
const { runManually } = await import('@/lib/ops/cron-manual')
const { configIssues } = await import('@/lib/ops/health')
const runNow = await import('@/app/api/admin/system/cron/route')
const systemRoute = await import('@/app/api/admin/system/route')
const { NextRequest } = await import('next/server')

const JOB = 'cron/ops-watch'
const SECRET = 'cron-secret-for-tests'
const call = (auth, path = '/api/cron/ops-watch') => new Request(`https://site.test${path}`, { headers: auth ? { authorization: auth } : {} })
const quiet = async (fn) => {
  const { warn, error, log } = console
  console.warn = console.error = console.log = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error, log }) }
}
const open = (fn) => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: undefined, LINK_SIGNING_SECRET: 'link-secret' }, fn))

/** cron_claim_run (migration 00054) as the database implements it; the real SQL is in supabase/tests/cron-open-mode-00054.test.mjs. */
function installClaim(db) {
  db.claims = []
  db.functions.cron_claim_run = (fake, { p_job, p_min_interval_seconds, p_running_grace_seconds }) => {
    db.claims.push(p_job)
    const now = Date.now()
    const runs = fake.rows('cron_runs').filter((r) => r.job === p_job)
    const age = (r) => (now - new Date(r.started_at).getTime()) / 1000
    if (runs.some((r) => r.ok === true && age(r) < p_min_interval_seconds)) return null
    if (runs.some((r) => r.ok == null && age(r) < p_running_grace_seconds)) return null
    if (runs.some((r) => r.ok === false && age(r) < Math.min(p_min_interval_seconds, 60))) return null
    const id = fake.rows('cron_runs').length + 1
    fake.rows('cron_runs').push({ id, job: p_job, started_at: new Date(now).toISOString(), ok: null })
    return id
  }
  return db
}
function setup(tables = {}) {
  const db = resetWorld({ tables: { cron_runs: [], ops_alerts: [], staff_audit_log: [], ...tables } })
  db.functions.ops_record_alert = () => [{ alert_id: 'a', is_new: false }]
  // cron_runs.started_at defaults to now() in the database.
  db.hooks.after.push((event) => {
    if (event.table === 'cron_runs' && event.op === 'insert') for (const row of db.tables.cron_runs) row.started_at ??= new Date().toISOString()
  })
  return installClaim(db)
}
const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString()

test('every job has a minimum interval just under its schedule and a run allowance', () => {
  for (const job of CRON_JOBS) {
    const period = schedulePeriodSeconds(job.schedule)
    assert.ok(job.minIntervalSeconds < period, `${job.job}: the scheduled call itself must never be refused`)
    assert.ok(job.minIntervalSeconds >= period * 0.7, `${job.job}: an extra call must not be able to double the rate`)
    assert.ok(job.maxRunSeconds >= 60, `${job.job}: covers the 60-second route limit`)
  }
  assert.deepEqual(['* * * * *', '*/2 * * * *', '*/15 * * * *', '0 * * * *', '0 14 * * *'].map(schedulePeriodSeconds), [60, 120, 900, 3600, 86400])
})

test('open mode: the first call when due runs the job; extra calls are a no-op until the interval passes', () => open(async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return { checked: 9, secretDetail: 'never shown to an open caller' } }

  const first = await runCron(JOB, call(), job)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { ok: true, ran: true }, 'an unauthenticated caller learns nothing about the job')
  assert.equal(runs, 1)
  assert.equal(db.tables.cron_runs[0].ok, true)
  assert.deepEqual(db.tables.cron_runs[0].summary, { checked: 9, secretDetail: 'never shown to an open caller' }, 'the full summary is still recorded')

  for (let i = 0; i < 5; i++) {
    const extra = await runCron(JOB, call('Bearer guess'), job)
    assert.deepEqual(await extra.json(), { ok: true, ran: false })
  }
  assert.equal(runs, 1, 'five extra calls did nothing')
  assert.equal(db.tables.cron_runs.length, 1)

  const interval = CRON_JOBS.find((j) => j.job === JOB).minIntervalSeconds
  db.tables.cron_runs[0].started_at = ago(interval + 1)
  assert.deepEqual(await (await runCron(JOB, call(), job)).json(), { ok: true, ran: true })
  assert.equal(runs, 2, 'due again: the next scheduled call runs it')
}))

test('open mode: a run in progress or one that just failed holds the job too', () => open(async () => {
  const db = setup({ cron_runs: [{ id: 1, job: JOB, started_at: ago(10), ok: null }] })
  let runs = 0
  await runCron(JOB, call(), async () => { runs++; return {} })
  assert.equal(runs, 0, 'still running')
  db.tables.cron_runs[0] = { id: 1, job: JOB, started_at: ago(200), ok: null }
  await runCron(JOB, call(), async () => { runs++; return {} })
  assert.equal(runs, 1, 'a run that never reported is not waited on for ever')

  const failing = setup({ cron_runs: [{ id: 1, job: JOB, started_at: ago(5), ok: false }] })
  await runCron(JOB, call(), async () => { runs++; return {} })
  assert.equal(runs, 1, 'a failing job cannot be hammered')
  failing.tables.cron_runs[0].started_at = ago(61)
  await runCron(JOB, call(), async () => { runs++; return {} })
  assert.equal(runs, 2)
}))

test('open mode: a query string, an unknown job, or a database that cannot be asked never runs anything', () => open(async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return {} }
  assert.equal((await runCron('cron/reconcile-orders', call(undefined, '/api/cron/reconcile-orders?hours=9999'), job)).status, 401, 'cannot steer the lookback window')
  assert.equal((await runCron('cron/not-in-the-list', call(), job)).status, 401)
  db.functions.cron_claim_run = () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }
  assert.equal((await runCron(JOB, call(), job)).status, 503)
  assert.equal(runs, 0)
  assert.deepEqual(db.tables.cron_runs, [])
}))

test('open mode before migration 00054: the shared rate limiter holds each job to one run per interval', () => open(async () => {
  const db = setup()
  db.functions.cron_claim_run = () => { throw Object.assign(new Error('Could not find the function'), { code: 'PGRST202' }) }
  const taken = []
  db.functions.rate_limit_take = (fake, args) => { taken.push(args); return taken.length === 1 }
  let runs = 0
  await runCron(JOB, call(), async () => { runs++; return {} })
  await runCron(JOB, call(), async () => { runs++; return {} })
  assert.equal(runs, 1)
  assert.deepEqual([taken[0].p_bucket, taken[0].p_limit, taken[0].p_window_seconds], ['cron:open', 1, CRON_JOBS.find((j) => j.job === JOB).minIntervalSeconds])
}))

test('with the secret set it is required, and the interval gate is not used', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET }, async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return { sent: 3 } }
  assert.equal((await runCron(JOB, call(), job)).status, 401)
  assert.equal((await runCron(JOB, call('Bearer wrong'), job)).status, 401)
  const ok = await runCron(JOB, call(`Bearer ${SECRET}`), job)
  assert.deepEqual(await ok.json(), { sent: 3 }, 'Vercel Cron sees the full result, as before')
  await runCron(JOB, call(`Bearer ${SECRET}`), job)
  assert.equal(runs, 2, 'an authenticated caller is not held to the interval')
  assert.deepEqual(db.claims, [])
})))

test('a run started by hand needs no secret, skips the interval and records who started it', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET }, async () => {
  const db = setup({ cron_runs: [{ id: 1, job: JOB, started_at: ago(5), ok: true }] })
  const response = await runManually({ staffId: 'staff-1' }, () => runCron(JOB, call(), async () => ({ checked: 1 })))
  assert.equal(response.status, 200)
  const run = db.tables.cron_runs.find((r) => r.id !== 1)
  assert.equal(run.ok, true)
  assert.equal(run.summary.startedBy, 'staff:staff-1')
  // The context exists only inside runManually: a later ordinary call is back to needing the secret.
  assert.equal((await runCron(JOB, call(), async () => ({}))).status, 401)
})))

// ---------------------------------------------------------------------------
// "Run now" in the admin
// ---------------------------------------------------------------------------

function staffSetup(role) {
  const db = setup({
    staff: role ? [{ id: 'staff-1', auth_user_id: 'user-1', email: 'dev@untamed.test', full_name: 'Dev', role, is_active: true }] : [],
    scheduled_messages: [], scheduled_posts: [], ugc_submission_assets: [],
  })
  world.user = { id: 'user-1', email: 'dev@untamed.test' }
  return db
}
const press = (job, headers = { origin: 'https://site.test', 'sec-fetch-site': 'same-origin' }) =>
  runNow.POST(new NextRequest('https://site.test/api/admin/system/cron', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ job }) }))

test('"Run now" is for the developer role only, checked on the server', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET }, async () => {
  for (const role of ['admin', 'contractor_full', 'contractor_limited']) {
    const db = staffSetup(role)
    assert.equal((await press(JOB)).status, 403, role)
    assert.deepEqual(db.tables.cron_runs, [], role)
  }
  staffSetup(null)
  world.user = null
  assert.equal((await press(JOB)).status, 401)
})))

test('"Run now" only accepts a request from the admin page itself', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET }, async () => {
  const db = staffSetup('super_admin')
  assert.equal((await press(JOB, {})).status, 403, 'no Origin')
  assert.equal((await press(JOB, { origin: 'https://evil.example' })).status, 403, 'another site')
  assert.equal((await press(JOB, { origin: 'https://site.test', 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await press(JOB, { origin: 'not a url' })).status, 403)
  assert.equal((await press(JOB, { origin: 'https://evil.example', host: 'site.test' })).status, 403)
  assert.deepEqual(db.tables.cron_runs, [])
})))

test('"Run now" runs the job\'s own handler, records it, and the system page shows the last run', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET, LINK_SIGNING_SECRET: 'x' }, async () => {
  const db = staffSetup('super_admin')
  // Behind a proxy or a bind address Next may see itself under another host name: the Host header decides.
  const proxied = await runNow.POST(new NextRequest('https://internal.local/api/admin/system/cron', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://untamedbeverages.com', host: 'untamedbeverages.com', 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ job: 'cron/not-a-job' }) }))
  assert.equal(proxied.status, 400, 'got past the origin check')
  assert.equal((await press('cron/not-a-job')).status, 400)
  const response = await press(JOB)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(typeof body.durationMs, 'number')
  const [run] = db.tables.cron_runs
  assert.deepEqual([run.job, run.ok, run.summary.startedBy], [JOB, true, 'staff:staff-1'])
  assert.ok(db.tables.staff_audit_log.some((row) => row.action === 'cron.run_now'))

  const page = await (await systemRoute.GET()).json()
  assert.equal(page.canRunJobs, true)
  const shown = page.report.crons.find((c) => c.job === JOB)
  assert.equal(shown.lastOk, true)
  assert.ok(shown.lastStarted)

  db.tables.staff[0].role = 'admin'
  assert.equal((await (await systemRoute.GET()).json()).canRunJobs, false, 'admins see the page but not the button')
})))

test('the health check says when jobs run in open mode, and when email links cannot be signed', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: undefined, LINK_SIGNING_SECRET: 'x', ACCELPAY_API_TOKEN: 'token', ACCELPAY_WEBHOOK_SECRET: undefined }, async () => {
  const issues = configIssues()
  const openMode = issues.find((i) => /^CRON_SECRET not set: jobs running in open mode/.test(i.message))
  assert.ok(openMode)
  assert.equal(openMode.severity, 'warning')
  const hook = issues.find((i) => /ACCELPAY_WEBHOOK_SECRET is not set/.test(i.message))
  assert.equal(hook.severity, 'warning')
  assert.match(hook.message, /confirmed with AccelPay/)
  assert.equal(issues.some((i) => /cannot be signed/.test(i.message)), false)

  await withEnv({ LINK_SIGNING_SECRET: undefined, ACCELPAY_API_TOKEN: undefined }, () => {
    const worse = configIssues()
    assert.equal(worse.find((i) => /cannot be signed/.test(i.message)).severity, 'critical')
    assert.equal(worse.find((i) => /both unset/.test(i.message)).severity, 'critical')
  })
  await withEnv({ CRON_SECRET: SECRET }, () => {
    assert.equal(configIssues().some((i) => /open mode/.test(i.message)), false)
  })
})))
