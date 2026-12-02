// The harness itself: every route test relies on these fakes standing between the code and real services.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, world } from './world.mjs'

test('the service-role client is the in-memory database', async () => {
  resetWorld({ tables: { staff: [{ id: 's1', email: 'a@example.com' }] } })
  const { createAdminClient } = await import('@/lib/supabase/admin')
  const { data } = await createAdminClient().from('staff').select('id').eq('email', 'a@example.com').maybeSingle()
  assert.equal(data.id, 's1')
})

test('email is recorded, never sent', async () => {
  resetWorld()
  const { sendEmail } = await import('@/lib/email/transport')
  await sendEmail({ to: 'someone@example.com', subject: 'Hi', html: '<p>Hi</p>' })
  assert.equal(world.emails.length, 1)
  assert.equal(world.emails[0].to, 'someone@example.com')
})

test('Meta events are recorded, never sent', async () => {
  resetWorld()
  const { sendMetaCapiEvent } = await import('@/lib/tracking/meta-capi')
  await sendMetaCapiEvent({ eventName: 'Contact', eventId: 'x' })
  assert.deepEqual(world.metaEvents.map((e) => e.eventName), ['Contact'])
})

test('no real credentials are visible to tests', () => {
  assert.equal(process.env.NEXT_PUBLIC_SUPABASE_URL, 'http://supabase.invalid')
  for (const name of ['CRON_SECRET', 'ACCELPAY_WEBHOOK_SECRET', 'GOOGLE_SMTP_APP_PASSWORD', 'META_CAPI_ACCESS_TOKEN', 'AWS_SECRET_ACCESS_KEY']) {
    assert.equal(process.env[name], undefined, name)
  }
})
