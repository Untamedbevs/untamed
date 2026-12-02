import Link from 'next/link'
import { Gift, Sparkles } from 'lucide-react'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { PortalRewardsClient } from './PortalRewardsClient'
import { ProgramStatusNotice, isProgramActive } from '@/components/rewards/ProgramStatusNotice'
import { enrollmentStatus } from '@/lib/rewards/eligibility'
import { cashBackStatus } from '@/lib/rewards/state-rules'
import { PREVIEW_REASONS } from '@/lib/referral-hq/program'
import { US_STATES, normalizeStateCode } from '@/lib/rewards/states'
import { MilestoneTrail } from '@/components/rewards/MilestoneTrail'
import { RewardStash } from '@/components/rewards/RewardStash'
import { loadMemberTrail } from '@/lib/rewards/member-rewards'
import { spiritAnimalFor } from '@/lib/rewards/spirit-animals'

export const dynamic = 'force-dynamic'

export interface PortalLoyaltyTransaction {
  id: string
  member_id: string
  points: number
  type:
    | 'receipt_approved'
    | 'signup_bonus'
    | 'redemption'
    | 'adjustment'
    | 'ugc_approved'
    | 'online_order'
    | 'referral_signup'
    | 'referral_purchase'
    | 'reversal'
    | 'expiration'
    | 'promotion'
  description: string | null
  created_at: string
}

export interface PortalLoyaltyRedemption {
  id: string
  member_id: string
  reward_slug: string
  reward_label: string
  points_cost: number
  status: 'pending' | 'fulfilled' | 'cancelled'
  fulfilled_at: string | null
  cancelled_at: string | null
  redeem_transaction_id: string | null
  created_at: string
  updated_at: string
}

export async function PortalRewardsPreview() {
  const member = await resolveMember()

  if (!member) {
    return (
      <div className="text-[#A0A0A0]">
        Please{' '}
        <Link href="/portal/login" className="text-[#9B30FF] underline">
          sign in
        </Link>
        .
      </div>
    )
  }

  if (!member.loyaltyMember) {
    return (
      <div className="max-w-2xl space-y-6">
        <div>
          <h1 className="font-headline text-2xl text-white mb-1">Rewards</h1>
          <p className="text-sm text-[#A0A0A0]">
            A quiet perk for members — points build up on their own and trade
            in for Untamed merch.
          </p>
        </div>
        <div className="bg-[#141414] border border-[#9B30FF]/30 rounded-2xl p-6">
          <div className="flex items-start gap-4">
            <div className="w-10 h-10 rounded-xl bg-[#9B30FF]/15 flex items-center justify-center shrink-0">
              <Gift className="w-5 h-5 text-[#9B30FF]" />
            </div>
            <div className="flex-1">
              <h3 className="font-semibold text-white mb-1">
                Join the Pack first
              </h3>
              <p className="text-sm text-[#A0A0A0] mb-4">
                Membership takes a moment — then points build up automatically
                as you shop and share.
              </p>
              <Link
                href="/rewards"
                className="inline-flex items-center gap-2 bg-[#9B30FF] text-white text-sm font-semibold rounded-full px-4 py-2 hover:bg-[#7E22CE] transition-colors"
              >
                <Sparkles className="w-4 h-4" />
                Join now
              </Link>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const supabase = createAdminClient()
  const memberId = member.loyaltyMember.id

  const yearStart = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1)).toISOString()

  const programActive = isProgramActive(member.loyaltyMember)
  const [transactionsRes, redemptionsRes, thisYearRes, trail] = await Promise.all([
    supabase
      .from('loyalty_transactions')
      .select('id, member_id, points, type, description, created_at')
      .eq('member_id', memberId)
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('loyalty_redemptions')
      // Named columns: staff's admin_notes must not reach the member's browser.
      .select('id, member_id, reward_slug, reward_label, points_cost, status, fulfilled_at, cancelled_at, created_at, updated_at')
      .eq('member_id', memberId)
      .order('created_at', { ascending: false })
      .limit(20),
    // Same count the redemption API checks against the yearly cap.
    supabase
      .from('loyalty_redemptions')
      .select('retail_value_cents')
      .eq('member_id', memberId)
      .neq('status', 'cancelled')
      .gte('created_at', yearStart),
    programActive ? loadMemberTrail(supabase, memberId) : null,
  ])

  // The yearly cap counts catalog redemptions and milestone rewards together.
  const rewardValueThisYearCents =
    (thisYearRes.data || []).reduce((sum, r) => sum + ((r.retail_value_cents as number) || 0), 0) +
    (trail?.claims || [])
      .filter((c) => c.status !== 'cancelled' && c.created_at >= yearStart)
      .reduce((sum, c) => sum + c.value_cents, 0)
  const spirit = spiritAnimalFor(member.loyaltyMember.favorite_drink_slug)
  const stateCode = normalizeStateCode(member.loyaltyMember.residence_state)
  // Trade, suspended and under-21 accounts can't take part, so no preview.
  const status = enrollmentStatus(member.loyaltyMember)
  const showCashBack = status.ok || PREVIEW_REASONS.includes(status.reason)

  return (
    <div className="space-y-8">
      <ProgramStatusNotice member={member.loyaltyMember} />
      {trail && (
        <>
          <MilestoneTrail
            points={trail.points}
            stops={trail.stops}
            accent={spirit?.color}
            avatar={spirit?.art}
            canClaim={!member.viewAs}
            blockedMessage={member.viewAs ? 'View As is read-only, so claiming is turned off.' : undefined}
          />
          <RewardStash trail={trail} />
        </>
      )}
      <PortalRewardsClient
        canRedeem={programActive}
        memberFirstName={member.loyaltyMember.first_name}
        pointsBalance={member.loyaltyMember.points_balance}
        initialTransactions={
          (transactionsRes.data || []) as PortalLoyaltyTransaction[]
        }
        initialRedemptions={
          (redemptionsRes.data || []) as PortalLoyaltyRedemption[]
        }
        rewardValueThisYearCents={rewardValueThisYearCents}
        cashBack={
          showCashBack
            ? {
                status: stateCode ? cashBackStatus(stateCode) : null,
                stateName: US_STATES.find(([code]) => code === stateCode)?.[1] ?? null,
              }
            : null
        }
      />
    </div>
  )
}
