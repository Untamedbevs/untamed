// Migration 00048 (take live link tokens out of stored email bodies), run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00048 (skipped: PGlite is not installed)', { skip: true }, () => {})

const MIGRATION = '00048_redact_logged_link_tokens.sql'
const TOKEN = 'eyJlIjoiYW5uQGV4YW1wbGUuY29tIiwidiI6MX0.oopILLvlCgcJscNUfDe4Z-fkFWB12QlfoscXpljl8pU'

if (PGlite) {
  // Bodies written before the fix: seeded just before 00048 runs.
  const db = await openDatabase(PGlite, {
    onFile: async (database, file) => {
      if (file !== MIGRATION) return
      const insert = (subject, html, text) => database.query(
        `INSERT INTO email_messages (from_email, to_email, subject, body_html, body_text, direction, status, sent_at)
         VALUES ('loyalty@untamedbeverages.com', 'ann@example.com', $1, $2, $3, 'outbound', 'sent', now())`,
        [subject, html, text]
      )
      await insert('marketing', `<a href="https://untamedbeverages.com/unsubscribe?t=${TOKEN}">Unsubscribe</a> and <a href="https://untamedbeverages.com/email/preferences?utm=1&amp;t=${TOKEN}">prefs</a>`, `Unsubscribe: https://untamedbeverages.com/unsubscribe?t=${TOKEN}`)
      await insert('confirm', `<a href="https://untamedbeverages.com/email/confirm-signup?t=g_aDaIPmaVVRPzCSB8oggerb_wCdUOnJvArno2YPtSU">Confirm</a>`, 'Confirm: https://untamedbeverages.com/email/confirm-signup?t=g_aDaIPmaVVRPzCSB8oggerb_wCdUOnJvArno2YPtSU')
      await insert('plain', '<p>Shop at https://untamedbeverages.com/shop?utm_campaign=launch&ref=PATFAN99&t=2</p>', 'No links here.')
      await insert('empty', null, '')
    },
  })
  const row = async (subject) => (await db.query(`SELECT body_html, body_text, xmin::text AS version FROM email_messages WHERE subject = $1`, [subject])).rows[0]

  test('stored unsubscribe, preferences and confirmation tokens are replaced; the rest of each body is kept', async () => {
    const marketing = await row('marketing')
    assert.equal(marketing.body_html, '<a href="https://untamedbeverages.com/unsubscribe?t=[removed]">Unsubscribe</a> and <a href="https://untamedbeverages.com/email/preferences?utm=1&amp;t=[removed]">prefs</a>')
    assert.equal(marketing.body_text, 'Unsubscribe: https://untamedbeverages.com/unsubscribe?t=[removed]')
    const confirm = await row('confirm')
    assert.equal(confirm.body_html.includes('g_aDaIPm'), false)
    assert.match(confirm.body_text, /confirm-signup\?t=\[removed\]$/)
    const left = (await db.query(`SELECT count(*)::int AS c FROM email_messages WHERE body_html ~ $1 OR body_text ~ $1`, ['[?&](amp;)?t=[A-Za-z0-9._~%+-]{16,}'])).rows[0].c
    assert.equal(left, 0)
  })

  test('bodies without tokens are not rewritten, and no row is deleted', async () => {
    const plain = await row('plain')
    assert.equal(plain.body_html, '<p>Shop at https://untamedbeverages.com/shop?utm_campaign=launch&ref=PATFAN99&t=2</p>')
    assert.equal((await db.query(`SELECT count(*)::int AS c FROM email_messages`)).rows[0].c, 4)
  })

  test('running it again touches nothing', async () => {
    const before = (await db.query(`SELECT subject, xmin::text AS version FROM email_messages ORDER BY subject`)).rows
    await applyMigration(db, MIGRATION)
    const after = (await db.query(`SELECT subject, xmin::text AS version FROM email_messages ORDER BY subject`)).rows
    assert.deepEqual(after, before, 'no row was written a second time')
  })
}
