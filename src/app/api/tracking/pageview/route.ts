import { RATE_LIMITS, clientIp, takeRateLimit } from '@/lib/security/rate-limit'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { readBeaconJson, cleanId, clip, LIMITS } from '@/lib/tracking/beacon-limits'

export async function POST(request: NextRequest) {
  try {
    const read = await readBeaconJson(request)
    if (read.tooLarge) {
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
    }
    if (!(await takeRateLimit(RATE_LIMITS.trackingPerIp, clientIp(request.headers)))) {
      return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    }
    const body = (read.body ?? {}) as Record<string, unknown>
    const visitorId = cleanId(body?.visitorId)
    const sessionId = cleanId(body?.sessionId)
    const pagePath = clip(body?.pagePath, LIMITS.url)
    if (!visitorId || !pagePath) {
      return NextResponse.json({ error: 'visitorId and pagePath required' }, { status: 400 })
    }

    const supabase = createAdminClient()

    await supabase.from('tracking_events').insert({
      visitor_fingerprint: visitorId,
      session_id: sessionId,
      event_type: 'pageview',
      page_path: pagePath,
      event_data: { pageTitle: clip(body.pageTitle, LIMITS.title), pageUrl: clip(body.pageUrl, LIMITS.url) },
    })

    // Both counters are single statements in the database, so two page views
    // arriving together each count. (Supabase reports a failed call in the
    // result rather than by throwing; the old `.then(ok, failed)` fallback
    // therefore never ran, and was a read-then-write that lost counts anyway.)
    const visitorCount = await supabase.rpc('increment_visitor_pageviews', { visitor_fingerprint: visitorId })
    if (visitorCount.error) console.error('[tracking/pageview] visitor count not updated:', visitorCount.error.message)

    if (sessionId) {
      const sessionCount = await supabase.rpc('increment_session_pageviews', { p_client_session_id: sessionId })
      // Before migration 00053 the function is missing: count the old way.
      if (sessionCount.error && (sessionCount.error.code === 'PGRST202' || sessionCount.error.code === '42883')) {
        const { data: session } = await supabase
          .from('sessions')
          .select('id, pageview_count')
          .eq('client_session_id', sessionId)
          .maybeSingle()
        if (session) {
          await supabase
            .from('sessions')
            .update({
              pageview_count: (session.pageview_count || 0) + 1,
              last_activity_at: new Date().toISOString(),
            })
            .eq('id', session.id)
        }
      } else if (sessionCount.error) {
        console.error('[tracking/pageview] session count not updated:', sessionCount.error.message)
      }
    }

    return NextResponse.json({ ok: true })
  } catch {
    return NextResponse.json({ error: 'Tracking failed' }, { status: 500 })
  }
}
