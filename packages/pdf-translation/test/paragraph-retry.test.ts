import { expect, it } from 'vitest'
import { fixedRetrySlots, protectRetryValues } from '../src/paragraph-retry.js'

it('restores the original numeric spelling and rejects missing, repeated or moved markers', () => {
  const s = 'At 90 days, 12.8% of T2D participants had P < .05. See 9-12.'
  const locked = protectRetryValues(s)!
  expect(Object.values(locked.values)).toEqual(['90', '12.8%', 'T2D', '.05', '9-12'])
  expect(locked.restore(locked.source)).toBe(s)
  const keys = Object.keys(locked.values)
  for (const replacement of ['', keys[0] + keys[0], keys[1], '⟦Q999⟧'])
    expect(locked.restore(locked.source.replace(keys[0], replacement))).toBe('')
  expect(protectRetryValues('At 12.8%')).toBeUndefined()
  expect(protectRetryValues('⟦Q0⟧ ' + s)).toBeUndefined()
})

it('restores only complete ordered text slots without new values', () => {
  const locked = protectRetryValues('Rates: 10%, 12%, 14% and 16%.')!
  const { slots, restore } = fixedRetrySlots(locked)
  const good = slots.map(({ index }, i) => ({ index, text: i === 0 ? '比率为' : '以及' }))
  const result = restore(JSON.stringify(good))
  expect(result.match(/\d+%/gu)).toEqual(['10%', '12%', '14%', '16%'])
  for (const malformed of [
    good.slice(1),
    [...good].reverse(),
    good.map((v) => ({ ...v, text: '额外 20%' })),
    good.map((v) => ({ ...v, text: '' })),
    null
  ])
    expect(restore(JSON.stringify(malformed))).toBe('')
})
