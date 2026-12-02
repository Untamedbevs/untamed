import { holdReasonLabel, purchaseHoldReason } from '@/lib/loyalty/purchase-eligibility'
import { reportError } from '@/lib/ops/alerts'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMemberDataStaff } from '@/lib/auth/resolve-staff'
import { staffReceiptImagePath, withPrivateImages } from '@/lib/receipts/images'
import { CONFIRM_ABOVE_PACKS, MAX_POINTS_PER_RECEIPT, suggestedReceiptPoints } from '@/lib/receipts/limits'

export async function GET(request: NextRequest) {
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const supabase = createAdminClient()
    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status') || 'pending'

    let query = supabase
      .from('loyalty_receipts')
      .select('*, member:loyalty_members(id, email, first_name, points_balance)')
      .order('created_at', { ascending: true })

    if (status !== 'all') {
      query = query.eq('status', status)
    }

    const { data, error } = await query
    if (error) throw error

    // Every photo of each receipt (a long receipt is often two or three
    // shots; only the first used to be shown), as the app's own addresses.
    const rows = (data || []) as Array<{ id: string; image_url?: string | null }>
    const ids = rows.map((r) => r.id)
    const assetsByReceipt = new Map<string, Array<{ id: string; url?: string | null }>>()
    if (ids.length > 0) {
      const { data: assets, error: assetsError } = await supabase
        .from('loyalty_receipt_assets')
        .select('id, receipt_id, display_order')
        .in('receipt_id', ids)
        .order('display_order', { ascending: true })
      if (assetsError) throw assetsError
      for (const asset of (assets || []) as Array<{ id: string; receipt_id: string }>) {
        const list = assetsByReceipt.get(asset.receipt_id) ?? []
        list.push({ id: asset.id })
        assetsByReceipt.set(asset.receipt_id, list)
      }
    }

    return NextResponse.json({
      receipts: rows.map((r) => withPrivateImages(r, assetsByReceipt.get(r.id) ?? [], staffReceiptImagePath)),
    })
  } catch {
    return NextResponse.json({ error: 'Failed to load receipts' }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const supabase = createAdminClient()
    const { receiptId, action, notes, customPoints } = await request.json()

    if (!receiptId || !action) {
      return NextResponse.json(
        { error: 'receiptId and action are required' },
        { status: 400 }
      )
    }

    if (action !== 'approve' && action !== 'reject') {
      return NextResponse.json({ error: 'action must be approve or reject' }, { status: 400 })
    }
    if (
      customPoints !== undefined &&
      customPoints !== null &&
      !(Number.isInteger(customPoints) && customPoints >= 0)
    ) {
      return NextResponse.json(
        { error: 'customPoints must be a whole number, 0 or more' },
        { status: 400 }
      )
    }
    if (typeof customPoints === 'number' && customPoints > MAX_POINTS_PER_RECEIPT) {
      return NextResponse.json(
        { error: `One receipt can be approved for at most ${MAX_POINTS_PER_RECEIPT.toLocaleString('en-US')} points.` },
        { status: 400 }
      )
    }

    const { data: receipt } = await supabase
      .from('loyalty_receipts')
      .select('*')
      .eq('id', receiptId)
      .single()

    if (!receipt) {
      return NextResponse.json({ error: 'Receipt not found' }, { status: 404 })
    }

    if (receipt.status !== 'pending') {
      return NextResponse.json({ error: 'Receipt already reviewed' }, { status: 400 })
    }

    // Default points: sum of self-declared pack quantities × per-receipt rate.
    // Falls back to the flat per-receipt rate when no items were claimed
    // (legacy single-image uploads).
    const claimedItems = Array.isArray(receipt.claimed_items)
      ? (receipt.claimed_items as { drinkSlug: string; quantity: number }[])
      : []
    const totalUnits = claimedItems.reduce(
      (sum, item) => sum + (Number(item.quantity) || 0),
      0
    )
    const defaultPoints = suggestedReceiptPoints(claimedItems)

    // The default is whatever the member typed, times the rate. For a large
    // claim that is not approved on its own: the reviewer states the points,
    // having counted the packs on the photo.
    if (action === 'approve' && typeof customPoints !== 'number' && totalUnits > CONFIRM_ABOVE_PACKS) {
      return NextResponse.json(
        {
          error: `This receipt claims ${totalUnits} 4-packs (${defaultPoints.toLocaleString('en-US')} points). Check the photo and enter the points to award.`,
          needsPoints: true,
          claimedPacks: totalUnits,
          suggestedPoints: defaultPoints,
        },
        { status: 409 }
      )
    }

    const pointsToAward =
      action === 'approve'
        ? typeof customPoints === 'number'
          ? customPoints
          : defaultPoints
        : 0

    // Purchase points by state (off unless REWARDS_ELIGIBILITY_ENFORCED is on):
    // an in-store receipt earns only where the member's state allows purchase
    // points, and never for a trade account. The receipt is left pending, so
    // staff can reject it with a note or approve it once the member qualifies.
    if (action === 'approve' && pointsToAward > 0) {
      const { data: member, error: memberError } = await supabase
        .from('loyalty_members')
        .select('residence_state, is_trade_account')
        .eq('id', receipt.member_id)
        .maybeSingle()
      if (memberError) throw memberError
      const hold = purchaseHoldReason({
        purchaseState: member?.residence_state as string | null | undefined,
        isTradeAccount: member?.is_trade_account as boolean | null | undefined,
      })
      if (hold) {
        return NextResponse.json(
          {
            error: 'NOT_ELIGIBLE',
            message: `This receipt can't earn points: ${holdReasonLabel(hold).replace('ship-to state', "the member's state")}. Reject it with a note, or leave it pending.`,
          },
          { status: 409 }
        )
      }
    }

    // One locked call: only a pending receipt changes, and the status and the
    // points are written together, so two reviewers can't both credit it.
    const { data, error } = await supabase.rpc('loyalty_review_receipt', {
      p_receipt_id: receiptId,
      p_approve: action === 'approve',
      p_points: pointsToAward,
      p_notes: notes || null,
      p_staff_id: staff.id,
    })
    if (error) throw error
    const row = (Array.isArray(data) ? data[0] : data) as
      | { result: string; awarded: number }
      | undefined
    if (row?.result === 'already_reviewed') {
      return NextResponse.json({ error: 'Receipt already reviewed' }, { status: 409 })
    }
    if (row?.result !== 'approved' && row?.result !== 'rejected') {
      return NextResponse.json({ error: 'Receipt not found' }, { status: 404 })
    }

    return NextResponse.json({ ok: true, pointsAwarded: pointsToAward })
  } catch (err) {
    await reportError('api/admin/loyalty/receipts', err)
    return NextResponse.json({ error: 'Review failed' }, { status: 500 })
  }
}
