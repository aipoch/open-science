import { expect, it } from 'vitest'
import { canonicalJson } from './provenance-canonical'

it('preserves a literal __proto__ field when ordering nested evidence', () => {
  const value = { payload: { ['__proto__']: { z: 1, a: 2 } } }
  expect(canonicalJson(value)).toBe('{"payload":{"__proto__":{"a":2,"z":1}}}')
})
