/**
 * AccelPay payloads (webhooks, the sales API, the cart's postMessage events) are
 * undocumented JSON whose shape changes without notice, so they are read as
 * loose objects and every field is checked where it is used.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped third-party JSON, read defensively
export type AccelPayJson = Record<string, any>
