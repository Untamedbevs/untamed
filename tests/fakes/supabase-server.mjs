// Stand-in for src/lib/supabase/server.ts: the signed-in user is whoever the test set in world.user.
import { world } from '../world.mjs'

export async function createClient() {
  return {
    auth: { getUser: async () => ({ data: { user: world.user }, error: null }) },
    from: (table) => world.db.from(table),
  }
}
