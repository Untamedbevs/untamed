/**
 * The public pages search engines should know about, used by /sitemap.xml.
 * Signed-in areas, staff decks, email-link pages and ad landing pages are left
 * out on purpose (see robots.ts).
 */

import { drinks } from '@/lib/drinks'

export const SITE_URL = 'https://untamedbeverages.com'

export interface SitePage {
  path: string
  priority: number
  changeFrequency: 'daily' | 'weekly' | 'monthly' | 'yearly'
}

export const PUBLIC_PAGES: SitePage[] = [
  { path: '/', priority: 1, changeFrequency: 'weekly' },
  { path: '/shop', priority: 0.9, changeFrequency: 'weekly' },
  ...drinks.map((drink) => ({ path: `/drinks/${drink.slug}`, priority: 0.8, changeFrequency: 'monthly' as const })),
  { path: '/locations', priority: 0.8, changeFrequency: 'weekly' },
  { path: '/rewards', priority: 0.7, changeFrequency: 'monthly' },
  { path: '/referral', priority: 0.5, changeFrequency: 'monthly' },
  { path: '/community', priority: 0.5, changeFrequency: 'daily' },
  { path: '/videos', priority: 0.5, changeFrequency: 'monthly' },
  { path: '/about', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/retail', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/influencers', priority: 0.5, changeFrequency: 'monthly' },
  { path: '/subscribe', priority: 0.4, changeFrequency: 'yearly' },
  { path: '/contact', priority: 0.5, changeFrequency: 'yearly' },
  { path: '/privacy', priority: 0.2, changeFrequency: 'yearly' },
  { path: '/terms', priority: 0.2, changeFrequency: 'yearly' },
]
