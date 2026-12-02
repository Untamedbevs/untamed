// N2 / G9: receipt photos are private. The app only ever hands out its own address for a photo,
// and that address checks who is asking before answering with a five-minute storage link.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'

const memberList = await import('@/app/api/portal/receipts/route')
const memberOne = await import('@/app/api/portal/receipts/[id]/route')
const memberImage = await import('@/app/api/portal/receipts/[id]/image/route')
const staffList = await import('@/app/api/admin/loyalty/receipts/route')
const staffImage = await import('@/app/api/admin/loyalty/receipts/[id]/image/route')
const { isReceiptKey, receiptKeyFromUrl, withPrivateImages, memberReceiptImagePath } = await import('@/lib/receipts/images')
const { uploadCacheControl } = await import('@/lib/storage/upload-cache')

const ENV = { AWS_S3_BUCKET: 'untamed-test', MEDIA_CDN_URL: 'https://cdn.untamed.test' }
const KEY_1 = 'user-uploads/user-1/receipts/uploads/1-ab-front.jpg'
const KEY_2 = 'user-uploads/user-1/receipts/uploads/1-cd-back.jpg'
const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const A_OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}

function setup({ as = 'member', role = 'admin' } = {}) {
  return resetWorld({
    tables: {
      loyalty_members: [
        { id: 'member-1', auth_user_id: 'user-1', email: 'fan@example.com', first_name: 'Pat', points_balance: 0, created_at: '2026-01-01T00:00:00Z' },
        { id: 'member-2', auth_user_id: 'user-2', email: 'other@example.com', first_name: 'Lee', points_balance: 0, created_at: '2026-01-01T00:00:00Z' },
      ],
      distributor_leads: [], referral_participants: [],
      staff: as === 'staff' ? [{ id: 'staff-1', auth_user_id: 'user-9', email: 'staff@untamed.test', full_name: 'Staff', role, is_active: true }] : [],
      loyalty_receipts: [
        { id: 'receipt-1', member_id: 'member-1', status: 'pending', image_url: `https://cdn.untamed.test/${KEY_1}`, admin_notes: 'looks edited?', reviewed_by: null, created_at: '2026-11-01T00:00:00Z' },
        { id: 'receipt-2', member_id: 'member-2', status: 'pending', image_url: 'https://cdn.untamed.test/user-uploads/user-2/receipts/uploads/2-zz-theirs.jpg', created_at: '2026-11-02T00:00:00Z' },
      ],
      loyalty_receipt_assets: [
        { id: A1, receipt_id: 'receipt-1', s3_key: KEY_1, url: `https://cdn.untamed.test/${KEY_1}`, display_order: 0 },
        { id: A2, receipt_id: 'receipt-1', s3_key: KEY_2, url: `https://cdn.untamed.test/${KEY_2}`, display_order: 1 },
        { id: A_OTHER, receipt_id: 'receipt-2', s3_key: 'user-uploads/user-2/receipts/uploads/2-zz-theirs.jpg', url: 'https://cdn.untamed.test/x', display_order: 0 },
      ],
    },
    user: as === 'staff' ? { id: 'user-9', email: 'staff@untamed.test', user_metadata: {} } : as === 'member' ? { id: 'user-1', email: 'fan@example.com', user_metadata: {} } : null,
  })
}
const image = (route, id, asset) => {
  const url = `https://site.test/x/${id}/image${asset ? `?asset=${asset}` : ''}`
  return route.GET(Object.assign(new Request(url), { nextUrl: new URL(url) }), { params: Promise.resolve({ id }) })
}
const signed = () => world.s3.filter((c) => c.name === 'SignedGetUrl').map((c) => c.input.Key)

test('a member\'s receipts come back with the app\'s own photo addresses, never storage\'s', () => withEnv(ENV, async () => {
  setup()
  const list = await (await memberList.GET()).json()
  const one = await (await memberOne.GET(new Request('https://site.test/x'), { params: Promise.resolve({ id: 'receipt-1' }) })).json()
  for (const receipt of [list.receipts[0], one.receipt]) {
    assert.equal(receipt.image_url, '/api/portal/receipts/receipt-1/image')
    assert.deepEqual(receipt.assets.map((a) => a.url), [`/api/portal/receipts/receipt-1/image?asset=${A1}`, `/api/portal/receipts/receipt-1/image?asset=${A2}`])
  }
  const everything = JSON.stringify([list, one])
  assert.equal(everything.includes('cdn.untamed.test'), false, 'no permanent address')
  assert.equal(everything.includes('user-uploads/'), false, 'no storage key')
  assert.equal(everything.includes('looks edited'), false, 'and staff notes on a pending receipt stay out, as before')
  assert.equal(list.receipts.length, 1, 'only their own receipts')
}))

test('a member opens their own photo through a five-minute link, and nobody else\'s', () => withEnv(ENV, async () => {
  setup()
  const cover = await image(memberImage, 'receipt-1')
  assert.equal(cover.status, 302)
  assert.match(cover.headers.get('location'), new RegExp(`^https://signed\\.untamed\\.test/${KEY_1}\\?X-Amz-Expires=300`))
  assert.equal(cover.headers.get('cache-control'), 'private, no-store')
  const second = await image(memberImage, 'receipt-1', A2)
  assert.match(second.headers.get('location'), new RegExp(KEY_2))

  assert.equal((await image(memberImage, 'receipt-2')).status, 404, 'another member\'s receipt')
  assert.equal((await image(memberImage, 'receipt-1', A_OTHER)).status, 404, 'another receipt\'s photo named on their own receipt')
  assert.equal((await image(memberImage, 'receipt-1', 'not-an-id')).status, 404)
  assert.deepEqual(signed(), [KEY_1, KEY_2], 'nothing else was ever signed')

  setup({ as: 'nobody' })
  assert.equal((await image(memberImage, 'receipt-1')).status, 401)
  assert.deepEqual(signed(), [])
}))

test('only a real receipt file is ever signed, whatever a stored row says', () => withEnv(ENV, async () => {
  const db = setup()
  db.tables.loyalty_receipt_assets[0].s3_key = 'private/contracts/agreement.pdf'
  assert.equal((await image(memberImage, 'receipt-1', A1)).status, 404)
  db.tables.loyalty_receipt_assets.length = 0
  db.tables.loyalty_receipts[0].image_url = 'https://cdn.untamed.test/private/contracts/agreement.pdf'
  assert.equal((await image(memberImage, 'receipt-1')).status, 404, 'an old receipt whose saved address points somewhere else')
  db.tables.loyalty_receipts[0].image_url = `https://cdn.untamed.test/${KEY_1}`
  assert.equal((await image(memberImage, 'receipt-1')).status, 302, 'a receipt from before photos had their own rows still opens')
  assert.deepEqual(signed(), [KEY_1])

  for (const key of [KEY_1, 'user-uploads/abc/receipts/uploads/x.jpg']) assert.equal(isReceiptKey(key), true, key)
  for (const key of ['user-uploads/abc/ugc/uploads/x.jpg', 'private/x.pdf', 'user-uploads/abc/receipts/../../../private/x.pdf', '/user-uploads/abc/receipts/x.jpg', 'user-uploads//receipts/x.jpg', '', null]) {
    assert.equal(isReceiptKey(key), false, String(key))
  }
  assert.equal(receiptKeyFromUrl(`https://cdn.untamed.test/${KEY_1}?v=1`), KEY_1)
  assert.equal(receiptKeyFromUrl(`https://untamed-test.s3.us-east-1.amazonaws.com/${KEY_1}`), KEY_1)
  assert.equal(receiptKeyFromUrl(`https://evil.example/${KEY_1}`), null)
  assert.equal(receiptKeyFromUrl('not a url'), null)
}))

test('staff who review receipts see every photo, through the staff address; limited contractors and customers do not', () => withEnv(ENV, async () => {
  setup({ as: 'staff' })
  const list = await (await staffList.GET(new Request('https://site.test/api/admin/loyalty/receipts?status=pending'))).json()
  const first = list.receipts.find((r) => r.id === 'receipt-1')
  assert.equal(first.image_url, '/api/admin/loyalty/receipts/receipt-1/image')
  assert.deepEqual(first.assets.map((a) => a.url), [`/api/admin/loyalty/receipts/receipt-1/image?asset=${A1}`, `/api/admin/loyalty/receipts/receipt-1/image?asset=${A2}`], 'both photos, not just the first')
  assert.equal(JSON.stringify(list).includes('cdn.untamed.test'), false)
  assert.equal((await image(staffImage, 'receipt-1', A2)).status, 302)
  assert.equal((await image(staffImage, 'receipt-2')).status, 302, 'staff can open any member\'s receipt')
  assert.equal((await image(staffImage, 'no-such-receipt')).status, 404)

  setup({ as: 'staff', role: 'contractor_limited' })
  assert.equal((await image(staffImage, 'receipt-1')).status, 401)
  setup({ as: 'member' })
  assert.equal((await image(staffImage, 'receipt-1')).status, 401, 'a signed-in customer is not staff')
  assert.equal(signed().length, 0)
}))

test('a storage failure is reported, not a broken redirect', () => withEnv(ENV, async () => {
  setup()
  world.s3Failure = new Error('credentials expired')
  const response = await quiet(() => image(memberImage, 'receipt-1'))
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('location'), null)
}))

test('receipt uploads are stored as private and uncacheable; posts keep their public cache', () => {
  assert.equal(uploadCacheControl(KEY_1), 'private, no-store')
  assert.equal(uploadCacheControl('user-uploads/user-1/ugc/uploads/party.mp4'), 'public, max-age=31536000, immutable')
  const shaped = withPrivateImages({ id: 'r1', image_url: 'https://cdn/x' }, [{ id: 'a1', url: 'https://cdn/x', s3_key: KEY_1 }], memberReceiptImagePath)
  assert.deepEqual(shaped, { id: 'r1', image_url: '/api/portal/receipts/r1/image', assets: [{ id: 'a1', url: '/api/portal/receipts/r1/image?asset=a1' }] })
})

test('submitting a receipt answers with private photo addresses too', () => withEnv(ENV, async () => {
  const db = setup()
  db.functions.rate_limit_take = () => true
  const key = 'user-uploads/user-1/receipts/uploads/9-new-receipt.jpg'
  const response = await quiet(() => memberList.POST(jsonRequest('https://site.test/api/portal/receipts', { body: { assets: [{ s3Key: key, url: 'https://attacker.example/x.jpg', mimeType: 'image/jpeg' }], claimedItems: [{ drinkSlug: 'cheetah', quantity: 1 }] } })))
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.match(body.receipt.image_url, /^\/api\/portal\/receipts\/[^/]+\/image$/)
  assert.equal(JSON.stringify(body).includes('attacker.example'), false)
  assert.equal(JSON.stringify(body).includes('user-uploads/'), false)
}))
