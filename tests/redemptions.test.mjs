// Blocker 4: merch redemptions. The route failed for every member (it selected a column that does
// not exist); it now works, and applies the Pack Rewards rules when the eligibility switch is on.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'
import { installPointsFunctions } from '../docs/statecharts/replay/order-points/points-functions.mjs'

const route = await import('@/app/api/portal/redemptions/route')
const preview = await import('@/app/api/portal/rewards/redeem/route')
const { PROGRAM_RULES_VERSION, CAPS } = await import('@/lib/rewards/program')

const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const yearsAgo = (years) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - years); return d.toISOString().slice(0, 10) }
const ENROLLED = {
  birthdate: yearsAgo(30), residence_state: 'FL', program_enrolled_at: new Date().toISOString(),
  program_terms_version: PROGRAM_RULES_VERSION, program_status: 'active', is_trade_account: false,
}
const NOT_ENROLLED = { birthdate: null, residence_state: null, program_enrolled_at: null, program_terms_version: null, program_status: 'active', is_trade_account: false }

function setup({ balance = 10000, member = NOT_ENROLLED, staff = false } = {}) {
  const db = resetWorld({
    tables: {
      loyalty_members: [{ id: 'member-1', auth_user_id: 'user-1', email: 'fan@example.com', first_name: 'Pat', points_balance: balance, favorite_drink_slug: null, created_at: '2026-01-01T00:00:00Z', ...member }],
      loyalty_transactions: balance ? [{ id: 't0', member_id: 'member-1', points: balance, type: 'online_order' }] : [],
      loyalty_redemptions: [], reward_milestone_claims: [], distributor_leads: [], referral_participants: [],
      email_messages: [], email_contacts: [],
      staff: staff ? [{ id: 'staff-1', auth_user_id: 'user-1', email: 'fan@example.com', full_name: 'Pat', role: 'admin', is_active: true }] : [],
    },
    user: { id: 'user-1', email: 'fan@example.com', user_metadata: {} },
  })
  db.functions.ops_record_alert = () => [{ alert_id: 'alert-1', is_new: false }]
  return installPointsFunctions(db)
}
const redeem = (rewardSlug, handler = route.POST) => handler(jsonRequest('https://site.test/api/portal/redemptions', { body: { rewardSlug } }))
const balance = (db) => db.tables.loyalty_members[0].points_balance
const history = (db) => db.tables.loyalty_transactions.reduce((sum, t) => sum + t.points, 0)

test('the member lookup only names columns loyalty_members has (last_name never existed)', () => {
  const src = path.resolve(import.meta.dirname, '../src/app/api/portal/redemptions/route.ts')
  const text = fs.readFileSync(src, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(/last_name/.test(text), false)
})

test('by default any member with enough points can redeem; points are debited once and staff are told', async () => {
  const db = setup({ balance: 10000 })
  const response = await redeem('coasters')
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.newBalance, 5000)
  assert.equal(body.redemption.reward_slug, 'coasters')
  assert.equal(balance(db), 5000)
  assert.equal(history(db), 5000)
  assert.equal(db.tables.loyalty_redemptions.length, 1)
  assert.equal(db.tables.loyalty_redemptions[0].retail_value_cents, 1200, 'the retail value is recorded for the yearly cap')
  assert.equal(db.tables.loyalty_redemptions[0].status, 'pending')
  assert.equal(world.emails.length, 1)
  assert.deepEqual(world.emails[0].to, ['loyalty@untamedbeverages.com'])
  assert.match(world.emails[0].subject, /Pat → Untamed Coasters/)
})

test('the staff notice goes to the configured recipients', async () => {
  setup({ balance: 10000 })
  await withEnv({ NOTIFY_LOYALTY_RECIPIENTS: 'rewards@example.com, Ops@Example.com, not-an-address' }, () => redeem('coasters'))
  assert.deepEqual(world.emails[0].to, ['rewards@example.com', 'ops@example.com'])
})

test('not enough points, an unknown reward and a missing reward are refused with nothing written', async () => {
  const db = setup({ balance: 4999 })
  const short = await redeem('coasters')
  assert.equal(short.status, 400)
  assert.equal((await short.json()).error, 'INSUFFICIENT_POINTS')
  assert.equal((await redeem('free-vodka')).status, 400)
  assert.equal((await redeem('')).status, 400)
  assert.equal((await route.POST(new Request('https://site.test/api/portal/redemptions', { method: 'POST', body: 'not json' }))).status, 400)
  assert.equal(balance(db), 4999)
  assert.equal(db.tables.loyalty_redemptions.length, 0)
  assert.equal(world.emails.length, 0)
})

test('a visitor who is not signed in is refused', async () => {
  setup()
  world.user = null
  assert.equal((await redeem('coasters')).status, 401)
  assert.equal((await route.GET()).status, 401)
})

test('two redemptions at once cannot both spend the same points', async () => {
  const db = setup({ balance: 7500 })
  const [a, b] = await Promise.all([redeem('coasters'), redeem('koozie')])
  const statuses = [a.status, b.status].sort()
  assert.deepEqual(statuses, [200, 400])
  assert.equal(db.tables.loyalty_redemptions.length, 1)
  assert.ok(balance(db) >= 0)
  assert.equal(balance(db), history(db))
})

test('if the staff email fails, the redemption still stands and an alert is raised', async () => {
  const db = setup({ balance: 10000 })
  world.emailFailure = new Error('SMTP unavailable')
  const response = await quiet(() => redeem('coasters'))
  assert.equal(response.status, 200)
  assert.equal(db.tables.loyalty_redemptions.length, 1)
  assert.equal(balance(db), 5000)
  assert.equal(db.log.filter((q) => q.fn === 'ops_record_alert').length, 1)
})

test('a database failure is an error, not a "Member not found"', async () => {
  const db = setup({ balance: 10000 })
  db.hooks.before.push(({ table, op }) => { if (table === 'loyalty_members' && op === 'select' && db.failNext) { db.failNext = false; throw new Error('connection reset') } })
  // resolveMember itself swallows lookup errors and reports "not signed in", so fail the route's own lookup.
  const original = db.from.bind(db)
  let memberSelects = 0
  db.from = (table) => {
    const query = original(table)
    if (table === 'loyalty_members') {
      const run = query.execute.bind(query)
      query.execute = () => (query.op === 'select' && ++memberSelects === 2 ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } : run())
    }
    return query
  }
  const response = await quiet(() => redeem('coasters'))
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { error: 'Redemption failed' }, 'no database text reaches the member')
  assert.equal(balance(db), 10000)
})

test('with the eligibility switch on, redeeming needs current 21+ enrollment in an eligible state', async () => {
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, async () => {
    const cases = [
      ['not enrolled', NOT_ENROLLED, /Confirm your age and state/],
      ['under 21', { ...ENROLLED, birthdate: yearsAgo(20) }, /21 and older/],
      ['state we do not ship to', { ...ENROLLED, residence_state: 'TX' }, /states Untamed ships to/],
      ['trade account', { ...ENROLLED, is_trade_account: true }, /cannot earn rewards/],
      ['suspended', { ...ENROLLED, program_status: 'suspended' }, /on hold/],
      ['old rules', { ...ENROLLED, program_terms_version: '2020-01-01' }, /Program Rules changed/],
      ['enrollment lapsed', { ...ENROLLED, program_enrolled_at: new Date(Date.now() - 400 * 86400000).toISOString() }, /Re-confirm/],
    ]
    for (const [label, member, words] of cases) {
      const db = setup({ balance: 10000, member })
      const response = await redeem('coasters')
      assert.equal(response.status, 403, label)
      const body = await response.json()
      assert.equal(body.error, 'NOT_ELIGIBLE', label)
      assert.match(body.message, words, label)
      assert.equal(balance(db), 10000, label)
      assert.equal(db.tables.loyalty_redemptions.length, 0, label)
    }

    const db = setup({ balance: 10000, member: ENROLLED })
    const ok = await redeem('coasters')
    assert.equal(ok.status, 200)
    assert.equal(db.tables.loyalty_redemptions[0].ship_state, 'FL')
    assert.equal(balance(db), 5000)
  })
})

test('with the switch on, the yearly reward-value cap counts redemptions and milestone claims', async () => {
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, async () => {
    const db = setup({ balance: 100000, member: ENROLLED })
    const thisYear = new Date().toISOString()
    db.tables.loyalty_redemptions.push({ id: 'r1', member_id: 'member-1', status: 'fulfilled', retail_value_cents: 30_000, created_at: thisYear })
    db.tables.loyalty_redemptions.push({ id: 'r2', member_id: 'member-1', status: 'cancelled', retail_value_cents: 40_000, created_at: thisYear })
    db.tables.reward_milestone_claims.push({ id: 'c1', member_id: 'member-1', status: 'pending', value_cents: 19_000, created_at: thisYear })
    // $490 used (the cancelled one does not count). Coasters are $12: over the $500 cap.
    assert.equal(CAPS.ANNUAL_REWARD_VALUE_CENTS, 50_000)
    const over = await redeem('coasters')
    assert.equal(over.status, 400)
    assert.equal((await over.json()).error, 'ANNUAL_LIMIT')
    assert.equal(balance(db), 100000)
    // A koozie is $8: exactly at the cap is allowed.
    db.tables.reward_milestone_claims[0].value_cents = 19_200
    assert.equal((await redeem('koozie')).status, 200)
    // Last year's redemptions do not count.
    const fresh = setup({ balance: 100000, member: ENROLLED })
    fresh.tables.loyalty_redemptions.push({ id: 'old', member_id: 'member-1', status: 'fulfilled', retail_value_cents: 49_500, created_at: `${new Date().getUTCFullYear() - 1}-06-01T00:00:00Z` })
    assert.equal((await redeem('coasters')).status, 200)
  })
})

test('with the switch on, a failed history lookup refuses rather than waving the cap through', async () => {
  await withEnv({ REWARDS_ELIGIBILITY_ENFORCED: 'true' }, async () => {
    const db = setup({ balance: 10000, member: ENROLLED })
    const original = db.from.bind(db)
    db.from = (table) => {
      const query = original(table)
      if (table === 'reward_milestone_claims') query.execute = () => ({ data: null, error: { code: '42501', message: 'permission denied' } })
      return query
    }
    const response = await quiet(() => redeem('coasters'))
    assert.equal(response.status, 500)
    assert.equal(balance(db), 10000)
    assert.equal(db.tables.loyalty_redemptions.length, 0)
  })
})

test('the Pack Rewards preview route always applies the rules, and only for the preview audience', async () => {
  // A member outside the preview gets a 404, as before.
  setup({ balance: 10000, member: ENROLLED })
  assert.equal((await redeem('coasters', preview.POST)).status, 404)
  // Staff are in the preview: the rules apply with the switch off.
  const staffNotEnrolled = setup({ balance: 10000, member: NOT_ENROLLED, staff: true })
  assert.equal((await redeem('coasters', preview.POST)).status, 403)
  assert.equal(balance(staffNotEnrolled), 10000)
  const staffEnrolled = setup({ balance: 10000, member: ENROLLED, staff: true })
  assert.equal((await redeem('coasters', preview.POST)).status, 200)
  assert.equal(balance(staffEnrolled), 5000)
})

test('a member never receives staff notes on their redemptions', async () => {
  const db = setup()
  db.tables.loyalty_redemptions.push({ id: 'r1', member_id: 'member-1', reward_slug: 'coasters', reward_label: 'Untamed Coasters', points_cost: 5000, status: 'fulfilled', admin_notes: 'customer is difficult', created_at: '2026-11-01T00:00:00Z' })
  const original = db.from.bind(db)
  let selected = null
  db.from = (table) => {
    const query = original(table)
    if (table === 'loyalty_redemptions') { const select = query.select.bind(query); query.select = (columns, opts) => { selected = columns; return select(columns, opts) } }
    return query
  }
  const response = await route.GET()
  assert.equal(response.status, 200)
  assert.ok(selected && selected !== '*', 'columns are named')
  assert.equal(selected.includes('admin_notes'), false)
})
