import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMemberDataStaff } from '@/lib/auth/resolve-staff'
import { ilikeAny } from '@/lib/supabase/search'

/** Columns the members list may be sorted by (the value comes from the query string). */
const SORTABLE = new Set(['created_at', 'email', 'first_name', 'points_balance', 'favorite_drink_slug'])

export async function GET(request: NextRequest) {
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const supabase = createAdminClient()
    const { searchParams } = new URL(request.url)

    const search = searchParams.get('search')
    const drinkSlug = searchParams.get('drink')
    const requestedSort = searchParams.get('sort') || 'created_at'
    const sortBy = SORTABLE.has(requestedSort) ? requestedSort : 'created_at'
    const order = searchParams.get('order') === 'asc' ? true : false

    let query = supabase
      .from('loyalty_members')
      .select('*')
      .order(sortBy, { ascending: order })

    const filter = ilikeAny(['email', 'first_name'], search)
    if (filter) query = query.or(filter)

    if (drinkSlug) {
      query = query.eq('favorite_drink_slug', drinkSlug)
    }

    const { data, error } = await query

    if (error) throw error

    return NextResponse.json({ members: data || [] })
  } catch {
    return NextResponse.json({ error: 'Failed to load members' }, { status: 500 })
  }
}
