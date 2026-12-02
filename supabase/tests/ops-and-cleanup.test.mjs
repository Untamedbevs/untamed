// Migrations 00044 (operations monitoring) and 00045 (policy cleanup, atomic counters, duplicate
// protection), run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migrations 00044 and 00045 (skipped: PGlite is not installed)', { skip: true }, () => {})

const CLEANUP = '00045_policy_cleanup_and_counters.sql'

if (PGlite) {
  const db = await openDatabase(PGlite)
  const one = async (sql, params) => (await db.query(sql, params)).rows[0]
  const all = async (sql, params) => (await db.query(sql, params)).rows
  const can = async (role, table, privilege) => (await one(`SELECT has_table_privilege($1, $2, $3) AS ok`, [role, `public.${table}`, privilege])).ok
  const canColumn = async (role, table, column) => (await one(`SELECT has_column_privilege($1, $2, $3, 'SELECT') AS ok`, [role, `public.${table}`, column])).ok
  /** A referral participant (and the member it belongs to). */
  async function referrer(database, email, code) {
    const member = (await database.query(`INSERT INTO loyalty_members (email, visitor_id) VALUES ($1, gen_random_uuid()) RETURNING id`, [email])).rows[0].id
    return (await database.query(`INSERT INTO referral_participants (loyalty_member_id, email, referral_code) VALUES ($1, $2, $3) RETURNING id`, [member, email, code])).rows[0].id
  }
  const alert = (key, message = 'something broke') =>
    one(`SELECT * FROM ops_record_alert('cron_failure', 'warning', 'cron/test', $1, '{"n":1}'::jsonb, $2)`, [message, key])

  test('an alert with a new key is new; a repeat is counted on the same row and is not new', async () => {
    const first = await alert('cron_failure:cron/test:2026-12-01')
    assert.equal(first.is_new, true)
    const second = await alert('cron_failure:cron/test:2026-12-01', 'still broken')
    assert.deepEqual([second.alert_id, second.is_new], [first.alert_id, false])
    const row = await one('SELECT occurrences, message, resolved_at FROM ops_alerts WHERE id = $1', [first.alert_id])
    assert.deepEqual([row.occurrences, row.message, row.resolved_at], [2, 'still broken', null])
    assert.equal((await one('SELECT count(*)::int AS c FROM ops_alerts')).c, 1)
  })

  test('a resolved alert that happens again reopens and counts as new, so it is notified again', async () => {
    const first = await alert('queue:stuck')
    await db.query(`UPDATE ops_alerts SET resolved_at = now(), notified_at = now() WHERE id = $1`, [first.alert_id])
    const again = await alert('queue:stuck')
    assert.deepEqual([again.alert_id, again.is_new], [first.alert_id, true])
    const row = await one('SELECT resolved_at, notified_at, occurrences FROM ops_alerts WHERE id = $1', [first.alert_id])
    assert.deepEqual([row.resolved_at, row.notified_at, row.occurrences], [null, null, 2])
  })

  test('alerts without a key are always separate rows, and an unknown severity is stored as a warning', async () => {
    const a = await one(`SELECT * FROM ops_record_alert('error', 'catastrophic', 'api/x', 'boom')`)
    const b = await one(`SELECT * FROM ops_record_alert('error', 'critical', 'api/x', 'boom')`)
    assert.notEqual(a.alert_id, b.alert_id)
    assert.deepEqual([a.is_new, b.is_new], [true, true])
    assert.equal((await one('SELECT severity FROM ops_alerts WHERE id = $1', [a.alert_id])).severity, 'warning')
  })

  test('the monitoring tables and function are for the service role only', async () => {
    for (const table of ['ops_alerts', 'cron_runs']) {
      for (const role of ['anon', 'authenticated']) {
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) assert.equal(await can(role, table, privilege), false, `${role} ${privilege} ${table}`)
      }
      assert.equal((await one(`SELECT relrowsecurity AS on FROM pg_class WHERE oid = $1::regclass`, [`public.${table}`])).on, true, table)
    }
    for (const role of ['anon', 'authenticated']) {
      assert.equal((await one(`SELECT has_function_privilege($1, 'ops_record_alert(text, text, text, text, jsonb, text)', 'EXECUTE') AS ok`, [role])).ok, false)
    }
  })

  test('the staff UPDATE policies that bypassed the points functions are gone', async () => {
    const policies = await all(`SELECT tablename, policyname, cmd FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('loyalty_redemptions', 'loyalty_receipts')`)
    assert.deepEqual(policies.filter((p) => p.cmd !== 'SELECT'), [])
    // The read policies members and staff rely on are still there.
    assert.equal(policies.filter((p) => p.cmd === 'SELECT').length, 4)
  })

  test('the signed-in role can read its rows but not admin_notes, and cannot write', async () => {
    for (const table of ['loyalty_redemptions', 'loyalty_receipts']) {
      assert.equal(await canColumn('authenticated', table, 'admin_notes'), false, `${table}.admin_notes`)
      assert.equal(await canColumn('authenticated', table, 'status'), true, `${table}.status`)
      assert.equal(await canColumn('authenticated', table, 'member_id'), true, `${table}.member_id`)
      assert.equal(await canColumn('anon', table, 'status'), false, `${table} anon`)
      for (const privilege of ['INSERT', 'UPDATE', 'DELETE']) {
        assert.equal(await can('authenticated', table, privilege), false, `${privilege} ${table}`)
        assert.equal(await can('anon', table, privilege), false, `anon ${privilege} ${table}`)
      }
    }
    // Every column except admin_notes is still readable.
    const hidden = await all(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name IN ('loyalty_redemptions', 'loyalty_receipts')
         AND NOT has_column_privilege('authenticated', ('public.' || table_name)::regclass, column_name, 'SELECT')`
    )
    assert.deepEqual(hidden.map((c) => c.column_name).sort(), ['admin_notes', 'admin_notes'])
  })

  test('a returning visitor is counted (the function the app always called now exists)', async () => {
    await db.query(`INSERT INTO visitors (fingerprint, session_count) VALUES ('visitor-a', 1)`)
    await db.query(`SELECT increment_visitor_sessions('visitor-a')`)
    await db.query(`SELECT increment_visitor_sessions('visitor-a')`)
    await db.query(`SELECT increment_visitor_sessions('nobody')`)
    assert.equal((await one(`SELECT session_count FROM visitors WHERE fingerprint = 'visitor-a'`)).session_count, 3)
  })

  test('referral counters are incremented in the database, and only the four counters can be named', async () => {
    const participant = await referrer(db, 'ref@example.com', 'REFCODE1')
    assert.equal((await one(`SELECT referral_increment_counter($1, 'total_clicks') AS v`, [participant])).v, 1)
    assert.equal((await one(`SELECT referral_increment_counter($1, 'total_clicks') AS v`, [participant])).v, 2)
    assert.equal((await one(`SELECT referral_increment_counter($1, 'consumer_signups') AS v`, [participant])).v, 1)
    const row = await one(`SELECT total_clicks, consumer_signups, distributor_leads, paid_conversions FROM referral_participants WHERE id = $1`, [participant])
    assert.deepEqual(row, { total_clicks: 2, consumer_signups: 1, distributor_leads: 0, paid_conversions: 0 })
    for (const bad of ['email', 'referral_code', 'total_clicks = 0, email', "x'; DROP TABLE staff; --"]) {
      await assert.rejects(db.query(`SELECT referral_increment_counter($1, $2)`, [participant, bad]), /unknown referral counter/, bad)
    }
    assert.equal((await one(`SELECT referral_increment_counter(gen_random_uuid(), 'total_clicks') AS v`)).v, null, 'an unknown participant changes nothing')
  })

  test('a referred person or a sale can only be recorded once per referrer; a repeat purchase is another sale', async () => {
    const participant = await referrer(db, 'ref2@example.com', 'REFCODE2')
    const event = (type, email, metadata = {}) =>
      db.query(`INSERT INTO referral_events (participant_id, event_type, referred_email, metadata) VALUES ($1, $2, $3, $4::jsonb)`, [participant, type, email, JSON.stringify(metadata)])
    await event('consumer_signup', 'friend@example.com')
    await assert.rejects(event('consumer_signup', 'Friend@Example.com'), /idx_referral_events_signup_once/)
    await event('distributor_lead', 'friend@example.com') // a different kind of event for the same person is fine
    await assert.rejects(event('distributor_lead', 'friend@example.com'), /idx_referral_events_lead_once/)
    await event('paid_conversion', 'friend@example.com', { accelpay_sale_id: 5001 })
    await event('paid_conversion', 'friend@example.com', { accelpay_sale_id: 5002 })
    await assert.rejects(event('paid_conversion', 'friend@example.com', { accelpay_sale_id: 5001 }), /idx_referral_events_conversion_once/)
    // Clicks carry no email and are never limited by these indexes.
    await event('click_consumer', null)
    await event('click_consumer', null)
  })

  test('two members cannot differ only by the capitalisation of their email', async () => {
    await db.query(`INSERT INTO loyalty_members (email, visitor_id) VALUES ('case@example.com', gen_random_uuid())`)
    await assert.rejects(db.query(`INSERT INTO loyalty_members (email, visitor_id) VALUES ('Case@Example.com', gen_random_uuid())`), /idx_loyalty_members_email_lower/)
  })

  test('both migrations can be applied again', async () => {
    await applyMigration(db, '00044_ops_monitoring.sql')
    await applyMigration(db, CLEANUP)
    await applyMigration(db, CLEANUP)
    assert.equal(await canColumn('authenticated', 'loyalty_redemptions', 'admin_notes'), false)
    assert.equal((await one(`SELECT count(*)::int AS c FROM pg_indexes WHERE indexname LIKE 'idx_referral_events_%_once'`)).c, 3)
  })

  test('where existing rows break a new uniqueness rule, that index is skipped and the rest still applies', async () => {
    // A database with the duplicates in place before 00045 runs.
    const dirty = await openDatabase(PGlite, {
      onFile: async (database, file) => {
        if (file !== CLEANUP) return
        await database.query(`INSERT INTO loyalty_members (email, visitor_id) VALUES ('dup@example.com', gen_random_uuid()), ('DUP@example.com', gen_random_uuid())`)
        const p = await referrer(database, 'ref3@example.com', 'REFCODE3')
        await database.query(`INSERT INTO referral_events (participant_id, event_type, referred_email) VALUES ($1, 'consumer_signup', 'twice@example.com'), ($1, 'consumer_signup', 'twice@example.com')`, [p])
      },
    })
    const indexes = (await dirty.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND (indexname LIKE 'idx_referral_events_%_once' OR indexname = 'idx_loyalty_members_email_lower') ORDER BY 1`)).rows.map((r) => r.indexname)
    assert.deepEqual(indexes, ['idx_referral_events_conversion_once', 'idx_referral_events_lead_once'])
    // Nothing was deleted to make room, and the rest of the migration ran.
    assert.equal((await dirty.query(`SELECT count(*)::int AS c FROM loyalty_members WHERE lower(email) = 'dup@example.com'`)).rows[0].c, 2)
    assert.equal((await dirty.query(`SELECT has_column_privilege('authenticated', 'public.loyalty_redemptions', 'admin_notes', 'SELECT') AS ok`)).rows[0].ok, false)
    assert.equal((await dirty.query(`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'referral_increment_counter'`)).rows[0].c, 1)
  })
}

// Migration 00053: a session's page views are counted in one statement.
if (PGlite) {
  const tracking = await openDatabase(PGlite)
  test('a session\'s page views are counted atomically, and only the service role may call it', async () => {
    const visitor = (await tracking.query(`INSERT INTO visitors (fingerprint) VALUES ('fp-1') RETURNING id`)).rows[0].id
    await tracking.query(`INSERT INTO sessions (visitor_id, client_session_id) VALUES ($1, 'sess-1')`, [visitor])
    const bump = async () => (await tracking.query(`SELECT increment_session_pageviews('sess-1') AS n`)).rows[0].n
    const start = (await tracking.query(`SELECT pageview_count AS n FROM sessions WHERE client_session_id = 'sess-1'`)).rows[0].n
    assert.deepEqual([await bump(), await bump(), await bump()], [start + 1, start + 2, start + 3])
    assert.equal((await tracking.query(`SELECT increment_session_pageviews('no-such-session') AS n`)).rows[0].n, null)
    const allowed = async (role) => (await tracking.query(`SELECT has_function_privilege($1, 'increment_session_pageviews(text)', 'EXECUTE') AS ok`, [role])).rows[0].ok
    assert.deepEqual([await allowed('service_role'), await allowed('anon'), await allowed('authenticated')], [true, false, false])
    await applyMigration(tracking, '00053_session_pageview_counter.sql')
    assert.equal(await bump(), start + 4)
  })
}
