import type { PdfTranslationSource, PdfTranslationFragment } from '@aipoch/pdf-translation/reader'
import type { PDFDocumentProxy } from 'pdfjs-dist'

// A saved translation can end halfway through a formula. Only reuse complete
// prose before an aligned sentence boundary on a separate physical line.
type Prefix = {
  source: string
  translation: string
  fragments: readonly PdfTranslationFragment[]
  keep: readonly PdfTranslationFragment[]
}
export function fixedFormulaPrefix(
  source: PdfTranslationSource,
  i: number,
  translation: string
): Prefix | undefined {
  const unit = source.units[i],
    opaque = source.units[i + 1],
    next = source.units[i + 2]
  if (
    !opaque?.sourceOnly ||
    opaque.source.length !== 1 ||
    opaque.source.charCodeAt(0) > 8 ||
    !next ||
    next.sourceOnly ||
    !/^[A-Za-z]{1,4}\)/u.test(next.source) ||
    !/\(\d+\s+[A-Za-z]{1,4}$/u.test(unit.source)
  )
    return
  const fs = unit.fragments,
    n = fs[0].pageNumber,
    tail = fs.at(-1)!
  if (
    fs.length < 3 ||
    fs.some((f) => f.pageNumber !== n) ||
    opaque.fragments.length !== 1 ||
    next.fragments.length !== 1 ||
    [opaque, next].some((u) => u.fragments[0].pageNumber !== n)
  )
    return
  const ctrl = opaque.fragments[0].items[0]
  if (
    !ctrl ||
    opaque.fragments[0].items.length !== 1 ||
    ctrl.text !== opaque.source ||
    !tail.items.some((p) => p.index < ctrl.index) ||
    !tail.items.some((p) => p.index > ctrl.index) ||
    next.fragments[0].items[0]?.index !== tail.items.at(-1)!.index + 1
  )
    return
  const boundary = /\b(Table|Fig(?:ure)?\.?)\s+(\d+)[.]\s+(Then|Next|Subsequently|Finally),\s*$/iu
  const split =
    fs.findIndex((f) =>
      boundary.test(
        f.items
          .map((p) => p.text)
          .join('')
          .trimEnd()
      )
    ) + 1
  if (!split || split >= fs.length) return
  const matches = [
    ...unit.source.matchAll(
      /\b(Table|Fig(?:ure)?\.?)\s+(\d+)[.]\s+(Then|Next|Subsequently|Finally),\s*/giu
    )
  ]
  if (matches.length !== 1) return
  const [m] = matches,
    prefix = unit.source.slice(0, m.index + m[0].length).trimEnd(),
    compact = (s: string): string => s.normalize('NFKC').replace(/\s/gu, '')
  if (
    compact(prefix) !==
    compact(
      fs
        .slice(0, split)
        .flatMap((f) => f.items.map((p) => p.text))
        .join('')
    )
  )
    return
  const transitions: Record<string, string> = {
    then: 'Then|然后|然後|随后|隨後',
    next: 'Next|接着|接著|接下来|接下來',
    subsequently: 'Subsequently|随后|隨後',
    finally: 'Finally|最后|最後'
  }
  const translations = [
    ...translation.matchAll(
      new RegExp(
        `(?:${/^table$/iu.test(m[1]) ? '表|\\bTable' : '图|圖|\\bFig(?:ure)?\\.?'})(?:\\s*)${m[2]}(?![A-Za-z\\d])[^。！？.!?]{0,30}[。.]\\s*(?:${transitions[m[3].toLowerCase()]})[,，]`,
        'giu'
      )
    )
  ]
  if (translations.length !== 1) return
  if (fs.slice(0, split).some((f) => f.rect.y + f.rect.height >= fs[split].rect.y)) return
  return {
    source: prefix,
    translation: translation.slice(0, translations[0].index + translations[0][0].length),
    fragments: fs.slice(0, split),
    keep: [...fs.slice(split), ...opaque.fragments, ...next.fragments]
  }
}

export async function unchangedFormulaBand(
  from: PDFDocumentProxy,
  to: PDFDocumentProxy,
  keep: readonly PdfTranslationFragment[]
): Promise<boolean> {
  const pixels = async (
    doc: PDFDocumentProxy,
    region: readonly PdfTranslationFragment[]
  ): Promise<Uint8ClampedArray | undefined> => {
    const p = await doc.getPage(keep[0].pageNumber),
      vp = p.getViewport({ scale: 3 })
    if (vp.rotation) return
    const x = Math.floor(Math.min(...region.map((f) => f.rect.x)) * vp.width),
      y = Math.floor(Math.min(...region.map((f) => f.rect.y)) * vp.height),
      w = Math.ceil(Math.max(...region.map((f) => f.rect.x + f.rect.width)) * vp.width) - x,
      h = Math.ceil(Math.max(...region.map((f) => f.rect.y + f.rect.height)) * vp.height) - y
    if (!(w > 0 && h > 0 && w * h <= 1_000_000)) return
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
      await p.render({ canvas, canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, -x, -y] })
        .promise
      return ctx.getImageData(0, 0, w, h).data
    } finally {
      canvas.width = canvas.height = 0
    }
  }
  const matches = async (
    region: readonly PdfTranslationFragment[],
    exact: boolean
  ): Promise<boolean> => {
    const [a, b] = await Promise.all([pixels(from, region), pixels(to, region)])
    if (!a || !b || a.length !== b.length || !a.some((v, i) => i % 4 === 0 && v < 180)) return false
    let changed = 0
    return a.every(
      (v, i) => v === b[i] || (!exact && Math.abs(v - b[i]) <= 3 && ++changed <= a.length * 0.002)
    )
  }
  try {
    // The suffix's last body fragment, the opaque glyph and its continuation
    // form the original formula line. No pixel differences are allowed there.
    return (await matches(keep, false)) && (await matches(keep.slice(-3), true))
  } catch {
    return false
  }
}
