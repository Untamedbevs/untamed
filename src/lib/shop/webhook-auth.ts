import { isDeployedBuild, secretsMatch } from '@/lib/auth/shared-secret'

/**
 * How far an AccelPay webhook delivery can be trusted.
 *
 * AccelPay does not sign deliveries, so each webhook is registered with the
 * shared secret in its URL (`?token=<ACCELPAY_WEBHOOK_SECRET>`); a header is
 * accepted too. The comparison is constant-time.
 *
 *   verified    The secret is set and the delivery carries it. Its contents
 *               are used as sent. (Also: no secret outside a deployed build,
 *               so local development works.)
 *   denied      The secret is set and the delivery does not carry it. Refused.
 *   unverified  The secret is NOT set on a deployed build. The delivery might
 *               be from anyone, so nothing in it is believed: it is stored,
 *               and the receiver asks AccelPay itself what the sale is before
 *               crediting anything (lib/shop/verify-sale.ts). A forged post
 *               therefore cannot create points. Refusing outright would turn
 *               real orders away whenever the secret is missing.
 *
 * Setting ACCELPAY_WEBHOOK_SECRET (and registering both webhooks with the
 * same `?token=`) is still the right end state: it makes every delivery
 * "verified" and lets shipment updates be applied. It is no longer something
 * that has to be done before deploying.
 */
export type WebhookTrust = 'verified' | 'unverified' | 'denied'

export function webhookSecretConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ACCELPAY_WEBHOOK_SECRET?.trim())
}

export function accelPayWebhookTrust(request: Request): WebhookTrust {
  const expected = process.env.ACCELPAY_WEBHOOK_SECRET?.trim()
  if (!expected) return isDeployedBuild() ? 'unverified' : 'verified'
  const provided =
    new URL(request.url).searchParams.get('token') ||
    request.headers.get('x-webhook-token') ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
    null
  return secretsMatch(provided, expected) ? 'verified' : 'denied'
}

/** True only for a delivery whose contents can be used as sent. */
export function isAccelPayWebhookAuthorized(request: Request, _label?: string): boolean {
  return accelPayWebhookTrust(request) === 'verified'
}
