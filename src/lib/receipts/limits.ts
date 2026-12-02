/**
 * Bounds on a receipt, shared by the upload form, the API that accepts it and
 * the staff review. Safe to import in the browser.
 */
import { POINTS } from '@/lib/loyalty/constants'

/** Photos of one receipt. */
export const MAX_ASSETS_PER_RECEIPT = 10
/** 4-packs of one drink on one receipt. */
export const MAX_QUANTITY_PER_ITEM = 100
/**
 * 4-packs on one receipt across all drinks. The per-drink bound used to be
 * checked on each line before lines for the same drink were added together,
 * so repeating a line multiplied it without limit.
 */
export const MAX_PACKS_PER_RECEIPT = 100
/** The most points one receipt can be approved for. */
export const MAX_POINTS_PER_RECEIPT = MAX_PACKS_PER_RECEIPT * POINTS.PER_RECEIPT
/**
 * Above this many claimed 4-packs, staff must state the points they are
 * awarding; the default (packs the member typed × the rate) is not applied on
 * its own.
 */
export const CONFIRM_ABOVE_PACKS = 6

export interface ClaimedItem {
  drinkSlug: string
  quantity: number
}

export function claimedPacks(items: unknown): number {
  if (!Array.isArray(items)) return 0
  return items.reduce((sum, item) => sum + (Number((item as ClaimedItem)?.quantity) || 0), 0)
}

/**
 * What staff see pre-filled when reviewing: the published rate for each
 * 4-pack the member says is on the receipt (one pack when they listed none).
 */
export function suggestedReceiptPoints(items: unknown): number {
  const packs = claimedPacks(items)
  return Math.min(MAX_POINTS_PER_RECEIPT, (packs > 0 ? packs : 1) * POINTS.PER_RECEIPT)
}
