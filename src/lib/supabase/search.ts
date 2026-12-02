/**
 * Free-text search terms inside a PostgREST `.or()` filter.
 *
 * `.or()` takes its conditions as one string, so anything typed into a search
 * box lands inside filter syntax: a comma starts a new condition, brackets
 * group them, and `%`/`*` are wildcards. Left as typed, a comma broke the
 * query and a crafted term could add conditions of its own. This keeps only
 * what a person searches for and drops the characters that carry meaning.
 */
export function searchTerm(input: string | null | undefined, maxLength = 80): string {
  return (input ?? '')
    .replace(/[,()*%\\"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

/** `column.ilike.%term%` for each column, joined for `.or()`; null when there is nothing to search for. */
export function ilikeAny(columns: string[], input: string | null | undefined): string | null {
  const term = searchTerm(input)
  if (!term) return null
  return columns.map((column) => `${column}.ilike.%${term}%`).join(',')
}
