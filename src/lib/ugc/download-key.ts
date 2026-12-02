/**
 * Which storage keys the staff "download this post" link may sign.
 *
 * The download route hands out a signed link to whatever key it is given, so
 * the key has to be one the tool is for: a member's post or recording, or a
 * copy the video processor made from one. It used to sign any object in the
 * bucket, which let any staff account (limited contractors included) fetch
 * receipts and the private library by asking for their keys.
 */
export function isUgcKey(key: string): boolean {
  if (!key || key.includes('..') || key.includes('//') || key.startsWith('/')) return false
  return /^user-uploads\/[^/]+\/ugc\/(uploads|recordings)\/.+/.test(key)
}
