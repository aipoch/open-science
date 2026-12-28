import { describe, expect, it } from 'vitest'
import { resolveScientificScriptSpans } from '../resources/scientific-scripts.mjs'

describe('scientific metric identifiers', () => {
  it('keeps a lowered alphabetic metric suffix attached to its base', () => {
    const source = 'ISPTA.3',
      translation = 'ISPTA.3',
      markers = [
        {
          sourceOffset: 0,
          label: 'I',
          scale: 1,
          rise: 0,
          bounds: [0, 0, 5, 10],
          sourceIndices: [0]
        },
        {
          sourceOffset: 1,
          label: 'SPTA.3',
          scale: 0.75,
          rise: -1.3,
          bounds: [5, -1, 35, 8],
          sourceIndices: [1]
        }
      ]
    expect(resolveScientificScriptSpans(source, translation, markers)).toEqual([
      expect.objectContaining({ start: 1, end: source.length, sourceIndices: [1] })
    ])
  })
})
