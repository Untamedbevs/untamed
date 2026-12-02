export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { canDraftMarketing, resolveMemberDataStaff } from '@/lib/auth/resolve-staff'

const RECIPIENT_PAGE_SIZE = 100

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const staff = await resolveMemberDataStaff()
    if (!staff) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: campaignId } = await params
    const admin = createAdminClient()
    const page = parseInt(request.nextUrl.searchParams.get('page') || '0', 10)

    const { data: campaign, error: campaignError } = await admin
      .from('messaging_campaigns')
      .select('*')
      .eq('id', campaignId)
      .single()

    if (campaignError || !campaign) {
      return NextResponse.json({ error: 'Campaign not found' }, { status: 404 })
    }

    const statusCounts = await Promise.all([
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId),
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('status', 'delivered'),
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('status', 'opened'),
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('status', 'clicked'),
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('status', 'bounced'),
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('status', 'complaint'),
      admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('status', 'failed'),
      admin
        .from('scheduled_messages')
        .select('id', { count: 'exact', head: true })
        .eq('related_entity_id', campaignId)
        .eq('related_entity_type', 'campaign')
        .in('status', ['pending', 'processing']),
    ])

    const [total, delivered, opened, clicked, bounced, complaint, emailFailed, pending] =
      statusCounts.map((r) => r.count || 0)

    const stats = {
      total,
      delivered: delivered + opened + clicked,
      opened: opened + clicked,
      clicked,
      bounced,
      complaint,
      failed: emailFailed,
    }

    const offset = page * RECIPIENT_PAGE_SIZE
    const { data: emailRows } = await admin
      .from('email_messages')
      .select('to_email, status, sent_at, delivered_at, opened_at, clicked_at')
      .eq('campaign_id', campaignId)
      .order('sent_at', { ascending: true })
      .range(offset, offset + RECIPIENT_PAGE_SIZE - 1)

    return NextResponse.json({
      campaign: {
        id: campaign.id,
        name: campaign.name,
        subject: campaign.subject,
        senderId: campaign.sender_id,
        audienceCount: campaign.audience_count,
        sentCount: campaign.sent_count,
        failedCount: campaign.failed_count,
        status: campaign.status,
        createdAt: campaign.created_at,
        updatedAt: campaign.updated_at,
        scheduledFor: campaign.scheduled_for,
      },
      stats,
      pending,
      recipients: (emailRows || []).map((e) => ({
        email: e.to_email,
        status: e.status,
        sentAt: e.sent_at,
        deliveredAt: e.delivered_at,
        openedAt: e.opened_at,
        clickedAt: e.clicked_at,
      })),
      pagination: {
        page,
        pageSize: RECIPIENT_PAGE_SIZE,
        totalRecipients: total,
      },
    })
  } catch (error: unknown) {
    console.error('Error fetching campaign:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * POST { action: 'cancel' } -- stop a scheduled or in-flight campaign.
 * Pending queue rows are cancelled; anything already sent stays sent.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const staff = await resolveMemberDataStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Stopping a send is always safe, so anyone who works on campaigns may do it.
  if (!canDraftMarketing(staff.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { id: campaignId } = await params
  const { action } = (await request.json().catch(() => ({}))) as { action?: string }
  if (action !== 'cancel') {
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { data: campaign } = await admin
    .from('messaging_campaigns')
    .select('status')
    .eq('id', campaignId)
    .single()
  if (!campaign) return NextResponse.json({ error: 'Campaign not found' }, { status: 404 })
  if (campaign.status === 'sent' || campaign.status === 'cancelled') {
    return NextResponse.json({ error: `Campaign is already ${campaign.status}` }, { status: 400 })
  }

  await admin
    .from('messaging_campaigns')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', campaignId)

  const { count } = await admin
    .from('scheduled_messages')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() }, { count: 'exact' })
    .eq('related_entity_type', 'campaign')
    .eq('related_entity_id', campaignId)
    .eq('status', 'pending')

  return NextResponse.json({ ok: true, cancelledMessages: count || 0 })
}
