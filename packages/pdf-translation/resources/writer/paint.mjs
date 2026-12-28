// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { createSourceFragmentRecovery } from '../source-fragments.mjs'
import {
  check,
  timings,
  writerLocation,
  regionsOverlap,
  objectTolerance,
  sourceMatches,
  diagnoseRetention,
  omittedLinks
} from './shared.mjs'
import { restoreIndexedImagePalettes } from './emit.mjs'
import { recoverOverprintedTextSources } from '../shared-text-runs.mjs'
import { preserveOpenRectanglePaths } from '../form-labels.mjs'

export async function paintDocument({ layout, request, document, fontSet }) {
  const { plans } = layout
  const { data, pages, selectedPages } = request
  const { p, input, e, annotationsRemoved, metadata } = document
  const { carrier } = fontSet

  const plansByPage = Map.groupBy(plans, (plan) => plan.fragment.pageNumber)
  const borrowedPages = new Map()
  const originalOrigins = new Map()
  const originRecovery = createSourceFragmentRecovery(data, pages)
  try {
    await verifyPageOwnership({
      request,
      plansByPage,
      borrowedPages,
      document,
      originalOrigins,
      originRecovery,
      layout
    })
    const replacements = plans.filter((plan) => !plan.unchanged)
    if (!replacements.length) {
      const output = annotationsRemoved ? e.save(input.doc) : data.slice()
      check(output.length <= 64 * 1024 ** 2)
      return output
    }
    const source = e.open(await carrier.save({ objectsPerTick: Infinity }))
    try {
      check(p.FPDF_ImportPages(input.doc, source.doc, '1', pages.length))
    } finally {
      source.close()
    }
    // Use the same PDFium construction and validation before and during insertion.
    // Preflight owns temporary objects; pages and original annotations remain untouched.
    const prepareLine = (plan, line, fontHandle, painted, anchors) => {
      const codes = Buffer.alloc(line.encoded.length * 2)
      for (let i = 0; i < line.encoded.length; i += 2)
        codes.writeUInt32LE(line.encoded[i] * 256 + line.encoded[i + 1], i * 2)
      const obj = p.FPDFPageObj_CreateTextObj(input.doc, fontHandle, line.point ?? plan.point),
        ptr = e.bytes(codes)
      check(obj)
      try {
        try {
          check(p.FPDFText_SetCharcodes(obj, ptr, line.encoded.length / 2))
        } finally {
          e.free(ptr)
        }
        check(p.FPDFPageObj_SetFillColor(obj, ...plan.color))
        p.FPDFPageObj_Transform(
          obj,
          plan.cos * (line.horizontalScale ?? 1),
          plan.sin * (line.horizontalScale ?? 1),
          -plan.sin,
          plan.cos,
          plan.cos * line.x - plan.sin * line.y,
          plan.sin * line.x + plan.cos * line.y
        )
        const limit = line.rect ?? plan.rect
        let [left, bottom, right, top] = e.bounds(obj)
        // Fit against actual native font metrics when they exceed fontkit's
        // outline estimate. Scale prose uniformly, never below the layout's
        // readable-size floor or independently from a preserved link anchor.
        if (right - left > limit.width + 0.001 || top - bottom > limit.height + 0.001) {
          const scale = Math.min(
            1,
            (limit.width - 0.001) / (right - left),
            (limit.height - 0.001) / (top - bottom)
          )
          check(!line.anchor && (line.point ?? plan.point) * scale >= plan.minimumPoint)
          const x = plan.cos * line.x - plan.sin * line.y,
            y = plan.sin * line.x + plan.cos * line.y
          p.FPDFPageObj_Transform(obj, scale, 0, 0, scale, x * (1 - scale), y * (1 - scale))
          ;[left, bottom, right, top] = e.bounds(obj)
        }
        // Keep the original baseline where possible, then move only enough to
        // stay inside the admitted box. Native ink and overlap checks remain exact.
        check(right - left <= limit.width + 0.001 && top - bottom <= limit.height + 0.001)
        const dx = Math.min(Math.max(0, limit.x - left), limit.x + limit.width - right)
        const dy = Math.min(Math.max(0, limit.bottom - bottom), limit.top - top)
        if (dx || dy) p.FPDFPageObj_Transform(obj, 1, 0, 0, 1, dx, dy)
        let final = e.bounds(obj)
        // PDFium and fontkit can disagree by a fraction of a point on CJK ink
        // height. Use spare space in this line's admitted box before rejecting
        // the paragraph; never loosen the final bounds or overlap checks.
        const preceding = painted.filter(
          (box) => box[3] > final[3] && box[0] < final[2] && box[2] > final[0] && box[1] < final[3]
        )
        if (preceding.length) {
          const shift = Math.min(...preceding.map((box) => box[1] - final[3] - 0.01))
          if (
            shift >= -Math.min(0.5, (line.point ?? plan.point) * 0.05) &&
            final[1] + shift >= limit.bottom &&
            final[3] + shift <= limit.top
          ) {
            p.FPDFPageObj_Transform(obj, 1, 0, 0, 1, 0, shift)
            final = e.bounds(obj)
          }
        }
        check(
          anchors.every(
            (anchor) =>
              final[0] >= anchor.link.right - 0.001 ||
              final[2] <= anchor.link.left + 0.001 ||
              final[1] >= anchor.link.top - 0.001 ||
              final[3] <= anchor.link.bottom + 0.001
          )
        )
        check(
          painted.every(
            (box) =>
              final[0] >= box[2] - 0.001 ||
              final[2] <= box[0] + 0.001 ||
              final[1] >= box[3] - 0.001 ||
              final[3] <= box[1] + 0.001
          )
        )
        if (plan.compactLeading) {
          const localInk = (box) => {
            const corners = [
              [box[0], box[1]],
              [box[0], box[3]],
              [box[2], box[1]],
              [box[2], box[3]]
            ].map(([x, y]) => -plan.sin * x + plan.cos * y)
            return { bottom: Math.min(...corners), top: Math.max(...corners) }
          }
          const ink = localInk(final),
            // Regenerated labels are centered in the publisher's click box.
            // Their glyph baseline can differ from the shared prose row;
            // horizontal ink/link collisions were checked independently above.
            rowBaseline =
              line.rowBaseline ??
              (line.anchor ? line.dy + line.anchor.baseline - line.anchor.rise : line.y)
          check(
            painted.every((box) => {
              if (Math.abs(box.rowBaseline - rowBaseline) < 0.001) return true
              const previous = localInk(box)
              return rowBaseline > box.rowBaseline
                ? ink.bottom - previous.top >= 0.01
                : previous.bottom - ink.top >= 0.01
            })
          )
          final.rowBaseline = rowBaseline
        }
        painted.push(final)
        return obj
      } catch (error) {
        p.FPDFPageObj_Destroy(obj)
        throw error
      }
    }
    const fontPage = p.FPDF_LoadPage(input.doc, pages.length),
      prepared = new Set()
    try {
      applyReplacements({
        document,
        fontPage,
        fontSet,
        replacements,
        layout,
        request,
        prepareLine,
        prepared,
        borrowedPages,
        originalOrigins
      })
    } finally {
      // Rejected units and failed insertions still own their uninserted objects.
      for (const object of prepared) p.FPDFPageObj_Destroy(object)
      p.FPDF_ClosePage(fontPage)
      p.FPDFPage_Delete(input.doc, pages.length)
    }
  } finally {
    await originRecovery.close()
    for (const page of borrowedPages.values()) p.FPDF_ClosePage(page)
  }
  const saveStarted = performance.now()
  const output = await restoreIndexedImagePalettes(metadata, e.save(input.doc), selectedPages)
  timings.pdfiumSaveMs += performance.now() - saveStarted
  check(output.length <= 64 * 1024 ** 2)
  return output
}

async function verifyPageOwnership({
  request,
  plansByPage,
  borrowedPages,
  document,
  originalOrigins,
  originRecovery,
  layout
}) {
  const { pages, selectedPages, preserveUnsupported, preserveUnmatched } = request
  const { p, input, e, nativePages } = document
  const { applyActualTextSources, overlapsGraphic, plans } = layout

  // Validate all ownership before removing any source object. In mixed output,
  // retain the complete failing unit, then recheck its neighbors against that
  // protected region. Every retry retires a replacement, so this loop is bounded.
  let retryOwnership
  do {
    retryOwnership = false
    let currentPlan
    try {
      const used = new Set()
      for (let i = 0; i < pages.length; i++) {
        if (selectedPages && !selectedPages.has(i + 1)) continue
        const pagePlans = plansByPage.get(i + 1)
        if (!pagePlans?.some((plan) => !plan.unchanged)) continue
        currentPlan = undefined
        writerLocation.pageNumber = i + 1
        let page = borrowedPages.get(i)
        if (!page) {
          page = p.FPDF_LoadPage(input.doc, i)
          check(page)
          borrowedPages.set(i, page)
        }
        const objects = e.objects(page)
        if (!originalOrigins.has(page))
          originalOrigins.set(
            page,
            await originRecovery.originalTextOrigins(
              e,
              page,
              objects,
              i + 1,
              nativePages[i].node.Resources()
            )
          )
        const { sources: overprintedSources } = recoverOverprintedTextSources(e, page, objects)
        for (const object of objects)
          object.text = overprintedSources.get(object.obj) ?? object.text
        applyActualTextSources(i + 1, objects)
        const occupied = []
        for (const plan of pagePlans) {
          currentPlan = plan
          const { rect } = plan
          check(
            occupied.every(
              (other) => (other.unchanged && plan.unchanged) || !regionsOverlap(other, plan)
            ),
            'multi-region'
          )
          occupied.push(plan)
          if (plan.unchanged) continue
          const touched = objects.filter(
            (o) =>
              o.type === 1 &&
              o.bounds[0] < rect.x + rect.width &&
              o.bounds[2] > rect.x &&
              o.bounds[1] < rect.top &&
              o.bounds[3] > rect.bottom
          )
          check(
            touched.length > 0 &&
              touched.every(
                (o) =>
                  o.bounds[0] >= rect.x - objectTolerance &&
                  o.bounds[2] <= rect.x + rect.width + objectTolerance &&
                  o.bounds[3] <= rect.top + objectTolerance &&
                  o.bounds[1] >= rect.bottom - objectTolerance
              )
          )
          check(
            sourceMatches(
              plan.sourceVerification ?? plan.source,
              touched
                .map((o, index) =>
                  plan.sourceVerificationPrefix && index === 0
                    ? o.text.slice(plan.sourceVerificationPrefix.length)
                    : o.text
                )
                .join('')
            ),
            'source-mismatch'
          )
          const ownedGraphics = objects.filter((object) =>
            plan.anchors.some((anchor) => anchor.graphicIndices?.includes(object.i))
          )
          check(
            !overlapsGraphic(
              page,
              objects,
              plan.fragment,
              rect,
              ownedGraphics.map((object) => object.i),
              plan.sourceInk
            )
          )
          // A small descender can reach the next row's font box. If
          // excluding it exposes that row's exact saved text, it belongs
          // to the current verified run and does not share ownership.
          const onlyOverhang = (object, other) => {
            const items = other.fragment.items
            if (
              plan.cos !== 1 ||
              plan.sin !== 0 ||
              other.verifiedObjects ||
              !items?.length ||
              !plan.fragment.items?.length ||
              object.bounds[1] < other.rect.top - 0.8 ||
              object.bounds[3] <= other.rect.top + 1 ||
              plan.fragment.items.at(-1).index >= items[0].index
            )
              return false
            const neighbor = objects.filter(
              (candidate) =>
                candidate !== object &&
                candidate.type === 1 &&
                !(
                  candidate.bounds[0] >= other.rect.x + other.rect.width ||
                  candidate.bounds[2] <= other.rect.x ||
                  candidate.bounds[1] >= other.rect.top ||
                  candidate.bounds[3] <= other.rect.bottom
                )
            )
            return (
              neighbor.length > 0 &&
              neighbor.every((candidate) => !touched.includes(candidate)) &&
              sourceMatches(
                items.map((item) => item.text).join(''),
                neighbor.map((candidate) => candidate.text).join('')
              )
            )
          }
          for (const o of touched) {
            // A wider text object must not delete an unchanged fragment, even if
            // the caller supplied disjoint rectangles for two parts of that object.
            check(
              !pagePlans.some(
                (other) =>
                  other.unchanged &&
                  (!other.verifiedObjects || other.objectIndices.includes(o.i)) &&
                  o.bounds[0] < other.rect.x + other.rect.width &&
                  o.bounds[2] > other.rect.x &&
                  o.bounds[1] < other.rect.top &&
                  o.bounds[3] > other.rect.bottom &&
                  !onlyOverhang(o, other)
              )
            )
            check(!used.has(o.obj))
            used.add(o.obj)
          }
          if (plan.anchors.length)
            check(
              plan.anchors.every((anchor) =>
                anchor.indices.every((index) =>
                  [...touched, ...ownedGraphics].some((o) => o.i === index)
                )
              ),
              'annotations'
            )
          for (const object of ownedGraphics) {
            check(!used.has(object.obj))
            used.add(object.obj)
          }
          plan.selected = [...touched, ...ownedGraphics].sort((a, b) => a.i - b.i)
          plan.page = page
        }
      }
    } catch (error) {
      if (
        !preserveUnsupported ||
        !preserveUnmatched ||
        !currentPlan?.unit ||
        currentPlan.unchanged ||
        !['source-mismatch', 'unsupported-layout', 'multi-region', 'annotations'].includes(
          error.failure?.code
        )
      )
        throw error
      const unit = currentPlan.unit
      for (const plan of plans) if (plan.unit === unit) plan.unchanged = true
      diagnoseRetention(unit, error.failure.code, 'ownership')
      retryOwnership = true
    }
  } while (retryOwnership)
}

function applyReplacements({
  document,
  fontPage,
  fontSet,
  replacements,
  layout,
  request,
  prepareLine,
  prepared,
  borrowedPages,
  originalOrigins
}) {
  const { e, p } = document
  const { fonts } = fontSet
  const { linkFits, omissionsByUnit, linkRect } = layout
  const { preserveUnsupported } = request

  const fontHandles = e
    .objects(fontPage)
    .filter((o) => o.type === 1)
    .map((o) => p.FPDFTextObj_GetFont(o.obj))
  check(fontHandles.length === fonts.length && fontHandles.every(Boolean))
  const rejected = new Set()
  for (const plan of replacements) {
    writerLocation.pageNumber = plan.fragment.pageNumber
    if (rejected.has(plan.unit)) continue
    // Validate annotation movement before creating replacement objects. If a
    // translated line would move a link outside its source region, keep the
    // whole unit in the original language instead of failing after page
    // objects have already been removed.
    try {
      for (const line of plan.lines.filter((line) => line.anchor)) {
        const { anchor } = line
        if (anchor.generated && !anchor.annotation) continue
        const dx = plan.cos * line.dx - plan.sin * line.dy,
          dy = plan.sin * line.dx + plan.cos * line.dy,
          link = {
            left: anchor.link.left + dx,
            right: anchor.link.right + dx,
            bottom: anchor.link.bottom + dy,
            top: anchor.link.top + dy
          }
        check(linkFits(plan.rect, anchor, link), 'annotations')
        verifyLinkAnnotations(anchor, p, plan)
      }
    } catch (error) {
      if (!preserveUnsupported || error.failure?.code !== 'annotations') throw error
      rejected.add(plan.unit)
      diagnoseRetention(plan.unit, error.failure.code, 'glyphs')
      continue
    }
    // Validate against the future positions of any retained/reflowed links.
    const positionedAnchors = plan.reflowed
      ? plan.lines.flatMap((line) => (line.anchor ? [line.anchor] : []))
      : plan.anchors
    const anchors = positionedAnchors.map((anchor) => {
      const line = plan.lines.find((line) => line.anchor === anchor)
      if (!line) return anchor
      const dx = plan.cos * line.dx - plan.sin * line.dy,
        dy = plan.sin * line.dx + plan.cos * line.dy
      return {
        link: {
          left: anchor.link.left + dx,
          right: anchor.link.right + dx,
          bottom: anchor.link.bottom + dy,
          top: anchor.link.top + dy
        }
      }
    })
    const painted = []
    try {
      for (const line of plan.lines) {
        if (line.indices) continue
        line.object = prepareLine(
          plan,
          line,
          fontHandles[line.fontIndex],
          painted,
          anchors.filter(
            (_, index) =>
              positionedAnchors[index] !== line.anchor &&
              !(positionedAnchors[index].generated && !positionedAnchors[index].annotation)
          )
        )
        prepared.add(line.object)
      }
    } catch (error) {
      if (
        !preserveUnsupported ||
        !['annotations', 'unsupported-layout'].includes(error.failure?.code)
      )
        throw error
      rejected.add(plan.unit)
      diagnoseRetention(plan.unit, error.failure.code, 'glyphs')
    }
  }
  // Retain every fragment of a unit if any replacement cannot fit. All original
  // regions were already independently verified before this glyph preflight.
  for (const plan of replacements) if (rejected.has(plan.unit)) plan.unchanged = true
  insertReplacementObjects({ document, replacements, layout, prepared })
  const applied = replacements.filter((plan) => !plan.unchanged)
  const retainedAnnotations = new Set(
    applied.flatMap((plan) =>
      plan.anchors.flatMap((anchor) =>
        anchor.annotation ? [anchor.annotation, ...(anchor.additionalAnnotations ?? [])] : []
      )
    )
  )
  const removed = new Set(
    applied.flatMap((plan) =>
      (omissionsByUnit.get(plan.unit) ?? []).filter(
        (link) => link.pageNumber === plan.fragment.pageNumber
      )
    )
  )
  for (const link of [...removed].sort((a, b) => b.index - a.index)) {
    if (retainedAnnotations.has(link)) continue
    writerLocation.pageNumber = link.pageNumber
    check(
      p.FPDFPage_RemoveAnnot(borrowedPages.get(writerLocation.pageNumber - 1), link.index),
      'annotations'
    )
    omittedLinks.push({
      pageNumber: link.pageNumber,
      index: link.index,
      rect: linkRect(link)
    })
  }
  for (const page of new Set(replacements.map((plan) => plan.page))) {
    const origins = originalOrigins.get(page)
    if (origins?.size) {
      const excluded = new Set(
        replacements
          .filter((plan) => plan.page === page)
          .flatMap((plan) => plan.selected.map((object) => object.obj))
      )
      const present = new Map(e.objects(page).map((object) => [object.obj, object])),
        matrixAt = e.alloc(24)
      try {
        for (const [object, origin] of origins) {
          if (
            excluded.has(object) ||
            present.get(object)?.type !== 1 ||
            present.get(object)?.text !== origin.text ||
            p.FPDFTextObj_GetFont(object) !== origin.font ||
            !p.FPDFPageObj_GetMatrix(object, matrixAt)
          )
            continue
          if (
            Array.from(e.m.HEAPF32.slice(matrixAt / 4, matrixAt / 4 + 6)).some(
              (value, index) => value !== origin.matrix[index]
            )
          )
            continue
          e.m.HEAPF32.set([...origin.matrix.slice(0, 4), ...origin.point], matrixAt / 4)
          check(p.FPDFPageObj_SetMatrix(object, matrixAt))
        }
      } finally {
        e.free(matrixAt)
      }
    }
    preserveOpenRectanglePaths(e, page)
    check(p.FPDFPage_GenerateContent(page))
  }
}

function verifyLinkAnnotations(anchor, p, plan) {
  for (const annotation of anchor.annotation
    ? [anchor.annotation, ...(anchor.additionalAnnotations ?? [])]
    : []) {
    const annot = p.FPDFPage_GetAnnot(plan.page, annotation.index)
    try {
      check(annot, 'annotations')
    } finally {
      if (annot) p.FPDFPage_CloseAnnot(annot)
    }
  }
}

function insertReplacementObjects({ document, replacements, layout, prepared }) {
  const { p, e } = document
  const { linkFits } = layout

  // Paint-order lookup needs only current object identity. Re-extracting
  // every glyph on each insertion repeatedly reparses the growing page.
  const objectIndex = (page, object) => {
    const count = p.FPDFPage_CountObjects(page)
    for (let index = 0; index < count; index++)
      if (p.FPDFPage_GetObject(page, index) === object) return index
    return -1
  }
  // Earlier insertion can hide new lines behind the source's interleaved row backgrounds.
  const backdropAnchor = (plan, first) => {
    if (
      plan.anchors.some((anchor) => !anchor.generated || anchor.annotation) ||
      plan.lines.length < 2 ||
      plan.selected.length < 2 ||
      plan.sin !== 0
    )
      return
    const selected = new Set(plan.selected.map(({ obj }) => obj))
    if (
      !selected.has(p.FPDFPage_GetObject(plan.page, first)) ||
      selected.size !== plan.selected.length ||
      plan.selected.some(({ obj }) => p.FPDFPageObj_GetType(obj) !== 1) ||
      plan.lines.some(({ object }) => !object)
    )
      return
    const ink = plan.lines.map(({ object }) => e.bounds(object))
    const at = e.alloc(24)
    try {
      const count = p.FPDFPage_CountObjects(plan.page)
      let last
      const pending = new Set(selected)
      pending.delete(p.FPDFPage_GetObject(plan.page, first))
      for (let i = first + 1; i < count && (pending.size || last); i++) {
        const obj = p.FPDFPage_GetObject(plan.page, i)
        if (pending.delete(obj)) continue
        if (!p.FPDFPageObj_GetBounds(obj, at, at + 4, at + 8, at + 12)) return
        const [l, b, r, t] = e.m.HEAPF32.slice(at / 4, at / 4 + 4)
        if (!ink.some(([x, y, right, top]) => x < r && right > l && y < t && top > b)) continue
        if (
          !pending.size ||
          p.FPDFPageObj_GetType(obj) !== 2 ||
          p.FPDFPath_CountSegments(obj) !== 5 ||
          p.FPDFPageObj_HasTransparency(obj) ||
          !p.FPDFPageObj_GetIsActive(obj, at) ||
          !e.m.HEAP32[at / 4]
        )
          return
        const clip = p.FPDFPageObj_GetClipPath(obj)
        if (!clip || p.FPDFClipPath_CountPaths(clip) !== -1) return
        if (
          !p.FPDFPageObj_GetMatrix(obj, at) ||
          ![1, 0, 0, 1, 0, 0].every((v, n) => e.m.HEAPF32[at / 4 + n] === v) ||
          !p.FPDFPath_GetDrawMode(obj, at, at + 4) ||
          e.m.HEAP32[at / 4] !== 1 ||
          e.m.HEAP32[at / 4 + 1] !== 0 ||
          !p.FPDFPageObj_GetFillColor(obj, at, at + 4, at + 8, at + 12) ||
          !e.m.HEAPU32.slice(at / 4, at / 4 + 4).every((v) => v === 255)
        )
          return
        const corners = [
          [l, b],
          [r, b],
          [r, t],
          [l, t],
          [l, b]
        ]
        if (
          !corners.every(([x, y], n) => {
            const segment = p.FPDFPath_GetPathSegment(obj, n)
            return (
              p.FPDFPathSegment_GetType(segment) === (n ? 0 : 2) &&
              p.FPDFPathSegment_GetClose(segment) === (n === 4) &&
              p.FPDFPathSegment_GetPoint(segment, at, at + 4) &&
              e.m.HEAPF32[at / 4] === x &&
              e.m.HEAPF32[at / 4 + 1] === y
            )
          })
        )
          return
        // Each rectangle is behind a selected source row and covers no earlier selected ink.
        let supportsLaterText = false
        for (const source of selected) {
          const [x, y, right, top] = e.bounds(source)
          if (pending.has(source)) {
            // PDFium outline bounds can extend a fraction beyond the native row fill.
            const tolerance = 0.02
            supportsLaterText ||=
              x >= l - tolerance &&
              y >= b - tolerance &&
              right <= r + tolerance &&
              top <= t + tolerance
          } else if (x < r && right > l && y < t && top > b) {
            return
          }
        }
        if (!supportsLaterText) return
        last = obj
      }
      return last
    } finally {
      e.free(at)
    }
  }
  for (const plan of replacements.filter((plan) => !plan.unchanged)) {
    writerLocation.pageNumber = plan.fragment.pageNumber
    const insertAt = objectIndex(plan.page, plan.selected[0].obj)
    check(insertAt >= 0)
    const background = backdropAnchor(plan, insertAt)
    const reordered =
      plan.reflowed &&
      (plan.anchors.some((anchor) => anchor.generated) ||
        plan.lines
          .filter((line) => line.anchor)
          .some((line, index) => line.anchor !== plan.anchors[index]))
    for (const o of plan.selected) {
      if (plan.zeroInkIndices?.includes(o.i)) continue
      // Keep the original anchor in the page, including its paint order
      // relative to non-text objects. Only the surrounding prose is replaced.
      const retained = plan.anchors.some(
        (anchor) => !anchor.generated && anchor.indices.includes(o.i)
      )
      if (retained && !reordered) continue
      check(p.FPDFPage_RemoveObject(plan.page, o.obj))
      if (!retained) p.FPDFPageObj_Destroy(o.obj)
    }
    if (plan.reflowed) {
      for (const line of plan.lines.filter((line) => line.anchor)) {
        const { anchor } = line
        if (anchor.generated && !anchor.annotation) continue
        const dx = plan.cos * line.dx - plan.sin * line.dy,
          dy = plan.sin * line.dx + plan.cos * line.dy
        for (const index of anchor.generated ? [] : anchor.indices) {
          const object = plan.selected.find((item) => item.i === index).obj
          p.FPDFPageObj_Transform(object, 1, 0, 0, 1, dx, dy)
        }
        anchor.link = {
          ...anchor.link,
          left: anchor.link.left + dx,
          right: anchor.link.right + dx,
          bottom: anchor.link.bottom + dy,
          top: anchor.link.top + dy
        }
        check(linkFits(plan.rect, anchor, anchor.link), 'annotations')
        moveLinkAnnotations(anchor, p, plan, e, dx, dy)
      }
    }
    const anchorPosition = (index) =>
      objectIndex(plan.page, plan.selected.find((selected) => selected.i === index)?.obj)
    const backdropIndex = background ? objectIndex(plan.page, background) : undefined
    check(backdropIndex === undefined || backdropIndex >= 0)
    let insertion = backdropIndex === undefined ? insertAt : backdropIndex + 1
    if (plan.anchors.length && !reordered) insertion = anchorPosition(plan.anchors[0].indices[0])
    check(insertion >= 0)
    for (const line of plan.lines) {
      if (line.indices) {
        if (reordered) {
          // PDF text extraction follows content order. Move retained glyphs
          // in that order too when a translated sentence moves A0/A1/etc.
          for (const index of line.indices)
            check(
              p.FPDFPage_InsertObjectAtIndex(
                plan.page,
                plan.selected.find((object) => object.i === index).obj,
                insertion++
              )
            )
          continue
        }
        const end = anchorPosition(line.indices.at(-1))
        check(end >= 0)
        insertion = end + 1
        continue
      }
      // Transfer the already-validated object to the page without rebuilding it.
      check(prepared.has(line.object))
      check(p.FPDFPage_InsertObjectAtIndex(plan.page, line.object, insertion++))
      prepared.delete(line.object)
    }
  }
}

function moveLinkAnnotations(anchor, p, plan, e, dx, dy) {
  for (const old of anchor.annotation
    ? [anchor.annotation, ...(anchor.additionalAnnotations ?? [])]
    : []) {
    const annot = p.FPDFPage_GetAnnot(plan.page, old.index),
      at = e.alloc(16)
    try {
      check(annot, 'annotations')
      e.m.HEAPF32.set([old.left + dx, old.top + dy, old.right + dx, old.bottom + dy], at / 4)
      check(p.FPDFAnnot_SetRect(annot, at), 'annotations')
    } finally {
      e.free(at)
      if (annot) p.FPDFPage_CloseAnnot(annot)
    }
  }
}
