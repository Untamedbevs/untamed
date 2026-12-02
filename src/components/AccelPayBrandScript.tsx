'use client'

import Script from 'next/script'
import { usePathname } from 'next/navigation'
import { isPrivateEmailPath } from '@/lib/email/private-paths'

/**
 * Where the cart script is loaded from. NEXT_PUBLIC_ACCELPAY_SCRIPT_URL is for
 * local testing only: it lets the site run against a stand-in for the cart,
 * so the shop can be exercised without creating carts or orders at AccelPay.
 * Leave it unset everywhere else.
 */
const BRAND_SCRIPT_URL = process.env.NEXT_PUBLIC_ACCELPAY_SCRIPT_URL || 'https://cart.accelpay.io/scripts/brand.js'

/** AccelPay cart embed; skipped on email-link pages (see private-paths). */
export function AccelPayBrandScript() {
  const pathname = usePathname()
  if (isPrivateEmailPath(pathname)) return null
  return <Script src={BRAND_SCRIPT_URL} strategy="afterInteractive" />
}
