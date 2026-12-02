import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { VIEW_AS_COOKIE } from '@/lib/auth/view-as-cookie'
import { decideAdminRoute } from '@/lib/auth/admin-access'
import {
  DECK_COOKIE,
  DECK_COOKIE_MAX_AGE_SECONDS,
  DECK_TOKEN_PARAM,
  deckCookieValue,
  isDeckPath,
  matchDeckShareToken,
} from '@/lib/auth/deck-access'

export async function middleware(request: NextRequest) {
  // View As is read-only: while an admin views the portal as a member, refuse
  // every portal write. Other portal API requests pass straight through.
  if (request.nextUrl.pathname.startsWith('/api/portal/')) {
    const isRead = request.method === 'GET' || request.method === 'HEAD'
    if (!isRead && request.cookies.has(VIEW_AS_COOKIE)) {
      return NextResponse.json(
        { error: 'VIEW_AS_READ_ONLY', message: 'View As is read-only. Exit View As to make changes.' },
        { status: 403 }
      )
    }
    return NextResponse.next()
  }

  const pathname = request.nextUrl.pathname

  // A deck share link: check the token, remember it in an httpOnly cookie and
  // send the visitor to the clean URL. The page itself decides who may see the
  // deck (staff or a valid cookie; see lib/auth/deck-access.ts), so a wrong
  // token simply lands on its 404.
  if (isDeckPath(pathname) && request.nextUrl.searchParams.has(DECK_TOKEN_PARAM)) {
    const token = await matchDeckShareToken(request.nextUrl.searchParams.get(DECK_TOKEN_PARAM))
    const clean = request.nextUrl.clone()
    clean.searchParams.delete(DECK_TOKEN_PARAM)
    const response = NextResponse.redirect(clean, 303)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('Referrer-Policy', 'no-referrer')
    if (token) {
      response.cookies.set(DECK_COOKIE, await deckCookieValue(token), {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: DECK_COOKIE_MAX_AGE_SECONDS,
      })
    }
    return response
  }

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLIC_API_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options as never)
          )
        },
      },
    }
  )

  const {
    data: { user },
  } = await supabase.auth.getUser()

  /** A redirect to `path` (query string kept) that also keeps any session cookies Supabase refreshed during this request. */
  function redirectTo(path: string, edit?: (url: URL) => void) {
    const url = request.nextUrl.clone()
    url.pathname = path
    edit?.(url)
    const response = NextResponse.redirect(url)
    supabaseResponse.cookies.getAll().forEach((cookie) => response.cookies.set(cookie))
    return response
  }

  const isAdminRoute = pathname === '/admin' || pathname.startsWith('/admin/')

  const isPortalRoute = pathname.startsWith('/portal')
  const isPortalPublicRoute =
    pathname === '/portal/login' || pathname.startsWith('/portal/auth')

  if (isAdminRoute) {
    // A session is not enough: customers have one too. Only an active row in
    // `staff` opens the admin. RLS lets a user read their own staff row and
    // nothing else, so this uses the visitor's own session; a failed lookup
    // counts as "not staff".
    let staff: { role: string; is_active: boolean | null } | null = null
    if (user) {
      const { data, error } = await supabase
        .from('staff')
        .select('role, is_active')
        .eq('auth_user_id', user.id)
        .maybeSingle()
      if (error) console.error('[middleware] staff lookup failed; treating as not staff:', error.message)
      staff = error ? null : data
    }

    const decision = decideAdminRoute({ pathname, signedIn: !!user, staff })
    if (decision.action === 'redirect') return redirectTo(decision.to)
    return supabaseResponse
  }

  if (isPortalRoute && !isPortalPublicRoute && !user) {
    return redirectTo('/portal/login', (url) => url.searchParams.set('returnTo', pathname + request.nextUrl.search))
  }

  if (pathname === '/portal/login' && user) {
    return redirectTo('/portal')
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/admin/:path*',
    '/portal/:path*',
    '/api/portal/:path*',
    '/pitch/:path*',
    '/briefing/:path*',
  ],
}
