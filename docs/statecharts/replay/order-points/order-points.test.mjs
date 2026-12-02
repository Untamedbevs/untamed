// Replays the OrderPoints statechart's two bug paths against Untamed's real creditOnlineOrder,
// claimPendingOrdersForMember and redeemReward, now that crediting and redeeming each run as one
// locked database call (migration 00032). The fake database runs those calls through the stand-ins
// in points-functions.mjs; migration.test.mjs checks the real SQL.
// Run with: node --import ./register.mjs --test order-points.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb } from '../fake-supabase.mjs'
import { installPointsFunctions } from './points-functions.mjs'

const { creditOnlineOrder, claimPendingOrdersForMember } = await import('@/lib/loyalty/orders')
const { redeemReward } = await import('@/lib/rewards/ledger')

const MEMBER = 'member-1'
const EMAIL = 'fan@example.com'
function setup(history) {
  const db = createFakeDb({
    tables: {
      loyalty_members: [{ id: MEMBER, email: EMAIL, points_balance: history }],
      loyalty_transactions: history ? [{ id: 't0', member_id: MEMBER, points: history, type: 'online_order' }] : [],
      loyalty_redemptions: [],
      loyalty_order_attributions: [],
      loyalty_orders: [],
    },
    unique: { loyalty_orders: [['accelpay_sale_id']] },
  })
  return installPointsFunctions(db)
}
// A $40.00 sale earns 4,000 points (pointsForSubtotalCents).
const sale = { saleId: 1001, email: EMAIL, name: 'Pat Fan', subtotalCents: 4000, totalCents: 4400, taxCents: 400, deliveryCents: 0, discountCents: 0, packCount: 2, items: [], status: 'paid', raw: null }
const balance = (db) => db.tables.loyalty_members[0].points_balance
const history = (db) => db.tables.loyalty_transactions.reduce((sum, t) => sum + t.points, 0)
const orderCredits = (db) => db.tables.loyalty_transactions.filter((t) => t.type === 'online_order' && t.order_id).length
const redeemTee = (db) => redeemReward(db, { memberId: MEMBER, rewardSlug: 'tee', rewardLabel: 'Untamed tee', pointsCost: 10000 })

// How many database calls one creditOnlineOrder makes for this member and sale, and which one is
// the locked call (after it, the order is credited; the calls after it act on the saved order).
const { stepsInCredit, lockedCall } = await (async () => {
  const db = setup(0)
  await creditOnlineOrder(db, sale)
  return { stepsInCredit: db.log.length, lockedCall: db.log.findIndex((q) => q.fn === 'loyalty_credit_online_order') }
})()

test('creditOnlineOrder writes points only through the locked call', async () => {
  const db = setup(0)
  await creditOnlineOrder(db, sale)
  assert.deepEqual(db.log.filter((q) => q.table === 'loyalty_members' && q.op !== 'select'), [])
  assert.deepEqual(db.log.filter((q) => q.table === 'loyalty_transactions'), [])
  assert.deepEqual(db.log.filter((q) => q.op === 'rpc').map((q) => q.fn), ['loyalty_credit_online_order'])
})

test('a redemption landing at any step of an order credit is kept, and paid for', async () => {
  // The member has 10,000 points of history already (one earlier order), and the balance matches it.
  for (let at = 0; at <= stepsInCredit; at++) {
    const db = setup(10000)
    let calls = 0
    let redeemed = null
    const redeemHere = async () => {
      if (redeemed === null && calls++ === at) {
        redeemed = 'running'
        redeemed = await redeemTee(db)
      }
    }
    db.hooks.before.push(redeemHere)
    const result = await creditOnlineOrder(db, sale)
    await redeemHere() // at === stepsInCredit: after the credit finished
    assert.equal(result.status, 'credited', `redeem before step ${at}`)
    assert.notEqual(redeemed, 'insufficient', `redeem before step ${at}`)
    assert.equal(db.tables.loyalty_redemptions.length, 1, `redeem before step ${at}`)
    assert.equal(history(db), 10000 + 4000 - 10000, `redeem before step ${at}`)
    assert.equal(balance(db), history(db), `redeem before step ${at}: the balance matches the history`)
  }
})

// Every place the server can stop: before or after each database call, and inside the locked call.
const stops = [
  ...Array.from({ length: stepsInCredit }, (_, i) => ({ label: `before call ${i + 1}`, before: i })),
  ...Array.from({ length: stepsInCredit }, (_, i) => ({ label: `after call ${i + 1}`, after: i })),
  ...['order saved', 'ledger written', 'order credited'].map((inside) => ({ label: `inside the call, ${inside}`, inside })),
]

test('a delivery that stops anywhere gets its points from the retry, exactly once', async () => {
  for (const stop of stops) {
    const db = setup(0)
    let before = 0
    let after = 0
    let stopped = false
    const halt = () => {
      stopped = true
      throw new Error('server stopped (function timeout)')
    }
    db.hooks.before.push(() => { if (!stopped && before++ === stop.before) halt() })
    db.hooks.after.push(() => { if (!stopped && after++ === stop.after) halt() })
    db.hooks.inside.push((name) => { if (!stopped && name === stop.inside) halt() })

    await assert.rejects(creditOnlineOrder(db, sale), /server stopped/, stop.label)
    // The locked call is all or nothing: a stop inside it leaves no trace.
    if (stop.inside) assert.equal(db.tables.loyalty_orders.length, 0, stop.label)

    // AccelPay's fulfillment webhook and the hourly reconcile deliver the same sale again. A stop
    // after the locked call finished leaves the order credited, so the retry finds a duplicate.
    const committed = (stop.after ?? -1) >= lockedCall || (stop.before ?? -1) > lockedCall
    const first = await creditOnlineOrder(db, sale)
    assert.equal(first.status, committed ? 'duplicate' : 'credited', stop.label)
    assert.deepEqual(await creditOnlineOrder(db, sale), { status: 'duplicate' }, stop.label)
    // And the sign-in recovery finds nothing left to do.
    assert.equal(await claimPendingOrdersForMember(db, MEMBER, EMAIL), 0, stop.label)

    const order = db.tables.loyalty_orders[0]
    assert.equal(order.points_claimed, true, stop.label)
    assert.equal(orderCredits(db), 1, `${stop.label}: credited exactly once`)
    assert.equal(history(db), 4000, stop.label)
    assert.equal(balance(db), 4000, stop.label)
  }
})

test('an order the old code saved without points is finished by the next delivery', async () => {
  const db = setup(0)
  db.tables.loyalty_orders.push({ id: 'o-old', accelpay_sale_id: sale.saleId, member_id: MEMBER, email: EMAIL, points_awarded: 4000, points_claimed: false })
  assert.deepEqual(await creditOnlineOrder(db, sale), { status: 'credited', orderId: 'o-old', memberId: MEMBER, points: 4000 })
  assert.deepEqual(await creditOnlineOrder(db, sale), { status: 'duplicate' })
  assert.equal(history(db), 4000)
  assert.equal(balance(db), 4000)
})

test("or by the member's next sign-in, once the reconcile window has passed", async () => {
  const db = setup(0)
  db.tables.loyalty_orders.push({ id: 'o-old', accelpay_sale_id: sale.saleId, member_id: MEMBER, email: EMAIL, points_awarded: 4000, points_claimed: false })
  assert.equal(await claimPendingOrdersForMember(db, MEMBER, EMAIL), 4000)
  assert.equal(await claimPendingOrdersForMember(db, MEMBER, EMAIL), 0)
  assert.equal(history(db), 4000)
  assert.equal(balance(db), 4000)
})

// ---------------------------------------------------------------------------
// Held points and reversals (migration 00043). Not in the TLA+ model: these replays and
// supabase/tests/orders-00043.test.mjs (the real SQL) are what check them.
// ---------------------------------------------------------------------------
const { handleOrderCancelled } = await import('@/lib/loyalty/order-status')
const { alerts } = await import('./fakes.mjs')

async function withSettings(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try { return await fn() } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}
const ENFORCED = { REWARDS_ELIGIBILITY_ENFORCED: 'true' }
// Texas is not a purchase-points state (and not a ship-to state); Florida is.
const saleTo = (shipState, saleId = 2001) => ({ ...sale, saleId, shipState, retailerSaleIds: [saleId + 5000] })
const releaseHold = async (db, orderId) => db.rpc('loyalty_release_order_hold', { p_order_id: orderId, p_staff_id: 'staff-1' })
// async, so a stop inside the call surfaces as a rejected promise
const reverse = async (db, orderId) => db.rpc('loyalty_reverse_order', { p_order_id: orderId, p_reason: 'refund', p_staff_id: null })

test('with the eligibility switch off (the default), an order to any state is credited as before', async () => {
  delete process.env.REWARDS_ELIGIBILITY_ENFORCED
  const db = setup(0)
  const result = await creditOnlineOrder(db, saleTo('TX'))
  assert.equal(result.status, 'credited')
  assert.equal(balance(db), 4000)
  assert.equal(db.tables.loyalty_orders[0].points_hold_reason, null)
  assert.equal(db.tables.loyalty_orders[0].ship_state, 'TX', 'the ship-to state is recorded either way')
})

test('with the switch on, an eligible state is credited and an ineligible or unknown one is held', async () => {
  await withSettings(ENFORCED, async () => {
    const fl = setup(0)
    assert.equal((await creditOnlineOrder(fl, saleTo('FL'))).status, 'credited')
    assert.equal(balance(fl), 4000)

    for (const [state, reason] of [['TX', 'state_not_eligible'], ['CA', 'state_not_eligible'], [null, 'state_unknown']]) {
      const db = setup(0)
      const result = await creditOnlineOrder(db, saleTo(state))
      assert.deepEqual([result.status, result.reason], ['held', reason], String(state))
      assert.equal(balance(db), 0, String(state))
      assert.equal(history(db), 0, String(state))
      const order = db.tables.loyalty_orders[0]
      assert.equal(order.points_awarded, 4000, 'the amount is kept on the order')
      assert.equal(order.points_claimed, false)
      assert.equal(order.points_hold_reason, reason)
    }
  })
})

test('a trade account never earns while the switch is on', async () => {
  await withSettings(ENFORCED, async () => {
    const db = setup(0)
    db.tables.loyalty_members[0].is_trade_account = true
    const result = await creditOnlineOrder(db, saleTo('FL'))
    assert.deepEqual([result.status, result.reason], ['held', 'trade_account'])
    assert.equal(balance(db), 0)
  })
})

test('a held delivery that stops anywhere is still held after the retry, and never credited by sign-in', async () => {
  await withSettings(ENFORCED, async () => {
    const steps = await (async () => { const db = setup(0); await creditOnlineOrder(db, saleTo('TX')); return db.log.length })()
    const heldStops = [
      ...Array.from({ length: steps }, (_, i) => ({ label: `before call ${i + 1}`, before: i })),
      ...Array.from({ length: steps }, (_, i) => ({ label: `after call ${i + 1}`, after: i })),
      { label: 'inside the call, order saved', inside: 'order saved' },
    ]
    for (const stop of heldStops) {
      const db = setup(0)
      let before = 0, after = 0, stopped = false
      const halt = () => { stopped = true; throw new Error('server stopped (function timeout)') }
      db.hooks.before.push(() => { if (!stopped && before++ === stop.before) halt() })
      db.hooks.after.push(() => { if (!stopped && after++ === stop.after) halt() })
      db.hooks.inside.push((name) => { if (!stopped && name === stop.inside) halt() })

      await assert.rejects(creditOnlineOrder(db, saleTo('TX')), /server stopped/, stop.label)
      await creditOnlineOrder(db, saleTo('TX'))
      assert.deepEqual(await creditOnlineOrder(db, saleTo('TX')), { status: 'duplicate' }, stop.label)
      assert.equal(await claimPendingOrdersForMember(db, MEMBER, EMAIL), 0, stop.label)

      assert.equal(db.tables.loyalty_orders.length, 1, stop.label)
      assert.equal(db.tables.loyalty_orders[0].points_hold_reason, 'state_not_eligible', stop.label)
      assert.equal(orderCredits(db), 0, stop.label)
      assert.equal(balance(db), 0, stop.label)
    }
  })
})

test('releasing a hold credits the order exactly once, whatever else lands at the same time', async () => {
  await withSettings(ENFORCED, async () => {
    const db = setup(10000)
    const held = await creditOnlineOrder(db, saleTo('TX'))
    // A redelivery, a sign-in claim and a redemption all land around the release.
    const [released] = await Promise.all([
      releaseHold(db, held.orderId),
      creditOnlineOrder(db, saleTo('TX')),
      claimPendingOrdersForMember(db, MEMBER, EMAIL),
      redeemTee(db),
    ])
    assert.equal(released.data[0].result, 'credited')
    assert.equal((await releaseHold(db, held.orderId)).data[0].result, 'already_credited')
    assert.equal(orderCredits(db), 1)
    assert.equal(history(db), 10000 + 4000 - 10000)
    assert.equal(balance(db), history(db))
  })
})

test('a reversal is all or nothing, runs once, and a redelivery never credits the order again', async () => {
  for (const inside of [null, 'ledger written', 'order reversed']) {
    const db = setup(0)
    const credited = await creditOnlineOrder(db, saleTo('FL'))
    let stopped = false
    db.hooks.inside.push((name) => { if (!stopped && name === inside) { stopped = true; throw new Error('server stopped (function timeout)') } })
    if (inside) {
      await assert.rejects(reverse(db, credited.orderId), /server stopped/, inside)
      assert.equal(balance(db), 4000, `${inside}: a stop inside the reversal leaves no trace`)
      assert.equal(history(db), 4000, inside)
    }
    assert.equal((await reverse(db, credited.orderId)).data[0].result, 'reversed', String(inside))
    assert.equal((await reverse(db, credited.orderId)).data[0].result, 'already_reversed', String(inside))
    assert.deepEqual(await creditOnlineOrder(db, saleTo('FL')), { status: 'duplicate' }, String(inside))
    assert.equal(await claimPendingOrdersForMember(db, MEMBER, EMAIL), 0, String(inside))
    assert.equal(balance(db), 0, String(inside))
    assert.equal(history(db), 0, String(inside))
  }
})

test('a redemption landing at any step of a reversal is kept, and the balance never goes negative', async () => {
  // 10,000 from an earlier order, plus this 4,000 order; the member redeems a 10,000-point tee.
  await withSettings({ ORDERS_REVERSE_POINTS_ON_REFUND: 'true' }, async () => {
    // How many database calls one cancellation makes (look up, mark cancelled, reverse).
    const steps = await (async () => {
      const db = setup(10000)
      const credited = await creditOnlineOrder(db, saleTo('FL'))
      const start = db.log.length
      await handleOrderCancelled(db, credited.orderId, 'test')
      return db.log.length - start
    })()
    for (let at = 0; at <= steps; at++) {
      const db = setup(10000)
      const credited = await creditOnlineOrder(db, saleTo('FL'))
      let calls = 0
      let redeemed = null
      const redeemHere = async () => {
        if (redeemed === null && calls++ === at) { redeemed = 'running'; redeemed = await redeemTee(db) }
      }
      db.hooks.before.push(redeemHere)
      await handleOrderCancelled(db, credited.orderId, 'AccelPay status "refunded"')
      await redeemHere()
      const order = db.tables.loyalty_orders[0]
      assert.ok(order.cancelled_at, `step ${at}`)
      assert.ok(order.points_reversed_at, `step ${at}`)
      assert.ok(balance(db) >= 0, `step ${at}: never negative`)
      assert.equal(balance(db), history(db), `step ${at}: the balance matches the history`)
      // Either the tee was redeemed first (the reversal then took what was left) or the reversal ran
      // first (and the tee, at 10,000 points, was still affordable). Both keep the redemption.
      assert.notEqual(redeemed, 'insufficient', `step ${at}`)
      assert.equal(db.tables.loyalty_redemptions.length, 1, `step ${at}`)
      // The reversal takes the full 4,000 either way: the balance was at least 4,000 when it ran.
      assert.equal(order.points_reversed, 4000, `step ${at}`)
      assert.equal(history(db), 10000 + 4000 - 10000 - 4000, `step ${at}`)
    }
    assert.ok(steps >= 3, 'the cancellation makes several database calls for a redemption to land between')
  })
})

test('with automatic reversal off (the default), a cancelled order keeps its points and staff are told once', async () => {
  delete process.env.ORDERS_REVERSE_POINTS_ON_REFUND
  alerts.length = 0
  const db = setup(0)
  const credited = await creditOnlineOrder(db, saleTo('FL'))
  await handleOrderCancelled(db, credited.orderId, 'AccelPay status "cancelled"')
  await handleOrderCancelled(db, credited.orderId, 'AccelPay status "cancelled"')
  assert.equal(balance(db), 4000)
  assert.ok(db.tables.loyalty_orders[0].cancelled_at)
  assert.equal(db.tables.loyalty_orders[0].points_reversed_at, null)
  assert.equal(alerts.length, 1, 'raised once: a repeat finds the cancellation already settled')
  assert.match(alerts[0].message, /not reversed/)
})
