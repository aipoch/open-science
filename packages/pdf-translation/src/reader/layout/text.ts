export const standaloneContactLine = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u
export const terminal = (text: string): boolean => /[.!?:;][”’"')\]]?$/.test(text.trim())
export const wordCount = (text: string): number => text.trim().split(/\s+/).length

const boundedFigureProseReference = (text: string): boolean =>
  /^(?:(?:Extended Data\s+)?(?:Figure|Fig\.))\s*\d+\s*\((?:(?:upper|lower)\s+)?(?:left|right)\)\s+plots?\s+\p{Lu}/u.test(
    text
  ) ||
  /^(?:(?:Extended Data\s+)?(?:Figure|Fig\.))\s*\d+(?:\s*\([a-z]\))?\s+tests\s+(?:the|this|that|these|those|a|an|our|their|its|both|each|some|several|multiple|one|two|\d+)\s+\p{L}/iu.test(
    text
  ) ||
  /^(?:(?:Extended Data\s+)?(?:Figure|Fig\.))\s*\d+(?:\s*\([a-z]\))?\s+on\s+the\s+(?:(?:upper|lower)\s+)?(?:left|right)\s+(?:(?:also|further)\s+)?(?:shows?|illustrates?|depicts?|presents?|summari[sz]es?|reports?|provides?|flips|clarifies|assesses|compares?|demonstrates?|contains?|lists?|is|are)\b/iu.test(
    text
  )
export const isPdfTranslationCaption = (text: string): boolean =>
  !boundedFigureProseReference(text) &&
  /^(?:Table|Tab\.|(?:(?:Extended Data\s+)?(?:Figure|Fig\.)))\s*\d/i.test(text) &&
  // A sentence referring to a figure/table is body prose. Only exclude an
  // explicit finite verb without the punctuation that introduces a caption.
  !/^(?:Table|Tab\.|(?:(?:Extended Data\s+)?(?:Figure|Fig\.)))\s*\d+(?:\s*\([a-z]\))?(?:\s+and\s+(?:Table|Tab\.|(?:(?:Extended Data\s+)?(?:Figure|Fig\.)))\s*\d+(?:\s*\([a-z]\))?)?\s+(?:shows?|illustrates?|visuali[sz]es?|depicts?|presents?|summari[sz]es?|reports?|provides?|flips|clarifies|assesses|compares?|demonstrates?|contains?|lists?|is|are)\b/iu.test(
    text
  )

export const captionLabel =
  /^(?:Table|Tab\.|(?:(?:Extended Data\s+)?(?:Figure|Fig\.)))\s*\d+[.:]\s/iu

// Same conservative source policy as joinCaptionLines in the Node caption pipeline.
// Keep this browser entry independent of its Node imports and unrelated caption heuristics.
export function joinCaptionLines(lines: string[], pageWords: ReadonlySet<string>): string {
  return lines.reduce((text, line) => {
    const next = line.trim()
    if (!next) return text
    if (text.endsWith('\u00ad')) return text.slice(0, -1) + next
    const prefix = /(\p{L}+)-$/u.exec(text)?.[1]
    const suffix = /^(\p{Ll}+)/u.exec(next)?.[1]
    if (
      prefix &&
      suffix &&
      pageWords?.has((prefix + suffix).toLowerCase()) &&
      !pageWords.has((prefix + '-' + suffix).toLowerCase())
    )
      return text.slice(0, -1) + next
    return text + (text && !/[-\u2010\u2011]$/.test(text) ? ' ' : '') + next
  }, '')
}

export function joinLines(left: string, right: string): string {
  if (!left) return right
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) {
    // Match the complete English prefix at the hyphen.
    const keepHyphen = /(?:^|[^A-Za-z])(?:non|pre|post|well|self)-$/i.test(left)
    return (keepHyphen ? left : left.slice(0, -1)) + right
  }
  return left + ' ' + right
}

export function undecodedGlyph(text: string): boolean {
  return text.length === 1 && text.charCodeAt(0) < 32 && !/\s/u.test(text)
}

export function symbolicExpression(text: string): boolean {
  if (undecodedGlyph(text)) return true
  if (
    /·/u.test(text) &&
    /[A-Za-z\p{Script=Greek}]/u.test(text) &&
    /^[A-Za-z\p{Script=Greek}\d\s·]+$/u.test(text) &&
    !/[A-Za-z]{3,}/u.test(text)
  )
    return true
  // Tokenization examples are literal lists, sometimes flattened from several
  // output rows. Keep quoted tokens and their underscore boundary markers intact.
  const tokens = [...text.matchAll(/[‘’'"][A-Za-z_][A-Za-z_0-9]*[‘’'"]/gu)]
  if (
    tokens.length >= 2 &&
    /[[\]]/u.test(text) &&
    /^[\s,，[\]]*$/u.test(text.replace(/[‘’'"][A-Za-z_][A-Za-z_0-9]*[‘’'"]/gu, ''))
  )
    return true
  // Norm bars and Adobe extensible-bracket pieces have no translatable prose.
  if (/^[✓✗∣∥‖︷︸⏞⏟\uF8EB-\uF8FE\s]+$/u.test(text.trim())) return true
  // A prose citation lead-in is not a function with a square-bracket argument.
  if (/^(?:Following|See(?: also)?|As in|According to)\s*\[$/iu.test(text.trim())) return false
  if (/^[A-Z][A-Za-z-]{2,}\s+\[\d+(?:[ ,–-]\d+)*\]\s+(?:and|or)$/u.test(text.trim())) return false
  // A numeric comparison in a prose continuation is not a function call.
  if (/^[A-Za-z]{3,}\s+\(\d+(?:\.\d+)?\s+vs\.$/u.test(text.trim())) return false
  // Lowercase prose (including a word continued from the preceding line) can
  // introduce a parenthesized example/condition. It is not a named math function.
  if (
    /^[a-z]{3,}\s+\((?:(?:e\.g|i\.e|a\.k\.a)\.|[∼~]|[A-Za-z]\s*[<>≤≥=])/u.test(text.trim()) &&
    !/^(?:sin|cos|tan|log|ln|exp|min|max|det|relu|softmax|sigmoid|norm|var)\b/u.test(text.trim())
  )
    return false
  const content = text.replace(
    /\b(?:where|and|for|from|thus|hence|therefore|lim|max|min|log|ln|exp|sin|cos|tan|det)\b/giu,
    ''
  )
  // A Cyrillic prose row can contain a parenthetical or Latin citation label.
  if (
    /^(?:(?=\p{Script=Cyrillic})\p{Lu} )?\p{Script=Cyrillic}{3,}\s/u.test(content) &&
    !/[∠√∑∫∏=≠≤≥+*/^←→∂−\p{Script=Greek}\p{Cc}]/u.test(content) &&
    (content.match(/\p{Script=Cyrillic}{3,}/gu)?.length ?? 0) >= 2
  )
    return false
  return (
    (content.includes('\u0302') ||
      /[([|√∑∫=≠≤≥+*/^←→∂−\p{Script=Greek}]/u.test(content) ||
      /^[)\]}]+(?:\s*[A-Za-z\p{Script=Greek}])?$/u.test(content.trim()) ||
      /\b[A-Za-z]{2,}\s*[([]/u.test(content)) &&
    !/(?:[A-Za-z]{3,}|\b(?:an|as|at|be|by|do|go|if|in|is|it|no|of|on|or|so|to|up|us|we)\b)/iu.test(
      content.replace(/\b[A-Za-z]{2,}[\p{Script=Greek}\d]*(?=\s*[([])/gu, '')
    )
  )
}
