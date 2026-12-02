// Migration 00047 (a blast is not sendable until it is fully queued), run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00047 (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)
  const campaign = async (status) =>
    (await db.query(`INSERT INTO messaging_campaigns (name, channel, subject, status) VALUES ($1, 'email', 'Hi', $1) RETURNING id`, [status])).rows[0].id
  const queue = async (campaignId, email, extra = {}) =>
    (await db.query(
      `INSERT INTO scheduled_messages (message_type, recipient_email, subject, status, scheduled_for, related_entity_type, related_entity_id)
       VALUES ($1, $2, 'Hi', $3, $4, $5, $6) RETURNING id`,
      [extra.type || 'email', email, extra.status || 'pending', extra.at || new Date(Date.now() - 60_000).toISOString(), campaignId ? 'campaign' : null, campaignId]
    )).rows[0].id
  const claim = async (limit = 100) => (await db.query(`SELECT * FROM claim_scheduled_messages($1)`, [limit])).rows
  const reset = () => db.exec(`DELETE FROM scheduled_messages; DELETE FROM messaging_campaigns;`)

  test('rows of a campaign that is still being queued, awaiting approval or paused are not claimed', async () => {
    await reset()
    for (const status of ['draft', 'pending_approval', 'paused']) await queue(await campaign(status), `${status}@example.com`)
    assert.deepEqual(await claim(), [])
    const { rows } = await db.query(`SELECT status, attempts FROM scheduled_messages`)
    assert.deepEqual(rows, [{ status: 'pending', attempts: 0 }, { status: 'pending', attempts: 0 }, { status: 'pending', attempts: 0 }], 'they wait untouched')
  })

  test('the moment the campaign is published, its whole queue becomes claimable', async () => {
    await reset()
    const id = await campaign('draft')
    for (let i = 0; i < 5; i++) await queue(id, `p${i}@example.com`)
    assert.equal((await claim()).length, 0)
    await db.query(`UPDATE messaging_campaigns SET status = 'sending' WHERE id = $1`, [id])
    const claimed = await claim()
    assert.equal(claimed.length, 5)
    assert.ok(claimed.every((row) => row.status === 'processing' && row.attempts === 1))
    assert.equal((await claim()).length, 0, 'a claimed row is not claimed twice')
  })

  test('sending, scheduled and cancelled campaigns, and rows with no campaign, are claimed as before', async () => {
    await reset()
    for (const status of ['sending', 'scheduled', 'cancelled']) await queue(await campaign(status), `${status}@example.com`)
    await queue(null, 'single@example.com')
    const claimed = (await claim()).map((row) => row.recipient_email).sort()
    assert.deepEqual(claimed, ['cancelled@example.com', 'scheduled@example.com', 'sending@example.com', 'single@example.com'])
  })

  test('the limit, the schedule time and the message type are still respected', async () => {
    await reset()
    const id = await campaign('sending')
    await queue(id, 'later@example.com', { at: new Date(Date.now() + 3_600_000).toISOString() })
    await queue(id, 'sms@example.com', { type: 'sms' })
    await queue(id, 'done@example.com', { status: 'sent' })
    for (let i = 0; i < 4; i++) await queue(id, `now${i}@example.com`)
    assert.equal((await claim(3)).length, 3)
    assert.deepEqual((await claim(3)).map((row) => row.recipient_email).length, 1)
    assert.equal((await claim(3)).length, 0)
  })

  test('only the service role may claim, and running the migration again changes nothing', async () => {
    await applyMigration(db, '00047_blast_queue_staging.sql')
    const allowed = async (role) => (await db.query(`SELECT has_function_privilege($1, 'claim_scheduled_messages(integer)', 'EXECUTE') AS ok`, [role])).rows[0].ok
    assert.equal(await allowed('service_role'), true)
    assert.equal(await allowed('anon'), false)
    assert.equal(await allowed('authenticated'), false)
  })
}
