// G13: the Purchase event Meta gets for each online order. "Sent" must mean sent: a send that
// fails, throws or is cut off is tried again, and one that went is never sent a second time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, world } from './world.mjs'

const { sendOrderPurchaseToMeta, sweepPendingMetaPurchases } = await import('@/lib/tracking/order-meta-purchase')

const SALE = 90000123
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString()

function setup({ order = {}, attribution = {} } = {}) {
  const db = resetWorld({
    tables: {
      loyalty_orders: [{
        id: 'o1', accelpay_sale_id: SALE, email: 'buyer@example.com', total_cents: 9600, pack_count: 4, created_at: minutesAgo(30),
        raw_payload: { buyerDetail: { name: 'Pat Buyer', email: 'buyer@example.com', province: 'FL' } },
        meta_purchase_sent_at: null, meta_purchase_claimed_at: null, meta_purchase_result: null, ...order,
      }],
      loyalty_order_attributions: attribution === null ? [] : [{ accelpay_sale_id: SALE, fbp: 'fb.1.1.abc', fbc: null, client_ip: '203.0.113.5', client_user_agent: 'Mozilla', event_source_url: 'https://untamedbeverages.com/shop', created_at: minutesAgo(30), ...attribution }],
    },
  })
  world.metaConfigured = true
  return db
}
const row = (db) => db.tables.loyalty_orders[0]
const send = (db, options) => sendOrderPurchaseToMeta(db, SALE, options)

test('a purchase is sent once, with the buyer\'s browser details, and recorded as sent only afterwards', async () => {
  const db = setup()
  let recordedBeforeSend = null
  const realPush = world.metaEvents.push.bind(world.metaEvents)
  world.metaEvents.push = (event) => { recordedBeforeSend = row(db).meta_purchase_sent_at; return realPush(event) }

  assert.equal(await send(db), 'sent')
  assert.equal(recordedBeforeSend, null, 'it used to be marked sent before the send')
  assert.equal(world.metaEvents.length, 1)
  const [event] = world.metaEvents
  assert.equal(event.eventId, `purchase:${SALE}`)
  assert.deepEqual([event.customData.value, event.customData.currency, event.userData.clientIpAddress], [96, 'USD', '203.0.113.5'])
  assert.ok(row(db).meta_purchase_sent_at)
  assert.equal(row(db).meta_purchase_result, 'sent')

  assert.equal(await send(db), 'done')
  assert.equal(world.metaEvents.length, 1, 'never sent twice')
})

test('if Meta refuses the event, the order is given back and the next run sends it', async () => {
  const db = setup()
  world.metaResult = { ok: false, status: 500, error: 'server error' }
  assert.equal(await send(db), 'waiting')
  assert.equal(row(db).meta_purchase_sent_at, null)
  assert.equal(row(db).meta_purchase_claimed_at, null, 'the lease is released at once')
  world.metaResult = null
  assert.equal(await send(db), 'sent')
})

test('if the send throws (a timeout), the order is not left marked as sent', async () => {
  const db = setup()
  world.metaFailure = new Error('The operation was aborted due to timeout')
  assert.equal(await quiet(() => send(db)), 'waiting')
  assert.equal(row(db).meta_purchase_sent_at, null, 'this is the case that used to lose purchases')
  assert.equal(row(db).meta_purchase_claimed_at, null)
  world.metaFailure = null
  assert.equal(await sweepPendingMetaPurchases(db), 1)
  assert.equal(row(db).meta_purchase_result, 'sent')
})

test('a sender that died mid-send holds the order for ten minutes, then the sweep takes it over', async () => {
  const fresh = setup({ order: { meta_purchase_claimed_at: minutesAgo(2) } })
  assert.equal(await send(fresh), 'done', 'someone is sending it right now')
  assert.equal(world.metaEvents.length, 0)

  const stale = setup({ order: { meta_purchase_claimed_at: minutesAgo(11) } })
  assert.equal(await sweepPendingMetaPurchases(stale), 1)
  assert.equal(world.metaEvents.length, 1)
  assert.equal(row(stale).meta_purchase_result, 'sent')
})

test('two callers at once: one sends, the other steps aside', async () => {
  const db = setup()
  const outcomes = await Promise.all([send(db), send(db)])
  assert.deepEqual(outcomes.sort(), ['done', 'sent'])
  assert.equal(world.metaEvents.length, 1)
})

test('an order too old for Meta, or with no value, is closed with the reason instead of retried forever', async () => {
  const old = setup({ order: { created_at: new Date(Date.now() - 8 * 86400_000).toISOString() } })
  assert.equal(await send(old), 'closed')
  assert.equal(row(old).meta_purchase_result, 'too_old')
  assert.ok(row(old).meta_purchase_sent_at)
  const free = setup({ order: { total_cents: 0 } })
  assert.equal(await send(free), 'closed')
  assert.equal(row(free).meta_purchase_result, 'no_value')
  assert.equal(world.metaEvents.length, 0)
})

test('the browser half is waited for when asked, and details attached long before the sale are not used', async () => {
  const none = setup({ attribution: null })
  assert.equal(await send(none, { requireBrowserContext: true }), 'waiting')
  assert.equal(world.metaEvents.length, 0)
  assert.equal(await send(none), 'sent', 'the sweep sends without it')
  assert.equal(world.metaEvents[0].userData.clientIpAddress, null)

  const early = setup({ attribution: { created_at: new Date(Date.now() - 3 * 86400_000).toISOString() } })
  assert.equal(await send(early), 'sent')
  assert.equal(world.metaEvents[0].userData.clientIpAddress, null, 'someone else\'s browser details are not attached to this buyer')
})

test('the sweep reports how many Meta accepted, not how many orders it looked at', async () => {
  const db = setup()
  db.tables.loyalty_orders.push(
    { ...structuredClone(db.tables.loyalty_orders[0]), id: 'o2', accelpay_sale_id: SALE + 1, total_cents: 0 },
    { ...structuredClone(db.tables.loyalty_orders[0]), id: 'o3', accelpay_sale_id: SALE + 2, created_at: minutesAgo(2) },
    { ...structuredClone(db.tables.loyalty_orders[0]), id: 'o4', accelpay_sale_id: SALE + 3, meta_purchase_sent_at: minutesAgo(5), meta_purchase_result: 'sent' }
  )
  assert.equal(await sweepPendingMetaPurchases(db), 1, 'one sent; one closed as no value; one too new; one already sent')
  world.metaConfigured = false
  assert.equal(await sweepPendingMetaPurchases(db), 0)
  assert.equal(await send(db), 'off')
})

test('before migration 00052 it still sends once, and still gives the order back when the send fails', async () => {
  const db = setup()
  delete row(db).meta_purchase_claimed_at
  delete row(db).meta_purchase_result
  db.hooks.before.push((event) => {
    if (event.table === 'loyalty_orders' && event.op === 'update' && ('meta_purchase_claimed_at' in event.query.payload || 'meta_purchase_result' in event.query.payload)) {
      event.query.execute = () => ({ data: null, error: { code: '42703', message: 'column loyalty_orders.meta_purchase_claimed_at does not exist' } })
    }
  })
  world.metaFailure = new Error('timeout')
  assert.equal(await quiet(() => send(db)), 'waiting')
  assert.equal(row(db).meta_purchase_sent_at, null, 'released even on the old column')
  world.metaFailure = null
  assert.equal(await send(db), 'sent')
  assert.ok(row(db).meta_purchase_sent_at)
  assert.equal(await send(db), 'done')
  assert.equal(world.metaEvents.length, 2, 'one failed attempt, one success')
})
