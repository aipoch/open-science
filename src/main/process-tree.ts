import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { win32 } from 'node:path'

import type { DarwinProcessIdentity, DarwinProcessTable } from '@aipoch/process-tree-native'

// Optional sink for kill-path diagnostics; callers with a logger pass one, tests and the notebook path
// omit it. Kept minimal so process-tree stays free of the Electron logger's import graph.
export type ProcessTreeLogger = { error: (message: string, error?: unknown) => void }

// Outcome of a tree teardown. `reaped` is true only when we are confident the WHOLE tree is gone:
// Windows taskkill /T exited 0, or POSIX left no surviving descendant and the direct child exited.
// A fallback path (taskkill failed → only the parent was direct-killed) reports reaped:false so a
// caller that must guarantee released file handles (the update-install gate) can refuse to proceed.
export type ProcessTreeKillResult = {
  reaped: boolean
  candidateSamples?: DarwinCandidateObservation[]
  diagnostics?: {
    failureCategory:
      | 'leader-identity-unavailable'
      | 'process-table-history-incomplete'
      | 'ownership-candidate-unresolved'
      | 'owned-processes-still-running'
    recovery: 'retry-owner' | 'stronger-ownership-proof-required'
    ownedIdentityCount: number
    ambiguousIdentityCount: number
  }
}

type PosixProcessIdentity = Readonly<{
  pid: number
  ppid: number
  pgid: number
  sid: number
  birthToken: string | undefined
  parentBirthToken: string | undefined
  birthOrder: string | undefined
  coalitionId?: string
}>

type PosixProcessTable = Readonly<{
  processes: Map<number, PosixProcessIdentity>
  complete: boolean
}>

type DarwinCandidateObservation = {
  pid: number
  birthToken: string
  parentBirthToken?: string
  pgid: number
  sid: number
  coalitionId?: string
  leaderCoalitionId?: string
  observedAt: number
  origin: 'leader-group' | 'orphan-session'
  reason:
    | 'marker-unreadable'
    | 'identity-unavailable'
    | 'exited'
    | 'pid-reused'
    | 'permission-denied'
    | 'group-identity-unconfirmed'
}

type PosixProcessTracker = {
  leaderPid: number
  // Null permanently records missing spawn-time proof; later samples cannot adopt a reused pid.
  leaderIdentity: PosixProcessIdentity | null
  identities: Map<number, PosixProcessIdentity>
  // A failed environment read is an unresolved observation about this exact birth identity, not
  // evidence of ownership and not a permanent failure of every later snapshot. Retain vanished
  // candidates: disappearance alone does not prove that they left no escaped descendants.
  ambiguousIdentities: Map<
    string,
    PosixProcessIdentity & { observation: DarwinCandidateObservation }
  >
  // Negative evidence applies to a kernel birth identity. Carry it between snapshots even
  // when a later read of the same exiting process can no longer return its coalition.
  foreignBirths: Set<string>
  // A census can already be in flight when a sibling is spawned. Its absence from that older
  // table cannot invalidate the direct spawn receipt, even if the sibling has since exited.
  peerLeaderBirths: Set<string>
  complete: boolean
  ownershipToken: string | undefined
}

export type PosixProcessTreeOwnership = Readonly<{
  env: NodeJS.ProcessEnv | undefined
  token: string | undefined
}>

const PROCESS_TREE_OWNERSHIP_ENV = 'OPEN_SCIENCE_PROCESS_TREE_ID'

export const createPosixProcessTreeOwnership = (
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform
): PosixProcessTreeOwnership => {
  if (platform !== 'darwin' && platform !== 'linux') return { env, token: undefined }
  assertProcessTreeSupport(platform)
  const token = randomUUID()
  return { env: { ...(env ?? process.env), [PROCESS_TREE_OWNERSHIP_ENV]: token }, token }
}

const trackedPosixProcessTrees = new WeakMap<ChildProcess, PosixProcessTracker>()
const activePosixProcessTrackers = new Set<PosixProcessTracker>()
let ownershipSampleTimer: NodeJS.Timeout | undefined
let ownershipSampling: Promise<PosixProcessTable> | undefined
let ownershipResampleRequested = false
let ownershipSampleBurstDeadline = 0

// File replacement must wait for confirmed tree teardown, not the adapter's close event.
const processTreeReapCallbacks = new WeakMap<ChildProcess, () => void>()
export const onProcessTreeReaped = (child: ChildProcess, callback: () => void): void => {
  processTreeReapCallbacks.set(child, callback)
}

// Delegated receipts must settle before physical resource owners release files or install leases.
const processTreeOwnership = new WeakMap<
  ChildProcess,
  {
    terminate?: () => Promise<ProcessTreeKillResult>
    settled(result: ProcessTreeKillResult): void
  }
>()
export const registerProcessTreeOwnership = (
  child: ChildProcess,
  ownership: {
    terminate?: () => Promise<ProcessTreeKillResult>
    settled(result: ProcessTreeKillResult): void
  }
): void => {
  if (processTreeOwnership.has(child))
    throw new Error('Process tree already has an ownership record.')
  processTreeOwnership.set(child, ownership)
}

export const capturePosixProcessTreeIdentity = (
  child: ChildProcess
): PosixProcessIdentity | undefined =>
  trackedPosixProcessTrees.get(child)?.leaderIdentity ?? undefined

// Read only the original tracker's proven members. This never performs a fresh process census or
// adopts a numeric pid supplied by a renderer, and is not a capability to signal those processes.
export const ownedPosixProcessIdentities = (
  child: ChildProcess
): {
  identities: ReadonlyArray<{ pid: number; birthToken: string }>
  complete: boolean
} => {
  const tracker = trackedPosixProcessTrees.get(child)
  if (!tracker?.leaderIdentity) return { identities: [], complete: false }
  return {
    identities: [...tracker.identities.values()].flatMap((identity) =>
      identity.birthToken ? [{ pid: identity.pid, birthToken: identity.birthToken }] : []
    ),
    complete: tracker.complete && tracker.ambiguousIdentities.size === 0
  }
}

// Upper bound for awaiting a direct child's real exit (POSIX) or taskkill's own completion (Windows).
// Bounded so a wedged process can never hang app teardown; the caller (before-quit) also time-bounds
// the whole shutdown, this is a second, tighter guard scoped to a single tree.
const TERMINATE_GRACE_MS = 3_000

// Shorter wait after escalating to SIGKILL: SIGKILL is uncatchable, so a process that survives it is a
// kernel-level unkillable (uninterruptible sleep) we cannot do anything about — don't wait the full grace.
const SIGKILL_GRACE_MS = 1_000
const PROCESS_GROUP_POLL_MS = 25
const PROCESS_OWNERSHIP_SAMPLE_MS = 250
const PROCESS_OWNERSHIP_BURST_SAMPLE_MS = 10
const PROCESS_OWNERSHIP_BURST_MS = 250
// XNU increments p_uniqueid for every fork/spawn/vfork. A normal member of a freshly spawned
// private group is therefore close to its leader in this order. Reusing the dead leader's numeric
// pid as a new session id requires substantial allocator churn; keep a deliberately small window
// and fail closed outside it unless the inherited ownership marker independently proves the link.
const DARWIN_SAME_GROUP_BIRTH_ORDER_WINDOW = 10_000n

// Signals the direct child, tolerating an already-exited process or a handle with no pid. Skips a child
// already signaled so a first, graceful pass is a no-op on retry; escalation uses forceKillChild instead.
const killDirectChild = (child: ChildProcess, signal?: NodeJS.Signals): void => {
  try {
    if (!child.killed) child.kill(signal)
  } catch {
    // A kill on an already-exited child can throw; treat it as a no-op.
  }
}

// Hard-kills the direct child, bypassing the child.killed guard (a graceful pass already set it). Prefers
// process.kill(pid) so SIGKILL is delivered even after child.kill() flipped `killed`, falling back to the
// handle when no pid is exposed.
const forceKillChild = (child: ChildProcess): void => {
  try {
    if (child.pid !== undefined) process.kill(child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    // Already gone, or we cannot signal it; nothing more to do.
  }
}

// True while the pid still exists. Signal 0 performs the permission/existence check without delivering a
// signal: ESRCH means gone, EPERM means alive but not ours to signal.
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// Sends a signal to each pid, ignoring processes that have already exited or that we cannot signal.
const signalPids = (pids: number[], signal: NodeJS.Signals): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {
      // Already exited, or no permission; ignore and continue.
    }
  }
}

// Negative POSIX pids address a process group. Treat every error except ESRCH as potentially alive so
// permission or platform failures fail closed instead of claiming an owned group was reaped.
const isProcessGroupAlive = (groupId: number): boolean => {
  try {
    process.kill(-groupId, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// Durable kernel recovery addresses a previously-owned detached group by its persisted group id,
// without a live ChildProcess handle from the crashed application instance.
export const isOwnedPosixProcessGroupAlive = (groupId: number): boolean =>
  Number.isSafeInteger(groupId) && groupId > 0 && isProcessGroupAlive(groupId)

const signalProcessGroup = (groupId: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-groupId, signal)
  } catch {
    // The group may already be gone or inaccessible. The subsequent liveness wait decides reaped.
  }
}

const waitUntil = (condition: () => boolean, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const deadline = Date.now() + ms
    const poll = (): void => {
      if (condition()) {
        resolve(true)
        return
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        resolve(false)
        return
      }
      // Awaited teardown retains its bounded poll after the direct child handle closes.
      setTimeout(poll, Math.min(PROCESS_GROUP_POLL_MS, remaining))
    }
    poll()
  })

const waitForProcessGroupExit = (groupId: number, ms: number): Promise<boolean> =>
  waitUntil(() => !isProcessGroupAlive(groupId), ms)

const waitForPidsExit = (pids: number[], ms: number): Promise<boolean> =>
  waitUntil(() => pids.every((pid) => !isProcessAlive(pid)), ms)

// Resolves true once the child actually exits, or false once the grace elapses without an exit — so the
// caller can decide whether to escalate. The timer is cleared on exit (and unref'd) so a settled wait
// never leaves a live timer to fire spuriously or keep the process alive.
const waitForExit = (child: ChildProcess, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true)
      return
    }
    let settled = false
    const done = (exited: boolean): void => {
      if (settled) return
      settled = true
      resolve(exited)
    }
    const timer = setTimeout(() => done(false), ms)
    timer.unref?.()
    child.once('exit', () => {
      clearTimeout(timer)
      done(true)
    })
    child.once('close', () => {
      clearTimeout(timer)
      done(true)
    })
  })

type DescendantSnapshot = { pids: number[]; complete: boolean }

const parseLinuxProcStat = (stat: string): PosixProcessIdentity | undefined => {
  const commandEnd = stat.lastIndexOf(')')
  if (commandEnd < 0) return undefined
  const pid = Number(stat.slice(0, stat.indexOf(' ')))
  const fields = stat
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/u)
  const ppid = Number(fields[1])
  const pgid = Number(fields[2])
  const sid = Number(fields[3])
  const starttime = fields[19]
  if (
    ![pid, ppid, pgid, sid].every(Number.isSafeInteger) ||
    pid <= 0 ||
    starttime === undefined ||
    !/^\d+$/u.test(starttime)
  ) {
    return undefined
  }
  return {
    pid,
    ppid,
    pgid,
    sid,
    birthToken: `linux-proc-starttime:${starttime}`,
    parentBirthToken: undefined,
    birthOrder: undefined
  }
}

const captureSpawnedLinuxLeader = (leaderPid: number): PosixProcessIdentity | null => {
  try {
    const identity = parseLinuxProcStat(readFileSync(`/proc/${leaderPid}/stat`, 'utf8'))
    if (
      identity?.pid !== leaderPid ||
      identity.ppid !== process.pid ||
      identity.pgid !== leaderPid ||
      identity.sid !== leaderPid
    ) {
      return null
    }
    return identity
  } catch {
    return null
  }
}

// Linux exposes a kernel-maintained process birth token in /proc/<pid>/stat field 22. Unlike ps
// lstart, starttime is measured in clock ticks since boot, so two process epochs that reuse one pid
// within the same wall-clock second remain distinguishable.
const collectLinuxProcessTable = async (): Promise<PosixProcessTable> => {
  let entries: string[]
  try {
    entries = await readdir('/proc')
  } catch {
    return { processes: new Map(), complete: false }
  }

  let complete = true
  const processes = new Map<number, PosixProcessIdentity>()
  await Promise.all(
    entries
      .filter((entry) => /^\d+$/u.test(entry))
      .map(async (entry) => {
        try {
          const identity = parseLinuxProcStat(await readFile(`/proc/${entry}/stat`, 'utf8'))
          if (identity) processes.set(identity.pid, identity)
          else complete = false
        } catch (error) {
          // A process disappearing between readdir and readFile is normal churn and cannot survive
          // teardown. Linux procfs reports that race as either ENOENT or ESRCH. Any other read
          // failure makes the ownership snapshot incomplete.
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'ESRCH') complete = false
        }
      })
  )
  return { processes, complete: complete && processes.size > 0 }
}

type DarwinProcessBinding = Readonly<{
  getDarwinProcess: (pid: number) => DarwinProcessIdentity | null
  getDarwinEnvironmentValue: (pid: number, name: string) => string | false | null
  listDarwinProcesses: () => DarwinProcessTable | null
}>

let darwinProcessBinding: DarwinProcessBinding | undefined

export class ProcessTreeUnavailableError extends Error {
  readonly code = 'PROCESS_TREE_UNAVAILABLE'

  constructor(cause: unknown) {
    super(
      'PROCESS_TREE_UNAVAILABLE: macOS process ownership is unavailable; no command was started. ' +
        (cause instanceof Error ? cause.message : String(cause)),
      { cause }
    )
    this.name = 'ProcessTreeUnavailableError'
  }
}

const requireDarwinProcessBinding = (): DarwinProcessBinding => {
  if (darwinProcessBinding) return darwinProcessBinding
  // Cache only a successfully loaded, compatible binding. A failed preparation owns no child or
  // cleanup debt and a subsequent request may retry after the installation has been repaired.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Native Node-API binding.
  const binding = require('@aipoch/process-tree-native') as DarwinProcessBinding
  if (
    typeof binding.getDarwinProcess !== 'function' ||
    typeof binding.listDarwinProcesses !== 'function' ||
    typeof binding.getDarwinEnvironmentValue !== 'function'
  ) {
    throw new Error('The macOS process ownership module is incompatible.')
  }
  darwinProcessBinding = binding
  return binding
}

/** Admission belongs to the process owner, shared by development and packaged execution. */
export const assertProcessTreeSupport = (platform: NodeJS.Platform = process.platform): void => {
  if (platform !== 'darwin' || process.platform !== 'darwin') return
  try {
    const binding = requireDarwinProcessBinding()
    const identity = binding.getDarwinProcess(process.pid)
    if (
      !identity ||
      identity.pid !== process.pid ||
      !identity.uniqueId ||
      identity.uniqueId === '0'
    ) {
      throw new Error(
        'The macOS process ownership module cannot read the current process identity.'
      )
    }
    const table = binding.listDarwinProcesses()
    if (
      !table?.complete ||
      !table.processes.some(
        (entry) => entry.pid === identity.pid && entry.uniqueId === identity.uniqueId
      )
    ) {
      throw new Error(
        'The macOS process ownership module cannot obtain a complete process snapshot.'
      )
    }
  } catch (error) {
    throw new ProcessTreeUnavailableError(error)
  }
}

const loadDarwinProcessBinding = (): DarwinProcessBinding | null => {
  try {
    return requireDarwinProcessBinding()
  } catch {
    // Teardown still fails closed for children created by legacy callers without admission.
    return null
  }
}

const normalizeDarwinProcess = (identity: DarwinProcessIdentity): PosixProcessIdentity => ({
  pid: identity.pid,
  ppid: identity.ppid,
  pgid: identity.pgid,
  sid: identity.sid,
  birthToken: `darwin-proc-uniqueid:${identity.uniqueId}`,
  parentBirthToken: `darwin-proc-uniqueid:${identity.parentUniqueId}`,
  birthOrder: identity.uniqueId,
  coalitionId: identity.coalitionId
})

const captureSpawnedDarwinLeader = (leaderPid: number): PosixProcessIdentity | null => {
  const identity = loadDarwinProcessBinding()?.getDarwinProcess(leaderPid)
  if (!identity) return null
  const normalized = normalizeDarwinProcess(identity)
  if (
    normalized.ppid !== process.pid ||
    normalized.pgid !== leaderPid ||
    normalized.sid !== leaderPid
  ) {
    return null
  }
  return normalized
}

const collectDarwinProcessTable = (): PosixProcessTable => {
  const table = loadDarwinProcessBinding()?.listDarwinProcesses()
  if (!table) return { processes: new Map(), complete: false }
  return {
    processes: new Map(
      table.processes.map((identity) => {
        const normalized = normalizeDarwinProcess(identity)
        return [normalized.pid, normalized]
      })
    ),
    complete: table.complete
  }
}

// Other POSIX platforms provide topology through ps, but not a collision-resistant process birth
// token. Keep the topology available for diagnostics while marking the table incomplete so tracked
// teardown fails closed instead of signaling a pid based on a second-resolution timestamp.
const collectPortablePosixProcessTable = (): Promise<PosixProcessTable> =>
  new Promise<PosixProcessTable>((resolve) => {
    let ps: ChildProcess
    try {
      ps = spawn('ps', ['-A', '-o', 'pid=,ppid=,pgid=,sid='], { windowsHide: true })
    } catch {
      resolve({ processes: new Map(), complete: false })
      return
    }

    let out = ''
    let settled = false
    const finish = (table: PosixProcessTable): void => {
      if (settled) return
      settled = true
      resolve(table)
    }
    const timer = setTimeout(() => {
      try {
        ps.kill()
      } catch {
        // The sampler may already have exited.
      }
      finish({ processes: new Map(), complete: false })
    }, TERMINATE_GRACE_MS)
    timer.unref?.()

    ps.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    ps.on('error', () => {
      clearTimeout(timer)
      finish({ processes: new Map(), complete: false })
    })
    ps.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        finish({ processes: new Map(), complete: false })
        return
      }
      const processes = new Map<number, PosixProcessIdentity>()
      for (const line of out.split('\n')) {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/u)
        if (!match) continue
        const [, pidText, ppidText, pgidText, sidText] = match
        const pid = Number(pidText)
        const ppid = Number(ppidText)
        const pgid = Number(pgidText)
        const sid = Number(sidText)
        if (![pid, ppid, pgid, sid].every(Number.isSafeInteger) || pid <= 0) continue
        processes.set(pid, {
          pid,
          ppid,
          pgid,
          sid,
          birthToken: undefined,
          parentBirthToken: undefined,
          birthOrder: undefined
        })
      }
      finish({ processes, complete: false })
    })
  })

const collectPosixProcessTable = (): Promise<PosixProcessTable> => {
  if (process.platform === 'linux') return collectLinuxProcessTable()
  if (process.platform === 'darwin') return Promise.resolve(collectDarwinProcessTable())
  return collectPortablePosixProcessTable()
}

const samePosixIdentity = (
  expected: PosixProcessIdentity,
  actual: PosixProcessIdentity | undefined
): boolean =>
  actual !== undefined &&
  expected.birthToken !== undefined &&
  actual.birthToken !== undefined &&
  actual.pid === expected.pid &&
  actual.birthToken === expected.birthToken

function rememberDarwinForeignProcesses(
  tracker: PosixProcessTracker,
  table: PosixProcessTable,
  childrenByParentBirth: Map<string, PosixProcessIdentity[]>
): void {
  const leader = tracker.leaderIdentity!
  const previous = tracker.foreignBirths
  const leaderOrder = BigInt(leader.birthOrder!)
  const live = new Set<string>()
  const roots = [...previous, ...tracker.peerLeaderBirths]
  for (const candidate of table.processes.values()) {
    const birth = candidate.birthToken
    if (
      !birth ||
      tracker.ambiguousIdentities.has(birth) ||
      samePosixIdentity(candidate, tracker.identities.get(candidate.pid))
    )
      continue
    if (previous.has(birth) || tracker.peerLeaderBirths.has(birth)) live.add(birth)
    else if (
      candidate.birthOrder &&
      BigInt(candidate.birthOrder) > leaderOrder &&
      leader.coalitionId &&
      candidate.coalitionId &&
      candidate.coalitionId !== leader.coalitionId
    ) {
      live.add(birth)
      roots.push(birth)
    }
  }
  // Positive ancestry from an independently spawned sibling or foreign coalition also covers
  // a descendant that later becomes an orphan in our coalition. A missing marker never does.
  while (roots.length) {
    for (const child of childrenByParentBirth.get(roots.pop()!) ?? []) {
      const birth = child.birthToken
      if (
        !birth ||
        live.has(birth) ||
        tracker.ambiguousIdentities.has(birth) ||
        samePosixIdentity(child, tracker.identities.get(child.pid))
      )
        continue
      live.add(birth)
      roots.push(birth)
    }
  }
  tracker.foreignBirths = live
}

function unavailableDarwinIdentity(pid: number): DarwinCandidateObservation['reason'] {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'exited'
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return 'permission-denied'
  }
  return 'identity-unavailable'
}

const captureTrackedDescendants = (
  tracker: PosixProcessTracker,
  table: PosixProcessTable
): void => {
  tracker.complete &&= table.complete
  if (!table.complete) return
  if (tracker.leaderIdentity === null) return
  const children = new Map<number, PosixProcessIdentity[]>()
  const childrenByParentBirth = new Map<string, PosixProcessIdentity[]>()
  for (const process of table.processes.values()) {
    const siblings = children.get(process.ppid) ?? []
    siblings.push(process)
    children.set(process.ppid, siblings)
    if (process.parentBirthToken) {
      const historicalSiblings = childrenByParentBirth.get(process.parentBirthToken) ?? []
      historicalSiblings.push(process)
      childrenByParentBirth.set(process.parentBirthToken, historicalSiblings)
    }
  }
  const observedLeader = table.processes.get(tracker.leaderPid)
  const roots = new Set<number>()
  if (samePosixIdentity(tracker.leaderIdentity, observedLeader)) roots.add(tracker.leaderPid)
  for (const identity of tracker.identities.values()) {
    if (identity.pid === tracker.leaderPid) continue
    if (samePosixIdentity(identity, table.processes.get(identity.pid))) roots.add(identity.pid)
  }
  const stack = [...roots]
  const visited = new Set<number>()
  while (stack.length > 0) {
    const pid = stack.pop() as number
    if (visited.has(pid)) continue
    visited.add(pid)
    const identity = table.processes.get(pid)
    if (pid === tracker.leaderPid && !samePosixIdentity(tracker.leaderIdentity, identity)) continue
    if (identity && pid !== tracker.leaderPid) tracker.identities.set(pid, identity)
    const historicalChildren = identity?.birthToken
      ? (childrenByParentBirth.get(identity.birthToken) ?? [])
      : []
    for (const child of [...(children.get(pid) ?? []), ...historicalChildren]) {
      if (child.pid === tracker.leaderPid && !samePosixIdentity(tracker.leaderIdentity, child)) {
        continue
      }
      tracker.identities.set(child.pid, child)
      stack.push(child.pid)
    }
  }
  // Darwin can retain its parent's unique id after reparenting (a later exec may replace it).
  // Walk positive links from every identity proven to belong to this tree, including dead parents;
  // absence of such a link never proves that a detached process is unrelated.
  const birthStack = [...tracker.identities.values()]
    .map(({ birthToken }) => birthToken)
    .filter((birthToken): birthToken is string => birthToken !== undefined)
  const visitedBirthTokens = new Set<string>()
  while (birthStack.length > 0) {
    const birthToken = birthStack.pop() as string
    if (visitedBirthTokens.has(birthToken)) continue
    visitedBirthTokens.add(birthToken)
    for (const child of childrenByParentBirth.get(birthToken) ?? []) {
      tracker.identities.set(child.pid, child)
      if (child.birthToken) birthStack.push(child.birthToken)
    }
  }
  if (process.platform === 'linux' && tracker.ownershipToken) {
    // A child can create a new session and lose its parent before the first sample. Its inherited
    // command marker survives that transition. Validate the kernel birth identity again after
    // reading environ so PID reuse cannot transfer ownership to a replacement process.
    const expectedEntry = Buffer.from(
      PROCESS_TREE_OWNERSHIP_ENV + '=' + tracker.ownershipToken + '\0'
    )
    for (const candidate of table.processes.values()) {
      if (tracker.identities.has(candidate.pid)) continue
      try {
        const environment = readFileSync('/proc/' + candidate.pid + '/environ')
        const offset = environment.indexOf(expectedEntry)
        if (offset < 0 || (offset > 0 && environment[offset - 1] !== 0)) continue
        const current = parseLinuxProcStat(readFileSync('/proc/' + candidate.pid + '/stat', 'utf8'))
        if (samePosixIdentity(candidate, current)) tracker.identities.set(candidate.pid, candidate)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // Other users' environments are inaccessible; no ownership is inferred from their PIDs.
        if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(code ?? '')) tracker.complete = false
      }
    }
  }
  if (process.platform === 'darwin' && tracker.ownershipToken) {
    const binding = loadDarwinProcessBinding()
    const leaderBirthOrder = tracker.leaderIdentity.birthOrder
      ? BigInt(tracker.leaderIdentity.birthOrder)
      : undefined
    if (leaderBirthOrder !== undefined)
      rememberDarwinForeignProcesses(tracker, table, childrenByParentBirth)
    for (const candidate of table.processes.values()) {
      if (
        leaderBirthOrder === undefined ||
        candidate.birthOrder === undefined ||
        tracker.identities.has(candidate.pid)
      ) {
        continue
      }
      const candidateBirthOrder = BigInt(candidate.birthOrder)
      if (candidateBirthOrder <= leaderBirthOrder) continue

      const birthToken = candidate.birthToken!
      if (tracker.foreignBirths.has(birthToken)) continue
      // parentBirthToken supplies positive ancestry evidence above, but never negative evidence:
      // XNU pinsertchild(..., in_exec) can replace p_puniqueid with launchd's identity when an
      // orphan execs. Even a parent generation older than our leader cannot exclude this candidate.

      const sameLeaderGroup =
        candidate.pgid === tracker.leaderPid && candidate.sid === tracker.leaderPid
      const orphanedSessionLeader =
        candidate.ppid === 1 && candidate.pgid === candidate.pid && candidate.sid === candidate.pid
      if (
        !sameLeaderGroup &&
        !orphanedSessionLeader &&
        !tracker.ambiguousIdentities.has(birthToken)
      )
        continue

      // KERN_PROCARGS2 omits inherited environment entries for some Apple system executables such
      // as /bin/sleep. An immediately-created member of the leader's private group still has two
      // independent receipts: the group/session ids and a nearby monotonic process generation.
      if (
        sameLeaderGroup &&
        candidateBirthOrder - leaderBirthOrder <= DARWIN_SAME_GROUP_BIRTH_ORDER_WINDOW
      ) {
        tracker.identities.set(candidate.pid, candidate)
        tracker.ambiguousIdentities.delete(birthToken)
        continue
      }

      const record = (reason: DarwinCandidateObservation['reason']): void => {
        if (tracker.ambiguousIdentities.has(birthToken)) return
        tracker.ambiguousIdentities.set(birthToken, {
          ...candidate,
          observation: {
            pid: candidate.pid,
            birthToken,
            parentBirthToken: candidate.parentBirthToken,
            pgid: candidate.pgid,
            sid: candidate.sid,
            coalitionId: candidate.coalitionId,
            leaderCoalitionId: tracker.leaderIdentity?.coalitionId,
            observedAt: Date.now(),
            origin: sameLeaderGroup ? 'leader-group' : 'orphan-session',
            reason
          }
        })
      }
      const ownershipToken = binding?.getDarwinEnvironmentValue(
        candidate.pid,
        PROCESS_TREE_OWNERSHIP_ENV
      )
      // The environment query and process table are separate observations. Revalidate the kernel
      // identity before trusting a matching marker; a reused PID never transfers ownership.
      const current = binding?.getDarwinProcess(candidate.pid)
      if (!current || !samePosixIdentity(candidate, normalizeDarwinProcess(current))) {
        record(current ? 'pid-reused' : unavailableDarwinIdentity(candidate.pid))
        continue
      }
      if (ownershipToken == null) record('marker-unreadable')
      else if (ownershipToken === tracker.ownershipToken) {
        // The random spawn-time marker is inherited across exec and reparenting. It supplies a real
        // ownership link when every intermediary disappeared between topology samples; the unique id
        // still guards the later signal against PID reuse.
        tracker.identities.set(candidate.pid, candidate)
        tracker.ambiguousIdentities.delete(birthToken)
      } else if (sameLeaderGroup) {
        // This may be a long-lived owned member whose environment is unavailable, or a later group
        // that reused the leader's numeric id. Do not signal an ambiguous process or claim success.
        record('group-identity-unconfirmed')
      }
      // A later nonmatching/absent marker cannot discharge an earlier unreadable observation:
      // exec preserves the process birth identity while replacing its environment. Only positive
      // ownership evidence (marker or ancestry), followed by teardown, resolves retained debt.
    }
    // Topology/original-parent evidence can prove ownership before the environment scan runs.
    for (const identity of tracker.identities.values()) {
      if (identity.birthToken) tracker.ambiguousIdentities.delete(identity.birthToken)
    }
  }
}

const sampleActiveProcessTrees = async (): Promise<PosixProcessTable> => {
  if (ownershipSampling) return ownershipSampling
  const trackers = [...activePosixProcessTrackers]
  const sampling = collectPosixProcessTable().then((table) => {
    for (const tracker of trackers) captureTrackedDescendants(tracker, table)
    return table
  })
  ownershipSampling = sampling
  try {
    return await sampling
  } finally {
    if (ownershipSampling === sampling) {
      ownershipSampling = undefined
      if (ownershipResampleRequested) {
        ownershipResampleRequested = false
        if (activePosixProcessTrackers.size > 0) {
          void sampleActiveProcessTrees().finally(scheduleTrackedProcessSample)
        }
      }
    }
  }
}

const scheduleTrackedProcessSample = (): void => {
  if (activePosixProcessTrackers.size === 0 || ownershipSampleTimer) return
  const delay =
    process.platform === 'darwin' && Date.now() < ownershipSampleBurstDeadline
      ? PROCESS_OWNERSHIP_BURST_SAMPLE_MS
      : PROCESS_OWNERSHIP_SAMPLE_MS
  ownershipSampleTimer = setTimeout(() => {
    ownershipSampleTimer = undefined
    void sampleActiveProcessTrees().finally(scheduleTrackedProcessSample)
  }, delay)
  ownershipSampleTimer.unref?.()
}

export const trackOwnedPosixProcessTree = (child: ChildProcess, ownershipToken?: string): void => {
  if (trackedPosixProcessTrees.has(child)) return
  if (process.platform !== 'linux' && process.platform !== 'darwin') return
  const leaderPid = child.pid
  if (leaderPid === undefined || !Number.isSafeInteger(leaderPid) || leaderPid <= 0) return
  const leaderIdentity =
    process.platform === 'linux'
      ? captureSpawnedLinuxLeader(leaderPid)
      : captureSpawnedDarwinLeader(leaderPid)
  const tracker: PosixProcessTracker = {
    leaderPid,
    // Pin the direct child's kernel birth identity in the same synchronous turn as spawn. If this
    // exact receipt cannot be proven, null permanently forbids a later table scan from adopting a
    // replacement that happens to reuse the pid.
    leaderIdentity,
    identities: leaderIdentity ? new Map([[leaderPid, leaderIdentity]]) : new Map(),
    ambiguousIdentities: new Map(),
    foreignBirths: new Set(),
    peerLeaderBirths: new Set(),
    complete: true,
    ownershipToken
  }
  trackedPosixProcessTrees.set(child, tracker)
  if (process.platform === 'darwin' && leaderIdentity?.birthToken) {
    for (const peer of activePosixProcessTrackers) {
      // Both roots were witnessed as direct children of this process in private sessions.
      peer.peerLeaderBirths.add(leaderIdentity.birthToken)
      if (peer.leaderIdentity?.birthToken)
        tracker.peerLeaderBirths.add(peer.leaderIdentity.birthToken)
    }
  }
  activePosixProcessTrackers.add(tracker)
  if (process.platform === 'darwin') {
    ownershipSampleBurstDeadline = Math.max(
      ownershipSampleBurstDeadline,
      Date.now() + PROCESS_OWNERSHIP_BURST_MS
    )
    if (ownershipSampleTimer) {
      clearTimeout(ownershipSampleTimer)
      ownershipSampleTimer = undefined
    }
  }
  if (ownershipSampling) ownershipResampleRequested = true
  void sampleActiveProcessTrees().finally(scheduleTrackedProcessSample)
}

const stopSamplingTracker = (tracker: PosixProcessTracker): void => {
  activePosixProcessTrackers.delete(tracker)
  if (activePosixProcessTrackers.size === 0 && ownershipSampleTimer) {
    clearTimeout(ownershipSampleTimer)
    ownershipSampleTimer = undefined
  }
}

// A completed interactive CLI can hand its descendants to the user without signaling them.
export const releasePosixProcessTree = (child: ChildProcess): void => {
  const tracker = trackedPosixProcessTrees.get(child)
  if (!tracker) return
  stopSamplingTracker(tracker)
  trackedPosixProcessTrees.delete(child)
}

const stopTrackedProcessTree = async (tracker: PosixProcessTracker): Promise<PosixProcessTable> => {
  if (ownershipSampling) await ownershipSampling
  stopSamplingTracker(tracker)
  const finalSample = await collectPosixProcessTable()
  captureTrackedDescendants(tracker, finalSample)
  return finalSample
}

// Legacy descendant discovery for untracked POSIX children. Node's child.kill() signals only the
// immediate child, so a grandchild (conda, the claude CLI, a package manager) would otherwise be
// orphaned exactly as it would on Windows without taskkill /T. A failed ps snapshot is marked
// incomplete: we still kill the direct child, but MUST NOT report the whole tree reaped when we could
// not enumerate it.
const collectDescendantPids = (rootPid: number): Promise<DescendantSnapshot> =>
  new Promise<DescendantSnapshot>((resolve) => {
    let ps: ChildProcess
    try {
      ps = spawn('ps', ['-A', '-o', 'pid=,ppid='], { windowsHide: true })
    } catch {
      resolve({ pids: [], complete: false })
      return
    }

    let out = ''
    let settled = false
    const finish = (snapshot: DescendantSnapshot): void => {
      if (settled) return
      settled = true
      resolve(snapshot)
    }

    // A hung ps must not stall teardown; abandon it after the grace and fall back to the direct kill.
    // Created before the handlers so they can clear it (avoiding a forward reference from finish()).
    const timer = setTimeout(() => {
      try {
        ps.kill()
      } catch {
        // ps may have already exited.
      }
      finish({ pids: [], complete: false })
    }, TERMINATE_GRACE_MS)
    timer.unref?.()

    ps.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    ps.on('error', () => {
      clearTimeout(timer)
      finish({ pids: [], complete: false })
    })
    ps.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        finish({ pids: [], complete: false })
        return
      }
      try {
        const childrenByParent = new Map<number, number[]>()
        for (const line of out.split('\n')) {
          const [pidText, ppidText] = line.trim().split(/\s+/)
          const pid = Number(pidText)
          const ppid = Number(ppidText)
          if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
          const siblings = childrenByParent.get(ppid) ?? []
          siblings.push(pid)
          childrenByParent.set(ppid, siblings)
        }

        // Depth-first walk from the root; the root itself is excluded (the caller kills it via its handle).
        const descendants: number[] = []
        const stack = [rootPid]
        while (stack.length > 0) {
          const current = stack.pop() as number
          for (const kid of childrenByParent.get(current) ?? []) {
            descendants.push(kid)
            stack.push(kid)
          }
        }
        finish({ pids: descendants, complete: true })
      } catch {
        finish({ pids: [], complete: false })
      }
    })
  })

// Windows tree teardown. taskkill /T /F reaps the whole tree in one shot; child.kill() alone would orphan
// grandchildren. If taskkill cannot be launched, errors, times out, or exits non-zero, the tree was NOT
// reaped, so we log and fall back to killing the direct child and awaiting its exit. Descendant cleanup on
// the fallback path is not possible without taskkill — an accepted platform limitation.
const terminateWindowsTree = async (
  child: ChildProcess,
  signal: NodeJS.Signals | undefined,
  log: ProcessTreeLogger | undefined
): Promise<ProcessTreeKillResult> => {
  // No pid means the process never spawned or is already gone — nothing left to reap.
  if (child.pid === undefined) return { reaped: true }

  let killer: ChildProcess
  try {
    const windowsRoot = process.env.SystemRoot || process.env.WINDIR
    const comSpec = process.env.ComSpec
    const system32 = comSpec && win32.isAbsolute(comSpec) ? win32.dirname(comSpec) : undefined
    const taskkill = windowsRoot
      ? win32.join(windowsRoot, 'System32', 'taskkill.exe')
      : system32
        ? win32.join(system32, 'taskkill.exe')
        : 'taskkill'
    killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
  } catch (error) {
    log?.error('taskkill failed to launch; falling back to direct kill', error)
    killDirectChild(child, signal)
    await waitForExit(child, TERMINATE_GRACE_MS)
    // Direct kill reaches only the parent; grandchildren may survive, so the tree is not cleanly reaped.
    return { reaped: false }
  }

  const reaped = await new Promise<boolean>((resolve) => {
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    // A wedged taskkill must not hang quit; abandon it after the grace and fall back. Cleared by the
    // exit/error handlers on the settle path so it never fires spuriously while the app keeps running.
    const timer = setTimeout(() => {
      log?.error('taskkill did not complete in time; falling back to direct kill')
      done(false)
    }, TERMINATE_GRACE_MS)
    timer.unref?.()
    // A non-zero exit means taskkill did not reap the tree (e.g. process not found). A null code (killed
    // by a signal) is treated as success to match prior behavior — it is vanishingly rare on Windows.
    killer.on('exit', (code) => {
      clearTimeout(timer)
      done(code === 0 || code === null)
    })
    killer.on('error', (error) => {
      clearTimeout(timer)
      log?.error('taskkill errored; falling back to direct kill', error)
      done(false)
    })
  })

  if (!reaped) {
    if (killer.exitCode !== null && killer.exitCode !== 0) {
      log?.error(`taskkill exited with code ${killer.exitCode}; falling back to direct kill`)
    }
    killDirectChild(child, signal)
    await waitForExit(child, TERMINATE_GRACE_MS)
    // The fallback direct kill cannot reach grandchildren taskkill would have reaped.
    return { reaped: false }
  }

  return { reaped: true }
}

// POSIX tree teardown. child.kill() reaches only the immediate child, so descendants are discovered via
// `ps` and signaled alongside it. The graceful signal (SIGTERM by default) is given the grace to take
// effect, then anything still alive — the child that ignored it, or a reparented grandchild — is
// escalated to SIGKILL and confirmed, so the function does not return leaving the tree running.
const terminatePosixTree = async (
  child: ChildProcess,
  signal: NodeJS.Signals | undefined,
  log: ProcessTreeLogger | undefined
): Promise<ProcessTreeKillResult> => {
  // Node leaves pid undefined when spawn fails; no process (or descendant) was created.
  // Its error/close events may already have fired before cleanup starts.
  if (child.pid === undefined) return { reaped: true }
  const gracefulSignal = signal ?? 'SIGTERM'
  const snapshot = await collectDescendantPids(child.pid)
  const descendants = snapshot.pids

  signalPids(descendants, gracefulSignal)
  killDirectChild(child, gracefulSignal)

  const exited = await waitForExit(child, TERMINATE_GRACE_MS)
  const survivors = descendants.filter(isProcessAlive)

  if (exited && survivors.length === 0) return { reaped: snapshot.complete }

  if (survivors.length > 0) {
    log?.error(
      `process tree left ${survivors.length} descendant(s) alive after ${gracefulSignal}; escalating to SIGKILL`
    )
    signalPids(survivors, 'SIGKILL')
  }
  if (!exited) {
    log?.error(
      `process ${child.pid ?? '(no pid)'} did not exit after ${gracefulSignal}; escalating to SIGKILL`
    )
    forceKillChild(child)
  }

  // SIGKILL delivery is asynchronous. Give descendants the same bounded exit grace even when the
  // direct child exited first; an immediate probe can otherwise report a successfully stopped tree
  // as unconfirmed. Wait concurrently so the whole forced pass still has one grace period.
  const [childExited, descendantsExited] = await Promise.all([
    exited ? true : waitForExit(child, SIGKILL_GRACE_MS),
    waitForPidsExit(descendants, SIGKILL_GRACE_MS)
  ])
  return {
    reaped: snapshot.complete && childExited && descendantsExited
  }
}

// Ordinary recovery requires historical birth. Legacy receipts may instead prove ownership with
// an exact, randomly generated environment entry; pin birth BEFORE querying that entry so a PID
// replacement between observations cannot inherit the authorization.
export const terminateOwnedPosixProcessGroupById = async (
  groupId: number,
  signal?: NodeJS.Signals,
  log?: ProcessTreeLogger,
  birthToken?: string,
  legacyEnvironment?: Readonly<{ name: string; value: string }>
): Promise<ProcessTreeKillResult> => {
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return { reaped: false }
  const leader = currentRecordedPosixIdentity(groupId)
  if (!leader || leader.pgid !== groupId || leader.sid !== groupId) return { reaped: false }
  if (birthToken !== undefined) {
    if (leader.birthToken !== birthToken) return { reaped: false }
  } else {
    if (!legacyEnvironment?.name || !legacyEnvironment.value) return { reaped: false }
    const { name, value } = legacyEnvironment
    if (name.includes('=') || name.includes('\0') || value.includes('\0')) return { reaped: false }
    try {
      const matches =
        process.platform === 'linux'
          ? readFileSync(`/proc/${groupId}/environ`, 'utf8')
              .split('\0')
              .includes(`${name}=${value}`)
          : process.platform === 'darwin' &&
            loadDarwinProcessBinding()?.getDarwinEnvironmentValue(groupId, name) === value
      if (!matches) return { reaped: false }
    } catch {
      return { reaped: false }
    }
  }
  // A vanished group cannot prove that escaped descendants are gone.
  if (!isProcessGroupAlive(groupId)) return { reaped: false }
  const snapshot = await collectPosixProcessTable()
  if (!snapshot.complete) return { reaped: false }
  // The recorded-tree signal helpers recheck this same birth on every signal.
  return terminateRecordedPosixTree(leader, snapshot, signal, log)
}

// Scan the process table for any process carrying the given ownership marker in its environment.
// Returns the list of pids found. An incomplete scan (permission denied, /proc unreadable) returns
// undefined to signal that descendants cannot be ruled out.
const scanForOwnedDescendants = async (
  marker: string,
  spawnedAt?: number,
  leaderBirthToken?: string
): Promise<number[] | undefined> => {
  if (!marker || typeof marker !== 'string') return []
  const found: number[] = []

  try {
    if (process.platform === 'linux') {
      // Read /proc/[pid]/environ for all processes. A setuid descendant can inherit the marker but
      // run as a different UID, making its environment unreadable. To avoid incorrectly clearing
      // ownership, we must check: (1) same-UID processes (direct descendants), and (2) processes
      // we cannot inspect that might be setuid descendants. Use PPID to identify potential descendants.
      // Also use process start time to exclude processes that existed before our spawn time.
      const { readdirSync, readFileSync, statSync } = await import('node:fs')
      const procs = readdirSync('/proc').filter((name) => /^\d+$/.test(name))
      const ourUid = process.getuid?.()

      // System boot time in seconds since epoch (needed to convert process start time)
      let bootTime: number | undefined
      if (spawnedAt !== undefined) {
        try {
          const uptime = readFileSync('/proc/uptime', 'utf8')
          const uptimeSeconds = parseFloat(uptime.split(' ')[0])
          bootTime = Date.now() / 1000 - uptimeSeconds
        } catch {
          // Cannot determine boot time - fail closed (cannot filter by time)
        }
      }

      // Build PPID map to identify potential descendants
      const ppidMap = new Map<number, number>() // pid -> ppid
      const startTimeMap = new Map<number, number>() // pid -> start time (ms since epoch)
      for (const pidStr of procs) {
        try {
          const stat = readFileSync(`/proc/${pidStr}/stat`, 'utf8')
          // stat format: pid (comm) state ppid ... starttime(jiffies)
          // starttime is field 22 (0-indexed: 21)
          const match = stat.match(/^\d+ \(.+\) \S+ (\d+)/)
          if (match) {
            ppidMap.set(parseInt(pidStr, 10), parseInt(match[1], 10))
          }
          // Extract starttime (field 22, 1-indexed)
          // comm may itself contain ')' (for example systemd's '(sd-pam)'). Only the final
          // delimiter ends field 2, as in parseLinuxProcStat above.
          const commandEnd = stat.lastIndexOf(')')
          if (commandEnd >= 0) {
            const afterComm = stat
              .slice(commandEnd + 1)
              .trim()
              .split(/\s+/)
            if (afterComm.length >= 20 && bootTime !== undefined) {
              const starttimeJiffies = parseInt(afterComm[19], 10) // 0-indexed field 21
              const clockTick = 100 // USER_HZ, typically 100 on Linux
              const startTimeSec = bootTime + starttimeJiffies / clockTick
              startTimeMap.set(parseInt(pidStr, 10), startTimeSec * 1000) // Convert to ms
            }
          }
        } catch {
          // Ignore processes that disappear or are unreadable
        }
      }

      // Helper: check if pid could be a descendant of any same-UID process. Returns true if we
      // cannot rule it out (fail closed). A setuid descendant may be reparented to PID 1 after
      // its same-UID parent exits, making PPID-based tracing inconclusive.
      const couldBeDescendant = (pid: number): boolean => {
        // If we have a spawn time and this process started before it, definitely not our descendant
        if (spawnedAt !== undefined && startTimeMap.has(pid)) {
          const processStart = startTimeMap.get(pid)!
          if (processStart < spawnedAt) {
            return false // Process existed before we spawned anything
          }
        }

        const visited = new Set<number>()
        let current: number | undefined = pid
        let foundSameUid = false

        while (current !== undefined && !visited.has(current)) {
          visited.add(current)

          // If we reach a same-UID process, this could be a descendant
          try {
            const stat = statSync(`/proc/${current}`)
            if (ourUid !== undefined && stat.uid === ourUid) {
              foundSameUid = true
              break
            }
          } catch {
            // Cannot determine UID - assume could be relevant (fail closed)
            return true
          }

          current = ppidMap.get(current)

          // Reached PID 1 or orphaned (no PPID entry) without finding same-UID ancestor.
          // This could be a setuid descendant that was reparented after its parent exited.
          if (current === undefined || current === 1) {
            break
          }
        }

        // If we found a same-UID ancestor, definitely could be a descendant
        if (foundSameUid) return true

        // Otherwise: reached init/orphaned without same-UID ancestor. This could be:
        // 1. Unrelated system process (should ignore, but only if it existed before our spawn)
        // 2. Setuid descendant that was reparented (should block)
        // Even if we have a start time showing the process started after our spawn, we cannot
        // rule out case 2. A setuid descendant would start after our spawn, inherit the marker,
        // then become inaccessible. Fail closed: treat as potentially relevant.
        return true
      }

      let hadRelevantPermissionDenied = false
      for (const pidStr of procs) {
        try {
          const environ = readFileSync(`/proc/${pidStr}/environ`, 'utf8')
          // environ is null-separated key=value pairs
          if (environ.includes(`OPEN_SCIENCE_PROCESS_TREE_ID=${marker}`)) {
            found.push(parseInt(pidStr, 10))
          }
          // A successful read without our marker is not evidence of descent. Unrelated processes
          // can start after the receipt, including independent OS observers. As on Darwin, only
          // unreadable candidates make this marker scan incomplete.
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          // ENOENT/ESRCH are benign (process exited between readdir and readFile).
          if (code === 'ENOENT' || code === 'ESRCH') continue

          // Permission denied: check if this process could be a setuid descendant
          const pid = parseInt(pidStr, 10)
          if (!couldBeDescendant(pid)) continue
          if (code === 'EACCES' || code === 'EPERM') {
            // A kernel worker can start after the leader but cannot inherit its userspace marker.
            // Require the kernel's status field; an ordinary task can choose a kworker-like name.
            try {
              const status = readFileSync(`/proc/${pidStr}/status`, 'utf8')
              if (/\nKthread:[ \t]+1\n/u.test(status)) continue
            } catch (statusError) {
              // The candidate can exit between the denied environ read and the status read.
              const statusCode = (statusError as NodeJS.ErrnoException).code
              if (statusCode === 'ENOENT' || statusCode === 'ESRCH') continue
              throw statusError
            }
          }
          hadRelevantPermissionDenied = true
        }
      }
      // An unreadable potential descendant makes absence of the marker inconclusive.
      if (hadRelevantPermissionDenied && found.length === 0) {
        return undefined
      }
      return found
    } else if (process.platform === 'darwin') {
      // Use native binding to read process environments reliably. The binding reads via
      // KERN_PROCARGS2 sysctl, which may omit inherited environment for some Apple system
      // executables, but is more complete than ps e (which truncates long environments).
      try {
        const binding = requireDarwinProcessBinding()
        const leaderGeneration = leaderBirthToken?.match(/^darwin-proc-uniqueid:(\d+)$/u)?.[1]
        // Processes routinely exit or exec between the table and environment observations. Retry
        // a changed snapshot from scratch; never treat the stale identity as negative evidence.
        // A stable unreadable process still blocks, and sustained churn has a finite budget.
        for (let attempt = 0; attempt < 3; attempt++) {
          const table = binding.listDarwinProcesses()
          if (!table?.complete) return undefined
          let changed = false
          for (const proc of table.processes) {
            if (leaderGeneration && BigInt(proc.uniqueId) <= BigInt(leaderGeneration)) continue
            const value = binding.getDarwinEnvironmentValue(proc.pid, PROCESS_TREE_OWNERSHIP_ENV)
            // A matching marker blocks absence even if its process exits during revalidation.
            // This observation is not signal authority and is never discarded by a later retry.
            if (value === marker) return [proc.pid]
            const current = binding.getDarwinProcess(proc.pid)
            if (!current || current.uniqueId !== proc.uniqueId) {
              changed = true
              break
            }
            if (value === null) return undefined
            // false is a successful read without our marker, not ownership or a failed read.
          }
          if (!changed) return []
        }
        return undefined
      } catch {
        // Binding unavailable or failed — cannot prove absence
        return undefined
      }
    }
  } catch {
    // Any unexpected error means the scan is unreliable
    return undefined
  }
  return []
}

// Outcome of proving a persisted POSIX leader receipt from a later application instance:
// 'gone' is positive proof that the recorded tree no longer exists, 'blocked' retains ownership.
export type PosixLeaderRecoveryOutcome = 'gone' | 'blocked'

// Cold receipts have no live kernel handle. Re-read birth identity in the synchronous turn that
// sends each signal, rather than carrying a numeric PID/PGID across an asynchronous observation.
const currentRecordedPosixIdentity = (pid: number): PosixProcessIdentity | undefined => {
  try {
    if (process.platform === 'linux')
      return parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
    if (process.platform === 'darwin') {
      const current = loadDarwinProcessBinding()?.getDarwinProcess(pid)
      if (current?.uniqueId && current.uniqueId !== '0') return normalizeDarwinProcess(current)
    }
  } catch {
    // Missing or unreadable identity is never permission to signal the numeric process id.
  }
  return undefined
}

export const readCurrentPosixProcessTreeIdentity = (
  pid: number
): PosixProcessIdentity | undefined => currentRecordedPosixIdentity(pid)

/** Positive identity proof only; an unavailable identity does not prove process exit. */
export const isRecordedPosixLeaderCurrent = (leader: {
  pid: number
  birthToken?: string
}): boolean =>
  leader.birthToken !== undefined &&
  currentRecordedPosixIdentity(leader.pid)?.birthToken === leader.birthToken

export const hasVerifiedPosixProcessTreeMember = (child: ChildProcess): boolean =>
  process.platform !== 'win32' &&
  ownedPosixProcessIdentities(child).identities.some(isRecordedPosixLeaderCurrent)

const signalRecordedPosixGroup = (
  leader: PosixProcessIdentity,
  signal: NodeJS.Signals
): boolean => {
  const current = currentRecordedPosixIdentity(leader.pid)
  if (
    !current ||
    !samePosixIdentity(leader, current) ||
    current.pgid !== leader.pid ||
    current.sid !== leader.pid
  )
    return false
  signalProcessGroup(leader.pid, signal)
  return true
}

const signalRecordedPosixProcesses = (
  identities: readonly PosixProcessIdentity[],
  signal: NodeJS.Signals
): void => {
  for (const identity of identities) {
    if (samePosixIdentity(identity, currentRecordedPosixIdentity(identity.pid)))
      signalPids([identity.pid], signal)
  }
}

const terminateRecordedPosixTree = async (
  leader: PosixProcessIdentity,
  initial: PosixProcessTable,
  signal: NodeJS.Signals | undefined,
  log: ProcessTreeLogger | undefined
): Promise<ProcessTreeKillResult> => {
  const tracker: PosixProcessTracker = {
    leaderPid: leader.pid,
    leaderIdentity: leader,
    identities: new Map([[leader.pid, leader]]),
    ambiguousIdentities: new Map(),
    foreignBirths: new Set(),
    peerLeaderBirths: new Set(),
    complete: true,
    ownershipToken: undefined
  }
  captureTrackedDescendants(tracker, initial)
  const beforeTerm = await collectPosixProcessTable()
  if (!beforeTerm.complete || !samePosixIdentity(leader, beforeTerm.processes.get(leader.pid)))
    return { reaped: false }
  captureTrackedDescendants(tracker, beforeTerm)
  const identities = [...tracker.identities.values()]
  if (identities.some(({ birthToken }) => birthToken === undefined)) return { reaped: false }
  const descendants = identities.filter(({ pid }) => pid !== leader.pid)
  const exactProcessesGone = (): boolean =>
    !isProcessGroupAlive(leader.pid) &&
    identities.every((identity) => {
      const current = currentRecordedPosixIdentity(identity.pid)
      return current ? !samePosixIdentity(identity, current) : !isProcessAlive(identity.pid)
    })
  const gracefulSignal = signal ?? 'SIGTERM'
  if (!signalRecordedPosixGroup(leader, gracefulSignal)) return { reaped: false }
  signalRecordedPosixProcesses(descendants, gracefulSignal)
  if (await waitUntil(exactProcessesGone, TERMINATE_GRACE_MS)) return { reaped: true }

  const beforeForce = await collectPosixProcessTable()
  if (!beforeForce.complete) return { reaped: false }
  const survivingLeader = beforeForce.processes.get(leader.pid)
  // A leaderless/reused group is not an ownership handle. Preserve the receipt instead of
  // escalating against a group that may now belong to an unrelated process epoch.
  if (
    isProcessGroupAlive(leader.pid) &&
    (!survivingLeader ||
      !samePosixIdentity(leader, survivingLeader) ||
      survivingLeader.pgid !== leader.pid ||
      survivingLeader.sid !== leader.pid)
  )
    return { reaped: false }
  log?.error(
    `recorded process tree ${leader.pid} did not exit after ${gracefulSignal}; escalating exact identities to SIGKILL`
  )
  if (samePosixIdentity(leader, survivingLeader) && !signalRecordedPosixGroup(leader, 'SIGKILL'))
    return { reaped: false }
  signalRecordedPosixProcesses(
    descendants.filter((identity) =>
      samePosixIdentity(identity, beforeForce.processes.get(identity.pid))
    ),
    'SIGKILL'
  )
  return { reaped: await waitUntil(exactProcessesGone, SIGKILL_GRACE_MS) }
}

// Cold recovery for a leader recorded by a previous, crashed application instance. There is no
// ChildProcess handle and no live tracker, so the only admissible evidence is the kernel's own
// birth identity for the recorded pid, read from a COMPLETE process snapshot.
//
// 'gone' is returned only when positive proof exists that neither the leader nor its detached
// process group nor any marker-attributed descendants remain alive:
//   - the recorded pid is absent or reused (birth token differs) AND the owned group (kill -0)
//     is also gone AND (if marker provided) no process in the system carries that marker, or
//   - the exact leader is still alive, we terminate its group, and the confirmation snapshot
//     shows neither the leader pid nor the group exists.
// If the leader is gone but the group is still alive the receipt stays blocked — a leaderless
// group cannot be safely tied back to the receipt (matches notebook shell-process-ownership).
// If a marker scan is incomplete (permission denied) the receipt also stays blocked.
// Everything else that cannot be fully proven also stays blocked.
export const proveRecordedPosixLeaderGone = async (
  leader: { pid: number; birthToken?: string },
  marker?: string,
  spawnedAt?: number,
  signal?: NodeJS.Signals,
  log?: ProcessTreeLogger,
  options?: { terminateLive?: boolean }
): Promise<PosixLeaderRecoveryOutcome> => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return 'blocked'
  if (!Number.isSafeInteger(leader.pid) || leader.pid <= 0) return 'blocked'
  // Without a recorded birth token any pid match would be a guess, and pid absence alone cannot
  // rule out a descendant that outlived the leader. Retain the receipt instead.
  if (leader.birthToken === undefined) return 'blocked'
  const recorded: PosixProcessIdentity = {
    pid: leader.pid,
    ppid: 0,
    pgid: leader.pid,
    sid: leader.pid,
    birthToken: leader.birthToken,
    parentBirthToken: undefined,
    birthOrder: undefined
  }
  const snapshot = await collectPosixProcessTable()
  // An incomplete snapshot cannot prove absence: the recorded leader may simply be unreadable.
  if (!snapshot.complete) return 'blocked'
  if (!samePosixIdentity(recorded, snapshot.processes.get(leader.pid))) {
    // The leader pid is absent or reused by an unrelated process. This is cold recovery: the tree
    // disappeared outside of our control. Before declaring the tree gone, verify the owned group
    // (kill -0 against -pid) is also absent. If the group is still alive but the leader is gone,
    // the numeric group id may have been reused — never signal a group that cannot be tied back
    // to the recorded identity. (Mirrors notebook shell-ownership.)
    if (isProcessGroupAlive(leader.pid)) return 'blocked'

    // Leader and its original group are both gone. If we have an ownership marker, scan the process
    // table for any descendants that may have escaped to a new session but still carry the marker.
    //
    // Security model: marker-based tracking provides practical ownership proof but lacks the
    // authoritative guarantees of OS lifecycle handles (Windows Job objects). Theoretical attack:
    // a descendant could exec() itself with a cleaned environment, removing the marker from
    // /proc/[pid]/environ. However:
    //   1. Reboot proof (checked upstream) handles the cold-start case definitively
    //   2. Our spawned delegation backends don't exec() themselves
    //   3. Same-UID scope limits the attack surface
    //   4. The documented contract explicitly permits this approach
    //
    // Alternative (always block without reboot proof) would make workspaces unusable after clean
    // process termination, contradicting the recovery contract and practical requirements.
    if (marker) {
      const descendants = await scanForOwnedDescendants(marker, spawnedAt, leader.birthToken)
      // undefined means incomplete scan (permission denied for same-UID process, binding failed)
      if (descendants === undefined) return 'blocked'
      // Found descendants with marker → definitely blocked
      if (descendants.length > 0) return 'blocked'
      // Complete same-UID scan with no marker found → sufficient proof per documented contract
    }

    // Leader and group confirmed absent, and complete marker scan found nothing (if marker provided)
    return 'gone'
  }
  // Admission checks may inspect retained historical evidence, but must never signal a live tree.
  if (options?.terminateLive === false) return 'blocked'
  // The exact recorded leader is still alive. Before signaling, verify it is still a process
  // group leader (pgid == pid). If the process called setpgid() after spawn, the numeric group
  // id we recorded may have been reused by an unrelated group; fail closed in that case.
  const liveLeader = snapshot.processes.get(leader.pid)
  if (!liveLeader || liveLeader.pgid !== leader.pid) {
    // Leader exists but is no longer a group leader, or pgid was reused. Cannot safely signal.
    return 'blocked'
  }
  // Its detached group is still addressable by the persisted id, so terminate it and require
  // confirmed exit before releasing ownership.
  const result = await terminateRecordedPosixTree(recorded, snapshot, signal, log)
  if (!result.reaped) return 'blocked'
  const confirmation = await collectPosixProcessTable()
  if (!confirmation.complete || isProcessGroupAlive(leader.pid)) return 'blocked'
  // Leader and group are confirmed gone. Before returning 'gone', scan for escaped descendants
  // that may have daemonized into a new session before teardown but still carry the marker.
  // In the live-teardown path (we actively signaled the group), a clean marker scan after
  // successful termination provides sufficient proof: we killed the recorded group and no
  // marked descendants remain visible.
  if (marker) {
    const descendants = await scanForOwnedDescendants(marker, spawnedAt, leader.birthToken)
    if (descendants === undefined) return 'blocked' // incomplete scan
    if (descendants.length > 0) return 'blocked' // found escaped descendants
    // Clean scan after live teardown: sufficient proof
  }
  // No marker or clean scan: leader confirmation as final check
  return samePosixIdentity(recorded, confirmation.processes.get(leader.pid)) ||
    isProcessGroupAlive(leader.pid)
    ? 'blocked'
    : 'gone'
}

const terminateTrackedPosixProcessTree = async (
  child: ChildProcess,
  tracker: PosixProcessTracker,
  signal: NodeJS.Signals | undefined,
  log: ProcessTreeLogger | undefined
): Promise<ProcessTreeKillResult> => {
  const gracefulSignal = signal ?? 'SIGTERM'
  const finalSample = await stopTrackedProcessTree(tracker)
  const unsupportedPlatform = process.platform !== 'linux' && process.platform !== 'darwin'
  const unusableLinuxSnapshot = process.platform === 'linux' && !finalSample.complete
  const outcome = (processesExited: boolean, observationComplete = true): ProcessTreeKillResult => {
    const ambiguousIdentityCount = tracker.ambiguousIdentities.size
    const failureCategory = !tracker.leaderIdentity
      ? 'leader-identity-unavailable'
      : !tracker.complete || !observationComplete
        ? 'process-table-history-incomplete'
        : ambiguousIdentityCount > 0
          ? 'ownership-candidate-unresolved'
          : !processesExited
            ? 'owned-processes-still-running'
            : undefined
    if (!failureCategory) return { reaped: true }
    const candidatesStillObservable = [...tracker.ambiguousIdentities.values()].every((identity) =>
      samePosixIdentity(identity, finalSample.processes.get(identity.pid))
    )
    return {
      reaped: false,
      ...(ambiguousIdentityCount && {
        candidateSamples: [...tracker.ambiguousIdentities.values()]
          .slice(0, 8)
          .map((entry) => entry.observation)
      }),
      diagnostics: {
        failureCategory,
        recovery:
          failureCategory === 'owned-processes-still-running' ||
          (failureCategory === 'ownership-candidate-unresolved' && candidatesStillObservable)
            ? 'retry-owner'
            : 'stronger-ownership-proof-required',
        ownedIdentityCount: tracker.identities.size,
        ambiguousIdentityCount
      }
    }
  }
  if (unsupportedPlatform || unusableLinuxSnapshot || tracker.leaderIdentity === null) {
    killDirectChild(child, gracefulSignal)
    if (!(await waitForExit(child, TERMINATE_GRACE_MS))) {
      log?.error(
        `process ${child.pid ?? '(no pid)'} did not exit after ${gracefulSignal}; escalating to SIGKILL`
      )
      try {
        child.kill('SIGKILL')
      } catch {
        // Only the original live ChildProcess handle may be signaled without a birth receipt.
      }
      await waitForExit(child, SIGKILL_GRACE_MS)
    }
    return outcome(false)
  }
  const live = [...tracker.identities.values()].filter((identity) =>
    samePosixIdentity(identity, finalSample.processes.get(identity.pid))
  )
  const signalGroups = (
    identities: readonly PosixProcessIdentity[],
    stopSignal: NodeJS.Signals
  ): number[] =>
    identities
      .filter(({ pid, pgid, sid }) => pid === pgid && pid === sid)
      .filter((identity) => signalRecordedPosixGroup(identity, stopSignal))
      .map(({ pid }) => pid)
  const gracefulGroups = signalGroups(live, gracefulSignal)
  signalRecordedPosixProcesses(live, gracefulSignal)
  const gracefulExit = await Promise.all([
    waitForPidsExit(
      live.map(({ pid }) => pid),
      TERMINATE_GRACE_MS
    ),
    ...[...new Set([tracker.leaderPid, ...gracefulGroups])].map((pgid) =>
      waitForProcessGroupExit(pgid, TERMINATE_GRACE_MS)
    )
  ])
  if (gracefulExit.every(Boolean))
    return outcome(!isProcessGroupAlive(tracker.leaderPid), finalSample.complete)

  const beforeForce = await collectPosixProcessTable()
  const survivors = live.filter((identity) =>
    samePosixIdentity(identity, beforeForce.processes.get(identity.pid))
  )
  if (survivors.length > 0) {
    log?.error(
      `owned process tree left ${survivors.length} exact descendant(s) alive after ${gracefulSignal}; escalating to SIGKILL`
    )
  }
  const forcedGroups = signalGroups(survivors, 'SIGKILL')
  signalRecordedPosixProcesses(survivors, 'SIGKILL')
  const forcedExit = await Promise.all([
    waitForPidsExit(
      survivors.map(({ pid }) => pid),
      SIGKILL_GRACE_MS
    ),
    ...[...new Set([tracker.leaderPid, ...forcedGroups])].map((pgid) =>
      waitForProcessGroupExit(pgid, SIGKILL_GRACE_MS)
    )
  ])
  return outcome(
    forcedExit.every(Boolean) && !isProcessGroupAlive(tracker.leaderPid),
    finalSample.complete && beforeForce.complete
  )
}

// Terminates a child process and every descendant it spawned, then waits for the direct child to actually
// exit — escalating to SIGKILL anything still alive. On Windows the tree is reaped with taskkill /T /F
// (with a direct-kill fallback); on POSIX descendants are found via `ps`, signaled, and SIGKILL-escalated.
// Returns { reaped } so a caller that must guarantee released handles can tell a clean tree teardown
// from a degraded fallback. This never rejects: any failure resolves (reaped:false) so a kill can never
// surface into the caller (before-quit -> app.exit).
const terminateProcessTreeOnce = async (
  child: ChildProcess,
  signal?: NodeJS.Signals,
  log?: ProcessTreeLogger
): Promise<ProcessTreeKillResult> => {
  const trackedTree = trackedPosixProcessTrees.get(child)
  const ownership = processTreeOwnership.get(child)
  let result: ProcessTreeKillResult
  try {
    result = await (ownership?.terminate
      ? ownership.terminate()
      : process.platform === 'win32'
        ? terminateWindowsTree(child, signal, log)
        : trackedTree
          ? terminateTrackedPosixProcessTree(child, trackedTree, signal, log)
          : terminatePosixTree(child, signal, log))
  } catch (error) {
    log?.error('Process tree teardown failed', error)
    result = { reaped: false }
  }
  try {
    ownership?.settled(result)
  } catch (error) {
    log?.error('Process ownership receipt could not be settled', error)
    return { reaped: false }
  }
  if (result.reaped) {
    processTreeOwnership.delete(child)
    const callback = processTreeReapCallbacks.get(child)
    processTreeReapCallbacks.delete(child)
    callback?.()
  }
  return result
}

const processTreeTerminations = new WeakMap<ChildProcess, Promise<ProcessTreeKillResult>>()
export const terminateProcessTree = (
  child: ChildProcess,
  signal?: NodeJS.Signals,
  log?: ProcessTreeLogger
): Promise<ProcessTreeKillResult> => {
  const existing = processTreeTerminations.get(child)
  if (existing) return existing
  const pending = terminateProcessTreeOnce(child, signal, log).then(
    (result) => {
      if (!result.reaped && processTreeTerminations.get(child) === pending)
        processTreeTerminations.delete(child)
      return result
    },
    (error: unknown) => {
      if (processTreeTerminations.get(child) === pending) processTreeTerminations.delete(child)
      throw error
    }
  )
  processTreeTerminations.set(child, pending)
  return pending
}
