import { createHash, timingSafeEqual } from 'crypto'

/**
 * Shared-secret checks for requests that carry no user session: Vercel Cron,
 * the AccelPay webhooks, the ops endpoints and the video Lambda's callback.
 */

/**
 * Whether this is a deployed build. `next dev` and the test runner are not;
 * every Vercel deployment (production and preview alike, since previews can
 * share the production database) and `next start` are.
 */
export function isDeployedBuild(): boolean {
  return process.env.NODE_ENV === 'production'
}

/** Constant-time comparison. Both sides are hashed first, so length doesn't leak either. */
export function secretsMatch(given: string | null | undefined, expected: string): boolean {
  if (!given) return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export type SecretCheck =
  | { ok: true }
  /** `unconfigured`: the secret is not set on a deployed build, so nothing can be trusted. */
  | { ok: false; reason: 'unconfigured' | 'mismatch' }

/**
 * Checks `given` against the secret in `envName`.
 *
 * When the secret is not configured, a deployed build refuses every request:
 * an endpoint that can credit points or send email must not be open to anyone
 * who finds its URL. Local development (and only that) lets the request
 * through with a warning, so the app runs without every secret filled in.
 */
export function checkSharedSecret(
  given: string | null | undefined,
  envName: string,
  label: string
): SecretCheck {
  const expected = process.env[envName]?.trim()
  if (!expected) {
    if (isDeployedBuild()) {
      console.error(`[${label}] ${envName} is not set; refusing the request. Set it in the deployment's environment.`)
      return { ok: false, reason: 'unconfigured' }
    }
    console.warn(`[${label}] ${envName} is not set; allowing the request because this is not a deployed build.`)
    return { ok: true }
  }
  return secretsMatch(given, expected) ? { ok: true } : { ok: false, reason: 'mismatch' }
}
