'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { PORTAL_OTP_LENGTH } from '@/lib/auth/portal-otp'
import { safeReturnPath } from '@/lib/auth/safe-return-path'
import {
  AlertCircle,
  CheckCircle,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogIn,
  Mail,
  ShoppingBag,
} from 'lucide-react'
import { OFFLINE_MESSAGE } from '@/lib/forms/post-form'

export default function PortalLoginPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#0A0A0A] flex items-center justify-center">
          <Loader2 className="w-6 h-6 text-[#9B30FF] animate-spin" />
        </div>
      }
    >
      <PortalLoginForm />
    </Suspense>
  )
}

type Mode = 'password' | 'magic-link' | 'code'


function PortalLoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createClient()

  const initialEmail = searchParams.get('email') || ''
  const returnTo = safeReturnPath(searchParams.get('returnTo'))

  // Email-first by default: customers auto-enrolled at checkout have an
  // account but no password yet, so the magic-link path works for everyone.
  const [mode, setMode] = useState<Mode>('magic-link')
  const [email, setEmail] = useState(initialEmail)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')

  useEffect(() => {
    if (typeof window === 'undefined') return
    const hash = window.location.hash || ''
    // Our own callback (/portal/auth/callback) reports a failed link as
    // ?error=...; Supabase's hosted redirect reports it in the hash. Either
    // way the visitor clicked a link that didn't sign them in, and must be
    // told so: mail scanners often open a link before the person does, which
    // uses it up.
    const query = new URLSearchParams(window.location.search)
    const hasOtpError =
      query.has('error') ||
      hash.includes('otp_expired') ||
      hash.includes('access_denied') ||
      hash.includes('error=')
    if (hasOtpError) {
      setMode('code')
      setError(
        'That sign-in link has expired or was already used. Enter the 8-digit code from the same email, or type your email and send a new one.'
      )
    }
  }, [])

  function readableError(message: string): string {
    if (!message) return 'Something went wrong. Please try again.'
    const m = message.toLowerCase()
    if (m.includes('invalid login') || m.includes('invalid_credentials')) {
      return 'Incorrect email or password. Try again, or use a magic link.'
    }
    if (m.includes('email not confirmed')) {
      return 'Please confirm your email before signing in.'
    }
    if (m.includes('user not found')) {
      return 'No account yet. Use "Email me a magic link" below to create one.'
    }
    if (m.includes('rate limit')) {
      return 'Too many attempts. Please wait a moment before trying again.'
    }
    if (m.includes('expired') || (m.includes('invalid') && (m.includes('token') || m.includes('otp') || m.includes('link')))) {
      return 'That code is incorrect or has expired. Check the email again, or send a new code.'
    }
    if (m.includes('failed to fetch') || m.includes('networkerror') || m.includes('load failed')) {
      return OFFLINE_MESSAGE
    }
    return message
  }

  async function handlePasswordLogin(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError('')
    setInfo('')

    try {
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      })

      if (authError) {
        setError(readableError(authError.message))
        setLoading(false)
        return
      }

      await fetch('/api/portal/link-identities', { method: 'POST' }).catch(() => {})

      router.push(returnTo)
      router.refresh()
    } catch {
      // A dropped connection must not leave the button spinning forever.
      setError(OFFLINE_MESSAGE)
      setLoading(false)
    }
  }

  async function handleSendMagicLink(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError('')
    setInfo('')

    let res: Response
    try {
      res = await fetch('/api/portal/magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          returnTo,
        }),
      })
    } catch {
      setError(OFFLINE_MESSAGE)
      setLoading(false)
      return
    }
    const body = await res.json().catch(() => ({}))

    if (!res.ok) {
      setError(readableError(body.error || 'Could not send the sign-in email.'))
      setLoading(false)
      return
    }

    setInfo(
      `Check ${email.trim()} for a sign-in link or 8-digit code. The link expires in 60 minutes.`
    )
    setMode('code')
    setLoading(false)
  }

  async function handleVerifyCode(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError('')
    setInfo('')

    const cleanCode = code.replace(/\s+/g, '').trim()
    try {
      const { data, error: verifyError } = await supabase.auth.verifyOtp({
        email: email.trim(),
        token: cleanCode,
        type: 'email',
      })

      if (verifyError) {
        setError(readableError(verifyError.message))
        setLoading(false)
        return
      }

      await fetch('/api/portal/link-identities', { method: 'POST' }).catch(() => {})

      const meta = data.user?.user_metadata || {}
      const needsPassword =
        meta.has_password !== true && meta.password_setup_skipped !== true
      router.push(
        needsPassword
          ? `/portal/setup-password?returnTo=${encodeURIComponent(returnTo)}`
          : returnTo
      )
      router.refresh()
    } catch {
      setError(OFFLINE_MESSAGE)
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-[#0A0A0A] flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <Link
            href="/"
            className="font-headline text-3xl font-bold uppercase tracking-wider text-white inline-block"
          >
            Untamed
          </Link>
          <p className="text-[#A0A0A0] mt-2">Sign in to your member portal</p>
        </div>

        <div className="flex items-start gap-3 bg-[#9B30FF]/10 border border-[#9B30FF]/30 rounded-2xl px-5 py-4 mb-4">
          <ShoppingBag className="w-4 h-4 shrink-0 mt-0.5 text-[#C68BFF]" />
          <p className="text-sm text-[#E5E5E5] leading-relaxed">
            <strong className="text-white">Ordered from us before?</strong>{' '}
            You already have an account — every order creates one, tied to
            your checkout email. Enter that email below and we&apos;ll send
            you a sign-in code. No signup, no password needed.
          </p>
        </div>

        <div className="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-8 space-y-6">
          {error && (
            <div className="flex items-start gap-2 bg-red-500/10 border border-red-500/30 text-red-400 rounded-xl px-4 py-3 text-sm">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
          {info && (
            <div className="flex items-start gap-2 bg-[#9B30FF]/10 border border-[#9B30FF]/30 text-[#C68BFF] rounded-xl px-4 py-3 text-sm">
              <CheckCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{info}</span>
            </div>
          )}

          {mode === 'password' && (
            <form onSubmit={handlePasswordLogin} className="space-y-5">
              <EmailField email={email} setEmail={setEmail} />

              <div>
                <label
                  htmlFor="password"
                  className="block text-sm font-medium text-[#A0A0A0] mb-2"
                >
                  Password
                </label>
                <div className="relative">
                  <input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={6}
                    autoComplete="current-password"
                    className="w-full bg-[#0A0A0A] border border-[#2A2A2A] rounded-xl px-4 py-3 pr-12 text-white placeholder-[#666] focus:outline-none focus:border-[#9B30FF] transition-colors"
                    placeholder="Enter your password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((p) => !p)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-[#666] hover:text-white"
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading || !email || !password}
                className="w-full bg-[#9B30FF] text-white font-semibold rounded-full px-6 py-3 flex items-center justify-center gap-2 hover:bg-[#7E22CE] transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <LogIn className="w-4 h-4" />
                )}
                {loading ? 'Signing in...' : 'Sign In'}
              </button>

              <div className="text-center">
                <button
                  type="button"
                  onClick={() => {
                    setMode('magic-link')
                    setError('')
                    setInfo('')
                  }}
                  className="text-sm text-[#A0A0A0] hover:text-white inline-flex items-center gap-1.5"
                >
                  <Mail className="w-3.5 h-3.5" />
                  Email me a magic link instead
                </button>
              </div>
            </form>
          )}

          {mode === 'magic-link' && (
            <form onSubmit={handleSendMagicLink} className="space-y-5">
              <EmailField email={email} setEmail={setEmail} />
              <p className="text-xs text-[#A0A0A0]">
                We&apos;ll email you a sign-in link and an 8-digit code. Ordered
                before? Use your checkout email — your account and points are
                already waiting. New here? We&apos;ll create your account
                automatically.
              </p>
              <button
                type="submit"
                disabled={loading || !email}
                className="w-full bg-[#9B30FF] text-white font-semibold rounded-full px-6 py-3 flex items-center justify-center gap-2 hover:bg-[#7E22CE] transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Mail className="w-4 h-4" />
                )}
                {loading ? 'Sending...' : 'Email me a magic link'}
              </button>
              <div className="text-center">
                <button
                  type="button"
                  onClick={() => {
                    setMode('password')
                    setError('')
                    setInfo('')
                  }}
                  className="text-sm text-[#A0A0A0] hover:text-white inline-flex items-center gap-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  Use password instead
                </button>
              </div>
            </form>
          )}

          {mode === 'code' && (
            <form onSubmit={handleVerifyCode} className="space-y-5">
              <EmailField email={email} setEmail={setEmail} />
              <div>
                <label
                  htmlFor="code"
                  className="block text-sm font-medium text-[#A0A0A0] mb-2"
                >
                  8-digit code
                </label>
                <input
                  id="code"
                  type="text"
                  inputMode="numeric"
                  pattern={`\\d{${PORTAL_OTP_LENGTH}}`}
                  maxLength={PORTAL_OTP_LENGTH}
                  value={code}
                  onChange={(e) =>
                    setCode(
                      e.target.value.replace(/\D/g, '').slice(0, PORTAL_OTP_LENGTH)
                    )
                  }
                  required
                  autoFocus
                  className="w-full bg-[#0A0A0A] border border-[#2A2A2A] rounded-xl px-4 py-3 text-center text-xl tracking-[0.35em] font-mono text-white placeholder-[#666] focus:outline-none focus:border-[#9B30FF] transition-colors"
                  placeholder="00000000"
                />
              </div>
              <button
                type="submit"
                disabled={loading || code.length !== PORTAL_OTP_LENGTH || !email}
                className="w-full bg-[#9B30FF] text-white font-semibold rounded-full px-6 py-3 flex items-center justify-center gap-2 hover:bg-[#7E22CE] transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CheckCircle className="w-4 h-4" />
                )}
                {loading ? 'Verifying...' : 'Verify code'}
              </button>
              <div className="text-center space-y-1">
                <button
                  type="button"
                  onClick={() => handleSendMagicLink(new Event('submit') as unknown as React.FormEvent)}
                  className="text-sm text-[#A0A0A0] hover:text-white inline-flex items-center gap-1.5"
                >
                  <Mail className="w-3.5 h-3.5" />
                  Resend code
                </button>
                <div>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('password')
                      setError('')
                      setInfo('')
                    }}
                    className="text-xs text-[#666] hover:text-white"
                  >
                    Use password instead
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>

        <p className="text-center text-xs text-[#666] mt-6">
          By signing in you agree to Untamed&apos;s{' '}
          <Link href="/terms" className="underline hover:text-white">
            Terms
          </Link>{' '}
          and{' '}
          <Link href="/privacy" className="underline hover:text-white">
            Privacy Policy
          </Link>
          .
        </p>
      </div>
    </div>
  )
}

function EmailField({
  email,
  setEmail,
}: {
  email: string
  setEmail: (v: string) => void
}) {
  return (
    <div>
      <label
        htmlFor="email"
        className="block text-sm font-medium text-[#A0A0A0] mb-2"
      >
        Email
      </label>
      <input
        id="email"
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        required
        autoComplete="email"
        className="w-full bg-[#0A0A0A] border border-[#2A2A2A] rounded-xl px-4 py-3 text-white placeholder-[#666] focus:outline-none focus:border-[#9B30FF] transition-colors"
        placeholder="you@example.com"
      />
    </div>
  )
}
