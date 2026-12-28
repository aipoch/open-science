// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Page-space rectangle primitives. Rectangles are `[left, top, right, bottom]` tuples.
 *
 * Helpers intentionally keep the exact comparison semantics of the call sites they replaced:
 * strict versus inclusive edges and explicit tolerances are part of each name or parameter.
 *
 * @typedef {readonly [number, number, number, number] | readonly number[]} Rect
 * @typedef {{ readonly rect: Rect }} RectItem
 */

/**
 * Bounding box of rectangles; empty input yields an inverted infinite box. Loops instead of
 * spreading so dense vector plots cannot exceed the engine's argument limit.
 * @param {Iterable<Rect>} rects
 * @returns {[number, number, number, number]}
 */
export const unionRects = (rects) => {
  /** @type {[number, number, number, number]} */
  const bounds = [Infinity, Infinity, -Infinity, -Infinity]
  for (const rect of rects) {
    bounds[0] = Math.min(bounds[0], rect[0])
    bounds[1] = Math.min(bounds[1], rect[1])
    bounds[2] = Math.max(bounds[2], rect[2])
    bounds[3] = Math.max(bounds[3], rect[3])
  }
  return bounds
}

/** @param {Rect} r */
export const rectWidth = (r) => r[2] - r[0]
/** @param {Rect} r */
export const rectHeight = (r) => r[3] - r[1]
/** @param {Rect} r */
export const centerX = (r) => (r[0] + r[2]) / 2
/** @param {Rect} r */
export const centerY = (r) => (r[1] + r[3]) / 2

/**
 * Area with negative extents clamped to zero.
 * @param {Rect} r
 */
export const rectArea = (r) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1])

/**
 * Width times height without clamping; inverted rectangles can yield negative or positive values.
 * @param {Rect} r
 */
export const rawRectArea = (r) => (r[2] - r[0]) * (r[3] - r[1])

/**
 * Clamped area of the overlap between two rectangles.
 * @param {Rect} a
 * @param {Rect} b
 */
export const intersectionArea = (a, b) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))

/**
 * Strict edge-exclusive overlap test, optionally requiring overlap deeper than `margin`.
 * @param {Rect} a
 * @param {Rect} b
 * @param {number} [margin]
 */
export const rectsIntersect = (a, b, margin = 0) =>
  a[0] < b[2] - margin && b[0] < a[2] - margin && a[1] < b[3] - margin && b[1] < a[3] - margin

/**
 * True when both overlap extents are positive; unlike `rectsIntersect`, each rectangle must
 * also have positive width and height on the overlapping axis.
 * @param {Rect} a
 * @param {Rect} b
 */
export const hasPositiveOverlap = (a, b) =>
  Math.min(a[2], b[2]) > Math.max(a[0], b[0]) && Math.min(a[3], b[3]) > Math.max(a[1], b[1])

/**
 * Inclusive containment of `inner` in `outer`, widened by `tolerance` on every edge.
 * @param {Rect} outer
 * @param {Rect} inner
 * @param {number} [tolerance]
 */
export const containsRect = (outer, inner, tolerance = 0) =>
  inner.every((value, axis) =>
    axis < 2 ? value >= outer[axis] - tolerance : value <= outer[axis] + tolerance
  )

/**
 * Rectangle tuple of a measured text line.
 * @param {{ x: number, y: number, width: number, height: number }} l
 * @returns {[number, number, number, number]}
 */
export const lineRect = (l) => [l.x, l.y, l.x + l.width, l.y + l.height]
