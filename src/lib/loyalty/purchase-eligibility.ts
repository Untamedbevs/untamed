/**
 * Whether a purchase may earn points, and why not when it may not.
 *
 * Off by default: with REWARDS_ELIGIBILITY_ENFORCED unset, every purchase
 * earns, as it always has. When counsel turns it on, a purchase earns only
 * where the state rules (lib/rewards/state-rules.ts) allow purchase points,
 * and never for a trade account. An ineligible order is saved with its points
 * HELD (loyalty_orders.points_hold_reason), not dropped: staff see it in
 * Admin -> Orders and can release it.
 */

import { settings } from '@/lib/settings'
import { purchasePointsAllowed } from '@/lib/rewards/state-rules'
import { normalizeStateCode } from '@/lib/rewards/states'

export type PurchaseHoldReason = 'state_not_eligible' | 'state_unknown' | 'trade_account' | 'cancelled' | 'payment_unconfirmed'

export { HOLD_REASON_LABELS, holdReasonLabel } from '@/lib/loyalty/hold-reasons'

/**
 * The reason a purchase's points must be held, or null when it may earn.
 * `purchaseState` is where the purchase happened: the ship-to state of an
 * online order, or the member's state for an in-store receipt.
 */
export function purchaseHoldReason(input: {
  purchaseState: string | null | undefined
  isTradeAccount: boolean | null | undefined
}): PurchaseHoldReason | null {
  if (!settings.rewardsEligibilityEnforced()) return null
  if (input.isTradeAccount) return 'trade_account'
  const state = normalizeStateCode(input.purchaseState)
  if (!state) return 'state_unknown'
  if (!purchasePointsAllowed(state)) return 'state_not_eligible'
  return null
}
