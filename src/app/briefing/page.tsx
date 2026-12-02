import type { Metadata } from 'next'
import { DeckShell } from '@/components/deck/DeckShell'
import { requireDeckAccess } from '@/lib/auth/require-deck-access'
import { SLIDES } from './slides'

export const metadata: Metadata = {
  title: 'Owner Briefing | Untamed Beverages',
  description: 'Retail lead engine — owner briefing. Confidential.',
  robots: {
    index: false,
    follow: false,
  },
}

// Confidential: checked and rendered per request, never prerendered or cached.
export const dynamic = 'force-dynamic'

export default async function BriefingPage() {
  await requireDeckAccess()
  return (
    <DeckShell
      slides={SLIDES.map(({ id, section, title, render }) => ({ id, section, title, content: render() }))}
      chromeLabel="Owner Briefing"
    />
  )
}
