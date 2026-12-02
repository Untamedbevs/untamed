export const DEFAULT_LOOKBACK_HOURS = 72
/** A manual `?hours=` can look back at most this far. */
export const MAX_LOOKBACK_HOURS = 30 * 24

/**
 * The reconcile lookback in hours: the default unless `?hours=` is a whole
 * number, and then never less than 1 or more than MAX_LOOKBACK_HOURS. Anything
 * else (blank, negative, a decimal, text) falls back to the default.
 */
export function lookbackHours(value: string | null): number {
  if (value === null || !/^\d{1,4}$/.test(value.trim())) return DEFAULT_LOOKBACK_HOURS
  return Math.min(Math.max(Number(value.trim()), 1), MAX_LOOKBACK_HOURS)
}
