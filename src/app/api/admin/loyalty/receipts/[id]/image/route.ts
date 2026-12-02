export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMemberDataStaff } from '@/lib/auth/resolve-staff'
import { receiptImageKey } from '@/lib/receipts/images'
import { signedGetUrl } from '@/lib/storage/s3'

const PRIVATE = { 'Cache-Control': 'private, no-store' }

/**
 * GET /api/admin/loyalty/receipts/[id]/image[?asset=<id>]
 *
 * A receipt photo for the staff who review receipts (not limited
 * contractors): redirects to a storage link that works for five minutes.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: PRIVATE })

  try {
    const { id } = await params
    const admin = createAdminClient()
    const { data: receipt, error } = await admin
      .from('loyalty_receipts')
      .select('id, image_url')
      .eq('id', id)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!receipt) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE })

    const key = await receiptImageKey(admin, receipt as { id: string; image_url: string | null }, request.nextUrl.searchParams.get('asset'))
    if (!key) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE })

    return NextResponse.redirect(await signedGetUrl(key), { status: 302, headers: PRIVATE })
  } catch (err) {
    console.error('[admin/loyalty/receipts/image] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load the photo' }, { status: 500, headers: PRIVATE })
  }
}
