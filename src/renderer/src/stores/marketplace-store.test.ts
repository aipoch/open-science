import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MarketplaceSnapshot } from '../../../shared/specialist-marketplace'
import { resetMarketplaceStoreForTests, useMarketplaceStore } from './marketplace-store'

const snapshot = (id: string): MarketplaceSnapshot => ({
  sources: [
    {
      id,
      kind: 'github',
      name: 'Example Marketplace',
      repositoryUrl: 'https://github.com/example/marketplace',
      ref: 'main',
      trust: 'user-approved',
      keyId: 'example-2026-01',
      keyFingerprint: 'a'.repeat(64),
      removable: true
    }
  ],
  specialists: [],
  failures: []
})

const deferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  return {
    promise: new Promise<Value>((done) => {
      resolve = done
    }),
    resolve
  }
}

const setListMarketplaceApi = (listMarketplace: unknown): void => {
  ;(globalThis as unknown as { window: { api: { specialist: unknown } } }).window = {
    api: { specialist: { listMarketplace } }
  } as never
}

const state = (): ReturnType<typeof useMarketplaceStore.getState> => useMarketplaceStore.getState()

beforeEach(() => {
  resetMarketplaceStoreForTests()
})

describe('marketplace store', () => {
  it.each([
    ['1.0.0', '2.0.0', false],
    ['2.0.0-beta.1', '2.0.0', false],
    ['2.0.0+catalog', '2.0.0+installed', false],
    ['2.0.0', '2.0.0-beta.1', true]
  ])(
    'compares catalog %s against installed %s for direct and in-flight receipts',
    async (version, installedVersion, updateAvailable) => {
      const value: MarketplaceSnapshot = {
        ...snapshot('github-example'),
        specialists: [
          {
            sourceId: 'github-example',
            sourceName: 'Example Marketplace',
            sourceTrust: 'user-approved',
            id: 'example',
            displayName: 'Example',
            summary: '',
            publisher: { id: 'example', name: 'Example' },
            version
          }
        ]
      }
      useMarketplaceStore.setState({ snapshot: value })
      const pending = deferred<MarketplaceSnapshot>()
      setListMarketplaceApi(vi.fn().mockReturnValue(pending.promise))
      const refresh = state().refresh()
      state().recordInstallation('github-example', 'example', installedVersion)
      expect(state().snapshot?.specialists[0]).toMatchObject({ installedVersion, updateAvailable })
      pending.resolve(value)
      await refresh
      expect(state().snapshot?.specialists[0]).toMatchObject({ installedVersion, updateAvailable })
    }
  )

  it('treats a missing list API as an unavailable Marketplace', async () => {
    setListMarketplaceApi(undefined)

    await state().refresh()

    expect(state()).toMatchObject({
      snapshot: undefined,
      isRefreshing: false,
      lastRefreshFailed: true
    })
  })

  it('stores a successful snapshot and clears the refreshing flag', async () => {
    const value = snapshot('github-example')
    setListMarketplaceApi(vi.fn().mockResolvedValue(value))

    const pending = state().refresh()
    expect(state().isRefreshing).toBe(true)
    await pending

    expect(state()).toMatchObject({
      snapshot: value,
      isRefreshing: false,
      lastRefreshFailed: false
    })
  })

  it('keeps the last snapshot and flags failure when a refresh rejects', async () => {
    const value = snapshot('github-example')
    const list = vi.fn().mockResolvedValueOnce(value).mockRejectedValueOnce(new Error('offline'))
    setListMarketplaceApi(list)

    await state().refresh()
    await state().refresh({ forceRefresh: true })

    expect(state()).toMatchObject({
      snapshot: value,
      isRefreshing: false,
      lastRefreshFailed: true
    })
  })

  it('forces past the metadata cache TTL only when asked', async () => {
    const list = vi.fn().mockResolvedValue(snapshot('github-example'))
    setListMarketplaceApi(list)

    await state().refresh()
    await state().refresh({ forceRefresh: true })

    expect(list).toHaveBeenNthCalledWith(1)
    expect(list).toHaveBeenNthCalledWith(2, { forceRefresh: true })
  })

  it('ignores a response that resolves after a newer refresh', async () => {
    const stale = deferred<MarketplaceSnapshot>()
    const fresh = deferred<MarketplaceSnapshot>()
    const list = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    setListMarketplaceApi(list)

    const first = state().refresh()
    const second = state().refresh()
    fresh.resolve(snapshot('github-fresh'))
    await second
    stale.resolve(snapshot('github-stale'))
    await first

    expect(state().snapshot).toEqual(snapshot('github-fresh'))
    expect(state().isRefreshing).toBe(false)
  })
  it('keeps an installation receipt when an older catalog response arrives later', async () => {
    const value: MarketplaceSnapshot = {
      ...snapshot('github-example'),
      specialists: [
        {
          sourceId: 'github-example',
          sourceName: 'Example Marketplace',
          sourceTrust: 'user-approved',
          id: 'example',
          displayName: 'Example',
          summary: '',
          publisher: { id: 'example', name: 'Example' },
          version: '1.0.0'
        }
      ]
    }
    useMarketplaceStore.setState({ snapshot: value })
    const stale = deferred<MarketplaceSnapshot>()
    const ownRefresh = deferred<MarketplaceSnapshot>()
    setListMarketplaceApi(
      vi.fn().mockReturnValueOnce(ownRefresh.promise).mockReturnValueOnce(stale.promise)
    )
    const first = state().refresh()
    const pending = state().refresh()
    ownRefresh.resolve(value)
    await first
    state().recordInstallation('github-example', 'example', '1.0.0')
    expect(state().isRefreshing).toBe(true)
    stale.resolve({
      ...value,
      specialists: [{ ...value.specialists[0], summary: 'Fresh metadata' }]
    })
    await pending
    expect(state().snapshot?.specialists[0]).toMatchObject({
      installedVersion: '1.0.0',
      updateAvailable: false,
      summary: 'Fresh metadata'
    })
    expect(state().isRefreshing).toBe(false)
  })

  it('reports preserved corrupt data separately from a network failure and clears it after repair', async () => {
    setListMarketplaceApi(
      vi.fn().mockRejectedValue(new Error('MARKETPLACE_DOCUMENT_INTEGRITY: pending installations'))
    )
    await state().refresh()
    expect(state()).toMatchObject({ lastRefreshFailed: true, integrityFailed: true })
    setListMarketplaceApi(vi.fn().mockResolvedValue(snapshot('repaired')))
    await state().refresh()
    expect(state()).toMatchObject({ lastRefreshFailed: false, integrityFailed: false })
  })
})
