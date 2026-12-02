/**
 * Removing live link tokens from an email body before it is stored.
 *
 * Every email we send is logged in full so staff can see what a contact was
 * sent. But the links in those emails are keys: an unsubscribe or preferences
 * link changes that person's consent, a signup link confirms it, a sign-in
 * link signs in as them. Anyone who could read the log (full contractors can
 * read contact conversations) could copy a link and act as the recipient.
 *
 * The recipient's copy is untouched. Only the stored copy loses the token, so
 * the log still shows what was sent and where each link pointed.
 */

/** Query parameters whose value is a credential. */
const TOKEN_PARAMS = ['t', 'token', 'token_hash', 'confirmation_token', 'access_token', 'refresh_token', 'code']

export const REDACTED = '[removed]'

/**
 * `?t=<token>` or `&amp;token=<token>` and so on. A real token is long; short
 * values (a page number, a two-letter code) are left alone.
 */
const TOKEN_IN_URL = new RegExp(
  `([?&](?:amp;)?(?:${TOKEN_PARAMS.join('|')})=)[A-Za-z0-9._~%+-]{16,}`,
  'g'
)

export function redactLinkTokens(body: string | null | undefined): string {
  if (!body) return ''
  return body.replace(TOKEN_IN_URL, `$1${REDACTED}`)
}
