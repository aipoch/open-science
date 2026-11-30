/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { nativeRecoveryOwnValues } from './literature-pdf-native-figure-recovery-profile.mjs'

// Both recovery modes accept a PDF.js uncolored tiling pattern whose tile
// program saves the graphics state, strokes one segment, then restores it.
export function decodeSavedHatchPattern(args) {
  if (!Array.isArray(args) || args.length !== 9 || args[0] !== 'TilingPattern') return
  const [, color, program, matrix, bounds, xStep, yStep, paintType, tilingType] = args
  if (!/^#[a-f0-9]{6}$/iu.test(color ?? '') || paintType !== 2 || tilingType !== 1) return
  if (!Number.isFinite(xStep) || xStep <= 0 || xStep !== yStep) return
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) return
  if (
    !nativeRecoveryOwnValues(program) ||
    Reflect.ownKeys(program).sort().join(',') !== 'argsArray,fnArray,length'
  )
    return
  const { length, fnArray, argsArray } = program
  if (
    length !== 4 ||
    !Array.isArray(fnArray) ||
    fnArray.length !== 4 ||
    !Array.isArray(argsArray) ||
    argsArray.length !== 4
  )
    return
  if (
    fnArray.some((op, i) => op !== [OPS.save, OPS.setLineWidth, OPS.constructPath, OPS.restore][i])
  )
    return
  const width = argsArray[1]?.[0],
    line = argsArray[2]
  if (
    argsArray[0] !== null ||
    argsArray[3] !== null ||
    !Number.isFinite(width) ||
    width <= 0 ||
    argsArray[1].length !== 1
  )
    return
  if (
    !Array.isArray(line) ||
    line.length !== 3 ||
    line[0] !== OPS.stroke ||
    !Array.isArray(line[1]) ||
    line[1].length !== 1
  )
    return
  const path = line[1][0],
    extent = line[2]
  if (
    !(Array.isArray(path) || ArrayBuffer.isView(path)) ||
    path.length !== 6 ||
    !Array.from(path).every(Number.isFinite) ||
    path[0] !== 0 ||
    path[3] !== 1
  )
    return
  if (!(Array.isArray(extent) || ArrayBuffer.isView(extent))) return
  return { color, matrix, bounds, path, extent, width }
}
