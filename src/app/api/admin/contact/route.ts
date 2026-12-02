import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMemberDataStaff } from '@/lib/auth/resolve-staff'

export async function GET() {
  // Customer contact details: not for limited contractors (canViewContacts).
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const supabase = createAdminClient()

    const { data: submissions, error } = await supabase
      .from('contact_submissions')
      // Not the visitor's IP address or browser: nobody answering mail needs them.
      .select('id, name, email, subject, message, status, admin_notes, replied_at, created_at')
      .order('created_at', { ascending: false })

    if (error) throw error

    const statusCounts: Record<string, number> = {}
    for (const sub of submissions || []) {
      statusCounts[sub.status] = (statusCounts[sub.status] || 0) + 1
    }

    return NextResponse.json({
      submissions: submissions || [],
      statusCounts,
      total: submissions?.length || 0,
    })
  } catch {
    return NextResponse.json({ error: 'Failed to load contact submissions' }, { status: 500 })
  }
}
