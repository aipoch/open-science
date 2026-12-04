// Retry at most two independent requests, keeping PDF citation suffixes such as
// "outcome.5" with the preceding sentence. Do not split at a decimal or initial.
export function splitRetryParagraph(source: string): readonly [string, string] | undefined {
  if (source.length < 480 || source.length > 10000) return
  let best: number | undefined
  for (const match of source.matchAll(
    /(?:[a-z]{3,}|\d|[%)])\.(?:\d+(?:[-–,]\d+)*)?(\s+)(?=[A-Z][a-z])/gu
  )) {
    const at = match.index + match[0].length - match[1].length
    if (
      Math.min(at, source.length - at) < source.length * 0.25 ||
      /\b(?:figs?|refs?|approx|resp|dept|inc|al)\.$/iu.test(source.slice(Math.max(0, at - 10), at))
    )
      continue
    if (best === undefined || Math.abs(at - source.length / 2) < Math.abs(best - source.length / 2))
      best = at
  }
  return best === undefined ? undefined : [source.slice(0, best), source.slice(best).trimStart()]
}

/** Keep decimal spellings, citation ranges and digits inside identifiers intact on dense retries. */
export function protectRetryValues(
  source: string
): { source: string; values: Record<string, string>; restore: (s: string) => string } | undefined {
  const values: Record<string, string> = {}
  if (source.includes('⟦Q')) return
  const masked = source.replace(
    /\b[A-Za-z]+(?:-?\d+)[A-Za-z\d-]*|(?:[+−-]?\d+(?:[.,]\d+)*|\.\d+)(?:[-–]\d+)?(?:[ \t]*%)?/gu,
    (value) => {
      const k = `⟦Q${Object.keys(values).length}⟧`
      values[k] = value
      return k
    }
  )
  const keys = Object.keys(values)
  if (keys.length < 4 || keys.length > 100) return
  return {
    source: masked,
    values,
    restore: (s) => {
      const found = s.match(/⟦Q\d+⟧/gu) ?? []
      if (found.length !== keys.length || found.some((k, i) => k !== keys[i])) return ''
      const restored = s.replace(/⟦Q\d+⟧/gu, (k) => values[k])
      return restored.includes('⟦Q') ? '' : restored
    }
  }
}

/** Keep values in their original clauses even if an earlier answer moved a marker. */
export function fixedRetrySlots(locked: NonNullable<ReturnType<typeof protectRetryValues>>): {
  slots: { index: number; text: string }[]
  restore: (response: string) => string
} {
  const pieces = locked.source.split(/(⟦Q\d+⟧)/u)
  const slots = pieces.flatMap((text, index) =>
    index % 2 === 0 && /\p{L}/u.test(text) ? [{ index, text }] : []
  )
  return {
    slots,
    restore(response) {
      let outputs: unknown
      try {
        outputs = JSON.parse(response)
      } catch {
        return ''
      }
      if (!Array.isArray(outputs) || outputs.length !== slots.length) return ''
      const result = [...pieces]
      for (const [i, v] of outputs.entries()) {
        if (
          !v ||
          v.index !== slots[i].index ||
          typeof v.text !== 'string' ||
          !v.text.trim() ||
          v.text.includes('⟦Q') ||
          /\p{Nd}/u.test(v.text)
        )
          return ''
        result[v.index] = v.text.trim()
      }
      return locked.restore(result.join(' ')).trim()
    }
  }
}
