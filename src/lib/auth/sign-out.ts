import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Sign out, for certain on this device.
 *
 * `auth.signOut()` first asks the auth server to revoke the session. If that
 * request fails (a dropped connection, a timeout), supabase-js keeps the local
 * session, so the person who clicked "Sign Out" is still signed in and nothing
 * tells them. On a shared computer that is a privacy problem. When the server
 * can't be reached, the session is removed from this browser anyway; it then
 * simply expires on the server.
 */
export async function signOutOfThisDevice(supabase: SupabaseClient): Promise<void> {
  try {
    const { error } = await supabase.auth.signOut()
    if (!error) return
  } catch {
    // fall through to the local sign-out
  }
  try {
    await supabase.auth.signOut({ scope: 'local' })
  } catch {
    // Nothing more can be done from here; the caller still navigates away.
  }
}
