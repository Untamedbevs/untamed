/**
 * Next.js instrumentation: reports errors nothing caught.
 *
 * Next calls onRequestError for an error thrown while rendering a page or
 * running a route handler, server action or middleware. Each becomes an ops
 * alert (stored, shown on /admin/system, and emailed once a day per distinct
 * error), so a broken page is noticed without someone reading Vercel's logs.
 */

import type { Instrumentation } from 'next'

export async function register() {
  // Nothing to start: alerts are written on demand.
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  // The alert code uses Node APIs (crypto, nodemailer), so it is loaded only
  // on the Node runtime. Written as a positive check so the bundler drops the
  // import from the edge build entirely; middleware errors on the edge
  // runtime are still in Vercel's logs.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    try {
      const { reportError } = await import('@/lib/ops/alerts')
      await reportError(`${context.routeType}:${context.routePath}`, error, {
        method: request.method,
        // The path only: query strings can carry tokens.
        path: request.path.split('?')[0],
        digest: (error as { digest?: string }).digest,
      })
    } catch (reportingError) {
      console.error('[instrumentation] could not report an error:', reportingError)
    }
  }
}
