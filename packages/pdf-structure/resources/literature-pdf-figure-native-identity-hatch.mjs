/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { decodeSavedHatchPattern } from './literature-pdf-figure-native-hatch-pattern.mjs'

// A separate pixel purpose recognizes only the complete identity diagonal
// tile. Destination path and clip bounds, not a guessed hatch extent, bound
// every repeated tile's paint. The original descriptors remain retained.
export function acceptsIdentityHatchCount(count, sixPanels) {
  return sixPanels ? count === 13 : count === 3 || count === 6
}

export function nativeIdentityHatchPatternStates(o, sixPanels = false) {
  const states = new Map(),
    patterns = []
  for (let i = 0; i < o.fnArray.length; i++) {
    if (o.fnArray[i] === OPS.setGState) {
      const a = o.argsArray[i]?.[0]
      if (
        !Array.isArray(a) ||
        !a.length ||
        a.length > 2 ||
        a.some(
          (e) => !Array.isArray(e) || e.length !== 2 || !['CA', 'ca'].includes(e[0]) || e[1] !== 1
        ) ||
        new Set(a.map((e) => e[0])).size !== a.length
      )
        return
    }
    if (o.fnArray[i] !== OPS.setFillColorN) continue
    const a = o.argsArray[i]
    const pattern = decodeSavedHatchPattern(a)
    if (!pattern) return
    const { color, matrix, bounds: b, path, extent, width } = pattern
    if (
      color.toLowerCase() === '#ffffff' ||
      JSON.stringify(matrix) !== JSON.stringify([1, 0, 0, 1, 0, 0])
    )
      return
    if (b[0] >= b[2] || b[1] >= b[3]) return
    if (path[1] !== 0 || path[2] !== 0 || !(path[4] > 0) || path[4] !== path[5]) return
    if (JSON.stringify(Array.from(extent)) !== JSON.stringify([0, 0, path[4], path[5]])) return
    const radius = (width * Math.SQRT2) / 2
    if (b[0] > -radius || b[1] > -radius || b[2] < path[4] + radius || b[3] < path[5] + radius)
      return
    patterns.push(a)
    states.set(i, { kind: 'identity-diagonal-hatch-pixel', operationIndex: i })
  }
  if (
    !acceptsIdentityHatchCount(patterns.length, sixPanels) ||
    patterns.some((a) => JSON.stringify(a.slice(2)) !== JSON.stringify(patterns[0].slice(2)))
  )
    return
  return states
}
