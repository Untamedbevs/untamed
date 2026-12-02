import Image from 'next/image'
import Link from 'next/link'
import { ExternalLink, Package, ShoppingBag, Truck } from 'lucide-react'
import { ORDER_STATUS, formatUsd, type MemberOrder, type OrderShipment } from '@/lib/rewards/orders'

const dateLabel = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })

const statusOf = (status: string) => ORDER_STATUS[status] ?? { label: status.replace(/_/g, ' '), tone: '#A0A0A0' }

function ShipmentLine({ shipment, index, total }: { shipment: OrderShipment; index: number; total: number }) {
  const status = shipment.cancelled ? ORDER_STATUS.cancelled : statusOf(shipment.status || 'processing')
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <Truck className="h-4 w-4 shrink-0 text-[#A0A0A0]" aria-hidden="true" />
      {total > 1 && <span className="text-[#A0A0A0]">Box {index + 1} of {total}</span>}
      <span style={{ color: status.tone }}>{status.label}</span>
      {shipment.carrier && <span className="text-xs uppercase tracking-wider text-[#A0A0A0]">{shipment.carrier}</span>}
      {shipment.trackingNumber &&
        (shipment.trackingLink ? (
          <a
            href={shipment.trackingLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[#FFD700] underline underline-offset-2 hover:text-white"
          >
            Track {shipment.trackingNumber}
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
            <span className="sr-only">(opens the carrier&apos;s site in a new tab)</span>
          </a>
        ) : (
          <span className="text-[#A0A0A0]">Tracking {shipment.trackingNumber}</span>
        ))}
    </li>
  )
}

/**
 * A member's online orders in the classic portal: what they bought, where it
 * is, how to track it, and the points it earned. (Members in the Pack Rewards
 * preview get the picture-card gallery instead.)
 */
export function OrderList({ orders }: { orders: MemberOrder[] }) {
  if (orders.length === 0) {
    return (
      <div className="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-12 text-center">
        <div className="w-12 h-12 rounded-2xl bg-[#9B30FF]/15 flex items-center justify-center mx-auto mb-4">
          <Package className="w-6 h-6 text-[#9B30FF]" aria-hidden="true" />
        </div>
        <h2 className="text-white font-semibold mb-1">No online orders yet</h2>
        <p className="text-sm text-[#A0A0A0] mb-6 max-w-md mx-auto">
          Orders placed on our shop show up here, usually within a few minutes, as long as you checked out with the
          same email you sign in with. Bought in a store instead? Upload the receipt under Receipts.
        </p>
        <Link
          href="/shop"
          className="bg-[#9B30FF] text-white text-sm font-semibold rounded-full px-5 py-2.5 inline-flex items-center gap-2 hover:bg-[#7E22CE] transition-colors"
        >
          <ShoppingBag className="w-4 h-4" aria-hidden="true" /> Shop Untamed
        </Link>
      </div>
    )
  }

  return (
    <ul className="space-y-4">
      {orders.map((order) => {
        const status = statusOf(order.status)
        return (
          <li key={order.id} className="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-white font-semibold">
                  {order.orderNumber ? `Order #${order.orderNumber}` : 'Order'}
                </h2>
                <p className="text-sm text-[#A0A0A0]">Placed {dateLabel(order.placedAt)}</p>
              </div>
              <span
                className="rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-wider"
                style={{ color: status.tone, borderColor: `${status.tone}66` }}
              >
                {status.label}
              </span>
            </div>

            <ul className="mt-4 space-y-2">
              {order.lines.map((line, i) => (
                <li key={i} className="flex items-center gap-3 text-sm">
                  {line.drink ? (
                    <Image src={line.drink.canImage} alt="" width={24} height={64} className="h-12 w-auto shrink-0 object-contain" />
                  ) : (
                    <Package className="h-8 w-8 shrink-0 text-[#666]" aria-hidden="true" />
                  )}
                  <span className="text-white">
                    {line.quantity} &times; {line.drink ? `${line.drink.name}, ${line.drink.flavor}` : line.title}
                  </span>
                </li>
              ))}
            </ul>

            {order.shipments.length > 0 && (
              <ul className="mt-4 space-y-1.5 border-t border-[#2A2A2A] pt-4" aria-label="Shipping">
                {order.shipments.map((shipment, i) => (
                  <ShipmentLine key={i} shipment={shipment} index={i} total={order.shipments.length} />
                ))}
              </ul>
            )}

            <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-2 border-t border-[#2A2A2A] pt-4 text-sm">
              <div>
                <dt className="text-xs uppercase tracking-wider text-[#666]">Total</dt>
                <dd className="text-white">{formatUsd(order.totalCents)}</dd>
              </div>
              {order.pointsAwarded > 0 && (
                <div>
                  <dt className="text-xs uppercase tracking-wider text-[#666]">Points</dt>
                  <dd className="text-white">
                    {order.pointsCredited
                      ? `+${order.pointsAwarded.toLocaleString('en-US')} earned`
                      : order.status === 'cancelled' || order.status === 'refunded'
                        ? 'None (order cancelled)'
                        : `${order.pointsAwarded.toLocaleString('en-US')} on the way`}
                  </dd>
                </div>
              )}
            </dl>
          </li>
        )
      })}
    </ul>
  )
}
