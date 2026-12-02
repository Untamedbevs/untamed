import { checkSharedSecret } from '@/lib/auth/shared-secret'

/**
 * Checks `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends exactly
 * that), in constant time.
 *
 * On a deployed build with CRON_SECRET unset, every request is refused: the
 * cron routes send email, credit points and publish posts, so they must never
 * be open to anyone who finds the URL. Local development allows the request
 * with a warning.
 */
export function isCronAuthorized(request: Request, label: string): boolean {
  const header = request.headers.get('authorization') ?? ''
  const given = /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '') : null
  return checkSharedSecret(given, 'CRON_SECRET', label).ok
}
