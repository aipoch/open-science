import { describe, expect, it } from 'vitest'

import { createPresentationReader } from './message-presentation-blocks'

describe('presentation source boundaries', () => {
  it('retains blank lines inside fences and the original CRLF offsets', () => {
    const read = createPresentationReader()
    const fence = '```ts\r\nconst x = 1\r\n\r\nconsole.log(x)\r\n```\r\n\r\n'
    expect(read(fence + 'tail', 0, true)).toEqual([fence.length])
    expect(read(fence + 'tail', fence.length, false)).toEqual([fence.length + 4])
  })

  it('splits only past 640 graphemes, preserving whole emoji and preferring sentences', () => {
    const read = createPresentationReader()
    const sentence = '👩‍🔬'.repeat(300) + '。'
    const text = sentence + '👩‍🔬'.repeat(339)
    expect(read(text, 0, true)).toEqual([])
    expect(read(text + 'x', 0, true)).toEqual([sentence.length])
    expect(read('👩‍🔬'.repeat(641), 0, true)).toEqual(['👩‍🔬'.repeat(320).length])
  })

  it('bounds tall blocks even if their rows are short and does not split a code line', () => {
    const read = createPresentationReader()
    const first = '```ts\n' + 'x()\n'.repeat(11)
    expect(read(first + 'y()\n'.repeat(30) + '```\n\n', 0, true)).toEqual([first.length])
  })

  it('resumes inside a long token and resets when the caller rewinds or replaces it', () => {
    const read = createPresentationReader()
    const text = 'one\n\n' + 'x'.repeat(1400) + '\n\ntwo'
    expect(read(text, 5, true)).toEqual([325])
    expect(read(text, 325, true)).toEqual([645])
    expect(read(text, 0, true)).toEqual([5])
    expect(read('changed\n\ntail', 0, true)).toEqual([9])
  })

  it('never releases an unfinished small fence just because it contains a blank line', () => {
    expect(createPresentationReader()('```ts\nlet x = 1\n\n', 0, true)).toEqual([])
  })
})
