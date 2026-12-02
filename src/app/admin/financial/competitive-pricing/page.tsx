import { requireStaffPage } from '@/lib/auth/require-staff-page'
import CompetitivePricingClient from './CompetitivePricingClient'
import { COMPETITORS, UNTAMED_PRODUCTS } from './pricing-data'

export const dynamic = 'force-dynamic'

/**
 * The pricing research is confidential, so this page is rendered on the server
 * for signed-in staff only and passes it to the comparison tool as props.
 */
export default async function CompetitivePricingPage() {
  await requireStaffPage('/admin/financial/competitive-pricing')
  return <CompetitivePricingClient competitors={COMPETITORS} untamedProducts={UNTAMED_PRODUCTS} />
}
