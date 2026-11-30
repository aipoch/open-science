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
