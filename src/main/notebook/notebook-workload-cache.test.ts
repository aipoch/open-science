import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  NotebookWorkloadCacheMaintenanceError,
  beginNotebookWorkloadCacheMaintenance,
  notebookWorkloadCacheRoot,
  prepareNotebookWorkloadCache,
  removeNotebookWorkloadCache
} from '@aipoch/environment'
import { clearNotebookWorkloadCacheContents } from '../storage/notebook-cache-maintenance'

const roots: string[] = []
const makeRuntime = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'open-science-workload-cache-'))
  roots.push(root)
  return join(root, '数据', 'OpenScience', 'runtime')
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('NotebookWorkloadCache', () => {
  it('prepares one marker-owned Unicode cache root and cache-only environment projection', () => {
    const runtimeRoot = makeRuntime()
    const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)

    const env = prepareNotebookWorkloadCache(runtimeRoot)

    expect(env).toEqual({
      OPEN_SCIENCE_NOTEBOOK_CACHE_DIR: cacheRoot,
      MPLCONFIGDIR: join(cacheRoot, 'matplotlib'),
      PIP_CACHE_DIR: join(cacheRoot, 'pip'),
      UV_CACHE_DIR: join(cacheRoot, 'uv'),
      HF_HUB_CACHE: join(cacheRoot, 'huggingface', 'hub'),
      HF_DATASETS_CACHE: join(cacheRoot, 'huggingface', 'datasets'),
      HF_XET_CACHE: join(cacheRoot, 'huggingface', 'xet'),
      HF_ASSETS_CACHE: join(cacheRoot, 'huggingface', 'assets'),
      TORCH_HOME: join(cacheRoot, 'torch'),
      TORCHINDUCTOR_CACHE_DIR: join(cacheRoot, 'torch', 'inductor'),
      TORCH_EXTENSIONS_DIR: join(cacheRoot, 'torch', 'extensions'),
      PYTORCH_KERNEL_CACHE_PATH: join(cacheRoot, 'torch', 'kernels'),
      TRITON_CACHE_DIR: join(cacheRoot, 'torch', 'triton'),
      NUMBA_CACHE_DIR: join(cacheRoot, 'numba'),
      R_USER_CACHE_DIR: join(cacheRoot, 'r')
    })
    expect(
      JSON.parse(
        readFileSync(join(runtimeRoot, 'cache', '.open-science-notebook-cache.json'), 'utf8')
      )
    ).toEqual({
      schema: 1,
      kind: 'notebook-workload-cache',
      canonicalRoot: realpathSync.native(cacheRoot)
    })
    expect(existsSync(join(cacheRoot, '.open-science-notebook-cache.json'))).toBe(false)
    expect(existsSync(join(cacheRoot, 'pip'))).toBe(false)
  })

  it('recreates a user-deleted cache subtree from its protected sibling marker', () => {
    const runtimeRoot = makeRuntime()
    const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
    prepareNotebookWorkloadCache(runtimeRoot)

    rmSync(cacheRoot, { recursive: true, force: true })

    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
    expect(existsSync(cacheRoot)).toBe(true)
  })

  it('removes only a matching marker-owned cache subtree', () => {
    const runtimeRoot = makeRuntime()
    const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
    prepareNotebookWorkloadCache(runtimeRoot)
    const sibling = join(runtimeRoot, 'keep.txt')
    writeFileSync(sibling, 'keep')

    expect(removeNotebookWorkloadCache(runtimeRoot)).toBe(true)

    expect(existsSync(cacheRoot)).toBe(false)
    expect(readFileSync(sibling, 'utf8')).toBe('keep')
  })

  it('treats an absent cache as already removed', () => {
    const runtimeRoot = makeRuntime()

    expect(removeNotebookWorkloadCache(runtimeRoot)).toBe(true)
  })

  it('removes a matching orphaned sibling marker when the cache subtree is absent', () => {
    const runtimeRoot = makeRuntime()
    const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
    const cacheParent = join(runtimeRoot, 'cache')
    const markerPath = join(cacheParent, '.open-science-notebook-cache.json')
    prepareNotebookWorkloadCache(runtimeRoot)
    rmSync(cacheRoot, { recursive: true })

    expect(removeNotebookWorkloadCache(runtimeRoot)).toBe(true)
    expect(existsSync(markerPath)).toBe(false)
  })

  it('accepts a runtime reached through a trusted ancestor alias', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'open-science-workload-cache-alias-'))
    roots.push(sandbox)
    const physicalRoot = join(sandbox, 'physical')
    const aliasRoot = join(sandbox, 'alias')
    mkdirSync(physicalRoot)
    symlinkSync(physicalRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')
    const runtimeRoot = join(aliasRoot, 'runtime')
    const physicalRuntimeRoot = join(physicalRoot, 'runtime')

    const release = beginNotebookWorkloadCacheMaintenance(runtimeRoot)!
    try {
      mkdirSync(physicalRuntimeRoot)
      expect(beginNotebookWorkloadCacheMaintenance(physicalRuntimeRoot)).toBeUndefined()
      expect(() => prepareNotebookWorkloadCache(physicalRuntimeRoot)).toThrow(
        NotebookWorkloadCacheMaintenanceError
      )
    } finally {
      release()
    }
    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
    expect(existsSync(notebookWorkloadCacheRoot(runtimeRoot))).toBe(true)
    expect(() => prepareNotebookWorkloadCache(physicalRuntimeRoot)).not.toThrow()
    expect(removeNotebookWorkloadCache(physicalRuntimeRoot)).toBe(true)
  })

  it('refuses a pre-existing unmarked or mismatched directory', () => {
    const runtimeRoot = makeRuntime()
    const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
    mkdirSync(cacheRoot, { recursive: true })
    writeFileSync(join(cacheRoot, 'foreign.txt'), 'keep')

    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).toThrow(/ownership marker/i)
    expect(removeNotebookWorkloadCache(runtimeRoot)).toBe(false)
    expect(readFileSync(join(cacheRoot, 'foreign.txt'), 'utf8')).toBe('keep')
  })

  it('refuses a linked cache parent without writing to or deleting its target', () => {
    const runtimeRoot = makeRuntime()
    const linkedTarget = mkdtempSync(join(tmpdir(), 'open-science-foreign-cache-'))
    roots.push(linkedTarget)
    mkdirSync(runtimeRoot, { recursive: true })
    symlinkSync(
      linkedTarget,
      join(runtimeRoot, 'cache'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    writeFileSync(join(linkedTarget, 'foreign.txt'), 'keep')

    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).toThrow(/parent.*trusted directory/i)
    expect(removeNotebookWorkloadCache(runtimeRoot)).toBe(false)
    expect(readFileSync(join(linkedTarget, 'foreign.txt'), 'utf8')).toBe('keep')
  })

  it('rejects a blank or relative runtime root instead of creating a cache at cwd', () => {
    expect(() => prepareNotebookWorkloadCache('')).toThrow(/absolute runtime root/i)
    expect(() => prepareNotebookWorkloadCache('   ')).toThrow(/absolute runtime root/i)
    expect(() => prepareNotebookWorkloadCache('runtime')).toThrow(/absolute runtime root/i)
  })
})

describe('NotebookWorkloadCache clearing', () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  it('empties the cache in place, keeps its root and marker, and reports released bytes', async () => {
    const runtimeRoot = makeRuntime()
    const env = prepareNotebookWorkloadCache(runtimeRoot)
    const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
    mkdirSync(env.HF_HUB_CACHE!, { recursive: true })
    mkdirSync(env.PIP_CACHE_DIR!, { recursive: true })
    writeFileSync(join(env.HF_HUB_CACHE!, 'model.safetensors'), Buffer.alloc(1000))
    writeFileSync(join(env.PIP_CACHE_DIR!, 'wheel.whl'), Buffer.alloc(24))
    linkSync(join(env.PIP_CACHE_DIR!, 'wheel.whl'), join(env.HF_HUB_CACHE!, 'wheel-copy.whl'))

    await expect(clearNotebookWorkloadCacheContents(runtimeRoot)).resolves.toEqual({
      removedBytes: 1024,
      retainedEntries: 0
    })
    expect(readdirSync(cacheRoot)).toEqual([])
    expect(existsSync(join(runtimeRoot, 'cache', '.open-science-notebook-cache.json'))).toBe(true)
    // The surviving marker still authorizes the emptied root for the next workload.
    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
  })

  it('does not count hard-linked files that remain referenced outside the cache', async () => {
    const runtimeRoot = makeRuntime()
    const env = prepareNotebookWorkloadCache(runtimeRoot)
    mkdirSync(env.UV_CACHE_DIR!, { recursive: true })
    const cached = join(env.UV_CACHE_DIR!, 'archive.py')
    writeFileSync(cached, Buffer.alloc(500))
    const environmentCopy = join(runtimeRoot, 'envs-copy.py')
    linkSync(cached, environmentCopy)

    await expect(clearNotebookWorkloadCacheContents(runtimeRoot)).resolves.toEqual({
      removedBytes: 0,
      retainedEntries: 0
    })
    expect(existsSync(cached)).toBe(false)
    expect(readFileSync(environmentCopy).length).toBe(500)
  })

  it('removes a linked directory inside the cache without touching its target', async () => {
    const runtimeRoot = makeRuntime()
    const env = prepareNotebookWorkloadCache(runtimeRoot)
    const outside = mkdtempSync(join(tmpdir(), 'open-science-outside-cache-'))
    roots.push(outside)
    writeFileSync(join(outside, 'user-data.bin'), Buffer.alloc(64))
    mkdirSync(env.TORCH_HOME!, { recursive: true })
    symlinkSync(outside, join(env.TORCH_HOME!, 'hub'), linkType)
    symlinkSync(outside, join(notebookWorkloadCacheRoot(runtimeRoot), 'redirect'), linkType)

    await expect(clearNotebookWorkloadCacheContents(runtimeRoot)).resolves.toEqual({
      removedBytes: 0,
      retainedEntries: 0
    })
    expect(readdirSync(notebookWorkloadCacheRoot(runtimeRoot))).toEqual([])
    expect(readFileSync(join(outside, 'user-data.bin')).length).toBe(64)
  })

  it('refuses to clear an unmarked or linked cache location', async () => {
    const unmarkedRuntime = makeRuntime()
    const unmarkedRoot = notebookWorkloadCacheRoot(unmarkedRuntime)
    mkdirSync(unmarkedRoot, { recursive: true })
    writeFileSync(join(unmarkedRoot, 'foreign.txt'), 'keep')
    await expect(clearNotebookWorkloadCacheContents(unmarkedRuntime)).rejects.toThrow(
      /ownership marker/i
    )
    expect(readFileSync(join(unmarkedRoot, 'foreign.txt'), 'utf8')).toBe('keep')

    const linkedRuntime = makeRuntime()
    const linkedTarget = mkdtempSync(join(tmpdir(), 'open-science-foreign-cache-'))
    roots.push(linkedTarget)
    mkdirSync(join(linkedTarget, 'notebook'))
    writeFileSync(join(linkedTarget, 'notebook', 'foreign.txt'), 'keep')
    mkdirSync(linkedRuntime, { recursive: true })
    symlinkSync(linkedTarget, join(linkedRuntime, 'cache'), linkType)
    await expect(clearNotebookWorkloadCacheContents(linkedRuntime)).rejects.toThrow(
      /parent.*trusted directory/i
    )
    expect(readFileSync(join(linkedTarget, 'notebook', 'foreign.txt'), 'utf8')).toBe('keep')
  })

  it('treats a never-prepared cache as already empty', async () => {
    await expect(clearNotebookWorkloadCacheContents(makeRuntime())).resolves.toEqual({
      removedBytes: 0,
      retainedEntries: 0
    })
  })

  it('refuses a replacement directory after checking the ownership marker', async () => {
    const runtimeRoot = makeRuntime()
    prepareNotebookWorkloadCache(runtimeRoot)
    const root = notebookWorkloadCacheRoot(runtimeRoot)
    const oldRoot = join(runtimeRoot, 'previous')
    const clear = clearNotebookWorkloadCacheContents(runtimeRoot)
    renameSync(root, oldRoot)
    mkdirSync(root)
    writeFileSync(join(root, 'keep'), 'replacement')

    await expect(clear).rejects.toThrow()
    expect(readFileSync(join(root, 'keep'), 'utf8')).toBe('replacement')
  })

  it.runIf(process.platform === 'win32')(
    'pins each directory while clearing its contents',
    async () => {
      const runtimeRoot = makeRuntime()
      const env = prepareNotebookWorkloadCache(runtimeRoot)
      const nested = join(env.PIP_CACHE_DIR!, 'nested')
      mkdirSync(nested, { recursive: true })
      const physical = realpathSync.native(nested)
      writeFileSync(join(nested, 'wheel'), 'bytes')
      const { default: native } = await import('@aipoch/safe-file-publisher-native')
      const open = native.openDirectoryLease.bind(native)
      let checked = false
      const spy = vi.spyOn(native, 'openDirectoryLease').mockImplementation((path, dev, ino) => {
        const lease = open(path, dev, ino)
        if (path === physical) {
          try {
            expect(() => renameSync(nested, nested + '-moved')).toThrow()
            checked = true
          } catch (error) {
            native.closeDirectoryLease(lease)
            throw error
          }
        }
        return lease
      })
      try {
        await expect(clearNotebookWorkloadCacheContents(runtimeRoot)).resolves.toEqual({
          removedBytes: 5,
          retainedEntries: 0
        })
        expect(checked).toBe(true)
      } finally {
        spy.mockRestore()
      }
    }
  )

  it('fences new workload preparation while maintenance holds the root', () => {
    const runtimeRoot = makeRuntime()
    prepareNotebookWorkloadCache(runtimeRoot)
    const release = beginNotebookWorkloadCacheMaintenance(runtimeRoot)
    expect(release).toBeTypeOf('function')
    try {
      expect(beginNotebookWorkloadCacheMaintenance(runtimeRoot)).toBeUndefined()
      expect(() => prepareNotebookWorkloadCache(runtimeRoot)).toThrow(
        NotebookWorkloadCacheMaintenanceError
      )
    } finally {
      release!()
    }
    expect(() => prepareNotebookWorkloadCache(runtimeRoot)).not.toThrow()
  })
})
