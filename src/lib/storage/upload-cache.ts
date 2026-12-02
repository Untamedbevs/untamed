/**
 * How a member upload may be cached. Posts become public content once
 * approved, so they keep the long public cache. Receipt photos are private
 * (lib/receipts/images.ts): no shared cache may keep a copy.
 */
export function uploadCacheControl(s3Key: string): string {
  return /^user-uploads\/[^/]+\/receipts\//.test(s3Key) ? 'private, no-store' : 'public, max-age=31536000, immutable'
}
