/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker. */
import { PDFName, StandardFonts } from 'pdf-lib'

// A separate font resource keeps italic math characters distinct from ordinary
// Latin/Greek even when they use the same single-byte outline in a PDF viewer.
export async function italicMathRuns(document, units, fonts, ranks, widths, size) {
  const runs = new Map(),
    groups = new Map()
  for (const unit of units)
    for (const ch of unit.translation) {
      if (ranks.has(ch)) continue
      const cp = ch.codePointAt(0),
        base = ch.normalize('NFKC')
      const family =
        cp >= 0x1d434 && cp <= 0x1d467 && /^[A-Za-z]$/u.test(base)
          ? StandardFonts.TimesRomanItalic
          : cp >= 0x1d6e2 && cp <= 0x1d71b && /^[Α-Ωα-ω]$/u.test(base)
            ? StandardFonts.Symbol
            : undefined
      if (!family) continue
      let g = groups.get(family)
      if (!g) {
        const font = await document.embedFont(family)
        g = {
          font,
          rank: fonts.length,
          map: new Map(),
          base: new Map(),
          supported: new Set(font.getCharacterSet()),
          skew: family === StandardFonts.Symbol ? 12 : 0
        }
        groups.set(family, g)
        fonts.push(font)
        runs.set(g.rank, g)
      }
      if (!g.supported.has(base.codePointAt(0))) continue
      const code = g.font.encodeText(base).asString()
      if (g.map.has(code)) continue
      g.map.set(code, Buffer.from(ch, 'utf16le').swap16().toString('hex'))
      g.base.set(ch, base)
      ranks.set(ch, g.rank)
      widths.set(ch, g.font.widthOfTextAtSize(base, size))
    }
  return {
    runs,
    async finish() {
      for (const { font, map } of groups.values()) {
        if (!map.size) continue
        await font.embed()
        const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /MathItalic def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n${map.size} beginbfchar\n${[...map].map(([k, v]) => `<${k}> <${v}>`).join('\n')}\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`
        document.context
          .lookup(font.ref)
          .set(
            PDFName.of('ToUnicode'),
            document.context.register(document.context.flateStream(cmap))
          )
      }
    }
  }
}
