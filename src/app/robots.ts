import type { MetadataRoute } from 'next'
import { SITE_URL } from '@/lib/site-pages'

/**
 * /robots.txt.
 *
 * Private areas (admin, portal, decks, email-link pages, ad landing pages) are
 * deliberately NOT listed here. They are kept out of search results by a
 * `noindex` header (next.config.ts) and by sign-in, and a crawler has to be
 * allowed to fetch a page to see that header: blocking them here is what
 * leaves a bare address stuck in results, which is how both login pages got
 * indexed. Only things with nothing to index are blocked: the API, and the
 * QR-code short links, which redirect with campaign tags a crawler would
 * otherwise record as scans.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/api/', '/r/'] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  }
}
