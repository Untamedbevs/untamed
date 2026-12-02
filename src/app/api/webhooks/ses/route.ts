/**
 * SNS webhook for AWS SES notifications: delivery, bounce, complaint, reject,
 * open and click.
 *
 * Subscribe this endpoint to the SNS topic that the SES configuration set
 * `untamed-blasts` publishes to. On a permanent bounce or a complaint the
 * recipient is added to `email_suppressions` so nothing more is sent to them.
 *
 * Only messages with a valid Amazon SNS signature from a topic listed in
 * SES_SNS_TOPIC_ARNS (comma-separated) are trusted. Anything else is refused
 * before it can touch the suppression list or make us fetch a URL.
 *
 * Each notification is recorded once, by its SNS MessageId (migration 00050),
 * and applied with `email_apply_delivery_event`, which moves a message's
 * status forward only (a late "delivered" cannot undo a bounce or complaint)
 * and counts opens and clicks atomically.
 *
 * If a notification cannot be applied, the answer is 500, not 200: SNS then
 * delivers it again, and the stored row (still unprocessed) is picked up on
 * the retry. It used to answer 200 whatever happened, so a complaint whose
 * suppression failed to save was lost and that person kept getting mail.
 */

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { addSuppression } from '@/lib/messaging/suppressions'
import { applyConsent } from '@/lib/messaging/consent'
import { reportError } from '@/lib/ops/alerts'
import { isSnsEnvelope, isSnsUrl, verifySnsSignature, type SnsEnvelope } from '@/lib/email/sns-verify'

type Admin = ReturnType<typeof createAdminClient>

function allowedTopicArns(): string[] {
  return (process.env.SES_SNS_TOPIC_ARNS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

interface SesNotification {
  notificationType?: string
  eventType?: string
  mail?: {
    messageId?: string
    /** When SES accepted the email. */
    timestamp?: string
    destination?: string[]
    source?: string
  }
  bounce?: {
    bounceType?: string
    bounceSubType?: string
    bouncedRecipients?: Array<{ emailAddress: string; diagnosticCode?: string }>
    timestamp?: string
  }
  complaint?: {
    complainedRecipients?: Array<{ emailAddress: string }>
    complaintFeedbackType?: string
    timestamp?: string
  }
  delivery?: {
    recipients?: string[]
    timestamp?: string
  }
  reject?: { reason?: string }
  open?: { timestamp?: string }
  click?: { timestamp?: string; link?: string }
}

/** A valid timestamp from the notification, or null (the database then uses now()). */
function eventTime(value: string | undefined): string | null {
  if (!value) return null
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

type Recorded =
  | { state: 'new' | 'retry'; id: string | null }
  /** Seen before and fully applied: nothing to do. */
  | { state: 'done' }

/**
 * Store the notification, once per SNS MessageId. A repeat of one that was
 * fully applied is 'done'; a repeat of one that failed is a 'retry'.
 */
async function recordEvent(admin: Admin, envelope: SnsEnvelope, row: Record<string, unknown>): Promise<Recorded> {
  const snsMessageId = envelope.MessageId || null
  const inserted = await admin
    .from('email_webhook_events')
    .insert({ ...row, sns_message_id: snsMessageId })
    .select('id')
    .single()
  if (!inserted.error) return { state: 'new', id: (inserted.data?.id as string) ?? null }

  if (inserted.error.code === '23505' && snsMessageId) {
    const existing = await admin
      .from('email_webhook_events')
      .select('id, processed')
      .eq('sns_message_id', snsMessageId)
      .maybeSingle()
    if (existing.error) throw new Error(`could not read the stored notification: ${existing.error.message}`)
    if (existing.data?.processed) return { state: 'done' }
    return { state: 'retry', id: (existing.data?.id as string) ?? null }
  }

  // The column arrives with migration 00050. Until then, store the row the
  // way it always was (no duplicate detection) rather than lose the audit.
  if (inserted.error.code === 'PGRST204' || inserted.error.code === '42703') {
    const legacy = await admin.from('email_webhook_events').insert(row).select('id').single()
    if (legacy.error) throw new Error(`could not store the notification: ${legacy.error.message}`)
    return { state: 'new', id: (legacy.data?.id as string) ?? null }
  }
  throw new Error(`could not store the notification: ${inserted.error.message}`)
}

async function finishEvent(admin: Admin, id: string | null, processed: boolean, error: string | null) {
  if (!id) return
  const result = await admin.from('email_webhook_events').update({ processed, error }).eq('id', id)
  if (result.error) console.error('[SES webhook] could not mark the notification:', result.error.message)
}

/**
 * How long after sending an event may arrive before its email is logged. The
 * send is accepted before the log row is written, so an early event finds no
 * row; SNS is asked to send it again. Past this, no row means there will be
 * none (an email this site did not log), and the event is kept, not retried.
 */
const LOG_GRACE_MS = 15 * 60 * 1000

/**
 * Apply one event to the logged message. Returns false when no logged email
 * matched. Throws when the database refuses.
 */
async function applyEvent(
  admin: Admin,
  sesMessageId: string | null,
  recipient: string | null,
  event: 'delivery' | 'open' | 'click' | 'bounce_permanent' | 'bounce_transient' | 'complaint' | 'reject',
  at: string | null,
  bounceType: string | null = null
) {
  if (!sesMessageId) return true
  const { data, error } = await admin.rpc('email_apply_delivery_event', {
    p_ses_message_id: sesMessageId,
    p_recipient: recipient,
    p_event: event,
    p_at: at,
    p_bounce_type: bounceType,
  })
  if (error) throw new Error(`could not record ${event}: ${error.message}`)
  // The function returns how many logged emails it updated.
  return !(typeof data === 'number' && data === 0)
}

/**
 * Stop mail to this address (the part that must not fail), then add the event
 * to their consent history (evidence; the suppression already stops mail).
 */
async function suppress(email: string, reason: 'hard_bounce' | 'complaint', sesMessageId: string | null, notes?: string) {
  await addSuppression({
    email,
    reason,
    sourceMessageId: sesMessageId || undefined,
    notes,
    throwOnError: true,
  })
  try {
    await applyConsent({
      email,
      action: reason,
      source: 'ses_feedback',
      sourceDetail: notes ?? null,
      sourceMessageId: sesMessageId,
    })
  } catch (err) {
    console.error('[SES webhook] consent history not updated:', err instanceof Error ? err.message : err)
  }
}

/** Applies the notification. Returns false if some event matched no logged email. */
async function applyNotification(admin: Admin, notification: SesNotification, eventType: string): Promise<boolean> {
  const sesMessageId = notification.mail?.messageId || null
  const everyone = notification.mail?.destination || []
  let matched = true
  const apply = async (...args: Parameters<typeof applyEvent> extends [Admin, ...infer Rest] ? Rest : never) => {
    if (!(await applyEvent(admin, ...args))) matched = false
  }

  if (eventType === 'Bounce' && notification.bounce) {
    const { bounceType, bouncedRecipients, timestamp } = notification.bounce
    const permanent = bounceType === 'Permanent'
    for (const r of bouncedRecipients || []) {
      if (permanent) await suppress(r.emailAddress, 'hard_bounce', sesMessageId, r.diagnosticCode)
      await apply(sesMessageId, r.emailAddress, permanent ? 'bounce_permanent' : 'bounce_transient', eventTime(timestamp), bounceType || null)
    }
  } else if (eventType === 'Complaint' && notification.complaint) {
    for (const r of notification.complaint.complainedRecipients || []) {
      await suppress(r.emailAddress, 'complaint', sesMessageId, notification.complaint.complaintFeedbackType)
      await apply(sesMessageId, r.emailAddress, 'complaint', eventTime(notification.complaint.timestamp))
    }
  } else if (eventType === 'Delivery' && notification.delivery) {
    for (const recipient of notification.delivery.recipients || []) {
      await apply(sesMessageId, recipient, 'delivery', eventTime(notification.delivery.timestamp))
    }
  } else if (eventType === 'Reject') {
    for (const recipient of everyone) await apply(sesMessageId, recipient, 'reject', null)
  } else if (eventType === 'Open') {
    for (const recipient of everyone) await apply(sesMessageId, recipient, 'open', eventTime(notification.open?.timestamp))
  } else if (eventType === 'Click') {
    for (const recipient of everyone) await apply(sesMessageId, recipient, 'click', eventTime(notification.click?.timestamp))
  }
  // Send, DeliveryDelay, Rendering Failure and the rest are kept in the audit table only.
  return matched
}

export async function POST(request: NextRequest) {
  try {
    const raw = await request.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }

    if (!isSnsEnvelope(parsed)) {
      return NextResponse.json({ error: 'Not an SNS message' }, { status: 400 })
    }
    const envelope: SnsEnvelope = parsed
    if (!allowedTopicArns().includes(envelope.TopicArn)) {
      console.warn('[SES webhook] Rejected message from unlisted topic')
      return NextResponse.json({ error: 'Unknown topic' }, { status: 403 })
    }
    if (!(await verifySnsSignature(envelope))) {
      console.warn('[SES webhook] Rejected message with invalid SNS signature')
      return NextResponse.json({ error: 'Invalid signature' }, { status: 403 })
    }

    const admin = createAdminClient()

    // Subscription handshake -- SNS sends this once when subscribing.
    if (envelope.Type === 'SubscriptionConfirmation' && isSnsUrl(envelope.SubscribeURL)) {
      try {
        const res = await fetch(envelope.SubscribeURL!, { redirect: 'error' })
        console.log(`[SES webhook] Confirmed SNS subscription (${res.status})`)
      } catch (err) {
        console.error('[SES webhook] Failed to confirm subscription:', err instanceof Error ? err.message : err)
      }
      await recordEvent(admin, envelope, { event_type: 'SubscriptionConfirmation', payload: envelope, processed: true })
      return NextResponse.json({ ok: true })
    }

    if (envelope.Type !== 'Notification' || !envelope.Message) {
      await recordEvent(admin, envelope, {
        event_type: envelope.Type || 'unknown',
        payload: envelope,
        processed: true,
        error: 'Unsupported envelope type',
      })
      return NextResponse.json({ ok: true })
    }

    let notification: SesNotification
    try {
      notification = JSON.parse(envelope.Message)
    } catch {
      // Nothing a retry could fix: keep it for a person to look at.
      await recordEvent(admin, envelope, {
        event_type: 'Notification',
        payload: envelope,
        processed: true,
        error: 'Message JSON parse failed',
      })
      return NextResponse.json({ ok: true })
    }

    const eventType = notification.eventType || notification.notificationType || 'unknown'
    const recorded = await recordEvent(admin, envelope, {
      event_type: eventType,
      ses_message_id: notification.mail?.messageId || null,
      recipient_email: notification.mail?.destination?.[0] || null,
      payload: notification,
      processed: false,
    })
    if (recorded.state === 'done') return NextResponse.json({ ok: true, duplicate: true })

    let matched: boolean
    try {
      matched = await applyNotification(admin, notification, eventType)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await finishEvent(admin, recorded.id, false, message.slice(0, 500))
      await reportError('webhooks/ses', err, { eventType })
      // Not 200: SNS delivers it again, and the retry finds the row above.
      return NextResponse.json({ error: 'Could not apply the notification' }, { status: 500 })
    }

    if (!matched) {
      const sentAt = Date.parse(notification.mail?.timestamp || '')
      if (Number.isFinite(sentAt) && Date.now() - sentAt < LOG_GRACE_MS) {
        // Not applied yet: left unprocessed, and SNS sends it again shortly.
        await finishEvent(admin, recorded.id, false, 'email not logged yet')
        return NextResponse.json({ error: 'Not ready' }, { status: 500 })
      }
      await finishEvent(admin, recorded.id, true, 'no logged email for this event')
      return NextResponse.json({ ok: true })
    }

    await finishEvent(admin, recorded.id, true, null)
    return NextResponse.json({ ok: true })
  } catch (err) {
    await reportError('webhooks/ses', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
