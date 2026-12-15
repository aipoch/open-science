import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { NotebookEnvironmentLock } from './contracts'
import {
  addRepairRequired,
  DEFAULT_ENV_VERSION,
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  envDirectoryName,
  envPrefix,
  importedEnvironmentLockMarkerPath,
  legacyDefaultEnvPrefix,
  logicalEnvNameFromDirectory,
  pkgsCache,
  pythonBin,
  rBin,
  rScriptBin,
  readRReadyMarker,
  readReadyMarker,
  readyMarkerPath,
  writeRReadyMarker,
  writeReadyMarker
} from './runtime-paths'
import {
  BASE_PYTHON_PACKAGES,
  BASE_R_PACKAGES,
  DEFAULT_MANAGED_VERSION,
  DEFAULT_PYTHON_SPEC,
  DEFAULT_R_SPEC,
  DefaultRuntimeProvisioner,
  type FetchedBundle,
  type ProvisionerDeps
} from './provisioner'
import { type ProvisionProgress } from './contracts'

import { CHILD_UNCONFIRMED } from './provisioner-runtime'
import type { InstallSpawn } from './package-manager'
import { envsLockDir } from './runtime-relocation'
import { serializeProvisioner } from './environment-operation-foundation'
import { EnvironmentLeaseManager } from './environment-lease-manager'

import { withExclusiveCacheLock, withSharedCacheLock } from './pkgs-cache-lock'
import { validateAndSeedPack } from './pack-content'
import { micromambaCacheLockKey } from './micromamba-cache'
import {
  operationJournalPath,
  readOperationChild,
  recordOperationChildSync,
  recordSpawnIntentSync,
  RuntimeOperationJournal,
  type RuntimeOperationRecord
} from './operation-journal'

const makeRoot = (): string => mkdtempSync(join(tmpdir(), 'os-prov-'))
const TEST_WINDOWS_PATH_BUDGET = { maxCacheRelativePath: 1, maxEnvRelativePath: 1 } as const
const RELOCATION_ARCHIVE = 'x-1.conda'
const RELOCATION_ARCHIVE_CONTENT = 'relocation archive'
const RELOCATION_ARCHIVE_MD5 = createHash('md5').update(RELOCATION_ARCHIVE_CONTENT).digest('hex')
const writeRelocationLock = (root: string, name: string): void => {
  mkdirSync(envsLockDir(root), { recursive: true })
  mkdirSync(pkgsCache(root), { recursive: true })
  writeFileSync(join(pkgsCache(root), RELOCATION_ARCHIVE), RELOCATION_ARCHIVE_CONTENT)
  writeFileSync(
    join(envsLockDir(root), `${name}.lock`),
    `@EXPLICIT\nhttps://conda.anaconda.org/conda-forge/noarch/${RELOCATION_ARCHIVE}#${RELOCATION_ARCHIVE_MD5}\n`
  )
}
const logicalNameForPrefix = (prefix: string): string =>
  logicalEnvNameFromDirectory(basename(prefix))
const expectedMarker = (name: string, preparedAt: string): Record<string, string | number> => ({
  defaultEnvVersion: DEFAULT_ENV_VERSION,
  preparedAt,
  ...(process.platform === 'win32' ? { prefixDirectory: envDirectoryName(name) } : {})
})

// Builds injected deps whose create "materializes" the interpreter file so verify passes.
const makeDeps = (root: string, overrides: Partial<ProvisionerDeps> = {}): ProvisionerDeps => {
  const created: string[] = []
  return {
    root,
    mm: '/mm',
    channel: 'conda-forge',
    fetchBundle: async (spec): Promise<FetchedBundle> => ({
      lockPath: join(root, `${spec.name}.lock`),
      pathBudget: TEST_WINDOWS_PATH_BUDGET
    }),
    runArgv: async (argv: string[]): Promise<void> => {
      // argv[3] is --prefix / -p value depending on form; find the prefix and drop a bin file.
      const pIdx = argv.findIndex((a) => a === '--prefix' || a === '-p')
      const prefix = argv[pIdx + 1]
      const platform = overrides.platform ?? process.platform
      const isPython = prefix === envPrefix(root, DEFAULT_PY_ENV, platform)
      const bin = isPython ? pythonBin(prefix, platform) : rBin(prefix, platform)
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'x')
      if (!isPython && platform === 'win32') writeFileSync(rScriptBin(prefix, platform), 'x')
      created.push(argv[1])
    },
    maintainCache: async () => undefined,
    cache: {
      path: pkgsCache(root),
      lockKey: micromambaCacheLockKey(pkgsCache(root))
    },
    verify: async (): Promise<void> => undefined,
    now: () => 't-now',
    ...overrides
  }
}

describe('destructive prefix operations with pending Notebook cleanup', () => {
  it.each(['repair', 'provision', 'upgrade'] as const)(
    'prevents %s from modifying an existing Python prefix while kernel cleanup is pending',
    async (action) => {
      const root = makeRoot()
      const prefix = envPrefix(root, DEFAULT_PY_ENV, process.platform)
      const bin = pythonBin(prefix, process.platform)
      mkdirSync(dirname(bin), { recursive: true })
      writeFileSync(bin, 'existing interpreter')
      if (action === 'upgrade') writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't')
      const runArgv = vi.fn()
      const verify = vi.fn().mockRejectedValue(new Error('invalid interpreter'))
      const provisioner = new DefaultRuntimeProvisioner(
        makeDeps(root, {
          hasUnreapedKernelProcesses: (name) => name === DEFAULT_PY_ENV,
          runArgv,
          verify
        })
      )

      const operation =
        action === 'repair'
          ? provisioner.repair('python', vi.fn(), { force: true })
          : action === 'provision'
            ? provisioner.provisionPython(vi.fn())
            : provisioner.upgradeIfNeeded(vi.fn())
      await expect(operation).rejects.toThrow(
        'Notebook processes using this environment could not be stopped.'
      )
      expect(readFileSync(bin, 'utf8')).toBe('existing interpreter')
      expect(runArgv).not.toHaveBeenCalled()
    }
  )

  it('allows verifying an existing prefix or creating a missing prefix', async () => {
    const existingRoot = makeRoot()
    const bin = pythonBin(
      envPrefix(existingRoot, DEFAULT_PY_ENV, process.platform),
      process.platform
    )
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, 'working interpreter')
    const existing = new DefaultRuntimeProvisioner(
      makeDeps(existingRoot, { hasUnreapedKernelProcesses: () => true })
    )
    await expect(existing.provisionPython(vi.fn())).resolves.toBeUndefined()
    expect(readFileSync(bin, 'utf8')).toBe('working interpreter')

    const freshRoot = makeRoot()
    const fresh = new DefaultRuntimeProvisioner(
      makeDeps(freshRoot, { hasUnreapedKernelProcesses: () => true })
    )
    await expect(fresh.provisionPython(vi.fn())).resolves.toBeUndefined()
    expect(
      existsSync(
        pythonBin(envPrefix(freshRoot, DEFAULT_PY_ENV, process.platform), process.platform)
      )
    ).toBe(true)
  })
})

describe('historical R prefixes containing spaces', () => {
  it.each(['darwin', 'linux'] as const)(
    'rejects R provisioning before fetching packages on %s',
    async (platform) => {
      const root = join(makeRoot(), 'Application Support', 'runtime')
      const fetchBundle = vi.fn(makeDeps(root).fetchBundle)
      const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { platform, fetchBundle }))
      await expect(provisioner.provisionR(() => {})).rejects.toThrow(/spaces.*Settings.*Storage/)
      expect(fetchBundle).not.toHaveBeenCalled()
      expect(readRReadyMarker(root)).toBeUndefined()
    }
  )

  it.each(['provision', 'repair'] as const)(
    'preserves the old R environment and bindings before %s',
    async (operation) => {
      const root = join(makeRoot(), 'Application Support', 'runtime')
      const prefix = envPrefix(root, DEFAULT_R_ENV, 'darwin')
      mkdirSync(join(prefix, 'bin'), { recursive: true })
      writeFileSync(rBin(prefix, 'darwin'), 'old R launcher')
      writeFileSync(join(prefix, 'user-package'), 'keep this package')
      const onStarting = vi.fn(async () => {})
      const clearPrefixBlock = vi.fn()
      const fetchBundle = vi.fn(makeDeps(root).fetchBundle)
      const provisioner = new DefaultRuntimeProvisioner(
        makeDeps(root, {
          platform: 'darwin',
          fetchBundle,
          clearPrefixBlock,
          verify: async () => {
            throw new Error('/etc/ldpaths: No such file or directory')
          }
        })
      )
      const result =
        operation === 'repair'
          ? provisioner.repair('r', () => {}, { force: true, onStarting })
          : provisioner.provisionR(() => {})
      await expect(result).rejects.toThrow(/spaces.*Settings.*Storage/)
      expect(readFileSync(join(prefix, 'user-package'), 'utf8')).toBe('keep this package')
      expect(onStarting).not.toHaveBeenCalled()
      expect(clearPrefixBlock).not.toHaveBeenCalled()
      expect(fetchBundle).not.toHaveBeenCalled()
    }
  )

  it('rejects named R creation before resolving a channel or running an installer', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    const channel = vi.fn(async () => 'conda-forge')
    const runArgv = vi.fn(makeDeps(root).runArgv)
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, { platform: 'darwin', channel, runArgv })
    )
    await expect(provisioner.createNamedEnvironment('analysis', 'r')).rejects.toThrow(/spaces/)
    expect(channel).not.toHaveBeenCalled()
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('keeps Python provisioning available at a historical spaced root', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { platform: 'darwin' }))
    await expect(provisioner.provisionPython(() => {})).resolves.toBeUndefined()
  })

  it('continues to provision R in spaced Windows roots', async () => {
    const root = join(makeRoot(), 'Test User', 'runtime')
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { platform: 'win32' }))
    await expect(provisioner.provisionR(() => {})).resolves.toBeUndefined()
    expect(readRReadyMarker(root)).toBeDefined()
  })

  it('rejects imported R environments before writing their restore files', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    const runArgv = vi.fn()
    const lock: NotebookEnvironmentLock = {
      schemaVersion: 1,
      format: 'environment-lock-bundle',
      kernelKind: 'r',
      environmentName: 'analysis',
      components: [
        {
          ecosystem: 'conda',
          format: 'conda-explicit-md5',
          resolution: 'locked',
          explicitLock: `@EXPLICIT\nhttps://repo.example.test/r-base-4.4.conda#${'0'.repeat(32)}\n`,
          packages: ['r-base']
        }
      ],
      untrackedPackages: []
    }
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, { platform: 'darwin', runArgv })
    )
    await expect(
      provisioner.createNamedEnvironmentFromLock('analysis', 'r', lock, 'b'.repeat(64))
    ).rejects.toThrow(/spaces/)
    expect(existsSync(join(root, 'imported-locks'))).toBe(false)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('keeps a named R relocation lock even when its interpreter has not been materialized', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    mkdirSync(envsLockDir(root), { recursive: true })
    const lockPath = join(envsLockDir(root), 'analysis.lock')
    const contents = `@EXPLICIT\nhttps://conda.anaconda.org/conda-forge/osx-arm64/r-base-4.4.conda#${'0'.repeat(32)}\n`
    writeFileSync(lockPath, contents)
    const progress = vi.fn()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { platform: 'darwin' }))
    await provisioner.restoreRelocatedEnvs(progress)
    expect(readFileSync(lockPath, 'utf8')).toBe(contents)
    expect(progress.mock.calls.some(([value]) => value.phase === 'restore')).toBe(false)
    expect(existsSync(envPrefix(root, 'analysis', 'darwin'))).toBe(false)
  })

  it('keeps an unreadable relocation entry without failing restoration at a spaced root', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    const lockPath = join(envsLockDir(root), 'analysis.lock')
    mkdirSync(lockPath, { recursive: true })
    const runArgv = vi.fn()
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, { platform: 'darwin', runArgv })
    )
    await expect(provisioner.restoreRelocatedEnvs(() => {})).resolves.toBeUndefined()
    expect(existsSync(lockPath)).toBe(true)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it.each(
    [DEFAULT_PY_ENV, DEFAULT_R_ENV, 'analysis'].flatMap((name) =>
      [false, true].map((materialized) => ({ name, materialized }))
    )
  )(
    'restores a mixed Python/R $name at a spaced root (materialized: $materialized)',
    async ({ name, materialized }) => {
      const root = join(makeRoot(), 'Application Support', 'runtime')
      const prefix = envPrefix(root, name, 'darwin')
      mkdirSync(envsLockDir(root), { recursive: true })
      mkdirSync(pkgsCache(root), { recursive: true })
      const packages = ['python-3.12.conda', 'r-base-4.4.conda']
      const lockPath = join(envsLockDir(root), `${name}.lock`)
      for (const archive of packages) {
        writeFileSync(join(pkgsCache(root), archive), RELOCATION_ARCHIVE_CONTENT)
      }
      writeFileSync(
        lockPath,
        '@EXPLICIT\n' +
          packages
            .map(
              (archive) =>
                `https://conda.anaconda.org/conda-forge/osx-arm64/${archive}#${RELOCATION_ARCHIVE_MD5}\n`
            )
            .join('')
      )
      const materialize = (): void => {
        mkdirSync(join(prefix, 'bin'), { recursive: true })
        writeFileSync(pythonBin(prefix, 'darwin'), 'python')
        writeFileSync(rBin(prefix, 'darwin'), 'R')
      }
      if (materialized) materialize()
      const runArgv = vi.fn(async () => materialize())
      const verify = vi.fn(async () => {})
      const provisioner = new DefaultRuntimeProvisioner(
        makeDeps(root, { platform: 'darwin', runArgv, verify })
      )
      await provisioner.restoreRelocatedEnvs(() => {})
      expect(verify).toHaveBeenCalledWith(pythonBin(prefix, 'darwin'), prefix)
      expect(runArgv).toHaveBeenCalledTimes(materialized ? 0 : 1)
      expect(existsSync(lockPath)).toBe(false)
      expect(readFileSync(pythonBin(prefix, 'darwin'), 'utf8')).toBe('python')
      // Restoring Python must not certify the R launcher that still cannot run in this path.
      if (name === DEFAULT_R_ENV) expect(readRReadyMarker(root)).toBeUndefined()
      if (name === DEFAULT_PY_ENV) expect(readReadyMarker(root)).toBeDefined()
    }
  )

  it('retains relocated R locks and old packages instead of retrying a destructive rebuild', async () => {
    const root = join(makeRoot(), 'Application Support', 'runtime')
    const prefix = envPrefix(root, DEFAULT_R_ENV, 'darwin')
    mkdirSync(join(prefix, 'bin'), { recursive: true })
    writeFileSync(rBin(prefix, 'darwin'), 'old R launcher')
    writeRelocationLock(root, DEFAULT_R_ENV)
    const runArgv = vi.fn(makeDeps(root).runArgv)
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'darwin',
        runArgv,
        verify: async () => {
          throw new Error('/etc/ldpaths: No such file or directory')
        }
      })
    )
    await provisioner.restoreRelocatedEnvs(() => {})
    expect(readFileSync(rBin(prefix, 'darwin'), 'utf8')).toBe('old R launcher')
    expect(existsSync(join(envsLockDir(root), `${DEFAULT_R_ENV}.lock`))).toBe(true)
    expect(runArgv).not.toHaveBeenCalled()
  })
})

describe('DefaultRuntimeProvisioner.provisionPython', () => {
  it('maintains the package cache under the materialize journal after fetching the runtime', async () => {
    const root = makeRoot()
    const cachePath = join(root, 'pkgs')
    const order: string[] = []
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    let operationId = ''
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'linux',
        // macOS may canonicalize the legacy lock key (/var -> /private/var) while preserving this path.
        cache: { path: cachePath, lockKey: 'selected-cache-key' },
        fetchBundle: async () => {
          order.push('fetch')
          return { lockPath: join(root, 'python.lock'), pathBudget: TEST_WINDOWS_PATH_BUDGET }
        },
        maintainCache: async (cache, onBeforeSpawn, onChild) => {
          expect(cache.path).toBe(cachePath)
          onBeforeSpawn()
          onChild(process.pid)
          await vi.waitFor(async () => {
            const [record] = await journal.pending()
            operationId = record.operationId
            expect(record).toMatchObject({ childPid: process.pid })
          })
          order.push('clean')
        },
        runArgv: async (argv) => {
          expect(readOperationChild(root, operationId)).toBeUndefined()
          const [record] = await journal.pending()
          expect(record).not.toHaveProperty('childPid')
          expect(record).not.toHaveProperty('childStartedAt')
          expect(record).not.toHaveProperty('childStartToken')
          order.push('create')
          const prefix = argv[argv.findIndex((a) => a === '--prefix' || a === '-p') + 1]
          const bin = pythonBin(prefix)
          mkdirSync(join(bin, '..'), { recursive: true })
          writeFileSync(bin, 'x')
        }
      })
    )

    await provisioner.provisionPython(() => undefined)

    // The second cleanup reclaims directories orphaned by the committed create, still journaled.
    expect(order).toEqual(['fetch', 'clean', 'create', 'clean'])
    expect(await journal.pending()).toEqual([])
    expect(readOperationChild(root, operationId)).toBeUndefined()
  })

  it('materializes python, stamps the marker, and emits monotonic progress ending at 1', async () => {
    const root = makeRoot()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    const events: ProvisionProgress[] = []
    await provisioner.provisionPython((p) => events.push(p))

    const marker = readReadyMarker(root)
    expect(marker).toEqual(expectedMarker(DEFAULT_PY_ENV, 't-now'))
    expect(events.at(-1)).toMatchObject({ phase: 'done', progress: 1 })
    const progresses = events.map((e) => e.progress)
    for (let i = 1; i < progresses.length; i++)
      expect(progresses[i]).toBeGreaterThanOrEqual(progresses[i - 1])
    for (const event of events) expect(event.event).toBeDefined()
    const status = provisioner.status()
    expect(status.pythonReady).toBe(true)
    expect(status.version).toBe(DEFAULT_ENV_VERSION)
    expect(status.provisioning).toBe(false)
  })

  it('advances create-phase progress while micromamba extracts (no stall at the floor)', async () => {
    // The create/extract phase reports nothing itself, so the bar must ease upward on a timer instead
    // of freezing at the floor. Inject the tick scheduler so we drive ticks deterministically (no real
    // wall-clock wait / interval-timing flakiness): capture the tick fn once the ticker is scheduled
    // (after the create's journal I/O), fire it a few times, and assert monotonic progress between the
    // floor and (never reaching) the ceiling.
    const root = makeRoot()
    let tick: (() => void) | undefined
    let markScheduled!: () => void
    const scheduled = new Promise<void>((resolve) => (markScheduled = resolve))
    let resolveCreate: (() => void) | undefined
    const deps = makeDeps(root, {
      scheduleTick: (onTick) => {
        tick = onTick
        markScheduled()
        return () => (tick = undefined)
      },
      runArgv: (argv: string[]) =>
        new Promise<void>((resolve) => {
          // Materialize the interpreter now so verify passes once we let the create resolve.
          const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
          const bin =
            logicalNameForPrefix(prefix) === DEFAULT_PY_ENV ? pythonBin(prefix) : rBin(prefix)
          mkdirSync(join(bin, '..'), { recursive: true })
          writeFileSync(bin, 'x')
          resolveCreate = resolve
        })
    })
    const events: ProvisionProgress[] = []
    const done = new DefaultRuntimeProvisioner(deps).provisionPython((p) => events.push(p))

    await scheduled // the ticker is registered (create is now mid-flight)
    tick?.()
    tick?.()
    tick?.()
    const createProgress = events
      .filter((event) => event.event?.code === 'environment-create')
      .map((e) => e.progress)
    // create-start floor + the three ticks above it, monotonic, never reaching the ceiling.
    expect(createProgress).toHaveLength(4)
    expect(createProgress[0]).toBeCloseTo(0.45)
    for (let i = 1; i < createProgress.length; i++)
      expect(createProgress[i]).toBeGreaterThan(createProgress[i - 1])
    expect(createProgress.at(-1)).toBeLessThan(0.88)

    resolveCreate?.()
    await done
    expect(events.at(-1)).toMatchObject({ phase: 'done', progress: 1 })
  })

  it('does not write the marker when create fails', async () => {
    const root = makeRoot()
    const deps = makeDeps(root, {
      runArgv: async () => {
        throw new Error('solve failed')
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    await expect(provisioner.provisionPython(() => {})).rejects.toThrow('solve failed')
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('does not write the marker when verify fails (arm64/ad-hoc break)', async () => {
    const root = makeRoot()
    const deps = makeDeps(root, {
      verify: async () => {
        throw new Error('bad CPU type')
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    await expect(provisioner.provisionPython(() => {})).rejects.toThrow('bad CPU type')
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('uses the offline lock form returned by fetchBundle', async () => {
    const root = makeRoot()
    const argvs: string[][] = []
    const lockPath = join(root, 'default-python.lock')
    const deps = makeDeps(root, {
      fetchBundle: async (): Promise<FetchedBundle> => ({
        lockPath,
        pathBudget: TEST_WINDOWS_PATH_BUDGET
      }),
      runArgv: async (argv) => {
        argvs.push(argv)
        const bin = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })
    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})
    expect(argvs[0]).toContain('--offline')
    expect(argvs[0]).toContain(lockPath)
  })

  it('combines verified relocation and pack archives in the selected Windows cache before offline create', async () => {
    const root = makeRoot()
    const packDir = join(root, 'packs', '1', 'win-64', 'python-3.12')
    const lockPath = join(packDir, 'python-3.12.lock')
    const packageFile = 'nomkl-1.0-h5ca1d4c_0.tar.bz2'
    const selectedCache = join(root, 'short-pkgs')
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => {
      mkdirSync(packDir, { recursive: true })
      writeFileSync(
        lockPath,
        `@EXPLICIT\nhttps://conda.anaconda.org/conda-forge/noarch/${packageFile}#0cc175b9c0f1b6a831c399e269772661\n`
      )
      writeFileSync(join(packDir, packageFile), 'a')
      await validateAndSeedPack(root, packDir, lockPath)
      rmSync(join(packDir, packageFile))
      writeFileSync(join(packDir, 'second.conda'), 'b')
      writeFileSync(join(pkgsCache(root), 'second.conda'), 'corrupt')
      writeFileSync(
        lockPath,
        'https://host/win-64/second.conda#92eb5ffee6ae2fec3ad71c777531578f\n',
        { flag: 'a' }
      )
      return {
        lockPath,
        pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 },
        packageSourceDir: packDir
      }
    })
    const runArgvImpl: ProvisionerDeps['runArgv'] = async (
      argv,
      _signal,
      _onChild,
      _onBeforeSpawn,
      cache
    ) => {
      expect(argv).toContain('--offline')
      expect(cache?.path).toBe(selectedCache)
      expect(readFileSync(join(selectedCache, 'second.conda'), 'utf8')).toBe('b')
      if (!existsSync(join(selectedCache, packageFile))) {
        throw new Error(
          `critical libmamba Download error (28) Timeout was reached ` +
            `[https://conda.anaconda.org/conda-forge/noarch/${packageFile}]`
        )
      }
      const prefix = argv[argv.indexOf('-p') + 1]
      const bin = pythonBin(prefix)
      mkdirSync(dirname(bin), { recursive: true })
      writeFileSync(bin, 'x')
    }
    const runArgv = vi.fn(runArgvImpl)
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: selectedCache, lockKey: selectedCache },
        fetchBundle,
        runArgv
      })
    )

    await expect(provisioner.provisionPython(() => {})).resolves.toBeUndefined()
    expect(runArgv).toHaveBeenCalledOnce()
  })

  it('enforces fetched pack cache and environment budgets before micromamba runs', async () => {
    const root = makeRoot()
    const runArgv = vi.fn(async () => undefined)
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: 'C:\\osp-cache', lockKey: 'c:\\osp-cache' },
        fetchBundle: async (): Promise<FetchedBundle> => ({
          lockPath: join(root, 'python.lock'),
          pathBudget: { maxCacheRelativePath: 300, maxEnvRelativePath: 10 }
        }),
        runArgv
      })
    )

    const failure = provisioner.provisionPython(() => {})
    await expect(failure).rejects.toThrow(/path budget[^]*shorter data-root/i)
    await expect(failure).rejects.not.toThrow(/LongPathsEnabled|administrator/i)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('cancel() aborts an in-flight create via the signal threaded into runArgv', async () => {
    const root = makeRoot()
    let seenSignal: AbortSignal | undefined
    // runArgv resolves/rejects based on the injected signal, mimicking execFile's abort behavior.
    const deps = makeDeps(root, {
      runArgv: (_argv, signal) =>
        new Promise<void>((_resolve, reject) => {
          seenSignal = signal
          signal?.addEventListener('abort', () => reject(new Error('Runtime setup cancelled.')))
        })
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    const run = provisioner.provisionPython(() => {})
    // Wait until provisionPython (after fetchBundle) reaches the create call and wires the signal.
    await vi.waitFor(() => expect(seenSignal).toBeDefined())
    provisioner.cancel()
    await expect(run).rejects.toThrow(/cancelled/i)
  })

  it('cancel() aborts in-flight cache maintenance before create', async () => {
    const root = makeRoot()
    const cachePath = join(root, 'pkgs')
    let seenSignal: AbortSignal | undefined
    let releaseMaintenance: (() => void) | undefined
    const deps = makeDeps(root, {
      platform: 'linux',
      cache: { path: cachePath, lockKey: 'selected-cache-key' },
      maintainCache: (_cache, _onBeforeSpawn, _onChild, signal?: AbortSignal) => {
        seenSignal = signal
        return new Promise<void>((resolve, reject) => {
          releaseMaintenance = resolve
          signal?.addEventListener('abort', () => reject(signal.reason))
        })
      },
      runArgv: async (_argv, signal) => {
        if (signal?.aborted) throw signal.reason
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    const run = provisioner.provisionPython(() => {})
    await vi.waitFor(() => expect(releaseMaintenance).toBeDefined())

    provisioner.cancel()
    if (!seenSignal) releaseMaintenance?.()

    await expect(run).rejects.toThrow(/cancelled/i)
    expect(seenSignal).toBeDefined()
    expect(seenSignal?.aborted).toBe(true)
  })

  it('cancel(runningLang) aborts that run', async () => {
    const root = makeRoot()
    let seenSignal: AbortSignal | undefined
    const deps = makeDeps(root, {
      runArgv: (_argv, signal) =>
        new Promise<void>((_resolve, reject) => {
          seenSignal = signal
          signal?.addEventListener('abort', () => reject(new Error('Runtime setup cancelled.')))
        })
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    const run = provisioner.provisionPython(() => {})
    await vi.waitFor(() => expect(seenSignal).toBeDefined())
    provisioner.cancel('python') // targets the running language explicitly
    await expect(run).rejects.toThrow(/cancelled/i)
  })

  it('cancel(otherLang) does NOT abort the running language (the R-cancels-Python bug)', async () => {
    const root = makeRoot()
    let resolveCreate: (() => void) | undefined
    let seenSignal: AbortSignal | undefined
    const deps = makeDeps(root, {
      runArgv: (argv, signal) =>
        new Promise<void>((resolve) => {
          seenSignal = signal
          const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
          const bin = pythonBin(prefix)
          mkdirSync(join(bin, '..'), { recursive: true })
          writeFileSync(bin, 'x')
          resolveCreate = resolve
        })
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    const py = provisioner.provisionPython(() => {})
    await vi.waitFor(() => expect(seenSignal).toBeDefined()) // python create in flight
    // Cancelling R while Python runs must NOT abort Python's signal.
    provisioner.cancel('r')
    expect(seenSignal?.aborted).toBe(false)
    resolveCreate?.() // let python finish normally
    await expect(py).resolves.toBeUndefined()
    expect(provisioner.status().pythonReady).toBe(true)
  })

  it('PRIMITIVE: cancel(lang) arms a one-shot skip consumed by that language’s next run', async () => {
    // This is the low-level provisioner primitive: it can't see the run queue, so it always arms a
    // skip for a not-running language. The "No-op when idle" contract (don't cancel an UNQUEUED future
    // run) is enforced one layer up by serializeProvisioner — see env-ipc.test.ts, which drives a real
    // queue. Here we only pin the primitive: the arm is one-shot (consumed once), so a later run works.
    const root = makeRoot()
    const runArgv = vi.fn(async () => undefined)
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { runArgv }))
    provisioner.cancel('r')
    await expect(provisioner.provisionR(() => {})).rejects.toThrow(/cancelled/i)
    expect(runArgv).not.toHaveBeenCalled()
    // The skip flag was consumed — a subsequent R provision runs normally.
    await expect(provisioner.provisionR(() => {})).resolves.toBeUndefined()
    expect(runArgv).toHaveBeenCalledOnce()
  })

  it('rebuilds a half-built prefix with conda-meta but no interpreter (Windows Retry wedge, 3.2)', async () => {
    // A cancelled/crashed create can leave <prefix>/conda-meta with no interpreter. The old cleanup
    // returned early on conda-meta, so every Retry re-ran `create -p` on the half-built prefix and
    // failed forever. Assert the stale prefix is cleared before create and the env ends up materialized.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    mkdirSync(join(prefix, 'conda-meta'), { recursive: true }) // conda-meta but no python bin
    let condaMetaAtCreate: boolean | undefined
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        // The half-built prefix must have been removed before micromamba runs (not wedge it).
        condaMetaAtCreate = existsSync(join(p, 'conda-meta'))
        const bin = pythonBin(p)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })
    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})
    expect(condaMetaAtCreate).toBe(false) // cleared before create
    expect(existsSync(pythonBin(prefix))).toBe(true) // rebuilt successfully
  })

  it('removes an invalid partial env and rebuilds it from the verified bundle on retry', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'partial')
    writeFileSync(join(prefix, 'stale-file'), 'stale')
    let verifyCalls = 0
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'python-3.12.lock'),
      pathBudget: TEST_WINDOWS_PATH_BUDGET
    }))
    const runArgv = vi.fn(async () => {
      expect(existsSync(join(prefix, 'stale-file'))).toBe(false)
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'rebuilt')
    })
    const deps = makeDeps(root, {
      fetchBundle,
      runArgv,
      verify: async () => {
        verifyCalls += 1
        if (verifyCalls === 1) throw new Error('partial environment')
      }
    })

    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})

    expect(fetchBundle).toHaveBeenCalledOnce()
    expect(fetchBundle).toHaveBeenCalledWith(
      DEFAULT_PYTHON_SPEC,
      3,
      expect.any(Function),
      expect.anything()
    )
    expect(runArgv).toHaveBeenCalledOnce()
    expect(readReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
  })

  it('wipes the pkgs cache and re-seeds on a corrupt-cache create failure, then succeeds', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    // Seed a corrupt-looking pkgs cache (as a prior interrupted extract would leave behind).
    mkdirSync(join(pkgsCache(root), 'leftover-pkg'), { recursive: true })
    writeFileSync(join(pkgsCache(root), 'leftover-pkg', 'partial'), 'x')

    let creates = 0
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'python-3.12.lock'),
      pathBudget: TEST_WINDOWS_PATH_BUDGET
    }))
    const runArgv = vi.fn(async () => {
      creates += 1
      // First create fails with micromamba's corrupt-cache signature; the retry (after the cache wipe)
      // sees a clean pkgs cache and materializes the interpreter.
      if (creates === 1) {
        throw new Error(
          'Found incorrect downloads. Aborting (remove_all: The directory is not empty.)'
        )
      }
      expect(existsSync(join(pkgsCache(root), 'leftover-pkg'))).toBe(false) // incomplete extract removed
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const deps = makeDeps(root, { fetchBundle, runArgv })

    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})

    expect(creates).toBe(2)
    expect(fetchBundle).toHaveBeenCalledTimes(2) // re-seeded after the repair
    expect(existsSync(bin)).toBe(true)
    expect(readReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
  })

  it('repairs an extracted package with an empty index after micromamba reports invalid JSON', async () => {
    const root = makeRoot()
    const cache = pkgsCache(root)
    const corruptPackage = join(cache, 'python-3.12.0-h123_0')
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(corruptPackage, 'info'), { recursive: true })
    writeFileSync(join(corruptPackage, 'info', 'repodata_record.json'), '{}')
    writeFileSync(join(corruptPackage, 'info', 'index.json'), '')

    let creates = 0
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'python-3.12.lock'),
      pathBudget: TEST_WINDOWS_PATH_BUDGET
    }))
    const runArgv = vi.fn(async () => {
      creates += 1
      if (creates === 1) {
        throw new Error(
          'libmamba Error when extracting package: [json.exception.parse_error.101] ' +
            'parse error at line 1, column 1: attempting to parse an empty input; ' +
            'critical libmamba Found incorrect downloads. Aborting'
        )
      }
      expect(existsSync(corruptPackage)).toBe(false)
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'ok')
    })

    await new DefaultRuntimeProvisioner(makeDeps(root, { fetchBundle, runArgv })).provisionPython(
      () => {}
    )

    expect(creates).toBe(2)
    expect(fetchBundle).toHaveBeenCalledTimes(2)
    expect(existsSync(bin)).toBe(true)
  })

  it('repairs and retries after a Windows native access violation leaves an incomplete cache', async () => {
    const root = makeRoot()
    const cache = pkgsCache(root)
    const prefix = envPrefix(root, DEFAULT_PY_ENV, 'win32')
    const bin = pythonBin(prefix, 'win32')
    mkdirSync(join(cache, 'interrupted-pkg'), { recursive: true })
    writeFileSync(join(cache, 'interrupted-pkg', 'partial'), 'x')

    let creates = 0
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'python-3.12.lock'),
      pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
    }))
    const runArgv = vi.fn(async () => {
      creates += 1
      if (creates === 1) {
        mkdirSync(join(prefix, 'conda-meta'), { recursive: true })
        mkdirSync(dirname(bin), { recursive: true })
        writeFileSync(bin, 'partial')
        throw Object.assign(new Error('micromamba failed (exit 3221225477; mm create)'), {
          code: 'MICROMAMBA_EXIT',
          data: { argv: ['mm', 'create'], exitCode: 3221225477 }
        })
      }
      expect(existsSync(prefix)).toBe(false)
      expect(existsSync(join(cache, 'interrupted-pkg'))).toBe(false)
      mkdirSync(dirname(bin), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const events: ProvisionProgress[] = []
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: cache, lockKey: cache },
        fetchBundle,
        runArgv
      })
    )

    await provisioner.provisionPython((event) => events.push(event))

    expect(creates).toBe(2)
    expect(fetchBundle).toHaveBeenCalledTimes(2)
    expect(events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ code: expect.stringMatching(/^repairing-/) })
      })
    )
  })

  it('repairs an access violation from the short-cache MAX_PATH retry', async () => {
    const root = makeRoot()
    const cache = pkgsCache(root)
    const prefix = envPrefix(root, DEFAULT_PY_ENV, 'win32')
    const bin = pythonBin(prefix, 'win32')
    const leaf = 'broken-package-1.0-0'
    const packageDir = join(cache, 'https', 'host', 'channel', 'noarch', leaf)
    const missing = join(packageDir, 'Library', 'x'.repeat(280))
    mkdirSync(packageDir, { recursive: true })

    let creates = 0
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'python-3.12.lock'),
      pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
    }))
    const runArgv = vi.fn(async () => {
      creates += 1
      if (creates === 1) {
        throw new Error(
          `Invalid package cache, file '${missing}' is missing for '${leaf}.conda'; Package cache error`
        )
      }
      if (creates === 2) {
        mkdirSync(join(prefix, 'conda-meta'), { recursive: true })
        mkdirSync(dirname(bin), { recursive: true })
        writeFileSync(bin, 'partial')
        throw Object.assign(new Error('micromamba failed (exit 3221225477; mm create)'), {
          code: 'MICROMAMBA_EXIT',
          data: { argv: ['mm', 'create'], exitCode: 3221225477 }
        })
      }
      expect(existsSync(prefix)).toBe(false)
      mkdirSync(dirname(bin), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: cache, lockKey: cache },
        fetchBundle,
        runArgv
      })
    )

    await provisioner.provisionPython(() => {})

    expect(creates).toBe(3)
    expect(fetchBundle).toHaveBeenCalledTimes(2)
  })

  it('re-arms the spawn intent before EACH create attempt (incl. the cache-repair retry)', async () => {
    // A single materialize can spawn twice (create, then retry after a cache repair). The intent must be
    // re-armed before EACH spawn — writing it once per op would leave the first spawn's exited PID in
    // the sidecar while the retry runs, and recovery would reconcile under the live retry child.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(pkgsCache(root), 'leftover-pkg'), { recursive: true })
    writeFileSync(join(pkgsCache(root), 'leftover-pkg', 'partial'), 'x')
    let creates = 0
    let intents = 0
    const runArgv = vi.fn(async (_argv, _signal, _onChild, onBeforeSpawn) => {
      onBeforeSpawn?.() // real runMicromamba re-arms the intent here, before spawning
      intents += 1
      creates += 1
      if (creates === 1) {
        throw new Error(
          'Found incorrect downloads. Aborting (remove_all: The directory is not empty.)'
        )
      }
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const deps = makeDeps(root, {
      fetchBundle: async () => ({
        lockPath: join(root, 'python-3.12.lock'),
        pathBudget: TEST_WINDOWS_PATH_BUDGET
      }),
      runArgv
    })

    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})

    expect(creates).toBe(2)
    expect(intents).toBe(2) // intent re-armed before BOTH spawns, not once per op
  })

  it('repairs surgically: keeps complete packages + tarballs, removes only the incomplete extract', async () => {
    const root = makeRoot()
    const cache = pkgsCache(root)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    // A COMPLETE extracted package has micromamba's repodata marker — another env depends on it; must survive.
    mkdirSync(join(cache, 'good-pkg', 'info'), { recursive: true })
    writeFileSync(join(cache, 'good-pkg', 'info', 'repodata_record.json'), '{}')
    writeFileSync(join(cache, 'good-pkg', 'info', 'index.json'), '{}')
    // A downloaded TARBALL — offline-rebuild material for other envs; must survive.
    writeFileSync(join(cache, 'numpy-1.26.conda'), 'tarball')
    // An INCOMPLETE extraction (no repodata_record.json) — the corrupt one; must be removed.
    mkdirSync(join(cache, 'bad-pkg'), { recursive: true })
    writeFileSync(join(cache, 'bad-pkg', 'partial'), 'x')

    let creates = 0
    const runArgv = vi.fn(async () => {
      creates += 1
      if (creates === 1) throw new Error('error when extracting package (remove_all: not empty)')
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const deps = makeDeps(root, {
      fetchBundle: vi.fn(async (): Promise<FetchedBundle> => ({
        lockPath: join(root, 'p.lock'),
        pathBudget: TEST_WINDOWS_PATH_BUDGET
      })),
      runArgv
    })

    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})

    expect(creates).toBe(2)
    expect(existsSync(join(cache, 'bad-pkg'))).toBe(false) // incomplete extract removed
    expect(existsSync(join(cache, 'good-pkg', 'info', 'repodata_record.json'))).toBe(true) // complete kept
    expect(existsSync(join(cache, 'numpy-1.26.conda'))).toBe(true) // tarball kept
  })

  it('does not repair or retry on a non-cache create error (surfaces it once)', async () => {
    const root = makeRoot()
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'p.lock'),
      pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
    }))
    const runArgv = vi.fn(async () => {
      throw new Error('CondaHTTPError: connection failed') // not a corrupt-cache signature
    })
    const deps = makeDeps(root, { fetchBundle, runArgv })

    await expect(new DefaultRuntimeProvisioner(deps).provisionPython(() => {})).rejects.toThrow(
      /connection failed/
    )
    expect(runArgv).toHaveBeenCalledOnce() // no retry
    expect(fetchBundle).toHaveBeenCalledOnce() // no re-seed
  })

  it('does not retry a corrupt-cache error once the provision was cancelled', async () => {
    const root = makeRoot()
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        fetchBundle: vi.fn(async (): Promise<FetchedBundle> => ({
          lockPath: join(root, 'p.lock'),
          pathBudget: TEST_WINDOWS_PATH_BUDGET
        })),
        runArgv: vi.fn(async function firstCreate() {
          // Simulate the user cancelling right as the create fails with a cache signature: the abort
          // flag is set, so recovery must NOT kick in.
          provisioner.cancel()
          throw new Error('error when extracting package (remove_all: not empty)')
        })
      })
    )

    await expect(provisioner.provisionPython(() => {})).rejects.toThrow(/extracting package/)
  })

  it('recovers an existing Windows MAX_PATH cache leaf once, then retries without reseeding', async () => {
    const root = makeRoot()
    const cache = pkgsCache(root)
    const leaf = 'libstdcxx-devel_win-64-15.2.0-h0a72980_119'
    const packageDir = join(cache, 'https', 'conda.anaconda.org', 'conda-forge', 'noarch', leaf)
    mkdirSync(packageDir, { recursive: true })
    const missing = join(packageDir, 'Library', 'x'.repeat(280))
    let creates = 0
    const fetchBundle = vi.fn(async (): Promise<FetchedBundle> => ({
      lockPath: join(root, 'p.lock'),
      pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
    }))
    const runArgv = vi.fn(async () => {
      creates += 1
      if (creates === 1) {
        throw new Error(
          `Invalid package cache, file '${missing}' is missing\n` +
            `Cannot find a valid extracted directory cache for '${leaf}.conda'\n` +
            'critical Package cache error.'
        )
      }
      const bin = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: cache, lockKey: cache },
        fetchBundle,
        runArgv
      })
    )

    await provisioner.provisionPython(() => {})

    expect(creates).toBe(2)
    expect(fetchBundle).toHaveBeenCalledOnce()
    expect(existsSync(packageDir)).toBe(false)
  })

  it('proactively clears an over-budget legacy URL-cache leaf before fresh materialization', async () => {
    const root = makeRoot()
    const legacyLeaf = join(
      pkgsCache(root),
      'https',
      'host',
      'channel',
      'win-64',
      'legacy-deep-package-1.0-0'
    )
    const deepFile = join(legacyLeaf, 'Library', 'a'.repeat(100), 'b'.repeat(100), 'file.hpp')
    mkdirSync(join(deepFile, '..'), { recursive: true })
    writeFileSync(deepFile, 'x')
    mkdirSync(join(legacyLeaf, 'info'), { recursive: true })
    writeFileSync(
      join(legacyLeaf, 'info', 'repodata_record.json'),
      JSON.stringify({ url: 'https://host/channel/win-64/legacy-deep-package-1.0-0.conda' })
    )
    writeFileSync(join(legacyLeaf, 'info', 'index.json'), '{}')
    const runArgv = vi.fn(async () => {
      expect(existsSync(legacyLeaf)).toBe(false)
      const bin = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'ok')
    })
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: 'C:\\osp1234567890', lockKey: 'c:\\osp1234567890' },
        fetchBundle: async (): Promise<FetchedBundle> => ({
          lockPath: join(root, 'p.lock'),
          pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
        }),
        runArgv
      })
    )

    await provisioner.provisionPython(() => {})

    expect(runArgv).toHaveBeenCalledOnce()
    expect(existsSync(legacyLeaf)).toBe(false)
  })

  it.each(['legacy', 'selected'] as const)(
    'locks proactive cleanup against the %s physical cache identity',
    async (heldCache) => {
      const root = makeRoot()
      const shortCache = { path: 'C:\\osp1234567890', lockKey: 'c:\\osp1234567890' }
      const heldKey =
        heldCache === 'legacy'
          ? micromambaCacheLockKey(pkgsCache(root), { platform: 'win32' })
          : shortCache.lockKey
      const legacyLeaf = join(
        pkgsCache(root),
        'https',
        'host',
        'channel',
        'win-64',
        'legacy-deep-package-1.0-0'
      )
      const deepFile = join(legacyLeaf, 'Library', 'a'.repeat(100), 'b'.repeat(100), 'file.hpp')
      mkdirSync(join(deepFile, '..'), { recursive: true })
      writeFileSync(deepFile, 'x')
      mkdirSync(join(legacyLeaf, 'info'), { recursive: true })
      writeFileSync(
        join(legacyLeaf, 'info', 'repodata_record.json'),
        JSON.stringify({ url: 'https://host/channel/win-64/legacy-deep-package-1.0-0.conda' })
      )
      let releaseCache!: () => void
      let cacheHeld!: () => void
      const release = new Promise<void>((resolve) => {
        releaseCache = resolve
      })
      const held = new Promise<void>((resolve) => {
        cacheHeld = resolve
      })
      const reader = withSharedCacheLock(heldKey, async () => {
        cacheHeld()
        await release
      })
      await held
      const runArgv = vi.fn(async () => {
        const bin = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'ok')
      })
      const provisioning = new DefaultRuntimeProvisioner(
        makeDeps(root, {
          platform: 'win32',
          cache: shortCache,
          fetchBundle: async (): Promise<FetchedBundle> => ({
            lockPath: join(root, 'p.lock'),
            pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
          }),
          runArgv
        })
      ).provisionPython(() => {})

      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(existsSync(legacyLeaf)).toBe(true)
      expect(runArgv).not.toHaveBeenCalled()
      releaseCache()
      await Promise.all([reader, provisioning])
      expect(existsSync(legacyLeaf)).toBe(false)
      expect(runArgv).toHaveBeenCalledOnce()
    }
  )

  it('preserves original and retry diagnostics when bounded MAX_PATH recovery fails', async () => {
    const root = makeRoot()
    const cache = pkgsCache(root)
    const leaf = 'broken-package-1.0-0'
    const packageDir = join(cache, 'https', 'host', 'channel', 'noarch', leaf)
    mkdirSync(packageDir, { recursive: true })
    const missing = join(packageDir, 'Library', 'x'.repeat(280))
    let creates = 0
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: cache, lockKey: cache },
        fetchBundle: async (): Promise<FetchedBundle> => ({
          lockPath: join(root, 'p.lock'),
          pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
        }),
        runArgv: async () => {
          creates += 1
          if (creates === 1) {
            throw new Error(
              `Invalid package cache, file '${missing}' is missing for '${leaf}.conda'; Package cache error`
            )
          }
          throw new Error('retry failed due to a different disk error')
        }
      })
    )

    const failure = provisioner.provisionPython(() => {})
    await expect(failure).rejects.toThrow(
      /Original failure:[^]*Invalid package cache[^]*Retry failure:[^]*different disk error/
    )
    await expect(failure).rejects.toThrow(/short Windows package cache[^]*Repair/i)
    await expect(failure).rejects.not.toThrow(/LongPathsEnabled|administrator/i)
    expect(creates).toBe(2)
  })

  it('retains BOTH full micromamba tails on MaxPathRetryError.data when the errors are runMicromamba-style', async () => {
    // runMicromamba now caps Error.message to a short excerpt and keeps the full tails on error.data.
    // The MAX_PATH retry wrapper composes its message from the two short .message excerpts, so without
    // capturing error.data it would lose both full outputs — the exact post-mortem this PR preserves.
    const root = makeRoot()
    const cache = pkgsCache(root)
    const leaf = 'broken-package-1.0-0'
    const packageDir = join(cache, 'https', 'host', 'channel', 'noarch', leaf)
    mkdirSync(packageDir, { recursive: true })
    const missing = join(packageDir, 'Library', 'x'.repeat(280))
    let creates = 0
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        platform: 'win32',
        cache: { path: cache, lockKey: cache },
        fetchBundle: async (): Promise<FetchedBundle> => ({
          lockPath: join(root, 'p.lock'),
          pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
        }),
        runArgv: async () => {
          creates += 1
          // Both spawns fail runMicromamba-style: short message excerpt, full tail only on `data`.
          const stderrTail =
            creates === 1
              ? `Invalid package cache, file '${missing}' is missing for '${leaf}.conda'; Package cache error`
              : 'ORIGINAL_FULL_TAIL_MARKER: a different disk error with lots of detail'
          throw Object.assign(new Error(`micromamba failed (exit 1; mm create): …short-excerpt`), {
            code: 'MICROMAMBA_EXIT',
            data: { argv: ['mm', 'create'], exitCode: 1, stderrTail }
          })
        }
      })
    )

    const failure = provisioner.provisionPython(() => {}).catch((error: unknown) => error)
    const error = (await failure) as Error & {
      data?: { originalDiagnostics?: string; retryDiagnostics?: string }
    }
    expect(error.name).toBe('MaxPathRetryError')
    // The full tails of BOTH the original failure and the retry survive on the structured data.
    expect(error.data?.originalDiagnostics).toContain('Invalid package cache')
    expect(error.data?.originalDiagnostics).toContain(missing)
    expect(error.data?.retryDiagnostics).toContain('ORIGINAL_FULL_TAIL_MARKER')
    expect(creates).toBe(2)
  })

  it('wires the spawned micromamba child pid into the materialize journal, then clears it on completion', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    // Snapshot the journal exactly while the child is "alive": inside runArgv, after onChild fires,
    // read operation-journal.json from disk — the same on-disk record startup recovery would reconcile.
    let recordDuringCreate: RuntimeOperationRecord | undefined
    const deps = makeDeps(root, {
      runArgv: async (_argv, _signal, onChild) => {
        // Mimic runMicromamba reporting its spawned child's pid.
        onChild?.(4242)
        // The provisioner's onChild does a fire-and-forget journal.update, so poll the on-disk journal
        // until the pid lands (still "during" the create, before we materialize the bin below).
        const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
        await vi.waitFor(async () => {
          const found = (await journal.pending()).find((r) => r.kind === 'materialize')
          expect(found?.childPid).toBe(4242)
          recordDuringCreate = found
        })
        // Still materialize the interpreter bin so verify() passes and materialize reaches complete().
        const bin = pythonBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })

    await new DefaultRuntimeProvisioner(deps).provisionPython(() => {})

    // During the create the journal held the materialize record with the child pid threaded in.
    expect(recordDuringCreate).toMatchObject({
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      targetPath: prefix,
      childPid: 4242
    })
    // journal.complete() cleared the entry once the prefix settled — nothing left in flight.
    const after = await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()
    expect(after).toEqual([])
  })
})

describe('DefaultRuntimeProvisioner Windows default-prefix compatibility', () => {
  it.each(['', 'x64'])(
    'verifies the installed R executable in %s on the first provisioning attempt',
    async (layout) => {
      const root = makeRoot()
      const prefix = envPrefix(root, DEFAULT_R_ENV, 'win32')
      const executable = join(prefix, 'Lib', 'R', 'bin', layout, 'R.exe')
      const verify = vi.fn(async (bin: string) => {
        readFileSync(bin)
      })
      try {
        const provisioner = new DefaultRuntimeProvisioner(
          makeDeps(root, {
            platform: 'win32',
            runArgv: async () => {
              mkdirSync(dirname(executable), { recursive: true })
              writeFileSync(executable, 'fixture')
              writeFileSync(join(dirname(executable), 'Rscript.exe'), 'fixture')
            },
            verify
          })
        )
        await expect(provisioner.provisionR(() => {})).resolves.toBeUndefined()
        expect(verify).toHaveBeenCalledWith(executable, prefix)
        expect(readRReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  )

  it('preserves packages in a valid legacy x64-only R prefix during provisioning', async () => {
    const root = makeRoot()
    const legacy = legacyDefaultEnvPrefix(root, DEFAULT_R_ENV)
    const executable = join(legacy, 'Lib', 'R', 'bin', 'x64', 'R.exe')
    const userPackage = join(legacy, 'Lib', 'R', 'library', 'user-package', 'DESCRIPTION')
    mkdirSync(dirname(executable), { recursive: true })
    writeFileSync(executable, 'fixture')
    writeFileSync(join(dirname(executable), 'Rscript.exe'), 'fixture')
    mkdirSync(dirname(userPackage), { recursive: true })
    writeFileSync(userPackage, 'Package: user-package\nVersion: 1.0\n')
    mkdirSync(join(root, 'envs', '.r'), { recursive: true })
    writeRReadyMarker(root, DEFAULT_ENV_VERSION, 'legacy-ready')
    try {
      await new DefaultRuntimeProvisioner(makeDeps(root, { platform: 'win32' })).provisionR(
        () => {}
      )

      expect(existsSync(userPackage)).toBe(true)
      expect(readFileSync(userPackage, 'utf8')).toContain('Package: user-package')
      expect(envPrefix(root, DEFAULT_R_ENV, 'win32')).toBe(legacy)
      expect(readRReadyMarker(root)?.prefixDirectory).toBe(DEFAULT_R_ENV)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps a committed legacy default beside a partial short prefix', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const root = makeRoot()
    try {
      const legacy = legacyDefaultEnvPrefix(root, DEFAULT_PY_ENV)
      mkdirSync(dirname(pythonBin(legacy)), { recursive: true })
      writeFileSync(pythonBin(legacy), 'legacy')
      const short = join(root, 'envs', '.p')
      mkdirSync(short, { recursive: true })
      writeReadyMarker(root, DEFAULT_ENV_VERSION, 'legacy-ready')
      const runArgv = vi.fn(async () => undefined)

      await new DefaultRuntimeProvisioner(
        makeDeps(root, { platform: 'win32', runArgv })
      ).provisionPython(() => {})

      expect(envPrefix(root, DEFAULT_PY_ENV, 'win32')).toBe(legacy)
      expect(existsSync(pythonBin(legacy))).toBe(true)
      expect(existsSync(short)).toBe(true)
      expect(runArgv).not.toHaveBeenCalled()
      expect(readReadyMarker(root)).toMatchObject({
        defaultEnvVersion: DEFAULT_ENV_VERSION,
        prefixDirectory: DEFAULT_PY_ENV
      })
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('keeps a materialized legacy R prefix beside a partial short prefix', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const root = makeRoot()
    try {
      const legacy = legacyDefaultEnvPrefix(root, DEFAULT_R_ENV)
      mkdirSync(dirname(rBin(legacy)), { recursive: true })
      writeFileSync(rBin(legacy), 'legacy')
      writeFileSync(rScriptBin(legacy), 'legacy')
      const short = join(root, 'envs', '.r')
      mkdirSync(short, { recursive: true })
      writeRReadyMarker(root, DEFAULT_ENV_VERSION, 'legacy-ready')
      const runArgv = vi.fn(async () => undefined)

      await new DefaultRuntimeProvisioner(
        makeDeps(root, { platform: 'win32', runArgv })
      ).provisionR(() => {})

      expect(envPrefix(root, DEFAULT_R_ENV, 'win32')).toBe(legacy)
      expect(existsSync(rBin(legacy))).toBe(true)
      expect(existsSync(short)).toBe(true)
      expect(runArgv).not.toHaveBeenCalled()
      expect(readRReadyMarker(root)).toMatchObject({
        defaultEnvVersion: DEFAULT_ENV_VERSION,
        prefixDirectory: DEFAULT_R_ENV
      })
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('removes legacy residue only when the ready marker commits the short prefix', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const root = makeRoot()
    try {
      const short = join(root, 'envs', '.p')
      mkdirSync(dirname(pythonBin(short)), { recursive: true })
      writeFileSync(pythonBin(short), 'short')
      const legacy = legacyDefaultEnvPrefix(root, DEFAULT_PY_ENV)
      mkdirSync(dirname(pythonBin(legacy)), { recursive: true })
      writeFileSync(pythonBin(legacy), 'legacy')
      writeReadyMarker(root, DEFAULT_ENV_VERSION, 'short-ready', '.p')
      const runArgv = vi.fn(async () => undefined)

      await new DefaultRuntimeProvisioner(
        makeDeps(root, { platform: 'win32', runArgv })
      ).provisionPython(() => {})

      expect(envPrefix(root, DEFAULT_PY_ENV, 'win32')).toBe(short)
      expect(existsSync(pythonBin(short))).toBe(true)
      expect(existsSync(legacy)).toBe(false)
      expect(runArgv).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('rebuilds an uncommitted legacy failure at the short prefix before removing the residue', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const root = makeRoot()
    try {
      const legacy = legacyDefaultEnvPrefix(root, DEFAULT_PY_ENV)
      mkdirSync(dirname(pythonBin(legacy)), { recursive: true })
      writeFileSync(pythonBin(legacy), 'legacy')
      const short = envPrefix(root, DEFAULT_PY_ENV, 'win32')

      await new DefaultRuntimeProvisioner(
        makeDeps(root, {
          platform: 'win32',
          cache: { path: 'C:\\osp-cache', lockKey: 'c:\\osp-cache' }
        })
      ).provisionPython(() => {})

      expect(existsSync(pythonBin(short))).toBe(true)
      expect(existsSync(legacy)).toBe(false)
      expect(readReadyMarker(root)).toMatchObject({ defaultEnvVersion: DEFAULT_ENV_VERSION })
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })
})

// The real production pairing: serializeProvisioner (owns the queue) + DefaultRuntimeProvisioner (owns
// running/skip). These drive an ACTUAL queue — python running while R waits behind it — so they verify
// the queued-vs-idle cancel contract end-to-end rather than poking the primitive directly.
describe('serializeProvisioner cancel over a real queue', () => {
  it('cancelling a QUEUED language skips it without aborting the running one', async () => {
    const root = makeRoot()
    let resolvePyCreate: (() => void) | undefined
    const rRunArgv = vi.fn()
    const deps = makeDeps(root, {
      runArgv: (argv: string[]) => {
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        if (logicalNameForPrefix(prefix) === DEFAULT_R_ENV) {
          rRunArgv()
          const bin = rBin(prefix)
          mkdirSync(join(bin, '..'), { recursive: true })
          writeFileSync(bin, 'x')
          return Promise.resolve()
        }
        // Python create hangs, so python stays the RUNNING language while R waits in the queue.
        const bin = pythonBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
        return new Promise<void>((resolve) => {
          resolvePyCreate = resolve
        })
      }
    })
    const serialized = serializeProvisioner(new DefaultRuntimeProvisioner(deps))

    const py = serialized.provisionPython(() => {})
    const r = serialized.provisionR(() => {}) // queued behind python
    await vi.waitFor(() => expect(resolvePyCreate).toBeDefined()) // python is running

    serialized.cancel('r') // cancel the QUEUED language
    resolvePyCreate?.() // let python finish normally

    await expect(py).resolves.toBeUndefined() // python was NOT aborted
    await expect(r).rejects.toThrow(/cancelled/i) // R was skipped when its turn came
    expect(rRunArgv).not.toHaveBeenCalled() // R never spawned micromamba
  })

  it('cancelling an IDLE language is a no-op — the next provision of it still runs', async () => {
    const root = makeRoot()
    const rRunArgv = vi.fn()
    const deps = makeDeps(root, {
      runArgv: async (argv: string[]) => {
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        if (logicalNameForPrefix(prefix) === DEFAULT_R_ENV) rRunArgv()
        const bin =
          logicalNameForPrefix(prefix) === DEFAULT_R_ENV ? rBin(prefix) : pythonBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })
    const serialized = serializeProvisioner(new DefaultRuntimeProvisioner(deps))

    serialized.cancel('r') // nothing pending -> must be a no-op, NOT an armed skip
    await expect(serialized.provisionR(() => {})).resolves.toBeUndefined()
    expect(rRunArgv).toHaveBeenCalledOnce()
  })
})

describe('DefaultRuntimeProvisioner.provisionR', () => {
  it('materializes R lazily without touching the python version marker', async () => {
    const root = makeRoot()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    await provisioner.provisionR(() => {})
    expect(provisioner.status().rReady).toBe(true)
    // R materialization must not stamp/alter the python readiness marker.
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('verifies the R interpreter with its conda prefix for Windows DLL activation', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_R_ENV)
    const verify = vi.fn(async () => undefined)

    await new DefaultRuntimeProvisioner(makeDeps(root, { verify })).provisionR(() => {})

    expect(verify).toHaveBeenLastCalledWith(rBin(prefix), prefix)
  })

  it('clears a non-conda leftover prefix so create does not abort on it (Windows Retry)', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_R_ENV)
    // An interrupted prior create leaves the prefix dir WITHOUT conda-meta and WITHOUT an interpreter.
    mkdirSync(prefix, { recursive: true })
    writeFileSync(join(prefix, 'leftover'), 'partial')
    const deps = makeDeps(root, {
      // Mimic micromamba: abort if the prefix exists and is not a conda env (no conda-meta).
      runArgv: async (argv) => {
        const pIdx = argv.findIndex((a) => a === '--prefix' || a === '-p')
        const p = argv[pIdx + 1]
        if (existsSync(p) && !existsSync(join(p, 'conda-meta'))) {
          throw new Error('Non-conda folder exists at prefix - aborting')
        }
        const bin = rBin(p)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })
    await new DefaultRuntimeProvisioner(deps).provisionR(() => {})
    // The leftover was removed before create, so the rebuild succeeded.
    expect(existsSync(join(prefix, 'leftover'))).toBe(false)
    expect(existsSync(rBin(prefix))).toBe(true)
  })

  it('rebuilds an unmarked partial R prefix instead of upgrading it in place', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_R_ENV)
    const bin = rBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'partial')
    writeFileSync(join(prefix, 'stale-file'), 'stale')
    let verifyCalls = 0
    const argvs: string[][] = []
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        argvs.push(argv)
        expect(existsSync(join(prefix, 'stale-file'))).toBe(false)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'rebuilt')
      },
      verify: async () => {
        verifyCalls += 1
        if (verifyCalls === 1) throw new Error('partial R')
      }
    })

    await new DefaultRuntimeProvisioner(deps).provisionR(() => {})

    expect(argvs).toHaveLength(1)
    expect(argvs[0][2]).toBe('create')
    expect(readRReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
  })
})

describe('default specs', () => {
  it('pins the document and data packages in the managed default specs', () => {
    expect(DEFAULT_PYTHON_SPEC).toEqual({
      name: DEFAULT_PY_ENV,
      language: 'python',
      version: '3.12',
      packages: [
        'python=3.12',
        'matplotlib-base',
        'nomkl',
        'python-docx=1.2.0',
        'python-pptx=1.0.2',
        'pillow',
        'reportlab',
        'pypdf',
        'pdfplumber',
        'pypdfium2',
        'openpyxl',
        'pandas',
        'numpy',
        'scipy',
        'pandoc=3.12.1'
      ]
    })
    expect(DEFAULT_R_SPEC).toEqual({
      name: DEFAULT_R_ENV,
      language: 'r',
      version: '4.4',
      packages: ['r-base=4.4', 'r-jsonlite', 'r-biocmanager', 'r-ggplot2']
    })
    expect(DEFAULT_MANAGED_VERSION).toEqual({ python: '3.12', r: '4.4' })
    // version drives the packId-keyed offline lock the local bundle adapter looks up.
    expect(DEFAULT_PYTHON_SPEC.version).toBe(DEFAULT_MANAGED_VERSION.python)
    expect(DEFAULT_R_SPEC.version).toBe(DEFAULT_MANAGED_VERSION.r)
  })

  it('the named-env base floor constants stay lean', () => {
    expect(BASE_PYTHON_PACKAGES).toEqual(['python=3.12', 'matplotlib-base', 'nomkl'])
    expect(BASE_R_PACKAGES).toEqual(['r-base', 'r-jsonlite', 'r-biocmanager', 'r-ggplot2'])
  })
})

// Deps whose runArgv drops the right interpreter bin under whatever --prefix argv carries, and whose
// language for the fake bin is picked by the caller (unlike makeDeps, which hardcodes on DEFAULT_PY_ENV).
const makeNamedEnvDeps = (
  root: string,
  overrides: Partial<ProvisionerDeps> = {}
): { deps: ProvisionerDeps; argvs: string[][] } => {
  const argvs: string[][] = []
  const deps: ProvisionerDeps = {
    root,
    mm: '/mm',
    channel: 'conda-forge',
    fetchBundle: async () => undefined,
    runArgv: async (argv) => {
      argvs.push(argv)
      const idx = argv.findIndex((value) => value === '--prefix' || value === '-p')
      const prefix = argv[idx + 1]
      // Named envs are always Python in these tests unless the packages carry r-base.
      const isR = argv.includes('r-base')
      const platform = overrides.platform ?? process.platform
      const bin = isR ? rBin(prefix, platform) : pythonBin(prefix, platform)
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'x')
    },
    maintainCache: async () => undefined,
    cache: {
      path: pkgsCache(root),
      lockKey: micromambaCacheLockKey(pkgsCache(root))
    },
    verify: async () => undefined,
    ...overrides
  }
  return { deps, argvs }
}

describe('DefaultRuntimeProvisioner.createNamedEnvironment', () => {
  it('imports an exact lock online and reuses the checksum-marked environment', async () => {
    const root = makeRoot()
    const nativeWorker = vi.fn<InstallSpawn>(async () => ({ code: 0, stdout: '', stderr: '' }))
    const nativeSpawn = vi.fn(() => nativeWorker)
    const { deps, argvs } = makeNamedEnvDeps(root, { nativeSpawn })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    const checksum = 'a'.repeat(64)
    const explicitLock =
      '@EXPLICIT\nhttps://repo.example.test/python-3.12.conda#0123456789abcdef0123456789abcdef\n'
    const lock: NotebookEnvironmentLock = {
      schemaVersion: 1,
      format: 'environment-lock-bundle',
      kernelKind: 'python',
      environmentName: 'default-python',
      components: [
        {
          ecosystem: 'conda',
          format: 'conda-explicit-md5',
          resolution: 'locked',
          explicitLock,
          packages: ['python', 'pip']
        },
        {
          ecosystem: 'python',
          format: 'pip-requirements',
          resolution: 'locked',
          files: [
            {
              path: 'requirements.lock',
              checksum: '0'.repeat(64),
              content: `numpy==2.0 --hash=sha256:${'1'.repeat(64)}\n`
            }
          ]
        }
      ],
      untrackedPackages: ['python:numpy']
    }

    await expect(
      provisioner.createNamedEnvironmentFromLock(
        `repro-${checksum.slice(0, 12)}`,
        'python',
        lock,
        checksum,
        { context: { consumer: 'first-importer' } }
      )
    ).resolves.toMatchObject({ reused: false })
    await expect(
      provisioner.createNamedEnvironmentFromLock(
        `repro-${checksum.slice(0, 12)}`,
        'python',
        lock,
        checksum,
        { context: { consumer: 'second-importer' } }
      )
    ).resolves.toMatchObject({ reused: true })

    expect(argvs).toHaveLength(1)
    expect(argvs[0]).not.toContain('--offline')
    expect(argvs[0]).toEqual(expect.arrayContaining(['--file', expect.stringContaining(checksum)]))
    expect(nativeSpawn).toHaveBeenCalledOnce()
    expect(nativeWorker).toHaveBeenCalledWith(
      expect.stringMatching(/python(\.exe)?$/u),
      expect.arrayContaining(['--require-hashes']),
      expect.any(Object),
      expect.any(Function),
      expect.any(Function),
      false,
      expect.stringContaining(checksum),
      { onOutput: undefined, signal: undefined }
    )
    expect(
      readFileSync(
        join(envPrefix(root, `repro-${checksum.slice(0, 12)}`), '.open-science-environment-lock'),
        'utf8'
      )
    ).toBe(`${checksum}\n`)
  })

  it.each([
    ['python', 'native'],
    ['r', 'native'],
    ['python', 'conda'],
    ['r', 'conda'],
    ['python', 'verification'],
    ['r', 'verification'],
    ['python', 'unconfirmed'],
    ['r', 'unconfirmed']
  ] as const)('handles an imported %s environment after a %s failure', async (language, phase) => {
    const root = makeRoot()
    const checksum = 'b'.repeat(64)
    const name = `repro-${checksum.slice(0, 12)}`
    const prefix = envPrefix(root, name)
    const bin = language === 'python' ? pythonBin(prefix) : rBin(prefix)
    const nativeWorker = vi.fn<InstallSpawn>()
    if (phase === 'native')
      nativeWorker.mockResolvedValueOnce({
        code: 1,
        stdout: '',
        stderr: 'temporary import failure'
      })
    if (phase === 'unconfirmed')
      nativeWorker.mockRejectedValueOnce(
        new Error(`${CHILD_UNCONFIRMED}: temporary import failure`)
      )
    nativeWorker.mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    let firstWrite = true
    let firstVerification = true
    const blocked = new Set<string>()
    const runArgv = vi.fn(async () => {
      mkdirSync(dirname(bin), { recursive: true })
      writeFileSync(bin, 'interpreter')
      if (phase === 'conda' && firstWrite) {
        firstWrite = false
        throw new Error('temporary import failure')
      }
    })
    const { deps } = makeNamedEnvDeps(root, {
      runArgv,
      blockPrefix: (path) => {
        blocked.add(path)
      },
      isPrefixBlocked: (path) => blocked.has(path),
      nativeSpawn: () => nativeWorker,
      verify: async () => {
        if (phase === 'verification' && firstVerification) {
          firstVerification = false
          throw new Error('temporary import failure')
        }
      }
    })
    const lock: NotebookEnvironmentLock = {
      schemaVersion: 1,
      format: 'environment-lock-bundle',
      kernelKind: language,
      environmentName: `default-${language}`,
      components: [
        {
          ecosystem: 'conda',
          format: 'conda-explicit-md5',
          resolution: 'locked',
          explicitLock: `@EXPLICIT\nhttps://repo.example.test/runtime.conda#${'0'.repeat(32)}\n`,
          packages: language === 'python' ? ['python', 'pip'] : ['r-base', 'r-renv']
        },
        language === 'python'
          ? {
              ecosystem: 'python',
              format: 'pip-requirements',
              resolution: 'locked',
              files: [
                {
                  path: 'requirements.lock',
                  checksum: '0'.repeat(64),
                  content: `numpy==2.0 --hash=sha256:${'1'.repeat(64)}\n`
                }
              ]
            }
          : {
              ecosystem: 'r',
              format: 'renv-lock',
              resolution: 'locked',
              files: [
                {
                  path: 'renv.lock',
                  checksum: '0'.repeat(64),
                  content: JSON.stringify({
                    Packages: { ggplot2: { Version: '4.0.3', Source: 'Repository' } }
                  })
                }
              ]
            }
      ],
      untrackedPackages: [language === 'python' ? 'python:numpy' : 'r:ggplot2']
    }
    const provisioner = new DefaultRuntimeProvisioner(deps)
    await expect(
      provisioner.createNamedEnvironmentFromLock(name, language, lock, checksum)
    ).rejects.toThrow('temporary import failure')
    if (phase === 'unconfirmed') {
      expect(existsSync(bin)).toBe(true)
      expect(existsSync(importedEnvironmentLockMarkerPath(prefix))).toBe(false)
      // A worker that may still run keeps the lock files it was started with.
      expect(existsSync(join(root, 'imported-locks', `${checksum}.txt`))).toBe(true)
      expect(
        await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()
      ).toHaveLength(1)
      await expect(
        provisioner.createNamedEnvironmentFromLock(name, language, lock, checksum)
      ).rejects.toThrow(/blocked|unconfirmed|recover/iu)
      expect(runArgv).toHaveBeenCalledTimes(1)
      return
    }
    expect(existsSync(prefix)).toBe(false)
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
    // A failed import leaves no unreachable lock material behind.
    expect(existsSync(join(root, 'imported-locks', `${checksum}.txt`))).toBe(false)
    expect(existsSync(join(root, 'imported-locks', checksum))).toBe(false)
    await expect(
      provisioner.createNamedEnvironmentFromLock(name, language, lock, checksum)
    ).resolves.toMatchObject({ reused: false })
    expect(nativeWorker).toHaveBeenCalledTimes(phase === 'conda' ? 1 : 2)
    expect(runArgv).toHaveBeenCalledTimes(2)
    expect(readFileSync(importedEnvironmentLockMarkerPath(prefix), 'utf8')).toBe(`${checksum}\n`)
    writeFileSync(importedEnvironmentLockMarkerPath(prefix), `${'c'.repeat(64)}\n`)
    await expect(
      provisioner.createNamedEnvironmentFromLock(name, language, lock, checksum)
    ).rejects.toThrow('different origin')
    expect(readFileSync(bin, 'utf8')).toBe('interpreter')
    expect(runArgv).toHaveBeenCalledTimes(2)
  })

  it('uses the injected platform for the interpreter it verifies', async () => {
    const root = makeRoot()
    const platform: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32'
    const verify = vi.fn(async () => undefined)
    const { deps } = makeNamedEnvDeps(root, { platform, verify })

    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')

    const prefix = envPrefix(root, 'analysis', platform)
    expect(verify).toHaveBeenLastCalledWith(
      platform === 'win32' ? join(prefix, 'python.exe') : join(prefix, 'bin', 'python'),
      prefix
    )
  })

  it('completes a named create without capturing archive publications when no cache retainer exists', async () => {
    const root = makeRoot()
    const captureExplicitLock = vi.fn(
      async () => `@EXPLICIT\nhttps://conda.example/osx-arm64/python-1.tar.bz2#${'a'.repeat(32)}\n`
    )
    const { deps } = makeNamedEnvDeps(root, { captureExplicitLock })

    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')

    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
    expect(captureExplicitLock).not.toHaveBeenCalled()
  })

  it('publishes and releases the Windows working cache after a successful create', async () => {
    const root = makeRoot()
    const release = vi.fn().mockResolvedValue(true)
    const retainWorkingCache = vi.fn(() => release)
    const digest = 'a'.repeat(32)
    const { deps } = makeNamedEnvDeps(root, {
      retainWorkingCache,
      captureExplicitLock: async () =>
        `@EXPLICIT\nhttps://conda.example/win-64/python-1.tar.bz2#${digest}\n`
    })

    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')

    expect(retainWorkingCache).toHaveBeenCalledWith(root, expect.any(String))
    expect(release).toHaveBeenCalledWith({
      archivePublications: [
        {
          workingRoot: pkgsCache(root),
          authorizations: [{ file: 'python-1.tar.bz2', algorithm: 'md5', digest }]
        }
      ],
      completedOperationId: expect.any(String),
      retainForRecovery: false
    })
  })

  it('keeps durable publication evidence until the working archive is published', async () => {
    const root = makeRoot()
    let finishPublication!: (published: boolean) => void
    const publication = new Promise<boolean>((resolve) => {
      finishPublication = resolve
    })
    const digest = 'a'.repeat(32)
    const { deps } = makeNamedEnvDeps(root, {
      retainWorkingCache: vi.fn(() => vi.fn(() => publication)),
      captureExplicitLock: async () =>
        `@EXPLICIT\nhttps://conda.example/win-64/python-1.tar.bz2#${digest}\n`
    })
    const create = new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))

    await vi.waitFor(async () => {
      expect((await journal.pending())[0]).toMatchObject({
        archivePublications: [
          {
            workingRoot: pkgsCache(root),
            authorizations: [{ file: 'python-1.tar.bz2', algorithm: 'md5', digest }]
          }
        ]
      })
    })

    finishPublication(true)
    await create
    expect(await journal.pending()).toEqual([])
  })

  it('retains and blocks when post-create archive authority cannot be persisted', async () => {
    const root = makeRoot()
    const updateFailure = new Error('journal publication update denied')
    vi.spyOn(RuntimeOperationJournal.prototype, 'update').mockRejectedValueOnce(updateFailure)
    const release = vi.fn().mockResolvedValue(false)
    const blockPrefix = vi.fn()
    const digest = 'a'.repeat(32)
    const { deps } = makeNamedEnvDeps(root, {
      retainWorkingCache: vi.fn(() => release),
      blockPrefix,
      maintainCache: undefined,
      captureExplicitLock: async () =>
        `@EXPLICIT\nhttps://conda.example/win-64/python-1.tar.bz2#${digest}\n`
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')
    ).rejects.toBe(updateFailure)

    expect(blockPrefix).toHaveBeenCalledWith(envPrefix(root, 'analysis'))
    expect(release).toHaveBeenCalledWith({
      archivePublications: [
        {
          workingRoot: pkgsCache(root),
          authorizations: [{ file: 'python-1.tar.bz2', algorithm: 'md5', digest }]
        }
      ],
      completedOperationId: expect.any(String),
      retainForRecovery: true
    })
    const retained = await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()
    expect(retained).toEqual([expect.objectContaining({ archivePublicationPending: true })])
    expect(retained[0].archivePublications).toBeUndefined()
  })

  it('maintains the cache before the online create', async () => {
    const root = makeRoot()
    const order: string[] = []
    const { deps } = makeNamedEnvDeps(root, {
      maintainCache: async () => void order.push('clean'),
      runArgv: async (argv) => {
        order.push('create')
        const prefix = argv[argv.indexOf('--prefix') + 1]
        const bin = pythonBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })

    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')

    expect(order).toEqual(['clean', 'create', 'clean'])
  })

  it('runs post-mutation cleanup under the committed, non-pending journal record', async () => {
    const root = makeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    const records: RuntimeOperationRecord[] = []
    const { deps } = makeNamedEnvDeps(root, {
      maintainCache: async (_cache, onBeforeSpawn, onChild) => {
        onBeforeSpawn()
        onChild(process.pid)
        await vi.waitFor(async () => {
          expect((await journal.pending())[0]).toMatchObject({ childPid: process.pid })
        })
        records.push(...(await journal.pending()))
      }
    })

    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')

    expect(records).toHaveLength(2)
    expect(records[1]).not.toHaveProperty('archivePublicationPending')
    expect(records[1]).toMatchObject({ targetPath: envPrefix(root, 'analysis') })
    expect(await journal.pending()).toEqual([])
  })

  it('skips post-mutation cleanup for a Windows archive-cache transaction', async () => {
    const root = makeRoot()
    let cleanups = 0
    const release = vi.fn().mockResolvedValue(true)
    const { deps } = makeNamedEnvDeps(root, {
      retainWorkingCache: vi.fn(() => release),
      captureExplicitLock: async () =>
        `@EXPLICIT\nhttps://repo.example.test/python-1.tar.bz2#${'0'.repeat(32)}\n`,
      maintainCache: async () => void (cleanups += 1)
    })

    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')

    // The disposable working cache is deleted on release, and a publication record must never
    // name a live cleanup child, so only the pre-mutation cleanup runs.
    expect(cleanups).toBe(1)
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ retainForRecovery: false }))
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
  })

  it('keeps a committed create when post-mutation cleanup fails or is cancelled', async () => {
    const root = makeRoot()
    const controller = new AbortController()
    let cleanups = 0
    const { deps } = makeNamedEnvDeps(root, {
      maintainCache: async () => {
        cleanups += 1
        if (cleanups === 2) throw new Error('clean exited 1')
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)

    await expect(provisioner.createNamedEnvironment('analysis', 'python')).resolves.toMatchObject({
      ready: true
    })
    expect(cleanups).toBe(2)
    expect(existsSync(pythonBin(envPrefix(root, 'analysis')))).toBe(true)

    const cancelling = new DefaultRuntimeProvisioner({
      ...deps,
      maintainCache: async (_cache, _before, _child, signal) => {
        cleanups += 1
        if (cleanups === 4) {
          controller.abort(new Error('cancelled during cleanup'))
          expect(signal?.aborted).toBe(true)
          throw signal?.reason
        }
      }
    })
    await expect(
      cancelling.createNamedEnvironment('second', 'python', [], undefined, controller.signal)
    ).rejects.toThrow('cancelled during cleanup')
    // Cancellation observed after the commit leaves the verified environment in place.
    expect(cleanups).toBe(4)
    expect(existsSync(pythonBin(envPrefix(root, 'second')))).toBe(true)
  })

  it('retains recovery evidence when the post-mutation cleanup child cannot be confirmed stopped', async () => {
    const root = makeRoot()
    let cleanups = 0
    const blockPrefix = vi.fn()
    const { deps } = makeNamedEnvDeps(root, {
      blockPrefix,
      maintainCache: async (_cache, onBeforeSpawn, onChild) => {
        cleanups += 1
        if (cleanups < 2) return
        onBeforeSpawn()
        onChild(process.pid)
        throw new Error(`${CHILD_UNCONFIRMED}: cleanup worker`)
      }
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')
    ).rejects.toThrow(CHILD_UNCONFIRMED)

    const prefix = envPrefix(root, 'analysis')
    expect(blockPrefix).toHaveBeenCalledWith(prefix)
    expect(existsSync(pythonBin(prefix))).toBe(true)
    const [record] = await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()
    expect(record).toMatchObject({ targetPath: prefix })
    expect(record).not.toHaveProperty('archivePublicationPending')
    expect(readOperationChild(root, record.operationId)).toMatchObject({ spawning: true })
  })

  it('removes the partial prefix of a failed named create', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, 'analysis')
    const { deps } = makeNamedEnvDeps(root, {
      runArgv: async () => {
        mkdirSync(join(prefix, 'conda-meta'), { recursive: true })
        throw new Error('solver failed')
      }
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')
    ).rejects.toThrow('solver failed')

    expect(existsSync(prefix)).toBe(false)
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
  })

  it('keeps a prefix that existed before a failed named create or whose worker is unconfirmed', async () => {
    const root = makeRoot()
    const existing = envPrefix(root, 'existing')
    mkdirSync(join(existing, 'conda-meta'), { recursive: true })
    mkdirSync(dirname(pythonBin(existing)), { recursive: true })
    writeFileSync(pythonBin(existing), 'x')
    const unconfirmed = envPrefix(root, 'unconfirmed')
    const { deps } = makeNamedEnvDeps(root, {
      runArgv: async (argv) => {
        const prefix = argv[argv.indexOf('--prefix') + 1]
        if (prefix === existing) throw new Error('prefix already exists')
        mkdirSync(join(prefix, 'conda-meta'), { recursive: true })
        throw new Error(`${CHILD_UNCONFIRMED}: create worker`)
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)

    await expect(provisioner.createNamedEnvironment('existing', 'python')).rejects.toThrow(
      'prefix already exists'
    )
    await expect(provisioner.createNamedEnvironment('unconfirmed', 'python')).rejects.toThrow(
      CHILD_UNCONFIRMED
    )

    expect(existsSync(pythonBin(existing))).toBe(true)
    expect(existsSync(join(unconfirmed, 'conda-meta'))).toBe(true)
  })

  it('does not start a named create when the cleanup worker cannot be confirmed stopped', async () => {
    const root = makeRoot()
    const runArgv = vi.fn(async () => undefined)
    const release = vi.fn().mockResolvedValue(false)
    const { deps } = makeNamedEnvDeps(root, {
      retainWorkingCache: vi.fn(() => release),
      maintainCache: async () => {
        throw new Error(`${CHILD_UNCONFIRMED}: cleanup worker may still be running`)
      },
      runArgv
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python')
    ).rejects.toThrow(CHILD_UNCONFIRMED)
    expect(runArgv).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledWith({
      archivePublications: [],
      completedOperationId: expect.any(String),
      retainForRecovery: true
    })
  })

  it('rejects flag-like package entries before starting micromamba', async () => {
    const root = makeRoot()
    const runArgv = vi.fn(async () => undefined)
    const { deps } = makeNamedEnvDeps(root, { runArgv })
    let error: unknown

    try {
      await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('analysis', 'python', [
        '--offline'
      ])
    } catch (caught) {
      error = caught
    }

    expect(runArgv).not.toHaveBeenCalled()
    expect(error).toEqual(expect.objectContaining({ message: expect.stringMatching(/package/i) }))
  })

  it('builds the create argv from the base floor + user packages (deduped), targeting envs/<name>', async () => {
    const root = makeRoot()
    const { deps, argvs } = makeNamedEnvDeps(root)
    const provisioner = new DefaultRuntimeProvisioner(deps)

    const info = await provisioner.createNamedEnvironment('my-analysis', 'python', [
      'numpy',
      'matplotlib-base' // duplicate of the base floor package -> must be deduped
    ])

    expect(argvs).toHaveLength(1)
    const argv = argvs[0]
    expect(argv).toContain('--prefix')
    expect(argv[argv.indexOf('--prefix') + 1]).toBe(envPrefix(root, 'my-analysis'))
    // Base floor present, user packages appended, no duplicate 'matplotlib-base'.
    expect(argv.filter((a) => a === 'matplotlib-base')).toHaveLength(1)
    expect(argv).toEqual(
      expect.arrayContaining(['python=3.12', 'matplotlib-base', 'nomkl', 'numpy'])
    )

    expect(info).toEqual({ name: 'my-analysis', language: 'python', ready: true, isDefault: false })
    // Named envs never touch the .env-ready marker.
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('uses the R base floor for language "r"', async () => {
    const root = makeRoot()
    const { deps, argvs } = makeNamedEnvDeps(root)
    const provisioner = new DefaultRuntimeProvisioner(deps)

    await provisioner.createNamedEnvironment('r-stats', 'r')

    expect(argvs[0]).toEqual(
      expect.arrayContaining(['r-base', 'r-jsonlite', 'r-biocmanager', 'r-ggplot2'])
    )
  })

  it('holds the shared pkgs cache lock, so a concurrent exclusive repair cannot run mid-create', async () => {
    // Regression: named-env create extracts into the shared pkgs cache but did not take the lock,
    // so a corrupt-cache repair (cache-exclusive) could delete an incomplete extraction it was
    // producing. The create must hold the shared lock across its runArgv.
    const root = makeRoot()
    const order: string[] = []
    let lockHeld!: () => void
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve
    })
    const { deps } = makeNamedEnvDeps(root, {
      runArgv: async (argv) => {
        order.push('create-start')
        lockHeld() // runArgv runs inside the shared lock -> the lock is now held
        await new Promise((r) => setTimeout(r, 10))
        const idx = argv.indexOf('--prefix')
        const bin = pythonBin(argv[idx + 1])
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
        order.push('create-end')
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)

    // Kick off the create, wait until its runArgv holds the shared lock (the create now journals first,
    // so the lock is taken a tick later), then request the cache EXCLUSIVE on the same root.
    const create = provisioner.createNamedEnvironment('my-analysis', 'python', ['numpy'])
    await held
    const exclusive = withExclusiveCacheLock(deps.cache!.lockKey, async () => {
      order.push('repair')
    })
    await Promise.all([create, exclusive])

    // The exclusive repair waited for the create to fully release the shared lock — it never
    // interleaved between create-start and create-end.
    expect(order).toEqual(['create-start', 'create-end', 'repair'])
  })

  it('does not pass the running default-provision abort signal to its own micromamba (no cross-abort)', async () => {
    // Regression: a named create runs on the RAW provisioner and can overlap a default provision (which
    // sets this.abort). If named create forwarded this.abort?.signal, cancelling the default env would
    // abort the unrelated named-env child. Here we hold a default python provision in its verify phase
    // (this.abort SET, cache lock already released) and then run a named create; its micromamba must
    // receive NO signal.
    const root = makeRoot()
    const pyPrefix = envPrefix(root, DEFAULT_PY_ENV)
    const namedPrefix = envPrefix(root, 'my-analysis')
    let namedSignal: AbortSignal | undefined
    let sawNamedRun = false
    let pyVerifyStarted = false
    let resolvePyVerify: (() => void) | undefined
    const deps = makeDeps(root, {
      runArgv: async (argv, signal) => {
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        if (prefix === namedPrefix) {
          sawNamedRun = true
          namedSignal = signal
        }
        const bin = pythonBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      },
      verify: async (bin) => {
        // Hang the DEFAULT python verify so its provision stays "running" (this.abort set) while the
        // named create proceeds; the cache lock is already released (verify is outside it).
        if (bin === pythonBin(pyPrefix)) {
          pyVerifyStarted = true
          await new Promise<void>((resolve) => {
            resolvePyVerify = resolve
          })
        }
      }
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)
    const py = provisioner.provisionPython(() => {})
    await vi.waitFor(() => expect(pyVerifyStarted).toBe(true))

    await provisioner.createNamedEnvironment('my-analysis', 'python')
    expect(sawNamedRun).toBe(true)
    // The named create's micromamba got NO abort signal, so cancelling the default provision can't
    // abort it.
    expect(namedSignal).toBeUndefined()

    resolvePyVerify?.()
    await py
  })

  it('passes the named-environment caller signal to micromamba', async () => {
    const root = makeRoot()
    const { deps } = makeNamedEnvDeps(root)
    const runArgv = vi.fn(deps.runArgv)
    const provisioner = new DefaultRuntimeProvisioner({ ...deps, runArgv })
    const cancellation = new AbortController()

    await provisioner.createNamedEnvironment(
      'my-analysis',
      'python',
      [],
      undefined,
      cancellation.signal
    )

    expect(runArgv).toHaveBeenCalledWith(
      expect.any(Array),
      cancellation.signal,
      expect.any(Function),
      expect.any(Function),
      expect.any(Object),
      expect.any(Number),
      expect.any(Object)
    )
  })
})

describe('DefaultRuntimeProvisioner.upgradeIfNeeded (shared pkgs cache lock)', () => {
  it('holds the shared pkgs cache lock across the bundle upgrade, so a concurrent exclusive repair cannot run mid-upgrade', async () => {
    // Regression: upgradeFromBundle installs the published lock into the SHARED pkgs cache, so it must
    // hold the shared lock — otherwise a corrupt-cache repair (cache-exclusive) could delete an
    // incomplete extraction it is producing. Unlike create, the shared lock is taken AFTER fetchBundle,
    // so we wait until the install actually starts (lock held) before racing the exclusive.
    const root = makeRoot()
    // An older-but-healthy python marker makes upgradeIfNeeded run upgradeFromBundle (R stays lazy, so
    // only the python env is upgraded here).
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't1')
    const order: string[] = []
    let lockHeld!: () => void
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve
    })
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        order.push('upgrade-start')
        lockHeld() // runArgv runs inside the shared lock -> the lock is now held
        await new Promise((r) => setTimeout(r, 10))
        const pIdx = argv.findIndex((a) => a === '--prefix' || a === '-p')
        const bin = pythonBin(argv[pIdx + 1])
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
        order.push('upgrade-end')
      }
    })

    // Start the upgrade, wait until its install holds the shared lock, then request the cache EXCLUSIVE.
    const upgrade = new DefaultRuntimeProvisioner(deps).upgradeIfNeeded(() => {})
    await held
    const exclusive = withExclusiveCacheLock(deps.cache!.lockKey, async () => {
      order.push('repair')
    })
    await Promise.all([upgrade, exclusive])

    // The exclusive repair waited for the upgrade to release the shared lock — it never interleaved
    // between upgrade-start and upgrade-end.
    expect(order).toEqual(['upgrade-start', 'upgrade-end', 'repair'])
  })

  it('refuses the upgrade when the python prefix is recovery-blocked (no install spawned)', async () => {
    const root = makeRoot()
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't') // stale marker -> would upgrade python
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: (prefix) => prefix === envPrefix(root, DEFAULT_PY_ENV)
    })
    await expect(new DefaultRuntimeProvisioner(deps).upgradeIfNeeded(() => {})).rejects.toThrow(
      /RUNTIME_RECOVERY_BLOCKED/
    )
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('skips the R upgrade when only the R prefix is recovery-blocked, still upgrading python', async () => {
    const root = makeRoot()
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't')
    // R materialized so the R-upgrade branch is reached, but its prefix is recovery-blocked -> skip it
    // (a blocked R prefix must not fail the already-applied python upgrade).
    const rbin = rBin(envPrefix(root, DEFAULT_R_ENV))
    mkdirSync(join(rbin, '..'), { recursive: true })
    writeFileSync(rbin, 'x')
    const upgraded: string[] = []
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        upgraded.push(logicalNameForPrefix(prefix))
        const bin =
          logicalNameForPrefix(prefix) === DEFAULT_PY_ENV ? pythonBin(prefix) : rBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      },
      isPrefixBlocked: (prefix) => prefix === envPrefix(root, DEFAULT_R_ENV)
    })
    await new DefaultRuntimeProvisioner(deps).upgradeIfNeeded(() => {})
    expect(upgraded).toContain(DEFAULT_PY_ENV)
    expect(upgraded).not.toContain(DEFAULT_R_ENV)
  })
})

// Every prefix-writing micromamba op must journal its child PID + target prefix, or a crash there
// leaves no record for the next startup to block/kill — which is exactly what makes the self-guard
// blind (review R2-A1). materialize is covered above; these cover the paths that previously ran
// runArgv unjournaled: named create, relocation restore, and the bundle upgrade.
describe('DefaultRuntimeProvisioner journals every prefix write', () => {
  // Reads the in-flight journal record for `prefix` while runArgv is "running", then materializes the
  // bin so verify() passes and the op reaches complete().
  const journalingDeps = (
    root: string,
    prefix: string,
    pid: number,
    capture: (r: RuntimeOperationRecord) => void
  ): Partial<ProvisionerDeps> => ({
    runArgv: async (_argv: string[], _signal, onChild) => {
      onChild?.(pid)
      const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
      await vi.waitFor(async () => {
        const found = (await journal.pending()).find((r) => r.targetPath === prefix)
        expect(found?.childPid).toBe(pid)
        capture(found as RuntimeOperationRecord)
      })
      const bin = logicalNameForPrefix(prefix) === DEFAULT_R_ENV ? rBin(prefix) : pythonBin(prefix)
      mkdirSync(join(bin, '..'), { recursive: true })
      writeFileSync(bin, 'x')
    }
  })

  it('journals a named-env create with the child pid, cleared on completion', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, 'my-analysis')
    let during: RuntimeOperationRecord | undefined
    const deps = makeDeps(
      root,
      journalingDeps(root, prefix, 777, (r) => (during = r))
    )
    await new DefaultRuntimeProvisioner(deps).createNamedEnvironment('my-analysis', 'python')
    expect(during).toMatchObject({ runtimeId: 'my-analysis', targetPath: prefix, childPid: 777 })
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
  })

  it('journals a relocation restore with the child pid, cleared on completion', async () => {
    const root = makeRoot()
    writeRelocationLock(root, DEFAULT_PY_ENV)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    let during: RuntimeOperationRecord | undefined
    const deps = makeDeps(
      root,
      journalingDeps(root, prefix, 888, (r) => (during = r))
    )
    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})
    expect(during).toMatchObject({ runtimeId: DEFAULT_PY_ENV, targetPath: prefix, childPid: 888 })
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
  })

  it('journals a bundle upgrade with the child pid, cleared on completion', async () => {
    const root = makeRoot()
    writeReadyMarker(root, DEFAULT_ENV_VERSION - 1, 't')
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    let during: RuntimeOperationRecord | undefined
    const deps = makeDeps(
      root,
      journalingDeps(root, prefix, 999, (r) => (during = r))
    )
    await new DefaultRuntimeProvisioner(deps).upgradeIfNeeded(() => {})
    expect(during).toMatchObject({ kind: 'upgrade', runtimeId: DEFAULT_PY_ENV, childPid: 999 })
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([])
  })
})

describe('DefaultRuntimeProvisioner.listEnvironments', () => {
  it('PERF-01 yields to the event loop while counting a large environment', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, 'large-env')
    mkdirSync(dirname(pythonBin(prefix)), { recursive: true })
    writeFileSync(pythonBin(prefix), 'x')
    for (let i = 0; i < 1000; i++) writeFileSync(join(prefix, `file-${i}`), 'x')
    let heartbeat = false
    const tick = new Promise<void>((resolve) =>
      setImmediate(() => {
        heartbeat = true
        resolve()
      })
    )
    try {
      const environments = await new DefaultRuntimeProvisioner(makeDeps(root)).listEnvironments()
      expect(environments).toEqual([
        { name: 'large-env', language: 'python', ready: true, isDefault: false, sizeBytes: 1001 }
      ])
      expect(heartbeat).toBe(true)
    } finally {
      await tick
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('cancels a scan without publishing partial results', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, 'cancel-env')
    mkdirSync(dirname(pythonBin(prefix)), { recursive: true })
    writeFileSync(pythonBin(prefix), 'x')
    const controller = new AbortController()
    const tick = new Promise<void>((resolve) =>
      setImmediate(() => {
        controller.abort(new Error('scan cancelled'))
        resolve()
      })
    )
    try {
      await expect(
        new DefaultRuntimeProvisioner(makeDeps(root)).listEnvironments(controller.signal)
      ).rejects.toThrow('scan cancelled')
    } finally {
      await tick
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('returns [] when the envs dir does not exist', async () => {
    const root = makeRoot()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    expect(await provisioner.listEnvironments()).toEqual([])
  })

  it('classifies python/r/default/ready and skips dirs with neither interpreter', async () => {
    const root = makeRoot()
    // default-python: has a python bin -> python, isDefault.
    const pyDefaultPrefix = envPrefix(root, DEFAULT_PY_ENV)
    mkdirSync(join(pythonBin(pyDefaultPrefix), '..'), { recursive: true })
    writeFileSync(pythonBin(pyDefaultPrefix), 'x')
    // named python env.
    const namedPrefix = envPrefix(root, 'my-analysis')
    mkdirSync(join(pythonBin(namedPrefix), '..'), { recursive: true })
    writeFileSync(pythonBin(namedPrefix), 'x')
    // named r env.
    const rPrefix = envPrefix(root, 'r-stats')
    mkdirSync(join(rBin(rPrefix), '..'), { recursive: true })
    writeFileSync(rBin(rPrefix), 'x')
    // half-created dir: neither bin present -> skipped.
    mkdirSync(envPrefix(root, 'half-baked'), { recursive: true })

    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    const infos = await provisioner.listEnvironments()

    expect(infos.map((i) => i.name).sort()).toEqual(['default-python', 'my-analysis', 'r-stats'])
    const byName = Object.fromEntries(infos.map((i) => [i.name, i]))
    expect(byName['default-python']).toMatchObject({
      language: 'python',
      ready: true,
      isDefault: true
    })
    expect(byName['my-analysis']).toMatchObject({
      language: 'python',
      ready: true,
      isDefault: false
    })
    expect(byName['r-stats']).toMatchObject({ language: 'r', ready: true, isDefault: false })
  })

  it('maps short Windows default directories to logical names and ignores legacy duplicates', async () => {
    const root = makeRoot()
    const shortPrefix = join(root, 'envs', '.p')
    mkdirSync(join(pythonBin(shortPrefix, 'win32'), '..'), { recursive: true })
    writeFileSync(pythonBin(shortPrefix, 'win32'), 'short')
    const legacyPrefix = join(root, 'envs', DEFAULT_PY_ENV)
    mkdirSync(join(pythonBin(legacyPrefix, 'win32'), '..'), { recursive: true })
    writeFileSync(pythonBin(legacyPrefix, 'win32'), 'legacy')

    const infos = await new DefaultRuntimeProvisioner(
      makeDeps(root, { platform: 'win32' })
    ).listEnvironments()

    expect(infos).toHaveLength(1)
    expect(infos[0]).toMatchObject({
      name: DEFAULT_PY_ENV,
      language: 'python',
      isDefault: true
    })
  })
})

describe('DefaultRuntimeProvisioner.removeEnvironment', () => {
  it('refuses to remove default-python or default-r', () => {
    const root = makeRoot()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    expect(() => provisioner.removeEnvironment(DEFAULT_PY_ENV)).toThrow(/Refusing to remove/)
    expect(() => provisioner.removeEnvironment(DEFAULT_R_ENV)).toThrow(/Refusing to remove/)
  })

  it('removes a named env without rediscovering the remaining environments', async () => {
    const root = makeRoot()
    const namedPrefix = envPrefix(root, 'my-analysis')
    mkdirSync(join(pythonBin(namedPrefix), '..'), { recursive: true })
    writeFileSync(pythonBin(namedPrefix), 'x')

    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    expect(await provisioner.listEnvironments()).toHaveLength(1)

    const listEnvironments = vi.spyOn(provisioner, 'listEnvironments')
    const result = provisioner.removeEnvironment('my-analysis')

    // The prefix is gone synchronously; the promise covers only best-effort cache cleanup.
    expect(existsSync(namedPrefix)).toBe(false)
    await expect(result).resolves.toBeUndefined()
    expect(listEnvironments).not.toHaveBeenCalled()
  })

  it('cleans orphaned packages after removal under a journal record and the cache locks', async () => {
    const root = makeRoot()
    const namedPrefix = envPrefix(root, 'my-analysis')
    mkdirSync(join(pythonBin(namedPrefix), '..'), { recursive: true })
    writeFileSync(pythonBin(namedPrefix), 'x')
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    let observed: RuntimeOperationRecord | undefined
    const maintainCache = vi.fn<NonNullable<ProvisionerDeps['maintainCache']>>(
      async (cache, onBeforeSpawn, onChild) => {
        expect(existsSync(namedPrefix)).toBe(false)
        expect(cache.path).toBe(pkgsCache(root))
        onBeforeSpawn()
        onChild(process.pid)
        await vi.waitFor(async () => {
          const [record] = await journal.pending()
          expect(record).toMatchObject({ childPid: process.pid })
          observed = record
        })
      }
    )
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { maintainCache }))
    let releaseExclusive!: () => void
    const exclusive = withExclusiveCacheLock(
      micromambaCacheLockKey(pkgsCache(root)),
      () => new Promise<void>((resolve) => (releaseExclusive = resolve))
    )

    const removing = provisioner.removeEnvironment('my-analysis')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(maintainCache).not.toHaveBeenCalled()
    releaseExclusive()
    await exclusive
    await removing

    expect(maintainCache).toHaveBeenCalledOnce()
    expect(observed).toMatchObject({
      kind: 'materialize',
      runtimeId: 'my-analysis',
      targetPath: namedPrefix,
      phase: 'remove-cache-maintenance'
    })
    expect(await journal.pending()).toEqual([])
    expect(readOperationChild(root, observed!.operationId)).toBeUndefined()
  })

  it('never fails a removal because cache cleanup fails', async () => {
    const root = makeRoot()
    const namedPrefix = envPrefix(root, 'my-analysis')
    mkdirSync(namedPrefix, { recursive: true })
    const blockPrefix = vi.fn()
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        blockPrefix,
        maintainCache: async (_cache, onBeforeSpawn) => {
          onBeforeSpawn()
          throw new Error(`${CHILD_UNCONFIRMED}: cleanup worker`)
        }
      })
    )

    await expect(provisioner.removeEnvironment('my-analysis')).resolves.toBeUndefined()
    expect(existsSync(namedPrefix)).toBe(false)
    // An unconfirmed cleanup child stays supervised: its record and prefix block are retained.
    expect(blockPrefix).toHaveBeenCalledWith(namedPrefix)
    expect(await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).toEqual([
      expect.objectContaining({ phase: 'remove-cache-maintenance' })
    ])

    const failing = new DefaultRuntimeProvisioner(
      makeDeps(makeRoot(), {
        maintainCache: async () => {
          throw new Error('clean exited 1')
        }
      })
    )
    await expect(failing.removeEnvironment('other')).resolves.toBeUndefined()
  })

  it('skips post-removal cleanup for disposable Windows working caches', async () => {
    const root = makeRoot()
    const maintainCache = vi.fn(async () => undefined)
    const retainWorkingCache = vi.fn()
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, { maintainCache, retainWorkingCache })
    )

    await provisioner.removeEnvironment('my-analysis')

    expect(maintainCache).not.toHaveBeenCalled()
    expect(retainWorkingCache).not.toHaveBeenCalled()
  })

  it('removes the durable lock material owned by an imported environment', () => {
    const root = makeRoot()
    const checksum = 'a'.repeat(64)
    const namedPrefix = envPrefix(root, 'imported-analysis')
    const lockDirectory = join(root, 'imported-locks')
    const nativeLocksRoot = join(lockDirectory, checksum)
    mkdirSync(join(pythonBin(namedPrefix), '..'), { recursive: true })
    mkdirSync(nativeLocksRoot, { recursive: true })
    writeFileSync(pythonBin(namedPrefix), 'x')
    writeFileSync(importedEnvironmentLockMarkerPath(namedPrefix), `${checksum}\n`)
    writeFileSync(join(lockDirectory, `${checksum}.txt`), '@EXPLICIT\n')
    writeFileSync(join(nativeLocksRoot, 'requirements.lock'), 'numpy==2.0\n')

    new DefaultRuntimeProvisioner(makeDeps(root)).removeEnvironment('imported-analysis')

    expect(existsSync(namedPrefix)).toBe(false)
    expect(existsSync(join(lockDirectory, `${checksum}.txt`))).toBe(false)
    expect(existsSync(nativeLocksRoot)).toBe(false)
  })
})

describe('DefaultRuntimeProvisioner.restoreRelocatedEnvs', () => {
  // Writes a relocation lock at <root>/envs.lock/<name>.lock with one package URL.
  const writeLock = (root: string, name: string): void => {
    writeRelocationLock(root, name)
  }

  it('seeds the short operation cache from durable archives before an offline restore', async () => {
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    const shortCache = join(root, 'short-cache')
    const deps = makeDeps(root, {
      cache: { path: shortCache, lockKey: micromambaCacheLockKey(shortCache) },
      runArgv: async (argv) => {
        expect(existsSync(join(shortCache, RELOCATION_ARCHIVE))).toBe(true)
        const prefix = argv[argv.findIndex((arg) => arg === '-p' || arg === '--prefix') + 1]
        const bin = pythonBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    expect(existsSync(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))).toBe(true)
  })

  it('clears a half-built (conda-meta, no interpreter) prefix before the offline recreate (3.2 parity)', async () => {
    // The create/materialize path removes a conda-meta-but-no-interpreter leftover; the restore path
    // must too, or `create -p` wedges on it forever. Seed such a leftover and assert it's gone by the
    // time runArgv is entered, and that the env is rebuilt.
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    mkdirSync(join(prefix, 'conda-meta'), { recursive: true }) // conda-meta but no python bin
    let condaMetaAtCreate: boolean | undefined
    const maintainCache = vi.fn(async () => undefined)
    const deps = makeDeps(root, {
      maintainCache,
      runArgv: async (argv) => {
        const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        condaMetaAtCreate = existsSync(join(p, 'conda-meta'))
        const bin = pythonBin(p)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })
    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})
    expect(condaMetaAtCreate).toBe(false) // the wedged prefix was cleared before create
    expect(existsSync(pythonBin(prefix))).toBe(true) // rebuilt
    expect(maintainCache).not.toHaveBeenCalled() // the copied cache is the offline restore source
  })

  it('keeps a valid prefix AND its lock when the ready-marker write fails (no destructive rebuild)', async () => {
    // A marker-write failure (permissions/disk) must NOT be read as "env corrupt": the existing valid
    // relocated env is kept, its lock retained for a later launch, and it is NOT rebuilt (which would
    // delete the relocated user packages). Force the failure by making the marker path a directory so
    // the atomic rename can't land.
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true }) // a valid, verifiable existing env
    writeFileSync(bin, 'x')
    mkdirSync(readyMarkerPath(root), { recursive: true }) // marker write will fail (rename onto a dir)
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, { runArgv }) // default verify resolves -> env is "valid"

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    expect(runArgv).not.toHaveBeenCalled() // NOT rebuilt
    expect(existsSync(bin)).toBe(true) // prefix kept
    expect(existsSync(join(envsLockDir(root), `${DEFAULT_PY_ENV}.lock`))).toBe(true) // lock retained
  })

  it('does NOT delete the old prefix when journal begin() fails closed (cleanup is inside the wrapper)', async () => {
    // The prefix cleanup must run INSIDE withJournaledPrefixWrite, after begin() succeeds — so a
    // fail-closed begin() never deletes the prefix without a recovery record. Force begin() to fail by
    // making the journal path a directory (its atomic rename can't land) and assert the broken prefix
    // survives and no create was attempted.
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    mkdirSync(join(prefix, 'conda-meta'), { recursive: true }) // broken partial restore would rebuild
    writeFileSync(join(prefix, 'marker'), 'keep')
    mkdirSync(operationJournalPath(root), { recursive: true }) // begin()'s rename now fails -> fail closed
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, { runArgv })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    // begin() threw before the run callback executed, so nothing was deleted and no create ran.
    expect(existsSync(join(prefix, 'conda-meta'))).toBe(true)
    expect(existsSync(join(prefix, 'marker'))).toBe(true)
    expect(runArgv).not.toHaveBeenCalled()
    // The lock is retained for a later launch.
    expect(existsSync(join(envsLockDir(root), `${DEFAULT_PY_ENV}.lock`))).toBe(true)
  })

  it('recreates each env offline from its lock, stamps the marker, and consumes the locks', async () => {
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    writeLock(root, 'my-analysis')

    const argvs: string[][] = []
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        argvs.push(argv)
        const pIdx = argv.findIndex((a) => a === '-p' || a === '--prefix')
        const prefix = argv[pIdx + 1]
        const bin =
          logicalNameForPrefix(prefix) === DEFAULT_PY_ENV ? pythonBin(prefix) : rBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    // Both recreations used the offline lock form.
    expect(argvs.every((argv) => argv.includes('--offline') && argv.includes('--file'))).toBe(true)
    expect(existsSync(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))).toBe(true)
    // default-python restored → ready marker stamped at the current version.
    expect(readReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
    // Locks are consumed one-shot so a later launch skips restore.
    expect(existsSync(envsLockDir(root))).toBe(true)
    expect(existsSync(join(envsLockDir(root), `${DEFAULT_PY_ENV}.lock`))).toBe(false)
    expect(existsSync(join(envsLockDir(root), 'my-analysis.lock'))).toBe(false)
  })

  it('restores default-python first, then default-r, then named envs', async () => {
    const root = makeRoot()
    // Write in non-priority order to prove the restore reorders rather than following readdir order.
    writeLock(root, 'my-analysis')
    writeLock(root, DEFAULT_R_ENV)
    writeLock(root, DEFAULT_PY_ENV)

    const order: string[] = []
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        order.push(logicalNameForPrefix(prefix))
        const bin =
          logicalNameForPrefix(prefix) === DEFAULT_PY_ENV ? pythonBin(prefix) : rBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    expect(order).toEqual([DEFAULT_PY_ENV, DEFAULT_R_ENV, 'my-analysis'])
    expect(readRReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
  })

  it('removes and rebuilds an invalid partial prefix before consuming its relocation lock', async () => {
    const root = makeRoot()
    writeLock(root, DEFAULT_R_ENV)
    const staleBin = rBin(envPrefix(root, DEFAULT_R_ENV))
    mkdirSync(join(staleBin, '..'), { recursive: true })
    writeFileSync(staleBin, 'stale')
    let verifyCalls = 0
    const argvs: string[][] = []
    const deps = makeDeps(root, {
      verify: async () => {
        verifyCalls += 1
        if (verifyCalls === 1) throw new Error('partial env')
      },
      runArgv: async (argv) => {
        argvs.push(argv)
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        const bin = rBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'rebuilt')
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    expect(argvs).toHaveLength(1)
    expect(readRReadyMarker(root)?.defaultEnvVersion).toBe(DEFAULT_ENV_VERSION)
    expect(existsSync(join(envsLockDir(root), `${DEFAULT_R_ENV}.lock`))).toBe(false)
  })

  it('is a no-op with no relocation bundle', async () => {
    const root = makeRoot()
    const deps = makeDeps(root)
    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('leaves a lock in place when its recreate fails, without stamping the marker', async () => {
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    const deps = makeDeps(root, {
      runArgv: async () => {
        throw new Error('offline create failed')
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    expect(existsSync(join(envsLockDir(root), `${DEFAULT_PY_ENV}.lock`))).toBe(true)
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('holds the shared pkgs cache lock for its per-env recreate, so a concurrent exclusive repair cannot run mid-restore', async () => {
    // Regression: the offline recreate extracts into the SHARED pkgs cache, so it must hold the shared
    // lock — otherwise a corrupt-cache repair (cache-exclusive) could delete an incomplete extraction
    // it is producing. The recreate now journals first, so wait until its runArgv holds the lock before
    // racing the exclusive (mirroring the createNamedEnvironment / upgrade lock tests).
    const root = makeRoot()
    writeLock(root, DEFAULT_PY_ENV)
    const order: string[] = []
    let lockHeld!: () => void
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve
    })
    const deps = makeDeps(root, {
      runArgv: async (argv) => {
        order.push('restore-start')
        lockHeld()
        await new Promise((r) => setTimeout(r, 10))
        const pIdx = argv.findIndex((a) => a === '-p' || a === '--prefix')
        const bin = pythonBin(argv[pIdx + 1])
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
        order.push('restore-end')
      }
    })

    // Kick off the restore, wait until its recreate holds the shared lock, then request the EXCLUSIVE.
    const restore = new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})
    await held
    const exclusive = withExclusiveCacheLock(deps.cache!.lockKey, async () => {
      order.push('repair')
    })
    await Promise.all([restore, exclusive])

    // The exclusive repair waited for the recreate to release the shared lock — it never interleaved
    // between restore-start and restore-end.
    expect(order).toEqual(['restore-start', 'restore-end', 'repair'])
  })
})

// The startup gate calls repair/upgrade/restore through the provisioner, so the block guarantee has to
// live in the provisioner itself (ipc.ts injects isPrefixBlocked ← service.isPrefixRecoveryBlocked).
// These prove a recovery-blocked prefix refuses every prefix-WRITE path — the coverage the UI-only
// assertProvisionAllowed mock never exercised.
describe('DefaultRuntimeProvisioner prefix-block self-guard (startup gate path)', () => {
  const blocking = (
    root: string,
    blockedPrefix: string,
    overrides: Partial<ProvisionerDeps> = {}
  ): ProvisionerDeps =>
    makeDeps(root, { isPrefixBlocked: (prefix) => prefix === blockedPrefix, ...overrides })

  it('refuses provisionPython on a blocked prefix without spawning create', async () => {
    const root = makeRoot()
    const runArgv = vi.fn(async () => undefined)
    const deps = blocking(root, envPrefix(root, DEFAULT_PY_ENV), { runArgv })
    await expect(new DefaultRuntimeProvisioner(deps).provisionPython(() => {})).rejects.toThrow(
      /RUNTIME_RECOVERY_BLOCKED/
    )
    expect(runArgv).not.toHaveBeenCalled()
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('refuses repair without deleting the existing (possibly-live) prefix', async () => {
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'live-interpreter')
    const runArgv = vi.fn(async () => undefined)
    const deps = blocking(root, prefix, { runArgv })
    await expect(new DefaultRuntimeProvisioner(deps).repair('python', () => {})).rejects.toThrow(
      /RUNTIME_RECOVERY_BLOCKED/
    )
    // The interpreter a survivor may still hold was NOT rm -rf'd, and no rebuild was spawned.
    expect(existsSync(bin)).toBe(true)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('repair({ force }) clears the quarantine (block + journal) and rebuilds even when blocked', async () => {
    // The explicit user Reset path: force-clears the block so the rebuild — and its inner materialize —
    // are not refused, then re-provisions. Uses a STATEFUL block so clearing actually unblocks.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    // Seed a retained journal record for the prefix (the quarantine's persistent side).
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'stuck',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 1,
      targetPath: prefix
    })
    const blocked = new Set([prefix])
    const cleared: string[] = []
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: (p) => blocked.has(p),
      clearPrefixBlock: (p) => {
        blocked.delete(p)
        cleared.push(p)
      }
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })

    expect(cleared).toEqual([prefix]) // in-memory block cleared
    expect(await journal.pending()).toEqual([]) // retained record cleared -> won't re-arm next startup
    expect(runArgv).toHaveBeenCalled() // rebuild ran (not refused)
    expect(existsSync(pythonBin(prefix))).toBe(true)
  })

  it('repair({ force }) also clears an interrupted install’s runtime-ID block', async () => {
    // An interrupted install blocks BOTH the prefix and the bound runtimeId. A prefix-only Reset would
    // rebuild the env yet leave bound sessions rejected by blockedRuntimeIds until restart, so Reset must
    // clear the runtime-ID block too (from the retained install record's runtimeId).
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'stuck-install',
      kind: 'install',
      runtimeId: 'runtime-xyz',
      phase: 'install-python',
      startedAt: 1,
      targetPath: prefix
    })
    const clearedRuntimes: string[] = []
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => false,
      clearPrefixBlock: () => undefined,
      clearRuntimeBlock: (id) => clearedRuntimes.push(id)
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })

    expect(clearedRuntimes).toEqual(['runtime-xyz'])
    expect(await journal.pending()).toEqual([])
  })

  it('repair({ force }) refuses when a recorded worker is still alive and cannot be stopped', async () => {
    // Reset deletes + rebuilds the prefix, so it must never drop the block and delete evidence out from
    // under a live worker. When the recorded child can't be confirmed stopped (confirmChildStopped ->
    // false), Reset refuses rather than corrupting a live env. The kill/confirm is injected so the test
    // never signals a real process.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'live',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 1,
      childPid: 4242,
      childStartedAt: Date.now(),
      targetPath: prefix
    })
    const runArgv = vi.fn(async () => undefined)
    const probed: number[] = []
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => true,
      clearPrefixBlock: () => undefined,
      confirmChildStopped: async ({ childPid }) => {
        probed.push(childPid)
        return false // still alive, could not be confirmed stopped
      }
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    expect(probed).toEqual([4242]) // the recorded worker was probed
    // Refused before any rebuild, and the record is left in place (still quarantined).
    expect(runArgv).not.toHaveBeenCalled()
    expect(await journal.pending()).toHaveLength(1)
  })

  it('repair holds the env lock across the whole destructive rm+rebuild cycle', async () => {
    // The rm and the rebuild must run under ONE exclusive env-lock hold, or a package install could slip
    // in between and write into a half-deleted prefix. Assert the rm happens INSIDE the injected lock.
    const root = makeRoot()
    const order: string[] = []
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      withPrefixLock: async (envName, fn) => {
        order.push(`lock:${envName}`)
        try {
          return await fn()
        } finally {
          order.push('unlock')
        }
      }
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, {
      onVerified: () => {
        order.push('repair:completed')
      }
    })

    // The lock is taken for the default-python env, the rebuild (runArgv) runs while held, and the lock
    // and repair completion is published before that one contiguous critical section releases.
    expect(order[0]).toBe(`lock:${DEFAULT_PY_ENV}`)
    expect(order.slice(-2)).toEqual(['repair:completed', 'unlock'])
    expect(runArgv).toHaveBeenCalled()
  })

  it('does not publish terminal completion before runtime repair verification succeeds', async () => {
    const root = makeRoot()
    const events: ProvisionProgress[] = []
    const runArgv = vi.fn(async (argv: string[]) => {
      const prefix = argv[argv.findIndex((arg) => arg === '-p' || arg === '--prefix') + 1]
      const bin = pythonBin(prefix)
      mkdirSync(dirname(bin), { recursive: true })
      writeFileSync(bin, 'x')
    })
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { runArgv }))

    await expect(
      provisioner.repair('python', (progress) => events.push(progress), {
        onVerified: () => {
          throw new Error('runtime binding verification failed')
        }
      })
    ).rejects.toThrow('runtime binding verification failed')

    expect(events.some((event) => event.phase === 'done')).toBe(false)
    expect(readReadyMarker(root)).toBeUndefined()
  })

  it('E05 stops active execution before taking the repair lease and ignores later cancellation', async () => {
    const root = makeRoot()
    const leases = new EnvironmentLeaseManager()
    const execution = await leases.acquire(DEFAULT_PY_ENV, 'shared').granted
    const onStarting = vi.fn(async () => {
      execution.release()
      provisioner.cancel('python')
    })
    const onVerified = vi.fn(() => {
      expect(leases.snapshot().environments[0].holders).toEqual({ shared: 0, exclusive: 1 })
    })
    const provisioner = new DefaultRuntimeProvisioner(
      makeDeps(root, {
        withPrefixLock: async (environment, operation) => {
          // Assert before waiting, so an inverted order fails rather than hanging on the live lease.
          expect(onStarting).toHaveBeenCalledOnce()
          const lease = await leases.acquire(environment, 'exclusive').granted
          try {
            return await operation()
          } finally {
            lease.release()
          }
        }
      })
    )
    try {
      await provisioner.repair('python', () => undefined, { onStarting, onVerified })
      expect(onVerified).toHaveBeenCalledOnce()
      expect(provisioner.status()).toMatchObject({ pythonReady: true, provisioning: false })
      expect(leases.snapshot().environments).toEqual([])
    } finally {
      leases.dispose()
    }
  })

  it('E05 preserves the original prefix and isolation when preparation fails', async () => {
    const root = makeRoot()
    const interpreter = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
    mkdirSync(dirname(interpreter), { recursive: true })
    writeFileSync(interpreter, 'original')
    const rebuild = vi.fn()
    const onVerified = vi.fn()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { runArgv: rebuild }))

    await expect(
      provisioner.repair('python', () => undefined, {
        force: true,
        onStarting: () => {
          addRepairRequired(root, DEFAULT_PY_ENV, 'protected-identity-change')
          throw new Error('binding persist denied')
        },
        onVerified
      })
    ).rejects.toThrow('binding persist denied')

    expect(readFileSync(interpreter, 'utf8')).toBe('original')
    expect(rebuild).not.toHaveBeenCalled()
    expect(onVerified).not.toHaveBeenCalled()
    expect(provisioner.status()).toMatchObject({ pythonRecoveryBlocked: true, provisioning: false })
    // A failed preparation must release the uninterruptible language guard.
    provisioner.cancel('python')
    await expect(provisioner.repair('python', () => undefined)).rejects.toThrow(
      'Runtime setup cancelled.'
    )
  })

  it.each([
    ['python', DEFAULT_PY_ENV, readReadyMarker, pythonBin],
    ['r', DEFAULT_R_ENV, readRReadyMarker, rBin]
  ] as const)(
    'removes the %s ready marker when repaired binding finalization fails',
    async (language, environment, readMarker, interpreterFor) => {
      const root = makeRoot()
      const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))

      await expect(
        provisioner.repair(language, () => {}, {
          onVerified: () => {
            throw new Error('binding persist failed')
          }
        })
      ).rejects.toThrow('binding persist failed')

      expect(readMarker(root)).toBeUndefined()
      expect(existsSync(interpreterFor(envPrefix(root, environment)))).toBe(true)
    }
  )

  const BOOT_A = '11111111-1111-4111-8111-111111111111'
  const BOOT_B = '22222222-2222-4222-8222-222222222222'
  // Writes a {spawning} sidecar with a chosen boot_id, deterministically (recordSpawnIntentSync would
  // stamp the real machine boot_id, which is undefined off Linux — so we can't use it to test the gate).
  const writeSpawnIntent = (root: string, operationId: string, bootToken: string): void =>
    writeFileSync(
      join(root, `operation-child-${operationId}.json`),
      JSON.stringify({ spawning: true, bootToken })
    )

  it('Reset does not fall back to a stale journal PID for a {spawning} sidecar (reboot proven)', async () => {
    // A {spawning} sidecar means a spawn was attempted but its PID is unknown. The journal may still hold
    // an EARLIER spawn's PID — Reset must NOT probe/kill that stale pid (it may be exited or reused). With
    // no verifiable pid, the ONLY thing that clears it is a proven machine reboot; here the live boot_id
    // differs from the one in the sidecar → reboot proven → clear + rebuild, no probe.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'multi',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 1,
      childPid: 4242, // a stale PID from an earlier spawn
      childStartedAt: 1,
      targetPath: prefix
    })
    writeSpawnIntent(root, 'multi', BOOT_A) // current spawn re-armed the intent; its PID never landed
    const probed: Array<{ childPid: number }> = []
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => false,
      clearPrefixBlock: () => undefined,
      readBootToken: () => BOOT_B, // different boot_id → proves a reboot happened
      confirmChildStopped: async (r) => {
        probed.push(r)
        return true
      }
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })

    // The stale journal PID was NOT probed (no fallback), and the rebuild proceeded.
    expect(probed).toEqual([])
    expect(runArgv).toHaveBeenCalled()
    expect(await journal.pending()).toEqual([])
  })

  it('Reset REFUSES a no-verifiable-PID orphan when the machine has NOT rebooted', async () => {
    // The unsound old behavior: a {spawning} sidecar with no recorded PID was cleared on any Reset, even
    // an app-only restart — but an app restart does NOT prove a reparented micromamba/pip orphan exited.
    // With the live boot_id equal to the sidecar's (same boot), Reset must refuse and NOT delete the
    // prefix or clear the record, so the possibly-live orphan is never rm'd out from under.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'x') // an existing interpreter that must survive the refused Reset
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'multi',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 1,
      targetPath: prefix
    })
    writeSpawnIntent(root, 'multi', BOOT_A) // spawn attempted, PID never landed
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => false,
      clearPrefixBlock: () => undefined,
      readBootToken: () => BOOT_A // SAME boot_id — no reboot proof
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    // Nothing destructive: no rebuild spawned, the record is left, the existing interpreter survives.
    expect(runArgv).not.toHaveBeenCalled()
    expect(await journal.pending()).toHaveLength(1)
    expect(existsSync(bin)).toBe(true)
  })

  it('blocks the prefix in-process after an unconfirmed-child failure, refusing an in-session retry', async () => {
    // An unconfirmed-child failure (recording failed, the worker could not be confirmed stopped) leaves a
    // possibly-live orphan. Retaining the journal record only guards the NEXT boot — so the provisioner
    // must ALSO block the prefix in THIS process (deps.blockPrefix), or an in-session retry would spawn a
    // second create that races the orphan on the same prefix. Uses a stateful block so blockPrefix
    // actually feeds isPrefixBlocked, exactly as the service wires it.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const blocked = new Set<string>()
    let attempts = 0
    const runArgv = vi.fn(async (_argv: string[], _s, onChild, onBeforeSpawn) => {
      attempts += 1
      onBeforeSpawn?.()
      onChild?.(4242) // convert the sidecar to a PID before the tree becomes unconfirmed
      throw new Error(`create failed: ${CHILD_UNCONFIRMED}`) // worker could not be confirmed stopped
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: (p) => blocked.has(p),
      blockPrefix: (p) => blocked.add(p)
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)

    // First attempt fails unconfirmed and blocks the prefix in-process.
    await expect(provisioner.provisionPython(() => {})).rejects.toThrow(CHILD_UNCONFIRMED)
    expect(blocked.has(prefix)).toBe(true)
    // The retained journal record is kept (guards next boot); the sidecar is downgraded from the dead
    // direct PID to the existing no-verifiable-PID state because a descendant may still be alive.
    const retained = await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()
    expect(retained).toHaveLength(1)
    expect(readOperationChild(root, retained[0].operationId)).toMatchObject({ spawning: true })

    // An in-session retry is now REFUSED by the block — it never spawns a second, racing create.
    await expect(provisioner.provisionPython(() => {})).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    expect(attempts).toBe(1) // only the first attempt ever spawned
  })

  it('force Reset refuses a prefix this process left live-unconfirmed (no PID to kill)', async () => {
    // After an unconfirmed-child failure THIS process recorded, there is no PID that proves the whole tree
    // is gone. A force Reset would rm + rebuild the prefix — potentially out from under a still-live
    // descendant — so it must REFUSE this session. The retained {spawning} sidecar also guards later
    // startups until recovery has authoritative evidence. Distinct from the injected sidecar case above.
    const root = makeRoot()
    const blocked = new Set<string>()
    const runArgv = vi.fn(async (_argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      throw new Error(`create failed: ${CHILD_UNCONFIRMED}`)
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: (p) => blocked.has(p),
      blockPrefix: (p) => blocked.add(p),
      clearPrefixBlock: (p) => blocked.delete(p)
    })
    const provisioner = new DefaultRuntimeProvisioner(deps)

    await expect(provisioner.provisionPython(() => {})).rejects.toThrow(CHILD_UNCONFIRMED)

    // Force Reset is refused BEFORE the destructive rm (the interpreter-less prefix is untouched) because
    // this same process has an unconfirmed orphan for it.
    await expect(provisioner.repair('python', () => {}, { force: true })).rejects.toThrow(
      /RUNTIME_RECOVERY_BLOCKED/
    )
    // The retained journal record survives (still guarding recovery) — Reset did not clear it.
    expect(
      (await RuntimeOperationJournal.forPath(operationJournalPath(root)).pending()).length
    ).toBe(1)
  })

  it('force Reset refuses a prefix an interrupted INSTALL left live-unconfirmed (injected dep)', async () => {
    // A package install (in the service, not the provisioner) that failed unconfirmed marks its prefix
    // live-unconfirmed in the SERVICE — the provisioner never sees that in its own set. Reset must still
    // refuse via the injected isPrefixLiveUnconfirmed dep, or it would delete + rebuild the prefix out
    // from under the possibly-live installer. A {spawning} sidecar (no verifiable pid) is present, which
    // WITHOUT this dep would be treated as the no-pid escape and cleared. Mirrors ipc.ts wiring.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'install-orphan',
      kind: 'install',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'install-python',
      startedAt: 1,
      targetPath: prefix
    })
    recordSpawnIntentSync(root, 'install-orphan') // installer spawned; its PID never landed
    const liveUnconfirmed = new Set([prefix]) // the service marked it (blockPrefixRecovery)
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => false,
      clearPrefixBlock: () => undefined,
      isPrefixLiveUnconfirmed: (p) => liveUnconfirmed.has(p)
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    // Refused before the destructive rm — no rebuild spawned, journal record retained.
    expect(runArgv).not.toHaveBeenCalled()
    expect((await journal.pending()).length).toBe(1)
  })

  it('Reset verifies a recorded worker by pid AND start time (reuse guard)', async () => {
    // A valid sidecar carries childStartedAt; Reset must pass it to the guard so a reused pid is rejected
    // rather than a live unrelated process SIGKILLed.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(root))
    await journal.begin({
      operationId: 'valid',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 1,
      targetPath: prefix
    })
    recordOperationChildSync(root, 'valid', { childPid: 9931, childStartedAt: 1_700_000_000_000 })
    let seen: { childPid: number; childStartedAt?: number } | undefined
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => false,
      clearPrefixBlock: () => undefined,
      confirmChildStopped: async (r) => {
        seen = r
        return true // treat as stopped so the rebuild proceeds
      }
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })

    expect(seen).toEqual({ childPid: 9931, childStartedAt: 1_700_000_000_000 })
  })

  it('cancelling a QUEUED Reset does not delete the environment', async () => {
    // repair must consume a queued cancel BEFORE its destructive rm; otherwise a cancel leaves a
    // deleted-but-not-rebuilt env. Seed a real prefix, arm a cancel, then repair must throw without rm.
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'x')
    const runArgv = vi.fn(async () => undefined)
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { runArgv }))
    // Arm a cancel for python while nothing is running -> queued-skip on the next python run.
    provisioner.cancel('python')

    await expect(provisioner.repair('python', () => {})).rejects.toThrow(/cancelled/i)

    // The env prefix was NOT deleted, and no rebuild spawned.
    expect(existsSync(bin)).toBe(true)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('restoreRelocatedEnvs runs each env restore under the shared env lock', async () => {
    const root = makeRoot()
    const dir = envsLockDir(root)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${DEFAULT_PY_ENV}.lock`), '{}')
    const locked: string[] = []
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      withPrefixLock: async (envName, fn) => {
        locked.push(envName)
        return fn()
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    expect(locked).toContain(DEFAULT_PY_ENV)
  })

  it('status() reports a recovery-blocked default prefix', () => {
    const root = makeRoot()
    const platform: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32'
    const blockedPrefix = envPrefix(root, DEFAULT_PY_ENV, platform)
    const isPrefixBlocked = vi.fn((prefix: string) => prefix === blockedPrefix)
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { platform, isPrefixBlocked }))
    const status = provisioner.status()
    expect(status.pythonRecoveryBlocked).toBe(true)
    expect(status.rRecoveryBlocked).toBe(false)
    expect(status.pythonRepairRequired).not.toBe(true)
    expect(isPrefixBlocked).toHaveBeenCalledWith(blockedPrefix)
  })

  it('status() reports a durable repair marker after a failed explicit reinstall', () => {
    const root = makeRoot()
    addRepairRequired(root, DEFAULT_PY_ENV, 'protected-identity-change')

    const status = new DefaultRuntimeProvisioner(makeDeps(root)).status()

    expect(status.pythonRecoveryBlocked).toBe(true)
    expect(status.pythonRepairRequired).toBe(true)
    expect(status.rRecoveryBlocked).not.toBe(true)
  })

  it('a corrupt journal Reset moves the journal aside BEFORE deleting the prefix (never delete-then-fail)', async () => {
    // The bug: clearQuarantine used to read pending() (corrupt -> []), clear the block, and let repair
    // proceed to rm the prefix — only for the REBUILD's begin() to then throw on the still-corrupt
    // journal, leaving the env deleted, the block cleared, and the journal still corrupt (permanently
    // unrecoverable without a restart). Force Reset must quarantine (move aside) the corrupt journal
    // FIRST, so the rebuild's begin() succeeds.
    const root = makeRoot()
    const journalPath = operationJournalPath(root)
    mkdirSync(root, { recursive: true })
    writeFileSync(journalPath, '{ not json', 'utf8')
    const cleared: string[] = []
    let corruptCleared = false
    // Mirror production: a corrupt journal blocks EVERY prefix until the clears fire, after which the
    // state isPrefixBlocked reads flips to unblocked (so the rebuild's assertPrefixWritable passes).
    let corruptBlocked = true
    const clearedPrefixes = new Set<string>()
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: (p) => corruptBlocked && !clearedPrefixes.has(p),
      clearPrefixBlock: (p) => {
        cleared.push(p)
        clearedPrefixes.add(p)
      },
      clearCorruptBlock: () => {
        corruptCleared = true
        corruptBlocked = false
      }
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })

    // The corrupt journal was moved aside (not left in place to keep failing begin()), the prefix block
    // and the global corrupt block were both cleared, and the rebuild actually ran and succeeded.
    expect(existsSync(journalPath)).toBe(false)
    expect(cleared).toEqual([envPrefix(root, DEFAULT_PY_ENV)])
    expect(corruptCleared).toBe(true)
    expect(runArgv).toHaveBeenCalled()
    expect(existsSync(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))).toBe(true)
  })

  it('a corrupt journal Reset REFUSES when a surviving sidecar shows a no-PID orphan and NO reboot', async () => {
    // P1 fix: a corrupt journal can't enumerate records, but the child-state SIDECARS survive it. The old
    // code quarantined + returned unconditionally, letting the caller rm a prefix a live orphan may still
    // be writing. Now Reset scans the sidecars and applies the same gate: a {spawning} sidecar with no
    // reboot proof must REFUSE — leaving the (still-corrupt) journal and the prefix untouched.
    const root = makeRoot()
    const journalPath = operationJournalPath(root)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'x') // existing interpreter that must survive the refused Reset
    writeFileSync(journalPath, '{ not json', 'utf8') // corrupt journal
    writeSpawnIntent(root, 'orphan', BOOT_A) // a spawn whose PID never landed, on this boot
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => true,
      readBootToken: () => BOOT_A // SAME boot → no reboot proof
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    // Nothing destructive: the corrupt journal is NOT quarantined, no rebuild ran, the interpreter survives.
    expect(existsSync(journalPath)).toBe(true)
    expect(runArgv).not.toHaveBeenCalled()
    expect(existsSync(bin)).toBe(true)
  })

  it('no-PID orphan Reset error message is platform-specific (Linux: reboot, others: manual cleanup)', async () => {
    // On Linux, readBootToken returns boot_id and we can prove a reboot. On macOS/Windows it returns
    // undefined, so bootTokenProvesReboot always fails — there's no programmatic reboot proof. The error
    // message must reflect this: Linux users are told to reboot; macOS/Windows users are given the manual
    // escape hatch (delete the recovery metadata files) since "reboot and retry" would be misleading.
    const root = makeRoot()
    const journalPath = operationJournalPath(root)
    mkdirSync(dirname(journalPath), { recursive: true })
    writeFileSync(journalPath, '{ not json', 'utf8') // corrupt journal
    writeSpawnIntent(root, 'orphan', BOOT_A) // no-PID orphan with a Linux boot token
    const runArgv = vi.fn(async () => undefined)

    // Simulate a boot token available (Linux-like) but SAME boot (no reboot proof). Inject the opposite
    // platform policy from the real host so this exercises the provisioner's dependency seam instead of
    // accidentally agreeing with process.platform.
    const platform: NodeJS.Platform = process.platform === 'linux' ? 'darwin' : 'linux'
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => true,
      readBootToken: () => BOOT_A,
      platform
    })
    const error = await new DefaultRuntimeProvisioner(deps)
      .repair('python', () => {}, { force: true })
      .catch((e) => e)
    expect(error.message).toMatch(/RUNTIME_RECOVERY_BLOCKED/)
    // The guidance varies by the injected platform: Linux → reboot, others → manual cleanup.
    if (platform === 'linux') {
      expect(error.message).toMatch(/Restart your computer.*reboot proves/)
    } else {
      expect(error.message).toMatch(/manually delete the recovery metadata files/)
    }
  })

  it('a corrupt journal Reset REFUSES when a surviving sidecar is itself CORRUPT (unprobeable)', async () => {
    // A corrupt sidecar (e.g. a contradictory {spawning + childPid} blob, or torn bytes) has no readable
    // boot token and no verifiable pid — it MAY be a live writer, so the corrupt-journal Reset must refuse
    // rather than quarantine + delete. Proves the sidecar-scan treats 'corrupt' as a possible live writer.
    const root = makeRoot()
    const journalPath = operationJournalPath(root)
    const bin = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'x')
    writeFileSync(journalPath, '{ not json', 'utf8') // corrupt journal
    // Contradictory (mutually-exclusive) sidecar → readOperationChild returns 'corrupt'.
    writeFileSync(
      join(root, 'operation-child-orphan.json'),
      JSON.stringify({ spawning: true, childPid: 4242, childStartedAt: 1 })
    )
    const runArgv = vi.fn(async () => undefined)
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => true,
      readBootToken: () => BOOT_B // even a "rebooted" reader can't clear a corrupt (tokenless) sidecar
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    expect(existsSync(journalPath)).toBe(true) // not quarantined
    expect(runArgv).not.toHaveBeenCalled()
    expect(existsSync(bin)).toBe(true)
  })

  it('a corrupt journal Reset PROCEEDS when the surviving sidecar boot_id proves a reboot', async () => {
    // The sidecar carries the boot_id from spawn time (journal-independent), so even with a corrupt
    // journal a proven machine reboot clears the otherwise-unprobeable orphan: quarantine + rebuild.
    const root = makeRoot()
    const journalPath = operationJournalPath(root)
    writeFileSync(journalPath, '{ not json', 'utf8')
    writeSpawnIntent(root, 'orphan', BOOT_A) // orphan recorded on boot A
    let corruptBlocked = true
    const cleared = new Set<string>()
    const runArgv = vi.fn(async (argv: string[], _s, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: (p) => corruptBlocked && !cleared.has(p),
      clearPrefixBlock: (p) => cleared.add(p),
      clearCorruptBlock: () => (corruptBlocked = false),
      readBootToken: () => BOOT_B // different boot_id → reboot proven
    })

    await new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })

    // Journal quarantined, the orphan's stale sidecar removed, and the rebuild ran.
    expect(existsSync(journalPath)).toBe(false)
    expect(existsSync(join(root, 'operation-child-orphan.json'))).toBe(false)
    expect(runArgv).toHaveBeenCalled()
    expect(existsSync(pythonBin(envPrefix(root, DEFAULT_PY_ENV)))).toBe(true)
  })

  it('a corrupt journal Reset STILL refuses a live-unconfirmed prefix (guard runs before the corrupt branch)', async () => {
    // Regression: the live-unconfirmed guard must be checked BEFORE readState(). A corrupt journal used
    // to early-return (quarantine + clear + return) without ever reaching that guard, so a prefix an
    // interrupted install/prefix-write left with a possibly-live orphan would be cleared and the caller
    // would rm it out from under that worker. The two conditions co-occur here: journal corrupt AND the
    // prefix is live-unconfirmed → Reset must refuse and NOT move the journal aside or delete anything.
    const root = makeRoot()
    const journalPath = operationJournalPath(root)
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'x') // an existing interpreter that must survive the refused Reset
    writeFileSync(journalPath, '{ not json', 'utf8')
    const runArgv = vi.fn(async () => undefined)
    let corruptCleared = false
    const deps = makeDeps(root, {
      runArgv,
      isPrefixBlocked: () => true,
      clearCorruptBlock: () => {
        corruptCleared = true
      },
      // The service marked this prefix live-unconfirmed (e.g. an interrupted managed install).
      isPrefixLiveUnconfirmed: (p) => p === prefix
    })

    await expect(
      new DefaultRuntimeProvisioner(deps).repair('python', () => {}, { force: true })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    // Nothing destructive happened: the corrupt journal is untouched (NOT quarantined), the corrupt block
    // was NOT cleared, no rebuild spawned, and the existing interpreter still exists.
    expect(existsSync(journalPath)).toBe(true)
    expect(corruptCleared).toBe(false)
    expect(runArgv).not.toHaveBeenCalled()
    expect(existsSync(bin)).toBe(true)
  })

  it('a running Reset ignores a per-language cancel once past the destructive boundary', async () => {
    // Once repair clears the quarantine and rm's the prefix there is no safe stopping point: aborting
    // the rebuild would leave a missing/half-built env with the block+evidence already cleared. A
    // per-language cancel arriving while the repair is executing must be ignored (a global/undefined
    // cancel still aborts).
    const root = makeRoot()
    const prefix = envPrefix(root, DEFAULT_PY_ENV)
    const bin = pythonBin(prefix)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, 'x')
    // Holder so runArgv can close over the provisioner that is constructed with runArgv (forward ref).
    const ref: { provisioner?: DefaultRuntimeProvisioner } = {}
    // runArgv signature is (argv, signal, onChild, onBeforeSpawn) — signal is the 2nd arg.
    const runArgv = vi.fn(async (argv: string[], signal, _c, onBeforeSpawn) => {
      onBeforeSpawn?.()
      // Fire the cancel WHILE the destructive rebuild is running (well past the rm). Because this repair
      // is uninterruptible, the per-language cancel must be dropped and the run's signal NOT aborted.
      ref.provisioner?.cancel('python')
      expect(signal?.aborted).toBe(false)
      const p = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
      const b = pythonBin(p)
      mkdirSync(join(b, '..'), { recursive: true })
      writeFileSync(b, 'x')
    })
    ref.provisioner = new DefaultRuntimeProvisioner(makeDeps(root, { runArgv }))

    await ref.provisioner.repair('python', () => {})

    // The rebuild was NOT aborted and the env is intact.
    expect(runArgv).toHaveBeenCalled()
    expect(existsSync(bin)).toBe(true)
  })

  it('does not carry a cancel during repair finalization into the next operation', async () => {
    const root = makeRoot()
    const provisioner = serializeProvisioner(new DefaultRuntimeProvisioner(makeDeps(root)))

    await provisioner.repair('python', () => {}, {
      onVerified: () => {
        provisioner.cancel('python')
      }
    })

    await expect(provisioner.provisionPython(() => {})).resolves.toBeUndefined()
  })

  it('a per-language cancel is dropped while idle (does not arm a future queued Reset)', () => {
    // cancel(lang) while nothing is running/queued must be a pure no-op at this layer (no crash, no
    // lingering arm) — env-ipc.serializeProvisioner is the layer that enforces "no-op when idle" for the
    // UI, but the primitive itself must not misbehave if called directly.
    const root = makeRoot()
    const provisioner = new DefaultRuntimeProvisioner(makeDeps(root))
    expect(() => provisioner.cancel('python')).not.toThrow()
  })

  it('refuses createNamedEnvironment on a blocked named prefix', async () => {
    const root = makeRoot()
    const runArgv = vi.fn(async () => undefined)
    const deps = blocking(root, envPrefix(root, 'my-analysis'), { runArgv })
    await expect(
      new DefaultRuntimeProvisioner(deps).createNamedEnvironment('my-analysis', 'python')
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('restoreRelocatedEnvs skips a blocked prefix (leaves its lock) but restores the rest', async () => {
    const root = makeRoot()
    const dir = envsLockDir(root)
    writeRelocationLock(root, DEFAULT_PY_ENV)
    writeRelocationLock(root, 'my-analysis')

    const restored: string[] = []
    const deps = blocking(root, envPrefix(root, 'my-analysis'), {
      runArgv: async (argv) => {
        const prefix = argv[argv.findIndex((a) => a === '-p' || a === '--prefix') + 1]
        restored.push(logicalNameForPrefix(prefix))
        const bin =
          logicalNameForPrefix(prefix) === DEFAULT_PY_ENV ? pythonBin(prefix) : rBin(prefix)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, 'x')
      }
    })

    await new DefaultRuntimeProvisioner(deps).restoreRelocatedEnvs(() => {})

    // default-python restored + its lock consumed; the blocked named env was skipped and its lock kept
    // for a later launch (when the pid is gone/verifiable) rather than rebuilt over a possible survivor.
    expect(restored).toEqual([DEFAULT_PY_ENV])
    expect(existsSync(join(dir, `${DEFAULT_PY_ENV}.lock`))).toBe(false)
    expect(existsSync(join(dir, 'my-analysis.lock'))).toBe(true)
  })
})

it('forwards opaque caller context to the adapter without changing its identity', async () => {
  const root = makeRoot()
  const context = { capability: Symbol('independent-consumer') }
  const runArgv = vi.fn<ProvisionerDeps<typeof context>['runArgv']>(async () => {})
  const provisioner = new DefaultRuntimeProvisioner<typeof context>({ ...makeDeps(root), runArgv })
  try {
    await provisioner.createNamedEnvironment('analysis', 'python', ['numpy'], {
      context,
      cwd: root
    })
    const request = runArgv.mock.calls[0]?.[6]
    expect(request?.context).toBe(context)
    expect(request?.cwd).toBe(root)
    expect(request?.packages).toEqual(['numpy'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('cancels an unprepared repair queued behind a package mutation lease', async () => {
  const root = makeRoot()
  const interpreter = pythonBin(envPrefix(root, DEFAULT_PY_ENV))
  mkdirSync(dirname(interpreter), { recursive: true })
  writeFileSync(interpreter, 'original')
  const leases = new EnvironmentLeaseManager()
  const mutation = await leases.acquire(DEFAULT_PY_ENV, 'exclusive').granted
  let waiting!: () => void
  const queued = new Promise<void>((resolve) => {
    waiting = resolve
  })
  const deps = makeDeps(root)
  const rebuild = vi.fn(deps.runArgv)
  const onVerified = vi.fn()
  const provisioner = serializeProvisioner(
    new DefaultRuntimeProvisioner({
      ...deps,
      runArgv: rebuild,
      withPrefixLock: async (environment, operation) => {
        const acquisition = leases.acquire(environment, 'exclusive')
        waiting()
        const lease = await acquisition.granted
        try {
          return await operation()
        } finally {
          lease.release()
        }
      }
    })
  )
  const result = provisioner
    .repair('python', () => undefined, { onVerified })
    .catch((error) => error)
  try {
    await queued
    expect(leases.snapshot().environments[0].waiters.exclusive).toBe(1)
    provisioner.cancel('python')
    mutation.release()

    expect.soft(await result).toEqual(new Error('Runtime setup cancelled.'))
    expect.soft(readFileSync(interpreter, 'utf8')).toBe('original')
    expect.soft(rebuild).not.toHaveBeenCalled()
    expect.soft(onVerified).not.toHaveBeenCalled()
  } finally {
    mutation.release()
    leases.dispose()
    await result
  }
})
