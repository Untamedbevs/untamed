import 'server-only'
import { cookies } from 'next/headers'
import { notFound } from 'next/navigation'
import { DECK_COOKIE, isValidDeckCookie } from '@/lib/auth/deck-access'
import { resolveStaff } from '@/lib/auth/resolve-staff'

/**
 * Lets the request through when it comes from signed-in staff or carries the
 * cookie a valid share link sets (the middleware exchanges `?token=` for it).
 * Anyone else gets the site's 404, the same as a page that doesn't exist.
 *
 * Called by the deck pages before they render anything, so the deck's content
 * is only ever produced for someone allowed to see it.
 */
export async function requireDeckAccess(): Promise<void> {
  const jar = await cookies()
  if (await isValidDeckCookie(jar.get(DECK_COOKIE)?.value)) return
  if (await resolveStaff()) return
  notFound()
}
