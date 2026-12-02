import { memberReceiptView } from '@/lib/receipts/member-view'
import { memberReceiptImagePath, withPrivateImages } from '@/lib/receipts/images'
import { NextRequest, NextResponse } from 'next/server'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { getS3Client, s3PublicUrl } from '@/lib/storage/s3'
import { HeadObjectCommand } from '@aws-sdk/client-s3'
import { isReceiptKey } from '@/lib/receipts/images'
import { MAX_ASSETS_PER_RECEIPT, MAX_PACKS_PER_RECEIPT, MAX_QUANTITY_PER_ITEM } from '@/lib/receipts/limits'
import { CAPS } from '@/lib/rewards/program'
import { takeRateLimit } from '@/lib/security/rate-limit'

export const dynamic = 'force-dynamic'

const ALLOWED_DRINK_SLUGS = new Set([
  'black-panther',
  'cheetah',
  'cougar',
  'lioness',
])

/** More line items than there are drinks is never a real receipt. */
const MAX_ITEM_LINES = 20
const DAY_SECONDS = 24 * 60 * 60

/**
 * Whether every photo named really is in storage. A missing one means the
 * upload did not finish (or the key was made up), so the receipt would reach
 * staff with nothing to look at. If storage cannot be asked at all, the
 * receipt is let through: staff review is the real check, and a storage
 * hiccup should not turn a customer away.
 */
async function missingUploads(keys: string[]): Promise<string[]> {
  const bucket = process.env.AWS_S3_BUCKET
  if (!bucket) return []
  const missing: string[] = []
  for (const key of keys) {
    try {
      await getS3Client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
      const name = (err as { name?: string })?.name
      if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') missing.push(key)
      else console.warn('[portal/receipts POST] could not check an upload:', err instanceof Error ? err.message : err)
    }
  }
  return missing
}

/**
 * True for a key under this member's own user-uploads/<uid>/ prefix whose
 * remaining segments are non-empty, use only [A-Za-z0-9._-] (the characters
 * buildUserUploadKey produces) and are never '.' or '..'.
 */
function isOwnUploadKey(key: unknown, authUserId: string): key is string {
  if (typeof key !== 'string') return false
  const prefix = `user-uploads/${authUserId}/`
  if (!key.startsWith(prefix)) return false
  const segments = key.slice(prefix.length).split('/')
  return (
    segments.length >= 2 &&
    segments.every(
      (s) => /^[A-Za-z0-9._-]{1,200}$/.test(s) && s !== '.' && s !== '..'
    )
  )
}

interface IncomingAsset {
  s3Key: string
  url: string
  mimeType?: string
  width?: number
  height?: number
  fileSizeBytes?: number
  displayOrder?: number
}

interface IncomingItem {
  drinkSlug: string
  quantity: number
}

interface CreateBody {
  /** @deprecated kept for backward compat — use `items` instead */
  drinkSlug?: string
  items?: IncomingItem[]
  assets: IncomingAsset[]
}

// ---------------------------------------------------------------------------
// GET /api/portal/receipts — list caller's own receipts with assets joined
// ---------------------------------------------------------------------------
export async function GET() {
  try {
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!member.loyaltyMember) {
      return NextResponse.json(
        {
          error: 'NOT_A_LOYALTY_MEMBER',
          message: 'Join the loyalty program to track receipts.',
        },
        { status: 403 }
      )
    }

    const admin = createAdminClient()
    const { data: receipts, error } = await admin
      .from('loyalty_receipts')
      .select('*')
      .eq('member_id', member.loyaltyMember.id)
      .order('created_at', { ascending: false })
      .limit(200)

    if (error) {
      console.error('[portal/receipts GET] List failed:', error)
      return NextResponse.json({ error: 'Failed to load receipts' }, { status: 500 })
    }

    const receiptIds = (receipts || []).map((r) => r.id)
    let assetsByReceipt: Record<string, unknown[]> = {}

    if (receiptIds.length > 0) {
      const { data: assets } = await admin
        .from('loyalty_receipt_assets')
        .select('*')
        .in('receipt_id', receiptIds)
        .order('display_order', { ascending: true })

      assetsByReceipt = (assets || []).reduce(
        (acc: Record<string, unknown[]>, a: { receipt_id: string }) => {
          if (!acc[a.receipt_id]) acc[a.receipt_id] = []
          acc[a.receipt_id].push(a)
          return acc
        },
        {}
      )
    }

    // Photo addresses are the app's own (signed on request), never storage's.
    const enriched = (receipts || []).map((r) =>
      withPrivateImages(
        memberReceiptView(r) as { id: string; image_url?: string | null },
        (assetsByReceipt[r.id] || []) as Array<{ id: string; url?: string | null }>,
        memberReceiptImagePath
      )
    )

    return NextResponse.json({ receipts: enriched })
  } catch (error) {
    console.error('[portal/receipts GET] Failed:', error)
    return NextResponse.json({ error: 'Failed to load receipts' }, { status: 500 })
  }
}

// ---------------------------------------------------------------------------
// POST /api/portal/receipts — create a new receipt with N images
// ---------------------------------------------------------------------------
export async function POST(request: NextRequest) {
  try {
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!member.loyaltyMember) {
      return NextResponse.json(
        {
          error: 'NOT_A_LOYALTY_MEMBER',
          message: 'Join the loyalty program to upload receipts.',
        },
        { status: 403 }
      )
    }

    const body = ((await request.json().catch(() => null)) || {}) as CreateBody

    if (!Array.isArray(body.assets) || body.assets.length === 0) {
      return NextResponse.json(
        { error: 'At least one receipt image is required.' },
        { status: 400 }
      )
    }
    if (body.assets.length > MAX_ASSETS_PER_RECEIPT) {
      return NextResponse.json(
        { error: `You can upload at most ${MAX_ASSETS_PER_RECEIPT} images per receipt.` },
        { status: 400 }
      )
    }

    const drinkSlug = body.drinkSlug?.trim() || null
    if (drinkSlug && !ALLOWED_DRINK_SLUGS.has(drinkSlug)) {
      return NextResponse.json({ error: 'Invalid drink' }, { status: 400 })
    }

    // Normalize line items: drop blanks/zeros, dedupe by slug, validate.
    if (Array.isArray(body.items) && body.items.length > MAX_ITEM_LINES) {
      return NextResponse.json({ error: 'Too many line items.' }, { status: 400 })
    }
    const itemsMap = new Map<string, number>()
    for (const raw of Array.isArray(body.items) ? body.items : []) {
      if (!raw || typeof raw.drinkSlug !== 'string') continue
      const slug = raw.drinkSlug.trim()
      if (!ALLOWED_DRINK_SLUGS.has(slug)) {
        return NextResponse.json({ error: `Invalid drink: ${slug}` }, { status: 400 })
      }
      const qty = Math.floor(Number(raw.quantity) || 0)
      if (qty <= 0) continue
      if (qty > MAX_QUANTITY_PER_ITEM) {
        return NextResponse.json(
          {
            error: `Quantity for ${slug} exceeds max (${MAX_QUANTITY_PER_ITEM}).`,
          },
          { status: 400 }
        )
      }
      itemsMap.set(slug, (itemsMap.get(slug) || 0) + qty)
    }
    // The bounds are checked on the totals, after lines for the same drink
    // are added together (repeating a line used to get around them).
    let totalPacks = 0
    for (const [slug, qty] of itemsMap) {
      if (qty > MAX_QUANTITY_PER_ITEM) {
        return NextResponse.json({ error: `Quantity for ${slug} exceeds max (${MAX_QUANTITY_PER_ITEM}).` }, { status: 400 })
      }
      totalPacks += qty
    }
    if (totalPacks > MAX_PACKS_PER_RECEIPT) {
      return NextResponse.json(
        { error: `One receipt can cover at most ${MAX_PACKS_PER_RECEIPT} 4-packs. For a larger purchase, contact us.` },
        { status: 400 }
      )
    }
    const claimedItems = Array.from(itemsMap.entries()).map(
      ([drinkSlug, quantity]) => ({ drinkSlug, quantity })
    )

    // Back-populate drink_slug for the legacy admin badge:
    // pick the slug with the highest claimed quantity, fall back to the
    // explicit drinkSlug, then null.
    const topItem = [...claimedItems].sort((a, b) => b.quantity - a.quantity)[0]
    const resolvedDrinkSlug = topItem?.drinkSlug || drinkSlug || null

    // Ownership gate: every s3 key must live under this user's prefix.
    const ownsAllAssets = body.assets.every(
      (a) => a && isOwnUploadKey(a.s3Key, member.authUserId)
    )
    if (!ownsAllAssets) {
      return NextResponse.json(
        { error: 'One or more files do not belong to your account.' },
        { status: 403 }
      )
    }
    // Receipt photos live in the member's receipts folder, the only place the
    // private photo routes will read from. A file from elsewhere (a post, say)
    // could not be shown to the staff reviewing it.
    const keys = body.assets.map((a) => a.s3Key)
    if (!keys.every((key) => isReceiptKey(key)) || new Set(keys).size !== keys.length) {
      return NextResponse.json({ error: 'Upload the receipt photos again and resubmit.' }, { status: 400 })
    }
    const missing = await missingUploads(keys)
    if (missing.length > 0) {
      return NextResponse.json(
        { error: 'One of the photos did not finish uploading. Add it again and resubmit.' },
        { status: 400 }
      )
    }

    // Program Rules: up to CAPS.RECEIPTS_PER_DAY receipts a day per member.
    // Counted only once the receipt is otherwise acceptable, so a mistake in
    // the form does not use up one of the day's uploads.
    const underDailyLimit = await takeRateLimit(
      { bucket: 'receipts:member', limit: CAPS.RECEIPTS_PER_DAY, windowSeconds: DAY_SECONDS },
      member.loyaltyMember.id
    )
    if (!underDailyLimit) {
      return NextResponse.json(
        { error: `You can upload up to ${CAPS.RECEIPTS_PER_DAY} receipts a day. Please send the rest tomorrow.` },
        { status: 429 }
      )
    }

    const admin = createAdminClient()

    // Sort assets by client-provided displayOrder to determine the "cover".
    const orderedAssets = [...body.assets]
      .map((a, i) => ({ ...a, displayOrder: a.displayOrder ?? i }))
      .sort((a, b) => a.displayOrder - b.displayOrder)
    // Derived from the verified key; client-sent urls are ignored so the
    // stored image is always the member's own CDN object.
    const coverUrl = s3PublicUrl(orderedAssets[0].s3Key)

    const { data: receipt, error: receiptError } = await admin
      .from('loyalty_receipts')
      .insert({
        member_id: member.loyaltyMember.id,
        image_url: coverUrl,
        status: 'pending',
        drink_slug: resolvedDrinkSlug,
        claimed_items: claimedItems,
      })
      .select('*')
      .single()

    if (receiptError || !receipt) {
      console.error('[portal/receipts POST] Insert receipt failed:', receiptError)
      return NextResponse.json({ error: 'Failed to save receipt' }, { status: 500 })
    }

    const assetRows = orderedAssets.map((a, i) => ({
      receipt_id: receipt.id,
      s3_key: a.s3Key,
      url: s3PublicUrl(a.s3Key),
      mime_type: a.mimeType || null,
      width: a.width ?? null,
      height: a.height ?? null,
      file_size_bytes: a.fileSizeBytes ?? null,
      display_order: i,
    }))

    const { data: assets, error: assetError } = await admin
      .from('loyalty_receipt_assets')
      .insert(assetRows)
      .select('*')

    if (assetError) {
      console.error('[portal/receipts POST] Insert assets failed:', assetError)
      // Rollback the parent receipt so we don't leave an empty row.
      await admin.from('loyalty_receipts').delete().eq('id', receipt.id)
      return NextResponse.json({ error: 'Failed to save receipt images' }, { status: 500 })
    }

    return NextResponse.json({
      receipt: withPrivateImages(
        memberReceiptView(receipt) as { id: string; image_url?: string | null },
        (assets || []) as Array<{ id: string; url?: string | null }>,
        memberReceiptImagePath
      ),
    })
  } catch (error) {
    console.error('[portal/receipts POST] Failed:', error)
    return NextResponse.json({ error: 'Receipt upload failed' }, { status: 500 })
  }
}
