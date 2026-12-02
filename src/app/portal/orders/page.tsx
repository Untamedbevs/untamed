import Link from 'next/link'
import { redirect } from 'next/navigation'
import { ShoppingBag } from 'lucide-react'
import { resolveMember } from '@/lib/auth/resolve-member'
import { createAdminClient } from '@/lib/supabase/admin'
import { showsPackRewards } from '@/lib/rewards/preview'
import { formatUsd, loadMemberOrders } from '@/lib/rewards/orders'
import { OrderHistory } from '@/components/rewards/OrderGallery'
import { OrderList } from '@/components/portal/OrderList'

export const dynamic = 'force-dynamic'

/**
 * A member's online orders: what they bought, its shipping status and
 * tracking, and the points it earned. Every member sees this page. Members in
 * the Pack Rewards preview get the picture-card gallery; everyone else gets
 * the list in the classic portal's style.
 */
export default async function PortalOrdersPage() {
  const member = await resolveMember()
  if (!member) redirect('/portal/login?returnTo=%2Fportal%2Forders')
  if (!member.loyaltyMember) redirect('/portal')

  const orders = await loadMemberOrders(createAdminClient(), {
    id: member.loyaltyMember.id,
    email: member.loyaltyMember.email,
  }, 60)

  if (!(await showsPackRewards(member))) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-headline text-2xl text-white">Orders</h1>
            <p className="text-sm text-[#A0A0A0]">
              Your orders from our online shop, with shipping status and the points each one earned.
            </p>
          </div>
          <Link
            href="/shop"
            className="bg-[#9B30FF] text-white text-sm font-semibold rounded-full px-4 py-2 inline-flex items-center gap-2 hover:bg-[#7E22CE] transition-colors"
          >
            <ShoppingBag className="w-4 h-4" aria-hidden="true" /> Shop
          </Link>
        </div>
        <OrderList orders={orders} />
        <p className="text-xs text-[#666]">
          Questions about an order?{' '}
          <Link href="/contact" className="underline underline-offset-2 hover:text-white">
            Contact us
          </Link>{' '}
          with the order number.
        </p>
      </div>
    )
  }

  const cans = orders.reduce((sum, o) => sum + o.packCount * 4, 0)
  const spent = orders.reduce((sum, o) => sum + o.totalCents, 0)
  const flavors = new Set(orders.flatMap((o) => o.lines.map((l) => l.drink?.slug).filter(Boolean))).size

  return (
    <div className="space-y-10">
      <header className="pk-enter pk-glass overflow-hidden p-6 sm:p-8">
        <div className="text-[11px] font-semibold uppercase tracking-[0.35em]" style={{ color: 'var(--pk-accent)' }}>
          Your haul
        </div>
        <h1 className="mt-2 font-headline text-5xl uppercase leading-none sm:text-6xl">Orders</h1>
        {orders.length > 0 ? (
          <div className="mt-6 grid grid-cols-3 gap-3 sm:max-w-lg">
            {[
              [cans.toLocaleString('en-US'), 'cans poured'],
              [`${flavors}/4`, 'flavors tried'],
              [formatUsd(spent), 'all-time'],
            ].map(([value, label]) => (
              <div key={label} className="rounded-2xl border border-white/10 bg-black/30 p-3">
                <div className="font-headline text-2xl sm:text-3xl">{value}</div>
                <div className="text-[11px] uppercase tracking-wider text-white/50">{label}</div>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-white/65">Nothing here yet. Online orders show up here with every flavor you bought.</p>
        )}
        <Link
          href="/shop"
          className="mt-6 inline-flex items-center gap-2 rounded-full px-5 py-3 text-sm font-bold text-black"
          style={{ background: 'linear-gradient(100deg, var(--pk-accent), #FFD700)' }}
        >
          <ShoppingBag className="h-4 w-4" /> Shop Untamed
        </Link>
      </header>
      <OrderHistory orders={orders} />
    </div>
  )
}
