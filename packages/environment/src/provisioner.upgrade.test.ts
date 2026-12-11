import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_ENV_VERSION,
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  envDirectoryName,
  envPrefix,
  logicalEnvNameFromDirectory,
  pythonBin,
  rBin,
  readRReadyMarker,
  readReadyMarker,
  writeReadyMarker
} from './runtime-paths'
import { DefaultRuntimeProvisioner, type FetchedBundle, type ProvisionerDeps } from './provisioner'

const makeRoot = (): string => mkdtempSync(join(tmpdir(), 'os-upg-'))
const logicalNameForPrefix = (prefix: string): string =>
  logicalEnvNameFromDirectory(basename(prefix))
const expectedPythonMarker = (preparedAt: string): Record<string, string | number> => ({
  defaultEnvVersion: DEFAULT_ENV_VERSION,
  preparedAt,
  ...(process.platform === 'win32' ? { prefixDirectory: envDirectoryName(DEFAULT_PY_ENV) } : {})
})
const touchBin = (path: string): void => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, 'x')
}

const baseDeps = (root: string, over: Partial<ProvisionerDeps> = {}): ProvisionerDeps => ({
  root,
  mm: '/mm',
  channel: 'mirror-forge',
  fetchBundle: async (spec): Promise<FetchedBundle> => ({
    lockPath: join(root, `${spec.name}.lock`)
  }),
  runArgv: async (argv) => {
    const pIdx = argv.findIndex((a) => a === '--prefix' || a === '-p')
    const prefix = argv[pIdx + 1]
    touchBin(logicalNameForPrefix(prefix) === DEFAULT_PY_ENV ? pythonBin(prefix) : rBin(prefix))
  },
  maintainCache: async () => undefined,
  verify: async () => undefined,
  now: () => 't2',
  ...over
})

describe('upgradeIfNeeded', () => {
  it('upgrades Python without modifying an old R environment at a spaced root', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    const r = rBin(envPrefix(root, DEFAULT_R_ENV, 'darwin'), 'darwin')
    touchBin(pythonBin(envPrefix(root, DEFAULT_PY_ENV, 'darwin'), 'darwin'))
    touchBin(r)
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1')
    const languages: string[] = []
    const verified: string[] = []
    const original = baseDeps(root)
    await new DefaultRuntimeProvisioner(
      baseDeps(root, {
        platform: 'darwin',
        fetchBundle: async (...args) => {
          expect(args[1]).toBe(2)
          languages.push(args[0].language)
          return original.fetchBundle(...args)
        },
        verify: async (bin) => {
          verified.push(bin)
        }
      })
    ).upgradeIfNeeded(() => {})
    expect(languages).toEqual(['python'])
    expect(verified).not.toContain(r)
    expect(existsSync(r)).toBe(true)
    expect(readRReadyMarker(root)).toBeUndefined()
    expect(readReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
  })

  it('maintains the package cache under the upgrade journal after fetching the offline bundle', async () => {
    const root = makeRoot()
    const cachePath = join(root, 'pkgs')
    touchBin(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1')
    const order: string[] = []

    await new DefaultRuntimeProvisioner(
      baseDeps(root, {
        platform: 'linux',
        // macOS may canonicalize the legacy lock key (/var -> /private/var) while preserving this path.
        cache: { path: cachePath, lockKey: 'selected-cache-key' },
        fetchBundle: async () => {
          order.push('fetch')
          return { lockPath: join(root, 'python.lock') }
        },
        maintainCache: async (_cache, onBeforeSpawn, onChild) => {
          expect(onBeforeSpawn).toEqual(expect.any(Function))
          expect(onChild).toEqual(expect.any(Function))
          order.push('clean')
        },
        runArgv: async () => void order.push('install')
      })
    ).upgradeIfNeeded(() => undefined)

    // Post-upgrade cleanup reclaims extracted directories of replaced package versions.
    expect(order).toEqual(['fetch', 'clean', 'install', 'clean'])
  })

  it('is a no-op when already at the expected version', async () => {
    const root = makeRoot()
    touchBin(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))
    writeReadyMarker(root, 2, 't1')
    const argvs: string[][] = []
    await new DefaultRuntimeProvisioner(
      baseDeps(root, { runArgv: async (a) => void argvs.push(a) })
    ).upgradeIfNeeded(() => {})
    expect(argvs).toHaveLength(0)
  })

  it('additively installs the default set into the existing python env and re-stamps the marker', async () => {
    const root = makeRoot()
    touchBin(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1') // outdated but healthy
    const argvs: string[][] = []
    await new DefaultRuntimeProvisioner(
      baseDeps(root, { runArgv: async (a) => void argvs.push(a) })
    ).upgradeIfNeeded(() => {})
    // Additive install from the exact offline lock, not an online package solve.
    expect(argvs[0][2]).toBe('install')
    expect(argvs[0]).toContain(envPrefix(root, DEFAULT_PY_ENV))
    expect(argvs[0]).toContain('--offline')
    expect(argvs[0]).toContain(join(root, `${DEFAULT_PY_ENV}.lock`))
    expect(argvs[0]).not.toContain('mirror-forge')
    expect(readReadyMarker(root)).toEqual(expectedPythonMarker('t2'))
  })

  it('also upgrades R additively only when R is already materialized', async () => {
    const root = makeRoot()
    touchBin(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))
    touchBin(rBin(envPrefix(root, DEFAULT_R_ENV)))
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1')
    const installedPrefixes: string[] = []
    await new DefaultRuntimeProvisioner(
      baseDeps(root, {
        runArgv: async (a) => {
          const pIdx = a.findIndex((x) => x === '--prefix' || x === '-p')
          installedPrefixes.push(a[pIdx + 1])
        }
      })
    ).upgradeIfNeeded(() => {})
    expect(installedPrefixes).toContain(envPrefix(root, DEFAULT_PY_ENV))
    expect(installedPrefixes).toContain(envPrefix(root, DEFAULT_R_ENV))
  })

  it('rebuilds a corrupt materialized R prefix during a version upgrade', async () => {
    const root = makeRoot()
    const pyPrefix = envPrefix(root, DEFAULT_PY_ENV)
    const rPrefix = envPrefix(root, DEFAULT_R_ENV)
    touchBin(pythonBin(pyPrefix))
    touchBin(rBin(rPrefix))
    writeFileSync(join(rPrefix, 'stale-file'), 'stale')
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1')
    const argvs: string[][] = []
    await new DefaultRuntimeProvisioner(
      baseDeps(root, {
        verify: async (bin) => {
          if (bin === rBin(rPrefix) && existsSync(join(rPrefix, 'stale-file'))) {
            throw new Error('corrupt R')
          }
        },
        runArgv: async (argv) => {
          argvs.push(argv)
          const pIdx = argv.findIndex((a) => a === '--prefix' || a === '-p')
          const prefix = argv[pIdx + 1]
          touchBin(prefix === rPrefix ? rBin(prefix) : pythonBin(prefix))
        }
      })
    ).upgradeIfNeeded(() => {})

    const rArgv = argvs.find((argv) => argv.includes(rPrefix))
    expect(rArgv?.[2]).toBe('create')
    expect(existsSync(join(rPrefix, 'stale-file'))).toBe(false)
    expect(readRReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
  })

  it('cleans an over-budget legacy URL-cache package before the Windows upgrade runs', async () => {
    const root = makeRoot()
    touchBin(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1')
    const legacyLeaf = join(
      root,
      'pkgs',
      'https',
      'host',
      'channel',
      'win-64',
      'future-deep-package-1.0-0'
    )
    const deepFile = join(legacyLeaf, 'Library', 'a'.repeat(100), 'b'.repeat(100), 'file.hpp')
    mkdirSync(join(deepFile, '..'), { recursive: true })
    writeFileSync(deepFile, 'x')
    mkdirSync(join(legacyLeaf, 'info'), { recursive: true })
    writeFileSync(
      join(legacyLeaf, 'info', 'repodata_record.json'),
      JSON.stringify({ url: 'https://host/channel/win-64/future-deep-package-1.0-0.conda' })
    )

    await new DefaultRuntimeProvisioner(
      baseDeps(root, {
        platform: 'win32',
        cache: { path: 'C:\\osp1234567890', lockKey: 'c:\\osp1234567890' },
        runArgv: async () => {
          expect(existsSync(legacyLeaf)).toBe(false)
        }
      })
    ).upgradeIfNeeded(() => {})

    expect(existsSync(legacyLeaf)).toBe(false)
  })

  it('also cleans the legacy cache when provisionR upgrades a materialized pre-marker R env', async () => {
    const root = makeRoot()
    const rPrefix = envPrefix(root, DEFAULT_R_ENV)
    touchBin(rBin(rPrefix))
    const legacyLeaf = join(
      root,
      'pkgs',
      'https',
      'host',
      'channel',
      'win-64',
      'legacy-r-package-1.0-0'
    )
    const deepFile = join(legacyLeaf, 'Library', 'a'.repeat(100), 'b'.repeat(100), 'file.hpp')
    mkdirSync(join(deepFile, '..'), { recursive: true })
    writeFileSync(deepFile, 'x')
    mkdirSync(join(legacyLeaf, 'info'), { recursive: true })
    writeFileSync(
      join(legacyLeaf, 'info', 'repodata_record.json'),
      JSON.stringify({ url: 'https://host/channel/win-64/legacy-r-package-1.0-0.conda' })
    )

    await new DefaultRuntimeProvisioner(
      baseDeps(root, {
        platform: 'win32',
        cache: { path: 'C:\\osp1234567890', lockKey: 'c:\\osp1234567890' },
        runArgv: async () => {
          expect(existsSync(legacyLeaf)).toBe(false)
        }
      })
    ).provisionR(() => {})

    expect(existsSync(legacyLeaf)).toBe(false)
  })
})

describe('repair', () => {
  it('deletes the python env + marker then re-provisions from scratch', async () => {
    const root = makeRoot()
    const stale = envPrefix(root, DEFAULT_PY_ENV)
    touchBin(join(stale, 'stale-file'))
    writeReadyMarker(root, DEFAULT_ENV_VERSION, 't1')
    await new DefaultRuntimeProvisioner(baseDeps(root)).repair('python', () => {})
    // The stale file is gone (dir was removed), a fresh python bin exists, marker re-stamped.
    expect(existsSync(join(stale, 'stale-file'))).toBe(false)
    expect(existsSync(pythonBin(stale))).toBe(true)
    expect(readReadyMarker(root)).toEqual(expectedPythonMarker('t2'))
  })

  it('repairs R without stamping the python marker', async () => {
    const root = makeRoot()
    await new DefaultRuntimeProvisioner(baseDeps(root)).repair('r', () => {})
    expect(existsSync(rBin(envPrefix(root, DEFAULT_R_ENV)))).toBe(true)
    expect(readReadyMarker(root)).toBeUndefined()
  })
})
