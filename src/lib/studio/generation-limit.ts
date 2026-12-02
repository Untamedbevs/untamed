import { NextResponse } from 'next/server'
import { takeRateLimit } from '@/lib/security/rate-limit'
import { settings } from '@/lib/settings'

const DAY = 24 * 60 * 60

/**
 * Counts one AI generation against the staff member's daily allowance
 * (STUDIO_GENERATIONS_PER_DAY). Returns a 429 response to send back when the
 * allowance is used up, or null to carry on.
 */
export async function generationLimitResponse(staffId: string): Promise<NextResponse | null> {
  const limit = settings.studioGenerationsPerDay()
  if (limit === 0) return null
  const allowed = await takeRateLimit({ bucket: 'studio:generate', limit, windowSeconds: DAY }, staffId)
  if (allowed) return null
  return NextResponse.json(
    { error: `You have reached today's limit of ${limit} AI generations. It resets within 24 hours; an admin can raise it.` },
    { status: 429 }
  )
}
