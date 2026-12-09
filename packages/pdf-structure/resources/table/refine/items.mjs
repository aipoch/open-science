// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { captionKind } from '../../shared/caption-kind.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { proveNativeCaptionRaisedGlyphOwnership } from '../../caption/native-caption-raised-glyphs.mjs'
import { inside } from '../geometry.mjs'
import { isSupportedRotatedStubLabel } from './operations/shared.mjs'

export function selectTableItems(ctx) {
  const { captions, rows, tableCrop, sourceRules, recordGrid, notes, repairs, issues, columns } =
    ctx

  // Captions must be beyond the predicted row bands; padded crops can contain them.
  // A cell that merely starts with "Table 1:" is not excluded.
  const externalCaptions = captions.filter(
    (c) =>
      captionKind(c.lines[0]) === 'table' &&
      rows.length &&
      (c.rect[1] >= rows.at(-1).rect[3] || c.rect[3] <= rows[0].rect[1])
  )
  ctx.externalCaptions = externalCaptions
  const excludedCaptionItems = ctx.pageItems.filter((item) =>
    externalCaptions.some((c) => intersect(item.rect, c.rect) / area(item.rect) > 0.8)
  )
  ctx.excludedCaptionItems = excludedCaptionItems
  const excluded = new Set(excludedCaptionItems)
  ctx.excluded = excluded
  const raisedCaptionGlyphs = proveNativeCaptionRaisedGlyphOwnership(
    tableCrop.table,
    ctx.pageItems,
    externalCaptions,
    sourceRules
  )
  if (raisedCaptionGlyphs) for (const item of raisedCaptionGlyphs.tokens) excluded.add(item)
  // A split continuation marker below the last source row is navigation text.
  // Allow a small model-boundary overlap, not a marker within the row body.
  // Keep parentheses elsewhere, including lone zeros and incomplete source values.
  for (const marker of ctx.pageItems.filter(
    (i) =>
      rows.length &&
      i.horizontal &&
      /^\(?continu(?:ed|es)(?: on (?:next|following) page)?\)?$/i.test(i.text.trim()) &&
      i.rect[1] >= (recordGrid?.rows.at(-1)?.[3] ?? rows.at(-1).rect[3]) - i.height * 0.1 &&
      i.rect[0] >= tableCrop.table.cropRect[0] &&
      i.rect[2] <= tableCrop.table.cropRect[2] &&
      intersect(tableCrop.table.cropRect, i.rect) > 0
  )) {
    excluded.add(marker)
    for (const part of ctx.pageItems) {
      if (
        /^[()]$/.test(part.text) &&
        Math.abs(part.baseline - marker.baseline) < marker.height * 0.2 &&
        Math.min(Math.abs(part.rect[2] - marker.rect[0]), Math.abs(part.rect[0] - marker.rect[2])) <
          marker.height
      )
        excluded.add(part)
    }
  }
  // The caller associates notes against recovered table extents before this second pass.
  // For a grid with proved token ownership, use actual glyph extents rather
  // than the bottom rule that a raised footnote font box may slightly overlap.
  const ownedBottom = recordGrid?.ownedTokens?.size
    ? Math.max(...[...recordGrid.ownedTokens].map((item) => item.rect[3]))
    : undefined
  // Only fully external notes may leave the cell source set; ambiguous in-table text stays.
  const externalNotes = notes.filter(
    (note) =>
      rows.length &&
      (note.rect[1] >= (ownedBottom ?? recordGrid?.rows.at(-1)?.[3] ?? rows.at(-1).rect[3]) ||
        note.rect[3] <= (recordGrid?.rows[0]?.[1] ?? rows[0].rect[1]))
  )
  // Long vertical publisher marks can sit across a padded crop edge without
  // belonging to any source row. Treat that shape as page furniture only
  // when the glyph run is clearly taller than it is wide and has no material
  // overlap with a recovered row; short vertical labels remain diagnostic.
  const isExternalVerticalFurniture = (item) =>
    !item.horizontal &&
    item.text.trim().length >= 18 &&
    item.rect[3] - item.rect[1] >= (item.rect[2] - item.rect[0]) * 4 &&
    !rows.some((row) => intersect(row.rect, item.rect) / area(item.rect) > 0.35)
  const isExternalDefinitionNote = (item) => {
    if (!item.horizontal) return false
    const text = item.text.trim()
    const explicitNote = /^(?:Derived from\b|Note:|Notes:|Abbreviations?:)/i.test(text)
    const acronymDefinition = /^(?:[A-Z]{2,}|[A-Z][A-Za-z0-9/-]{1,12})\s*=\s*\p{L}/u.test(text)
    if (!explicitNote && !acronymDefinition) return false
    if (rows.some((row) => inside(row.rect, item))) return false
    if (explicitNote) return true
    const lastRow = rows.at(-1)
    return Boolean(
      lastRow &&
      item.rect[1] >= lastRow.rect[3] - item.height * 0.25 &&
      !rows.some((row) => intersect(row.rect, item.rect) / area(item.rect) > 0.5)
    )
  }
  const sourceItems = ctx.pageItems.filter(
    (item) =>
      !excluded.has(item) &&
      !(ctx.letteredNoteBoundary !== undefined && item.rect[1] > ctx.letteredNoteBoundary) &&
      // Publication watermarks are not cell content, including when they only
      // intersect a padded crop edge. Keep ordinary upright occurrences.
      !(
        !item.horizontal &&
        /^(?:ACCEPTED (?:MANUSCRIPT|ARTICLE)|JOURNAL PRE[- ]PROOF|PROOF)$/i.test(item.text.trim())
      ) &&
      !isExternalVerticalFurniture(item) &&
      !isExternalDefinitionNote(item) &&
      // Some publishers draw dotted horizontal rules as a wide text run.
      // Literal ellipses and single dots used for missing values remain data.
      !(
        item.horizontal &&
        /^(?:[.·]\s*){20,}$/.test(item.text.trim()) &&
        item.rect[2] - item.rect[0] > item.height * 10
      ) &&
      !externalNotes.some((note) => intersect(item.rect, note.rect) / area(item.rect) > 0.8)
  )
  ctx.sourceItems = sourceItems
  const boundaryClipped = sourceItems.filter(
    (item) =>
      intersect(item.rect, tableCrop.table.cropRect) > 0 &&
      intersect(item.rect, tableCrop.table.cropRect) / area(item.rect) < 0.999
  )
  // A continuation-page crop can graze a two-part running header by less than
  // one glyph height. When the clipped line is a journal masthead paired with
  // an author `et al.` marker on one baseline, it is page furniture rather
  // than table text. Keep ordinary single clipped labels diagnostic.
  const topRunningHeaderItems = boundaryClipped.filter(
    (item) =>
      item.rect[1] < tableCrop.table.cropRect[1] &&
      tableCrop.table.cropRect[1] - item.rect[3] <= Math.max(1, item.height * 0.25) &&
      item.rect[0] >= tableCrop.table.cropRect[0] - 2 &&
      item.rect[2] <= tableCrop.table.cropRect[2] + 2
  )
  const topRunningHeader =
    topRunningHeaderItems.length >= 2 &&
    topRunningHeaderItems.every(
      (item) => Math.abs(item.baseline - topRunningHeaderItems[0].baseline) <= item.height * 0.25
    ) &&
    topRunningHeaderItems.some((item) => /\bet al\.?\b/i.test(item.text.trim())) &&
    topRunningHeaderItems.some((item) => /^[A-Z][A-Z .&'’-]{10,}$/u.test(item.text.trim()))
  const bottomFootnoteMarker =
    boundaryClipped.length === 1 &&
    /^[a-z]$/i.test(boundaryClipped[0].text.trim()) &&
    boundaryClipped[0].rect[3] > tableCrop.table.cropRect[3] &&
    boundaryClipped[0].rect[1] >= tableCrop.table.cropRect[3] - boundaryClipped[0].height * 0.25 &&
    !rows.some((row) => inside(row.rect, boundaryClipped[0])) &&
    rows.some((row) => boundaryClipped[0].height < (row.rect[3] - row.rect[1]) * 0.75)
  const clipped = bottomFootnoteMarker
    ? []
    : topRunningHeader
      ? boundaryClipped.filter((item) => !topRunningHeaderItems.includes(item))
      : boundaryClipped
  ctx.clipped = clipped
  if (topRunningHeader) repairs.push('top-running-header-excluded')
  if (bottomFootnoteMarker) repairs.push('bottom-footnote-marker-excluded')
  if (clipped.length) issues.add('text-crosses-crop-boundary')
  const items = sourceItems.filter(
    (i) =>
      inside(tableCrop.table.cropRect, i) &&
      !/^\(Table\s+\d+\s+continued on next column\)$/i.test(i.text.trim())
  )
  ctx.items = items
  if (!items.length) issues.add('no-source-text')
  if (!rows.length || !columns.length) issues.add('missing-row-or-column')
  if (items.some((i) => !i.horizontal && !isSupportedRotatedStubLabel(i)))
    issues.add('unsupported-text-orientation')
}
