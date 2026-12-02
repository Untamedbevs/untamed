export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveStaff, canDraftMarketing, canSendMarketing } from '@/lib/auth/resolve-staff'
import { sanitizeBlocks } from '@/lib/email/blocks'
import { checkEmailContent } from '@/lib/email/checks'
import { isUuid } from '@/lib/messaging/consent'
import { logStaffAction } from '@/lib/audit'

const EXIT_IF = ['ordered_since_enrollment', 'redeemed_since_enrollment', 'balance_below_min_reward']
const MAX_STEPS = 10

/**
 * Replace a flow's steps. Body: { steps: [{ id?, delay_hours, subject,
 * preheader, blocks, list_slug, exit_if, is_active }] } in send order.
 * Existing steps keep their ids (so history stays linked); removed steps are
 * deleted. Enrollments wait on a step number, so one waiting on a removed or
 * renumbered step continues with whichever step now has that number or the
 * next one after it.
 *
 * The whole replacement is one database transaction
 * (email_flow_replace_steps, migration 00049): the flow ends with exactly
 * these steps or is left as it was.
 *
 * A live flow sends whatever its steps say, to real people, with nobody
 * pressing send. So while a flow is active only someone who may send
 * marketing can change its steps, and the change has to pass the same content
 * checks activation does. Drafts and paused flows stay open to everyone who
 * drafts campaigns: an admin approves that copy by activating the flow.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const staff = await resolveStaff()
  if (!staff) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!canDraftMarketing(staff.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const { slug } = await params

  const body = await request.json().catch(() => ({}))
  if (!Array.isArray(body.steps) || body.steps.length > MAX_STEPS) {
    return NextResponse.json({ error: `Send up to ${MAX_STEPS} steps` }, { status: 400 })
  }

  const admin = createAdminClient()
  const { data: flow, error: flowError } = await admin
    .from('email_flows')
    .select('slug, stream, status')
    .eq('slug', slug)
    .maybeSingle()
  if (flowError) {
    console.error('[flows/steps] flow lookup failed:', flowError.message)
    return NextResponse.json({ error: 'Could not load the flow' }, { status: 500 })
  }
  if (!flow) return NextResponse.json({ error: 'Flow not found' }, { status: 404 })

  const live = flow.status === 'active'
  if (live && !canSendMarketing(staff.role)) {
    return NextResponse.json(
      { error: 'This flow is live. Ask an admin to pause it before you edit its steps, or to make the change.' },
      { status: 409 }
    )
  }

  const rows = body.steps.map((s: Record<string, unknown>) => ({
    id: isUuid(s.id) ? s.id : null,
    delay_hours: Math.max(0, Math.min(24 * 365, Math.round(Number(s.delay_hours) || 0))),
    subject: typeof s.subject === 'string' ? s.subject.slice(0, 300) : '',
    preheader: typeof s.preheader === 'string' ? s.preheader.slice(0, 300) : null,
    blocks: sanitizeBlocks(s.blocks),
    list_slug: flow.stream === 'marketing' && typeof s.list_slug === 'string' && s.list_slug ? s.list_slug : null,
    exit_if: typeof s.exit_if === 'string' && EXIT_IF.includes(s.exit_if) ? s.exit_if : null,
    is_active: s.is_active !== false,
  }))

  const ids = rows.map((r: { id: string | null }) => r.id).filter(Boolean)
  if (new Set(ids).size !== ids.length) {
    return NextResponse.json({ error: 'The same step appears twice' }, { status: 400 })
  }

  if (live) {
    const active = rows.filter((r: { is_active: boolean }) => r.is_active)
    if (active.length === 0) {
      return NextResponse.json({ error: 'A live flow needs at least one active step. Pause the flow to remove them all.' }, { status: 400 })
    }
    const problems = rows.flatMap((r: { is_active: boolean; subject: string; preheader: string | null; blocks: ReturnType<typeof sanitizeBlocks> }, i: number) =>
      r.is_active
        ? checkEmailContent({ subject: r.subject, preheader: r.preheader, blocks: r.blocks, kind: flow.stream }).errors.map(
            (e) => `Step ${i + 1}: ${e}`
          )
        : []
    )
    if (problems.length) {
      return NextResponse.json({ error: 'This flow is live, so its steps must pass the content checks.', issues: problems }, { status: 400 })
    }
  }

  // The checks above depend on the flow's status (a live flow needs an admin
  // and passing content). The database saves only if, under the flow's lock,
  // it is still in the status they were made for.
  const { data: steps, error } = await admin.rpc('email_flow_replace_steps', {
    p_flow_slug: slug,
    p_steps: rows,
    p_expected_status: flow.status,
  })
  if (error?.code === '55000') {
    return NextResponse.json(
      { error: 'This flow changed while you were saving (it may have been activated or paused). Reload and try again. Nothing was changed.' },
      { status: 409 }
    )
  }
  if (error) {
    console.error('[flows/steps] save failed:', error.message)
    return NextResponse.json({ error: 'Could not save the steps. Nothing was changed.' }, { status: 500 })
  }

  await logStaffAction(staff.id, 'flow.steps_update', 'email_flow', slug, { steps: rows.length, live })
  return NextResponse.json({ steps: steps || [] })
}
