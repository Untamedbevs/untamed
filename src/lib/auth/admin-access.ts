/**
 * Who may open which admin page.
 *
 * One list, used by both the middleware (which enforces it on every request)
 * and the admin sidebar (which hides what a role can't open), so the two
 * can't drift apart. No imports: the middleware runs on the edge runtime.
 *
 * The admin APIs do their own role checks (resolveStaff, resolveMemberDataStaff,
 * resolveAdmin in resolve-staff.ts); this file is about pages.
 */

export const ADMIN_LOGIN_PATH = '/admin/login'
export const ADMIN_HOME_PATH = '/admin'
/** Where a signed-in customer who wanders into /admin is sent. */
export const NON_STAFF_HOME_PATH = '/portal'

/** Limited contractors don't see member data, contact records, leads or the financial tools. */
export const CONTRACTOR_LIMITED_BLOCKED_PATHS = [
  '/admin/loyalty',
  '/admin/orders',
  '/admin/ugc',
  '/admin/financial',
  '/admin/contact',
  '/admin/crm/contacts',
  '/admin/crm/outreach',
  '/admin/crm/email/settings',
  '/admin/influencers',
]

/**
 * Blocked for limited contractors as this page only, not the pages under it:
 * the retail workbench lists leads (people's contact details), while
 * Locations, Performance, Meta Ads and the UTM builder beneath it do not.
 */
export const CONTRACTOR_LIMITED_BLOCKED_EXACT = ['/admin/retail']

/** Admins and super admins only (not contractors). */
export const ADMIN_ONLY_PATHS = ['/admin/view-as', '/admin/rewards', '/admin/system']

/** Super admins only. */
export const SUPER_ADMIN_ONLY_PATHS = ['/admin/staff', '/admin/fonts']

/** Whether a path is this href or a page under it (/admin/crm/blast/123 is under /admin/crm/blast; /admin/referral-hq is not under /admin/referrals). */
export function isUnder(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`)
}

function underAny(pathname: string, hrefs: string[]): boolean {
  return hrefs.some((href) => isUnder(pathname, href))
}

/** Whether an active staff member with `role` may open the admin page at `pathname`. */
export function canOpenAdminPath(role: string | null | undefined, pathname: string): boolean {
  if (!role) return false
  if (role === 'super_admin') return true
  if (underAny(pathname, SUPER_ADMIN_ONLY_PATHS)) return false
  if (role === 'admin') return true
  if (underAny(pathname, ADMIN_ONLY_PATHS)) return false
  if (role === 'contractor_limited') {
    if (underAny(pathname, CONTRACTOR_LIMITED_BLOCKED_PATHS)) return false
    if (CONTRACTOR_LIMITED_BLOCKED_EXACT.includes(pathname.replace(/\/+$/, '') || '/')) return false
  }
  return true
}

export interface AdminGateInput {
  pathname: string
  /** A Supabase session exists (the user may be a customer). */
  signedIn: boolean
  /** The user's row in `staff`, or null when they have none. */
  staff: { role: string; is_active: boolean | null } | null
}

export type AdminGateDecision = { action: 'allow' } | { action: 'redirect'; to: string }

/**
 * The decision for one request to /admin or anything under it.
 *
 * Signing in is not enough: portal customers have Supabase sessions too. Only
 * an active row in `staff` opens the admin. A signed-in customer is sent to
 * the portal (not back to the login page, which would loop), and staff are
 * kept out of pages their role can't use.
 */
export function decideAdminRoute({ pathname, signedIn, staff }: AdminGateInput): AdminGateDecision {
  const activeStaff = staff && staff.is_active === true ? staff : null
  const onLogin = pathname === ADMIN_LOGIN_PATH

  if (onLogin) {
    // A customer stays on the login page so a staff member can sign in over
    // their session; only staff skip it.
    return activeStaff ? { action: 'redirect', to: ADMIN_HOME_PATH } : { action: 'allow' }
  }

  if (!signedIn) return { action: 'redirect', to: ADMIN_LOGIN_PATH }
  if (!activeStaff) return { action: 'redirect', to: NON_STAFF_HOME_PATH }
  if (!canOpenAdminPath(activeStaff.role, pathname)) return { action: 'redirect', to: ADMIN_HOME_PATH }
  return { action: 'allow' }
}
