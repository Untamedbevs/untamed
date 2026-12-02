import { memberReceiptView } from '@/lib/receipts/member-view'
import { memberReceiptImagePath, withPrivateImages } from '@/lib/receipts/images'
import { NextRequest, NextResponse } from 'next/server'
import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { getS3Client } from '@/lib/storage/s3'

export const dynamic = 'force-dynamic'

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const member = await resolveMember()
  if (!member) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!member.loyaltyMember) {
    return NextResponse.json({ error: 'NOT_A_LOYALTY_MEMBER' }, { status: 403 })
  }

  const admin = createAdminClient()
  const { data: receipt, error } = await admin
    .from('loyalty_receipts')
    .select('*')
    .eq('id', id)
    .eq('member_id', member.loyaltyMember.id)
    .maybeSingle()

  if (error) {
    console.error('[portal/receipts/:id GET] Lookup failed:', error.message)
    return NextResponse.json({ error: 'Failed to load receipt' }, { status: 500 })
  }
  if (!receipt) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const { data: assets } = await admin
    .from('loyalty_receipt_assets')
    .select('*')
    .eq('receipt_id', id)
    .order('display_order', { ascending: true })

  return NextResponse.json({
    receipt: withPrivateImages(
      memberReceiptView(receipt) as { id: string; image_url?: string | null },
      (assets || []) as Array<{ id: string; url?: string | null }>,
      memberReceiptImagePath
    ),
  })
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!member.loyaltyMember) {
      return NextResponse.json({ error: 'NOT_A_LOYALTY_MEMBER' }, { status: 403 })
    }

    const admin = createAdminClient()
    const { data: receipt } = await admin
      .from('loyalty_receipts')
      .select('id, status, member_id')
      .eq('id', id)
      .maybeSingle()

    if (!receipt) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }
    if (receipt.member_id !== member.loyaltyMember.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    if (receipt.status !== 'pending') {
      return NextResponse.json(
        { error: 'Cannot delete after review. Contact support if needed.' },
        { status: 400 }
      )
    }

    // The files are listed first (deleting the receipt removes these rows),
    // but nothing is removed from storage until the receipt itself is gone.
    const { data: assets, error: assetsError } = await admin
      .from('loyalty_receipt_assets')
      .select('s3_key')
      .eq('receipt_id', id)
    if (assetsError) throw new Error(`could not list the receipt's files: ${assetsError.message}`)

    // Withdraw it only if it is still this member's and still pending, in one
    // statement. The check above and a delete by id alone left a gap: staff
    // could approve in between, and the member would keep the points while
    // the photo that earned them was deleted. Now exactly one side wins.
    const { data: withdrawn, error: deleteError } = await admin
      .from('loyalty_receipts')
      .delete()
      .eq('id', id)
      .eq('member_id', member.loyaltyMember.id)
      .eq('status', 'pending')
      .select('id')
    if (deleteError) throw new Error(`could not delete the receipt: ${deleteError.message}`)
    if (!withdrawn || withdrawn.length === 0) {
      // Reviewed while this request was on its way: the same answer as above.
      return NextResponse.json(
        { error: 'Cannot delete after review. Contact support if needed.' },
        { status: 400 }
      )
    }

    const bucket = process.env.AWS_S3_BUCKET!
    const s3 = getS3Client()

    for (const asset of assets || []) {
      try {
        await s3.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: asset.s3_key })
        )
      } catch (err) {
        console.warn(
          `[portal/receipts DELETE] Failed to delete S3 object ${asset.s3_key}:`,
          err
        )
      }
    }

    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error('[portal/receipts DELETE] Failed:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Delete failed' }, { status: 500 })
  }
}
