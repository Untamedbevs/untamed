// G3 (who may change a live email flow), Should-fix 13 (step saves), and G11 (SES delivery
// feedback: applied once, never lost, never able to undo a bounce or complaint).
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'

const stepsRoute = await import('@/app/api/admin/crm/email/flows/[slug]/steps/route')
const flowRoute = await import('@/app/api/admin/crm/email/flows/[slug]/route')
const ses = await import('@/app/api/webhooks/ses/route')

const quiet = async (fn) => {
  const { warn, error, log } = console
  console.warn = console.error = console.log = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error, log }) }
}

// ---------------------------------------------------------------------------
// Flow steps
// ---------------------------------------------------------------------------

const GOOD = { delay_hours: 24, subject: 'Welcome to the Pack', preheader: 'Your first sip', blocks: [{ type: 'text', text: 'Thanks for joining. Here is what to expect.' }], is_active: true }

function flowSetup(role, status) {
  const db = resetWorld({
    tables: {
      staff: [{ id: 'staff-1', auth_user_id: 'user-1', email: 'me@untamed.test', full_name: 'Sam', role, is_active: true }],
      email_flows: [{ slug: 'welcome', stream: 'transactional', status }],
      email_flow_steps: [{ id: '11111111-1111-4111-8111-111111111111', flow_slug: 'welcome', step_order: 1, subject: 'Old' }],
      staff_audit_log: [],
    },
    user: { id: 'user-1', email: 'me@untamed.test' },
  })
  db.saved = []
  db.functions.email_flow_replace_steps = (fake, args) => { db.saved.push(args); return args.p_steps.map((s, i) => ({ ...s, step_order: i + 1, flow_slug: args.p_flow_slug })) }
  return db
}
const saveSteps = (steps, slug = 'welcome') =>
  stepsRoute.PUT(jsonRequest(`https://site.test/api/admin/crm/email/flows/${slug}/steps`, { method: 'PUT', body: { steps } }), { params: Promise.resolve({ slug }) })

test('anyone who drafts campaigns can edit a draft or paused flow, in one database call', async () => {
  for (const status of ['draft', 'paused']) {
    const db = flowSetup('contractor_full', status)
    const response = await saveSteps([{ ...GOOD, id: '11111111-1111-4111-8111-111111111111' }, { ...GOOD, subject: 'Day 3' }])
    assert.equal(response.status, 200, status)
    assert.equal(db.saved.length, 1)
    assert.deepEqual(db.saved[0].p_steps.map((s) => [s.id, s.subject]), [['11111111-1111-4111-8111-111111111111', 'Welcome to the Pack'], [null, 'Day 3']])
    assert.equal(db.log.some((entry) => entry.table === 'email_flow_steps' && entry.op !== 'select'), false, 'no piecemeal writes to the steps table')
  }
})

test('a live flow can only be edited by someone who may send marketing', async () => {
  const db = flowSetup('contractor_full', 'active')
  const response = await saveSteps([GOOD])
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /live/)
  assert.equal(db.saved.length, 0)

  const limited = flowSetup('contractor_limited', 'draft')
  assert.equal((await saveSteps([GOOD])).status, 403)
  assert.equal(limited.saved.length, 0)
})

test('final check 8: a save checked as a draft is refused if the flow was activated meanwhile, whoever saves', async () => {
  for (const role of ['contractor_full', 'admin']) {
    const db = flowSetup(role, 'draft')
    db.functions.email_flow_replace_steps = (fake, args) => {
      db.saved.push(args)
      throw Object.assign(new Error('email flow welcome is active now, not draft'), { code: '55000' })
    }
    const response = await saveSteps([GOOD])
    assert.equal(response.status, 409, role)
    assert.match((await response.json()).error, /changed while/)
    assert.equal(db.saved[0].p_expected_status, 'draft', 'the database is told what the save was checked under')
  }
  const live = flowSetup('admin', 'active')
  assert.equal((await saveSteps([GOOD])).status, 200)
  assert.equal(live.saved[0].p_expected_status, 'active')
})

test('R12: activation is refused if the steps changed after they were checked', async () => {
  const db = flowSetup('admin', 'draft')
  db.tables.email_flows[0].updated_at = '2026-12-01T10:00:00.000000+00:00'
  db.tables.email_flow_steps[0] = { ...db.tables.email_flow_steps[0], ...GOOD, is_active: true }
  // A contractor's save lands after the activation read the steps, before it writes.
  db.hooks.before.push(({ table, op }) => {
    if (table === 'email_flows' && op === 'update') db.tables.email_flows[0].updated_at = '2026-12-01T10:00:05.000000+00:00'
  })
  const activate = () => flowRoute.PATCH(jsonRequest('https://site.test/api/admin/crm/email/flows/welcome', { method: 'PATCH', body: { status: 'active' } }), { params: Promise.resolve({ slug: 'welcome' }) })
  const response = await quiet(activate)
  assert.equal(response.status, 409)
  assert.equal(db.tables.email_flows[0].status, 'draft')

  db.hooks.before.length = 0
  assert.equal((await quiet(activate)).status, 200)
  assert.equal(db.tables.email_flows[0].status, 'active')
})

test('an admin editing a live flow must pass the same content checks as activation', async () => {
  let db = flowSetup('admin', 'active')
  const bad = await saveSteps([{ ...GOOD, subject: '' }])
  assert.equal(bad.status, 400)
  const body = await bad.json()
  assert.ok(Array.isArray(body.issues) && body.issues.length > 0)
  assert.match(body.issues[0], /^Step 1:/)
  assert.equal(db.saved.length, 0, 'nothing is saved to a live flow that fails the checks')

  db = flowSetup('admin', 'active')
  assert.equal((await saveSteps([{ ...GOOD, is_active: false }])).status, 400, 'a live flow keeps at least one active step')
  assert.equal(db.saved.length, 0)

  db = flowSetup('admin', 'active')
  assert.equal((await saveSteps([GOOD])).status, 200)
  assert.equal(db.saved.length, 1)

  db = flowSetup('admin', 'draft')
  assert.equal((await saveSteps([{ ...GOOD, subject: '' }])).status, 200, 'a draft can be saved unfinished')
})

test('a failed save changes nothing and says so; bad requests are refused before any write', async () => {
  let db = flowSetup('admin', 'draft')
  db.functions.email_flow_replace_steps = () => { throw Object.assign(new Error('check constraint'), { code: '23514' }) }
  const failed = await quiet(() => saveSteps([GOOD]))
  assert.equal(failed.status, 500)
  assert.match((await failed.json()).error, /Nothing was changed/)

  db = flowSetup('admin', 'draft')
  const id = '11111111-1111-4111-8111-111111111111'
  assert.equal((await saveSteps([{ ...GOOD, id }, { ...GOOD, id }])).status, 400, 'the same step twice')
  assert.equal((await saveSteps(Array.from({ length: 11 }, () => GOOD))).status, 400)
  assert.equal((await saveSteps('not a list')).status, 400)
  assert.equal((await saveSteps([GOOD], 'no_such_flow')).status, 404)
  assert.equal(db.saved.length, 0)
})

// ---------------------------------------------------------------------------
// SES feedback
// ---------------------------------------------------------------------------

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:untamed-ses'
const SES_ENV = { SES_SNS_TOPIC_ARNS: TOPIC }
let serial = 0
function envelope(notification, over = {}) {
  return { Type: 'Notification', MessageId: `sns-${++serial}`, TopicArn: TOPIC, Timestamp: '2026-12-01T00:00:00Z', SignatureVersion: '1', Signature: 'valid-signature', SigningCertURL: 'https://sns.us-east-1.amazonaws.com/cert.pem', Message: JSON.stringify(notification), ...over }
}
const deliver = (body) => ses.POST(new Request('https://site.test/api/webhooks/ses', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }))
const mail = { messageId: 'ses-1', destination: ['ann@example.com'] }
const bounce = (type = 'Permanent') => ({ eventType: 'Bounce', mail, bounce: { bounceType: type, bouncedRecipients: [{ emailAddress: 'Ann@Example.com', diagnosticCode: '550 no such user' }], timestamp: '2026-12-01T10:00:00Z' } })
const complaint = { eventType: 'Complaint', mail, complaint: { complainedRecipients: [{ emailAddress: 'ann@example.com' }], complaintFeedbackType: 'abuse', timestamp: '2026-12-01T11:00:00Z' } }
const delivery = { eventType: 'Delivery', mail, delivery: { recipients: ['ann@example.com'], timestamp: '2026-12-01T09:00:00Z' } }

function sesSetup() {
  const db = resetWorld({
    tables: { email_webhook_events: [], email_suppressions: [], email_messages: [] },
    unique: { email_webhook_events: [['sns_message_id']], email_suppressions: [['email']] },
  })
  db.events = []
  db.consent = []
  db.alerts = []
  db.functions.email_apply_delivery_event = (fake, args) => { db.events.push(args); return 1 }
  db.functions.email_apply_consent = (fake, args) => { db.consent.push(args); return { contact_id: 'c1' } }
  db.functions.ops_record_alert = (fake, args) => { db.alerts.push(args); return [{ alert_id: 'a', is_new: false }] }
  return db
}

test('a message from an unknown topic or with a bad signature changes nothing', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  assert.equal((await quiet(() => deliver(envelope(bounce(), { TopicArn: 'arn:aws:sns:us-east-1:999:someone-else' })))).status, 403)
  assert.equal((await quiet(() => deliver(envelope(bounce(), { Signature: 'forged' })))).status, 403)
  assert.equal((await deliver('not json')).status, 400)
  assert.equal((await deliver({ hello: 'world' })).status, 400)
  assert.equal(db.tables.email_suppressions.length, 0)
  assert.equal(db.tables.email_webhook_events.length, 0)
}))

test('a permanent bounce and a complaint suppress the address and record the event with its own time', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  assert.equal((await deliver(envelope(bounce()))).status, 200)
  assert.ok(db.tables.email_suppressions.some((s) => s.email === 'ann@example.com' && s.reason === 'hard_bounce'))
  assert.deepEqual(db.events[0], { p_ses_message_id: 'ses-1', p_recipient: 'Ann@Example.com', p_event: 'bounce_permanent', p_at: '2026-12-01T10:00:00.000Z', p_bounce_type: 'Permanent' })
  assert.deepEqual([db.consent[0].p_action, db.consent[0].p_source], ['hard_bounce', 'ses_feedback'])
  assert.deepEqual(db.tables.email_webhook_events.map((e) => [e.event_type, e.processed]), [['Bounce', true]])

  assert.equal((await deliver(envelope(complaint))).status, 200)
  assert.equal(db.events[1].p_event, 'complaint')
  assert.equal(db.consent[1].p_action, 'complaint')
}))

test('a soft bounce is recorded but does not suppress; delivery, opens and clicks are recorded', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  await deliver(envelope(bounce('Transient')))
  assert.equal(db.tables.email_suppressions.length, 0)
  assert.equal(db.events[0].p_event, 'bounce_transient')
  await deliver(envelope(delivery))
  await deliver(envelope({ eventType: 'Open', mail, open: { timestamp: '2026-12-01T12:00:00Z' } }))
  await deliver(envelope({ eventType: 'Click', mail, click: { timestamp: '2026-12-01T12:05:00Z', link: 'https://untamedbeverages.com/shop' } }))
  await deliver(envelope({ eventType: 'Reject', mail, reject: { reason: 'Bad content' } }))
  await deliver(envelope({ eventType: 'Send', mail }))
  assert.deepEqual(db.events.map((e) => e.p_event), ['bounce_transient', 'delivery', 'open', 'click', 'reject'], 'opens and clicks used to be dropped')
  assert.equal(db.tables.email_webhook_events.length, 6, 'every notification is kept for audit, including ones with nothing to apply')
  assert.ok(db.tables.email_webhook_events.every((e) => e.processed))
}))

test('R13: an event for an email not logged yet is left unapplied and SNS is asked to send it again', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  let logged = false
  db.functions.email_apply_delivery_event = (fake, args) => { db.events.push(args); return logged ? 1 : 0 }
  const fresh = { ...mail, timestamp: new Date(Date.now() - 5_000).toISOString() }
  const message = envelope({ eventType: 'Open', mail: fresh, open: { timestamp: new Date().toISOString() } })
  const early = await quiet(() => deliver(message))
  assert.equal(early.status, 500, 'the send was accepted, its log row is not written yet')
  assert.deepEqual(db.tables.email_webhook_events.map((e) => e.processed), [false])
  assert.equal(db.alerts.length, 0, 'an expected race, not an error for staff')

  logged = true
  assert.equal((await deliver(message)).status, 200)
  assert.deepEqual(db.tables.email_webhook_events.map((e) => e.processed), [true], 'the retry applied it')

  // One for an email this site never logged (long ago, or not ours) is kept and not retried forever.
  logged = false
  const stale = envelope({ eventType: 'Open', mail: { ...mail, timestamp: '2026-11-01T00:00:00Z' }, open: { timestamp: '2026-11-01T01:00:00Z' } })
  assert.equal((await deliver(stale)).status, 200)
  const kept = db.tables.email_webhook_events.at(-1)
  assert.equal(kept.processed, true)
  assert.match(kept.error, /no logged email/)
}))

test('the same notification delivered twice is applied once', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  const message = envelope({ eventType: 'Open', mail, open: { timestamp: '2026-12-01T12:00:00Z' } })
  assert.equal((await deliver(message)).status, 200)
  const repeat = await deliver(message)
  assert.equal(repeat.status, 200)
  assert.equal((await repeat.json()).duplicate, true)
  assert.equal(db.events.length, 1, 'one open counted, not two')
  assert.equal(db.tables.email_webhook_events.length, 1)
}))

test('if a complaint cannot be saved, SNS is told to send it again, and the retry applies it', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  let broken = true
  db.hooks.before.push((event) => {
    if (broken && event.table === 'email_suppressions') event.query.execute = () => ({ data: null, error: { code: '08006', message: 'connection lost' } })
  })
  const message = envelope(complaint)
  const first = await quiet(() => deliver(message))
  assert.equal(first.status, 500, 'it used to answer 200 and the complaint was lost')
  assert.equal(db.tables.email_suppressions.length, 0)
  assert.deepEqual(db.tables.email_webhook_events.map((e) => e.processed), [false])
  assert.match(db.tables.email_webhook_events[0].error, /suppression/i)
  assert.equal(db.alerts.length, 1, 'and a person is told')

  broken = false
  const retry = await deliver(message)
  assert.equal(retry.status, 200)
  assert.ok(db.tables.email_suppressions.some((s) => s.email === 'ann@example.com' && s.reason === 'complaint'))
  assert.deepEqual(db.tables.email_webhook_events.map((e) => [e.processed, e.error]), [[true, null]], 'one row, now applied')
}))

test('a failure to record the status is also retried, and the suppression is not lost meanwhile', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  db.functions.email_apply_delivery_event = () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }) }
  const response = await quiet(() => deliver(envelope(bounce())))
  assert.equal(response.status, 500)
  assert.ok(db.tables.email_suppressions.length > 0, 'the address is already suppressed')
}))

test('before migration 00050 the webhook still works, without duplicate detection', () => withEnv(SES_ENV, async () => {
  const db = sesSetup()
  db.hooks.before.push((event) => {
    if (event.table === 'email_webhook_events' && event.op === 'insert' && 'sns_message_id' in event.query.payload[0]) {
      event.query.execute = () => ({ data: null, error: { code: 'PGRST204', message: "Could not find the 'sns_message_id' column" } })
    }
  })
  assert.equal((await deliver(envelope(delivery))).status, 200)
  assert.equal(db.events.length, 1)
  assert.equal(db.tables.email_webhook_events.length, 1)
}))

test('the subscription handshake only fetches Amazon\'s own confirmation address', () => withEnv(SES_ENV, async () => {
  sesSetup()
  const real = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('ok') }
  try {
    await quiet(() => deliver(envelope(null, { Type: 'SubscriptionConfirmation', SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc', Message: undefined })))
    await quiet(() => deliver(envelope(null, { Type: 'SubscriptionConfirmation', SubscribeURL: 'https://internal.example/steal', Message: undefined })))
  } finally {
    globalThis.fetch = real
  }
  assert.deepEqual(fetched, ['https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc'])
  assert.equal(world.emails.length, 0)
}))
