import 'server-only'

/**
 * Competitor pricing research and Untamed's own price points.
 *
 * Confidential. This module is server-only: the page (a server component)
 * checks the signed-in staff member and hands the data to the client component
 * as props, so it is sent only to staff and never ships in the public
 * JavaScript bundle. Do not import it from a 'use client' file (the build
 * fails if you do); `import type` is fine.
 */

export type Brand = {
  name: string
  canOz: number
  retailPricePerOz: number
  dtcPricePerOz: number
  packQty: number
  abv: number
  isUntamed?: boolean
  color: string
}

export const COMPETITORS: Brand[] = [
  { name: 'Social Hour', canOz: 8.45, retailPricePerOz: 0.592, dtcPricePerOz: 0, packQty: 4, abv: 0.11, color: '#6366F1' },
  { name: 'Night Owl', canOz: 6.8, retailPricePerOz: 0.74, dtcPricePerOz: 0, packQty: 4, abv: 0.125, color: '#8B5CF6' },
  { name: 'Post Meridiem', canOz: 3.4, retailPricePerOz: 1.32, dtcPricePerOz: 0, packQty: 8, abv: 0.22, color: '#EC4899' },
  { name: 'Top Dog', canOz: 6.8, retailPricePerOz: 0.53, dtcPricePerOz: 0, packQty: 4, abv: 0.125, color: '#14B8A6' },
  { name: 'Tip Top', canOz: 3.4, retailPricePerOz: 1.77, dtcPricePerOz: 0, packQty: 4, abv: 0.22, color: '#F97316' },
  { name: 'Gold Rush', canOz: 8.45, retailPricePerOz: 0.80, dtcPricePerOz: 0, packQty: 4, abv: 0.131, color: '#EAB308' },
  { name: 'Loverboy', canOz: 8.45, retailPricePerOz: 0.59, dtcPricePerOz: 0, packQty: 4, abv: 0.12, color: '#F472B6' },
  { name: 'Straightaway', canOz: 3.45, retailPricePerOz: 1.76, dtcPricePerOz: 0, packQty: 4, abv: 0.23, color: '#22D3EE' },
]

/** Untamed's own line, as the pricing page first shows it (staff can edit it on the page). */
export const UNTAMED_PRODUCTS: Brand[] = [
  { name: 'Untamed', canOz: 12, retailPricePerOz: 0.50, dtcPricePerOz: 0, packQty: 4, abv: 0.15, isUntamed: true, color: '#9B30FF' },
]
