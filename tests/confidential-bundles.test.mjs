// Blocker 1 and 2: confidential data must only be reachable through a server component that checks
// who is asking. These checks read the source, so they fail as soon as someone moves the data back
// into a client file or drops a guard.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const src = path.resolve(import.meta.dirname, '../src')
const read = (rel) => fs.readFileSync(path.join(src, rel), 'utf8')
const isClient = (text) => /^\s*['"]use client['"]/.test(text)

function sourceFiles(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => path.join(dir, f))
}

const CONFIDENTIAL_MODULES = [
  'app/admin/financial/product-procurement/formula-data.ts',
  'app/admin/financial/beverage-estimator/pricing-data.ts',
  'app/admin/financial/competitive-pricing/pricing-data.ts',
  'app/pitch/deck-data.ts',
  'app/pitch/slides.tsx',
  'app/briefing/deck-data.ts',
  'app/briefing/slides.tsx',
]

test('confidential modules are marked server-only (the build then refuses a client import)', () => {
  for (const rel of CONFIDENTIAL_MODULES) {
    const text = read(rel)
    assert.match(text, /^import 'server-only'/, rel)
    assert.equal(isClient(text), false, `${rel} must not be a client module`)
  }
})

test('no client module imports a confidential module at runtime', () => {
  const names = CONFIDENTIAL_MODULES.map((rel) => path.join(src, rel).replace(/\.(ts|tsx)$/, ''))
  for (const file of sourceFiles(src)) {
    const text = fs.readFileSync(file, 'utf8')
    if (!isClient(text)) continue
    for (const match of text.matchAll(/^import\s+(type\s+)?[^'"]*from\s+['"]([^'"]+)['"]/gm)) {
      if (match[1]) continue // `import type` is erased at build time
      const spec = match[2]
      const resolved = spec.startsWith('@/') ? path.join(src, spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(file), spec) : null
      if (resolved) assert.equal(names.includes(resolved), false, `${path.relative(src, file)} imports ${spec}`)
    }
  }
})

test('pages that render confidential admin content check for staff on the server', () => {
  for (const [rel, route] of [
    ['app/admin/financial/product-procurement/page.tsx', '/admin/financial/product-procurement'],
    ['app/admin/financial/beverage-estimator/page.tsx', '/admin/financial/beverage-estimator'],
    ['app/admin/financial/competitive-pricing/page.tsx', '/admin/financial/competitive-pricing'],
    ['app/admin/handbook/page.tsx', '/admin/handbook'],
    ['app/admin/owners/page.tsx', '/admin/owners'],
  ]) {
    const text = read(rel)
    assert.equal(isClient(text), false, `${rel} must be a server component`)
    assert.ok(text.includes(`await requireStaffPage('${route}')`), `${rel} must call requireStaffPage('${route}')`)
    assert.match(text, /export const dynamic = 'force-dynamic'/, `${rel} must never be prerendered`)
  }
})

test('the deck pages check access on the server and are never prerendered', () => {
  for (const rel of ['app/pitch/page.tsx', 'app/briefing/page.tsx']) {
    const text = read(rel)
    assert.equal(isClient(text), false, rel)
    assert.match(text, /await requireDeckAccess\(\)/, rel)
    assert.match(text, /export const dynamic = 'force-dynamic'/, rel)
    assert.match(text, /index: false/, `${rel} keeps noindex`)
    // The access check comes before anything from the deck is rendered.
    assert.ok(text.indexOf('await requireDeckAccess()') < text.indexOf('SLIDES.map'), rel)
  }
})

test('the middleware runs on every admin and deck request', () => {
  const text = read('middleware.ts')
  for (const pattern of ["'/admin/:path*'", "'/pitch/:path*'", "'/briefing/:path*'"]) assert.ok(text.includes(pattern), pattern)
  assert.match(text, /decideAdminRoute\(/)
})

test('every admin API route checks who is calling', () => {
  const dir = path.join(src, 'app/api/admin')
  // runCron checks the cron secret before it runs the job.
  const guard = /resolve(Staff|MemberDataStaff|Admin|MarketingSender)\(|requireSuperAdmin\(|isCronAuthorized\(|runCron\(/
  for (const file of sourceFiles(dir).filter((f) => f.endsWith('route.ts'))) {
    assert.ok(guard.test(fs.readFileSync(file, 'utf8')), `${path.relative(src, file)} has no staff or cron check`)
  }
})
