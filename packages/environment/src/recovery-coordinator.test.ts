import { verifyExecutable } from './process-test-support'
import * as filesystem from 'node:fs/promises'
import * as runtimePaths from './runtime-paths'
import { existsSync, unlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  operationJournalPath,
  readOperationChild,
  recordOperationChildSync,
  recordSpawnIntentSync,
  RuntimeOperationJournal
} from './operation-journal'
import { NotebookRecoveryCoordinator } from './recovery-coordinator'

import {
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  envPrefix,
  importedEnvironmentLockMarkerPath,
  pythonBin,
  rBin
} from './runtime-paths'
import { retainMicromambaWorkingCache } from './windows-micromamba-working-cache'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rm: vi.fn(actual.rm) }
})

let root: string | undefined

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
    root = undefined
  }
})

const createRuntimeRoot = async (): Promise<string> => {
  root = await mkdtemp(join(tmpdir(), 'open-science-notebook-recovery-'))
  return join(root, 'runtime')
}

const beginInterruptedMaterialize = async (
  runtimeRoot: string,
  operationId: string,
  targetPath: string,
  options: { runtimeId?: string; phase?: string } = {}
): Promise<RuntimeOperationJournal> => {
  const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
  await journal.begin({
    operationId,
    kind: 'materialize',
    runtimeId: options.runtimeId ?? DEFAULT_PY_ENV,
    phase: options.phase ?? 'create-python',
    startedAt: 100,
    targetPath
  })
  return journal
}

describe('NotebookRecoveryCoordinator', () => {
  it.skipIf(process.platform === 'win32')(
    'recovers a committed install with ordinary links inside extracted Conda packages',
    async () => {
      const runtimeRoot = await createRuntimeRoot()
      const cache = join(runtimeRoot, 'pkgs')
      const downloads = join(cache, 'https', 'conda.example', 'osx-arm64')
      const extracted = join(downloads, 'r-example-1.0-0')
      await mkdir(join(extracted, 'info'), { recursive: true })
      await writeFile(join(extracted, 'info', 'index.json'), '{}')
      await symlink('libR.dylib', join(extracted, 'libR.so'))
      const file = 'r-example-1.0-0.conda'
      await writeFile(join(downloads, file), 'verified archive')
      const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
      const targetPath = join(runtimeRoot, 'envs', 'default-r')
      await journal.begin({
        operationId: 'committed-r-install',
        kind: 'install',
        runtimeId: 'managed:r:default-r',
        targetPath,
        phase: 'install-r',
        startedAt: 100,
        archivePublications: [
          {
            workingRoot: cache,
            authorizations: [
              {
                file,
                algorithm: 'sha256',
                digest: createHash('sha256').update('verified archive').digest('hex')
              }
            ]
          }
        ]
      })
      const coordinator = createRecoveryCoordinator(runtimeRoot)
      await coordinator.recover()
      expect(coordinator.isPrefixBlocked(targetPath)).toBe(false)
      expect(coordinator.isRuntimeIdBlocked('managed:r:default-r')).toBe(false)
      expect(await journal.pending()).toEqual([])
      expect(existsSync(join(cache, file))).toBe(true)
    }
  )
  it('finalizes a leftover working cache only after recovery has no blocked writer', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)
    const coordinator = createRecoveryCoordinator(runtimeRoot, undefined, {
      finalizeWorkingCache
    })

    await coordinator.recover()

    expect(finalizeWorkingCache).toHaveBeenCalledWith(runtimeRoot, {
      mode: 'current-candidates'
    })
  })

  it('publishes a committed archive intent before clearing its journal and working cache', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    const publications = [
      {
        workingRoot: 'D:\\OpenScienceTmp\\m-test',
        authorizations: [
          { file: 'python-1.conda', algorithm: 'sha256' as const, digest: 'a'.repeat(64) }
        ]
      }
    ]
    await journal.begin({
      operationId: 'publish-after-crash',
      kind: 'install',
      runtimeId: 'analysis',
      phase: 'install-python',
      startedAt: 100,
      archivePublications: publications
    })
    const publishWorkingCacheArchives = vi.fn().mockResolvedValue(undefined)
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives,
      finalizeWorkingCache
    }).recover()

    expect(publishWorkingCacheArchives).toHaveBeenCalledWith(runtimeRoot, publications)
    expect(await journal.pending()).toEqual([])
    expect(finalizeWorkingCache).toHaveBeenCalledWith(runtimeRoot, {
      mode: 'exact',
      workingRoots: [publications[0].workingRoot]
    })
  })

  it('completes publication recovery when no disposable-cache finalizer is configured', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'publish-without-finalizer',
      kind: 'install',
      runtimeId: 'analysis',
      phase: 'install-python',
      startedAt: 100,
      archivePublications: [
        {
          workingRoot: 'D:\\OpenScienceTmp\\m-test',
          authorizations: [{ file: 'python-1.conda', algorithm: 'sha256', digest: 'a'.repeat(64) }]
        }
      ]
    })

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives: vi.fn().mockResolvedValue(undefined)
    }).recover()

    expect(await journal.pending()).toEqual([])
  })

  it('retains publication evidence and the working cache when recovered publication fails', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'publish-retry',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create-python',
      startedAt: 100,
      archivePublications: [
        {
          workingRoot: 'D:\\OpenScienceTmp\\m-test',
          authorizations: [{ file: 'python-1.conda', algorithm: 'sha256', digest: 'a'.repeat(64) }]
        }
      ]
    })
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives: vi.fn().mockRejectedValue(new Error('disk full')),
      finalizeWorkingCache
    }).recover()

    expect((await journal.pending()).map(({ operationId }) => operationId)).toEqual([
      'publish-retry'
    ])
    expect(finalizeWorkingCache).not.toHaveBeenCalled()
  })

  it('cleans a distinct recovered fallback when a later publication remains retained', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    const completedRoot = 'E:\\PreviousTemp\\OpenScienceTmp\\m-complete'
    const retainedRoot = 'F:\\PreviousTemp\\OpenScienceTmp\\m-retained'
    for (const [operationId, workingRoot] of [
      ['publish-complete', completedRoot],
      ['publish-retained', retainedRoot]
    ]) {
      await journal.begin({
        operationId,
        kind: 'install',
        runtimeId: operationId,
        phase: 'install-python',
        startedAt: 100,
        archivePublications: [
          {
            workingRoot,
            authorizations: [
              {
                file: `${operationId}.conda`,
                algorithm: 'sha256',
                digest: 'a'.repeat(64)
              }
            ]
          }
        ]
      })
    }
    const publishWorkingCacheArchives = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk full'))
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives,
      finalizeWorkingCache
    }).recover()

    expect((await journal.pending()).map((record) => record.operationId)).toEqual([
      'publish-retained'
    ])
    expect(finalizeWorkingCache).toHaveBeenCalledWith(runtimeRoot, {
      mode: 'exact',
      workingRoots: [completedRoot]
    })
  })

  it('keeps the exact fallback durable until transient cleanup succeeds on a later startup', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    const workingRoot = 'E:\\PreviousTemp\\OpenScienceTmp\\m-retry'
    await journal.begin({
      operationId: 'cleanup-retry',
      kind: 'install',
      runtimeId: 'analysis',
      phase: 'install-python',
      startedAt: 100,
      archivePublications: [
        {
          workingRoot,
          authorizations: [{ file: 'analysis.conda', algorithm: 'sha256', digest: 'a'.repeat(64) }]
        }
      ]
    })
    const publishWorkingCacheArchives = vi.fn().mockResolvedValue(undefined)
    const finalizeWorkingCache = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives,
      finalizeWorkingCache
    }).recover()
    expect((await journal.pending()).map((record) => record.operationId)).toEqual(['cleanup-retry'])

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives,
      finalizeWorkingCache
    }).recover()
    expect(await journal.pending()).toEqual([])
    expect(publishWorkingCacheArchives).toHaveBeenCalledTimes(2)
  })

  it('suppresses cleanup when the journal becomes corrupt during recovery', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'corrupt-after-publication',
      kind: 'install',
      runtimeId: 'analysis',
      phase: 'install-python',
      startedAt: 100,
      archivePublications: [
        {
          workingRoot: 'D:\\OpenScienceTmp\\m-test',
          authorizations: [{ file: 'python-1.conda', algorithm: 'sha256', digest: 'a'.repeat(64) }]
        }
      ]
    })
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)
    const coordinator = createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives: async () => {
        await writeFile(operationJournalPath(runtimeRoot), '{ corrupt', 'utf8')
      },
      finalizeWorkingCache
    })

    await coordinator.recover()

    expect(coordinator.snapshot().corruptJournal).toBe(true)
    expect(finalizeWorkingCache).not.toHaveBeenCalled()
  })

  it('does not clean a cache retained under an equivalent Windows path spelling', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    const firstRoot = 'E:\\PreviousTemp\\OpenScienceTmp\\m-shared'
    const secondRoot = 'e:/previoustemp/opensciencetmp/m-shared'
    for (const [operationId, workingRoot] of [
      ['shared-published', firstRoot],
      ['shared-retained', secondRoot]
    ]) {
      await journal.begin({
        operationId,
        kind: 'install',
        runtimeId: operationId,
        phase: 'install-python',
        startedAt: 100,
        archivePublications: [
          {
            workingRoot,
            authorizations: [
              { file: `${operationId}.conda`, algorithm: 'sha256', digest: 'a'.repeat(64) }
            ]
          }
        ]
      })
    }
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      publishWorkingCacheArchives: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('disk full')),
      finalizeWorkingCache,
      workingCacheKey: (path) => win32.normalize(path).toLowerCase()
    }).recover()

    expect(finalizeWorkingCache).not.toHaveBeenCalled()
    expect((await journal.pending()).map((record) => record.operationId).sort()).toEqual([
      'shared-published',
      'shared-retained'
    ])
  })

  it('blocks an ambiguous post-mutation publication and retains the working cache', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const targetPath = join(runtimeRoot, 'envs', 'analysis')
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'publication-crash-window',
      kind: 'install',
      runtimeId: 'analysis',
      phase: 'install-python',
      startedAt: 100,
      targetPath,
      archivePublicationPending: true
    })
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)
    const coordinator = createRecoveryCoordinator(runtimeRoot, undefined, {
      finalizeWorkingCache
    })

    await coordinator.recover()

    expect(coordinator.snapshot()).toMatchObject({
      blockedPrefixes: [targetPath],
      blockedRuntimeIds: ['analysis']
    })
    expect(await journal.pending()).toHaveLength(1)
    expect(finalizeWorkingCache).not.toHaveBeenCalled()
  })

  it('releases an interrupted named create when its target environment is absent', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const targetPath = join(runtimeRoot, 'envs', 'pandas-env')
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'missing-named-create',
      kind: 'materialize',
      runtimeId: 'pandas-env',
      phase: 'create-python',
      startedAt: 100,
      targetPath,
      archivePublicationPending: true
    })
    const exitedChild = spawn(process.execPath, ['-e', 'process.exit(0)'])
    await once(exitedChild, 'exit')
    recordOperationChildSync(runtimeRoot, 'missing-named-create', {
      childPid: exitedChild.pid!,
      childStartedAt: 100
    })
    const finalizeWorkingCache = vi.fn().mockResolvedValue(true)
    const coordinator = createRecoveryCoordinator(runtimeRoot, undefined, {
      finalizeWorkingCache
    })

    expect(existsSync(targetPath)).toBe(false)

    await coordinator.recover()

    expect(coordinator.snapshot()).toMatchObject({
      blockedPrefixes: [],
      blockedRuntimeIds: []
    })
    expect(await journal.pending()).toEqual([])
    expect(readOperationChild(runtimeRoot, 'missing-named-create')).toBeUndefined()
    expect(finalizeWorkingCache).toHaveBeenCalledWith(runtimeRoot, {
      mode: 'current-candidates'
    })
    const release = await retainMicromambaWorkingCache(
      runtimeRoot,
      {
        platform: 'win32',
        canonicalize: (path) => win32.normalize(path),
        cleanup: () => true
      },
      'later-install'
    )
    await expect(release({ completedOperationId: 'later-install' })).resolves.toBe(true)
  })

  it('owns blocked and live-unconfirmed recovery state in one snapshot', async () => {
    const coordinator = createRecoveryCoordinator(await createRuntimeRoot())

    coordinator.markLiveUnconfirmed('/runtime/envs/default-python', 'managed:python:default')

    expect(coordinator.snapshot()).toMatchObject({
      readiness: 'not-started',
      blockedPrefixes: ['/runtime/envs/default-python'],
      blockedRuntimeIds: ['managed:python:default'],
      liveUnconfirmedPrefixes: ['/runtime/envs/default-python'],
      liveUnconfirmedRuntimeIds: ['managed:python:default'],
      corruptJournal: false
    })
  })

  it('keeps a corrupt journal fail-closed while allowlisting only the reset prefix', async () => {
    const runtimeRoot = await createRuntimeRoot()
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(operationJournalPath(runtimeRoot), '{ not json', 'utf8')
    const coordinator = createRecoveryCoordinator(runtimeRoot)

    await coordinator.recover()

    const resetPrefix = join(runtimeRoot, 'envs', 'default-python')
    const otherPrefix = join(runtimeRoot, 'envs', 'analysis')
    expect(coordinator.snapshot()).toMatchObject({ readiness: 'ready', corruptJournal: true })
    expect(coordinator.isPrefixBlocked(resetPrefix)).toBe(true)
    expect(coordinator.isPrefixBlocked(otherPrefix)).toBe(true)

    coordinator.allowCorruptReset(resetPrefix)

    expect(coordinator.isPrefixBlocked(resetPrefix)).toBe(false)
    expect(coordinator.isPrefixBlocked(otherPrefix)).toBe(true)
  })

  it('removes an interrupted materialize prefix that has conda metadata but no interpreter', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    await mkdir(join(prefix, 'conda-meta'), { recursive: true })
    const journal = await beginInterruptedMaterialize(runtimeRoot, 'partial-python', prefix)

    await createRecoveryCoordinator(runtimeRoot).recover()

    expect({ prefixExists: existsSync(prefix), pending: await journal.pending() }).toEqual({
      prefixExists: false,
      pending: []
    })
  })

  describe.skipIf(process.platform === 'win32')('interrupted lock import completion', () => {
    it.each([
      ['python', 'missing'],
      ['r', 'missing'],
      ['python', 'complete'],
      ['r', 'complete'],
      ['python', 'corrupt'],
      ['r', 'corrupt'],
      ['python', 'unknown-worker'],
      ['r', 'unknown-worker'],
      ['python', 'archive-pending'],
      ['r', 'archive-pending'],
      ['python', 'no-journal'],
      ['r', 'no-journal']
    ] as const)('recovers %s import with %s evidence', async (language, evidence) => {
      const runtimeRoot = await createRuntimeRoot()
      const checksum = 'a'.repeat(64)
      const name = `repro-${checksum.slice(0, 12)}`
      const prefix = envPrefix(runtimeRoot, name)
      const bin = language === 'python' ? pythonBin(prefix) : rBin(prefix)
      await mkdir(join(prefix, 'conda-meta'), { recursive: true })
      await mkdir(dirname(bin), { recursive: true })
      // Interpreter health alone cannot establish whether pip/renv restoration completed.
      const rProbe = [
        'OPEN_SCIENCE_R_HOME',
        'OPEN_SCIENCE_R_BASE_LIBRARY',
        'OPEN_SCIENCE_R_LIBRARY'
      ]
        .map((key) => `${key}=${prefix}`)
        .join('\n')
      await writeFile(
        bin,
        `#!${process.execPath}\nconsole.log(${JSON.stringify(language === 'r' ? rProbe : '')})\n`
      )
      await chmod(bin, 0o755)
      if (evidence === 'complete' || evidence === 'corrupt') {
        await writeFile(
          importedEnvironmentLockMarkerPath(prefix),
          evidence === 'complete' ? `${checksum}\n` : 'invalid'
        )
      }
      const journal =
        evidence === 'no-journal'
          ? RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
          : await beginInterruptedMaterialize(runtimeRoot, 'interrupted-import', prefix, {
              runtimeId: name,
              phase: `import-${language}`
            })
      if (evidence === 'unknown-worker') recordSpawnIntentSync(runtimeRoot, 'interrupted-import')
      if (evidence === 'archive-pending')
        await journal.update('interrupted-import', { archivePublicationPending: true })
      const coordinator = createRecoveryCoordinator(runtimeRoot)
      await coordinator.recover()
      const blocked =
        evidence === 'unknown-worker' || evidence === 'archive-pending' || evidence === 'corrupt'
      expect(existsSync(prefix)).toBe(evidence !== 'missing')
      expect(coordinator.isPrefixBlocked(prefix)).toBe(blocked)
      expect(await journal.pending()).toHaveLength(blocked ? 1 : 0)
    })
  })

  it.skipIf(process.platform === 'win32')(
    'keeps a valid managed Python prefix when host Python and pip state is hostile',
    async () => {
      const inherited = {
        HOME: process.env.HOME,
        PYTHONHOME: process.env.PYTHONHOME,
        PIP_CONFIG_FILE: process.env.PIP_CONFIG_FILE
      }
      const runtimeRoot = await createRuntimeRoot()
      const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
      const bin = pythonBin(prefix)
      await mkdir(join(prefix, 'conda-meta'), { recursive: true })
      await mkdir(dirname(bin), { recursive: true })
      await writeFile(
        bin,
        `#!${process.execPath}\n` +
          `if (process.env.HOME !== ${JSON.stringify(join(runtimeRoot, 'home'))}) process.exit(41)\n` +
          `if (process.env.PYTHONHOME || process.env.PIP_CONFIG_FILE) process.exit(42)\n` +
          `if (process.env.PYTHONNOUSERSITE !== '1') process.exit(43)\n`
      )
      await chmod(bin, 0o755)
      const journal = await beginInterruptedMaterialize(runtimeRoot, 'valid-python', prefix)
      try {
        process.env.HOME = '/host/home'
        process.env.PYTHONHOME = '/host/python'
        process.env.PIP_CONFIG_FILE = '/host/pip.conf'

        await createRecoveryCoordinator(runtimeRoot).recover()

        expect({ prefixExists: existsSync(prefix), pending: await journal.pending() }).toEqual({
          prefixExists: true,
          pending: []
        })
      } finally {
        for (const [key, value] of Object.entries(inherited)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  )

  describe.skipIf(process.platform === 'win32')('language-specific interpreter recovery', () => {
    it.each(['create-r', 'restore'])(
      'verifies the R interpreter for an interrupted %s operation',
      async (phase) => {
        const runtimeRoot = await createRuntimeRoot()
        const prefix = envPrefix(runtimeRoot, DEFAULT_R_ENV)
        await mkdir(join(prefix, 'conda-meta'), { recursive: true })
        await mkdir(dirname(pythonBin(prefix)), { recursive: true })
        await writeFile(pythonBin(prefix), `#!${process.execPath}\nprocess.exit(0)\n`)
        await chmod(pythonBin(prefix), 0o755)
        await writeFile(rBin(prefix), 'not an R interpreter')
        const journal = await beginInterruptedMaterialize(runtimeRoot, `r-${phase}`, prefix, {
          runtimeId: DEFAULT_R_ENV,
          phase
        })

        await createRecoveryCoordinator(runtimeRoot).recover()

        expect({ prefixExists: existsSync(prefix), pending: await journal.pending() }).toEqual({
          prefixExists: false,
          pending: []
        })
      }
    )
  })

  it('retains recovery evidence without touching a journal target outside managed envs', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const outside = join(dirname(runtimeRoot), 'outside')
    await mkdir(join(outside, 'conda-meta'), { recursive: true })
    const journal = await beginInterruptedMaterialize(runtimeRoot, 'outside-target', outside)

    const coordinator = createRecoveryCoordinator(runtimeRoot)
    await coordinator.recover()

    expect(existsSync(outside)).toBe(true)
    expect((await journal.pending()).map(({ operationId }) => operationId)).toEqual([
      'outside-target'
    ])
    expect(coordinator.isPrefixBlocked(outside)).toBe(true)
    expect(coordinator.isRuntimeIdBlocked(DEFAULT_PY_ENV)).toBe(true)
  })

  it('retains recovery evidence when a managed prefix resolves outside the env root', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const outside = join(dirname(runtimeRoot), 'outside')
    await mkdir(join(outside, 'conda-meta'), { recursive: true })
    await mkdir(dirname(pythonBin(outside)), { recursive: true })
    await writeFile(pythonBin(outside), 'not an interpreter')
    const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    await mkdir(dirname(prefix), { recursive: true })
    await symlink(outside, prefix, process.platform === 'win32' ? 'junction' : 'dir')
    const journal = await beginInterruptedMaterialize(runtimeRoot, 'escaping-prefix', prefix)

    const coordinator = createRecoveryCoordinator(runtimeRoot)
    await coordinator.recover()

    expect(existsSync(prefix)).toBe(true)
    expect((await journal.pending()).map(({ operationId }) => operationId)).toEqual([
      'escaping-prefix'
    ])
    expect(coordinator.isPrefixBlocked(prefix)).toBe(true)
    expect(coordinator.isRuntimeIdBlocked(DEFAULT_PY_ENV)).toBe(true)
  })

  it('retains an incomplete prefix when the managed env root resolves outside the runtime', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const outsideEnvs = join(dirname(runtimeRoot), 'outside-envs')
    await mkdir(outsideEnvs, { recursive: true })
    await mkdir(runtimeRoot, { recursive: true })
    await symlink(
      outsideEnvs,
      join(runtimeRoot, 'envs'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    await mkdir(join(prefix, 'conda-meta'), { recursive: true })
    const journal = await beginInterruptedMaterialize(runtimeRoot, 'escaping-env-root', prefix)

    const coordinator = createRecoveryCoordinator(runtimeRoot)
    await coordinator.recover()

    expect(existsSync(prefix)).toBe(true)
    expect((await journal.pending()).map(({ operationId }) => operationId)).toEqual([
      'escaping-env-root'
    ])
    expect(coordinator.isPrefixBlocked(prefix)).toBe(true)
    expect(coordinator.isRuntimeIdBlocked(DEFAULT_PY_ENV)).toBe(true)
  })

  it('retains a managed prefix symlink without deleting its sibling target', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const sibling = join(runtimeRoot, 'envs', 'sibling')
    await mkdir(join(sibling, 'conda-meta'), { recursive: true })
    const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    await symlink(sibling, prefix, process.platform === 'win32' ? 'junction' : 'dir')
    const journal = await beginInterruptedMaterialize(runtimeRoot, 'sibling-prefix', prefix)

    const coordinator = createRecoveryCoordinator(runtimeRoot)
    await coordinator.recover()

    expect(existsSync(sibling)).toBe(true)
    expect((await journal.pending()).map(({ operationId }) => operationId)).toEqual([
      'sibling-prefix'
    ])
    expect(coordinator.isPrefixBlocked(prefix)).toBe(true)
    expect(coordinator.isRuntimeIdBlocked(DEFAULT_PY_ENV)).toBe(true)
  })

  it('retains recovery evidence for a dangling managed prefix symlink', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    await mkdir(dirname(prefix), { recursive: true })
    await symlink(
      join(dirname(prefix), 'missing'),
      prefix,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    const journal = await beginInterruptedMaterialize(runtimeRoot, 'dangling-prefix', prefix)

    const coordinator = createRecoveryCoordinator(runtimeRoot)
    await coordinator.recover()

    expect((await lstat(prefix)).isSymbolicLink()).toBe(true)
    expect((await journal.pending()).map(({ operationId }) => operationId)).toEqual([
      'dangling-prefix'
    ])
    expect(coordinator.isPrefixBlocked(prefix)).toBe(true)
    expect(coordinator.isRuntimeIdBlocked(DEFAULT_PY_ENV)).toBe(true)
  })

  it('fails closed after disposal even if reset commands clear known blocks', async () => {
    const coordinator = createRecoveryCoordinator(await createRuntimeRoot())
    const prefix = '/runtime/envs/default-python'
    coordinator.markLiveUnconfirmed(prefix, 'managed:python:default')

    await coordinator.dispose()
    coordinator.clearPrefixBlock(prefix)
    coordinator.clearRuntimeBlock('managed:python:default')
    coordinator.allowCorruptReset(prefix)

    expect(coordinator.snapshot().readiness).toBe('disposed')
    expect(coordinator.isPrefixBlocked(prefix)).toBe(true)
    expect(coordinator.isRuntimeIdBlocked('managed:python:default')).toBe(true)
    await expect(coordinator.recover()).rejects.toThrow(/disposed/)
  })
})

it('blocks an interrupted install until its failed repair marker can be committed', async () => {
  const runtimeRoot = await createRuntimeRoot()
  const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
  const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
  await journal.begin({
    operationId: 'repair-write-failure',
    kind: 'install',
    runtimeId: DEFAULT_PY_ENV,
    phase: 'install-python',
    startedAt: 100,
    targetPath: prefix
  })
  const failure = Object.assign(new Error('repair registry write denied'), { code: 'EACCES' })
  const marker = vi.spyOn(runtimePaths, 'addRepairRequired').mockImplementationOnce(() => {
    throw failure
  })
  const recovery = createRecoveryCoordinator(runtimeRoot)
  try {
    await recovery.recover()
    expect(marker).toHaveBeenCalledTimes(1)
    expect(await journal.pending()).toHaveLength(1)
    expect(
      runtimePaths.isRepairRequired(
        runtimeRoot,
        runtimePaths.managedRepairRegistryKey(DEFAULT_PY_ENV, 'python')
      )
    ).toBe(false)
    expect(recovery.isPrefixBlocked(prefix)).toBe(true)
    await recovery.ensureReady()
    expect(await journal.pending()).toHaveLength(0)
    expect(
      runtimePaths.isRepairRequired(
        runtimeRoot,
        runtimePaths.managedRepairRegistryKey(DEFAULT_PY_ENV, 'python')
      )
    ).toBe(true)
    expect(recovery.isPrefixBlocked(prefix)).toBe(false)
  } finally {
    marker.mockRestore()
  }
})

it.each(['python', 'r', 'external'] as const)(
  'retains only the affected %s install identity when journal completion fails',
  async (kind) => {
    const runtimeRoot = await createRuntimeRoot()
    const language = kind === 'r' ? 'r' : 'python'
    const runtimeId =
      kind === 'external' ? join(runtimeRoot, 'external-python') : `analysis-${kind}`
    const prefix = kind === 'external' ? undefined : envPrefix(runtimeRoot, runtimeId)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'incomplete-commit',
      kind: 'install',
      runtimeId,
      phase: `install-${language}`,
      startedAt: 100,
      ...(prefix ? { targetPath: prefix } : {})
    })
    const complete = vi.spyOn(journal, 'complete').mockRejectedValueOnce(new Error('commit EIO'))
    const recovery = createRecoveryCoordinator(runtimeRoot)
    try {
      await recovery.recover()
      expect(await journal.pending()).toHaveLength(1)
      expect.soft(recovery.isRuntimeIdBlocked(runtimeId)).toBe(true)
      if (prefix) expect.soft(recovery.isPrefixBlocked(prefix)).toBe(true)
      expect(recovery.isPrefixBlocked(envPrefix(runtimeRoot, 'unrelated'))).toBe(false)
      expect(recovery.isRuntimeIdBlocked('unrelated')).toBe(false)
      await recovery.ensureReady()
      expect(await journal.pending()).toEqual([])
      expect(recovery.isRuntimeIdBlocked(runtimeId)).toBe(false)
    } finally {
      complete.mockRestore()
    }
  }
)

it.each(['download', 'materialize'] as const)(
  'blocks and retries an interrupted %s after its cleanup fails',
  async (kind) => {
    const runtimeRoot = await createRuntimeRoot()
    const targetPath =
      kind === 'download'
        ? join(runtimeRoot, 'packs', '.incoming-test')
        : envPrefix(runtimeRoot, 'analysis')
    await mkdir(targetPath, { recursive: true })
    const canonicalTargetPath = await filesystem.realpath(targetPath)
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'cleanup-failure',
      kind,
      runtimeId: 'analysis',
      phase: kind === 'download' ? 'download' : 'create-python',
      startedAt: 100,
      targetPath
    })
    const { rm: remove } =
      await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const failure = vi.spyOn(filesystem, 'rm').mockImplementation(async (path, options) => {
      if (path === targetPath || path === canonicalTargetPath)
        throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' })
      return remove(path, options)
    })
    const recovery = createRecoveryCoordinator(runtimeRoot)
    try {
      await recovery.recover()
      expect(await journal.pending()).toHaveLength(1)
      expect(recovery.isPrefixBlocked(targetPath)).toBe(true)
      expect(recovery.isPrefixBlocked(envPrefix(runtimeRoot, 'unrelated'))).toBe(false)
      failure.mockRestore()
      await recovery.ensureReady()
      expect(await journal.pending()).toEqual([])
      expect(recovery.isPrefixBlocked(targetPath)).toBe(false)
    } finally {
      failure.mockRestore()
    }
  }
)

it('removes archives of retired pack versions at startup and keeps their metadata', async () => {
  const runtimeRoot = await createRuntimeRoot()
  const writePack = async (version: number, files: Record<string, string>): Promise<string> => {
    const dir = join(runtimeRoot, 'packs', String(version), 'win-64', 'python-3.12')
    await mkdir(dir, { recursive: true })
    for (const [name, bytes] of Object.entries(files)) await writeFile(join(dir, name), bytes)
    return dir
  }
  const retired = await writePack(1, {
    'python-3.12.lock': 'lock',
    'path-budget.json': '{"maxEnvRelativePath":225}',
    'a-1.0-0.conda': 'retired archive'
  })
  const current = await writePack(2, { 'python-3.12.lock': 'lock', 'a-1.0-0.conda': 'current' })

  await createRecoveryCoordinator(runtimeRoot).recover()

  expect(existsSync(join(retired, 'a-1.0-0.conda'))).toBe(false)
  expect(existsSync(join(retired, 'python-3.12.lock'))).toBe(true)
  expect(existsSync(join(retired, 'path-budget.json'))).toBe(true)
  expect(existsSync(join(current, 'a-1.0-0.conda'))).toBe(true)
})

it('rechecks only startup leftovers while preserving new operations and their cache', async () => {
  const runtimeRoot = await createRuntimeRoot()
  const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
  const journal = await beginInterruptedMaterialize(runtimeRoot, 'old-worker', prefix)
  await journal.update('old-worker', { childPid: process.pid, childStartedAt: Date.now() })
  const recovery = createRecoveryCoordinator(runtimeRoot)
  await recovery.recover()
  expect(recovery.status()).toMatchObject({
    checkedAt: expect.any(Number),
    operations: [{ operationId: 'old-worker', reason: 'child-unconfirmed', targetPath: prefix }]
  })
  const newStaging = join(runtimeRoot, 'packs', '.cache', 'new-download')
  await mkdir(newStaging, { recursive: true })
  await writeFile(join(newStaging, 'keep'), 'in-progress')
  await journal.begin({
    operationId: 'new-download',
    kind: 'download',
    runtimeId: 'new',
    phase: 'fetch-python',
    startedAt: Date.now(),
    targetPath: newStaging
  })
  await recovery.ensureReady()
  expect((await journal.pending()).map((record) => record.operationId)).toEqual([
    'old-worker',
    'new-download'
  ])
  expect(existsSync(join(newStaging, 'keep'))).toBe(true)
  expect(recovery.isPrefixBlocked(newStaging)).toBe(false)
  expect(recovery.status().operations).toHaveLength(1)
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' })
  })
  try {
    await Promise.all([recovery.ensureReady(), recovery.ensureReady()])
    expect(recovery.isPrefixBlocked(prefix)).toBe(false)
    expect(recovery.status().operations).toEqual([])
    expect((await journal.pending()).map((record) => record.operationId)).toEqual(['new-download'])
    expect(existsSync(join(newStaging, 'keep'))).toBe(true)
  } finally {
    kill.mockRestore()
  }
})

it('removes stale recovery details after explicit repair clears the affected block', async () => {
  const runtimeRoot = await createRuntimeRoot()
  const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
  const journal = await beginInterruptedMaterialize(runtimeRoot, 'repair-cleared', prefix)
  await journal.update('repair-cleared', { childPid: process.pid, childStartedAt: Date.now() })
  const recovery = createRecoveryCoordinator(runtimeRoot)
  await recovery.recover()
  expect(recovery.status().operations).toHaveLength(1)
  // The authorized repair owner clears its journal before releasing the coordinator's block.
  await journal.complete('repair-cleared')
  recovery.clearPrefixBlock(prefix)
  expect(recovery.status().operations).toEqual([])
})

const createRecoveryCoordinator = (
  root: string,
  policy?: ConstructorParameters<typeof NotebookRecoveryCoordinator>[1],
  deps: Partial<import('./recovery-coordinator').NotebookRecoveryCoordinatorDeps> = {}
): NotebookRecoveryCoordinator =>
  new NotebookRecoveryCoordinator(root, policy, { verifyExecutable, ...deps })

it('reclaims verified current pack archives only after clean startup recovery', async () => {
  const root = await createRuntimeRoot()
  const id = 'python-3.12'
  const pack = runtimePaths.runtimePackDir(
    root,
    runtimePaths.DEFAULT_ENV_VERSION,
    runtimePaths.runtimeSubdir(),
    id
  )
  const pkgs = runtimePaths.pkgsCache(root)
  const file = 'archive-1-0.conda'
  const bytes = 'verified package'
  const checksum = createHash('md5').update(bytes).digest('hex')
  await mkdir(pack, { recursive: true })
  await mkdir(pkgs, { recursive: true })
  await writeFile(
    join(pack, id + '.lock'),
    `@EXPLICIT\nhttps://host/packages/${file}#${checksum}\n`
  )
  await writeFile(join(pack, file), bytes)
  await writeFile(join(pkgs, file), bytes)
  const removal = {
    remove: vi.fn((root: string, parent: string, name: string) =>
      unlinkSync(join(root, parent, name))
    ),
    recover: vi.fn()
  }
  const recover = (finalized = true): Promise<void> =>
    createRecoveryCoordinator(root, undefined, {
      packArchiveRemoval: removal,
      finalizeWorkingCache: async () => finalized
    }).recover()
  const journal = operationJournalPath(root)
  await mkdir(dirname(journal), { recursive: true })
  await writeFile(journal, '{')
  await recover()
  expect(existsSync(join(pack, file))).toBe(true)
  await rm(journal)
  await recover(false)
  expect(removal.remove).not.toHaveBeenCalled()
  await recover()
  expect(existsSync(join(pack, file))).toBe(false)
  expect(await filesystem.readFile(join(pkgs, file), 'utf8')).toBe(bytes)
  expect(existsSync(join(pack, id + '.lock'))).toBe(true)
})

describe('startup retry of Windows legacy default-prefix cleanup', () => {
  const prepareCommittedShortPython = async (runtimeRoot: string): Promise<string> => {
    const shortPrefix = runtimePaths.envPrefix(runtimeRoot, DEFAULT_PY_ENV, 'linux')
    const short = join(dirname(shortPrefix), runtimePaths.envDirectoryName(DEFAULT_PY_ENV, 'win32'))
    await mkdir(short, { recursive: true })
    await writeFile(pythonBin(short, 'win32'), 'python')
    runtimePaths.writeReadyMarker(
      runtimeRoot,
      runtimePaths.DEFAULT_ENV_VERSION,
      't',
      runtimePaths.envDirectoryName(DEFAULT_PY_ENV, 'win32')
    )
    const legacy = runtimePaths.legacyDefaultEnvPrefix(runtimeRoot, DEFAULT_PY_ENV)
    await mkdir(join(legacy, 'Lib'), { recursive: true })
    await writeFile(join(legacy, 'Lib', 'locked.pyd'), 'old')
    return legacy
  }

  it('removes the legacy prefix once the short prefix is committed, ready and unused', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const legacy = await prepareCommittedShortPython(runtimeRoot)
    const hasUnreapedKernelProcesses = vi.fn(() => false)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      platform: 'win32',
      hasUnreapedKernelProcesses
    }).recover()

    expect(existsSync(legacy)).toBe(false)
    expect(hasUnreapedKernelProcesses).toHaveBeenCalledWith(DEFAULT_PY_ENV)
    // R was never provisioned, so its legacy prefix is not considered.
    expect(hasUnreapedKernelProcesses).not.toHaveBeenCalledWith(DEFAULT_R_ENV)
  })

  it('keeps the legacy prefix while a kernel receipt may still use it', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const legacy = await prepareCommittedShortPython(runtimeRoot)

    await createRecoveryCoordinator(runtimeRoot, undefined, {
      platform: 'win32',
      hasUnreapedKernelProcesses: (environment) => environment === DEFAULT_PY_ENV
    }).recover()

    expect(existsSync(join(legacy, 'Lib', 'locked.pyd'))).toBe(true)
  })

  it('keeps the legacy prefix without in-use evidence, off Windows, or before the short prefix is ready', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const legacy = await prepareCommittedShortPython(runtimeRoot)

    await createRecoveryCoordinator(runtimeRoot, undefined, { platform: 'win32' }).recover()
    await createRecoveryCoordinator(runtimeRoot, undefined, {
      platform: 'linux',
      hasUnreapedKernelProcesses: () => false
    }).recover()
    // A legacy-layout marker still names the legacy prefix as the committed environment.
    runtimePaths.writeReadyMarker(runtimeRoot, runtimePaths.DEFAULT_ENV_VERSION, 't')
    await createRecoveryCoordinator(runtimeRoot, undefined, {
      platform: 'win32',
      hasUnreapedKernelProcesses: () => false
    }).recover()

    expect(existsSync(join(legacy, 'Lib', 'locked.pyd'))).toBe(true)
  })

  it('keeps a legacy prefix that recovery still blocks', async () => {
    const runtimeRoot = await createRuntimeRoot()
    const legacy = await prepareCommittedShortPython(runtimeRoot)
    await beginInterruptedMaterialize(runtimeRoot, 'legacy-writer', legacy)
    recordSpawnIntentSync(runtimeRoot, 'legacy-writer')

    const coordinator = createRecoveryCoordinator(runtimeRoot, undefined, {
      platform: 'win32',
      hasUnreapedKernelProcesses: () => false
    })
    await coordinator.recover()

    expect(coordinator.isPrefixBlocked(legacy)).toBe(true)
    expect(existsSync(join(legacy, 'Lib', 'locked.pyd'))).toBe(true)
  })
})
