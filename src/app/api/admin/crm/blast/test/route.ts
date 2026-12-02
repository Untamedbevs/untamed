export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { canDraftMarketing, canSendMarketing, resolveStaff } from '@/lib/auth/resolve-staff'
import { createAdminClient } from '@/lib/supabase/admin'
import { getSenderById, DEFAULT_CRM_SENDER } from '@/lib/crm/senders'
import { recipientVars, usesReferralTags } from '@/lib/crm/recipient-vars'
import { fetchReferralCodes } from '@/lib/crm/referral-codes'
import { renderTemplate } from '@/lib/email/templates'
import { sendAndLogEmail } from '@/lib/messaging/email-log'
import { buildUnsubscribeUrl } from '@/lib/messaging/unsubscribe'

/**
 * POST { subject, textBody, preheader?, senderId?, to? }
 * Sends one rendered copy, merge tags filled with the staff member's details,
 * to `to` (defaults to the signed-in staff member). Bypasses the queue.
 *
 * A test is a real email with any content the sender types, from the brand's
 * address. So only people who may draft campaigns can send one, and unless
 * they may also send campaigns it goes to a colleague's inbox, not to any
 * address they choose (it used to be: any staff, any address).
 */
export async function POST(request: NextRequest) {
  const staff = await resolveStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!canDraftMarketing(staff.role)) {
    return NextResponse.json({ error: 'Your role cannot send test emails.' }, { status: 403 })
  }

  const { subject, textBody, preheader, layout, senderId, to } = (await request.json().catch(() => ({}))) as {
    subject?: string
    textBody?: string
    preheader?: string
    layout?: string
    senderId?: string
    to?: string
  }

  if (!subject?.trim() || !textBody?.trim()) {
    return NextResponse.json({ error: 'Subject and message are required' }, { status: 400 })
  }

  const recipient = (to || staff.email || '').trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return NextResponse.json({ error: 'Enter a valid test address' }, { status: 400 })
  }
  if (!canSendMarketing(staff.role) && !(await isStaffAddress(recipient, staff.email))) {
    return NextResponse.json(
      { error: 'You can send tests to your own address or another staff member. Ask an admin to test other addresses.' },
      { status: 403 }
    )
  }

  const sender = getSenderById(senderId || DEFAULT_CRM_SENDER.id)
  const testRecipient = {
    email: recipient,
    name: staff.full_name || recipient,
    firstName: (staff.full_name || '').split(' ')[0] || '',
  }
  // Use the test address's own referral code when it has one; otherwise a
  // sample code, so the test still shows what the link will look like.
  let referralCode: string | undefined
  if (usesReferralTags(`${subject}\n${textBody}\n${preheader ?? ''}`)) {
    const codes = await fetchReferralCodes([testRecipient])
    referralCode = codes.get(recipient.toLowerCase()) ?? 'SAMPLECODE'
  }
  const vars = recipientVars(testRecipient, referralCode)
  const rendered = renderTemplate(
    { subject, body: textBody, preheader: preheader || null, layout: layout === 'plain' ? 'plain' : 'branded' },
    vars,
    { unsubscribeUrl: buildUnsubscribeUrl(recipient, null), recipientEmail: recipient }
  )

  try {
    await sendAndLogEmail({
      to: recipient,
      subject: `[TEST] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
      from: sender.email,
      replyTo: sender.email,
      sentBy: staff.id,
    })
    return NextResponse.json({ ok: true, to: recipient })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Send failed'
    console.error('[blast/test] send failed:', err)
    return NextResponse.json({ error: msg }, { status: 502 })
  }
}

/** The address belongs to the sender or to another active staff member. */
async function isStaffAddress(address: string, ownEmail: string): Promise<boolean> {
  const wanted = address.trim().toLowerCase()
  if (wanted === (ownEmail || '').trim().toLowerCase()) return true
  const { data, error } = await createAdminClient().from('staff').select('email').eq('is_active', true)
  if (error) return false
  return (data || []).some((row) => String(row.email || '').trim().toLowerCase() === wanted)
}
