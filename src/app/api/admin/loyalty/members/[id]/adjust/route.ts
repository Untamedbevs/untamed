import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canAdjustPoints, resolveStaff } from '@/lib/auth/resolve-staff'
import { applyPoints, InsufficientPointsError } from '@/lib/rewards/ledger'

export const dynamic = 'force-dynamic'

const MAX_DELTA = 100_000
const MAX_NOTE_LENGTH = 500

interface AdjustBody {
  delta?: number
  note?: string
}

/**
 * POST /api/admin/loyalty/members/[id]/adjust
 *   { delta: number (positive or negative), note: string }
 *
 * A manual correction to a member's points, recorded as an 'adjustment' with
 * the note and the staff member who made it.
 *
 * It goes through the same locked database function as every other points
 * change (loyalty_apply_points), so the ledger row and the balance are written
 * together or not at all. This route used to insert the row, update the
 * balance, and delete the row again if the balance had moved in between: a
 * stop between those steps left the ledger and the balance disagreeing.
 *
 * Admins only. Points are worth merchandise, so creating them by hand is not
 * a contractor's call (it was open to full contractors).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const staff = await resolveStaff()
    if (!staff) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!canAdjustPoints(staff.role)) {
      return NextResponse.json({ error: 'Only an admin can adjust points.' }, { status: 403 })
    }

    const { id } = await params
    if (!/^[0-9a-f-]{36}$/i.test(id || '')) {
      return NextResponse.json({ error: 'member id required' }, { status: 400 })
    }

    const body = ((await request.json().catch(() => null)) || {}) as AdjustBody
    const raw = Number(body.delta)
    const delta = Math.trunc(raw)
    const note = (typeof body.note === 'string' ? body.note : '').trim()

    if (!Number.isFinite(raw) || delta === 0) {
      return NextResponse.json(
        { error: 'delta must be a non-zero integer' },
        { status: 400 }
      )
    }
    if (Math.abs(delta) > MAX_DELTA) {
      return NextResponse.json(
        { error: `delta exceeds max (\u00b1${MAX_DELTA})` },
        { status: 400 }
      )
    }
    if (!note) {
      return NextResponse.json(
        { error: 'note is required so the adjustment is auditable' },
        { status: 400 }
      )
    }
    if (note.length > MAX_NOTE_LENGTH) {
      return NextResponse.json({ error: `note must be ${MAX_NOTE_LENGTH} characters or less` }, { status: 400 })
    }

    const supabase = createAdminClient()

    const { data: member, error: memberErr } = await supabase
      .from('loyalty_members')
      .select('id, points_balance')
      .eq('id', id)
      .maybeSingle()

    if (memberErr) {
      console.error('[admin/loyalty/members/adjust] member fetch failed:', memberErr.message)
      return NextResponse.json({ error: 'Adjustment failed' }, { status: 500 })
    }
    if (!member) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 })
    }

    try {
      const result = await applyPoints(supabase, {
        memberId: member.id,
        points: delta,
        type: 'adjustment',
        description: note,
        staffId: staff.id,
      })
      return NextResponse.json({
        ok: true,
        transactionId: result.transactionId,
        delta,
        newBalance: result.newBalance,
      })
    } catch (err) {
      // The function checks the balance under a lock, so this is the real
      // balance at the moment of the adjustment, not the one read above.
      if (err instanceof InsufficientPointsError) {
        return NextResponse.json(
          { error: `Adjustment would put the balance below zero (delta ${delta}). Reload the member and try again.` },
          { status: 400 }
        )
      }
      throw err
    }
  } catch (error) {
    console.error('[admin/loyalty/members/adjust] Failed:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Adjustment failed' }, { status: 500 })
  }
}
