// Migration 00051 (a referral is recorded and paid in one step), run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00051 (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)
  const one = async (sql, params) => (await db.query(sql, params)).rows[0]
  let n = 0
  /** A referrer: a loyalty member with a referral code. */
  async function referrer() {
    const tag = `r${++n}`
    const member = (await one(`INSERT INTO loyalty_members (email, visitor_id) VALUES ($1, gen_random_uuid()) RETURNING id`, [`${tag}@example.com`])).id
    const participant = (await one(`INSERT INTO referral_participants (loyalty_member_id, email, referral_code) VALUES ($1, $2, $3) RETURNING id`, [member, `${tag}@example.com`, tag])).id
    return { member, participant }
  }
  let sale = 700000
  /** A sale with a referral code attached, not yet credited. */
  async function attributedSale() {
    const id = ++sale
    await db.query(`INSERT INTO loyalty_order_attributions (accelpay_sale_id, ref_code) VALUES ($1, 'x')`, [id])
    return id
  }
  const state = async ({ member, participant }) => ({
    balance: (await one(`SELECT points_balance FROM loyalty_members WHERE id = $1`, [member])).points_balance,
    ledger: Number((await one(`SELECT coalesce(sum(points), 0) AS s FROM loyalty_transactions WHERE member_id = $1`, [member])).s),
    signups: (await one(`SELECT consumer_signups FROM referral_participants WHERE id = $1`, [participant])).consumer_signups,
    conversions: (await one(`SELECT paid_conversions FROM referral_participants WHERE id = $1`, [participant])).paid_conversions,
    events: Number((await one(`SELECT count(*) AS c FROM referral_events WHERE participant_id = $1`, [participant])).c),
  })
  const signup = async (r, email, points = 1000, cap = 25) => one(`SELECT * FROM referral_settle_signup($1, $2, $3, $4, 'A friend joined')`, [r.participant, email, points, cap])
  const conversion = async (r, saleId, { email = 'friend@example.com', self = false, first = true, points = 10000, cap = 25 } = {}) =>
    one(`SELECT * FROM referral_settle_conversion($1, $2, NULL, $3, $4, $5, $6, $7, 'First purchase')`, [saleId, r.participant, email, self, first, points, cap])
  const claimed = async (saleId) => (await one(`SELECT conversion_credited FROM loyalty_order_attributions WHERE accelpay_sale_id = $1`, [saleId])).conversion_credited

  test('a friend joining is recorded, counted and paid together, and balance equals history', async () => {
    const r = await referrer()
    await db.query(`INSERT INTO referral_invites (participant_id, referred_email, invite_type, status) VALUES ($1, 'friend@example.com', 'consumer', 'sent')`, [r.participant])
    assert.deepEqual(await signup(r, ' Friend@Example.com '), { result: 'credited', points_awarded: 1000 })
    assert.deepEqual(await state(r), { balance: 1000, ledger: 1000, signups: 1, conversions: 0, events: 1 })
    assert.equal((await one(`SELECT status FROM referral_invites WHERE participant_id = $1`, [r.participant])).status, 'converted')
  })

  test('the same friend cannot be paid for twice, whatever the capitals', async () => {
    const r = await referrer()
    await signup(r, 'friend@example.com')
    assert.deepEqual(await signup(r, 'FRIEND@example.com'), { result: 'already', points_awarded: 0 })
    assert.deepEqual(await state(r), { balance: 1000, ledger: 1000, signups: 1, conversions: 0, events: 1 })
  })

  test('past the yearly cap the signup is still counted but earns nothing', async () => {
    const r = await referrer()
    assert.equal((await signup(r, 'a@example.com', 1000, 1)).result, 'credited')
    assert.deepEqual(await signup(r, 'b@example.com', 1000, 1), { result: 'capped', points_awarded: 0 })
    assert.deepEqual(await state(r), { balance: 1000, ledger: 1000, signups: 2, conversions: 0, events: 2 })
  })

  test('if the points cannot be added, nothing at all is recorded, so it can be retried', async () => {
    const r = await referrer()
    // Zero points is refused by the points function: the whole settlement must undo itself.
    await assert.rejects(() => signup(r, 'friend@example.com', 0))
    assert.deepEqual(await state(r), { balance: 0, ledger: 0, signups: 0, conversions: 0, events: 0 }, 'no event left behind to block the retry')
    assert.deepEqual(await signup(r, 'friend@example.com'), { result: 'credited', points_awarded: 1000 }, 'the retry settles it')
  })

  test('a friend\'s first paid order is claimed, logged, counted and paid together', async () => {
    const r = await referrer()
    const id = await attributedSale()
    assert.deepEqual(await conversion(r, id), { result: 'credited', points_awarded: 10000 })
    assert.equal(await claimed(id), true)
    assert.deepEqual(await state(r), { balance: 10000, ledger: 10000, signups: 0, conversions: 1, events: 1 })
    const event = await one(`SELECT metadata, referred_email FROM referral_events WHERE participant_id = $1`, [r.participant])
    assert.equal(event.metadata.accelpay_sale_id, id)
    assert.equal(event.referred_email, 'friend@example.com')
  })

  test('a sale is settled once, however many times it is tried', async () => {
    const r = await referrer()
    const id = await attributedSale()
    await conversion(r, id)
    for (let i = 0; i < 3; i++) assert.deepEqual(await conversion(r, id), { result: 'already', points_awarded: 0 })
    assert.deepEqual(await state(r), { balance: 10000, ledger: 10000, signups: 0, conversions: 1, events: 1 })
  })

  test('a repeat purchase is counted without points; buying through your own link is logged and nothing more', async () => {
    const r = await referrer()
    assert.deepEqual(await conversion(r, await attributedSale(), { first: false }), { result: 'tracked', points_awarded: 0 })
    assert.deepEqual(await conversion(r, await attributedSale(), { self: true }), { result: 'self_referral', points_awarded: 0 })
    assert.deepEqual(await state(r), { balance: 0, ledger: 0, signups: 0, conversions: 1, events: 2 })
  })

  test('if the points cannot be added, the sale is NOT left marked as handled (this is what lost rewards)', async () => {
    const r = await referrer()
    const id = await attributedSale()
    await assert.rejects(() => conversion(r, id, { points: 0 }))
    assert.equal(await claimed(id), false, 'the claim was undone with everything else')
    assert.deepEqual(await state(r), { balance: 0, ledger: 0, signups: 0, conversions: 0, events: 0 })
    assert.deepEqual(await conversion(r, id), { result: 'credited', points_awarded: 10000 }, 'the next attempt pays it')
  })

  test('a sale with no attribution row, or an unknown referrer, changes nothing', async () => {
    const r = await referrer()
    assert.deepEqual(await conversion(r, 999999), { result: 'already', points_awarded: 0 })
    const id = await attributedSale()
    await assert.rejects(() => one(`SELECT * FROM referral_settle_conversion($1, gen_random_uuid(), NULL, 'x@example.com', false, true, 10000, 25, 'x')`, [id]), /not found/)
    assert.equal(await claimed(id), false)
    assert.deepEqual(await one(`SELECT * FROM referral_settle_signup(gen_random_uuid(), 'x@example.com', 1000, 25, 'x')`), { result: 'no_participant', points_awarded: 0 })
  })

  test('only the service role may settle referrals, and the migration can run again', async () => {
    await applyMigration(db, '00051_referral_credits_atomic.sql')
    for (const fn of ['referral_settle_signup(uuid, text, integer, integer, text)', 'referral_settle_conversion(bigint, uuid, uuid, text, boolean, boolean, integer, integer, text)']) {
      const allowed = async (role) => (await one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, fn])).ok
      assert.deepEqual([await allowed('service_role'), await allowed('anon'), await allowed('authenticated')], [true, false, false], fn)
    }
  })
}
