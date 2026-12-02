// Migration 00050 (each SES notification recorded once) and the status function the webhook now
// uses for every event, run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00050 (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)
  const store = (snsId) => db.query(`INSERT INTO email_webhook_events (event_type, payload, sns_message_id) VALUES ('Delivery', '{}'::jsonb, $1) RETURNING id`, [snsId])
  let n = 0
  async function message() {
    const id = `ses-${++n}`
    await db.query(
      `INSERT INTO email_messages (from_email, to_email, subject, direction, status, ses_message_id, sent_at)
       VALUES ('loyalty@untamedbeverages.com', 'ann@example.com', 'Hi', 'outbound', 'sent', $1, now())`,
      [id]
    )
    return id
  }
  const apply = async (id, event, at = null) => (await db.query(`SELECT email_apply_delivery_event($1, 'Ann@Example.com ', $2, $3) AS n`, [id, event, at])).rows[0].n
  const state = async (id) => (await db.query(`SELECT status, open_count, click_count, delivered_at IS NOT NULL AS delivered, bounced_at IS NOT NULL AS bounced FROM email_messages WHERE ses_message_id = $1`, [id])).rows[0]

  test('the same SNS message id cannot be stored twice; rows without one are unaffected', async () => {
    await store('sns-abc')
    await assert.rejects(() => store('sns-abc'), /duplicate key|unique/i)
    await store(null)
    await store(null)
    assert.equal((await db.query(`SELECT count(*)::int AS c FROM email_webhook_events`)).rows[0].c, 3)
  })

  test('a late "delivered" cannot undo a bounce or a complaint', async () => {
    const bounced = await message()
    assert.equal(await apply(bounced, 'bounce_permanent'), 1)
    await apply(bounced, 'delivery')
    assert.equal((await state(bounced)).status, 'bounced')

    const complained = await message()
    await apply(complained, 'complaint')
    for (const later of ['delivery', 'open', 'click', 'bounce_permanent']) await apply(complained, later)
    assert.equal((await state(complained)).status, 'complaint')
  })

  test('status only moves forward, and opens and clicks are counted every time', async () => {
    const id = await message()
    await apply(id, 'open')
    assert.equal((await state(id)).status, 'opened')
    await apply(id, 'delivery')
    assert.deepEqual(await state(id), { status: 'opened', open_count: 1, click_count: 0, delivered: true, bounced: false }, 'delivery arriving after an open does not move it back')
    await apply(id, 'click')
    await apply(id, 'open')
    await apply(id, 'open')
    assert.deepEqual(await state(id), { status: 'clicked', open_count: 3, click_count: 1, delivered: true, bounced: false })
  })

  test('a soft bounce is noted without changing the status; an unknown message or event changes nothing', async () => {
    const id = await message()
    await apply(id, 'bounce_transient')
    assert.equal((await state(id)).status, 'sent')
    assert.equal(await apply('no-such-message', 'delivery'), 0)
    await assert.rejects(() => apply(id, 'exploded'), /Unknown delivery event/)
  })

  test('the migration can run again', async () => {
    await applyMigration(db, '00050_ses_feedback_once.sql')
    await assert.rejects(() => store('sns-abc'), /duplicate key|unique/i)
  })
}
