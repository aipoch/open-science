/**
 * Page-space rectangle primitives shared by the reader.
 *
 * Two shapes are in use: `RectTuple` (`[left, top, right, bottom]`) for pdf.js and structure
 * geometry, and `Box` (`{ x, y, right, bottom }`) for layout text evidence. Each helper keeps the
 * exact edge semantics of the call sites it replaced; strict versus inclusive comparisons are
 * part of the name.
 */
export type RectTuple = readonly number[]
export type Box = { x: number; y: number; right: number; bottom: number }

/** Bounding tuple of rectangles. Loops instead of spreading so dense inputs cannot overflow. */
export function unionRects(rects: Iterable<RectTuple>): [number, number, number, number] {
  const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const rect of rects) {
    bounds[0] = Math.min(bounds[0], rect[0])
    bounds[1] = Math.min(bounds[1], rect[1])
    bounds[2] = Math.max(bounds[2], rect[2])
    bounds[3] = Math.max(bounds[3], rect[3])
  }
  return bounds
}

/** Strict, edge-exclusive overlap of two rectangle tuples. */
export const rectsIntersect = (a: RectTuple, b: RectTuple): boolean =>
  a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]

/** Inclusive containment of `inner` in `outer`. */
export const containsRect = (outer: RectTuple, inner: RectTuple): boolean =>
  inner.every((value, axis) => (axis < 2 ? value >= outer[axis] : value <= outer[axis]))

/** Bounding box of boxes. */
export function unionBoxes(boxes: Iterable<Box>): Box {
  const bounds: Box = { x: Infinity, y: Infinity, right: -Infinity, bottom: -Infinity }
  for (const box of boxes) {
    bounds.x = Math.min(bounds.x, box.x)
    bounds.y = Math.min(bounds.y, box.y)
    bounds.right = Math.max(bounds.right, box.right)
    bounds.bottom = Math.max(bounds.bottom, box.bottom)
  }
  return bounds
}

/** Strict, edge-exclusive overlap of two boxes. */
export const boxesIntersect = (a: Box, b: Box): boolean =>
  a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom
