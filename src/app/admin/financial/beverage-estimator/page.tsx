import { requireStaffPage } from '@/lib/auth/require-staff-page'
import EstimatorClient from './EstimatorClient'
import { ESTIMATOR_DEFAULTS, LINE_ITEM_ORDER, OVER_40K_BUCKETS, UNDER_40K_BUCKETS } from './pricing-data'

export const dynamic = 'force-dynamic'

/**
 * Co-packer pricing is confidential, so this page is rendered on the server
 * for signed-in staff only and passes it to the estimator as props.
 */
export default async function BeverageEstimatorPage() {
  await requireStaffPage('/admin/financial/beverage-estimator')
  return (
    <EstimatorClient
      underBuckets={UNDER_40K_BUCKETS}
      overBuckets={OVER_40K_BUCKETS}
      lineItemOrder={LINE_ITEM_ORDER}
      defaults={ESTIMATOR_DEFAULTS}
    />
  )
}
