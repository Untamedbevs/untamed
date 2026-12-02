// Migration 00043 (order fulfillment, held points, reversals), run as real SQL in PGlite.
//
// The database is seeded the way production looks before the migration (orders whose stored payload
// carries retailerSales and shippingDetail, and fulfillment webhook events that never matched), the
// migration is applied, and the backfill and every new function are checked. Throughout, the rule the
// points model is built on must hold: a member's balance equals their points history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00043 (skipped: PGlite is not installed)', { skip: true }, () => {})

const MIGRATION = '00043_order_fulfillment_holds_and_reversals.sql'

if (PGlite) {
  let seeded = {}

  // Production-shaped rows, inserted just before 00043 runs.
  async function seedLikeProduction(db) {
    const member = (await db.query(
      `INSERT INTO loyalty_members (email, visitor_id, points_balance) VALUES ('buyer@example.com', gen_random_uuid(), 0) RETURNING id`
    )).rows[0].id

    const sale = (id, retailerSaleIds, province, country = 'US') => ({
      id, status: 'processing', createdAt: 1790000000,
      retailerSales: retailerSaleIds.map((rid) => ({ id: rid, status: 'processing', shippingDetail: { province, country } })),
      shippingDetail: province ? { province, country, city: 'X' } : undefined,
    })
    // order A: one retailer sale, FL. order B: two retailer sales, OH. order C: July-style payload with
    // neither. order D: shipped outside the US. Each credited through the pre-00043 function.
    const orders = [
      [9001, sale(9001, [501], 'FL')],
      [9002, sale(9002, [502, 503], 'oh')],
      [9003, { id: 9003, status: 'complete', items: [], subtotal: 24 }],
      [9004, sale(9004, [504], 'ON', 'CA')],
    ]
    for (const [saleId, payload] of orders) {
      await db.query(`SELECT * FROM loyalty_credit_online_order($1::jsonb, $2)`, [
        JSON.stringify({ accelpay_sale_id: saleId, email: 'buyer@example.com', status: payload.status, subtotal_cents: 2400, points_awarded: 2400, raw_payload: payload }),
        member,
      ])
    }

    const event = (payload, receivedAt) =>
      db.query(`INSERT INTO webhook_events (source, event_type, accelpay_sale_id, payload, received_at) VALUES ('untamed-order-fulfillment', $1, $2, $3::jsonb, $4)`, [
        payload.status ?? null, payload.saleId ?? null, JSON.stringify(payload), receivedAt,
      ])
    const shipment = (id, saleId, status, updatedAt, extra = {}) =>
      ({ id, saleId, status, updatedAt, carrier: 'ups', trackingNumber: `1Z${id}`, trackingLink: `https://track.test/${id}`, cancelled: false, history: [], ...extra })

    // Shipment 7001 for order A: three events, stored out of order. The newest (delivered) must win.
    await event(shipment(7001, 501, 'in_transit', 1790000200), '2026-11-02T00:00:00Z')
    await event(shipment(7001, 501, 'delivered', 1790000900), '2026-11-01T00:00:00Z')
    await event(shipment(7001, 501, 'info_received', 1790000100), '2026-11-03T00:00:00Z')
    // Order B ships in two boxes: one delivered, one still in transit.
    await event(shipment(7002, 502, 'delivered', 1790000900), '2026-11-04T00:00:00Z')
    await event(shipment(7003, 503, 'in_transit', 1790000500), '2026-11-04T00:00:00Z')
    // A shipment for a retailer sale no order has (its order was never recorded).
    await event(shipment(7004, 599, 'in_transit', 1790000500), '2026-11-05T00:00:00Z')
    // Things the backfill must skip: no sale id, a sale-shaped payload, a different source.
    await event({ id: 7005, status: 'processed', carrier: 'ups', history: [], updatedAt: 0 }, '2026-11-05T00:00:00Z')
    await event({ id: 9001, status: 'fulfilled', saleListings: [] }, '2026-11-05T00:00:00Z')
    await db.query(`INSERT INTO webhook_events (source, payload) VALUES ('untamed-orders', $1::jsonb)`, [JSON.stringify(shipment(7999, 501, 'delivered', 1790009999))])
    // R4: a delivery stored without authentication (open mode) is never applied by the backfill.
    await db.query(`INSERT INTO webhook_events (source, payload, received_at) VALUES ('untamed-order-fulfillment:unverified', $1::jsonb, '2026-11-06T00:00:00Z')`, [JSON.stringify(shipment(7006, 504, 'delivered', 1790000900))])
    // R4: a stored cancellation is left for staff, not turned into a cancelled shipment.
    await event(shipment(7007, 504, 'info_received', 1790000900, { cancelled: true }), '2026-11-06T00:00:00Z')
    // R4: a time later than the delivery's own receipt is capped at the receipt.
    await event(shipment(7009, 598, 'in_transit', 4000000000), '2026-11-05T00:00:00Z')

    seeded = { member }
  }

  const db = await openDatabase(PGlite, {
    onFile: async (database, file) => { if (file === MIGRATION) await seedLikeProduction(database) },
  })

  const one = async (sql, params) => (await db.query(sql, params)).rows[0]
  const all = async (sql, params) => (await db.query(sql, params)).rows
  const touched = new Set()
  let n = 0
  async function member({ balance = 0, trade = false } = {}) {
    n += 1
    const row = await one(
      `INSERT INTO loyalty_members (email, visitor_id, points_balance, is_trade_account) VALUES ($1, gen_random_uuid(), 0, $2) RETURNING id, email`,
      [`fan${n}@example.com`, trade]
    )
    if (balance) await db.query(`SELECT * FROM loyalty_apply_points($1, $2, 'adjustment', 'seed')`, [row.id, balance])
    touched.add(row.id)
    return row
  }
  const balance = async (id) => (await one('SELECT points_balance FROM loyalty_members WHERE id = $1', [id])).points_balance
  const history = async (id) => Number((await one('SELECT COALESCE(SUM(points), 0) AS s FROM loyalty_transactions WHERE member_id = $1', [id])).s)
  const orderRow = async (saleId) => one('SELECT * FROM loyalty_orders WHERE accelpay_sale_id = $1', [saleId])
  let nextSale = 20000
  const credit = async (email, memberId, extra = {}) => {
    const saleId = extra.accelpay_sale_id ?? ++nextSale
    const row = await one(`SELECT * FROM loyalty_credit_online_order($1::jsonb, $2)`, [
      JSON.stringify({ accelpay_sale_id: saleId, email, status: 'processing', subtotal_cents: 4000, points_awarded: 4000, ...extra }),
      memberId,
    ])
    return { ...row, saleId }
  }
  const ship = async (fields) => one(`SELECT * FROM loyalty_record_shipment($1::jsonb)`, [JSON.stringify(fields)])

  test('backfill: retailer sale ids and the ship-to state come from each stored payload', async () => {
    assert.deepEqual((await orderRow(9001)).retailer_sale_ids, [501])
    assert.deepEqual([...(await orderRow(9002)).retailer_sale_ids].sort(), [502, 503])
    assert.deepEqual((await orderRow(9003)).retailer_sale_ids, [], 'a payload without retailerSales stays empty')
    assert.equal((await orderRow(9001)).ship_state, 'FL')
    assert.equal((await orderRow(9002)).ship_state, 'OH', 'lower case is normalised')
    assert.equal((await orderRow(9003)).ship_state, null)
    assert.equal((await orderRow(9004)).ship_state, null, 'a non-US province is not a US state')
  })

  test('backfill: stored fulfillment events become shipments, newest event per shipment, matched by retailer sale', async () => {
    const shipments = await all('SELECT accelpay_shipment_id, retailer_sale_id, status, order_id, tracking_number FROM loyalty_order_shipments ORDER BY accelpay_shipment_id')
    assert.deepEqual(shipments.map((s) => Number(s.accelpay_shipment_id)), [7001, 7002, 7003, 7004, 7009])
    const byId = Object.fromEntries(shipments.map((s) => [Number(s.accelpay_shipment_id), s]))
    assert.equal(byId[7001].status, 'delivered', 'the newest event wins, whatever order they were stored in')
    assert.equal(byId[7001].order_id, (await orderRow(9001)).id)
    assert.equal(byId[7002].order_id, (await orderRow(9002)).id)
    assert.equal(byId[7003].order_id, (await orderRow(9002)).id)
    assert.equal(byId[7004].order_id, null, 'a shipment with no order is kept, unattached')
    assert.equal(byId[7001].tracking_number, '1Z7001')
  })

  test('R4: the backfill applies no unauthenticated delivery, no stored cancellation, and no time after receipt', async () => {
    const ids = (await all('SELECT accelpay_shipment_id FROM loyalty_order_shipments')).map((r) => Number(r.accelpay_shipment_id))
    assert.equal(ids.includes(7006), false, 'an unverified delivery is never applied')
    assert.equal(ids.includes(7007), false, 'a stored cancellation is left in webhook_events for staff')
    assert.equal((await orderRow(9004)).fulfillment_status, null)
    const future = await one('SELECT shipment_updated_at FROM loyalty_order_shipments WHERE accelpay_shipment_id = 7009')
    assert.equal(new Date(future.shipment_updated_at).toISOString(), '2026-11-05T00:00:00.000Z')
  })

  test('backfill: each order gets a fulfillment status; "delivered" means every box arrived', async () => {
    assert.equal((await orderRow(9001)).fulfillment_status, 'delivered')
    assert.equal((await orderRow(9002)).fulfillment_status, 'in_transit', 'one of two boxes is still in transit')
    assert.equal((await orderRow(9003)).fulfillment_status, null)
    assert.ok((await orderRow(9001)).fulfillment_updated_at)
  })

  test('backfill: no points change', async () => {
    assert.equal(await balance(seeded.member), 9600)
    assert.equal(await history(seeded.member), 9600)
    const ledger = await all(`SELECT type, points FROM loyalty_transactions WHERE member_id = $1`, [seeded.member])
    assert.deepEqual(ledger.map((t) => t.type), ['online_order', 'online_order', 'online_order', 'online_order'])
    for (const saleId of [9001, 9002, 9003, 9004]) {
      const o = await orderRow(saleId)
      assert.equal(o.points_claimed, true)
      assert.equal(o.points_hold_reason, null)
      assert.equal(o.points_reversed, 0)
    }
  })

  test('the migration can be applied again without changing anything', async () => {
    const snapshot = async () => ({
      orders: await all('SELECT accelpay_sale_id, retailer_sale_ids, ship_state, fulfillment_status, points_claimed, points_hold_reason FROM loyalty_orders ORDER BY accelpay_sale_id'),
      shipments: await all('SELECT accelpay_shipment_id, status, order_id, cancelled FROM loyalty_order_shipments ORDER BY accelpay_shipment_id'),
      ledger: await all('SELECT member_id, points, type FROM loyalty_transactions ORDER BY created_at, id'),
      balances: await all('SELECT id, points_balance FROM loyalty_members ORDER BY id'),
    })
    const before = await snapshot()
    await applyMigration(db, MIGRATION)
    await applyMigration(db, MIGRATION)
    assert.deepEqual(await snapshot(), before)
  })

  test('an order with no hold is credited exactly as before the migration', async () => {
    const m = await member()
    const first = await credit(m.email, m.id, { ship_state: 'FL', retailer_sale_ids: [611] })
    assert.equal(first.result, 'credited')
    assert.equal(first.points, 4000)
    assert.equal((await credit(m.email, m.id, { accelpay_sale_id: first.saleId })).result, 'duplicate')
    assert.equal(await balance(m.id), 4000)
    const o = await orderRow(first.saleId)
    assert.equal(o.ship_state, 'FL')
    assert.deepEqual(o.retailer_sale_ids, [611])
  })

  test('a held order is saved without points, and nothing but a release credits it', async () => {
    const m = await member()
    const held = await credit(m.email, m.id, { ship_state: 'TX', points_hold_reason: 'state_not_eligible' })
    assert.equal(held.result, 'held')
    assert.equal(held.points, 0)
    let o = await orderRow(held.saleId)
    assert.equal(o.points_claimed, false)
    assert.equal(o.points_awarded, 4000, 'the amount is kept, so nothing is lost')
    assert.equal(o.member_id, m.id)
    assert.equal(await balance(m.id), 0)

    // A retry without a hold (a rule changed, or old code) must not let it through.
    assert.equal((await credit(m.email, m.id, { accelpay_sale_id: held.saleId })).result, 'duplicate')
    // Nor the sign-in recovery.
    assert.equal((await one('SELECT loyalty_claim_pending_orders($1, $2) AS pts', [m.id, m.email])).pts, 0)
    assert.equal((await one('SELECT loyalty_award_order($1, $2) AS pts', [o.id, m.id])).pts, 0)
    assert.equal(await balance(m.id), 0)
    assert.equal((await orderRow(held.saleId)).points_hold_reason, 'state_not_eligible')

    const released = await one('SELECT * FROM loyalty_release_order_hold($1, NULL)', [o.id])
    assert.deepEqual([released.result, released.points], ['credited', 4000])
    o = await orderRow(held.saleId)
    assert.equal(o.points_hold_reason, null)
    assert.equal(o.points_claimed, true)
    assert.match(o.points_note, /state_not_eligible/)
    assert.equal(await balance(m.id), 4000)

    assert.equal((await one('SELECT * FROM loyalty_release_order_hold($1, NULL)', [o.id])).result, 'already_credited')
    assert.equal(await balance(m.id), 4000, 'released once')
    assert.equal(await history(m.id), 4000)
  })

  test('a held order with no member yet is released to pending, then credited when they sign in', async () => {
    const m = await member()
    const held = await credit(m.email, null, { points_hold_reason: 'state_unknown' })
    assert.equal(held.result, 'held')
    const o = await orderRow(held.saleId)
    assert.equal((await one('SELECT loyalty_claim_pending_orders($1, $2) AS pts', [m.id, m.email])).pts, 0, 'held: not claimable')
    assert.equal((await orderRow(held.saleId)).member_id, m.id, 'but it is now linked to the member')
    const released = await one('SELECT * FROM loyalty_release_order_hold($1, NULL)', [o.id])
    assert.equal(released.result, 'credited')
    assert.equal(await balance(m.id), 4000)

    // And one that truly has no member when released:
    const other = await credit('nobody-yet@example.com', null, { points_hold_reason: 'state_unknown' })
    const pending = await one('SELECT * FROM loyalty_release_order_hold($1, NULL)', [(await orderRow(other.saleId)).id])
    assert.deepEqual([pending.result, pending.points], ['pending', 4000])
    const late = await member()
    await db.query(`UPDATE loyalty_orders SET email = $1 WHERE accelpay_sale_id = $2`, [late.email, other.saleId])
    assert.equal((await one('SELECT loyalty_claim_pending_orders($1, $2) AS pts', [late.id, late.email])).pts, 4000)
  })

  test('a retry can place a hold on an order that is saved but not yet credited, and fills in missing details', async () => {
    const m = await member()
    const pending = await credit(m.email, null) // no member at first: pending
    assert.equal(pending.result, 'pending')
    const retry = await credit(m.email, m.id, { accelpay_sale_id: pending.saleId, points_hold_reason: 'trade_account', ship_state: 'FL', retailer_sale_ids: [777] })
    assert.equal(retry.result, 'duplicate')
    const o = await orderRow(pending.saleId)
    assert.equal(o.points_hold_reason, 'trade_account')
    assert.equal(o.ship_state, 'FL')
    assert.deepEqual(o.retailer_sale_ids, [777])
    assert.equal(await balance(m.id), 0)
    // A hold never lands on an order that already has its points.
    const paid = await credit(m.email, m.id)
    await credit(m.email, m.id, { accelpay_sale_id: paid.saleId, points_hold_reason: 'state_not_eligible' })
    assert.equal((await orderRow(paid.saleId)).points_hold_reason, null)
    assert.equal(await balance(m.id), 4000)
  })

  test('a refund reverses the points once', async () => {
    const m = await member()
    const order = await credit(m.email, m.id)
    const o = await orderRow(order.saleId)
    const reversed = await one(`SELECT * FROM loyalty_reverse_order($1, 'refund', NULL)`, [o.id])
    assert.deepEqual([reversed.result, reversed.reversed, reversed.shortfall, reversed.new_balance], ['reversed', 4000, 0, 0])
    assert.equal(await balance(m.id), 0)
    assert.equal(await history(m.id), 0)
    const ledger = await all(`SELECT type, points, order_id FROM loyalty_transactions WHERE member_id = $1 ORDER BY created_at, points DESC`, [m.id])
    assert.deepEqual(ledger.map((t) => [t.type, t.points]), [['online_order', 4000], ['reversal', -4000]])
    assert.equal(ledger[1].order_id, o.id)

    const again = await one(`SELECT * FROM loyalty_reverse_order($1, 'refund', NULL)`, [o.id])
    assert.equal(again.result, 'already_reversed')
    assert.equal(await balance(m.id), 0)
    const after = await orderRow(order.saleId)
    assert.equal(after.points_reversed, 4000)
    assert.ok(after.points_reversed_at)
    // A late delivery of the same sale must not credit it again.
    assert.equal((await credit(m.email, m.id, { accelpay_sale_id: order.saleId })).result, 'duplicate')
    assert.equal(await balance(m.id), 0)
  })

  test('a reversal never takes the balance below zero, and reports what it could not take', async () => {
    const m = await member()
    const order = await credit(m.email, m.id)
    await db.query(`SELECT * FROM loyalty_redeem_reward($1, 'tee', 'Untamed tee', 3000)`, [m.id])
    assert.equal(await balance(m.id), 1000)
    const reversed = await one(`SELECT * FROM loyalty_reverse_order($1, 'refund', NULL)`, [(await orderRow(order.saleId)).id])
    assert.deepEqual([reversed.result, reversed.reversed, reversed.shortfall, reversed.new_balance], ['reversed', 1000, 3000, 0])
    assert.equal(await balance(m.id), 0)
    assert.equal(await history(m.id), 0)
    assert.equal((await orderRow(order.saleId)).points_reversed, 1000)
  })

  test('reversing an order that was never credited holds it, so it cannot be credited later', async () => {
    const m = await member()
    const pending = await credit(m.email, null)
    const o = await orderRow(pending.saleId)
    const result = await one(`SELECT * FROM loyalty_reverse_order($1, 'cancelled before signup', NULL)`, [o.id])
    assert.deepEqual([result.result, result.reversed], ['held', 0])
    assert.equal((await orderRow(pending.saleId)).points_hold_reason, 'cancelled')
    assert.equal((await one('SELECT loyalty_claim_pending_orders($1, $2) AS pts', [m.id, m.email])).pts, 0)
    assert.equal(await balance(m.id), 0)
    assert.equal((await one(`SELECT * FROM loyalty_reverse_order(gen_random_uuid(), 'x', NULL)`)).result, 'not_found')
  })

  test('a shipment event finds its order through the retailer sale id, never the brand sale id', async () => {
    const m = await member()
    const order = await credit(m.email, m.id, { retailer_sale_ids: [8101] })
    const o = await orderRow(order.saleId)
    const recorded = await ship({ accelpay_shipment_id: 5101, retailer_sale_id: 8101, status: 'in_transit', carrier: 'ups', tracking_number: '1Z', shipment_updated_at: '2026-11-10T00:00:00Z' })
    assert.deepEqual([recorded.result, recorded.order_id, recorded.fulfillment_status, recorded.all_cancelled], ['recorded', o.id, 'in_transit', false])
    assert.equal((await orderRow(order.saleId)).fulfillment_status, 'in_transit')

    // A shipment whose retailer sale id happens to equal another order's BRAND sale id must not match it.
    const unmatched = await ship({ accelpay_shipment_id: 5102, retailer_sale_id: order.saleId, status: 'delivered' })
    assert.equal(unmatched.result, 'unmatched')
    assert.equal((await orderRow(order.saleId)).fulfillment_status, 'in_transit')
  })

  test('shipment events are idempotent, and a stale one never moves an order backwards', async () => {
    const m = await member()
    const order = await credit(m.email, m.id, { retailer_sale_ids: [8201] })
    const at = (minute) => `2026-11-10T00:${String(minute).padStart(2, '0')}:00Z`
    await ship({ accelpay_shipment_id: 5201, retailer_sale_id: 8201, status: 'delivered', shipment_updated_at: at(30) })
    const stale = await ship({ accelpay_shipment_id: 5201, retailer_sale_id: 8201, status: 'in_transit', shipment_updated_at: at(10) })
    assert.equal(stale.result, 'stale')
    assert.equal((await orderRow(order.saleId)).fulfillment_status, 'delivered')
    await ship({ accelpay_shipment_id: 5201, retailer_sale_id: 8201, status: 'delivered', shipment_updated_at: at(30) })
    assert.equal((await one('SELECT count(*)::int AS c FROM loyalty_order_shipments WHERE accelpay_shipment_id = 5201')).c, 1)
  })

  test('a shipment that arrives before its order is kept and attached when the order is saved', async () => {
    const m = await member()
    const early = await ship({ accelpay_shipment_id: 5301, retailer_sale_id: 8301, status: 'out_for_delivery', shipment_updated_at: '2026-11-11T00:00:00Z' })
    assert.equal(early.result, 'unmatched')
    const order = await credit(m.email, m.id, { retailer_sale_ids: [8301] })
    const o = await orderRow(order.saleId)
    assert.equal(o.fulfillment_status, 'out_for_delivery')
    assert.equal((await one('SELECT order_id FROM loyalty_order_shipments WHERE accelpay_shipment_id = 5301')).order_id, o.id)
    assert.equal(await balance(m.id), 4000, 'attaching a shipment has nothing to do with points')
  })

  test('an order is cancelled only when every shipment is; a cancelled shipment stays cancelled', async () => {
    const m = await member()
    const order = await credit(m.email, m.id, { retailer_sale_ids: [8401, 8402] })
    await ship({ accelpay_shipment_id: 5401, retailer_sale_id: 8401, status: 'in_transit', shipment_updated_at: '2026-11-12T00:00:00Z' })
    const one_cancelled = await ship({ accelpay_shipment_id: 5402, retailer_sale_id: 8402, status: 'info_received', cancelled: true, shipment_updated_at: '2026-11-12T00:00:00Z' })
    assert.deepEqual([one_cancelled.fulfillment_status, one_cancelled.all_cancelled], ['in_transit', false])
    const both = await ship({ accelpay_shipment_id: 5401, retailer_sale_id: 8401, status: 'in_transit', cancelled: true, shipment_updated_at: '2026-11-12T01:00:00Z' })
    assert.deepEqual([both.fulfillment_status, both.all_cancelled], ['cancelled', true])
    // A later event for the same shipment without the flag does not un-cancel it.
    const later = await ship({ accelpay_shipment_id: 5401, retailer_sale_id: 8401, status: 'in_transit', cancelled: false, shipment_updated_at: '2026-11-12T02:00:00Z' })
    assert.equal(later.fulfillment_status, 'cancelled')
    assert.equal(await balance(m.id), 4000, 'recording a cancellation does not itself touch points')
    assert.equal((await orderRow(order.saleId)).fulfillment_status, 'cancelled')
  })

  test('R6: one retailer cancelling does not cancel an order another retailer has not been heard from', async () => {
    const m = await member()
    await credit(m.email, m.id, { retailer_sale_ids: [8601, 8602] })
    const first = await ship({ accelpay_shipment_id: 5601, retailer_sale_id: 8601, status: 'info_received', cancelled: true })
    assert.equal(first.all_cancelled, false)
    assert.notEqual(first.fulfillment_status, 'cancelled')
    const second = await ship({ accelpay_shipment_id: 5602, retailer_sale_id: 8602, status: 'delivered' })
    assert.deepEqual([second.fulfillment_status, second.all_cancelled], ['delivered', false])

    await credit(m.email, m.id, { retailer_sale_ids: [8611, 8612] })
    await ship({ accelpay_shipment_id: 5611, retailer_sale_id: 8611, cancelled: true })
    const both = await ship({ accelpay_shipment_id: 5612, retailer_sale_id: 8612, cancelled: true })
    assert.deepEqual([both.fulfillment_status, both.all_cancelled], ['cancelled', true])
  })

  test('R6: an order whose every retailer sale was cancelled before it arrived is saved held, not credited', async () => {
    const m = await member()
    await ship({ accelpay_shipment_id: 5701, retailer_sale_id: 8701, status: 'info_received', cancelled: true })
    const order = await credit(m.email, m.id, { retailer_sale_ids: [8701] })
    assert.deepEqual([order.result, order.points], ['held', 0])
    const o = await orderRow(order.saleId)
    assert.equal(o.points_hold_reason, 'cancelled')
    assert.equal(o.fulfillment_status, 'cancelled')
    assert.equal(await balance(m.id), 0)
    assert.equal((await one('SELECT loyalty_award_order($1, $2) AS pts', [o.id, m.id])).pts, 0)

    // One retailer of two cancelled early: the order is credited as usual.
    await ship({ accelpay_shipment_id: 5702, retailer_sale_id: 8702, cancelled: true })
    assert.equal((await credit(m.email, m.id, { retailer_sale_ids: [8702, 8703] })).result, 'credited')
  })

  test('R6: the hold on a cancelled or reversed order cannot be released', async () => {
    const m = await member()
    const held = await credit(m.email, m.id, { points_hold_reason: 'state_not_eligible' })
    const o = await orderRow(held.saleId)
    await db.query(`UPDATE loyalty_orders SET cancelled_at = now() WHERE id = $1`, [o.id])
    assert.equal((await one('SELECT * FROM loyalty_release_order_hold($1, NULL)', [o.id])).result, 'cancelled')

    const other = await credit(m.email, m.id, { points_hold_reason: 'state_unknown' })
    const r = await orderRow(other.saleId)
    await db.query(`SELECT * FROM loyalty_reverse_order($1, 'cancelled', NULL)`, [r.id])
    assert.equal((await one('SELECT * FROM loyalty_release_order_hold($1, NULL)', [r.id])).result, 'cancelled')
    assert.equal(await balance(m.id), 0)
  })

  test('an unknown shipment status never reads as delivered', async () => {
    const m = await member()
    const order = await credit(m.email, m.id, { retailer_sale_ids: [8501, 8502] })
    await ship({ accelpay_shipment_id: 5501, retailer_sale_id: 8501, status: 'delivered' })
    await ship({ accelpay_shipment_id: 5502, retailer_sale_id: 8502, status: 'held_at_customs' })
    assert.equal((await orderRow(order.saleId)).fulfillment_status, 'held_at_customs')
    await assert.rejects(ship({ retailer_sale_id: 1 }), /needs accelpay_shipment_id/)
  })

  test('only the service role can call the new functions or touch the shipments table', async () => {
    const fns = [
      'loyalty_award_order(uuid, uuid)', 'loyalty_credit_online_order(jsonb, uuid)', 'loyalty_release_order_hold(uuid, uuid)',
      'loyalty_reverse_order(uuid, text, uuid)', 'loyalty_record_shipment(jsonb)', 'loyalty_refresh_order_fulfillment(uuid)',
    ]
    for (const fn of fns) {
      for (const role of ['anon', 'authenticated']) {
        assert.equal((await one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, fn])).ok, false, `${role} ${fn}`)
      }
      assert.equal((await one(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS ok`, [fn])).ok, true, fn)
    }
    assert.equal((await one(`SELECT relrowsecurity AS on FROM pg_class WHERE oid = 'public.loyalty_order_shipments'::regclass`)).on, true)
    for (const privilege of ['INSERT', 'UPDATE', 'DELETE']) {
      assert.equal((await one(`SELECT has_table_privilege('authenticated', 'public.loyalty_order_shipments', $1) AS ok`, [privilege])).ok, false, privilege)
    }
    assert.equal((await one(`SELECT has_table_privilege('anon', 'public.loyalty_order_shipments', 'SELECT') AS ok`)).ok, false)
  })

  test('every member the tests touched has a balance equal to their history, and none is negative', async () => {
    for (const id of [...touched, seeded.member]) {
      assert.equal(await balance(id), await history(id), id)
      assert.ok((await balance(id)) >= 0, id)
    }
    // Each order is in the ledger as an online_order at most once.
    const dupes = await all(`SELECT order_id FROM loyalty_transactions WHERE type = 'online_order' AND order_id IS NOT NULL GROUP BY order_id HAVING count(*) > 1`)
    assert.deepEqual(dupes, [])
  })
}
