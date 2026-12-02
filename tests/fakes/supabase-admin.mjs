// Stand-in for src/lib/supabase/admin.ts: the service-role client is the test's in-memory database.
import { world } from '../world.mjs'

export function createAdminClient() {
  return world.db
}
