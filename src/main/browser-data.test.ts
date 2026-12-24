import { describe, it, expect } from 'vitest'
import { parseDataRequest, siteBytes } from './browser-data'
const app = 'a'.repeat(64)
const copy = { version: 1 as const, app, local: [['note', '07']], databases: [], excluded: [] }
const restore = { type: 'data', action: 'restore', app, backup: copy }
describe('browser storage maintenance', () => {
  it('does not report an empty site when Chromium omits local storage from quota', async () => {
    expect(await siteBytes(0, async () => [['reading', 'saved']])).toBe(24)
    expect(await siteBytes(50, async () => [['书', '笔记']])).toBe(56)
    expect(await siteBytes(0, async () => [])).toBe(0)
    expect(
      await siteBytes(0, async () => {
        throw Error('closed')
      })
    ).toBeUndefined()
    expect(await siteBytes(undefined, async () => [])).toBeUndefined()
  })
  it('rejects retired export and import operations, and invalid deletion targets', () => {
    for (const request of [
      restore,
      { type: 'data', action: 'backup', app },
      { type: 'data', action: 'clear', app, backup: copy },
      { type: 'data', action: 'clear', app: '../bad' },
      { type: 'data', action: 'cookies', site: 'https://example.org/path' }
    ])
      expect(() => parseDataRequest(request)).toThrow()
  })
})
