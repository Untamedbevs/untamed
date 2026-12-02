import { createHash, createHmac } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Database-backed rate limits (rate_limit_take, migration 00042). Vercel runs many
 * function instances that share no memory, so the count has to live in the database.
 *
 * Keys are hashed (keyed with IP_HASH_SECRET or CRON_SECRET when set) so the table never
 * holds a raw IP address or email.
 *
 * If the database call errors, the limit is not switched off: each server instance keeps
 * its own count for the same rule until the database answers again (weaker, because
 * instances don't share it, but never unlimited), and staff are alerted once a day. A
 * database hiccup therefore neither blocks real customers nor opens the forms to abuse.
 */

export interface RateLimit {
  /** Name of what is being limited, e.g. 'lead:ip'. */
  bucket: string
  /** Most requests allowed per window. */
  limit: number
  /** Window length in seconds. */
  windowSeconds: number
}

function hashKey(value: string): string {
  const secret = process.env.IP_HASH_SECRET || process.env.CRON_SECRET
  const normalized = value.trim().toLowerCase()
  return secret
    ? createHmac('sha256', secret).update(normalized).digest('hex').slice(0, 32)
    : createHash('sha256').update(normalized).digest('hex').slice(0, 32)
}

/** The visitor's IP address as Vercel reports it, or null when unknown. */
export function clientIp(headers: Headers): string | null {
  const ip = headers.get('x-real-ip') || headers.get('x-forwarded-for')?.split(',')[0]
  const trimmed = ip?.trim()
  return trimmed ? trimmed.slice(0, 64) : null
}

/**
 * Records one request against `rule` for `value` (an IP, email or id). Returns false when
 * the limit is already used up for the current window. A missing value is never limited.
 */
export async function takeRateLimit(rule: RateLimit, value: string | null | undefined): Promise<boolean> {
  if (!value) return true
  const key = hashKey(value)
  try {
    const { data, error } = await createAdminClient().rpc('rate_limit_take', {
      p_bucket: rule.bucket,
      p_key: key,
      p_limit: rule.limit,
      p_window_seconds: rule.windowSeconds,
    })
    if (error) return takeLocally(rule, key, error.message)
    return data !== false
  } catch (err) {
    return takeLocally(rule, key, err instanceof Error ? err.message : String(err))
  }
}

/** This instance's own counts, used only while the database limiter is failing. */
const localHits = new Map<string, number[]>()
const LOCAL_KEYS_MAX = 5000

/** Clears the in-memory fallback counts (tests). */
export function resetLocalRateLimits(): void {
  localHits.clear()
}

function takeLocally(rule: RateLimit, key: string, reason: string): boolean {
  console.error(`[rate-limit] ${rule.bucket} database check failed; counting on this instance instead:`, reason)
  // Lazy import: alerts send email, and this module is imported by the email path.
  void import('@/lib/ops/alerts')
    .then(({ raiseOpsAlert, dayKey }) =>
      raiseOpsAlert({
        kind: 'config',
        severity: 'critical',
        scope: 'rate-limit',
        message: `The shared rate limiter is failing (${reason.slice(0, 160)}). Limits are being counted per server instance, which is weaker. Check that migration 00042 is applied and the database is healthy.`,
        dedupeKey: dayKey('rate-limit-degraded'),
      })
    )
    .catch(() => {})

  const now = Date.now()
  const windowStart = now - rule.windowSeconds * 1000
  const id = `${rule.bucket}:${key}`
  const hits = (localHits.get(id) || []).filter((at) => at > windowStart)
  if (hits.length >= rule.limit) {
    localHits.set(id, hits)
    return false
  }
  hits.push(now)
  if (localHits.size >= LOCAL_KEYS_MAX && !localHits.has(id)) localHits.clear()
  localHits.set(id, hits)
  return true
}

/** Takes every rule in order and stops at the first one that is used up. */
export async function takeRateLimits(checks: Array<[RateLimit, string | null | undefined]>): Promise<boolean> {
  for (const [rule, value] of checks) {
    if (!(await takeRateLimit(rule, value))) return false
  }
  return true
}

const HOUR = 60 * 60
const DAY = 24 * HOUR

/** Limits used across the site, in one place so they are easy to adjust. */
export const RATE_LIMITS = {
  /** Retail lead form: per visitor IP, and per submitted email. */
  leadPerIp: { bucket: 'lead:ip', limit: 10, windowSeconds: HOUR },
  leadPerEmail: { bucket: 'lead:email', limit: 3, windowSeconds: HOUR },
  /** Creator application form. */
  influencerPerIp: { bucket: 'influencer:ip', limit: 5, windowSeconds: HOUR },
  influencerPerEmail: { bucket: 'influencer:email', limit: 3, windowSeconds: DAY },
  /**
   * Sign-in emails sent from one visitor IP, across all addresses. Each address also has its
   * own 5-an-hour cap (send-portal-magic-link.ts). 20 an hour leaves room for a shared office
   * or event Wi-Fi network.
   */
  signInPerIp: { bucket: 'signin:ip', limit: 20, windowSeconds: HOUR },
  /** Large (multipart) uploads started by one member. */
  largeUploadPerMember: { bucket: 'upload:multipart', limit: 30, windowSeconds: HOUR },
  /** Upload slots (presigned URLs) handed to one member: receipts, UGC, hunt proof. */
  uploadSlotsPerMember: { bucket: 'upload:presigned', limit: 120, windowSeconds: HOUR },
  /** Contact form: per visitor IP (the old in-memory limit), and per submitted email. */
  contactPerIp: { bucket: 'contact:ip', limit: 3, windowSeconds: 10 * 60 },
  contactPerEmail: { bucket: 'contact:email', limit: 5, windowSeconds: DAY },
  /**
   * Order attribution posts. A buyer's browser posts once per order, so this
   * only stops someone posting sale ids in bulk to block real buyers' posts.
   */
  orderAttributionPerIp: { bucket: 'attribution:ip', limit: 10, windowSeconds: HOUR },
  /** Referral link clicks recorded from one visitor IP. */
  referralClickPerIp: { bucket: 'referral-click:ip', limit: 60, windowSeconds: HOUR },
  /**
   * Analytics beacons (sessions, page views, events) from one visitor IP. Far
   * above what a household or an office browses in an hour; it only stops a
   * script from filling the analytics tables.
   */
  trackingPerIp: { bucket: 'tracking:ip', limit: 1200, windowSeconds: HOUR },
  /**
   * Store-locator place searches from one visitor IP. Each one is a request to
   * a free public lookup service that blocks heavy users, so a script must not
   * be able to spend the site's allowance. Past the limit the list still
   * loads; only the "closest to you" ordering is skipped.
   */
  locationSearchPerIp: { bucket: 'locator-search:ip', limit: 30, windowSeconds: 10 * 60 },
  /**
   * AccelPay webhook deliveries that carry no secret (only possible while
   * ACCELPAY_WEBHOOK_SECRET is unset). Real deliveries come from AccelPay's
   * few addresses at a few an hour; each one stored is a row, so one address
   * is held to this.
   */
  unverifiedWebhookPerIp: { bucket: 'webhook:unverified:ip', limit: 120, windowSeconds: 10 * 60 },
  /**
   * Of those, the ones one address may have confirmed with AccelPay. The site
   * as a whole may make 60 lookups per ten minutes (lib/shop/verify-sale.ts);
   * this keeps one source from using them all.
   */
  verifySalePerIp: { bucket: 'webhook:verify-sale:ip', limit: 20, windowSeconds: 10 * 60 },
  /** "A page crashed in my browser" reports: per visitor, and for the whole site per day. */
  clientErrorPerIp: { bucket: 'client-error:ip', limit: 10, windowSeconds: HOUR },
  clientErrorAlertsPerDay: { bucket: 'client-error:all', limit: 50, windowSeconds: DAY },
} satisfies Record<string, RateLimit>
