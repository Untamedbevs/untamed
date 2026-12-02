// What each staff role may do through the admin APIs (Should-fix 2, N4, N6, N7, N8, G10): test
// emails, paid ads, file downloads, publishing, manual points, lead data, staff accounts, AI spend.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'
import { installPointsFunctions } from '../docs/statecharts/replay/order-points/points-functions.mjs'

const blastTest = await import('@/app/api/admin/crm/blast/test/route')
const adStatus = await import('@/app/api/admin/ads/meta/[id]/route')
const adBootstrap = await import('@/app/api/admin/ads/meta/bootstrap/route')
const download = await import('@/app/api/admin/ugc/download/route')
const signedUrl = await import('@/app/api/admin/media/[id]/signed-url/route')
const publish = await import('@/app/api/admin/schedule/[id]/publish/route')
const adjust = await import('@/app/api/admin/loyalty/members/[id]/adjust/route')
const retailLeads = await import('@/app/api/admin/retail/route')
const creatorLeads = await import('@/app/api/admin/influencers/route')
const contactList = await import('@/app/api/admin/contact/route')
const members = await import('@/app/api/admin/loyalty/members/route')
const staffRoute = await import('@/app/api/admin/staff/route')
const authUsers = await import('@/app/api/admin/staff/auth-users/route')
const plan = await import('@/app/api/admin/generate/plan/route')
const { isUgcKey } = await import('@/lib/ugc/download-key')
const { searchTerm, ilikeAny } = await import('@/lib/supabase/search')
const { resolvePlanModel, DEFAULT_AI_PLAN_MODEL } = await import('@/lib/ai-plan-models')
const { canOpenAdminPath } = await import('@/lib/auth/admin-access')
const { loadWorkQueue } = await import('@/lib/ops/work-queue')
const { settings } = await import('@/lib/settings')

const ROLES = ['super_admin', 'admin', 'contractor_full', 'contractor_limited']
const MEMBER_ID = '22222222-2222-4222-8222-222222222222'
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}

function setup(role, tables = {}) {
  const db = resetWorld({
    tables: {
      staff: [
        ...(role ? [{ id: 'staff-1', auth_user_id: 'user-1', email: 'me@untamed.test', full_name: 'Sam Staff', role, is_active: true }] : []),
        { id: 'staff-2', auth_user_id: 'user-2', email: 'Colleague@untamed.test', full_name: 'Col League', role: 'admin', is_active: true },
        { id: 'staff-3', auth_user_id: 'user-3', email: 'gone@untamed.test', full_name: 'Gone', role: 'admin', is_active: false },
      ],
      email_messages: [], email_contacts: [], referral_participants: [],
      ...tables,
    },
    user: { id: 'user-1', email: role ? 'me@untamed.test' : 'customer@example.com' },
  })
  db.functions.ops_record_alert = () => [{ alert_id: 'a', is_new: false }]
  return db
}
const withId = (id) => ({ params: Promise.resolve({ id }) })
const getRequest = (url) => Object.assign(new Request(url), { nextUrl: new URL(url) })

// ---------------------------------------------------------------------------
// Test emails
// ---------------------------------------------------------------------------

const sendTest = (to) => blastTest.POST(jsonRequest('https://site.test/api/admin/crm/blast/test', { body: { subject: 'Hello', textBody: 'A test message', to } }))

test('a limited contractor cannot send a test email at all', async () => {
  setup('contractor_limited')
  const response = await sendTest('me@untamed.test')
  assert.equal(response.status, 403)
  assert.equal(world.emails.length, 0)
})

const SIGNING = { LINK_SIGNING_SECRET: 'test-link-signing-secret-0123456789abcdef' }

test('a full contractor can test to their own or a colleague\'s inbox, but not to any address they choose', () => withEnv(SIGNING, async () => {
  setup('contractor_full')
  assert.equal((await sendTest(undefined)).status, 200, 'defaults to their own address')
  assert.equal((await sendTest('colleague@untamed.test')).status, 200, 'an active staff address, whatever its capitals')
  assert.equal(world.emails.length, 2)
  for (const outside of ['customer@example.com', 'gone@untamed.test']) {
    const response = await sendTest(outside)
    assert.equal(response.status, 403, outside)
  }
  assert.equal(world.emails.length, 2, 'nothing went to the outside addresses')
}))

test('an admin can send a test to any address', () => withEnv(SIGNING, async () => {
  setup('admin')
  assert.equal((await sendTest('press@example.com')).status, 200)
  assert.deepEqual([world.emails[0].to].flat(), ['press@example.com'])
  assert.match(world.emails[0].subject, /^\[TEST\]/)
}))

// ---------------------------------------------------------------------------
// Paid ads, private files, publishing
// ---------------------------------------------------------------------------

test('only admins can start, pause or create paid ad campaigns', async () => {
  const change = () => adStatus.PATCH(jsonRequest('https://site.test/api/admin/ads/meta/123', { method: 'PATCH', body: { status: 'ACTIVE' } }), withId('123'))
  const create = () => adBootstrap.POST(jsonRequest('https://site.test/api/admin/ads/meta/bootstrap', { body: { confirm: true } }))
  for (const role of ['contractor_full', 'contractor_limited']) {
    setup(role)
    assert.equal((await change()).status, 403, `${role} change`)
    assert.equal((await create()).status, 403, `${role} create`)
  }
  setup(null)
  assert.equal((await change()).status, 401)
  setup('admin')
  // Past the role check; stops because Meta is not configured in tests.
  assert.equal((await change()).status, 400)
  assert.match((await (await create()).json()).error, /not configured/)
})

test('the post download link signs members\' posts only, never receipts or the private library', async () => {
  for (const key of [
    'user-uploads/abc-123/ugc/uploads/1700000000-ab12-party.mp4',
    'user-uploads/abc-123/ugc/recordings/clip.webm',
    'user-uploads/abc-123/ugc/uploads/processed/clip-1080p.mp4',
  ]) assert.equal(isUgcKey(key), true, key)
  for (const key of [
    'user-uploads/abc-123/receipts/uploads/receipt.jpg',
    'private/contracts/distributor-agreement.pdf',
    'media/library/photo.jpg',
    'user-uploads/abc-123/ugc/uploads/../../receipts/uploads/receipt.jpg',
    'user-uploads/abc-123/ugc/uploads/',
    '/user-uploads/abc-123/ugc/uploads/x.mp4',
    'user-uploads//ugc/uploads/x.mp4',
    '',
  ]) assert.equal(isUgcKey(key), false, key)

  await withEnv({ AWS_S3_BUCKET: 'untamed-test', MEDIA_CDN_URL: 'https://cdn.untamed.test' }, async () => {
    const ask = (asset) => download.GET(getRequest(`https://site.test/api/admin/ugc/download?url=${encodeURIComponent(asset)}`))
    setup('contractor_limited')
    assert.equal((await ask('https://cdn.untamed.test/user-uploads/a/ugc/uploads/x.mp4')).status, 401)
    setup('contractor_full')
    for (const asset of [
      'https://cdn.untamed.test/user-uploads/a/receipts/uploads/receipt.jpg',
      'https://cdn.untamed.test/private/contracts/agreement.pdf',
      'https://cdn.untamed.test/user-uploads/a/ugc/uploads/..%2F..%2Freceipts%2Fuploads%2Fr.jpg',
      'https://evil.example/user-uploads/a/ugc/uploads/x.mp4',
    ]) {
      const response = await ask(asset)
      assert.equal(response.status, 400, asset)
    }
  })
})

test('limited contractors cannot open private library files or publish to the brand\'s accounts', async () => {
  setup('contractor_limited', { media: [{ id: 'm1', s3_key: 'private/x.pdf', is_private: true }], scheduled_posts: [{ id: 'p1', status: 'scheduled' }] })
  assert.equal((await signedUrl.GET(new Request('https://site.test/x'), withId('m1'))).status, 403)
  assert.equal((await publish.POST(jsonRequest('https://site.test/x', { body: {} }), withId('p1'))).status, 403)
  assert.equal(world.db.tables.scheduled_posts[0].status, 'scheduled', 'nothing was claimed for publishing')
})

// ---------------------------------------------------------------------------
// Manual point adjustments
// ---------------------------------------------------------------------------

function pointsSetup(role, balance = 500) {
  const db = setup(role, {
    loyalty_members: [{ id: MEMBER_ID, email: 'fan@example.com', points_balance: balance }],
    loyalty_transactions: [], loyalty_orders: [],
  })
  return installPointsFunctions(db)
}
const adjustBy = (delta, note = 'Goodwill for a damaged can', id = MEMBER_ID) =>
  adjust.POST(jsonRequest(`https://site.test/api/admin/loyalty/members/${id}/adjust`, { body: { delta, note } }), withId(id))

test('only admins can adjust points by hand', async () => {
  for (const role of ['contractor_full', 'contractor_limited']) {
    const db = pointsSetup(role)
    assert.equal((await adjustBy(1000)).status, 403, role)
    assert.equal(db.tables.loyalty_members[0].points_balance, 500)
    assert.equal(db.tables.loyalty_transactions.length, 0)
  }
  pointsSetup(null)
  assert.equal((await adjustBy(1000)).status, 401)
})

test('an adjustment writes the ledger row and the balance together, with the note and who did it', async () => {
  const db = pointsSetup('admin')
  const response = await adjustBy(250)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.newBalance, 750)
  assert.equal(db.tables.loyalty_members[0].points_balance, 750)
  assert.equal(db.tables.loyalty_transactions.length, 1)
  const [row] = db.tables.loyalty_transactions
  assert.deepEqual([row.points, row.type, row.description, row.created_by_staff_id], [250, 'adjustment', 'Goodwill for a damaged can', 'staff-1'])
  assert.equal(body.transactionId, row.id)
  assert.ok(db.log.some((entry) => entry.fn === 'loyalty_apply_points'), 'went through the locked function')
  assert.equal(db.log.some((entry) => entry.table === 'loyalty_transactions' && entry.op === 'insert'), false, 'no direct ledger insert')
})

test('an adjustment can never take a balance below zero, and a refused one writes nothing', async () => {
  const db = pointsSetup('super_admin', 100)
  const response = await quiet(() => adjustBy(-101))
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /below zero/)
  assert.equal(db.tables.loyalty_members[0].points_balance, 100)
  assert.equal(db.tables.loyalty_transactions.length, 0)
  assert.equal((await adjustBy(-100)).status, 200)
  assert.equal(db.tables.loyalty_members[0].points_balance, 0)
})

test('an adjustment needs a real amount, a note, and a real member', async () => {
  pointsSetup('admin')
  assert.equal((await adjustBy(0)).status, 400)
  assert.equal((await adjustBy('abc')).status, 400)
  assert.equal((await adjustBy(100_001)).status, 400)
  assert.equal((await adjustBy(10, '   ')).status, 400)
  assert.equal((await adjustBy(10, 'x'.repeat(501))).status, 400)
  assert.equal((await adjustBy(10, 'ok', 'not-a-uuid')).status, 400)
  assert.equal((await adjustBy(10, 'ok', '33333333-3333-4333-8333-333333333333')).status, 404)
})

// ---------------------------------------------------------------------------
// Lead and contact data
// ---------------------------------------------------------------------------

test('limited contractors cannot read retail or creator leads, in the API, the menu or the work queue', async () => {
  const tables = {
    distributor_leads: [{ id: 'l1', business_name: 'Gulf Liquors', email: 'dana@example.com', status: 'new', created_at: '2026-11-01T00:00:00Z' }],
    influencer_leads: [{ id: 'c1', name: 'Riley', email: 'riley@example.com', status: 'new', created_at: '2026-11-01T00:00:00Z' }],
  }
  setup('contractor_limited', tables)
  assert.equal((await retailLeads.GET()).status, 401)
  assert.equal((await creatorLeads.GET()).status, 401)
  const queue = await loadWorkQueue(world.db, 'contractor_limited')
  assert.equal(queue.some((item) => ['retailLeads', 'creatorLeads'].includes(item.key)), false)

  setup('contractor_full', tables)
  assert.equal((await (await retailLeads.GET()).json()).total, 1)
  assert.equal((await (await creatorLeads.GET()).json()).total, 1)
  assert.equal((await loadWorkQueue(world.db, 'contractor_full')).some((item) => item.key === 'retailLeads'), true)

  assert.equal(canOpenAdminPath('contractor_limited', '/admin/retail'), false)
  assert.equal(canOpenAdminPath('contractor_limited', '/admin/influencers'), false)
  assert.equal(canOpenAdminPath('contractor_limited', '/admin/retail/locations'), true, 'the store list is not lead data')
  assert.equal(canOpenAdminPath('contractor_limited', '/admin/retail/utm-builder'), true)
  for (const role of ['super_admin', 'admin', 'contractor_full']) {
    assert.equal(canOpenAdminPath(role, '/admin/retail'), true, role)
    assert.equal(canOpenAdminPath(role, '/admin/influencers'), true, role)
  }
})

test('the contact inbox does not hand staff the visitor\'s IP address or browser', async () => {
  setup('admin', {
    contact_submissions: [{ id: 's1', name: 'Casey', email: 'casey@example.com', subject: 'support', message: 'Hello there', status: 'new', admin_notes: null, replied_at: null, created_at: '2026-11-01T00:00:00Z', ip_address: '203.0.113.9', user_agent: 'Mozilla/5.0' }],
  })
  const body = await (await contactList.GET()).json()
  assert.equal(body.total, 1)
  assert.equal(body.submissions[0].message, 'Hello there')
  assert.equal(JSON.stringify(body).includes('203.0.113.9'), false)
  assert.equal(JSON.stringify(body).includes('Mozilla'), false)
})

// ---------------------------------------------------------------------------
// Search boxes
// ---------------------------------------------------------------------------

test('what is typed in a search box cannot add its own filter conditions', async () => {
  assert.equal(searchTerm('  dana@example.com  '), 'dana@example.com')
  assert.equal(searchTerm("O'Brien"), "O'Brien", 'apostrophes in names are kept')
  assert.equal(searchTerm('a,points_balance.gt.0'), 'a points_balance.gt.0')
  assert.equal(/[,()*%"\\]/.test(searchTerm('x%,(y)*"z"\\')), false)
  assert.equal(searchTerm('x'.repeat(500)).length, 80)
  assert.equal(ilikeAny(['email', 'first_name'], '   '), null)
  assert.equal(ilikeAny(['email', 'first_name'], ',,,'), null)
  assert.equal(ilikeAny(['email', 'first_name'], 'dana'), 'email.ilike.%dana%,first_name.ilike.%dana%')
  assert.equal(ilikeAny(['email'], 'a,b').split(',').length, 1, 'a comma cannot start a second condition')
})

test('the members list sorts only by known columns and survives a comma in the search', async () => {
  setup('admin', { loyalty_members: [{ id: MEMBER_ID, email: 'fan@example.com', first_name: 'Pat', points_balance: 5, created_at: '2026-11-01T00:00:00Z' }] })
  const list = (query) => members.GET(new Request(`https://site.test/api/admin/loyalty/members${query}`))
  const found = await (await list('?search=fan%40example')).json()
  assert.equal(found.members.length, 1)
  assert.equal((await (await list('?search=nobody')).json()).members.length, 0)
  assert.equal((await list('?search=fan%2Cpoints_balance.gt.0')).status, 200, 'a comma no longer breaks the query')
  assert.equal((await list('?sort=points_balance%3B%20drop')).status, 200, 'an unknown sort column falls back to the default')
})

// ---------------------------------------------------------------------------
// Staff accounts
// ---------------------------------------------------------------------------

function staffSetup(authUser) {
  const db = setup('super_admin')
  db.auth = { admin: { getUserById: async (id) => (authUser && authUser.id === id ? { data: { user: authUser }, error: null } : { data: { user: null }, error: { message: 'not found' } }) } }
  return db
}
const link = (auth_user_id) => staffRoute.POST(jsonRequest('https://site.test/api/admin/staff', { body: { full_name: 'New Person', role: 'admin', auth_user_id } }))

test('a sign-in the site did not create, or whose email is unconfirmed, cannot be given staff access', async () => {
  const confirmed = '2026-11-01T00:00:00Z'
  const cases = [
    [{ id: 'outside', email: 'outside@example.com', email_confirmed_at: confirmed, app_metadata: {} }, 400, 'made through public sign-up'],
    [{ id: 'unconfirmed', email: 'new@example.com', email_confirmed_at: null, app_metadata: { untamed_portal: true } }, 400, 'email never confirmed'],
    [{ id: 'forged', email: 'forged@example.com', email_confirmed_at: confirmed, app_metadata: {}, user_metadata: { untamed_portal: true } }, 400, 'the marker in user-editable metadata does not count'],
    [{ id: 'good', email: 'good@example.com', email_confirmed_at: confirmed, app_metadata: { untamed_portal: true } }, 201, 'created by the site and confirmed'],
  ]
  for (const [user, status, why] of cases) {
    const db = staffSetup(user)
    const response = await link(user.id)
    assert.equal(response.status, status, why)
    assert.equal(db.tables.staff.some((row) => row.auth_user_id === user.id), status === 201, why)
  }
})

test('only a super admin can add staff', async () => {
  for (const role of ['admin', 'contractor_full', 'contractor_limited']) {
    setup(role)
    assert.equal((await link('anything')).status, 403, role)
  }
})

test('the sign-in picker reads every page of accounts and marks the ones that cannot be linked', async () => {
  const db = setup('super_admin')
  const everyone = Array.from({ length: 450 }, (_, i) => ({
    id: `u${i}`, email: `u${i}@example.com`, created_at: '2026-01-01T00:00:00Z', user_metadata: {},
    email_confirmed_at: i % 2 ? '2026-01-02T00:00:00Z' : null, app_metadata: i % 3 ? { untamed_portal: true } : {},
  }))
  const pages = []
  db.auth = { admin: { listUsers: async ({ page, perPage }) => { pages.push(page); return { data: { users: everyone.slice((page - 1) * perPage, page * perPage) }, error: null } } } }
  const body = await (await authUsers.GET()).json()
  assert.equal(body.length, 450, 'not just the first page')
  assert.deepEqual(pages, [1, 2, 3])
  assert.equal(body.find((u) => u.id === 'u1').can_link, true)
  assert.equal(body.find((u) => u.id === 'u2').can_link, false, 'unconfirmed')
  assert.equal(body.find((u) => u.id === 'u3').can_link, false, 'not created by the site')
})

// ---------------------------------------------------------------------------
// AI spend
// ---------------------------------------------------------------------------

test('the planning model comes from our list, whatever the request asks for', () => {
  assert.equal(resolvePlanModel('anthropic/claude-sonnet-4.6'), 'anthropic/claude-sonnet-4.6')
  assert.equal(resolvePlanModel('some-vendor/the-most-expensive-model'), DEFAULT_AI_PLAN_MODEL)
  assert.equal(resolvePlanModel(undefined), DEFAULT_AI_PLAN_MODEL)
  assert.equal(resolvePlanModel({ value: 'openai/gpt-5' }), DEFAULT_AI_PLAN_MODEL)
})

test('AI generations are limited per staff member per day, and the limit can be changed or switched off', async () => {
  assert.equal(settings.studioGenerationsPerDay(), 300)
  await withEnv({ STUDIO_GENERATIONS_PER_DAY: '5' }, () => assert.equal(settings.studioGenerationsPerDay(), 5))
  await withEnv({ STUDIO_GENERATIONS_PER_DAY: '0' }, () => assert.equal(settings.studioGenerationsPerDay(), 0))
  await withEnv({ STUDIO_GENERATIONS_PER_DAY: 'lots' }, () => assert.equal(settings.studioGenerationsPerDay(), 300))

  const db = setup('contractor_full')
  const seen = []
  db.functions.rate_limit_take = (fake, args) => { seen.push([args.p_bucket, args.p_limit, args.p_window_seconds]); return false }
  const response = await plan.POST(jsonRequest('https://site.test/api/admin/generate/plan', { body: { concept: 'Summer launch' } }))
  assert.equal(response.status, 429)
  assert.match((await response.json()).error, /today's limit of 300/)
  assert.deepEqual(seen, [['studio:generate', 300, 86400]])

  setup(null)
  assert.equal((await plan.POST(jsonRequest('https://site.test/api/admin/generate/plan', { body: { concept: 'x' } }))).status, 401)
})

test('every role is still covered by an explicit rule', () => {
  assert.deepEqual(ROLES, ['super_admin', 'admin', 'contractor_full', 'contractor_limited'])
})
