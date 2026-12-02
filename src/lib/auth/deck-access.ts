/**
 * Access to the confidential decks (/pitch and /briefing).
 *
 * A deck opens for signed-in staff, or for anyone holding a share link:
 * `/pitch?token=<DECK_SHARE_TOKEN>`. The middleware checks the token, sets an
 * httpOnly cookie and redirects to the clean URL, so the token doesn't stay in
 * the address bar, the browser history entry people copy from, or a Referer
 * header. With neither a staff session nor the cookie, the page is a 404.
 *
 * Env:
 *   DECK_SHARE_TOKEN   one token, or several separated by commas (so one
 *                      investor's link can be withdrawn without breaking the
 *                      others). Tokens shorter than 24 characters are ignored.
 *                      Unset means only staff can open the decks.
 *
 * Uses Web Crypto only, because the middleware runs on the edge runtime. All
 * comparisons are constant-time: both sides are hashed first, so neither the
 * length nor the position of a mismatch shows in the timing.
 */

export const DECK_PATHS = ['/pitch', '/briefing']
export const DECK_COOKIE = 'ut_deck_access'
export const DECK_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
export const DECK_TOKEN_PARAM = 'token'
export const MIN_DECK_TOKEN_LENGTH = 24

const COOKIE_LABEL = 'untamed-deck-access:v1'
const encoder = new TextEncoder()

export function isDeckPath(pathname: string): boolean {
  return DECK_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))
}

/** The configured share tokens. Short values are dropped so a weak or placeholder token never opens a deck. */
export function deckShareTokens(raw: string | undefined = process.env.DECK_SHARE_TOKEN): string[] {
  return (raw || '')
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length >= MIN_DECK_TOKEN_LENGTH)
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
}

/** Compares two equal-length digests without stopping at the first difference. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i]
  return difference === 0
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** The configured token `given` equals, or null. Every configured token is compared, in constant time. */
export async function matchDeckShareToken(
  given: string | null | undefined,
  tokens: string[] = deckShareTokens()
): Promise<string | null> {
  if (!given || tokens.length === 0) return null
  const givenHash = await sha256(given)
  let match: string | null = null
  for (const token of tokens) {
    if (sameBytes(givenHash, await sha256(token))) match = token
  }
  return match
}

/**
 * The cookie value for a share token: an HMAC keyed by the token, so the
 * cookie never holds the token itself and stops working when the token is
 * removed from DECK_SHARE_TOKEN.
 */
export async function deckCookieValue(token: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(COOKIE_LABEL))))
}

/** Whether a cookie value was issued for a token that is still configured. */
export async function isValidDeckCookie(
  value: string | null | undefined,
  tokens: string[] = deckShareTokens()
): Promise<boolean> {
  if (!value || tokens.length === 0) return false
  const givenHash = await sha256(value)
  let valid = false
  for (const token of tokens) {
    if (sameBytes(givenHash, await sha256(await deckCookieValue(token)))) valid = true
  }
  return valid
}
