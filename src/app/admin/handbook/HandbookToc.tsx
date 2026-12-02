'use client'

import { useState } from 'react'
import {
  BookOpen,
  Building2,
  Camera,
  Gift,
  Link2,
  LogIn,
  Receipt,
  Share2,
  ShieldCheck,
  Trophy,
} from 'lucide-react'
import { cn } from '@/lib/utils'

interface Section {
  id: string
  label: string
  icon: typeof BookOpen
}

/** The handbook's section list. Only the titles live here; the content is rendered on the server (page.tsx). */
const SECTIONS: Section[] = [
  { id: 'overview', label: 'How it all connects', icon: BookOpen },
  { id: 'referrals', label: 'Become a referral agent', icon: Share2 },
  { id: 'distributor', label: 'Distributor / retail leads', icon: Building2 },
  { id: 'loyalty', label: 'Sign up for loyalty', icon: Trophy },
  { id: 'receipts', label: 'Upload a purchase (receipts)', icon: Receipt },
  { id: 'ugc', label: 'Submit UGC', icon: Camera },
  { id: 'login', label: 'Log in to the portal', icon: LogIn },
  { id: 'rewards', label: 'View & redeem rewards', icon: Gift },
  { id: 'linking', label: 'How accounts get linked', icon: Link2 },
  { id: 'admin', label: 'What you do as the owner', icon: ShieldCheck },
]

export function HandbookToc() {
  const [active, setActive] = useState('overview')

  function scrollTo(id: string) {
    setActive(id)
    const el = document.getElementById(id)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <>
      {/* Sticky table of contents */}
      <aside className="hidden xl:block w-64 shrink-0">
        <div className="sticky top-20 space-y-1">
          <div className="text-xs uppercase tracking-wider text-[#666] px-3 mb-2">
            On this page
          </div>
          {SECTIONS.map((s) => {
            const Icon = s.icon
            return (
              <button
                key={s.id}
                onClick={() => scrollTo(s.id)}
                className={cn(
                  'flex items-center gap-2.5 w-full text-left px-3 py-2 rounded-lg text-sm transition-colors',
                  active === s.id
                    ? 'bg-[#9B30FF]/15 text-[#9B30FF]'
                    : 'text-[#A0A0A0] hover:text-white hover:bg-[#1A1A1A]'
                )}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{s.label}</span>
              </button>
            )
          })}
        </div>
      </aside>
    </>
  )
}
