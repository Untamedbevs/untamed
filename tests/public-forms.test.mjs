// The public forms (contact, retail lead, creator application, newsletter) and the store locator:
// what is saved, who is told, and what a visitor reads when something goes wrong.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, world, jsonRequest } from './world.mjs'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')

const { postForm, formErrorMessage } = await import('@/lib/forms/post-form')
const { resetLocalRateLimits } = await import('@/lib/security/rate-limit')
const locations = await import('@/app/api/locations/route')
const creators = await import('@/app/api/influencers/apply/route')
const contact = await import('@/app/api/contact/route')
const leads = await import('@/app/api/distributor/lead/route')

const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Run `fn` with the global fetch replaced; returns the calls made. */
async function withFetch(impl, fn) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push(String(url))
    return impl(String(url), init)
  }
  try { await fn(calls) } finally { globalThis.fetch = real }
  return calls
}

// ---------------------------------------------------------------------------
// What a visitor is told when a form can't be sent
// ---------------------------------------------------------------------------

// The words each form has always used. The helper adds none of its own.
const WORDS = { fallbackError: 'Failed to submit', offlineError: 'Something went wrong' }

test('a dropped connection shows the form\'s own message, never the browser\'s error text', async () => {
  const result = await postForm('/api/contact', {}, WORDS, async () => { throw new TypeError('Failed to fetch') })
  assert.deepEqual(result, { ok: false, status: 0, error: 'Something went wrong' })
  const single = await postForm('/api/email/subscribe', {}, { fallbackError: 'Something went wrong. Please try again.' }, async () => { throw new TypeError('Load failed') })
  assert.equal(single.error, 'Something went wrong. Please try again.')
})

test('an error page that is not JSON (a gateway timeout) shows the form\'s own message, not "Unexpected token <"', async () => {
  const html = new Response('<html>504</html>', { status: 504, headers: { 'content-type': 'text/html' } })
  const result = await postForm('/api/contact', {}, WORDS, async () => html)
  assert.deepEqual(result, { ok: false, status: 504, error: 'Failed to submit' })
})

test('the server\'s own message is shown when it sends one, and success carries the answer', async () => {
  const refused = await postForm('/x', {}, WORDS, async () => json({ error: 'Valid email is required' }, 400))
  assert.deepEqual(refused, { ok: false, status: 400, error: 'Valid email is required' })
  const sent = await postForm('/x', { a: 1 }, WORDS, async (url, init) => {
    assert.equal(init.method, 'POST')
    assert.equal(init.body, '{"a":1}')
    return json({ success: true })
  })
  assert.deepEqual(sent, { ok: true, status: 200, data: { success: true } })
  assert.equal(formErrorMessage({ error: '   ' }, 'Failed to submit'), 'Failed to submit')
  assert.equal(formErrorMessage(null, 'Custom'), 'Custom')
})

// ---------------------------------------------------------------------------
// Store locator
// ---------------------------------------------------------------------------

const STORES = [
  { id: 's1', name: 'Tampa Liquors', chain: null, location_type: 'liquor_store', address_line1: '1 Main St', address_line2: null, city: 'Tampa', state: 'FL', postal_code: '33602', latitude: 27.95, longitude: -82.46, phone: null, published: true, notes: 'staff only note', created_at: 'x', updated_at: 'x' },
  { id: 's2', name: 'Miami Bottle', chain: null, location_type: 'liquor_store', address_line1: '2 Ocean Dr', address_line2: null, city: 'Miami', state: 'FL', postal_code: '33139', latitude: 25.78, longitude: -80.13, phone: null, published: true, notes: null, created_at: 'x', updated_at: 'x' },
  { id: 's3', name: 'Not Yet Open', chain: null, location_type: 'liquor_store', address_line1: '3 Soon Ave', address_line2: null, city: 'Ocala', state: 'FL', postal_code: '34470', latitude: 29.18, longitude: -82.14, phone: null, published: false, notes: null, created_at: 'x', updated_at: 'x' },
]
const locate = (query = '', headers = { 'x-real-ip': '203.0.113.20' }) => {
  const url = `https://site.test/api/locations${query}`
  return locations.GET(Object.assign(new Request(url, { headers }), { nextUrl: new URL(url) }))
}
function locatorSetup() {
  const db = resetWorld({ tables: { retail_locations: structuredClone(STORES) } })
  db.functions.ops_record_alert = () => [{ alert_id: 'a', is_new: false }]
  resetLocalRateLimits()
  return db
}

test('the store list shows published stores only and never staff notes', async () => {
  locatorSetup()
  const body = await (await locate()).json()
  assert.equal(body.originStatus, 'none')
  assert.deepEqual(body.locations.map((l) => l.id).sort(), ['s1', 's2'])
  assert.equal(JSON.stringify(body).includes('staff only note'), false)
  assert.equal('published' in body.locations[0], false)
})

test('"near me" orders stores by distance without asking any outside service', async () => {
  locatorSetup()
  const calls = await withFetch(async () => { throw new Error('no outside call expected') }, async () => {
    const body = await (await locate('?lat=25.80&lng=-80.20')).json()
    assert.equal(body.originStatus, 'found')
    assert.deepEqual(body.locations.map((l) => l.id), ['s2', 's1'])
    assert.ok(body.locations[0].distanceMiles < 10)
  })
  assert.equal(calls.length, 0)
})

test('a place the lookup does not know still returns every store and says the place was not found', async () => {
  locatorSetup()
  await withFetch(async (url) => (url.includes('nominatim') ? json([]) : json({ result: { addressMatches: [] } })), async (calls) => {
    const response = await locate('?near=Fort%20Myres')
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.originStatus, 'not_found')
    assert.equal(body.origin, null)
    assert.equal(body.locations.length, 2)
    assert.equal(calls.length, 2, 'both lookup services were asked')
  })
})

test('when the lookup services are down the store list still loads (it used to fail outright)', async () => {
  locatorSetup()
  await quiet(() => withFetch(async () => { throw new TypeError('fetch failed') }, async () => {
    const response = await locate('?near=Tampa')
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.originStatus, 'unavailable')
    assert.equal(body.locations.length, 2)
  }))
})

test('one lookup service failing falls through to the other', async () => {
  locatorSetup()
  await withFetch(async (url) => {
    if (url.includes('nominatim')) throw new TypeError('blocked')
    return json({ result: { addressMatches: [{ matchedAddress: 'TAMPA, FL', coordinates: { x: -82.46, y: 27.95 }, addressComponents: { city: 'TAMPA', state: 'FL' } }] } })
  }, async () => {
    const body = await (await locate('?near=Tampa%2C%20FL')).json()
    assert.equal(body.originStatus, 'found')
    assert.equal(body.locations[0].id, 's1')
  })
})

test('too many place searches from one visitor skip the lookup but still list the stores', async () => {
  const db = locatorSetup()
  db.functions.rate_limit_take = (fake, args) => args.p_bucket !== 'locator-search:ip'
  const calls = await withFetch(async () => json([]), async () => {
    const body = await (await locate('?near=Tampa')).json()
    assert.equal(body.originStatus, 'limited')
    assert.equal(body.locations.length, 2)
  })
  assert.equal(calls.length, 0, 'no outside lookup once the limit is used up')
})

// ---------------------------------------------------------------------------
// Public forms
// ---------------------------------------------------------------------------

const APPLICATION = {
  name: 'Riley Creator', email: 'riley@example.com', location: 'Tampa, FL', primaryPlatform: 'instagram', handle: '@rileymakes',
  profileUrl: 'instagram.com/rileymakes', followerTier: 'micro', contentFocus: 'hosting', compensation: 'open', is21: true, audienceIs21: true,
}
const apply = (body) => creators.POST(jsonRequest('https://site.test/api/influencers/apply', { body, headers: { 'x-real-ip': '203.0.113.30' } }))

test('a creator can correct mistakes as often as needed: only a valid application counts against the limit', async () => {
  const db = resetWorld({ tables: { influencer_leads: [], email_messages: [], email_contacts: [], tracking_visitors: [], tracking_sessions: [] } })
  db.functions.ops_record_alert = () => [{ alert_id: 'a', is_new: false }]
  const taken = []
  db.functions.rate_limit_take = (fake, args) => { taken.push(args.p_bucket); return true }

  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await apply({ ...APPLICATION, profileUrl: 'not a link' })
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'Profile URL must be a valid link' })
  }
  assert.equal(taken.filter((b) => b.startsWith('influencer')).length, 0, 'validation mistakes are not counted')

  const response = await quiet(() => apply(APPLICATION))
  assert.equal(response.status, 200)
  assert.equal(db.tables.influencer_leads.length, 1)
  assert.equal(db.tables.influencer_leads[0].profile_url, 'https://instagram.com/rileymakes')
  assert.equal(db.tables.influencer_leads[0].handle, 'rileymakes')
  assert.deepEqual(taken.filter((b) => b.startsWith('influencer')), ['influencer:ip', 'influencer:email'])
  assert.equal(world.emails.length, 1)
  assert.match(world.emails[0].subject, /New Creator Application: Riley Creator \(@rileymakes\)/)
  assert.equal(world.emails[0].replyTo, 'riley@example.com')
})

test('a creator must attest 21+ for themselves and their audience', async () => {
  resetWorld({ tables: { influencer_leads: [] } })
  assert.equal((await apply({ ...APPLICATION, is21: false })).status, 400)
  assert.equal((await apply({ ...APPLICATION, audienceIs21: false })).status, 400)
})

test('R9: a request body that is not JSON gets the form\'s own message from main, and is not reported as a crash', async () => {
  const db = resetWorld({ tables: { contact_submissions: [], distributor_leads: [], influencer_leads: [] } })
  const alerts = []
  db.functions.ops_record_alert = (fake, args) => { alerts.push(args); return [{ alert_id: 'a', is_new: true }] }
  const raw = (url) => new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' })
  for (const [route, url, message] of [
    [contact, 'https://site.test/api/contact', 'Failed to submit message'],
    [leads, 'https://site.test/api/distributor/lead', 'Failed to submit inquiry'],
    [creators, 'https://site.test/api/influencers/apply', 'Failed to submit application'],
  ]) {
    const response = await route.POST(raw(url))
    assert.equal(response.status, 400, url)
    assert.deepEqual(await response.json(), { error: message }, url)
  }
  assert.deepEqual(alerts, [])
})

test('R9: the store locator adds no notice of its own above the list', () => {
  const source = readFileSync(path.join(root, 'src/components/locations/StoreLocator.tsx'), 'utf8')
  assert.doesNotMatch(source, /originNotice|setNotice|role="status"/)
})

test('R15: a lookup service that answers with an error is a failure, not "no such place"', async () => {
  locatorSetup()
  await quiet(() => withFetch(async (url) => (url.includes('nominatim') ? json({ error: 'rate limited' }, 429) : json({ error: 'down' }, 503)), async (calls) => {
    const body = await (await locate('?near=Tampa')).json()
    assert.equal(body.originStatus, 'unavailable', 'the customer is not told to try a different place')
    assert.equal(body.locations.length, 2)
    assert.equal(calls.length, 2)
  }))
})
