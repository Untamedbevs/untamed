/**
 * Named switches for decisions that belong to Untamed or its counsel.
 *
 * Each one is an environment variable, so turning it on is a change in Vercel
 * followed by a redeploy, with no code change. Every switch defaults to the
 * behaviour the site had before the switch existed. docs/settings.md explains
 * each one, what it changes and what to check before turning it on.
 *
 * Server-only values: none of these are NEXT_PUBLIC, except the consent
 * banner, which the browser has to know about.
 */

function flag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value === 'true' || value === '1' || value === 'on' || value === 'yes'
}

function list(name: string): string[] {
  return (process.env[name] || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item))
}

export const settings = {
  /**
   * REWARDS_ELIGIBILITY_ENFORCED (default off).
   *
   * Off: every online order and approved receipt earns points, and any member
   * can redeem merch, as today.
   *
   * On, together:
   *   - Online orders earn points only when the ship-to state allows purchase
   *     points (lib/rewards/state-rules.ts) and the buyer is not a trade
   *     account. Otherwise the order is saved with its points held, and staff
   *     can release them in Admin -> Orders.
   *   - In-store receipts can only be approved for points when the member's
   *     state allows purchase points.
   *   - Merch redemptions need current Pack Rewards enrollment (21+, eligible
   *     state, current Program Rules) and stay under the yearly value cap.
   * Points already issued are never touched.
   */
  rewardsEligibilityEnforced: () => flag('REWARDS_ELIGIBILITY_ENFORCED'),

  /**
   * ORDERS_REVERSE_POINTS_ON_REFUND (default off).
   *
   * Off: a cancelled or refunded order keeps its points, as today; staff are
   * alerted and can reverse them by hand in Admin -> Orders.
   * On: the points are taken back automatically (never below a zero balance).
   */
  reversePointsOnRefund: () => flag('ORDERS_REVERSE_POINTS_ON_REFUND'),

  /**
   * EMAIL_BLAST_REQUIRE_OPT_IN (default off).
   *
   * Off: a blast goes to everyone its audience filter matches, minus
   * suppressed addresses, as today.
   * On: only contacts with a recorded marketing opt-in receive it.
   */
  blastRequireOptIn: () => flag('EMAIL_BLAST_REQUIRE_OPT_IN'),

  /**
   * EMAIL_BLAST_STREAM (default `transactional`).
   *
   * `transactional`: blasts go out through Google Workspace, as today.
   * `marketing`: blasts use the marketing transport (Amazon SES), with its
   * daily cap, bounce and complaint tracking, and the marketing pause.
   */
  blastStream: (): 'marketing' | 'transactional' =>
    process.env.EMAIL_BLAST_STREAM?.trim().toLowerCase() === 'marketing' ? 'marketing' : 'transactional',

  /**
   * EMAIL_REQUIRE_POSTAL_ADDRESS (default off).
   *
   * Off: while EMAIL_POSTAL_ADDRESS is unset, blasts carry the city-and-ZIP
   * fallback in the footer, as today.
   * On: blasts are refused until EMAIL_POSTAL_ADDRESS holds a full street
   * address or registered PO box (what CAN-SPAM asks for).
   */
  requirePostalAddress: () => flag('EMAIL_REQUIRE_POSTAL_ADDRESS'),

  /**
   * STUDIO_GENERATIONS_PER_DAY (default 300 per staff member; 0 = no limit).
   *
   * How many AI generations (campaign plans, images, edits, videos) one staff
   * account may start in 24 hours. Each one is billed. There was no limit, so
   * a runaway script or a stolen login could spend without bound; 300 is far
   * above a working day in the Studio.
   */
  studioGenerationsPerDay: (): number => {
    const raw = process.env.STUDIO_GENERATIONS_PER_DAY?.trim()
    if (!raw) return 300
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 300
  },

  /**
   * Who is emailed when something needs a person. Comma-separated addresses.
   * Each falls back as noted, so a notification always has somewhere to go.
   */
  notify: {
    /** NOTIFY_CONTACT_RECIPIENTS: contact-form messages. Falls back to the lead recipients. */
    contact: () => {
      const own = list('NOTIFY_CONTACT_RECIPIENTS')
      return own.length ? own : settings.notify.leads()
    },
    /** NOTIFY_LEAD_RECIPIENTS: retail and distributor inquiries. */
    leads: () => {
      const own = list('NOTIFY_LEAD_RECIPIENTS')
      return own.length ? own : [DEFAULT_LEAD_RECIPIENT]
    },
    /** NOTIFY_CREATOR_RECIPIENTS: creator applications. Falls back to the lead recipients. */
    creators: () => {
      const own = list('NOTIFY_CREATOR_RECIPIENTS')
      return own.length ? own : settings.notify.leads()
    },
    /** NOTIFY_LOYALTY_RECIPIENTS: redemptions and reward claims to fulfil. */
    loyalty: () => {
      const own = list('NOTIFY_LOYALTY_RECIPIENTS')
      return own.length ? own : [DEFAULT_LOYALTY_RECIPIENT]
    },
    /** OPS_ALERT_RECIPIENTS: failed jobs, stuck queues, errors. Falls back to EMAIL_ALERT_RECIPIENTS. */
    ops: () => {
      const own = list('OPS_ALERT_RECIPIENTS')
      return own.length ? own : list('EMAIL_ALERT_RECIPIENTS')
    },
  },
}

/** Where lead notifications went before recipients were configurable. */
export const DEFAULT_LEAD_RECIPIENT = 'joe.colella@untamedbeverages.com'
/** Where redemption notices went before recipients were configurable. */
export const DEFAULT_LOYALTY_RECIPIENT = 'loyalty@untamedbeverages.com'
