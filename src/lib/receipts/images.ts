/**
 * Receipt photos are private.
 *
 * A receipt can show a name, the last digits of a card, a home store and what
 * someone bought. The photos used to be handed to the browser as their
 * permanent storage address, which anyone holding the address could open with
 * no sign-in, forever. Now the app only ever gives out its own address for a
 * photo (`/api/.../receipts/<id>/image`). That route checks who is asking and
 * answers with a link that works for five minutes.
 *
 * This works whether or not the storage bucket still allows public reads, so
 * the bucket and CDN can be closed for `user-uploads/` receipts afterwards
 * (docs/operations.md) without anything in the app changing.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

/** `user-uploads/<account>/receipts/...`: the only keys these routes will sign. */
export function isReceiptKey(key: string | null | undefined): key is string {
  if (!key || key.includes('..') || key.includes('//') || key.startsWith('/')) return false
  return /^user-uploads\/[^/]+\/receipts\/.+/.test(key)
}

/** The storage key inside one of our own public addresses, when it is a receipt key. */
export function receiptKeyFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  let key: string | null = null
  const cdnBase = process.env.MEDIA_CDN_URL?.replace(/\/$/, '')
  const bucket = process.env.AWS_S3_BUCKET
  try {
    if (cdnBase && url.startsWith(`${cdnBase}/`)) {
      key = decodeURIComponent(url.slice(cdnBase.length + 1).split('?')[0])
    } else if (bucket) {
      const parsed = new URL(url)
      if (parsed.protocol === 'https:' && parsed.hostname.startsWith(`${bucket}.s3`) && parsed.hostname.endsWith('.amazonaws.com')) {
        key = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
      }
    }
  } catch {
    return null
  }
  return isReceiptKey(key) ? key : null
}

export const memberReceiptImagePath = (receiptId: string, assetId?: string | null) =>
  `/api/portal/receipts/${receiptId}/image${assetId ? `?asset=${assetId}` : ''}`

export const staffReceiptImagePath = (receiptId: string, assetId?: string | null) =>
  `/api/admin/loyalty/receipts/${receiptId}/image${assetId ? `?asset=${assetId}` : ''}`

interface ReceiptLike {
  id: string
  image_url?: string | null
}
interface AssetLike {
  id: string
  url?: string | null
}

/**
 * The same receipt with every photo address replaced by the app's own
 * (`path` builds it). The storage key is dropped too: the browser has no use
 * for it.
 */
export function withPrivateImages<R extends ReceiptLike, A extends AssetLike>(
  receipt: R,
  assets: A[],
  path: (receiptId: string, assetId?: string | null) => string
): R & { assets: Array<Omit<A, 's3_key'>> } {
  return {
    ...receipt,
    image_url: path(receipt.id),
    assets: assets.map((asset) => {
      const { s3_key: _key, ...rest } = asset as A & { s3_key?: string }
      return { ...rest, url: path(receipt.id, asset.id) } as Omit<A, 's3_key'>
    }),
  }
}

/**
 * Which stored object a photo request means: the named photo of this receipt,
 * or its first one, or (receipts from before photos had their own rows) the
 * address saved on the receipt itself. Null when there is none, or it is not
 * a receipt file.
 */
export async function receiptImageKey(
  admin: SupabaseClient,
  receipt: ReceiptLike,
  assetId: string | null
): Promise<string | null> {
  if (assetId) {
    if (!/^[0-9a-f-]{36}$/i.test(assetId)) return null
    const { data } = await admin
      .from('loyalty_receipt_assets')
      .select('id, receipt_id, s3_key')
      .eq('id', assetId)
      .eq('receipt_id', receipt.id)
      .maybeSingle()
    return isReceiptKey(data?.s3_key as string | undefined) ? (data!.s3_key as string) : null
  }
  const { data: first } = await admin
    .from('loyalty_receipt_assets')
    .select('id, receipt_id, s3_key, display_order')
    .eq('receipt_id', receipt.id)
    .order('display_order', { ascending: true })
    .limit(1)
  const key = (first as Array<{ s3_key: string }> | null)?.[0]?.s3_key
  if (isReceiptKey(key)) return key
  return receiptKeyFromUrl(receipt.image_url)
}
