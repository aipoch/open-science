// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { check, inlineTargetOffset, objectSourceOffsets, objectTolerance } from './shared.mjs'
import {
  translatedPdfLinkFragment,
  translatedFigurePanelPrefix,
  pdfLinkAddressMatches,
  translatedPdfBracketedReference,
  translatedPdfCommaDatedAuthorFragment,
  translatedPdfSpaceDatedYear,
  translatedPdfLinkLabel,
  translatedPdfDatedReportFootnote
} from '../link-labels.mjs'

export function attachRegionLinks({
  nativeFragment,
  suppressedLinks,
  document,
  selected,
  planner,
  offsets,
  unit,
  fragment,
  nativeAccents,
  sourceMetrics,
  bodySize,
  region
}) {
  const { origin, sourceRect, objects, snapshot } = nativeFragment
  const { e, p } = document
  const { planningLinkFor, fragmentBounds } = planner
  const { latinAccents, latinText } = nativeAccents

  // Keep unique inline labels at their original positions. Only complete
  // objects are retained even when a link covers only part of their glyphs.
  // Their entire label must survive verbatim; no text object is split.
  for (const link of origin.links) {
    if (
      suppressedLinks?.has(link) ||
      link.right === link.left ||
      link.top === link.bottom ||
      link.right <= sourceRect.x ||
      link.left >= sourceRect.x + sourceRect.width ||
      link.top <= sourceRect.bottom ||
      link.bottom >= sourceRect.top
    )
      continue
    if (
      link.wholeRegion &&
      link.left <= sourceRect.x &&
      link.right >= sourceRect.x + sourceRect.width &&
      link.bottom <= sourceRect.bottom &&
      link.top >= sourceRect.top
    )
      continue
    const intersectsLinkLine = (o) => {
      if (
        o.bounds[0] >= link.right ||
        o.bounds[2] <= link.left ||
        o.bounds[1] >= link.top ||
        o.bounds[3] <= link.bottom
      )
        return false
      // Publisher hit areas may touch the ink edge of a neighboring line.
      // Select the ink center perpendicular to the object's writing axis;
      // a link may still cover only part of the label along that axis.
      const at = e.alloc(24)
      try {
        check(p.FPDFPageObj_GetMatrix(o.obj, at))
        const [a, b] = e.m.HEAPF32.slice(at / 4, at / 4 + 2)
        return Math.abs(a) >= Math.abs(b)
          ? (o.bounds[1] + o.bounds[3]) / 2 > link.bottom &&
              (o.bounds[1] + o.bounds[3]) / 2 < link.top
          : (o.bounds[0] + o.bounds[2]) / 2 > link.left &&
              (o.bounds[0] + o.bounds[2]) / 2 < link.right
      } finally {
        e.free(at)
      }
    }
    const intersecting = selected.filter(intersectsLinkLine)
    const omittableLink = intersecting.length ? planningLinkFor(link, sourceRect) : undefined
    check(link.wholeRegion, 'annotations', omittableLink)
    const centered = intersecting.filter(
      (o) =>
        (o.bounds[0] + o.bounds[2]) / 2 > link.left &&
        (o.bounds[0] + o.bounds[2]) / 2 < link.right &&
        (o.bounds[1] + o.bounds[3]) / 2 > link.bottom &&
        (o.bounds[1] + o.bounds[3]) / 2 < link.top
    )
    // An author citation may paint its final period separately. Its centered
    // ink can sit inside a hit box that also intersects the author glyphs.
    const [authorRun, authorStop] = intersecting
    const splitAuthorLink =
      link.internalDestination &&
      centered.length === 1 &&
      intersecting.length === 2 &&
      authorStop === centered[0] &&
      authorStop.text.trim() === '.' &&
      /\[\p{Lu}[\p{L}\p{M}'’-]+ et al$/u.test(authorRun.text) &&
      offsets.has(authorRun.i) &&
      offsets.get(authorRun.i) + authorRun.text.length === offsets.get(authorStop.i)
    const anchor = centered.length && !splitAuthorLink ? centered : intersecting
    if (
      !anchor.length &&
      unit.fragments.some((other) => {
        if (other === fragment || other.pageNumber !== fragment.pageNumber) return false
        const box = fragmentBounds(other),
          x = (link.left + link.right) / 2,
          y = (link.bottom + link.top) / 2
        return x >= box.x && x <= box.x + box.width && y >= box.bottom && y <= box.top
      })
    )
      continue
    if (!anchor.length) {
      const neighboring = objects.filter(
        (object) => object.type === 1 && intersectsLinkLine(object)
      )
      if (
        neighboring.length &&
        neighboring.every(
          (object) =>
            object.bounds[0] >= sourceRect.x + sourceRect.width ||
            object.bounds[2] <= sourceRect.x ||
            object.bounds[1] >= sourceRect.top ||
            object.bounds[3] <= sourceRect.bottom
        )
      )
        continue
    }
    check(anchor.length, 'annotations', omittableLink)
    const rawLabel = anchor
      .map((o) =>
        latinAccents.some(
          (accent) =>
            accent.indices.includes(o.i) &&
            accent.indices.every((i) => anchor.some((part) => part.i === i))
        )
          ? latinText.get(o.i)
          : o.text
      )
      .join('')
    let { sourceLabel, sourceOffset, partial } = readPartialLink({
      rawLabel,
      unit,
      anchor,
      offsets,
      link,
      snapshot,
      document,
      omittableLink
    })
    let localized, nativeUriTail, label, generated, targetOffset
    ;({ localized, nativeUriTail, label, generated, targetOffset, sourceLabel, partial } =
      localizeLinkLabel({
        sourceLabel,
        nativeFragment,
        unit,
        sourceOffset,
        partial,
        link,
        offsets,
        anchor,
        omittableLink,
        sourceMetrics,
        bodySize,
        selected
      }))
    check(
      label &&
        !/[\p{C}]/u.test(label) &&
        sourceOffset >= 0 &&
        targetOffset >= 0 &&
        unit.source.slice(sourceOffset, sourceOffset + sourceLabel.length) === sourceLabel &&
        unit.translation.slice(targetOffset, targetOffset + label.length) === label,
      'annotations',
      omittableLink
    )
    // Publishers may draw "1, 2" as one object with one link per number.
    // Move that unchanged object once, but retain every annotation/action.
    const shared = region.anchors.find(
      (retained) =>
        !generated &&
        /^\d+(?:,\s*\d+)+$/u.test(label) &&
        !retained.generated &&
        retained.sourceOffset === sourceOffset &&
        retained.targetOffset === targetOffset &&
        retained.label === label &&
        retained.indices.length === anchor.length &&
        anchor.every((object) => retained.indices.includes(object.i))
    )
    if (shared) {
      shared.additionalAnnotations ??= []
      shared.additionalAnnotations.push(link)
      const annotations = [shared.annotation, ...shared.additionalAnnotations]
      const bounds = {
        left: Math.min(...annotations.map((item) => item.left)),
        right: Math.max(...annotations.map((item) => item.right)),
        bottom: Math.min(...annotations.map((item) => item.bottom)),
        top: Math.max(...annotations.map((item) => item.top))
      }
      shared.link = {
        left: Math.min(shared.link.left, link.left),
        right: Math.max(shared.link.right, link.right),
        bottom: Math.min(shared.link.bottom, link.bottom),
        top: Math.max(shared.link.top, link.top)
      }
      shared.movable = anchor.every(
        (object) =>
          object.bounds[0] >= bounds.left - 0.01 &&
          object.bounds[2] <= bounds.right + 0.01 &&
          object.bounds[1] >= bounds.bottom - 0.01 &&
          object.bounds[3] <= bounds.top + 0.01
      )
      continue
    }
    attachLinkedText({
      region,
      anchor,
      omittableLink,
      link,
      nativeFragment,
      selected,
      generated,
      nativeUriTail,
      sourceLabel,
      nativeAccents,
      partial,
      sourceOffset,
      targetOffset,
      label,
      localized
    })
  }
}

function readPartialLink({
  rawLabel,
  unit,
  anchor,
  offsets,
  link,
  snapshot,
  document,
  omittableLink
}) {
  const { e, p } = document
  let sourceLabel = rawLabel.trim(),
    sourceOffset = offsets.get(anchor[0].i) ?? unit.source.indexOf(rawLabel),
    partial = false
  if (!offsets.has(anchor[0].i)) sourceOffset += rawLabel.length - rawLabel.trimStart().length
  // Locate the linked characters inside their actual native object. The
  // same label can occur twice on one line; string uniqueness is not a
  // substitute for the annotation's glyph coordinates.
  if (
    (/\p{L}/u.test(sourceLabel) || /^\[\d{1,3}\][).,:;]+$/u.test(sourceLabel)) &&
    anchor.some((o) => o.bounds[0] < link.left - 1 || o.bounds[2] > link.right + 1)
  ) {
    const text = snapshot.readTextPage()
    check(text, 'annotations', omittableLink)
    const at = e.alloc(32)
    try {
      const count = p.FPDFText_CountChars(text),
        positions = new Map()
      let offset = 0,
        first = Infinity,
        last = -1
      for (const object of anchor) {
        positions.set(object.obj, { text: object.text, offset, cursor: 0 })
        offset += object.text.length
      }
      check(count >= 0 && count <= 100000, 'annotations', omittableLink)
      // A page can contain many links. Index native character ownership once,
      // retaining the original reading order within each text object.
      if (!snapshot.linkCharacters) {
        const byObject = new Map()
        for (let index = 0; index < count; index++) {
          const object = p.FPDFText_GetTextObject(text, index)
          if (!byObject.has(object)) byObject.set(object, [])
          byObject.get(object).push(index)
        }
        snapshot.linkCharacters = byObject
      }
      for (const [object, position] of positions) {
        for (const index of snapshot.linkCharacters.get(object) ?? []) {
          const code = p.FPDFText_GetUnicode(text, index)
          if (!code || code === 10 || code === 13) continue
          const char = String.fromCodePoint(code),
            local = position.text.indexOf(char, position.cursor)
          if (local < 0) continue
          position.cursor = local + char.length
          if (!p.FPDFText_GetCharBox(text, index, at, at + 8, at + 16, at + 24)) continue
          const [left, right, bottom, top] = e.m.HEAPF64.slice(at / 8, at / 8 + 4)
          if (![left, right, bottom, top].every(Number.isFinite)) continue
          const x = (left + right) / 2,
            y = (bottom + top) / 2
          if (x >= link.left && x <= link.right && y >= link.bottom && y <= link.top) {
            first = Math.min(first, position.offset + local)
            last = Math.max(last, position.offset + local + char.length)
          }
        }
      }
      const label = rawLabel.slice(first, last).trim(),
        start =
          first +
          rawLabel.slice(first, last).length -
          rawLabel.slice(first, last).trimStart().length,
        trimmedStart = rawLabel.length - rawLabel.trimStart().length
      if (label && label.length <= 512 && label !== sourceLabel) {
        sourceOffset += start - trimmedStart
        sourceLabel = label
        partial = true
      }
    } finally {
      e.free(at)
    }
  }
  return { sourceLabel, sourceOffset, partial }
}

function localizeLinkLabel({
  sourceLabel,
  nativeFragment,
  unit,
  sourceOffset,
  partial,
  link,
  offsets,
  anchor,
  omittableLink,
  sourceMetrics,
  bodySize,
  selected
}) {
  const { origin, sourceRect } = nativeFragment
  const { sizes, objectBaselines } = sourceMetrics

  let localized, nativeUriTail
  if (sourceLabel.endsWith('\u0002') && origin.verifiedHyphens(sourceRect)) {
    const clean = sourceLabel.slice(0, -1),
      mapped = translatedPdfLinkFragment(unit.source, unit.translation, clean, sourceOffset)
    if (mapped) {
      sourceLabel = clean
      partial = true
      localized = mapped
    }
  }
  if (
    link.uri &&
    sourceLabel.startsWith(link.uri) &&
    /^[).,;:]+$/u.test(sourceLabel.slice(link.uri.length))
  ) {
    sourceLabel = link.uri
    partial = true
  }
  // A wrapped URI's last native object can also include the sentence
  // stop. Prove the complete address against its original link action
  // before separating that punctuation from this final URI segment.
  if (link.uri && /[.,;:]+$/u.test(sourceLabel)) {
    const clean = sourceLabel.replace(/[.,;:]+$/u, ''),
      address = pdfLinkAddressMatches(unit.source).find(
        (value) =>
          value.text.replace(/ /gu, '') === link.uri &&
          sourceOffset >= value.index &&
          sourceOffset + clean.length === value.index + value.text.length
      ),
      mapped =
        address && translatedPdfLinkFragment(unit.source, unit.translation, clean, sourceOffset)
    if (mapped) {
      sourceLabel = clean
      partial = true
      localized = mapped
      nativeUriTail = true
    }
  }
  // Some publishers include the surrounding closing parenthesis in
  // the URI hit area (and even in its action). Localize that punctuation
  // independently while preserving the original action verbatim.
  if (
    /^https?:\/\//u.test(sourceLabel) &&
    sourceLabel.endsWith(')') &&
    unit.source[sourceOffset - 1] === '('
  ) {
    const url = sourceLabel.slice(0, -1),
      target = inlineTargetOffset(unit.source, unit.translation, url, sourceOffset)
    if (target >= 0 && unit.translation[target + url.length] === '）') {
      sourceLabel = url
      partial = true
    }
  }
  // Keep the existing equal-length normalization for partial links;
  // their glyph-selected offsets cannot admit inserted/deleted spaces.
  if (offsets.has(anchor[0].i) && sourceOffset >= 0 && /[\u00a0\u202f]/u.test(sourceLabel)) {
    const savedLabel = unit.source.slice(sourceOffset, sourceOffset + sourceLabel.length)
    if (sourceLabel.replace(/[\u00a0\u202f]/gu, ' ') === savedLabel) sourceLabel = savedLabel
  }
  // PDF engines may insert different spaces between native reference
  // objects, including a separately painted accent and its letter.
  // Recover only the exact span at its proven object offset; all visible
  // characters must still match and partial-object links stay conservative.
  // Explicit nonbreaking spaces must pass the equal-length check above.
  if (
    !partial &&
    !/[\u00a0\u202f]/u.test(sourceLabel) &&
    offsets.has(anchor[0].i) &&
    sourceOffset >= 0 &&
    unit.source.slice(sourceOffset, sourceOffset + sourceLabel.length) !== sourceLabel
  ) {
    const aligned = objectSourceOffsets(
        unit.source.slice(sourceOffset),
        [{ i: 0, text: sourceLabel }],
        false,
        true
      ),
      savedLabel = unit.source.slice(sourceOffset, sourceOffset + aligned.endOffset).trimEnd()
    if (savedLabel && sourceLabel.replace(/\s/gu, '') === savedLabel.replace(/\s/gu, ''))
      sourceLabel = savedLabel
  }
  // Once a native number belongs to a complete closed citation, its
  // ordered list identity must survive; a unique bare numeral elsewhere
  // in the translation cannot substitute for a rejected citation.
  const bracketed = translatedPdfBracketedReference(
    unit.source,
    unit.translation,
    sourceLabel,
    sourceOffset
  )
  if (bracketed !== undefined) check(bracketed, 'annotations', omittableLink)
  const commaDated = translatedPdfCommaDatedAuthorFragment(
    unit.source,
    unit.translation,
    sourceLabel,
    sourceOffset
  )
  if (commaDated !== undefined) check(commaDated, 'annotations', omittableLink)
  const spaceDated = translatedPdfSpaceDatedYear(
    unit.source,
    unit.translation,
    sourceLabel,
    sourceOffset
  )
  if (spaceDated !== undefined) check(spaceDated, 'annotations', omittableLink)
  const panelPrefix = translatedFigurePanelPrefix(
    unit.source,
    unit.translation,
    sourceLabel,
    sourceOffset
  )
  if (panelPrefix !== undefined) {
    check(panelPrefix, 'annotations', omittableLink)
    localized = panelPrefix
  }
  localized ??=
    spaceDated ??
    commaDated ??
    translatedPdfLinkLabel(unit.source, unit.translation, sourceLabel, sourceOffset, link.uri) ??
    translatedPdfLinkFragment(unit.source, unit.translation, sourceLabel, sourceOffset)
  const raisedFootnote = () =>
    anchor.length === 1 &&
    sizes.get(anchor[0].i) < bodySize * 0.85 &&
    selected.some(
      (object) =>
        sizes.get(object.i) >= bodySize * 0.9 &&
        objectBaselines.get(anchor[0].i) - objectBaselines.get(object.i) > bodySize * 0.2 &&
        objectBaselines.get(anchor[0].i) - objectBaselines.get(object.i) < bodySize * 0.7 &&
        anchor[0].bounds[0] - object.bounds[2] >= -bodySize * 0.1 &&
        anchor[0].bounds[0] - object.bounds[2] < bodySize * 2
    )
  if (
    !localized &&
    !partial &&
    link.internalDestination &&
    link.wholeRegion &&
    /^\d{1,3}$/u.test(sourceLabel) &&
    raisedFootnote()
  ) {
    localized = translatedPdfDatedReportFootnote(
      unit.source,
      unit.translation,
      sourceLabel,
      sourceOffset
    )
  }
  // Reuse a localized superscript only with a raised native footnote.
  // The post-sentence digit spelling additionally requires this proof;
  // ordinary linked labels retain their existing regeneration path.
  const unicodeDigit =
    localized &&
    /^[⁰¹²³⁴⁵⁶⁷⁸⁹]+$/u.test(localized.text) &&
    /^\d{1,3}$/u.test(sourceLabel) &&
    localized.text.normalize('NFKC') === sourceLabel
  const unicodeFootnote = unicodeDigit && raisedFootnote()
  if (unicodeDigit && unit.source[sourceOffset - 1] === '.')
    check(unicodeFootnote, 'annotations', omittableLink)
  // Linked fragments with proven complete citation/caption context must
  // retain that identity; an unchanged fragment alone is insufficient.
  if (
    (/^(?:[a-z]|\d{1,4}[.．。])$/u.test(sourceLabel) || /^[[［]/u.test(sourceLabel)) &&
    translatedPdfLinkFragment(unit.source, unit.source, sourceLabel, sourceOffset)
  )
    check(localized, 'annotations', omittableLink)
  const label = localized?.text ?? sourceLabel,
    generated = partial || (label !== sourceLabel && !unicodeFootnote),
    targetOffset =
      localized?.start ?? inlineTargetOffset(unit.source, unit.translation, label, sourceOffset)
  return { localized, nativeUriTail, label, generated, targetOffset, sourceLabel, partial }
}

function attachLinkedText({
  region,
  anchor,
  omittableLink,
  link,
  nativeFragment,
  selected,
  generated,
  nativeUriTail,
  sourceLabel,
  nativeAccents,
  partial,
  sourceOffset,
  targetOffset,
  label,
  localized
}) {
  const { sourceRect, objects } = nativeFragment
  const { latinAccents } = nativeAccents

  check(
    region.anchors.every((retained) =>
      retained.indices.every((i) => !anchor.some((o) => o.i === i))
    ),
    'annotations',
    omittableLink
  )
  const overhang =
    link.bottom < sourceRect.bottom - objectTolerance || link.top > sourceRect.top + objectTolerance
  if (overhang)
    check(
      link.left >= sourceRect.x - objectTolerance &&
        link.right <= sourceRect.x + sourceRect.width + objectTolerance &&
        (((link.bottom + link.top) / 2 >= sourceRect.bottom &&
          (link.bottom + link.top) / 2 <= sourceRect.top) ||
          anchor.every(
            (object) =>
              object.bounds[1] >= sourceRect.bottom - 0.01 &&
              object.bounds[3] <= sourceRect.top + 0.01
          )),
      'annotations',
      omittableLink
    )
  region.anchors.push({
    annotation: link,
    ...(overhang
      ? { overhang: objects.filter((o) => !selected.includes(o)).map((o) => o.bounds) }
      : {}),
    generated,
    nativeUriTail,
    glyphBounds: {
      left: Math.min(...anchor.map((o) => o.bounds[0])),
      bottom: Math.min(...anchor.map((o) => o.bounds[1])),
      right: Math.max(...anchor.map((o) => o.bounds[2])),
      top: Math.max(...anchor.map((o) => o.bounds[3]))
    },
    sourceLabel,
    nativeAccentIndices: latinAccents
      .filter((accent) => accent.indices.every((i) => anchor.some((part) => part.i === i)))
      .map((accent) => accent.accentIndex),
    scale: 1,
    // Reserve retained glyph ink as well as the unchanged clickable rectangle.
    link: {
      left: partial ? link.left : Math.min(link.left, ...anchor.map((o) => o.bounds[0])),
      bottom: partial ? link.bottom : Math.min(link.bottom, ...anchor.map((o) => o.bounds[1])),
      right: partial ? link.right : Math.max(link.right, ...anchor.map((o) => o.bounds[2])),
      top: partial ? link.top : Math.max(link.top, ...anchor.map((o) => o.bounds[3]))
    },
    indices: partial ? [] : anchor.map((o) => o.i),
    ...(partial ? { sourceIndices: anchor.map((o) => o.i) } : {}),
    sourceOffset,
    targetOffset,
    label,
    ...(localized?.reportStart !== undefined ? { reportStart: localized.reportStart } : {}),
    movable:
      partial ||
      // Regeneration owns the complete label, including punctuation
      // outside the original hit area; its reserved link box above
      // includes that ink and still passes final moved-link checks.
      (generated &&
        sourceLabel ===
          anchor
            .map((object) => object.text)
            .join('')
            .trim()) ||
      anchor.every(
        (o) =>
          o.bounds[0] >= link.left - objectTolerance &&
          o.bounds[2] <= link.right + objectTolerance &&
          // Publisher hit boxes can omit punctuation/descenders. The union
          // above reserves their ink; move glyphs and hit box together.
          o.bounds[1] >= link.bottom - objectTolerance &&
          o.bounds[3] <= link.top + objectTolerance
      )
  })
}
