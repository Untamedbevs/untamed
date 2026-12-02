import 'server-only'

/**
 * Co-packer pricing by volume, and the facility and SKU fees the cost estimator starts from.
 *
 * Confidential. This module is server-only: the page (a server component)
 * checks the signed-in staff member and hands the data to the client component
 * as props, so it is sent only to staff and never ships in the public
 * JavaScript bundle. Do not import it from a 'use client' file (the build
 * fails if you do); `import type` is fine.
 */

// ---------------------------------------------------------------------------
// Pricing data extracted from the two Excel workbooks
// ---------------------------------------------------------------------------

export type PricingBucket = {
  label: string
  min: number
  max: number | null
  items: Record<string, number>
}

export const UNDER_40K_BUCKETS: PricingBucket[] = [
  {
    label: '1,000 – 1,999 cans',
    min: 1000,
    max: 1999,
    items: {
      'Cans + Ends': 0.19,
      Bundling: 0.05,
      Labels: 0.25,
      Packaging: 0.10,
      Ingredients: 1.00,
    },
  },
  {
    label: '2,000 – 4,999 cans',
    min: 2000,
    max: 4999,
    items: {
      'Cans + Ends': 0.19,
      Bundling: 0.05,
      Labels: 0.20,
      Packaging: 0.10,
      Ingredients: 0.75,
    },
  },
  {
    label: '5,000 – 9,999 cans',
    min: 5000,
    max: 9999,
    items: {
      'Cans + Ends': 0.19,
      Bundling: 0.05,
      Labels: 0.16,
      Packaging: 0.10,
      Ingredients: 0.60,
    },
  },
  {
    label: '10,000 – 24,999 cans',
    min: 10000,
    max: 24999,
    items: {
      'Cans + Ends': 0.19,
      Bundling: 0.05,
      Labels: 0.16,
      Packaging: 0.10,
      Ingredients: 0.40,
    },
  },
  {
    label: '25,000 – 39,999 cans',
    min: 25000,
    max: 39999,
    items: {
      'Cans + Ends': 0.19,
      Bundling: 0.05,
      Labels: 0.16,
      Packaging: 0.10,
      Ingredients: 0.25,
    },
  },
]

export const OVER_40K_BUCKETS: PricingBucket[] = [
  {
    label: '40,000 – 99,999 cans',
    min: 40000,
    max: 99999,
    items: {
      Tolling: 0.35,
      Bundling: 0.05,
      'Cans + Ends': 0.18,
      Labels: 0.16,
      Packaging: 0.07,
      Ingredients: 0.30,
    },
  },
  {
    label: '100,000 – 499,999 cans',
    min: 100000,
    max: 499999,
    items: {
      Tolling: 0.33,
      Bundling: 0.05,
      'Cans + Ends': 0.17,
      Labels: 0.12,
      Packaging: 0.06,
      Ingredients: 0.20,
    },
  },
  {
    label: '500,000+ cans',
    min: 500000,
    max: null,
    items: {
      Tolling: 0.30,
      Bundling: 0.04,
      'Cans + Ends': 0.17,
      Labels: 0.09,
      Packaging: 0.05,
      Ingredients: 0.15,
    },
  },
]

export interface EstimatorDefaults {
  facilityRental: number
  skuFee: number
  minCans: number
  facilityThreshold: number
}

export const ESTIMATOR_DEFAULTS: EstimatorDefaults = {
  facilityRental: 12500,
  skuFee: 1500,
  minCans: 1000,
  facilityThreshold: 40000,
}

export const LINE_ITEM_ORDER: string[] = [
  'Tolling',
  'Bundling',
  'Cans + Ends',
  'Labels',
  'Packaging',
  'Ingredients',
]
