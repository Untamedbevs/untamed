// Stand-in for src/lib/email/sns-verify.ts. Real verification fetches Amazon's signing certificate;
// here a message is "signed" when its Signature field says so, which lets the tests cover both a
// trusted and a forged delivery without the network.
export function isSnsEnvelope(value) {
  return Boolean(value && typeof value === 'object' && typeof value.Type === 'string' && typeof value.MessageId === 'string' && typeof value.TopicArn === 'string')
}

export function isSnsUrl(value) {
  try {
    return /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(new URL(value).hostname)
  } catch {
    return false
  }
}

export async function verifySnsSignature(envelope) {
  return envelope.Signature === 'valid-signature'
}
