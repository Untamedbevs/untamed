import type { Metadata } from 'next'

/** The staff sign-in page is not something a search engine should list. */
export const metadata: Metadata = {
  robots: { index: false, follow: false },
}

export default function AdminLoginLayout({ children }: { children: React.ReactNode }) {
  return children
}
