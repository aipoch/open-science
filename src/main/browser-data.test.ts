import { dataRequest } from '../shared/browser-data'
import { describe, it, expect } from 'vitest'
import { runInNewContext } from 'node:vm'
import { applicationData, siteBytes } from './browser-data'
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
      expect(() => dataRequest.parse(request)).toThrow()
  })
})

it('clears empty-name IndexedDB before verifying storage', async () => {
  const names = new Set(['', 'notes'])
  const result = await applicationData({ type: 'data', action: 'clear', app }, async (code) =>
    runInNewContext(code, {
      indexedDB: {
        databases: async () => Array.from(names, (name) => ({ name })),
        deleteDatabase(name: string) {
          const request = { onsuccess: () => {} }
          queueMicrotask(() => {
            names.delete(name)
            request.onsuccess()
          })
          return request
        }
      },
      localStorage: Object.create({ clear: () => undefined, length: 0 }),
      navigator: { storage: { estimate: async () => ({ usage: 0 }) } }
    })
  )
  expect(result.bytes).toBe(0)
  expect(names.size).toBe(0)
})
