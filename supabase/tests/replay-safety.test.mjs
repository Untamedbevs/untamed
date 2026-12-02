// Should-fix 6: the live database has no migration history, so a `supabase db push` (or a person
// running a file by hand) could apply old migrations again. Each one, re-applied to a database that
// already has every migration and real-looking data, must either fail and roll back, or leave every
// row exactly as it was.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { MIGRATIONS_DIR, loadPGlite, migrationFiles, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration replay (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)

  // Data a replay could damage: balances that include credits the old reset formula ignores, orders
  // whose points differ from their subtotal, a purchase not yet sent to Meta, approved posts.
  await db.exec(`
    INSERT INTO loyalty_members (id, email, visitor_id, points_balance)
      VALUES ('11111111-1111-4111-8111-111111111111', 'fan@example.com', gen_random_uuid(), 0);
    INSERT INTO loyalty_transactions (member_id, points, type, description) VALUES
      ('11111111-1111-4111-8111-111111111111', 1000, 'signup_bonus', 'Welcome'),
      ('11111111-1111-4111-8111-111111111111', 1000, 'referral_signup', 'A friend joined'),
      ('11111111-1111-4111-8111-111111111111', 250, 'adjustment', 'Goodwill'),
      ('11111111-1111-4111-8111-111111111111', 4800, 'online_order', 'Order');
    UPDATE loyalty_members SET points_balance = 7050 WHERE id = '11111111-1111-4111-8111-111111111111';
    INSERT INTO loyalty_orders (accelpay_sale_id, email, member_id, subtotal_cents, total_cents, points_awarded, points_claimed, meta_purchase_sent_at)
      VALUES (90000123, 'fan@example.com', '11111111-1111-4111-8111-111111111111', 4800, 5300, 4800, true, NULL),
             (90000124, 'fan@example.com', '11111111-1111-4111-8111-111111111111', 9600, 9900, 0, false, NULL);
  `)

  async function snapshot() {
    const tables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((r) => r.tablename)
    const out = {}
    for (const table of tables) {
      const { rows } = await db.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM public."${table}" t`)
      out[table] = `${rows[0].n}:${rows[0].h}`
    }
    return out
  }

  test('no migration, applied a second time, changes any existing row', async () => {
    const changed = []
    const succeeded = []
    for (const file of migrationFiles()) {
      const before = await snapshot()
      try {
        await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'))
        succeeded.push(file)
      } catch {
        // A replay that fails rolls back as a whole (each file is one transaction): no damage.
        await db.exec('ROLLBACK').catch(() => {})
        continue
      }
      const after = await snapshot()
      const diff = Object.keys({ ...before, ...after }).filter((table) => before[table] !== after[table])
      if (diff.length) changed.push(`${file}: ${diff.join(', ')}`)
    }
    assert.deepEqual(changed, [], 'these migrations changed data when run again')
    assert.ok(succeeded.length > 10, 'most migrations are written to be re-runnable')
  })

  test('the three files that used to damage data are among those that now re-run cleanly', async () => {
    const balance = (await db.query(`SELECT points_balance FROM loyalty_members WHERE email = 'fan@example.com'`)).rows[0].points_balance
    assert.equal(balance, 7050, 'the referral credit and the adjustment are still in the balance (00022 used to wipe them)')
    const unsent = (await db.query(`SELECT count(*)::int AS n FROM loyalty_orders WHERE meta_purchase_sent_at IS NULL`)).rows[0].n
    assert.equal(unsent, 2, 'unsent purchases are still unsent (00027 used to mark them sent)')
    const dupes = (await db.query(`SELECT count(*)::int AS n FROM (SELECT name, address_line1 FROM retail_locations GROUP BY 1, 2 HAVING count(*) > 1) d`)).rows[0].n
    assert.equal(dupes, 0, 'no store is listed twice (00024 used to add them again)')
  })

  test('every migration has a unique version, so the history can be recorded', () => {
    const versions = migrationFiles().map((file) => /^(\d+)_/.exec(file)?.[1])
    assert.ok(versions.every(Boolean), 'every file is <digits>_<name>.sql')
    assert.equal(new Set(versions).size, versions.length, 'no two files share a version')
  })
}
