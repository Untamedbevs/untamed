// The admin Orders view: who can see it, who can change points from it, and that each change goes
// through the locked points functions exactly once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'
import { installPointsFunctions } from '../docs/statecharts/replay/order-points/points-functions.mjs'

const list = await import('@/app/api/admin/orders/route')
const action = await import('@/app/api/admin/orders/[id]/route')
const { escapeLike, parseOrderSearch, parseOrderFilter } = await import('@/lib/loyalty/order-admin')
const { creditOnlineOrder } = await import('@/lib/loyalty/orders')

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}

function setup(role) {
  const db = resetWorld({
    tables: {
      staff: role ? [{ id: 'staff-1', auth_user_id: 'user-1', email: 'staff@example.com', full_name: 'Staff', role, is_active: true }] : [],
      loyalty_members: [{ id: 'member-1', email: 'fan@example.com', points_balance: 0, is_trade_account: false }],
      loyalty_orders: [], loyalty_transactions: [], loyalty_order_attributions: [], loyalty_order_shipments: [], staff_audit_log: [],
    },
    unique: { loyalty_orders: [['accelpay_sale_id']] },
    user: { id: 'user-1', email: role ? 'staff@example.com' : 'customer@example.com' },
  })
  db.functions.ops_record_alert = () => [{ alert_id: 'a', is_new: false }]
  return installPointsFunctions(db)
}
const sale = (saleId, shipState) => ({ saleId, email: 'fan@example.com', name: 'Pat Fan', status: 'processing', subtotalCents: 4000, totalCents: 4400, taxCents: 400, deliveryCents: 0, discountCents: 0, packCount: 2, items: [], shipState, retailerSaleIds: [saleId + 5000], acceptsMarketing: null, raw: null })
const post = (id, body) => action.POST(jsonRequest(`https://site.test/api/admin/orders/${id}`, { body }), { params: Promise.resolve({ id }) })
const get = (query = '') => list.GET(Object.assign(new Request(`https://site.test/api/admin/orders${query}`), { nextUrl: new URL(`https://site.test/api/admin/orders${query}`) }))

test('customers and limited contractors cannot list orders', async () => {
  setup(null)
  assert.equal((await get()).status, 401)
  setup('contractor_limited')
  assert.equal((await get()).status, 401)
  world.user = null
  assert.equal((await get()).status, 401)
})

test('contractors can read orders but not change points; admins can', async () => {
  for (const [role, canAct] of [['contractor_full', false], ['admin', true], ['super_admin', true]]) {
    const db = setup(role)
    await creditOnlineOrder(db, sale(3001, 'FL'))
    const response = await get()
    assert.equal(response.status, 200, role)
    const body = await response.json()
    assert.equal(body.orders.length, 1, role)
    assert.equal(body.canAct, canAct, role)
    assert.equal(body.migrationPending, false, role)
    const attempt = await post(db.tables.loyalty_orders[0].id, { action: 'reverse_points', note: 'refund' })
    assert.equal(attempt.status, canAct ? 200 : 401, role)
    assert.equal(db.tables.loyalty_members[0].points_balance, canAct ? 0 : 4000, role)
  }
})

test('releasing a hold from the page credits once and is written to the audit log', async () => {
  const db = setup('admin')
  const held = await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, () => creditOnlineOrder(db, sale(3002, 'CA')))
  assert.equal(held.status, 'held')
  const body = await (await get('?filter=held')).json()
  assert.equal(body.orders.length, 1)
  assert.equal(body.counts.held, 1)

  const first = await post(held.orderId, { action: 'release_hold' })
  assert.deepEqual(await first.json(), { ok: true, result: 'credited', points: 4000 })
  assert.equal(db.tables.loyalty_members[0].points_balance, 4000)
  const second = await post(held.orderId, { action: 'release_hold' })
  assert.equal(second.status, 409)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4000, 'credited once')
  assert.deepEqual(db.tables.staff_audit_log.map((row) => [row.action, row.entity_id, row.staff_id]), [['order.release_hold', held.orderId, 'staff-1']])
})

test('reversing needs a reason, happens once, and reports points that were already spent', async () => {
  const db = setup('admin')
  const credited = await creditOnlineOrder(db, sale(3003, 'FL'))
  assert.equal((await post(credited.orderId, { action: 'reverse_points' })).status, 400, 'a reason is required')
  assert.equal((await post(credited.orderId, { action: 'reverse_points', note: '   ' })).status, 400)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4000)

  // The member spends 1,500 before the refund is processed.
  await db.rpc('loyalty_apply_points', { p_member_id: 'member-1', p_points: -1500, p_type: 'redemption', p_description: 'Redeemed' })
  const reversed = await post(credited.orderId, { action: 'reverse_points', note: 'Refunded in AccelPay' })
  assert.deepEqual(await reversed.json(), { ok: true, result: 'reversed', points: 2500, shortfall: 1500 })
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
  assert.match(db.tables.loyalty_orders[0].points_note, /Refunded in AccelPay \(by staff@example.com\)/)
  assert.equal((await post(credited.orderId, { action: 'reverse_points', note: 'again' })).status, 409)
  assert.equal(db.tables.staff_audit_log.length, 1)
})

test('bad ids, unknown actions and unknown orders are refused without touching points', async () => {
  const db = setup('admin')
  await creditOnlineOrder(db, sale(3004, 'FL'))
  assert.equal((await post('not-a-uuid', { action: 'release_hold' })).status, 400)
  assert.equal((await post(ORDER_ID, { action: 'delete_everything' })).status, 400)
  assert.equal((await post(ORDER_ID, { action: 'reverse_points', note: 'x' })).status, 404)
  assert.equal((await post(ORDER_ID, { action: 'release_hold' })).status, 404)
  assert.equal((await post(db.tables.loyalty_orders[0].id, { action: 'release_hold' })).status, 409, 'credited orders have no hold')
  assert.equal(db.tables.loyalty_members[0].points_balance, 4000)
})

test('a failure in the points function is reported as a failure, never as success', async () => {
  const db = setup('admin')
  const credited = await creditOnlineOrder(db, sale(3005, 'FL'))
  db.functions.loyalty_reverse_order = () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }
  const response = await quiet(() => post(credited.orderId, { action: 'reverse_points', note: 'refund' }))
  assert.equal(response.status, 500)
  assert.match((await response.json()).error, /Nothing was changed/)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4000)
  assert.equal(db.tables.staff_audit_log.length, 0)
})

test('search input is treated as text or a sale number, never as filter syntax', () => {
  assert.deepEqual(parseOrderSearch('10805611'), { saleId: 10805611 })
  assert.deepEqual(parseOrderSearch('#10805611'), { saleId: 10805611 })
  assert.deepEqual(parseOrderSearch('  Fan@Example.com '), { email: 'fan@example.com' })
  assert.equal(parseOrderSearch(''), null)
  assert.equal(parseOrderSearch(null), null)
  assert.equal(escapeLike('a_b%c\\d'), 'a\\_b\\%c\\\\d')
  assert.equal(parseOrderFilter('held'), 'held')
  assert.equal(parseOrderFilter('held; drop table'), 'all')
  assert.equal(parseOrderFilter(null), 'all')
})

test('final check 5: an order whose shipments were all cancelled is listed under Cancelled, for staff to decide', async () => {
  const db = setup('admin')
  db.tables.loyalty_orders.push(
    { id: 'o1', accelpay_sale_id: 1, email: 'a@example.com', status: 'processing', points_awarded: 4000, points_claimed: true, points_hold_reason: null, created_at: '2026-11-01T00:00:00Z', fulfillment_status: 'cancelled', cancelled_at: null, retailer_sale_ids: [] },
    { id: 'o2', accelpay_sale_id: 2, email: 'b@example.com', status: 'refunded', points_awarded: 4000, points_claimed: true, points_hold_reason: null, created_at: '2026-11-02T00:00:00Z', fulfillment_status: null, cancelled_at: '2026-11-03T00:00:00Z', retailer_sale_ids: [] },
    { id: 'o3', accelpay_sale_id: 3, email: 'c@example.com', status: 'processing', points_awarded: 4000, points_claimed: true, points_hold_reason: null, created_at: '2026-11-04T00:00:00Z', fulfillment_status: 'delivered', cancelled_at: null, retailer_sale_ids: [] },
  )
  const body = await (await get('?filter=cancelled')).json()
  assert.deepEqual(body.orders.map((o) => o.accelpay_sale_id).sort(), [1, 2])
  assert.equal(body.counts.cancelled, 2)
})
