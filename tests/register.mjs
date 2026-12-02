// Test setup for `npm test`: loads the app's TypeScript through the replay loader and swaps every
// module that would reach a real service (Supabase, email, Meta, S3 signing, request cookies) for an
// in-memory fake. Nothing a test does can touch production.
import { register } from 'node:module'
import path from 'node:path'

const src = path.resolve(import.meta.dirname, '../src')
const fake = (name) => path.join(import.meta.dirname, 'fakes', name)

// Tests must never see real credentials, even if a developer exported them in the shell.
for (const key of Object.keys(process.env)) {
  if (/SUPABASE|SMTP|SES_|AWS_|META_|ACCELPAY|CRON_SECRET|CE_OPS|FAL_|AI_GATEWAY|GOOGLE_|Postgres|TURNSTILE|DECK_|LINK_SIGNING|IP_HASH|EMAIL_|NOTIFY_|REWARDS_|ORDERS_|SENTRY|ERROR_/i.test(key)) {
    delete process.env[key]
  }
}
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.invalid'
process.env.NEXT_PUBLIC_SUPABASE_PUBLIC_API_KEY = 'test-public-key'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key'

register('../docs/statecharts/replay/loader.mjs', import.meta.url, {
  data: {
    src,
    swaps: {
      [path.join(src, 'lib/supabase/admin.ts')]: fake('supabase-admin.mjs'),
      [path.join(src, 'lib/supabase/server.ts')]: fake('supabase-server.mjs'),
      [path.join(src, 'lib/email/transport.ts')]: fake('email-transport.mjs'),
      [path.join(src, 'lib/tracking/meta-capi.ts')]: fake('meta-capi.mjs'),
      [path.join(src, 'lib/email/sns-verify.ts')]: fake('sns-verify.mjs'),
      [path.join(src, 'lib/storage/s3.ts')]: fake('s3.mjs'),
    },
    specifiers: {
      'next/headers': fake('next-headers.mjs'),
      'next/navigation': fake('next-navigation.mjs'),
      // Next's own package has no "exports" map, so plain Node needs the file name.
      'next/server': path.resolve(import.meta.dirname, '../node_modules/next/server.js'),
    },
  },
})
