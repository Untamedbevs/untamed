/**
 * Posting a public form from the browser.
 *
 * Every form used to do this by hand, and each got two cases wrong: a dropped
 * connection showed the browser's own text ("Failed to fetch", "Load failed"),
 * and an error page that wasn't JSON (a gateway timeout, for example) showed
 * "Unexpected token '<'". A visitor can do nothing with either. Here both
 * become a sentence that says what happened and what to do next.
 */

export const OFFLINE_MESSAGE = "We couldn't reach the server. Check your connection and try again."
export const GENERIC_FORM_ERROR = 'Something went wrong on our side. Please try again in a minute.'

export type FormPostResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string }

/** The message to show for a failed response: the server's own, when it sent one. */
export function formErrorMessage(status: number, body: unknown, fallback = GENERIC_FORM_ERROR): string {
  const sent = body && typeof body === 'object' ? (body as { error?: unknown }).error : null
  if (typeof sent === 'string' && sent.trim()) return sent.trim()
  if (status === 429) return 'Too many attempts from here. Please wait a few minutes and try again.'
  if (status === 413) return 'That was too large to send. Shorten it and try again.'
  return fallback
}

/**
 * POST JSON and always come back with either the parsed answer or a message
 * fit to show. Never throws.
 */
export async function postForm<T = Record<string, unknown>>(
  url: string,
  payload: unknown,
  options: { fallbackError?: string; fetchImpl?: typeof fetch } = {}
): Promise<FormPostResult<T>> {
  const send = options.fetchImpl ?? fetch
  let res: Response
  try {
    res = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    return { ok: false, status: 0, error: OFFLINE_MESSAGE }
  }

  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    return { ok: false, status: res.status, error: formErrorMessage(res.status, body, options.fallbackError) }
  }
  return { ok: true, status: res.status, data: (body ?? {}) as T }
}
