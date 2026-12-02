'use client'

import { useEffect, useState } from 'react'
import { CheckCircle2, X } from 'lucide-react'

/**
 * The confirmation a member sees after sending a receipt or a post. The
 * upload pages finish by going to the list with `?submitted=1`; without this
 * the list simply reappeared and nothing said the upload had worked.
 */
export function SubmittedNotice({ children }: { children: React.ReactNode }) {
  const [show, setShow] = useState(false)

  useEffect(() => {
    const url = new URL(window.location.href)
    if (url.searchParams.get('submitted') !== '1') return
    setShow(true)
    // Drop the marker so a reload or a shared link doesn't repeat the message.
    url.searchParams.delete('submitted')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])

  if (!show) return null
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-xl border border-[#39FF14]/30 bg-[#39FF14]/10 px-4 py-3 text-sm text-[#9CFF8A]"
    >
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p className="flex-1">{children}</p>
      <button type="button" onClick={() => setShow(false)} aria-label="Dismiss" className="shrink-0 hover:text-white">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}
