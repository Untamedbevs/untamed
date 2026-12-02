// The age gate, the hand-off to the cart, and signing out.
import test from 'node:test'
import assert from 'node:assert/strict'

const { signOutOfThisDevice } = await import('@/lib/auth/sign-out')
const { waitForCartContents } = await import('@/lib/shop/accelpay')
const { readFileSync } = await import('node:fs')
const path = await import('node:path')
const root = path.resolve(import.meta.dirname, '..')
const { AGE_GATE_PREFLIGHT, AGE_VERIFIED_KEY } = await import('@/lib/age-gate')

// ---------------------------------------------------------------------------
// Age gate and cart hand-off
// ---------------------------------------------------------------------------

test('the age-gate preflight never throws when the browser refuses storage', () => {
  const run = (storage) => {
    const attributes = []
    const document = { documentElement: { setAttribute: (name) => attributes.push(name) } }
    new Function('localStorage', 'document', AGE_GATE_PREFLIGHT)(storage, document)
    return attributes
  }
  assert.deepEqual(run({ getItem: (key) => (key === AGE_VERIFIED_KEY ? 'true' : null) }), ['data-age-verified'])
  assert.deepEqual(run({ getItem: () => null }), [])
  assert.deepEqual(run({ getItem: () => { throw new Error('SecurityError') } }), [], 'blocked storage means "ask", not a crash')
})

/** A page with AccelPay's cart frame, whose messages the test sends. */
function cartPage() {
  const listeners = new Set()
  const frameWindow = {}
  const iframe = { src: 'https://cart.accelpay.test/cart?brand=1', contentWindow: frameWindow }
  const previous = { window: globalThis.window, document: globalThis.document }
  globalThis.document = { getElementById: (id) => (id === 'accelpay-iframe' ? iframe : null) }
  globalThis.window = {
    addEventListener: (type, fn) => type === 'message' && listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
  }
  return {
    frameWindow,
    listeners,
    post: (data, { origin = 'https://cart.accelpay.test', source = frameWindow } = {}) => {
      for (const fn of [...listeners]) fn({ data, origin, source })
    },
    restore: () => Object.assign(globalThis, previous),
  }
}

test('R8: boxes are only "in your cart" once the cart frame itself says it holds them', async () => {
  const page = cartPage()
  try {
    const silent = waitForCartContents(200)
    page.post({ action: 'bc-update', value: 4 }, { origin: 'https://evil.test' })
    page.post({ action: 'bc-update', value: 4 }, { source: {} })
    page.post({ action: 'bc-update', value: 0 })
    assert.equal(await silent, false, 'another page, another frame, or an empty cart does not count')
    assert.equal(page.listeners.size, 0, 'and it stops listening')

    const confirmed = waitForCartContents(2000)
    page.post({ action: 'bc-update', value: 4 })
    assert.equal(await confirmed, true)
    const added = waitForCartContents(2000)
    page.post({ action: 'bc-add-item', value: { listingId: 'x' } })
    assert.equal(await added, true)
  } finally {
    page.restore()
  }
})

test('R8, R9: Pick Your Four keeps main\'s wording, and the cart link claims nothing before the cart confirms', () => {
  const source = readFileSync(path.join(root, 'src/app/lp/pick-your-four/PickYourFour.tsx'), 'utf8')
  assert.doesNotMatch(source, /couldn&apos;t open the cart|Reload and try again|cartFailed|Still stuck/, 'no banner of our own')
  const arrival = source.slice(source.indexOf("params.get('items')"), source.indexOf("params.get('items')") + 1200)
  assert.match(arrival, /waitForCartContents\(/, 'the cart-link arrival waits for the cart')
  assert.doesNotMatch(arrival.slice(0, arrival.indexOf('waitForCartContents')), /setJustAdded\(/, 'and does not claim the boxes before it')
})
// ---------------------------------------------------------------------------
// Signing out
// ---------------------------------------------------------------------------

/** A browser's cookie jar and storage, as document.cookie and localStorage see them. */
function fakeBrowser(cookies, stored = {}) {
  const jar = new Map(Object.entries(cookies))
  const items = new Map(Object.entries(stored))
  return {
    jar,
    items,
    document: {
      get cookie() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      set cookie(value) {
        const [pair, ...attrs] = value.split(';')
        const name = pair.split('=')[0].trim()
        if (attrs.some((a) => /max-age=0/i.test(a.trim()))) jar.delete(name)
        else jar.set(name, pair.slice(pair.indexOf('=') + 1))
      },
    },
    storage: { get length() { return items.size }, key: (i) => [...items.keys()][i] ?? null, removeItem: (k) => items.delete(k) },
  }
}

test('R14: when the sign-in service is down, Sign Out still removes the session from this browser', async () => {
  const browser = fakeBrowser(
    { 'sb-abcd-auth-token.0': 'part1', 'sb-abcd-auth-token.1': 'part2', 'sb-abcd-auth-token-code-verifier': 'v', 'age-verified': 'true', _ga: 'x' },
    { 'sb-abcd-auth-token': '{}', 'untamed-cart': '[]' }
  )
  // supabase-js answers a 503 with an error and keeps the session, even for a local sign-out.
  const down = { auth: { signOut: async () => ({ error: { status: 503, message: 'upstream unavailable' } }) } }
  await signOutOfThisDevice(down, browser)
  assert.deepEqual([...browser.jar.keys()].sort(), ['_ga', 'age-verified'], 'every session cookie is gone; nothing else is touched')
  assert.deepEqual([...browser.items.keys()], ['untamed-cart'])

  const fine = fakeBrowser({ 'sb-abcd-auth-token': 'x' })
  await signOutOfThisDevice({ auth: { signOut: async () => ({ error: null }) } }, fine)
  assert.ok(fine.jar.has('sb-abcd-auth-token'), 'a normal sign-out is left to supabase-js')
})

test('sign-out still clears this device when the sign-in service cannot be reached', async () => {
  const calls = []
  const offline = { auth: { signOut: async (options) => { calls.push(options?.scope ?? 'global'); if (!options) throw new TypeError('Failed to fetch') } } }
  await signOutOfThisDevice(offline)
  assert.deepEqual(calls, ['global', 'local'])

  const refused = []
  const rejecting = { auth: { signOut: async (options) => { refused.push(options?.scope ?? 'global'); return { error: options ? null : { message: 'session missing' } } } } }
  await signOutOfThisDevice(rejecting)
  assert.deepEqual(refused, ['global', 'local'])

  const normal = []
  await signOutOfThisDevice({ auth: { signOut: async (options) => { normal.push(options?.scope ?? 'global'); return { error: null } } } })
  assert.deepEqual(normal, ['global'], 'a normal sign-out is one call')
})
