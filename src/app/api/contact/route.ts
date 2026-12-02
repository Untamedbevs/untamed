import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendMetaCapiEvent } from '@/lib/tracking/meta-capi'
import { RATE_LIMITS, clientIp, takeRateLimits } from '@/lib/security/rate-limit'
import { notifyStaffOfContactMessage } from '@/lib/notifications/contact'
import { raiseOpsAlert, reportError } from '@/lib/ops/alerts'
import { z } from 'zod'

const SUBJECTS = ['general', 'partnership', 'media', 'distribution', 'support', 'feedback'] as const

const contactSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200),
  // Main's message for any address it cannot use, including one too long to be real.
  email: z.string().max(254, 'Valid email is required').email('Valid email is required'),
  subject: z.enum(SUBJECTS),
  message: z.string().min(10, 'Message must be at least 10 characters').max(5000),
  // Honeypot — bots fill this, humans don't see it. Any value is accepted
  // here so the handler can answer "success" without storing it; rejecting it
  // in the schema told bots exactly which field gave them away.
  website: z.string().max(2000).optional(),
})

export async function POST(request: NextRequest) {
  try {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      // Not JSON (no form on the site sends that): the form's usual failure message.
      return NextResponse.json({ error: 'Failed to submit message' }, { status: 400 })
    }
    const parsed = contactSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid data' },
        { status: 400 }
      )
    }

    // Honeypot check — if website field has content, it's a bot
    if (parsed.data.website) {
      // Silently accept to not tip off bots, but don't store
      return NextResponse.json({ success: true })
    }

    const data = parsed.data
    const ip = clientIp(request.headers)
    const email = data.email.toLowerCase().trim()

    // Every accepted message emails staff, so the limit has to hold across
    // server instances (it used to be a Map in one instance's memory).
    const allowed = await takeRateLimits([
      [RATE_LIMITS.contactPerIp, ip],
      [RATE_LIMITS.contactPerEmail, email],
    ])
    if (!allowed) {
      return NextResponse.json(
        { error: 'Too many submissions. Please try again later.' },
        { status: 429 }
      )
    }

    const supabase = createAdminClient()

    const { data: saved, error: insertError } = await supabase
      .from('contact_submissions')
      .insert({
        name: data.name.trim(),
        email,
        subject: data.subject,
        message: data.message.trim(),
        ip_address: ip,
        user_agent: request.headers.get('user-agent')?.slice(0, 1000) || null,
      })
      .select('id')
      .single()

    if (insertError || !saved) throw insertError || new Error('contact submission was not saved')

    // Tell staff. The message is saved and listed in Admin -> Contact whatever
    // happens here; if the email can't be sent, raise an alert so it is not
    // left sitting unseen (31 messages once did, for five months).
    const notified = await notifyStaffOfContactMessage({
      id: saved.id as string,
      name: data.name.trim(),
      email,
      subject: data.subject,
      message: data.message.trim(),
    })
    if (!notified) {
      await raiseOpsAlert({
        kind: 'other',
        severity: 'warning',
        scope: 'api/contact',
        message: 'A contact-form message was saved but the notification email failed. It is waiting in Admin > Contact.',
        details: { submissionId: saved.id },
        dedupeKey: `contact-notice:${saved.id}`,
      })
    }

    // Meta CAPI Contact — server-only (no matching browser event), so no
    // dedup pair needed. Never blocks the submission.
    try {
      const [firstName, ...rest] = data.name.trim().split(/\s+/)
      await sendMetaCapiEvent({
        eventName: 'Contact',
        eventId: `contact:${randomUUID()}`,
        eventSourceUrl: 'https://untamedbeverages.com/contact',
        userData: {
          email: data.email,
          firstName: firstName || null,
          lastName: rest.join(' ') || null,
          clientIpAddress: ip,
          clientUserAgent: request.headers.get('user-agent'),
        },
        customData: { content_category: data.subject },
      })
    } catch (capiErr) {
      console.error('[contact] Meta CAPI failed:', capiErr)
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    await reportError('api/contact', err)
    return NextResponse.json({ error: 'Failed to submit message' }, { status: 500 })
  }
}
