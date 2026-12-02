import { requireStaffPage } from '@/lib/auth/require-staff-page'
import ProcurementClient from './ProcurementClient'
import { COMMON_INGREDIENT_NAMES, DRINKS, OVERAGE_TIERS } from './formula-data'

export const dynamic = 'force-dynamic'

/**
 * The drink formulas are confidential, so this page is rendered on the server
 * for signed-in staff only and passes them to the calculator as props.
 */
export default async function ProductProcurementPage() {
  await requireStaffPage('/admin/financial/product-procurement')
  return (
    <ProcurementClient
      drinks={DRINKS}
      commonIngredientNames={COMMON_INGREDIENT_NAMES}
      overageTiers={OVERAGE_TIERS}
    />
  )
}
