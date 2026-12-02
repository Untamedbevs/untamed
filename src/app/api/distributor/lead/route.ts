import { raiseOpsAlert } from '@/lib/ops/alerts'
import { settings } from '@/lib/settings'
import { NextRequest, NextResponse, after } from 'next/server'
import { RATE_LIMITS, clientIp, takeRateLimits } from '@/lib/security/rate-limit'
import { randomUUID } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  resolveReferralCode,
  generateUniqueCode,
  incrementReferralCounter,
  recordReferralEventOnce,
} from '@/lib/referral/helpers'
import { REF_COOKIE_NAME } from '@/lib/referral/constants'
import { POINTS } from '@/lib/loyalty/constants'
import { sendAndLogEmail } from '@/lib/messaging/email-log'
import { requestEmbeddedSignup } from '@/lib/email/signup'
import { resolveLeadAttribution } from '@/lib/tracking/lead-attribution'
import { fbcFromFbclid, sendMetaCapiEvent } from '@/lib/tracking/meta-capi'
import { z } from 'zod'
import { isUuid } from '@/lib/tracking/attribution-window'

const BUSINESS_TYPE_LABELS: Record<string, string> = {
  bar_restaurant: 'Bar / Restaurant',
  liquor_store: 'Liquor Store',
  distributor: 'Distributor',
  event_venue: 'Event Venue',
  other: 'Other',
}

const VOLUME_LABELS: Record<string, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
}

// The form's inputs have no maxLength, so these caps are generous on purpose:
// they only stop oversized payloads, never a real business or person's name.
const leadSchema = z.object({
  businessName: z
    .string()
    .min(1, 'Business name is required')
    .max(200, 'Business name must be 200 characters or less'),
  contactName: z
    .string()
    .min(1, 'Contact name is required')
    .max(200, 'Contact name must be 200 characters or less'),
  email: z.string().max(254, 'Email is too long').email('Valid email is required'),
  phone: z.string().max(100, 'Phone must be 100 characters or less').optional(),
  location: z.string().max(200, 'Location must be 200 characters or less').optional(),
  businessType: z.enum(['bar_restaurant', 'liquor_store', 'distributor', 'event_venue', 'other']),
  volumeInterest: z.enum(['small', 'medium', 'large']).optional(),
  message: z.string().max(2000).optional(),
  // Present only when the separate "email me trade updates" box is ticked.
  emailSignup: z
    .object({
      copyVersion: z.string().max(60).optional(),
      placement: z.string().max(200).optional(),
      timezone: z.string().max(64).optional(),
    })
    .optional(),
  // ref comes from the page URL, not something the visitor types. Referral
  // codes are at most 20 characters, so an overlong value is dropped (the
  // ref cookie is then used) rather than rejecting the whole inquiry.
  ref: z
    .string()
    .optional()
    .transform((v) => (v && v.length <= 64 ? v : undefined)),
  visitor_id: z.string().max(80).optional(),
  session_id: z.string().max(80).optional(),
  utm_source: z.string().max(200).optional(),
  utm_medium: z.string().max(200).optional(),
  utm_campaign: z.string().max(200).optional(),
  utm_content: z.string().max(200).optional(),
  utm_term: z.string().max(200).optional(),
  gclid: z.string().max(200).optional(),
  fbclid: z.string().max(200).optional(),
  referrer: z.string().max(2000).optional(),
  landing_page: z.string().max(500).optional(),
  event_id: z.string().max(80).optional(),
  fbp: z.string().max(200).optional(),
  fbc: z.string().max(500).optional(),
})

export async function POST(request: NextRequest) {
  try {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      // Not JSON (no form on the site sends that): the form's usual failure message.
      return NextResponse.json({ error: 'Failed to submit inquiry' }, { status: 400 })
    }
    const parsed = leadSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid data' },
        { status: 400 }
      )
    }

    const data = parsed.data

    // Each submission writes records, sends a Meta event and an email, so cap how often one
    // visitor or one address can submit.
    const allowed = await takeRateLimits([
      [RATE_LIMITS.leadPerIp, clientIp(request.headers)],
      [RATE_LIMITS.leadPerEmail, data.email],
    ])
    if (!allowed) {
      return NextResponse.json(
        { error: 'Too many submissions from here. Please try again in an hour.' },
        { status: 429 }
      )
    }

    const supabase = createAdminClient()
    const eventId = data.event_id || randomUUID()
    const attribution = await resolveLeadAttribution(supabase, {
      visitor_id: data.visitor_id,
      session_id: data.session_id,
      utm_source: data.utm_source,
      utm_medium: data.utm_medium,
      utm_campaign: data.utm_campaign,
      utm_content: data.utm_content,
      utm_term: data.utm_term,
      gclid: data.gclid,
      fbclid: data.fbclid,
      referrer: data.referrer,
      landing_page: data.landing_page,
    })

    // Resolve referrer from explicit ref param or cookie
    let referralParticipantId: string | null = null
    const refCode = data.ref || request.cookies.get(REF_COOKIE_NAME)?.value

    if (refCode) {
      const referrer = await resolveReferralCode(supabase, refCode)
      if (referrer) {
        referralParticipantId = referrer.id
      }
    }

    // Insert lead
    const { data: lead, error: leadError } = await supabase
      .from('distributor_leads')
      .insert({
        business_name: data.businessName,
        contact_name: data.contactName,
        email: data.email.toLowerCase().trim(),
        phone: data.phone || null,
        location: data.location || null,
        business_type: data.businessType,
        volume_interest: data.volumeInterest || null,
        message: data.message || null,
        referral_participant_id: referralParticipantId,
        event_id: eventId,
        ...attribution,
      })
      .select()
      .single()

    if (leadError) throw leadError

    try {
      await supabase.from('lead_activities').insert({
        lead_id: lead.id,
        activity_type: 'created',
        body: 'Retail inquiry submitted',
        metadata: {
          first_utm_source: attribution.first_utm_source,
          first_utm_campaign: attribution.first_utm_campaign,
          landing_page: attribution.converting_landing_page,
        },
      })
    } catch (activityErr) {
      console.error('[distributor/lead] Activity log failed:', activityErr)
    }

    // Trade-updates opt-in: double opt-in by email. Never fails the inquiry.
    if (data.emailSignup) {
      await requestEmbeddedSignup({
        form: 'trade',
        email: data.email,
        firstName: data.contactName.trim().split(/\s+/)[0],
        optIn: data.emailSignup,
        headers: request.headers,
        defer: (task) => after(task),
      })
    }

    try {
      const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null
      const [firstName, ...rest] = data.contactName.trim().split(/\s+/)
      await sendMetaCapiEvent({
        eventName: 'Lead',
        eventId,
        eventSourceUrl: data.landing_page
          ? `https://untamedbeverages.com${data.landing_page.startsWith('/') ? data.landing_page : `/${data.landing_page}`}`
          : 'https://untamedbeverages.com/retail',
        userData: {
          email: data.email,
          phone: data.phone,
          firstName,
          lastName: rest.join(' ') || null,
          fbc: data.fbc || fbcFromFbclid(attribution.converting_fbclid || attribution.first_fbclid),
          fbp: data.fbp,
          clientIpAddress: ip,
          clientUserAgent: request.headers.get('user-agent'),
        },
        customData: {
          content_name: data.businessName,
          content_category: data.businessType,
          status: 'new',
        },
      })
    } catch (capiErr) {
      console.error('[distributor/lead] Meta CAPI failed:', capiErr)
    }

    // Notify sales of the new lead. Failure here should never block the
    // lead submission itself.
    try {
      await sendAndLogEmail({
        // NOTIFY_LEAD_RECIPIENTS, or the sales inbox this always went to.
        to: settings.notify.leads(),
        replyTo: data.email,
        subject: `New Retail Lead: ${data.businessName}`,
        html: renderLeadNotificationHtml(data),
        text: renderLeadNotificationText(data),
        templateSlug: 'retail-lead-notification',
        distributorLeadId: lead.id,
      })
    } catch (emailErr) {
      // The lead is saved and listed in Admin -> Retail Leads; make sure
      // someone learns the email never arrived.
      await raiseOpsAlert({
        kind: 'other',
        severity: 'warning',
        scope: 'api/distributor/lead',
        message: 'A retail lead was saved but the notification email failed. It is waiting in Admin > Retail Leads.',
        details: { leadId: lead.id, error: emailErr instanceof Error ? emailErr.message : String(emailErr) },
        dedupeKey: `lead-notice:${lead.id}`,
      })
    }

    // Credit referrer (counter + event only -- referral points are reserved
    // for consumer signups and purchases). Deduped per referred email.
    if (referralParticipantId) {
      const normalizedLeadEmail = data.email.toLowerCase().trim()

      const { data: priorLeadEvent } = await supabase
        .from('referral_events')
        .select('id')
        .eq('participant_id', referralParticipantId)
        .eq('event_type', 'distributor_lead')
        .eq('referred_email', normalizedLeadEmail)
        .limit(1)
        .maybeSingle()

      // The event goes in first: if two submissions race, only the one whose
      // event is recorded bumps the referrer's counter.
      const recorded = priorLeadEvent
        ? false
        : await recordReferralEventOnce(supabase, {
            participant_id: referralParticipantId,
            event_type: 'distributor_lead',
            referred_email: normalizedLeadEmail,
            metadata: { business_name: data.businessName, lead_id: lead.id },
          }).catch((err) => {
            console.error('[distributor/lead] referral event failed:', err)
            return false
          })

      if (recorded) {
        await incrementReferralCounter(supabase, referralParticipantId, 'distributor_leads')

        // Update warm-intro status if applicable
        await supabase
          .from('referral_invites')
          .update({ status: 'converted', converted_at: new Date().toISOString() })
          .eq('participant_id', referralParticipantId)
          .eq('referred_email', normalizedLeadEmail)
          .eq('invite_type', 'distributor')
          .neq('status', 'converted')
      }
    }

    // Auto-enroll the retailer as a referral participant so they can refer others
    const normalizedEmail = data.email.toLowerCase().trim()
    const { data: existingParticipant } = await supabase
      .from('referral_participants')
      .select('id')
      .eq('email', normalizedEmail)
      .maybeSingle()

    if (!existingParticipant) {
      // Find or create loyalty member for the retailer
      let loyaltyMemberId: string | null = null

      const { data: existingMember } = await supabase
        .from('loyalty_members')
        .select('id')
        .eq('email', normalizedEmail)
        .maybeSingle()

      if (existingMember) {
        loyaltyMemberId = existingMember.id
      } else {
        const { data: newMember } = await supabase
          .from('loyalty_members')
          .insert({
            email: normalizedEmail,
            first_name: data.contactName,
            visitor_id: isUuid(attribution.visitor_fingerprint) ? attribution.visitor_fingerprint : randomUUID(),
            points_balance: 0,
            first_utm_source: attribution.first_utm_source,
            first_utm_medium: attribution.first_utm_medium,
            first_utm_campaign: attribution.first_utm_campaign,
            first_landing_page: attribution.first_landing_page,
            first_referrer: attribution.first_referrer,
          })
          .select('id')
          .maybeSingle()

        if (newMember) {
          loyaltyMemberId = newMember.id
          // Grant through the locked RPC so balance and ledger row land together.
          const { error: bonusError } = await supabase.rpc('loyalty_grant_signup_bonus', {
            p_member_id: loyaltyMemberId,
            p_points: POINTS.SIGNUP_BONUS,
            p_description: 'Welcome to the Pack! Retailer signup bonus.',
          })
          if (bonusError) console.error('[distributor/lead] signup bonus grant failed:', bonusError.message)
        }
      }

      if (loyaltyMemberId) {
        const referralCode = await generateUniqueCode(supabase, data.contactName || data.businessName)
        await supabase.from('referral_participants').insert({
          loyalty_member_id: loyaltyMemberId,
          email: normalizedEmail,
          referral_code: referralCode,
          display_name: data.contactName,
          referred_by_participant_id: referralParticipantId,
        })
      }
    }

    return NextResponse.json({ success: true, leadId: lead.id, eventId })
  } catch (err) {
    console.error('[distributor/lead] Failed:', err)
    return NextResponse.json({ error: 'Failed to submit inquiry' }, { status: 500 })
  }
}

// ---------------------------------------------------------------------------
// Lead notification email
// ---------------------------------------------------------------------------

type LeadData = z.infer<typeof leadSchema>

function leadFields(data: LeadData): Array<[string, string]> {
  const fields: Array<[string, string]> = [
    ['Business', data.businessName],
    ['Contact', data.contactName],
    ['Email', data.email],
  ]
  if (data.phone) fields.push(['Phone', data.phone])
  if (data.location) fields.push(['Location', data.location])
  fields.push(['Business Type', BUSINESS_TYPE_LABELS[data.businessType] || data.businessType])
  if (data.volumeInterest) {
    fields.push(['Volume Interest', VOLUME_LABELS[data.volumeInterest] || data.volumeInterest])
  }
  if (data.message) fields.push(['Message', data.message])
  return fields
}

function renderLeadNotificationText(data: LeadData): string {
  return [
    'New retail lead from untamedbeverages.com:',
    '',
    ...leadFields(data).map(([label, value]) => `${label}: ${value}`),
  ].join('\n')
}

function renderLeadNotificationHtml(data: LeadData): string {
  const rows = leadFields(data)
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding:8px 12px;color:#888;font-size:13px;white-space:nowrap;vertical-align:top;">${escapeHtml(label)}</td>
          <td style="padding:8px 12px;color:#EDEDED;font-size:14px;">${escapeHtml(value).replace(/\n/g, '<br>')}</td>
        </tr>`
    )
    .join('')

  return `
    <div style="background:#0A0A0A;padding:32px 16px;font-family:Arial,Helvetica,sans-serif;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#141414;border:1px solid #2A2A2A;border-radius:12px;overflow:hidden;">
        <tr>
          <td style="padding:24px 32px;border-bottom:1px solid #2A2A2A;">
            <span style="color:#9B30FF;font-size:12px;letter-spacing:2px;text-transform:uppercase;">Untamed Beverages</span>
            <h1 style="margin:8px 0 0;color:#FFFFFF;font-size:20px;">New Retail Lead</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 20px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 32px;border-top:1px solid #2A2A2A;color:#666;font-size:12px;">
            Reply to this email to respond to the lead directly, or view it in the
            <a href="https://untamedbeverages.com/admin/retail" style="color:#9B30FF;">admin dashboard</a>.
          </td>
        </tr>
      </table>
    </div>`
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
