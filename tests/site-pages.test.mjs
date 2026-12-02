// Error and 404 pages, what search engines may list, the headers sent with every response, and
// the alert raised when a page crashes in a visitor's browser.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { resetWorld, jsonRequest } from './world.mjs'

const root = path.resolve(import.meta.dirname, '..')
const { clientErrorArea } = await import('@/lib/ops/client-error')
const { PUBLIC_PAGES } = await import('@/lib/site-pages')
const clientError = await import('@/app/api/tracking/client-error/route')
const { default: robots } = await import('@/app/robots')
const { default: sitemap } = await import('@/app/sitemap')

const quiet = async (fn) => {
  const { warn, error } = console
  console.warn = console.error = () => {}
  try { return await fn() } finally { Object.assign(console, { warn, error }) }
}

// ---------------------------------------------------------------------------
// Pages that crash in the browser
// ---------------------------------------------------------------------------

const crash = (body, headers = { 'x-real-ip': '203.0.113.40', 'user-agent': 'TestBrowser/1.0' }) =>
  clientError.POST(jsonRequest('https://site.test/api/tracking/client-error', { body, headers }))

test('a page crash in a visitor\'s browser raises one alert a day per area of the site', async () => {
  const db = resetWorld()
  const alerts = []
  db.functions.ops_record_alert = (fake, args) => { alerts.push(args); return [{ alert_id: 'a', is_new: false }] }
  const response = await quiet(() => crash({ where: 'page', message: 'x is not a function', path: '/shop?utm=1', digest: null }))
  assert.equal(response.status, 204)
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].p_scope, 'browser/shop')
  assert.match(alerts[0].p_dedupe_key, /^client-error:shop:\d{4}-\d{2}-\d{2}$/)
  assert.equal(alerts[0].p_details.reported, 'x is not a function')
})

test('what the browser reports is clipped and cannot choose its own alert group', async () => {
  const db = resetWorld()
  const alerts = []
  db.functions.ops_record_alert = (fake, args) => { alerts.push(args); return [{ alert_id: 'a', is_new: false }] }
  await quiet(() => crash({ message: 'A'.repeat(5000), path: '/made-up-area-' + 'z'.repeat(400) }))
  assert.equal(alerts[0].p_scope, 'browser/other')
  assert.ok(alerts[0].p_details.reported.length <= 500)
  assert.ok(alerts[0].p_details.path.length <= 300)
  assert.equal(clientErrorArea('/portal/orders'), 'portal')
  assert.equal(clientErrorArea('/'), 'home')
  assert.equal(clientErrorArea(null), 'home')
  assert.equal(clientErrorArea('/<script>'), 'other')
})

test('server-side failures (already reported with full detail) and floods raise nothing more', async () => {
  const db = resetWorld()
  const alerts = []
  db.functions.ops_record_alert = (fake, args) => { alerts.push(args); return [{ alert_id: 'a', is_new: false }] }
  assert.equal((await crash({ message: 'boom', path: '/shop', digest: '123456' })).status, 204)
  assert.equal(alerts.length, 0, 'a digest means instrumentation.ts already has it')

  db.functions.rate_limit_take = (fake, args) => args.p_bucket !== 'client-error:ip'
  assert.equal((await crash({ message: 'boom', path: '/shop' })).status, 204)
  db.functions.rate_limit_take = (fake, args) => args.p_bucket !== 'client-error:all'
  assert.equal((await crash({ message: 'boom', path: '/shop' })).status, 204)
  assert.equal(alerts.length, 0, 'past either limit the report is dropped quietly')

  const garbage = await clientError.POST(new Request('https://site.test/api/tracking/client-error', { method: 'POST', body: 'not json' }))
  assert.equal(garbage.status, 204)
})

// ---------------------------------------------------------------------------
// Error pages, search engines and response headers
// ---------------------------------------------------------------------------

test('the site has its own 404, error and last-resort error pages', () => {
  for (const file of ['src/app/not-found.tsx', 'src/app/error.tsx', 'src/app/global-error.tsx']) {
    assert.ok(existsSync(path.join(root, file)), `${file} is missing`)
  }
  const error = readFileSync(path.join(root, 'src/app/error.tsx'), 'utf8')
  assert.match(error, /^'use client'/, 'error boundaries must be client components')
  assert.match(error, /reset/)
  const global = readFileSync(path.join(root, 'src/app/global-error.tsx'), 'utf8')
  assert.match(global, /<html/, 'the last-resort page must bring its own <html>')
  assert.match(global, /<body/)
})

const PRIVATE = /^\/(admin|portal|api|pitch|briefing|present|referral-hq|design-system|email|unsubscribe|lp|r)(\/|$)/

test('the sitemap lists public pages only, and each one exists', () => {
  const entries = sitemap()
  assert.ok(entries.length >= 10)
  for (const entry of entries) {
    const { pathname, origin } = new URL(entry.url)
    assert.equal(origin, 'https://untamedbeverages.com')
    assert.equal(PRIVATE.test(pathname), false, `${pathname} must not be in the sitemap`)
  }
  for (const page of PUBLIC_PAGES) {
    const dir = page.path === '/' ? 'src/app' : path.join('src/app', page.path.replace(/^\/drinks\/[^/]+$/, '/drinks/[slug]'))
    const found = existsSync(path.join(root, dir, 'page.tsx')) || existsSync(path.join(root, 'src/app', page.path, 'page.tsx'))
    assert.ok(found, `${page.path} has no page`)
  }
  assert.equal(new Set(entries.map((e) => e.url)).size, entries.length, 'no duplicates')
})

test('robots.txt points at the sitemap and does not block the pages that need their noindex seen', () => {
  const rules = robots()
  assert.equal(rules.sitemap, 'https://untamedbeverages.com/sitemap.xml')
  const [rule] = rules.rules
  assert.deepEqual(rule.disallow, ['/api/', '/r/'])
  for (const blocked of rule.disallow) {
    assert.equal(/admin|portal/.test(blocked), false, 'a blocked page cannot show crawlers its noindex')
  }
})

test('every response carries the framing, sniffing and referrer headers, and private areas are noindex', async () => {
  const config = (await import('../next.config.ts')).default
  const rules = await config.headers()
  const everywhere = rules.find((rule) => rule.source === '/:path*')
  const header = (name) => everywhere.headers.find((h) => h.key === name)?.value
  assert.equal(header('Content-Security-Policy'), "frame-ancestors 'self'")
  assert.equal(header('X-Frame-Options'), 'SAMEORIGIN')
  assert.equal(header('X-Content-Type-Options'), 'nosniff')
  assert.equal(header('Referrer-Policy'), 'strict-origin-when-cross-origin')
  const noindex = rules.filter((rule) => rule.headers.some((h) => h.key === 'X-Robots-Tag' && /noindex/.test(h.value))).map((rule) => rule.source)
  for (const source of ['/admin/:path*', '/portal/:path*', '/api/:path*', '/pitch/:path*', '/briefing/:path*', '/email/:path*', '/unsubscribe']) {
    assert.ok(noindex.includes(source), `${source} must be noindex`)
  }
  assert.equal(noindex.includes('/:path*'), false, 'public pages stay indexable')
})
