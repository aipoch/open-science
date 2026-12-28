/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker. */
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFBool,
  PDFString,
  PDFHexString,
  PDFNull,
  PDFRef,
  PDFStream,
  PDFObjectCopier
} from 'pdf-lib'

const name = (value) => PDFName.of(value)
const modes = ['', 'XYZ', 'Fit', 'FitH', 'FitV', 'FitR', 'FitB', 'FitBH', 'FitBV']
// Some page editors leave bookmarks to deleted pages, represented by either
// a stale indirect reference or an explicit null in a well-formed XYZ view.
export function orphanOutlineView(view, pages) {
  if (!(view instanceof PDFArray) || view.size() !== 5 || view.lookup(1) !== name('XYZ'))
    return false
  const page = view.get(0)
  return (
    (page === PDFNull || (page instanceof PDFRef && !pages.has(page.toString()))) &&
    view
      .asArray()
      .slice(2)
      .every((raw) => {
        const v = view.context.lookup(raw)
        return v === PDFNull || (v instanceof PDFNumber && Number.isFinite(v.asNumber()))
      })
  )
}
const text = (value) => {
  if (!(value instanceof PDFString || value instanceof PDFHexString || value instanceof PDFName))
    throw Error('Invalid PDF name')
  return value.decodeText()
}

// Name/number trees may be nested. Bound traversal and reject cycles or duplicate keys.
function tree(root, field, numeric) {
  if (!root) return []
  const entries = [],
    seen = new Set(),
    keys = new Set()
  const walk = (node, depth) => {
    if (!(node instanceof PDFDict) || seen.has(node) || depth > 64 || seen.size >= 10000)
      throw Error('Invalid PDF tree')
    seen.add(node)
    const values = node.lookup(name(field)),
      kids = node.lookup(name('Kids'))
    if (values && kids) throw Error('Mixed PDF tree node')
    if (values) {
      if (!(values instanceof PDFArray) || values.size() % 2)
        throw Error('Invalid PDF tree entries')
      for (let i = 0; i < values.size(); i += 2) {
        const raw = values.lookup(i)
        const key = numeric && raw instanceof PDFNumber ? raw.asNumber() : numeric ? NaN : text(raw)
        if (
          (numeric && (!Number.isSafeInteger(key) || key < 0)) ||
          keys.has(key) ||
          keys.size >= 10000
        )
          throw Error('Invalid PDF tree key')
        keys.add(key)
        entries.push([key, values.lookup(i + 1), raw])
      }
    } else if (kids) {
      if (!(kids instanceof PDFArray)) throw Error('Invalid PDF tree children')
      for (let i = 0; i < kids.size(); i++) walk(kids.lookup(i), depth + 1)
    } else throw Error('Empty PDF tree node')
  }
  walk(root, 0)
  return entries
}

// Copy only independent object graphs. A hidden source Page/Catalog reference must
// never import a detached page tree into the generated document.
export function independent(source, value) {
  const pending = [value],
    seen = new Set()
  while (pending.length) {
    let object = pending.pop()
    if (object instanceof PDFRef) {
      object = source.context.lookup(object)
      if (!object) throw Error('Dangling PDF reference')
    }
    if (!object || seen.has(object)) continue
    if (seen.size >= 100000) throw Error('PDF object limit')
    seen.add(object)
    if (object instanceof PDFStream) object = object.dict
    if (object instanceof PDFDict) {
      if (['/Page', '/Pages', '/Catalog'].includes(object.lookup(name('Type'))?.toString()))
        throw Error('Page-dependent PDF structure')
      for (const [, child] of object.entries()) pending.push(child)
    } else if (object instanceof PDFArray) pending.push(...object.asArray())
  }
}

// Private editor data describes the source file, not a newly paginated copy.
// Only admit validated identity stamps or bounded, passive producer records.
function isPassivePieceInfo(piece) {
  const fields = (dict, keys) =>
    dict instanceof PDFDict &&
    dict.keys().length === keys.length &&
    keys.every((k) => dict.has(name(k)))
  if (!(piece instanceof PDFDict) || piece.keys().length > 32) return false
  const date = (s) =>
    (s instanceof PDFString || s instanceof PDFHexString) &&
    /^D:\d{14}(?:Z|[+-]\d{2}'\d{2}')?$/u.test(s.decodeText())
  const scalar = (s) =>
    s instanceof PDFBool ||
    (s instanceof PDFNumber && Number.isFinite(s.asNumber())) ||
    ((s instanceof PDFString || s instanceof PDFHexString) && s.asString().length <= 4096)
  for (const k of piece.keys()) {
    if (k === name('WPS_ICV')) continue
    const entry = piece.lookup(k)
    if (
      !(fields(entry, ['LastModified']) || fields(entry, ['LastModified', 'Private'])) ||
      !date(entry.lookup(name('LastModified')))
    )
      return false
    if (entry.has(name('Private'))) {
      const v = entry.lookup(name('Private'))
      if (
        !scalar(v) &&
        !(
          v instanceof PDFDict &&
          v.keys().length <= 64 &&
          v.entries().every(([, item]) => scalar(item))
        )
      )
        return false
    }
  }
  if (!piece.has(name('WPS_ICV'))) return true
  const wps = piece.lookup(name('WPS_ICV'))
  if (!fields(wps, ['DocICV', 'LastModified'])) return false
  const record = wps.lookup(name('DocICV'))
  // Some WPS writers include a repository ID, others only the document ID.
  if (!fields(record, ['TYPE', 'ICV']) && !fields(record, ['TYPE', 'ICV', 'REPID'])) return false
  const value = (dict, k) => {
    const s = dict.lookup(name(k))
    return s instanceof PDFString || s instanceof PDFHexString ? s.decodeText() : ''
  }
  return (
    value(record, 'TYPE') === 'TEXT' &&
    /^[0-9a-f]{32}(?:_\d+)?$/iu.test(value(record, 'ICV')) &&
    (!record.has(name('REPID')) || /^[0-9a-f]{32}$/iu.test(value(record, 'REPID'))) &&
    date(wps.lookup(name('LastModified')))
  )
}

// Article beads are a circular reading itinerary over rectangles on source
// pages. Never copy their backlinks into a newly paginated document.
function validateArticleNavigation(source, pages) {
  const reject = () => {
    throw Error('Unsupported article navigation')
  }
  const threads = source.catalog.lookup(name('Threads')),
    beads = new Map()
  if (!(threads instanceof PDFArray) || threads.size() > 1024) reject()
  for (const threadRef of threads.asArray()) {
    const thread = source.context.lookup(threadRef)
    if (
      !(threadRef instanceof PDFRef) ||
      !(thread instanceof PDFDict) ||
      thread.keys().some((k) => !['Type', 'F', 'I'].includes(k.decodeText())) ||
      (thread.has(name('Type')) && thread.lookup(name('Type')) !== name('Thread'))
    )
      reject()
    if (thread.has(name('I'))) independent(source, thread.get(name('I')))
    const first = thread.get(name('F'))
    let current = first,
      previous
    do {
      const bead = source.context.lookup(current)
      if (
        !(current instanceof PDFRef) ||
        beads.has(current) ||
        beads.size >= 10000 ||
        !(bead instanceof PDFDict) ||
        bead.keys().some((k) => !['Type', 'T', 'P', 'R', 'V', 'N'].includes(k.decodeText()))
      )
        reject()
      if (
        (bead.has(name('Type')) && bead.lookup(name('Type')) !== name('Bead')) ||
        ((current === first || bead.has(name('T'))) && bead.get(name('T')) !== threadRef)
      )
        reject()
      const page = bead.get(name('P')),
        rect = bead.lookup(name('R'))
      if (
        !pages.has(page?.toString()) ||
        !(rect instanceof PDFArray) ||
        rect.size() !== 4 ||
        rect.asArray().some((_, i) => !Number.isFinite(rect.lookup(i)?.asNumber?.()))
      )
        reject()
      if (previous && bead.get(name('V')) !== previous) reject()
      beads.set(current, page)
      previous = current
      current = bead.get(name('N'))
    } while (current !== first)
    if (source.context.lookup(first).get(name('V')) !== previous) reject()
  }
  for (const page of source.getPages())
    if (page.node.has(name('B'))) {
      const index = page.node.lookup(name('B'))
      if (
        !(index instanceof PDFArray) ||
        index.size() > beads.size ||
        index.asArray().some((ref) => beads.get(ref) !== page.ref)
      )
        reject()
    }
  // Thread actions can refer to an article by index or title, not only by ref.
  // Inspect direct dictionaries as well as separately registered action objects.
  const pending = source.context.enumerateIndirectObjects().map(([, obj]) => obj),
    seen = new Set()
  while (pending.length) {
    let obj = pending.pop()
    if (obj instanceof PDFRef || seen.has(obj)) continue
    if (obj instanceof PDFStream) obj = obj.dict
    if (!(obj instanceof PDFDict || obj instanceof PDFArray)) continue
    if (seen.size >= 100000) reject()
    seen.add(obj)
    if (obj instanceof PDFDict) {
      if (obj.lookup(name('S')) === name('Thread')) reject()
      for (const [, v] of obj.entries()) pending.push(v)
    } else for (const v of obj.asArray()) pending.push(v)
  }
}

export function readReflowCatalog(source) {
  try {
    const catalog = source.catalog,
      copied = [],
      destinations = []
    const allowed = new Set([
      'Type',
      'Pages',
      'Outlines',
      'AcroForm',
      'Metadata',
      'Lang',
      'Version',
      'Extensions',
      'ViewerPreferences',
      'PageLayout',
      'PageMode',
      'URI',
      'OutputIntents',
      'MarkInfo',
      'Names',
      'Dests',
      'PageLabels',
      // Content-first output deliberately builds a new page tree. The source
      // structure tree is tied to the original page and content-item objects,
      // so copying it would produce invalid accessibility ownership.
      'StructTreeRoot',
      'Threads',
      'AF',
      'OpenAction'
    ])
    for (const key of catalog.keys())
      if (
        !allowed.has(key.decodeText()) &&
        !(key.decodeText() === 'PieceInfo' && isPassivePieceInfo(catalog.lookup(key)))
      )
        throw Error('Unsupported catalog entry')
    const markInfo = catalog.lookup(name('MarkInfo'))
    if (markInfo && !(markInfo instanceof PDFDict)) throw Error('Invalid MarkInfo')
    const taggedStructure =
      catalog.has(name('StructTreeRoot')) || markInfo?.lookup(name('Marked'))?.toString() === 'true'
    for (const key of [
      'Metadata',
      'Lang',
      'Version',
      'Extensions',
      'PageLayout',
      'PageMode',
      'URI',
      'OutputIntents',
      'MarkInfo',
      'AF'
    ]) {
      // A marked source document's MarkInfo describes the source structure
      // tree. The reflowed document intentionally has no corresponding tree;
      // copying this flag would falsely advertise tagged content.
      if (key === 'MarkInfo' && taggedStructure) continue
      const value = catalog.get(name(key))
      if (value) {
        independent(source, value)
        copied.push([key, value])
      }
    }
    const info = source.context.trailerInfo.Info
    if (info) independent(source, info)
    const names = catalog.lookup(name('Names'))
    if (names && !(names instanceof PDFDict)) throw Error('Invalid names dictionary')
    if (names?.keys().some((key) => !['Dests', 'EmbeddedFiles'].includes(key.decodeText())))
      throw Error('Unsupported named structure')
    const embeddedRoot = names?.lookup(name('EmbeddedFiles'))
    const embedded =
      embeddedRoot instanceof PDFDict && !embeddedRoot.keys().length
        ? undefined
        : names?.get(name('EmbeddedFiles'))
    if (embedded) {
      tree(source.context.lookup(embedded), 'Names', false)
      independent(source, embedded)
    }
    const rawDestinations = new Map()
    for (const [key, value, raw] of tree(names?.lookup(name('Dests')), 'Names', false))
      rawDestinations.set(key, { value, raw, legacy: false })
    const legacy = catalog.lookup(name('Dests'))
    if (legacy && !(legacy instanceof PDFDict)) throw Error('Invalid legacy destinations')
    for (const [raw, value] of legacy?.entries() ?? []) {
      const key = text(raw)
      if (rawDestinations.has(key)) throw Error('Ambiguous destination name')
      rawDestinations.set(key, { value: source.context.lookup(value), raw, legacy: true })
    }
    const pages = new Map(source.getPages().map((page, i) => [page.ref.toString(), i + 1]))
    const articleThreads = catalog.has(name('Threads'))
    if (articleThreads) validateArticleNavigation(source, pages)
    const destination = (value, seen = new Set()) => {
      if (value instanceof PDFDict) {
        if (value.keys().some((key) => key.decodeText() !== 'D'))
          throw Error('Unsupported destination dictionary')
        value = value.lookup(name('D'))
      }
      if (value instanceof PDFString || value instanceof PDFHexString || value instanceof PDFName) {
        const key = text(value)
        if (seen.has(key) || seen.size > 64 || !rawDestinations.has(key))
          throw Error('Unresolved destination')
        seen.add(key)
        return destination(rawDestinations.get(key).value, seen)
      }
      if (!(value instanceof PDFArray)) throw Error('Invalid destination')
      const pageNumber = pages.get(value.get(0)?.toString()),
        mode = modes.indexOf(value.lookup(1)?.decodeText?.())
      const counts = [0, 3, 0, 1, 1, 4, 0, 1, 1]
      if (!(value.get(0) instanceof PDFRef) || mode < 1 || value.size() !== counts[mode] + 2)
        throw Error('Invalid destination view')
      const params = value
        .asArray()
        .slice(2)
        .map((raw) => {
          const operand = source.context.lookup(raw)
          if (operand === PDFNull) return null
          if (!(operand instanceof PDFNumber) || !Number.isFinite(operand.asNumber()))
            throw Error('Invalid destination operand')
          return operand.asNumber()
        })
      if (mode !== 1 && params.some((x) => x === null)) throw Error('Relative destination view')
      // A well-formed view of a page no longer in this document is already a
      // dead destination. Never redirect it to an unrelated translated page.
      if (!pageNumber) return undefined
      return { pageNumber, mode, params }
    }
    for (const entry of rawDestinations.values()) {
      const target = destination(entry.value)
      if (target) destinations.push({ ...entry, destination: target })
    }
    let openAction = catalog.lookup(name('OpenAction'))
    if (openAction instanceof PDFDict) {
      if (
        openAction.lookup(name('S'))?.toString() !== '/GoTo' ||
        openAction.keys().some((key) => !['S', 'D', 'Type'].includes(key.decodeText()))
      )
        throw Error('Unsupported opening action')
      openAction = openAction.lookup(name('D'))
    }
    if (openAction) {
      const target = destination(openAction)
      if (target) destinations.push({ openAction: true, destination: target })
    }
    const labels = tree(catalog.lookup(name('PageLabels')), 'Nums', true).sort(
      (a, b) => a[0] - b[0]
    )
    if (labels.length && labels[0][0] !== 0) throw Error('Missing first page label')
    for (const [, label] of labels) {
      if (
        !(label instanceof PDFDict) ||
        label.keys().some((key) => !['S', 'P', 'St'].includes(key.decodeText()))
      )
        throw Error('Invalid page label')
      const style = label.lookup(name('S')),
        prefix = label.lookup(name('P')),
        start = label.lookup(name('St'))
      if (
        (style && !['/D', '/R', '/r', '/A', '/a'].includes(style.toString())) ||
        (prefix && !(prefix instanceof PDFString || prefix instanceof PDFHexString)) ||
        (start &&
          (!(start instanceof PDFNumber) ||
            !Number.isSafeInteger(start.asNumber()) ||
            start.asNumber() < 1))
      )
        throw Error('Invalid page label style')
    }
    const preferences = catalog.lookup(name('ViewerPreferences'))
    let printRange
    if (preferences) {
      if (!(preferences instanceof PDFDict)) throw Error('Invalid viewer preferences')
      independent(source, preferences)
      // ISO 32000-1 PrintPageRange uses one-based page numbers (unlike pdf-lib
      // convenience setters). Reject nonstandard zero-based ranges rather than guess.
      const ranges = preferences.lookup(name('PrintPageRange'))
      if (ranges) {
        if (!(ranges instanceof PDFArray) || ranges.size() % 2) throw Error('Invalid print ranges')
        printRange = ranges.asArray().map((raw) => {
          const value = source.context.lookup(raw)
          if (
            !(value instanceof PDFNumber) ||
            !Number.isSafeInteger(value.asNumber()) ||
            value.asNumber() < 1 ||
            value.asNumber() > pages.size
          )
            throw Error('Invalid print page')
          return value.asNumber()
        })
        for (let i = 0; i < printRange.length; i += 2)
          if (printRange[i] > printRange[i + 1]) throw Error('Reversed print range')
      }
    }
    return {
      copied,
      info,
      embedded,
      destinations,
      // Stale ranges starting past the last source page can never apply.
      labels: labels.filter(([index]) => index < pages.size),
      preferences,
      printRange,
      taggedStructure,
      articleThreads
    }
  } catch {
    return { wholeDocument: true }
  }
}

export function writeReflowCatalog(
  source,
  output,
  catalog,
  navigation,
  sourcePageNumbers,
  sourcePages
) {
  const copier = PDFObjectCopier.for(source.context, output.context)
  // Do not leave a stale accessibility declaration on a newly paginated PDF.
  // The source StructTreeRoot points at the original page tree and content
  // items, so it cannot be reused after reflow.
  if (catalog.taggedStructure) {
    output.catalog.delete(name('StructTreeRoot'))
    output.catalog.delete(name('MarkInfo'))
  }
  if (catalog.info) output.context.trailerInfo.Info = copier.copy(catalog.info)
  for (const [key, value] of catalog.copied) output.catalog.set(name(key), copier.copy(value))
  const names = output.context.obj({}),
    legacy = output.context.obj({}),
    named = []
  if (catalog.embedded) names.set(name('EmbeddedFiles'), copier.copy(catalog.embedded))
  for (const entry of navigation.catalogDestinations) {
    const target = entry.target
    const value = output.context.obj([
      output.getPage(target.pageNumber - 1).ref,
      name(modes[target.mode]),
      ...target.params
    ])
    if (entry.openAction) output.catalog.set(name('OpenAction'), value)
    else if (entry.legacy) legacy.set(entry.raw, value)
    else named.push(entry.raw, value)
  }
  if (named.length) names.set(name('Dests'), output.context.obj({ Names: named }))
  if (names.keys().length) output.catalog.set(name('Names'), names)
  if (legacy.keys().length) output.catalog.set(name('Dests'), legacy)
  if (catalog.labels.length) {
    const nums = []
    for (const [index, sourceNumber] of sourcePageNumbers.entries()) {
      const [start, label] = catalog.labels.findLast(([start]) => start < sourceNumber)
      const copy = copier.copy(label).clone(output.context)
      if (label.has(name('S')))
        copy.set(
          name('St'),
          PDFNumber.of((label.lookup(name('St'))?.asNumber() ?? 1) + sourceNumber - 1 - start)
        )
      nums.push(index, copy)
    }
    output.catalog.set(name('PageLabels'), output.context.obj({ Nums: nums }))
  }
  if (catalog.preferences) {
    const preferences = copier.copy(catalog.preferences)
    if (catalog.printRange) {
      const selected = sourcePages.flatMap((pages, index) =>
        pages.some((number) =>
          catalog.printRange.some(
            (start, i, ranges) => i % 2 === 0 && number >= start && number <= ranges[i + 1]
          )
        )
          ? [index + 1]
          : []
      )
      const ranges = []
      for (const index of selected) {
        if (ranges.length && ranges.at(-1) + 1 === index) ranges[ranges.length - 1] = index
        else ranges.push(index, index)
      }
      preferences.set(name('PrintPageRange'), output.context.obj(ranges))
    }
    output.catalog.set(name('ViewerPreferences'), preferences)
  }
}
