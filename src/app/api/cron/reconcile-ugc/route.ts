import { NextRequest } from 'next/server'
import { reconcileStuckVideoAssets } from '@/lib/video/mediaconvert'
import { runCron } from '@/lib/ops/cron'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * Reconciles UGC video assets whose MediaConvert outputs have landed in S3 but
 * whose DB row is still `processing`/`uploaded`. Replaces the old Lambda
 * `processing-complete` webhook. Idempotent -- safe to run frequently.
 *
 * Also accepts a manual GET (with CRON_SECRET) for on-demand reconciliation.
 */
export async function GET(request: NextRequest) {
  return runCron('cron/reconcile-ugc', request, async () => {
    const result = await reconcileStuckVideoAssets()
    return { ok: true, ...result }
  })
}
