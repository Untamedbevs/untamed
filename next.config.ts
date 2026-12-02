import type { NextConfig } from 'next'

/**
 * Sent with every response.
 *
 * - No other site may show ours inside a frame (stops "clickjacking" of the
 *   admin and member pages). Our own pages may still frame each other.
 * - Browsers must not guess file types.
 * - Other sites learn only our domain when a visitor follows a link out, never
 *   the page address (some of ours carry one-time tokens).
 *
 * A full Content-Security-Policy is not set here: it needs an allow-list for
 * the AccelPay cart, Google Tag Manager and Meta, and should be introduced in
 * report-only mode first (see docs/operations.md, follow-ups).
 */
const SECURITY_HEADERS = [
  { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
]

/**
 * Private areas that must never appear in search results: staff and member
 * pages, the API, the two confidential decks and the pages reached from email
 * links. Which public pages are listed in search is the client's decision and
 * is not touched here.
 */
const NOINDEX_SOURCES = [
  '/admin/:path*',
  '/portal/:path*',
  '/api/:path*',
  '/pitch/:path*',
  '/briefing/:path*',
  '/email/:path*',
  '/unsubscribe',
]

const nextConfig: NextConfig = {
  images: {
    unoptimized: true,
  },
  async headers() {
    return [
      { source: '/:path*', headers: SECURITY_HEADERS },
      ...NOINDEX_SOURCES.map((source) => ({
        source,
        headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
      })),
    ]
  },
  async redirects() {
    return [
      {
        source: '/r/rewards',
        destination:
          '/rewards?utm_source=packaging&utm_medium=qr&utm_campaign=launch_2026&utm_content=generic',
        permanent: false,
      },
      {
        source: '/r/rewards/black-panther',
        destination:
          '/drinks/black-panther/rewards?utm_source=can&utm_medium=qr&utm_campaign=launch_2026&utm_content=black-panther',
        permanent: false,
      },
      {
        source: '/r/rewards/cheetah',
        destination:
          '/drinks/cheetah/rewards?utm_source=can&utm_medium=qr&utm_campaign=launch_2026&utm_content=cheetah',
        permanent: false,
      },
      {
        source: '/r/rewards/cougar',
        destination:
          '/drinks/cougar/rewards?utm_source=can&utm_medium=qr&utm_campaign=launch_2026&utm_content=cougar',
        permanent: false,
      },
      {
        source: '/r/rewards/lioness',
        destination:
          '/drinks/lioness/rewards?utm_source=can&utm_medium=qr&utm_campaign=launch_2026&utm_content=lioness',
        permanent: false,
      },
      // Box packaging QR (short URL; same pattern as cans, utm_source=box for analytics)
      {
        source: '/r/box/rewards',
        destination:
          '/rewards?utm_source=box&utm_medium=qr&utm_campaign=launch_2026&utm_content=generic',
        permanent: false,
      },
      {
        source: '/r/box/rewards/black-panther',
        destination:
          '/drinks/black-panther/rewards?utm_source=box&utm_medium=qr&utm_campaign=launch_2026&utm_content=black-panther',
        permanent: false,
      },
      {
        source: '/r/box/rewards/cheetah',
        destination:
          '/drinks/cheetah/rewards?utm_source=box&utm_medium=qr&utm_campaign=launch_2026&utm_content=cheetah',
        permanent: false,
      },
      {
        source: '/r/box/rewards/cougar',
        destination:
          '/drinks/cougar/rewards?utm_source=box&utm_medium=qr&utm_campaign=launch_2026&utm_content=cougar',
        permanent: false,
      },
      {
        source: '/r/box/rewards/lioness',
        destination:
          '/drinks/lioness/rewards?utm_source=box&utm_medium=qr&utm_campaign=launch_2026&utm_content=lioness',
        permanent: false,
      },
      // Referral program short URLs
      {
        source: '/r/refer',
        destination:
          '/referral?utm_source=qr&utm_medium=referral&utm_campaign=referral_program',
        permanent: false,
      },
      {
        source: '/r/distribute',
        destination:
          '/distribute?utm_source=qr&utm_medium=referral&utm_campaign=distributor_program',
        permanent: false,
      },
      {
        source: '/where-to-buy',
        destination: '/locations',
        permanent: false,
      },
      {
        source: '/find-us',
        destination: '/locations',
        permanent: false,
      },
      {
        source: '/creators',
        destination: '/influencers',
        permanent: false,
      },
      {
        source: '/collab',
        destination: '/influencers',
        permanent: false,
      },
      {
        source: '/r/collab',
        destination:
          '/influencers?utm_source=social&utm_medium=link&utm_campaign=creator_partnerships',
        permanent: false,
      },
      {
        source: '/r/influencers',
        destination:
          '/influencers?utm_source=social&utm_medium=link&utm_campaign=creator_partnerships',
        permanent: false,
      },
    ]
  },
}

export default nextConfig
