import { NextRequest, NextResponse } from 'next/server'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { REWARDS } from '@/lib/loyalty/constants'
import { redeemReward } from '@/lib/rewards/ledger'
import { MEMBER_PROGRAM_COLUMNS, type MemberProgramFields } from '@/lib/rewards/eligibility'
import { inRewardsPreview } from '@/lib/rewards/preview'
import { redemptionRefusal } from '@/lib/rewards/redemption-rules'
import { notifyStaffOfRedemption } from '@/lib/rewards/redemption-notice'
import { raiseOpsAlert, reportError } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'

interface CreateBody {
  rewardSlug?: string
}

// ---------------------------------------------------------------------------
// POST /api/portal/rewards/redeem — redeem a catalog reward under Pack Rewards
//
// Requires current Pack Rewards enrollment (21+, eligible state, current
// Program Rules) and enforces the yearly reward-value cap
// (lib/rewards/redemption-rules.ts). The debit and the redemption row are
// written in one locked, all-or-nothing call. Staff preview only; members use
// /api/portal/redemptions, which applies the same rules when
// REWARDS_ELIGIBILITY_ENFORCED is on.
// ---------------------------------------------------------------------------
export async function POST(request: NextRequest) {
  try {
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!(await inRewardsPreview(member.authUserId))) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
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
      email: string
      first_name: string | null
    }

    const refusal = await redemptionRefusal(admin, program, reward)
    if (refusal) {
      return NextResponse.json({ error: refusal.error, message: refusal.message }, { status: refusal.status })
    }

    // Debit the points and record the redemption (snapshot label, cost, and
    // value so future catalog edits don't change historical records) in one
    // locked call that refuses to go below zero.
    const redeemed = await redeemReward(admin, {
      memberId: program.id,
      rewardSlug: reward.id,
      rewardLabel: reward.name,
      pointsCost: reward.pointsCost,
      retailValueCents: reward.retailValueCents,
      shipState: program.residence_state,
    })
    if (redeemed === 'insufficient') {
      return NextResponse.json(
        {
          error: 'INSUFFICIENT_POINTS',
          message: `Not enough points. This reward costs ${reward.pointsCost.toLocaleString()}.`,
        },
        { status: 400 }
      )
    }
    const { redemption, newBalance } = redeemed

    const notified = await notifyStaffOfRedemption({
      memberId: program.id,
      memberName: program.first_name || program.email,
      memberEmail: program.email,
      rewardName: reward.name,
      pointsCost: reward.pointsCost,
      newBalance,
      redemptionId: String(redemption.id),
      shipState: program.residence_state,
    })
    if (!notified) {
      await raiseOpsAlert({
        kind: 'other',
        severity: 'warning',
        scope: 'api/portal/rewards/redeem',
        message: `A member redeemed ${reward.name}, but the staff notification email failed. The redemption is waiting in Admin > Loyalty.`,
        details: { redemptionId: redemption.id },
        dedupeKey: `redemption-notice:${redemption.id}`,
      })
    }

    return NextResponse.json({ redemption, newBalance })
  } catch (error) {
    await reportError('api/portal/rewards/redeem', error)
    return NextResponse.json({ error: 'Redemption failed' }, { status: 500 })
  }
}
