import { describe, expect, it } from 'vitest'
import { isPrintedUrlHit } from './pdf-printed-url-hit'

describe('original printed URL hit for paragraph-level retry', () => {
  const uri = 'https://example.org/documents/appendix',
    run = { str: 'https://example.org/docu', width: 120, transform: [9, 0, 0, 9, 50, 70] },
    box = [50, 66, 170, 81],
    delimiter = { ...run, str: '(', width: 3, transform: [9, 0, 0, 9, 47, 70] }

  it('allows a tightly matched printed URL, even when continued on another line', () => {
    expect(isPrintedUrlHit(uri, box, [delimiter, run])).toBe(true)
    expect(isPrintedUrlHit(uri, box, [{ ...run, str: uri }])).toBe(true)
  })
  it('rejects an ambiguous run, an unrelated destination, or a bare link caption', () => {
    expect(isPrintedUrlHit(uri, box, [run, run])).toBe(false)
    expect(isPrintedUrlHit('https://other.example.org/', box, [run])).toBe(false)
    expect(isPrintedUrlHit(uri, box, [{ ...run, str: 'appendix' }])).toBe(false)
  })
  it('rejects oversized or shifted hit boxes, rotated text, and competing ink', () => {
    expect(isPrintedUrlHit(uri, [49, 60, 170, 85], [run])).toBe(false)
    expect(isPrintedUrlHit(uri, [53, 66, 173, 81], [run])).toBe(false)
    expect(isPrintedUrlHit(uri, box, [{ ...run, transform: [0, 9, -9, 0, 50, 70] }])).toBe(false)
    expect(isPrintedUrlHit(uri, box, [run, { ...delimiter, str: '2' }])).toBe(false)
    expect(
      isPrintedUrlHit(uri, box, [run, { ...delimiter, transform: [9, 0, 0, 9, 66, 70] }])
    ).toBe(false)
  })
})
