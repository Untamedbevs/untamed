// The error pages, robots.txt, the headers sent with every response, and the alert raised when a
// page crashes in a visitor's browser.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { resetWorld, jsonRequest } from './world.mjs'

const root = path.resolve(import.meta.dirname, '..')
const { clientErrorArea } = await import('@/lib/ops/client-error')
const clientError = await import('@/app/api/tracking/client-error/route')
const { default: robots } = await import('@/app/robots')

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

test('R9: a failed page shows the framework\'s own screen, as on main, and still reports itself', () => {
  assert.equal(existsSync(path.join(root, 'src/app/error.tsx')), false, 'no page-level error screen of our own')
  const source = readFileSync(path.join(root, 'src/app/global-error.tsx'), 'utf8')
  assert.match(source, /^'use client'/, 'error boundaries must be client components')
  assert.match(source, /from 'next\/dist\/client\/components\/builtin\/global-error'/, 'renders Next\'s default screen')
  assert.match(source, /reportClientError\(error/)
  assert.doesNotMatch(source, /<(p|h\d|button|div|main|html|body)\b|Something went wrong|Try again/, 'no wording or layout of its own')
  assert.ok(existsSync(path.join(root, 'node_modules/next/dist/client/components/builtin/global-error.js')), 'the default screen exists in this Next version')
})

test('pages, copy and search listings the client decides are not added by this branch', () => {
  for (const file of ['src/app/not-found.tsx', 'src/app/sitemap.ts']) {
    assert.equal(existsSync(path.join(root, file)), false, `${file} is the client's to add`)
  }
})

test('robots.txt blocks only the API and QR short links, so private pages can show crawlers their noindex', () => {
  const rules = robots()
  assert.equal(rules.sitemap, undefined)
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
