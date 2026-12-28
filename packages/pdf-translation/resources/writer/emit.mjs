// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import {
  PDFName,
  PDFDict,
  PDFArray,
  PDFDocument,
  PDFObjectCopier,
  PDFRawStream,
  PDFRef,
  PDFStream
} from 'pdf-lib'
import { loadOptions, check, writerLocation, timings } from './shared.mjs'

// When PDFium promotes an inline image to an XObject, it can retain the
// page's palette name without its definition. Image XObjects need the actual
// Indexed color space, even if the name was valid in the inline image.
export async function restoreIndexedImagePalettes(metadata, output, selectedPages) {
  const colorSpace = PDFName.of('ColorSpace'),
    xObject = PDFName.of('XObject'),
    subtype = PDFName.of('Subtype'),
    imageSubtype = PDFName.of('Image'),
    indexed = PDFName.of('Indexed'),
    candidates = metadata.getPages().flatMap(({ node }, index) => {
      if (selectedPages && !selectedPages.has(index + 1)) return []
      const resources = node.Resources(),
        palettes = resources?.lookup(colorSpace)
      return palettes instanceof PDFDict &&
        palettes.entries().some(([key]) => {
          const palette = palettes.lookup(key)
          return palette instanceof PDFArray && palette.get(0) === indexed
        })
        ? [{ index, resources, palettes }]
        : []
    })
  if (!candidates.length) return output

  const generated = await PDFDocument.load(output, loadOptions),
    pages = generated.getPages(),
    copier = PDFObjectCopier.for(metadata.context, generated.context)
  let repaired = false
  for (const { index, resources, palettes } of candidates) {
    const node = pages[index]?.node
    if (!node) continue
    const generatedResources = node.Resources(),
      generatedPalettes = generatedResources?.lookup(colorSpace),
      originalObjects = resources.lookup(xObject),
      objects = generatedResources?.lookup(xObject)
    if (!(objects instanceof PDFDict)) continue
    let localObjects
    for (const [key] of objects.entries()) {
      if (originalObjects instanceof PDFDict && originalObjects.has(key)) continue
      const image = objects.lookup(key)
      if (!(image instanceof PDFRawStream) || image.dict.get(subtype) !== imageSubtype) continue
      const name = image.dict.get(colorSpace)
      if (
        !(name instanceof PDFName) ||
        (generatedPalettes instanceof PDFDict && generatedPalettes.has(name))
      )
        continue
      const palette = palettes.lookup(name)
      if (!(palette instanceof PDFArray) || palette.size() !== 4 || palette.get(0) !== indexed)
        continue

      localObjects ??= objects.clone(generated.context)
      const localImage = image.clone(generated.context)
      localImage.dict.set(colorSpace, copier.copy(palette))
      localObjects.set(key, generated.context.register(localImage))
    }
    if (localObjects) {
      const localResources = generatedResources.clone(generated.context)
      localResources.set(xObject, localObjects)
      node.set(PDFName.of('Resources'), localResources)
      repaired = true
    }
  }
  return repaired
    ? generated.save({
        addDefaultPage: false,
        updateFieldAppearances: false,
        objectsPerTick: Infinity
      })
    : output
}

// Keep the original page tree/catalog of the verified baseline. Copying pages into
// a new document would strand internal GoTo links and named destinations. Redirect
// donor page references through the public copier before copying their contents.
export async function replaceChangedPages(baselineData, changedData, pageNumbers, count) {
  const baseline = await PDFDocument.load(baselineData, loadOptions),
    changed = await PDFDocument.load(changedData, loadOptions),
    before = baseline.getPages(),
    after = changed.getPages()
  check(before.length === count && after.length === count, 'invalid-input')
  const pageRefs = new Map(after.map((page, index) => [page.ref, before[index].ref])),
    copier = PDFObjectCopier.for(changed.context, baseline.context),
    copy = copier.copy
  copier.copy = (object) => pageRefs.get(object) ?? copy(object)
  for (const number of pageNumbers) {
    writerLocation.pageNumber = number
    const source = after[number - 1].node,
      target = before[number - 1].node,
      parent = target.get(PDFName.of('Parent'))
    // A fresh dictionary prevents shared inherited resources from being mutated.
    for (const [key] of target.entries()) if (key.toString() !== '/Parent') target.delete(key)
    for (const [key, value] of source.entries())
      if (key.toString() !== '/Parent') target.set(key, copier.copy(value))
    for (const name of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
      const key = PDFName.of(name),
        value = source.getInheritableAttribute(key)
      if (!target.has(key) && value) target.set(key, copier.copy(value))
    }
    if (parent) target.set(PDFName.of('Parent'), parent)
  }
  // Repeated updates must not retain superseded page streams/font subsets. Only
  // unreachable objects are removed; the catalog retains bookmarks and names.
  const visited = new Set(),
    reachable = new Set(),
    visit = (object) => {
      if (!object || visited.has(object)) return
      visited.add(object)
      if (object instanceof PDFRef) {
        reachable.add(object)
        visit(baseline.context.lookup(object))
      } else if (object instanceof PDFStream) visit(object.dict)
      else if (object instanceof PDFDict) for (const [, value] of object.entries()) visit(value)
      else if (object instanceof PDFArray) for (const value of object.asArray()) visit(value)
    }
  for (const value of Object.values(baseline.context.trailerInfo)) visit(value)
  for (const [ref] of baseline.context.enumerateIndirectObjects())
    if (!reachable.has(ref)) baseline.context.delete(ref)
  const saveStarted = performance.now()
  const output = await baseline.save({ objectsPerTick: Infinity })
  timings.mergeSaveMs += performance.now() - saveStarted
  return output
}
