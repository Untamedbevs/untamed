import type { Metadata } from 'next'
import { DeckShell } from '@/components/deck/DeckShell'
import { requireDeckAccess } from '@/lib/auth/require-deck-access'
import { SLIDES } from './slides'

export const metadata: Metadata = {
  title: 'Investor Presentation | Untamed Beverages',
  description:
    'Untamed Beverages — The Ready-to-Serve Martini Company. Investor presentation.',
  robots: {
    index: false,
    follow: false,
  },
}

// Confidential: checked and rendered per request, never prerendered or cached.
export const dynamic = 'force-dynamic'

export default async function PitchPage() {
  await requireDeckAccess()
  return (
    <DeckShell
      slides={SLIDES.map(({ id, section, title, render }) => ({ id, section, title, content: render() }))}
      chromeLabel="Investor Presentation"
    />
  )
}
