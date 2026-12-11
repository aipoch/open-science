import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiteratureExportSnapshotCache } from './export-snapshot-cache'

const digest = 'a'.repeat(64)
const snapshot = (content = 'record'): { content: string; digest: string; version: string } => ({
  content,
  digest,
  version: '1'
})

afterEach(() => vi.useRealTimers())

describe('LiteratureExportSnapshotCache', () => {
  it('expires an interrupted transfer and releases its retained content', () => {
    vi.useFakeTimers()
    const cache = new LiteratureExportSnapshotCache({ idleMs: 1_000 })
    cache.set('item', snapshot('x'.repeat(100)))
    expect(cache.size).toBe(1)
    vi.advanceTimersByTime(999)
    expect(cache.size).toBe(1)
    vi.advanceTimersByTime(1)
    expect(cache.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('extends the idle lifetime while chunks are still being read', () => {
    vi.useFakeTimers()
    const cache = new LiteratureExportSnapshotCache({ idleMs: 1_000 })
    cache.set('item', snapshot())
    vi.advanceTimersByTime(800)
    expect(cache.get('item')?.content).toBe('record')
    vi.advanceTimersByTime(800)
    expect(cache.size).toBe(1)
    vi.advanceTimersByTime(200)
    expect(cache.size).toBe(0)
  })

  it('evicts the least recently used snapshot instead of exceeding the entry bound', () => {
    const cache = new LiteratureExportSnapshotCache({ maxEntries: 2, idleMs: 60_000 })
    cache.set('a', snapshot('a'))
    cache.set('b', snapshot('b'))
    expect(cache.get('a')).toBeDefined()
    cache.set('c', snapshot('c'))
    expect(cache.get('a')).toBeDefined()
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('c')).toBeDefined()
  })

  it('retains the newest snapshot inside the byte bound and skips an oversized one', () => {
    const cache = new LiteratureExportSnapshotCache({ maxBytes: 100, idleMs: 60_000 })
    expect(cache.set('a', snapshot('a'.repeat(40)))).toBe(true) // 80 bytes
    expect(cache.set('oversized', snapshot('x'.repeat(51)))).toBe(false) // 102 bytes
    expect(cache.get('a')).toBeDefined()
    expect(cache.set('b', snapshot('b'.repeat(20)))).toBe(true) // 40 bytes, evicts a
    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('b')).toBeDefined()
  })

  it('releases snapshots on completion and clears every retained timer', () => {
    vi.useFakeTimers()
    const cache = new LiteratureExportSnapshotCache({ idleMs: 60_000 })
    cache.set('a', snapshot('a'))
    cache.set('b', snapshot('b'))
    expect(vi.getTimerCount()).toBe(2)
    cache.delete('a')
    expect(cache.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)
    cache.clear()
    expect(cache.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
