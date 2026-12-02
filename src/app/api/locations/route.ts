import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { geocodeOrigin } from '@/lib/retail/geocode'
import {
  toPublicLocation,
  type GeoPoint,
  type OriginStatus,
  type RetailLocation,
} from '@/lib/retail/locations'
import { RATE_LIMITS, clientIp, takeRateLimit } from '@/lib/security/rate-limit'
import { reportError } from '@/lib/ops/alerts'

const MAX_SEARCH_LENGTH = 120

/**
 * The public store list, nearest first when the visitor gives a place.
 *
 * The list itself never depends on the place lookup: if the place is unknown,
 * the lookup service is down, or this visitor has searched too often, every
 * location still comes back and `originStatus` says why they are not ordered
 * by distance, so the page can tell the visitor instead of showing the same
 * list with no explanation (or, as before, failing outright).
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl
    const near = (searchParams.get('near')?.trim() || '').slice(0, MAX_SEARCH_LENGTH)
    const latRaw = searchParams.get('lat')
    const lngRaw = searchParams.get('lng')
    const lat = latRaw ? Number(latRaw) : Number.NaN
    const lng = lngRaw ? Number(lngRaw) : Number.NaN

    let origin: GeoPoint | null = null
    let originLabel: string | null = null
    let originStatus: OriginStatus = 'none'

    if (
      latRaw &&
      lngRaw &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lng) <= 180
    ) {
      origin = { lat, lng }
      originLabel = 'Your location'
      originStatus = 'found'
    } else if (near.length >= 2) {
      if (!(await takeRateLimit(RATE_LIMITS.locationSearchPerIp, clientIp(request.headers)))) {
        originStatus = 'limited'
      } else {
        try {
          const hit = await geocodeOrigin(near)
          if (hit) {
            origin = { lat: hit.latitude, lng: hit.longitude }
            originLabel = hit.label
            originStatus = 'found'
          } else {
            originStatus = 'not_found'
          }
        } catch (err) {
          console.error('[locations] place lookup failed:', err instanceof Error ? err.message : err)
          originStatus = 'unavailable'
        }
      }
    } else if (near.length > 0) {
      originStatus = 'not_found'
    }

    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from('retail_locations')
      .select(
        'id, name, chain, location_type, address_line1, address_line2, city, state, postal_code, latitude, longitude, phone, published, notes, created_at, updated_at'
      )
      .eq('published', true)
      .order('city', { ascending: true })

    if (error) throw error

    const locations = ((data || []) as RetailLocation[])
      .map((row) => toPublicLocation(row, origin))
      .sort((a, b) => {
        const da = a.distanceMiles ?? Number.POSITIVE_INFINITY
        const db = b.distanceMiles ?? Number.POSITIVE_INFINITY
        if (da !== db) return da - db
        return a.city.localeCompare(b.city)
      })

    return NextResponse.json({
      locations,
      origin,
      originLabel,
      originStatus,
      nearestMiles: locations[0]?.distanceMiles ?? null,
    })
  } catch (err) {
    await reportError('api/locations', err)
    return NextResponse.json({ error: 'Failed to load locations' }, { status: 500 })
  }
}
