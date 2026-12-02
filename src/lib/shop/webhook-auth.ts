import { checkSharedSecret } from '@/lib/auth/shared-secret'

/**
 * Authenticates an AccelPay webhook delivery.
 *
 * AccelPay does not sign deliveries, so each webhook is registered with the
 * shared secret in its URL (`?token=<ACCELPAY_WEBHOOK_SECRET>`); a header is
 * accepted too. The comparison is constant-time.
 *
 * On a deployed build with ACCELPAY_WEBHOOK_SECRET unset, every delivery is
 * refused. An unauthenticated order webhook lets anyone mint points (a forged
 * $50 order is worth 5,000) and fire Meta Purchase events.
 *
 * DEPLOY ORDER. Shipping this to a production that has no secret yet would
 * turn real orders away, so do it in this order (docs/operations.md):
 *   1. Register both AccelPay webhooks with `?token=` (the token is ignored
 *      while the app has no secret, so nothing breaks).
 *   2. Set ACCELPAY_WEBHOOK_SECRET in Vercel to the same value.
 *   3. Deploy this code.
 */
export function isAccelPayWebhookAuthorized(request: Request, label: string): boolean {
  const provided =
    new URL(request.url).searchParams.get('token') ||
    request.headers.get('x-webhook-token') ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
    null
  return checkSharedSecret(provided, 'ACCELPAY_WEBHOOK_SECRET', label).ok
}
