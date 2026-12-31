import { Truck } from 'lucide-react'
import { FREE_SHIPPING } from '@/lib/shop/free-shipping'
import { BoxMath } from '@/components/free-shipping/BoxMath'

/** Compact free-shipping card for product pages — sits beside the add-to-cart. */
export function FreeShippingCallout() {
  return (
    <div className="relative mb-6 rounded-2xl border border-[#FFD700]/40 bg-gradient-to-br from-[#FFD700]/15 via-untamed-black-card to-untamed-black-card p-5 overflow-hidden">
      <div className="flavor-rule absolute inset-x-0 top-0 h-1" aria-hidden="true" />
      <p className="flex items-center gap-2 font-condensed font-bold uppercase text-untamed-white text-2xl tracking-wide leading-tight">
        <Truck className="w-5 h-5 shrink-0 text-[#FFD700]" aria-hidden="true" />
        Free shipping on ${FREE_SHIPPING.threshold}+
      </p>
      <p className="text-[#FFD700]/90 text-sm font-medium mt-1 mb-4">{FREE_SHIPPING.autoApplyNote}</p>
      <BoxMath size="sm" />
    </div>
  )
}
