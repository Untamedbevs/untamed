'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle, ChevronDown, ExternalLink, Loader2, PackageCheck, RotateCcw, Search, ShieldCheck, Truck,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { holdReasonLabel } from '@/lib/loyalty/hold-reasons'

interface Shipment {
  id: string
  accelpay_shipment_id: number
  status: string | null
  cancelled: boolean
  carrier: string | null
  tracking_number: string | null
  tracking_link: string | null
  shipment_updated_at: string | null
}

interface Order {
  id: string
  accelpay_sale_id: number
  email: string
  status: string | null
  total_cents: number
  subtotal_cents: number
  pack_count: number
  points_awarded: number
  points_claimed: boolean
  points_hold_reason: string | null
  ship_state: string | null
  created_at: string
  fulfillment_status?: string | null
  fulfillment_updated_at?: string | null
  cancelled_at?: string | null
  points_reversed?: number
  points_reversed_at?: string | null
  points_note?: string | null
  shipments?: Shipment[]
}

interface OrdersResponse {
  orders: Order[]
  total: number
  page: number
  pageSize: number
  counts: Record<string, number>
  migrationPending: boolean
  canAct: boolean
  settings: { eligibilityEnforced: boolean; reversePointsOnRefund: boolean }
}

const FILTERS: { key: string; label: string; hint: string }[] = [
  { key: 'all', label: 'All', hint: 'Every online order' },
  { key: 'held', label: 'Points held', hint: 'Saved, but points are waiting on a decision' },
  { key: 'cancelled', label: 'Cancelled', hint: 'Cancelled or refunded' },
  { key: 'unclaimed', label: 'Awaiting signup', hint: 'Points wait for the buyer to create an account' },
  { key: 'not_shipped', label: 'Not shipped', hint: 'No shipment recorded after 5 days' },
]

const FULFILLMENT_LABELS: Record<string, { label: string; tone: string }> = {
  info_received: { label: 'Label created', tone: '#A0A0A0' },
  processed: { label: 'Label created', tone: '#A0A0A0' },
  in_transit: { label: 'In transit', tone: '#FFD700' },
  out_for_delivery: { label: 'Out for delivery', tone: '#FFD700' },
  delivery_attempt: { label: 'Delivery attempted', tone: '#FF8C2A' },
  delivered: { label: 'Delivered', tone: '#39FF14' },
  cancelled: { label: 'Cancelled', tone: '#FF6B6B' },
}

const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const dateTime = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''

function fulfillmentBadge(order: Order) {
  if (!order.fulfillment_status) return { label: 'No shipment yet', tone: '#666666' }
  return FULFILLMENT_LABELS[order.fulfillment_status] || { label: order.fulfillment_status.replace(/_/g, ' '), tone: '#A0A0A0' }
}

/** What happened to this order's points, in a few words. */
function pointsState(order: Order): { label: string; tone: string } {
  if (order.points_reversed_at) {
    return { label: `Reversed ${(order.points_reversed ?? 0).toLocaleString()} of ${order.points_awarded.toLocaleString()}`, tone: '#FF6B6B' }
  }
  if (order.points_hold_reason) return { label: `Held: ${holdReasonLabel(order.points_hold_reason)}`, tone: '#FF8C2A' }
  if (order.points_claimed) return { label: `${order.points_awarded.toLocaleString()} credited`, tone: '#39FF14' }
  return { label: `${order.points_awarded.toLocaleString()} waiting for signup`, tone: '#FFD700' }
}

export default function AdminOrdersPage() {
  const [data, setData] = useState<OrdersResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [submittedSearch, setSubmittedSearch] = useState('')
  const [page, setPage] = useState(1)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const params = new URLSearchParams({ filter, page: String(page) })
      if (submittedSearch) params.set('search', submittedSearch)
      const res = await fetch(`/api/admin/orders?${params}`)
      const body = await res.json()
      if (!res.ok) throw new Error(body.error || 'Failed to load orders')
      setData(body)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load orders')
    } finally {
      setLoading(false)
    }
  }, [filter, page, submittedSearch])

  useEffect(() => {
    load()
  }, [load])

  async function act(order: Order, action: 'release_hold' | 'reverse_points') {
    let note: string | undefined
    if (action === 'reverse_points') {
      const answer = window.prompt(
        `Reverse the points for order #${order.accelpay_sale_id}?\n\nThis takes back up to ${order.points_awarded.toLocaleString()} points (never below a zero balance) and can't be undone here.\n\nWhy? (saved on the order)`
      )
      if (!answer?.trim()) return
      note = answer.trim()
    } else if (!window.confirm(`Release the hold on order #${order.accelpay_sale_id} and credit ${order.points_awarded.toLocaleString()} points?`)) {
      return
    }

    setBusyId(order.id)
    setNotice(null)
    try {
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, note }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error || 'The change could not be made.')
      const points = (body.points ?? 0).toLocaleString()
      const text =
        action === 'release_hold'
          ? body.result === 'pending'
            ? `Hold released. The ${points} points will be credited when the buyer creates an account.`
            : `Hold released and ${points} points credited.`
          : body.result === 'held'
            ? 'This order was never credited, so it is now blocked from being credited.'
            : body.shortfall > 0
              ? `${points} points reversed. ${body.shortfall.toLocaleString()} had already been spent and could not be taken back.`
              : `${points} points reversed.`
      setNotice({ kind: 'ok', text })
      await load()
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'The change could not be made.' })
    } finally {
      setBusyId(null)
    }
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1

  return (
    <div className="max-w-6xl mx-auto px-4 py-10">
      <div className="mb-6">
        <h1 className="text-3xl font-bold text-white">Orders</h1>
        <p className="text-untamed-white-muted text-sm mt-1">
          Online orders from the shop, their shipments and what happened to their points.
        </p>
      </div>

      {data?.migrationPending && (
        <div className="mb-6 flex gap-3 rounded-xl border border-[#FF8C2A]/40 bg-[#FF8C2A]/10 px-4 py-3 text-sm text-[#FFB877]">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          Shipment tracking, held points and reversals need database migration 00043, which has not been applied yet.
          Orders are listed without them.
        </div>
      )}

      {data && (
        <div className="mb-6 grid gap-2 text-xs text-untamed-white-muted sm:grid-cols-2">
          <div className="rounded-lg border border-card-border bg-untamed-black-card px-3 py-2">
            <ShieldCheck className="inline w-3.5 h-3.5 mr-1.5 -mt-0.5" />
            State eligibility for purchase points:{' '}
            <span className="text-white">{data.settings.eligibilityEnforced ? 'enforced' : 'off (every order earns)'}</span>
          </div>
          <div className="rounded-lg border border-card-border bg-untamed-black-card px-3 py-2">
            <RotateCcw className="inline w-3.5 h-3.5 mr-1.5 -mt-0.5" />
            Points on a refund or cancellation:{' '}
            <span className="text-white">{data.settings.reversePointsOnRefund ? 'reversed automatically' : 'kept until staff reverse them'}</span>
          </div>
        </div>
      )}

      <form
        className="mb-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          setPage(1)
          setSubmittedSearch(search.trim())
        }}
      >
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-untamed-white-muted" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by email or order number"
            aria-label="Search orders"
            className="w-full rounded-xl border border-card-border bg-untamed-black-card py-2.5 pl-9 pr-3 text-sm text-white placeholder:text-untamed-white-muted/60 focus:border-white/40 focus:outline-none"
          />
        </div>
        <button type="submit" className="rounded-xl border border-card-border px-4 text-sm text-white hover:bg-white/5">
          Search
        </button>
      </form>

      <div className="flex flex-wrap gap-2 mb-6">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            title={f.hint}
            onClick={() => {
              setFilter(f.key)
              setPage(1)
            }}
            className={cn(
              'px-3 py-1.5 rounded-full text-xs font-medium uppercase tracking-wider transition-all border',
              filter === f.key
                ? 'border-white/40 bg-white/10 text-white'
                : 'border-card-border text-untamed-white-muted hover:border-white/30'
            )}
          >
            {f.label} ({data?.counts[f.key] ?? 0})
          </button>
        ))}
      </div>

      {notice && (
        <div
          role="status"
          className={cn(
            'mb-4 rounded-xl border px-4 py-3 text-sm',
            notice.kind === 'ok' ? 'border-[#39FF14]/30 bg-[#39FF14]/10 text-[#9CFF8A]' : 'border-red-500/30 bg-red-500/10 text-red-400'
          )}
        >
          {notice.text}
        </div>
      )}

      {loading && (
        <div className="flex items-center justify-center min-h-[30vh]">
          <Loader2 className="w-8 h-8 animate-spin text-[#FFD700]" />
        </div>
      )}
      {!loading && loadError && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-6 text-center text-sm text-red-400">
          {loadError}{' '}
          <button type="button" onClick={load} className="underline">
            Try again
          </button>
        </div>
      )}

      {!loading && !loadError && data && (
        <>
          <div className="space-y-3">
            {data.orders.length === 0 && <p className="text-untamed-white-muted text-center py-12">No orders found.</p>}
            {data.orders.map((order) => {
              const expanded = expandedId === order.id
              const fulfillment = fulfillmentBadge(order)
              const points = pointsState(order)
              return (
                <div key={order.id} className="rounded-xl border border-card-border bg-untamed-black-card overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : order.id)}
                    aria-expanded={expanded}
                    className="w-full flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4 text-left hover:bg-untamed-black-light/30 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-white font-medium">#{order.accelpay_sale_id}</span>
                        <span className="text-untamed-white-muted text-xs truncate">{order.email}</span>
                      </div>
                      <div className="mt-0.5 text-xs text-untamed-white-muted/70">
                        {dateTime(order.created_at)} &middot; {usd(order.total_cents)} &middot; {order.pack_count} pack
                        {order.pack_count === 1 ? '' : 's'}
                        {order.ship_state ? ` · ships to ${order.ship_state}` : ''}
                      </div>
                    </div>
                    <span className="text-xs px-2 py-0.5 rounded-full border" style={{ borderColor: `${fulfillment.tone}66`, color: fulfillment.tone }}>
                      {order.cancelled_at && order.fulfillment_status !== 'cancelled' ? 'Cancelled' : fulfillment.label}
                    </span>
                    <span className="text-xs px-2 py-0.5 rounded-full border" style={{ borderColor: `${points.tone}66`, color: points.tone }}>
                      {points.label}
                    </span>
                    <ChevronDown className={cn('w-4 h-4 text-untamed-white-muted transition-transform', expanded && 'rotate-180')} />
                  </button>

                  {expanded && (
                    <div className="border-t border-card-border px-5 py-4 space-y-4 text-sm">
                      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-3 text-untamed-white-muted">
                        <div>
                          <dt className="text-xs uppercase tracking-wider text-untamed-white-muted/60">AccelPay status</dt>
                          <dd className="text-white">{order.status || 'unknown'}</dd>
                        </div>
                        <div>
                          <dt className="text-xs uppercase tracking-wider text-untamed-white-muted/60">Merchandise subtotal</dt>
                          <dd className="text-white">{usd(order.subtotal_cents)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs uppercase tracking-wider text-untamed-white-muted/60">Points</dt>
                          <dd style={{ color: points.tone }}>{points.label}</dd>
                        </div>
                        {order.cancelled_at && (
                          <div>
                            <dt className="text-xs uppercase tracking-wider text-untamed-white-muted/60">Cancelled</dt>
                            <dd className="text-white">{dateTime(order.cancelled_at)}</dd>
                          </div>
                        )}
                      </dl>

                      <div>
                        <div className="mb-2 flex items-center gap-2 text-xs uppercase tracking-wider text-untamed-white-muted/60">
                          <Truck className="w-3.5 h-3.5" /> Shipments
                        </div>
                        {(order.shipments || []).length === 0 ? (
                          <p className="text-untamed-white-muted">No shipment recorded yet.</p>
                        ) : (
                          <ul className="space-y-1.5">
                            {(order.shipments || []).map((s) => (
                              <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-untamed-white-muted">
                                <PackageCheck className="w-3.5 h-3.5" />
                                <span className="text-white">
                                  {s.cancelled ? 'Cancelled' : FULFILLMENT_LABELS[s.status || '']?.label || (s.status || 'unknown').replace(/_/g, ' ')}
                                </span>
                                {s.carrier && <span className="uppercase text-xs">{s.carrier}</span>}
                                {s.tracking_number &&
                                  (s.tracking_link && /^https:\/\//i.test(s.tracking_link) ? (
                                    <a href={s.tracking_link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[#FFD700] hover:underline">
                                      {s.tracking_number} <ExternalLink className="w-3 h-3" />
                                    </a>
                                  ) : (
                                    <span>{s.tracking_number}</span>
                                  ))}
                                {s.shipment_updated_at && <span className="text-xs text-untamed-white-muted/60">{dateTime(s.shipment_updated_at)}</span>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      {order.points_note && (
                        <p className="rounded-lg bg-untamed-black-light/40 px-3 py-2 text-xs text-untamed-white-muted">{order.points_note}</p>
                      )}

                      {data.canAct && !data.migrationPending && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {order.points_hold_reason && !order.points_claimed && !order.points_reversed_at && !order.cancelled_at && (
                            <button
                              type="button"
                              disabled={busyId === order.id}
                              onClick={() => act(order, 'release_hold')}
                              className="rounded-lg border border-[#39FF14]/40 px-3 py-1.5 text-xs font-medium text-[#9CFF8A] hover:bg-[#39FF14]/10 disabled:opacity-50"
                            >
                              Release hold and credit points
                            </button>
                          )}
                          {!order.points_reversed_at && order.points_awarded > 0 && (
                            <button
                              type="button"
                              disabled={busyId === order.id}
                              onClick={() => act(order, 'reverse_points')}
                              className="rounded-lg border border-red-500/40 px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-red-500/10 disabled:opacity-50"
                            >
                              {order.points_claimed ? 'Reverse points (refund or cancellation)' : 'Block points (refund or cancellation)'}
                            </button>
                          )}
                          {busyId === order.id && <Loader2 className="w-4 h-4 animate-spin text-untamed-white-muted self-center" />}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {totalPages > 1 && (
            <div className="mt-6 flex items-center justify-center gap-4 text-sm text-untamed-white-muted">
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="rounded-lg border border-card-border px-3 py-1.5 disabled:opacity-40">
                Previous
              </button>
              <span>
                Page {page} of {totalPages} ({data.total} orders)
              </span>
              <button type="button" disabled={page >= totalPages} onClick={() => setPage(page + 1)} className="rounded-lg border border-card-border px-3 py-1.5 disabled:opacity-40">
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
