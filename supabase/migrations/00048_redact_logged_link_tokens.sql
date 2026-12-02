-- ============================================================================
-- Untamed Beverages - take live link tokens out of the email log
--
-- email_messages keeps the full body of every email sent. Those bodies hold
-- working links: unsubscribe and preferences links (which change a person's
-- consent), signup confirmation links, and anything else carrying a token.
-- Staff who can read a contact's conversation (full contractors included)
-- could copy one and act as the recipient.
--
-- From this release the app removes the token before it stores a body
-- (src/lib/messaging/redact.ts). This migration does the same to the bodies
-- already stored, with the same rule: in a link, the value of t, token,
-- token_hash, confirmation_token, access_token, refresh_token or code, when
-- it is 16 or more characters long, becomes "[removed]".
--
-- Nothing else in a body changes, and no row is deleted: the log still shows
-- what was sent, to whom and when, which is the consent evidence. The
-- recipients' own copies and the links in them are unaffected.
--
-- Only rows that contain such a token are rewritten. Safe to re-run: a
-- redacted body no longer matches.
-- ============================================================================

BEGIN;

UPDATE email_messages
SET body_html = regexp_replace(
      body_html,
      '([?&](?:amp;)?(?:t|token|token_hash|confirmation_token|access_token|refresh_token|code)=)[A-Za-z0-9._~%+-]{16,}',
      '\1[removed]',
      'g'
    )
WHERE body_html ~ '[?&](amp;)?(t|token|token_hash|confirmation_token|access_token|refresh_token|code)=[A-Za-z0-9._~%+-]{16,}';

UPDATE email_messages
SET body_text = regexp_replace(
      body_text,
      '([?&](?:amp;)?(?:t|token|token_hash|confirmation_token|access_token|refresh_token|code)=)[A-Za-z0-9._~%+-]{16,}',
      '\1[removed]',
      'g'
    )
WHERE body_text ~ '[?&](amp;)?(t|token|token_hash|confirmation_token|access_token|refresh_token|code)=[A-Za-z0-9._~%+-]{16,}';

COMMIT;
