export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMember } from '@/lib/auth/resolve-member'
import { receiptImageKey } from '@/lib/receipts/images'
import { signedGetUrl } from '@/lib/storage/s3'

const PRIVATE = { 'Cache-Control': 'private, no-store' }

/**
 * GET /api/portal/receipts/[id]/image[?asset=<id>]
 *
 * A member's own receipt photo: checks the receipt is theirs, then redirects
 * to a storage link that works for five minutes.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const member = await resolveMember()
    if (!member) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: PRIVATE })
    if (!member.loyaltyMember) return NextResponse.json({ error: 'NOT_A_LOYALTY_MEMBER' }, { status: 403, headers: PRIVATE })

    const admin = createAdminClient()
    const { data: receipt, error } = await admin
      .from('loyalty_receipts')
      .select('id, member_id, image_url')
      .eq('id', id)
      .eq('member_id', member.loyaltyMember.id)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!receipt) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE })

    const key = await receiptImageKey(admin, receipt as { id: string; image_url: string | null }, request.nextUrl.searchParams.get('asset'))
    if (!key) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE })

    return NextResponse.redirect(await signedGetUrl(key), { status: 302, headers: PRIVATE })
  } catch (err) {
    console.error('[portal/receipts/image] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load the photo' }, { status: 500, headers: PRIVATE })
  }
}
