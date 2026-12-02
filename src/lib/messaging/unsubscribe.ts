/**
 * Signed email links: unsubscribe and permission-confirm tokens.
 *
 * Tokens are HMAC-SHA256 signed so they can't be guessed or modified, and
 * encoded as base64url for safe inclusion in URLs and headers.
 *
 * Signing key (see linkSigningKeys):
 *   LINK_SIGNING_SECRET            signs new links. Until it is set, CRON_SECRET
 *                                  signs them, as it always has.
 *   LINK_SIGNING_SECRETS_PREVIOUS  comma-separated keys that still verify.
 *   CRON_SECRET                    always still verifies, so every link already
 *                                  sent keeps working.
 *   (derived)                      with neither secret set, a key derived from
 *                                  SUPABASE_SERVICE_ROLE_KEY signs them, so
 *                                  sign-up and unsubscribe emails still go out.
 *                                  It always verifies too.
 * Unsubscribe links never expire, so a key that signed real email must stay in
 * one of those for as long as that email exists. To rotate CRON_SECRET, first
 * copy its current value into LINK_SIGNING_SECRETS_PREVIOUS. Links signed with
 * the derived key stop working if the service role key is rotated.
 *
 * Unsubscribe payload: { e: email, c: campaignId|null, v: 1 }  (never expires;
 *   recipients may unsubscribe months later, and links already sent must work)
 * Confirm payload:     { e, c, a: 'consumer'|'trade', x: expiresAtUnix, v: 1 }
 *
 * Confirm tokens are signed over a 'confirm:' prefix, so neither kind of token
 * can be replayed as the other.
 */

import { createHmac, timingSafeEqual } from 'crypto'

interface UnsubscribePayload {
  e: string
  c?: string | null
  v: 1
}

export interface ConfirmPayload {
  e: string
  c: string | null
  a: 'consumer' | 'trade'
  x: number
  v: 1
}

/** Permission-request links stay valid for 90 days. */
const CONFIRM_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60

/**
 * A signing key for a deploy with neither secret set: an HMAC of a fixed label
 * under SUPABASE_SERVICE_ROLE_KEY, which every deploy has. It is not the
 * service key and does not reveal it. Empty when there is no service key.
 */
function derivedLinkKey(): string {
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  if (!service) return ''
  return createHmac('sha256', service).update('untamed:email-link-signing:v1').digest('base64url')
}

/** The key new links are signed with, and every key a link may have been signed with. */
export function linkSigningKeys(): { signing: string; verifying: string[] } {
  const clean = (value: string | undefined) => value?.trim() || ''
  const current = clean(process.env.LINK_SIGNING_SECRET)
  const cron = clean(process.env.CRON_SECRET)
  const derived = derivedLinkKey()
  const previous = (process.env.LINK_SIGNING_SECRETS_PREVIOUS || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean)
  const signing = current || cron || derived
  if (!signing) {
    throw new Error('LINK_SIGNING_SECRET (or CRON_SECRET) is required for email link signing')
  }
  return { signing, verifying: [...new Set([signing, ...previous, cron, derived].filter(Boolean))] }
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecode(s: string): Buffer {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - (s.length % 4)) % 4)
  return Buffer.from(padded, 'base64')
}

function hmac(payload: string, key: string): string {
  return base64UrlEncode(createHmac('sha256', key).update(payload).digest())
}

function sign(payload: object, prefix: string): string {
  const body = base64UrlEncode(Buffer.from(JSON.stringify(payload)))
  return `${body}.${hmac(prefix + body, linkSigningKeys().signing)}`
}

function verify(token: string, prefix: string): Record<string, unknown> | null {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 2) return null

  const [body, sig] = parts
  try {
    // Every key is tried, without stopping at the first match.
    const given = Buffer.from(sig)
    let valid = false
    for (const key of linkSigningKeys().verifying) {
      const expected = Buffer.from(hmac(prefix + body, key))
      if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true
    }
    if (!valid) return null
  } catch {
    return null
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(body).toString('utf-8'))
    if (!parsed || typeof parsed !== 'object' || typeof parsed.e !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Create an unsubscribe token for the given email + optional campaign.
 * Tokens do not expire (recipients may unsubscribe months later).
 */
export function signUnsubscribeToken(email: string, campaignId?: string | null): string {
  const payload: UnsubscribePayload = {
    e: email.toLowerCase().trim(),
    c: campaignId || null,
    v: 1,
  }
  return sign(payload, '')
}

export function verifyUnsubscribeToken(token: string): UnsubscribePayload | null {
  return verify(token, '') as UnsubscribePayload | null
}

export function signConfirmToken(
  email: string,
  campaignId: string | null,
  audience: 'consumer' | 'trade'
): string {
  const payload: ConfirmPayload = {
    e: email.toLowerCase().trim(),
    c: campaignId,
    a: audience,
    x: Math.floor(Date.now() / 1000) + CONFIRM_TOKEN_TTL_SECONDS,
    v: 1,
  }
  return sign(payload, 'confirm:')
}

export type ConfirmTokenResult =
  | { ok: true; payload: ConfirmPayload }
  | { ok: false; reason: 'invalid' | 'expired' }

export function verifyConfirmToken(token: string): ConfirmTokenResult {
  const parsed = verify(token, 'confirm:')
  if (!parsed || (parsed.a !== 'consumer' && parsed.a !== 'trade') || typeof parsed.x !== 'number') {
    return { ok: false, reason: 'invalid' }
  }
  if (parsed.x < Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired' }
  return { ok: true, payload: parsed as unknown as ConfirmPayload }
}

/** "jane@example.com" -> "j***@example.com", for showing on public pages. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@')
  if (!domain) return '***'
  return `${local.slice(0, 1)}***@${domain}`
}

function resolveOrigin(siteOrigin?: string): string {
  return (siteOrigin || process.env.NEXT_PUBLIC_SITE_URL || 'https://untamedbeverages.com').replace(
    /\/$/,
    ''
  )
}

/**
 * Public unsubscribe page URL for a recipient (the link in the email footer).
 * The page asks for a click to confirm, so mail scanners that open links
 * don't unsubscribe anyone.
 */
export function buildUnsubscribeUrl(
  email: string,
  campaignId?: string | null,
  siteOrigin?: string
): string {
  const token = signUnsubscribeToken(email, campaignId)
  return `${resolveOrigin(siteOrigin)}/unsubscribe?t=${encodeURIComponent(token)}`
}

export function buildConfirmUrl(
  email: string,
  campaignId: string | null,
  audience: 'consumer' | 'trade',
  siteOrigin?: string
): string {
  const origin = resolveOrigin(siteOrigin)
  const token = signConfirmToken(email, campaignId, audience)
  return `${origin}/email/confirm?t=${encodeURIComponent(token)}`
}

/** How long a preferences link works. A new one is one click away on the page. */
const MANAGE_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60

/**
 * Preference-center token: identifies the recipient on /email/preferences.
 * Signed over a 'manage:' prefix.
 *
 * Unlike an unsubscribe link (which must keep working, and can only ever
 * remove someone), this one can add subscriptions and change a birthday, so
 * it expires after 30 days. Tokens made before expiry existed carry no
 * expiry date and are no longer accepted; the page offers a fresh link.
 */
export function signManageToken(email: string): string {
  return sign(
    { e: email.toLowerCase().trim(), x: Math.floor(Date.now() / 1000) + MANAGE_TOKEN_TTL_SECONDS, v: 2 },
    'manage:'
  )
}

export function verifyManageToken(token: string): { e: string } | null {
  const parsed = verify(token, 'manage:')
  if (!parsed || typeof parsed.x !== 'number') return null
  if (parsed.x < Math.floor(Date.now() / 1000)) return null
  return { e: String(parsed.e) }
}

export function buildPreferencesUrl(email: string, siteOrigin?: string): string {
  const origin = resolveOrigin(siteOrigin)
  return `${origin}/email/preferences?t=${encodeURIComponent(signManageToken(email))}`
}

/**
 * Build the RFC 8058 / 2369 List-Unsubscribe headers for an email.
 *
 * Returns:
 * - `List-Unsubscribe`: `<https://.../api/unsubscribe?t=...>, <mailto:unsubscribe@...>`
 * - `List-Unsubscribe-Post`: `List-Unsubscribe=One-Click` (Gmail/Yahoo one-click)
 *
 * The HTTPS target accepts the one-click POST directly. The mailto fallback
 * goes to `unsubscribe@untamedbeverages.com`, which the Gmail sync processes
 * automatically once configured (see docs/email/gmail-and-outreach.md).
 */
export function buildListUnsubscribeHeaders(
  email: string,
  campaignId?: string | null,
  siteOrigin?: string
): { 'List-Unsubscribe': string; 'List-Unsubscribe-Post': string } {
  const token = signUnsubscribeToken(email, campaignId)
  const url = `${resolveOrigin(siteOrigin)}/api/unsubscribe?t=${encodeURIComponent(token)}`
  const mailto = `unsubscribe@untamedbeverages.com?subject=${encodeURIComponent(
    `unsubscribe ${email}`
  )}`
  return {
    'List-Unsubscribe': `<${url}>, <mailto:${mailto}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  }
}
