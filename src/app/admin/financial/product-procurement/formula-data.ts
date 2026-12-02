import 'server-only'

/**
 * Drink formulas (ingredients, suppliers, supplier codes) and the production overage tiers.
 *
 * Confidential. This module is server-only: the page (a server component)
 * checks the signed-in staff member and hands the data to the client component
 * as props, so it is sent only to staff and never ships in the public
 * JavaScript bundle. Do not import it from a 'use client' file (the build
 * fails if you do); `import type` is fine.
 */

// ---------------------------------------------------------------------------
// Overage tiers — from the spreadsheet's ISBETWEEN formula
// ---------------------------------------------------------------------------

export interface OverageTier {
  min: number
  max: number | null
  factor: number
}

export const OVERAGE_TIERS: OverageTier[] = [
  { min: 0, max: 999, factor: 2 },
  { min: 1000, max: 1999, factor: 1.5 },
  { min: 2000, max: 4999, factor: 1.35 },
  { min: 5000, max: 9999, factor: 1.3 },
  { min: 10000, max: 24999, factor: 1.25 },
  { min: 25000, max: 49999, factor: 1.15 },
  { min: 50000, max: 100000, factor: 1.1 },
  { min: 100001, max: null, factor: 1.05 },
]

// ---------------------------------------------------------------------------
// Drink formula data — extracted from the Excel "Formula" sheet
// ---------------------------------------------------------------------------

export interface Ingredient {
  name: string
  supplier: string
  code: string
  percent: number
}

export interface DrinkFormula {
  id: string
  name: string
  subtitle: string
  color: string
  servingOz: number
  density: number
  brix: number
  ingredients: Ingredient[]
}

export const DRINKS: DrinkFormula[] = [
  {
    id: 'dirty-martini',
    name: 'Dirty Martini',
    subtitle: 'Cougar',
    color: '#4A7C0F',
    servingOz: 12,
    density: 8.3291,
    brix: 1.1,
    ingredients: [
      { name: 'Filtered Water', supplier: 'Plant', code: 'n/a', percent: 74.15 },
      { name: '190 Proof Grain Ethyl Alcohol', supplier: 'Ultrapure', code: 'n/a', percent: 12.7 },
      { name: 'Cane Sugar', supplier: 'IFPC', code: '202789', percent: 3 },
      { name: 'Dirty Martini Olive Juice (Main and Geary)', supplier: 'The Olive Packing Company', code: 'n/a', percent: 10 },
      { name: 'Citric Acid', supplier: 'IFPC', code: '202661', percent: 0.15 },
    ],
  },
  {
    id: 'espresso',
    name: 'Espresso',
    subtitle: 'Black Panther',
    color: '#9B30FF',
    servingOz: 12,
    density: 8.4969,
    brix: 1.0,
    ingredients: [
      { name: 'Filtered Water', supplier: 'Plant', code: 'n/a', percent: 73.7 },
      { name: '190 Proof Grain Ethyl Alcohol', supplier: 'Ultrapure', code: 'n/a', percent: 12.7 },
      { name: 'Cane Sugar', supplier: 'IFPC', code: '202789', percent: 8 },
      { name: 'Espresso Coffee Extract #1592', supplier: 'Finlays', code: '1592', percent: 5 },
      { name: 'Vanilla Caramel Flavor Natural Type', supplier: 'Sapphire Flavors', code: 'SFF-257076', percent: 0.2 },
      { name: 'Cocoa Flavor Natural WONF', supplier: 'Sapphire Flavors', code: 'SFF-257072', percent: 0.2 },
      { name: 'Citric Acid', supplier: 'IFPC', code: '202661', percent: 0.2 },
    ],
  },
  {
    id: 'lemon-drop',
    name: 'Lemon Drop',
    subtitle: 'Cheetah',
    color: '#D4D700',
    servingOz: 12,
    density: 8.5244,
    brix: 1.2,
    ingredients: [
      { name: 'Filtered Water', supplier: 'Plant', code: 'n/a', percent: 73.98 },
      { name: '190 Proof Grain Ethyl Alcohol', supplier: 'Ultrapure', code: 'n/a', percent: 12.7 },
      { name: 'Cane Sugar', supplier: 'IFPC', code: '202789', percent: 8.8 },
      { name: 'Lemon Juice Concentrate 400 GPL', supplier: 'Greenwood Associates', code: 'LEJC40F-0001-PA51', percent: 4 },
      { name: 'Lemon Flavor Natural WONF', supplier: 'Sapphire Flavors', code: 'SFF-257074', percent: 0.4 },
      { name: 'Juicy Enhancer Flavor Natural Type', supplier: 'Sapphire Flavors', code: 'SFF-257073', percent: 0.1 },
      { name: 'EXBERRY Shade "Bright Yellow"', supplier: 'GNT', code: '23000001', percent: 0.02 },
    ],
  },
  {
    id: 'peach-rosemary',
    name: 'Peach Rosemary',
    subtitle: 'Lioness',
    color: '#E87511',
    servingOz: 12,
    density: 8.456,
    brix: 1.2,
    ingredients: [
      { name: 'Filtered Water', supplier: 'Plant', code: 'n/a', percent: 75.8 },
      { name: '190 Proof Grain Ethyl Alcohol', supplier: 'Ultrapure', code: 'n/a', percent: 12.7 },
      { name: 'Cane Sugar', supplier: 'IFPC', code: '202789', percent: 7 },
      { name: 'Peach Juice Concentrate 68 Brix', supplier: 'Greenwood Associates', code: 'PCJC68F-L001-DR00', percent: 4 },
      { name: 'Yellow Peach Flavor Natural Type', supplier: 'Sapphire Flavors', code: 'SFF-257077', percent: 0.3 },
      { name: 'Rosemary Flavor Natural WONF', supplier: 'Sapphire Flavors', code: 'SFF-257075', percent: 0.05 },
      { name: 'EXBERRY Shade "Mandarin"', supplier: 'GNT', code: '429340', percent: 0.05 },
      { name: 'Citric Acid', supplier: 'IFPC', code: '202661', percent: 0.1 },
    ],
  },
]

export const COMMON_INGREDIENT_NAMES: string[] = [
  '190 Proof Grain Ethyl Alcohol',
  'Cane Sugar',
  'Citric Acid',
]
