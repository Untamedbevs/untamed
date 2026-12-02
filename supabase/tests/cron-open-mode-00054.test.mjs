// Migration 00054 (cron_claim_slot: each job runs at most once per slot of its schedule), as real SQL.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00054 (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)
  const one = async (sql, params) => (await db.query(sql, params)).rows[0]
  const claim = async (job, period = 900, offset = 0, attempts = 3, grace = 90) =>
    (await one(`SELECT cron_claim_slot($1, $2, $3, $4, $5) AS id`, [job, period, offset, attempts, grace])).id
  const slotSql = (period, offset = 0) => `to_timestamp(floor((extract(epoch FROM now()) - ${offset}) / ${period}) * ${period} + ${offset})`
  /** A run row in the current slot (shift = 0) or an earlier one (shift = -1, ...). */
  const seed = (job, { shift = 0, ok = null, secondsAgo = 0, attempt = 1, period = 900 } = {}) =>
    db.query(
      `INSERT INTO cron_runs (job, slot_start, slot_attempt, ok, started_at)
       VALUES ($1, ${slotSql(period)} + make_interval(secs => $2 * ${period}), $3, $4, now() - make_interval(secs => $5))`,
      [job, shift, attempt, ok, secondsAgo]
    )

  test('the first call in a slot claims it, for the slot whose time has come', async () => {
    const id = await claim('job/a', 900)
    assert.ok(id)
    const row = await one(`SELECT slot_start, slot_attempt, slot_start = ${slotSql(900)} AS current, slot_start <= now() AS not_future FROM cron_runs WHERE id = $1`, [id])
    assert.deepEqual([row.slot_attempt, row.current, row.not_future], [1, true, true])
    assert.equal(await claim('job/a', 900), null, 'still running: a second call does nothing')
    await db.query(`UPDATE cron_runs SET ok = true WHERE id = $1`, [id])
    assert.equal(await claim('job/a', 900), null, 'done: the slot is used')
  })

  test('a run moments before the boundary does not block the scheduled call (the interval guard did)', async () => {
    // An early call just before the scheduled time ran in the previous slot 5 seconds ago.
    await seed('job/b', { shift: -1, ok: true, secondsAgo: 5 })
    assert.ok(await claim('job/b', 900), 'the scheduled call claims the new slot regardless')
  })

  test('a slot whose run failed or was cut off is retried, up to the limit', async () => {
    await seed('job/c', { ok: false, attempt: 1 })
    assert.ok(await claim('job/c', 900, 0, 3), 'attempt 2 after a failure')
    await db.query(`UPDATE cron_runs SET ok = false WHERE job = 'job/c'`)
    assert.ok(await claim('job/c', 900, 0, 3), 'attempt 3')
    await db.query(`UPDATE cron_runs SET ok = false WHERE job = 'job/c'`)
    assert.equal(await claim('job/c', 900, 0, 3), null, 'no fourth attempt in this slot')
    const attempts = (await db.query(`SELECT slot_attempt FROM cron_runs WHERE job = 'job/c' ORDER BY slot_attempt`)).rows.map((r) => r.slot_attempt)
    assert.deepEqual(attempts, [1, 2, 3])

    await seed('job/d', { ok: null, secondsAgo: 30 })
    assert.equal(await claim('job/d', 900, 0, 3, 90), null, 'still within its 90 s')
    await db.query(`UPDATE cron_runs SET started_at = now() - interval '91 seconds' WHERE job = 'job/d'`)
    assert.ok(await claim('job/d', 900, 0, 3, 90), 'cut off: retried')
  })

  test('final check 1: a run of the job still going, from any slot or started another way, blocks a new claim', async () => {
    await seed('job/h', { shift: -1, ok: null, secondsAgo: 20 })
    assert.equal(await claim('job/h', 900), null, 'the previous slot\'s run is still going: no second run alongside it')
    await db.query(`UPDATE cron_runs SET ok = true WHERE job = 'job/h'`)
    assert.ok(await claim('job/h', 900), 'once it has finished, the new slot is claimed')

    await db.query(`INSERT INTO cron_runs (job, started_at) VALUES ('job/i', now() - interval '10 seconds')`)
    assert.equal(await claim('job/i', 900), null, 'a run with no slot (secret set, or Run now) counts too')
    await db.query(`UPDATE cron_runs SET started_at = now() - interval '91 seconds' WHERE job = 'job/i'`)
    assert.ok(await claim('job/i', 900, 0, 3, 90), 'a run cut off long ago no longer blocks')
  })

  test('daily slots start at the scheduled time of day (UTC), not at midnight', async () => {
    const id = await claim('job/daily', 86400, 14 * 3600)
    const row = await one(`SELECT extract(hour FROM slot_start AT TIME ZONE 'UTC')::int AS h, extract(minute FROM slot_start AT TIME ZONE 'UTC')::int AS m, slot_start <= now() AS past FROM cron_runs WHERE id = $1`, [id])
    assert.deepEqual([row.h, row.m, row.past], [14, 0, true])
  })

  test('jobs are independent; bad arguments are refused; only the service role may call it', async () => {
    await claim('job/e')
    assert.ok(await claim('job/f'))
    for (const [job, period, offset, attempts] of [['', 900, 0, 3], ['job/g', 30, 0, 3], ['job/g', 900, 900, 3], ['job/g', 900, -1, 3], ['job/g', 900, 0, 0]]) {
      await assert.rejects(() => claim(job, period, offset, attempts), /cron_claim_slot needs/, `${job} ${period} ${offset} ${attempts}`)
    }
    const allowed = async (role) => (await one(`SELECT has_function_privilege($1, 'cron_claim_slot(text, integer, integer, integer, integer)', 'EXECUTE') AS ok`, [role])).ok
    assert.deepEqual([await allowed('service_role'), await allowed('anon'), await allowed('authenticated')], [true, false, false])
  })

  test('the migration can run again, and the interval-based draft function is gone', async () => {
    await applyMigration(db, '00054_cron_open_mode.sql')
    assert.equal((await one(`SELECT to_regprocedure('public.cron_claim_run(text,integer,integer)') IS NULL AS gone`)).gone, true)
    await assert.rejects(() => seed('job/a', { attempt: 1 }), /duplicate key|unique/i, 'one row per slot attempt')
  })
}
