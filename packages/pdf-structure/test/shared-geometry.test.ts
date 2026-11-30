import { expect, it } from 'vitest'
import { resolve } from './paths'
import { pathToFileURL } from 'node:url'

const {
  unionRects: union,
  containsRect,
  rectsIntersect,
  hasPositiveOverlap,
  intersectionArea
} = await import(pathToFileURL(resolve('resources/shared/geometry.mjs')).href)
const { upperMedian } = await import(pathToFileURL(resolve('resources/shared/stats.mjs')).href)

it('unions dense vector plots without expanding rectangles into call arguments', () => {
  // Real vector scatter plots can contain over 158,000 painted marks on one page.
  const rects = Array.from({ length: 160_000 }, (_, index) => [index, -index, index + 2, 3])
  expect(union(rects)).toEqual([0, -159_999, 160_001, 3])
  expect(rects[0]).toEqual([0, -0, 2, 3])
})

it('preserves empty and non-finite rectangle union semantics', () => {
  expect(union([])).toEqual([Infinity, Infinity, -Infinity, -Infinity])
  expect(
    union([
      [1, 2, 3, 4],
      [-1, 5, 2, 8]
    ])
  ).toEqual([-1, 2, 3, 8])
  expect(union([[NaN, 0, Infinity, 1]])).toEqual([NaN, 0, Infinity, 1])
})

it('keeps containment tolerances explicit', () => {
  expect(containsRect([0, 0, 10, 10], [0, 0, 10, 10])).toBe(true)
  expect(containsRect([0, 0, 10, 10], [-1e-7, 0, 10, 10])).toBe(false)
  expect(containsRect([0, 0, 10, 10], [-1e-7, 0, 10, 10], 1e-6)).toBe(true)
})

it('distinguishes strict edge overlap from positive overlap area', () => {
  expect(rectsIntersect([0, 0, 2, 2], [2, 0, 4, 2])).toBe(false)
  expect(rectsIntersect([0, 0, 2, 2], [1.9, 0, 4, 2])).toBe(true)
  expect(rectsIntersect([0, 0, 2, 2], [1.9, 0, 4, 2], 0.2)).toBe(false)
  expect(rectsIntersect([0, 0, 2, 2], [1, 1, 1, 1])).toBe(true)
  expect(hasPositiveOverlap([0, 0, 2, 2], [1, 1, 1, 1])).toBe(false)
  expect(intersectionArea([0, 0, 2, 2], [1, 1, 3, 3])).toBe(1)
})

it('selects the upper median without mutating input', () => {
  const values = [3, 1, 2, 4]
  expect(upperMedian(values)).toBe(3)
  expect(values).toEqual([3, 1, 2, 4])
  expect(upperMedian([])).toBeUndefined()
})
