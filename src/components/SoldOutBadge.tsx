import { Ban } from 'lucide-react'

interface SoldOutBadgeProps {
  /** Tiny version for tight spots like the shop's flavor picker. */
  compact?: boolean
  className?: string
}

/** Pill for a drink flagged `outOfStock` in lib/drinks. */
export function SoldOutBadge({ compact = false, className = '' }: SoldOutBadgeProps) {
  return (
    <span
      className={`inline-flex items-center justify-center whitespace-nowrap rounded-full bg-white font-condensed font-bold uppercase text-untamed-black shadow-[0_2px_10px_rgba(0,0,0,0.5)] ${
        compact ? 'gap-0.5 px-1.5 py-0.5 text-[10px] leading-none tracking-wide sm:px-2 sm:text-xs' : 'gap-1 px-3 py-1 text-sm tracking-wider'
      } ${className}`}
    >
      <Ban className={compact ? 'h-2.5 w-2.5 shrink-0 sm:h-3 sm:w-3' : 'h-3.5 w-3.5 shrink-0'} aria-hidden="true" />
      Sold out
    </span>
  )
}
