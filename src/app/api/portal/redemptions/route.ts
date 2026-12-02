import { NextRequest, NextResponse } from 'next/server'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { REWARDS } from '@/lib/loyalty/constants'
import { redeemReward } from '@/lib/rewards/ledger'
import { MEMBER_PROGRAM_COLUMNS, type MemberProgramFields } from '@/lib/rewards/eligibility'
import { redemptionRefusal } from '@/lib/rewards/redemption-rules'
import { notifyStaffOfRedemption } from '@/lib/rewards/redemption-notice'
import { settings } from '@/lib/settings'
import { raiseOpsAlert, reportError } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'

interface CreateBody {
  rewardSlug?: string
}

/**
 * What a member may see of their own redemptions. `admin_notes` is staff's
 * working note and stays out (RLS can't hide a column, so members are also
 * denied direct table reads of it in migration 00045).
 */
const MEMBER_REDEMPTION_COLUMNS =
  'id, reward_slug, reward_label, points_cost, status, fulfilled_at, cancelled_at, created_at, updated_at'

// ---------------------------------------------------------------------------
// GET /api/portal/redemptions — last 20 for the current member
// ---------------------------------------------------------------------------
export async function GET() {
  try {
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!member.loyaltyMember) {
      return NextResponse.json({ redemptions: [] })
    }

    const admin = createAdminClient()
    const { data, error } = await admin
      .from('loyalty_redemptions')
      .select(MEMBER_REDEMPTION_COLUMNS)
      .eq('member_id', member.loyaltyMember.id)
      .order('created_at', { ascending: false })
      .limit(20)

    if (error) throw new Error(error.message)

    return NextResponse.json({ redemptions: data || [] })
  } catch (error) {
    await reportError('api/portal/redemptions GET', error)
    return NextResponse.json(
      { error: 'Failed to load redemptions' },
      { status: 500 }
    )
  }
}

// ---------------------------------------------------------------------------
// POST /api/portal/redemptions — redeem a catalog reward
//
// By default any member with enough points can redeem, as before. When
// REWARDS_ELIGIBILITY_ENFORCED is on, the Pack Rewards rules apply here too:
// current enrollment (21+, eligible state, current Program Rules, not a trade
// account) and the yearly reward-value cap.
// ---------------------------------------------------------------------------
export async function POST(request: NextRequest) {
  try {
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!member.loyaltyMember) {
      return NextResponse.json(
        {
          error: 'NOT_A_LOYALTY_MEMBER',
          message: 'Join the loyalty program to redeem rewards.',
        },
        { status: 403 }
      )
    }

    const body = (await request.json().catch(() => null)) as CreateBody | null
    const rewardSlug = typeof body?.rewardSlug === 'string' ? body.rewardSlug.trim() : ''
    if (!rewardSlug) {
      return NextResponse.json({ error: 'rewardSlug is required' }, { status: 400 })
    }

    // Server-side reward lookup — never trust client-supplied price.
    const reward = REWARDS.find((r) => r.id === rewardSlug)
    if (!reward) {
      return NextResponse.json({ error: 'Unknown reward' }, { status: 400 })
    }

    const admin = createAdminClient()

    // Refetch the member with admin client to read the freshest balance.
    // (loyalty_members has no last_name column; selecting one made this
    // lookup fail for every member, which read as "Member not found".)
    const { data: freshMember, error: memberErr } = await admin
      .from('loyalty_members')
      .select(`id, points_balance, email, first_name, ${MEMBER_PROGRAM_COLUMNS}`)
      .eq('id', member.loyaltyMember.id)
      .maybeSingle()

    if (memberErr) throw new Error(`member lookup failed: ${memberErr.message}`)
    if (!freshMember) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 })
    }
    const program = freshMember as unknown as MemberProgramFields & {
      id: string
      points_balance: number | null
      email: string
      first_name: string | null
    }

    const enforced = settings.rewardsEligibilityEnforced()
    if (enforced) {
      const refusal = await redemptionRefusal(admin, program, reward)
      if (refusal) {
        return NextResponse.json({ error: refusal.error, message: refusal.message }, { status: refusal.status })
      }
    }

    const currentBalance = program.points_balance ?? 0
    if (currentBalance < reward.pointsCost) {
      return NextResponse.json(
        {
          error: 'INSUFFICIENT_POINTS',
          message: `Not enough points. You have ${currentBalance}, this reward costs ${reward.pointsCost}.`,
        },
        { status: 400 }
      )
    }

    // Debit the points and record the redemption in one locked call: it reads
    // the balance under the lock, so it never overwrites a change landing at
    // the same time, and it writes everything or nothing. The retail value is
    // recorded either way, so the yearly cap counts this redemption if the
    // rules are switched on later.
    const redeemed = await redeemReward(admin, {
      memberId: program.id,
      rewardSlug: reward.id,
      rewardLabel: reward.name,
      pointsCost: reward.pointsCost,
      retailValueCents: reward.retailValueCents,
      shipState: enforced ? program.residence_state : null,
    })
    if (redeemed === 'insufficient') {
      return NextResponse.json(
        {
          error: 'INSUFFICIENT_POINTS',
          message: `Not enough points. This reward costs ${reward.pointsCost}.`,
        },
        { status: 400 }
      )
    }
    const { redemption, newBalance } = redeemed

    // Tell staff. The redemption is saved whatever happens here, and shows in
    // Admin -> Loyalty; if the email fails, raise an alert so it isn't missed.
    const notified = await notifyStaffOfRedemption({
      memberId: program.id,
      memberName: program.first_name || program.email,
      memberEmail: program.email,
      rewardName: reward.name,
      pointsCost: reward.pointsCost,
      newBalance,
      redemptionId: String(redemption.id),
      shipState: enforced ? program.residence_state : null,
    })
    if (!notified) {
      await raiseOpsAlert({
        kind: 'other',
        severity: 'warning',
        scope: 'api/portal/redemptions',
        message: `A member redeemed ${reward.name}, but the staff notification email failed. The redemption is waiting in Admin > Loyalty.`,
        details: { redemptionId: redemption.id },
        dedupeKey: `redemption-notice:${redemption.id}`,
      })
    }

    return NextResponse.json({ redemption, newBalance })
  } catch (error) {
    await reportError('api/portal/redemptions POST', error)
    return NextResponse.json({ error: 'Redemption failed' }, { status: 500 })
  }
}
