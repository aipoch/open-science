import { type LayoutUnit, type PdfLayoutPage, type PdfLayoutTextItem } from '../types.js'
import { nativeContentsUpright, nativeReferenceItems } from '../evidence.js'

export function isNativeSoftwareName(name: string): boolean {
  const separator = name.indexOf('_', 1)
  return separator !== -1 && separator < name.length - 1 && /^\w+$/u.test(name)
}

// Compare the actual source runs in reading order, starting at the first owner.
export function consecutiveSourceRuns(
  visible: PdfLayoutTextItem[],
  owned: PdfLayoutTextItem[]
): boolean {
  const start = visible.indexOf(owned[0])
  return start >= 0 && owned.every((item, offset) => visible[start + offset] === item)
}

// The paragraph lead can contain one styled variable before the wrapped noun.
export function nativeVariableLeadBeforeDisplay(
  units: LayoutUnit[],
  at: number,
  pages: PdfLayoutPage[]
): boolean {
  const [peer, head, tail] = units.slice(at - 1, at + 2),
    [previous] = peer.fragments,
    [lead] = head.fragments,
    [word] = tail.fragments,
    page = pages[lead.page - 1]
  if (
    head.items.length !== 3 ||
    !/\b(?:derive|obtain|prove|show) the$/u.test(head.source) ||
    !/^[a-z]{5,18}$/u.test(tail.source) ||
    !page ||
    page.rotation ||
    previous.page !== lead.page ||
    word.page !== lead.page
  )
    return false
  const [first, variable, last] = nativeReferenceItems(head, pages),
    [noun] = nativeReferenceItems(tail, pages),
    prior = nativeReferenceItems(peer, pages).at(-1)
  if (
    !first ||
    !variable ||
    !last ||
    !noun ||
    !prior ||
    ![first, variable, last, noun, prior].every(nativeContentsUpright) ||
    !/^[a-z]$/u.test(variable.str) ||
    !last.hasEOL ||
    !prior.hasEOL ||
    first.fontName === variable.fontName ||
    [last, noun, prior].some((item) => item.fontName !== first.fontName) ||
    head.source !== [first.str, variable.str, last.str].join(' ') ||
    noun.str !== tail.source
  )
    return false
  const h = first.height,
    pitch = last.transform[5] - noun.transform[5],
    near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.1
  if (
    ![variable, last].every((item) => near(item.transform[5], first.transform[5])) ||
    ![variable, last, noun, prior].every((item) => near(item.height, h)) ||
    pitch < h * 1.05 ||
    pitch > h * 1.45 ||
    !near(prior.transform[5] - first.transform[5], pitch) ||
    !near(word.rect.x, previous.rect.x) ||
    !near(lead.rect.right, previous.rect.right) ||
    first.transform[4] - word.rect.x < h * 0.8 ||
    first.transform[4] - word.rect.x > h * 1.65 ||
    noun.width > h * 7
  )
    return false
  const firstIndex = page.items.indexOf(first),
    nounIndex = page.items.indexOf(noun),
    next = page.items.slice(nounIndex + 1, nounIndex + 5),
    operator = next.find((item) => /^[∑∏]$/u.test(item.str))
  if (
    !operator ||
    page.items.slice(page.items.indexOf(prior) + 1, firstIndex).some((item) => item.str.trim()) ||
    page.items.slice(firstIndex, nounIndex + 1).filter((item) => item.str.trim()).length !== 4 ||
    noun.transform[5] - operator.transform[5] < h * 1.5 ||
    noun.transform[5] - operator.transform[5] > h * 2.5 ||
    operator.transform[4] <= word.rect.x + h ||
    operator.transform[4] >= lead.rect.right - h ||
    !units
      .slice(at + 2, at + 10)
      .some(
        (unit) =>
          unit.sourceOnly &&
          unit.preserve === 'formula' &&
          unit.items.includes(`${page.page}:${page.items.indexOf(operator)}`)
      )
  )
    return false
  return true
}

export function hasNativeMeasurementSentenceWrap(text: string): boolean {
  if (!text.startsWith('; ') || /[\r\n\u2028\u2029]/u.test(text)) return false
  const wrap = / [a-z]{3,}-$/u.exec(text)
  // Leave at least one character on each side of the sentence boundary.
  return wrap !== null && /\)\. [A-Z][a-z]+, /u.test(text.slice(3, wrap.index - 1))
}
