import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import { backendStartupStatusSchema } from './backend-startup'
import { createElectronCallerContext } from './caller-context'
import { ApplicationCallerLeaseRegistry } from './caller-lifecycle'

const f = vi.hoisted(() => ({
  initLogs: vi.fn(),
  resourceInit: vi.fn(),
  resourceStore: vi.fn(),
  resourceClose: vi.fn(async () => {}),
  acquireOwnership: vi.fn(),
  acquireBootstrapLease: vi.fn(() => ({ release: vi.fn() })),
  selectCredentialProfile:
    vi.fn<
      typeof import('./credential-identity/legacy-cli-profile').selectDefaultCliCredentialProfile
    >(),
  readCredentialCiphertexts: vi.fn((): Buffer[] => []),
  consumeCredentialInventory: vi.fn<() => Promise<Buffer[] | undefined>>(async () => undefined),
  prepareValidation: vi.fn(),
  windowsRecovery: false,
  requestProof: vi.fn(),
  recoveryInventory: vi.fn(),
  initializeKey: vi.fn(),
  stopIntent: vi.fn(),
  createLifetime: vi.fn(),
  startFirstConnectionTimeout: vi.fn(),
  lifetimeAdmission: undefined as (() => void) | undefined,
  startupFailure: false,
  storageFailure: undefined as Error | undefined,
  healthyCredentials: false,
  inventoryFailure: undefined as Error | undefined,
  credentialAccess: undefined as
    typeof import('./credential-identity/access').createCredentialAccess | undefined,
  releaseInstallation: vi.fn(),
  bindLaunchLogReader:
    vi.fn<typeof import('../../packages/open-science/launch-log.mjs').bindLaunchLogReader>(),
  writeExit: vi.fn(async () => {}),
  closeOwnership: vi.fn(async () => {}),
  closeNetwork: vi.fn(async () => {}),
  closeMainAgents: vi.fn(async () => {}),
  reapUpdateProcesses: vi.fn<(deadlineAt: number) => Promise<void>>(async () => {}),
  captureUpdateProcesses: vi.fn<() => (deadlineAt: number) => Promise<void>>(),
  configureMainAgents: vi.fn(async () => {}),
  constructMainAgents: vi.fn(),
  mainAgentOwnership: { recover: vi.fn(async () => {}), spawn: vi.fn() },
  disposeCipher: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  flushLogs: vi.fn(async () => ({ failed: false })),
  harnessHelper: false,
  spawn: vi.fn(() => ({ once: vi.fn(), unref: vi.fn() })),
  lifecycle: vi.fn<typeof import('./runtime-lifecycle').configureRuntimeLifecycle>(),
  startDesktop: vi.fn<typeof import('./desktop-runtime-transport').startDesktopRuntimeTransport>(),
  startControl: vi.fn<typeof import('./runtime-control').startRuntimeControl>(),
  createRuntime: vi.fn<typeof import('./core-runtime').createCoreRuntime>(),
  createWeb: vi.fn<typeof import('./web-service').createWebServiceController>(),
  verifyDatabase: vi.fn(async () => ({})),
  disconnectDatabase: vi.fn(async () => {}),
  unsubscribeLocale: vi.fn(),
  locale: {
    initialize: vi.fn(() => 'locale'),
    setPreference: vi.fn(() => 'updated-locale'),
    snapshot: vi.fn(() => 'locale-snapshot')
  },
  networkInfo: vi.fn(() => 'network-info'),
  connectivity: vi.fn(async () => 'connected'),
  desktop: {
    endpoint: { port: 44101 },
    close: vi.fn(async () => {}),
    isConnected: vi.fn(() => true),
    hasActiveDocuments: vi.fn(() => true),
    requestNative: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true)
  },
  control: { close: vi.fn(async () => {}) },
  createDesktopLifecycle:
    vi.fn<typeof import('./desktop-runtime-lifecycle').createDesktopRuntimeLifecycle>(),
  runtime: {
    abortQuitPreparation: vi.fn(),
    prepareForQuit: vi.fn(async () => 'completed'),
    dispose: vi.fn(async () => {}),
    abortDesktopUpdate: vi.fn(),
    bindRemoteAccess: vi.fn(),
    permissionApprovalPresence: { acquire: vi.fn(() => () => {}) },
    applicationCommands: {
      beginStopping: vi.fn(),
      desktop: {
        commandNames: vi.fn(() => ['sessions:list']),
        invoke: vi.fn<(...args: unknown[]) => Promise<string>>(async () => 'runtime-result')
      }
    }
  },
  web: { ensureStarted: vi.fn(async () => ({ port: 44100 })), dispose: vi.fn(async () => {}) },
  remote: {
    webAccess: {},
    attachWebController: vi.fn(),
    restore: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {})
  },
  desktopLifecycle: { request: vi.fn(async () => 'accepted'), disconnect: vi.fn(async () => {}) }
}))

vi.mock('./acp/main-agent-process-ownership', () => ({
  configureMainAgentProcessOwnership: f.configureMainAgents,
  closeMainAgentProcessOwnership: f.closeMainAgents
}))
vi.mock('./process-tree-windows', () => ({
  captureRuntimeWindowsProcessCleanup: f.captureUpdateProcesses
}))
vi.mock('./delegation/process-ownership', () => ({
  DelegatedProcessOwnership: class {
    constructor(configRoot: string, directoryName: string) {
      f.constructMainAgents(configRoot, directoryName)
    }
    recover = f.mainAgentOwnership.recover
    spawn = f.mainAgentOwnership.spawn
  }
}))
vi.mock('./node-fatal-errors', () => ({ installNodeFatalErrors: vi.fn() }))
vi.mock('./local-service-lifetime', () => ({
  LOCAL_SERVICE_STOP_BUDGET_MS: 20_000,
  LOCAL_SERVICE_STOP_ESCALATION_MS: 3_500,
  serviceStopDeadline: (deadlineAt?: number) =>
    Math.min(deadlineAt ?? Infinity, Date.now() + 20_000),
  createLocalServiceLifetime: async (options: {
    generation: string
    stop(reason: string): void
    onStoppingAdmission?(): void
  }) => {
    f.createLifetime(options)
    f.lifetimeAdmission = options.onStoppingAdmission
    let stopping = false
    return {
      snapshot: () => ({
        version: 1,
        generation: options.generation,
        explicit: false,
        stopping,
        apps: 1
      }),
      close: vi.fn(),
      startFirstConnectionTimeout: f.startFirstConnectionTimeout,
      stop: async (_force: boolean, reason = 'user-stop') => {
        f.stopIntent(reason)
        if (!stopping) {
          stopping = true
          options.stop(reason)
        }
      }
    }
  }
}))
vi.mock('./runtime-stop-confirmation', () => ({ writeRuntimeExit: f.writeExit }))
vi.mock('./resource-diagnostics/recorder', () => ({
  ResourceRecorder: class {
    constructor(options: unknown) {
      f.resourceInit(options)
    }
    close = f.resourceClose
    settled = async (): Promise<void> => {}
  },
  installResourceRecorder: vi.fn()
}))
vi.mock('./resource-diagnostics/store', () => ({
  ResourceLogStore: class {
    constructor(options: unknown) {
      f.resourceStore(options)
    }
    flush = async (): Promise<void> => {}
    close = async (): Promise<void> => {}
    status = { failed: false }
  }
}))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: f.spawn
}))
vi.mock('./storage/config-root', () => ({
  resolveBootstrapConfigRoot: () => '/isolated-fixture/config'
}))
vi.mock('./storage/electron-profile', () => ({
  resolveElectronProfile: () => '/isolated-fixture/profile'
}))
vi.mock('../../packages/open-science/launch-log.mjs', async (original) => ({
  ...(await original<typeof import('../../packages/open-science/launch-log.mjs')>()),
  bindLaunchLogReader: f.bindLaunchLogReader
}))
vi.mock('./update/installation-protection', () => ({
  installationRootForEntry: () => '/isolated-fixture/app',
  registerInstallationRuntime: () => ({ release: f.releaseInstallation })
}))

// Keep the real entry's startup/cancellation/exit handling; replace external process resources.
vi.mock('./runtime-ownership', () => ({
  RuntimeOwnershipConflict: class extends Error {},
  RuntimeDirectoryOwnership: class {
    acquireSync = f.acquireOwnership
    close = f.closeOwnership
  },
  acquireCredentialBootstrapLease: f.acquireBootstrapLease,
  configureRuntimeDirectoryOwnership: vi.fn()
}))
vi.mock('./runtime-metadata', () => ({ configureRuntimeMetadata: vi.fn() }))
vi.mock('./runtime-helper', () => ({
  isRuntimeHelper: () => f.harnessHelper,
  runRuntimeHelper: async () => {
    if (f.harnessHelper) throw new Error('fatal helper error')
    return false
  }
}))
vi.mock('./runtime-lifecycle', () => ({ configureRuntimeLifecycle: f.lifecycle }))
vi.mock('./runtime-network', () => ({ configureRuntimeNetwork: vi.fn() }))
vi.mock('./runtime-network-node', () => ({
  createNodeRuntimeNetwork: () => ({ close: f.closeNetwork })
}))
vi.mock('./secure-storage', () => ({ configureSecureStorageCipher: vi.fn() }))
vi.mock('./credential-identity/legacy-cli-profile', () => ({
  selectDefaultCliCredentialProfile: f.selectCredentialProfile
}))
vi.mock('./credential-identity/ciphertext-inventory', async (original) => ({
  ...(await original<typeof import('./credential-identity/ciphertext-inventory')>()),
  readCredentialCiphertexts: f.readCredentialCiphertexts
}))
vi.mock('./credential-identity/inventory-handoff', () => ({
  consumeCredentialInventoryFromEnv: f.consumeCredentialInventory
}))
vi.mock('./settings/credential-store-mode', () => ({
  configureCredentialStore: () => {
    if (f.startupFailure) throw new Error('isolated startup failure')
  },
  getCredentialStore: () => 'os'
}))
vi.mock('./credential-identity/node-cipher', () => ({
  initializeNodeWindowsProfileKey: f.initializeKey,
  createNodeSecureStorageCipher: () => ({
    dispose: f.disposeCipher,
    isEncryptionAvailable: () => true,
    decryptString: () => {
      throw new Error('fixture key cannot decrypt the existing ciphertext')
    }
  })
}))
vi.mock('./credential-identity/recovery-inventory', () => ({
  requestWindowsRecoveryProof: f.requestProof
}))
vi.mock('./credential-identity/windows-recovery', () => ({
  readWindowsRecoveryInventory: f.recoveryInventory
}))
vi.mock('./credential-identity/bootstrap', () => {
  const identity = { backend: 'mac-keychain', appName: 'Open Science', exists: true } as const
  return {
    selectStartupCredentialIdentity: () =>
      f.windowsRecovery ? { backend: 'windows-dpapi', appName: 'Open-Science' } : identity,
    prepareCredentialValidation: (...args: unknown[]) => {
      f.prepareValidation(...args)
      return (
        cipher: import('./secure-storage').SecureStorageCipher,
        recover: (error: import('./credential-identity/selection').CredentialIdentityError) => void
      ) => {
        if (f.inventoryFailure) throw f.inventoryFailure
        if (f.healthyCredentials) return
        f.credentialAccess!({
          identity,
          cipher,
          probe: () => ({ status: 'exists' }),
          recover
        }).decryptString(Buffer.from('v10fixture'))
      }
    }
  }
})
vi.mock('@aipoch/diagnostics/node', async (original) => ({
  ...(await original<typeof import('@aipoch/diagnostics/node')>()),
  createLogger: () => f.log,
  initLogger: f.initLogs,
  flushLogs: f.flushLogs
}))

// Exercise the entry's real composition and database readiness gate without opening services.
vi.mock('./storage-root', () => ({ resolveDataRoot: () => '/isolated-fixture/data' }))
vi.mock('./storage/initialize-location', () => ({
  prepareApplicationLocations: async () => {
    if (f.storageFailure) throw f.storageFailure
    return {
      settingsStore: { readExisting: async () => undefined },
      repository: {
        getSettings: async () => ({ localePreference: 'system', providers: [] }),
        initializeDesktopKiloDefaults: async () => {}
      }
    }
  }
}))
vi.mock('./projects/prisma-client', () => ({
  getProjectDbClient: f.verifyDatabase,
  disconnectProjectDbClient: f.disconnectDatabase
}))
vi.mock('./locale/owner', () => ({
  LocalePreferenceOwner: class {
    initialize = f.locale.initialize
    setPreference = f.locale.setPreference
    snapshot = f.locale.snapshot
    subscribe = (): (() => void) => f.unsubscribeLocale
  }
}))
vi.mock('./network-ipc', () => ({
  createNetworkCommandOwner: () => ({ getInfo: f.networkInfo, checkConnectivity: f.connectivity })
}))
vi.mock('./desktop-runtime-transport', () => ({ startDesktopRuntimeTransport: f.startDesktop }))
vi.mock('./runtime-control', () => ({ startRuntimeControl: f.startControl }))
vi.mock('./core-runtime', () => ({ createCoreRuntime: f.createRuntime }))
vi.mock('./web-service', () => ({ createWebServiceController: f.createWeb }))
vi.mock('./remote-access/service', () => ({
  RemoteAccessService: { create: async () => f.remote }
}))
vi.mock('./desktop-runtime-lifecycle', () => ({
  createDesktopRuntimeLifecycle: f.createDesktopLifecycle
}))
vi.mock('./desktop-interaction', () => ({
  configureDesktopFileInteraction: vi.fn(),
  configureDesktopShellInteraction: vi.fn(),
  createRemoteDesktopFileInteraction: vi.fn(),
  createRemoteDesktopShellInteraction: vi.fn(),
  DesktopCapabilityUnavailable: class extends Error {}
}))
vi.mock('./office-preview/application-commands', () => ({
  configureOfficePreviewHost: vi.fn(),
  createRemoteOfficePreviewHost: vi.fn()
}))
vi.mock('./reviewer/paged-preview-host', () => ({ configureDesktopReviewer: vi.fn() }))

const exitCode = process.exitCode
const listeners = new Map(
  (['SIGINT', 'SIGTERM'] as const).map((signal) => [signal, new Set(process.listeners(signal))])
)
beforeEach(async () => {
  vi.resetModules()
  // Keep thrown errors and the reporter on the same module instance after each entry reload.
  f.credentialAccess = (await import('./credential-identity/access')).createCredentialAccess
  vi.clearAllMocks()
  f.bindLaunchLogReader.mockReset().mockResolvedValue(undefined)
  f.captureUpdateProcesses.mockReturnValue(f.reapUpdateProcesses)
  f.healthyCredentials = false
  f.harnessHelper = false
  f.inventoryFailure = undefined
  f.startupFailure = false
  f.storageFailure = undefined
  f.selectCredentialProfile
    .mockReset()
    .mockReturnValue({ profilePath: '/isolated-fixture/profile' })
  f.readCredentialCiphertexts.mockReset().mockReturnValue([])
  f.consumeCredentialInventory.mockReset().mockResolvedValue(undefined)
  f.startDesktop.mockResolvedValue(
    f.desktop as unknown as Awaited<ReturnType<typeof f.startDesktop>>
  )
  f.createDesktopLifecycle.mockReturnValue(f.desktopLifecycle)
  f.startControl.mockResolvedValue(f.control as Awaited<ReturnType<typeof f.startControl>>)
  f.createRuntime.mockResolvedValue(
    f.runtime as unknown as Awaited<ReturnType<typeof f.createRuntime>>
  )
  f.createWeb.mockReturnValue(f.web as unknown as ReturnType<typeof f.createWeb>)
  process.exitCode = undefined
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    process.exitCode = code ?? 0
    return undefined as never
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.exitCode = exitCode
  for (const [signal, previous] of listeners) {
    for (const listener of process.listeners(signal)) {
      if (!previous.has(listener)) process.removeListener(signal, listener)
    }
  }
})

it('drains unbundled built-in Agent helper diagnostics before a fatal exit', async () => {
  f.harnessHelper = true
  vi.stubEnv('OPEN_SCIENCE_HOST_HOME', join(tmpdir(), 'unbundled-helper-home'))
  vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '0')
  const argv = process.argv
  process.argv = [...argv, '--internal-agent-acp', 'session']
  const order: string[] = []
  f.flushLogs.mockImplementation(async () => {
    order.push('flush')
    return { failed: false }
  })
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    order.push(`exit:${code ?? 0}`)
    process.exitCode = code ?? 0
    return undefined as never
  })
  try {
    await import('./node-entry')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1))
    expect(order).toEqual(['flush', 'exit:1'])
  } finally {
    process.argv = argv
    f.flushLogs.mockImplementation(async () => ({ failed: false }))
  }
})

it('exports early startup errors captured by the backend without dropping their records', async () => {
  const logger = await vi.importActual<typeof import('@aipoch/diagnostics/node')>(
    '@aipoch/diagnostics/node'
  )
  const { runSessionDiagnosticWorker } = await import('./session-diagnostics/collector')
  const root = await mkdtemp(join(tmpdir(), 'startup-diagnostic-export-'))
  const configRoot = join(root, 'config')
  const directory = join(root, 'output')
  const name = 'desktop-backend-42-1700000000000.log'
  let stderr = ''
  const mirror = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += chunk.toString()
    return true
  })
  const stdoutMirror = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stderr += chunk.toString()
    return true
  })
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false })
  vi.stubEnv('OPEN_SCIENCE_CAPTURED_LAUNCH_OUTPUT', '1')
  f.initLogs.mockImplementation((options) => {
    logger.initLogger({ ...options, logDir: join(configRoot, 'logs') })
    logger.createLogger('node-runtime').error('ordinary diagnostic')
    logger.createLogger('main').info('database runtime verified: sqlite_version=3.46.0')
  })
  f.log.error.mockImplementation(logger.createLogger('node-runtime').error)
  f.startupFailure = true
  try {
    await mkdir(directory, { recursive: true })
    await import('./node-entry')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())
    await logger.flushLogs()
    expect(mirror).toHaveBeenCalled()
    expect(
      stderr
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    ).toContainEqual(
      expect.objectContaining({ level: 'error', scope: 'node-runtime', msg: 'startup failed' })
    )
    expect(stderr).not.toContain('ordinary diagnostic')
    expect(stderr).toContain('database runtime verified: sqlite_version=3.46.0')
    expect(await readFile(join(configRoot, 'logs/main.log'), 'utf8')).toContain(
      'ordinary diagnostic'
    )
    await writeFile(join(configRoot, 'logs', name), stderr)
    const result = await runSessionDiagnosticWorker({
      action: 'export',
      projectId: 'project',
      sessionId: 'session',
      configRoot,
      dataRoot: join(root, 'data'),
      directory,
      appVersion: 'test',
      selectedItems: [`backend-log:${name}`]
    })
    expect(result).toMatchObject({ kind: 'archive', partial: false })
    expect(await readFile(join(directory, 'content/logs/backend', name), 'utf8')).toContain(
      'isolated startup failure'
    )
  } finally {
    mirror.mockRestore()
    stdoutMirror.mockRestore()
    vi.unstubAllEnvs()
    f.initLogs.mockReset()
    f.log.error.mockReset()
    if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor)
    else Reflect.deleteProperty(process.stdout, 'isTTY')
    await logger.flushLogs()
    await rm(root, { recursive: true, force: true })
  }
})

it('logs the startup failure before cleanup can terminate the process', async () => {
  f.startupFailure = true
  await import('./node-entry')
  await vi.waitFor(() => expect(f.closeNetwork).toHaveBeenCalled())
  const failureIndex = f.log.error.mock.calls.findIndex(([message]) => message === 'startup failed')
  expect(failureIndex).toBeGreaterThanOrEqual(0)
  expect(f.log.error.mock.invocationCallOrder[failureIndex]).toBeLessThan(
    f.closeNetwork.mock.invocationCallOrder[0]
  )
})

it.each([1, 75])(
  'preserves storage failure exit code %i through successful cleanup',
  async (code) => {
    f.healthyCredentials = true
    const { RuntimeOwnershipConflict } = await import('./runtime-ownership')
    const { DataDirectoryUnavailableError } = await import('./storage/data-directory-availability')
    f.storageFailure =
      code === 75
        ? new RuntimeOwnershipConflict('isolated storage ownership conflict')
        : new DataDirectoryUnavailableError('private data directory')
    vi.stubEnv('OPEN_SCIENCE_STARTUP_ATTEMPT', 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b')
    const send = vi.spyOn(process, 'send').mockImplementation(() => true)
    vi.spyOn(process.channel!, 'unref').mockImplementation(() => {})
    await import('./node-entry')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())
    const messages = send.mock.calls.map(([message]) => backendStartupStatusSchema.parse(message))
    expect(messages).toContainEqual(
      expect.objectContaining({
        kind: 'failed',
        stage: 'storage',
        code: code === 75 ? 'startup-failed' : 'data-directory-unavailable'
      })
    )
    expect(JSON.stringify(messages)).not.toContain('private data directory')
    expect(f.verifyDatabase).not.toHaveBeenCalled()
    const failureIndex = f.log.error.mock.calls.findIndex(
      ([message]) => message === 'startup failed'
    )
    expect(failureIndex).toBeGreaterThanOrEqual(0)
    expect(f.log.error.mock.invocationCallOrder[failureIndex]).toBeLessThan(
      f.closeNetwork.mock.invocationCallOrder[0]
    )
    expect(f.closeOwnership).toHaveBeenCalledOnce()
    expect(f.resourceInit).not.toHaveBeenCalled()
    // A real process cannot reach the outer catch after its first exit.
    expect.soft(process.exit).toHaveBeenNthCalledWith(1, code)
    expect
      .soft(f.writeExit)
      .toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ outcome: 'failed' }))
  }
)

it('preserves the startup credential failure even if diagnostic cleanup fails', async () => {
  const { ResourceRecording } = await import('./resource-diagnostics/recording')
  vi.spyOn(ResourceRecording.prototype, 'close').mockRejectedValueOnce(new Error('cleanup failed'))
  process.exitCode = undefined
  const attemptId = 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b'
  vi.stubEnv('OPEN_SCIENCE_STARTUP_ATTEMPT', attemptId)
  // Keep startup reporting from sending on or unrefing the Vitest worker's real parent pipe.
  const send = vi.spyOn(process, 'send').mockImplementation(() => true)
  const unref = vi.spyOn(process.channel!, 'unref').mockImplementation(() => {})
  await import('./node-entry')
  await vi.waitFor(() => expect(process.exitCode).toBeDefined())
  expect(unref).toHaveBeenCalledOnce()
  expect(f.log.error).toHaveBeenCalledWith('credential recovery required', {
    reason: 'decryption-failed'
  })
  expect(f.log.error).toHaveBeenCalledWith(
    'startup failed',
    expect.objectContaining({ startupFailure: { reason: 'decryption-failed' } })
  )
  expect(f.closeNetwork).toHaveBeenCalledOnce()
  expect(f.closeOwnership).toHaveBeenCalledOnce()
  expect(f.disposeCipher).toHaveBeenCalledOnce()
  expect(process.exitCode).toBe(1)
  expect(f.initLogs).toHaveBeenCalledWith(
    expect.objectContaining({ logDir: expect.stringMatching(/config[/\\]logs$/) })
  )
  expect(f.resourceInit).not.toHaveBeenCalled()
  expect(f.resourceStore).not.toHaveBeenCalled()
  expect(process.env.OPEN_SCIENCE_STARTUP_ATTEMPT).toBeUndefined()
  const messages = send.mock.calls.map(([message]) => backendStartupStatusSchema.parse(message))
  expect(messages).toContainEqual({
    protocolVersion: 1,
    attemptId,
    stage: 'credentials',
    kind: 'failed',
    code: 'credential-unavailable',
    reason: 'decryption-failed'
  })
  expect(JSON.stringify(messages)).not.toContain('fixture key')
})

it('sends and logs only allowlisted inventory details', async () => {
  const { CredentialIdentityError } = await import('./credential-identity/selection')
  const reason = 'ciphertext-inventory-unavailable'
  const diagnostic = {
    code: 'inventory-failed',
    source: 'cookies',
    stage: 'check-journal',
    reason: 'journal-invalid'
  } as const
  const privateCause = 'synthetic private profile path and Cookie value'
  f.inventoryFailure = Object.assign(new CredentialIdentityError(reason, undefined, diagnostic), {
    cause: new Error(privateCause)
  })
  vi.stubEnv('OPEN_SCIENCE_STARTUP_ATTEMPT', 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b')
  const send = vi.spyOn(process, 'send').mockImplementation(() => true)
  vi.spyOn(process.channel!, 'unref').mockImplementation(() => {})
  await import('./node-entry')
  await vi.waitFor(() => expect(process.exitCode).toBe(1))
  const failed = send.mock.calls
    .map(([message]) => backendStartupStatusSchema.parse(message))
    .find((status) => status.kind === 'failed')
  expect(failed).toMatchObject({ reason, diagnostic })
  expect(f.log.error).toHaveBeenCalledWith(
    'startup failed',
    expect.objectContaining({ startupFailure: { reason, diagnostic } })
  )
  expect(JSON.stringify(send.mock.calls)).not.toContain(privateCause)
  expect(JSON.stringify(f.log.error.mock.calls)).not.toContain(privateCause)
})

it.each(['directory', 'installation'] as const)(
  'replaces clean evidence when %s ownership release fails',
  async (kind) => {
    process.exitCode = undefined
    const failure = new Error('injected release failure')
    if (kind === 'directory') f.closeOwnership.mockRejectedValueOnce(failure)
    else
      f.releaseInstallation.mockImplementationOnce(() => {
        throw failure
      })
    const send = await startHealthyRuntime()
    try {
      await waitForReady(send)
      f.lifecycle.mock.calls[0][0].quit()
      await vi.waitFor(() => expect(process.exitCode).toBe(1))
      expect(
        f.writeExit.mock.calls.map(
          (call) => (call as unknown as [string, { outcome: string }])[1].outcome
        )
      ).toEqual(['clean', 'failed'])
      expect(f.log.error).toHaveBeenCalledWith(
        'shutdown ownership release failed',
        expect.any(Object)
      )
      if (kind === 'directory') expect(f.releaseInstallation).not.toHaveBeenCalled()
    } finally {
      send.mockRestore()
    }
  }
)

const startHealthyRuntime = async (): Promise<MockInstance<NonNullable<typeof process.send>>> => {
  f.healthyCredentials = true
  vi.stubEnv('OPEN_SCIENCE_STARTUP_ATTEMPT', 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b')
  const send = vi.spyOn(process, 'send').mockImplementation(() => true)
  vi.spyOn(process.channel!, 'unref').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  await import('./node-entry')
  return send
}

const waitForReady = async (
  send: Awaited<ReturnType<typeof startHealthyRuntime>>
): Promise<void> => {
  await vi.waitFor(() =>
    expect(
      send.mock.calls.some(
        ([message]) => backendStartupStatusSchema.parse(message).kind === 'ready'
      )
    ).toBe(true)
  )
}

it.each([false, true])(
  'validates the compatibility profile under final leases (preloaded=%s)',
  async (preloaded) => {
    const profilePath = '/isolated-fixture/config/electron-profile'
    const verified = Buffer.from('previously-verified-inventory')
    const current = Buffer.from('fresh-locked-inventory')
    const captured = Buffer.from('additional-preloaded-inventory')
    f.selectCredentialProfile.mockReturnValue({ profilePath, validationCiphertexts: [verified] })
    f.readCredentialCiphertexts.mockReturnValue([current])
    if (preloaded) f.consumeCredentialInventory.mockResolvedValue([captured])
    const send = await startHealthyRuntime()
    await waitForReady(send)
    expect(f.selectCredentialProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        configRoot: '/isolated-fixture/config',
        profilePath: '/isolated-fixture/profile',
        startupAttemptId: 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b'
      })
    )
    expect(f.acquireBootstrapLease).toHaveBeenCalledWith(expect.objectContaining({ profilePath }))
    expect(f.acquireOwnership).toHaveBeenCalledWith(profilePath)
    expect(f.readCredentialCiphertexts).toHaveBeenCalledWith({
      configRoot: '/isolated-fixture/config',
      profilePath
    })
    expect(f.prepareValidation).toHaveBeenCalledWith(
      expect.anything(),
      { configRoot: '/isolated-fixture/config', profilePath },
      [verified, ...(preloaded ? [captured] : []), current]
    )
    expect(f.selectCredentialProfile.mock.invocationCallOrder[0]).toBeLessThan(
      f.acquireBootstrapLease.mock.invocationCallOrder[0]
    )
    expect(f.acquireOwnership.mock.invocationCallOrder[1]).toBeLessThan(
      f.readCredentialCiphertexts.mock.invocationCallOrder[0]
    )
    f.lifecycle.mock.calls[0][0].quit()
    await vi.waitFor(() => expect(process.exitCode).toBe(0))
  }
)

it('uses the verified live inventory without creating a Windows key during Desktop recovery', async () => {
  const attempt = 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b'
  const current = [Buffer.from('updated-app-credential')]
  const proof = { challenge: 'unique', encrypted: Buffer.from('response') }
  f.windowsRecovery = true
  f.requestProof.mockResolvedValueOnce(proof)
  f.recoveryInventory.mockReturnValueOnce(current)
  vi.stubEnv('OPEN_SCIENCE_WINDOWS_RECOVERY', attempt)
  const argv = process.argv
  process.argv = [...argv, '--desktop']
  try {
    const send = await startHealthyRuntime()
    await waitForReady(send)
    expect(f.requestProof).toHaveBeenCalledWith(attempt)
    expect(f.recoveryInventory).toHaveBeenCalledWith(
      { configRoot: '/isolated-fixture/config', profilePath: '/isolated-fixture/profile' },
      expect.anything(),
      proof
    )
    expect(f.prepareValidation).toHaveBeenCalledWith(expect.anything(), expect.anything(), current)
    expect(f.initializeKey).not.toHaveBeenCalled()
    expect(f.readCredentialCiphertexts).not.toHaveBeenCalled()
    expect(process.env.OPEN_SCIENCE_WINDOWS_RECOVERY).toBeUndefined()
    f.lifecycle.mock.calls[0][0].quit()
    await vi.waitFor(() => expect(process.exitCode).toBe(0))
  } finally {
    f.windowsRecovery = false
    process.argv = argv
  }
})

it('keeps the captured desktop credential inventory bound to its selected profile', async () => {
  const captured = Buffer.from('captured-desktop-inventory')
  f.consumeCredentialInventory.mockResolvedValue([captured])
  const send = await startHealthyRuntime()
  await waitForReady(send)
  expect(f.prepareValidation).toHaveBeenCalledWith(
    expect.anything(),
    { configRoot: '/isolated-fixture/config', profilePath: '/isolated-fixture/profile' },
    [captured]
  )
  expect(f.readCredentialCiphertexts).not.toHaveBeenCalled()
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
})

it('mirrors a fatal service report and keeps recoverable background errors in the canonical log', async () => {
  vi.stubEnv('OPEN_SCIENCE_CAPTURED_LAUNCH_OUTPUT', '1')
  const send = await startHealthyRuntime()
  await waitForReady(send)
  const mirror = f.initLogs.mock.lastCall![0].mirrorToConsole
  expect(mirror('credential-identity', 'Secret Service metadata probe failed')).toBe(true)
  expect(mirror('credential-identity', 'identity probe completed')).toBe(false)
  const error = new Error('diagnostic fixture')
  f.createLifetime.mock.lastCall![0].report(error)
  expect(mirror('node-runtime', f.log.error.mock.lastCall![0])).toBe(false)
  f.startDesktop.mock.lastCall![0].onNotificationError!(error)
  expect(mirror('notifications', f.log.warn.mock.lastCall![0])).toBe(false)
  const { installNodeFatalErrors } = await import('./node-fatal-errors')
  vi.mocked(installNodeFatalErrors).mock.lastCall![0].report(error, 'uncaughtException')
  expect(mirror('node-runtime', f.log.error.mock.lastCall![0])).toBe(true)
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
})

it('stops startup safely when compatibility profile validation fails', async () => {
  const { CredentialIdentityError } = await import('./credential-identity/selection')
  f.selectCredentialProfile.mockImplementation(() => {
    throw new CredentialIdentityError('decryption-failed')
  })
  await import('./node-entry')
  await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1))
  expect(f.acquireOwnership).toHaveBeenCalledExactlyOnceWith('/isolated-fixture/config')
  expect(f.acquireBootstrapLease).not.toHaveBeenCalled()
  expect(f.prepareValidation).not.toHaveBeenCalled()
  expect(f.createRuntime).not.toHaveBeenCalled()
  expect(f.closeOwnership).toHaveBeenCalledOnce()
})

it('creates diagnostics only after consent and stops them when the controlling desktop disconnects', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  const { resourceRecording } = await import('./resource-diagnostics/recording')
  expect(f.resourceInit).not.toHaveBeenCalled()
  expect(f.resourceStore).not.toHaveBeenCalled()
  expect(resourceRecording.getState()).toBe(process.platform === 'win32' ? 'off' : 'unsupported')
  if (process.platform === 'win32') {
    await resourceRecording.start()
    expect(f.resourceInit).toHaveBeenCalledOnce()
    expect(f.resourceInit.mock.invocationCallOrder[0]).toBeGreaterThan(
      f.acquireOwnership.mock.invocationCallOrder[0]
    )
    f.startDesktop.mock.calls[0][0].onControllerDisconnect?.()
    await vi.waitFor(() => expect(resourceRecording.getState()).toBe('off'))
    expect(f.resourceClose).toHaveBeenCalledWith(true)
  }
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
})

it('publishes readiness only after the endpoint opens and drains services once on quit', async () => {
  const endpoint = Promise.withResolvers<{ port: number }>()
  f.web.ensureStarted.mockReturnValueOnce(endpoint.promise)
  const send = await startHealthyRuntime()
  await vi.waitFor(() => expect(f.web.ensureStarted).toHaveBeenCalledOnce())
  expect(
    send.mock.calls.some(([message]) => backendStartupStatusSchema.parse(message).kind === 'ready')
  ).toBe(false)
  expect(f.initLogs.mock.invocationCallOrder[0]).toBeLessThan(
    f.createRuntime.mock.invocationCallOrder[0]
  )
  expect(f.constructMainAgents).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    'main-agent-process-ownership'
  )
  expect(f.configureMainAgents).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      recover: f.mainAgentOwnership.recover,
      spawn: f.mainAgentOwnership.spawn
    })
  )
  expect(f.initLogs.mock.invocationCallOrder[0]).toBeLessThan(
    f.constructMainAgents.mock.invocationCallOrder[0]
  )
  expect(f.configureMainAgents.mock.invocationCallOrder[0]).toBeLessThan(
    f.createRuntime.mock.invocationCallOrder[0]
  )
  endpoint.resolve({ port: 44100 })
  await waitForReady(send)
  expect(f.remote.attachWebController).toHaveBeenCalledWith(f.web)
  expect(f.remote.restore).toHaveBeenCalledOnce()
  const stages = send.mock.calls.map(([message]) => backendStartupStatusSchema.parse(message).stage)
  expect(stages).toEqual(['credentials', 'storage', 'database', 'runtime', 'endpoint', 'endpoint'])

  f.lifecycle.mock.calls[0][0].quit()
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
  const closes = [
    f.remote.shutdown,
    f.control.close,
    f.desktop.close,
    f.web.dispose,
    f.runtime.dispose,
    f.disconnectDatabase,
    f.closeNetwork
  ]
  for (const close of closes) expect(close).toHaveBeenCalledOnce()
  for (let index = 1; index < closes.length; index++)
    expect(closes[index - 1].mock.invocationCallOrder[0]).toBeLessThan(
      closes[index].mock.invocationCallOrder[0]
    )
  expect(f.unsubscribeLocale).toHaveBeenCalledOnce()
  expect(f.disposeCipher).toHaveBeenCalledOnce()
  expect(f.writeExit).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ outcome: 'clean' })
  )
  expect(f.releaseInstallation.mock.invocationCallOrder[0]).toBeGreaterThan(
    f.writeExit.mock.invocationCallOrder[0]
  )
})

it('keeps startup commands bounded until database verification and hands off to runtime owners', async () => {
  const database = Promise.withResolvers<object>()
  f.verifyDatabase.mockReturnValueOnce(database.promise)
  const send = await startHealthyRuntime()
  await vi.waitFor(() => expect(f.verifyDatabase).toHaveBeenCalledOnce())
  const transport = f.startDesktop.mock.calls[0][0]
  const { broadcastToRenderers } = await import('./renderer-broadcast')
  const receive = vi.fn()
  const unsubscribe = transport.events.subscribe(receive)
  broadcastToRenderers('locale:changed', { preference: 'system', locale: 'en' })
  expect(receive).toHaveBeenCalledWith({
    channel: 'locale:changed',
    payload: { preference: 'system', locale: 'en' }
  })
  unsubscribe()
  broadcastToRenderers('locale:changed', { preference: 'de', locale: 'de' })
  expect(receive).toHaveBeenCalledOnce()
  const callerContext = createElectronCallerContext(7)
  const callers = new ApplicationCallerLeaseRegistry()
  const invocation = { args: [], callerContext, callerLease: callers.acquire(callerContext).lease }
  expect(transport.commands.commandNames()).toEqual([
    'locale:initialize',
    'locale:set-preference',
    'network:get-info',
    'network:check-connectivity'
  ])
  expect(await transport.commands.invoke('locale:initialize', invocation)).toBe('locale')
  expect(
    await transport.commands.invoke('locale:set-preference', {
      ...invocation,
      args: [{ preference: 'de' }]
    })
  ).toBe('updated-locale')
  expect(f.locale.setPreference).toHaveBeenCalledWith('de')
  expect(await transport.commands.invoke('network:get-info', invocation)).toBe('network-info')
  expect(await transport.commands.invoke('network:check-connectivity', invocation)).toBe(
    'connected'
  )
  expect(() => transport.commands.invoke('sessions:list', invocation)).toThrow('still starting')
  expect(transport.permissionApprovalPresence!.acquire()).toBeUndefined()
  expect(await transport.hostCommands!.invoke('locale:snapshot', invocation)).toBe(
    'locale-snapshot'
  )
  await expect(transport.hostCommands!.invoke('sessions:list', invocation)).rejects.toThrow(
    'still starting'
  )
  const lifecycle = transport.createLifecycle!()
  expect(() => lifecycle.request({ operation: 'inspect' })).toThrow('still starting')
  expect(f.createRuntime).not.toHaveBeenCalled()
  const ensureWeb = f.startControl.mock.calls[0][2]
  const isStopping = f.startControl.mock.calls[0][5]!
  await expect(ensureWeb(44102)).rejects.toThrow('still starting')
  expect(isStopping()).toBe(false)

  database.resolve({})
  await waitForReady(send)
  expect(transport.commands.commandNames()).toEqual(['sessions:list'])
  expect(await transport.commands.invoke('sessions:list', invocation)).toBe('runtime-result')
  expect(await transport.hostCommands!.invoke('sessions:list', invocation)).toBe('runtime-result')
  expect(f.runtime.applicationCommands.desktop.invoke).toHaveBeenCalledWith(
    'sessions:list',
    invocation
  )
  expect(transport.permissionApprovalPresence!.acquire()).toEqual(expect.any(Function))
  expect(f.runtime.permissionApprovalPresence.acquire).toHaveBeenCalledOnce()
  expect(await ensureWeb(44102)).toEqual({ port: 44100 })
  expect(f.web.ensureStarted).toHaveBeenLastCalledWith(44102, { attached: false })
  expect(await lifecycle.request({ operation: 'inspect' })).toBe('accepted')
  expect(f.desktopLifecycle.request).toHaveBeenCalledWith({ operation: 'inspect' })
  await lifecycle.disconnect()
  expect(f.desktopLifecycle.disconnect).toHaveBeenCalledOnce()
  expect(f.runtime.abortDesktopUpdate).not.toHaveBeenCalled()
  transport.onControllerDisconnect!()
  expect(f.runtime.abortDesktopUpdate).toHaveBeenCalledOnce()
  transport.requestShutdown!()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
  expect(transport.isStopping!()).toBe(true)
  expect(isStopping()).toBe(true)
  callers.dispose()
})

it('keeps startup and self-restart available when log ownership fails', async () => {
  f.bindLaunchLogReader.mockRejectedValueOnce(new Error('ownership rejected'))
  const send = await startHealthyRuntime()
  await waitForReady(send)
  expect(f.log.warn).toHaveBeenCalledWith(
    'Launch log ownership unavailable; update admission remains protected',
    expect.any(Object)
  )
  f.desktop.requestNative.mockResolvedValueOnce(false)
  const lifecycle = f.lifecycle.mock.calls[0][0]
  lifecycle.relaunch()
  lifecycle.quit()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
  await vi.dynamicImportSettled()
  expect(f.spawn).toHaveBeenCalledWith(process.execPath, process.argv.slice(1), {
    detached: true,
    stdio: 'inherit',
    env: process.env
  })
})

it.each([true, false])(
  'preserves durability decisions and restarts with desktop acceptance %s',
  async (accepted) => {
    const launchLogControl = new Socket()
    f.bindLaunchLogReader.mockResolvedValueOnce(launchLogControl)
    const send = await startHealthyRuntime()
    await waitForReady(send)
    const options = f.createRuntime.mock.calls[0][0]
    expect(options.canRequestCredential?.()).toBe(true)
    f.desktop.requestNative.mockResolvedValueOnce(false)
    expect(await options.confirmRendererDurability?.('data-root-handoff')).toBe(false)
    expect(f.desktop.requestNative).toHaveBeenLastCalledWith({
      operation: 'renderer-flush',
      policy: 'data-root-handoff'
    })
    options.notifyRendererDurabilityAborted?.()
    expect(f.desktop.requestNative).toHaveBeenLastCalledWith({
      operation: 'renderer-flush-aborted'
    })
    f.desktop.isConnected.mockReturnValueOnce(false)
    expect(await options.confirmRendererDurability?.('data-root-handoff')).toBe(true)

    f.desktop.requestNative.mockResolvedValueOnce(accepted)
    const lifecycle = f.lifecycle.mock.calls[0][0]
    lifecycle.relaunch()
    lifecycle.quit()
    await vi.waitFor(() => expect(process.exitCode).toBe(0))
    await vi.dynamicImportSettled()
    expect(f.desktop.requestNative).toHaveBeenLastCalledWith({ operation: 'runtime-relaunch' })
    expect(f.runtime.prepareForQuit).toHaveBeenCalledOnce()
    if (accepted) expect(f.spawn).not.toHaveBeenCalled()
    else
      expect(f.spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, process.argv.slice(1), {
        detached: true,
        stdio: ['inherit', 'inherit', 'inherit', 'ignore', launchLogControl],
        env: { ...process.env, OPEN_SCIENCE_LAUNCH_LOG_PIPE: '4' }
      })
  }
)

it('retains ownership and records failed shutdown when a running service cannot drain', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  f.runtime.dispose.mockRejectedValueOnce(new Error('service drain failed'))
  f.createWeb.mock.calls[0][0].requestQuit()
  await vi.waitFor(() => expect(process.exitCode).toBe(1))
  expect(f.disconnectDatabase).toHaveBeenCalledOnce()
  expect(f.closeNetwork).toHaveBeenCalledOnce()
  expect(f.writeExit).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ outcome: 'failed' })
  )
  expect(f.closeOwnership).not.toHaveBeenCalled()
  expect(f.releaseInstallation).not.toHaveBeenCalled()
})

it('waits for database verification to settle before honoring a startup shutdown request', async () => {
  const database = Promise.withResolvers<object>()
  f.verifyDatabase.mockReturnValueOnce(database.promise)
  const send = await startHealthyRuntime()
  await vi.waitFor(() => expect(f.verifyDatabase).toHaveBeenCalledOnce())
  const terminate = process
    .listeners('SIGTERM')
    .find((listener) => !listeners.get('SIGTERM')!.has(listener))!
  terminate('SIGTERM')
  expect(f.disconnectDatabase).not.toHaveBeenCalled()
  expect(f.closeOwnership).not.toHaveBeenCalled()
  expect(process.exitCode).toBeUndefined()
  database.resolve({})
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
  expect(f.createRuntime).not.toHaveBeenCalled()
  expect(f.stopIntent).toHaveBeenCalledWith('user-stop')
  expect(f.disconnectDatabase).toHaveBeenCalledOnce()
  expect(f.closeOwnership).toHaveBeenCalledOnce()
  expect(
    send.mock.calls.map(([message]) => backendStartupStatusSchema.parse(message).kind)
  ).not.toContain('ready')
  expect(
    send.mock.calls.map(([message]) => backendStartupStatusSchema.parse(message).kind)
  ).not.toContain('failed')
})

it.each(['runtime', 'endpoint'] as const)(
  'cleans a late %s resource without announcing ready after cancellation',
  async (phase) => {
    const pending = Promise.withResolvers<unknown>()
    if (phase === 'runtime')
      f.createRuntime.mockReturnValueOnce(pending.promise as ReturnType<typeof f.createRuntime>)
    else f.web.ensureStarted.mockReturnValueOnce(pending.promise as Promise<{ port: number }>)
    const send = await startHealthyRuntime()
    await vi.waitFor(() =>
      expect(phase === 'runtime' ? f.createRuntime : f.web.ensureStarted).toHaveBeenCalledOnce()
    )
    const terminate = process
      .listeners('SIGTERM')
      .find((listener) => !listeners.get('SIGTERM')!.has(listener))!
    terminate('SIGTERM')
    pending.resolve(phase === 'runtime' ? f.runtime : { port: 44100 })
    await vi.waitFor(() => expect(process.exitCode).toBe(0))
    expect(f.runtime.dispose).toHaveBeenCalledOnce()
    if (phase === 'runtime') expect(f.createWeb).not.toHaveBeenCalled()
    else expect(f.web.dispose).toHaveBeenCalledOnce()
    expect(
      send.mock.calls.map(([message]) => backendStartupStatusSchema.parse(message).kind)
    ).not.toContain('ready')
  }
)

it('closes business admission without starting cleanup when a stop grant may have published', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  f.lifetimeAdmission!()
  expect(f.runtime.applicationCommands.beginStopping).toHaveBeenCalledOnce()
  expect(f.runtime.prepareForQuit).not.toHaveBeenCalled()
  expect(f.runtime.dispose).not.toHaveBeenCalled()
  expect(process.exitCode).toBeUndefined()
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(process.exitCode).toBe(0))
})

it('arms the first-App deadline after runtime discovery, before database startup', async () => {
  const control = Promise.withResolvers<Awaited<ReturnType<typeof f.startControl>>>()
  f.startControl.mockReturnValueOnce(control.promise)
  const send = await startHealthyRuntime()
  await vi.waitFor(() => expect(f.startControl).toHaveBeenCalledOnce())
  expect(f.createLifetime).toHaveBeenCalledWith(
    expect.objectContaining({ deferFirstConnectionTimeout: true })
  )
  expect(f.startFirstConnectionTimeout).not.toHaveBeenCalled()
  control.resolve(f.control)
  await waitForReady(send)
  expect(f.startFirstConnectionTimeout).toHaveBeenCalledOnce()
  expect(f.startFirstConnectionTimeout.mock.invocationCallOrder[0]).toBeLessThan(
    f.verifyDatabase.mock.invocationCallOrder[0]
  )
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(f.closeNetwork).toHaveBeenCalled())
})

it.each(['failure', 'cancellation'] as const)(
  'does not arm the first-App timeout after discovery %s',
  async (mode) => {
    const control = Promise.withResolvers<Awaited<ReturnType<typeof f.startControl>>>()
    f.startControl.mockReturnValueOnce(control.promise)
    await startHealthyRuntime()
    await vi.waitFor(() => expect(f.startControl).toHaveBeenCalledOnce())
    if (mode === 'failure') control.reject(new Error('Discovery could not be published'))
    else {
      f.lifecycle.mock.calls[0][0].quit()
      await vi.waitFor(() => expect(f.stopIntent).toHaveBeenCalled())
      control.resolve(f.control)
    }
    await vi.waitFor(() => expect(f.closeNetwork).toHaveBeenCalled())
    expect(f.startFirstConnectionTimeout).not.toHaveBeenCalled()
    expect(f.verifyDatabase).not.toHaveBeenCalled()
  }
)

it.each([true, false])(
  'preserves quit preparation outcome unless aborted (aborted=%s)',
  async (aborted) => {
    const send = await startHealthyRuntime()
    await waitForReady(send)
    const lifecycle = f.startDesktop.mock.calls[0][0].createLifecycle!()
    await lifecycle.request({ operation: 'inspect' })
    const preparation = f.createDesktopLifecycle.mock.calls[0][0]
    const pending = Promise.withResolvers<string>()
    f.runtime.prepareForQuit.mockReturnValueOnce(pending.promise)
    const first = preparation.prepareForQuit()
    if (aborted) {
      preparation.abortQuitPreparation()
      expect(f.runtime.abortQuitPreparation).toHaveBeenCalledOnce()
    }
    pending.resolve('failed')
    expect(await first).toBe('failed')
    f.lifecycle.mock.calls[0][0].quit()
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())
    expect(f.runtime.prepareForQuit).toHaveBeenCalledTimes(aborted ? 2 : 1)
    expect(process.exit).toHaveBeenNthCalledWith(1, aborted ? 0 : 1)
    expect(f.writeExit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ outcome: aborted ? 'clean' : 'failed' })
    )
  }
)

it('exits with failure at the shutdown deadline when a disposer never finishes', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  const drain = Promise.withResolvers<void>()
  f.runtime.dispose.mockReturnValueOnce(drain.promise)
  vi.useFakeTimers()
  try {
    f.lifecycle.mock.calls[0][0].quit()
    await vi.waitFor(() => expect(f.runtime.dispose).toHaveBeenCalledOnce())
    expect(process.exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(process.exit).toHaveBeenNthCalledWith(1, 1)
    expect(f.log.error).toHaveBeenCalledWith(
      'local service shutdown deadline exceeded',
      expect.objectContaining({ budgetMs: 20_000 })
    )
    expect(f.closeOwnership).not.toHaveBeenCalled()
  } finally {
    // The exit fixture returns, so settle teardown before the next test resets its resources.
    drain.resolve()
    await vi.waitFor(() => expect(f.closeOwnership).toHaveBeenCalledOnce())
    vi.useRealTimers()
  }
})

it('reaps retained update processes after failed disposal before exiting', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  f.runtime.dispose.mockRejectedValueOnce(new Error('module disposal failed'))
  const reaped = Promise.withResolvers<void>()
  f.reapUpdateProcesses.mockReturnValueOnce(reaped.promise)
  f.createLifetime.mock.lastCall![0].stop('update')
  try {
    await vi.waitFor(() => expect(f.reapUpdateProcesses).toHaveBeenCalledOnce())
    expect(f.captureUpdateProcesses.mock.invocationCallOrder[0]).toBeLessThan(
      f.runtime.dispose.mock.invocationCallOrder[0]
    )
    expect(f.disconnectDatabase.mock.invocationCallOrder[0]).toBeLessThan(
      f.reapUpdateProcesses.mock.invocationCallOrder[0]
    )
    expect(process.exit).not.toHaveBeenCalled()
  } finally {
    reaped.resolve()
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())
  }
  expect(process.exit).toHaveBeenNthCalledWith(1, 1)
})

it('starts update process cleanup before the service escalation deadline when disposal stalls', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  const drain = Promise.withResolvers<void>()
  f.runtime.dispose.mockReturnValueOnce(drain.promise)
  vi.useFakeTimers()
  try {
    f.createLifetime.mock.lastCall![0].stop('update')
    await vi.waitFor(() => expect(f.runtime.dispose).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(12_500)
    expect(f.reapUpdateProcesses).toHaveBeenCalledOnce()
    expect(process.exit).not.toHaveBeenCalled()
  } finally {
    drain.resolve()
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())
    vi.useRealTimers()
  }
  // Disposal may create another helper after the timer sweep; the final pass must recapture it.
  expect(f.reapUpdateProcesses).toHaveBeenCalledTimes(2)
})

it('reports rejected stop intent without releasing resources and allows a later stop', async () => {
  const send = await startHealthyRuntime()
  await waitForReady(send)
  f.stopIntent.mockImplementationOnce(() => {
    throw new Error('stop intent unavailable')
  })
  const interrupt = process
    .listeners('SIGINT')
    .find((listener) => !listeners.get('SIGINT')!.has(listener))!
  interrupt('SIGINT')
  await vi.waitFor(() =>
    expect(f.log.error).toHaveBeenCalledWith(
      'stop intent could not be recorded',
      expect.any(Object)
    )
  )
  expect(f.runtime.dispose).not.toHaveBeenCalled()
  expect(f.closeOwnership).not.toHaveBeenCalled()
  expect(process.exit).not.toHaveBeenCalled()
  f.lifecycle.mock.calls[0][0].quit()
  await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())
  expect(process.exit).toHaveBeenNthCalledWith(1, 0)
  expect(f.closeOwnership).toHaveBeenCalledOnce()
})
