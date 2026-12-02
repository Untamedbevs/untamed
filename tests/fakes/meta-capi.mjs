// Stand-in for src/lib/tracking/meta-capi.ts: records events in world.metaEvents, sends nothing.
import { world } from '../world.mjs'

export function isMetaCapiConfigured() {
  return world.metaConfigured
}

export function fbcFromFbclid(fbclid) {
  return fbclid ? `fb.1.0.${fbclid}` : null
}

// world.metaFailure makes the send throw (a timeout); world.metaResult replaces its answer.
export async function sendMetaCapiEvent(event) {
  world.metaEvents.push(structuredClone(event))
  if (world.metaFailure) throw world.metaFailure
  return world.metaResult ?? { ok: true }
}
