// G1: the email log must not hold links that let a reader act as the recipient.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world } from './world.mjs'

const { redactLinkTokens, REDACTED } = await import('@/lib/messaging/redact')
const { sendAndLogEmail } = await import('@/lib/messaging/email-log')
const links = await import('@/lib/messaging/unsubscribe')

const ENV = { LINK_SIGNING_SECRET: 'test-link-signing-secret-0123456789abcdef' }
const TOKEN = 'eyJlIjoiYW5uQGV4YW1wbGUuY29tIiwidiI6MX0.oopILLvlCgcJscNUfDe4Z-fkFWB12QlfoscXpljl8pU'

test('tokens are removed from links, in HTML and plain text, and the rest of the body is untouched', () => {
  const html = `<p>Hi Ann</p><a href="https://untamedbeverages.com/unsubscribe?t=${TOKEN}">Unsubscribe</a> <a href="https://untamedbeverages.com/email/preferences?utm_source=email&amp;t=${TOKEN}">Preferences</a>`
  const out = redactLinkTokens(html)
  assert.equal(out.includes(TOKEN), false)
  assert.equal(out, `<p>Hi Ann</p><a href="https://untamedbeverages.com/unsubscribe?t=${REDACTED}">Unsubscribe</a> <a href="https://untamedbeverages.com/email/preferences?utm_source=email&amp;t=${REDACTED}">Preferences</a>`)

  const text = `Confirm: https://untamedbeverages.com/email/confirm-signup?t=${TOKEN}\nSign in: https://x.test/portal/auth/callback?token_hash=${'a'.repeat(56)}&type=magiclink&returnTo=%2Fportal`
  const cleaned = redactLinkTokens(text)
  assert.equal(cleaned.includes(TOKEN), false)
  assert.equal(cleaned.includes('a'.repeat(56)), false)
  assert.match(cleaned, /type=magiclink&returnTo=%2Fportal$/, 'the other parts of the link are kept')
})

test('ordinary links and short values are left alone, and redacting twice changes nothing', () => {
  const body = 'Shop https://untamedbeverages.com/shop?utm_campaign=launch_2026&ref=PATFAN99 or page https://x.test/list?t=2&code=FL'
  assert.equal(redactLinkTokens(body), body)
  const once = redactLinkTokens(`https://x.test/unsubscribe?t=${TOKEN}`)
  assert.equal(redactLinkTokens(once), once)
  assert.equal(redactLinkTokens(null), '')
  assert.equal(redactLinkTokens(undefined), '')
})

test('the recipient gets working links; the stored copy does not', () => withEnv(ENV, async () => {
  const db = resetWorld({ tables: { email_messages: [], email_contacts: [] } })
  const unsubscribe = links.buildUnsubscribeUrl('ann@example.com', null, 'https://untamedbeverages.com')
  const preferences = links.buildPreferencesUrl('ann@example.com', 'https://untamedbeverages.com')
  await sendAndLogEmail({
    to: 'ann@example.com',
    subject: 'Your preferences link',
    html: `<a href="${preferences}">Manage</a> <a href="${unsubscribe}">Unsubscribe</a>`,
    text: `Manage: ${preferences}\nUnsubscribe: ${unsubscribe}`,
  })
  const [sent] = world.emails
  assert.ok(sent.html.includes(preferences) && sent.text.includes(unsubscribe), 'what is sent is unchanged')

  const [logged] = db.tables.email_messages
  for (const stored of [logged.body_html, logged.body_text]) {
    const tokens = [...stored.matchAll(/[?&]t=([^"&\s]+)/g)].map((m) => m[1])
    assert.equal(tokens.length, 2)
    for (const token of tokens) {
      assert.equal(token, REDACTED)
      assert.equal(links.verifyManageToken(token), null)
      assert.equal(links.verifyUnsubscribeToken(token), null)
    }
  }
  assert.match(logged.body_html, /\/email\/preferences\?t=/, 'the log still shows where each link pointed')
}))

test('a preferences link works for 30 days, then asks for a new one; unsubscribe links never expire', () => withEnv(ENV, async () => {
  const realNow = Date.now
  try {
    const manage = links.signManageToken('Ann@Example.com')
    const unsubscribe = links.signUnsubscribeToken('ann@example.com')
    assert.deepEqual(links.verifyManageToken(manage), { e: 'ann@example.com' })
    Date.now = () => realNow() + 29 * 24 * 3600 * 1000
    assert.deepEqual(links.verifyManageToken(manage), { e: 'ann@example.com' })
    Date.now = () => realNow() + 31 * 24 * 3600 * 1000
    assert.equal(links.verifyManageToken(manage), null)
    Date.now = () => realNow() + 5 * 365 * 24 * 3600 * 1000
    assert.equal(links.verifyUnsubscribeToken(unsubscribe)?.e, 'ann@example.com', 'CAN-SPAM: unsubscribe must keep working')
  } finally {
    Date.now = realNow
  }
}))

test('an unsubscribe token cannot be used as a preferences token, and a tampered one is refused', () => withEnv(ENV, async () => {
  const unsubscribe = links.signUnsubscribeToken('ann@example.com')
  assert.equal(links.verifyManageToken(unsubscribe), null)
  const manage = links.signManageToken('ann@example.com')
  const [body, signature] = manage.split('.')
  const forged = Buffer.from(JSON.stringify({ e: 'victim@example.com', x: 9999999999, v: 2 })).toString('base64url')
  assert.equal(links.verifyManageToken(`${forged}.${signature}`), null)
  assert.equal(links.verifyManageToken(`${body}.${signature.slice(0, -2)}xx`), null)
}))
