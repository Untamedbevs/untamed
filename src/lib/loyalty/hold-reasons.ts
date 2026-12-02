/**
 * Why an order's points are held (loyalty_orders.points_hold_reason), in
 * words staff can read. Kept free of server-only imports so admin pages can
 * use it in the browser.
 */
export const HOLD_REASON_LABELS: Record<string, string> = {
  state_not_eligible: 'ship-to state does not allow purchase points',
  state_unknown: 'ship-to state unknown',
  trade_account: 'trade account (cannot earn)',
  cancelled: 'order cancelled or refunded',
  payment_unconfirmed: 'AccelPay status does not confirm payment',
}

export function holdReasonLabel(reason: string | null | undefined): string {
  if (!reason) return ''
  return HOLD_REASON_LABELS[reason] || reason
}
