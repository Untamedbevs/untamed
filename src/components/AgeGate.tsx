'use client'

import { useState, useEffect, useRef } from 'react'
import { usePathname } from 'next/navigation'
import Image from 'next/image'
import { isPrivateEmailPath } from '@/lib/email/private-paths'
import { motion, AnimatePresence } from 'framer-motion'
import { AGE_VERIFIED_KEY } from '@/lib/age-gate'

/**
 * Browsers can refuse storage outright (some private modes, strict privacy
 * settings, embedded web views). Reading or writing it then throws. The gate
 * must still work: the answer is simply kept for this page view only.
 */
function readVerified(): boolean {
  try {
    return localStorage.getItem(AGE_VERIFIED_KEY) === 'true'
  } catch {
    return false
  }
}

function rememberVerified(): void {
  try {
    localStorage.setItem(AGE_VERIFIED_KEY, 'true')
    document.documentElement.setAttribute('data-age-verified', '')
  } catch {
    // Not remembered; the visitor is asked again on their next page load.
  }
}

export function AgeGate() {
  const pathname = usePathname()
  const [verified, setVerified] = useState<boolean | null>(null)
  const [declined, setDeclined] = useState(false)
  const gateRef = useRef<HTMLDivElement>(null)
  const yesRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    setVerified(readVerified())
  }, [])

  const skip = isPrivateEmailPath(pathname)
  const showing = !skip && verified === false

  // While the question is up, the page behind it is not part of the document
  // for keyboards or screen readers (it was reachable with Tab before), and
  // focus starts on the answer.
  useEffect(() => {
    if (!showing) return
    const gate = gateRef.current
    const parent = gate?.parentElement
    if (!gate || !parent) return

    const hidden = new Set<Element>()
    const hide = (el: Element) => {
      if (el === gate || el.hasAttribute('inert')) return
      el.setAttribute('inert', '')
      hidden.add(el)
    }
    Array.from(parent.children).forEach(hide)
    // The cart widget adds its own elements to the page after load (and takes
    // focus when it does), so anything that appears later is hidden too.
    const observer = new MutationObserver((records) => {
      for (const record of records) record.addedNodes.forEach((node) => node instanceof Element && hide(node))
    })
    observer.observe(parent, { childList: true })

    // Keep focus on the question: if it lands anywhere else, bring it back.
    const keepFocus = () => {
      if (!gate.contains(document.activeElement)) yesRef.current?.focus()
    }
    keepFocus()
    document.addEventListener('focusin', keepFocus)
    const settle = window.setInterval(keepFocus, 500)

    return () => {
      observer.disconnect()
      document.removeEventListener('focusin', keepFocus)
      window.clearInterval(settle)
      hidden.forEach((el) => el.removeAttribute('inert'))
    }
  }, [showing])

  const handleYes = () => {
    rememberVerified()
    setVerified(true)
  }

  // Email links must work without extra steps: CAN-SPAM forbids gating an
  // unsubscribe, and the confirm page records its own 21+ attestation.
  if (skip) return null

  // Before the stored answer has been read. Hidden by CSS for a visitor the
  // preflight script already recognised.
  if (verified === null) {
    return (
      <div
        className="age-gate-loading fixed inset-0 z-[9999] bg-untamed-black flex items-center justify-center"
        role="status"
        aria-label="Loading"
      >
        <div className="w-8 h-8 border-2 border-untamed-white-muted border-t-untamed-white rounded-full animate-spin" />
      </div>
    )
  }

  // Already verified
  if (verified) return null

  return (
    <AnimatePresence>
      <motion.div
        ref={gateRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="age-gate-question"
        aria-describedby="age-gate-detail"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-[9999] bg-untamed-black flex items-center justify-center overflow-y-auto"
      >
        {/* Decorative claw scratch background */}
        <div className="absolute inset-0 opacity-10" aria-hidden="true">
          <div
            className="absolute top-0 left-0 w-full h-full"
            style={{
              backgroundImage: 'url(/images/scratch-panther.png)',
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }}
          />
        </div>

        {/* Glowing orbs */}
        <div aria-hidden="true" className="absolute top-1/4 left-1/4 w-64 h-64 rounded-full blur-[120px] opacity-20 bg-panther" />
        <div aria-hidden="true" className="absolute bottom-1/4 right-1/4 w-64 h-64 rounded-full blur-[120px] opacity-20 bg-lioness" />

        <motion.div
          initial={{ scale: 0.9, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ delay: 0.2, duration: 0.5 }}
          className="relative z-10 text-center px-6 py-8 max-w-md"
        >
          {/* Brand Logo */}
          <div className="flex flex-col items-center mb-12">
            <Image
              src="/images/logo-mark.png"
              alt=""
              width={120}
              height={120}
              className="w-24 h-24 md:w-32 md:h-32 mb-4"
              priority
            />
            <Image
              src="/images/logo-text.png"
              alt="Untamed Beverages"
              width={280}
              height={56}
              className="h-8 md:h-12 w-auto"
              priority
            />
          </div>

          {!declined ? (
            <motion.div
              initial={{ y: 20, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ delay: 0.5 }}
            >
              <h1 id="age-gate-question" className="text-untamed-white text-xl md:text-2xl font-light mb-2">
                Are you 21 or older?
              </h1>
              <p id="age-gate-detail" className="text-untamed-white-muted text-sm mb-8">
                You must be of legal drinking age to enter this site.
              </p>

              <div className="flex flex-col sm:flex-row gap-4 justify-center">
                <button
                  ref={yesRef}
                  type="button"
                  onClick={handleYes}
                  className="px-10 py-3 bg-untamed-white text-untamed-black font-semibold text-lg rounded-full
                    hover:bg-panther-light hover:text-white transition-all duration-300
                    hover:shadow-[0_0_30px_rgba(155,48,255,0.4)] active:scale-95
                    focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-untamed-white"
                >
                  Yes, I&apos;m 21+
                </button>
                <button
                  type="button"
                  onClick={() => setDeclined(true)}
                  className="px-10 py-3 border border-untamed-white-muted/30 text-untamed-white-muted font-medium text-lg rounded-full
                    hover:border-untamed-white-muted hover:text-untamed-white transition-all duration-300
                    active:scale-95
                    focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-untamed-white"
                >
                  No
                </button>
              </div>
            </motion.div>
          ) : (
            <motion.div
              initial={{ y: 20, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
            >
              <h1 id="age-gate-question" className="text-untamed-white text-xl mb-4">
                We&apos;re sorry, you must be 21 or older to visit this site.
              </h1>
              <p id="age-gate-detail" className="text-untamed-white-muted text-sm mb-8">
                Please drink responsibly.
              </p>
              <a
                href="https://www.responsibility.org"
                target="_blank"
                rel="noopener noreferrer"
                className="px-8 py-3 border border-untamed-white-muted/30 text-untamed-white-muted font-medium rounded-full
                  hover:border-untamed-white hover:text-untamed-white transition-all duration-300 inline-block"
              >
                Learn About Responsible Drinking
              </a>
              {/* A slip of the thumb on "No" used to leave no way back but reloading the page. */}
              <p className="mt-6">
                <button
                  type="button"
                  onClick={() => setDeclined(false)}
                  className="text-untamed-white-muted text-sm underline underline-offset-4 hover:text-untamed-white"
                >
                  Tapped No by mistake? Go back
                </button>
              </p>
            </motion.div>
          )}

          <p className="text-untamed-white-muted/40 text-xs mt-12">
            Always drink responsibly. Untamed Beverages, LLC &bull; Parrish, FL
          </p>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  )
}
