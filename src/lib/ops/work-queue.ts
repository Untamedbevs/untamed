/**
 * What is waiting for a person: new messages and leads, pending reviews,
 * rewards to ship, held orders, open alerts. Shown as badges in the admin
 * sidebar and as the "Needs attention" list on the dashboard, so a queue can't
 * sit unworked for months without anyone seeing a number.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { ADMIN_ROLES } from '@/lib/auth/resolve-staff'

export interface WorkQueueItem {
  key: string
  label: string
  count: number
  href: string
  /** When the oldest waiting item arrived, to show how long it has waited. */
  oldest: string | null
}

interface QueueDefinition {
  key: string
  label: string
  href: string
  table: string
  /** Column and value that mean "waiting". */
  where: [column: string, value: string] | 'held'
  dateColumn: string
  /** Who may see this queue. */
  audience: 'all' | 'member-data' | 'admin'
}

export const WORK_QUEUES: QueueDefinition[] = [
  { key: 'contact', label: 'Contact messages to answer', href: '/admin/contact', table: 'contact_submissions', where: ['status', 'new'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'retailLeads', label: 'New retail leads', href: '/admin/retail', table: 'distributor_leads', where: ['status', 'new'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'creatorLeads', label: 'New creator applications', href: '/admin/influencers', table: 'influencer_leads', where: ['status', 'new'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'receipts', label: 'Receipts to review', href: '/admin/loyalty', table: 'loyalty_receipts', where: ['status', 'pending'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'redemptions', label: 'Redemptions to fulfil', href: '/admin/loyalty', table: 'loyalty_redemptions', where: ['status', 'pending'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'ugc', label: 'Posts to review', href: '/admin/ugc', table: 'ugc_submissions', where: ['status', 'pending'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'hunts', label: 'Hunt proof to review', href: '/admin/promotions/review', table: 'promotion_submissions', where: ['status', 'pending'], dateColumn: 'created_at', audience: 'member-data' },
  { key: 'claims', label: 'Reward claims to fulfil', href: '/admin/rewards', table: 'reward_milestone_claims', where: ['status', 'pending'], dateColumn: 'created_at', audience: 'admin' },
  { key: 'heldOrders', label: 'Orders with points on hold', href: '/admin/orders', table: 'loyalty_orders', where: 'held', dateColumn: 'created_at', audience: 'member-data' },
  { key: 'alerts', label: 'Open system alerts', href: '/admin/system', table: 'ops_alerts', where: ['resolved_at', ''], dateColumn: 'created_at', audience: 'admin' },
]

function visibleTo(role: string, audience: QueueDefinition['audience']): boolean {
  if (audience === 'all') return true
  if (audience === 'member-data') return role !== 'contractor_limited'
  return ADMIN_ROLES.includes(role)
}

async function loadQueue(admin: SupabaseClient, queue: QueueDefinition): Promise<WorkQueueItem> {
  const base = () => {
    const query = admin.from(queue.table)
    if (queue.where === 'held') return (columns: string, opts?: { count: 'exact'; head: true }) => query.select(columns, opts).not('points_hold_reason', 'is', null).eq('points_claimed', false)
    const [column, value] = queue.where
    return (columns: string, opts?: { count: 'exact'; head: true }) =>
      value === '' ? query.select(columns, opts).is(column, null) : query.select(columns, opts).eq(column, value)
  }
  try {
    const [counted, oldest] = await Promise.all([
      base()('id', { count: 'exact', head: true }),
      base()(queue.dateColumn).order(queue.dateColumn, { ascending: true }).limit(1),
    ])
    // A table that isn't there yet (a migration not applied) is an empty queue, not an error.
    if (counted.error) return { key: queue.key, label: queue.label, href: queue.href, count: 0, oldest: null }
    const first = (oldest.data as unknown as Array<Record<string, string>> | null)?.[0]
    return {
      key: queue.key,
      label: queue.label,
      href: queue.href,
      count: counted.count ?? 0,
      oldest: first ? first[queue.dateColumn] ?? null : null,
    }
  } catch {
    return { key: queue.key, label: queue.label, href: queue.href, count: 0, oldest: null }
  }
}

/** The queues this role may see, with how many items wait in each. */
export async function loadWorkQueue(admin: SupabaseClient, role: string): Promise<WorkQueueItem[]> {
  const queues = WORK_QUEUES.filter((queue) => visibleTo(role, queue.audience))
  return Promise.all(queues.map((queue) => loadQueue(admin, queue)))
}
