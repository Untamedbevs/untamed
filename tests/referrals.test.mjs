// G5: a referral is settled in one database call. These cover what the app decides before that
// call (who the referrer is, self-referrals, the same friend under another spelling, first
// purchase or not) and what happens when the call fails. The call itself is tested as real SQL in
// supabase/tests/referral-settle-00051.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld } from './world.mjs'

const { creditConsumerReferral, creditPaidConversion, recordReferralEventOnce } = await import('@/lib/referral/helpers')

const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const SALE = 90000123
const NOW = '2026-11-20T15:00:00Z'

function setup(tables = {}) {
  const db = resetWorld({
    tables: {
      referral_participants: [{ id: 'p1', email: 'pat@example.com', referral_code: 'patfan', display_name: 'Pat', loyalty_member_id: 'm1', is_active: true, consumer_signups: 0, paid_conversions: 0 }],
      referral_code_history: [], referral_events: [], referral_invites: [], loyalty_transactions: [],
      loyalty_members: [{ id: 'm1', email: 'pat@example.com', points_balance: 0 }],
      loyalty_orders: [{ id: 'o1', accelpay_sale_id: SALE, email: 'Friend@Example.com', created_at: NOW, raw_payload: null, status: 'processing' }],
      loyalty_order_attributions: [{ id: 'a1', accelpay_sale_id: SALE, ref_code: 'patfan', conversion_credited: false, created_at: NOW }],
      ...tables,
    },
    unique: { referral_events: [] },
  })
  db.calls = []
  db.alerts = []
  db.functions.referral_settle_signup = (fake, args) => { db.calls.push(['signup', args]); return [{ result: 'credited', points_awarded: args.p_points }] }
  db.functions.referral_settle_conversion = (fake, args) => { db.calls.push(['conversion', args]); return [{ result: 'credited', points_awarded: args.p_points }] }
  db.functions.ops_record_alert = (fake, args) => { db.alerts.push(args); return [{ alert_id: 'a', is_new: false }] }
  return db
}

// ---------------------------------------------------------------------------
// A friend joins
// ---------------------------------------------------------------------------

test('a friend joining through a link is settled in one call, with the reward and the yearly cap', async () => {
  const db = setup()
  await creditConsumerReferral(db, ' patfan ', 'Friend@Example.com')
  assert.deepEqual(db.calls, [['signup', { p_participant_id: 'p1', p_referred_email: 'friend@example.com', p_points: 1000, p_cap: 25, p_description: 'A friend joined the pack through your link' }]])
  assert.equal(db.log.some((e) => e.op === 'insert' || e.op === 'update'), false, 'the app writes nothing itself')
})

test('signing yourself up, an unknown code, or no code settles nothing', async () => {
  const db = setup()
  await creditConsumerReferral(db, 'patfan', 'pat+rewards@example.com')
  await creditConsumerReferral(db, 'nobody', 'friend@example.com')
  await creditConsumerReferral(db, '   ', 'friend@example.com')
  assert.deepEqual(db.calls, [])
})

test('the same friend under another spelling of their address is not paid for again', async () => {
  let db = setup({ referral_events: [{ id: 'e1', participant_id: 'p1', event_type: 'consumer_signup', referred_email: 'friend@example.com' }] })
  await creditConsumerReferral(db, 'patfan', 'friend+second@example.com')
  assert.deepEqual(db.calls, [], '+tag variants are one mailbox')

  db = setup({ referral_events: [{ id: 'e1', participant_id: 'p1', event_type: 'consumer_signup', referred_email: 'f.riend@gmail.com' }] })
  await creditConsumerReferral(db, 'patfan', 'friend@googlemail.com')
  assert.deepEqual(db.calls, [], 'Gmail dots and googlemail.com are one mailbox')

  db = setup({ referral_events: [{ id: 'e1', participant_id: 'p1', event_type: 'consumer_signup', referred_email: 'someone.else@example.com' }] })
  await creditConsumerReferral(db, 'patfan', 'friend@example.com')
  assert.equal(db.calls.length, 1, 'a different friend still counts')
})

test('if the settlement fails, nothing is written, the signup is not broken, and a person is told', async () => {
  const db = setup()
  db.functions.referral_settle_signup = () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }) }
  await quiet(() => creditConsumerReferral(db, 'patfan', 'friend@example.com'))
  assert.equal(db.tables.referral_events.length, 0, 'no half-recorded referral blocks the next attempt')
  assert.equal(db.tables.loyalty_transactions.length, 0)
  assert.equal(db.alerts.length, 1)
  assert.equal(db.alerts[0].p_scope, 'referral/signup')
})

// ---------------------------------------------------------------------------
// A friend buys
// ---------------------------------------------------------------------------

test('a friend\'s first order is settled in one call that also claims the sale', async () => {
  const db = setup()
  await creditPaidConversion(db, SALE)
  assert.equal(db.calls.length, 1)
  const [kind, args] = db.calls[0]
  assert.equal(kind, 'conversion')
  assert.deepEqual(args, { p_sale_id: SALE, p_participant_id: 'p1', p_order_id: 'o1', p_buyer_email: 'friend@example.com', p_self_referral: false, p_first_purchase: true, p_points: 10000, p_cap: 25, p_description: 'A friend you referred made their first purchase' })
  assert.equal(db.tables.loyalty_order_attributions[0].conversion_credited, false, 'the app no longer marks the sale handled on its own')
})

test('a returning customer is counted but is not a first purchase', async () => {
  let db = setup({
    loyalty_orders: [
      { id: 'o0', accelpay_sale_id: 1, email: 'friend+old@example.com', created_at: '2026-06-01T00:00:00Z', raw_payload: null, status: 'processing' },
      { id: 'o1', accelpay_sale_id: SALE, email: 'friend@example.com', created_at: NOW, raw_payload: null, status: 'processing' },
    ],
  })
  await creditPaidConversion(db, SALE)
  assert.equal(db.calls[0][1].p_first_purchase, false, 'an earlier order from the same mailbox')

  db = setup({ referral_events: [{ id: 'e1', participant_id: 'p1', event_type: 'paid_conversion', referred_email: 'friend@example.com', metadata: { accelpay_sale_id: 5 } }] })
  await creditPaidConversion(db, SALE)
  assert.equal(db.calls[0][1].p_first_purchase, false, 'an earlier purchase through this referrer')
})

test('buying through your own link is passed on as a self-referral', async () => {
  const db = setup({ loyalty_orders: [{ id: 'o1', accelpay_sale_id: SALE, email: 'pat+shop@example.com', created_at: NOW, raw_payload: null, status: 'processing' }] })
  await creditPaidConversion(db, SALE)
  assert.deepEqual([db.calls[0][1].p_self_referral, db.calls[0][1].p_first_purchase], [true, false])
})

test('nothing is settled for a sale already handled, with no code, with no order yet, or with a code attached long before the sale', async () => {
  let db = setup()
  db.tables.loyalty_order_attributions[0].conversion_credited = true
  await creditPaidConversion(db, SALE)
  db = Object.assign(setup(), {})
  db.tables.loyalty_order_attributions[0].ref_code = null
  await creditPaidConversion(db, SALE)
  const none = setup({ loyalty_orders: [] })
  await creditPaidConversion(none, SALE)
  const early = setup()
  early.tables.loyalty_order_attributions[0].created_at = '2026-11-19T00:00:00Z'
  await creditPaidConversion(early, SALE)
  await creditPaidConversion(early, 0)
  for (const world of [db, none, early]) assert.deepEqual(world.calls, [])
})

test('if the settlement fails, the sale is left unclaimed so the next run can settle it', async () => {
  const db = setup()
  db.functions.referral_settle_conversion = () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }
  await quiet(() => creditPaidConversion(db, SALE))
  assert.equal(db.tables.loyalty_order_attributions[0].conversion_credited, false)
  assert.equal(db.tables.referral_events.length, 0)
  assert.equal(db.alerts[0].p_scope, 'referral/conversion')

  db.functions.referral_settle_conversion = (fake, args) => { db.calls.push(['conversion', args]); return [{ result: 'credited', points_awarded: 10000 }] }
  await creditPaidConversion(db, SALE)
  assert.equal(db.calls.length, 1, 'the retry goes through')
})

test('R3: a cancelled or refunded order earns its referrer nothing, and the sale is not claimed', async () => {
  const cancelled = [
    { status: 'refunded' },
    { status: 'processing', cancelled_at: '2026-11-21T00:00:00Z' },
    { status: 'processing', points_hold_reason: 'cancelled' },
  ]
  for (const extra of cancelled) {
    const db = setup({ loyalty_orders: [{ id: 'o1', accelpay_sale_id: SALE, email: 'friend@example.com', created_at: NOW, raw_payload: null, ...extra }] })
    await creditPaidConversion(db, SALE)
    assert.deepEqual(db.calls, [], JSON.stringify(extra))
    assert.equal(db.tables.loyalty_order_attributions[0].conversion_credited, false)
  }
})

test('R18: when a first-purchase lookup fails, nothing is settled and the next run pays the bonus', async () => {
  for (const table of ['loyalty_orders', 'referral_events']) {
    const db = setup()
    let failing = true
    // PostgREST's answer when the query fails (here: the list lookups, not the order itself).
    db.hooks.after.push(({ table: t, op, query, result }) => {
      if (failing && t === table && op === 'select' && (table === 'referral_events' || query.mode !== 'maybe')) {
        Object.assign(result, { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      }
    })
    await quiet(() => creditPaidConversion(db, SALE))
    assert.deepEqual(db.calls, [], `${table}: not settled as "not a first purchase"`)
    failing = false
    await creditPaidConversion(db, SALE)
    assert.equal(db.calls.length, 1)
    assert.equal(db.calls[0][1].p_first_purchase, true, `${table}: the retry pays the first-purchase bonus`)
  }
})

test('final check 3: a referral bonus needs the order\'s payment confirmed by AccelPay', async () => {
  for (const extra of [{ status: null }, { status: 'pending' }, { status: 'processing', points_hold_reason: 'payment_unconfirmed' }]) {
    const db = setup({ loyalty_orders: [{ id: 'o1', accelpay_sale_id: SALE, email: 'friend@example.com', created_at: NOW, raw_payload: null, ...extra }] })
    await creditPaidConversion(db, SALE)
    assert.deepEqual(db.calls, [], JSON.stringify(extra))
    assert.equal(db.tables.loyalty_order_attributions[0].conversion_credited, false, 'left for a later run')
  }
  const paid = setup({ loyalty_orders: [{ id: 'o1', accelpay_sale_id: SALE, email: 'friend@example.com', created_at: NOW, raw_payload: null, status: 'complete' }] })
  await creditPaidConversion(paid, SALE)
  assert.equal(paid.calls.length, 1)
})

// ---------------------------------------------------------------------------
// Before migration 00051
// ---------------------------------------------------------------------------

test('until migration 00051 is applied, the step-by-step path still credits (and says it is weaker)', async () => {
  const db = setup()
  const missing = () => { throw Object.assign(new Error('Could not find the function'), { code: 'PGRST202' }) }
  db.functions.referral_settle_signup = missing
  db.functions.referral_settle_conversion = missing
  db.functions.referral_increment_counter = (fake, { p_participant_id, p_counter }) => ++fake.rows('referral_participants').find((p) => p.id === p_participant_id)[p_counter]
  db.functions.loyalty_apply_referral_points = (fake, { p_member_id, p_points, p_type }) => {
    fake.rows('loyalty_transactions').push({ member_id: p_member_id, points: p_points, type: p_type })
    fake.rows('loyalty_members').find((m) => m.id === p_member_id).points_balance += p_points
    return [{ transaction_id: 't', new_balance: 0, capped: false }]
  }
  const warnings = []
  const { warn } = console
  console.warn = (message) => warnings.push(String(message))
  try {
    await creditConsumerReferral(db, 'patfan', 'friend@example.com')
    await creditPaidConversion(db, SALE)
  } finally {
    console.warn = warn
  }
  assert.equal(db.tables.loyalty_members[0].points_balance, 11000)
  assert.deepEqual(db.tables.referral_events.map((e) => e.event_type), ['consumer_signup', 'paid_conversion'])
  assert.equal(db.tables.loyalty_order_attributions[0].conversion_credited, true)
  assert.deepEqual([db.tables.referral_participants[0].consumer_signups, db.tables.referral_participants[0].paid_conversions], [1, 1])
  assert.equal(warnings.filter((w) => /00051/.test(w)).length, 2)
})

test('recording an event twice is refused by its unique key, not silently duplicated', async () => {
  const db = setup()
  db.unique.referral_events = [['participant_id', 'event_type', 'referred_email']]
  const event = { participant_id: 'p1', event_type: 'distributor_lead', referred_email: 'shop@example.com' }
  assert.equal(await recordReferralEventOnce(db, event), true)
  assert.equal(await recordReferralEventOnce(db, event), false)
})
