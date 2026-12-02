// The app names columns in its queries; the database decides whether they exist. Blocker 4 was a
// route selecting loyalty_members.last_name, a column no migration ever created, which failed for
// every member. Each entry here is a column list a route selects, checked against the schema the
// migrations build. Add a line when a route starts reading new columns.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('schema contract (skipped: PGlite is not installed)', { skip: true }, () => {})

const src = path.resolve(import.meta.dirname, '../../src')
/** The value of a string constant in a source file, with `${NAME}` references to other constants filled in. */
function constant(file, name, known = {}) {
  const text = fs.readFileSync(path.join(src, file), 'utf8')
  const match = new RegExp(`const ${name}\\s*=\\s*\\n?\\s*([\`'])([\\s\\S]*?)\\1`).exec(text)
  assert.ok(match, `${name} not found in ${file}`)
  return match[2].replace(/\$\{(\w+)\}/g, (_, ref) => {
    assert.ok(known[ref], `${name} refers to ${ref}, which this test does not know`)
    return known[ref]
  })
}

if (PGlite) {
  const db = await openDatabase(PGlite)
  const MEMBER_PROGRAM_COLUMNS = constant('lib/rewards/eligibility.ts', 'MEMBER_PROGRAM_COLUMNS')

  const contracts = [
    ['loyalty_members', `id, points_balance, email, first_name, ${MEMBER_PROGRAM_COLUMNS}`, 'portal redemption routes'],
    ['loyalty_members', constant('lib/auth/resolve-member.ts', 'LOYALTY_COLUMNS', { MEMBER_PROGRAM_COLUMNS }), 'resolveMember'],
    ['loyalty_members', 'id, is_trade_account', 'creditOnlineOrder'],
    ['loyalty_members', 'residence_state, is_trade_account', 'receipt review'],
    ['loyalty_redemptions', constant('app/api/portal/redemptions/route.ts', 'MEMBER_REDEMPTION_COLUMNS'), 'member redemption list'],
    ['loyalty_redemptions', 'retail_value_cents, member_id, status, created_at', 'yearly cap'],
    ['reward_milestone_claims', 'value_cents, member_id, status, created_at', 'yearly cap'],
    ['loyalty_orders', constant('lib/loyalty/order-admin.ts', 'BASE_COLUMNS'), 'admin orders'],
    ['loyalty_orders', constant('lib/loyalty/order-admin.ts', 'FULFILLMENT_COLUMNS'), 'admin orders (00043)'],
    ['loyalty_orders', 'id, accelpay_sale_id, cancelled_at, points_awarded, points_claimed, points_hold_reason, points_reversed_at', 'handleOrderCancelled'],
    ['loyalty_orders', constant('lib/loyalty/order-status.ts', 'ORDER_STATE_COLUMNS'), 'syncSaleStatus'],
    ['loyalty_orders', 'id, accelpay_sale_id, status, cancelled_at, points_claimed, points_hold_reason, points_reversed_at', 'reconcile status sync'],
    ['loyalty_order_shipments', 'id, order_id, accelpay_shipment_id, status, cancelled, carrier, tracking_number, tracking_link, shipment_updated_at', 'admin orders'],
    ['staff', 'id, email, full_name, role, auth_user_id, is_active', 'resolveStaff and the middleware'],
  ]

  test('every column list a route selects exists in the migrated schema', async () => {
    for (const [table, columns, where] of contracts) {
      await assert.doesNotReject(db.query(`SELECT ${columns} FROM ${table} LIMIT 0`), `${where}: ${table} (${columns})`)
    }
  })

  test('R11: an uploaded file can back only one receipt, and only one post', async () => {
    for (const table of ['loyalty_receipt_assets', 'ugc_submission_assets']) {
      const unique = await db.query(
        `SELECT 1 FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
          WHERE i.indrelid = $1::regclass AND i.indisunique AND i.indnatts = 1 AND a.attname = 's3_key'`,
        [table]
      )
      assert.equal(unique.rows.length, 1, `${table}.s3_key is unique`)
    }
  })

  test('the check itself catches a missing column', async () => {
    await assert.rejects(db.query('SELECT id, last_name FROM loyalty_members LIMIT 0'), /last_name/)
  })
}
