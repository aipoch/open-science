import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@aipoch/diagnostics/node'

import {
  isOwnedPosixProcessGroupAlive,
  terminateOwnedPosixProcessGroupById,
  type ProcessTreeKillResult
} from '../process-tree'
import { windowsProcessCommandLine, windowsProcessStartTicks } from '../windows-process-query'
import {
  hasSystemRestarted,
  isStableBootIdentity,
  readWindowsBootObservation,
  type WindowsBootObservation
} from '../system-boot-identity'
import {
  hasValidWindowsBootIds,
  inspectWindowsJob,
  readWindowsBootCheckpoint,
  type WindowsBootCheckpoint,
  type WindowsJobDeferral
} from './kernel-process-recovery.windows'
import {
  createDarwinKernelRecovery,
  type DarwinRecoveryIdentity
} from './kernel-process-recovery.darwin'
import {
  readProcessStartToken,
  bootTokenProvesReboot,
  isValidBootToken,
  readBootToken
} from './kernel-process-identity'

import type { NotebookFolderWriter, PriorNotebookFolderWriter } from './process-sandbox'

const OWNER_TOKEN_ENV = 'OPEN_SCIENCE_KERNEL_OWNER_TOKEN'
const RECORD_VERSION = 1

type KernelProcessSpawnScope = Readonly<{
  folderWrites?: NotebookFolderWriter
  laneKey: string
  processKey: string
  kernelEpochId: string
}>

type WindowsProcessTreeProof = Readonly<{
  path: string
  token: string
  requestPath: string
}>

type KernelProcessRecord = KernelProcessSpawnScope & {
  version: typeof RECORD_VERSION
  receiptId: string
  ownerInstanceId: string
  ownerToken: string
  platform: NodeJS.Platform
  spawnedAt: number
  pid?: number
  processStartToken?: string
  posixBirthToken?: string
  commandIdentityMarker?: string
  bootToken?: string
  windowsProcessTreeProof?: WindowsProcessTreeProof
  windowsJobName?: string
  windowsJobScope?: string
  windowsBootObservation?: WindowsBootObservation
  windowsBootCheckpoint?: WindowsBootCheckpoint
  windowsBootCheckpointBinding?: string
  darwinRecoveryProcesses?: DarwinRecoveryIdentity[]
}

type KernelProcessSpawnIntent = Readonly<{
  path: string
  activePath: (pid: number) => string
  record: KernelProcessRecord
}>

type KernelProcessReceipt = Readonly<{
  path: string
  receiptId: string
  laneKey: string
}>

type KernelProcessProbe = 'active' | 'dead' | 'owned' | 'reused' | 'unknown' | WindowsJobDeferral

const SCOPED_RECOVERY_CACHE_MAX = 256
const recoveryLog = createLogger('notebook:windows-recovery')

type ScopedRecoveryResult = Readonly<{
  directoryMtimeMs: number | undefined
}>

type DeferredRecovery =
  | { reason: 'active-process'; probe: 'active' }
  | { reason: WindowsJobDeferral }
  | { reason: 'invalid-receipt' | 'receipt-changed' | 'cleanup-failed' }
  | { reason: 'unverified-process'; probe: 'unknown' | 'reused' }
  | { reason: 'termination-unconfirmed'; probe: 'owned'; reaped: false }

type RecoveryDiagnostic = Readonly<
  DeferredRecovery & {
    lane?: string
    processKey?: string
    kernelEpochId?: string
    receiptId?: string
  }
>

type KernelProcessRecoveryController = Readonly<{
  windowsHostExited?(pid: number): boolean
  probe(
    record: Readonly<KernelProcessRecord>,
    checkpoint?: (identities: DarwinRecoveryIdentity[]) => void
  ): Promise<KernelProcessProbe>
  terminate(
    record: Readonly<KernelProcessRecord>,
    checkpoint?: (identities: DarwinRecoveryIdentity[]) => void
  ): Promise<ProcessTreeKillResult>
}>

type KernelProcessRecoveryOptions = Readonly<{
  // A valid receipt identifies its exact lane/process/epoch. When this is enabled, an unverified
  // receipt fences only that same epoch. Background scans keep and report unresolved receipts.
  allowUnverifiedReceipts?: boolean
  // Scoped recovery only needs to verify receipts that could fence this lane. Omit this for the
  // strict global recovery used before environment mutation.
  targetLaneKey?: string
  // Targeted environment recovery only settles receipts explicitly matching this environment.
  targetEnvironment?: string
  onActiveReceipt?: (receiptId: string) => void
}>

type KernelProcessLifecycleOwnerOptions = Readonly<{
  storageRoot: string
  ownerInstanceId?: string
  platform?: NodeJS.Platform
  controller?: KernelProcessRecoveryController
  readBootToken?: () => string | undefined
  readWindowsBootCheckpoint?: typeof readWindowsBootCheckpoint
  readWindowsBootObservation?: typeof readWindowsBootObservation
  onRecoveryDeferred?: (diagnostic: RecoveryDiagnostic) => void
}>

const isPositivePid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const isWindowsBootObservation = (value: unknown): value is WindowsBootObservation => {
  if (!value || typeof value !== 'object') return false
  const observation = value as Partial<WindowsBootObservation>
  return (
    typeof observation.hostHash === 'string' &&
    /^[0-9a-f]{64}$/.test(observation.hostHash) &&
    isStableBootIdentity(observation.bootIdentity) &&
    observation.bootIdentity.startsWith('windows-boot:')
  )
}

export const normalizeKernelEnvironment = (
  name: string,
  platform: NodeJS.Platform = process.platform
): string => {
  if (platform === 'win32') return name.toLowerCase().replace(/\.+$/u, '')
  if (platform === 'darwin') return name.toLowerCase()
  return name
}

const checkpointBinding = (record: Partial<KernelProcessRecord>): string => {
  const identity = { ...record }
  delete identity.windowsBootCheckpointBinding
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

const hasValidCheckpoint = (record: Partial<KernelProcessRecord>): boolean => {
  const checkpoint = record.windowsBootCheckpoint
  if (checkpoint === undefined) return record.windowsBootCheckpointBinding === undefined
  return (
    record.platform === 'win32' &&
    !record.windowsJobScope &&
    !!record.windowsBootObservation &&
    !!checkpoint &&
    hasValidWindowsBootIds(checkpoint.bootId, checkpoint.recordId) &&
    typeof checkpoint.digest === 'string' &&
    /^[0-9a-f]{64}$/.test(checkpoint.digest) &&
    record.windowsBootCheckpointBinding === checkpointBinding(record)
  )
}

const isWindowsProcessTreeProof = (value: unknown): value is WindowsProcessTreeProof => {
  if (typeof value !== 'object' || value === null) return false
  const proof = value as Partial<WindowsProcessTreeProof>
  return (
    typeof proof.path === 'string' &&
    typeof proof.token === 'string' &&
    proof.token.length > 0 &&
    typeof proof.requestPath === 'string' &&
    proof.requestPath === `${proof.path}.request` &&
    basename(proof.path).startsWith('.open-science-process-tree-terminated-') &&
    basename(proof.path).endsWith('.proof')
  )
}

const legacyRecordFilePrefix = (scope: KernelProcessSpawnScope): string =>
  createHash('sha256').update(`${scope.laneKey}\0${scope.processKey}`).digest('hex')

const recordFilePrefix = (scope: KernelProcessSpawnScope): string =>
  `${legacyRecordFilePrefix(scope)}.${createHash('sha256').update(scope.kernelEpochId).digest('hex')}`

const hasReceiptFilePrefix = (name: string, prefix: string): boolean =>
  name.startsWith(`${prefix}.pending.`) || name.startsWith(`${prefix}.active.`)

const recordMatchesFileName = (name: string, record: KernelProcessRecord): boolean => {
  if (record.platform === 'win32') {
    const pid = record.pid ?? Number(name.match(/\.active\.(\d+)\./)?.[1])
    const state = isPositivePid(pid) ? `active.${pid}` : 'pending'
    const suffix = `.${state}.${record.receiptId}.json`
    return (
      name === recordFilePrefix(record) + suffix || name === legacyRecordFilePrefix(record) + suffix
    )
  }
  return (
    hasReceiptFilePrefix(name, recordFilePrefix(record)) ||
    hasReceiptFilePrefix(name, legacyRecordFilePrefix(record))
  )
}

const matchesOriginal = (path: string, original: KernelProcessRecord): boolean => {
  try {
    return isDeepStrictEqual(decodeRecord(readFileSync(path, 'utf8')), original)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const writeRecordSync = (
  path: string,
  record: KernelProcessRecord,
  original?: KernelProcessRecord
): boolean => {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true })
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`
  try {
    // Windows requires a writable handle for fsync (FlushFileBuffers).
    const file = openSync(temporary, 'wx', 0o600)
    try {
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
      fsyncSync(file)
    } finally {
      closeSync(file)
    }
    // Recheck this receipt after flushing. A new kernel has its own receiptId path.
    if (original && !matchesOriginal(path, original)) {
      rmSync(temporary, { force: true })
      return false
    }
    renameSync(temporary, path)
    return true
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // Preserve the original write failure; the published receipt remains authoritative.
    }
    throw error
  }
}

const decodeRecord = (contents: string): KernelProcessRecord | undefined => {
  try {
    const value = JSON.parse(contents) as Partial<KernelProcessRecord>
    if (
      value.version !== RECORD_VERSION ||
      typeof value.receiptId !== 'string' ||
      typeof value.ownerInstanceId !== 'string' ||
      typeof value.ownerToken !== 'string' ||
      (value.darwinRecoveryProcesses !== undefined &&
        (!Array.isArray(value.darwinRecoveryProcesses) ||
          !value.darwinRecoveryProcesses.every(
            (identity) =>
              identity &&
              isPositivePid(identity.pid) &&
              typeof identity.uniqueId === 'string' &&
              /^[1-9][0-9]*$/.test(identity.uniqueId)
          ))) ||
      typeof value.platform !== 'string' ||
      typeof value.laneKey !== 'string' ||
      typeof value.processKey !== 'string' ||
      typeof value.kernelEpochId !== 'string' ||
      typeof value.spawnedAt !== 'number' ||
      !Number.isFinite(value.spawnedAt) ||
      (value.pid !== undefined && !isPositivePid(value.pid)) ||
      (value.processStartToken !== undefined && typeof value.processStartToken !== 'string') ||
      (value.posixBirthToken !== undefined && typeof value.posixBirthToken !== 'string') ||
      (value.commandIdentityMarker !== undefined &&
        typeof value.commandIdentityMarker !== 'string') ||
      (value.windowsProcessTreeProof !== undefined &&
        !isWindowsProcessTreeProof(value.windowsProcessTreeProof)) ||
      (value.windowsJobName !== undefined &&
        (value.platform !== 'win32' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
            value.receiptId
          ) ||
          value.windowsJobName !== `Local\\OpenScience.Notebook.${value.receiptId}`)) ||
      (value.windowsJobScope !== undefined &&
        (!value.windowsJobName ||
          typeof value.windowsJobScope !== 'string' ||
          !/^[a-f0-9]{64}$/.test(value.windowsJobScope))) ||
      !hasValidCheckpoint(value) ||
      (value.bootToken !== undefined && !isValidBootToken(value.bootToken)) ||
      (value.windowsBootObservation !== undefined &&
        (value.platform !== 'win32' || !isWindowsBootObservation(value.windowsBootObservation)))
    ) {
      return undefined
    }
    return value as KernelProcessRecord
  } catch {
    return undefined
  }
}

const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const capture = (command: string, args: readonly string[]): Promise<string | undefined> =>
  new Promise((resolve) => {
    let child
    try {
      child = spawn(command, [...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve(undefined)
      return
    }
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      output = `${output}${chunk.toString()}`.slice(-256 * 1024)
    })
    child.once('error', () => resolve(undefined))
    child.once('close', (code) => resolve(code === 0 ? output : undefined))
  })

const processEvidence = async (
  record: Readonly<KernelProcessRecord>,
  platform: NodeJS.Platform
): Promise<string | undefined> => {
  if (!record.pid) return undefined
  if (platform === 'linux') {
    try {
      return readFileSync(`/proc/${record.pid}/environ`, 'utf8')
    } catch {
      return undefined
    }
  }
  return capture('ps', ['eww', '-p', String(record.pid), '-o', 'command='])
}

const matchesProcessEvidence = (
  record: Readonly<KernelProcessRecord>,
  evidence: string | undefined
): boolean =>
  evidence !== undefined &&
  (evidence.includes(`${OWNER_TOKEN_ENV}=${record.ownerToken}`) ||
    (!!record.commandIdentityMarker && evidence.includes(record.commandIdentityMarker)))

const windowsProofState = (proof?: WindowsProcessTreeProof): 'terminal' | 'unknown' | 'invalid' => {
  if (!proof) return 'unknown'
  try {
    const value = JSON.parse(readFileSync(proof.path, 'utf8')) as Record<string, unknown>
    if (value.version !== 1 || value.token !== proof.token) return 'invalid'
    if (value.processState === 'never-started' || value.processState === 'started-and-reaped')
      return 'terminal'
    return value.processState === 'termination-unknown' ? 'unknown' : 'invalid'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unknown' : 'invalid'
  }
}

const proofFileConfirmsWindowsProcessTreeReaped = (proof: WindowsProcessTreeProof): boolean =>
  windowsProofState(proof) === 'terminal'

type WindowsRecovery = {
  original: KernelProcessRecord
  currentWindowsBoot: typeof readWindowsBootObservation
  boot: 'unavailable' | 'different-host' | 'same' | 'changed' | 'checkpoint-restart'
}

const createWindowsKernelRecovery = (): KernelProcessRecoveryController => {
  return {
    windowsHostExited: (pid) => {
      try {
        return windowsProcessStartTicks(pid) === undefined
      } catch {
        // An inaccessible PID must not authorize cleanup or prevent recording the first GUID.
        return false
      }
    },
    probe: async (record) => {
      if (record.platform !== 'win32') return 'dead'
      if (record.windowsJobName) {
        return inspectWindowsJob(record.windowsJobName, record.windowsJobScope)
      }
      const { pid, windowsProcessTreeProof: proof } = record
      if (!pid || !proof) return 'unknown'
      try {
        const startTicks = windowsProcessStartTicks(pid)
        // Exited intermediate parents disappear from snapshots even if their children survive.
        if (startTicks === undefined) {
          return proofFileConfirmsWindowsProcessTreeReaped(proof) ? 'dead' : 'unknown'
        }
        // Legacy receipts lack a recorded creation time. Read it around the ownership check so a
        // PID recycled during that check cannot supply the verified host's identity.
        if (
          !matchesProcessEvidence(record, windowsProcessCommandLine(pid)) ||
          windowsProcessStartTicks(pid) !== startTicks
        ) {
          return 'unknown'
        }
        return 'active'
      } catch {
        return 'unknown'
      }
    },
    // A matching host identity does not grant recovery authority to stop it.
    terminate: async () => ({ reaped: false })
  }
}

const defaultController = (
  platform: NodeJS.Platform,
  currentBootToken: () => string | undefined = readBootToken
): KernelProcessRecoveryController => {
  if (platform === 'win32') return createWindowsKernelRecovery()
  return {
    probe: async (record, checkpoint) => {
      if (record.platform !== platform) return 'dead'
      if (!record.pid) return 'unknown'
      if (bootTokenProvesReboot(record.bootToken, currentBootToken())) return 'dead'
      if (platform === 'darwin') {
        return createDarwinKernelRecovery().probe({ ...record, pid: record.pid }, checkpoint)
      }
      const alive = pidIsAlive(record.pid)
      if (!isOwnedPosixProcessGroupAlive(record.pid)) return 'dead'
      // Once the leader exits, its numeric group id is no longer tied to the persisted process
      // identity. A later group can reuse it during the same boot, so retain the fence rather than
      // authorizing a group signal from the number alone.
      if (!alive) return 'unknown'

      if (record.processStartToken !== undefined) {
        const current = readProcessStartToken(record.pid)
        if (current !== undefined && current !== record.processStartToken) return 'reused'
      }
      return matchesProcessEvidence(record, await processEvidence(record, platform))
        ? 'owned'
        : 'unknown'
    },
    terminate: (record, checkpoint) => {
      const pid = record.pid
      if (!pid) return Promise.resolve({ reaped: false })
      if (platform === 'darwin') {
        return checkpoint
          ? createDarwinKernelRecovery().terminate({ ...record, pid }, checkpoint)
          : Promise.resolve({ reaped: false })
      }
      return terminateOwnedPosixProcessGroupById(
        pid,
        undefined,
        undefined,
        record.posixBirthToken,
        {
          name: OWNER_TOKEN_ENV,
          value: record.ownerToken
        }
      )
    }
  }
}

class KernelProcessLifecycleOwner {
  readonly ownerInstanceId: string
  private readonly directory: string
  private readonly platform: NodeJS.Platform
  private readonly controller: KernelProcessRecoveryController
  private readonly readBootToken: () => string | undefined
  private readonly readCheckpoint?: typeof readWindowsBootCheckpoint
  private readonly readWindowsBootObservation: typeof readWindowsBootObservation
  private readonly onRecoveryDeferred: KernelProcessLifecycleOwnerOptions['onRecoveryDeferred']
  private readonly reportedDeferredRecoveries = new Map<string, DeferredRecovery['reason']>()
  private readonly pendingReceiptIds = new Set<string>()
  private readonly windowsRecoveries = new Map<string, Promise<DeferredRecovery | undefined>>()
  private readonly legacyWindowsOutcomes = new Map<string, string>()
  private recovery: Promise<void> | undefined
  private scopedRecoveryTail: Promise<void> = Promise.resolve()
  private readonly scopedRecoveries = new Map<string, Promise<void>>()
  private readonly scopedRecoveryResults = new Map<string, ScopedRecoveryResult>()
  private readonly invalidatedScopedRecoveries = new Set<string>()

  constructor(options: KernelProcessLifecycleOwnerOptions) {
    this.ownerInstanceId = options.ownerInstanceId ?? randomUUID()
    this.directory = join(options.storageRoot, 'runtime', 'kernel-processes')
    this.platform = options.platform ?? process.platform
    this.readBootToken = options.readBootToken ?? readBootToken
    this.readWindowsBootObservation =
      options.readWindowsBootObservation ?? readWindowsBootObservation
    this.readCheckpoint =
      options.readWindowsBootCheckpoint ??
      (options.readWindowsBootObservation || options.controller
        ? undefined
        : (previous) => readWindowsBootCheckpoint(previous))
    this.controller = options.controller ?? defaultController(this.platform, this.readBootToken)
    this.onRecoveryDeferred = options.onRecoveryDeferred
  }

  hasReceipts(): boolean {
    try {
      return readdirSync(this.directory).some((name) => name.endsWith('.json'))
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
  }

  previousFolderWriters(): PriorNotebookFolderWriter[] {
    if (!existsSync(this.directory)) return []
    const writers: PriorNotebookFolderWriter[] = []
    for (const name of readdirSync(this.directory)) {
      if (!name.includes('.active.') || !name.endsWith('.json')) continue
      let record: KernelProcessRecord | undefined
      try {
        record = decodeRecord(readFileSync(join(this.directory, name), 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (
        !record ||
        !recordMatchesFileName(name, record) ||
        record.ownerInstanceId === this.ownerInstanceId
      )
        continue
      const writes = record.folderWrites
      if (
        typeof writes?.sessionId !== 'string' ||
        !Array.isArray(writes.paths) ||
        !writes.paths.every((path) => typeof path === 'string')
      ) {
        let sessionId = ''
        try {
          const lane: unknown = JSON.parse(record.laneKey)
          if (Array.isArray(lane) && typeof lane[1] === 'string') sessionId = lane[1]
        } catch {
          sessionId = ''
        }
        writers.push({ receiptId: record.receiptId, sessionId, paths: [], unknown: true })
        continue
      }
      if (!writes.paths.length) continue
      writers.push({
        sessionId: writes.sessionId,
        paths: writes.paths,
        receiptId: record.receiptId,
        proofToken: record.windowsProcessTreeProof?.token
      })
    }
    return writers
  }

  private recordMatchesEnvironment(
    record: KernelProcessRecord,
    environment: string
  ): boolean | undefined {
    if (record.processKey === 'repl') return false
    const [kind, nameInReceipt] = record.processKey.split(':', 2)
    if ((kind !== 'python' && kind !== 'r') || !nameInReceipt) return undefined
    return (
      normalizeKernelEnvironment(nameInReceipt, this.platform) ===
      normalizeKernelEnvironment(environment, this.platform)
    )
  }

  hasReceiptsForEnvironment(
    environment: string,
    options: { previousOwnerOnly?: boolean; activeEpochIds?: ReadonlySet<string> } = {}
  ): boolean {
    return this.environmentBlocker(environment, options) !== undefined
  }

  environmentBlocker(
    environment: string,
    {
      previousOwnerOnly = false,
      activeEpochIds,
      activeReceiptIds
    }: {
      previousOwnerOnly?: boolean
      activeEpochIds?: ReadonlySet<string>
      activeReceiptIds?: ReadonlySet<string>
    } = {}
  ): 'kernel_in_use' | 'kernel_record_unreadable' | 'kernel_cleanup_unverified' | undefined {
    let unresolved = false
    let active = false
    try {
      for (const name of readdirSync(this.directory)) {
        if (!name.endsWith('.json')) continue
        const record = decodeRecord(readFileSync(join(this.directory, name), 'utf8'))
        // An unreadable or mismatched receipt cannot rule out ownership of this prefix.
        if (!record || !recordMatchesFileName(name, record)) return 'kernel_record_unreadable'
        if (
          record.ownerInstanceId === this.ownerInstanceId &&
          (previousOwnerOnly || activeEpochIds?.has(record.kernelEpochId))
        ) {
          continue
        }
        const matches = this.recordMatchesEnvironment(record, environment)
        // An unknown process key can block every environment, so switching is unsafe to suggest.
        if (matches === undefined) return 'kernel_record_unreadable'
        if (!matches) continue
        unresolved = true
        if (activeReceiptIds?.has(record.receiptId)) active = true
      }
      if (active) return 'kernel_in_use'
      return unresolved ? 'kernel_cleanup_unverified' : undefined
    } catch (error) {
      // An intent can become active while reading the ledger. Only absence of the directory itself
      // establishes that no receipt can remain.
      return (error as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(this.directory)
        ? undefined
        : 'kernel_record_unreadable'
    }
  }

  ensureReady(): Promise<void> {
    if (this.recovery) return this.recovery
    const recovery = this.recoverRecords().then(() => undefined)
    this.recovery = recovery
    void recovery.catch(() => {
      if (this.recovery === recovery) this.recovery = undefined
    })
    return recovery
  }

  ensureReadyForLane(laneKey: string): Promise<void> {
    const cached = this.scopedRecoveryResults.get(laneKey)
    if (cached && cached.directoryMtimeMs === this.receiptDirectoryMtimeMs()) {
      this.scopedRecoveryResults.delete(laneKey)
      this.scopedRecoveryResults.set(laneKey, cached)
      return Promise.resolve()
    }
    this.scopedRecoveryResults.delete(laneKey)
    const existing = this.scopedRecoveries.get(laneKey)
    if (existing) return existing
    // Session admission may happen concurrently for several lanes. Serialize the filesystem scan,
    // while sharing duplicate callers for the same lane.
    const queued = this.scopedRecoveryTail.then(async () => {
      const directoryMtimeBefore = this.receiptDirectoryMtimeMs()
      const settled = await this.recoverRecords({
        allowUnverifiedReceipts: true,
        targetLaneKey: laneKey
      })
      const directoryMtimeAfter = this.receiptDirectoryMtimeMs()
      if (
        settled &&
        directoryMtimeBefore === directoryMtimeAfter &&
        !this.invalidatedScopedRecoveries.delete(laneKey)
      ) {
        this.rememberScopedRecovery(laneKey, directoryMtimeAfter)
      }
    })
    this.scopedRecoveryTail = queued.catch(() => undefined)
    this.scopedRecoveries.set(laneKey, queued)
    void queued
      .finally(() => {
        if (this.scopedRecoveries.get(laneKey) === queued) this.scopedRecoveries.delete(laneKey)
        if (!this.scopedRecoveries.has(laneKey)) this.invalidatedScopedRecoveries.delete(laneKey)
      })
      .catch(() => undefined)
    return queued
  }

  async recover(options: KernelProcessRecoveryOptions = {}): Promise<void> {
    const recovery = this.recoverRecords(options).then(() => undefined)
    // Tolerant startup recovery must not satisfy a later strict ensureReady() call used by
    // environment mutation. Same-epoch admission remains fenced by beginSpawn().
    if (!options.allowUnverifiedReceipts) this.recovery = recovery
    try {
      await recovery
    } catch (error) {
      if (this.recovery === recovery) this.recovery = undefined
      throw error
    }
  }

  createOwnerToken(): string {
    return randomUUID()
  }

  beginSpawn(
    scope: KernelProcessSpawnScope,
    ownerToken = this.createOwnerToken(),
    windowsProcessTreeProof?: WindowsProcessTreeProof,
    ownWindowsJob = false,
    windowsJobScope?: string
  ): KernelProcessSpawnIntent {
    this.invalidateLaneRecovery(scope.laneKey)
    const prefix = recordFilePrefix(scope)
    const legacyPrefix = legacyRecordFilePrefix(scope)
    mkdirSync(this.directory, { recursive: true })
    // Unpublished .tmp writes cannot authorize a host; recovery only reads published JSON receipts.
    const fenced = readdirSync(this.directory).some((name) => {
      if (!name.endsWith('.json')) return false
      if (name.startsWith(`${prefix}.`)) return true
      if (!hasReceiptFilePrefix(name, legacyPrefix)) return false
      try {
        const record = decodeRecord(readFileSync(join(this.directory, name), 'utf8'))
        return (
          record?.laneKey === scope.laneKey &&
          record.processKey === scope.processKey &&
          record.kernelEpochId === scope.kernelEpochId
        )
      } catch {
        // An unreadable legacy receipt has no verified epoch. Leave it to background recovery.
        return false
      }
    })
    if (fenced) {
      throw new Error(
        `KERNEL_STARTUP_FENCE: ${scope.processKey} still has durable process ownership.`
      )
    }
    const receiptId = randomUUID()
    const path = join(this.directory, `${prefix}.pending.${receiptId}.json`)
    const bootToken = this.platform === 'linux' ? this.readBootToken() : undefined
    const record: KernelProcessRecord = {
      version: RECORD_VERSION,
      receiptId,
      ownerInstanceId: this.ownerInstanceId,
      ownerToken,
      platform: this.platform,
      spawnedAt: Date.now(),
      ...(bootToken ? { bootToken } : {}),
      ...(windowsProcessTreeProof ? { windowsProcessTreeProof } : {}),
      ...(ownWindowsJob && this.platform === 'win32'
        ? { windowsJobName: `Local\\OpenScience.Notebook.${receiptId}`, windowsJobScope }
        : {}),
      ...scope
    }
    writeRecordSync(path, record)
    this.pendingReceiptIds.add(receiptId)
    return {
      path,
      activePath: (pid) => join(this.directory, `${prefix}.active.${pid}.${receiptId}.json`),
      record
    }
  }

  recordSpawned(
    intent: KernelProcessSpawnIntent,
    child: Readonly<{
      pid: number
      processStartToken?: string
      posixBirthToken?: string
      commandIdentityMarker?: string
    }>
  ): KernelProcessReceipt {
    this.invalidateLaneRecovery(intent.record.laneKey)
    if (!isPositivePid(child.pid)) throw new Error('Kernel process did not expose a valid pid.')
    const activePath = intent.activePath(child.pid)
    try {
      renameSync(intent.path, activePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !existsSync(activePath)) throw error
    }
    const published = decodeRecord(readFileSync(activePath, 'utf8'))
    if (
      !published ||
      published.receiptId !== intent.record.receiptId ||
      (published.pid !== undefined && published.pid !== child.pid) ||
      (published.posixBirthToken !== undefined &&
        child.posixBirthToken !== undefined &&
        published.posixBirthToken !== child.posixBirthToken)
    )
      throw new Error('Kernel process ownership receipt identity changed.')
    const birthToken = child.posixBirthToken ?? published.posixBirthToken
    if (['linux', 'darwin'].includes(intent.record.platform) && !birthToken)
      throw new Error('Kernel process birth identity could not be confirmed.')
    const record = {
      ...intent.record,
      pid: child.pid,
      ...(child.processStartToken ? { processStartToken: child.processStartToken } : {}),
      ...(birthToken ? { posixBirthToken: birthToken } : {}),
      ...(child.commandIdentityMarker ? { commandIdentityMarker: child.commandIdentityMarker } : {})
    }
    writeRecordSync(activePath, record)
    this.pendingReceiptIds.delete(record.receiptId)
    return { path: activePath, receiptId: record.receiptId, laneKey: record.laneKey }
  }

  abandonSpawn(intent: KernelProcessSpawnIntent): void {
    this.invalidateLaneRecovery(intent.record.laneKey)
    this.pendingReceiptIds.delete(intent.record.receiptId)
    this.removeIfOwned(intent.path, intent.record.receiptId)
  }

  complete(receipt: KernelProcessReceipt, reaped: boolean): void {
    if (!reaped) return
    this.invalidateLaneRecovery(receipt.laneKey)
    let proof: WindowsProcessTreeProof | undefined
    try {
      const record = decodeRecord(readFileSync(receipt.path, 'utf8'))
      if (record?.receiptId === receipt.receiptId) proof = record.windowsProcessTreeProof
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (this.removeIfOwned(receipt.path, receipt.receiptId)) {
      removeWindowsProcessTreeProof(proof)
    }
  }

  environment(ownerToken: string): NodeJS.ProcessEnv {
    return { [OWNER_TOKEN_ENV]: ownerToken }
  }

  private invalidateLaneRecovery(laneKey: string): void {
    this.scopedRecoveryResults.delete(laneKey)
    if (this.scopedRecoveries.has(laneKey)) this.invalidatedScopedRecoveries.add(laneKey)
  }

  private rememberScopedRecovery(laneKey: string, directoryMtimeMs: number | undefined): void {
    this.scopedRecoveryResults.delete(laneKey)
    this.scopedRecoveryResults.set(laneKey, { directoryMtimeMs })
    while (this.scopedRecoveryResults.size > SCOPED_RECOVERY_CACHE_MAX) {
      const oldest = this.scopedRecoveryResults.keys().next().value
      if (oldest === undefined) return
      this.scopedRecoveryResults.delete(oldest)
    }
  }

  private receiptDirectoryMtimeMs(): number | undefined {
    try {
      return statSync(this.directory).mtimeMs
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async recoverRecords(options: KernelProcessRecoveryOptions = {}): Promise<boolean> {
    let names: string[]
    try {
      names = readdirSync(this.directory)
        .filter((name) => name.endsWith('.json'))
        .sort()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
    const blocked: string[] = []
    let settled = true
    const defer = (name: string, reason: DeferredRecovery, record?: KernelProcessRecord): void => {
      settled = false
      if (options.allowUnverifiedReceipts) this.reportDeferredRecovery(name, reason, record)
      else blocked.push(record ? `${record.laneKey}:${record.processKey}` : name)
    }
    let bootObservation: ReturnType<typeof readWindowsBootObservation> | undefined
    const currentWindowsBoot = (): ReturnType<typeof readWindowsBootObservation> =>
      (bootObservation ??= this.readWindowsBootObservation())
    for (const name of names) {
      const path = join(this.directory, name)
      if (name.includes('.pending.')) {
        let pendingRecord: KernelProcessRecord | undefined
        try {
          pendingRecord = decodeRecord(readFileSync(path, 'utf8'))
        } catch (error) {
          // The host may have atomically promoted this intent after the directory snapshot.
          // Its active receipt still fences same-epoch admission in beginSpawn().
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          pendingRecord = undefined
        }
        const ownedIntent =
          pendingRecord && recordMatchesFileName(name, pendingRecord) ? pendingRecord : undefined
        if (
          options.allowUnverifiedReceipts &&
          this.platform === 'win32' &&
          ownedIntent?.platform !== 'win32'
        ) {
          defer(name, { reason: 'invalid-receipt' })
          continue
        }
        if (ownedIntent && options.allowUnverifiedReceipts) {
          if (
            options.targetLaneKey !== undefined &&
            ownedIntent.laneKey !== options.targetLaneKey
          ) {
            continue
          }
          if (
            options.targetEnvironment !== undefined &&
            !this.recordMatchesEnvironment(ownedIntent, options.targetEnvironment)
          ) {
            continue
          }
          if (
            ownedIntent.ownerInstanceId === this.ownerInstanceId &&
            this.pendingReceiptIds.has(ownedIntent.receiptId)
          ) {
            // Tolerant lane recovery can run while this owner is between beginSpawn() and the
            // atomic pending-to-active promotion. Leave this live intent for the host to publish.
            continue
          }
        }
        // The process host and recovery race through an atomic rename. Recovery winning this claim
        // guarantees the host can no longer activate or execute the kernel; a host that won first
        // has already published an active filename containing its PID.
        const cancelledPath = `${path}.cancelled-${this.ownerInstanceId}`
        try {
          renameSync(path, cancelledPath)
          if (ownedIntent) {
            rmSync(cancelledPath, { force: true })
            removeWindowsProcessTreeProof(ownedIntent.windowsProcessTreeProof)
          } else {
            // Preserve the malformed intent for diagnosis outside the active JSON ledger.
            this.reportDeferredRecovery(name, { reason: 'invalid-receipt' })
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        continue
      }
      let record: KernelProcessRecord | undefined
      try {
        record = decodeRecord(readFileSync(path, 'utf8'))
      } catch {
        record = undefined
      }
      if (!record || !recordMatchesFileName(name, record)) {
        defer(name, { reason: 'invalid-receipt' })
        continue
      }
      if (record.ownerInstanceId === this.ownerInstanceId) continue
      if (
        options.allowUnverifiedReceipts &&
        ((options.targetLaneKey !== undefined && record.laneKey !== options.targetLaneKey) ||
          (options.targetEnvironment !== undefined &&
            !this.recordMatchesEnvironment(record, options.targetEnvironment)))
      ) {
        continue
      }

      try {
        const windows = this.platform === 'win32' && record.platform === 'win32'
        const outcome = windows
          ? await this.recoverWindows(name, path, record, currentWindowsBoot, options)
          : await this.recoverActiveReceipt(name, path, record)
        if (outcome?.reason === 'active-process') options.onActiveReceipt?.(record.receiptId)
        if (outcome) defer(name, outcome, record)
        else this.reportedDeferredRecoveries.delete(name)
      } catch (error) {
        if (!options.allowUnverifiedReceipts) throw error
        defer(name, { reason: 'cleanup-failed' }, record)
      }
    }
    if (blocked.length > 0) {
      throw new Error(
        `KERNEL_STARTUP_FENCE: could not prove old persistent process ownership was cleared (${blocked.join(', ')}).`
      )
    }
    return settled
  }

  private reportDeferredRecovery(
    name: string,
    outcome: DeferredRecovery,
    record?: KernelProcessRecord
  ): void {
    if (!this.onRecoveryDeferred || this.reportedDeferredRecoveries.get(name) === outcome.reason)
      return
    this.reportedDeferredRecoveries.delete(name)
    this.reportedDeferredRecoveries.set(name, outcome.reason)
    if (this.reportedDeferredRecoveries.size > SCOPED_RECOVERY_CACHE_MAX) {
      const oldest = this.reportedDeferredRecoveries.keys().next().value
      if (oldest !== undefined) this.reportedDeferredRecoveries.delete(oldest)
    }
    this.onRecoveryDeferred({
      ...outcome,
      ...(record && {
        lane: record.laneKey,
        processKey: record.processKey,
        kernelEpochId: record.kernelEpochId,
        receiptId: record.receiptId
      })
    })
  }

  private async recoverWindows(
    name: string,
    path: string,
    record: KernelProcessRecord,
    currentWindowsBoot: typeof readWindowsBootObservation,
    options: KernelProcessRecoveryOptions
  ): Promise<DeferredRecovery | undefined> {
    const pending = this.windowsRecoveries.get(path)
    if (pending) return pending
    const start = performance.now()
    const stage = options.targetEnvironment
      ? 'environment'
      : options.targetLaneKey
        ? 'lane'
        : 'global'
    const windows: WindowsRecovery = {
      original: { ...record },
      currentWindowsBoot,
      boot: 'unavailable'
    }
    const recovery = this.recoverActiveReceipt(name, path, record, windows)
    this.windowsRecoveries.set(path, recovery)
    let outcome = 'cleanup-failed'
    try {
      const deferred = await recovery
      outcome =
        deferred?.reason ??
        (windows.boot === 'changed' || windows.boot === 'checkpoint-restart'
          ? 'reboot'
          : 'terminal-proof')
      return deferred
    } finally {
      this.windowsRecoveries.delete(path)
      const state = windows.boot + ':' + outcome
      if (
        !record.windowsJobName &&
        (this.legacyWindowsOutcomes.get(path) !== state || outcome === 'cleanup-failed')
      ) {
        recoveryLog.info('Legacy Windows kernel recovery', {
          stage,
          boot: windows.boot,
          outcome,
          elapsedMs: Math.round(performance.now() - start)
        })
        this.legacyWindowsOutcomes.delete(path)
        if (outcome === 'unverified-process' || outcome === 'termination-unconfirmed') {
          this.legacyWindowsOutcomes.set(path, state)
          if (this.legacyWindowsOutcomes.size > SCOPED_RECOVERY_CACHE_MAX) {
            const oldest = this.legacyWindowsOutcomes.keys().next().value
            if (oldest !== undefined) this.legacyWindowsOutcomes.delete(oldest)
          }
        }
      }
    }
  }

  private async recoverActiveReceipt(
    name: string,
    path: string,
    record: KernelProcessRecord,
    windows?: WindowsRecovery
  ): Promise<DeferredRecovery | undefined> {
    const original = windows?.original
    if (!record.pid) {
      const encodedPid = name.match(/\.active\.(\d+)\./)?.[1]
      if (encodedPid && isPositivePid(Number(encodedPid))) record.pid = Number(encodedPid)
    }
    // Check membership before considering fallback evidence. A Local name from an older
    // receipt can only establish absence together with independent proof of exit.
    const job = windows && record.windowsJobName ? await this.controller.probe(record) : undefined
    const legacy = !job || job === 'windows-job-unscoped' ? windows : undefined
    const settle = (): DeferredRecovery | undefined => {
      if (
        legacy &&
        legacy.boot !== 'changed' &&
        legacy.boot !== 'checkpoint-restart' &&
        record.windowsProcessTreeProof &&
        !proofFileConfirmsWindowsProcessTreeReaped(record.windowsProcessTreeProof)
      ) {
        return { reason: 'unverified-process', probe: 'unknown' }
      }
      if (!this.removeIfOwned(path, record.receiptId, original))
        return { reason: 'receipt-changed' }
      removeWindowsProcessTreeProof(record.windowsProcessTreeProof)
      return undefined
    }
    if (legacy && record.windowsBootObservation) {
      const current = await legacy.currentWindowsBoot()
      if (!matchesOriginal(path, legacy.original)) return { reason: 'receipt-changed' }
      if (current && current.hostHash !== record.windowsBootObservation.hostHash) {
        legacy.boot = 'different-host'
        return { reason: 'unverified-process', probe: 'unknown' }
      }
      if (
        current &&
        hasSystemRestarted(record.windowsBootObservation.bootIdentity, current.bootIdentity)
      ) {
        legacy.boot = 'changed'
        // A live or inaccessible host contradicts reboot evidence. Never signal a recycled PID.
        const exited =
          record.pid &&
          (this.controller.windowsHostExited
            ? this.controller.windowsHostExited(record.pid)
            : (await this.controller.probe(record)) === 'dead')
        if (!exited) return { reason: 'unverified-process', probe: 'unknown' }
        return settle()
      }
      if (current?.bootIdentity === record.windowsBootObservation.bootIdentity) legacy.boot = 'same'
    }
    const checkpoint = (identities: DarwinRecoveryIdentity[]): void => {
      // Remember uncertain associated members even if ownership cannot yet authorize a signal.
      if (decodeRecord(readFileSync(path, 'utf8'))?.receiptId !== record.receiptId) {
        throw new Error('Kernel recovery receipt changed before checkpoint.')
      }
      record.darwinRecoveryProcesses = identities
      writeRecordSync(path, record)
    }
    const probe =
      job ??
      (await (this.platform === 'darwin'
        ? this.controller.probe(record, checkpoint)
        : this.controller.probe(record)))
    if (probe === 'reused' && record.platform === 'win32') {
      const proof = record.windowsProcessTreeProof
      if (!proof || !proofFileConfirmsWindowsProcessTreeReaped(proof))
        return { reason: 'unverified-process', probe }
    }
    if (probe === 'dead' || probe === 'reused') return settle()
    if (probe === 'active' || probe === 'owned') {
      if (original && !matchesOriginal(path, original)) return { reason: 'receipt-changed' }
      if (probe === 'active' || windows) return { reason: 'active-process', probe: 'active' }
      const result = await (this.platform === 'darwin'
        ? this.controller.terminate(record, checkpoint)
        : this.controller.terminate(record))
      if (result.reaped) return settle()
    }
    // Terminal proof covers the inner workload. Also require the outer host to have exited.
    if (
      probe === 'windows-job-unscoped' &&
      record.pid &&
      record.windowsProcessTreeProof &&
      proofFileConfirmsWindowsProcessTreeReaped(record.windowsProcessTreeProof) &&
      this.controller.windowsHostExited?.(record.pid)
    )
      return settle()
    // Capture both observations before the user can restart after a single startup scan.
    const firstBoot =
      legacy && !record.windowsBootObservation && (await legacy.currentWindowsBoot())
    let update: KernelProcessRecord | undefined =
      firstBoot && legacy ? { ...legacy.original, windowsBootObservation: firstBoot } : undefined
    if (
      legacy &&
      (legacy.boot === 'same' || firstBoot) &&
      (!record.windowsJobName
        ? probe === 'unknown'
        : probe === 'windows-job-unscoped' && !record.windowsJobScope) &&
      record.pid &&
      this.readCheckpoint &&
      this.controller.windowsHostExited?.(record.pid) &&
      windowsProofState(record.windowsProcessTreeProof) === 'unknown'
    ) {
      const previous = record.windowsBootCheckpoint
      const next = await this.readCheckpoint(previous)
      if (!this.controller.windowsHostExited(record.pid))
        return { reason: 'unverified-process', probe: 'unknown' }
      if (!matchesOriginal(path, legacy.original)) return { reason: 'receipt-changed' }
      const proof = windowsProofState(record.windowsProcessTreeProof)
      if (proof === 'invalid') return { reason: 'unverified-process', probe: 'unknown' }
      if (proof === 'terminal') return settle()
      if (next === 'restarted' && previous) {
        legacy.boot = 'checkpoint-restart'
        return settle()
      }
      if (next && next !== 'restarted') {
        update = { ...(update ?? legacy.original), windowsBootCheckpoint: next }
        update.windowsBootCheckpointBinding = checkpointBinding(update)
      }
    }
    if (legacy && update && !writeRecordSync(path, update, legacy.original))
      return { reason: 'receipt-changed' }
    if (probe !== 'owned' && probe !== 'unknown') return { reason: probe }
    return probe === 'owned'
      ? { reason: 'termination-unconfirmed', probe, reaped: false }
      : { reason: 'unverified-process', probe }
  }

  private removeIfOwned(path: string, receiptId: string, original?: KernelProcessRecord): boolean {
    try {
      const current = decodeRecord(readFileSync(path, 'utf8'))
      if (current?.receiptId !== receiptId) return false
      if (original && !isDeepStrictEqual(current, original)) return false
      const hostPid = current.pid ?? Number(basename(path).match(/\.active\.(\d+)\./)?.[1])
      if (isPositivePid(hostPid)) {
        // A stopped host may have been interrupted before renaming its updated receipt.
        // Remove its matching temporary receipt first so an interrupted cleanup can retry.
        const temporary = `${path}.${hostPid}.tmp`
        try {
          const pending = decodeRecord(readFileSync(temporary, 'utf8'))
          if (
            pending?.receiptId === receiptId &&
            pending.ownerToken === current.ownerToken &&
            pending.pid === hostPid
          ) {
            rmSync(temporary, { force: true })
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      if (original && !matchesOriginal(path, original)) return false
      rmSync(path, { force: true })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
  }
}

const removeWindowsProcessTreeProof = (proof: WindowsProcessTreeProof | undefined): void => {
  if (!proof) return
  rmSync(proof.path, { force: true })
  rmSync(proof.requestPath, { force: true })
}

export { KernelProcessLifecycleOwner, OWNER_TOKEN_ENV, defaultController }
export type {
  KernelProcessRecoveryOptions,
  KernelProcessLifecycleOwnerOptions,
  KernelProcessProbe,
  KernelProcessReceipt,
  KernelProcessRecord,
  KernelProcessRecoveryController,
  KernelProcessSpawnIntent,
  KernelProcessSpawnScope,
  WindowsProcessTreeProof
}
