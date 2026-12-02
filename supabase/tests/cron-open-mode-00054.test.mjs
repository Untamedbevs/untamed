// Migration 00054 (cron_claim_run: a scheduled job runs only when due), run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00054 (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)
  const claim = async (job, interval = 840, grace = 90) => (await db.query(`SELECT cron_claim_run($1, $2, $3) AS id`, [job, interval, grace])).rows[0].id
  const finish = (id, ok, secondsAgo = 0) => db.query(`UPDATE cron_runs SET ok = $2, finished_at = now(), started_at = now() - make_interval(secs => $3) WHERE id = $1`, [id, ok, secondsAgo])

  test('the first call starts a run; further calls within the interval start nothing', async () => {
    const id = await claim('job/a')
    assert.ok(id)
    await finish(id, true)
    for (let i = 0; i < 3; i++) assert.equal(await claim('job/a'), null)
    assert.equal((await db.query(`SELECT count(*)::int AS c FROM cron_runs WHERE job = 'job/a'`)).rows[0].c, 1)
  })

  test('once the interval has passed since the last success, the job is due again', async () => {
    const id = await claim('job/b', 60)
    await finish(id, true, 61)
    assert.ok(await claim('job/b', 60))
  })

  test('a run still in progress blocks another until it has had its time', async () => {
    const id = await claim('job/c', 60, 90)
    assert.equal(await claim('job/c', 60, 90), null)
    await db.query(`UPDATE cron_runs SET started_at = now() - interval '91 seconds' WHERE id = $1`, [id])
    assert.ok(await claim('job/c', 60, 90), 'a run that never reported is not waited on for ever')
  })

  test('a run that just failed holds the job for a minute (or its interval, if shorter)', async () => {
    const id = await claim('job/d', 840)
    await finish(id, false, 30)
    assert.equal(await claim('job/d', 840), null)
    await db.query(`UPDATE cron_runs SET started_at = now() - interval '61 seconds' WHERE id = $1`, [id])
    assert.ok(await claim('job/d', 840))
  })

  test('jobs are independent; bad arguments are refused; only the service role may call it', async () => {
    await claim('job/e')
    assert.ok(await claim('job/f'))
    await assert.rejects(() => claim('', 60))
    await assert.rejects(() => claim('job/g', 0))
    const allowed = async (role) => (await db.query(`SELECT has_function_privilege($1, 'cron_claim_run(text, integer, integer)', 'EXECUTE') AS ok`, [role])).rows[0].ok
    assert.deepEqual([await allowed('service_role'), await allowed('anon'), await allowed('authenticated')], [true, false, false])
    await applyMigration(db, '00054_cron_open_mode.sql')
  })
}
