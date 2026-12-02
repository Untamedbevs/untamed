// The age gate, the hand-off to the cart, and what a signed-in member sees of their orders.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld } from './world.mjs'

const { signOutOfThisDevice } = await import('@/lib/auth/sign-out')
const { loadMemberOrders, ORDER_STATUS } = await import('@/lib/rewards/orders')
const { isCartLoaded, waitForCart } = await import('@/lib/shop/accelpay')
const { AGE_GATE_PREFLIGHT, AGE_VERIFIED_KEY } = await import('@/lib/age-gate')

// ---------------------------------------------------------------------------
// Age gate and cart hand-off
// ---------------------------------------------------------------------------

test('the age-gate preflight never throws when the browser refuses storage', () => {
  const run = (storage) => {
    const attributes = []
    const document = { documentElement: { setAttribute: (name) => attributes.push(name) } }
    new Function('localStorage', 'document', AGE_GATE_PREFLIGHT)(storage, document)
    return attributes
  }
  assert.deepEqual(run({ getItem: (key) => (key === AGE_VERIFIED_KEY ? 'true' : null) }), ['data-age-verified'])
  assert.deepEqual(run({ getItem: () => null }), [])
  assert.deepEqual(run({ getItem: () => { throw new Error('SecurityError') } }), [], 'blocked storage means "ask", not a crash')
})

test('the shop only claims "in your cart" once the cart has really loaded', async () => {
  const previous = globalThis.window
  try {
    globalThis.window = undefined
    assert.equal(isCartLoaded(), false, 'on the server there is no cart')
    const fakeDocument = { getElementById: () => null }
    globalThis.window = { document: fakeDocument }
    globalThis.document = fakeDocument
    assert.equal(isCartLoaded(), false)
    const started = Date.now()
    assert.equal(await waitForCart(300), false, 'gives up, so the page can say the cart did not open')
    assert.ok(Date.now() - started >= 250)
    fakeDocument.getElementById = (id) => (id === 'accelpay-iframe' ? {} : null)
    assert.equal(await waitForCart(300), true)
  } finally {
    globalThis.window = previous
    delete globalThis.document
  }
})
// ---------------------------------------------------------------------------
// Signing out
// ---------------------------------------------------------------------------

test('sign-out still clears this device when the sign-in service cannot be reached', async () => {
  const calls = []
  const offline = { auth: { signOut: async (options) => { calls.push(options?.scope ?? 'global'); if (!options) throw new TypeError('Failed to fetch') } } }
  await signOutOfThisDevice(offline)
  assert.deepEqual(calls, ['global', 'local'])

  const refused = []
  const rejecting = { auth: { signOut: async (options) => { refused.push(options?.scope ?? 'global'); return { error: options ? null : { message: 'session missing' } } } } }
  await signOutOfThisDevice(rejecting)
  assert.deepEqual(refused, ['global', 'local'])

  const normal = []
  await signOutOfThisDevice({ auth: { signOut: async (options) => { normal.push(options?.scope ?? 'global'); return { error: null } } } })
  assert.deepEqual(normal, ['global'], 'a normal sign-out is one call')
})

// ---------------------------------------------------------------------------
// A member's orders
// ---------------------------------------------------------------------------

const MEMBER = { id: 'member-1', email: 'buyer@example.com' }
const order = (over) => ({
  id: 'order-1', member_id: 'member-1', accelpay_sale_id: 90000123, created_at: '2026-11-20T15:00:00Z', status: 'processing',
  total_cents: 9600, pack_count: 4, points_awarded: 9600, points_claimed: true, items: [{ title: '12oz 4-Pack', quantity: 4, priceCents: 2400 }],
  fulfillment_status: null, cancelled_at: null, points_reversed_at: null, ...over,
})

test('a member sees their order number, real shipment progress and a safe tracking link', async () => {
  const db = resetWorld({
    tables: {
      loyalty_orders: [order({}), order({ id: 'other', member_id: 'someone-else', accelpay_sale_id: 555 })],
      loyalty_order_shipments: [
        { order_id: 'order-1', status: 'in_transit', carrier: 'UPS', tracking_number: '1Z999', tracking_link: 'https://ups.example/track/1Z999', cancelled: false, shipment_updated_at: '2026-11-21T10:00:00Z' },
        { order_id: 'order-1', status: 'delivered', carrier: 'UPS', tracking_number: '1Z000', tracking_link: 'javascript:alert(1)', cancelled: false, shipment_updated_at: '2026-11-22T10:00:00Z' },
        { order_id: 'other', status: 'delivered', carrier: 'UPS', tracking_number: 'NOPE', tracking_link: 'https://ups.example/NOPE', cancelled: false, shipment_updated_at: '2026-11-22T10:00:00Z' },
      ],
    },
  })
  db.tables.loyalty_orders[0].fulfillment_status = 'in_transit'
  const orders = await loadMemberOrders(db, MEMBER)
  assert.equal(orders.length, 1, 'only this member\'s orders')
  const [mine] = orders
  assert.equal(mine.orderNumber, '90000123')
  assert.equal(mine.status, 'in_transit')
  assert.equal(ORDER_STATUS[mine.status].label, 'On its way')
  assert.equal(mine.pointsCredited, true)
  assert.equal(mine.shipments.length, 2)
  assert.equal(mine.shipments[0].trackingLink, 'https://ups.example/track/1Z999')
  assert.equal(mine.shipments[1].trackingLink, null, 'a link that is not https is never rendered as a link')
  assert.equal(mine.shipments[1].trackingNumber, '1Z000')
})

test('a paid order that has not shipped reads "Being prepared", not "On its way"', async () => {
  const db = resetWorld({ tables: { loyalty_orders: [order({})], loyalty_order_shipments: [] } })
  const [mine] = await loadMemberOrders(db, MEMBER)
  assert.equal(mine.status, 'processing')
  assert.equal(ORDER_STATUS.processing.label, 'Being prepared')
})

test('cancelled and refunded orders say so, and points on hold or taken back are not shown as earned', async () => {
  const db = resetWorld({
    tables: {
      loyalty_orders: [
        order({ id: 'a', cancelled_at: '2026-11-21T00:00:00Z', status: 'cancelled', fulfillment_status: 'in_transit', created_at: '2026-11-03T00:00:00Z' }),
        order({ id: 'b', cancelled_at: '2026-11-21T00:00:00Z', status: 'refunded', points_reversed_at: '2026-11-21T00:00:00Z', created_at: '2026-11-02T00:00:00Z' }),
        order({ id: 'c', points_claimed: false, created_at: '2026-11-01T00:00:00Z' }),
      ],
      loyalty_order_shipments: [],
    },
  })
  const [a, b, c] = await loadMemberOrders(db, MEMBER)
  assert.equal(a.status, 'cancelled', 'a cancellation wins over shipment progress')
  assert.equal(b.status, 'refunded')
  assert.equal(b.pointsCredited, false)
  assert.equal(c.pointsCredited, false)
})
