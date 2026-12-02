// G16: what a member may submit as a receipt and what staff may approve it for, against the
// published Program Rules (2,400 points per 4-pack, up to 4 receipts a day).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'

const memberRoute = await import('@/app/api/portal/receipts/route')
const staffRoute = await import('@/app/api/admin/loyalty/receipts/route')
const limits = await import('@/lib/receipts/limits')
const { POINTS } = await import('@/lib/loyalty/constants')
const { CAPS } = await import('@/lib/rewards/program')

const ENV = { AWS_S3_BUCKET: 'untamed-test', MEDIA_CDN_URL: 'https://cdn.untamed.test' }
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const key = (name = 'receipt.jpg') => `user-uploads/user-1/receipts/uploads/1700000000-ab12-${name}`

function memberSetup() {
  const db = resetWorld({
    tables: {
      loyalty_members: [{ id: 'member-1', auth_user_id: 'user-1', email: 'fan@example.com', first_name: 'Pat', points_balance: 0, created_at: '2026-01-01T00:00:00Z' }],
      distributor_leads: [], referral_participants: [], staff: [], loyalty_receipts: [], loyalty_receipt_assets: [],
    },
    user: { id: 'user-1', email: 'fan@example.com', user_metadata: {} },
  })
  db.taken = []
  db.functions.rate_limit_take = (fake, args) => { db.taken.push(args); return true }
  return db
}
const submit = (body) => memberRoute.POST(jsonRequest('https://site.test/api/portal/receipts', { body: { assets: [{ s3Key: key() }], items: [{ drinkSlug: 'cheetah', quantity: 2 }], ...body } }))

test('a normal receipt is accepted and counted against the day\'s uploads', () => withEnv(ENV, async () => {
  const db = memberSetup()
  const response = await submit({})
  assert.equal(response.status, 200)
  assert.deepEqual(db.tables.loyalty_receipts[0].claimed_items, [{ drinkSlug: 'cheetah', quantity: 2 }])
  assert.deepEqual(db.taken.map((t) => [t.p_bucket, t.p_limit, t.p_window_seconds]), [['receipts:member', CAPS.RECEIPTS_PER_DAY, 86400]])
  assert.deepEqual(world.s3.map((c) => [c.name, c.input.Key]), [['HeadObjectCommand', key()]], 'the photo was checked to exist')
}))

test('repeating a line cannot multiply the claim past the bounds', () => withEnv(ENV, async () => {
  const db = memberSetup()
  const repeated = Array.from({ length: 5 }, () => ({ drinkSlug: 'cheetah', quantity: 30 }))
  const one = await submit({ items: repeated })
  assert.equal(one.status, 400, '150 packs of one drink, sent as five lines of 30')
  // R9: main's own message for this.
  assert.equal((await one.json()).error, 'Quantity for cheetah exceeds max (100).')
  assert.equal(db.tables.loyalty_receipts.length, 0)
  assert.equal(db.taken.length, 0, 'a refused form does not use up one of the day\'s uploads')

  assert.equal((await submit({ items: [{ drinkSlug: 'cheetah', quantity: 50 }, { drinkSlug: 'cheetah', quantity: 50 }] })).status, 200, 'exactly at the bound is fine')
  assert.deepEqual(db.tables.loyalty_receipts[0].claimed_items, [{ drinkSlug: 'cheetah', quantity: 100 }])
}))

test('the fifth receipt in a day is refused with a clear message', () => withEnv(ENV, async () => {
  const db = memberSetup()
  let used = 0
  db.functions.rate_limit_take = (fake, args) => ++used <= args.p_limit
  for (let i = 0; i < CAPS.RECEIPTS_PER_DAY; i++) assert.equal((await submit({ assets: [{ s3Key: key(`r${i}.jpg`) }] })).status, 200, `receipt ${i + 1}`)
  const fifth = await submit({ assets: [{ s3Key: key('r5.jpg') }] })
  assert.equal(fifth.status, 429)
  // R9: an existing message of the site's (the contact form's); new wording is the client's call.
  assert.equal((await fifth.json()).error, 'Too many submissions. Please try again later.')
  assert.equal(db.tables.loyalty_receipts.length, CAPS.RECEIPTS_PER_DAY)
}))

test('photos must be the member\'s own receipt uploads, each named once', () => withEnv(ENV, async () => {
  const db = memberSetup()
  assert.equal((await submit({ assets: [{ s3Key: 'user-uploads/user-2/receipts/uploads/theirs.jpg' }] })).status, 403, 'someone else\'s file')
  const elsewhere = await submit({ assets: [{ s3Key: 'user-uploads/user-1/ugc/uploads/party.jpg' }] })
  assert.equal(elsewhere.status, 403, 'not a receipt upload')
  assert.equal((await elsewhere.json()).error, 'One or more files do not belong to your account.', 'R9: main\'s message')
  assert.equal((await submit({ assets: [] })).status, 400)
  assert.equal((await submit({ assets: Array.from({ length: 11 }, (_, i) => ({ s3Key: key(`p${i}.jpg`) })) })).status, 400)
  assert.equal(db.tables.loyalty_receipts.length, 0)
  assert.equal(db.taken.length, 0)
  // The same photo named twice is kept once.
  assert.equal((await submit({ assets: [{ s3Key: key() }, { s3Key: key() }] })).status, 200)
  assert.deepEqual(db.tables.loyalty_receipt_assets.map((a) => a.s3_key), [key()])
}))

test('R11: a photo already behind one receipt cannot back a second, so withdrawing one never deletes the other\'s proof', () => withEnv(ENV, async () => {
  const db = memberSetup()
  db.unique.loyalty_receipt_assets = [['s3_key']] // as in migration 00017
  assert.equal((await submit({})).status, 200)
  const second = await quiet(() => submit({}))
  assert.equal(second.status, 500)
  assert.equal((await second.json()).error, 'Failed to save receipt images', 'main\'s message')
  assert.equal(db.tables.loyalty_receipts.length, 1, 'the second receipt is rolled back')
  assert.equal(db.tables.loyalty_receipt_assets.length, 1)
}))

test('a photo that never finished uploading is caught; a storage hiccup does not turn the customer away', () => withEnv(ENV, async () => {
  let db = memberSetup()
  world.s3Failure = Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
  const missing = await submit({})
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).error, 'Failed to save receipt images', 'R9: main\'s message')
  assert.equal(db.tables.loyalty_receipts.length, 0)

  db = memberSetup()
  world.s3Failure = Object.assign(new Error('SlowDown'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } })
  assert.equal((await quiet(() => submit({}))).status, 200)
  assert.equal(db.tables.loyalty_receipts.length, 1)
}))

// ---------------------------------------------------------------------------
// Staff approval
// ---------------------------------------------------------------------------

function staffSetup(items) {
  const db = resetWorld({
    tables: {
      staff: [{ id: 'staff-1', auth_user_id: 'user-1', email: 'staff@example.com', full_name: 'Staff', role: 'admin', is_active: true }],
      loyalty_members: [{ id: 'member-1', email: 'fan@example.com', points_balance: 0, residence_state: null, is_trade_account: false }],
      loyalty_receipts: [{ id: 'receipt-1', member_id: 'member-1', status: 'pending', claimed_items: items, points_awarded: 0 }],
      loyalty_receipt_assets: [], loyalty_transactions: [],
    },
    user: { id: 'user-1', email: 'staff@example.com' },
  })
  db.functions.loyalty_review_receipt = (fake, { p_receipt_id, p_approve, p_points }) => {
    const receipt = fake.rows('loyalty_receipts').find((r) => r.id === p_receipt_id)
    if (receipt.status !== 'pending') return [{ result: 'already_reviewed', awarded: 0 }]
    receipt.status = p_approve ? 'approved' : 'rejected'
    receipt.points_awarded = p_approve ? p_points : 0
    if (p_approve) fake.rows('loyalty_members').find((m) => m.id === receipt.member_id).points_balance += p_points
    return [{ result: receipt.status, awarded: receipt.points_awarded }]
  }
  return db
}
const review = (body) => staffRoute.PUT(jsonRequest('https://site.test/api/admin/loyalty/receipts', { method: 'PUT', body: { receiptId: 'receipt-1', action: 'approve', ...body } }))
const balance = (db) => db.tables.loyalty_members[0].points_balance

test('what staff see pre-filled is the published rate, not the old 25-a-pack scale', () => {
  assert.equal(POINTS.PER_RECEIPT, 2400)
  assert.equal(limits.suggestedReceiptPoints([{ drinkSlug: 'cheetah', quantity: 1 }]), 2400)
  assert.equal(limits.suggestedReceiptPoints([{ drinkSlug: 'cheetah', quantity: 2 }, { drinkSlug: 'cougar', quantity: 1 }]), 7200)
  assert.equal(limits.suggestedReceiptPoints([]), 2400, 'an older receipt with no items listed counts as one pack')
  assert.equal(limits.suggestedReceiptPoints(null), 2400)
  assert.equal(limits.suggestedReceiptPoints([{ drinkSlug: 'cheetah', quantity: 5000 }]), limits.MAX_POINTS_PER_RECEIPT)

  const page = fs.readFileSync(path.resolve(import.meta.dirname, '../src/app/admin/loyalty/page.tsx'), 'utf8')
  assert.match(page, /suggestedReceiptPoints\(r\.claimed_items\)/)
  assert.equal(/totalUnits \* 25|: 25\b/.test(page), false, 'the staff page must not suggest 25 points a pack')
})

test('a small receipt is approved at the published rate, or at the points the reviewer enters', async () => {
  let db = staffSetup([{ drinkSlug: 'cheetah', quantity: 3 }])
  assert.deepEqual(await (await review({})).json(), { ok: true, pointsAwarded: 7200 })
  assert.equal(balance(db), 7200)
  db = staffSetup([{ drinkSlug: 'cheetah', quantity: 3 }])
  assert.deepEqual(await (await review({ customPoints: 4800 })).json(), { ok: true, pointsAwarded: 4800 })
  assert.equal(balance(db), 4800)
})

test('a large claim is not approved on the member\'s word: the reviewer must state the points', async () => {
  const db = staffSetup([{ drinkSlug: 'cheetah', quantity: 40 }])
  const blocked = await review({})
  assert.equal(blocked.status, 409)
  const body = await blocked.json()
  assert.deepEqual([body.needsPoints, body.claimedPacks, body.suggestedPoints], [true, 40, 96000])
  assert.equal(balance(db), 0)
  assert.equal(db.tables.loyalty_receipts[0].status, 'pending', 'left for the reviewer, not rejected')
  assert.equal((await review({ customPoints: 9600 })).status, 200)
  assert.equal(balance(db), 9600)
})

test('one receipt can never be approved for more than the bound, and rejecting awards nothing', async () => {
  let db = staffSetup([{ drinkSlug: 'cheetah', quantity: 1 }])
  const over = await review({ customPoints: limits.MAX_POINTS_PER_RECEIPT + 1 })
  assert.equal(over.status, 400)
  assert.equal(balance(db), 0)
  assert.equal((await review({ customPoints: -5 })).status, 400)
  assert.equal((await review({ customPoints: 12.5 })).status, 400)
  db = staffSetup([{ drinkSlug: 'cheetah', quantity: 40 }])
  assert.equal((await review({ action: 'reject', notes: 'Not an Untamed purchase' })).status, 200, 'rejecting a large claim needs no points')
  assert.equal(balance(db), 0)
})

test('R9: too many uploads in a row gets an existing message of the site\'s, not new wording', () => withEnv(ENV, async () => {
  const db = memberSetup()
  db.functions.rate_limit_take = (fake, args) => args.p_bucket !== 'upload:presigned'
  const presigned = await import('@/app/api/portal/upload/presigned/route')
  const response = await presigned.POST(jsonRequest('https://site.test/api/portal/upload/presigned', { body: { filename: 'r.jpg', contentType: 'image/jpeg', folder: 'receipts/uploads', size: 1000 } }))
  assert.equal(response.status, 429)
  assert.equal((await response.json()).error, 'Too many submissions. Please try again later.')
}))
