import { NextResponse } from 'next/server'
import { secretsMatch } from '@/lib/auth/shared-secret'

/**
 * Guards the /api/ops endpoints with CE_OPS_SECRET (`Authorization: Bearer`
 * or `x-ce-ops-secret`), compared in constant time. Unset means refused, in
 * every environment.
 */
export function authorizeOps(request: Request): NextResponse | null {
  const expected = process.env.CE_OPS_SECRET?.trim()
  if (!expected) {
    return NextResponse.json({ error: 'CE_OPS_SECRET is not configured' }, { status: 503 })
  }
  const header = request.headers.get('authorization') || ''
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
  const alt = request.headers.get('x-ce-ops-secret')?.trim() || ''
  if (secretsMatch(bearer, expected) || secretsMatch(alt, expected)) return null
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}
