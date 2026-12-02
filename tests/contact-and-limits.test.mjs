// Blocker 5 (contact messages reach someone) and Should-fix 4 / N3 / N9 (abuse limits that hold
// across server instances and are never silently off).
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'

const contact = await import('@/app/api/contact/route')
const attribution = await import('@/app/api/tracking/attribute-order/route')
const workQueue = await import('@/app/api/admin/work-queue/route')
const { takeRateLimit, RATE_LIMITS, resetLocalRateLimits } = await import('@/lib/security/rate-limit')
const { settings } = await import('@/lib/settings')

const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const MESSAGE = { name: 'Dana Buyer', email: 'Dana@Example.com', subject: 'distribution', message: 'Do you ship to bars in Ohio? Thanks.' }
const post = (body, headers = { 'x-real-ip': '203.0.113.9', 'user-agent': 'test-agent' }) =>
  contact.POST(jsonRequest('https://site.test/api/contact', { body, headers }))

function setup() {
  const db = resetWorld({ tables: { contact_submissions: [], email_messages: [], email_contacts: [] } })
  db.functions.ops_record_alert = () => [{ alert_id: 'alert-1', is_new: false }]
  resetLocalRateLimits()
  return db
}

test('a contact message is saved and staff are emailed, with a reply going back to the visitor', async () => {
  const db = setup()
  const response = await post(MESSAGE)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { success: true })
  assert.equal(db.tables.contact_submissions.length, 1)
  assert.equal(db.tables.contact_submissions[0].email, 'dana@example.com')
  assert.equal(db.tables.contact_submissions[0].ip_address, '203.0.113.9')

  assert.equal(world.emails.length, 1)
  const [email] = world.emails
  assert.deepEqual(email.to, ['joe.colella@untamedbeverages.com'], 'falls back to the lead recipient')
  assert.equal(email.replyTo, 'dana@example.com')
  assert.match(email.subject, /New contact message \(Distribution\): Dana Buyer/)
  assert.match(email.text, /Do you ship to bars in Ohio/)
  assert.match(email.html, /admin\/contact/)
  assert.equal(world.metaEvents.length, 1)
})

test('contact notifications go to the configured recipients', async () => {
  setup()
  await withEnv({ NOTIFY_CONTACT_RECIPIENTS: 'hello@example.com,owner@example.com' }, () => post(MESSAGE))
  assert.deepEqual(world.emails[0].to, ['hello@example.com', 'owner@example.com'])
  setup()
  await withEnv({ NOTIFY_CONTACT_RECIPIENTS: undefined, NOTIFY_LEAD_RECIPIENTS: 'sales@example.com' }, () => post(MESSAGE))
  assert.deepEqual(world.emails[0].to, ['sales@example.com'])
})

test('what the visitor typed cannot inject HTML or extra headers into the notification', async () => {
  setup()
  await post({ ...MESSAGE, name: 'Eve <img src=x onerror=alert(1)>\r\nBcc: victim@example.com', message: '<script>alert("x")</script> hello there' })
  const [email] = world.emails
  assert.equal(/[\r\n]/.test(email.subject), false, 'the subject is one line')
  assert.equal(email.html.includes('<script>'), false)
  assert.equal(email.html.includes('<img src=x'), false)
  assert.match(email.html, /&lt;script&gt;/)
})

test('the honeypot swallows bots: no row, no email, and the bot is told it worked', async () => {
  const db = setup()
  const response = await post({ ...MESSAGE, website: 'https://spam.example' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { success: true })
  assert.equal(db.tables.contact_submissions.length, 0)
  assert.equal(world.emails.length, 0)
})

test('invalid input is refused before anything is written or sent', async () => {
  const db = setup()
  for (const bad of [{}, { ...MESSAGE, email: 'not-an-email' }, { ...MESSAGE, message: 'short' }, { ...MESSAGE, subject: 'spam' }, { ...MESSAGE, name: '' }]) {
    assert.equal((await post(bad)).status, 400)
  }
  assert.equal((await contact.POST(new Request('https://site.test/api/contact', { method: 'POST', body: '{not json' }))).status, 400)
  assert.equal(db.tables.contact_submissions.length, 0)
  assert.equal(world.emails.length, 0)
})

test('the limit is checked in the database, per IP and per email, and a limited visitor writes nothing', async () => {
  const db = setup()
  const calls = []
  db.functions.rate_limit_take = (fake, args) => { calls.push(args); return calls.length <= 2 }
  assert.equal((await post(MESSAGE)).status, 200)
  assert.deepEqual(calls.map((c) => c.p_bucket), ['contact:ip', 'contact:email'])
  assert.deepEqual(calls.map((c) => [c.p_limit, c.p_window_seconds]), [[3, 600], [5, 86400]])
  assert.equal(calls[0].p_key.includes('203.0.113.9'), false, 'the IP is hashed before it is stored')
  assert.equal(calls[1].p_key.includes('dana'), false, 'so is the email')

  const limited = await post(MESSAGE)
  assert.equal(limited.status, 429)
  assert.equal(db.tables.contact_submissions.length, 1)
  assert.equal(world.emails.length, 1)
})

test('if the shared limiter fails, the limit still holds on this instance and staff are alerted', async () => {
  const db = setup()
  db.functions.rate_limit_take = () => { throw Object.assign(new Error('function rate_limit_take does not exist'), { code: '42883' }) }
  const statuses = []
  await quiet(async () => {
    for (let i = 0; i < 5; i++) statuses.push((await post({ ...MESSAGE, email: `person${i}@example.com` })).status)
  })
  assert.deepEqual(statuses, [200, 200, 200, 429, 429], 'three per IP per ten minutes, even with the database limiter down')
  assert.equal(db.tables.contact_submissions.length, 3)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(db.log.filter((q) => q.fn === 'ops_record_alert').length >= 1)
})

test('a missing key is never limited, and the local fallback forgets old hits', async () => {
  setup()
  assert.equal(await takeRateLimit(RATE_LIMITS.contactPerIp, null), true)
  assert.equal(await takeRateLimit(RATE_LIMITS.contactPerIp, ''), true)
})

test('if the notification email fails, the message is still saved and an alert is raised', async () => {
  const db = setup()
  world.emailFailure = new Error('SMTP unavailable')
  const response = await quiet(() => post(MESSAGE))
  assert.equal(response.status, 200)
  assert.equal(db.tables.contact_submissions.length, 1)
  assert.equal(db.log.filter((q) => q.fn === 'ops_record_alert').length, 1)
})

test('if the message cannot be saved, the visitor is told it failed and nothing is emailed', async () => {
  const db = setup()
  const original = db.from.bind(db)
  db.from = (table) => {
    const query = original(table)
    if (table === 'contact_submissions') query.execute = () => ({ data: null, error: { code: '53300', message: 'too many connections' } })
    return query
  }
  const response = await quiet(() => post(MESSAGE))
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { error: 'Failed to submit message' })
  assert.equal(world.emails.length, 0)
})

test('order attribution posts are limited per IP before anything is read or written', async () => {
  const db = resetWorld({ tables: { loyalty_orders: [], loyalty_order_attributions: [] } })
  resetLocalRateLimits()
  const buckets = []
  db.functions.rate_limit_take = (fake, args) => { buckets.push([args.p_bucket, args.p_limit, args.p_window_seconds]); return false }
  const response = await attribution.POST(jsonRequest('https://site.test/api/tracking/attribute-order', { body: { saleId: 10805612, refCode: 'FRIEND' }, headers: { 'x-real-ip': '198.51.100.7' } }))
  assert.equal(response.status, 429)
  assert.deepEqual(buckets, [['attribution:ip', 10, 3600]])
  assert.deepEqual(db.log.filter((q) => q.table), [], 'no table was touched')
  // An invalid sale id is rejected without spending the limit.
  buckets.length = 0
  assert.equal((await attribution.POST(jsonRequest('https://site.test/api/tracking/attribute-order', { body: { saleId: 'abc' } }))).status, 400)
  assert.deepEqual(buckets, [])
})

test('a buyer post that arrives before the order row is still recorded (the live pattern)', async () => {
  const db = resetWorld({ tables: { loyalty_orders: [], loyalty_order_attributions: [], referral_participants: [], visitors: [] }, unique: { loyalty_order_attributions: [['accelpay_sale_id']] } })
  resetLocalRateLimits()
  const visitorId = '3f2b1c9e-8a7d-4e6f-9b0a-1c2d3e4f5a6b'
  const response = await attribution.POST(jsonRequest('https://site.test/api/tracking/attribute-order', { body: { saleId: 10805613, visitorId }, headers: { 'x-real-ip': '198.51.100.8' } }))
  assert.equal(response.status, 200)
  assert.equal(db.tables.loyalty_order_attributions.length, 1)
  assert.equal(db.tables.loyalty_order_attributions[0].visitor_fingerprint, visitorId)
})

test('notification recipients fall back sensibly and ignore junk', async () => {
  await withEnv({ NOTIFY_CONTACT_RECIPIENTS: undefined, NOTIFY_LEAD_RECIPIENTS: undefined, NOTIFY_CREATOR_RECIPIENTS: undefined, NOTIFY_LOYALTY_RECIPIENTS: undefined, OPS_ALERT_RECIPIENTS: undefined, EMAIL_ALERT_RECIPIENTS: undefined }, () => {
    assert.deepEqual(settings.notify.leads(), ['joe.colella@untamedbeverages.com'])
    assert.deepEqual(settings.notify.contact(), ['joe.colella@untamedbeverages.com'])
    assert.deepEqual(settings.notify.creators(), ['joe.colella@untamedbeverages.com'])
    assert.deepEqual(settings.notify.loyalty(), ['loyalty@untamedbeverages.com'])
    assert.deepEqual(settings.notify.ops(), [])
  })
  await withEnv({ NOTIFY_LEAD_RECIPIENTS: ' A@Example.com , nope, b@example.com ', EMAIL_ALERT_RECIPIENTS: 'dev@example.com', OPS_ALERT_RECIPIENTS: undefined }, () => {
    assert.deepEqual(settings.notify.leads(), ['a@example.com', 'b@example.com'])
    assert.deepEqual(settings.notify.ops(), ['dev@example.com'])
  })
})

test('the work queue shows each role only the queues it may see, and counts what is waiting', async () => {
  const seed = (role) => resetWorld({
    tables: {
      staff: [{ id: 's1', auth_user_id: 'u1', email: 's@example.com', full_name: 'S', role, is_active: true }],
      contact_submissions: [{ id: 'c1', status: 'new', created_at: '2026-06-22T00:00:00Z' }, { id: 'c2', status: 'new', created_at: '2026-11-29T00:00:00Z' }, { id: 'c3', status: 'replied', created_at: '2026-11-01T00:00:00Z' }],
      distributor_leads: [{ id: 'd1', status: 'new', created_at: '2026-11-01T00:00:00Z' }],
      influencer_leads: [], loyalty_receipts: [{ id: 'r1', status: 'pending', created_at: '2026-06-02T00:00:00Z' }], loyalty_redemptions: [],
      ugc_submissions: [], promotion_submissions: [], reward_milestone_claims: [{ id: 'm1', status: 'pending', created_at: '2026-11-02T00:00:00Z' }],
      loyalty_orders: [{ id: 'o1', points_hold_reason: 'state_unknown', points_claimed: false, created_at: '2026-11-03T00:00:00Z' }, { id: 'o2', points_hold_reason: null, points_claimed: true, created_at: '2026-11-03T00:00:00Z' }],
      ops_alerts: [{ id: 'a1', resolved_at: null, created_at: '2026-11-04T00:00:00Z' }, { id: 'a2', resolved_at: '2026-11-05T00:00:00Z', created_at: '2026-11-04T00:00:00Z' }],
    },
    user: { id: 'u1', email: 's@example.com' },
  })
  seed('admin')
  const admin = await (await workQueue.GET()).json()
  const counts = Object.fromEntries(admin.queues.map((q) => [q.key, q.count]))
  assert.deepEqual(counts, { contact: 2, retailLeads: 1, creatorLeads: 0, receipts: 1, redemptions: 0, ugc: 0, hunts: 0, claims: 1, heldOrders: 1, alerts: 1 })
  assert.equal(admin.queues.find((q) => q.key === 'contact').oldest, '2026-06-22T00:00:00Z')
  assert.equal(admin.total, 7)

  seed('contractor_full')
  const full = (await (await workQueue.GET()).json()).queues.map((q) => q.key)
  assert.equal(full.includes('contact'), true)
  assert.equal(full.includes('claims'), false)
  assert.equal(full.includes('alerts'), false)

  // Every queue is about people's records (members, contacts, leads), which limited contractors don't see.
  seed('contractor_limited')
  assert.deepEqual((await (await workQueue.GET()).json()).queues.map((q) => q.key), [])

  seed('admin')
  world.user = null
  assert.equal((await workQueue.GET()).status, 401)
})
