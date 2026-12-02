'use client'

import { useEffect } from 'react'
import { reportClientError } from '@/lib/ops/client-error'

/**
 * Shown when a page fails to render, in place of the framework's own
 * "Application error" screen. It exists for two functional reasons: it tells
 * staff (the report below; a crash in the browser never reaches the server
 * otherwise), and it lets the visitor retry without reloading the site.
 *
 * The wording and look are deliberately plain and are the client's to
 * replace: this is a system message, not designed content.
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
        <p className="text-untamed-white text-xl mb-6">Something went wrong. Please try again.</p>
        <button
          type="button"
          onClick={reset}
          className="px-8 py-3 border border-untamed-white-muted/30 text-untamed-white-muted font-medium rounded-full hover:border-untamed-white hover:text-untamed-white transition-all duration-300"
        >
          Try again
        </button>
      </div>
    </main>
  )
}
