import { NextRequest, NextResponse } from 'next/server'
import { RATE_LIMITS, clientIp, takeRateLimit } from '@/lib/security/rate-limit'
import { readBeaconJson, clip } from '@/lib/tracking/beacon-limits'
import { dayKey, raiseOpsAlert } from '@/lib/ops/alerts'
import { clientErrorArea } from '@/lib/ops/client-error'

/**
 * A page crashed in a visitor's browser (posted by the error pages).
 *
 * Anyone can post here, so everything in the body is treated as untrusted
 * text: it is clipped, stored only as alert details, and never decides who is
 * emailed. One alert a day per area of the site, a per-visitor limit and a
 * site-wide daily ceiling keep a script from turning this into an inbox flood.
 * The answer is always 204 so nothing can be learned by probing it.
 */
export async function POST(request: NextRequest) {
  const done = new NextResponse(null, { status: 204 })
  try {
    const read = await readBeaconJson(request)
    if (read.tooLarge || !read.body || typeof read.body !== 'object') return done
    const body = read.body as Record<string, unknown>

    // A digest means the failure happened on the server, where
    // instrumentation.ts has already reported it with the full error.
    if (clip(body.digest, 80)) return done

    if (!(await takeRateLimit(RATE_LIMITS.clientErrorPerIp, clientIp(request.headers)))) return done
    if (!(await takeRateLimit(RATE_LIMITS.clientErrorAlertsPerDay, 'all'))) return done

    const path = clip(body.path, 300)
    const area = clientErrorArea(path)
    await raiseOpsAlert({
      kind: 'error',
      severity: 'warning',
      scope: `browser/${area}`,
      message: `A page in the "${area}" part of the site failed to display in a visitor's browser.`,
      details: {
        path,
        reported: clip(body.message, 500),
        boundary: clip(body.where, 20),
        userAgent: request.headers.get('user-agent')?.slice(0, 300) || null,
      },
      dedupeKey: dayKey(`client-error:${area}`),
    })
  } catch (err) {
    console.error('[client-error] could not record:', err instanceof Error ? err.message : err)
  }
  return done
}
