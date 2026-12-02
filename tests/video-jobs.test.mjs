// G8: a video's transcode job is started once. The upload, the every-few-minutes job and a staff
// "retry" click all go through one claim in the database; only the claim that changes the row
// goes on to call MediaConvert.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld } from './world.mjs'

const { claimJobStart, releaseJobClaim, isJobClaimMarker, isStaleJobClaim, triggerMediaConvertForAsset } = await import('@/lib/video/mediaconvert')

const ASSET = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString()

function setup(asset = {}) {
  return resetWorld({
    tables: {
      ugc_submission_assets: [{ id: ASSET, submission_id: 's1', asset_type: 'video', s3_key: 'user-uploads/user-1/ugc/uploads/1-ab-clip.mp4', processing_status: 'uploaded', mediaconvert_job_id: null, ...asset }],
      ugc_submissions: [{ id: 's1', auth_user_id: 'user-1' }],
    },
  })
}
const row = (db) => db.tables.ugc_submission_assets[0]

test('when several starters reach the same video at once, exactly one gets to start the job', async () => {
  const db = setup()
  const results = await Promise.all([claimJobStart(ASSET), claimJobStart(ASSET), claimJobStart(ASSET)])
  assert.equal(results.filter(Boolean).length, 1, 'the upload, the scheduled job and a retry click used to each start one')
  assert.equal(row(db).processing_status, 'processing')
  assert.equal(isJobClaimMarker(row(db).mediaconvert_job_id), true)
  assert.equal(await claimJobStart(ASSET), null, 'and a later attempt stands down while the claim is fresh')
})

test('a video already being processed, or already done, is not started again', async () => {
  for (const state of [{ processing_status: 'processing', mediaconvert_job_id: '1700000000000-abc123' }, { processing_status: 'ready', mediaconvert_job_id: '1700000000000-abc123' }]) {
    const db = setup(state)
    assert.equal(await claimJobStart(ASSET), null, state.processing_status)
    assert.deepEqual([row(db).processing_status, row(db).mediaconvert_job_id], [state.processing_status, state.mediaconvert_job_id], 'left exactly as it was')
  }
})

test('a failed video can be retried, and a claim whose starter died is taken over after 15 minutes', async () => {
  let db = setup({ processing_status: 'failed', mediaconvert_job_id: '1700000000000-old' })
  assert.ok(await claimJobStart(ASSET), 'staff retry of a failed video')

  db = setup({ processing_status: 'processing', mediaconvert_job_id: `claim:${minutesAgo(5)}` })
  assert.equal(await claimJobStart(ASSET), null, 'a five-minute-old claim is still someone\'s')

  db = setup({ processing_status: 'processing', mediaconvert_job_id: `claim:${minutesAgo(20)}` })
  const marker = await claimJobStart(ASSET)
  assert.ok(marker, 'a twenty-minute-old claim never became a job')
  assert.equal(row(db).mediaconvert_job_id, marker)

  assert.equal(isStaleJobClaim(`claim:${minutesAgo(20)}`), true)
  assert.equal(isStaleJobClaim(`claim:${minutesAgo(5)}`), false)
  assert.equal(isStaleJobClaim('1700000000000-abc123'), false, 'a real job id is never treated as a claim')
  assert.equal(isStaleJobClaim(null), false)
  assert.equal(isJobClaimMarker('1700000000000-abc123'), false)
})

test('if MediaConvert refuses the job, the video goes back to waiting, but only by the claim that holds it', async () => {
  const db = setup()
  const marker = await claimJobStart(ASSET)
  await releaseJobClaim(ASSET, 'claim:2020-01-01T00:00:00.000Z')
  assert.equal(row(db).processing_status, 'processing', 'someone else\'s marker releases nothing')
  await releaseJobClaim(ASSET, marker)
  assert.deepEqual([row(db).processing_status, row(db).mediaconvert_job_id], ['uploaded', null])
  assert.ok(await claimJobStart(ASSET), 'so the scheduled job can try again')
})

test('nothing is claimed for a file that is not the member\'s own original upload, or when MediaConvert is not set up', async () => {
  let db = setup({ s3_key: 'user-uploads/user-2/ugc/uploads/theirs.mp4' })
  const rejected = await triggerMediaConvertForAsset({ assetId: ASSET, s3Key: 'user-uploads/user-2/ugc/uploads/theirs.mp4', ownerAuthUserId: 'user-1' })
  assert.equal(rejected.ok, false)
  assert.equal(isJobClaimMarker(row(db).mediaconvert_job_id), false)

  db = setup()
  const { warn } = console
  console.warn = () => {}
  try {
    const off = await triggerMediaConvertForAsset({ assetId: ASSET, s3Key: row(db).s3_key, ownerAuthUserId: 'user-1' })
    assert.deepEqual(off, { ok: false, reason: 'not_configured' })
  } finally {
    console.warn = warn
  }
  assert.deepEqual([row(db).processing_status, row(db).mediaconvert_job_id], ['uploaded', null], 'left waiting, with no claim to expire')
})

// R16: MediaConvert's answer lost after it may have accepted the job.
const { MediaConvertClient } = await import('@aws-sdk/client-mediaconvert')
const { reconcileStuckVideoAssets } = await import('@/lib/video/mediaconvert')
const { withEnv, world } = await import('./world.mjs')
const MC_ENV = { MEDIACONVERT_ENDPOINT: 'https://mediaconvert.test', MEDIACONVERT_ROLE_ARN: 'arn:aws:iam::1:role/mc', AWS_S3_BUCKET: 'untamed-test', AWS_REGION: 'us-east-1' }
async function withCreateJob(answer, fn) {
  const real = MediaConvertClient.prototype.send
  const created = []
  MediaConvertClient.prototype.send = async function (command) {
    if (command.constructor.name !== 'CreateJobCommand') return { Job: { Status: 'PROGRESSING' } }
    created.push(command.input)
    return answer(created.length)
  }
  try { return await fn(created) } finally { MediaConvertClient.prototype.send = real }
}
const quietly = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}

test('R16: when the answer to "start the job" is lost, the claim is kept, so no second job is started', () => withEnv(MC_ENV, () => quietly(async () => {
  const db = setup()
  await withCreateJob(() => { throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }) }, async (created) => {
    const first = await triggerMediaConvertForAsset({ assetId: ASSET, s3Key: row(db).s3_key, ownerAuthUserId: 'user-1' })
    assert.equal(first.ok, false)
    assert.equal(isJobClaimMarker(row(db).mediaconvert_job_id), true, 'AWS may have started it: the claim stays')
    assert.equal(row(db).processing_status, 'processing')
    await triggerMediaConvertForAsset({ assetId: ASSET, s3Key: row(db).s3_key, ownerAuthUserId: 'user-1' })
    assert.equal(created.length, 1, 'a second call stands down')
  })

  // A definite refusal (AWS said no: a 4xx) still gives the video back for another try.
  const refused = setup()
  await withCreateJob(() => { throw Object.assign(new Error('bad settings'), { name: 'BadRequestException', $metadata: { httpStatusCode: 400 } }) }, async () => {
    await triggerMediaConvertForAsset({ assetId: ASSET, s3Key: row(refused).s3_key, ownerAuthUserId: 'user-1' })
  })
  assert.deepEqual([row(refused).processing_status, row(refused).mediaconvert_job_id], ['uploaded', null])
})))

test('R16: an abandoned claim whose job did finish is adopted from its files, not started again', () => withEnv(MC_ENV, () => quietly(async () => {
  // (The row carries its submission's owner as the real query embeds it.)
  const db = setup({ processing_status: 'processing', mediaconvert_job_id: `claim:${minutesAgo(20)}`, ugc_submissions: { auth_user_id: 'user-1' } })
  world.s3Result = () => ({}) // every output file is there
  try {
    await withCreateJob(() => ({ Job: { Id: 'job-2' } }), async (created) => {
      const result = await reconcileStuckVideoAssets()
      assert.equal(result.ready, 1)
      assert.equal(created.length, 0, 'the job that was accepted earlier made the files: none started again')
    })
  } finally {
    world.s3Result = null
  }
  assert.equal(row(db).processing_status, 'ready')
})))
