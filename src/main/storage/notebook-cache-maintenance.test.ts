import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  beginNotebookWorkloadCacheMaintenance,
  notebookWorkloadCacheRoot,
  prepareNotebookWorkloadCache
} from '@aipoch/environment'

import { createNotebookWorkloadCacheMaintenance } from './notebook-cache-maintenance'

const roots: string[] = []
const makeRuntime = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'open-science-cache-maintenance-'))
  roots.push(root)
  return join(root, 'runtime')
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const seededRuntime = (): string => {
  const runtimeRoot = makeRuntime()
  const env = prepareNotebookWorkloadCache(runtimeRoot)
  mkdirSync(env.HF_HUB_CACHE!, { recursive: true })
  writeFileSync(join(env.HF_HUB_CACHE!, 'weights.bin'), Buffer.alloc(2048))
  return runtimeRoot
}

const createOwner = (
  runtimeRoot: string,
  overrides: Partial<Parameters<typeof createNotebookWorkloadCacheMaintenance>[0]> = {}
): {
  owner: ReturnType<typeof createNotebookWorkloadCacheMaintenance>
  releaseWriter: ReturnType<typeof vi.fn>
  acquireDataRootWriter: ReturnType<typeof vi.fn>
} => {
  const releaseWriter = vi.fn()
  const acquireDataRootWriter = vi.fn(() => releaseWriter)
  const owner = createNotebookWorkloadCacheMaintenance({
    runtimeRoot: () => runtimeRoot,
    hasNotebookWorkloadActivity: () => false,
    isDataRootBusy: () => false,
    acquireDataRootWriter,
    logger: { info: vi.fn(), warn: vi.fn() },
    ...overrides
  })
  return { owner, releaseWriter, acquireDataRootWriter }
}

describe('NotebookWorkloadCacheMaintenance', () => {
  it('clears cache contents under a data-root writer lease and reports released bytes', async () => {
    const runtimeRoot = seededRuntime()
    const { owner, releaseWriter, acquireDataRootWriter } = createOwner(runtimeRoot)

    await expect(owner.clear()).resolves.toEqual({
      ok: true,
      removedBytes: 2048,
      retainedEntries: 0
    })
    expect(readdirSync(notebookWorkloadCacheRoot(runtimeRoot))).toEqual([])
    expect(acquireDataRootWriter).toHaveBeenCalledOnce()
    expect(releaseWriter).toHaveBeenCalledOnce()
    // The admission fence is released once clearing settles.
    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
  })

  it('refuses while Notebook work is active and leaves the cache untouched', async () => {
    const runtimeRoot = seededRuntime()
    let fencedDuringCheck = false
    const { owner, acquireDataRootWriter } = createOwner(runtimeRoot, {
      hasNotebookWorkloadActivity: () => {
        // Activity is inspected only after new workloads are fenced out.
        fencedDuringCheck = beginNotebookWorkloadCacheMaintenance(runtimeRoot) === undefined
        return true
      }
    })

    await expect(owner.clear()).resolves.toEqual({ ok: false, reason: 'notebook-active' })
    expect(fencedDuringCheck).toBe(true)
    expect(acquireDataRootWriter).not.toHaveBeenCalled()
    expect(existsSync(join(prepareNotebookWorkloadCache(runtimeRoot).HF_HUB_CACHE!))).toBe(true)
  })

  it('refuses while the data folder is moving or writes are not admitted', async () => {
    const runtimeRoot = seededRuntime()
    await expect(
      createOwner(runtimeRoot, { isDataRootBusy: () => true }).owner.clear()
    ).resolves.toEqual({ ok: false, reason: 'data-root-busy' })
    await expect(
      createOwner(runtimeRoot, {
        acquireDataRootWriter: () => {
          throw new Error('Open-Science is moving your data.')
        }
      }).owner.clear()
    ).resolves.toEqual({ ok: false, reason: 'data-root-busy' })
    expect(readdirSync(notebookWorkloadCacheRoot(runtimeRoot))).toEqual(['huggingface'])
    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
  })

  it('refuses a concurrent clear of the same cache', async () => {
    const runtimeRoot = seededRuntime()
    let finishFirst: (() => void) | undefined
    const clearContents = vi.fn(
      () =>
        new Promise<{ removedBytes: number; retainedEntries: number }>((resolve) => {
          finishFirst = () => resolve({ removedBytes: 1, retainedEntries: 0 })
        })
    )
    const { owner } = createOwner(runtimeRoot, { clearContents })

    const first = owner.clear()
    await vi.waitFor(() => expect(clearContents).toHaveBeenCalledOnce())
    await expect(owner.clear()).resolves.toEqual({ ok: false, reason: 'in-progress' })
    finishFirst!()
    await expect(first).resolves.toEqual({ ok: true, removedBytes: 1, retainedEntries: 0 })
  })

  it('reports removal failures as a stable error and releases its leases', async () => {
    const runtimeRoot = seededRuntime()
    const { owner, releaseWriter } = createOwner(runtimeRoot, {
      clearContents: () => Promise.reject(new Error('EACCES: denied'))
    })

    await expect(owner.clear()).rejects.toThrow('Could not clear Notebook caches.')
    expect(releaseWriter).toHaveBeenCalledOnce()
    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
  })
})
