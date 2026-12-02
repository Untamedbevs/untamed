import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveAdmin } from '@/lib/auth/resolve-staff'
import { releaseOrderHold, reverseOrderPoints } from '@/lib/loyalty/order-admin'
import { logStaffAction } from '@/lib/audit'
import { reportError } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'

const actionSchema = z.object({
  action: z.enum(['release_hold', 'reverse_points']),
  /** Why. Required for a reversal: it is written to the order and the audit log. */
  note: z.string().trim().max(500).optional(),
})

/**
 * POST /api/admin/orders/:id  { action, note? }
 *
 *   release_hold     credit an order whose points were held
 *   reverse_points   take back the points of a refunded or cancelled order
 *
 * Both change a member's balance, so they are for admins only, run through
 * the locked points functions, happen at most once per order and are written
 * to the staff audit log.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const staff = await resolveAdmin()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid order id' }, { status: 400 })
  }
  const parsed = actionSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
  const { action, note } = parsed.data
  if (action === 'reverse_points' && !note) {
    return NextResponse.json({ error: 'Say why the points are being reversed.' }, { status: 400 })
  }

  try {
    const admin = createAdminClient()
    const result =
      action === 'release_hold'
        ? await releaseOrderHold(admin, id, staff.id)
        : await reverseOrderPoints(admin, id, staff.id, `${note} (by ${staff.email})`)

    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })

    await logStaffAction(staff.id, `order.${action}`, 'loyalty_order', id, {
      result: result.result,
      points: result.points ?? 0,
      shortfall: result.shortfall ?? 0,
      note: note || null,
    })
    return NextResponse.json(result)
  } catch (err) {
    await reportError('api/admin/orders/[id]', err, { orderId: id, action })
    return NextResponse.json({ error: 'The change could not be made. Nothing was changed.' }, { status: 500 })
  }
}
