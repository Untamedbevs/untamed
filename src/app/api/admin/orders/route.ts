import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMemberDataStaff, ADMIN_ROLES } from '@/lib/auth/resolve-staff'
import { listOrders, parseOrderFilter } from '@/lib/loyalty/order-admin'
import { settings } from '@/lib/settings'
import { reportError } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/orders?filter=&search=&page=
 *
 * Online orders with their points state and shipments, newest first. Member
 * data, so limited contractors are refused (like the loyalty APIs).
 */
export async function GET(request: NextRequest) {
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const params = request.nextUrl.searchParams
  try {
    const result = await listOrders(createAdminClient(), {
      filter: parseOrderFilter(params.get('filter')),
      search: params.get('search'),
      page: Number(params.get('page') || '1'),
    })
    return NextResponse.json({
      ...result,
      canAct: ADMIN_ROLES.includes(staff.role),
      settings: {
        eligibilityEnforced: settings.rewardsEligibilityEnforced(),
        reversePointsOnRefund: settings.reversePointsOnRefund(),
      },
    })
  } catch (err) {
    await reportError('api/admin/orders', err)
    return NextResponse.json({ error: 'Failed to load orders' }, { status: 500 })
  }
}
