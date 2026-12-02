// Stubs for the modules creditOnlineOrder calls that don't touch points:
// src/lib/referral/helpers.ts, src/lib/tracking/order-attribution.ts and src/lib/ops/alerts.ts
export async function ensureReferralParticipant() {}
export async function applyOrderAttribution() {}

// Alerts raised during a replay are collected here so a test can assert on them.
export const alerts = []
export async function raiseOpsAlert(alert) { alerts.push(alert); return true }
export async function reportError(scope, error) { alerts.push({ kind: 'error', scope, message: String(error?.message ?? error) }) }
export function dayKey(prefix) { return `${prefix}:test` }
