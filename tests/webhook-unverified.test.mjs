// AccelPay deliveries when ACCELPAY_WEBHOOK_SECRET may be missing in production (Eric, 2026-12-01).
// Nothing in an unauthenticated delivery is believed: the sale it names is looked up at AccelPay and
// only AccelPay's own record is credited. Without an API token it is stored for review, uncredited.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'
import { installPointsFunctions } from '../docs/statecharts/replay/order-points/points-functions.mjs'

const ordersWebhook = await import('@/app/api/webhooks/untamed-orders/route')
const fulfillment = await import('@/app/api/webhooks/untamed-order-fulfillment/route')
const { lookUpSale } = await import('@/lib/shop/verify-sale')
const { fetchRecentSales, fetchSalesInWindow, SALES_PAGE_LIMIT } = await import('@/lib/shop/accelpay-api')

const quiet = async (fn) => {
  const { warn, error, log } = console
  console.warn = console.error = console.log = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error, log }) }
}
const NOW = Math.floor(Date.now() / 1000)
const sale = (id, { email = 'buyer@example.com', cents = 4800, qty = 2 } = {}) => ({
  id, brandId: 5008728, status: 'processing', createdAt: NOW - 60, updatedAt: NOW - 60,
  buyerDetail: { email, name: 'Pat Buyer' }, buyerAcceptsMarketing: false,
  shippingDetail: { province: 'FL', country: 'US', email, name: 'Pat Buyer' },
  retailerSales: [{ id: id + 5000, brandSaleId: id, status: 'processing' }],
  saleListings: [{ quantity: qty, price: cents, listingId: 1 }],
})
// What an attacker posts: a real sale id, but their own address and a huge total.
const forged = (id) => sale(id, { email: 'attacker@example.com', cents: 5_000_000, qty: 200 })

function setup(members = []) {
  const db = resetWorld({
    tables: { loyalty_orders: [], loyalty_members: members, loyalty_transactions: [], loyalty_order_attributions: [], webhook_events: [], loyalty_order_shipments: [], referral_participants: [], visitors: [] },
    unique: { loyalty_orders: [['accelpay_sale_id']], loyalty_members: [['email']] },
  })
  db.alerts = []
  db.functions.ops_record_alert = (fake, args) => { db.alerts.push(args); return [{ alert_id: 'a', is_new: false }] }
  return installPointsFunctions(db)
}
/** AccelPay's sales API, answering with `sales` (or failing with `status`). */
async function withAccelPay(sales, fn, { status = 200 } = {}) {
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    if (!String(url).includes('/v1/brands/')) throw new Error(`unexpected fetch ${url}`)
    return new Response(status === 200 ? JSON.stringify(sales) : 'upstream error', { status })
  }
  try { return await fn(asked) } finally { globalThis.fetch = real }
}
const unsigned = (env, fn) => quiet(() => withEnv({ NODE_ENV: 'production', ACCELPAY_WEBHOOK_SECRET: undefined, ...env }, fn))
const deliver = (route, body) => route.POST(jsonRequest(`https://site.test/api/webhooks/${route === ordersWebhook ? 'untamed-orders' : 'untamed-order-fulfillment'}`, { body, headers: { 'x-real-ip': '198.51.100.7' } }))
const MEMBER = { id: 'member-1', email: 'buyer@example.com', points_balance: 0, is_trade_account: false }

test('with an API token, a forged post credits AccelPay\'s own record of the sale, never the post\'s', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  for (const route of [ordersWebhook, fulfillment]) {
    const db = setup([structuredClone(MEMBER)])
    await withAccelPay([sale(4242)], async (asked) => {
      const response = await deliver(route, forged(4242))
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { ok: true }, 'the caller learns only that it was received')
      assert.ok(asked.length >= 1, 'AccelPay was asked')
    })
    assert.equal(db.tables.webhook_events.length, 1, 'the delivery is kept')
    const [order] = db.tables.loyalty_orders
    assert.equal(order.email, 'buyer@example.com', 'the buyer AccelPay knows, not the attacker')
    assert.equal(order.subtotal_cents, 4800, 'the total AccelPay knows, not $50,000')
    assert.equal(db.tables.loyalty_members[0].points_balance, 4800)
    assert.equal(db.tables.loyalty_members.some((m) => m.email === 'attacker@example.com'), false)
  }
}))

test('a post naming a sale AccelPay does not have credits nothing, and is kept for review', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup()
  await withAccelPay([sale(1)], async () => {
    const response = await deliver(ordersWebhook, forged(999001))
    assert.deepEqual(await response.json(), { ok: true })
  })
  assert.deepEqual(db.tables.loyalty_orders, [])
  assert.deepEqual(db.tables.loyalty_transactions, [])
  assert.equal(db.tables.webhook_events.length, 1)
  assert.equal(world.metaEvents.length, 0)
  assert.ok(db.alerts.some((a) => /does not list/.test(a.p_message)))
}))

test('without an API token nothing can be confirmed: the delivery is stored, no points, staff told', () => unsigned({ ACCELPAY_API_TOKEN: undefined }, async () => {
  for (const route of [ordersWebhook, fulfillment]) {
    const db = setup([structuredClone(MEMBER)])
    await withAccelPay([], async (asked) => {
      const response = await deliver(route, sale(4242))
      assert.equal(response.status, 200)
      assert.equal(asked.length, 0)
    })
    assert.equal(db.tables.webhook_events.length, 1)
    assert.deepEqual(db.tables.loyalty_orders, [])
    assert.equal(db.tables.loyalty_members[0].points_balance, 0)
    const alert = db.alerts.find((a) => /cannot be authenticated/.test(a.p_message))
    assert.equal(alert.p_severity, 'critical')
  }
}))

test('if AccelPay cannot be reached nothing is credited, and AccelPay is asked to send it again', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup([structuredClone(MEMBER)])
  await withAccelPay([], async () => {
    const response = await deliver(ordersWebhook, sale(4242))
    assert.equal(response.status, 503)
  }, { status: 500 })
  assert.deepEqual(db.tables.loyalty_orders, [])
  assert.equal(db.tables.webhook_events.length, 1)
}))

test('an unauthenticated shipment update is stored and not applied', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup()
  let applied = 0
  db.functions.loyalty_record_shipment = () => { applied++; return [{ result: 'recorded' }] }
  const shipment = { id: 77, saleId: 9242, status: 'cancelled', cancelled: true, carrier: 'ups', trackingNumber: '1Z', createdAt: NOW, updatedAt: NOW, history: [], listings: [], trackingUpdates: [] }
  await withAccelPay([], async (asked) => {
    const response = await deliver(fulfillment, shipment)
    assert.equal(response.status, 200)
    assert.equal(asked.length, 0)
  })
  assert.equal(applied, 0, 'it could mark an order cancelled on anyone\'s say-so')
  assert.equal(db.tables.webhook_events.length, 1)
}))

test('lookups made on unauthenticated word are capped, per address and site-wide', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  let db = setup()
  db.functions.rate_limit_take = (fake, args) => args.p_bucket !== 'webhook:unverified:ip'
  await withAccelPay([sale(4242)], async (asked) => {
    assert.equal((await deliver(ordersWebhook, sale(4242))).status, 429)
    assert.equal(asked.length, 0)
  })
  assert.deepEqual(db.tables.webhook_events, [], 'refused before anything is stored')

  db = setup([structuredClone(MEMBER)])
  db.functions.rate_limit_take = (fake, args) => args.p_bucket !== 'webhook:verify-sale'
  await withAccelPay([sale(4242)], async (asked) => {
    assert.equal((await deliver(ordersWebhook, sale(4242))).status, 503, 'R2: AccelPay is asked to send it again')
    assert.equal(asked.length, 0)
  })
  assert.deepEqual(db.tables.loyalty_orders, [], 'not credited now; the redelivery or the hourly reconcile does it')
}))

test('with the secret set and given, the delivery is used as sent, without asking AccelPay', () => quiet(() => withEnv({ NODE_ENV: 'production', ACCELPAY_WEBHOOK_SECRET: 'hook-secret', ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup([structuredClone(MEMBER)])
  await withAccelPay([], async (asked) => {
    const response = await ordersWebhook.POST(jsonRequest('https://site.test/api/webhooks/untamed-orders?token=hook-secret', { body: sale(4243) }))
    assert.equal((await response.json()).result, 'credited')
    assert.equal(asked.length, 0)
  })
  assert.equal(db.tables.loyalty_members[0].points_balance, 4800)
})))

test('the lookup searches near the time the post claims first, then the last two days, and never far back', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  setup()
  const windows = []
  const fetchWindow = async (opts) => { windows.push(opts); return { sales: [], truncated: false, requests: 1 } }
  const now = Date.parse('2026-12-01T12:00:00Z')
  const nowS = now / 1000
  const span = () => windows.map(({ startTime, endTime }) => ({ startTime, endTime }))
  assert.deepEqual(await lookUpSale(5, nowS - 3600, fetchWindow, now), { state: 'not_found' })
  assert.deepEqual(span(), [{ startTime: nowS - 3600 - 7200, endTime: nowS }, { startTime: nowS - 48 * 3600, endTime: nowS }])
  windows.length = 0
  await lookUpSale(5, nowS - 400 * 86400, fetchWindow, now)
  assert.deepEqual(span(), [{ startTime: nowS - 48 * 3600, endTime: nowS }], 'a claimed time a year back is ignored')
  const found = await lookUpSale(5, null, async () => ({ sales: [{ id: '5', status: 'x' }], truncated: false, requests: 1 }), now)
  assert.equal(found.state, 'found')
}))

test('R4: a delivery that could not be authenticated is stored under its own source, so nothing later reads it as verified', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup([structuredClone(MEMBER)])
  const shipment = { id: 77, saleId: 9242, status: 'delivered', cancelled: false, carrier: 'ups', trackingNumber: '1Z', createdAt: NOW, updatedAt: NOW, history: [], listings: [], trackingUpdates: [] }
  await withAccelPay([sale(4242)], async () => {
    await deliver(ordersWebhook, sale(4242))
    await deliver(fulfillment, shipment)
  })
  assert.deepEqual(db.tables.webhook_events.map((e) => e.source), ['untamed-orders:unverified', 'untamed-order-fulfillment:unverified'])

  await quiet(() => withEnv({ ACCELPAY_WEBHOOK_SECRET: 'hook-secret' }, () =>
    fulfillment.POST(jsonRequest('https://site.test/api/webhooks/untamed-order-fulfillment?token=hook-secret', { body: shipment }))
  ))
  assert.equal(db.tables.webhook_events.at(-1).source, 'untamed-order-fulfillment', 'an authenticated one keeps the plain source')
}))

test('R2: each address has its own share of lookups, so one source cannot use up the site\'s', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup([structuredClone(MEMBER)])
  const taken = []
  db.functions.rate_limit_take = (fake, args) => { taken.push([args.p_bucket, args.p_key]); return args.p_bucket !== 'webhook:verify-sale:ip' }
  await withAccelPay([sale(4242)], async (asked) => {
    assert.equal((await deliver(ordersWebhook, sale(4242))).status, 503)
    assert.equal(asked.length, 0)
  })
  assert.ok(taken.some(([bucket]) => bucket === 'webhook:verify-sale:ip'), 'counted per address (stored hashed)')
  assert.equal(taken.some(([bucket]) => bucket === 'webhook:verify-sale'), false, 'the site-wide allowance is not spent once the address is over its share')
  assert.deepEqual(db.tables.loyalty_orders, [])
}))

test('R2: a call to AccelPay that hangs is given up after a bounded time', () => quiet(() => withEnv({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const real = globalThis.fetch
  let signal = null
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    signal = init?.signal
    signal?.addEventListener('abort', () => reject(signal.reason))
  })
  try {
    await assert.rejects(fetchRecentSales({ startTime: 1, endTime: 2, timeoutMs: 20 }), /timed out/)
    assert.ok(signal, 'every request carries a time limit')
  } finally {
    globalThis.fetch = real
  }
})))

test('R2: one lookup makes a bounded number of requests to AccelPay, however full the pages', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const full = Array.from({ length: SALES_PAGE_LIMIT }, (_, i) => ({ id: i + 1 }))
  let calls = 0
  const capped = await fetchSalesInWindow({ startTime: 0, endTime: 1_000_000, maxRequests: 5 }, async () => { calls++; return full })
  assert.equal(calls, 5)
  assert.equal(capped.truncated, true)

  setup()
  const asked = []
  await lookUpSale(5, null, async (opts) => { asked.push(opts); return { sales: [], truncated: false, requests: 1 } })
  assert.ok(asked.length > 0)
  for (const opts of asked) {
    assert.ok(opts.maxRequests > 0 && opts.maxRequests <= 4, 'a cap on requests per window')
    assert.ok(opts.deadline > Date.now() && opts.deadline <= Date.now() + 30_000, 'and a deadline for the whole lookup')
  }
  // A lookup that runs out of time is an error (503: send it again), not "not found".
  const late = await fetchSalesInWindow({ startTime: 0, endTime: 10, deadline: Date.now() - 1 }, async () => full).catch((err) => err)
  assert.match(String(late), /ran out of time/)
}))

// ---------------------------------------------------------------------------
// Final check, item 2: a delivery is acknowledged only when it is safe to.
// ---------------------------------------------------------------------------

/** AccelPay answering every request with this raw body. */
async function withAccelPayBody(body, fn) {
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })
  }
  try { return await fn(asked) } finally { globalThis.fetch = real }
}

test('final check 2: a read that could not see every sale is "try again" (503), never "not found" (200)', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  const db = setup([structuredClone(MEMBER)])
  // Every window comes back full of other sales: the lookup stops at its request cap without seeing them all.
  const others = Array.from({ length: SALES_PAGE_LIMIT }, (_, i) => sale(500000 + i))
  await withAccelPay(others, async () => {
    assert.equal((await deliver(ordersWebhook, sale(4242))).status, 503)
  })
  assert.deepEqual(db.tables.loyalty_orders, [])
  assert.equal(db.tables.webhook_events.length, 1, 'kept')
}))

test('final check 2: an AccelPay answer that is not JSON, or not a list of sales, is "try again" (503)', () => unsigned({ ACCELPAY_API_TOKEN: 'api-token' }, async () => {
  for (const body of ['<html>maintenance</html>', JSON.stringify({ message: 'unexpected shape' })]) {
    const db = setup([structuredClone(MEMBER)])
    await withAccelPayBody(body, async (asked) => {
      assert.equal((await deliver(ordersWebhook, sale(4242))).status, 503, body)
      assert.ok(asked.length >= 1)
    })
    assert.deepEqual(db.tables.loyalty_orders, [])
  }
  // The hourly reconcile reads AccelPay as it always has.
  const { fetchRecentSales: plain } = await import('@/lib/shop/accelpay-api')
  await withAccelPayBody(JSON.stringify({ message: 'unexpected shape' }), async () => {
    assert.deepEqual(await plain({ startTime: 1, endTime: 2 }), [])
  })
}))

test('final check 2: an unauthenticated delivery that could not be stored is never acknowledged', () => {
  const failStoring = (db) => db.hooks.after.push(({ table, op, result }) => {
    if (table === 'webhook_events' && op === 'insert') Object.assign(result, { data: null, error: { code: '08006', message: 'connection lost' } })
  })
  const shipment = { id: 77, saleId: 9242, status: 'delivered', cancelled: false, carrier: 'ups', trackingNumber: '1Z', createdAt: NOW, updatedAt: NOW, history: [], listings: [], trackingUpdates: [] }
  return unsigned({ ACCELPAY_API_TOKEN: undefined }, async () => {
    for (const [route, body] of [[fulfillment, shipment], [ordersWebhook, sale(4242)]]) {
      const db = setup([structuredClone(MEMBER)])
      failStoring(db)
      await withAccelPay([], async () => {
        assert.equal((await deliver(route, body)).status, 503, 'AccelPay is asked to send it again')
      })
      assert.deepEqual(db.tables.loyalty_orders, [])
    }
  })
})
