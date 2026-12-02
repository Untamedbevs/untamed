// Should-fix 8: email links get their own signing key, and every link already sent keeps working.
import test from 'node:test'
import assert from 'node:assert/strict'
import { withEnv } from './world.mjs'

const { signUnsubscribeToken, verifyUnsubscribeToken, signConfirmToken, verifyConfirmToken, linkSigningKeys } =
  await import('@/lib/messaging/unsubscribe')

const OLD_CRON = 'old-cron-secret'
const NONE = { LINK_SIGNING_SECRET: undefined, LINK_SIGNING_SECRETS_PREVIOUS: undefined, CRON_SECRET: undefined }

test('with only CRON_SECRET set, links are signed and verified as before', async () => {
  await withEnv({ ...NONE, CRON_SECRET: OLD_CRON }, () => {
    const token = signUnsubscribeToken('Fan@Example.com', 'campaign-1')
    assert.deepEqual(verifyUnsubscribeToken(token), { e: 'fan@example.com', c: 'campaign-1', v: 1 })
  })
})

test('signing refuses to run with no key at all', async () => {
  await withEnv({ ...NONE, SUPABASE_SERVICE_ROLE_KEY: undefined }, () => {
    assert.throws(() => signUnsubscribeToken('fan@example.com'), /LINK_SIGNING_SECRET/)
    assert.equal(verifyUnsubscribeToken('abc.def'), null)
  })
})

test('adding LINK_SIGNING_SECRET signs new links with it and still accepts links CRON_SECRET signed', async () => {
  const sent = await withEnv({ ...NONE, CRON_SECRET: OLD_CRON }, () => signUnsubscribeToken('fan@example.com'))
  await withEnv({ ...NONE, CRON_SECRET: OLD_CRON, LINK_SIGNING_SECRET: 'new-link-secret' }, () => {
    assert.equal(linkSigningKeys().signing, 'new-link-secret')
    assert.ok(verifyUnsubscribeToken(sent), 'a link already in an inbox still works')
    const fresh = signUnsubscribeToken('fan@example.com')
    assert.notEqual(fresh, sent)
    assert.ok(verifyUnsubscribeToken(fresh))
  })
})

test('CRON_SECRET can then be rotated without breaking sent links, if its old value is kept as a previous key', async () => {
  const sent = await withEnv({ ...NONE, CRON_SECRET: OLD_CRON }, () => signUnsubscribeToken('fan@example.com'))
  await withEnv({ LINK_SIGNING_SECRET: 'new-link-secret', LINK_SIGNING_SECRETS_PREVIOUS: ` ${OLD_CRON} , other`, CRON_SECRET: 'rotated-cron' }, () => {
    assert.ok(verifyUnsubscribeToken(sent))
  })
  await withEnv({ LINK_SIGNING_SECRET: 'new-link-secret', LINK_SIGNING_SECRETS_PREVIOUS: undefined, CRON_SECRET: 'rotated-cron' }, () => {
    assert.equal(verifyUnsubscribeToken(sent), null, 'without the previous key the old link is (correctly) rejected')
  })
})

test('tampered tokens and tokens of the other kind are rejected', async () => {
  await withEnv({ ...NONE, LINK_SIGNING_SECRET: 'new-link-secret' }, () => {
    const unsub = signUnsubscribeToken('fan@example.com')
    const [body, sig] = unsub.split('.')
    const otherBody = signUnsubscribeToken('victim@example.com').split('.')[0]
    assert.equal(verifyUnsubscribeToken(`${otherBody}.${sig}`), null)
    assert.equal(verifyUnsubscribeToken(`${body}.${sig.slice(0, -2)}xx`), null)
    assert.equal(verifyUnsubscribeToken(body), null)
    assert.equal(verifyUnsubscribeToken(''), null)
    const confirm = signConfirmToken('fan@example.com', null, 'consumer')
    assert.equal(verifyConfirmToken(confirm).ok, true)
    assert.equal(verifyConfirmToken(unsub).ok, false, 'an unsubscribe token is not a confirm token')
    assert.equal(verifyUnsubscribeToken(confirm), null, 'a confirm token is not an unsubscribe token')
  })
})

test('R7: with no signing secret set, links are signed with a key derived from the service key, and keep working once one is set', async () => {
  const SERVICE = 'test-service-role-key'
  const sent = await withEnv({ ...NONE, SUPABASE_SERVICE_ROLE_KEY: SERVICE }, () => {
    const keys = linkSigningKeys()
    assert.ok(keys.signing, 'emails can be sent')
    assert.notEqual(keys.signing, SERVICE, 'the service key itself is never used as the signing key')
    const token = signUnsubscribeToken('fan@example.com')
    assert.ok(verifyUnsubscribeToken(token))
    assert.equal(verifyConfirmToken(signConfirmToken('fan@example.com', null, 'consumer')).ok, true)
    return token
  })
  await withEnv({ ...NONE, SUPABASE_SERVICE_ROLE_KEY: SERVICE, LINK_SIGNING_SECRET: 'new-link-secret', CRON_SECRET: 'cron' }, () => {
    assert.equal(linkSigningKeys().signing, 'new-link-secret')
    assert.ok(verifyUnsubscribeToken(sent), 'a link sent while no secret was set still works')
  })
  await withEnv({ ...NONE, SUPABASE_SERVICE_ROLE_KEY: 'another-project-key' }, () => {
    assert.equal(verifyUnsubscribeToken(sent), null, 'and only for this project')
  })
})
