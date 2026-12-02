/**
 * The rules a merch redemption must pass under Pack Rewards: current
 * enrollment (21+, eligible state, current Program Rules, not a trade
 * account) and the yearly reward-value cap. Shared by both redemption routes:
 *
 *   /api/portal/rewards/redeem   Pack Rewards preview: always applies them.
 *   /api/portal/redemptions      the member portal today: applies them only
 *                                when REWARDS_ELIGIBILITY_ENFORCED is on.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { canRedeem, INELIGIBLE_MESSAGES, type MemberProgramFields } from '@/lib/rewards/eligibility'
import { CAPS } from '@/lib/rewards/program'

export interface RedemptionRefusal {
  status: number
  error: 'NOT_ELIGIBLE' | 'ANNUAL_LIMIT'
  message: string
}

/** Retail value this member has redeemed or claimed this calendar year (cancelled excluded), in cents. */
export async function redeemedValueThisYearCents(
  admin: SupabaseClient,
  memberId: string,
  now: Date = new Date()
): Promise<number> {
  const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString()
  const [redemptions, claims] = await Promise.all([
    admin
      .from('loyalty_redemptions')
      .select('retail_value_cents')
      .eq('member_id', memberId)
      .neq('status', 'cancelled')
      .gte('created_at', yearStart),
    admin
      .from('reward_milestone_claims')
      .select('value_cents')
      .eq('member_id', memberId)
      .neq('status', 'cancelled')
      .gte('created_at', yearStart),
  ])
  // A failed lookup must not read as "nothing redeemed yet".
  if (redemptions.error) throw new Error(`redemption history lookup failed: ${redemptions.error.message}`)
  if (claims.error) throw new Error(`claim history lookup failed: ${claims.error.message}`)
  return (
    (redemptions.data || []).reduce((sum, r) => sum + ((r.retail_value_cents as number) || 0), 0) +
    (claims.data || []).reduce((sum, c) => sum + ((c.value_cents as number) || 0), 0)
  )
}

/** Why this member may not redeem this reward, or null when they may. */
export async function redemptionRefusal(
  admin: SupabaseClient,
  member: MemberProgramFields & { id: string },
  reward: { retailValueCents: number },
  now: Date = new Date()
): Promise<RedemptionRefusal | null> {
  const eligibility = canRedeem(member, now)
  if (!eligibility.ok) {
    return { status: 403, error: 'NOT_ELIGIBLE', message: INELIGIBLE_MESSAGES[eligibility.reason] }
  }

  const redeemed = await redeemedValueThisYearCents(admin, member.id, now)
  if (redeemed + reward.retailValueCents > CAPS.ANNUAL_REWARD_VALUE_CENTS) {
    return {
      status: 400,
      error: 'ANNUAL_LIMIT',
      message: `This would go over the yearly reward limit of $${(CAPS.ANNUAL_REWARD_VALUE_CENTS / 100).toFixed(0)} in retail value. It resets January 1.`,
    }
  }
  return null
}
