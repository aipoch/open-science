// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { ParseSpeeds } from 'pdf-lib'
import { workerData } from 'node:worker_threads'
import { translatedPdfLinkFragment } from '../link-labels.mjs'

// This worker is terminated externally, so pdf-lib can finish its object batches without timers.
export const loadOptions = { updateMetadata: false, parseSpeed: ParseSpeeds.Fastest }

// Structured worker diagnostics contain only fixed reason codes, locations and measurements.
export const retainedUnits = new Map()

export const omittedLinks = []

export const retainedUnitObjects = new WeakMap()

export const timings = {
  generationMs: 0,
  pdfiumSaveMs: 0,
  formLabelsMs: 0,
  mergeMs: 0,
  mergeSaveMs: 0
}

export const diagnoseRetention = (unit, code, phase) => {
  if (!retainedUnitObjects.has(unit)) retainedUnitObjects.set(unit, { code, phase })
  const unitIndex = workerData.units.indexOf(unit)
  if (unitIndex < 0 || retainedUnits.has(unitIndex)) return
  retainedUnits.set(unitIndex, {
    unitIndex,
    code,
    phase,
    pageNumbers: [...new Set(unit.fragments.map((fragment) => fragment.pageNumber))],
    fragmentCount: unit.fragments.length
  })
}

export const diagnostics = () => ({
  ...timings,
  retainedCount: retainedUnits.size,
  retained: [...retainedUnits.values()].slice(0, 20),
  workerHeapUsedBytes: process.memoryUsage().heapUsed,
  workerExternalBytes: process.memoryUsage().external
})

export const writerLocation = {}

export const check = (value, code = 'unsupported-layout', omittableLink) => {
  if (!value)
    throw Object.assign(new Error('PDF generation rejected'), {
      failure: {
        code,
        ...(writerLocation.pageNumber ? { pageNumber: writerLocation.pageNumber } : {})
      },
      ...(omittableLink && { omittableLink })
    })
}

export const normalized = (text) => [...text.normalize('NFKC')].filter((char) => !/\s/u.test(char))

// Localized colons/parentheses do not require repainting an otherwise identical
// scientific label. Keep all other glyphs and internal word/number spacing exact:
// NFKC would also fold meaningful mathematical letters and superscripts.
export const presentationText = (text) =>
  text
    .replace(/[：（）]/gu, (char) => ({ '：': ':', '（': '(', '）': ')' })[char])
    .replace(/[ \t]*([:()])[ \t]*/gu, '$1')

// A signed numeric value may use ASCII or mathematical minus. Keep the
// original character for the separate, engine-proven line-end hyphen rule.
const sameSourceCharacter = (expected, actual, next) =>
  expected === actual ||
  (/^[−-]$/u.test(expected ?? '') && /^[−-]$/u.test(actual) && /^\d$/u.test(next ?? ''))

export const sourceMatches = (expected, actual, verifiedHyphens = false) => {
  const left = normalized(expected),
    right = normalized(actual)
  let index = 0
  for (const char of right) {
    if (sameSourceCharacter(left[index], char, left[index + 1])) index++
    else if (verifiedHyphens && char === '\u0002') {
      // PDFium's hyphen marker may correspond to a retained or joined line break.
      // It must never stand in for an arbitrary letter, number or scientific symbol.
      if (left[index] === '-' || left[index] === '\u00ad') index++
    } else return false
  }
  return index === left.length
}

// Repainting an unanchored approximation needs the complete, unchanged operand.
export const approximationOperands = (text) =>
  [...text.matchAll(/∼\s*(?:(?:[−-]|[A-Za-z]+)\s*)?\(/gu)].flatMap(({ index, 0: lead }) => {
    let depth = 1
    for (let end = index + lead.length; end < text.length; end++) {
      const char = text[end]
      if (char === '(') depth++
      else if (char === ')') depth--
      else if (!/[A-Za-z\p{Script=Greek}\d\s.,+−*/^−⁰¹²³⁴⁵⁶⁷⁸⁹⁻-]/u.test(char)) break
      if (!depth) {
        const exponent = /^(?:[−-]\d+|[⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+)/u.exec(text.slice(end + 1))?.[0] ?? ''
        return [{ index, expression: text.slice(index, end + 1).replace(/\s/gu, '') + exponent }]
      }
    }
    return []
  })

// Resolve repeated numeric references/subscripts by the complete token (1–4,
// 5,6, A0), then its occurrence. A bare digit search can select an unrelated
// measurement or the same reference in an earlier sentence.
export const inlineTargetOffset = (source, translation, label, offset, identifier = false) => {
  if (label === '∼ −') {
    const approximations = (text) => [
      ...text.matchAll(/∼ −\d+(?:\.\d+)?(?!\d|\.\d|[Ee][+−-]?\d)/gu)
    ]
    const amount = approximations(source).find(({ index }) => index === offset)?.[0]
    if (!amount) return -1
    const from = approximations(source).filter((match) => match[0] === amount)
    const to = approximations(translation).filter((match) => match[0] === amount)
    return from.length === 1 && to.length === 1 ? to[0].index : -1
  }
  // An approximation may become prose ("about") while a numeric range keeps
  // the same tilde. Match its complete, unique range before counting bare signs.
  if (label === '∼') {
    const ranges = (text) => [
      ...text.matchAll(/(?<![\d.])\d+(?:\.\d+)?%?\s*∼\s*\d+(?:\.\d+)?%?(?!\d|\.\d)/gu)
    ]
    const range = ranges(source).find((match) => match.index + match[0].indexOf(label) === offset)
    if (range) {
      const same = (match) => match[0].replace(/\s/gu, '') === range[0].replace(/\s/gu, '')
      const from = ranges(source).filter(same),
        to = ranges(translation).filter(same)
      if (from.length === 1 && to.length === 1) return to[0].index + to[0][0].indexOf(label)
    }
  }
  // A separately painted sign/digit belongs to the complete signed unit power.
  // Publisher thin spaces may disappear in translation. Match that unit and its
  // power together, so kg−1, min −1 and h−1 never borrow each other's marker.
  if (/^(?:[−+-]|\d{1,3})$/u.test(label)) {
    const powers = (text) => [
      ...text.matchAll(
        /(?<![A-Za-z\p{Script=Greek}])([A-Za-z\p{Script=Greek}]{1,4})\s*([−+-]\s*\d+)(?!\d)/gu
      )
    ]
    const power = powers(source).find((match) => {
      const start = match.index + match[0].length - match[2].length
      return offset >= start && offset + label.length <= match.index + match[0].length
    })
    if (power) {
      const key = (match) => match[0].replace(/\s/gu, ''),
        from = powers(source).filter((match) => key(match) === key(power)),
        to = powers(translation).filter((match) => key(match) === key(power)),
        index = from.findIndex((match) => match.index === power.index)
      if (from.length === to.length) {
        const target = to[index],
          prefix = source.slice(power.index, offset).replace(/\s/gu, '')
        let cursor = target.index,
          length = 0
        while (cursor < target.index + target[0].length && length < prefix.length) {
          if (!/\s/u.test(translation[cursor])) length++
          cursor++
        }
        while (/\s/u.test(translation[cursor] ?? '')) cursor++
        if (translation.slice(cursor, cursor + label.length) === label) return cursor
      }
      return -1
    }
  }
  // Repeated years belong to complete, closed author citations.
  if (/^(?:19|20)\d{2}[a-z]$/u.test(label))
    return translatedPdfLinkFragment(source, translation, label, offset)?.start ?? -1
  const tokens = (text) => [
    ...text.matchAll(
      /^[*∗†‡#]+$/u.test(label)
        ? /[*∗†‡#]+/gu
        : identifier
          ? /[A-Za-z\p{Script=Greek}]*\d+(?:[,.–−-]\d+)*/gu
          : /\d+(?:[,.–−-]\d+)*/gu
    )
  ]
  // A citation object can include a trailing comma or full stop. Match its
  // complete numeric token, not an unrelated year containing the same digits.
  const numericLength = /^\d/u.test(label) ? label.replace(/[.,;:]+$/u, '').length : label.length
  const token = tokens(source).find(
    (match) => match.index <= offset && match.index + match[0].length >= offset + numericLength
  )
  if (token) {
    const from = tokens(source).filter((match) => match[0] === token[0]),
      to = tokens(translation).filter((match) => match[0] === token[0]),
      occurrence = from.findIndex((match) => match.index === token.index)
    if (from.length === to.length && occurrence >= 0)
      return to[occurrence].index + offset - token.index
  }
  const bracketed = /^\[\d+(?:[,–-]\d+)*\]$/u.test(label)
  if (bracketed || /^[A-Za-z][A-Za-z .&-]*$/u.test(label)) {
    const occurrences = (text) => {
      const result = []
      for (
        let index = text.indexOf(label);
        index >= 0;
        index = text.indexOf(label, index + label.length)
      ) {
        if (
          bracketed ||
          (!/[A-Za-z]/u.test(text[index - 1] ?? '') &&
            !/[A-Za-z]/u.test(text[index + label.length] ?? ''))
        )
          result.push(index)
      }
      return result
    }
    const from = occurrences(source),
      to = occurrences(translation),
      occurrence = from.indexOf(offset)
    if (occurrence >= 0 && from.length === to.length) return to[occurrence]
  }
  const target = translation.indexOf(label)
  return source.indexOf(label) === offset &&
    source.lastIndexOf(label) === offset &&
    target >= 0 &&
    translation.lastIndexOf(label) === target
    ? target
    : -1
}

export const sourceGraphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const objectSourceOffsets = (
  source,
  objects,
  verifiedHyphens,
  partial = false,
  allowStandaloneMath = false,
  allowRegionEndHyphen = false
) => {
  const expected = []
  for (const { segment, index } of sourceGraphemes.segment(source)) {
    // A combining slash may share a grapheme with a preceding PDF.js space.
    // Its source offset starts at the retained sign, not the discarded space.
    const start = index + (segment.match(/^\s*/u)?.[0].length ?? 0)
    for (const value of normalized(segment)) expected.push({ value, index: start })
  }
  const offsets = new Map(),
    extraOffsets = new Map(),
    typographicHyphens = new Set()
  let cursor = 0,
    trimmedEndHyphen = false
  for (const object of objects) {
    const characters = normalized(object.text)
    for (const [characterIndex, char] of characters.entries()) {
      if (sameSourceCharacter(expected[cursor]?.value, char, expected[cursor + 1]?.value)) {
        if (!offsets.has(object.i)) offsets.set(object.i, expected[cursor].index)
        cursor++
      } else if (
        expected[cursor]?.value === '-' &&
        char === '‐' &&
        object.asciiHyphenProven &&
        characters.length === 1
      ) {
        offsets.set(object.i, expected[cursor].index)
        typographicHyphens.add(object.i)
        cursor++
      } else if (
        allowStandaloneMath &&
        /^[√∛∜∫∑∏]$/u.test(char) &&
        expected[cursor]?.value !== char
      ) {
        // PDF.js can extract an inline radical or summation as a separate
        // source-only unit. Keep the native glyph in place while matching the
        // surrounding prose against its saved source.
        extraOffsets.set(object.i, expected[cursor]?.index ?? source.length)
      } else if (verifiedHyphens && char === '\u0002') {
        if (['-', '\u00ad'].includes(expected[cursor]?.value)) cursor++
      } else if (
        allowRegionEndHyphen &&
        char === '-' &&
        object === objects.at(-1) &&
        characterIndex === characters.length - 1 &&
        /^[a-z]$/u.test(expected[cursor]?.value ?? '') &&
        /^[a-z]{3}$/iu.test(
          expected
            .slice(Math.max(0, cursor - 3), cursor)
            .map((part) => part.value)
            .join('')
        )
      ) {
        // A word split across columns/pages may keep a literal final hyphen:
        // PDFium only marks within-column line breaks. All preceding characters
        // already matched; the following region must prove the remaining suffix.
        trimmedEndHyphen = true
      } else return { offsets: new Map(), extraOffsets: new Map(), endOffset: 0 }
    }
  }
  return partial || cursor === expected.length
    ? {
        offsets,
        extraOffsets,
        typographicHyphens,
        endOffset: expected[cursor]?.index ?? source.length,
        trimmedEndHyphen
      }
    : { offsets: new Map(), extraOffsets: new Map(), endOffset: 0 }
}

// PDF.js rectangles use text advances; PDFium bounds include glyph outlines.
// Keep this small, fixed tolerance in both ownership passes so final glyphs do not
// fall outside the extraction box while normalized source equality still rejects
// unrelated objects that happen to enter the boundary.
export const objectTolerance = 2

// Opposite corners suffice for axis-aligned rectangles under quarter turns.
export const boundsBetween = ([x1, y1], [x2, y2]) => ({
  x: Math.min(x1, x2),
  bottom: Math.min(y1, y2),
  top: Math.max(y1, y2),
  width: Math.abs(x2 - x1),
  height: Math.abs(y2 - y1)
})

export const regionsOverlap = (
  first,
  second,
  sameUnit = first.unit !== undefined && first.unit === second.unit
) => {
  const overlaps = (a, b) =>
    a.x < b.x + b.width && a.x + a.width > b.x && a.bottom < b.top && a.top > b.bottom
  // Ink proof may remove an empty-margin collision, never enlarge an existing
  // region. Source object overhangs keep their independent native preflight.
  return (
    first.fragment.pageNumber === second.fragment.pageNumber &&
    overlaps(first.rect, second.rect) &&
    overlaps(first.collisionRect ?? first.rect, second.collisionRect ?? second.rect) &&
    (!sameUnit ||
      (first.collisionBoxes ?? [first.collisionRect ?? first.rect]).some((a) =>
        (second.collisionBoxes ?? [second.collisionRect ?? second.rect]).some((b) => overlaps(a, b))
      ))
  )
}
