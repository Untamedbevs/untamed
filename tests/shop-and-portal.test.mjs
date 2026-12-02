// The age gate, the hand-off to the cart, and signing out.
import test from 'node:test'
import assert from 'node:assert/strict'

const { signOutOfThisDevice } = await import('@/lib/auth/sign-out')
const { isCartLoaded, waitForCart } = await import('@/lib/shop/accelpay')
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

test('the shop only claims "in your cart" once the cart has really loaded', async () => {
  const previous = globalThis.window
  try {
    globalThis.window = undefined
    assert.equal(isCartLoaded(), false, 'on the server there is no cart')
    const fakeDocument = { getElementById: () => null }
    globalThis.window = { document: fakeDocument }
    globalThis.document = fakeDocument
    assert.equal(isCartLoaded(), false)
    const started = Date.now()
    assert.equal(await waitForCart(300), false, 'gives up, so the page can say the cart did not open')
    assert.ok(Date.now() - started >= 250)
    fakeDocument.getElementById = (id) => (id === 'accelpay-iframe' ? {} : null)
    assert.equal(await waitForCart(300), true)
  } finally {
    globalThis.window = previous
    delete globalThis.document
  }
})
// ---------------------------------------------------------------------------
// Signing out
// ---------------------------------------------------------------------------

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
