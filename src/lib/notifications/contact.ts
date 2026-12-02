import { getSiteOrigin } from '@/lib/email/config'
import { escapeHtml } from '@/lib/email/render'
import { sendAndLogEmail } from '@/lib/messaging/email-log'
import { settings } from '@/lib/settings'

export const CONTACT_SUBJECT_LABELS: Record<string, string> = {
  general: 'General',
  partnership: 'Partnership',
  media: 'Media / Press',
  distribution: 'Distribution',
  support: 'Support',
  feedback: 'Feedback',
}

export interface ContactMessage {
  id: string
  name: string
  email: string
  subject: string
  message: string
}

/**
 * Email staff about a contact-form message. Goes to NOTIFY_CONTACT_RECIPIENTS
 * (falling back to the lead recipients). Reply-To is the visitor, so a reply
 * from the inbox reaches them. Everything the visitor typed is escaped; the
 * subject line is cut to one line so a pasted newline can't add headers.
 * Returns false when it could not be sent.
 */
export async function notifyStaffOfContactMessage(message: ContactMessage): Promise<boolean> {
  const topic = CONTACT_SUBJECT_LABELS[message.subject] || message.subject
  const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, ' ').trim()
  const adminUrl = `${getSiteOrigin()}/admin/contact`
  try {
    await sendAndLogEmail({
      to: settings.notify.contact(),
      replyTo: message.email,
      subject: oneLine(`New contact message (${topic}): ${message.name}`).slice(0, 150),
      html: `
        <p><strong>${escapeHtml(message.name)}</strong> &lt;${escapeHtml(message.email)}&gt; sent a message through the contact form.</p>
        <p><strong>Topic:</strong> ${escapeHtml(topic)}</p>
        <div style="white-space:pre-wrap;border-left:3px solid #9B30FF;padding:8px 12px;margin:12px 0;">${escapeHtml(message.message)}</div>
        <p>Reply to this email to answer them, then mark it replied in <a href="${escapeHtml(adminUrl)}">Admin &rsaquo; Contact</a>.</p>
      `,
      text: `${message.name} <${message.email}> sent a message through the contact form.\n\nTopic: ${topic}\n\n${message.message}\n\nReply to this email to answer them, then mark it replied: ${adminUrl}`,
      templateSlug: 'contact-notification',
    })
    return true
  } catch (err) {
    console.warn('[contact] staff notification failed:', err instanceof Error ? err.message : err)
    return false
  }
}
