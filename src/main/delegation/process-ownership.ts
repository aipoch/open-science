import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  constants,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { createLogger } from '@aipoch/diagnostics/node'
import type { AgentProcessSpawner } from '../agent-framework/types'
import {
  capturePosixProcessTreeIdentity,
  isRecordedPosixLeaderCurrent,
  createPosixProcessTreeOwnership,
  proveRecordedPosixLeaderGone,
  registerProcessTreeOwnership,
  terminateProcessTree,
  trackOwnedPosixProcessTree,
  type ProcessTreeKillResult
} from '../process-tree'
import { reapWindowsOwnedJob, spawnWindowsOwnedProcess } from '../process-tree-windows'
import {
  DelegateExecutionCleanupError,
  type DelegateExecution,
  type DelegateCapacityReservation
} from './execution-port'
import type { SessionKey } from './session-records'

const log = createLogger('delegation:process-ownership')

type ProcessScope = SessionKey & { frameId: string; attemptId: string; frameworkId: string }
type Selection = {
  projectId?: string
  sessionId?: string
  frameId?: string
  attemptId?: string
  frameworkId?: string
}
type Receipt = ProcessScope & {
  version: 1
  receiptId: string
  phase: 'starting' | 'owned' | 'cleanup-pending'
  createdAt: number
  providerSessionIds?: string[]
  cleanupDiagnostics?: ProcessTreeKillResult['diagnostics']
  ownership?: {
    platform: 'linux' | 'darwin' | 'win32'
    token?: string // Optional: only present for real spawned processes, not recordFailure receipts
    bootId?: string
    leader?: { pid: number; birthToken?: string }
  }
}
// UUID shapes: Linux boot_id is always lowercase (kernel output); macOS kern.bootsessionuuid is
// always uppercase (uuid_unparse_upper in IOPMrootDomain). Keep separate patterns so validation
// is exact for each platform — a case-only difference would be corruption, not a real UUID change.
const uuidLower = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const uuidUpper = /^[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}$/u
const segment = (value: string): string => {
  if (
    !value ||
    value === '.' ||
    value === '..' ||
    /[<>:"|?*/\\]|[ .]$/u.test(value) ||
    /\p{Cc}/u.test(value) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value)
  ) {
    throw new DelegateExecutionCleanupError('Invalid delegated process ownership scope.')
  }
  return value
}
const matches = (receipt: Receipt, scope: Selection): boolean =>
  Object.entries(scope).every(
    ([key, value]) => value === undefined || receipt[key as keyof Receipt] === value
  )
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'
// OS-level sidecar files that Finder/Explorer create in any directory they browse. Harmless but
// must be skipped rather than rejected, matching the repo-wide convention in data-root-selection.
const osArtifact = (name: string): boolean => name === '.DS_Store' || name === 'desktop.ini'
// Per-boot random UUID: Linux /proc/sys/kernel/random/boot_id (lowercase), macOS kern.bootsessionuuid
// (uppercase, generated via uuid_generate on every boot by IOPMrootDomain). Intentionally cased:
// we compare the stored value against a fresh read as raw strings; normalising case would mask
// same-boot-different-case corruption as a spurious reboot.
const bootSessionId = (): string | undefined => {
  try {
    if (process.platform === 'linux') {
      const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      return uuidLower.test(value) ? value : undefined
    }
    if (process.platform === 'darwin') {
      const result = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 2000
      })
      if (result.status !== 0 || !result.stdout) return undefined
      const value = result.stdout.trim()
      // macOS emits uppercase; store as-is and compare case-sensitively.
      return uuidUpper.test(value) ? value : undefined
    }
  } catch {
    // Unreadable boot identity is treated as absent, not as proof of a reboot.
  }
  return undefined
}
// Whether `current` proves the machine rebooted since `recorded`. Both values must be present and
// match the expected shape for their platform; missing or malformed either side → false (fail closed).
const bootSessionProvesDifferentBoot = (
  platform: 'linux' | 'darwin' | 'win32' | undefined,
  recorded: string | undefined,
  current: string | undefined
): boolean => {
  if (!recorded || !current || platform === 'win32') return false
  const validShape = platform === 'linux' ? uuidLower : uuidUpper
  return validShape.test(recorded) && validShape.test(current) && recorded !== current
}
const parse = (value: unknown): Receipt => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid receipt')
  const receipt = value as Receipt
  const fields = new Set([
    'version',
    'receiptId',
    'phase',
    'createdAt',
    'projectId',
    'sessionId',
    'frameId',
    'attemptId',
    'frameworkId',
    'ownership',
    'cleanupDiagnostics',
    'providerSessionIds'
  ])
  if (
    Object.keys(receipt).some((key) => !fields.has(key)) ||
    receipt.version !== 1 ||
    !uuidLower.test(receipt.receiptId) ||
    !['starting', 'owned', 'cleanup-pending'].includes(receipt.phase) ||
    !Number.isFinite(receipt.createdAt)
  )
    throw new Error('Invalid receipt')
  for (const key of ['projectId', 'sessionId', 'frameId', 'attemptId', 'frameworkId'] as const) {
    if (typeof receipt[key] !== 'string') throw new Error('Invalid receipt scope')
    segment(receipt[key])
  }
  if (
    receipt.providerSessionIds !== undefined &&
    (!Array.isArray(receipt.providerSessionIds) ||
      receipt.providerSessionIds.some((id) => typeof id !== 'string' || !id))
  )
    throw new Error('Invalid provider session membership')
  const diagnostics = receipt.cleanupDiagnostics
  if (diagnostics !== undefined) {
    if (
      !diagnostics ||
      typeof diagnostics !== 'object' ||
      Array.isArray(diagnostics) ||
      Object.keys(diagnostics).some(
        (key) =>
          !['failureCategory', 'recovery', 'ownedIdentityCount', 'ambiguousIdentityCount'].includes(
            key
          )
      ) ||
      ![
        'leader-identity-unavailable',
        'process-table-history-incomplete',
        'ownership-candidate-unresolved',
        'owned-processes-still-running'
      ].includes(diagnostics.failureCategory) ||
      !['retry-owner', 'stronger-ownership-proof-required'].includes(diagnostics.recovery) ||
      !Number.isSafeInteger(diagnostics.ownedIdentityCount) ||
      diagnostics.ownedIdentityCount < 0 ||
      !Number.isSafeInteger(diagnostics.ambiguousIdentityCount) ||
      diagnostics.ambiguousIdentityCount < 0
    )
      throw new Error('Invalid process cleanup diagnostics')
  }
  const ownership = receipt.ownership
  if (ownership !== undefined) {
    if (
      !ownership ||
      typeof ownership !== 'object' ||
      Array.isArray(ownership) ||
      Object.keys(ownership).some(
        (key) => !['platform', 'token', 'bootId', 'leader'].includes(key)
      ) ||
      !['linux', 'darwin', 'win32'].includes(ownership.platform) ||
      (ownership.token !== undefined && !uuidLower.test(ownership.token)) ||
      (ownership.bootId !== undefined &&
        // linux emits lowercase; darwin emits uppercase; both are valid per-boot UUIDs.
        !(ownership.platform === 'linux'
          ? uuidLower.test(ownership.bootId)
          : uuidUpper.test(ownership.bootId)))
    )
      throw new Error('Invalid process identity')
    if (ownership.leader !== undefined) {
      const leader = ownership.leader
      if (
        !leader ||
        typeof leader !== 'object' ||
        Array.isArray(leader) ||
        Object.keys(leader).some((key) => !['pid', 'birthToken'].includes(key)) ||
        !Number.isSafeInteger(leader.pid) ||
        leader.pid <= 0 ||
        (leader.birthToken !== undefined && typeof leader.birthToken !== 'string')
      )
        throw new Error('Invalid process leader')
      // Receipts with a leader must have a token (the ownership marker) for descendant detection.
      // Only markerless recordFailure receipts (no leader, no token) are permitted without a token.
      if (ownership.token === undefined)
        throw new Error('Process leader requires ownership token for descendant tracking')
    }
  }
  return receipt
}

export class MainAgentContextConflictError extends Error {
  readonly code = 'main-agent-context-conflict'
}

// This owner is composed once by production delegation and shared by launch, workspace and exit.
// Receipts are outside the deletable workspace. Task history is never used as process-exit proof.
export class DelegatedProcessOwnership {
  private readonly root: string
  private readonly live = new Map<string, ChildProcessWithoutNullStreams>()
  private readonly liveReceipts = new WeakMap<ChildProcessWithoutNullStreams, Receipt>()
  private readonly reconciling = new Map<string, Promise<void>>()
  private readonly gates = new Set<{ scope: Selection; done: Promise<void> }>()

  constructor(dataRoot: string, directoryName = 'delegation-process-ownership') {
    let base = resolve(dataRoot)
    try {
      base = realpathSync(base)
    } catch (error) {
      if (!missing(error)) throw error
    }
    this.root = join(base, segment(directoryName))
  }

  private directory(path: string, create = false): boolean {
    try {
      const stat = lstatSync(path)
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('Ownership path is not a directory')
      return true
    } catch (error) {
      if (!missing(error)) throw error
      if (!create) return false
      mkdirSync(path, { mode: 0o700 })
      this.flushDirectory(dirname(path))
      return true
    }
  }

  private sessionDirectory(scope: SessionKey, create = false): string | undefined {
    const project = join(this.root, segment(scope.projectId))
    const session = join(project, segment(scope.sessionId))
    if (
      !this.directory(this.root, create) ||
      !this.directory(project, create) ||
      !this.directory(session, create)
    )
      return undefined
    return session
  }

  private flushDirectory(path: string): void {
    // Windows does not expose directory fsync through Node; files themselves are flushed before
    // publication. POSIX also flushes directory entries so a crash cannot lose a published intent.
    if (process.platform === 'win32') return
    const fd = openSync(path, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  private write(receipt: Receipt, initial = false): void {
    const directory = this.sessionDirectory(receipt, true)!
    const path = join(directory, `${receipt.receiptId}.json`)
    const target = initial ? path : `${path}.pending`
    // Before creating a pending file, remove any stale pending from a prior crash. A stale pending
    // blocks the O_EXCL open; safely removing it allows recovery to proceed. The main receipt file
    // is the source of truth; a pending without a corresponding main receipt is always stale.
    if (!initial) {
      try {
        if (lstatSync(target).isSymbolicLink()) throw new Error('Process receipt is a symlink')
        unlinkSync(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    const fd = openSync(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_SYNC,
      0o600
    )
    try {
      writeFileSync(fd, `${JSON.stringify(receipt)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (!initial) renameSync(target, path)
    this.flushDirectory(directory)
  }

  private remove(receipt: Receipt): void {
    const directory = this.sessionDirectory(receipt)
    if (directory) {
      for (const suffix of ['.json', '.json.pending']) {
        const path = join(directory, `${receipt.receiptId}${suffix}`)
        try {
          if (lstatSync(path).isSymbolicLink()) throw new Error('Process receipt is a symlink')
          unlinkSync(path)
        } catch (error) {
          if (!missing(error)) throw error
        }
      }
      this.flushDirectory(directory)
    }
    this.live.delete(receipt.receiptId)
  }

  async withWorkspace<Value>(scope: Selection, action: () => Promise<Value>): Promise<Value> {
    const overlap = (other: Selection): boolean =>
      ['projectId', 'sessionId', 'frameId'].every((key) => {
        const name = key as keyof Selection
        return scope[name] === undefined || other[name] === undefined || scope[name] === other[name]
      })
    const predecessors = [...this.gates]
      .filter((gate) => overlap(gate.scope))
      .map((gate) => gate.done)
    let release!: () => void
    const gate = {
      scope,
      done: new Promise<void>((resolve) => {
        release = resolve
      })
    }
    this.gates.add(gate)
    try {
      await Promise.all(predecessors)
      return await action()
    } finally {
      this.gates.delete(gate)
      release()
    }
  }

  receipts(scope: Selection = {}): Receipt[] {
    return this.readReceipts(scope)
  }

  private readReceipts(scope: Selection, onUnreadable?: (error: unknown) => void): Receipt[] {
    try {
      for (const value of Object.values(scope)) if (value !== undefined) segment(value)
      if (!this.directory(this.root)) return []
      const receipts: Receipt[] = []
      for (const projectId of scope.projectId ? [scope.projectId] : readdirSync(this.root)) {
        try {
          // Skip OS sidecar files, but not directories with those names (valid ownership scopes)
          if (osArtifact(projectId)) {
            const projectPath = join(this.root, segment(projectId))
            try {
              const stat = lstatSync(projectPath)
              if (!stat.isDirectory() || stat.isSymbolicLink()) continue
            } catch {
              continue // Doesn't exist or unreadable
            }
          }
          const project = join(this.root, segment(projectId))
          if (!this.directory(project)) continue
          for (const sessionId of scope.sessionId ? [scope.sessionId] : readdirSync(project)) {
            try {
              // Skip OS sidecar files, but not directories with those names (valid ownership scopes)
              if (osArtifact(sessionId)) {
                const sessionPath = join(project, segment(sessionId))
                try {
                  const stat = lstatSync(sessionPath)
                  if (!stat.isDirectory() || stat.isSymbolicLink()) continue
                } catch {
                  continue // Doesn't exist or unreadable
                }
              }
              const directory = this.sessionDirectory({ projectId, sessionId })
              if (!directory) continue
              for (const file of readdirSync(directory)) {
                if (osArtifact(file)) continue
                try {
                  // A .pending file is a torn write left by a crash between write and rename. Skip it if
                  // the committed receipt exists (normal torn write). If the committed receipt is missing,
                  // fail closed — we cannot confirm whether ownership was released.
                  if (file.endsWith('.json.pending')) {
                    const committedFile = file.slice(0, -8) // Remove '.pending' suffix
                    const committedPath = join(directory, committedFile)
                    try {
                      lstatSync(committedPath)
                      // Committed receipt exists, pending is stale — skip it
                      continue
                    } catch (error) {
                      if (missing(error)) {
                        // No committed receipt — cannot confirm ownership state
                        throw new Error(
                          `Orphaned pending receipt ${file} without committed receipt — ownership unconfirmed`
                        )
                      }
                      throw error
                    }
                  }
                  if (!file.endsWith('.json') || !uuidLower.test(file.slice(0, -5)))
                    throw new Error('Incomplete process receipt')
                  const path = join(directory, file)
                  const stat = lstatSync(path)
                  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384)
                    throw new Error('Invalid process receipt file')
                  const receipt = parse(JSON.parse(readFileSync(path, 'utf8')))
                  if (
                    receipt.projectId !== projectId ||
                    receipt.sessionId !== sessionId ||
                    `${receipt.receiptId}.json` !== file
                  )
                    throw new Error('Process receipt scope mismatch')
                  if (matches(receipt, scope)) receipts.push(receipt)
                } catch (error) {
                  if (!onUnreadable) throw error
                  onUnreadable(error)
                }
              }
            } catch (error) {
              if (!onUnreadable) throw error
              onUnreadable(error)
            }
          }
        } catch (error) {
          if (!onUnreadable) throw error
          onUnreadable(error)
        }
      }
      return receipts
    } catch (cause) {
      throw new DelegateExecutionCleanupError(
        'Delegated process ownership could not be read; workspace cleanup remains blocked.',
        { cause }
      )
    }
  }

  // A runtime may own an ACP process plus companions. Only this capability's live children
  // may coexist; historical, recovering or cleanup-pending evidence still blocks admission.
  createProcessSpawner(scope: ProcessScope): AgentProcessSpawner {
    const siblings = new Set<ChildProcessWithoutNullStreams>()
    return (command, args, options) => {
      const child = this.spawnOwned(scope, command, args, options, siblings)
      siblings.add(child)
      return child
    }
  }

  spawn(
    scope: ProcessScope,
    command: string,
    args: readonly string[],
    options: Parameters<AgentProcessSpawner>[2]
  ): ChildProcessWithoutNullStreams {
    return this.spawnOwned(scope, command, args, options)
  }

  private spawnOwned(
    scope: ProcessScope,
    command: string,
    args: readonly string[],
    options: Parameters<AgentProcessSpawner>[2],
    siblings?: ReadonlySet<ChildProcessWithoutNullStreams>
  ): ChildProcessWithoutNullStreams {
    if ([...this.gates].some((gate) => matches({ ...scope } as Receipt, gate.scope))) {
      throw new DelegateExecutionCleanupError(
        'Delegated workspace lifecycle operation is in progress.'
      )
    }
    const pending = this.receipts({
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      frameId: scope.frameId,
      attemptId: scope.attemptId
    })
    if (
      pending.some((receipt) => {
        const child = this.live.get(receipt.receiptId)
        return (
          receipt.phase !== 'owned' ||
          this.reconciling.has(receipt.receiptId) ||
          !child ||
          !siblings?.has(child) ||
          child.exitCode !== null ||
          child.signalCode !== null
        )
      })
    )
      throw new DelegateExecutionCleanupError(
        'Delegated process cleanup is unconfirmed; its workspace remains protected.'
      )
    const receipt: Receipt = {
      ...scope,
      version: 1,
      receiptId: randomUUID(),
      phase: 'starting',
      createdAt: Date.now()
    }
    if (
      process.platform !== 'win32' &&
      process.platform !== 'linux' &&
      process.platform !== 'darwin'
    )
      throw new Error('Unsupported delegated process ownership platform')
    const ownership = createPosixProcessTreeOwnership(options.env)
    const currentBootSession = bootSessionId()
    receipt.ownership = {
      platform: process.platform,
      token: ownership.token ?? randomUUID(),
      ...(currentBootSession ? { bootId: currentBootSession } : {})
    }
    this.write(receipt, true)
    // Retain intent on native launch errors: creation may have reached the kernel before failing.
    const child =
      process.platform === 'win32'
        ? spawnWindowsOwnedProcess(
            `Local\\OpenScience.Delegation.${receipt.ownership.token}`,
            command,
            args,
            options
          )
        : spawn(command, args, { ...options, env: ownership.env, detached: true })
    this.live.set(receipt.receiptId, child)
    this.liveReceipts.set(child, receipt)
    registerProcessTreeOwnership(child, {
      ...(process.platform === 'win32'
        ? {
            terminate: async () => ({
              reaped: await reapWindowsOwnedJob(
                `Local\\OpenScience.Delegation.${receipt.ownership!.token}`
              )
            })
          }
        : {}),
      settled: ({ reaped, diagnostics, candidateSamples }) => {
        if (reaped) this.remove(receipt)
        else {
          receipt.phase = 'cleanup-pending'
          receipt.cleanupDiagnostics = diagnostics
          this.write(receipt)
          log.warn('delegated process cleanup unconfirmed', {
            ...scope,
            receiptId: receipt.receiptId,
            diagnostics,
            candidateSamples
          })
        }
      }
    })
    try {
      if (process.platform !== 'win32') {
        trackOwnedPosixProcessTree(child, ownership.token)
        const identity = capturePosixProcessTreeIdentity(child)
        if (identity)
          receipt.ownership.leader = { pid: identity.pid, birthToken: identity.birthToken }
      }
      receipt.phase = 'owned'
      this.write(receipt)
    } catch (error) {
      void terminateProcessTree(child).catch((cleanupError) => {
        log.error('process cleanup after ownership publication failed', {
          error: String(cleanupError)
        })
      })
      throw error
    }
    return child
  }

  recordFailure(scope: ProcessScope): void {
    const existing = this.receipts(scope)
    if (existing.length > 0) {
      for (const receipt of existing) {
        receipt.phase = 'cleanup-pending'
        this.write(receipt)
      }
      return
    }
    // An execution adapter may fail before returning a physical handle. Preserve that explicit
    // cleanup failure without manufacturing a PID or backfilling historical terminal Attempts.
    // Record the boot session so a proven reboot can clear this receipt automatically.
    // Do NOT generate a fake token — on Windows, reapWindowsOwnedJob treats ERROR_FILE_NOT_FOUND
    // as success, so a nonexistent Job would be incorrectly cleared. Only real spawned processes
    // get a token; recordFailure receipts can only be cleared by reboot proof or manual intervention.
    const currentBootSession = bootSessionId()
    this.write(
      {
        ...scope,
        version: 1,
        receiptId: randomUUID(),
        phase: 'cleanup-pending',
        createdAt: Date.now(),
        ownership: {
          platform: process.platform as 'linux' | 'darwin' | 'win32',
          // No token for recordFailure — only real process handles have tokens
          ...(currentBootSession ? { bootId: currentBootSession } : {})
        }
      },
      true
    )
  }

  async recover(scope: Selection = {}, stopLive = false): Promise<void> {
    const failures: unknown[] = []
    const currentBootSession = bootSessionId()
    await Promise.all(
      // One torn receipt must retain its error without preventing other verified trees from
      // being reaped. Public reads/assertClear still reject incomplete evidence immediately.
      this.readReceipts(scope, (error) => failures.push(error)).map(async (receipt) => {
        const child = this.live.get(receipt.receiptId)
        if (child && receipt.phase === 'owned' && !stopLive) return
        let pending = this.reconciling.get(receipt.receiptId)
        if (!pending) {
          pending = (async () => {
            if (child) {
              if ((await terminateProcessTree(child)).reaped) return
            } else if (receipt.ownership?.platform === process.platform) {
              const ownership = receipt.ownership
              // Proven reboot: no process from the recorded boot can still be alive.
              // Linux: boot_id changes; macOS: kern.bootsessionuuid changes.
              if (
                bootSessionProvesDifferentBoot(
                  ownership.platform,
                  ownership.bootId,
                  currentBootSession
                )
              ) {
                this.remove(receipt)
                return
              }
              // A clean cold scan cannot erase an earlier incomplete observation: a candidate
              // could have escaped and replaced its environment before this process restarted.
              // Only the live ownership handle above or proven reboot can discharge that debt.
              if (receipt.cleanupDiagnostics?.recovery === 'stronger-ownership-proof-required') {
                throw new DelegateExecutionCleanupError(
                  'Delegated process cleanup is unconfirmed; its workspace remains protected.'
                )
              }
              // Windows: the named Job is the authoritative lifecycle owner. Only attempt reap if we
              // have a real token — recordFailure receipts have no token and can only be cleared by
              // reboot proof. Attempting reapWindowsOwnedJob on a nonexistent Job returns success
              // (ERROR_FILE_NOT_FOUND) which would incorrectly clear an unresolved failure receipt.
              if (ownership.platform === 'win32' && ownership.token) {
                if (await reapWindowsOwnedJob(`Local\\OpenScience.Delegation.${ownership.token}`)) {
                  this.remove(receipt)
                  return
                }
              }
              // POSIX: if we recorded a leader identity, try to prove the recorded tree gone
              // by checking whether the pid still exists with the same birth token. Pass the marker
              // so escaped descendants carrying it can be detected via process-table scan. Also pass
              // createdAt so we can ignore processes that existed before our spawn time.
              if (ownership.platform !== 'win32' && ownership.leader?.birthToken !== undefined) {
                const outcome = await proveRecordedPosixLeaderGone(
                  ownership.leader,
                  ownership.token, // the marker is stored in the token field for POSIX
                  receipt.createdAt
                )
                if (outcome === 'gone') {
                  this.remove(receipt)
                  return
                }
              }
            }
            // POSIX observation was interrupted at application exit. A missing/reused leader or no
            // visible marker cannot prove every detached descendant gone; retain ambiguous resources.
            throw new DelegateExecutionCleanupError(
              'Delegated process cleanup is unconfirmed; its workspace remains protected.'
            )
          })()
          this.reconciling.set(receipt.receiptId, pending)
        }
        try {
          await pending
        } catch (error) {
          failures.push(error)
        } finally {
          if (this.reconciling.get(receipt.receiptId) === pending)
            this.reconciling.delete(receipt.receiptId)
        }
      })
    )
    if (failures.length > 0)
      throw new AggregateError(failures, 'Delegated process recovery is incomplete.')
  }

  recordMainAgentContext(child: ChildProcessWithoutNullStreams, providerSessionId: string): void {
    const receipt = this.liveReceipts.get(child)
    if (!receipt || this.live.get(receipt.receiptId) !== child) return
    receipt.providerSessionIds ??= []
    if (receipt.providerSessionIds.includes(providerSessionId)) return
    receipt.providerSessionIds.push(providerSessionId)
    this.write(receipt)
  }

  // A connection can host several contexts. Known membership scopes writer recovery; legacy or
  // torn evidence requires a fresh context, never a framework-wide ban on continuing a conversation.
  async assertMainAgentSessionResumeAllowed(
    frameworkId: string,
    providerSessionId?: string
  ): Promise<void> {
    const scope = { frameworkId }
    try {
      await this.recover(scope)
    } catch {
      /* Retain unresolved evidence below. */
    }
    let unreadable = false
    const pendingReceipts = (): Receipt[] =>
      this.readReceipts(scope, () => {
        unreadable = true
      }).filter(
        (receipt) =>
          !(this.live.has(receipt.receiptId) && receipt.phase === 'owned') &&
          (!providerSessionId ||
            !receipt.providerSessionIds ||
            receipt.providerSessionIds.includes(providerSessionId))
      )
    const pending = pendingReceipts()
    if (pending.length === 0) {
      if (unreadable)
        throw new DelegateExecutionCleanupError('Previous agent context ownership is unreadable.')
      return
    }
    const recoveryFailure = new DelegateExecutionCleanupError(
      'Previous agent context cleanup is unconfirmed.'
    )
    // Stronger-proof debt remains recorded, but it must not prevent stopping an exact known
    // writer. This scan signals only birth-verified owned processes; ambiguous evidence survives.
    await Promise.all(
      pending.map(async (receipt) => {
        const ownership = receipt.ownership
        if (
          providerSessionId &&
          receipt.providerSessionIds?.includes(providerSessionId) &&
          ownership?.platform !== 'win32' &&
          ownership?.token &&
          ownership.leader?.birthToken &&
          isRecordedPosixLeaderCurrent(ownership.leader)
        ) {
          await proveRecordedPosixLeaderGone(ownership.leader, ownership.token, receipt.createdAt)
        }
      })
    )
    if (
      pending.some(
        (receipt) =>
          providerSessionId &&
          receipt.providerSessionIds?.includes(providerSessionId) &&
          receipt.ownership?.leader?.birthToken &&
          isRecordedPosixLeaderCurrent(receipt.ownership.leader)
      )
    ) {
      throw new MainAgentContextConflictError(
        'The previous execution is still using this conversation. Retry to stop it before continuing.'
      )
    }
    if (unreadable)
      throw new DelegateExecutionCleanupError('Previous agent context ownership is unreadable.')
    const before = JSON.stringify(pending)
    const outcomes = await Promise.all(
      pending.map(async (receipt) => {
        const ownership = receipt.ownership
        if (
          this.live.has(receipt.receiptId) ||
          receipt.phase !== 'cleanup-pending' ||
          receipt.cleanupDiagnostics?.failureCategory !== 'ownership-candidate-unresolved' ||
          receipt.cleanupDiagnostics.recovery !== 'stronger-ownership-proof-required' ||
          ownership?.platform !== process.platform ||
          ownership.platform === 'win32' ||
          !ownership.token ||
          !ownership.leader?.birthToken ||
          !(
            ownership.platform === 'darwin'
              ? /^darwin-proc-uniqueid:[1-9]\d*$/u
              : /^linux-proc-starttime:[1-9]\d*$/u
          ).test(ownership.leader.birthToken)
        )
          return false
        return (
          (await proveRecordedPosixLeaderGone(
            ownership.leader,
            ownership.token,
            receipt.createdAt,
            undefined,
            undefined,
            { terminateLive: false }
          )) === 'gone'
        )
      })
    )
    // Recheck durable evidence after the asynchronous scan. Concurrent connections already
    // owned by this service do not invalidate historical-writer recovery.
    if (!outcomes.every(Boolean) || JSON.stringify(pendingReceipts()) !== before) {
      throw (
        recoveryFailure ??
        new DelegateExecutionCleanupError('Main agent session recovery remains blocked.')
      )
    }
  }

  protectExecution(
    execution: DelegateExecution,
    session: SessionKey,
    frameworkId: string
  ): DelegateExecution {
    let restoredAttempts: Set<string> | undefined
    let retained: Promise<DelegateCapacityReservation> | undefined
    const slots = new Map<string, string>()
    const unpersistedFailures = new Map<string, ProcessScope>()
    const restoreCapacity = async (): Promise<void> => {
      const receipts = this.receipts(session)
      const pending = new Set(receipts.map(({ attemptId }) => attemptId))
      restoredAttempts ??= new Set(
        receipts
          .filter((receipt) => !this.live.has(receipt.receiptId))
          .map(({ attemptId }) => attemptId)
      )
      if (!retained) {
        const attempts = [...restoredAttempts].filter((id) => pending.has(id))
        if (attempts.length === 0) return
        retained = execution.reserve(attempts.length)
        try {
          const reservation = await retained
          attempts.forEach((id, index) => slots.set(id, reservation.slotIds[index]))
        } catch (error) {
          retained = undefined
          throw error
        }
      }
      const reservation = await retained
      for (const [attemptId, slotId] of slots) {
        if (!pending.has(attemptId)) {
          await reservation.release(slotId)
          slots.delete(attemptId)
        }
      }
    }
    return {
      reserve: async (count) => {
        await restoreCapacity()
        return execution.reserve(count)
      },
      run: (input, slotId) => {
        const running = execution.run(input, slotId)
        const retainCleanupFailure = (error: unknown): void => {
          if (error instanceof DelegateExecutionCleanupError) {
            try {
              this.recordFailure({
                ...input.session,
                frameId: input.frameId,
                attemptId: input.attemptId,
                frameworkId
              })
              unpersistedFailures.delete(input.attemptId)
            } catch (cause) {
              unpersistedFailures.set(input.attemptId, {
                ...input.session,
                frameId: input.frameId,
                attemptId: input.attemptId,
                frameworkId
              })
              throw new DelegateExecutionCleanupError(
                'Delegated process cleanup and ownership persistence failed.',
                { cause }
              )
            }
          }
        }
        const completion = running.completion.then(
          (outcome) => {
            try {
              retainCleanupFailure(outcome.cleanupError)
              return outcome
            } catch (error) {
              // Persistence is also a retirement concern. Keep its failure visible to the
              // cleanup owner without replacing the already committed execution result.
              const cleanupError = error as DelegateExecutionCleanupError
              log.error('delegated cleanup evidence persistence failed', {
                ...input.session,
                attemptId: input.attemptId,
                error: cleanupError
              })
              return { ...outcome, cleanupError }
            }
          },
          (error: unknown) => {
            retainCleanupFailure(error)
            throw error
          }
        )
        void completion.catch(() => undefined)
        const accepted = running.accepted.catch(async (error: unknown) => {
          try {
            await completion
          } catch (terminalError) {
            if (terminalError instanceof DelegateExecutionCleanupError) throw terminalError
          }
          throw error
        })
        void accepted.catch(() => undefined)
        return { ...running, accepted, completion }
      },
      recoverCleanup: async () => {
        // Never let an empty on-disk receipt list erase a failed persistence obligation.
        for (const [attemptId, failureScope] of unpersistedFailures) {
          this.recordFailure(failureScope)
          unpersistedFailures.delete(attemptId)
        }
        await this.recover(session)
        // Active, healthy sibling Attempts retain their receipts and continue to own their slots.
        if (
          this.receipts(session).some(
            (receipt) => receipt.phase !== 'owned' || !this.live.has(receipt.receiptId)
          )
        ) {
          throw new DelegateExecutionCleanupError('Delegated process cleanup remains unconfirmed.')
        }
        await execution.recoverCleanup?.()
        await restoreCapacity()
      }
    }
  }

  assertClear(scope: Selection = {}): void {
    if (this.receipts(scope).length > 0)
      throw new DelegateExecutionCleanupError(
        'Delegated process cleanup is unconfirmed; its workspace remains protected.'
      )
  }
}
