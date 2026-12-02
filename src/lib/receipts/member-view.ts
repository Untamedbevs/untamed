/**
 * What a member may see of their own receipt.
 *
 * `admin_notes` doubles as the rejection reason the portal shows ("Reason:
 * ..."), so it is passed through only for a rejected receipt; on any other
 * receipt it is staff's working note and stays out. `reviewed_by` (a staff id)
 * is never sent.
 */
export function memberReceiptView<T extends Record<string, unknown>>(receipt: T): Omit<T, 'reviewed_by'> {
  const { reviewed_by: _reviewedBy, ...rest } = receipt
  return { ...rest, admin_notes: receipt.status === 'rejected' ? (receipt.admin_notes ?? null) : null }
}
