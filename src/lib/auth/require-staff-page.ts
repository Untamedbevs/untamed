import 'server-only'
import { redirect } from 'next/navigation'
import { resolveStaff, type StaffMember } from '@/lib/auth/resolve-staff'
import { ADMIN_HOME_PATH, ADMIN_LOGIN_PATH, NON_STAFF_HOME_PATH, canOpenAdminPath } from '@/lib/auth/admin-access'
import { createClient } from '@/lib/supabase/server'

/**
 * Server-side gate for an admin page that renders confidential data.
 *
 * The middleware already keeps non-staff out of /admin. Pages whose content
 * is confidential in itself (formulas, supplier pricing, the handbook) call
 * this too, so the data is only ever rendered for an active staff member
 * whose role may open `pathname`, whatever happens to the middleware.
 */
export async function requireStaffPage(pathname: string): Promise<StaffMember> {
  const staff = await resolveStaff()
  if (!staff) {
    const { data: { user } } = await (await createClient()).auth.getUser()
    redirect(user ? NON_STAFF_HOME_PATH : ADMIN_LOGIN_PATH)
  }
  if (!canOpenAdminPath(staff.role, pathname)) redirect(ADMIN_HOME_PATH)
  return staff
}
