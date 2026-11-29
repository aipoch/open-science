export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Look up only explicit parenthesized abbreviations in the admitted document.
// A definition may be many paragraphs away; do not send the whole document or
// infer an expansion from an unrelated occurrence of the same letters.
export function abbreviationDefinitions(
  sources: readonly string[],
  sourceIndex: number
): { index: number; text: string; truncated: boolean }[] {
  const abbreviations = new Set(
    sources[sourceIndex].match(/\b(?:[A-Za-z]\.){2,}|\b[A-Z][A-Z0-9]{1,11}\b/gu) ?? []
  )
  const definitions: { index: number; text: string; truncated: boolean }[] = []
  for (
    let index = sourceIndex - 1;
    index >= 0 && abbreviations.size && definitions.length < 3;
    index--
  ) {
    const text = sources[index]
    const matches = [...abbreviations].flatMap((abbreviation) => {
      const at = text.indexOf(`(${abbreviation})`)
      return at < 0 ? [] : [{ abbreviation, at }]
    })
    if (!matches.length) continue
    const start = Math.max(0, matches[0].at - 1000),
      excerpt = text.slice(start, start + 1500)
    definitions.push({ index, text: excerpt, truncated: excerpt.length !== text.length })
    for (const { abbreviation } of matches)
      if (excerpt.includes(`(${abbreviation})`)) abbreviations.delete(abbreviation)
  }
  return definitions.reverse()
}

export const boundedText = (value: unknown, max: number, empty = false): value is string =>
  typeof value === 'string' && (empty || value.trim().length > 0) && value.length <= max

// Keep list punctuation distinct from decimal/grouping separators before NFKC.
const countScales: Record<string, number> = {
  thousand: 1000,
  million: 1000000,
  billion: 1000000000,
  万: 10000,
  萬: 10000,
  亿: 100000000,
  億: 100000000,
  万亿: 1000000000000,
  萬億: 1000000000000
}

// Keep a large power atomic. NFKC alone would join a raised exponent to its base.
const largeScientificPower = String.raw`(?<![\p{Script=Latin}\p{N}.,])(\d+(?:\.\d+)?)\s*[×·]\s*10(?:\^(1[3-9]|[2-9]\d)|(¹[³⁴⁵⁶⁷⁸⁹]|[²³⁴⁵⁶⁷⁸⁹][⁰¹²³⁴⁵⁶⁷⁸⁹]))(?![\p{N}\^⁺⁻]|[.,]\p{N})`

export const numericLiterals = (text: string): string[] =>
  text
    .replaceAll('，', ' ')
    .replace(
      new RegExp(largeScientificPower, 'gu'),
      (_, coefficient: string, exponent: string, raised: string) =>
        `${coefficient}×10^${exponent ?? raised.normalize('NFKC')}`
    )
    .replace(/\d{1,3}(?:[\u00a0\u202f]\d{3})+/g, (value) => value.replace(/[\u00a0\u202f]/g, ''))
    // Read powers before NFKC flattens raised digits. Only exact integer counts
    // can share the existing million/万 equivalence; never infer a lost exponent.
    .replace(
      /(?<![\p{Script=Latin}\p{N}.])(\d+(?:\.\d+)?)\s*[×·]\s*10(?:\^(\d{1,2})|([⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2}))(?!\p{N})/gu,
      (original, coefficient: string, power: string, raised: string) => {
        const exponent = Number(
          power ?? [...raised].map((digit) => '⁰¹²³⁴⁵⁶⁷⁸⁹'.indexOf(digit)).join('')
        )
        const count = Number(coefficient) * 10 ** exponent
        return exponent <= 12 && Number.isSafeInteger(count) ? String(count) : original
      }
    )
    .normalize('NFKC')
    .replace(/\d+(?:,\d+){2,}/g, (list) =>
      /^\d{1,3}(?:,\d{3})+$/.test(list) ? list : list.replaceAll(',', ' ')
    )
    // Compare quantities, not their displayed unit (42 million = 4200 万).
    // Restrict conversion to exactly representable counts; do not round measurements.
    .replace(
      /(?<![\p{Script=Latin}\p{N}.,])(\d+(?:[.,]\d+)*)\s*(thousand\b|million\b|billion\b|万亿|萬億|万|萬|亿|億)/giu,
      (original, value: string, scale: string) => {
        const count = Number(canonicalNumber(value)) * countScales[scale.toLowerCase()]
        return Number.isSafeInteger(count) ? String(count) : original
      }
    )
    .match(
      new RegExp(
        String.raw`${largeScientificPower}|\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d{1,3}(?:\.\d{3})+(?:,\d+)?(?!\d)|\d+(?:[.,]\d+)?`,
        'gu'
      )
    ) ?? []

const canonicalNumber = (value: string): string => {
  if (value.includes(',') && value.includes('.')) {
    const decimal = value.lastIndexOf(',') > value.lastIndexOf('.') ? ',' : '.'
    return value.replaceAll(decimal === ',' ? '.' : ',', '').replace(',', '.')
  }
  if (/^[1-9]\d{0,2}(?:,\d{3})+$/.test(value) || /^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(value))
    return value.replace(/[.,]/g, '')
  return value.replace(',', '.')
}

// Recognize explicit Chinese counts against values actually present in the source. Do not
// infer quantities from idioms (一般/一致) or approximate, colloquial forms such as 一百二.
const chineseInteger = (value: number): string => {
  if (value === 0) return '零'
  const digits = String(value)
  let text = ''
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[i])
    if (digit) text += '零一二三四五六七八九'[digit] + ['', '十', '百', '千'][digits.length - i - 1]
    else if (text && !text.endsWith('零')) text += '零'
  }
  return text.replace(/零$/, '').replace(/^一十/, '十')
}

const chineseCounts = (source: string, translation: string): string[] => {
  const values = new Map<string, { value: string; count: number }>()
  // Only prose counts can change spelling. Bare reference numbers and numeric cells
  // must not be satisfied by an unrelated “两个…” elsewhere in the translation.
  for (const [, value] of source.matchAll(
    /(?<![\p{L}\p{N}.,])(0|[1-9]\d{0,3})(?=\s+[A-Za-z]|-[A-Za-z])/gu
  )) {
    const key = chineseInteger(Number(value))
    values.set(key, { value, count: (values.get(key)?.count ?? 0) + 1 })
  }
  const result: string[] = []
  for (const [, start, end] of translation.matchAll(
    /([零〇一二两兩三四五六七八九十百千]+)(?:\s*[至到–-]\s*([零〇一二两兩三四五六七八九十百千]+))?\s*(?=只|条|條|个|個|名|位|项|項|组|組|种|種|次|例|侧|側|点|點|处|處|天|周|週|月|年|臂|手臂|上肢|下肢)/gu
  )) {
    for (const count of [start, end]) {
      if (!count) continue
      const entry = values.get(
        count
          .replace(/[两兩]/g, '二')
          .replaceAll('〇', '零')
          .replace(/^一十/, '十')
      )
      if (entry && entry.count > 0) {
        result.push(entry.value)
        entry.count--
      }
    }
  }
  return result
}

// Detect missing numeric occurrences, not semantic correctness. Locale separators may change,
// but deleting a decimal point (0.05 -> 005) must not make a corrupted measurement pass.
export const missingSourceNumbers = (source: string, translation: string): string[] => {
  const expected = numericLiterals(source)
  const remaining = new Map<string, number>()
  for (const literal of [...numericLiterals(translation), ...chineseCounts(source, translation)]) {
    const value = canonicalNumber(literal)
    remaining.set(value, (remaining.get(value) ?? 0) + 1)
  }
  return expected.filter((literal) => {
    const value = canonicalNumber(literal)
    const count = remaining.get(value) ?? 0
    if (!count) return true
    remaining.set(value, count - 1)
    return false
  })
}

// Keep a quantity with its neighboring word on retry. Masking only the number can
// make a model treat it as a citation and append it to the sentence instead of translating it.
export const protectNumericPhrases = (
  source: string
): { source: string; restore: (text: string) => string } => {
  let name = 'q'
  while (source.includes(`<${name}`) || source.includes(`</${name}`)) name += 'q'
  const phrases: string[] = []
  const sourceTags = new Set(source.match(/<\/?[A-Za-z][^<>]*>/g) ?? [])
  const protectedSource = source.replace(
    new RegExp(
      String.raw`${largeScientificPower}|(?<![\p{L}\p{N}])\p{Nd}+(?:[.,]\p{Nd}+)*[ \t]+[\p{L}][\p{L}\p{M}-]*|\p{N}+(?:[.,]\p{N}+)*`,
      'gu'
    ),
    (phrase) => {
      const tag = `${name}${phrases.length}`
      phrases.push(phrase)
      return `<${tag}>${phrase}</${tag}>`
    }
  )
  return {
    source: protectedSource,
    restore: (text) => {
      const seen = new Set<number>()
      let invalid = false
      const restored = text.replace(
        new RegExp(`<${name}(\\d+)>(.*?)</${name}\\1>`, 'gs'),
        (marker, index, translated: string) => {
          const position = Number(index)
          const phrase = phrases[position]
          if (
            !phrase ||
            String(position) !== index ||
            seen.has(position) ||
            missingSourceNumbers(phrase, translated).length ||
            (/\p{L}/u.test(phrase) && !/\p{L}/u.test(translated))
          ) {
            invalid = true
            return marker
          }
          seen.add(position)
          return translated
        }
      )
      return invalid ||
        seen.size !== phrases.length ||
        restored.includes(`<${name}`) ||
        restored.includes(`</${name}`) ||
        (restored.match(/<\/?[A-Za-z][^<>]*>/g) ?? []).some((tag) => !sourceTags.has(tag))
        ? ''
        : restored
    }
  }
}

// Tool-less completions can carry reasoning before the answer (for example MiniMax).
// Only consume leading wrappers; tags in translated prose/code remain literal.
export const translationAnswer = (output: string): string => {
  let text = output.trim()
  while (/^<(think|thinking)(?=[\s>])/i.test(text)) {
    const tags = /<(\/?)\s*(think|thinking)(?:\s[^<>]*)?>/gi
    const stack: string[] = []
    let end = 0
    for (const tag of text.matchAll(tags)) {
      if (!end && !stack.length && tag.index !== 0) break
      const name = tag[2].toLowerCase()
      if (tag[1]) {
        if (stack.pop() !== name) return ''
        if (!stack.length) {
          end = tag.index + tag[0].length
          break
        }
      } else stack.push(name)
    }
    if (!end) return ''
    text = text.slice(end).trimStart()
  }
  // A partial wrapper or orphan closing tag cannot establish a finished answer.
  if (
    ['<think>', '</think>', '<thinking>', '</thinking>'].some((tag) =>
      tag.startsWith(text.toLowerCase())
    )
  )
    return ''
  if (/^<\/?(?:think|thinking)\b/i.test(text)) return ''
  return text.trim()
}
