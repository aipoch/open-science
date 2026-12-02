import type { PDFPageProxy } from 'pdfjs-dist'

type TextItem = Extract<
  Awaited<ReturnType<PDFPageProxy['getTextContent']>>['items'][number],
  { str: string }
>
type Run = Pick<TextItem, 'str' | 'transform' | 'width'>

// Used only to request a retry with the original paragraph, never to accept a moved link.
export function isPrintedUrlHit(
  uri: string,
  rect: readonly number[],
  hits: readonly Run[]
): boolean {
  const runs = hits.filter(
    (item) => /^https?:\/\/[^\s/]+\//iu.test(item.str) && uri.startsWith(item.str)
  )
  if (runs.length !== 1) return false
  const run = runs[0],
    [a, b, c, d, x, y] = run.transform,
    [left, bottom, right, top] = rect
  const tolerance = Math.min(1, a / 8)
  return (
    a > 0 &&
    d === a &&
    b === 0 &&
    c === 0 &&
    run.width > 0 &&
    Math.abs(x - left) <= tolerance &&
    Math.abs(x + run.width - right) <= tolerance &&
    bottom <= y &&
    top >= y + a * 0.3 &&
    top - bottom <= 2 * a &&
    hits.every(
      (item) =>
        item === run ||
        (/^[()[\].,;:]+$/u.test(item.str) &&
          item.transform[1] === 0 &&
          item.transform[2] === 0 &&
          Math.abs(item.transform[5] - y) <= tolerance &&
          (item.transform[4] + item.width <= left + tolerance ||
            item.transform[4] >= right - tolerance))
    )
  )
}
