// Blocker 3: on a deployed build, an endpoint whose secret is not configured refuses every request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resetWorld, withEnv, world, jsonRequest } from './world.mjs'

const { checkSharedSecret, secretsMatch } = await import('@/lib/auth/shared-secret')
const { isCronAuthorized } = await import('@/lib/auth/cron-auth')
const { isAccelPayWebhookAuthorized } = await import('@/lib/shop/webhook-auth')
const { authorizeOps } = await import('@/lib/ops/auth')

const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}
const cronRequest = (auth) => new Request('https://site.test/api/cron/x', { headers: auth ? { authorization: auth } : {} })

test('secretsMatch is exact and handles missing values', () => {
  assert.equal(secretsMatch('abc', 'abc'), true)
  assert.equal(secretsMatch('abcd', 'abc'), false)
  assert.equal(secretsMatch('', 'abc'), false)
  assert.equal(secretsMatch(null, 'abc'), false)
  assert.equal(secretsMatch(undefined, 'abc'), false)
})

test('a missing secret refuses on a deployed build and allows only in development', async () => {
  await quiet(async () => {
    await withEnv({ NODE_ENV: 'production', SOME_SECRET: undefined }, () => {
      assert.deepEqual(checkSharedSecret(null, 'SOME_SECRET', 't'), { ok: false, reason: 'unconfigured' })
      assert.deepEqual(checkSharedSecret('anything', 'SOME_SECRET', 't'), { ok: false, reason: 'unconfigured' })
    })
    await withEnv({ NODE_ENV: 'production', SOME_SECRET: '   ' }, () => {
      assert.equal(checkSharedSecret('   ', 'SOME_SECRET', 't').ok, false, 'a blank secret is not a secret')
    })
    await withEnv({ NODE_ENV: 'development', SOME_SECRET: undefined }, () => {
      assert.deepEqual(checkSharedSecret(null, 'SOME_SECRET', 't'), { ok: true })
    })
  })
})

test('cron routes: unset secret is refused in production, and only the exact bearer passes when set', async () => {
  await quiet(async () => {
    await withEnv({ NODE_ENV: 'production', CRON_SECRET: undefined }, () => {
      assert.equal(isCronAuthorized(cronRequest(), 'cron'), false)
      assert.equal(isCronAuthorized(cronRequest('Bearer '), 'cron'), false)
      assert.equal(isCronAuthorized(cronRequest('Bearer undefined'), 'cron'), false)
    })
    await withEnv({ NODE_ENV: 'production', CRON_SECRET: 'cron-secret-value' }, () => {
      assert.equal(isCronAuthorized(cronRequest('Bearer cron-secret-value'), 'cron'), true)
      assert.equal(isCronAuthorized(cronRequest('Bearer cron-secret-valuE'), 'cron'), false)
      assert.equal(isCronAuthorized(cronRequest('cron-secret-value'), 'cron'), false, 'the Bearer prefix is required')
      assert.equal(isCronAuthorized(cronRequest(), 'cron'), false)
    })
  })
})

test('AccelPay webhooks: unset secret is refused in production; token, header or bearer pass when set', async () => {
  const url = 'https://site.test/api/webhooks/untamed-orders'
  await quiet(async () => {
    await withEnv({ NODE_ENV: 'production', ACCELPAY_WEBHOOK_SECRET: undefined }, () => {
      assert.equal(isAccelPayWebhookAuthorized(new Request(url), 'wh'), false)
      assert.equal(isAccelPayWebhookAuthorized(new Request(`${url}?token=anything`), 'wh'), false)
    })
    await withEnv({ NODE_ENV: 'production', ACCELPAY_WEBHOOK_SECRET: 'hook-secret' }, () => {
      assert.equal(isAccelPayWebhookAuthorized(new Request(`${url}?token=hook-secret`), 'wh'), true)
      assert.equal(isAccelPayWebhookAuthorized(new Request(url, { headers: { 'x-webhook-token': 'hook-secret' } }), 'wh'), true)
      assert.equal(isAccelPayWebhookAuthorized(new Request(url, { headers: { authorization: 'Bearer hook-secret' } }), 'wh'), true)
      assert.equal(isAccelPayWebhookAuthorized(new Request(`${url}?token=wrong`), 'wh'), false)
      assert.equal(isAccelPayWebhookAuthorized(new Request(url), 'wh'), false)
    })
  })
})

test('a forged order posted to a production webhook with no secret writes nothing', async () => {
  const forged = { id: 999001, status: 'processing', buyerDetail: { email: 'attacker@example.com', name: 'A' }, saleListings: [{ quantity: 1, price: 5000 }] }
  for (const route of ['untamed-orders', 'untamed-order-fulfillment']) {
    const { POST } = await import(`@/app/api/webhooks/${route}/route`)
    const db = resetWorld({ tables: { loyalty_orders: [], loyalty_members: [], webhook_events: [], loyalty_transactions: [] } })
    const response = await quiet(() =>
      withEnv({ NODE_ENV: 'production', ACCELPAY_WEBHOOK_SECRET: undefined }, () =>
        POST(jsonRequest(`https://site.test/api/webhooks/${route}`, { body: forged }))
      )
    )
    assert.equal(response.status, 401, route)
    assert.deepEqual(db.log, [], `${route}: the database was not touched`)
    assert.equal(world.metaEvents.length, 0, route)
  }
})

test('ops endpoints refuse when unconfigured and compare the whole secret', async () => {
  await withEnv({ CE_OPS_SECRET: undefined }, () => {
    assert.equal(authorizeOps(new Request('https://site.test/api/ops/health')).status, 503)
  })
  await withEnv({ CE_OPS_SECRET: 'ops-secret' }, () => {
    const call = (headers) => authorizeOps(new Request('https://site.test/api/ops/health', { headers }))
    assert.equal(call({ authorization: 'Bearer ops-secret' }), null)
    assert.equal(call({ 'x-ce-ops-secret': 'ops-secret' }), null)
    assert.equal(call({ authorization: 'Bearer ops-secre' }).status, 401)
    assert.equal(call({}).status, 401)
  })
})
