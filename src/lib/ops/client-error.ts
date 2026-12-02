/**
 * Telling staff that a page crashed in a visitor's browser.
 *
 * Server errors are reported by instrumentation.ts. A crash that happens only
 * in the browser never reaches the server, so the error pages post a short
 * note here. It is a best-effort beacon: it must never throw or slow the
 * error page down.
 */
export function reportClientError(error: Error & { digest?: string }, where: string): void {
  try {
    const body = JSON.stringify({
      where,
      message: String(error?.message || error).slice(0, 500),
      digest: error?.digest || null,
      path: typeof window !== 'undefined' ? window.location.pathname : null,
    })
    void fetch('/api/tracking/client-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {})
  } catch {
    // Reporting is optional; showing the error page is not.
  }
}

/** The areas alerts are grouped under, so one bug is one alert, not one per page. */
const KNOWN_AREAS = new Set([
  'shop', 'lp', 'drinks', 'rewards', 'portal', 'referral', 'locations', 'contact', 'retail',
  'influencers', 'community', 'email', 'unsubscribe', 'subscribe', 'admin', 'videos', 'about',
])

/**
 * Which part of the site a path belongs to. Paths come from the visitor's
 * browser, so anything unrecognised is "other" rather than a new group.
 */
export function clientErrorArea(path: string | null | undefined): string {
  if (!path || path === '/') return 'home'
  const first = path.split('?')[0].split('/').filter(Boolean)[0]?.toLowerCase() || ''
  return KNOWN_AREAS.has(first) ? first : 'other'
}
