// The shared state the fakes read: one in-memory database, one signed-in user, and what was "sent".
// Each test starts from resetWorld().
import { createFakeDb } from '../docs/statecharts/replay/fake-supabase.mjs'

export const world = {
  db: createFakeDb(),
  user: null,
  cookies: new Map(),
  headers: {},
  emails: [],
  emailFailure: null,
  metaEvents: [],
  metaConfigured: false,
  metaFailure: null,
  metaResult: null,
  s3: [],
  s3Failure: null,
  s3Result: null,
}

/** Start a test from a clean slate. `tables` seeds the database; `unique` lists unique keys per table. */
export function resetWorld({ tables = {}, unique = {}, user = null } = {}) {
  world.db = createFakeDb({ tables: structuredClone(tables), unique })
  // rate_limit_take and cron_heartbeat are called on most requests; default to "allowed".
  world.db.functions.rate_limit_take = () => true
  world.user = user
  world.cookies = new Map()
  world.headers = {}
  world.emails = []
  world.emailFailure = null
  world.metaEvents = []
  world.metaConfigured = false
  world.metaFailure = null
  world.metaResult = null
  world.s3 = []
  world.s3Failure = null
  world.s3Result = null
  return world.db
}

/** Run `fn` with environment variables set, restoring the previous values afterwards. */
export async function withEnv(vars, fn) {
  const previous = {}
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** A JSON request, as a route handler receives it. */
export function jsonRequest(url, { method = 'POST', body, headers = {} } = {}) {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
