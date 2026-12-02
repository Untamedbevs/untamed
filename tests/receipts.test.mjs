// In-store receipts and purchase points by state (Blocker 6): off by default, and when on, an
// ineligible receipt is refused for points and left pending, never silently approved for zero.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, jsonRequest } from './world.mjs'

const { PUT } = await import('@/app/api/admin/loyalty/receipts/route')

function setup(member) {
  const db = resetWorld({
    tables: {
      staff: [{ id: 'staff-1', auth_user_id: 'user-1', email: 'staff@example.com', full_name: 'Staff', role: 'admin', is_active: true }],
      loyalty_members: [{ id: 'member-1', email: 'fan@example.com', points_balance: 0, residence_state: null, is_trade_account: false, ...member }],
      loyalty_receipts: [{ id: 'receipt-1', member_id: 'member-1', status: 'pending', claimed_items: [{ drinkSlug: 'cheetah', quantity: 1 }], points_awarded: 0 }],
      loyalty_transactions: [],
    },
    user: { id: 'user-1', email: 'staff@example.com' },
  })
  // Stand-in for loyalty_review_receipt (the real SQL is checked in migration.test.mjs).
  db.functions.loyalty_review_receipt = (fake, { p_receipt_id, p_approve, p_points }) => {
    const receipt = fake.rows('loyalty_receipts').find((r) => r.id === p_receipt_id)
    if (!receipt) return [{ result: 'not_found', awarded: 0 }]
    if (receipt.status !== 'pending') return [{ result: 'already_reviewed', awarded: 0 }]
    receipt.status = p_approve ? 'approved' : 'rejected'
    receipt.points_awarded = p_approve ? p_points : 0
    if (p_approve) fake.rows('loyalty_members').find((m) => m.id === receipt.member_id).points_balance += p_points
    return [{ result: receipt.status, awarded: receipt.points_awarded }]
  }
  return db
}
const review = (action, extra = {}) => PUT(jsonRequest('https://site.test/api/admin/loyalty/receipts', { method: 'PUT', body: { receiptId: 'receipt-1', action, ...extra } }))

test('by default any receipt can be approved for points, whatever the member state', async () => {
  for (const member of [{ residence_state: null }, { residence_state: 'CA' }, { residence_state: 'FL' }, { is_trade_account: true }]) {
    const db = setup(member)
    const response = await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: undefined }, () => review('approve'))
    assert.equal(response.status, 200, JSON.stringify(member))
    assert.equal(db.tables.loyalty_members[0].points_balance, 2400)
  }
})

test('with the switch on, a receipt earns only where the member state allows purchase points', async () => {
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, async () => {
    const eligible = setup({ residence_state: 'FL' })
    assert.equal((await review('approve')).status, 200)
    assert.equal(eligible.tables.loyalty_members[0].points_balance, 2400)

    for (const [member, words] of [
      [{ residence_state: 'CA' }, /member's state does not allow purchase points/],
      [{ residence_state: null }, /member's state unknown/],
      [{ residence_state: 'FL', is_trade_account: true }, /trade account/],
    ]) {
      const db = setup(member)
      const response = await review('approve')
      assert.equal(response.status, 409, JSON.stringify(member))
      const body = await response.json()
      assert.equal(body.error, 'NOT_ELIGIBLE')
      assert.match(body.message, words)
      assert.equal(db.tables.loyalty_receipts[0].status, 'pending', 'left for staff to decide, not silently closed')
      assert.equal(db.tables.loyalty_members[0].points_balance, 0)
    }
  })
})

test('with the switch on, staff can still reject an ineligible receipt', async () => {
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, async () => {
    const db = setup({ residence_state: 'CA' })
    assert.equal((await review('reject', { notes: 'Purchase points are not available in California' })).status, 200)
    assert.equal(db.tables.loyalty_receipts[0].status, 'rejected')
    assert.equal(db.tables.loyalty_members[0].points_balance, 0)
  })
})
