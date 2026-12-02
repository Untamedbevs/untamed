# Settings

Environment variables added on the `fix/production-readiness` branch. Each is
set in Vercel (Project → Settings → Environment Variables) and takes effect on
the next deploy. Code: `src/lib/settings.ts` unless noted.

## Decisions for Untamed or its counsel

Each defaults to how the site behaved before the setting existed.

| Variable | Default | When turned on |
|---|---|---|
| `REWARDS_ELIGIBILITY_ENFORCED` | off | Online orders earn points only when the ship-to state allows purchase points (`src/lib/rewards/state-rules.ts`) and the buyer is not a trade account; otherwise the order is saved with its points held, and staff can release them in Admin → Orders. In-store receipts can be approved for points only for members in an eligible state. Points already issued are never touched. |
| `ORDERS_REVERSE_POINTS_ON_REFUND` | off | When AccelPay's sale status says an order was cancelled or refunded, its points are taken back automatically (never below zero); a reversal that fails is retried by the next delivery and the hourly reconcile. Off, staff are alerted and can reverse them by hand in Admin → Orders. Either way, an order that is cancelled before it was credited is never credited, and its hold cannot be released. Shipments never change points: when every shipment of an order is cancelled, staff are alerted and the order is listed under Cancelled. |
| `EMAIL_BLAST_REQUIRE_OPT_IN` | off | Blasts go only to contacts with a recorded marketing opt-in. Off, they go to everyone the audience matches, minus suppressed addresses. |
| `EMAIL_BLAST_STREAM` | `transactional` | `marketing` sends blasts through Amazon SES, with its bounce and complaint handling. Needs SES configured. `EMAIL_MARKETING_DAILY_CAP` does not limit blasts (only automated flows); blasts stay within the Workspace budget below. |
| `EMAIL_REQUIRE_POSTAL_ADDRESS` | off | Blasts are held until `EMAIL_POSTAL_ADDRESS` holds a full street address or registered PO box. Off, the footer carries "Parrish, FL 34219". |

## Who is told

Comma-separated addresses. Each falls back so a notice always has somewhere to go.

| Variable | Default |
|---|---|
| `NOTIFY_LEAD_RECIPIENTS` | the sales inbox the lead form always used |
| `NOTIFY_CONTACT_RECIPIENTS` | `NOTIFY_LEAD_RECIPIENTS` |
| `NOTIFY_CREATOR_RECIPIENTS` | `NOTIFY_LEAD_RECIPIENTS` |
| `NOTIFY_LOYALTY_RECIPIENTS` | `loyalty@untamedbeverages.com` |
| `OPS_ALERT_RECIPIENTS` | `EMAIL_ALERT_RECIPIENTS` (alerts are stored on Admin → System either way) |

## Secrets

Generate each with `openssl rand -base64 32`. What happens while one is unset
is described in docs/operations.md.

| Variable | Used for |
|---|---|
| `CRON_SECRET` | Vercel Cron's bearer token for scheduled jobs. Unset: open mode (a job runs only when due). |
| `ACCELPAY_WEBHOOK_SECRET` | `?token=` on both AccelPay webhooks. Unset: deliveries are confirmed with AccelPay before crediting (stored under the source `<route>:unverified`); shipment updates are not applied. |
| `LINK_SIGNING_SECRET` | Signs email links. Falls back to `CRON_SECRET`. With neither, a key derived from `SUPABASE_SERVICE_ROLE_KEY` signs them, so sign-up confirmation and unsubscribe emails still go out; links signed that way keep working after a secret is set, but stop working if the service role key is rotated. |
| `LINK_SIGNING_SECRETS_PREVIOUS` | Old signing keys still accepted, comma-separated, so a rotation does not break links already sent. |
| `IP_HASH_SECRET` | Keys the hashes of IP addresses. Falls back to `CRON_SECRET`. |
| `DECK_SHARE_TOKEN` | Share link for `/pitch` and `/briefing` (`?token=`). Comma-separated, each at least 24 characters. Unset: signed-in staff only. |
| `CE_OPS_SECRET` | `/api/ops/health` and `/api/ops/snapshot`. Unset: they answer 503. |

## Limits

| Variable | Default | Meaning |
|---|---|---|
| `EMAIL_DAILY_LIMIT` | 1800 | Emails the Workspace account may send in 24 hours. |
| `EMAIL_TRANSACTIONAL_RESERVE` | 200 | Kept free for sign-in links and notices; blasts stop short of it. |
| `STUDIO_GENERATIONS_PER_DAY` | 300 | AI generations per staff member per day in the Studio. 0 = no limit. |

## Local development only

Never set these in Vercel.

| Variable | Meaning |
|---|---|
| `EMAIL_CAPTURE_DIR` | Write emails to this folder instead of sending them (`src/lib/email/transport.ts`). Ignored on Vercel. |
| `NEXT_PUBLIC_ACCELPAY_SCRIPT_URL` | Load a stand-in for AccelPay's cart script, to test the shop without creating carts or orders. |
