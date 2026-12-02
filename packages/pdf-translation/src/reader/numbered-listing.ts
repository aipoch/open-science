import type { PDFPageProxy } from 'pdfjs-dist'
import type { PdfTranslationFragment, PdfTranslationSource } from './extraction/source.js'
import { nativeLabelRegion } from './native/source-geometry.js'
type Rect = PdfTranslationFragment['rect']
type Content = Awaited<ReturnType<PDFPageProxy['getTextContent']>>
type Entry = {
  index: number
  r: Rect
  text: string
  font: string
  x: number
  y: number
  width: number
  size: number
  horizontal: boolean
  mono: boolean
}

// Punctuation alone is weak evidence (equations, tables and citations). Match
// complete statements; comments and closing delimiters can extend a run only.
function statement(text: string): boolean {
  return (
    /^(?:[\w$.:<>*-]+\s+){0,3}[\w$.:>-]+\s*\(.*\)\s*[:;{]$/u.test(text) ||
    /^(?:if|while|for|def|class)\s+.+[:{]$/u.test(text) ||
    /^return\s+\S.{0,150};$/u.test(text) ||
    /^(?:SELECT\s+(?:\*|[\w.,]+(?:\s*,\s*[\w.]+)*)|FROM\s+[\w.]+|WHERE\s+[\w.]+\s*[=<>].+);?$/u.test(
      text
    ) ||
    /^(?:\$\s+|\.\/|[\w./-]+\s+--?[\w-]+\b).+/u.test(text) ||
    /^(?:(?:const|let|var|int|long|auto)\s+)?[\w$.]+\s*(?:=(?!=)|\+=|-=|:=)\s*\S.*$/u.test(text)
  )
}
function unnumberedRuns(entries: Entry[], occupied: Set<number>): Entry[][] {
  // Type 3/subset fonts sometimes report a generic family. Require independent
  // multi-character witnesses on several baselines before trusting advances.
  const samples = new Map<
    string,
    { min: number; max: number; words: Set<string>; baselines: Set<number> }
  >()
  for (const e of entries) {
    if (
      e.mono ||
      e.text.length < 3 ||
      !/[A-Za-z]/u.test(e.text) ||
      !e.size ||
      !Number.isFinite(e.size)
    )
      continue
    const a = e.width / (e.size * [...e.text].length),
      v = samples.get(e.font) ?? {
        min: Infinity,
        max: -Infinity,
        words: new Set<string>(),
        baselines: new Set<number>()
      }
    v.min = Math.min(v.min, a)
    v.max = Math.max(v.max, a)
    if (v.words.size < 8) v.words.add(e.text)
    if (v.baselines.size < 3) v.baselines.add(e.y)
    samples.set(e.font, v)
  }
  const measured = new Set(
    [...samples]
      .filter(
        ([, v]) =>
          v.words.size >= 8 &&
          v.baselines.size >= 3 &&
          v.min > 0.3 &&
          v.max < 1.1 &&
          v.max - v.min < v.min * 0.025
      )
      .map(([font]) => font)
  )
  const runs: Entry[][] = [],
    lines: Entry[][] = []
  let row: Entry[] = []
  const flushRow = (): void => {
    if (row.length) lines.push(row)
    row = []
  }
  for (const e of entries) {
    const prior = row.at(-1)
    if (!e.horizontal || !(e.mono || measured.has(e.font)) || occupied.has(e.index)) {
      flushRow()
      if (lines.at(-1)?.length) lines.push([])
      continue
    }
    if (
      prior &&
      (Math.abs(e.y - prior.y) > 0.4 ||
        Math.abs(e.size - prior.size) > 0.4 ||
        e.x < prior.x - 0.5 ||
        e.x - prior.x - prior.width > e.size * 3)
    )
      flushRow()
    row.push(e)
  }
  flushRow()
  let block: Entry[][] = [],
    anchors = 0,
    step = 0
  const finish = (): void => {
    if (block.length >= 2 && block.length <= 150 && anchors >= 2) {
      const seq = block.flat(),
        spelling = seq.map((e) => e.text).join(' ')
      if (
        /[();{}]|:=|\+=|-=|\$\s|--[a-z]|\b(?:SELECT|FROM|WHERE|def|class|import|export|let|const|return|if|while|for)\b/u.test(
          spelling
        )
      )
        runs.push(seq)
    }
    block = []
    anchors = 0
    step = 0
  }
  for (const line of lines) {
    if (!line.length) {
      finish()
      continue
    }
    const e = line[0],
      s = line.map((i) => i.text).join(' '),
      anchor = statement(s),
      support = /^(?:\/\/|#\s|\/\*|\*\s|--\s|[{}()[\];]+$)/u.test(s)
    if (!anchor && !support) {
      finish()
      continue
    }
    if (block.length) {
      const first = block[0][0],
        prev = block.at(-1)![0],
        dy = prev.y - e.y
      if (
        Math.abs(e.size - first.size) > 0.4 ||
        Math.abs(e.x - first.x) > first.size * 10 ||
        dy < e.size * 0.75 ||
        dy > e.size * 2.2 ||
        (step && Math.abs(dy - step) > Math.max(1, step * 0.22))
      )
        finish()
      else step = dy
    }
    block.push(line)
    if (anchor) anchors++
  }
  finish()
  return runs
}
const union = (a: Rect, b: Rect): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
  height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y)
})
export function numberedListings(
  content: Content,
  viewport: ReturnType<PDFPageProxy['getViewport']>,
  units: PdfTranslationSource['units'],
  number: number,
  fixedPitch?: (font: string) => boolean
): {
  rect: Rect
  ids: string[]
  corrections: Map<PdfTranslationFragment, Rect>
  echoes: Map<string, string>
}[] {
  if (content.items.length > 30000) return []
  const entries = content.items.flatMap((t, index) => {
    if (!('str' in t) || !t.str.trim()) return []
    const r = nativeLabelRegion(t, content.styles[t.fontName], viewport, number)
    return r
      ? [
          {
            index,
            r,
            text: t.str.trim(),
            font: t.fontName,
            x: t.transform[4],
            y: t.transform[5],
            width: t.width,
            size: t.height,
            horizontal:
              t.transform[0] > 0 &&
              t.transform[3] > 0 &&
              t.transform[1] === 0 &&
              t.transform[2] === 0,
            mono:
              content.styles[t.fontName]?.fontFamily === 'monospace' ||
              fixedPitch?.(t.fontName) === true
          }
        ]
      : []
  })
  const out: ReturnType<typeof numberedListings> = []
  const candidates: Entry[][] = [],
    occupied = new Set<number>()
  for (let at = 0; at < entries.length; at++) {
    const first = entries[at]
    if (!/^[1-9]\d{0,3}$/u.test(first.text)) continue
    let row = Number(first.text),
      lastY = first.y,
      step = 0,
      limit = at + 1
    for (; limit < Math.min(entries.length, at + 3000); limit++) {
      const e = entries[limit]
      if (Math.abs(e.y - lastY) < 0.5) {
        if (e.x < first.x - 6) break
        continue
      }
      const dy = lastY - e.y
      if (
        e.font !== first.font ||
        e.text !== String(row + 1) ||
        Math.abs(e.r.x + e.r.width - (first.r.x + first.r.width)) * viewport.width > 2 ||
        dy <= 1 ||
        dy > 25 ||
        (step && Math.abs(dy - step) > 1)
      )
        break
      row++
      step = dy
      lastY = e.y
    }
    if (row - Number(first.text) + 1 < 4) continue
    const seq = entries.slice(at, limit),
      spelling = seq.map((e) => e.text).join(' ')
    if (
      !(
        (/[{}=;]/u.test(spelling) &&
          /\b(?:let|const|var|def|function|class|return|import|export)\b/u.test(spelling)) ||
        seq.filter((e) => statement(e.text)).length >= 2
      ) ||
      !seq.some((e) => e.font !== first.font)
    )
      continue
    candidates.push(seq)
    for (const e of seq) occupied.add(e.index)
    at = limit - 1
  }
  candidates.push(...unnumberedRuns(entries, occupied))
  if (candidates.length > 128) return []
  const all = new Map(entries.map((e) => [e.index, e]))
  for (const seq of candidates) {
    const rect = seq.map((e): Rect => e.r).reduce(union),
      selected = new Map(seq.map((e) => [e.index, e]))
    if (
      entries.some(
        (e) =>
          !selected.has(e.index) &&
          e.r.x < rect.x + rect.width &&
          rect.x < e.r.x + e.r.width &&
          e.r.y < rect.y + rect.height &&
          rect.y < e.r.y + e.r.height
      )
    )
      continue
    const ids: string[] = [],
      corrections = new Map<PdfTranslationFragment, Rect>(),
      echoes = new Map<string, string>()
    let valid = true
    for (const u of units) {
      const fi = u.fragments.filter((f) => f.pageNumber === number),
        items = fi.flatMap((f) => f.items),
        owned = items.filter((i) => selected.has(i.index))
      if (!owned.length) continue
      if (owned.some((i) => selected.get(i.index)?.text !== i.text.trim())) {
        valid = false
        break
      }
      if (fi.length === u.fragments.length && owned.length === items.length) {
        if (fi.some((f) => !f.items.length)) {
          valid = false
          break
        }
        ids.push(u.id)
        // Paint and locate each owned row using the same native font metrics.
        // Otherwise a saved navigation rectangle may overhang the crop and be painted twice.
        for (const f of fi)
          corrections.set(f, f.items.map((i): Rect => selected.get(i.index)!.r).reduce(union))
      } else {
        const mixed = fi.filter((f) => f.items.some((i) => selected.has(i.index)))
        if (mixed.length !== 1) {
          valid = false
          break
        }
        const f = mixed[0],
          rest = f.items.filter((i) => !selected.has(i.index))
        if (!rest.length || rest.some((i) => all.get(i.index)?.text !== i.text.trim())) {
          valid = false
          break
        }
        const prose = rest.map((i): Rect => all.get(i.index)!.r).reduce(union)
        if (prose.x < rect.x + rect.width && rect.x < prose.x + prose.width) {
          valid = false
          break
        }
        corrections.set(f, prose)
        echoes.set(u.id, owned.map((i) => i.text).join(' '))
      }
    }
    if (valid && ids.length) out.push({ rect, ids, corrections, echoes })
  }
  return out
}

/** Remove only a unique verbatim code echo from a historical mixed translation. */
export function withoutListingEcho(text: string, echo: string | undefined): string {
  if (!echo) return text
  const pattern = echo
      .trim()
      .split(/\s+/u)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s*'),
    matches = [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_])${pattern}(?![A-Za-z0-9_])`, 'gu'))]
  if (matches.length !== 1) return text
  const m = matches[0]
  return (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim() || text
}
