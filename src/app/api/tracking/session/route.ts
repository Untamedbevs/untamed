import { RATE_LIMITS, clientIp, takeRateLimit } from '@/lib/security/rate-limit'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { readBeaconJson, cleanId, clip, hashIp, LIMITS } from '@/lib/tracking/beacon-limits'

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
    const { isNewVisitor, isNewSession } = body ?? {}
    const visitorId = cleanId(body?.visitorId)
    const sessionId = cleanId(body?.sessionId)
    const landingPage = clip(body?.landingPage, LIMITS.url)
    const referrer = clip(body?.referrer, LIMITS.url)
    const urlParams = (body?.urlParams && typeof body.urlParams === 'object' ? body.urlParams : {}) as Record<string, unknown>
    const rawDevice = (body?.device && typeof body.device === 'object' ? body.device : {}) as Record<string, unknown>
    const device = { type: clip(rawDevice.type, LIMITS.device), browser: clip(rawDevice.browser, LIMITS.device) }

    if (!visitorId || !sessionId) {
      return NextResponse.json({ error: 'visitorId and sessionId required' }, { status: 400 })
    }

    const supabase = createAdminClient()

    const utm = {
      source: clip(urlParams.utm_source, LIMITS.utm),
      medium: clip(urlParams.utm_medium, LIMITS.utm),
      campaign: clip(urlParams.utm_campaign, LIMITS.utm),
      content: clip(urlParams.utm_content, LIMITS.utm),
      term: clip(urlParams.utm_term, LIMITS.utm),
    }
    const gclid = clip(urlParams.gclid, LIMITS.utm)
    const fbclid = clip(urlParams.fbclid, LIMITS.utm)

    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
    const ipHash = hashIp(ip)

    if (isNewVisitor) {
      await supabase.from('visitors').insert({
        fingerprint: visitorId,
        first_landing_page: landingPage,
        first_referrer: referrer,
        first_utm_source: utm.source,
        first_utm_medium: utm.medium,
        first_utm_campaign: utm.campaign,
        first_utm_content: utm.content,
        first_utm_term: utm.term,
        first_gclid: gclid,
        first_fbclid: fbclid,
        last_utm_source: utm.source,
        last_utm_medium: utm.medium,
        last_utm_campaign: utm.campaign,
        session_count: 1,
        first_seen_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
      })
    } else {
      const updatePayload: Record<string, unknown> = {
        last_seen_at: new Date().toISOString(),
      }

      if (utm.source) updatePayload.last_utm_source = utm.source
      if (utm.medium) updatePayload.last_utm_medium = utm.medium
      if (utm.campaign) updatePayload.last_utm_campaign = utm.campaign

      if (isNewSession) {
        // increment_visitor_sessions is created by migration 00045. Until it is
        // applied the count simply isn't bumped (as it never was); the visit
        // itself is still recorded below.
        const { error: countError } = await supabase.rpc('increment_visitor_sessions', { visitor_fingerprint: visitorId })
        if (countError && countError.code !== 'PGRST202' && countError.code !== '42883') {
          console.error('[tracking/session] session count not updated:', countError.message)
        }
      }

      await supabase
        .from('visitors')
        .update(updatePayload)
        .eq('fingerprint', visitorId)
    }

    if (isNewSession) {
      const { data: visitor } = await supabase
        .from('visitors')
        .select('id')
        .eq('fingerprint', visitorId)
        .single()

      if (visitor) {
        await supabase.from('sessions').insert({
          visitor_id: visitor.id,
          client_session_id: sessionId,
          landing_page: landingPage,
          referrer: referrer,
          utm_source: utm.source,
          utm_medium: utm.medium,
          utm_campaign: utm.campaign,
          utm_content: utm.content,
          utm_term: utm.term,
          gclid,
          fbclid,
          device_type: device.type || null,
          browser: device.browser || null,
          user_agent: clip(request.headers.get('user-agent'), LIMITS.userAgent),
          ip_hash: ipHash,
          started_at: new Date().toISOString(),
          last_activity_at: new Date().toISOString(),
        })
      }
    }

    return NextResponse.json({ ok: true })
  } catch {
    return NextResponse.json({ error: 'Tracking failed' }, { status: 500 })
  }
}
