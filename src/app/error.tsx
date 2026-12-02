'use client'

import { useEffect } from 'react'
import Link from 'next/link'
import { reportClientError } from '@/lib/ops/client-error'

/**
 * Shown when a page fails to render (it used to be a blank screen with
 * "Application error"). The visitor can retry in place, and staff are told.
 */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    reportClientError(error, 'page')
  }, [error])

  return (
    <main className="min-h-screen flex items-center justify-center bg-untamed-black px-4 py-20">
      <div className="max-w-xl text-center" role="alert">
        <p className="text-xs uppercase tracking-[0.2em] text-[#C084FC] mb-3">Something broke</p>
        <h1 className="font-condensed text-4xl sm:text-5xl font-bold uppercase text-untamed-white mb-4">
          That didn&apos;t load
        </h1>
        <p className="text-untamed-white-muted text-base md:text-lg mb-8">
          The problem is on our side, not yours. Try again, and if it keeps happening, let us know.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={reset}
            className="rounded-full bg-untamed-white px-6 py-3 font-semibold text-untamed-black transition-colors hover:bg-panther-light hover:text-white"
          >
            Try again
          </button>
          <Link
            href="/"
            className="rounded-full border border-untamed-white/20 px-6 py-3 font-medium text-untamed-white transition-colors hover:border-untamed-white"
          >
            Home
          </Link>
          <Link
            href="/contact"
            className="rounded-full border border-untamed-white/20 px-6 py-3 font-medium text-untamed-white transition-colors hover:border-untamed-white"
          >
            Contact us
          </Link>
        </div>
        {error.digest && (
          <p className="mt-8 text-xs text-untamed-white-muted/60">Reference: {error.digest}</p>
        )}
      </div>
    </main>
  )
}
