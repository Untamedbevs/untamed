// Stand-in for src/lib/email/transport.ts: records every send in world.emails, sends nothing.
import { world } from '../world.mjs'

const ALIASES = {
  support: 'support@untamedbeverages.com',
  loyalty: 'loyalty@untamedbeverages.com',
  orders: 'orders@untamedbeverages.com',
}

export function resolveAlias(alias) {
  if (!alias) return ALIASES.support
  return ALIASES[alias] || alias
}

async function record(params) {
  if (world.emailFailure) throw world.emailFailure
  world.emails.push(structuredClone(params))
  return { messageId: `test-message-${world.emails.length}`, transport: 'smtp' }
}

export const sendEmail = record
export const sendRawEmail = record
