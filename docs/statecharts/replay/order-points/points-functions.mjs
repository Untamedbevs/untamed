// JavaScript stand-ins for the database functions the order and redemption code calls, written to
// match supabase/migrations/00028 (loyalty_apply_points), 00032 and 00043 (held points, release,
// reversal, shipments) line for line. The fake db runs each one as a transaction (see
// ../fake-supabase.mjs). migration.test.mjs and supabase/tests/orders-00043.test.mjs run the real
// SQL; keep the stand-ins in step when either changes.
import { randomUUID } from 'node:crypto'

const raise = (code, message) => Object.assign(new Error(message), { code })
const one = (row) => [row]

function applyPoints(db, { p_member_id, p_points, p_type, p_description, p_order_id = null, p_receipt_id = null, p_staff_id = null }) {
  const member = db.rows('loyalty_members').find((m) => m.id === p_member_id) // FOR UPDATE
  if (!member) throw raise('P0002', `loyalty member ${p_member_id} not found`)
  const balance = member.points_balance ?? 0
  if (balance + p_points < 0) throw raise('23514', `insufficient points: balance ${balance}, change ${p_points}`)
  const txn = {
    id: randomUUID(), member_id: p_member_id, points: p_points, type: p_type, description: p_description,
    order_id: p_order_id, receipt_id: p_receipt_id, created_by_staff_id: p_staff_id,
  }
  db.rows('loyalty_transactions').push(txn)
  db.step('ledger written')
  member.points_balance = balance + p_points
  return one({ transaction_id: txn.id, new_balance: member.points_balance })
}

function awardOrder(db, orderId, memberId) {
  const order = db.rows('loyalty_orders').find((o) => o.id === orderId) // FOR UPDATE
  if (!order || order.points_claimed) return 0
  if (order.member_id != null && order.member_id !== memberId) return 0
  // 00043: a held order is linked to the member but earns nothing until released.
  if (order.points_hold_reason != null) {
    if (order.member_id == null) order.member_id = memberId
    return 0
  }
  let points = 0
  const alreadyInLedger = db.rows('loyalty_transactions').some((t) => t.order_id === orderId && t.type === 'online_order')
  if (order.points_awarded > 0 && !alreadyInLedger) {
    points = order.points_awarded
    applyPoints(db, { p_member_id: memberId, p_points: points, p_type: 'online_order', p_description: `Online order (+${points} pts)`, p_order_id: orderId })
  }
  db.step('order credited')
  Object.assign(order, { member_id: memberId, points_claimed: true })
  return points
}

// Shipments that arrived before their order are attached to it (00043).
function attachShipments(db, order) {
  const waiting = db.rows('loyalty_order_shipments').filter((s) => s.order_id == null && (order.retailer_sale_ids || []).includes(s.retailer_sale_id))
  if (waiting.length === 0) return
  for (const shipment of waiting) shipment.order_id = order.id
  refreshFulfillment(db, order.id)
}

// Every retailer sale of the order was cancelled: an order not yet credited never is (00043).
function holdIfCancelled(order) {
  if (order.fulfillment_status !== 'cancelled' || order.points_claimed) return false
  order.points_hold_reason = order.points_hold_reason ?? 'cancelled'
  return true
}

function creditOnlineOrder(db, { p_order, p_member_id }) {
  const orders = db.rows('loyalty_orders')
  const hold = typeof p_order.points_hold_reason === 'string' && p_order.points_hold_reason.trim() ? p_order.points_hold_reason.trim() : null
  const existing = orders.find((o) => o.accelpay_sale_id === p_order.accelpay_sale_id)
  if (!existing) {
    // INSERT ... ON CONFLICT (accelpay_sale_id) DO NOTHING
    const order = {
      id: randomUUID(), created_at: new Date().toISOString(), ...structuredClone(p_order), member_id: p_member_id, points_claimed: false,
      points_awarded: p_order.points_awarded ?? 0, ship_state: p_order.ship_state ?? null,
      retailer_sale_ids: p_order.retailer_sale_ids ?? [], points_hold_reason: hold,
      fulfillment_status: null, cancelled_at: null, points_reversed: 0, points_reversed_at: null, points_note: null,
    }
    orders.push(order)
    db.step('order saved')
    attachShipments(db, order)
    const cancelledHold = holdIfCancelled(order)
    if (hold != null || cancelledHold) return one({ result: 'held', order_id: order.id, points: 0 })
    if (p_member_id != null && order.points_awarded > 0) {
      return one({ result: 'credited', order_id: order.id, points: awardOrder(db, order.id, p_member_id) })
    }
    return one({ result: 'pending', order_id: order.id, points: order.points_awarded })
  }
  // A retry fills in what the saved order lacks; it can place a hold on an unclaimed order, never clear one.
  existing.ship_state = existing.ship_state ?? p_order.ship_state ?? null
  if (!existing.retailer_sale_ids || existing.retailer_sale_ids.length === 0) existing.retailer_sale_ids = p_order.retailer_sale_ids ?? []
  if (!existing.points_claimed) existing.points_hold_reason = existing.points_hold_reason ?? hold
  attachShipments(db, existing)
  holdIfCancelled(existing)
  if (p_member_id != null) {
    const awarded = awardOrder(db, existing.id, p_member_id)
    if (awarded > 0) return one({ result: 'credited', order_id: existing.id, points: awarded })
  }
  return one({ result: 'duplicate', order_id: existing.id, points: 0 })
}

function claimPendingOrders(db, { p_member_id, p_email }) {
  const email = p_email.trim().toLowerCase()
  const ids = db.rows('loyalty_orders')
    .filter((o) => !o.points_claimed && (o.member_id == null || o.member_id === p_member_id) && String(o.email).toLowerCase() === email)
    .map((o) => o.id)
  return ids.reduce((total, id) => total + awardOrder(db, id, p_member_id), 0)
}

function redeemReward(db, { p_member_id, p_reward_slug, p_reward_label, p_points_cost, p_retail_value_cents = 0, p_ship_state = null }) {
  if (!(p_points_cost > 0)) throw raise('22023', `points cost must be positive (got ${p_points_cost})`)
  const [debit] = applyPoints(db, { p_member_id, p_points: -p_points_cost, p_type: 'redemption', p_description: `Redeemed: ${p_reward_label}` })
  const redemption = {
    id: randomUUID(), member_id: p_member_id, reward_slug: p_reward_slug, reward_label: p_reward_label,
    points_cost: p_points_cost, retail_value_cents: p_retail_value_cents ?? 0, ship_state: p_ship_state,
    status: 'pending', redeem_transaction_id: debit.transaction_id, created_at: new Date().toISOString(),
  }
  db.rows('loyalty_redemptions').push(redemption)
  return one({ redemption: structuredClone(redemption), new_balance: debit.new_balance })
}

function releaseOrderHold(db, { p_order_id, p_staff_id = null }) {
  const order = db.rows('loyalty_orders').find((o) => o.id === p_order_id) // FOR UPDATE
  if (!order) return one({ result: 'not_found', points: 0 })
  if (order.points_claimed) return one({ result: 'already_credited', points: 0 })
  if (order.cancelled_at != null || order.points_reversed_at != null || order.points_hold_reason === 'cancelled') {
    return one({ result: 'cancelled', points: 0 })
  }
  if (order.points_hold_reason == null) return one({ result: 'not_held', points: 0 })
  order.points_note = `${order.points_note ?? ''}[hold "${order.points_hold_reason}" released by staff ${p_staff_id ?? 'unknown'}] `
  order.points_hold_reason = null
  if (order.member_id == null || !(order.points_awarded > 0)) return one({ result: 'pending', points: order.points_awarded })
  return one({ result: 'credited', points: awardOrder(db, order.id, order.member_id) })
}

function reverseOrder(db, { p_order_id, p_reason, p_staff_id = null }) {
  const order = db.rows('loyalty_orders').find((o) => o.id === p_order_id) // FOR UPDATE
  if (!order) return one({ result: 'not_found', reversed: 0, shortfall: 0, new_balance: null })
  if (order.points_reversed_at != null) return one({ result: 'already_reversed', reversed: 0, shortfall: 0, new_balance: null })
  const credited = db.rows('loyalty_transactions')
    .filter((t) => t.order_id === p_order_id && t.type === 'online_order')
    .reduce((sum, t) => sum + t.points, 0)
  const note = `${order.points_note ?? ''}${(p_reason ?? '').trim() || 'reversed'}`
  if (credited <= 0 || order.member_id == null) {
    Object.assign(order, { points_hold_reason: order.points_hold_reason ?? 'cancelled', points_reversed_at: new Date().toISOString(), points_note: note })
    return one({ result: 'held', reversed: 0, shortfall: 0, new_balance: null })
  }
  const member = db.rows('loyalty_members').find((m) => m.id === order.member_id) // FOR UPDATE
  let balance = member.points_balance ?? 0
  const take = Math.min(credited, Math.max(balance, 0))
  if (take > 0) {
    const [debit] = applyPoints(db, {
      p_member_id: order.member_id, p_points: -take, p_type: 'reversal',
      p_description: `Order #${order.accelpay_sale_id} refunded or cancelled (-${take} pts)`, p_order_id, p_staff_id,
    })
    balance = debit.new_balance
  }
  db.step('order reversed')
  Object.assign(order, { points_reversed: take, points_reversed_at: new Date().toISOString(), points_note: note })
  return one({ result: 'reversed', reversed: take, shortfall: credited - take, new_balance: balance })
}

const SHIPMENT_RANK = { delivered: 50, delivery_attempt: 40, out_for_delivery: 30, in_transit: 20, info_received: 10, processed: 10 }
const shipmentRank = (status) => SHIPMENT_RANK[String(status ?? '').trim().toLowerCase()] ?? 15
const shipmentTime = (s) => s.shipment_updated_at ?? s.updated_at ?? ''

function refreshFulfillment(db, orderId) {
  const shipments = db.rows('loyalty_order_shipments').filter((s) => s.order_id === orderId)
  if (shipments.length === 0) return null
  const live = shipments.filter((s) => !s.cancelled)
  const order = db.rows('loyalty_orders').find((o) => o.id === orderId)
  // All cancelled: the order is cancelled only once every retailer sale has been heard from.
  const heardFrom = new Set(shipments.map((s) => s.retailer_sale_id))
  let status = (order.retailer_sale_ids || []).every((id) => heardFrom.has(id)) ? 'cancelled' : 'partly_cancelled'
  if (live.length > 0) {
    const first = [...live].sort((a, b) => shipmentRank(a.status) - shipmentRank(b.status) || (shipmentTime(a) < shipmentTime(b) ? 1 : -1))[0]
    status = String(first.status ?? '').trim().toLowerCase() || 'unknown'
  }
  Object.assign(order, { fulfillment_status: status, fulfillment_updated_at: shipments.map(shipmentTime).sort().at(-1) || null })
  return status
}

function recordShipment(db, { p_shipment }) {
  const input = p_shipment
  if (input.accelpay_shipment_id == null || input.retailer_sale_id == null) throw raise('22023', 'a shipment needs accelpay_shipment_id and retailer_sale_id')
  const order = db.rows('loyalty_orders').find((o) => (o.retailer_sale_ids || []).includes(input.retailer_sale_id)) // FOR UPDATE
  const shipments = db.rows('loyalty_order_shipments')
  const existing = shipments.find((s) => s.accelpay_shipment_id === input.accelpay_shipment_id)
  if (existing && existing.shipment_updated_at && input.shipment_updated_at && input.shipment_updated_at < existing.shipment_updated_at) {
    const saved = db.rows('loyalty_orders').find((o) => o.id === existing.order_id)
    return one({ result: 'stale', order_id: existing.order_id ?? null, fulfillment_status: saved?.fulfillment_status ?? null, all_cancelled: false })
  }
  const now = new Date().toISOString()
  if (existing) {
    Object.assign(existing, {
      retailer_sale_id: input.retailer_sale_id,
      order_id: order?.id ?? existing.order_id ?? null,
      status: input.status ?? existing.status,
      cancelled: existing.cancelled || input.cancelled === true,
      carrier: input.carrier ?? existing.carrier,
      tracking_number: input.tracking_number ?? existing.tracking_number,
      tracking_link: input.tracking_link ?? existing.tracking_link,
      shipment_updated_at: input.shipment_updated_at ?? existing.shipment_updated_at,
      raw_payload: input.raw_payload ?? existing.raw_payload,
      updated_at: now,
    })
  } else {
    shipments.push({
      id: randomUUID(), accelpay_shipment_id: input.accelpay_shipment_id, retailer_sale_id: input.retailer_sale_id,
      order_id: order?.id ?? null, status: input.status ?? null, cancelled: input.cancelled === true,
      carrier: input.carrier ?? null, tracking_number: input.tracking_number ?? null, tracking_link: input.tracking_link ?? null,
      shipment_updated_at: input.shipment_updated_at ?? null, raw_payload: input.raw_payload ?? null, created_at: now, updated_at: now,
    })
  }
  if (!order) return one({ result: 'unmatched', order_id: null, fulfillment_status: null, all_cancelled: false })
  const status = refreshFulfillment(db, order.id)
  return one({ result: 'recorded', order_id: order.id, fulfillment_status: status, all_cancelled: status === 'cancelled' })
}

export function installPointsFunctions(db) {
  db.rows('loyalty_order_shipments')
  Object.assign(db.functions, {
    loyalty_apply_points: applyPoints,
    loyalty_credit_online_order: creditOnlineOrder,
    loyalty_claim_pending_orders: (fakeDb, args) => claimPendingOrders(fakeDb, args),
    loyalty_redeem_reward: redeemReward,
    loyalty_release_order_hold: releaseOrderHold,
    loyalty_reverse_order: reverseOrder,
    loyalty_record_shipment: recordShipment,
  })
  return db
}
