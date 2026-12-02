// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { engine } from '../pdfium.mjs'
import { check, loadOptions, objectTolerance, writerLocation } from './shared.mjs'
import { PDFDocument, PDFName, PDFDict, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import { unwrapPageContainers } from '../page-containers.mjs'
import { workerData } from 'node:worker_threads'

export async function openSourceDocument(request) {
  const { data, pages, selectedPages } = request

  const e = await engine(),
    { p } = e
  let input = e.open(data)
  check(p.FPDF_GetPageCount(input.doc) === pages.length)
  check(p.FPDF_GetSignatureCount(input.doc) === 0)
  const metadata = await PDFDocument.load(data, loadOptions),
    nativePages = metadata.getPages(),
    sharedDictionaries = new Map(),
    resourceKeys = ['ExtGState', 'XObject'].map((name) => PDFName.of(name))
  for (const page of nativePages)
    for (const key of resourceKeys) {
      const dictionary = page.node.Resources()?.lookup(key)
      if (dictionary instanceof PDFDict)
        sharedDictionaries.set(dictionary, (sharedDictionaries.get(dictionary) ?? 0) + 1)
    }
  let detachedResources = false
  for (const [index, page] of nativePages.entries()) {
    if (selectedPages && !selectedPages.has(index + 1)) continue
    const resources = page.node.Resources()
    let local
    for (const key of resourceKeys) {
      const dictionary = resources?.lookup(key)
      if (!(dictionary instanceof PDFDict) || sharedDictionaries.get(dictionary) < 2) continue
      // Regeneration prunes old names and adds new ones in these dictionaries.
      // Other pages still need their original image and graphics-state names.
      local ??= resources.clone(metadata.context)
      local.set(key, metadata.context.register(dictionary.clone(metadata.context)))
    }
    if (!local) continue
    page.node.set(PDFName.of('Resources'), metadata.context.register(local))
    detachedResources = true
  }
  if (detachedResources) {
    const detached = await metadata.save({
      addDefaultPage: false,
      updateFieldAppearances: false,
      objectsPerTick: Infinity
    })
    input.close()
    input = e.open(detached)
  }
  unwrapPageContainers(e, input.doc, metadata, selectedPages)
  let { annotationsRemoved, geometry } = readPageGeometry({ metadata, p, e, input, request })
  return { e, p, input, metadata, nativePages, annotationsRemoved, geometry }
}

function readPageGeometry({ metadata, p, e, input, request }) {
  const { pages, preserveUnsupported, selectedPages, preserveUnmatched, data } = request

  // InDesign exports citation links with an empty appearance ("q Q"). It has
  // no paint to relocate; keep the stream and action intact when moving the rect.
  // Inspect every appearance mode, rejecting state dictionaries and unknown paint.
  const emptyLinkAppearances = metadata.getPages().map((page) => {
    const annotations = page.node.Annots()
    return (annotations?.asArray() ?? [])
      .map((ref) => metadata.context.lookup(ref))
      .filter(
        (annot) =>
          annot instanceof PDFDict && annot.get(PDFName.of('Subtype'))?.toString() === '/Link'
      )
      .map((annot) => {
        const appearance = annot.lookup(PDFName.of('AP'))
        if (!(appearance instanceof PDFDict) || !appearance.entries().length) return false
        return appearance.entries().every(([mode, ref]) => {
          const stream = metadata.context.lookup(ref)
          if (!['/N', '/R', '/D'].includes(mode.toString()) || !(stream instanceof PDFRawStream))
            return false
          try {
            return /^(?:[\t\n\f\r ]*|[\t\n\f\r ]*q[\t\n\f\r ]+Q[\t\n\f\r ]*)$/u.test(
              Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
            )
          } catch {
            return false
          }
        })
      })
  })
  let annotationsRemoved = false
  const links = (page, pageIndex) => {
    // PDFium/PDF.js annotation types 1–16 are notes and visual markup (except Link=2).
    // Remove them only from this generated copy: their coordinates refer to the original text.
    // Do this before recording link indices, since removing annotations shifts those indices.
    for (let i = p.FPDFPage_GetAnnotCount(page) - 1; i >= 0; i--) {
      const annot = p.FPDFPage_GetAnnot(page, i)
      check(annot, 'annotations')
      const type = p.FPDFAnnot_GetSubtype(annot)
      p.FPDFPage_CloseAnnot(annot)
      if (type === 2) continue
      check(type >= 1 && type <= 16, 'annotations')
      check(p.FPDFPage_RemoveAnnot(page, i), 'annotations')
      annotationsRemoved = true
    }
    const result = [],
      count = p.FPDFPage_GetAnnotCount(page)
    check(count >= 0, 'annotations')
    for (let i = 0; i < count; i++) {
      const annot = p.FPDFPage_GetAnnot(page, i),
        at = e.alloc(32)
      try {
        check(annot && p.FPDFAnnot_GetSubtype(annot) === 2, 'annotations')
        check(!p.FPDFAnnot_HasKey(annot, 'AA'), 'annotations')
        const link = p.FPDFAnnot_GetLink(annot),
          action = p.FPDFLink_GetAction(link)
        // Some publishers retain inert Link annotations with neither an action nor
        // a destination. They are safe to carry forward unchanged. A direct
        // destination, when present, is still checked against the page count.
        const kind = action ? p.FPDFAction_GetType(action) : 0
        check(kind === 0 || kind === 1 || kind === 3, 'annotations')
        let internalDestination = false
        if (kind === 0 || kind === 1) {
          const dest = p.FPDFLink_GetDest(input.doc, link),
            index = dest ? p.FPDFDest_GetDestPageIndex(input.doc, dest) : -1
          // A page extracted from a larger PDF may retain named destinations to
          // pages outside this generated subset. Keep those links unchanged when
          // preservation is enabled instead of rejecting the whole document.
          internalDestination = index >= 0 && index < pages.length
          check(!dest || internalDestination || preserveUnsupported, 'annotations')
        }
        check(p.FPDFAnnot_GetRect(annot, at), 'annotations')
        const coordinates = e.m.HEAPF32.slice(at / 4, at / 4 + 4)
        check(coordinates.every(Number.isFinite), 'annotations')
        // PDF rectangles specify opposite corners in either order. Match PDF.js normalization.
        const left = Math.min(coordinates[0], coordinates[2]),
          right = Math.max(coordinates[0], coordinates[2]),
          top = Math.max(coordinates[1], coordinates[3]),
          bottom = Math.min(coordinates[1], coordinates[3])
        const quads = p.FPDFAnnot_CountAttachmentPoints(annot)
        for (let q = 0; q < quads; q++) {
          check(p.FPDFAnnot_GetAttachmentPoints(annot, q, at), 'annotations')
          const points = e.m.HEAPF32.slice(at / 4, at / 4 + 8)
          check(
            points.every(
              (v, n) =>
                Number.isFinite(v) && (n % 2 ? v >= bottom && v <= top : v >= left && v <= right)
            ),
            'annotations'
          )
        }
        let uri
        if (kind === 3) {
          const length = p.FPDFAction_GetURIPath(input.doc, action, 0, 0)
          check(length > 0 && length <= 65536, 'annotations')
          const pointer = e.alloc(length)
          try {
            check(
              p.FPDFAction_GetURIPath(input.doc, action, pointer, length) === length,
              'annotations'
            )
            uri = Buffer.from(e.m.HEAPU8.slice(pointer, pointer + length - 1)).toString('utf8')
          } finally {
            e.free(pointer)
          }
        }
        const hasVisibleAppearance =
          p.FPDFAnnot_HasKey(annot, 'AP') && !emptyLinkAppearances[pageIndex][i]
        result.push({
          index: i,
          pageNumber: pageIndex + 1,
          uri,
          internalDestination,
          left,
          top,
          right,
          bottom,
          hasVisibleAppearance,
          wholeRegion: !quads && !hasVisibleAppearance
        })
      } finally {
        e.free(at)
        if (annot) p.FPDFPage_CloseAnnot(annot)
      }
    }
    return result
  }
  const verifiedHyphens = (page) => {
    const text = p.FPDFText_LoadPage(page)
    check(text, 'source-mismatch')
    const at = e.alloc(32),
      unknown = []
    try {
      const count = p.FPDFText_CountChars(text)
      check(count >= 0, 'source-mismatch')
      for (let i = 0; i < count; i++) {
        if (p.FPDFText_GetUnicode(text, i) !== 2 || p.FPDFText_IsHyphen(text, i) === 1) continue
        // An unlocatable marker keeps the conservative page-wide veto.
        if (!p.FPDFText_GetCharBox(text, i, at, at + 8, at + 16, at + 24)) return () => false
        const [left, right, bottom, top] = e.m.HEAPF64.slice(at / 8, at / 8 + 4)
        if (![left, right, bottom, top].every(Number.isFinite) || right < left || top < bottom)
          return () => false
        unknown.push({ left, right, bottom, top })
      }
      // The same tolerance covers glyphs admitted by object ownership. An unknown
      // glyph elsewhere on the page must not disable verified line-end hyphens.
      return (rect) =>
        unknown.every(
          (box) =>
            box.left > rect.x + rect.width + objectTolerance ||
            box.right < rect.x - objectTolerance ||
            box.bottom > rect.top + objectTolerance ||
            box.top < rect.bottom - objectTolerance
        )
    } finally {
      e.free(at)
      p.FPDFText_ClosePage(text)
    }
  }
  // PDF.js fragments are relative to the visible MediaBox/CropBox intersection.
  // Keep object matching and replacement in absolute PDF user coordinates.
  const geometry = pages.map((expected, index) => {
    if (selectedPages && !selectedPages.has(index + 1)) return undefined
    writerLocation.pageNumber = index + 1
    const box = e.alloc(16)
    let page
    try {
      page = p.FPDF_LoadPage(input.doc, index)
      check(page)
      const rotation = p.FPDFPage_GetRotation(page)
      check([0, 1, 2, 3].includes(rotation))
      const pageLinks = links(page, index)
      check(p.FPDF_GetPageBoundingBox(page, box))
      const [left, top, right, bottom] = e.m.HEAPF32.slice(box / 4, box / 4 + 4)
      check(
        [left, top, right, bottom].every(Number.isFinite) &&
          Math.abs((rotation % 2 ? top - bottom : right - left) - expected.width) < 0.001 &&
          Math.abs((rotation % 2 ? right - left : top - bottom) - expected.height) < 0.001 &&
          Math.abs(p.FPDF_GetPageWidthF(page) - expected.width) < 0.001 &&
          Math.abs(p.FPDF_GetPageHeightF(page) - expected.height) < 0.001
      )
      return {
        links: pageLinks,
        verifiedHyphens: verifiedHyphens(page),
        toPdf(x, y) {
          switch (rotation) {
            case 1:
              return [left + y, bottom + x]
            case 2:
              return [right - x, bottom + y]
            case 3:
              return [right - y, top - x]
            default:
              return [left + x, top - y]
          }
        }
      }
    } catch (error) {
      // Only this original-page preflight proves locality. Other checks may still
      // carry the last visited page, or refer to a temporary Form-label page.
      if (preserveUnmatched && data === workerData.data && error.failure)
        error.failure.pageLocal = true
      throw error
    } finally {
      e.free(box)
      if (page) p.FPDF_ClosePage(page)
    }
  })
  return { annotationsRemoved, geometry }
}
