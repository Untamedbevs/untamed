/**
 * Posting a public form from the browser.
 *
 * Every form used to do this by hand, and each got two cases wrong: a dropped
 * connection showed the browser's own text ("Failed to fetch", "Load failed"),
 * and an error page that wasn't JSON (a gateway timeout, for example) showed
 * "Unexpected token '<'". A visitor can do nothing with either.
 *
 * This helper has no wording of its own. Each form passes the message it has
 * always shown when something goes wrong, and that is what appears in both of
 * those cases. When the server sends its own message, that is shown, as before.
 */

export type FormPostResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string }

export interface FormMessages {
  /** Shown when the server answers with an error but no message of its own. */
  fallbackError: string
  /** Shown when the server could not be reached. Defaults to `fallbackError`. */
  offlineError?: string
}

/** The message to show for a failed response: the server's own, when it sent one. */
export function formErrorMessage(body: unknown, fallback: string): string {
  const sent = body && typeof body === 'object' ? (body as { error?: unknown }).error : null
  return typeof sent === 'string' && sent.trim() ? sent.trim() : fallback
}

/**
 * POST JSON and always come back with either the parsed answer or a message
 * fit to show. Never throws.
 */
export async function postForm<T = Record<string, unknown>>(
  url: string,
  payload: unknown,
  messages: FormMessages,
  fetchImpl: typeof fetch = fetch
): Promise<FormPostResult<T>> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    return { ok: false, status: 0, error: messages.offlineError ?? messages.fallbackError }
  }

  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    return { ok: false, status: res.status, error: formErrorMessage(body, messages.fallbackError) }
  }
  return { ok: true, status: res.status, data: (body ?? {}) as T }
}
