// Migration 00046 (who on staff can read what), run as real SQL in PGlite with row-level
// security switched on for a signed-in staff member of each role.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00046 (skipped: PGlite is not installed)', { skip: true }, () => {})

const MIGRATION = '00046_staff_data_boundaries.sql'
const ROLES = ['super_admin', 'admin', 'contractor_full', 'contractor_limited']

if (PGlite) {
  const db = await openDatabase(PGlite)

  // The harness's auth.uid() is always NULL. Here it reads a session setting, so a query can run
  // "as" a signed-in user, the way Supabase's browser API does.
  await db.exec(`
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA public, auth TO authenticated;
    GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
    GRANT SELECT ON staff TO authenticated;
    GRANT SELECT, UPDATE ON webhook_events, distributor_leads, influencer_leads TO authenticated;
  `)

  const users = {}
  for (const role of [...ROLES, 'inactive_admin', 'customer']) {
    const { rows } = await db.query(`INSERT INTO auth.users (email) VALUES ($1) RETURNING id`, [`${role}@example.com`])
    users[role] = rows[0].id
    if (role === 'customer') continue
    await db.query(
      `INSERT INTO staff (email, full_name, role, auth_user_id, is_active) VALUES ($1, $2, $3, $4, $5)`,
      [`${role}@example.com`, role, role === 'inactive_admin' ? 'admin' : role, users[role], role !== 'inactive_admin']
    )
  }
  await db.query(`INSERT INTO webhook_events (source, payload) VALUES ('untamed-orders', '{"email":"buyer@example.com","shippingDetail":{"address1":"1 Main St"}}'::jsonb)`)
  await db.query(`INSERT INTO distributor_leads (business_name, contact_name, email, business_type) VALUES ('Gulf Liquors', 'Dana', 'dana@example.com', 'liquor_store')`)
  await db.query(
    `INSERT INTO influencer_leads (name, email, location, primary_platform, handle, profile_url, follower_tier, content_focus, is_21, audience_is_21)
     VALUES ('Riley', 'riley@example.com', 'Tampa, FL', 'instagram', 'riley', 'https://instagram.com/riley', 'micro', 'hosting', true, true)`
  )

  /** Run one statement as this signed-in user, under row-level security. */
  async function as(who, sql) {
    await db.exec(`SET test.uid = '${users[who]}'; SET ROLE authenticated;`)
    try {
      return await db.query(sql)
    } finally {
      await db.exec(`RESET ROLE; RESET test.uid;`)
    }
  }
  const visible = async (who, table) => (await as(who, `SELECT count(*)::int AS c FROM ${table}`)).rows[0].c
  const updated = async (who, table) => (await as(who, `UPDATE ${table} SET updated_at = now() RETURNING id`)).rows.length

  test('raw order payloads (buyer names and addresses) are readable by admins only', async () => {
    assert.equal(await visible('super_admin', 'webhook_events'), 1)
    assert.equal(await visible('admin', 'webhook_events'), 1)
    assert.equal(await visible('contractor_full', 'webhook_events'), 0, 'full contractors could read these before')
    assert.equal(await visible('contractor_limited', 'webhook_events'), 0)
    assert.equal(await visible('inactive_admin', 'webhook_events'), 0, 'a deactivated admin sees nothing')
    assert.equal(await visible('customer', 'webhook_events'), 0)
  })

  test('retail and creator leads are closed to limited contractors and open to other staff', async () => {
    for (const table of ['distributor_leads', 'influencer_leads']) {
      for (const role of ['super_admin', 'admin', 'contractor_full']) {
        assert.equal(await visible(role, table), 1, `${role} reads ${table}`)
        assert.equal(await updated(role, table), 1, `${role} updates ${table}`)
      }
      assert.equal(await visible('contractor_limited', table), 0, `limited contractor reads ${table}`)
      assert.equal(await updated('contractor_limited', table), 0, `limited contractor updates ${table}`)
      assert.equal(await visible('inactive_admin', table), 0)
      assert.equal(await visible('customer', table), 0)
    }
  })

  test('a business still sees the lead tied to its own sign-in', async () => {
    await db.query(`UPDATE distributor_leads SET auth_user_id = $1`, [users.customer])
    assert.equal(await visible('customer', 'distributor_leads'), 1)
    await db.query(`UPDATE distributor_leads SET auth_user_id = NULL`)
  })

  test('running the migration again changes nothing and leaves one policy of each kind', async () => {
    await applyMigration(db, MIGRATION)
    await applyMigration(db, MIGRATION)
    const { rows } = await db.query(
      `SELECT tablename, cmd, count(*)::int AS n FROM pg_policies
       WHERE tablename IN ('webhook_events', 'distributor_leads', 'influencer_leads') AND (policyname ILIKE '%staff%' OR policyname ILIKE 'Admins can read webhook%')
       GROUP BY tablename, cmd ORDER BY tablename, cmd`
    )
    assert.deepEqual(rows, [
      { tablename: 'distributor_leads', cmd: 'SELECT', n: 1 },
      { tablename: 'distributor_leads', cmd: 'UPDATE', n: 1 },
      { tablename: 'influencer_leads', cmd: 'SELECT', n: 1 },
      { tablename: 'influencer_leads', cmd: 'UPDATE', n: 1 },
      { tablename: 'webhook_events', cmd: 'SELECT', n: 1 },
    ])
    assert.equal(await visible('admin', 'webhook_events'), 1)
    assert.equal(await visible('contractor_full', 'webhook_events'), 0)
  })
}
