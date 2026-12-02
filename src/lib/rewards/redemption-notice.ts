import { getSiteOrigin } from '@/lib/email/config'
import { escapeHtml } from '@/lib/email/render'
import { sendAndLogEmail } from '@/lib/messaging/email-log'
import { settings } from '@/lib/settings'

/**
 * Tell staff a reward needs fulfilling. Goes to NOTIFY_LOYALTY_RECIPIENTS
 * (loyalty@ by default). Returns false when it could not be sent; the
 * redemption itself has already been saved and is listed in Admin -> Loyalty
 * either way.
 */
export async function notifyStaffOfRedemption(input: {
  memberId: string
  memberName: string
  memberEmail: string
  rewardName: string
  pointsCost: number
  newBalance: number
  redemptionId: string
  shipState?: string | null
}): Promise<boolean> {
  const shipLine = input.shipState ? `Ships to state: ${input.shipState}. ` : ''
  try {
    await sendAndLogEmail({
      fromAlias: 'loyalty',
      to: settings.notify.loyalty(),
      subject: `New redemption: ${input.memberName} → ${input.rewardName}`,
      html: `
        <p><strong>${escapeHtml(input.memberName)}</strong> (${escapeHtml(input.memberEmail)}) redeemed
        <strong>${escapeHtml(input.rewardName)}</strong> for ${escapeHtml(String(input.pointsCost))} points.</p>
        <p>${escapeHtml(shipLine)}New balance: ${escapeHtml(String(input.newBalance))} points.</p>
        <p>Redemption ID: ${escapeHtml(input.redemptionId)}</p>
        <p>Manage in <a href="${getSiteOrigin()}/admin/loyalty">/admin/loyalty</a>.</p>
      `,
      text: `New redemption: ${input.memberName} (${input.memberEmail}) redeemed ${input.rewardName} for ${input.pointsCost} points. ${shipLine}New balance: ${input.newBalance}. Redemption ID: ${input.redemptionId}.`,
      loyaltyMemberId: input.memberId,
    })
    return true
  } catch (err) {
    console.warn('[redemptions] staff notification failed:', err instanceof Error ? err.message : err)
    return false
  }
}
