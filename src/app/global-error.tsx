'use client'

import { useEffect } from 'react'
import { reportClientError } from '@/lib/ops/client-error'

/**
 * Last resort: shown when the site's own frame (the root layout) fails, so
 * nothing from it (fonts, styles, navigation) can be relied on. Plain HTML
 * with inline styles only. Like error.tsx, it is here to report the failure
 * and offer a retry; the wording is a plain system message for the client to
 * replace.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    reportClientError(error, 'site')
  }, [error])

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#0A0A0A',
          color: '#FAFAFA',
          fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif',
          padding: '24px',
        }}
      >
        <div style={{ maxWidth: 520, textAlign: 'center' }} role="alert">
          <p style={{ fontSize: 20, margin: '0 0 24px' }}>Something went wrong. Please try again.</p>
          <button
            type="button"
            onClick={reset}
            style={{
              border: '1px solid rgba(160,160,160,0.3)',
              borderRadius: 9999,
              padding: '12px 32px',
              fontSize: 16,
              background: 'transparent',
              color: '#A0A0A0',
              cursor: 'pointer',
            }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  )
}
