import {
  readWindowsRecoveryChallenge,
  serveWindowsRecoveryProof,
  type WindowsRecoveryProof
} from './credential-identity/recovery-inventory'
import { isTransientWindowsLiveProofFailure } from './credential-identity/diagnostic'
import { CREDENTIAL_AUTHORIZATION_TIMEOUT_MS } from './credential-identity/identity-contract'
import {
  readServiceLifetime,
  serviceStopDeadline,
  LOCAL_SERVICE_STOP_ESCALATION_MS,
  LOCAL_SERVICE_STOP_BUDGET_MS,
  serviceLifetimeRecordSchema,
  type ServiceLifetimeRecord
} from './local-service-lifetime'
import { terminateVerifiedService } from './verified-service-stop'
import { connectDesktopRuntime, type DesktopRuntimeClient } from './desktop-runtime-client'
import type { DesktopShutdownWork } from './desktop-runtime-lifecycle'
import { runtimeStartupOptionsSchema, type RuntimeStartupOptions } from './desktop-runtime-info'
import { DesktopRuntimeStartupError } from './desktop-startup-recovery'
import {
  isRuntimeProcessAlive,
  RuntimeStopError,
  waitForRuntimeStopped
} from './runtime-stop-confirmation'
import {
  defaultLegacyTerminationDeps,
  terminateVerifiedLegacyRuntime,
  type LegacyTerminationDeps
} from './legacy-service-termination'
import { startLaunchLogReader } from '../../packages/open-science/launch-log.mjs'
import { pruneBackendStartupLogs } from './backend-startup-log-retention'
import { randomUUID } from 'node:crypto'
import {
  backendStartupStatusSchema,
  DesktopBackendStartupError,
  type BackendStartupStatus
} from './backend-startup'
import { spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { DesktopEndpoint } from './desktop-connection'
import {
  removeCredentialInventory,
  writeCredentialInventory
} from './credential-identity/inventory-handoff'

const ownerSchema = z
  .object({
    schemaVersion: z.literal(1),
    generation: z.string().uuid(),
    pid: z.number().int().positive(),
    birthToken: z.string().optional(),
    host: z.enum(['node', 'electron']),
    port: z.number().int().min(1).max(65535),
    desktop: z
      .object({
        path: z.string().min(1),
        generation: z.string().uuid(),
        secret: z.string().regex(/^[a-f0-9]{64}$/),
        version: z.string().min(1)
      })
      .strict()
      .optional()
  })
  .strict()

/** The recorded runtime is alive but already stopping; it must never be adopted. */
export class DesktopRuntimeStoppingError extends Error {
  constructor(
    readonly pid: number,
    readonly generation: string
  ) {
    super('The running Open-Science server is already shutting down.')
    this.name = 'DesktopRuntimeStoppingError'
  }
}

export type DesktopBackendLaunch = { endpoint: DesktopEndpoint; startedProcess?: ChildProcess }

/** Rediscover a compatible backend without retiring any process or launching another one. */
export async function attachDiscoveredDesktopBackend(
  configRoot: string,
  version: string,
  signal: AbortSignal,
  attach: (launch: DesktopBackendLaunch) => Promise<DesktopRuntimeClient>
): Promise<{ endpoint: DesktopEndpoint; client: DesktopRuntimeClient } | undefined> {
  // With no expected entry and no repair request, discovery only authenticates the owner.
  const owner = await discoverDesktopBackendOwner(
    configRoot,
    version,
    undefined,
    undefined,
    false,
    signal
  )
  signal.throwIfAborted()
  if (!owner) return undefined
  const client = await attach({ endpoint: owner.endpoint })
  if (signal.aborted || client.processId() !== owner.pid) {
    client.close()
    signal.throwIfAborted()
    throw new Error('The desktop backend process changed during discovery.')
  }
  return { endpoint: owner.endpoint, client }
}

// State files are hints only. Verify the current authenticated generation before attaching; never
// delete a lock, kill a recorded PID or restart a different generation on connection loss.
export async function discoverDesktopBackend(
  configRoot: string,
  version: string,
  terminationDeps?: Partial<LegacyTerminationDeps>,
  expectedEntry?: string,
  repair = false,
  signal?: AbortSignal,
  onRetired?: (intent: ServiceLifetimeRecord, startupOptions?: RuntimeStartupOptions) => void,
  verifyStartupOptions?: (startupOptions: RuntimeStartupOptions) => void
): Promise<DesktopEndpoint | undefined> {
  const owner = await discoverDesktopBackendOwner(
    configRoot,
    version,
    terminationDeps,
    expectedEntry,
    repair,
    signal,
    onRetired,
    verifyStartupOptions
  )
  return owner?.endpoint
}

async function discoverDesktopBackendOwner(
  configRoot: string,
  version: string,
  terminationDeps?: Partial<LegacyTerminationDeps>,
  expectedEntry?: string,
  repair = false,
  signal?: AbortSignal,
  onRetired?: (intent: ServiceLifetimeRecord, startupOptions?: RuntimeStartupOptions) => void,
  verifyStartupOptions?: (startupOptions: RuntimeStartupOptions) => void
): Promise<{ endpoint: DesktopEndpoint; pid: number } | undefined> {
  signal?.throwIfAborted()
  let owner: z.infer<typeof ownerSchema>
  let token: string
  try {
    owner = ownerSchema.parse(
      JSON.parse(await readFile(join(configRoot, 'runtime-owner.json'), 'utf8'))
    )
    token = (await readFile(join(configRoot, 'web-token'), 'utf8')).trim()
  } catch (error) {
    if (
      error instanceof z.ZodError ||
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    )
      return undefined
    throw error
  }
  let proof: unknown
  try {
    const response = await fetch(`http://127.0.0.1:${owner.port}/owner`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-open-science-runtime-generation': owner.generation
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(1500)])
        : AbortSignal.timeout(1500),
      redirect: 'error'
    })
    if (!response.ok) return undefined
    proof = await response.json()
  } catch {
    return undefined
  }
  if (
    !proof ||
    typeof proof !== 'object' ||
    !('generation' in proof) ||
    !('pid' in proof) ||
    proof.generation !== owner.generation ||
    proof.pid !== owner.pid
  )
    return undefined
  if ('stopping' in proof && proof.stopping === true && owner.desktop)
    throw new DesktopRuntimeStoppingError(owner.pid, owner.desktop.generation)
  if (owner.host !== 'node' || !owner.desktop) {
    // An older Electron-hosted (or desktop-less) owner has no startup proof to compare. Stopping it
    // relies on the process identity checks alone; the authenticated owner response above only
    // establishes that the recorded generation and PID are current.
    const recheck = async (): Promise<void> => {
      await discoverDesktopBackend(configRoot, version, terminationDeps)
    }
    throw new DesktopRuntimeStartupError(
      {
        reason: 'legacy-service',
        desktopVersion: version,
        pid: owner.pid,
        canStop: true,
        canRecover: true
      },
      'An older Open-Science app is running. It must be closed before opening this version.',
      () =>
        terminateVerifiedLegacyRuntime(
          {
            configRoot,
            generation: owner.generation,
            pid: owner.pid,
            kind: owner.host === 'electron' ? 'electron' : 'node'
          },
          terminationDeps
        ),
      recheck
    )
  }
  // A service that predates startup-option proofs is legacy even when its version string matches.
  const startup = z
    .object({
      desktopGeneration: z.literal(owner.desktop.generation),
      startupOptions: runtimeStartupOptionsSchema
    })
    .safeParse(proof)
  const startupOptions =
    startup.success && startup.data.startupOptions.configRoot === configRoot
      ? startup.data.startupOptions
      : undefined
  const deps = { ...defaultLegacyTerminationDeps, ...terminationDeps }
  const parentHasLeft = async (): Promise<boolean> => {
    const process = await deps.inspect(owner.pid)
    return Boolean(
      process?.birthToken &&
      process.parentPid !== undefined &&
      (process.parentPid === deps.selfPid ||
        process.parentPid <= 1 ||
        !deps.isAlive(process.parentPid))
    )
  }
  const lifetime = z
    .object({ explicit: z.boolean(), apps: z.number().int().nonnegative() })
    .safeParse('lifetime' in proof ? proof.lifetime : undefined)
  const unusedDesktop =
    'launch' in proof &&
    proof.launch === 'desktop' &&
    lifetime.success &&
    !lifetime.data.explicit &&
    lifetime.data.apps === 0
  const incompatible = owner.desktop.version !== version || !startupOptions
  const discovered = { endpoint: owner.desktop, pid: owner.pid }
  if (incompatible || repair) {
    const legacy = !startupOptions || !('lifetime' in proof)
    // An authenticated desktop origin plus an exited parent is evidence of an abandoned App.
    // Neither entry-path differences nor taking control alone proves independent use has ended.
    signal?.throwIfAborted()
    if (expectedEntry && (legacy || unusedDesktop) && (await parentHasLeft())) {
      if (startupOptions) verifyStartupOptions?.(startupOptions)
      let probe: Awaited<ReturnType<typeof connectDesktopRuntime>> | undefined
      let retirementTimer: ReturnType<typeof setTimeout> | undefined
      const retirementDeadline = legacy ? Date.now() + 12_000 : serviceStopDeadline()
      const retirement = new AbortController()
      const retirementSignal = signal
        ? AbortSignal.any([signal, retirement.signal])
        : retirement.signal
      try {
        const retired = await Promise.race([
          (async () => {
            probe = await connectDesktopRuntime({
              endpoint: owner.desktop!,
              desktopInstanceId: randomUUID(),
              signal: AbortSignal.any([retirementSignal, AbortSignal.timeout(2000)]),
              onEvent: () => {},
              onDisconnect: () => {}
            })
            const info = probe.runtimeInfo()
            if (
              info.startupOptions.configRoot === configRoot &&
              info.launch === 'desktop' &&
              info.control === 'granted' &&
              (!info.lifetime || (!info.lifetime.explicit && info.lifetime.apps <= 1))
            ) {
              const work = (await probe.lifecycle({ operation: 'inspect' })) as DesktopShutdownWork
              if (!work.migrationActive && !work.packageTransferActive && !work.settingsInstallId) {
                retirementSignal.throwIfAborted()
                await probe.lifecycle({
                  operation: 'prepare',
                  fingerprint: work.fingerprint,
                  deadlineAt: legacy ? Date.now() + 10_000 : retirementDeadline
                })
                await probe.refreshControl()
                const finalInfo = probe.runtimeInfo()
                if (
                  finalInfo.lifetime &&
                  (finalInfo.lifetime.explicit || finalInfo.lifetime.apps > 1)
                ) {
                  await probe.lifecycle({ operation: 'abort' })
                  return false
                }
                retirementSignal.throwIfAborted()
                const lease = await probe.stopRuntime('restart', {
                  requireCleanExit: false,
                  ...(!legacy ? { deadlineAt: retirementDeadline } : {})
                })
                lease.release()
                const intent = await readServiceLifetime(configRoot)
                if (
                  intent?.generation === owner.desktop!.generation &&
                  intent.stopping &&
                  intent.reason === 'restart'
                )
                  onRetired?.(intent, startupOptions)
                return true
              }
            }
            return false
          })(),
          new Promise<never>((_, reject) => {
            retirementTimer = setTimeout(
              () => {
                retirement.abort()
                probe?.close()
                reject(new Error('Abandoned desktop service retirement timed out.'))
              },
              Math.max(1, retirementDeadline - Date.now())
            )
          })
        ])
        if (retired) return undefined
      } catch {
        // Only independently verified abandoned desktop services qualify for bounded escalation.
        signal?.throwIfAborted()
        if (unusedDesktop) {
          probe?.close()
          // The service serializes this decision with new App connections and explicit start.
          // Snapshot-only permission is insufficient after an asynchronous failed stop attempt.
          const response = await fetch(`http://127.0.0.1:${owner.port}/service/retire`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'x-open-science-runtime-generation': owner.generation
            },
            signal: AbortSignal.timeout(2000),
            redirect: 'error'
          })
          if (response.ok) {
            const result = z
              .object({
                pid: z.literal(owner.pid),
                generation: z.literal(owner.generation),
                lifetime: serviceLifetimeRecordSchema.extend({
                  generation: z.literal(owner.desktop.generation),
                  stopping: z.literal(true),
                  reason: z.literal('disconnect'),
                  apps: z.number().optional()
                })
              })
              .safeParse(await response.json())
            if (result.success) {
              const { apps, ...intent } = result.data.lifetime
              if (apps !== undefined && apps !== 0)
                throw new Error('The service retirement still has connected Apps.')
              onRetired?.(intent, startupOptions)
              signal?.throwIfAborted()
              const stopDeadline = serviceStopDeadline()
              let lease
              try {
                lease = await waitForRuntimeStopped({
                  configRoot,
                  generation: owner.desktop.generation,
                  pid: owner.pid,
                  requireCleanExit: false,
                  timeoutMs: Math.max(
                    1,
                    stopDeadline - Date.now() - LOCAL_SERVICE_STOP_ESCALATION_MS
                  ),
                  signal
                })
              } catch (error) {
                if (!(error instanceof RuntimeStopError)) throw error
                try {
                  await terminateVerifiedService({
                    signal,
                    configRoot,
                    generation: owner.desktop.generation,
                    pid: owner.pid,
                    birthToken: owner.birthToken,
                    deadlineAt: stopDeadline
                  })
                } catch (terminationError) {
                  // The graceful stop may finish during the asynchronous identity read.
                  if (isRuntimeProcessAlive(owner.pid)) throw terminationError
                }
                lease = await waitForRuntimeStopped({
                  configRoot,
                  generation: owner.desktop.generation,
                  pid: owner.pid,
                  requireCleanExit: false,
                  timeoutMs: Math.max(1, stopDeadline - Date.now()),
                  signal
                })
              }
              lease.release()
              return undefined
            }
          }
        }
      } finally {
        retirement.abort()
        clearTimeout(retirementTimer)
        probe?.close()
      }
    }
    if (!incompatible) return discovered
    const issue = {
      reason: !startupOptions ? ('legacy-service' as const) : ('version-mismatch' as const),
      desktopVersion: version,
      runtimeVersion: owner.desktop.version,
      pid: owner.pid,
      canStop: true,
      canRecover: legacy
    }
    throw new DesktopRuntimeStartupError(
      issue,
      'The running Open-Science server has a different version. Stop it explicitly before opening this desktop version.',
      async () => {
        // The service may have exited while its confirmation was open. Confirm the
        // released directory and, for modern services, the exact clean-exit receipt.
        // Never signal a PID read from the state file.
        if (!isRuntimeProcessAlive(owner.pid)) {
          const lease = await waitForRuntimeStopped({
            configRoot,
            generation: owner.desktop!.generation,
            pid: owner.pid,
            requireCleanExit: false
          })
          lease.release()
          return
        }
        // A button may remain open for minutes: authenticate the exact owner again before acting.
        // An unreachable control endpoint is not an identity change; the verified fallback decides.
        let current: { pid?: unknown; generation?: unknown; startupOptions?: unknown } | undefined
        try {
          const response = await fetch(`http://127.0.0.1:${owner.port}/owner`, {
            headers: {
              authorization: `Bearer ${token}`,
              'x-open-science-runtime-generation': owner.generation
            },
            signal: AbortSignal.timeout(1500),
            redirect: 'error'
          })
          current = response.ok ? await response.json() : undefined
        } catch {
          current = undefined
        }
        if (current && (current.pid !== owner.pid || current.generation !== owner.generation))
          throw new DesktopRuntimeStartupError(
            {
              ...issue,
              reason: legacy ? 'legacy-service' : 'startup-recovery-required',
              canStop: false
            },
            'The running server changed. Check again to verify its identity.',
            undefined,
            legacy
              ? async () => {
                  await discoverDesktopBackend(configRoot, version, terminationDeps)
                }
              : undefined
          )
        if (current && JSON.stringify(current.startupOptions) !== JSON.stringify(startupOptions))
          throw new DesktopRuntimeStartupError(
            {
              ...issue,
              reason: legacy ? 'legacy-service' : 'startup-recovery-required',
              canStop: false
            },
            'The server configuration changed. Check again to verify it.',
            undefined,
            legacy
              ? async () => {
                  await discoverDesktopBackend(configRoot, version, terminationDeps)
                }
              : undefined
          )
        const graceful = async (): Promise<void> => {
          if (!current) throw new Error('The server control endpoint is unavailable.')
          // The owner endpoint is distinct from the Web service port. Start Web through its
          // authenticated control endpoint, then bind shutdown to that process's service record.
          const started = await fetch(`http://127.0.0.1:${owner.port}/web/start?port=0`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'x-open-science-runtime-generation': owner.generation
            },
            signal: AbortSignal.timeout(5000),
            redirect: 'error'
          })
          if (!started.ok)
            throw new Error(
              `The server refused the Web control request (HTTP ${started.status}). The verified process fallback decides next.`
            )
          const service = z
            .object({ pid: z.literal(owner.pid), port: z.number().int().min(1).max(65535) })
            .parse(JSON.parse(await readFile(join(configRoot, 'web-service.json'), 'utf8')))
          const stopped = await fetch(`http://127.0.0.1:${service.port}/api/shutdown`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
            redirect: 'error'
          })
          if (!stopped.ok)
            throw new Error(
              `The server did not accept the shutdown request (HTTP ${stopped.status}).`
            )
          await stopped.arrayBuffer()
          const lease = await waitForRuntimeStopped({
            configRoot,
            generation: owner.desktop!.generation,
            pid: owner.pid,
            // Legacy CLI shutdown predates clean-exit receipts. This user-confirmed startup
            // transition waits for process exit and directory release, not installation authority.
            requireCleanExit: false
          })
          lease.release()
        }
        try {
          await graceful()
        } catch {
          // Stop and continue authorizes a bounded, identity-verified fallback for this target.
          await terminateVerifiedLegacyRuntime(
            { configRoot, generation: owner.desktop!.generation, pid: owner.pid },
            terminationDeps
          )
        }
      },
      legacy
        ? async () => {
            await discoverDesktopBackend(configRoot, version, terminationDeps)
          }
        : undefined,
      startupOptions
    )
  }
  return discovered
}

export function desktopBackendPaths(options: {
  applicationPath: string
  resourcesPath: string
  packaged: boolean
}): { command: string; entry: string; serviceLauncher?: string } {
  const executable = process.platform === 'win32' ? 'node.exe' : 'node'
  const paths = options.packaged
    ? {
        command: join(options.resourcesPath, 'node-runtime', executable),
        entry: join(options.resourcesPath, 'backend', 'out', 'backend', 'index.cjs')
      }
    : {
        command: join(
          options.applicationPath,
          'out',
          'node-runtime',
          `${process.platform}-${process.arch}`,
          executable
        ),
        entry: join(options.applicationPath, 'out', 'backend', 'index.cjs')
      }
  if (process.platform !== 'darwin') return paths
  const directory = options.packaged
    ? join(options.resourcesPath, 'backend')
    : join(options.applicationPath, 'out')
  return { ...paths, serviceLauncher: join(directory, 'desktop-service-launcher') }
}

const OWNERSHIP_RELEASE_WAIT_MS = LOCAL_SERVICE_STOP_BUDGET_MS
const MAX_OWNERSHIP_RESPAWNS = 2

// A stopping runtime is waited out; if it does not exit, only an identity-verified runtime is stopped.
async function settleStoppingRuntime(
  configRoot: string,
  stopping: DesktopRuntimeStoppingError,
  options: {
    waitMs: number
    terminationDeps?: Partial<LegacyTerminationDeps>
    expectedEntry?: string
    signal?: AbortSignal
  }
): Promise<void> {
  try {
    const lease = await waitForRuntimeStopped({
      configRoot,
      generation: stopping.generation,
      pid: stopping.pid,
      requireCleanExit: false,
      timeoutMs: options.waitMs,
      signal: options.signal
    })
    lease.release()
  } catch (error) {
    options.signal?.throwIfAborted()
    if (!(error instanceof RuntimeStopError)) throw error
    await terminateVerifiedLegacyRuntime(
      { configRoot, generation: stopping.generation, pid: stopping.pid },
      options.terminationDeps
    )
  }
}

async function discoverOrWaitForStop(
  configRoot: string,
  version: string,
  options: {
    waitMs: number
    terminationDeps?: Partial<LegacyTerminationDeps>
    expectedEntry?: string
    signal?: AbortSignal
  }
): Promise<DesktopEndpoint | undefined> {
  try {
    const endpoint = await discoverDesktopBackend(
      configRoot,
      version,
      options.terminationDeps,
      options.expectedEntry,
      false,
      options.signal
    )
    options.signal?.throwIfAborted()
    return endpoint
  } catch (error) {
    if (!(error instanceof DesktopRuntimeStoppingError)) throw error
    await settleStoppingRuntime(configRoot, error, options)
    const endpoint = await discoverDesktopBackend(
      configRoot,
      version,
      options.terminationDeps,
      options.expectedEntry,
      false,
      options.signal
    )
    options.signal?.throwIfAborted()
    return endpoint
  }
}

async function waitForFailedProofChildExit(child: ChildProcess): Promise<void> {
  const exited = Promise.withResolvers<void>()
  const onExit = (): void => exited.resolve()
  const wait = new AbortController()
  child.once('exit', onExit)
  try {
    // On Windows, taskkill can finish before Node emits the child's exit event.
    await Promise.race([exited.promise, delay(3_000, undefined, { signal: wait.signal })])
  } finally {
    wait.abort()
    child.off('exit', onExit)
  }
}

export async function startOrAttachDesktopBackend(options: {
  configRoot: string
  profilePath: string
  version: string
  command: string
  serviceLauncher?: string
  entry: string
  packaged: boolean
  args?: readonly string[]
  windowsRecoveryProof?: WindowsRecoveryProof
  credentialInventory?: readonly Buffer[]
  credentialInventoryCapturedAt?: number
  timeoutMs?: number
  // Bounds for waiting out a stopping runtime or a lock still held after exit 75.
  ownershipWaitMs?: number
  allowOwnershipRespawn?: boolean
  terminationDeps?: Partial<LegacyTerminationDeps>
  respawnAttempt?: number
  onStatus?: (status: BackendStartupStatus & { elapsedMs: number }) => void
  signal?: AbortSignal
  onSpawn?: (child: ChildProcess) => void
  /** Recheck stopping/update intent immediately before creating a new process. */
  beforeLaunch?: () => Promise<void>
}): Promise<DesktopBackendLaunch> {
  options.signal?.throwIfAborted()
  const windowsLiveProofAttempt = options.windowsRecoveryProof !== undefined
  const wait = {
    waitMs: options.ownershipWaitMs ?? OWNERSHIP_RELEASE_WAIT_MS,
    terminationDeps: options.terminationDeps,
    expectedEntry: options.entry,
    signal: windowsLiveProofAttempt ? options.signal : undefined
  }
  const existing = await discoverOrWaitForStop(options.configRoot, options.version, wait)
  options.signal?.throwIfAborted()
  if (existing) return { endpoint: existing }
  await Promise.all([access(options.command), access(options.entry)])
  const logs = join(options.configRoot, 'logs')
  await mkdir(logs, { recursive: true, mode: 0o700 })
  const logName = `desktop-backend-${process.pid}-${Date.now()}.log`
  const file = await open(join(logs, logName), 'wx', 0o600)
  // Retention is best effort. Files that cannot be inspected are retried on a later launch.
  void pruneBackendStartupLogs(logs, logName).catch(() => undefined)
  // The explicit config root must not make Node select a different credential profile.
  const attemptId = randomUUID()
  let credentialInventoryPath: string | undefined
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPEN_SCIENCE_CONFIG_ROOT: options.configRoot,
    OPEN_SCIENCE_USER_DATA: options.profilePath,
    OPEN_SCIENCE_CAPTURED_LAUNCH_OUTPUT: '1',
    OPEN_SCIENCE_LAUNCH_LOG_PIPE: '4',
    OPEN_SCIENCE_STARTUP_ATTEMPT: attemptId
  }
  // A direct backend/CLI process may inherit a stale handoff path from its parent. Never let a
  // launch without a fresh snapshot read or remove that unrelated file.
  delete env.OPEN_SCIENCE_WINDOWS_RECOVERY
  if (options.windowsRecoveryProof) env.OPEN_SCIENCE_WINDOWS_RECOVERY = attemptId
  delete env.OPEN_SCIENCE_CREDENTIAL_INVENTORY_PATH
  delete env.OPEN_SCIENCE_CREDENTIAL_INVENTORY_SHA256
  if (options.packaged) {
    // Keep host Node flags out of the bundled runtime, including differently cased Windows keys.
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === 'NODE_OPTIONS') delete env[name]
    }
  }
  if (options.credentialInventory) {
    credentialInventoryPath = join(options.configRoot, `.credential-inventory-${attemptId}.json`)
    try {
      env.OPEN_SCIENCE_CREDENTIAL_INVENTORY_SHA256 = await writeCredentialInventory({
        path: credentialInventoryPath,
        attemptId,
        configRoot: options.configRoot,
        profilePath: options.profilePath,
        ciphertexts: options.credentialInventory,
        capturedAt: options.credentialInventoryCapturedAt
      })
    } catch (error) {
      await file.close()
      await removeCredentialInventory(credentialInventoryPath)
      throw error
    }
    env.OPEN_SCIENCE_CREDENTIAL_INVENTORY_PATH = credentialInventoryPath
  }
  delete env.ELECTRON_RUN_AS_NODE
  let child: ChildProcess
  let stopProof: (() => void) | undefined
  let failure: Error | undefined
  let status: BackendStartupStatus | undefined
  const startedAt = Date.now()
  let deadline = startedAt + (options.timeoutMs ?? 60_000)
  let invalidRecoveryStatus = false
  let credentialsCompleted = false
  let credentialWaitGranted = false
  const localProofFailure = (
    diagnostic: NonNullable<BackendStartupStatus['diagnostic']>
  ): BackendStartupStatus => ({
    protocolVersion: 1,
    attemptId,
    stage: 'credentials',
    kind: 'failed',
    code: 'credential-unavailable',
    reason: 'windows-profile-key-unavailable',
    diagnostic
  })
  const failureStatus = (): BackendStartupStatus | undefined =>
    windowsLiveProofAttempt && status?.stage === 'credentials' && status.kind !== 'failed'
      ? localProofFailure({ code: 'live-proof-failed', detail: 'unknown' })
      : status
  const rejectedProof = (): boolean =>
    windowsLiveProofAttempt &&
    (invalidRecoveryStatus ||
      (failure !== undefined && failureStatus()?.code === 'credential-unavailable'))
  const rejectedProofError = (): DesktopBackendStartupError =>
    new DesktopBackendStartupError(
      invalidRecoveryStatus
        ? 'The Windows backend sent an invalid recovery message.'
        : 'The Windows backend failed during credential startup.',
      status?.stage ?? 'bootstrap',
      false,
      logs,
      failureStatus(),
      windowsLiveProofAttempt
    )
  const isTerminalCredentialFailure = (candidate?: BackendStartupStatus): boolean =>
    candidate?.code === 'credential-unavailable' &&
    (candidate.stage !== 'credentials' || !isTransientWindowsLiveProofFailure(candidate))
  const publishStatus = (next: BackendStartupStatus): void => {
    status = next
    try {
      options.onStatus?.({ ...next, elapsedMs: Date.now() - startedAt })
    } catch {
      /* Diagnostics must not change the launch outcome. */
    }
  }
  const rejectRecoveryMessage = (detail: 'invalid-response' | 'challenge-mismatch'): void => {
    // The startup pipe belongs to this launch. Preserve an already known security failure.
    invalidRecoveryStatus = true
    stopProof?.()
    if (!isTerminalCredentialFailure(status))
      publishStatus(localProofFailure({ code: 'live-proof-failed', detail }))
  }
  const onMessage = (message: unknown): void => {
    const result = backendStartupStatusSchema.safeParse(message)
    const next = result.success && result.data.attemptId === attemptId ? result.data : undefined
    // A valid later stage protects the child even when a failure already owns the diagnostics.
    if (
      next &&
      (next.kind === 'ready' || (next.stage !== 'bootstrap' && next.stage !== 'credentials'))
    )
      credentialsCompleted = true
    if (invalidRecoveryStatus) return
    if (windowsLiveProofAttempt) {
      const challenge = readWindowsRecoveryChallenge(message, attemptId)
      if (challenge) {
        if (typeof challenge === 'string') rejectRecoveryMessage(challenge)
        return
      }
    }
    if (next) {
      if (
        status?.kind === 'failed' &&
        (!windowsLiveProofAttempt ||
          isTerminalCredentialFailure(status) ||
          !isTerminalCredentialFailure(next))
      )
        return
      if (next.stage === 'credentials' && next.kind === 'progress' && !credentialWaitGranted) {
        credentialWaitGranted = true
        // Grant once; repeated status messages cannot keep startup alive indefinitely.
        if (options.timeoutMs === undefined)
          deadline = Math.max(deadline, Date.now() + CREDENTIAL_AUTHORIZATION_TIMEOUT_MS + 60_000)
      }
      if (next.kind === 'failed') stopProof?.()
      publishStatus(next)
    } else if (
      windowsLiveProofAttempt &&
      message !== null &&
      typeof message === 'object' &&
      ('stage' in message ||
        ('kind' in message &&
          (message.kind === 'progress' || message.kind === 'failed' || message.kind === 'ready')))
    ) {
      rejectRecoveryMessage('invalid-response')
    }
  }
  const onError = (error: Error): void => {
    failure = error
  }
  let capture: Awaited<ReturnType<typeof startLaunchLogReader>> | undefined
  try {
    options.signal?.throwIfAborted()
    if (!windowsLiveProofAttempt) await options.beforeLaunch?.()
    options.signal?.throwIfAborted()
    capture = await startLaunchLogReader(options.command, file.fd, {
      entryPath: options.entry,
      packaged: options.packaged,
      serviceLauncher: options.serviceLauncher
    })
    options.signal?.throwIfAborted()
    if (windowsLiveProofAttempt) await options.beforeLaunch?.()
    options.signal?.throwIfAborted()
    child = spawn(
      options.serviceLauncher ?? options.command,
      [
        ...(options.serviceLauncher ? [options.command] : []),
        options.entry,
        ...(!options.packaged ? ['--development'] : []),
        ...(options.args ?? []),
        '--desktop',
        '--serve'
      ],
      {
        env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', capture.input, capture.input, 'ipc', capture.control]
      }
    )
    // Spawn errors can fire before the asynchronous descriptor close settles.
    child.on('error', onError)
    child.on('message', onMessage)
    options.onSpawn?.(child)
    if (options.windowsRecoveryProof) {
      stopProof = serveWindowsRecoveryProof(
        child,
        attemptId,
        options.windowsRecoveryProof,
        (diagnostic) => {
          // Keep a terminal owner failure even if the child misses the reply.
          const next = localProofFailure(diagnostic)
          if (isTerminalCredentialFailure(next)) publishStatus(next)
        }
      )
      options.signal?.addEventListener('abort', stopProof, { once: true })
      if (options.signal?.aborted) stopProof()
    }
  } catch (error) {
    if (credentialInventoryPath) await removeCredentialInventory(credentialInventoryPath)
    throw error
  } finally {
    capture?.input.destroy()
    capture?.control.destroy()
    await file.close()
  }
  child.unref()
  child.channel?.unref()
  const childExited = (): boolean => child.exitCode !== null || child.signalCode !== null
  try {
    while (true) {
      options.signal?.throwIfAborted()
      const credentialFailed =
        status?.code === 'credential-unavailable' ||
        ((childExited() || failure !== undefined) &&
          failureStatus()?.code === 'credential-unavailable')
      if (rejectedProof()) throw rejectedProofError()
      if (failure) throw failure
      if (Date.now() >= deadline) break
      if (child.exitCode === 75 && !credentialFailed) {
        // RuntimeOwnershipConflict: another process holds the data directory. Wait for it to either
        // publish a usable endpoint or release the lock, then spawn once more instead of idling.
        const lockHeld = options.terminationDeps?.lockHeld ?? defaultLegacyTerminationDeps.lockHeld
        const releaseDeadline = windowsLiveProofAttempt
          ? Math.min(deadline, Date.now() + wait.waitMs)
          : Date.now() + wait.waitMs
        while (Date.now() < releaseDeadline) {
          options.signal?.throwIfAborted()
          const endpoint = await discoverOrWaitForStop(options.configRoot, options.version, wait)
          if (endpoint) return { endpoint }
          if (!lockHeld(options.configRoot)) break
          await delay(100, undefined, { signal: options.signal })
        }
        const attempt = options.respawnAttempt ?? 0
        if (
          lockHeld(options.configRoot) ||
          attempt >= MAX_OWNERSHIP_RESPAWNS ||
          options.allowOwnershipRespawn === false
        )
          throw new DesktopBackendStartupError(
            `The data folder is still owned by another process (exit 75). See ${logs}.`,
            status?.stage ?? 'bootstrap',
            true,
            logs,
            status
          )
        if (options.credentialInventory !== undefined)
          throw new DesktopBackendStartupError(
            'Credential inventory cannot be reused after an ownership conflict; restart the desktop for a fresh snapshot.',
            status?.stage ?? 'bootstrap',
            true,
            logs,
            status
          )
        if (windowsLiveProofAttempt && Date.now() >= deadline) break
        return startOrAttachDesktopBackend({ ...options, respawnAttempt: attempt + 1 })
      }
      if (childExited())
        throw new DesktopBackendStartupError(
          `Node backend exited during startup (${child.signalCode ?? child.exitCode}). See ${logs}.`,
          status?.stage ?? 'bootstrap',
          true,
          logs,
          failureStatus(),
          windowsLiveProofAttempt
        )
      if (!credentialFailed) {
        const endpoint = await discoverOrWaitForStop(options.configRoot, options.version, wait)
        if (
          endpoint &&
          status?.kind !== 'failed' &&
          (!windowsLiveProofAttempt || Date.now() < deadline)
        )
          return { endpoint, startedProcess: child }
      }
      await delay(Math.min(100, Math.max(0, deadline - Date.now())), undefined, {
        signal: options.signal
      })
    }
    throw new DesktopBackendStartupError(
      `Node backend startup timed out. See ${logs}. A surviving server is not terminated automatically.`,
      status?.stage ?? 'bootstrap',
      false,
      logs,
      failureStatus(),
      windowsLiveProofAttempt
    )
  } catch (error) {
    const canReapStartupChild = (): boolean =>
      child.pid !== undefined &&
      !childExited() &&
      !credentialsCompleted &&
      (rejectedProof() ||
        (status?.stage === 'credentials' &&
          (options.signal?.aborted ||
            (!failure && error instanceof DesktopBackendStartupError && !error.canRetry))))
    if (canReapStartupChild()) {
      // A blocked credential helper must not outlive an abandoned launch attempt.
      const { terminateProcessTree } = await import('./process-tree.js')
      // The child can reach storage and become independently usable while the import settles.
      if (canReapStartupChild()) {
        const proofError = rejectedProof() ? rejectedProofError() : undefined
        const stopped = await terminateProcessTree(child, 'SIGKILL')
        const terminalProofError = rejectedProof() ? rejectedProofError() : proofError
        if (terminalProofError) {
          if (!childExited()) await waitForFailedProofChildExit(child)
          throw terminalProofError
        }
        if (
          stopped.reaped &&
          (!windowsLiveProofAttempt || childExited()) &&
          error instanceof DesktopBackendStartupError
        )
          throw new DesktopBackendStartupError(
            `Node backend startup timed out. See ${logs}.`,
            error.stage,
            true,
            logs,
            failureStatus(),
            windowsLiveProofAttempt
          )
      }
    }
    if (rejectedProof()) throw rejectedProofError()
    throw error
  } finally {
    if (stopProof) options.signal?.removeEventListener('abort', stopProof)
    stopProof?.()
    child.off('message', onMessage)
    if (child.connected) child.disconnect()
    child.off('error', onError)
    if (credentialInventoryPath) await removeCredentialInventory(credentialInventoryPath)
  }
}
