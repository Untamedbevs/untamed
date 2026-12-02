// Blocker 1: a signed-in customer must never reach an admin page. decideAdminRoute is the whole
// decision the middleware makes for /admin and everything under it.
import test from 'node:test'
import assert from 'node:assert/strict'

const { decideAdminRoute, canOpenAdminPath } = await import('@/lib/auth/admin-access')

const allow = { action: 'allow' }
const to = (path) => ({ action: 'redirect', to: path })
const staff = (role, is_active = true) => ({ role, is_active })

test('a visitor with no session is sent to the admin login', () => {
  for (const pathname of ['/admin', '/admin/loyalty', '/admin/financial/product-procurement', '/admin/handbook']) {
    assert.deepEqual(decideAdminRoute({ pathname, signedIn: false, staff: null }), to('/admin/login'), pathname)
  }
})

test('a signed-in customer (no staff row) is sent to the portal, never into the admin', () => {
  for (const pathname of ['/admin', '/admin/loyalty', '/admin/financial/product-procurement', '/admin/owners', '/admin/staff']) {
    assert.deepEqual(decideAdminRoute({ pathname, signedIn: true, staff: null }), to('/portal'), pathname)
  }
})

test('a deactivated staff member is treated as a customer', () => {
  assert.deepEqual(decideAdminRoute({ pathname: '/admin', signedIn: true, staff: staff('admin', false) }), to('/portal'))
  assert.deepEqual(decideAdminRoute({ pathname: '/admin', signedIn: true, staff: staff('super_admin', null) }), to('/portal'))
})

test('the login page never loops: customers stay on it, staff skip it', () => {
  assert.deepEqual(decideAdminRoute({ pathname: '/admin/login', signedIn: false, staff: null }), allow)
  assert.deepEqual(decideAdminRoute({ pathname: '/admin/login', signedIn: true, staff: null }), allow)
  assert.deepEqual(decideAdminRoute({ pathname: '/admin/login', signedIn: true, staff: staff('admin', false) }), allow)
  assert.deepEqual(decideAdminRoute({ pathname: '/admin/login', signedIn: true, staff: staff('admin') }), to('/admin'))
  // And the page a customer is redirected to is outside /admin, so the gate does not see it again.
  assert.equal(decideAdminRoute({ pathname: '/admin', signedIn: true, staff: null }).to.startsWith('/admin'), false)
})

test('active staff open the admin', () => {
  for (const role of ['super_admin', 'admin', 'contractor_full', 'contractor_limited']) {
    assert.deepEqual(decideAdminRoute({ pathname: '/admin', signedIn: true, staff: staff(role) }), allow, role)
    assert.deepEqual(decideAdminRoute({ pathname: '/admin/media', signedIn: true, staff: staff(role) }), allow, role)
  }
})

test('limited contractors are kept out of member data and the financial tools', () => {
  for (const pathname of [
    '/admin/loyalty', '/admin/orders', '/admin/ugc', '/admin/ugc/123', '/admin/contact',
    '/admin/financial', '/admin/financial/product-procurement', '/admin/financial/competitive-pricing',
    '/admin/crm/contacts', '/admin/crm/contacts/abc', '/admin/crm/outreach', '/admin/crm/email/settings',
  ]) {
    assert.equal(canOpenAdminPath('contractor_limited', pathname), false, pathname)
    assert.deepEqual(decideAdminRoute({ pathname, signedIn: true, staff: staff('contractor_limited') }), to('/admin'), pathname)
    assert.equal(canOpenAdminPath('contractor_full', pathname), true, pathname)
  }
  // A page that only shares a prefix is not caught by mistake.
  assert.equal(canOpenAdminPath('contractor_limited', '/admin/crm/email'), true)
  assert.equal(canOpenAdminPath('contractor_limited', '/admin/crm/blast'), true)
})

test('admin-only and super-admin-only pages follow the sidebar', () => {
  for (const pathname of ['/admin/view-as', '/admin/rewards', '/admin/system']) {
    assert.equal(canOpenAdminPath('contractor_full', pathname), false, pathname)
    assert.equal(canOpenAdminPath('admin', pathname), true, pathname)
  }
  for (const pathname of ['/admin/staff', '/admin/fonts']) {
    assert.equal(canOpenAdminPath('admin', pathname), false, pathname)
    assert.equal(canOpenAdminPath('contractor_full', pathname), false, pathname)
    assert.equal(canOpenAdminPath('super_admin', pathname), true, pathname)
  }
  assert.equal(canOpenAdminPath(undefined, '/admin'), false)
  assert.equal(canOpenAdminPath('', '/admin'), false)
})

test('R19: limited staff keep the Retail Leads group for the tabs they may open; only the Workbench tab is hidden', async () => {
  const { readFileSync } = await import('node:fs')
  const path = await import('node:path')
  // The pages: the workbench (leads) is closed to them, the tools under it are not.
  assert.equal(canOpenAdminPath('contractor_limited', '/admin/retail'), false)
  for (const page of ['/admin/retail/locations', '/admin/retail/performance']) {
    assert.equal(canOpenAdminPath('contractor_limited', page), true, page)
  }
  // The sidebar (a client layout the test loader cannot run): a group is kept while any of its
  // tabs is allowed, after the tabs are filtered, instead of being dropped with its own page.
  const layout = readFileSync(path.resolve(import.meta.dirname, '../src/app/admin/layout.tsx'), 'utf8')
  const body = layout.slice(layout.indexOf('function getNavItems'), layout.indexOf('function isCurrent'))
  assert.match(body, /\.filter\(\(c\) => allowed\(c\.href\)\)[\s\S]*\.filter\(\(item\) => allowed\(item\.href\) \|\| !!item\.children\?\.length\)/)
})
