import { createAdminClient } from '@/lib/supabase/admin'
import { publishToFacebook, publishToInstagram, type PublishResult } from '@/lib/social/meta-publish'
import { NextRequest, NextResponse } from 'next/server'
import { runCron } from '@/lib/ops/cron'
import { raiseOpsAlert } from '@/lib/ops/alerts'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * A post left in 'publishing' this long was claimed by a run that died before
 * it could record a result (the same threshold the manual publish route uses).
 */
const STUCK_PUBLISHING_MS = 60 * 60 * 1000
/** Stop claiming new posts after this long, so the run ends inside maxDuration. */
const TIME_BUDGET_MS = 40_000

/**
 * Posts left in 'publishing' by a run that died. Nobody can tell whether the
 * post reached Meta before the run stopped, so it is not posted again: it is
 * marked failed with a note, staff are alerted, and they can check the page
 * and publish it by hand.
 */
async function releaseStuckPosts(supabase: ReturnType<typeof createAdminClient>): Promise<number> {
  const cutoff = new Date(Date.now() - STUCK_PUBLISHING_MS).toISOString()
  const { data: released, error } = await supabase
    .from('scheduled_posts')
    .update({
      status: 'failed',
      publish_result: [
        {
          platform: 'all',
          success: false,
          error: 'The publishing run stopped before it finished. Check the page to see whether this posted before publishing it again.',
        },
      ],
      updated_at: new Date().toISOString(),
    })
    .eq('status', 'publishing')
    .lt('updated_at', cutoff)
    .select('id')
  if (error) {
    console.error('[cron/publish-scheduled] Failed to release stuck posts:', error.message)
    return 0
  }
  const count = released?.length ?? 0
  if (count > 0) {
    await raiseOpsAlert({
      kind: 'queue_stuck',
      severity: 'warning',
      scope: 'cron/publish-scheduled',
      message: `${count} scheduled post${count === 1 ? ' was' : 's were'} stuck mid-publish and marked failed. Check the page before publishing again.`,
      details: { postIds: (released || []).map((row) => row.id) },
      dedupeKey: `publish-stuck:${new Date().toISOString().slice(0, 10)}`,
    })
  }
  return count
}

export async function GET(request: NextRequest) {
  return runCron('cron/publish-scheduled', request, () => publishDuePosts())
}

async function publishDuePosts(): Promise<NextResponse> {
  const startedAt = Date.now()
  const supabase = createAdminClient()
  const releasedStuck = await releaseStuckPosts(supabase)

  const { data: duePosts, error } = await supabase
    .from('scheduled_posts')
    .select('*')
    .eq('status', 'scheduled')
    .lte('scheduled_at', new Date().toISOString())
    .order('scheduled_at', { ascending: true })
    .limit(10)

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (!duePosts || duePosts.length === 0) {
    return NextResponse.json({ published: 0, releasedStuck })
  }

  let publishedCount = 0

  for (const post of duePosts) {
    // A post claimed with too little time left would be cut off mid-publish.
    if (Date.now() - startedAt > TIME_BUDGET_MS) break

    // Claim atomically: only the run that moves the row out of 'scheduled'
    // publishes it, so overlapping runs cannot post the same item twice.
    const { data: claimed, error: claimError } = await supabase
      .from('scheduled_posts')
      .update({ status: 'publishing', updated_at: new Date().toISOString() })
      .eq('id', post.id)
      .eq('status', 'scheduled')
      .select('id')
    if (claimError) {
      console.error('[cron/publish-scheduled] Failed to claim post', post.id, claimError.message)
      continue
    }
    if (!claimed || claimed.length === 0) continue

    const mediaIds: string[] = post.media_ids || []
    let mediaUrls: { id: string; url: string; file_type: string }[] = []

    if (mediaIds.length > 0) {
      const { data: rows } = await supabase
        .from('media')
        .select('id, url, file_type')
        .in('id', mediaIds)
      mediaUrls = rows || []
    }

    const platforms: string[] = post.platforms || []
    const hashtags = (post.hashtags || []).map((h: string) => h.startsWith('#') ? h : `#${h}`).join(' ')
    const captionParts = [post.title, post.caption, post.body, hashtags].filter(Boolean)
    const caption = captionParts.join('\n\n')
    const results: PublishResult[] = []

    const primaryImage = mediaUrls.find((m) => m.file_type === 'image')
    const primaryVideo = mediaUrls.find((m) => m.file_type === 'video')
    const allUrls = mediaUrls.map((m) => m.url)

    for (const platform of platforms) {
      if (platform === 'facebook') {
        results.push(
          await publishToFacebook({
            imageUrl: primaryImage?.url,
            videoUrl: primaryVideo?.url,
            caption,
          })
        )
      } else if (platform === 'instagram') {
        results.push(
          await publishToInstagram({
            imageUrl: primaryImage?.url,
            videoUrl: primaryVideo?.url,
            caption,
            carouselUrls: allUrls.length > 1 ? allUrls : undefined,
          })
        )
      } else {
        results.push({
          platform,
          success: false,
          error: `Manual posting required for ${platform}`,
        })
      }
    }

    const allOk = results.every((r) => r.success || r.error?.includes('Manual'))
    const status = allOk ? 'posted' : 'failed'

    await supabase
      .from('scheduled_posts')
      .update({
        status,
        posted_at: status === 'posted' ? new Date().toISOString() : null,
        publish_result: results,
        updated_at: new Date().toISOString(),
      })
      .eq('id', post.id)

    if (status === 'posted') publishedCount++
  }

  return NextResponse.json({ published: publishedCount, total: duePosts.length, releasedStuck })
}
