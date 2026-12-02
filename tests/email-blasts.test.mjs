// Email blasts (Should-fix 1, G2): who may send, who receives, and that a campaign is either
// sent whole or not at all, never to someone who opted out, and never to the same person twice.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'

const blast = await import('@/app/api/admin/crm/blast/route')
const blastActions = await import('@/app/api/admin/crm/blast/[id]/route')
const worker = await import('@/app/api/admin/messaging/process-scheduled/route')
const { settings } = await import('@/lib/settings')
const { EmailLogError } = await import('@/lib/messaging/email-log')

const ENV = { CRON_SECRET: 'test-cron-secret-0123456789abcdef', LINK_SIGNING_SECRET: 'test-link-signing-secret-0123456789abcdef', EMAIL_POSTAL_ADDRESS: '1 Main St, Parrish, FL 34219' }
const quiet = async (fn) => {
  const { warn, error, log } = console
  console.warn = console.error = console.log = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error, log }) }
}
const MEMBERS = ['ann', 'bob', 'cat', 'dan'].map((name, i) => ({ id: `m${i}`, email: `${name}@example.com`, first_name: name, points_balance: 0, created_at: '2026-01-01T00:00:00Z' }))

function setup(role, tables = {}) {
  const db = resetWorld({
    tables: {
      staff: role ? [{ id: 'staff-1', auth_user_id: 'user-1', email: 'me@untamed.test', full_name: 'Sam Staff', role, is_active: true }] : [],
      loyalty_members: structuredClone(MEMBERS), loyalty_receipts: [], ugc_submissions: [],
      email_suppressions: [], email_messages: [], email_contacts: [], email_lists: [{ slug: 'offers', name: 'Offers', audience: 'consumer', requires_age_verification: true, is_active: true, sort_order: 1 }],
      messaging_campaigns: [], scheduled_messages: [], referral_participants: [], cron_runs: [], ops_alerts: [],
      ...tables,
    },
    user: { id: 'user-1', email: 'me@untamed.test' },
  })
  db.alerts = []
  db.functions.ops_record_alert = (fake, args) => { db.alerts.push(args); return [{ alert_id: `a${db.alerts.length}`, is_new: false }] }
  db.functions.cron_heartbeat = () => null
  // The sender's claim, as migration 00047 defines it.
  db.functions.claim_scheduled_messages = (fake, { p_limit }) => {
    const held = new Set(fake.rows('messaging_campaigns').filter((c) => ['draft', 'pending_approval', 'paused'].includes(c.status)).map((c) => c.id))
    const due = fake.rows('scheduled_messages')
      .filter((m) => m.status === 'pending' && (!m.scheduled_for || new Date(m.scheduled_for) <= new Date()) && !(m.related_entity_type === 'campaign' && held.has(m.related_entity_id)))
      .slice(0, p_limit)
    for (const m of due) { m.status = 'processing'; m.attempts = (m.attempts || 0) + 1 }
    return structuredClone(due)
  }
  return db
}
const create = (body = {}) => blast.POST(jsonRequest('https://site.test/api/admin/crm/blast', { body: { filters: { audience: 'loyalty' }, subject: 'Hello {{first_name}}', textBody: 'New drop is here.', ...body } }))
const runWorker = () => worker.GET(new Request('https://site.test/api/admin/messaging/process-scheduled', { headers: { authorization: `Bearer ${ENV.CRON_SECRET}` } }))
const sentTo = () => world.emails.map((e) => [e.to].flat()[0]).sort()

// ---------------------------------------------------------------------------
// Who may send, and to whom
// ---------------------------------------------------------------------------

test('only an admin can send or schedule a blast; contractors could before', () => withEnv(ENV, async () => {
  for (const role of ['contractor_full', 'contractor_limited']) {
    const db = setup(role)
    const response = await create()
    assert.equal(response.status, role === 'contractor_full' ? 403 : 401, role)
    assert.equal(db.tables.messaging_campaigns.length, 0)
    assert.equal(db.tables.scheduled_messages.length, 0)
  }
  for (const role of ['admin', 'super_admin']) {
    setup(role)
    assert.equal((await quiet(() => create())).status, 200, role)
  }
}))

test('a blast is queued under a draft campaign and published in one step, with each recipient\'s merge tags filled in', () => withEnv(ENV, async () => {
  const db = setup('admin')
  const statuses = []
  db.hooks.before.push((event) => {
    if (event.table === 'scheduled_messages' && event.op === 'insert') statuses.push(db.tables.messaging_campaigns[0].status)
  })
  const response = await quiet(() => create())
  const body = await response.json()
  assert.equal(body.recipientCount, 4)
  assert.deepEqual(statuses, ['draft'], 'the campaign was not sendable while its recipients were being written')
  assert.equal(db.tables.messaging_campaigns[0].status, 'sending')
  assert.equal(db.tables.scheduled_messages.length, 4)
  assert.equal(db.tables.scheduled_messages.find((m) => m.recipient_email === 'ann@example.com').subject, 'Hello ann')
}))

test('if queueing fails partway, nothing is sendable and nothing is left behind', () => withEnv(ENV, async () => {
  const db = setup('admin')
  db.hooks.before.push((event) => {
    if (event.table === 'scheduled_messages' && event.op === 'insert') event.query.execute = () => ({ data: null, error: { code: '57014', message: 'statement timeout' } })
  })
  const response = await quiet(() => create())
  assert.equal(response.status, 500)
  assert.match((await response.json()).error, /Nothing was sent/)
  assert.equal(db.tables.messaging_campaigns[0].status, 'cancelled')
  assert.equal(db.tables.scheduled_messages.filter((m) => m.status === 'pending').length, 0)
  await quiet(() => runWorker())
  assert.equal(world.emails.length, 0)
}))

test('suppressed addresses are never queued; with the opt-in setting on, neither is anyone without a recorded opt-in', () => withEnv(ENV, async () => {
  let db = setup('admin', { email_suppressions: [{ email: 'bob@example.com', reason: 'unsubscribe' }] })
  let body = await (await quiet(() => create())).json()
  assert.deepEqual([body.recipientCount, body.suppressedCount, body.noOptInCount], [3, 1, 0], 'off: today\'s behaviour')
  assert.equal(settings.blastRequireOptIn(), false)

  await withEnv({ EMAIL_BLAST_REQUIRE_OPT_IN: 'true' }, async () => {
    db = setup('admin', { email_suppressions: [{ email: 'bob@example.com', reason: 'unsubscribe' }] })
    const asked = []
    db.functions.email_marketing_recipients = (fake, args) => { asked.push(args); return [{ contact_id: 'c1', email: 'Ann@Example.com' }] }
    body = await (await quiet(() => create())).json()
    assert.deepEqual([body.recipientCount, body.suppressedCount, body.noOptInCount], [1, 1, 2])
    assert.deepEqual(db.tables.scheduled_messages.map((m) => m.recipient_email), ['ann@example.com'])
    assert.deepEqual(asked[0].p_emails.sort(), ['ann@example.com', 'cat@example.com', 'dan@example.com'], 'suppressed people are not even looked up')
    assert.equal(asked[0].p_list_slug, 'offers')

    db = setup('admin')
    db.functions.email_marketing_recipients = () => []
    const none = await quiet(() => create())
    assert.equal(none.status, 400)
    assert.match((await none.json()).error, /recorded marketing opt-in/)
    assert.equal(db.tables.messaging_campaigns.length, 0)

    db = setup('admin')
    db.functions.email_marketing_recipients = () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }
    assert.equal((await quiet(() => create())).status, 500, 'a failed opt-in lookup queues nobody')
    assert.equal(db.tables.scheduled_messages.length, 0)
  })
}))

test('with EMAIL_REQUIRE_POSTAL_ADDRESS on, blasts wait for a real address; off, the fallback is used as today', async () => {
  await withEnv({ ...ENV, EMAIL_POSTAL_ADDRESS: undefined }, async () => {
    setup('admin')
    assert.equal((await quiet(() => create())).status, 200, 'off: the city-and-ZIP fallback still sends')
    await withEnv({ EMAIL_REQUIRE_POSTAL_ADDRESS: 'true' }, async () => {
      const db = setup('admin')
      const response = await quiet(() => create())
      assert.equal(response.status, 400)
      assert.match((await response.json()).error, /EMAIL_POSTAL_ADDRESS/)
      assert.equal(db.tables.messaging_campaigns.length, 0)
      db.tables.scheduled_messages.push({ id: 'q1', message_type: 'email', recipient_email: 'ann@example.com', subject: 'Hi', text_body: 'x', status: 'pending', scheduled_for: null, attempts: 0 })
      const held = await (await quiet(() => runWorker())).json()
      assert.equal(held.held, true)
      assert.equal(world.emails.length, 0)
    })
  })
})

// ---------------------------------------------------------------------------
// The sender
// ---------------------------------------------------------------------------

async function queued(db, { status = 'sending', emails = ['ann@example.com', 'bob@example.com', 'cat@example.com'] } = {}) {
  db.tables.messaging_campaigns.push({ id: 'camp-1', name: 'Launch', status, sender_id: null, layout: 'branded', scheduled_for: '2026-11-30T00:00:00Z', updated_at: new Date().toISOString() })
  for (const [i, email] of emails.entries()) {
    db.tables.scheduled_messages.push({ id: `q${i}`, message_type: 'email', recipient_email: email, subject: 'Hello', text_body: 'New drop.', status: 'pending', scheduled_for: null, related_entity_type: 'campaign', related_entity_id: 'camp-1', attempts: 0, created_by: 'staff-1' })
  }
}

test('R7: with no signing secret set at all, the sender still delivers, with a working unsubscribe link', () => withEnv({ ...ENV, LINK_SIGNING_SECRET: undefined, LINK_SIGNING_SECRETS_PREVIOUS: undefined }, async () => {
  const db = setup('admin')
  await queued(db, { emails: ['ann@example.com'] })
  const cron = ENV.CRON_SECRET
  const result = await withEnv({ CRON_SECRET: undefined }, async () => {
    const response = await quiet(() => worker.GET(new Request('https://site.test/api/admin/messaging/process-scheduled')))
    return response.json()
  })
  assert.equal(result.sent, 1, JSON.stringify(result))
  const link = world.emails[0].html.match(/unsubscribe\?t=([A-Za-z0-9_.-]+)/)[1]
  const { verifyUnsubscribeToken } = await import('@/lib/messaging/unsubscribe')
  const verified = await withEnv({ CRON_SECRET: undefined }, () => verifyUnsubscribeToken(link))
  assert.equal(verified?.e, 'ann@example.com')
  assert.ok(cron)
}))

test('the sender delivers a published campaign once each, with an unsubscribe link, and closes it', () => withEnv(ENV, async () => {
  const db = setup('admin')
  await queued(db)
  const first = await (await quiet(() => runWorker())).json()
  assert.equal(first.sent, 3)
  assert.deepEqual(sentTo(), ['ann@example.com', 'bob@example.com', 'cat@example.com'])
  assert.match(world.emails[0].html, /unsubscribe\?t=/)
  assert.ok(world.emails[0].headers['List-Unsubscribe'])
  assert.equal(world.emails[0].stream, 'transactional', 'default transport is unchanged')
  assert.equal(db.tables.messaging_campaigns[0].status, 'sent')
  assert.equal(db.tables.messaging_campaigns[0].sent_count, 3)
  const again = await (await quiet(() => runWorker())).json()
  assert.equal(again.sent, 0)
  assert.equal(world.emails.length, 3)
}))

test('EMAIL_BLAST_STREAM=marketing sends blasts through the marketing transport', () => withEnv({ ...ENV, EMAIL_BLAST_STREAM: 'marketing' }, async () => {
  const db = setup('admin')
  await queued(db, { emails: ['ann@example.com'] })
  await quiet(() => runWorker())
  assert.equal(world.emails[0].stream, 'marketing')
}))

test('rows of a campaign that is still being queued, awaiting approval or paused are left alone', () => withEnv(ENV, async () => {
  for (const status of ['draft', 'pending_approval', 'paused']) {
    const db = setup('admin')
    await queued(db, { status })
    // Even if an older claim function hands them over, the sender puts them back untouched.
    db.functions.claim_scheduled_messages = (fake, { p_limit }) => {
      const due = fake.rows('scheduled_messages').filter((m) => m.status === 'pending').slice(0, p_limit)
      if (db.claims++ > 0) return []
      for (const m of due) { m.status = 'processing'; m.attempts = (m.attempts || 0) + 1 }
      return structuredClone(due)
    }
    db.claims = 0
    await quiet(() => runWorker())
    assert.equal(world.emails.length, 0, status)
    assert.deepEqual(db.tables.scheduled_messages.map((m) => [m.status, m.attempts]), [['pending', 0], ['pending', 0], ['pending', 0]], status)
    assert.equal(db.tables.messaging_campaigns[0].status, status, 'and the campaign is not marked sent')
  }
}))

test('someone who unsubscribed after the blast was queued is not mailed', () => withEnv(ENV, async () => {
  const db = setup('admin', { email_suppressions: [{ email: 'bob@example.com', reason: 'unsubscribe' }] })
  await queued(db)
  await quiet(() => runWorker())
  assert.deepEqual(sentTo(), ['ann@example.com', 'cat@example.com'])
  assert.equal(db.tables.scheduled_messages.find((m) => m.recipient_email === 'bob@example.com').status, 'cancelled')
}))

test('when the suppression list cannot be read, nobody is mailed blind; the rows wait and are tried again', () => withEnv(ENV, async () => {
  const db = setup('admin')
  await queued(db)
  db.hooks.before.push((event) => {
    if (event.table === 'email_suppressions') event.query.execute = () => ({ data: null, error: { code: '08006', message: 'connection lost' } })
  })
  const result = await (await quiet(() => runWorker())).json()
  assert.equal(world.emails.length, 0, 'a failed lookup used to count as "not suppressed"')
  assert.equal(result.sent, 0)
  for (const row of db.tables.scheduled_messages) {
    assert.equal(row.status, 'pending')
    assert.equal(row.attempts, 0, 'a failed lookup does not use up an attempt')
    assert.ok(new Date(row.scheduled_for) > new Date())
  }
}))

test('an email that went out but could not be logged is not sent a second time', () => withEnv(ENV, async () => {
  const db = setup('admin')
  await queued(db, { emails: ['ann@example.com'] })
  db.hooks.before.push((event) => {
    if (event.table === 'email_messages' && event.op === 'insert') event.query.execute = () => ({ data: null, error: { code: '08006', message: 'connection lost' } })
  })
  await quiet(() => runWorker())
  assert.equal(world.emails.length, 1)
  const [row] = db.tables.scheduled_messages
  assert.equal(row.status, 'sent')
  assert.match(row.error_message, /could not be logged/)
  assert.equal(db.alerts.some((a) => /sent but could not be recorded/.test(a.p_message)), true)
  await quiet(() => runWorker())
  await quiet(() => runWorker())
  assert.equal(world.emails.length, 1, 'no resend on later runs')
  assert.ok(new EmailLogError('m1', 'x') instanceof Error)
}))

test('a crash after sending does not resend to that person, whatever the capitals in the queued address', () => withEnv(ENV, async () => {
  const db = setup('admin')
  await queued(db, { emails: ['Ann@Example.com'] })
  db.tables.email_messages.push({ id: 'e1', campaign_id: 'camp-1', to_email: 'ann@example.com', direction: 'outbound', sent_at: new Date().toISOString() })
  await quiet(() => runWorker())
  assert.equal(world.emails.length, 0)
  assert.equal(db.tables.scheduled_messages[0].status, 'sent')
}))

test('the daily cap is re-read before every batch, and a failed count sends nothing', () => withEnv({ ...ENV, EMAIL_DAILY_LIMIT: '7', EMAIL_TRANSACTIONAL_RESERVE: '0' }, async () => {
  let db = setup('admin')
  await queued(db, { emails: Array.from({ length: 12 }, (_, i) => `p${i}@example.com`) })
  // Another run (or sign-in mail) sent 4 in the last day: 3 left for this one.
  for (let i = 0; i < 4; i++) db.tables.email_messages.push({ id: `old${i}`, direction: 'outbound', sent_at: new Date().toISOString(), to_email: `x${i}@example.com` })
  const result = await (await quiet(() => runWorker())).json()
  assert.equal(result.sent, 3)
  assert.equal(world.emails.length, 3)
  assert.equal(db.tables.scheduled_messages.filter((m) => m.status === 'pending').length, 9)

  db = setup('admin')
  await queued(db)
  db.hooks.before.push((event) => {
    if (event.table === 'email_messages' && event.op === 'select') event.query.execute = () => ({ data: null, count: null, error: { code: '08006', message: 'connection lost' } })
  })
  const failed = await quiet(() => runWorker())
  assert.equal(failed.status, 500)
  assert.equal(world.emails.length, 0)
}))

test('a blast that never finished queueing is cancelled after half an hour and staff are told', () => withEnv(ENV, async () => {
  const db = setup('admin')
  await queued(db, { status: 'draft' })
  db.tables.messaging_campaigns[0].updated_at = new Date(Date.now() - 45 * 60_000).toISOString()
  await quiet(() => runWorker())
  assert.equal(db.tables.messaging_campaigns[0].status, 'cancelled')
  assert.match(db.tables.messaging_campaigns[0].error_log, /nothing was sent/)
  assert.ok(db.tables.scheduled_messages.every((m) => m.status === 'cancelled'))
  assert.equal(world.emails.length, 0)
  assert.equal(db.alerts.some((a) => /never finished queueing/.test(a.p_message)), true)

  const fresh = setup('admin')
  await queued(fresh, { status: 'draft' })
  await quiet(() => runWorker())
  assert.equal(fresh.tables.messaging_campaigns[0].status, 'draft', 'one still being queued is left alone')
}))

test('cancelling stops what has not gone out; limited contractors cannot', () => withEnv(ENV, async () => {
  const cancel = () => blastActions.POST(jsonRequest('https://site.test/api/admin/crm/blast/camp-1', { body: { action: 'cancel' } }), { params: Promise.resolve({ id: 'camp-1' }) })
  let db = setup('contractor_limited')
  await queued(db)
  assert.equal((await cancel()).status, 401)
  db = setup('contractor_full')
  await queued(db)
  assert.equal((await cancel()).status, 200)
  await quiet(() => runWorker())
  assert.equal(world.emails.length, 0)
}))

test('the sender refuses a request without the cron secret', () => withEnv(ENV, async () => {
  setup('admin')
  const response = await quiet(() => worker.GET(new Request('https://site.test/api/admin/messaging/process-scheduled')))
  assert.equal(response.status, 401)
}))
