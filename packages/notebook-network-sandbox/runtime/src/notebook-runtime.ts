import { NETWORK_APPROVAL_REQUIRED, NETWORK_POLICY_BLOCKED } from './gateway/recovery-context.js'
import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'

import {
  createLocalCertificateAuthority,
  createClientTrustBundle,
  clientTrustEnvironment,
  type LocalCertificateAuthority
} from './gateway/local-ca.js'

import { DestinationPolicy, type TrustedPrivateDestination } from './gateway/address-policy.js'
import {
  CommandGateway,
  type GatewayDecision,
  type ParentProxySettings
} from './gateway/command-gateway.js'
import { ViolationLog } from './gateway/violation-log.js'
import { checkLinuxTools, linuxLaunch } from './platform/linux-isolation.js'
import { macosLaunch } from './platform/macos-isolation.js'
import { wsl2Launch } from './platform/wsl2-isolation.js'
import {
  checkWindowsAppContainer,
  isWindowsProtectionConfigured as isWindowsProtectionConfiguredImpl,
  installWindowsAppContainer,
  setWindowsRuntimeAccess as setWindowsRuntimeAccessImpl,
  getWindowsRuntimeAccess as getWindowsRuntimeAccessImpl,
  preflightWindowsFilesystem as preflightWindowsFilesystemImpl,
  readAppContainerStatus,
  removeWindowsAppContainer,
  windowsLaunch,
  windowsSupervisedLaunch,
  windowsStandardLaunch,
  type WindowsAclPreflightRequest,
  type WindowsAclPreflightResult,
  type WindowsShell,
  type WindowsRuntimeVerification
} from './platform/windows-appcontainer.js'
import {
  hiddenByFilesystemLayout,
  normalizeFilesystemLayout,
  type FilesystemLayout,
  type FilesystemLayoutInput
} from './platform/filesystem-layout.js'

type SandboxDependencyCheck = Readonly<{ warnings: string[]; errors: string[] }>

type NetworkRuntimeConfig = Readonly<{
  mode?: 'relaxed' | 'strict'
  strictWhitelist?: readonly import('../../src/network-address.js').StrictNetworkRule[]
  trustedPrivateDestinations?: readonly TrustedPrivateDestination[]
  allowedDomains: readonly string[]
  askDomains?: readonly string[]
  deniedDomains: readonly string[]
  deniedDomainReasons?: Readonly<Record<string, string>>
  parentProxy?: Readonly<{ http?: string; https?: string; noProxy?: string }>
  trustedCaCertificates?: readonly string[]
  installationId: string
  windowsHostPath: string
  windowsOwnershipRoot: string
}>

type NetworkAskCallback = (request: {
  protocol?: 'http' | 'https'
  addresses?: readonly string[]
  reason?: string
  policyAllowed?: boolean
  host: string
  port: number
  commandId?: string
  purpose?: 'probe' | 'block'
  canResume?: () => boolean
}) => Promise<boolean>

type NotebookSandboxTarget =
  | Readonly<{ kind: 'native' }>
  | Readonly<{
      kind: 'wsl2'
      profileId: string
      distro: string
      user: string
    }>

type SandboxCleanupResult = Readonly<{
  processesTerminated: boolean
  processState?: SandboxProcessState
  networkClosed: boolean
  temporaryResourcesRemoved: boolean
  /** Omitted means blocked; never substitutes for complete process cleanup. */
  admission?: 'blocked' | 'independent-command-allowed'
}>

type SandboxProcessOutcome = Readonly<{
  processesTerminated: boolean
  processState?: SandboxProcessState
}>

type SandboxProcessState = 'never-started' | 'started-and-reaped' | 'termination-unknown'

const processStateForOutcome = (outcome: SandboxProcessOutcome): SandboxProcessState =>
  outcome.processState ??
  (outcome.processesTerminated ? 'started-and-reaped' : 'termination-unknown')

type SandboxCleanupReason = 'exit' | 'cancel' | 'timeout' | 'spawn-failed'

const cleanupComplete = (result: SandboxCleanupResult): boolean =>
  result.processesTerminated && result.networkClosed && result.temporaryResourcesRemoved

type NetworkWrapRequest = Readonly<{
  target?: NotebookSandboxTarget
  windowsProcessKind?: 'shell' | 'kernel'
  command: string
  executable?: string
  args?: readonly string[]
  electronAsNode?: boolean
  commandId: string
  shell?: string | WindowsShell
  cwd: string
  env: NodeJS.ProcessEnv
  pathEnvironment?: NodeJS.ProcessEnv
  localRpcSocketPath?: string
  inheritedFileDescriptorCount?: number
  superviseProcessTree?: boolean
  windowsShellControlPipe?: string
  windowsProtectionRequired?: boolean
  /** A durable grant used for admission must still be authorized at launch. */
  windowsRuntimeAccessRequired?: boolean
  filesystem: FilesystemLayoutInput
  signal?: AbortSignal
}>

type RuntimeContext = {
  windowsShell?: boolean
  appContainerTrustFile?: boolean
  filesystem: FilesystemLayout
  gateway?: CommandGateway
  releasePlatform?: (reason: SandboxCleanupReason) => Promise<boolean | void | SandboxCleanupResult>
  releaseProcessTreeProof?: () => Promise<void>
  platformOwnsProcesses?: boolean
  independentCommandAdmission?: boolean
  executionActive: boolean
  epoch: number
  certificateAuthority?: LocalCertificateAuthority
  trustBundle?: Awaited<ReturnType<typeof createClientTrustBundle>>
}

let runtimeConfig: NetworkRuntimeConfig | undefined
let approval: NetworkAskCallback | undefined
let destinationPolicy: DestinationPolicy | undefined
let windowsProtectedGatewayPort: number | undefined
const commandContexts = new Map<string, RuntimeContext>()
const finishing = new Map<Promise<unknown>, RuntimeContext>()
const violations = new ViolationLog()
// Settings mutations and the final spawn check run in this owner process. A revision change
// invalidates prepared R launches, including a cancelled/failed mutation (the state may have changed).
let windowsProtectionRevision = 0
let windowsProtectionMutations = 0
const mutateWindowsProtection = async <T>(operation: () => Promise<T>): Promise<T> => {
  windowsProtectionRevision += 1
  windowsProtectionMutations += 1
  try {
    return await operation()
  } finally {
    windowsProtectionMutations -= 1
    windowsProtectionRevision += 1
  }
}

const parentSettings = (config: NetworkRuntimeConfig): ParentProxySettings | undefined => {
  if (!config.parentProxy && !config.trustedCaCertificates?.length) return undefined
  return {
    ...config.parentProxy,
    ...(config.trustedCaCertificates?.length
      ? {
          get trustedCaCertificates() {
            return runtimeConfig?.trustedCaCertificates
          }
        }
      : {})
  }
}

const buildPolicy = (config: NetworkRuntimeConfig): DestinationPolicy =>
  new DestinationPolicy({
    mode: config.mode,
    strictWhitelist: config.strictWhitelist,
    trustedPrivateDestinations: config.trustedPrivateDestinations,
    allowedDomains: config.allowedDomains,
    askDomains: config.askDomains,
    deniedDomains: config.deniedDomains,
    ...(config.deniedDomainReasons ? { deniedDomainReasons: config.deniedDomainReasons } : {})
  })

const decide = async (
  commandId: string,
  host: string,
  port: number,
  purpose: 'probe' | 'block' = 'block',
  connectionAlive?: () => boolean,
  protocol: 'http' | 'https' = 'https'
): Promise<GatewayDecision> => {
  const context = commandContexts.get(commandId)
  const epoch = context?.epoch
  const current = (): boolean =>
    commandContexts.get(commandId) === context && context?.epoch === epoch
  const expired: GatewayDecision = {
    allowed: false,
    message:
      'OPEN_SCIENCE_NETWORK_POLICY_BLOCKED: Execution context expired. Start a new Notebook execution if still needed; domain approval cannot revive a stale connection.'
  }
  const policy = destinationPolicy
  if (!policy) {
    violations.record(commandId, `deny network-outbound ${host}:${port} (policy unavailable)`)
    return { allowed: false, message: NETWORK_POLICY_BLOCKED }
  }
  const verdict = await policy.inspect(host, port, protocol)
  if (!current()) return expired
  if (verdict.kind === 'allow' && !verdict.addresses)
    return { allowed: true, address: verdict.address }
  if (verdict.kind === 'deny') {
    violations.record(commandId, `deny network-outbound ${host}:${port} (${verdict.reason})`)
    return {
      allowed: false,
      message: verdict.configurable ? NETWORK_APPROVAL_REQUIRED : NETWORK_POLICY_BLOCKED
    }
  }
  let allowed = false
  try {
    allowed =
      (await approval?.({
        protocol,
        host: verdict.host ?? host,
        ...(verdict.addresses
          ? {
              addresses: verdict.addresses,
              policyAllowed: verdict.kind === 'allow',
              reason: verdict.kind === 'ask' ? verdict.reason : undefined
            }
          : {}),
        port,
        commandId,
        purpose,
        canResume: () => current() && (connectionAlive?.() ?? true)
      })) === true
  } catch {
    allowed = false
  }
  if (!current()) return expired
  if (allowed) return { allowed: true, address: verdict.address }
  if (purpose === 'probe')
    return {
      allowed: false,
      source: verdict.kind === 'ask' ? verdict.source : 'explicit',
      address: verdict.address
    }
  violations.record(commandId, `deny network-outbound ${host}:${port} (not approved)`)
  return {
    allowed: false,
    message: NETWORK_APPROVAL_REQUIRED
  }
}

const refreshWindowsProtection = async (): Promise<SandboxDependencyCheck> => {
  const config = runtimeConfig
  if (!config || process.platform !== 'win32') {
    windowsProtectedGatewayPort = undefined
    return { warnings: [], errors: [] }
  }
  // A rejected verification must not retain the previous successful gateway proof.
  windowsProtectedGatewayPort = undefined
  const check = await checkWindowsAppContainer(
    config.windowsHostPath,
    config.installationId,
    config.windowsOwnershipRoot
  )
  if (check.errors.length > 0) return check
  const status = await readAppContainerStatus(
    config.windowsHostPath,
    config.installationId,
    config.windowsOwnershipRoot
  )
  windowsProtectedGatewayPort = status.gatewayPort ?? undefined
  return check
}

const initialize = async (config: NetworkRuntimeConfig, ask: NetworkAskCallback): Promise<void> => {
  if (runtimeConfig) throw new Error('Notebook process runtime is already initialized.')
  runtimeConfig = config
  approval = ask
  destinationPolicy = buildPolicy(config)
  // Windows standard mode can initialize without verified protection. Status retains the error,
  // and a protected launch must recheck successfully before it can use the protected gateway.
  await refreshWindowsProtection().catch(() => undefined)
}

const wrap = async (
  request: NetworkWrapRequest
): Promise<{
  argv: string[]
  env: NodeJS.ProcessEnv
  processTreeProof?: Readonly<{
    path: string
    token: string
    requestPath: string
  }>
  restrictFolderWrites?: (path: string) => Promise<boolean>
  confirmProcessTreeTermination?: () => Promise<boolean>
  requestProcessTreeTermination?: () => Promise<boolean>
  confirmProcessState?: () => Promise<SandboxProcessState>
  beginSpawn?: () => Readonly<{ started: () => void; notStarted: () => void }>
  memoryProbe?: import('./platform/wsl2-isolation.js').Wsl2Launch['memoryProbe']
}> => {
  if (finishing.size > 0) {
    // Windows Jobs and gateway credentials belong to one command, even on a shared listener.
    const pending = [...finishing]
      .filter(([, context]) => !(request.windowsProcessKind === 'kernel' && context.windowsShell))
      .map(([task]) => task)
    await Promise.allSettled(pending)
  }
  const config = runtimeConfig
  if (!config) throw new Error('Notebook process runtime is not initialized.')
  const target = request.target ?? { kind: 'native' }
  const filesystem = normalizeFilesystemLayout({
    ...request.filesystem,
    ...((process.platform === 'darwin' || process.platform === 'linux') &&
    !request.filesystem.privateRoot
      ? { privateRoot: homedir() }
      : {})
  })
  const credentials = {
    username: `notebook-${request.commandId}`,
    password: randomBytes(32).toString('base64url')
  }
  if (target.kind === 'wsl2') {
    if (process.platform !== 'win32') {
      throw new Error('Notebook WSL2 sandbox target requires a Windows host.')
    }
    const gateway = await CommandGateway.open({
      decide: (host, port, purpose, canResume, protocol) =>
        decide(request.commandId, host, port, purpose, canResume, protocol),
      credentials,
      ...(request.localRpcSocketPath ? { localRpcSocketPath: request.localRpcSocketPath } : {}),
      parentProxy: parentSettings(config)
    })
    try {
      const launch = await wsl2Launch({
        target,
        command: request.command,
        cwd: request.cwd,
        env: request.env,
        ...(request.pathEnvironment ? { pathEnvironment: request.pathEnvironment } : {}),
        filesystem,
        gatewayPort: gateway.port,
        gatewayCredentials: credentials,
        onCleanupReady: (releasePlatform) => {
          commandContexts.set(request.commandId, {
            filesystem,
            gateway,
            releasePlatform,
            platformOwnsProcesses: true,
            executionActive: false,
            epoch: 0
          })
        },
        ...(request.signal ? { signal: request.signal } : {})
      })
      commandContexts.set(request.commandId, {
        filesystem,
        gateway,
        releasePlatform: launch.release,
        platformOwnsProcesses: true,
        executionActive: false,
        epoch: 0
      })
      return {
        argv: launch.argv,
        env: launch.env,
        beginSpawn: launch.beginSpawn,
        memoryProbe: launch.memoryProbe
      }
    } catch (error) {
      if (commandContexts.has(request.commandId)) {
        const cleanup = await cleanupAfterCommand(request.commandId, 'spawn-failed', {
          processesTerminated: true,
          processState: 'never-started'
        })
        if (!cleanupComplete(cleanup)) {
          throw new Error(
            'SHELL_CLEANUP_INCOMPLETE: WSL2 shell preparation cleanup could not be verified.',
            { cause: error }
          )
        }
      } else {
        await gateway.close()
      }
      throw error
    }
  }
  let certificateAuthority: LocalCertificateAuthority | undefined
  let trustBundle: Awaited<ReturnType<typeof createClientTrustBundle>> | undefined
  try {
    certificateAuthority = await createLocalCertificateAuthority()
    trustBundle = await createClientTrustBundle(
      config.trustedCaCertificates,
      certificateAuthority.certificatePem
    )
  } catch {
    certificateAuthority?.dispose()
    certificateAuthority = undefined
    // Missing inspection material preserves the existing target-approval path.
  }
  const env = { ...request.env, ...(trustBundle ? clientTrustEnvironment(trustBundle.path) : {}) }
  let gateway: CommandGateway | undefined
  const context: RuntimeContext = {
    windowsShell: request.windowsProcessKind === 'shell',
    filesystem,
    executionActive: false,
    epoch: 0,
    certificateAuthority,
    trustBundle
  }
  commandContexts.set(request.commandId, context)
  try {
    const filesystem = normalizeFilesystemLayout({
      ...request.filesystem,
      readOnlyRoots: [
        ...request.filesystem.readOnlyRoots,
        ...(trustBundle ? [trustBundle.path] : [])
      ],
      deniedWriteRoots: [
        ...request.filesystem.deniedWriteRoots,
        ...(trustBundle ? [trustBundle.path] : [])
      ],
      ...((process.platform === 'darwin' || process.platform === 'linux') &&
      !request.filesystem.privateRoot
        ? { privateRoot: homedir() }
        : {})
    })
    const credentials = {
      username: `notebook-${request.commandId}`,
      password: randomBytes(32).toString('base64url')
    }
    if (process.platform === 'win32' && config.windowsOwnershipRoot) {
      await mkdir(config.windowsOwnershipRoot, { recursive: true, mode: 0o700 })
    }
    let assertWindowsSpawnAdmission: (() => void) | undefined
    let windowsGatewayPort = windowsProtectedGatewayPort
    if (process.platform === 'win32' && request.windowsProtectionRequired !== undefined) {
      if (!request.executable) throw new Error('R admission requires an exact executable.')
      const revision = windowsProtectionRevision
      assertWindowsSpawnAdmission = () => {
        request.signal?.throwIfAborted()
        if (commandContexts.get(request.commandId) !== context) {
          throw new Error('R startup preparation was released before process creation.')
        }
        if (windowsProtectionMutations > 0 || windowsProtectionRevision !== revision) {
          throw new Error('Windows protection changed before R startup. Retry the Notebook cell.')
        }
      }
      assertWindowsSpawnAdmission()
      // Recheck journals/receipts and the admitted mode before selecting a launcher. Never turn
      // a protected R admission into an uncontained process when setup changes or breaks.
      const access = await getWindowsRuntimeAccessImpl(
        config.windowsHostPath,
        config.installationId,
        config.windowsOwnershipRoot,
        request.executable
      )
      if (request.windowsRuntimeAccessRequired && !access.authorized) {
        throw new Error(
          'R runtime access changed before startup. Authorize and verify R access again.'
        )
      }
      const configured = await isWindowsProtectionConfigured(config)
      if (configured !== request.windowsProtectionRequired) {
        throw new Error('Windows protection changed before R startup. Retry the Notebook cell.')
      }
      if (request.windowsProtectionRequired) {
        const check = await refreshWindowsProtection()
        windowsGatewayPort = windowsProtectedGatewayPort
        if (check.errors.length > 0 || !windowsGatewayPort) {
          throw new Error('Windows protected mode is not ready for R: ' + check.errors.join('; '))
        }
      } else {
        windowsGatewayPort = undefined
      }
    }
    gateway = await CommandGateway.open({
      decide: (host, port, purpose, canResume, protocol) =>
        decide(request.commandId, host, port, purpose, canResume, protocol),
      ...(certificateAuthority
        ? {
            inspection: {
              certificate: certificateAuthority.getSecureContext,
              isExecutionActive: () => context?.executionActive === true,
              get trustedCaCertificates() {
                return runtimeConfig?.trustedCaCertificates
              }
            }
          }
        : {}),
      credentials,
      ...(request.localRpcSocketPath ? { localRpcSocketPath: request.localRpcSocketPath } : {}),
      parentProxy: parentSettings(config),
      ...(windowsGatewayPort ? { sharedPort: windowsGatewayPort } : {})
    })
    context.filesystem = filesystem
    context.gateway = gateway
    if (process.platform === 'darwin') {
      const launch = macosLaunch({
        command: request.command,
        shell: typeof request.shell === 'string' ? request.shell : '/bin/bash',
        gatewayPort: gateway.port,
        gatewayCredentials: credentials,
        env,
        ...(request.localRpcSocketPath ? { localRpcSocketPath: request.localRpcSocketPath } : {}),
        ...(request.inheritedFileDescriptorCount
          ? { inheritedFileDescriptorCount: request.inheritedFileDescriptorCount }
          : {}),
        filesystem
      })
      context.independentCommandAdmission = true
      return launch
    }
    if (process.platform === 'linux') {
      if (typeof request.shell === 'object') {
        throw new Error('Structured shell selection is only supported on Windows.')
      }
      const launch = await linuxLaunch({
        command: request.command,
        shell: request.shell ?? '/bin/bash',
        cwd: request.cwd,
        gatewayPort: gateway.port,
        gatewayCredentials: credentials,
        env,
        ...(request.localRpcSocketPath ? { localRpcSocketPath: request.localRpcSocketPath } : {}),
        ...(request.inheritedFileDescriptorCount
          ? { inheritedFileDescriptorCount: request.inheritedFileDescriptorCount }
          : {}),
        filesystem
      })
      context.releasePlatform = launch.release
      return { argv: launch.argv, env: launch.env }
    }
    if (process.platform === 'win32') {
      assertWindowsSpawnAdmission?.()
      const spawnAdmission = assertWindowsSpawnAdmission
        ? {
            beginSpawn: () => {
              assertWindowsSpawnAdmission()
              return { started: () => undefined, notStarted: () => undefined }
            }
          }
        : {}
      const launchRequest = {
        command: request.command,
        ...(request.electronAsNode ? { electronAsNode: true } : {}),
        ...(request.windowsShellControlPipe
          ? { windowsShellControlPipe: request.windowsShellControlPipe }
          : {}),
        ...(request.executable ? { executable: request.executable, args: request.args ?? [] } : {}),
        ...(request.shell ? { shell: request.shell } : {}),
        gatewayPort: gateway.port,
        gatewayCredentials: credentials,
        env,
        ...(request.localRpcSocketPath ? { localRpcSocketPath: request.localRpcSocketPath } : {})
      }
      // Standard mode has no AppContainer, but opted-in process trees still need reliable
      // process-tree ownership so a normal leader exit cannot poison the next cleanup attempt.
      if (!windowsGatewayPort && request.superviseProcessTree) {
        const launch = windowsSupervisedLaunch({
          ...launchRequest,
          cwd: request.cwd,
          hostPath: config.windowsHostPath,
          ownershipRoot: config.windowsOwnershipRoot
        })
        context.releaseProcessTreeProof = launch.releaseProcessTreeProof
        return {
          ...launch,
          ...spawnAdmission
        }
      }
      if (!windowsGatewayPort) return { ...windowsStandardLaunch(launchRequest), ...spawnAdmission }
      const launch = windowsLaunch({
        ...launchRequest,
        cwd: request.cwd,
        filesystem,
        hostPath: config.windowsHostPath,
        installationId: config.installationId,
        ownershipRoot: config.windowsOwnershipRoot
      })
      context.appContainerTrustFile = Boolean(trustBundle)
      context.releaseProcessTreeProof = launch.releaseProcessTreeProof
      return {
        ...launch,
        ...spawnAdmission
      }
    }
    throw new Error(`Notebook process sandbox does not support ${process.platform}.`)
  } catch (error) {
    const cleanup = await cleanupAfterCommand(request.commandId, 'spawn-failed', {
      processesTerminated: true,
      processState: 'never-started'
    })
    if (!cleanupComplete(cleanup)) {
      throw new Error(
        'SHELL_CLEANUP_INCOMPLETE: Notebook preparation cleanup could not be verified.',
        {
          cause: error
        }
      )
    }
    throw error
  }
}

const closeContext = async (
  context: RuntimeContext,
  reason: SandboxCleanupReason,
  processOutcome: SandboxProcessOutcome
): Promise<SandboxCleanupResult> => {
  context.executionActive = false
  context.epoch += 1
  context.certificateAuthority?.dispose()
  // The native owner rebuilds ACLs for every active lease on each launch. Removing a
  // live Shell's read-only trust file would break that rebuild for unrelated kernels.
  const retainTrustFile =
    context.windowsShell &&
    context.appContainerTrustFile &&
    processStateForOutcome(processOutcome) === 'termination-unknown'
  const [network, temporaryResources, trustBundle] = await Promise.allSettled([
    context.gateway?.close(),
    context.releasePlatform?.(reason),
    retainTrustFile ? undefined : context.trustBundle?.cleanup()
  ])
  const platformResult =
    temporaryResources.status === 'fulfilled' ? temporaryResources.value : false
  const platformCleanup =
    typeof platformResult === 'object'
      ? platformResult
      : {
          processesTerminated: platformResult !== false,
          networkClosed: platformResult !== false,
          temporaryResourcesRemoved: platformResult !== false
        }
  const processState =
    platformCleanup.processState ??
    processOutcome.processState ??
    (context.platformOwnsProcesses && platformCleanup.processesTerminated
      ? 'started-and-reaped'
      : context.releaseProcessTreeProof && processOutcome.processesTerminated
        ? 'started-and-reaped'
        : undefined)
  const [processTreeProof] = await Promise.allSettled([
    processState !== 'termination-unknown' ? context.releaseProcessTreeProof?.() : undefined
  ])
  const callerProcessesTerminated = processStateForOutcome(processOutcome) !== 'termination-unknown'
  const processesTerminated = context.platformOwnsProcesses
    ? platformCleanup.processesTerminated
    : platformCleanup.processesTerminated && callerProcessesTerminated
  return {
    processesTerminated,
    ...(processState !== undefined ? { processState } : {}),
    networkClosed: network.status === 'fulfilled' && platformCleanup.networkClosed,
    temporaryResourcesRemoved:
      !retainTrustFile &&
      platformCleanup.temporaryResourcesRemoved &&
      trustBundle.status === 'fulfilled' &&
      processTreeProof.status === 'fulfilled',
    ...(context.independentCommandAdmission &&
    network.status === 'fulfilled' &&
    platformCleanup.networkClosed &&
    platformCleanup.temporaryResourcesRemoved &&
    trustBundle.status === 'fulfilled' &&
    processTreeProof.status === 'fulfilled'
      ? { admission: 'independent-command-allowed' as const }
      : {})
  }
}

const cleanupAfterCommand = async (
  commandId: string,
  reason: SandboxCleanupReason,
  processOutcome: SandboxProcessOutcome
): Promise<SandboxCleanupResult> => {
  const context = commandContexts.get(commandId)
  if (!context) {
    return {
      processesTerminated: processStateForOutcome(processOutcome) !== 'termination-unknown',
      networkClosed: true,
      temporaryResourcesRemoved: true,
      ...(processOutcome.processState ? { processState: processOutcome.processState } : {})
    }
  }
  const task = closeContext(context, reason, processOutcome)
    .then((result) => {
      if (cleanupComplete(result)) {
        commandContexts.delete(commandId)
        violations.forget(commandId)
      }
      return result
    })
    .finally(() => finishing.delete(task))
  finishing.set(task, context)
  return task
}

const resetCommandConnections = (commandId: string): void => {
  const context = commandContexts.get(commandId)
  if (!context) return
  context.epoch += 1
  context.gateway?.resetConnections()
}

const updateConfig = (config: NetworkRuntimeConfig): void => {
  if (!runtimeConfig) throw new Error('Notebook process runtime is not initialized.')
  runtimeConfig = config
  destinationPolicy = buildPolicy(config)
  const nextParent = parentSettings(config)
  for (const context of commandContexts.values()) {
    context.epoch += 1
    context.gateway?.updateParentProxy(nextParent)
    context.gateway?.resetConnections()
  }
}

const reset = async (): Promise<void> => {
  const active = [...commandContexts.entries()]
  await Promise.all([
    ...finishing.keys(),
    ...active.map(([id, context]) =>
      closeContext(context, 'cancel', { processesTerminated: false }).then((result) => {
        const complete = context.platformOwnsProcesses
          ? cleanupComplete(result)
          : result.networkClosed && result.temporaryResourcesRemoved
        if (!complete) return
        commandContexts.delete(id)
        violations.forget(id)
      })
    )
  ])
  finishing.clear()
  if (commandContexts.size > 0) {
    throw new Error('Notebook process runtime cleanup was incomplete.')
  }
  violations.clear()
  runtimeConfig = undefined
  approval = undefined
  destinationPolicy = undefined
  windowsProtectedGatewayPort = undefined
}

const statusForPlatform = async (
  platform: NodeJS.Platform,
  config: NetworkRuntimeConfig
): Promise<SandboxDependencyCheck> => {
  if (platform === 'darwin') {
    try {
      await access('/usr/bin/sandbox-exec', constants.X_OK)
      return { warnings: [], errors: [] }
    } catch {
      return { warnings: [], errors: ['macOS Seatbelt runner is unavailable'] }
    }
  }
  if (platform === 'linux') return checkLinuxTools()
  if (platform === 'win32')
    return checkWindowsAppContainer(
      config.windowsHostPath,
      config.installationId,
      config.windowsOwnershipRoot
    )
  return { warnings: [], errors: [`Unsupported platform: ${platform}`] }
}

const installWindows = (config: NetworkRuntimeConfig): Promise<{ cancelled: boolean }> =>
  mutateWindowsProtection(() =>
    installWindowsAppContainer(
      config.windowsHostPath,
      config.installationId,
      config.windowsOwnershipRoot
    )
  )

const removeWindows = (config: NetworkRuntimeConfig): Promise<{ cancelled: boolean }> =>
  mutateWindowsProtection(() =>
    removeWindowsAppContainer(
      config.windowsHostPath,
      config.installationId,
      config.windowsOwnershipRoot
    )
  )

const isWindowsProtectionConfigured = (config: NetworkRuntimeConfig): Promise<boolean> =>
  isWindowsProtectionConfiguredImpl(
    config.windowsHostPath,
    config.installationId,
    config.windowsOwnershipRoot
  )

const getWindowsRuntimeAccess = (
  config: NetworkRuntimeConfig,
  executable: string
): Promise<{ authorized: boolean; registered: boolean }> =>
  getWindowsRuntimeAccessImpl(
    config.windowsHostPath,
    config.installationId,
    config.windowsOwnershipRoot,
    executable
  )

const setWindowsRuntimeAccess = (
  config: NetworkRuntimeConfig,
  executable: string,
  authorized: boolean,
  verification?: WindowsRuntimeVerification
): Promise<{ cancelled: boolean }> =>
  mutateWindowsProtection(() =>
    setWindowsRuntimeAccessImpl(
      config.windowsHostPath,
      config.installationId,
      config.windowsOwnershipRoot,
      executable,
      authorized,
      verification
    )
  )

const preflightWindowsFilesystem = (
  config: NetworkRuntimeConfig,
  request: WindowsAclPreflightRequest,
  signal?: AbortSignal
): Promise<WindowsAclPreflightResult> =>
  preflightWindowsFilesystemImpl(
    config.windowsHostPath,
    config.installationId,
    config.windowsOwnershipRoot,
    request,
    signal
  )

const NotebookNetworkRuntime = {
  initialize,
  wrap,
  updateConfig,
  annotateStderr: (commandId: string, stderr: string, stdout?: string): string =>
    violations.attach(
      commandId,
      stderr,
      (path) => {
        const filesystem = commandContexts.get(commandId)?.filesystem
        return filesystem ? hiddenByFilesystemLayout(filesystem, path) : false
      },
      stdout
    ),
  setCommandExecutionActive: (commandId: string, active: boolean): void => {
    const context = commandContexts.get(commandId)
    if (!context) return
    context.epoch += 1
    context.executionActive = active
    context.gateway?.resetConnections()
  },
  resetCommandConnections,
  cleanupAfterCommand,
  refreshWindowsProtection,
  preflightWindowsFilesystem,
  reset
} as const

export {
  NotebookNetworkRuntime,
  installWindows,
  removeWindows,
  setWindowsRuntimeAccess,
  getWindowsRuntimeAccess,
  preflightWindowsFilesystem,
  isWindowsProtectionConfigured,
  statusForPlatform
}
export type {
  NetworkAskCallback,
  NetworkRuntimeConfig,
  NetworkWrapRequest,
  SandboxDependencyCheck,
  WindowsShell,
  WindowsAclPreflightRequest,
  WindowsAclPreflightResult,
  WindowsRuntimeVerification
}
