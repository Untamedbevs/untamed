# Operations: deploying, migrations, and what needs a person

Written for the `fix/production-readiness` branch (December 2026).

## Deploy order

Nothing on this branch needs a secret to be set before it is deployed. If a
secret is missing in production, the site keeps working in a safe, reduced way
and says so on **Admin → System** (and in `/api/ops/health`).

1. **Apply the database migrations, in order**, 00043 → 00054, before the
   deploy. Each is idempotent, changes only what its header describes, and
   leaves the current production code working. (First record the history:
   see "Migration history" below.)
2. **Deploy the code.**
3. **Check Admin → System.** Every job should show "Running" within its
   interval, and "Settings to check" lists anything missing.

The code also tolerates a database that is behind it (each new function has a
fallback, and Admin → System says when monitoring is not installed), except
the email-flow step editor, which cannot save until 00049 is applied. Flows
are all off today.

### When someone with Vercel access is available

None of these block a deploy. Each one makes something stricter or quieter.

| Setting | What changes when it is set |
|---|---|
| `CRON_SECRET` | Jobs require Vercel Cron's secret instead of running in open mode. Vercel sends it automatically once it is set. |
| `ACCELPAY_WEBHOOK_SECRET` | Order and shipment deliveries are authenticated, so shipment updates are applied as they arrive and order deliveries no longer need a confirming call to AccelPay. **Order matters:** first re-register both AccelPay webhooks with `?token=<secret>` (`node scripts/accelpay/register-webhook.mjs`; the token is ignored while the app has no secret), then set the secret in Vercel, then redeploy. The other way round, deliveries are refused until the webhooks are re-registered (the hourly reconcile still picks up orders). |
| `LINK_SIGNING_SECRET` | Email links are signed with their own key instead of `CRON_SECRET` (or, with neither set, a key derived from `SUPABASE_SERVICE_ROLE_KEY`). Put the current `CRON_SECRET` value, if there is one, in `LINK_SIGNING_SECRETS_PREVIOUS` at the same time so links already sent keep working; links signed with the derived key keep working on their own. |
| `CE_OPS_SECRET` | `/api/ops/health` and `/api/ops/snapshot` answer instead of returning 503. |
| `IP_HASH_SECRET`, `DECK_SHARE_TOKEN`, `OPS_ALERT_RECIPIENTS`, `NOTIFY_*`, `EMAIL_POSTAL_ADDRESS` | See docs/settings.md. |

### Open mode (a secret is not set)

* **Scheduled jobs (`CRON_SECRET` unset).** Any call is accepted, but each job
  runs at most once per slot of its own schedule (every minute, every 15
  minutes, hourly at :00, daily at 14:00 UTC, ...). The slot is worked out from
  the job's cron expression and claimed in Postgres (`cron_claim_slot`,
  migration 00054), using the database's clock. A call can only claim a slot
  whose time has come, so a call just before the scheduled time finds the
  previous slot used and does nothing, and Vercel's scheduled call still runs
  the job on time. A failed or cut-off run may be retried in its slot, at most
  3 runs per slot. While a run of a job is still going (from any slot, or
  started another way), no other run of that job starts. If the guard cannot be asked, the call gets 503 and nothing
  runs. A caller learns only whether the job ran.
* **AccelPay deliveries (`ACCELPAY_WEBHOOK_SECRET` unset).** Every delivery is
  stored, under the source `untamed-orders:unverified` or
  `untamed-order-fulfillment:unverified` so nothing later mistakes it for an
  authenticated one. Nothing in it is believed: the sale it names is looked
  up at AccelPay with `ACCELPAY_API_TOKEN` and only AccelPay's own record is
  credited. Lookups are capped (60 per 10 minutes for the site, 20 per
  sending address, 3 requests and 20 seconds per lookup); a delivery that
  cannot be looked up now is answered 503, so AccelPay sends it again.
  Shipment updates are stored and not applied. If the API token is also
  missing, deliveries are stored for review and no points are credited.
* **Run now.** A super admin can run any job by hand from Admin → System. It
  needs no secret, neither checks nor uses up a schedule slot, and its start
  and outcome are written to the staff audit log and to the job's run record.

## Migration history (Should-fix 6)

The production database has no record of which migrations it has applied
(there is no `supabase_migrations` schema). On 2026-12-01 its tables,
columns, functions, policies, indexes, constraints and triggers were compared
with these files and match through **00042**. Before anyone runs
`supabase db push` (or the CLI against production at all), record that:

```sh
supabase link --project-ref <project ref>
for v in 00001 00002 00003 00004 00005 00006 00007 00008 00009 00010 00011 00012 \
         00013 00014 00015 00016 00017 00018 00019 000200 00020 00021 00022 00023 \
         00024 00025 00026 00027 00028 00029 000300 00030 00031 00032 00033 00034 \
         00035 00036 00037 00038 00039 00040 00041 00042; do
  supabase migration repair --status applied "$v"
done
supabase migration list   # local and remote should now agree through 00042
supabase db push          # applies 00043 onwards, in order
```

What changed to make this safe:

* **Unique versions.** `00020_contact_submissions.sql` is now
  `000200_contact_submissions.sql` and `00030_email_team_audience.sql` is now
  `000300_email_team_audience.sql`. The CLI keys on the number, and two files
  shared each. The new names sort exactly where the old ones did, and the
  contents are unchanged.
* **Replay guards** on the three files that damaged data when run twice:
  00022 (the one-time points reset rebuilt every balance and wiped out later
  credits), 00024 (listed every seeded store a second time) and 00027 (marked
  every purchase not yet sent to Meta as sent). Each now detects that it has
  already run and skips its data change.
* `supabase/tests/replay-safety.test.mjs` applies every migration a second
  time to a database with data and checks that each one either fails as a
  whole or changes no row.

## Human actions

In order of urgency. None blocks the deploy.

1. **Supabase:** record the migration history (above), then apply 00043–00054.
2. **Supabase:** turn off public sign-ups (Authentication → Providers →
   Email → "Allow new users to sign up"). The app never uses them; the admin
   now refuses to make such accounts staff. Review the four accounts that were
   not created by the app.
3. **AWS:** make `user-uploads/*/receipts/*` private in the S3 bucket policy
   and the CDN, then invalidate the CDN for that path. The app already serves
   receipt photos only through five-minute signed links.
4. **AWS:** check whether the old S3-triggered Lambda
   (`scripts/aws/lambda/untamed-video-processor`) is still enabled. If it is,
   it starts video jobs on upload alongside the app; turn it off.
5. **Vercel**, when someone with access is available: the table above.
6. **AccelPay:** confirm whether signed webhook deliveries are available, and
   that the retailer handles 21+ verification and ship-to restrictions. Also
   confirm which sale statuses mean "paid": an order earns points (and its
   referrer a bonus) only with `processing`, `processed`, `fulfilling`,
   `fulfilled`, `complete`, `completed` or `paid`. Every live order has one of
   these; any other is held ("AccelPay status does not confirm payment") and
   staff are alerted to release it in Admin → Orders.
7. **Staff:** the backlog on Admin's dashboard ("Needs attention"): contact
   messages, retail and creator leads, two receipts pending since June, three
   posts pending since June.
