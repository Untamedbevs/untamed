import type { Metadata } from 'next'
import Link from 'next/link'
import { Navigation } from '@/components/Navigation'
import { Footer } from '@/components/Footer'

export const metadata: Metadata = {
  title: 'Page not found | Untamed Beverages',
  robots: { index: false, follow: false },
}

const PLACES = [
  { href: '/shop', label: 'Shop the drinks', primary: true },
  { href: '/locations', label: 'Find a store' },
  { href: '/rewards', label: 'Pack Rewards' },
  { href: '/contact', label: 'Contact us' },
]

/**
 * Shown for any address the site doesn't have (it used to be the framework's
 * bare black "404" line, with no way on). The status code stays 404.
 */
export default function NotFound() {
  return (
    <div className="flex flex-col min-h-screen bg-untamed-black">
      <Navigation />
      <main className="flex-1 flex items-center justify-center px-4 py-20">
        <div className="max-w-xl text-center">
          <p className="text-xs uppercase tracking-[0.2em] text-[#C084FC] mb-3">Error 404</p>
          <h1 className="font-condensed text-4xl sm:text-5xl font-bold uppercase text-untamed-white mb-4">
            This page wandered off
          </h1>
          <p className="text-untamed-white-muted text-base md:text-lg mb-8">
            The link may be old or mistyped. Here is where most people are headed.
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            {PLACES.map((place) => (
              <Link
                key={place.href}
                href={place.href}
                className={
                  place.primary
                    ? 'rounded-full bg-untamed-white px-6 py-3 font-semibold text-untamed-black transition-colors hover:bg-panther-light hover:text-white'
                    : 'rounded-full border border-untamed-white/20 px-6 py-3 font-medium text-untamed-white transition-colors hover:border-untamed-white'
                }
              >
                {place.label}
              </Link>
            ))}
          </div>
          <p className="mt-8 text-sm text-untamed-white-muted">
            Or go back to the{' '}
            <Link href="/" className="text-untamed-white underline underline-offset-4">
              home page
            </Link>
            .
          </p>
        </div>
      </main>
      <Footer />
    </div>
  )
}
