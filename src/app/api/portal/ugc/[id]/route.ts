import { NextRequest, NextResponse } from 'next/server'
import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { getS3Client } from '@/lib/storage/s3'
import { isOwnOriginalUgcUploadKey } from '@/lib/video/mediaconvert'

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

  const admin = createAdminClient()
  const { data: submission, error } = await admin
    .from('ugc_submissions')
    .select('*')
    .eq('id', id)
    .eq('auth_user_id', member.authUserId)
    .maybeSingle()

  if (error) {
    console.error('[portal/ugc/:id GET] Lookup failed:', error.message)
    return NextResponse.json({ error: 'Failed to load submission' }, { status: 500 })
  }
  if (!submission) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const { data: assets } = await admin
    .from('ugc_submission_assets')
    .select('*')
    .eq('submission_id', id)
    .order('display_order', { ascending: true })

  return NextResponse.json({
    submission: { ...submission, assets: assets || [] },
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

    const admin = createAdminClient()
    const { data: submission } = await admin
      .from('ugc_submissions')
      .select('id, status, auth_user_id')
      .eq('id', id)
      .maybeSingle()

    if (!submission) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }
    if (submission.auth_user_id !== member.authUserId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    if (submission.status !== 'pending') {
      return NextResponse.json(
        { error: 'Cannot delete after review. Contact support if needed.' },
        { status: 400 }
      )
    }

    // The files are listed first (deleting the post removes these rows), but
    // nothing is removed from storage until the post itself is gone.
    const { data: assets, error: assetsError } = await admin
      .from('ugc_submission_assets')
      .select('s3_key')
      .eq('submission_id', id)
    if (assetsError) throw new Error(`could not list the post's files: ${assetsError.message}`)

    // Withdraw it only if it is still this member's and still pending, in one
    // statement, so a staff approval landing at the same moment cannot leave
    // an approved, paid post with its photos deleted.
    const { data: withdrawn, error: deleteError } = await admin
      .from('ugc_submissions')
      .delete()
      .eq('id', id)
      .eq('auth_user_id', member.authUserId)
      .eq('status', 'pending')
      .select('id')
    if (deleteError) throw new Error(`could not delete the post: ${deleteError.message}`)
    if (!withdrawn || withdrawn.length === 0) {
      return NextResponse.json(
        { error: 'This post has just been reviewed, so it can no longer be deleted. Contact support if needed.' },
        { status: 409 }
      )
    }

    const bucket = process.env.AWS_S3_BUCKET!
    const s3 = getS3Client()

    for (const asset of assets || []) {
      // Only delete the member's own original uploads. Asset rows written
      // directly through the database (allowed until migration 00034 is
      // applied) could name a library file or another member's upload.
      if (!isOwnOriginalUgcUploadKey(asset.s3_key, member.authUserId)) {
        console.warn('[portal/ugc DELETE] Skipping S3 delete of a key outside the member\'s uploads')
        continue
      }
      try {
        await s3.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: asset.s3_key })
        )
      } catch (err) {
        console.warn(
          `[portal/ugc DELETE] Failed to delete S3 object ${asset.s3_key}:`,
          err
        )
      }
    }

    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error('[portal/ugc DELETE] Failed:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Delete failed' }, { status: 500 })
  }
}
