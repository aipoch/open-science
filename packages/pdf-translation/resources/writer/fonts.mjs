// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { readFile } from 'node:fs/promises'
import * as fontkit from 'fontkit'
import { PDFDocument } from 'pdf-lib'
import { Readable } from 'node:stream'

export async function prepareFonts(request) {
  const { units } = request

  const fontBytes = await readFile(new URL('../NotoSansSC-Regular.otf', import.meta.url))
  const face = fontkit.create(fontBytes)
  // PDF.js supplies exact outlines for these missing Latin glyphs in the CJK face.
  const latinFallback = /[ĆćČčĘęŁłŐőŰűı]|˝[oOuU]/u
  const doubleAcutePair = /^˝[oOuU]$/u
  const doubleAcuteWord =
    /(?<![\p{Script=Latin}\p{M}])[A-Za-z]+˝[oOuU][A-Za-z]+(?![\p{Script=Latin}\p{M}])/gu
  const composeDoubleAcute = (text) =>
    text.replace(/˝([oOuU])/gu, (_, vowel) => (vowel + '\u030b').normalize('NFC'))
  let latinBytes, latinFace
  if (units.some((unit) => latinFallback.test(unit.translation))) {
    try {
      latinBytes = await readFile(
        new URL(import.meta.resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'))
      )
      latinFace = fontkit.create(latinBytes)
    } catch {
      // Missing optional font coverage keeps the existing retention behavior.
    }
  }
  const latinGlyph = (char) =>
    char.length === 1 &&
    latinFallback.test(char) &&
    !face.hasGlyphForCodePoint(char.codePointAt(0)) &&
    latinFace?.hasGlyphForCodePoint(char.codePointAt(0))
  // Greek compatibility variants may use an available outline, but must keep
  // their requested Unicode identity in the PDF's ToUnicode map.
  const greekGlyph = (char) => {
    if (!/^[\p{Script=Greek}]$/u.test(char) || face.hasGlyphForCodePoint(char.codePointAt(0)))
      return char
    const value = char.normalize('NFKC')
    return [...value].length === 1 && face.hasGlyphForCodePoint(value.codePointAt(0)) ? value : char
  }
  // Use a matching outline when the prose font lacks a relation glyph. The
  // alias CID keeps the requested mathematical symbol searchable and copyable.
  const relationOutlines = new Map([
    ['⩽', '≤'],
    ['⩾', '≥'],
    ['∼', '~']
  ])
  const relationGlyph = (char) => {
    const fallback = relationOutlines.get(char)
    return fallback && !face.hasGlyphForCodePoint(char.codePointAt(0)) ? fallback : char
  }
  // A confirmed Computer Modern acute/dotless-i pair can use one
  // precomposed outline while keeping both requested ToUnicode code points.
  const glyphTokens = (text) => text.match(/´ı|˝[oOuU]|[\s\S]/gu) ?? []
  // The bundled face lacks these Unicode scripts. Use the corresponding
  // ordinary outline, with a separate ToUnicode value and a smaller, shifted
  // run. Folding the character to body text would change the expression.
  const fallbackScripts = /[₀-₉ₐ-ₜᵢᵣᵤᵥᵦ-ᵪˣ]/u
  const fallbackScript = (token) =>
    fallbackScripts.test(token) && !face.hasGlyphForCodePoint(token.codePointAt(0))
      ? token === 'ˣ'
        ? 0.36
        : -0.17
      : 0
  const scriptScale = 0.72
  const outline = (token) =>
    token === '´ı'
      ? 'í'
      : doubleAcutePair.test(token)
        ? composeDoubleAcute(token)
        : fallbackScript(token)
          ? token.normalize('NFKC')
          : relationGlyph(greekGlyph(token))
  const shapeText = (text) => glyphTokens(text).map(outline).join('')
  // Share reflow's modifier font, but keep existing script/alias shaping first.
  const modifierRange = /[\u02b0-\u02ff]/u
  const needsModifier = (char) =>
    char.length === 1 &&
    modifierRange.test(char) &&
    // A spacing circumflex can sit over a neighboring operand as a math accent.
    // Font coverage alone does not prove that it can move onto the text baseline.
    char !== 'ˆ' &&
    outline(char) === char &&
    !face.hasGlyphForCodePoint(char.codePointAt(0))
  let modifierBytes, modifierFace, modifierFontIndex
  if (
    units.some(
      (u) =>
        u.translation !== u.source &&
        modifierRange.test(u.translation) &&
        glyphTokens(u.translation).some(needsModifier)
    )
  ) {
    try {
      modifierBytes = await readFile(new URL('../DejaVuSans-Modifiers.ttf', import.meta.url))
      modifierFace = fontkit.create(modifierBytes)
    } catch {
      // Without the resource, keep the usual unsupported-glyph fallback.
    }
  }
  const modifierGlyph = (char) =>
    modifierFace && needsModifier(char) && modifierFace.hasGlyphForCodePoint(char.codePointAt(0))
  const normalizeOutputGlyphs = (text, source) =>
    [...text]
      .map((char) => {
        if (
          face.hasGlyphForCodePoint(char.codePointAt(0)) ||
          outline(char) !== char ||
          modifierGlyph(char)
        )
          return char
        // A superscript sign/digit needs its native raised glyph. Folding it before
        // anchor matching would silently turn a power into a body-line number.
        if (/^[⁻⁰¹²³⁴⁵⁶⁷⁸⁹]$/u.test(char)) return char
        // A source mathematical alphabet must reach native anchor matching
        // unchanged; folding it here erases its original script/font identity.
        if (/^[ℎℑℜ\u{1D400}-\u{1D7CB}]$/u.test(char) && source.includes(char)) return char
        const normalized = char.normalize('NFKC')
        return [...normalized].every((value) => face.hasGlyphForCodePoint(value.codePointAt(0)))
          ? normalized
          : char
      })
      .join('')
  const carrier = await PDFDocument.create()
  let creatingFont = 0
  carrier.registerFontkit({
    create(bytes) {
      const index = creatingFont++
      const font = fontkit.create(bytes),
        subset = font.createSubset.bind(font),
        layout = font.layout.bind(font)
      font.layout = (text, features) => {
        const run = layout(shapeText(text), features)
        run.glyphs = run.glyphs.map((glyph) => {
          const char =
            index < fontCount
              ? glyphAliases.get(glyph.id)?.[index]
              : index === doubleAcuteFontIndex
                ? doubleAcuteGlyphs.get(glyph.id)
                : undefined
          return char && outline(char) !== char
            ? Object.assign(Object.create(glyph), {
                codePoints: [...char].map((part) => part.codePointAt(0))
              })
            : glyph
        })
        return run
      }
      font.createSubset = () => {
        const value = subset()
        value.encodeStream = () => Readable.from([value.encode()])
        return value
      }
      return font
    }
  })
  // Different Unicode characters can share an outline (for example • and ·).
  // A subset CID has only one ToUnicode value, so put each alias in a separate
  // subset. The same alias rank can share a font across unrelated glyph IDs.
  const glyphAliases = new Map(),
    fontForCharacter = new Map()
  const latinCharacters = new Set(),
    modifierCharacters = new Set(),
    doubleAcuteGlyphs = new Map()
  let doubleAcuteFontIndex
  for (const unit of units)
    for (const char of glyphTokens(unit.translation)) {
      if (fontForCharacter.has(char)) continue
      if (doubleAcutePair.test(char)) {
        const glyph = latinFace?.glyphForCodePoint(outline(char).codePointAt(0))
        if (glyph?.id) doubleAcuteGlyphs.set(glyph.id, char)
        continue
      }
      if (latinGlyph(char)) {
        latinCharacters.add(char)
        continue
      }
      if (modifierGlyph(char)) {
        modifierCharacters.add(char)
        continue
      }
      const glyph = face.glyphForCodePoint(outline(char).codePointAt(0))
      if (!glyph.id) {
        fontForCharacter.set(char, 0)
        continue
      }
      const aliases = glyphAliases.get(glyph.id) ?? []
      fontForCharacter.set(char, aliases.length)
      aliases.push(char)
      glyphAliases.set(glyph.id, aliases)
    }
  const fonts = [],
    carrierPage = carrier.addPage([612, 792])
  const fontCount = Math.max(1, ...[...glyphAliases.values()].map((aliases) => aliases.length))
  for (let index = 0; index < fontCount; index++) {
    const font = await carrier.embedFont(fontBytes, {
      subset: true,
      features: { liga: false, kern: false }
    })
    fonts.push(font)
    // Exactly one carrier object per font makes the imported handle order explicit.
    const seed = [...fontForCharacter].find(([, assigned]) => assigned === index)?.[0] ?? 'X'
    carrierPage.drawText(seed, { font, size: 12, x: 0, y: 0 })
  }
  if (latinCharacters.size) {
    const font = await carrier.embedFont(latinBytes, {
      subset: true,
      features: { liga: false, kern: false }
    })
    fonts.push(font)
    for (const char of latinCharacters) fontForCharacter.set(char, fontCount)
    carrierPage.drawText(latinCharacters.values().next().value, { font, size: 12, x: 0, y: 0 })
  }
  if (doubleAcuteGlyphs.size) {
    // A CID has one ToUnicode value. Keep aliases separate from composed Latin vowels.
    doubleAcuteFontIndex = fonts.length
    const font = await carrier.embedFont(latinBytes, {
      subset: true,
      features: { liga: false, kern: false }
    })
    fonts.push(font)
    for (const char of doubleAcuteGlyphs.values()) fontForCharacter.set(char, doubleAcuteFontIndex)
    carrierPage.drawText(doubleAcuteGlyphs.values().next().value, { font, size: 12, x: 0, y: 0 })
  }
  if (modifierCharacters.size) {
    modifierFontIndex = fonts.length
    const font = await carrier.embedFont(modifierBytes, {
      subset: true,
      features: { liga: false, kern: false }
    })
    fonts.push(font)
    for (const char of modifierCharacters) fontForCharacter.set(char, modifierFontIndex)
    carrierPage.drawText(modifierCharacters.values().next().value, { font, size: 12, x: 0, y: 0 })
  }
  const fontRuns = (text) => {
    const runs = []
    for (const char of glyphTokens(text)) {
      const fontIndex = fontForCharacter.get(char) ?? 0,
        script = fallbackScript(char),
        previous = runs.at(-1)
      if (previous?.fontIndex === fontIndex && previous.script === script) previous.text += char
      else runs.push({ text: char, fontIndex, script })
    }
    return runs
  }
  return {
    face,
    latinFallback,
    doubleAcutePair,
    doubleAcuteWord,
    latinFace,
    latinGlyph,
    modifierFace,
    modifierGlyph,
    modifierRange,
    modifierFontIndex,
    glyphTokens,
    fallbackScripts,
    scriptScale,
    outline,
    shapeText,
    normalizeOutputGlyphs,
    carrier,
    fontForCharacter,
    fonts,
    fontCount,
    fontRuns
  }
}
