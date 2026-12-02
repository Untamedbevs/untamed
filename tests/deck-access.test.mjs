// Blocker 2: /pitch and /briefing open only for staff or a valid share link.
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  deckShareTokens, matchDeckShareToken, deckCookieValue, isValidDeckCookie, isDeckPath, MIN_DECK_TOKEN_LENGTH,
} = await import('@/lib/auth/deck-access')

const TOKEN = 'share-token-for-investors-0123456789'
const OTHER = 'second-share-token-abcdefghijklmnop'

test('only the deck paths are deck paths', () => {
  for (const p of ['/pitch', '/pitch/', '/pitch/anything', '/briefing']) assert.equal(isDeckPath(p), true, p)
  for (const p of ['/', '/pitchfork', '/briefings', '/present', '/admin']) assert.equal(isDeckPath(p), false, p)
})

test('short, blank and unset tokens are never accepted', async () => {
  assert.deepEqual(deckShareTokens(undefined), [])
  assert.deepEqual(deckShareTokens(''), [])
  assert.deepEqual(deckShareTokens('short, ,x'), [])
  assert.equal(MIN_DECK_TOKEN_LENGTH >= 24, true)
  assert.equal(await matchDeckShareToken('', []), null)
  assert.equal(await matchDeckShareToken('anything', []), null)
  // An empty configured value must not match an empty or missing ?token=.
  assert.equal(await matchDeckShareToken('', deckShareTokens('')), null)
  assert.equal(await matchDeckShareToken(null, [TOKEN]), null)
})

test('a share token matches exactly, and any configured token works', async () => {
  const tokens = deckShareTokens(` ${TOKEN} , ${OTHER} `)
  assert.deepEqual(tokens, [TOKEN, OTHER])
  assert.equal(await matchDeckShareToken(TOKEN, tokens), TOKEN)
  assert.equal(await matchDeckShareToken(OTHER, tokens), OTHER)
  assert.equal(await matchDeckShareToken(TOKEN.slice(0, -1), tokens), null)
  assert.equal(await matchDeckShareToken(TOKEN + 'x', tokens), null)
  assert.equal(await matchDeckShareToken(TOKEN.toUpperCase(), tokens), null)
})

test('the cookie is derived from the token, not the token itself', async () => {
  const cookie = await deckCookieValue(TOKEN)
  assert.match(cookie, /^[0-9a-f]{64}$/)
  assert.equal(cookie.includes(TOKEN), false)
  assert.equal(await isValidDeckCookie(cookie, [TOKEN]), true)
  assert.equal(await isValidDeckCookie(cookie, [OTHER, TOKEN]), true)
})

test('a cookie stops working when its token is withdrawn, and forged cookies fail', async () => {
  const cookie = await deckCookieValue(TOKEN)
  assert.equal(await isValidDeckCookie(cookie, [OTHER]), false)
  assert.equal(await isValidDeckCookie(cookie, []), false)
  assert.equal(await isValidDeckCookie(TOKEN, [TOKEN]), false, 'the raw token is not a cookie')
  assert.equal(await isValidDeckCookie('', [TOKEN]), false)
  assert.equal(await isValidDeckCookie(undefined, [TOKEN]), false)
  assert.equal(await isValidDeckCookie(cookie.replace(/.$/, (c) => (c === '0' ? '1' : '0')), [TOKEN]), false)
})
