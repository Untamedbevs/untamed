import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveStaff } from '@/lib/auth/resolve-staff'
import { loadWorkQueue } from '@/lib/ops/work-queue'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/work-queue
 *
 * How many items are waiting in each queue this staff member may see. Counts
 * only, no customer data.
 */
export async function GET() {
  const staff = await resolveStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const queues = await loadWorkQueue(createAdminClient(), staff.role)
  return NextResponse.json({ queues, total: queues.reduce((sum, queue) => sum + queue.count, 0) })
}
