// Orders after checkout: the fulfillment webhook (N1), status changes, cancellations (Should-fix 3)
// and the reconcile window (Should-fix 9). The SQL functions are stood in for by
// docs/statecharts/replay/order-points/points-functions.mjs; the real SQL is checked in
// supabase/tests/orders-00043.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, jsonRequest } from './world.mjs'
import { installPointsFunctions } from '../docs/statecharts/replay/order-points/points-functions.mjs'

const { parseShipmentEvent, isShipmentEvent, isCancelledStatus, shouldReplaceSaleStatus } = await import('@/lib/loyalty/order-status')
const { parseAccelPaySale, shipStateFromSale, retailerSaleIdsFromSale, creditOnlineOrder } = await import('@/lib/loyalty/orders')
const { purchaseHoldReason } = await import('@/lib/loyalty/purchase-eligibility')
const { lookbackHours } = await import('@/lib/loyalty/reconcile-window')
const { fetchSalesInWindow, SALES_PAGE_LIMIT } = await import('@/lib/shop/accelpay-api')
const fulfillment = await import('@/app/api/webhooks/untamed-order-fulfillment/route')
const ordersWebhook = await import('@/app/api/webhooks/untamed-orders/route')

const SECRET = 'webhook-secret-for-tests'
const hook = (route, body) => jsonRequest(`https://site.test/api/webhooks/${route}?token=${SECRET}`, { body })
const quiet = async (fn) => {
  const { warn, error, log } = console
  console.warn = console.error = console.log = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error, log }) }
}
const inProduction = (extra, fn) => quiet(() => withEnv({ NODE_ENV: 'production', ACCELPAY_WEBHOOK_SECRET: SECRET, ...extra }, fn))

// The live shapes (keys only, values invented): a brand sale from the order webhook, and a shipment.
const liveSale = (id, { retailerSaleId = id + 5000, province = 'FL', status = 'processing', email = 'buyer@example.com' } = {}) => ({
  id, brandId: 5008728, status, createdAt: Math.floor(Date.now() / 1000), updatedAt: Math.floor(Date.now() / 1000),
  buyerDetail: { email, name: 'Pat Buyer' }, buyerAcceptsMarketing: false,
  shippingDetail: { province, country: 'US', city: 'Tampa', zip: '33601', email, name: 'Pat Buyer' },
  retailerSales: [{ id: retailerSaleId, brandSaleId: id, status: 'processing', shippingDetail: { province, country: 'US' } }],
  saleListings: [{ quantity: 2, price: 4800, listingId: 1 }],
})
const liveShipment = (id, saleId, status, extra = {}) => ({
  id, saleId, status, cancelled: false, carrier: 'ups', trackingNumber: `1Z${id}`, trackingLink: `https://track.test/${id}`,
  createdAt: 1790000000, updatedAt: 1790000500, history: [], listings: [], trackingUpdates: [], ...extra,
})

function freshDb(tables = {}) {
  const db = resetWorld({
    tables: { loyalty_orders: [], loyalty_members: [], loyalty_transactions: [], loyalty_order_attributions: [], webhook_events: [], loyalty_order_shipments: [], referral_participants: [], visitors: [], ...tables },
    unique: { loyalty_orders: [['accelpay_sale_id']], loyalty_members: [['email']] },
  })
  db.functions.ops_record_alert = () => [{ alert_id: 'alert-1', is_new: true }]
  return installPointsFunctions(db)
}

test('the ship-to state and retailer sale ids are read from the live payload shape', () => {
  const parsed = parseAccelPaySale(liveSale(1001, { retailerSaleId: 6001, province: 'oh' }))
  assert.equal(parsed.shipState, 'OH')
  assert.deepEqual(parsed.retailerSaleIds, [6001])
  assert.equal(parsed.subtotalCents, 4800)
  assert.equal(shipStateFromSale({ shippingDetail: { province: 'Florida' } }), 'FL')
  assert.equal(shipStateFromSale({ shippingDetail: { province: 'ON', country: 'CA' } }), null, 'not a US state')
  assert.equal(shipStateFromSale({ shippingDetail: { province: 'ZZ' } }), null)
  assert.equal(shipStateFromSale({ retailerSales: [{ shippingDetail: { province: 'NV', country: 'US' } }] }), 'NV')
  assert.equal(shipStateFromSale({}), null)
  assert.equal(shipStateFromSale(null), null)
  assert.deepEqual(retailerSaleIdsFromSale({ retailerSales: [{ id: 5 }, { id: '6' }, { id: 5 }, { id: 'x' }, {}] }), [5, 6])
  assert.deepEqual(retailerSaleIdsFromSale({}), [])
})

test('a shipment is recognised as a shipment and never parsed as a sale', () => {
  const shipment = liveShipment(7001, 6001, 'in_transit')
  assert.equal(isShipmentEvent(shipment), true)
  assert.deepEqual(
    (({ shipmentId, retailerSaleId, status, cancelled, carrier, trackingNumber, updatedAt }) => ({ shipmentId, retailerSaleId, status, cancelled, carrier, trackingNumber, updatedAt }))(parseShipmentEvent(shipment)),
    { shipmentId: 7001, retailerSaleId: 6001, status: 'in_transit', cancelled: false, carrier: 'ups', trackingNumber: '1Z7001', updatedAt: new Date(1790000500 * 1000).toISOString() }
  )
  assert.equal(parseShipmentEvent(liveShipment(7001, 6001, 'in_transit', { updatedAt: 0 })).updatedAt, null)
  assert.equal(parseShipmentEvent(liveShipment(7001, 6001, 'in_transit', { cancelled: true })).cancelled, true)
  // A failed delivery attempt or a returned parcel is not a cancelled order.
  assert.equal(parseShipmentEvent(liveShipment(7001, 6001, 'delivery_attempt')).cancelled, false)
  assert.equal(parseShipmentEvent(liveShipment(7001, 6001, 'return_to_sender')).cancelled, false)
  // Shipment-shaped but missing an id: still a shipment (so it is not read as a sale), just unusable.
  assert.equal(isShipmentEvent({ saleId: 6001, carrier: 'ups' }), true)
  assert.equal(parseShipmentEvent({ saleId: 6001, carrier: 'ups' }), null)
  assert.equal(isShipmentEvent(liveSale(1001)), false)
  assert.equal(parseShipmentEvent(liveSale(1001)), null)
})

test('sale statuses only move forward; a cancellation always applies and is never undone by a stale delivery', () => {
  assert.equal(shouldReplaceSaleStatus('processing', 'fulfilled'), true)
  assert.equal(shouldReplaceSaleStatus('fulfilled', 'complete'), true)
  assert.equal(shouldReplaceSaleStatus('complete', 'processing'), false)
  assert.equal(shouldReplaceSaleStatus('complete', 'complete'), false)
  assert.equal(shouldReplaceSaleStatus('processing', null), false)
  assert.equal(shouldReplaceSaleStatus(null, 'processing'), true)
  assert.equal(shouldReplaceSaleStatus('complete', 'refunded'), true)
  assert.equal(shouldReplaceSaleStatus('cancelled', 'complete'), false)
  assert.equal(shouldReplaceSaleStatus('processing', 'some_new_status'), true)
  for (const s of ['cancelled', 'canceled', 'CANCELLED', 'refunded', 'partially_refunded', 'voided', 'chargeback']) assert.equal(isCancelledStatus(s), true, s)
  for (const s of ['processing', 'fulfilled', 'complete', 'delivered', 'delivery_attempt', null, undefined, '']) assert.equal(isCancelledStatus(s), false, String(s))
})

test('purchase eligibility is off by default and follows the state rules when on', async () => {
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: undefined }, () => {
    assert.equal(purchaseHoldReason({ purchaseState: 'TX', isTradeAccount: true }), null)
    assert.equal(purchaseHoldReason({ purchaseState: null, isTradeAccount: false }), null)
  })
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, () => {
    assert.equal(purchaseHoldReason({ purchaseState: 'FL', isTradeAccount: false }), null)
    assert.equal(purchaseHoldReason({ purchaseState: 'fl', isTradeAccount: false }), null)
    assert.equal(purchaseHoldReason({ purchaseState: 'CA', isTradeAccount: false }), 'state_not_eligible')
    assert.equal(purchaseHoldReason({ purchaseState: 'TX', isTradeAccount: false }), 'state_not_eligible')
    assert.equal(purchaseHoldReason({ purchaseState: null, isTradeAccount: false }), 'state_unknown')
    assert.equal(purchaseHoldReason({ purchaseState: 'Narnia', isTradeAccount: false }), 'state_unknown')
    assert.equal(purchaseHoldReason({ purchaseState: 'FL', isTradeAccount: true }), 'trade_account')
  })
  for (const off of ['false', '0', '', 'no', 'maybe']) {
    await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: off }, () => assert.equal(purchaseHoldReason({ purchaseState: 'TX', isTradeAccount: false }), null, off))
  }
})

test('order webhook: a live-shaped sale is saved with its ship-to state and retailer sale ids, and credited', async () => {
  const db = freshDb()
  const response = await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).result, 'credited')
  const [order] = db.tables.loyalty_orders
  assert.equal(order.ship_state, 'FL')
  assert.deepEqual(order.retailer_sale_ids, [6001])
  assert.equal(order.points_claimed, true)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800)
  assert.equal(db.tables.webhook_events.length, 1, 'the raw delivery is stored')
})

test('order webhook: with the eligibility switch on, an ineligible state is held and says so', async () => {
  const db = freshDb()
  const response = await inProduction({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, () =>
    ordersWebhook.POST(hook('untamed-orders', liveSale(1002, { province: 'CA' })))
  )
  assert.equal((await response.json()).result, 'held')
  assert.equal(db.tables.loyalty_orders[0].points_hold_reason, 'state_not_eligible')
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
  assert.equal(db.tables.loyalty_transactions.length, 0)
})

test('fulfillment webhook: a shipment updates the order it belongs to (matched by retailer sale id)', async () => {
  const db = freshDb()
  await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  const balanceBefore = db.tables.loyalty_members[0].points_balance

  for (const [status, at] of [['info_received', 1790000100], ['in_transit', 1790000200], ['delivered', 1790000900]]) {
    const response = await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, status, { updatedAt: at }))))
    assert.deepEqual(await response.json(), { ok: true, result: 'recorded', saleId: 6001, status })
  }
  const [order] = db.tables.loyalty_orders
  assert.equal(order.fulfillment_status, 'delivered')
  assert.equal(order.status, 'processing', 'the AccelPay sale status is left alone')
  assert.equal(db.tables.loyalty_order_shipments.length, 1)
  assert.equal(db.tables.loyalty_order_shipments[0].tracking_number, '1Z7001')
  assert.equal(db.tables.loyalty_orders.length, 1, 'no bogus order was created from the shipment')
  assert.equal(db.tables.loyalty_members[0].points_balance, balanceBefore, 'a shipment never changes points')
  assert.equal(db.tables.webhook_events.filter((e) => e.source === 'untamed-order-fulfillment').length, 3)
})

test('fulfillment webhook: a shipment for an order we do not have is kept, not turned into an order', async () => {
  const db = freshDb()
  const response = await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7002, 6999, 'in_transit'))))
  assert.equal((await response.json()).result, 'unmatched')
  assert.equal(db.tables.loyalty_orders.length, 0)
  assert.equal(db.tables.loyalty_order_shipments.length, 1)
  // When its order arrives, the shipment is attached.
  await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1005, { retailerSaleId: 6999 }))))
  assert.equal(db.tables.loyalty_orders[0].fulfillment_status, 'in_transit')
})

test('fulfillment webhook: a shipment without ids is acknowledged and never read as a sale', async () => {
  const db = freshDb()
  const response = await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', { saleId: 6001, carrier: 'ups', status: 'in_transit' })))
  assert.deepEqual(await response.json(), { ok: true, ignored: true })
  assert.equal(db.tables.loyalty_orders.length, 0)
})

test('fulfillment webhook: when every shipment is cancelled, staff are told and (by default) points stay', async () => {
  const db = freshDb()
  await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { cancelled: true }))))
  const [order] = db.tables.loyalty_orders
  assert.equal(order.fulfillment_status, 'cancelled')
  assert.ok(order.cancelled_at)
  assert.equal(order.points_reversed_at, null)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800)
  assert.equal(db.log.filter((q) => q.fn === 'ops_record_alert').length, 1)
})

test('fulfillment webhook: with automatic reversal on, a cancelled order gives its points back once', async () => {
  const db = freshDb()
  await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  for (let i = 0; i < 2; i++) {
    await inProduction({ ORDERS_REVERSE_POINTS_ON_REFUND: 'true' }, () =>
      fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { cancelled: true, updatedAt: 1790000500 + i })))
    )
  }
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
  assert.deepEqual(db.tables.loyalty_transactions.map((t) => [t.type, t.points]), [['online_order', 4800], ['reversal', -4800]])
  assert.equal(db.tables.loyalty_orders[0].points_reversed, 4800)
})

test('fulfillment webhook: before migration 00043 the event is stored and acknowledged, with an alert', async () => {
  const db = freshDb()
  delete db.functions.loyalty_record_shipment
  db.functions.loyalty_record_shipment = () => { throw Object.assign(new Error('Could not find the function public.loyalty_record_shipment'), { code: 'PGRST202' }) }
  const response = await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'in_transit'))))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).result, 'stored-only')
  assert.equal(db.tables.webhook_events.length, 1)
  assert.equal(db.log.filter((q) => q.fn === 'ops_record_alert').length, 1)
})

test('fulfillment webhook: an unexpected failure answers 500 so AccelPay retries, and is reported', async () => {
  const db = freshDb()
  db.functions.loyalty_record_shipment = () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }) }
  const response = await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'in_transit'))))
  assert.equal(response.status, 500)
  assert.equal(db.tables.webhook_events.length, 1, 'still stored')
  assert.equal(db.log.filter((q) => q.fn === 'ops_record_alert').length, 1)
})

test('a repeat delivery refreshes the saved status, and a cancelled status marks the order', async () => {
  const db = freshDb()
  await creditOnlineOrder(db, parseAccelPaySale(liveSale(1001)))
  assert.equal(db.tables.loyalty_orders[0].status, 'processing')
  await creditOnlineOrder(db, parseAccelPaySale(liveSale(1001, { status: 'complete' })))
  assert.equal(db.tables.loyalty_orders[0].status, 'complete')
  await creditOnlineOrder(db, parseAccelPaySale(liveSale(1001, { status: 'processing' })))
  assert.equal(db.tables.loyalty_orders[0].status, 'complete', 'a late duplicate does not move it back')
  await quiet(() => creditOnlineOrder(db, parseAccelPaySale(liveSale(1001, { status: 'refunded' }))))
  assert.equal(db.tables.loyalty_orders[0].status, 'refunded')
  assert.ok(db.tables.loyalty_orders[0].cancelled_at)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800, 'points stay unless automatic reversal is on')
  assert.equal(db.tables.loyalty_transactions.length, 1, 'and nothing was credited twice')
})

test('the reconcile lookback is bounded: junk, zero and huge values cannot widen or break it', () => {
  assert.equal(lookbackHours(null), 72)
  assert.equal(lookbackHours('24'), 24)
  assert.equal(lookbackHours(' 48 '), 48)
  assert.equal(lookbackHours('0'), 1)
  assert.equal(lookbackHours('9999'), 720)
  for (const junk of ['', 'abc', 'NaN', '-5', '1e9', '12.5', '99999999', 'Infinity']) assert.equal(lookbackHours(junk), 72, junk)
})

test('reconcile reads every sale in its window, however many, by splitting a full page', async () => {
  // 400 sales spread over 4,000 seconds; the API returns at most SALES_PAGE_LIMIT per request.
  const allSales = Array.from({ length: 400 }, (_, i) => ({ id: i + 1, createdAt: 1000 + i * 10 }))
  let calls = 0
  const fetchPage = async ({ startTime, endTime, limit, saleStatus }) => {
    calls++
    assert.equal(limit, SALES_PAGE_LIMIT)
    assert.equal(saleStatus, 'complete')
    return allSales.filter((s) => s.createdAt >= startTime && s.createdAt <= endTime).slice(0, limit)
  }
  const result = await fetchSalesInWindow({ startTime: 1000, endTime: 5000, saleStatus: 'complete' }, fetchPage)
  assert.equal(result.sales.length, 400)
  assert.equal(new Set(result.sales.map((s) => s.id)).size, 400)
  assert.equal(result.truncated, false)
  assert.ok(calls > 1)

  // One request is enough when the window is not full.
  calls = 0
  const small = await fetchSalesInWindow({ startTime: 1000, endTime: 1500, saleStatus: 'complete' }, fetchPage)
  assert.equal(small.sales.length, 51)
  assert.equal(calls, 1)

  // If a single minute holds a full page, it says so instead of silently dropping sales.
  const burst = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, createdAt: 1000 }))
  const dense = await fetchSalesInWindow({ startTime: 1000, endTime: 1030 }, async ({ limit }) => burst.slice(0, limit))
  assert.equal(dense.truncated, true)
})

// ---------------------------------------------------------------------------
// Review round 1: R3 (a cancelled sale never earns), R5 (a failed reversal is retried, not
// stranded), R6 (a shipment cancels an order only when every retailer sale has been heard from).
// ---------------------------------------------------------------------------

const { settlePendingCancellations, syncSaleStatus } = await import('@/lib/loyalty/order-status')
const { claimPendingOrdersForMember } = await import('@/lib/loyalty/orders')
const { releaseOrderHold } = await import('@/lib/loyalty/order-admin')
const REVERSE_ON = { ORDERS_REVERSE_POINTS_ON_REFUND: 'true' }
const twoRetailerSale = (id, a, b, extra) => {
  const sale = liveSale(id, { retailerSaleId: a, ...extra })
  sale.retailerSales.push({ id: b, brandSaleId: id, status: 'processing', shippingDetail: { province: 'FL', country: 'US' } })
  return sale
}
const failingOnce = (db, fn) => {
  const real = db.functions[fn]
  db.functions[fn] = () => { db.functions[fn] = real; throw Object.assign(new Error('connection lost'), { code: '08006' }) }
}

test('R5: a reversal that fails answers 500, and the redelivery reverses it (the cancelled mark does not strand it)', async () => {
  const db = freshDb()
  await inProduction(REVERSE_ON, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001))))
  failingOnce(db, 'loyalty_reverse_order')
  const failed = await inProduction(REVERSE_ON, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { status: 'refunded' }))))
  assert.equal(failed.status, 500, 'AccelPay is asked to send it again')
  assert.ok(db.tables.loyalty_orders[0].cancelled_at)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800)

  const retried = await inProduction(REVERSE_ON, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { status: 'refunded' }))))
  assert.equal(retried.status, 200)
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
  assert.ok(db.tables.loyalty_orders[0].points_reversed_at)
})

test('R5: a cancellation whose reversal failed is settled by the hourly sweep', async () => {
  const db = freshDb()
  await inProduction(REVERSE_ON, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  failingOnce(db, 'loyalty_reverse_order')
  const failed = await inProduction(REVERSE_ON, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { cancelled: true }))))
  assert.equal(failed.status, 500)
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800)

  assert.equal(await inProduction({}, () => settlePendingCancellations(db)), 0, 'with automatic reversal off the sweep leaves points alone')
  assert.equal(await inProduction(REVERSE_ON, () => settlePendingCancellations(db)), 1)
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
  assert.equal(await inProduction(REVERSE_ON, () => settlePendingCancellations(db)), 0, 'and only once')
})

test('R5: an older shipment retry still settles a cancellation whose reversal failed', async () => {
  const db = freshDb()
  await inProduction(REVERSE_ON, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  failingOnce(db, 'loyalty_reverse_order')
  await inProduction(REVERSE_ON, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { cancelled: true, updatedAt: 1790000900 }))))
  const older = await inProduction(REVERSE_ON, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { updatedAt: 1790000100 }))))
  assert.equal((await older.json()).result, 'stale')
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
})

test('R6: one retailer cancelling does not cancel an order another retailer has not shipped yet', async () => {
  const db = freshDb()
  await inProduction(REVERSE_ON, () => ordersWebhook.POST(hook('untamed-orders', twoRetailerSale(1001, 6001, 6002))))
  await inProduction(REVERSE_ON, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { cancelled: true }))))
  let [order] = db.tables.loyalty_orders
  assert.equal(order.cancelled_at, null)
  assert.notEqual(order.fulfillment_status, 'cancelled')
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800)

  await inProduction(REVERSE_ON, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7002, 6002, 'info_received', { cancelled: true }))))
  ;[order] = db.tables.loyalty_orders
  assert.equal(order.fulfillment_status, 'cancelled')
  assert.ok(order.cancelled_at)
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
})

test('R6: a cancelled shipment that arrives before its order keeps the order from earning', async () => {
  const db = freshDb()
  await inProduction({}, () => fulfillment.POST(hook('untamed-order-fulfillment', liveShipment(7001, 6001, 'info_received', { cancelled: true }))))
  const response = await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { retailerSaleId: 6001 }))))
  assert.equal((await response.json()).result, 'held')
  const [order] = db.tables.loyalty_orders
  assert.equal(order.fulfillment_status, 'cancelled')
  assert.ok(order.cancelled_at)
  assert.equal(order.points_claimed, false)
  assert.deepEqual(db.tables.loyalty_transactions, [])
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
})

test('R3: a sale already cancelled when first seen never earns, whatever the reversal setting', async () => {
  for (const env of [{}, REVERSE_ON]) {
    const db = freshDb()
    const response = await inProduction(env, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { status: 'refunded' }))))
    assert.equal((await response.json()).result, 'held')
    assert.deepEqual(db.tables.loyalty_transactions, [])
    assert.equal(db.tables.loyalty_orders[0].points_hold_reason, 'cancelled')
    assert.ok(db.tables.loyalty_orders[0].cancelled_at)
  }
})

test('R3: an order cancelled before it was credited can no longer be claimed at sign-in', async () => {
  const db = freshDb({
    loyalty_members: [{ id: 'm1', email: 'late@example.com', points_balance: 0, is_trade_account: false }],
    loyalty_orders: [{ id: 'o1', accelpay_sale_id: 1001, email: 'late@example.com', status: 'processing', member_id: null, points_claimed: false, points_awarded: 4800, points_hold_reason: null, cancelled_at: null, points_reversed_at: null, retailer_sale_ids: [], fulfillment_status: null }],
  })
  await quiet(() => syncSaleStatus(db, 'o1', 'cancelled'))
  assert.equal(db.tables.loyalty_orders[0].points_hold_reason, 'cancelled')
  assert.equal(await claimPendingOrdersForMember(db, 'm1', 'late@example.com'), 0)
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
})

test('R6: staff cannot release the hold on a cancelled order', async () => {
  const db = freshDb()
  await inProduction({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { province: 'TX', retailerSaleId: 6001 }))))
  assert.equal(db.tables.loyalty_orders[0].points_hold_reason, 'state_not_eligible')
  await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { province: 'TX', status: 'cancelled' }))))
  assert.ok(db.tables.loyalty_orders[0].cancelled_at)
  const result = await releaseOrderHold(db, db.tables.loyalty_orders[0].id, 'staff-1')
  assert.equal(result.ok, false)
  assert.equal(result.status, 409)
  assert.deepEqual(db.tables.loyalty_transactions, [])
})

test('R5: on a database without migration 00043, a repeat delivery is still acknowledged', async () => {
  const db = freshDb()
  await creditOnlineOrder(db, parseAccelPaySale(liveSale(1001)))
  // PostgREST's answer when a selected column does not exist.
  db.hooks.after.push(({ table, op, query, result }) => {
    if (table === 'loyalty_orders' && op === 'select' && /cancelled_at|fulfillment_status/.test(query.columns ?? '')) {
      Object.assign(result, { data: null, error: { code: '42703', message: 'column loyalty_orders.cancelled_at does not exist' } })
    }
  })
  const response = await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { status: 'complete' }))))
  assert.equal(response.status, 200)
})

test('R3: an order credited at the same moment it is cancelled is not missed: staff are told', async () => {
  const db = freshDb({
    loyalty_members: [{ id: 'm1', email: 'late@example.com', points_balance: 0, is_trade_account: false }],
    loyalty_orders: [{ id: 'o1', accelpay_sale_id: 1001, email: 'late@example.com', status: 'processing', member_id: 'm1', points_claimed: false, points_awarded: 4800, points_hold_reason: null, cancelled_at: null, points_reversed_at: null, retailer_sale_ids: [], fulfillment_status: null }],
  })
  // A sign-in claims the order between the cancellation's read and its hold.
  db.hooks.before.push(({ table, op }) => {
    if (table === 'loyalty_orders' && op === 'update' && !db.tables.loyalty_orders[0].points_claimed) {
      Object.assign(db.tables.loyalty_orders[0], { points_claimed: true })
    }
  })
  await quiet(() => syncSaleStatus(db, 'o1', 'cancelled'))
  assert.equal(db.tables.loyalty_orders[0].points_hold_reason, null)
  assert.equal(db.log.filter((q) => q.fn === 'ops_record_alert').length, 1, 'credited and cancelled: staff are told')
})

// ---------------------------------------------------------------------------
// Final check, item 3: points need AccelPay's confirmed paid status.
// ---------------------------------------------------------------------------

test('final check 3: a sale earns only with a status that confirms payment; otherwise it is held for staff', async () => {
  for (const status of [undefined, 'pending', 'awaiting_payment']) {
    const db = freshDb()
    const sale = liveSale(1001)
    if (status === undefined) delete sale.status
    else sale.status = status
    const response = await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', sale)))
    assert.equal((await response.json()).result, 'held', String(status))
    assert.equal(db.tables.loyalty_orders[0].points_hold_reason, 'payment_unconfirmed')
    assert.deepEqual(db.tables.loyalty_transactions, [], 'no points')
    assert.ok(db.log.some((q) => q.fn === 'ops_record_alert'), 'staff are told')
    // Staff check it in AccelPay and release it: then it is credited.
    const released = await releaseOrderHold(db, db.tables.loyalty_orders[0].id, 'staff-1')
    assert.equal(released.ok, true)
    assert.equal(db.tables.loyalty_members[0].points_balance, 4800)
  }
  // Every status live orders carry is a paid one: nothing changes for them.
  for (const status of ['processing', 'processed', 'fulfilled', 'complete']) {
    const db = freshDb()
    const response = await inProduction({}, () => ordersWebhook.POST(hook('untamed-orders', liveSale(1001, { status }))))
    assert.equal((await response.json()).result, 'credited', status)
    assert.equal(db.tables.loyalty_members[0].points_balance, 4800)
  }
})
