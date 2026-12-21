import { describe, it, expect, vi } from 'vitest'
import { parseDataRequest, replaceData, siteBytes } from './browser-data'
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
  it('never promotes a website or a different app to a restore target', () => {
    expect(parseDataRequest(restore)).toEqual(restore)
    for (const request of [
      { ...restore, site: 'https://example.org' },
      { ...restore, app: 'b'.repeat(64) },
      { ...restore, backup: { ...copy, version: 2 } },
      { ...restore, backup: { ...copy, cookies: [] } },
      { ...restore, backup: { ...copy, excluded: ['notes'] } },
      { ...restore, backup: { ...copy, databases: [{ name: 'bad' }] } },
      { type: 'data', action: 'clear', app: '../bad' },
      { type: 'data', action: 'cookies', site: 'https://example.org/path' }
    ])
      expect(() => parseDataRequest(request)).toThrow()
  })
  it('rejects a record that would lose an own property during schema conversion', () => {
    const value = JSON.parse('{"nested":{"__proto__":"legacy","note":"saved"}}')
    const store = {
      name: 'data',
      keyPath: null,
      autoIncrement: false,
      indexes: [],
      entries: [[1, value]]
    }
    const backup = { ...copy, databases: [{ name: 'notes', version: 1, stores: [store] }] }
    expect(() => parseDataRequest({ ...restore, backup })).toThrow()
  })
  it('applies the export limit to the backup itself regardless of the restore envelope', () => {
    const backup = { ...copy, local: [['key', '']] }
    backup.local[0][1] = 'a'.repeat(10 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(backup)))
    expect(() => parseDataRequest({ ...restore, backup })).not.toThrow()
    backup.local[0][1] += 'a'
    expect(() => parseDataRequest({ ...restore, backup })).toThrow()
  })
  it('retains an undo copy and checks the newly written data before success', async () => {
    const old = { ...copy, local: [] }
    const write = vi.fn()
    const read = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(copy)
    await expect(replaceData(copy, read, write)).resolves.toEqual(old)
    expect(write).toHaveBeenCalledWith(copy)
    expect(read).toHaveBeenCalledTimes(2)
  })
  it('restores original data on partial write or mismatched readback', async () => {
    for (const write of [vi.fn(), vi.fn().mockRejectedValueOnce(Error())]) {
      const old = { ...copy, local: [] }
      await expect(replaceData(copy, async () => old, write)).rejects.toThrow()
      expect(write).toHaveBeenLastCalledWith(old)
    }
  })
  it('does not destroy unsupported originals', async () => {
    const write = vi.fn()
    await expect(
      replaceData(copy, async () => ({ ...copy, excluded: ['blob'] }), write)
    ).rejects.toThrow()
    expect(write).not.toHaveBeenCalled()
  })
})
