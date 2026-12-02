import { SupabaseClient } from '@supabase/supabase-js'
import { RESERVED_CODES, CODE_REGEX } from './constants'
import { POINTS } from '@/lib/loyalty/constants'
import { applyPoints } from '@/lib/rewards/ledger'
import { CAPS } from '@/lib/rewards/program'
import { attributionBelongsToOrder } from '@/lib/tracking/attribution-window'
import { isPaidStatus, orderIsCancelled } from '@/lib/loyalty/order-status'

export type ReferralCounter = 'total_clicks' | 'consumer_signups' | 'distributor_leads' | 'paid_conversions'

/**
 * Add one to a referral counter in the database (`referral_increment_counter`,
 * migration 00045), so two requests at once both count. Before that migration
 * is applied it falls back to reading the value and writing it back, which is
 * what every caller used to do.
 */
export async function incrementReferralCounter(
  supabase: SupabaseClient,
  participantId: string,
  counter: ReferralCounter
): Promise<void> {
  const { error } = await supabase.rpc('referral_increment_counter', {
    p_participant_id: participantId,
    p_counter: counter,
  })
  if (!error) return

  const { data: current } = await supabase
    .from('referral_participants')
    .select(counter)
    .eq('id', participantId)
    .maybeSingle()
  if (!current) return
  const value = ((current as unknown as Record<string, number | null>)[counter] || 0) + 1
  await supabase.from('referral_participants').update({ [counter]: value }).eq('id', participantId)
}

/**
 * Record a referral event that may only exist once (a signup or a lead per
 * referred person, a conversion per sale). Returns false when the database
 * already has it (unique indexes, migration 00045), so the caller stops
 * instead of counting or crediting a second time.
 */
export async function recordReferralEventOnce(
  supabase: SupabaseClient,
  event: {
    participant_id: string
    event_type: 'consumer_signup' | 'distributor_lead' | 'paid_conversion'
    referred_email: string | null
    metadata?: Record<string, unknown>
  }
): Promise<boolean> {
  const { error } = await supabase.from('referral_events').insert(event)
  if (!error) return true
  if ((error as { code?: string }).code === '23505') return false
  throw new Error(`referral event not recorded: ${error.message}`)
}

export function isValidReferralCode(code: string): { valid: boolean; error?: string } {
  if (code.length < 2 || code.length > 20) {
    return { valid: false, error: 'Code must be 2-20 characters' }
  }
  if (!CODE_REGEX.test(code)) {
    return {
      valid: false,
      error: 'Code can only contain lowercase letters, numbers, and hyphens (cannot start or end with hyphen)',
    }
  }
  if (RESERVED_CODES.has(code)) {
    return { valid: false, error: 'This code is reserved' }
  }
  return { valid: true }
}

/**
 * The inbox an address delivers to, for self-referral and repeat-customer
 * checks: lowercased, with any +tag removed, and for Gmail with dots removed
 * and googlemail.com folded into gmail.com.
 */
export function mailboxKey(email: string): string {
  const e = email.toLowerCase().trim()
  const at = e.lastIndexOf('@')
  if (at < 1) return e
  let local = e.slice(0, at).split('+')[0]
  let domain = e.slice(at + 1)
  if (domain === 'googlemail.com') domain = 'gmail.com'
  if (domain === 'gmail.com') local = local.replace(/\./g, '')
  return `${local}@${domain}`
}

function sameMailbox(a: string, b: string): boolean {
  return mailboxKey(a) === mailboxKey(b)
}

const GMAIL_DOMAINS = ['gmail.com', 'googlemail.com']
/** Most earlier-order candidates the repeat-customer check reads per sale. */
const EARLIER_ORDER_SCAN = 1000

/**
 * PostgREST or() filter that narrows `column` to rows that may share a
 * mailbox with this address. It can match extra rows, so the caller confirms
 * each row with sameMailbox.
 *   - Most domains: the base address and its +tag variants.
 *   - gmail.com / googlemail.com: Gmail ignores dots, and ILIKE cannot strip
 *     dots from the stored value, so the pattern puts a wildcard after every
 *     character of the dotless base, on both Gmail domains
 *     (j*o*h*n*@gmail.com, j*o*h*n*@googlemail.com). That matches every dot
 *     and +tag spelling of the mailbox, plus some unrelated addresses
 *     (jo.hann@...), which sameMailbox then drops.
 */
export function mailboxVariantFilter(email: string, column = 'email'): string {
  const e = email.toLowerCase().trim()
  const at = e.lastIndexOf('@')
  // LIKE-escape % _ \ ; PostgREST reads * as %, so a literal * becomes the
  // one-character _ (the sameMailbox check afterwards is exact).
  const like = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`).replace(/\*/g, '_')
  // Double-quote each value so commas or parentheses can't break the or() list.
  const term = (pattern: string) =>
    `${column}.ilike."${pattern.replace(/["\\]/g, (c) => `\\${c}`)}"`
  if (at < 1) return term(like(e))
  const base = e.slice(0, at).split('+')[0]
  const domain = e.slice(at + 1)
  const key = mailboxKey(e)
  const keyLocal = key.slice(0, key.lastIndexOf('@'))
  if (GMAIL_DOMAINS.includes(domain) && keyLocal) {
    const spread = Array.from(keyLocal, (ch) => `${like(ch)}*`).join('')
    return GMAIL_DOMAINS.map((d) => term(`${spread}${like(`@${d}`)}`)).join(',')
  }
  return `${term(like(`${base}@${domain}`))},${term(`${like(`${base}+`)}*${like(`@${domain}`)}`)}`
}

function generateCodeFromName(name: string): string {
  // CODE_MAX_LENGTH is 20; reserve 4 chars for the collision suffix
  // (`Math.random()*9000 + 1000` → always 4 digits) so the suffixed code
  // still fits inside the validation bounds.
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .substring(0, 16) || 'untamed'
}

export async function generateUniqueCode(
  supabase: SupabaseClient,
  baseName: string
): Promise<string> {
  const baseCode = generateCodeFromName(baseName)
  let candidate = baseCode

  for (let i = 0; i < 100; i++) {
    // Generated codes follow the same rules as member-chosen ones: a name like
    // "Admin" or "Untamed" (reserved) or "A" (too short) gets a numeric suffix.
    if (!isValidReferralCode(candidate).valid) {
      candidate = `${baseCode}${Math.floor(Math.random() * 9000) + 1000}`
      continue
    }
    const { data: existing } = await supabase
      .from('referral_participants')
      .select('id')
      .eq('referral_code', candidate)
      .maybeSingle()

    const { data: historyHit } = await supabase
      .from('referral_code_history')
      .select('id')
      .eq('old_code', candidate)
      .maybeSingle()

    if (!existing && !historyHit) return candidate

    candidate = `${baseCode}${Math.floor(Math.random() * 9000) + 1000}`
  }

  return `${baseCode}${Date.now().toString(36).slice(-6)}`
}

export async function resolveReferralCode(
  supabase: SupabaseClient,
  code: string
): Promise<{
  id: string
  email: string
  referral_code: string
  display_name: string | null
  loyalty_member_id: string
} | null> {
  const { data: participant } = await supabase
    .from('referral_participants')
    .select('id, email, referral_code, display_name, loyalty_member_id')
    .eq('referral_code', code)
    .eq('is_active', true)
    .maybeSingle()

  if (participant) return participant

  const { data: history } = await supabase
    .from('referral_code_history')
    .select('participant_id')
    .eq('old_code', code)
    .maybeSingle()

  if (!history) return null

  const { data: fromHistory } = await supabase
    .from('referral_participants')
    .select('id, email, referral_code, display_name, loyalty_member_id')
    .eq('id', history.participant_id)
    .eq('is_active', true)
    .maybeSingle()

  return fromHistory
}

export function buildShareLinks(
  siteUrl: string,
  referralCode: string
): { consumerLink: string; distributorLink: string } {
  return {
    consumerLink: `${siteUrl}/?ref=${referralCode}`,
    distributorLink: `${siteUrl}/retail?ref=${referralCode}`,
  }
}

/**
 * Find or create a referral_participant for a loyalty member. Used by the
 * portal so an authenticated loyalty member can land on /portal/referrals
 * and immediately see their dashboard, even if they never explicitly
 * "joined" the referral program at /referral.
 */
export async function ensureReferralParticipant(
  supabase: SupabaseClient,
  args: {
    loyaltyMemberId: string
    email: string
    displayName: string | null
  }
): Promise<{
  id: string
  loyalty_member_id: string
  email: string
  referral_code: string
  display_name: string | null
  referred_by_participant_id: string | null
  total_clicks: number
  consumer_signups: number
  distributor_leads: number
  paid_conversions: number
  custom_message: string | null
  is_active: boolean
  created_at: string
  updated_at: string
}> {
  const normalizedEmail = args.email.toLowerCase().trim()

  const { data: existing } = await supabase
    .from('referral_participants')
    .select('*')
    .eq('loyalty_member_id', args.loyaltyMemberId)
    .maybeSingle()

  if (existing) return existing

  const referralCode = await generateUniqueCode(
    supabase,
    args.displayName || normalizedEmail.split('@')[0]
  )

  const { data: created, error } = await supabase
    .from('referral_participants')
    .insert({
      loyalty_member_id: args.loyaltyMemberId,
      email: normalizedEmail,
      referral_code: referralCode,
      display_name: args.displayName,
    })
    .select()
    .single()

  if (error || !created) {
    throw new Error(
      `Failed to create referral participant: ${error?.message || 'unknown error'}`
    )
  }

  return created
}

/**
 * Credit a referrer's loyalty balance through the locked ledger, so it can't
 * overwrite a change landing at the same time. The referral program pays
 * flat, instant points -- no tiers, no claiming.
 */
async function creditReferrerLoyaltyPoints(
  supabase: SupabaseClient,
  loyaltyMemberId: string,
  points: number,
  type: 'referral_signup' | 'referral_purchase',
  description: string
): Promise<void> {
  await applyPoints(supabase, { memberId: loyaltyMemberId, points, type, description })
}

/**
 * Credits a referral reward only while the referrer is under the yearly cap.
 * Prefers loyalty_apply_referral_points (migration 00035), which counts and
 * inserts under one member-row lock so concurrent credits cannot pass the cap.
 * Until that migration is applied, falls back to the separate count plus
 * applyPoints, which is not atomic. Returns whether points were credited.
 */
async function creditReferrerWithinYearlyCap(
  supabase: SupabaseClient,
  loyaltyMemberId: string,
  points: number,
  type: 'referral_signup' | 'referral_purchase',
  description: string
): Promise<boolean> {
  const { data, error } = await supabase.rpc('loyalty_apply_referral_points', {
    p_member_id: loyaltyMemberId,
    p_points: points,
    p_type: type,
    p_description: description,
    p_cap: CAPS.REFERRAL_CREDITS_PER_YEAR,
  })
  if (!error) {
    const row = (Array.isArray(data) ? data[0] : data) as { capped?: boolean } | undefined
    return !row?.capped
  }
  // PGRST202: function not in the schema cache; 42883: undefined function.
  if (error.code !== 'PGRST202' && error.code !== '42883') {
    throw new Error(`referral credit failed: ${error.message}`)
  }
  // Kept so referral credits don't stop before 00035 is applied, but the
  // fallback is not atomic, so say so every time it runs.
  console.warn(
    `[referral] loyalty_apply_referral_points is missing (${error.code}); apply ` +
      'supabase/migrations/00035_referral_cap_locked.sql. Using the unlocked ' +
      `yearly-cap fallback for ${type}, which concurrent credits can push past the cap.`
  )
  if (!(await isUnderYearlyReferralCap(supabase, loyaltyMemberId, type))) return false
  await creditReferrerLoyaltyPoints(supabase, loyaltyMemberId, points, type, description)
  return true
}

/**
 * Whether a referrer is still under the Program Rules' yearly referral cap
 * (CAPS.REFERRAL_CREDITS_PER_YEAR per calendar year, UTC, the same year
 * boundary the portal's "Rewarded this year" count uses) for one kind of
 * referral reward. Counts the referrer's positive ledger rows of that type,
 * since applyPoints writes exactly one per credit. Fails closed: if the count
 * can't be read, no points are credited.
 *
 * Used only as the fallback before migration 00035 is applied; not atomic, so
 * two credits landing at the same instant can both pass at 24.
 */
async function isUnderYearlyReferralCap(
  supabase: SupabaseClient,
  loyaltyMemberId: string,
  type: 'referral_signup' | 'referral_purchase'
): Promise<boolean> {
  const yearStart = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1)).toISOString()
  const { count, error } = await supabase
    .from('loyalty_transactions')
    .select('id', { count: 'exact', head: true })
    .eq('member_id', loyaltyMemberId)
    .eq('type', type)
    .gt('points', 0)
    .gte('created_at', yearStart)
  if (error || count === null) {
    console.error('[referral] yearly cap count failed; not crediting:', error?.message)
    return false
  }
  return count < CAPS.REFERRAL_CREDITS_PER_YEAR
}

/** Tell staff a referral could not be settled. Never throws. */
async function reportReferralFailure(scope: string, err: unknown, context: Record<string, unknown> = {}) {
  try {
    // Loaded on demand: alerts send email, and the email path imports this module.
    const { reportError } = await import('@/lib/ops/alerts')
    await reportError(scope, err, context)
  } catch {
    console.error(`[${scope}] failed:`, err instanceof Error ? err.message : err)
  }
}

const SIGNUP_CREDIT_DESCRIPTION = 'A friend joined the pack through your link'
const PURCHASE_CREDIT_DESCRIPTION = 'A friend you referred made their first purchase'

/** PGRST202: function not in the schema cache; 42883: undefined function. */
function isMissingFunction(error: { code?: string }): boolean {
  return error.code === 'PGRST202' || error.code === '42883'
}

function warnSettleMissing(fn: string) {
  console.warn(
    `[referral] ${fn} is missing; apply supabase/migrations/00051_referral_credits_atomic.sql. ` +
      'Using the step-by-step fallback, which can leave a referral recorded but unpaid if it stops partway.'
  )
}

interface ResolvedReferrer {
  id: string
  loyalty_member_id: string
}

/** The pre-00051 signup settlement: separate writes, kept only until the migration is applied. */
async function settleSignupInSteps(supabase: SupabaseClient, referrer: ResolvedReferrer, normalizedEmail: string) {
  const recorded = await recordReferralEventOnce(supabase, {
    participant_id: referrer.id,
    event_type: 'consumer_signup',
    referred_email: normalizedEmail,
  })
  if (!recorded) return

  await incrementReferralCounter(supabase, referrer.id, 'consumer_signups')

  await supabase
    .from('referral_invites')
    .update({ status: 'converted', converted_at: new Date().toISOString() })
    .eq('participant_id', referrer.id)
    .eq('referred_email', normalizedEmail)
    .eq('invite_type', 'consumer')
    .neq('status', 'converted')

  await creditReferrerWithinYearlyCap(
    supabase,
    referrer.loyalty_member_id,
    POINTS.REFERRAL_SIGNUP,
    'referral_signup',
    SIGNUP_CREDIT_DESCRIPTION
  )
}

/** The pre-00051 conversion settlement: separate writes, kept only until the migration is applied. */
async function settleConversionInSteps(
  supabase: SupabaseClient,
  accelPaySaleId: number,
  referrer: ResolvedReferrer,
  orderId: string,
  buyerEmail: string | null,
  isSelfReferral: boolean,
  isFirstPurchase: boolean
) {
  const { data: claimed } = await supabase
    .from('loyalty_order_attributions')
    .update({ conversion_credited: true })
    .eq('accelpay_sale_id', accelPaySaleId)
    .eq('conversion_credited', false)
    .select('id')
    .maybeSingle()
  if (!claimed) return

  const recorded = await recordReferralEventOnce(supabase, {
    participant_id: referrer.id,
    event_type: 'paid_conversion',
    referred_email: buyerEmail,
    metadata: {
      accelpay_sale_id: accelPaySaleId,
      loyalty_order_id: orderId,
      self_referral: isSelfReferral,
    },
  })
  if (!recorded) return
  if (isSelfReferral) return

  await incrementReferralCounter(supabase, referrer.id, 'paid_conversions')

  if (isFirstPurchase) {
    await creditReferrerWithinYearlyCap(
      supabase,
      referrer.loyalty_member_id,
      POINTS.REFERRAL_FIRST_PURCHASE,
      'referral_purchase',
      PURCHASE_CREDIT_DESCRIPTION
    )
  }
}

/**
 * Credit a referrer when a referred consumer signs up. Resolves the referral
 * code, increments the participant's consumer signups, logs the event, marks
 * the matching warm-intro invite converted, and instantly credits the flat
 * referral-signup points to the referrer's loyalty balance.
 *
 * Guards: self-referrals earn nothing, each referred email can only ever
 * credit a given referrer once, and a referrer earns points for at most
 * CAPS.REFERRAL_CREDITS_PER_YEAR friends per calendar year. Best-effort:
 * never throws so it can't fail the signup it accompanies.
 */
export async function creditConsumerReferral(
  supabase: SupabaseClient,
  refCode: string,
  referredEmail: string
): Promise<void> {
  try {
    const code = refCode?.trim()
    if (!code) return

    const referrer = await resolveReferralCode(supabase, code)
    if (!referrer) return

    const normalizedEmail = referredEmail.toLowerCase().trim()

    // Self-referral guard: signing yourself up earns nothing.
    if (sameMailbox(normalizedEmail, referrer.email)) return

    // Dedupe guard: a referred mailbox only credits a referrer once, ever, so
    // friend@, friend+1@ and (on Gmail) f.riend@ count as one friend.
    const { data: priorSignups, error: priorError } = await supabase
      .from('referral_events')
      .select('referred_email')
      .eq('participant_id', referrer.id)
      .eq('event_type', 'consumer_signup')
      .or(mailboxVariantFilter(normalizedEmail, 'referred_email'))
      .limit(1000)
    if (priorError) {
      // Fall back to the exact-address check rather than skipping the guard.
      console.error(
        '[referral] signup dedupe lookup failed; checking the exact address only:',
        priorError.message
      )
      const { data: priorSignup } = await supabase
        .from('referral_events')
        .select('id')
        .eq('participant_id', referrer.id)
        .eq('event_type', 'consumer_signup')
        .eq('referred_email', normalizedEmail)
        .limit(1)
        .maybeSingle()
      if (priorSignup) return
    } else if (
      (priorSignups || []).some(
        (e) => typeof e.referred_email === 'string' && sameMailbox(e.referred_email, normalizedEmail)
      )
    ) {
      return
    }

    // Program Rules: at most CAPS.REFERRAL_CREDITS_PER_YEAR friends rewarded
    // per referrer per calendar year. Past the cap the signup is still
    // tracked; it just earns no points.
    //
    // One database call records the signup, bumps the counter, marks the
    // invite converted and adds the points, all or nothing (migration 00051).
    // Done as separate writes, a stop after the first left the signup marked
    // as handled with no points, for good.
    const settled = await supabase.rpc('referral_settle_signup', {
      p_participant_id: referrer.id,
      p_referred_email: normalizedEmail,
      p_points: POINTS.REFERRAL_SIGNUP,
      p_cap: CAPS.REFERRAL_CREDITS_PER_YEAR,
      p_description: SIGNUP_CREDIT_DESCRIPTION,
    })
    if (!settled.error) return
    if (!isMissingFunction(settled.error)) {
      throw new Error(`referral signup not settled: ${settled.error.message}`)
    }
    warnSettleMissing('referral_settle_signup')
    await settleSignupInSteps(supabase, referrer, normalizedEmail)
  } catch (err) {
    // Referral crediting must never fail the signup it accompanies, but a
    // referrer missing a reward should not be invisible either.
    await reportReferralFailure('referral/signup', err)
  }
}

/**
 * Credit a referrer for a paid AccelPay order. Resolves the order + its stored
 * attribution (ref code), then logs a `paid_conversion` event for the buyer
 * (always, for conversion tracking) and -- unless it's a self-referral --
 * increments the referrer's paid_conversions. The referred friend's FIRST
 * purchase also instantly credits flat referral-purchase points to the
 * referrer's loyalty balance. Idempotent: an atomic claim on
 * `conversion_credited` guarantees a sale is only ever credited once, no
 * matter how many times this runs. Best-effort: never throws.
 */
export async function creditPaidConversion(
  supabase: SupabaseClient,
  accelPaySaleId: number
): Promise<void> {
  try {
    if (!accelPaySaleId) return

    // '*': cancelled_at exists only once migration 00043 is applied.
    const { data: order } = await supabase
      .from('loyalty_orders')
      .select('*')
      .eq('accelpay_sale_id', accelPaySaleId)
      .maybeSingle()
    if (!order) return // Order row not created yet; the other path will retry.
    // A cancelled or refunded order, or one whose payment AccelPay has not
    // confirmed, earns nobody anything (the same rules as its own points:
    // lib/loyalty/orders.ts). Left unclaimed, so a later run decides it.
    if (orderIsCancelled(order) || !isPaidStatus(order.status) || order.points_hold_reason === 'payment_unconfirmed') return

    const { data: attribution } = await supabase
      .from('loyalty_order_attributions')
      .select('ref_code, conversion_credited, created_at')
      .eq('accelpay_sale_id', accelPaySaleId)
      .maybeSingle()
    if (!attribution || attribution.conversion_credited) return
    // A code attached before this sale (e.g. posted for a sale id that didn't
    // exist yet) isn't the buyer's, so nobody is credited. The attribute-order
    // route never renews created_at, so re-posting can't make such a row count.
    if (!attributionBelongsToOrder(attribution.created_at, order)) return

    const refCode = (attribution.ref_code as string | null)?.trim()
    if (!refCode) return

    const referrer = await resolveReferralCode(supabase, refCode)
    if (!referrer) return

    const buyerEmail = (order.email as string | null)?.toLowerCase().trim() || null
    // Compare mailboxes, not strings: name+1@x reaches name@x's inbox.
    const isSelfReferral = !!buyerEmail && sameMailbox(buyerEmail, referrer.email)

    // Is this the buyer's first tracked purchase through this referrer?
    // Checked BEFORE inserting the new event so the new row doesn't count.
    let isFirstPurchase = false
    if (buyerEmail && !isSelfReferral) {
      const { data: priorPurchase, error: priorError } = await supabase
        .from('referral_events')
        .select('id')
        .eq('participant_id', referrer.id)
        .eq('event_type', 'paid_conversion')
        .eq('referred_email', buyerEmail)
        .limit(1)
        .maybeSingle()
      // A friend who has ordered from us before isn't a new customer. Look for
      // earlier orders from the same mailbox: its +tag variants and, for Gmail,
      // its dot spellings on gmail.com and googlemail.com (mailboxVariantFilter
      // narrows, sameMailbox confirms).
      const { data: earlierOrders, error: earlierError } = await supabase
        .from('loyalty_orders')
        .select('id, email')
        .or(mailboxVariantFilter(buyerEmail))
        .neq('id', order.id)
        .lt('created_at', order.created_at as string)
        .limit(EARLIER_ORDER_SCAN)
      // A lookup that failed decides nothing: throw before anything is
      // settled, so the sale stays unclaimed and the next run decides it.
      if (priorError) throw new Error(`earlier referral lookup failed: ${priorError.message}`)
      if (earlierError) throw new Error(`earlier-order lookup failed: ${earlierError.message}`)
      const candidates = earlierOrders || []
      const sameMailboxOrder = candidates.some(
        (o) => typeof o.email === 'string' && sameMailbox(o.email, buyerEmail)
      )
      // A full page with no match may have cut off the real one.
      const truncated = !sameMailboxOrder && candidates.length >= EARLIER_ORDER_SCAN
      if (truncated) {
        console.warn(
          '[referral] earlier-order lookup hit its limit; no first-purchase bonus for sale',
          accelPaySaleId
        )
      }
      // An incomplete lookup pays no bonus rather than treating the buyer as new.
      const earlierOrder = truncated || sameMailboxOrder
      isFirstPurchase = !priorPurchase && !earlierOrder
    }

    // One database call claims the sale, logs the conversion (always, even
    // for a self-referral), bumps the counter and, for a friend's first
    // purchase, adds the points within the yearly cap: all or nothing
    // (migration 00051). The claim used to be written first on its own, so a
    // stop right after it meant the sale was never credited and never retried.
    const settled = await supabase.rpc('referral_settle_conversion', {
      p_sale_id: accelPaySaleId,
      p_participant_id: referrer.id,
      p_order_id: order.id,
      p_buyer_email: buyerEmail,
      p_self_referral: isSelfReferral,
      p_first_purchase: isFirstPurchase,
      p_points: POINTS.REFERRAL_FIRST_PURCHASE,
      p_cap: CAPS.REFERRAL_CREDITS_PER_YEAR,
      p_description: PURCHASE_CREDIT_DESCRIPTION,
    })
    if (!settled.error) return
    if (!isMissingFunction(settled.error)) {
      throw new Error(`referral conversion not settled: ${settled.error.message}`)
    }
    warnSettleMissing('referral_settle_conversion')
    await settleConversionInSteps(supabase, accelPaySaleId, referrer, order.id as string, buyerEmail, isSelfReferral, isFirstPurchase)
  } catch (err) {
    // Never fails the order it accompanies; nothing was written, so the next
    // run for this sale (the webhook, the buyer's browser or the reconcile
    // job) settles it. A person is told in case it keeps failing.
    await reportReferralFailure('referral/conversion', err, { accelPaySaleId })
  }
}
