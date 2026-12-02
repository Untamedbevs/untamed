export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { queryRecipients, type BlastFilters } from '@/lib/crm/blast-filters'
import { getSenderById, DEFAULT_CRM_SENDER } from '@/lib/crm/senders'
import { canSendMarketing, resolveMemberDataStaff } from '@/lib/auth/resolve-staff'
import { filterSuppressed } from '@/lib/messaging/suppressions'
import { optedInEmails } from '@/lib/messaging/consent'
import { settings } from '@/lib/settings'
import { raiseOpsAlert } from '@/lib/ops/alerts'
import { recipientVars, usesReferralTags } from '@/lib/crm/recipient-vars'
import { fetchReferralCodes } from '@/lib/crm/referral-codes'
import { applyVariables } from '@/lib/email/render'
import {
  getPostalAddress,
  hasConfiguredPostalAddress,
  POSTAL_ADDRESS_MISSING,
  POSTAL_ADDRESS_REQUIRED,
} from '@/lib/email/compliance'

const MAX_RECIPIENTS = 100_000
const INSERT_CHUNK = 1000
const PARALLEL_INSERTS = 3

/**
 * POST: queue an email blast.
 *
 * Who: roles that may send marketing (admins). Full contractors could queue
 * up to 100,000 emails here although the role rules say sending is an admin
 * action; they can still read campaigns and draft templates.
 *
 * How it is queued: the campaign is created as a draft, which the sender
 * never touches, every recipient row is written under it, and only then is
 * the campaign switched to sending or scheduled in one update. It used to be
 * sendable from the first row, so a failure partway through queueing left a
 * part of the audience already mailed and the rest dropped.
 */
export async function POST(request: NextRequest) {
  try {
    const staff = await resolveMemberDataStaff()
    if (!staff) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (!canSendMarketing(staff.role)) {
      return NextResponse.json({ error: 'Only an admin can send or schedule a blast.' }, { status: 403 })
    }

    const { filters, subject, textBody, layout, senderId, templateId, segmentId, scheduledFor, name } =
      (await request.json()) as {
        filters: BlastFilters
        subject: string
        textBody: string
        layout?: string
        senderId?: string
        templateId?: string | null
        segmentId?: string | null
        /** ISO timestamp; omitted or in the past = send now */
        scheduledFor?: string | null
        name?: string
      }

    let sendAt = new Date()
    if (scheduledFor) {
      const parsed = new Date(scheduledFor)
      if (Number.isNaN(parsed.getTime())) {
        return NextResponse.json({ error: 'Invalid schedule time' }, { status: 400 })
      }
      if (parsed > sendAt) sendAt = parsed
    }
    const isScheduled = sendAt.getTime() > Date.now() + 60_000

    const sender = getSenderById(senderId || DEFAULT_CRM_SENDER.id)

    if (settings.requirePostalAddress() && !hasConfiguredPostalAddress()) {
      return NextResponse.json({ error: POSTAL_ADDRESS_REQUIRED }, { status: 400 })
    }
    if (!getPostalAddress()) {
      return NextResponse.json({ error: POSTAL_ADDRESS_MISSING }, { status: 400 })
    }

    if (!filters?.audience) {
      return NextResponse.json({ error: 'Audience is required' }, { status: 400 })
    }
    if (!subject?.trim()) {
      return NextResponse.json({ error: 'Subject is required' }, { status: 400 })
    }
    if (!textBody?.trim()) {
      return NextResponse.json({ error: 'Message body is required' }, { status: 400 })
    }

    const allRecipients = await queryRecipients(filters, { staffId: staff.id })

    if (allRecipients.length === 0) {
      return NextResponse.json({ error: 'No matching recipients' }, { status: 400 })
    }

    if (allRecipients.length > MAX_RECIPIENTS) {
      return NextResponse.json(
        { error: `Too many recipients (${allRecipients.length}). Maximum is ${MAX_RECIPIENTS.toLocaleString()}.` },
        { status: 400 }
      )
    }

    const { allowed: notSuppressed, suppressed } = await filterSuppressed(allRecipients)

    if (notSuppressed.length === 0) {
      return NextResponse.json(
        { error: `All ${suppressed.length} recipients are on the suppression list (bounced or complained).` },
        { status: 400 }
      )
    }

    // EMAIL_BLAST_REQUIRE_OPT_IN: only people with a recorded marketing opt-in.
    // Staff audiences are internal mail and are not filtered.
    let allowed = notSuppressed
    let noOptInCount = 0
    if (settings.blastRequireOptIn() && filters.audience !== 'staff') {
      const optedIn = await optedInEmails(notSuppressed.map((r) => r.email))
      allowed = notSuppressed.filter((r) => optedIn.has(r.email.trim().toLowerCase()))
      noOptInCount = notSuppressed.length - allowed.length
      if (allowed.length === 0) {
        return NextResponse.json(
          { error: `None of the ${notSuppressed.length} recipients has a recorded marketing opt-in, so nothing was queued.` },
          { status: 400 }
        )
      }
    }

    // A referral tag with no code would go out as raw {{referral_link}} text,
    // so recipients without an active referral code are skipped.
    let referralCodes = new Map<string, string>()
    let recipients = allowed
    let noReferralCodeCount = 0
    if (usesReferralTags(`${subject}\n${textBody}`)) {
      referralCodes = await fetchReferralCodes(allowed)
      recipients = allowed.filter((r) => referralCodes.has(r.email.toLowerCase()))
      noReferralCodeCount = allowed.length - recipients.length
      if (recipients.length === 0) {
        return NextResponse.json(
          { error: `This message uses a referral tag, but none of the ${allowed.length} recipients has a referral code.` },
          { status: 400 }
        )
      }
    }

    const admin = createAdminClient()
    const now = new Date().toISOString()

    const { data: campaign, error: campaignError } = await admin
      .from('messaging_campaigns')
      .insert({
        name: name?.trim() || `Blast: ${subject.slice(0, 80)}`,
        channel: 'email',
        subject,
        text_body: textBody,
        layout: layout === 'plain' ? 'plain' : 'branded',
        sender_id: sender.id,
        audience_filter: filters,
        audience_count: recipients.length,
        // Not sendable until every recipient row is in (see publish below).
        status: 'draft',
        scheduled_for: sendAt.toISOString(),
        template_id: templateId || null,
        segment_id: segmentId || null,
        sent_count: 0,
        failed_count: 0,
        created_by: staff.id,
        created_at: now,
        updated_at: now,
      })
      .select('id')
      .single()

    if (campaignError || !campaign) {
      console.error('[blast] Failed to create campaign:', campaignError)
      return NextResponse.json({ error: 'Failed to create campaign' }, { status: 500 })
    }

    const scheduledRows = recipients.map((r) => {
      const vars = recipientVars(r, referralCodes.get(r.email.toLowerCase()))
      return {
        message_type: 'email',
        recipient_email: r.email,
        recipient_name: r.name,
        subject: applyVariables(subject, vars),
        body: applyVariables(textBody, vars),
        text_body: applyVariables(textBody, vars),
        scheduled_for: sendAt.toISOString(),
        status: 'pending',
        related_entity_type: 'campaign',
        related_entity_id: campaign.id,
        loyalty_member_id: r.loyaltyMemberId || null,
        referral_participant_id: r.referralParticipantId || null,
        distributor_lead_id: r.distributorLeadId || null,
        sender_email: sender.email,
        created_by: staff.id,
      }
    })

    const chunks: (typeof scheduledRows)[] = []
    for (let i = 0; i < scheduledRows.length; i += INSERT_CHUNK) {
      chunks.push(scheduledRows.slice(i, i + INSERT_CHUNK))
    }

    // Nothing below is sendable yet: the campaign is still a draft.
    const abandon = async (reason: string) => {
      await admin
        .from('scheduled_messages')
        .delete()
        .eq('related_entity_type', 'campaign')
        .eq('related_entity_id', campaign.id)
        .eq('status', 'pending')
      await admin
        .from('messaging_campaigns')
        .update({ status: 'cancelled', error_log: reason, updated_at: new Date().toISOString() })
        .eq('id', campaign.id)
    }

    for (let i = 0; i < chunks.length; i += PARALLEL_INSERTS) {
      const batch = chunks.slice(i, i + PARALLEL_INSERTS)
      const results = await Promise.all(
        batch.map((chunk) => admin.from('scheduled_messages').insert(chunk))
      )

      const firstError = results.find((r) => r.error)
      if (firstError?.error) {
        console.error('[blast] Failed to insert scheduled_messages chunk:', firstError.error.message)
        await abandon(`Queueing failed; nothing was sent. ${firstError.error.message}`)
        return NextResponse.json({ error: 'Failed to queue messages. Nothing was sent.' }, { status: 500 })
      }
    }

    // Publish: one update makes the whole queue sendable at once.
    const { data: published, error: publishError } = await admin
      .from('messaging_campaigns')
      .update({ status: isScheduled ? 'scheduled' : 'sending', updated_at: new Date().toISOString() })
      .eq('id', campaign.id)
      .eq('status', 'draft')
      .select('id')
    if (publishError || !published || published.length === 0) {
      console.error('[blast] Failed to publish campaign:', publishError?.message || 'no row updated')
      await abandon('Queueing finished but the campaign could not be started; nothing was sent.')
      await raiseOpsAlert({
        kind: 'other',
        severity: 'warning',
        scope: 'api/admin/crm/blast',
        message: 'An email blast was queued but could not be started. Nothing was sent; it can be created again.',
        details: { campaignId: campaign.id, error: publishError?.message || null },
        dedupeKey: `blast-publish:${campaign.id}`,
      })
      return NextResponse.json({ error: 'Failed to start the campaign. Nothing was sent.' }, { status: 500 })
    }

    console.log(
      `[blast] Queued ${recipients.length} messages for campaign ${campaign.id} (${suppressed.length} suppressed, ${noOptInCount} without an opt-in, ${noReferralCodeCount} without a referral code)`
    )

    return NextResponse.json({
      campaignId: campaign.id,
      recipientCount: recipients.length,
      suppressedCount: suppressed.length,
      noOptInCount,
      noReferralCodeCount,
      scheduledFor: isScheduled ? sendAt.toISOString() : null,
    })
  } catch (error: unknown) {
    console.error('Error creating blast:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Failed to create blast' }, { status: 500 })
  }
}

export async function GET() {
  try {
    const staff = await resolveMemberDataStaff()
    if (!staff) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const admin = createAdminClient()
    const { data, error } = await admin
      .from('messaging_campaigns')
      .select('id, name, subject, sender_id, audience_count, sent_count, failed_count, status, scheduled_for, created_at, updated_at')
      .order('created_at', { ascending: false })
      .limit(100)

    if (error) {
      console.error('[blast] list failed:', error.message)
      return NextResponse.json({ error: 'Could not load campaigns' }, { status: 500 })
    }

    return NextResponse.json({ campaigns: data || [] })
  } catch (error: unknown) {
    console.error('Error listing campaigns:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
