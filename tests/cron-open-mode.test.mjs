// Scheduled jobs when CRON_SECRET may be missing in production (Eric, 2026-12-01): with the secret set
// it is required; without it each job runs at most once per slot of its own schedule, claimed in
// Postgres, so an early call can neither run the job early nor take the scheduled call's slot (the
// lesson from the Crazy Seal review). A developer can also run any job by hand from the admin.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world } from './world.mjs'

const { runCron, CRON_JOBS, scheduleSlots, slotStart, MAX_ATTEMPTS_PER_SLOT } = await import('@/lib/ops/cron')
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
const at = (iso) => Date.parse(iso)

/**
 * cron_claim_slot (migration 00054) as the database implements it, on a clock the test controls
 * (db.clock). The real SQL is checked in supabase/tests/cron-open-mode-00054.test.mjs.
 */
function installClaim(db) {
  db.claims = []
  db.clock = Date.now()
  db.functions.cron_claim_slot = (fake, { p_job, p_period_seconds, p_offset_seconds, p_max_attempts, p_running_grace_seconds }) => {
    db.claims.push(p_job)
    const now = db.clock
    const slot = new Date((Math.floor((now / 1000 - p_offset_seconds) / p_period_seconds) * p_period_seconds + p_offset_seconds) * 1000).toISOString()
    const inSlot = fake.rows('cron_runs').filter((r) => r.job === p_job && r.slot_start === slot)
    // Any run of the job still going, from any slot: never two at once.
    const running = (r) => r.job === p_job && r.ok == null && now - Date.parse(r.started_at) < p_running_grace_seconds * 1000
    if (fake.rows('cron_runs').some(running)) return null
    if (inSlot.some((r) => r.ok === true)) return null
    if (inSlot.some((r) => r.ok == null && now - Date.parse(r.started_at) < p_running_grace_seconds * 1000)) return null
    if (inSlot.length >= p_max_attempts) return null
    const id = fake.rows('cron_runs').length + 1
    fake.rows('cron_runs').push({ id, job: p_job, slot_start: slot, slot_attempt: inSlot.length + 1, started_at: new Date(now).toISOString(), ok: null })
    return id
  }
  return db
}
function setup(tables = {}) {
  const db = resetWorld({ tables: { cron_runs: [], ops_alerts: [], staff_audit_log: [], ...tables } })
  db.functions.ops_record_alert = () => [{ alert_id: 'a', is_new: false }]
  // cron_runs.started_at defaults to now() in the database.
  db.hooks.after.push((event) => {
    if (event.table === 'cron_runs' && event.op === 'insert') for (const row of db.tables.cron_runs) row.started_at ??= new Date(db.clock ?? Date.now()).toISOString()
  })
  return installClaim(db)
}
/** Call a job in open mode at a given moment, as a scheduler or an outsider would. */
async function callAt(db, job, iso, handler) {
  db.clock = at(iso)
  const response = await runCron(job, call(undefined, CRON_JOBS.find((j) => j.job === job).path), handler)
  return (await response.json()).ran
}

test('every job\'s schedule turns into slots, and an unsupported schedule is refused rather than guessed', () => {
  for (const job of CRON_JOBS) assert.doesNotThrow(() => scheduleSlots(job.schedule), job.job)
  assert.deepEqual(scheduleSlots('* * * * *'), { periodSeconds: 60, offsetSeconds: 0 })
  assert.deepEqual(scheduleSlots('*/15 * * * *'), { periodSeconds: 900, offsetSeconds: 0 })
  assert.deepEqual(scheduleSlots('0 * * * *'), { periodSeconds: 3600, offsetSeconds: 0 })
  assert.deepEqual(scheduleSlots('30 * * * *'), { periodSeconds: 3600, offsetSeconds: 1800 })
  assert.deepEqual(scheduleSlots('0 14 * * *'), { periodSeconds: 86400, offsetSeconds: 50400 })
  for (const bad of ['0 14 * * 1', '*/7 * * * *', '5,10 * * * *', '0 */2 * * *', '61 * * * *', '* * * *']) {
    assert.throws(() => scheduleSlots(bad), /unsupported/, bad)
  }
  const daily = scheduleSlots('0 14 * * *')
  assert.equal(slotStart(daily, at('2026-12-01T13:59:00Z')).toISOString(), '2026-11-30T14:00:00.000Z', 'before 14:00 is still yesterday\'s slot')
  assert.equal(slotStart(daily, at('2026-12-01T14:00:00Z')).toISOString(), '2026-12-01T14:00:00.000Z')
  assert.equal(MAX_ATTEMPTS_PER_SLOT, 3)
})

test('an early call can neither run an hourly job early nor take the scheduled call\'s slot', () => open(async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return { reconciled: 1 } }
  assert.equal(await callAt(db, 'cron/reconcile-orders', '2026-12-01T12:00:04Z', job), true, 'the 12:00 scheduled call runs')
  assert.equal(await callAt(db, 'cron/reconcile-orders', '2026-12-01T12:56:00Z', job), false, 'a call at 12:56 does nothing (an interval guard would have run it here)')
  assert.equal(await callAt(db, 'cron/reconcile-orders', '2026-12-01T12:59:59Z', job), false)
  assert.equal(await callAt(db, 'cron/reconcile-orders', '2026-12-01T13:00:02Z', job), true, 'so the 13:00 scheduled call still runs on time')
  assert.equal(runs, 2)
  assert.deepEqual(db.tables.cron_runs.map((r) => r.slot_start), ['2026-12-01T12:00:00.000Z', '2026-12-01T13:00:00.000Z'])
}))

test('the every-minute sender runs once a minute however often it is called', () => open(async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return {} }
  for (const second of ['00:30', '00:31', '00:59']) await callAt(db, 'messaging/process-scheduled', `2026-12-01T10:${second}Z`, job)
  assert.equal(runs, 1)
  await callAt(db, 'messaging/process-scheduled', '2026-12-01T10:01:00Z', job)
  assert.equal(runs, 2)
}))

test('final check 1: a run still going blocks the next slot\'s call, so two runs of a job never overlap', () => open(async () => {
  const db = setup()
  let release
  let runs = 0
  const first = callAt(db, 'messaging/process-scheduled', '2026-12-01T10:00:50Z', async () => {
    runs++
    await new Promise((resolve) => { release = resolve })
    return {}
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(await callAt(db, 'messaging/process-scheduled', '2026-12-01T10:01:05Z', async () => { runs++; return {} }), false, 'the 10:01 slot waits while the 10:00 run is still sending')
  release()
  assert.equal(await first, true)
  assert.equal(await callAt(db, 'messaging/process-scheduled', '2026-12-01T10:02:00Z', async () => { runs++; return {} }), true)
  assert.equal(runs, 2)
}))

test('a daily job: a call just before its time catches up an unused earlier slot at most, never today\'s', () => open(async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return {} }
  assert.equal(await callAt(db, 'cron/email-daily', '2026-12-01T13:59:00Z', job), true, 'yesterday\'s slot was never used')
  assert.equal(await callAt(db, 'cron/email-daily', '2026-12-01T13:59:30Z', job), false)
  assert.equal(await callAt(db, 'cron/email-daily', '2026-12-01T14:00:05Z', job), true, 'today\'s 14:00 run is untouched')
  assert.equal(await callAt(db, 'cron/email-daily', '2026-12-01T20:00:00Z', job), false)
  assert.equal(runs, 2)
  assert.deepEqual(db.tables.cron_runs.map((r) => r.slot_start), ['2026-11-30T14:00:00.000Z', '2026-12-01T14:00:00.000Z'])
}))

test('a failed or cut-off run may be retried inside its slot, a bounded number of times', () => open(async () => {
  const db = setup()
  let tries = 0
  const failing = async () => { tries++; throw new Error('AccelPay sales fetch failed (500)') }
  for (const minute of ['00:05', '05:00', '10:00', '15:00', '30:00']) await callAt(db, 'cron/reconcile-orders', `2026-12-01T12:${minute}Z`, failing)
  assert.equal(tries, MAX_ATTEMPTS_PER_SLOT, 'three attempts, then the slot is closed')
  assert.deepEqual(db.tables.cron_runs.map((r) => [r.slot_attempt, r.ok]), [[1, false], [2, false], [3, false]])
  assert.equal(await callAt(db, 'cron/reconcile-orders', '2026-12-01T13:00:01Z', async () => ({})), true, 'the next slot starts fresh')

  const running = setup()
  running.tables.cron_runs.push({ id: 1, job: JOB, slot_start: '2026-12-01T12:00:00.000Z', slot_attempt: 1, started_at: '2026-12-01T12:00:02.000Z', ok: null })
  let runs = 0
  assert.equal(await callAt(running, JOB, '2026-12-01T12:01:00Z', async () => { runs++; return {} }), false, 'still running')
  assert.equal(await callAt(running, JOB, '2026-12-01T12:02:00Z', async () => { runs++; return {} }), true, 'cut off after 90 s: retried')
  assert.equal(runs, 1)
}))

test('open mode: an outsider learns only whether the job ran; the full result is still recorded', () => open(async () => {
  const db = setup()
  const response = await callAt(db, JOB, '2026-12-01T12:00:10Z', async () => ({ checked: 9, detail: 'never shown to an open caller' }))
  assert.equal(response, true)
  db.clock = at('2026-12-01T12:15:10Z')
  const body = await (await runCron(JOB, call(), async () => ({ checked: 9, detail: 'x' }))).json()
  assert.deepEqual(body, { ok: true, ran: true })
  assert.deepEqual(db.tables.cron_runs[0].summary, { checked: 9, detail: 'never shown to an open caller' })
}))

test('open mode: a query string, an unknown job, or a guard that cannot be asked never runs anything', () => open(async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return {} }
  assert.equal((await runCron('cron/reconcile-orders', call(undefined, '/api/cron/reconcile-orders?hours=9999'), job)).status, 401, 'cannot steer the lookback window')
  assert.equal((await runCron('cron/not-in-the-list', call(), job)).status, 401)
  db.functions.cron_claim_slot = () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }
  assert.equal((await runCron(JOB, call(), job)).status, 503)
  assert.equal(runs, 0)
  assert.deepEqual(db.tables.cron_runs, [])
}))

test('before migration 00054: the shared rate limiter claims one run per slot; if it cannot be asked, 503', () => open(async () => {
  const db = setup()
  db.functions.cron_claim_slot = () => { throw Object.assign(new Error('Could not find the function'), { code: 'PGRST202' }) }
  const taken = new Map()
  db.functions.rate_limit_take = (fake, args) => {
    const key = `${args.p_bucket}|${args.p_key}`
    taken.set(key, (taken.get(key) ?? 0) + 1)
    return taken.get(key) <= args.p_limit
  }
  let runs = 0
  const job = async () => { runs++; return {} }
  const realNow = Date.now
  try {
    Date.now = () => at('2026-12-01T12:00:30Z')
    await runCron(JOB, call(), job)
    await runCron(JOB, call(), job)
    assert.equal(runs, 1)
    Date.now = () => at('2026-12-01T12:15:01Z')
    await runCron(JOB, call(), job)
    assert.equal(runs, 2, 'the next slot is a new key')
    assert.deepEqual([...taken.keys()], ['cron:slot|cron/ops-watch@2026-12-01T12:00:00.000Z', 'cron:slot|cron/ops-watch@2026-12-01T12:15:00.000Z'])
  } finally {
    Date.now = realNow
  }
  db.functions.rate_limit_take = () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }
  assert.equal((await runCron(JOB, call(), job)).status, 503, 'no per-instance fallback: a run must be bounded by the shared guard')
}))

test('with the secret set it is required, and slots are not used', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: SECRET }, async () => {
  const db = setup()
  let runs = 0
  const job = async () => { runs++; return { sent: 3 } }
  assert.equal((await runCron(JOB, call(), job)).status, 401)
  assert.equal((await runCron(JOB, call('Bearer wrong'), job)).status, 401)
  const ok = await runCron(JOB, call(`Bearer ${SECRET}`), job)
  assert.deepEqual(await ok.json(), { sent: 3 }, 'Vercel Cron sees the full result, as before')
  await runCron(JOB, call(`Bearer ${SECRET}`), job)
  assert.equal(runs, 2)
  assert.deepEqual(db.claims, [])
})))

test('a run started by hand ignores slots, does not use one up, and records who started it', () => open(async () => {
  const db = setup()
  assert.equal(await callAt(db, JOB, '2026-12-01T12:00:05Z', async () => ({})), true)
  const response = await runManually({ staffId: 'staff-1' }, () => runCron(JOB, call(), async () => ({ checked: 1 })))
  assert.equal(response.status, 200, 'the slot was already used; a manual run goes ahead anyway')
  const manual = db.tables.cron_runs.find((r) => r.summary?.startedBy)
  assert.equal(manual.summary.startedBy, 'staff:staff-1')
  assert.equal(manual.slot_start, undefined, 'it claims no slot')
  assert.deepEqual(db.claims, [JOB], 'and never asked for one')

  const fresh = setup()
  await runManually({ staffId: 'staff-1' }, () => runCron(JOB, call(), async () => ({})))
  assert.equal(await callAt(fresh, JOB, '2026-12-01T12:00:05Z', async () => ({})), true, 'the scheduled run after a manual one still happens')
}))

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
  const audit = db.tables.staff_audit_log.filter((row) => row.entity_id === JOB)
  assert.deepEqual(audit.map((row) => row.action), ['cron.run_now', 'cron.run_now.finished'], 'the start and the outcome are both audited')
  assert.equal(audit[1].details.ok, true)
  assert.equal(audit[1].staff_id, 'staff-1')

  const page = await (await systemRoute.GET()).json()
  assert.equal(page.canRunJobs, true)
  const shown = page.report.crons.find((c) => c.job === JOB)
  assert.equal(shown.lastOk, true)
  assert.ok(shown.lastStarted)

  db.tables.staff[0].role = 'admin'
  assert.equal((await (await systemRoute.GET()).json()).canRunJobs, false, 'admins see the page but not the button')
})))

test('the health check says when jobs run in open mode, and how email links are signed', () => quiet(() => withEnv({ NODE_ENV: 'production', CRON_SECRET: undefined, LINK_SIGNING_SECRET: 'x', ACCELPAY_API_TOKEN: 'token', ACCELPAY_WEBHOOK_SECRET: undefined }, async () => {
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
    // R7: links are then signed with a key derived from the service key, so email still works.
    assert.equal(worse.some((i) => /cannot be signed/.test(i.message)), false)
    assert.equal(worse.find((i) => /derived from SUPABASE_SERVICE_ROLE_KEY/.test(i.message)).severity, 'warning')
    assert.equal(worse.find((i) => /both unset/.test(i.message)).severity, 'critical')
  })
  await withEnv({ CRON_SECRET: SECRET }, () => {
    assert.equal(configIssues().some((i) => /open mode/.test(i.message)), false)
  })
})))
