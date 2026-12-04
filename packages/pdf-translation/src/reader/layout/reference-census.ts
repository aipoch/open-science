import { type PdfLayoutPage } from './types.js'
import { type NativeReferenceEvidence } from '../references/native-evidence.js'
import { type NativeSectionFontEvidence } from './wrapped-section-prose.js'
import { nativeReferenceText } from './evidence.js'

// These are text grouping bounds, not glyph repaint or new Source authority.
export function nativeReferenceCensus(
  page: PdfLayoutPage,
  evidence: NativeReferenceEvidence | NativeSectionFontEvidence | undefined
): boolean {
  if (!evidence?.complete || page.rotation !== 0 || page.items.length > 4096) return false
  if (
    Object.getOwnPropertyDescriptor(page, 'items')?.get ||
    Object.getOwnPropertyDescriptor(evidence, 'complete')?.get ||
    Object.getOwnPropertyDescriptor(evidence, 'fonts')?.get ||
    Array.from({ length: page.items.length }, (_, n) => n).some(
      (n) => !Object.hasOwn(page.items, n)
    )
  )
    return false
  const fields = [
    'str',
    'width',
    'height',
    'dir',
    'fontName',
    'fontAscent',
    'fontDescent',
    'fontVertical',
    'transform'
  ]
  if (
    page.items.some(
      (item) =>
        item.str.trim() &&
        (fields.some(
          (key) =>
            !Object.getOwnPropertyDescriptor(item, key) ||
            Object.getOwnPropertyDescriptor(item, key)?.get
        ) ||
          !Array.isArray(item.transform) ||
          Array.from({ length: 6 }, (_, n) => n).some(
            (n) =>
              !Object.hasOwn(item.transform, n) ||
              Object.getOwnPropertyDescriptor(item.transform, String(n))?.get
          ))
    )
  )
    return false
  const text = page.items.filter((item) => item.str.trim())
  return (
    nativeReferenceText(text) &&
    text.every((item) => {
      const font = evidence.fonts[item.fontName!]
      return (
        font?.nativeMetrics === true &&
        font.vertical === false &&
        item.fontVertical === false &&
        item.fontAscent === font.ascent &&
        item.fontDescent === font.descent
      )
    })
  )
}
