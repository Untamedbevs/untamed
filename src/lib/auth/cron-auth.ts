import { isDeployedBuild, secretsMatch } from '@/lib/auth/shared-secret'

/**
 * How a call to a scheduled job is treated.
 *
 *   secret  CRON_SECRET is set and the call carries it (Vercel Cron sends
 *           `Authorization: Bearer <CRON_SECRET>`). The normal case.
 *   denied  CRON_SECRET is set and the call does not carry it. Refused.
 *   open    CRON_SECRET is not set on a deployed build. The call is not
 *           trusted, but refusing every call would stop email sending and
 *           order reconciling. So the job may still run, only when it is due:
 *           the database decides that from its last successful run and the
 *           job's minimum interval (lib/ops/cron.ts). An extra call is a
 *           no-op, so nobody can make a job run more often than scheduled.
 *           The health check reports this state so it does not go unnoticed.
 *   local   CRON_SECRET is not set and this is not a deployed build (`next
 *           dev`, tests): allowed, so the app runs without every secret.
 */
export type CronAccess = 'secret' | 'denied' | 'open' | 'local'

export function cronSecretConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CRON_SECRET?.trim())
}

/** Compares the bearer token in constant time when a secret is configured. */
export function cronAccess(request: Request): CronAccess {
  const expected = process.env.CRON_SECRET?.trim()
  if (!expected) return isDeployedBuild() ? 'open' : 'local'
  const header = request.headers.get('authorization') ?? ''
  const given = /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '') : null
  return secretsMatch(given, expected) ? 'secret' : 'denied'
}

/** True only for a call that carries the configured secret (or local development). */
export function isCronAuthorized(request: Request, _label?: string): boolean {
  const access = cronAccess(request)
  return access === 'secret' || access === 'local'
}
