#!/usr/bin/env node
/**
 * Register (or list) the AccelPay webhooks the site depends on.
 *
 * The site has two receivers, and both must be registered with the shared
 * secret in the URL (`?token=`), because AccelPay does not sign deliveries:
 *
 *   orders       /api/webhooks/untamed-orders             event: new_order
 *   fulfillment  /api/webhooks/untamed-order-fulfillment  event: (AccelPay's shipment / "Fulfill Order" event)
 *
 * Usage (this changes AccelPay's settings; run it only for the environment you mean):
 *
 *   ACCELPAY_API_TOKEN=xxx node scripts/accelpay/register-webhook.mjs list
 *
 *   ACCELPAY_API_TOKEN=xxx ACCELPAY_WEBHOOK_SECRET=yyy \
 *     node scripts/accelpay/register-webhook.mjs register orders
 *
 *   ACCELPAY_API_TOKEN=xxx ACCELPAY_WEBHOOK_SECRET=yyy \
 *     node scripts/accelpay/register-webhook.mjs register fulfillment <event-name>
 *
 * `list` shows what is registered today, with any token in a URL hidden. Use it
 * first: it tells you the exact event name AccelPay uses for the existing
 * fulfillment webhook (pass that as <event-name>), and whether a webhook is
 * still registered without a token. Remove an old registration in AccelPay
 * after the new one is in place, or the site receives every event twice
 * (harmless: deliveries are idempotent) and one of them without a token.
 *
 * DEPLOY ORDER (docs/operations.md): register both with the token first, then
 * set ACCELPAY_WEBHOOK_SECRET in Vercel, then deploy the code that refuses
 * deliveries without it. Any other order turns real orders away.
 *
 * Optional env:
 *   WEBHOOK_BASE_URL    (default https://untamedbeverages.com)
 *   ACCELPAY_BRAND_ID   (default 5008728)
 *   ACCELPAY_API_BASE   (default https://api.accelpay.io)
 */

const ROUTES = {
  orders: { path: '/api/webhooks/untamed-orders', event: 'new_order', name: 'Untamed Loyalty - Online Order Points' },
  fulfillment: { path: '/api/webhooks/untamed-order-fulfillment', event: null, name: 'Untamed Loyalty - Order Fulfillment' },
}

const [command, routeKey, eventArg] = process.argv.slice(2)
const token = process.env.ACCELPAY_API_TOKEN
const secret = process.env.ACCELPAY_WEBHOOK_SECRET
const baseUrl = (process.env.WEBHOOK_BASE_URL || 'https://untamedbeverages.com').replace(/\/$/, '')
const brandId = process.env.ACCELPAY_BRAND_ID || '5008728'
const apiBase = (process.env.ACCELPAY_API_BASE || 'https://api.accelpay.io').replace(/\/$/, '')
const endpoint = `${apiBase}/v1/brands/${brandId}/webhooks`

function fail(message) {
  console.error(message)
  process.exit(1)
}

/** Never print the shared secret: a token in a URL is shown as `?token=<set>`. */
function redact(value) {
  return String(value).replace(/([?&]token=)[^&\s"']+/gi, '$1<set>')
}

if (!token) fail('Missing ACCELPAY_API_TOKEN')

if (command === 'list') {
  const res = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  const text = await res.text()
  if (!res.ok) fail(`List failed (${res.status}): ${redact(text).slice(0, 500)}\nIf AccelPay does not offer a list endpoint, check the webhooks page in the AccelPay dashboard instead.`)
  let hooks
  try {
    const parsed = JSON.parse(text)
    hooks = Array.isArray(parsed) ? parsed : parsed.webhooks || parsed.data || parsed.results || []
  } catch {
    fail(`Unexpected response: ${redact(text).slice(0, 500)}`)
  }
  if (hooks.length === 0) console.log('No webhooks registered for this brand.')
  for (const hook of hooks) {
    const url = String(hook.url || '')
    console.log(`- id ${hook.id ?? '?'}  event ${hook.event ?? '?'}  ${/[?&]token=/.test(url) ? 'has token' : 'NO TOKEN'}  ${redact(url)}`)
  }
  process.exit(0)
}

if (command !== 'register' || !ROUTES[routeKey]) {
  fail('Usage: register-webhook.mjs list | register orders | register fulfillment <event-name>')
}
if (!secret) fail('Missing ACCELPAY_WEBHOOK_SECRET (the value Vercel has, or will have, for the same name)')
if (secret.length < 24) fail('ACCELPAY_WEBHOOK_SECRET is too short. Use at least 24 random characters, e.g. `openssl rand -hex 32`.')

const route = ROUTES[routeKey]
const event = eventArg || route.event
if (!event) fail('The fulfillment event name is required. Run `list` to see the name the existing fulfillment webhook uses.')

const webhookUrl = `${baseUrl}${route.path}?token=${encodeURIComponent(secret)}`

const res = await fetch(endpoint, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ event, url: webhookUrl, name: route.name }),
})

const text = await res.text()
if (!res.ok) fail(`Failed (${res.status}): ${redact(text)}`)

console.log('Webhook registered:')
console.log('  Event:', event)
console.log('  URL:', redact(webhookUrl))
console.log('  Response:', redact(text))
