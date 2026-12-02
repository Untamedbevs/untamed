import type { SupabaseClient } from '@supabase/supabase-js'

/** The parts of a browser sign-out touches; replaceable for tests. */
export interface BrowserSession {
  document?: { cookie: string }
  storage?: { readonly length: number; key(index: number): string | null; removeItem(key: string): void }
}

function thisBrowser(): BrowserSession {
  const session: BrowserSession = {}
  if (typeof document !== 'undefined') session.document = document
  try {
    if (typeof localStorage !== 'undefined') session.storage = localStorage
  } catch {
    // Storage blocked: nothing kept there either.
  }
  return session
}

/** Supabase's own session keys: sb-<project>-auth-token, its numbered chunks and its code verifier. */
const SESSION_KEY = /^sb-[^=;\s]+-auth-token(?:\.\d+|-code-verifier)?$/

/**
 * Remove Supabase's session from this browser: its cookies (where
 * @supabase/ssr keeps it) and any copy in local storage. Nothing else.
 */
export function clearBrowserSession(browser: BrowserSession = thisBrowser()): void {
  const doc = browser.document
  if (doc) {
    for (const part of doc.cookie.split(';')) {
      const name = part.split('=')[0]?.trim()
      if (name && SESSION_KEY.test(name)) doc.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax`
    }
  }
  const storage = browser.storage
  if (storage) {
    try {
      const keys: string[] = []
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i)
        if (key && SESSION_KEY.test(key)) keys.push(key)
      }
      for (const key of keys) storage.removeItem(key)
    } catch {
      // Storage blocked: nothing kept there either.
    }
  }
}

/**
 * Sign out, for certain on this device.
 *
 * `auth.signOut()` first asks the auth server to revoke the session. If that
 * request fails (a dropped connection, a timeout, a 5xx), supabase-js keeps
 * the local session, and it does the same for a local-only sign-out, so the
 * person who clicked "Sign Out" is still signed in and nothing tells them. On
 * a shared computer that is a privacy problem. When the server can't be
 * reached, the session is removed from this browser directly; it then simply
 * expires on the server.
 */
export async function signOutOfThisDevice(supabase: SupabaseClient, browser?: BrowserSession): Promise<void> {
  try {
    const { error } = await supabase.auth.signOut()
    if (!error) return
  } catch {
    // fall through to the local sign-out
  }
  try {
    await supabase.auth.signOut({ scope: 'local' })
  } catch {
    // cleared below either way
  }
  clearBrowserSession(browser)
}
