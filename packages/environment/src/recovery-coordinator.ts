import { existsSync } from 'node:fs'
import { lstat, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import type { NotebookRecoveryStatus } from './contracts'

import { createLogger } from '@aipoch/diagnostics/node'
import {
  operationJournalPath,
  readOperationChild,
  removeOperationChildSync,
  RuntimeOperationJournal,
  type RuntimeOperationRecord
} from './operation-journal'
import { micromambaCacheLockKey } from './micromamba-cache'
import {
  pruneCurrentPackArchives,
  pruneStalePackArchives,
  type PackArchiveRemoval
} from './pack-content'
import {
  publishRecoveredMicromambaArchives,
  type WorkingCacheFinalizationTarget
} from './windows-micromamba-working-cache'
import { type WorkingCacheArchivePublication } from './windows-micromamba-working-cache'
import { defaultOperationChildLiveness } from './operation-recovery'
import { reconcileInterruptedOperations } from './operation-recovery'
import { buildManagedRuntimeProcessEnvironment } from './process-environment'
import type { VerifyExecutableOptions } from './provisioner-runtime'
import {
  addRepairRequired,
  DEFAULT_ENV_VERSION,
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  envDirectoryName,
  envPrefix,
  importedEnvironmentLockMarkerPath,
  legacyDefaultEnvPrefix,
  pythonBin,
  pythonReady,
  rBin,
  readReadyMarker,
  readRReadyMarker,
  rReady
} from './runtime-paths'
import { NotebookRuntimeRepairPolicy } from './runtime-repair-policy'

const log = createLogger('notebook:recovery')

const isPathInside = (root: string, candidate: string): boolean => {
  const nested = relative(root, candidate)
  return nested !== '' && !isAbsolute(nested) && nested !== '..' && !nested.startsWith(`..${sep}`)
}

const isDirectChild = (root: string, candidate: string): boolean =>
  isPathInside(root, candidate) && !relative(root, candidate).includes(sep)

export type NotebookRecoveryReadiness =
  'not-started' | 'recovering' | 'ready' | 'failed' | 'disposed'

export type NotebookRecoverySnapshot = {
  readiness: NotebookRecoveryReadiness
  blockedPrefixes: string[]
  blockedRuntimeIds: string[]
  liveUnconfirmedPrefixes: string[]
  liveUnconfirmedRuntimeIds: string[]
  corruptJournal: boolean
  lastFailure?: Error
}

export type NotebookRecoveryCoordinatorDeps = {
  packArchiveRemoval?: PackArchiveRemoval
  verifyExecutable: (bin: string, options: VerifyExecutableOptions) => Promise<void>
  finalizeWorkingCache?: (
    runtimeRoot: string,
    target: WorkingCacheFinalizationTarget
  ) => Promise<boolean>
  publishWorkingCacheArchives?: (
    runtimeRoot: string,
    publications: readonly WorkingCacheArchivePublication[]
  ) => Promise<void>
  workingCacheKey?: (path: string) => string
  // Reports on-disk kernel receipts for a logical environment (the same evidence the provisioner
  // consults before removing a prefix). Startup retries Windows legacy default-prefix cleanup only
  // when this is wired; without in-use evidence the legacy prefixes are left untouched.
  hasUnreapedKernelProcesses?: (environment: string) => boolean
  platform?: NodeJS.Platform
}

export class NotebookRecoveryCoordinator {
  private startupOperationIds: Set<string> | undefined
  private checkedAt: number | undefined
  private retainedOperations: NotebookRecoveryStatus['operations'] = []
  private recoveryComplete: Promise<void> | undefined
  private recoveryInFlight: Promise<void> | undefined
  private readiness: NotebookRecoveryReadiness = 'not-started'
  private lastFailure: Error | undefined
  private readonly blockedPrefixes = new Set<string>()
  private readonly blockedRuntimeIds = new Set<string>()
  private readonly startupBlockedPrefixes = new Set<string>()
  private readonly startupBlockedRuntimeIds = new Set<string>()
  private readonly corruptResetAllowlist = new Set<string>()
  private readonly liveUnconfirmedPrefixes = new Set<string>()
  private readonly liveUnconfirmedRuntimeIds = new Set<string>()
  private recoveryCorrupt = false
  private disposed = false

  constructor(
    private readonly runtimeRoot: string,
    private readonly repairPolicy: Pick<
      NotebookRuntimeRepairPolicy,
      'recoveryMarker'
    > = new NotebookRuntimeRepairPolicy(runtimeRoot),
    private readonly deps: NotebookRecoveryCoordinatorDeps
  ) {}

  async recover(): Promise<void> {
    if (this.disposed) throw new Error('Notebook recovery coordinator is disposed.')
    if (this.recoveryInFlight) {
      await this.recoveryInFlight
      return
    }

    this.readiness = 'recovering'
    this.lastFailure = undefined
    const run = this.reconcile()
    this.recoveryInFlight = run
    this.recoveryComplete = run.then(
      () => undefined,
      () => undefined
    )
    try {
      await run
      if (!this.disposed) this.readiness = 'ready'
    } catch (error) {
      this.lastFailure = error instanceof Error ? error : new Error(String(error))
      if (!this.disposed) this.readiness = 'failed'
      throw error
    } finally {
      this.checkedAt = Date.now()
      if (this.recoveryInFlight === run) this.recoveryInFlight = undefined
    }
  }

  async ensureReady(): Promise<void> {
    if (this.disposed) throw new Error('Notebook recovery coordinator is disposed.')
    if (this.recoveryComplete) await this.recoveryComplete
    if (
      this.startupBlockedPrefixes.size > 0 ||
      this.startupBlockedRuntimeIds.size > 0 ||
      this.recoveryCorrupt
    ) {
      await this.recover()
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.readiness = 'disposed'
    await this.recoveryInFlight?.catch(() => undefined)
  }

  status(): NotebookRecoveryStatus {
    return {
      checkedAt: this.checkedAt,
      corruptJournal: this.recoveryCorrupt,
      operations: this.retainedOperations
        .filter(
          (operation) =>
            this.startupBlockedRuntimeIds.has(operation.runtimeId) ||
            (operation.targetPath !== undefined &&
              this.startupBlockedPrefixes.has(operation.targetPath))
        )
        .map((operation) => ({ ...operation }))
    }
  }

  snapshot(): NotebookRecoverySnapshot {
    return {
      readiness: this.readiness,
      blockedPrefixes: Array.from(this.blockedPrefixes).sort(),
      blockedRuntimeIds: Array.from(this.blockedRuntimeIds).sort(),
      liveUnconfirmedPrefixes: Array.from(this.liveUnconfirmedPrefixes).sort(),
      liveUnconfirmedRuntimeIds: Array.from(this.liveUnconfirmedRuntimeIds).sort(),
      corruptJournal: this.recoveryCorrupt,
      lastFailure: this.lastFailure
    }
  }

  isPrefixBlocked(prefix: string): boolean {
    if (this.disposed || this.blockedPrefixes.has(prefix)) return true
    return this.recoveryCorrupt && !this.corruptResetAllowlist.has(prefix)
  }

  isRuntimeIdBlocked(runtimeId: string): boolean {
    return this.disposed || this.blockedRuntimeIds.has(runtimeId)
  }

  isGloballyBlocked(): boolean {
    return this.disposed || this.recoveryCorrupt
  }

  clearPrefixBlock(prefix: string): void {
    this.blockedPrefixes.delete(prefix)
    this.startupBlockedPrefixes.delete(prefix)
  }

  clearRuntimeBlock(runtimeId: string): void {
    this.blockedRuntimeIds.delete(runtimeId)
    this.startupBlockedRuntimeIds.delete(runtimeId)
  }

  allowCorruptReset(prefix: string): void {
    this.corruptResetAllowlist.add(prefix)
  }

  markLiveUnconfirmed(prefix: string, runtimeId?: string): void {
    this.blockedPrefixes.add(prefix)
    this.liveUnconfirmedPrefixes.add(prefix)
    if (runtimeId) {
      this.blockedRuntimeIds.add(runtimeId)
      this.liveUnconfirmedRuntimeIds.add(runtimeId)
    }
  }

  markRuntimeLiveUnconfirmed(runtimeId: string): void {
    this.blockedRuntimeIds.add(runtimeId)
    this.liveUnconfirmedRuntimeIds.add(runtimeId)
  }

  isPrefixLiveUnconfirmed(prefix: string): boolean {
    return this.liveUnconfirmedPrefixes.has(prefix)
  }

  private async reconcile(): Promise<void> {
    const nextStartupBlockedPrefixes = new Set<string>()
    const nextStartupBlockedRuntimeIds = new Set<string>()
    const publishedArchiveRecords: RuntimeOperationRecord[] = []
    let recoveryIncomplete = false

    const initialRecovery = this.startupOperationIds === undefined
    if (initialRecovery) {
      await rm(join(this.runtimeRoot, 'packs', '.cache'), { recursive: true, force: true }).catch(
        () => undefined
      )
      // Retired pack versions are never fetched again; their archives only duplicate runtime/pkgs.
      // Startup is the safe point: no fetch owns a retired version, and a future fetch rebuilds its
      // own pack directory from the bundle or CDN.
      const pruned = await pruneStalePackArchives(this.runtimeRoot).catch((error: unknown) => {
        log.warn('retired runtime pack archives were not removed', {
          error: error instanceof Error ? error.message : String(error)
        })
        return 0
      })
      if (pruned > 0) log.info('removed retired runtime pack archives', { bytes: pruned })
    }
    const journal = RuntimeOperationJournal.forPath(operationJournalPath(this.runtimeRoot))
    const startupState = await journal.readState()
    if (startupState === 'corrupt') {
      log.error('operation journal is unreadable; blocking all runtime writes until recovery')
      this.recoveryCorrupt = true
      return
    }

    this.startupOperationIds ??= new Set(startupState.records.map((record) => record.operationId))
    this.retainedOperations = []
    const reconciled = await reconcileInterruptedOperations(journal, {
      operationIds: this.startupOperationIds,
      operationChildLiveness: defaultOperationChildLiveness,
      hydrateInterruptedChild: (record) => {
        const state = readOperationChild(this.runtimeRoot, record.operationId)
        if (state === undefined) return record
        if (state === 'corrupt' || 'spawning' in state) {
          return {
            ...record,
            childPid: undefined,
            childStartedAt: undefined,
            childStartToken: undefined,
            spawnAttempted: true
          }
        }
        return { ...record, ...state }
      },
      cleanStaging: async (record) => {
        if (record.targetPath) await rm(record.targetPath, { recursive: true, force: true })
      },
      verifyOrRebuildEnv: async (record) => {
        const targetPath = record.targetPath
        if (!targetPath) return
        const rejectUnsafe = (message: string): never => {
          nextStartupBlockedPrefixes.add(targetPath)
          nextStartupBlockedRuntimeIds.add(record.runtimeId)
          throw new Error(message)
        }
        const envsRoot = join(this.runtimeRoot, 'envs')
        if (!isDirectChild(envsRoot, targetPath)) {
          rejectUnsafe('Interrupted environment target is outside the managed runtime root.')
        }
        const targetStat = await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined
          return rejectUnsafe('Interrupted environment target could not be validated.')
        })
        if (!targetStat) return
        if (targetStat.isSymbolicLink()) {
          rejectUnsafe('Interrupted environment target must not be a symbolic link.')
        }
        const [canonicalRuntimeRoot, canonicalEnvsRoot, canonicalPrefix] = await Promise.all([
          realpath(this.runtimeRoot),
          realpath(envsRoot),
          realpath(targetPath)
        ]).catch(() => rejectUnsafe('Interrupted environment paths could not be validated.'))
        if (
          canonicalEnvsRoot !== join(canonicalRuntimeRoot, 'envs') ||
          !isDirectChild(canonicalEnvsRoot, canonicalPrefix)
        ) {
          rejectUnsafe('Interrupted environment target escapes the managed runtime root.')
        }
        if (record.phase === 'import-python' || record.phase === 'import-r') {
          // This exact journal target belongs to an interrupted import. A runnable Conda
          // interpreter does not prove that its native packages finished restoring. Only the
          // marker written after restoration and verification permits retaining that import.
          // Child liveness and archive-publication barriers are checked before this callback.
          const markerPath = importedEnvironmentLockMarkerPath(canonicalPrefix)
          const marker = await lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined
            return rejectUnsafe('Interrupted import completion marker could not be read.')
          })
          if (!marker) {
            await rm(canonicalPrefix, { recursive: true, force: true }).catch(() =>
              rejectUnsafe('Interrupted import could not be removed for retry.')
            )
            return
          }
          if (!marker.isFile() || marker.isSymbolicLink() || marker.size > 65) {
            rejectUnsafe('Interrupted import completion marker is invalid.')
          }
          const checksum = await readFile(markerPath, 'utf8').catch(() =>
            rejectUnsafe('Interrupted import completion marker could not be read.')
          )
          if (!/^[a-f0-9]{64}\n?$/u.test(checksum)) {
            rejectUnsafe('Interrupted import completion marker is invalid.')
          }
        }
        const language =
          record.phase.endsWith('-r') ||
          (record.phase === 'restore' && record.runtimeId === DEFAULT_R_ENV)
            ? 'r'
            : record.phase.endsWith('-python') ||
                (record.phase === 'restore' && record.runtimeId === DEFAULT_PY_ENV)
              ? 'python'
              : undefined
        const expectedBin =
          language === 'r'
            ? rBin(targetPath)
            : language === 'python'
              ? pythonBin(targetPath)
              : undefined
        const bin = expectedBin
          ? existsSync(expectedBin)
            ? expectedBin
            : undefined
          : [pythonBin(targetPath), rBin(targetPath)].find((candidate) => existsSync(candidate))
        if (existsSync(join(targetPath, 'conda-meta')) && bin) {
          const canonicalBin = await realpath(bin).catch(() =>
            rejectUnsafe('Interrupted environment executable could not be validated.')
          )
          if (!isPathInside(canonicalPrefix, canonicalBin)) {
            rejectUnsafe('Interrupted environment executable escapes the managed runtime root.')
          }
          try {
            const executableLanguage = language ?? (bin === pythonBin(targetPath) ? 'python' : 'r')
            await this.deps.verifyExecutable(canonicalBin, {
              prefix: canonicalPrefix,
              env: buildManagedRuntimeProcessEnvironment(this.runtimeRoot, {
                language: executableLanguage,
                prefix: canonicalPrefix
              }),
              completeEnv: true
            })
            return
          } catch {
            // An interrupted mutation can leave an interpreter file before the prefix is runnable.
          }
        }
        await rm(canonicalPrefix, { recursive: true, force: true })
      },
      markRepairRequired: async (record) => {
        if (!record.runtimeId) return
        const marker = this.repairPolicy.recoveryMarker(record)
        addRepairRequired(this.runtimeRoot, marker.key, marker.reason)
      },
      blockUnknownChildTarget: async (record) => {
        if (record.kind === 'install') nextStartupBlockedRuntimeIds.add(record.runtimeId)
        if (record.targetPath) nextStartupBlockedPrefixes.add(record.targetPath)
      },
      canDiscardPendingArchivePublication: async (record) => {
        if (
          record.kind !== 'materialize' ||
          !/^create-(python|r)$/.test(record.phase) ||
          !record.targetPath ||
          !isDirectChild(join(this.runtimeRoot, 'envs'), record.targetPath)
        ) {
          return false
        }
        try {
          await lstat(record.targetPath)
          return false
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ENOENT'
        }
      },
      publishArchives: async (record) => {
        const publish = this.deps.publishWorkingCacheArchives ?? publishRecoveredMicromambaArchives
        await publish(this.runtimeRoot, record.archivePublications ?? [])
        publishedArchiveRecords.push(record)
      },
      deferArchiveCompletion: true,
      onRetained: (record, reason) => {
        this.retainedOperations.push({
          operationId: record.operationId,
          runtimeId: record.runtimeId,
          targetPath: record.targetPath,
          reason
        })
        recoveryIncomplete = true
        // A failed repair or journal commit is no safer than an unconfirmed writer. Keep the
        // existing admission block until the retained operation can be reconciled durably.
        if (record.kind === 'install') nextStartupBlockedRuntimeIds.add(record.runtimeId)
        if (record.targetPath) nextStartupBlockedPrefixes.add(record.targetPath)
      }
    })

    for (const prefix of this.startupBlockedPrefixes) {
      if (!nextStartupBlockedPrefixes.has(prefix) && !this.liveUnconfirmedPrefixes.has(prefix)) {
        this.blockedPrefixes.delete(prefix)
      }
    }
    for (const runtimeId of this.startupBlockedRuntimeIds) {
      if (
        !nextStartupBlockedRuntimeIds.has(runtimeId) &&
        !this.liveUnconfirmedRuntimeIds.has(runtimeId)
      ) {
        this.blockedRuntimeIds.delete(runtimeId)
      }
    }
    this.startupBlockedPrefixes.clear()
    this.startupBlockedRuntimeIds.clear()
    for (const prefix of nextStartupBlockedPrefixes) {
      this.startupBlockedPrefixes.add(prefix)
      this.blockedPrefixes.add(prefix)
    }
    for (const runtimeId of nextStartupBlockedRuntimeIds) {
      this.startupBlockedRuntimeIds.add(runtimeId)
      this.blockedRuntimeIds.add(runtimeId)
    }
    this.recoveryCorrupt = false
    this.corruptResetAllowlist.clear()

    for (const record of reconciled) {
      if (!record.archivePublications) {
        removeOperationChildSync(this.runtimeRoot, record.operationId)
      }
    }
    const retainedState = await journal.readState()
    const finalizedWorkingRootKeys = new Set<string>()
    const workingCacheKey = this.deps.workingCacheKey ?? micromambaCacheLockKey
    if (
      retainedState !== 'corrupt' &&
      !retainedState.records.some((record) => record.archivePublicationPending === true)
    ) {
      const publishedOperationIds = new Set(
        publishedArchiveRecords.map((record) => record.operationId)
      )
      const retainedWorkingRootKeys = new Set(
        retainedState.records.flatMap((record) =>
          publishedOperationIds.has(record.operationId)
            ? []
            : (record.archivePublications?.map((publication) =>
                workingCacheKey(publication.workingRoot)
              ) ?? [])
        )
      )
      const publishedWorkingRoots = new Map<string, string>()
      for (const record of publishedArchiveRecords) {
        for (const publication of record.archivePublications ?? []) {
          const key = workingCacheKey(publication.workingRoot)
          if (!retainedWorkingRootKeys.has(key))
            publishedWorkingRoots.set(key, publication.workingRoot)
        }
      }
      for (const [key, workingRoot] of publishedWorkingRoots) {
        const finalized = this.deps.finalizeWorkingCache
          ? await this.deps.finalizeWorkingCache(this.runtimeRoot, {
              mode: 'exact',
              workingRoots: [workingRoot]
            })
          : true
        if (finalized) {
          finalizedWorkingRootKeys.add(key)
        }
      }
      for (const record of publishedArchiveRecords) {
        const recordKeys = (record.archivePublications ?? []).map((publication) =>
          workingCacheKey(publication.workingRoot)
        )
        if (recordKeys.every((key) => finalizedWorkingRootKeys.has(key))) {
          await journal.complete(record.operationId)
          removeOperationChildSync(this.runtimeRoot, record.operationId)
        } else {
          recoveryIncomplete = true
        }
      }
    } else if (retainedState === 'corrupt') {
      recoveryIncomplete = true
      this.recoveryCorrupt = true
    }
    if (
      initialRecovery &&
      nextStartupBlockedPrefixes.size === 0 &&
      nextStartupBlockedRuntimeIds.size === 0 &&
      !recoveryIncomplete
    ) {
      const finalized = await this.deps.finalizeWorkingCache?.(this.runtimeRoot, {
        mode: 'current-candidates'
      })
      if (
        finalized !== false &&
        this.deps.packArchiveRemoval &&
        retainedState !== 'corrupt' &&
        retainedState.records.length === 0 &&
        !this.blockedPrefixes.size &&
        !this.blockedRuntimeIds.size
      ) {
        try {
          const bytes = await pruneCurrentPackArchives(
            this.runtimeRoot,
            this.deps.packArchiveRemoval
          )
          if (bytes > 0) log.info('removed verified current runtime pack archives', { bytes })
        } catch (error) {
          log.warn('current runtime pack maintenance failed', {
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }
    if (initialRecovery) await this.cleanupLegacyDefaultPrefixes()
  }

  // Windows defaults moved from envs/default-python|default-r to short reserved directories. The
  // provisioner removes the old prefix after a provision or restore, but a locked file (for example a
  // kernel that was still running) leaves it behind. Retry once per startup after journal recovery,
  // only when the short prefix is the committed, ready environment and nothing may still use the old
  // one: no recovery block on it and no unreaped kernel receipt for that environment.
  private async cleanupLegacyDefaultPrefixes(): Promise<void> {
    const platform = this.deps.platform ?? process.platform
    const hasUnreapedKernelProcesses = this.deps.hasUnreapedKernelProcesses
    if (platform !== 'win32' || !hasUnreapedKernelProcesses) return
    for (const name of [DEFAULT_PY_ENV, DEFAULT_R_ENV] as const) {
      const legacy = legacyDefaultEnvPrefix(this.runtimeRoot, name)
      if (envPrefix(this.runtimeRoot, name, platform) === legacy) continue
      // Only a marker written for the short prefix proves the migration committed there.
      const marker =
        name === DEFAULT_PY_ENV
          ? readReadyMarker(this.runtimeRoot)
          : readRReadyMarker(this.runtimeRoot)
      if (marker?.prefixDirectory?.toLowerCase() !== envDirectoryName(name, platform).toLowerCase())
        continue
      const ready =
        name === DEFAULT_PY_ENV
          ? pythonReady(this.runtimeRoot, DEFAULT_ENV_VERSION, platform)
          : rReady(this.runtimeRoot, DEFAULT_ENV_VERSION, platform)
      if (!ready || this.isPrefixBlocked(legacy) || hasUnreapedKernelProcesses(name)) continue
      if (!(await lstat(legacy).catch(() => undefined))) continue
      await rm(legacy, { recursive: true, force: true }).catch((error: unknown) => {
        log.warn('legacy default environment prefix was not removed', {
          environment: name,
          error: error instanceof Error ? error.message : String(error)
        })
      })
    }
  }
}
