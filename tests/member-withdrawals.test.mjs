// G7: a member deleting a pending receipt or post, racing a staff approval. Exactly one side wins,
// and the proof behind points that were paid is never deleted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world } from './world.mjs'

const receiptRoute = await import('@/app/api/portal/receipts/[id]/route')
const postRoute = await import('@/app/api/portal/ugc/[id]/route')

const ENV = { AWS_S3_BUCKET: 'untamed-test' }
const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const RECEIPT_KEY = 'user-uploads/user-1/receipts/uploads/1-ab-receipt.jpg'
const POST_KEY = 'user-uploads/user-1/ugc/uploads/1-ab-party.jpg'

function setup({ owner = 'user-1' } = {}) {
  return resetWorld({
    tables: {
      loyalty_members: [
        { id: 'member-1', auth_user_id: 'user-1', email: 'fan@example.com', first_name: 'Pat', points_balance: 0, created_at: '2026-01-01T00:00:00Z' },
        { id: 'member-2', auth_user_id: 'user-2', email: 'other@example.com', first_name: 'Lee', points_balance: 0, created_at: '2026-01-01T00:00:00Z' },
      ],
      distributor_leads: [], referral_participants: [], staff: [],
      loyalty_receipts: [{ id: 'receipt-1', member_id: owner === 'user-1' ? 'member-1' : 'member-2', status: 'pending', points_awarded: 0 }],
      loyalty_receipt_assets: [{ id: 'ra1', receipt_id: 'receipt-1', s3_key: RECEIPT_KEY }],
      ugc_submissions: [{ id: 'post-1', auth_user_id: owner, loyalty_member_id: 'member-1', status: 'pending', points_awarded: 0 }],
      ugc_submission_assets: [{ id: 'ua1', submission_id: 'post-1', s3_key: POST_KEY }],
    },
    user: { id: 'user-1', email: 'fan@example.com', user_metadata: {} },
  })
}
const cases = [
  { what: 'receipt', route: receiptRoute, id: 'receipt-1', table: 'loyalty_receipts', assets: 'loyalty_receipt_assets', key: RECEIPT_KEY },
  { what: 'post', route: postRoute, id: 'post-1', table: 'ugc_submissions', assets: 'ugc_submission_assets', key: POST_KEY },
]
const remove = ({ route, id }) => route.DELETE(new Request(`https://site.test/x/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ id }) })
const deletedKeys = () => world.s3.filter((c) => c.name === 'DeleteObjectCommand').map((c) => c.input.Key)

for (const c of cases) {
  test(`a member can delete their own pending ${c.what}: the record goes first, then its files`, () => withEnv(ENV, async () => {
    const db = setup()
    const order = []
    db.hooks.after.push((event) => { if (event.table === c.table && event.op === 'delete') order.push('record') })
    const realPush = world.s3.push.bind(world.s3)
    world.s3.push = (entry) => { order.push('file'); return realPush(entry) }
    const response = await remove(c)
    assert.equal(response.status, 200)
    assert.equal(db.tables[c.table].length, 0)
    assert.deepEqual(deletedKeys(), [c.key])
    assert.deepEqual(order, ['record', 'file'])
  }))

  test(`if staff approve the ${c.what} while the member is deleting it, the delete is refused and the proof is kept`, () => withEnv(ENV, async () => {
    const db = setup()
    // The approval lands after the route has read the row as pending, before its delete runs.
    db.hooks.before.push((event) => {
      if (event.table === c.table && event.op === 'delete') {
        Object.assign(db.tables[c.table][0], { status: 'approved', points_awarded: 2400 })
      }
    })
    const response = await remove(c)
    assert.equal(response.status, 400)
    // R9: the message main shows for a reviewed item.
    assert.equal((await response.json()).error, 'Cannot delete after review. Contact support if needed.')
    assert.equal(db.tables[c.table].length, 1, 'the approved record is still there')
    assert.equal(db.tables[c.table][0].status, 'approved')
    assert.deepEqual(deletedKeys(), [], 'and so is the photo that earned the points (it used to be deleted)')
  }))

  test(`a ${c.what} that was already reviewed, or belongs to someone else, cannot be deleted`, () => withEnv(ENV, async () => {
    let db = setup()
    db.tables[c.table][0].status = 'approved'
    assert.equal((await remove(c)).status, 400)
    db = setup({ owner: 'user-2' })
    assert.equal((await remove(c)).status, 403)
    assert.equal(db.tables[c.table].length, 1)
    setup()
    world.user = null
    assert.equal((await remove(c)).status, 401)
    assert.deepEqual(deletedKeys(), [])
  }))

  test(`if the ${c.what} cannot be deleted from the database, the member is told and no file is removed`, () => withEnv(ENV, async () => {
    const db = setup()
    db.hooks.before.push((event) => {
      if (event.table === c.table && event.op === 'delete') event.query.execute = () => ({ data: null, error: { code: '08006', message: 'connection lost' } })
    })
    const response = await quiet(() => remove(c))
    assert.equal(response.status, 500, 'it used to answer "ok" whatever the database said')
    assert.equal(db.tables[c.table].length, 1)
    assert.deepEqual(deletedKeys(), [])
  }))

  test(`a storage failure after the ${c.what} is gone does not undo the delete`, () => withEnv(ENV, async () => {
    const db = setup()
    world.s3Failure = new Error('SlowDown')
    const response = await quiet(() => remove(c))
    assert.equal(response.status, 200)
    assert.equal(db.tables[c.table].length, 0)
  }))
}

test('deleting a post never removes a file outside that member\'s own uploads', () => withEnv(ENV, async () => {
  const db = setup()
  db.tables.ugc_submission_assets.push({ id: 'ua2', submission_id: 'post-1', s3_key: 'user-uploads/user-2/ugc/uploads/theirs.jpg' }, { id: 'ua3', submission_id: 'post-1', s3_key: 'media/library/brand.jpg' })
  await quiet(() => remove(cases[1]))
  assert.deepEqual(deletedKeys(), [POST_KEY])
}))
