'use client'

import { useEffect } from 'react'
import { reportClientError } from '@/lib/ops/client-error'

/**
 * Last resort: shown when the site's own frame (the root layout) fails, so
 * nothing from it (fonts, styles, navigation) can be relied on. Plain HTML
 * with inline styles only.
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
          <h1 style={{ fontSize: 32, margin: '0 0 12px' }}>Untamed is having a moment</h1>
          <p style={{ color: '#A0A0A0', lineHeight: 1.5, margin: '0 0 24px' }}>
            The site failed to load. The problem is on our side, not yours. Please try again.
          </p>
          <button
            type="button"
            onClick={reset}
            style={{
              border: 0,
              borderRadius: 9999,
              padding: '12px 24px',
              fontSize: 16,
              fontWeight: 600,
              background: '#FAFAFA',
              color: '#0A0A0A',
              cursor: 'pointer',
            }}
          >
            Try again
          </button>
          <p style={{ marginTop: 24, fontSize: 14 }}>
            {/* A full page load on purpose: the app's own frame is what failed. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/" style={{ color: '#C084FC' }}>
              Go to the home page
            </a>
          </p>
          {error.digest && <p style={{ marginTop: 24, fontSize: 12, color: '#666' }}>Reference: {error.digest}</p>}
        </div>
      </body>
    </html>
  )
}
