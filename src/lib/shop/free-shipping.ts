/**
 * Free shipping offer: single source of truth for the copy across the site.
 *
 * NOTE: the actual shipping charge is calculated by AccelPay, not this repo.
 * The free-shipping rule ($89+ subtotal) must be configured in the AccelPay
 * brand dashboard for checkout to match what the site promises.
 */

export const FREE_SHIPPING = {
  threshold: 89,
  boxPrice: 24,
  /** Smallest box count whose subtotal clears the threshold (4 × $24 = $96). */
  boxes: 4,
  /** Matches the coverage shown by ShippingRates / ShippingStates. */
  region: '42 states + DC',
  /** Free shipping applies itself at checkout; say so wherever the offer appears. */
  autoApplyNote: 'Auto-applied in cart. No code needed.',
}
