import { processBirthIdentity } from './windows-update-handoff'
import { setTimeout as delay } from 'node:timers/promises'
import { systemBootIdentity } from '../system-boot-identity'
import { windowsProcessIsAlive } from '../windows-process-query'
import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { installationFs } from './installation-filesystem'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { boundedRuntimeDiagnostic, createLogger } from '@aipoch/diagnostics/node'
import {
  inspectInstallationProcesses,
  inspectInstallationProcessesAsync,
  inspectProcessNames,
  inspectProcessNamesAsync
} from './installation-occupancy'
import { UpdateLifecycleError, type UpdateRecoveryStatus } from '../../shared/update'
import { runtimeStartupOptionsSchema, type RuntimeStartupOptions } from '../runtime-startup-options'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  POST_UPDATE_RECLAIM_FILE,
  capturePostUpdateReclaimEntry,
  provePostUpdateReclaim,
  readPostUpdateReclaimLedger,
  reclaimPostUpdateEntry,
  recordPostUpdateReclaim,
  settlePostUpdateReclaim,
  type PostUpdateReclaimDeps
} from './post-update-reclamation'

const {
  createReadStream,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} = installationFs
const { readdir, readlink, realpath, stat } = installationFs.promises
const hostPlatform = process.platform

export type InstallationLocation = { installationRoot: string; stateRoot?: string }
export type InstallationRuntime = {
  pid: number
  generation: string
  configRoot: string
  role?: 'helper'
  owner?: { pid: number; generation: string; configRoot: string }
}
export type InstallationManifest = { version: string; files: Record<string, string> }
export type InstallationUpdateRecord = {
  schema: 1
  operationId: string
  installationRoot: string
  targetVersion: string
  bootIdentity?: string
  phase: 'preparing' | 'stopping' | 'stopped' | 'handoff'
  startupOptions: RuntimeStartupOptions
  runtime: InstallationRuntime
  oldManifest: InstallationManifest
  targetManifest?: InstallationManifest
  stoppedClean?: boolean
  runtimeExited?: boolean
  preparedDebGate?: import('./deb-systemd-gate').DebSystemdGate
  executor?: {
    channel: 'supervised-mac' | 'supervised-appimage' | 'supervised-deb'
    directory: string
    requestSha256: string
  }
}

const installationStartupTicketSchema = z
  .object({
    schema: z.literal(1),
    intent: z.enum(['cancel', 'complete']),
    operationId: z.string().min(1),
    installationRoot: z.string().refine(isAbsolute),
    startupOptions: runtimeStartupOptionsSchema,
    manifest: z
      .object({ version: z.string().min(1), files: z.record(z.string(), z.string()) })
      .strict()
  })
  .strict()
export type InstallationStartupTicket = z.infer<typeof installationStartupTicketSchema>
function readStartupTicket(directory: string): InstallationStartupTicket | undefined {
  const path = join(directory, 'verified-startup.json')
  if (!existsSync(path)) return undefined
  try {
    return installationStartupTicketSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (cause) {
    throw new UpdateLifecycleError(
      'install-failed',
      'The verified startup configuration cannot be read.',
      undefined,
      { cause }
    )
  }
}
/** Configuration survives marker removal and a crash before the first successful data read. */
export function inspectInstallationStartup(
  location: InstallationLocation
): InstallationStartupTicket | undefined {
  return coordinated(location, (directory) => {
    const ticket = readStartupTicket(directory)
    if (
      ticket &&
      (ticket.installationRoot !== realpathSync(location.installationRoot) ||
        !verifyInstallationManifest(location.installationRoot, ticket.manifest))
    )
      throw new UpdateLifecycleError(
        'install-failed',
        'The verified startup installation has changed.'
      )
    return ticket
  })
}
export function completeInstallationStartup(
  location: InstallationLocation,
  operationId: string
): void {
  coordinated(location, (directory) => {
    const ticket = readStartupTicket(directory)
    if (!ticket || ticket.operationId !== operationId)
      throw new UpdateLifecycleError(
        'install-failed',
        'The verified startup operation has changed.'
      )
    if (!verifyInstallationManifest(location.installationRoot, ticket.manifest))
      throw new UpdateLifecycleError(
        'install-failed',
        'The verified startup installation has changed.'
      )
    rmSync(join(directory, 'verified-startup.json'))
    provePostUpdateReclaim(directory, operationId)
  })
}

// This location is shared across config roots and is deliberately outside replacement resources.
export { installationRootForEntry } from '../../../packages/open-science/installation-startup.cjs'
import { reapStaleRegistrations } from '../../../packages/open-science/installation-startup.cjs'
export function installationStateDirectory(location: InstallationLocation): string {
  // Resolve existing parents too: recovery must find the record when resources are missing.
  let root = resolve(location.installationRoot)
  let suffix = ''
  while (!existsSync(root)) {
    suffix = join(root.slice(dirname(root).length + 1), suffix)
    root = dirname(root)
  }
  const canonical = resolve(realpathSync(root), suffix)
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? canonical.toLowerCase() : canonical)
    .digest('hex')
  return join(
    location.stateRoot ??
      process.env.OPEN_SCIENCE_INSTALLATION_STATE_ROOT ??
      (process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT
        ? join(process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT, 'installations')
        : join(homedir(), '.open-science', 'installations')),
    key
  )
}
function acquireLock(path: string, busyTimeoutMs = 0): () => void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE`)
  } catch (cause) {
    db.close()
    throw new UpdateLifecycleError(
      'installation-busy',
      'Installation coordination is busy.',
      undefined,
      { cause }
    )
  }
  let closed = false
  return () => {
    if (!closed) {
      closed = true
      db.close()
    }
  }
}
function coordinated<T>(location: InstallationLocation, run: (directory: string) => T): T {
  const directory = installationStateDirectory(location)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Concurrent CLI/backend starts briefly share this coordinator. Match the bootstrap's bounded
  // wait; lifetime/executor lock probes must remain nonblocking so a live owner is never awaited.
  const unlock = acquireLock(join(directory, 'coordinator.sqlite'), 1500)
  try {
    return run(directory)
  } finally {
    unlock()
  }
}
function atomicWrite(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  // Windows cannot open a directory handle through Node; the file itself is still flushed.
  // Tests may temporarily override process.platform to exercise another platform's policy. The
  // directory handle capability belongs to the actual host, so capture the host platform before
  // the injectable process.platform value can change.
  if (hostPlatform !== 'win32') {
    const dir = openSync(dirname(path), 'r')
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  }
}
function readRecord(directory: string): InstallationUpdateRecord | undefined {
  const path = join(directory, 'update-in-progress.json')
  if (!existsSync(path)) return undefined
  try {
    const record = JSON.parse(readFileSync(path, 'utf8')) as InstallationUpdateRecord
    if (
      record.schema !== 1 ||
      !record.operationId ||
      !record.installationRoot ||
      !record.oldManifest ||
      !['preparing', 'stopping', 'stopped', 'handoff'].includes(record.phase)
    )
      throw new Error('Invalid update record')
    runtimeStartupOptionsSchema.parse(record.startupOptions)
    if (
      !Number.isInteger(record.runtime?.pid) ||
      !record.runtime.generation ||
      !isAbsolute(record.runtime.configRoot)
    )
      throw new Error('Invalid runtime identity')
    if (!isAbsolute(record.installationRoot) || typeof record.targetVersion !== 'string')
      throw new Error('Invalid installation identity')
    const allowed = new Set([
      'schema',
      'operationId',
      'installationRoot',
      'targetVersion',
      'phase',
      'startupOptions',
      'runtime',
      'oldManifest',
      'targetManifest',
      'stoppedClean',
      'runtimeExited',
      'executor',
      'preparedDebGate',
      'bootIdentity'
    ])
    if (Object.keys(record).some((key) => !allowed.has(key)))
      throw new Error('Unexpected recovery data')
    if (record.runtimeExited !== undefined && typeof record.runtimeExited !== 'boolean')
      throw new Error('Invalid runtime exit evidence')
    if (record.preparedDebGate) {
      const gate = record.preparedDebGate
      if (
        !/^[a-f0-9-]{36}$/.test(gate.nonce) ||
        gate.unit !== `open-science-install-${gate.nonce}.service` ||
        gate.stateDirectory !== `/var/lib/open-science-updates/${gate.nonce}` ||
        !/^[a-f0-9]{64}$/.test(gate.binding) ||
        !isAbsolute(gate.directory) ||
        relative(directory, gate.directory).startsWith('..') ||
        Object.keys(gate).some(
          (key) =>
            !['nonce', 'unit', 'directory', 'stateDirectory', 'binding', 'bootIdentity'].includes(
              key
            )
        )
      )
        throw new Error('Invalid prepared package gate')
    }
    return record
  } catch (cause) {
    throw new UpdateLifecycleError(
      'install-failed',
      'The installation recovery record cannot be read.',
      undefined,
      { cause }
    )
  }
}
export function inspectInstallationUpdate(
  location: InstallationLocation
): InstallationUpdateRecord | undefined {
  return coordinated(location, readRecord)
}
export function assertInstallationStartupAllowed(
  installationRoot: string,
  stateRoot?: string
): void {
  coordinated({ installationRoot, stateRoot }, (directory) => {
    if (readRecord(directory))
      throw new UpdateLifecycleError(
        'installation-busy',
        'An installation update requires recovery before starting a service.'
      )
  })
}
// Registration and update admission use the same lock. The lifetime lock is never deleted: stale
// registrations are detected by acquiring their kernel lock, without trusting PID reuse or a timer.
export function registerInstallationRuntime(
  options: InstallationLocation & Omit<InstallationRuntime, 'pid'> & { pid?: number }
): { release(): void } {
  return coordinated(options, (directory) => {
    if (readRecord(directory))
      throw new UpdateLifecycleError('installation-busy', 'An installation update is in progress.')
    reapStaleRegistrations(directory)
    const id = randomUUID()
    const helperToken = randomUUID()
    const unlock = acquireLock(join(directory, `${id}.sqlite`))
    try {
      atomicWrite(join(directory, `${id}.json`), {
        pid: options.pid ?? process.pid,
        generation: options.generation,
        configRoot: options.configRoot,
        helperTokenHash: createHash('sha256').update(helperToken).digest('hex')
      })
    } catch (error) {
      unlock()
      throw error
    }
    // Agent homes may be isolated; helpers must still validate against this installation's leases.
    process.env.OPEN_SCIENCE_INSTALLATION_STATE_ROOT = resolve(dirname(directory))
    process.env.OPEN_SCIENCE_INSTALLATION_OWNER = JSON.stringify({
      pid: options.pid ?? process.pid,
      generation: options.generation,
      configRoot: options.configRoot,
      token: helperToken
    })
    const bootstrap = (globalThis as unknown as Record<symbol, { release(): void } | undefined>)[
      Symbol.for('open-science.installation-bootstrap')
    ]
    bootstrap?.release()
    return { release: unlock }
  })
}
function occupants(directory: string): InstallationRuntime[] {
  const live: InstallationRuntime[] = []
  reapStaleRegistrations(directory)
  for (const name of readdirSync(directory).filter((name) => /^[\da-f-]{36}\.json$/.test(name))) {
    let unlock: (() => void) | undefined
    try {
      unlock = acquireLock(join(directory, name.replace(/\.json$/, '.sqlite')))
    } catch (error) {
      if (!(error instanceof UpdateLifecycleError)) throw error
      try {
        const runtime = JSON.parse(
          readFileSync(join(directory, name), 'utf8')
        ) as InstallationRuntime
        if (!Number.isInteger(runtime.pid) || !runtime.generation || !runtime.configRoot)
          throw new Error('Invalid registration')
        live.push(runtime)
      } catch (cause) {
        throw new UpdateLifecycleError(
          'installation-busy',
          'Installation occupancy is unknown.',
          undefined,
          { cause }
        )
      }
    } finally {
      unlock?.()
    }
  }
  return live
}
/** Snapshot live helpers before stopping their owner. Only observe those identities here;
 * the final native handoff scan retains its independent, platform-specific budget. */
export function captureInstallationHelperExit(
  location: InstallationLocation,
  runtime: InstallationRuntime
): (signal?: AbortSignal) => Promise<void> {
  const helpers = coordinated(location, (directory) =>
    occupants(directory)
      .filter((candidate) => isOwnedInstallationHelper(candidate, runtime))
      .map(({ pid }) => ({ pid, birth: processBirthIdentity(pid) }))
  )
  return async (signal) => {
    signal?.throwIfAborted()
    if (!helpers.length) return
    const timeout = AbortSignal.timeout(5000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      while (
        helpers.some(({ pid, birth }) => {
          // Keep this OS observation below desktop composition; no service-stop dependency.
          try {
            process.kill(pid, 0)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
          }
          const current = processBirthIdentity(pid)
          // Unreadable identity is not proof of exit. A reused PID is not our old helper.
          return !birth || !current || current === birth
        })
      ) {
        await delay(50, undefined, { signal: combined })
      }
      combined.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      if (timeout.aborted)
        throw new UpdateLifecycleError(
          'installation-busy',
          'Services still hold this installation.'
        )
      throw error
    }
  }
}

export function captureInstallationManifest(
  installationRoot: string,
  version: string
): InstallationManifest {
  const root = realpathSync(installationRoot)
  const files: Record<string, string> = {}
  if (statSync(root).isFile())
    return {
      version,
      files: { '@image': createHash('sha256').update(readFileSync(root)).digest('hex') }
    }
  function walk(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else {
        const canonical = realpathSync(path)
        const rel = relative(root, canonical)
        if (
          rel.startsWith('..') ||
          isAbsolute(rel) ||
          (!entry.isSymbolicLink() && !statSync(path).isFile())
        )
          throw new Error('Installation contains an unsupported external link or file.')
        files[relative(root, path)] = entry.isSymbolicLink()
          ? `symlink:${readlinkSync(path)}`
          : createHash('sha256').update(readFileSync(path)).digest('hex')
      }
    }
  }
  walk(root)
  if (!Object.keys(files).length) throw new Error('Installation is empty.')
  return { version, files }
}
export function verifyInstallationManifest(
  installationRoot: string,
  expected: InstallationManifest
): boolean {
  try {
    const actual = captureInstallationManifest(installationRoot, expected.version)
    return (
      Object.keys(actual.files).length === Object.keys(expected.files).length &&
      Object.entries(expected.files).every(([path, hash]) => actual.files[path] === hash)
    )
  } catch {
    return false
  }
}
export function installationRecoveryStatus(record: InstallationUpdateRecord): UpdateRecoveryStatus {
  return {
    operationId: record.operationId,
    phase: record.phase,
    runtime:
      record.phase === 'preparing'
        ? 'running'
        : record.stoppedClean
          ? 'stopped-clean'
          : record.runtimeExited
            ? 'stopped-unclean'
            : 'unknown',
    installation: record.phase === 'handoff' ? 'unknown' : 'unchanged',
    canCancel: record.phase !== 'handoff',
    canRetryInstall:
      record.phase === 'stopped' && (record.stoppedClean === true || record.runtimeExited === true),
    canRecover: true
  }
}
function hasExitedWindowsProcess(pid: number): boolean {
  if (process.platform !== 'win32') return false
  try {
    return !windowsProcessIsAlive(pid)
  } catch {
    // An unreadable or reused PID is not proof that the installation is free.
    return false
  }
}
function createInstallationBusyError(
  otherRuntimePids: readonly number[],
  foreignProcessPids: readonly number[],
  processNames?: ReadonlyMap<number, string>
): UpdateLifecycleError | undefined {
  const names = processNames ?? inspectProcessNames([...otherRuntimePids, ...foreignProcessPids])
  // The scanner and diagnostic lookup can outlive a holder. Recheck at the rejection boundary.
  foreignProcessPids = foreignProcessPids.filter((pid) => !hasExitedWindowsProcess(pid))
  if (!otherRuntimePids.length && !foreignProcessPids.length) return undefined
  const detail =
    foreignProcessPids.length && !otherRuntimePids.length ? 'foreign-process' : 'other-runtime'
  const blockingPids = [...otherRuntimePids, ...foreignProcessPids]
  const message =
    detail === 'foreign-process'
      ? 'Another process is using installation files.'
      : 'Another service is using this installation.'
  return new UpdateLifecycleError('installation-busy', message, {
    phase: 'preparing',
    runtime: 'running',
    installation: 'unchanged',
    canCancel: true,
    canRecover: false,
    canRetryInstall: false,
    detail,
    blockingProcesses: blockingPids.map((pid) => ({ pid, name: names.get(pid) }))
  })
}
async function createInstallationBusyErrorAsync(
  otherRuntimePids: readonly number[],
  foreignProcessPids: readonly number[],
  signal?: AbortSignal
): Promise<UpdateLifecycleError | undefined> {
  const processNames = await inspectProcessNamesAsync(
    [...otherRuntimePids, ...foreignProcessPids],
    signal
  )
  return createInstallationBusyError(otherRuntimePids, foreignProcessPids, processNames)
}

function handleOccupancyScanFailure(cause: unknown, signal?: AbortSignal): number[] {
  signal?.throwIfAborted()
  if (process.platform !== 'darwin') throw cause
  const reason = cause instanceof Error ? cause.message : String(cause)
  createLogger('update').warn('macOS installation occupancy could not be inspected', {
    detail: 'occupancy-unknown',
    reason: boundedRuntimeDiagnostic(reason)
  })
  return []
}

type AllowedProcessIds = number[] | ((signal?: AbortSignal) => number[] | Promise<number[]>)

async function resolveAllowedProcessIds(
  source: AllowedProcessIds | undefined,
  signal?: AbortSignal
): Promise<number[] | undefined> {
  if (typeof source !== 'function') return source
  try {
    return await source(signal)
  } catch (cause) {
    // Enumerating Electron and Crashpad helpers is part of the process scan.
    handleOccupancyScanFailure(cause, signal)
    return [process.pid]
  }
}

function blockingForeignProcesses(pids: number[]): number[] {
  if (process.platform !== 'darwin' || !pids.length) return pids
  // A bundle replacement can coexist with external references to the original files.
  createLogger('update').info('macOS installation files in use', {
    detail: 'foreign-process',
    processIds: pids
  })
  return []
}

async function scanInstallationProcesses(
  root: string,
  inspect: (root: string, signal?: AbortSignal) => number[] | Promise<number[]>,
  signal?: AbortSignal
): Promise<number[]> {
  signal?.throwIfAborted()
  try {
    return await inspect(root, signal)
  } catch (cause) {
    return handleOccupancyScanFailure(cause, signal)
  }
}

export function beginInstallationUpdate(
  options: InstallationLocation & {
    targetVersion: string
    currentVersion: string
    startupOptions: RuntimeStartupOptions
    runtime: InstallationRuntime
    targetManifest?: InstallationManifest
    currentManifest?: InstallationManifest
    preparedDebGate?: import('./deb-systemd-gate').DebSystemdGate
    inspectProcesses?: (root: string) => number[]
    allowedProcessIds?: number[]
  }
): InstallationUpdateRecord {
  return coordinated(options, (directory) => {
    if (readRecord(directory) || readStartupTicket(directory))
      throw new UpdateLifecycleError(
        'installation-busy',
        'An installation update already requires recovery.'
      )
    const registered = occupants(directory)
    const ownHelper = (runtime: InstallationRuntime): boolean =>
      isOwnedInstallationHelper(runtime, options.runtime)
    const helperPids = new Set(registered.filter(ownHelper).map((runtime) => runtime.pid))
    const root = realpathSync(options.installationRoot)
    let processPids: number[]
    try {
      processPids = (options.inspectProcesses ?? inspectInstallationProcesses)(root)
    } catch (cause) {
      processPids = handleOccupancyScanFailure(cause)
    }
    const foreignProcesses = blockingForeignProcesses(
      processPids.filter(
        (pid) =>
          pid !== process.pid &&
          pid !== options.runtime.pid &&
          !helperPids.has(pid) &&
          !options.allowedProcessIds?.includes(pid)
      )
    )
    const others = registered.filter(
      (runtime) =>
        !ownHelper(runtime) &&
        (runtime.pid !== options.runtime.pid ||
          runtime.generation !== options.runtime.generation ||
          runtime.configRoot !== options.runtime.configRoot)
    )
    if (others.length || foreignProcesses.length) {
      const error = createInstallationBusyError(
        others.map(({ pid }) => pid),
        foreignProcesses
      )
      if (error) throw error
    }
    const record: InstallationUpdateRecord = {
      schema: 1,
      operationId: randomUUID(),
      installationRoot: realpathSync(options.installationRoot),
      targetVersion: options.targetVersion,
      phase: 'preparing',
      bootIdentity: systemBootIdentity(),
      startupOptions: runtimeStartupOptionsSchema.parse(options.startupOptions),
      runtime: {
        pid: options.runtime.pid,
        generation: options.runtime.generation,
        configRoot: options.runtime.configRoot
      },
      oldManifest:
        options.currentManifest ??
        captureInstallationManifest(options.installationRoot, options.currentVersion),
      ...(options.targetManifest ? { targetManifest: options.targetManifest } : {}),
      ...(options.preparedDebGate ? { preparedDebGate: options.preparedDebGate } : {})
    }
    atomicWrite(join(directory, 'update-in-progress.json'), record)
    return record
  })
}

/** Release a reservation before runtime shutdown or an installer has started. */
export function releasePreparingInstallationUpdate(
  location: InstallationLocation,
  operationId: string
): void {
  coordinated(location, (directory) => {
    const record = readRecord(directory)
    if (
      !record ||
      record.operationId !== operationId ||
      record.phase !== 'preparing' ||
      record.executor ||
      record.preparedDebGate
    )
      throw new UpdateLifecycleError(
        'install-failed',
        'The installation operation cannot be deferred.'
      )
    rmSync(join(directory, 'update-in-progress.json'))
  })
}

export function advanceInstallationUpdate(
  location: InstallationLocation,
  operationId: string,
  phase: InstallationUpdateRecord['phase'],
  stoppedClean?: boolean,
  runtimeExited?: boolean
): InstallationUpdateRecord {
  return coordinated(location, (directory) => {
    const record = readRecord(directory)
    if (!record || record.operationId !== operationId)
      throw new UpdateLifecycleError('install-failed', 'The installation operation has changed.')
    const phases = ['preparing', 'stopping', 'stopped', 'handoff']
    if (phases.indexOf(phase) !== phases.indexOf(record.phase) + 1)
      throw new UpdateLifecycleError('install-failed', 'Invalid installation phase transition.')
    if (phase === 'stopped' && stoppedClean !== true && runtimeExited !== true)
      throw new UpdateLifecycleError('runtime-stop-unclean', 'Service exit was not confirmed.')
    if (
      phase === 'handoff' &&
      (!record.targetManifest || record.targetManifest.version !== record.targetVersion)
    )
      throw new UpdateLifecycleError(
        'install-failed',
        'A verified target installation manifest is required before installer handoff.'
      )
    if (
      phase === 'handoff' &&
      (!(record.stoppedClean || record.runtimeExited) || occupants(directory).length)
    )
      throw new UpdateLifecycleError('installation-busy', 'Services still hold this installation.')
    const next = {
      ...record,
      phase,
      ...(stoppedClean === undefined ? {} : { stoppedClean }),
      ...(runtimeExited === undefined ? {} : { runtimeExited })
    }
    atomicWrite(join(directory, 'update-in-progress.json'), next)
    return next
  })
}
// Checking never starts an installer and never clears the protection. A trusted target manifest
// must originate from the verified downloaded package, not from the installation being checked.
export function checkInstallationResult(
  location: InstallationLocation
): 'unchanged' | 'verified' | 'incomplete' {
  return coordinated(location, (directory) => {
    const record = readRecord(directory)
    if (!record)
      throw new UpdateLifecycleError('install-failed', 'No installation operation is available.')
    if (record.phase === 'handoff') assertInstallationExecutorSettled(record)
    if (
      record.targetManifest &&
      record.targetManifest.version === record.targetVersion &&
      verifyInstallationManifest(location.installationRoot, record.targetManifest)
    )
      return 'verified'
    return verifyInstallationManifest(location.installationRoot, record.oldManifest)
      ? 'unchanged'
      : 'incomplete'
  })
}
export function finishInstallationRecovery(
  location: InstallationLocation,
  operationId: string,
  intent: 'cancel' | 'complete'
): RuntimeStartupOptions {
  return coordinated(location, (directory) => {
    const record = readRecord(directory)
    if (!record || record.operationId !== operationId)
      throw new UpdateLifecycleError('install-failed', 'The installation operation has changed.')
    if (intent === 'complete' && record.phase !== 'handoff')
      throw new UpdateLifecycleError(
        'install-failed',
        'Only a settled installer handoff can complete an update.'
      )
    if (
      record.phase === 'handoff' &&
      assertInstallationExecutorSettled(record) !==
        (intent === 'complete' ? 'installed' : 'rolled-back')
    )
      throw new UpdateLifecycleError(
        'install-failed',
        'The installer has already received this operation.'
      )
    if (record.preparedDebGate && record.phase !== 'handoff')
      throw new UpdateLifecycleError(
        'install-failed',
        'Package gate cancellation requires asynchronous verification.'
      )
    const expected = intent === 'cancel' ? record.oldManifest : record.targetManifest
    if (
      !expected ||
      (intent === 'complete' && expected.version !== record.targetVersion) ||
      !verifyInstallationManifest(location.installationRoot, expected)
    )
      throw new UpdateLifecycleError(
        'install-failed',
        'Installation integrity could not be verified.'
      )
    if (intent === 'complete' && occupants(directory).length)
      throw new UpdateLifecycleError('installation-busy', 'Services still hold this installation.')
    // Record the exact rollback/staging paths while the hash-bound executor request is still
    // reachable from the update record; they are reclaimed only after this startup proves ready.
    recordPostUpdateReclaim(directory, capturePostUpdateReclaimEntry(directory, record))
    // Write and fsync the successor before removing protection: any crash leaves either the
    // update record or this verified ticket carrying the same reviewed configuration.
    atomicWrite(join(directory, 'verified-startup.json'), {
      schema: 1,
      intent,
      operationId,
      installationRoot: record.installationRoot,
      startupOptions: record.startupOptions,
      manifest: expected
    } satisfies InstallationStartupTicket)
    rmSync(join(directory, 'update-in-progress.json'))
    return record.startupOptions
  })
}

// Production callers use the async path so large signed bundles do not freeze progress/cancel UI.
export async function captureInstallationManifestAsync(
  installationRoot: string,
  version: string,
  signal?: AbortSignal
): Promise<InstallationManifest> {
  signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(120_000)
  signal.throwIfAborted()
  const root = await realpath(installationRoot)
  const files: Record<string, string> = {}
  if ((await stat(root)).isFile()) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(root, { signal })) hash.update(chunk)
    return { version, files: { '@image': hash.digest('hex') } }
  }
  const regularFiles: Array<{ relativePath: string; path: string }> = []
  const symlinks: Array<{ relativePath: string; target: string }> = []
  async function walk(directory: string): Promise<void> {
    // Code-unit order: the manifest must not depend on the process locale.
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    )
    for (const entry of entries) {
      signal?.throwIfAborted()
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(path)
        continue
      }
      const canonical = await realpath(path)
      const rel = relative(root, canonical)
      if (
        rel.startsWith('..') ||
        isAbsolute(rel) ||
        (!entry.isSymbolicLink() && !(await stat(path)).isFile())
      )
        throw new Error('Unsupported installation link or file.')
      if (entry.isSymbolicLink()) {
        symlinks.push({ relativePath: relative(root, path), target: await readlink(path) })
        continue
      }
      regularFiles.push({ relativePath: relative(root, path), path })
    }
  }
  await walk(root)
  const hashingAbort = new AbortController()
  const hashingSignal = signal
    ? AbortSignal.any([signal, hashingAbort.signal])
    : hashingAbort.signal
  const hashes = new Array<string>(regularFiles.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next++
      if (index >= regularFiles.length) return
      hashingSignal.throwIfAborted()
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(regularFiles[index].path, {
        signal: hashingSignal
      }))
        hash.update(chunk)
      hashes[index] = hash.digest('hex')
    }
  }
  const workers = Array.from({ length: Math.min(8, Math.max(1, regularFiles.length)) }, () =>
    worker()
  )
  try {
    await Promise.all(workers)
  } catch (error) {
    hashingAbort.abort(error)
    // Return only after sibling streams released their handles; a caller may delete the tree next.
    await Promise.allSettled(workers)
    throw error
  }
  for (const [index, entry] of regularFiles.entries()) files[entry.relativePath] = hashes[index]
  for (const entry of symlinks) files[entry.relativePath] = `symlink:${entry.target}`
  if (!Object.keys(files).length) throw new Error('Installation is empty.')
  return { version, files }
}
export async function beginInstallationUpdateAsync(
  options: Omit<Parameters<typeof beginInstallationUpdate>[0], 'allowedProcessIds'> & {
    allowedProcessIds?: AllowedProcessIds
  },
  signal?: AbortSignal
): Promise<InstallationUpdateRecord> {
  const currentManifest = await captureInstallationManifestAsync(
    options.installationRoot,
    options.currentVersion,
    signal
  )
  signal?.throwIfAborted()
  const processIds = await scanInstallationProcesses(
    options.installationRoot,
    options.inspectProcesses ?? inspectInstallationProcessesAsync,
    signal
  )
  signal?.throwIfAborted()
  const allowedProcessIds = await resolveAllowedProcessIds(options.allowedProcessIds, signal)
  signal?.throwIfAborted()
  try {
    return beginInstallationUpdate({
      ...options,
      allowedProcessIds,
      currentManifest,
      inspectProcesses: () => processIds
    })
  } catch (cause) {
    if (
      process.platform !== 'darwin' ||
      !(cause instanceof UpdateLifecycleError) ||
      !cause.recovery?.blockingProcesses?.length
    )
      throw cause
    const processNames = await inspectProcessNamesAsync(
      cause.recovery.blockingProcesses.map(({ pid }) => pid),
      signal
    )
    throw new UpdateLifecycleError(
      cause.reason,
      cause.message,
      {
        ...cause.recovery,
        blockingProcesses: cause.recovery.blockingProcesses.map(({ pid }) => ({
          pid,
          name: processNames.get(pid)
        }))
      },
      { cause }
    )
  }
}

export async function verifyInstallationManifestAsync(
  installationRoot: string,
  expected: InstallationManifest,
  signal?: AbortSignal
): Promise<boolean> {
  signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(120_000)
  try {
    const actual = await captureInstallationManifestAsync(
      installationRoot,
      expected.version,
      signal
    )
    return (
      Object.keys(actual.files).length === Object.keys(expected.files).length &&
      Object.entries(expected.files).every(([path, hash]) => actual.files[path] === hash)
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return false
  }
}
function unchangedSnapshot(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new UpdateLifecycleError(
      'install-failed',
      'The installation operation changed during verification.'
    )
}
export async function inspectInstallationStartupAsync(
  location: InstallationLocation,
  signal?: AbortSignal
): Promise<InstallationStartupTicket | undefined> {
  const ticket = coordinated(location, readStartupTicket)
  if (!ticket) {
    // A previous verified startup already proved the installed bundle; retry retained cleanup.
    schedulePostUpdateReclamation(location)
    return undefined
  }
  // Match the writer's path spelling: native realpath expands Windows 8.3 names.
  if (
    ticket.installationRoot !== realpathSync(location.installationRoot) ||
    !(await verifyInstallationManifestAsync(location.installationRoot, ticket.manifest, signal))
  )
    throw new UpdateLifecycleError(
      'install-failed',
      'The verified startup installation has changed.'
    )
  coordinated(location, (directory) => unchangedSnapshot(readStartupTicket(directory), ticket))
  return ticket
}
export async function completeInstallationStartupAsync(
  location: InstallationLocation,
  operationId: string,
  signal?: AbortSignal
): Promise<void> {
  const ticket = await inspectInstallationStartupAsync(location, signal)
  if (!ticket || ticket.operationId !== operationId)
    throw new UpdateLifecycleError('install-failed', 'The verified startup operation has changed.')
  coordinated(location, (directory) => {
    unchangedSnapshot(readStartupTicket(directory), ticket)
    rmSync(join(directory, 'verified-startup.json'))
    provePostUpdateReclaim(directory, operationId)
  })
  // Runtime readiness for this operation is the proof the replacement launches. The rollback copy
  // is now obsolete; reclaim it without delaying or failing the ready transition.
  schedulePostUpdateReclamation(location)
}

const reclamationLog = createLogger('post-update-reclamation')
const reclamations = new Map<string, Promise<void>>()
/** Fire-and-forget, single-flight per installation. Failures only retain files. */
export function schedulePostUpdateReclamation(
  location: InstallationLocation,
  deps?: PostUpdateReclaimDeps
): Promise<void> {
  let directory: string
  try {
    directory = installationStateDirectory(location)
    if (!existsSync(join(directory, POST_UPDATE_RECLAIM_FILE))) return Promise.resolve()
  } catch {
    return Promise.resolve()
  }
  const active = reclamations.get(directory)
  if (active) return active
  const run = reclaimProvenInstallationArtifacts(location, deps)
    .catch((error) => reclamationLog.warn('Post-update cleanup deferred', { error: String(error) }))
    .finally(() => reclamations.delete(directory))
  reclamations.set(directory, run)
  return run
}

/** Removes only proven, recorded staging and executor paths. Never touches the active bundle. */
export async function reclaimProvenInstallationArtifacts(
  location: InstallationLocation,
  deps?: PostUpdateReclaimDeps
): Promise<void> {
  const proven = coordinated(location, (directory) =>
    // An update in progress may still need its rollback copy; wait until it settles.
    readRecord(directory)
      ? []
      : readPostUpdateReclaimLedger(directory).filter((entry) => entry.proven)
  )
  if (!proven.length) return
  const stateDirectory = installationStateDirectory(location)
  const settled: string[] = []
  for (const entry of proven) {
    const outcome = await reclaimPostUpdateEntry(
      entry,
      { stateDirectory, installationRoot: location.installationRoot },
      deps
    )
    if (outcome !== 'retained') settled.push(entry.operationId)
    if (outcome === 'abandoned')
      reclamationLog.warn('Post-update cleanup left unrecognised files in place', {
        operationId: entry.operationId
      })
  }
  coordinated(location, (directory) => settlePostUpdateReclaim(directory, settled))
}
export async function checkInstallationResultAsync(
  location: InstallationLocation,
  signal?: AbortSignal
): Promise<'unchanged' | 'verified' | 'incomplete'> {
  const record = inspectInstallationUpdate(location)
  if (!record)
    throw new UpdateLifecycleError('install-failed', 'No installation operation is available.')
  if (record.phase === 'handoff') assertInstallationExecutorSettled(record)
  let result: 'unchanged' | 'verified' | 'incomplete' = 'incomplete'
  if (
    record.targetManifest?.version === record.targetVersion &&
    (await verifyInstallationManifestAsync(
      location.installationRoot,
      record.targetManifest,
      signal
    ))
  )
    result = 'verified'
  else if (
    await verifyInstallationManifestAsync(location.installationRoot, record.oldManifest, signal)
  )
    result = 'unchanged'
  coordinated(location, (directory) => unchangedSnapshot(readRecord(directory), record))
  return result
}
export async function finishInstallationRecoveryAsync(
  location: InstallationLocation,
  operationId: string,
  intent: 'cancel' | 'complete',
  signal?: AbortSignal
): Promise<RuntimeStartupOptions> {
  const record = inspectInstallationUpdate(location)
  if (!record || record.operationId !== operationId)
    throw new UpdateLifecycleError('install-failed', 'The installation operation has changed.')
  if (intent === 'complete' && record.phase !== 'handoff')
    throw new UpdateLifecycleError(
      'install-failed',
      'Only a settled installer handoff can complete an update.'
    )
  if (
    record.phase === 'handoff' &&
    assertInstallationExecutorSettled(record) !==
      (intent === 'complete' ? 'installed' : 'rolled-back')
  )
    throw new UpdateLifecycleError(
      'install-failed',
      'The installer has already received this operation.'
    )
  if (record.preparedDebGate && record.phase !== 'handoff') {
    const { cancelDebSystemdGate } = await import('./deb-systemd-gate.js')
    await cancelDebSystemdGate(record.preparedDebGate)
  }
  const expected = intent === 'cancel' ? record.oldManifest : record.targetManifest
  if (
    !expected ||
    (intent === 'complete' && expected.version !== record.targetVersion) ||
    !(await verifyInstallationManifestAsync(location.installationRoot, expected, signal))
  )
    throw new UpdateLifecycleError(
      'install-failed',
      'Installation integrity could not be verified.'
    )
  return coordinated(location, (directory) => {
    unchangedSnapshot(readRecord(directory), record)
    if (intent === 'complete' && occupants(directory).length)
      throw new UpdateLifecycleError('installation-busy', 'Services still hold this installation.')
    recordPostUpdateReclaim(directory, capturePostUpdateReclaimEntry(directory, record))
    atomicWrite(join(directory, 'verified-startup.json'), {
      schema: 1,
      intent,
      operationId,
      installationRoot: record.installationRoot,
      startupOptions: record.startupOptions,
      manifest: expected
    } satisfies InstallationStartupTicket)
    rmSync(join(directory, 'update-in-progress.json'))
    return record.startupOptions
  })
}

export async function advanceInstallationUpdateAsync(
  location: InstallationLocation,
  operationId: string,
  phase: InstallationUpdateRecord['phase'],
  stoppedClean?: boolean,
  options: {
    allowedProcessIds?: AllowedProcessIds
    signal?: AbortSignal
    inspectProcesses?: (root: string, signal?: AbortSignal) => Promise<number[]>
  } = {}
): Promise<InstallationUpdateRecord> {
  if (phase === 'handoff') {
    const processIds = await scanInstallationProcesses(
      location.installationRoot,
      options.inspectProcesses ?? inspectInstallationProcessesAsync,
      options.signal
    )
    const allowed = await resolveAllowedProcessIds(options.allowedProcessIds, options.signal)
    options.signal?.throwIfAborted()
    const foreignProcesses = blockingForeignProcesses(
      processIds.filter((pid) => pid !== process.pid && !allowed?.includes(pid))
    )
    if (foreignProcesses.length) {
      const record = inspectInstallationUpdate(location)
      if (!record || record.operationId !== operationId)
        throw new UpdateLifecycleError('install-failed', 'The installation operation has changed.')
      const processNames = await inspectProcessNamesAsync(foreignProcesses, options.signal)
      const blockingProcesses = foreignProcesses
        .filter((pid) => !hasExitedWindowsProcess(pid))
        .map((pid) => ({ pid, name: processNames.get(pid) }))
      if (blockingProcesses.length)
        throw new UpdateLifecycleError(
          'installation-busy',
          'Another process is using this installation.',
          {
            // Occupancy refused the transition; retain the persisted phase and stop evidence.
            ...installationRecoveryStatus(record),
            canRetryInstall: false,
            detail: 'foreign-process',
            blockingProcesses
          }
        )
    }
  }
  options.signal?.throwIfAborted()
  return advanceInstallationUpdate(location, operationId, phase, stoppedClean)
}

type InstallationAvailabilityOptions = InstallationLocation & {
  runtime?: InstallationRuntime
  allowedProcessIds?: AllowedProcessIds
  requireIdle?: boolean
  inspectProcesses?: typeof inspectInstallationProcessesAsync
}

export async function inspectInstallationAvailability(
  options: InstallationAvailabilityOptions,
  signal?: AbortSignal
): Promise<void> {
  await checkInstallationAvailability(options, signal)
}

/** Recheck runtime registrations and the operation record under the coordinator before replacing. */
export async function replaceInstallationIfIdle(
  options: InstallationAvailabilityOptions,
  replacement: { verify?: () => Promise<void>; commit: () => void },
  signal?: AbortSignal
): Promise<void> {
  await checkInstallationAvailability({ ...options, requireIdle: true }, signal, replacement)
}

async function checkInstallationAvailability(
  options: InstallationAvailabilityOptions,
  signal?: AbortSignal,
  replacement?: Parameters<typeof replaceInstallationIfIdle>[1]
): Promise<void> {
  let processes: number[]
  try {
    processes = await scanInstallationProcesses(
      options.installationRoot,
      options.inspectProcesses ?? inspectInstallationProcessesAsync,
      signal
    )
  } catch (cause) {
    signal?.throwIfAborted()
    throw new UpdateLifecycleError(
      'installation-busy',
      'Installation occupancy could not be verified.',
      {
        phase: 'preparing',
        runtime: 'running',
        installation: 'unchanged',
        canCancel: true,
        canRecover: false,
        canRetryInstall: false,
        detail: 'occupancy-unknown'
      },
      { cause }
    )
  }
  signal?.throwIfAborted()
  const allowedProcessIds = await resolveAllowedProcessIds(options.allowedProcessIds, signal)
  signal?.throwIfAborted()
  if (replacement?.verify) await replacement.verify()
  signal?.throwIfAborted()
  let conflict: { otherRuntimePids: number[]; foreignProcessPids: number[] } | undefined
  coordinated(options, (directory) => {
    signal?.throwIfAborted()
    if (options.requireIdle && (readRecord(directory) || readStartupTicket(directory)))
      throw new UpdateLifecycleError(
        'installation-busy',
        'An installation operation is already active.'
      )
    const bootstrap = (
      globalThis as typeof globalThis & {
        [key: symbol]:
          | {
              identity?: InstallationRuntime & { installationRoot: string }
              isHeld?: () => boolean
            }
          | undefined
      }
    )[Symbol.for('open-science.installation-bootstrap')]
    const ownBootstrap = (candidate: InstallationRuntime): boolean =>
      !!(
        allowedProcessIds?.includes(process.pid) &&
        bootstrap?.isHeld?.() &&
        bootstrap.identity?.installationRoot === realpathSync(options.installationRoot) &&
        candidate.pid === process.pid &&
        candidate.pid === bootstrap.identity.pid &&
        candidate.generation === bootstrap.identity.generation &&
        candidate.configRoot === bootstrap.identity.configRoot
      )
    const registered = occupants(directory)
    const helperPids = new Set(
      registered
        .filter((candidate) => isOwnedInstallationHelper(candidate, options.runtime))
        .map((candidate) => candidate.pid)
    )
    const others = registered.filter(
      (candidate) =>
        !ownBootstrap(candidate) &&
        !isOwnedInstallationHelper(candidate, options.runtime) &&
        (candidate.pid !== options.runtime?.pid ||
          candidate.generation !== options.runtime?.generation ||
          candidate.configRoot !== options.runtime?.configRoot)
    )
    const foreignProcesses = blockingForeignProcesses(
      processes.filter(
        (pid) =>
          pid !== process.pid &&
          pid !== options.runtime?.pid &&
          !helperPids.has(pid) &&
          !allowedProcessIds?.includes(pid)
      )
    )
    if (others.length || foreignProcesses.length) {
      conflict = {
        otherRuntimePids: others.map(({ pid }) => pid),
        foreignProcessPids: foreignProcesses
      }
    } else {
      replacement?.commit()
    }
  })
  if (conflict) {
    const error = await createInstallationBusyErrorAsync(
      conflict.otherRuntimePids,
      conflict.foreignProcessPids,
      signal
    )
    if (error) throw error
  }
}

export function bindInstallationExecutor(
  location: InstallationLocation,
  operationId: string,
  executor: NonNullable<InstallationUpdateRecord['executor']>
): void {
  coordinated(location, (directory) => {
    const record = readRecord(directory)
    if (
      !record ||
      record.operationId !== operationId ||
      record.phase !== 'handoff' ||
      record.executor
    )
      throw new UpdateLifecycleError(
        'install-failed',
        'The installation executor cannot be assigned to this operation.'
      )
    atomicWrite(join(directory, 'update-in-progress.json'), { ...record, executor })
  })
}
export function assertInstallationExecutorSettled(
  record: InstallationUpdateRecord
): 'installed' | 'rolled-back' {
  if (!record.executor)
    throw new UpdateLifecycleError(
      'install-failed',
      'The installation executor has not provided completion evidence.',
      installationRecoveryStatus(record)
    )
  let unlock: (() => void) | undefined
  try {
    unlock = acquireLock(join(record.executor.directory, 'executor.sqlite'))
    const requestBytes = readFileSync(join(record.executor.directory, 'request.json'))
    if (createHash('sha256').update(requestBytes).digest('hex') !== record.executor.requestSha256)
      throw new Error('Installation request changed')
    const receipt = JSON.parse(readFileSync(join(record.executor.directory, 'result.json'), 'utf8'))
    if (
      receipt.operationId !== record.operationId ||
      receipt.requestSha256 !== record.executor.requestSha256 ||
      !['installed', 'rolled-back'].includes(receipt.outcome)
    )
      throw new Error('Unsettled installation receipt')
    // The lifetime lock is kernel-released only after all synchronous replacement/rollback writes
    // and the durable result. The executor never releases it early or mutates after result.json.
    return receipt.outcome
  } catch (cause) {
    throw new UpdateLifecycleError(
      'install-failed',
      'The installation executor has not settled; startup remains protected.',
      installationRecoveryStatus(record),
      { cause }
    )
  } finally {
    unlock?.()
  }
}

function isOwnedInstallationHelper(
  candidate: InstallationRuntime,
  runtime?: InstallationRuntime
): boolean {
  return (
    !!runtime &&
    candidate.role === 'helper' &&
    candidate.owner?.pid === runtime.pid &&
    candidate.owner.generation === runtime.generation &&
    candidate.owner.configRoot === runtime.configRoot &&
    candidate.configRoot === runtime.configRoot
  )
}
