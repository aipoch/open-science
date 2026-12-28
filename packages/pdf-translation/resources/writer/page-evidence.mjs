// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { check, boundsBetween, objectTolerance } from './shared.mjs'

export function createPageEvidence(request, document, fragmentBounds) {
  const { pages } = request
  const { p, e, geometry, input } = document

  // PDFium's Form bounds include drawing outside the Form's mandatory BBox.
  // Inspect the actual clipped paint before rejecting neighboring prose. Keep
  // images/Forms untouched, and restore all object activity even on failure.
  let graphicMask
  const overlapsGraphic = (page, objects, fragment, rect, preserved = [], sourceInk) => {
    const maskKey = fragment.pageNumber + ':' + preserved.join(',')
    if (
      !objects.some(
        (o) =>
          !preserved.includes(o.i) &&
          (o.type === 3 || o.type === 5) &&
          o.bounds[0] < rect.x + rect.width &&
          o.bounds[2] > rect.x &&
          o.bounds[1] < rect.top &&
          o.bounds[3] > rect.bottom
      )
    )
      return false
    if (graphicMask?.key !== maskKey) {
      const size = pages[fragment.pageNumber - 1],
        width = Math.ceil(size.width * 2),
        height = Math.ceil(size.height * 2)
      check(width * height <= 16 * 1024 ** 2)
      const bitmap = p.FPDFBitmap_Create(width, height, 1),
        at = e.alloc(4),
        states = []
      check(bitmap)
      try {
        check(p.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0))
        for (const object of objects) {
          check(p.FPDFPageObj_GetIsActive(object.obj, at))
          const active = !!e.m.HEAP32[at / 4]
          states.push([object.obj, active])
          if (preserved.includes(object.i) || (object.type !== 3 && object.type !== 5))
            check(p.FPDFPageObj_SetIsActive(object.obj, false))
        }
        p.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, 0)
        const buffer = p.FPDFBitmap_GetBuffer(bitmap),
          stride = p.FPDFBitmap_GetStride(bitmap),
          alpha = new Uint8Array(width * height),
          colors = new Uint32Array(width * height)
        check(buffer && stride >= width * 4)
        const pixels = e.m.HEAPU8
        for (let y = 0; y < height; y++) {
          let src = buffer + y * stride + 3
          for (let x = 0; x < width; x++, src += 4) alpha[y * width + x] = pixels[src]
        }
        // Check the visible backdrop separately. A solid vector fill can
        // cover a raster drop shadow, without making unrelated paths into
        // new image obstacles elsewhere on the page.
        let backdropChanged = false
        for (const [index, [object, active]] of states.entries()) {
          const { type, i } = objects[index]
          if (active && type !== 1 && type !== 3 && type !== 5 && !preserved.includes(i)) {
            check(p.FPDFPageObj_SetIsActive(object, true))
            backdropChanged = true
          }
        }
        // If only images and Forms paint the backdrop, their first bitmap already has its colors.
        if (backdropChanged) {
          check(p.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0))
          p.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, 0)
        }
        const painted = e.m.HEAPU32
        for (let y = 0; y < height; y++) {
          const start = (buffer + y * stride) / 4
          colors.set(painted.subarray(start, start + width), y * width)
        }
        graphicMask = { key: maskKey, width, height, alpha, colors }
      } finally {
        for (const [object, active] of states) check(p.FPDFPageObj_SetIsActive(object, active))
        p.FPDFBitmap_Destroy(bitmap)
        e.free(at)
      }
    }
    const { width, height, alpha, colors } = graphicMask,
      size = pages[fragment.pageNumber - 1],
      origin = geometry[fragment.pageNumber - 1],
      zero = origin.toPdf(0, 0),
      horizontal = origin.toPdf(1, 0),
      vertical = origin.toPdf(0, 1),
      toView = (x, y) => [
        (x - zero[0]) * (horizontal[0] - zero[0]) + (y - zero[1]) * (horizontal[1] - zero[1]),
        (x - zero[0]) * (vertical[0] - zero[0]) + (y - zero[1]) * (vertical[1] - zero[1])
      ],
      box = boundsBetween(toView(rect.x, rect.bottom), toView(rect.x + rect.width, rect.top))
    // Round outwards to include boundary pixels, using the admitted (possibly
    // trimmed) region. An extra margin would claim paint in neighboring figures.
    const left = Math.max(0, Math.floor((box.x * width) / size.width)),
      right = Math.min(width, Math.ceil(((box.x + box.width) * width) / size.width)),
      top = Math.max(0, Math.floor((box.bottom * height) / size.height)),
      bottom = Math.min(height, Math.ceil((box.top * height) / size.height))
    let overlaps = false
    for (let y = top; y < bottom && !overlaps; y++)
      for (let x = left; x < right; x++) {
        if (alpha[y * width + x]) {
          overlaps = true
          break
        }
      }
    if (!overlaps) return false
    if (!sourceInk) return true
    // Inspect the backdrop beneath the owned glyphs and the replacement area.
    // A solid backdrop is safe, as is a white image margin extending into
    // unpainted page space. Colored edges and raster ink still block replacement.
    const sourceBox = boundsBetween(
        toView(sourceInk.x, sourceInk.bottom),
        toView(sourceInk.x + sourceInk.width, sourceInk.top)
      ),
      x0 = Math.floor((sourceBox.x * width) / size.width),
      x1 = Math.ceil(((sourceBox.x + sourceBox.width) * width) / size.width),
      y0 = Math.floor((sourceBox.bottom * height) / size.height),
      y1 = Math.ceil((sourceBox.top * height) / size.height)
    if (x0 < 0 || y0 < 0 || x1 > width || y1 > height || x0 >= x1 || y0 >= y1) return true
    const color = colors[y0 * width + x0]
    let solid = color >>> 24 === 255
    let blank = true
    for (const [a, b, c, d] of [
      [x0, x1, y0, y1],
      [left, right, top, bottom]
    ])
      for (let y = c; y < d; y++)
        for (let x = a; x < b; x++) {
          const pixel = colors[y * width + x]
          solid &&= pixel === color
          blank &&= pixel === 0xffffffff || pixel >>> 24 === 0
          if (!solid && !blank) return true
        }
    return false
  }
  const fontNames = new Map()
  const nativeFontName = (object) => {
    const font = p.FPDFTextObj_GetFont(object.obj)
    if (!fontNames.has(font)) {
      const length = p.FPDFFont_GetBaseFontName(font, 0, 0)
      check(length > 0 && length < 512)
      const at = e.alloc(length)
      try {
        check(p.FPDFFont_GetBaseFontName(font, at, length) === length)
        fontNames.set(font, Buffer.from(e.m.HEAPU8.slice(at, at + length - 1)).toString('utf8'))
      } finally {
        e.free(at)
      }
    }
    return fontNames.get(font)
  }
  // Two extraction engines can name the same publisher hyphen differently.
  // Prove that ASCII '-' uses exactly the same native font, ink and geometry;
  // never make typographic hyphens globally equivalent or change page objects.
  const proveAsciiHyphens = (page, objects) => {
    for (const object of objects) {
      if (object.type !== 1 || !/^[‐‑]$/u.test(object.text.trim())) continue
      const at = e.alloc(24),
        text = e.bytes(Buffer.from('-\0', 'utf16le'))
      let clone
      const bitmaps = []
      try {
        const clip = p.FPDFPageObj_GetClipPath(object.obj)
        if (
          !p.FPDFPageObj_GetIsActive(object.obj, at) ||
          !e.m.HEAP32[at / 4] ||
          p.FPDFTextObj_GetTextRenderMode(object.obj) !== 0 ||
          (clip && p.FPDFClipPath_CountPaths(clip) > 0) ||
          !p.FPDFTextObj_GetFontSize(object.obj, at)
        )
          continue
        const size = e.m.HEAPF32[at / 4],
          font = p.FPDFTextObj_GetFont(object.obj)
        if (!font || !Number.isFinite(size) || size <= 0) continue
        clone = p.FPDFPageObj_CreateTextObj(input.doc, font, size)
        if (
          !clone ||
          p.FPDFTextObj_GetFont(clone) !== font ||
          !p.FPDFText_SetText(clone, text) ||
          !p.FPDFPageObj_GetMatrix(object.obj, at) ||
          !p.FPDFPageObj_SetMatrix(clone, at) ||
          !p.FPDFPageObj_GetFillColor(object.obj, at, at + 4, at + 8, at + 12) ||
          !p.FPDFPageObj_SetFillColor(clone, ...e.m.HEAPU32.slice(at / 4, at / 4 + 4)) ||
          e.bounds(clone).some((value, index) => value !== object.bounds[index])
        )
          continue
        const snapshot = (obj) => {
          const bitmap = p.FPDFTextObj_GetRenderedBitmap(input.doc, page, obj, 4)
          if (!bitmap) return undefined
          bitmaps.push(bitmap)
          const width = p.FPDFBitmap_GetWidth(bitmap),
            height = p.FPDFBitmap_GetHeight(bitmap),
            stride = p.FPDFBitmap_GetStride(bitmap),
            buffer = p.FPDFBitmap_GetBuffer(bitmap)
          if (
            !buffer ||
            width <= 0 ||
            height <= 0 ||
            stride < width * 4 ||
            stride * height > 1048576
          )
            return undefined
          return {
            width,
            height,
            stride,
            bytes: e.m.HEAPU8.slice(buffer, buffer + stride * height)
          }
        }
        const original = snapshot(object.obj),
          ascii = snapshot(clone)
        if (
          original &&
          ascii &&
          original.width === ascii.width &&
          original.height === ascii.height &&
          original.stride === ascii.stride &&
          original.bytes.some((value, index) => index % 4 === 3 && value > 0) &&
          original.bytes.every((value, index) => value === ascii.bytes[index])
        )
          object.asciiHyphenProven = true
      } finally {
        for (const bitmap of bitmaps) p.FPDFBitmap_Destroy(bitmap)
        if (clone) p.FPDFPageObj_Destroy(clone)
        e.free(text)
        e.free(at)
      }
    }
  }
  const { nestedActualTextSources, applyActualTextSources, recoverActualTextSources } =
    createActualTextRecovery(document, request, fragmentBounds)
  return {
    overlapsGraphic,
    nativeFontName,
    proveAsciiHyphens,
    nestedActualTextSources,
    applyActualTextSources,
    recoverActualTextSources
  }
}

function createActualTextRecovery(document, request, fragmentBounds) {
  const { p, e, input } = document
  const { units } = request

  // ActualText can describe sentence case while the native glyphs paint capitals.
  // Read the painted spelling on an isolated copy; retain the original metadata.
  // Exact object-local marks, claimed source and unchanged native ink are required.
  const actualTextSources = new Map()
  const nestedActualTextSources = new Map()
  // Nested labels remain read-only. Limit this proof to unclipped identity Forms:
  // their object bounds are already in page coordinates, with no inferred transform.
  const actualTextObjects = (page, objects) => {
    if (!objects.some((object) => object.type === 5)) return objects
    const result = [...objects],
      text = p.FPDFText_LoadPage(page)
    check(text, 'source-mismatch')
    const at = e.alloc(24)
    const visit = (object, depth) => {
      if (
        object.type !== 5 ||
        depth >= 8 ||
        p.FPDFClipPath_CountPaths(p.FPDFPageObj_GetClipPath(object.obj)) !== -1 ||
        !p.FPDFPageObj_GetMatrix(object.obj, at) ||
        [1, 0, 0, 1, 0, 0].some((value, index) => e.m.HEAPF32[at / 4 + index] !== value)
      )
        return
      const count = p.FPDFFormObj_CountObjects(object.obj)
      if (count < 0 || result.length + count > 10000) return
      for (let index = 0; index < count; index++) {
        const obj = p.FPDFFormObj_GetObject(object.obj, index),
          child = { i: result.length, obj, type: p.FPDFPageObj_GetType(obj), bounds: e.bounds(obj) }
        result.push(child)
        if (child.type === 1) {
          const size = p.FPDFTextObj_GetText(obj, text, 0, 0)
          if (size <= 0 || size > 200000) continue
          const buffer = e.alloc(size)
          try {
            p.FPDFTextObj_GetText(obj, text, buffer, size)
            child.text = Buffer.from(e.m.HEAPU8.slice(buffer, buffer + size))
              .toString('utf16le')
              .replace(/\0$/u, '')
          } finally {
            e.free(buffer)
          }
        } else visit(child, depth + 1)
      }
    }
    try {
      for (const object of objects) visit(object, 0)
      return result
    } finally {
      e.free(at)
      p.FPDFText_ClosePage(text)
    }
  }
  const applyActualTextSources = (number, objects) => {
    for (const entry of actualTextSources.get(number) ?? []) {
      if (entry.nested) continue
      const object = objects[entry.index]
      check(
        object?.type === 1 &&
          object.text === entry.original &&
          object.bounds.every((value, axis) => value === entry.bounds[axis]),
        'source-mismatch'
      )
      object.text = entry.text
    }
  }
  const recoverActualTextSources = (number, objects, sourcePage) => {
    const caseKey = (text) =>
      text
        .replace(/^\u00ad/u, ' ')
        .trim()
        .toLowerCase()
    const expanded = actualTextObjects(sourcePage, objects)
    const claims = units
        .flatMap((unit) => unit.fragments)
        .filter((fragment) => fragment.pageNumber === number && fragment.items?.length),
      candidates = expanded.filter(
        (object) =>
          object.type === 1 &&
          typeof object.text === 'string' &&
          /^\u00ad?[A-Za-z ]{1,64}$/u.test(object.text) &&
          p.FPDFPageObj_CountMarks(object.obj) === 1 &&
          claims.some((fragment) => {
            const box = fragmentBounds(fragment)
            return (
              object.bounds[0] >= box.x - objectTolerance &&
              object.bounds[2] <= box.x + box.width + objectTolerance &&
              object.bounds[1] >= box.bottom - objectTolerance &&
              object.bounds[3] <= box.top + objectTolerance &&
              fragment.items.some(
                ({ text }) =>
                  text.trim() !== object.text.trim() &&
                  /^[A-Za-z ]{1,64}$/u.test(text) &&
                  text.trim().toLowerCase() === caseKey(object.text)
              )
            )
          })
      )
    if (!candidates.length) return
    const copy = e.open(e.save(input.doc)),
      page = p.FPDF_LoadPage(copy.doc, number - 1),
      at = e.alloc(1024),
      length = e.alloc(8),
      entries = []
    const snapshot = (object) => {
      const bitmap = p.FPDFTextObj_GetRenderedBitmap(copy.doc, page, object.obj, 4)
      if (!bitmap) return undefined
      try {
        const width = p.FPDFBitmap_GetWidth(bitmap),
          height = p.FPDFBitmap_GetHeight(bitmap),
          stride = p.FPDFBitmap_GetStride(bitmap),
          buffer = p.FPDFBitmap_GetBuffer(bitmap)
        if (!buffer || width <= 0 || height <= 0 || stride < width * 4 || stride * height > 1048576)
          return undefined
        return { width, height, stride, bytes: e.m.HEAPU8.slice(buffer, buffer + stride * height) }
      } finally {
        p.FPDFBitmap_Destroy(bitmap)
      }
    }
    try {
      check(page)
      const cloned = actualTextObjects(page, e.objects(page))
      for (const original of candidates) {
        const object = cloned[original.i]
        if (
          object?.type !== 1 ||
          object.text !== original.text ||
          object.bounds.some((value, axis) => value !== original.bounds[axis]) ||
          p.FPDFPageObj_CountMarks(object.obj) !== 1 ||
          p.FPDFTextObj_GetTextRenderMode(object.obj) !== 0 ||
          p.FPDFClipPath_CountPaths(p.FPDFPageObj_GetClipPath(object.obj)) !== -1
        )
          continue
        const mark = p.FPDFPageObj_GetMark(object.obj, 0)
        if (
          p.FPDFPageObjMark_CountParams(mark) !== 1 ||
          !p.FPDFPageObjMark_GetParamBlobValue(mark, 'ActualText', at, 1024, length)
        )
          continue
        const bytes = e.m.HEAPU32[length / 4]
        if (!bytes || bytes > 258) continue
        // Read raw bytes: the string API applies PDFDocEncoding to UTF-16 bytes
        // and loses U+00AD. Accept BOM-tagged UTF-16BE or the existing ASCII form.
        const marked = Buffer.from(e.m.HEAPU8.slice(at, at + bytes))
        const unicode = marked[0] === 0xfe && marked[1] === 0xff
        if (unicode && bytes % 2) continue
        const semantic = unicode
          ? marked.subarray(2).swap16().toString('utf16le')
          : marked.toString('latin1')
        if (!/^\u00ad?[A-Za-z ]{1,64}$/u.test(semantic)) continue
        if (semantic.trim() !== original.text.trim()) continue
        const before = snapshot(object)
        if (!before || !p.FPDFPageObj_RemoveMark(object.obj, mark)) continue
        const painted = actualTextObjects(page, e.objects(page))[original.i],
          after = snapshot(painted)
        if (
          !/^[A-Za-z ]{1,64}$/u.test(painted.text) ||
          painted.text.trim() === original.text.trim() ||
          painted.text.trim().toLowerCase() !== caseKey(original.text) ||
          (semantic.startsWith('\u00ad') && !painted.text.startsWith(' ')) ||
          painted.bounds.some((value, axis) => value !== original.bounds[axis]) ||
          !claims.some((fragment) => {
            const box = fragmentBounds(fragment)
            return (
              original.bounds[0] >= box.x - objectTolerance &&
              original.bounds[2] <= box.x + box.width + objectTolerance &&
              original.bounds[1] >= box.bottom - objectTolerance &&
              original.bounds[3] <= box.top + objectTolerance &&
              fragment.items.some(({ text }) => text.trim() === painted.text.trim())
            )
          }) ||
          !after ||
          before.width !== after.width ||
          before.height !== after.height ||
          before.stride !== after.stride ||
          !before.bytes.some((value, index) => index % 4 === 3 && value > 0) ||
          !before.bytes.every((value, index) => value === after.bytes[index])
        )
          continue
        entries.push({
          index: original.i,
          nested: original.i >= objects.length,
          original: original.text,
          text: painted.text,
          bounds: original.bounds
        })
      }
      actualTextSources.set(number, entries)
      applyActualTextSources(number, objects)
      if (entries.some((entry) => entry.nested)) {
        const corrected = new Map(
          entries.filter((entry) => entry.nested).map((entry) => [entry.index, entry.text])
        )
        nestedActualTextSources.set(
          number,
          expanded
            .slice(objects.length)
            .filter((object) => object.type === 1)
            .map((object) => ({
              ...object,
              original: object.text,
              text: corrected.get(object.i) ?? object.text
            }))
        )
      }
    } finally {
      e.free(at)
      e.free(length)
      if (page) p.FPDF_ClosePage(page)
      copy.close()
    }
  }
  return { nestedActualTextSources, applyActualTextSources, recoverActualTextSources }
}
