'use client'

import { useEffect } from 'react'
import DefaultGlobalError from 'next/dist/client/components/builtin/global-error'
import { reportClientError } from '@/lib/ops/client-error'

/**
 * When a page fails to render, visitors see exactly what they saw before:
 * Next.js's own error screen (this renders Next's built-in one, unchanged).
 * The only addition is the report, because a crash in the browser never
 * reaches the server otherwise. Wording or design for this screen is the
 * client's to decide.
 */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    reportClientError(error, 'site')
  }, [error])

  return <DefaultGlobalError error={error} />
}
