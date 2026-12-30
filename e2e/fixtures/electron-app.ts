import { CODEBUDDY_VERSION } from '../../src/main/settings/codebuddy-install'
import {
  observeFixtureService,
  cleanupObservedFixtureService,
  runFixtureCleanup
} from './local-service-cleanup'
import { expect, test as base, type TestInfo } from '@playwright/test'
import { waitForRuntimeStopped } from '../../src/main/runtime-stop-confirmation'
import { buildShellProcessEnvironment } from '@aipoch/environment'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import {
  _electron as electron,
  type ElectronApplication,
  type JSHandle,
  type Page
} from 'playwright'
import {
  RuntimeResourceProfiler,
  type RuntimeProfileResult,
  type RuntimeResourceProfilerOptions
} from '../../scripts/performance/runtime-resource-profiler'
import {
  startElectronContentTrace,
  stopElectronContentTrace,
  type ElectronContentTraceArtifact
} from '../../scripts/performance/electron-content-trace'
import { terminateProcessTree } from '../../src/main/process-tree'
import { listWindowsProcesses, windowsProcessIsAlive } from '../../src/main/windows-process-query'
import { terminateWindowsProcessesByIdentity } from '../../src/main/process-tree-windows'
import { processBirthIdentity } from '../../src/main/process-birth-identity'
import { createProjectDbClient } from '../../src/main/projects/prisma-client'
import { NotebookRunRepository } from '../../src/main/notebook/repository'
import { createRootNotebookLane } from '../../src/main/notebook/lane-identity'
import type { NotebookRunRecord } from '../../src/shared/notebook'
import { RendererFailureGate } from './renderer-failure-gate'
import type {
  AgentFrameworkId,
  ConversationSkillImportApprovalRequest
} from '../../src/shared/settings'
import type { UpdateStatus } from '../../src/shared/update'
import { prepareBrandStorageFixture } from './brand-storage-data'
import { captureNativeQuitDialog } from './native-quit-dialog'
import type { PackageOperationSnapshot } from '../../src/shared/session-package'
import { sessionJournalPath } from '../../src/main/session-persistence/journal'
import { createSessionFile, type PersistedChatSession } from '../../src/shared/session-persistence'

const APP_ROOT = resolve(process.cwd())
const FAKE_AGENT_PATH = resolve(APP_ROOT, 'e2e', 'fixtures', 'fake-opencode.mjs')
const FAKE_REMOTEIT_PATH = resolve(APP_ROOT, 'e2e', 'fixtures', 'fake-remoteit.cjs')
const FAKE_PROVIDER_NAME = 'Electron E2E provider'
const WINDOWS_PROCESS_BIRTH_PREFIX = 'windows-creation-time:'

const windowsProcessBirth = (pid: number): string | undefined => {
  const identity = processBirthIdentity(pid)
  return identity?.startsWith(WINDOWS_PROCESS_BIRTH_PREFIX)
    ? identity.slice(WINDOWS_PROCESS_BIRTH_PREFIX.length)
    : undefined
}

const windowsProcessBirthIfLive = (pid: number): string | undefined => {
  if (!windowsProcessIsAlive(pid)) return undefined
  const birth = windowsProcessBirth(pid)
  if (birth !== undefined) return birth
  if (!windowsProcessIsAlive(pid)) return undefined
  throw new Error(`Electron crash simulation cannot read the birth identity for PID ${pid}.`)
}

const windowsProcessIdentityMatches = (pid: number, birth: string): boolean => {
  return windowsProcessBirthIfLive(pid) === birth
}
// Playwright launches Electron through a shell on Windows. Capture both identities while
// they are live so cleanup can still verify survivors after the shell exits.
const captureWindowsElectronTree = async (
  application: ElectronApplication,
  child: ReturnType<ElectronApplication['process']>
): Promise<Map<number, string>> => {
  if (!child.pid) throw new Error('Electron E2E launcher PID is unavailable.')
  const birth =
    child.exitCode == null && child.signalCode == null
      ? windowsProcessBirthIfLive(child.pid)
      : undefined
  const processes = await application.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module')
    const { join } = process.getBuiltinModule('node:path')
    const binding = createRequire(join(app.getAppPath(), 'package.json'))(
      '@aipoch/process-tree-native'
    ) as typeof import('@aipoch/process-tree-native')
    // Capture the fixture app's live tree from inside its root before killing the launcher.
    const members = (): number[] => [process.pid, ...binding.windowsCurrentProcessDescendants()]
    const births = members().map(
      (pid) => [pid, binding.getWindowsProcessCreationTime(pid)] as const
    )
    const current = new Set(members())
    if (!births[0]?.[1]) throw new Error('Could not identify the Electron process.')
    return births.filter(
      (entry): entry is readonly [number, string] =>
        entry[1] !== null &&
        current.has(entry[0]) &&
        binding.getWindowsProcessCreationTime(entry[0]) === entry[1]
    )
  })
  const owned = new Map(processes)
  if (birth !== undefined) owned.set(child.pid, birth)
  return owned
}

const reapWindowsElectronTree = async (owned: Map<number, string>): Promise<void> => {
  const deadline = Date.now() + 10_000
  // An intermediate launcher can exit before taskkill reaches every captured descendant.
  await terminateWindowsProcessesByIdentity(new Map(owned), deadline)
  for (;;) {
    const observed = listWindowsProcesses()
    const liveOwned = new Set<number>()
    for (const [pid, birth] of owned) {
      if (windowsProcessIdentityMatches(pid, birth)) liveOwned.add(pid)
    }
    const discovered = new Map<number, string>()
    for (const { pid, ppid } of observed) {
      if (owned.has(pid) || !liveOwned.has(ppid)) continue
      const birth = windowsProcessBirthIfLive(pid)
      if (birth === undefined) continue
      const current = listWindowsProcesses().find(
        (candidate) => candidate.pid === pid && candidate.ppid === ppid
      )
      if (!current) continue
      const parentBirth = owned.get(ppid)
      if (parentBirth === undefined || !windowsProcessIdentityMatches(ppid, parentBirth)) continue
      if (!windowsProcessIdentityMatches(pid, birth)) continue
      owned.set(pid, birth)
      discovered.set(pid, birth)
    }
    if (discovered.size) await terminateWindowsProcessesByIdentity(discovered, deadline)
    const remaining = observed.filter(({ pid }) => {
      const birth = owned.get(pid)
      return birth !== undefined && windowsProcessIdentityMatches(pid, birth)
    })
    if (remaining.length === 0) {
      return
    }
    if (Date.now() >= deadline)
      throw new Error(
        `Electron E2E cleanup still observes PIDs ${remaining.map(({ pid, ppid, executablePath }) => JSON.stringify({ pid, ppid, executablePath })).join(', ')}.`
      )
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

type E2eWindowMode = 'hidden' | 'normal'

const assertPackagedElectronIdentity = (
  evidence: {
    packaged: boolean
    appPath: string
    executable: string
    version: string
    appImage?: string
    appDir?: string
  },
  environment: NodeJS.ProcessEnv = process.env
): void => {
  const revision = environment.OPEN_SCIENCE_E2E_EXPECTED_BUILD_SHA
  const expected = environment.OPEN_SCIENCE_E2E_EXECUTABLE
  const mounted =
    process.platform === 'linux' &&
    expected?.endsWith('.AppImage') &&
    evidence.appImage === expected &&
    evidence.appDir &&
    evidence.executable === join(evidence.appDir, 'open-science') &&
    evidence.appPath === join(evidence.appDir, 'resources/app.asar')
  if (
    !evidence.packaged ||
    !evidence.appPath.endsWith('app.asar') ||
    (!mounted && evidence.executable !== expected) ||
    (revision && !evidence.version.endsWith(`-nightly.g${revision.slice(0, 7)}`))
  ) {
    throw new Error(`Packaged Electron identity mismatch: ${JSON.stringify(evidence)}`)
  }
}

const electronLaunchTarget = (
  userDataRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { args: string[]; executablePath?: string } => {
  const executablePath = environment.OPEN_SCIENCE_E2E_EXECUTABLE
  return {
    args: [
      `--user-data-dir=${userDataRoot}`,
      ...(platform === 'linux' ? ['--password-store=gnome-libsecret'] : []),
      ...(platform === 'darwin' && !executablePath
        ? [
            '--use-mock-keychain',
            '--require',
            resolve(APP_ROOT, 'e2e/fixtures/mock-credential-identity.cjs')
          ]
        : []),
      ...(executablePath
        ? []
        : ['--require', resolve(APP_ROOT, 'e2e/fixtures/node-runtime-preload.cjs'), APP_ROOT])
    ],
    ...(executablePath ? { executablePath } : {})
  }
}

type LaunchRoots = {
  fakeAgentBinRoot: string
  fakeRemoteItRoot: string
  fakeRemoteItState: string
  storageRoot: string
  userDataRoot: string
}

type ShortcutModifier = 'alt' | 'control' | 'meta' | 'shift'

const observeElectronFlushDiagnostics = async (
  application: Pick<ElectronApplication, 'process' | 'evaluate'>,
  page: Pick<Page, 'evaluate'>,
  record: (line: string) => void
): Promise<() => void> => {
  const prefix = 'E2E_FLUSH '
  const unavailable = (status: string): void =>
    record(JSON.stringify({ timestamp: Date.now(), requestId: '', status }))
  const stdout = application.process().stdout
  if (!stdout) {
    unavailable('stdout-unavailable')
    return () => undefined
  }
  const reader = createInterface({ input: stdout })
  reader.on('line', (line) => {
    if (line.startsWith(prefix)) record(line.slice(prefix.length))
  })
  reader.on('error', () => unavailable('stdout-error'))
  try {
    // Native stdout remains observable after Playwright disconnects the main inspector.
    await application.evaluate(({ BrowserWindow, ipcMain }, prefix) => {
      // The test-owned pipe can close while Electron is still stopping.
      process.stdout.on('error', () => undefined)
      const write = (line: string): void => {
        try {
          process.stdout.write(line + '\n')
        } catch {
          /* Diagnostics must not interrupt IPC. */
        }
      }
      ipcMain.on('sessions:flush-response', (_event, response) => {
        const { requestId, status } = response ?? {}
        if (typeof requestId === 'string' && ['completed', 'conflict', 'failed'].includes(status)) {
          write(prefix + JSON.stringify({ timestamp: Date.now(), requestId, status }))
        }
      })
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.on('console-message', ({ message }) => {
          if (message.startsWith(prefix)) write(message)
        })
      }
    }, prefix)
    await page.evaluate((prefix) => {
      window.api.sessions.onFlushRequest?.(({ requestId }) => {
        console.info(
          prefix + JSON.stringify({ timestamp: Date.now(), requestId, status: 'renderer-received' })
        )
      })
    }, prefix)
  } catch {
    unavailable('observer-installation-failed')
  }
  return () => {
    reader.close()
    // readline pauses its input on close; preserve other consumers of Playwright's shared pipe.
    if (stdout.listenerCount('data') > 0) stdout.resume()
  }
}

// Test-owned restart recovery: choose the existing Retry action once, and only
// after the exact flush that cancelled shutdown has acknowledged a successful save.
const installRestartPersistenceRetry = async (
  application: Pick<ElectronApplication, 'evaluate'>,
  windowId: number,
  timeoutMs: number
): Promise<void> => {
  const install = (): Promise<void> =>
    application.evaluate(
      ({ app, BrowserWindow, ipcMain }, { windowId, timeoutMs }) => {
        const window = BrowserWindow.fromId(windowId)
        if (!window) throw new Error('Electron E2E restart window is unavailable.')
        const contents = window.webContents
        const installed = Symbol.for('open-science.e2e.restart-persistence-retry')
        if (Reflect.get(contents, installed)) return
        const originalSend = contents.send
        const sendDescriptor = Object.getOwnPropertyDescriptor(contents, 'send')
        let requestId: string | undefined
        let status: string | undefined
        let recovering = false
        let settle: ((status: string) => void) | undefined
        const responseChannel = 'sessions:flush-response'
        const onResponse = (
          event: Electron.IpcMainEvent,
          response: { requestId?: string; status?: string }
        ): void => {
          if (event.sender !== contents || !requestId || response?.requestId !== requestId) return
          if (!['completed', 'conflict', 'failed'].includes(response.status ?? '')) return
          status = response.status
          settle?.(status!)
        }
        const restore = (): void => {
          Reflect.deleteProperty(contents, installed)
          if (sendDescriptor) Object.defineProperty(contents, 'send', sendDescriptor)
          else Reflect.deleteProperty(contents, 'send')
          ipcMain.removeListener(responseChannel, onResponse)
          app.removeListener('will-quit', restore)
        }
        Reflect.set(contents, installed, true)
        ipcMain.on(responseChannel, onResponse)
        app.once('will-quit', restore)
        Object.defineProperty(contents, 'send', {
          configurable: true,
          value: (channel: string, ...args: unknown[]) => {
            const payload = args[0] as { requestId?: string; variant?: string } | undefined
            if (channel === 'sessions:flush-request' && !recovering) {
              requestId = payload?.requestId
              status = undefined
            }
            if (
              channel === 'window:close-confirm-request' &&
              payload?.variant === 'persistence-failed' &&
              payload.requestId &&
              requestId &&
              !recovering
            ) {
              recovering = true
              const confirmationId = payload.requestId
              const answer = (response: { ack: true } | { choice: 'retry' | 'cancel' }): void => {
                ipcMain.emit(
                  'window:close-confirm-response',
                  { sender: contents },
                  {
                    requestId: confirmationId,
                    ...response
                  }
                )
              }
              // Act as the test user through the existing confirmation protocol. Never forge a
              // successful flush or a force-quit choice; the retry runs both production gates again.
              answer({ ack: true })
              void (async () => {
                const result =
                  status ??
                  (await new Promise<string>((resolve) => {
                    const timer = setTimeout(() => resolve('timeout'), timeoutMs)
                    settle = (value) => {
                      clearTimeout(timer)
                      resolve(value)
                    }
                  }))
                settle = undefined
                restore()
                answer({ choice: result === 'completed' ? 'retry' : 'cancel' })
              })()
              return
            }
            return originalSend.call(contents, channel, ...args)
          }
        })
      },
      { windowId, timeoutMs }
    )
  try {
    await install()
  } catch (error) {
    if (!String(error).includes('Resulting promise was garbage collected')) throw error
    // The first evaluation may have installed the hooks before its response was lost.
    await install()
  }
}

type ElectronCleanupTarget = {
  close: () => Promise<void>
  forceClose: () => Promise<void>
}

type ElectronCleanupOptions = {
  forcedTimeoutMs: number
  gracefulTimeoutMs: number
  requireGraceful?: boolean
}

const settlesWithin = async (promise: Promise<void>, timeoutMs: number): Promise<boolean> =>
  new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    promise.then(
      () => {
        clearTimeout(timer)
        resolve(true)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })

// Allow platform-specific shutdown latency while keeping each cleanup phase bounded.
const CLEANUP_GRACEFUL_TIMEOUT_MS =
  process.platform === 'win32' ? 30_000 : process.platform === 'darwin' ? 30_000 : 10_000
const CLEANUP_FORCED_TIMEOUT_MS =
  process.platform === 'win32' ? 30_000 : process.platform === 'darwin' ? 20_000 : 10_000
const CLEANUP_REAP_RETRY_DELAY_MS = 100
// POSIX process-tree termination can spend up to 4 seconds per attempt (3 seconds graceful plus
// 1 second SIGKILL confirmation). Two attempts stay within the Linux and macOS forced-cleanup budgets;
// Windows taskkill needs the wider retry window because its completion is asynchronous on hosted CI.
const CLEANUP_REAP_ATTEMPTS = process.platform === 'win32' ? 5 : 2

const closeElectronApplicationForCleanup = async (
  target: ElectronCleanupTarget,
  { gracefulTimeoutMs, forcedTimeoutMs, requireGraceful = false }: ElectronCleanupOptions
): Promise<void> => {
  const forceCloseWithinBudget = async (): Promise<void> => {
    if (await settlesWithin(target.forceClose(), forcedTimeoutMs)) return
    throw new Error(`Electron E2E forced close did not finish within ${forcedTimeoutMs}ms.`)
  }

  let closeError: unknown
  const closing = target.close().catch((error: unknown) => {
    closeError = error
  })
  if (await settlesWithin(closing, gracefulTimeoutMs)) {
    if (closeError === undefined) return
    await forceCloseWithinBudget()
    throw closeError
  }

  await forceCloseWithinBudget()
  if (closeError !== undefined) throw closeError
  if (requireGraceful) {
    throw new Error(`Electron E2E graceful close did not finish within ${gracefulTimeoutMs}ms.`)
  }
}

type BrandState = {
  resources: string
  name: string
  packaged: boolean
  profile: string
  logs: string
  title: string
  menus: string[]
}
type NativeMenuProbe = {
  anchor: { x: number | undefined; y: number | undefined; zoom: number } | null
  shown: boolean
  closed: boolean
  close: () => void
  dispose: () => void
}
type ElectronApp = {
  addCleanupAudit: (audit: () => Promise<void>) => void
  isolatedDataRoot: () => Promise<string>
  captureBackend: () => ReturnType<typeof observeFixtureService>
  captureBrandState: () => Promise<BrandState>
  captureProcessState: () => Promise<{ pid: number; executable: string; home: string }>
  waitForProcessExit: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  restartWithBrandFixture: (
    mode: 'legacy' | 'legacy-config' | 'custom' | 'onboarding'
  ) => Promise<Page>

  readonly page: Page
  openAdditionalRenderer: (options?: { mouseAndTouch?: boolean }) => Promise<Page>
  interceptNextFolderRequest: (
    fault:
      | 'delay-downgrade-reply'
      | 'delay-upgrade'
      | 'delay-revoke'
      | 'lose-revoke-reply'
      | 'disconnect-listing'
  ) => Promise<JSHandle<{ reached: boolean; release: () => void }>>
  readNotebookFixtureRuns: (projectId: string, sessionId: string) => Promise<NotebookRunRecord[]>
  restoreTeamFixtureSession: (serverUrl: string) => Promise<Page>
  authenticatedWebUrl: () => Promise<string>
  allowRendererConsoleError: (text: string) => void
  captureBrowserViewport: () => Promise<Buffer>
  captureMainLog: (name: string) => Promise<string>
  captureWebNetworkState: () => Promise<{
    platform: string
    versions: Record<string, string | undefined>
    proxyDirectives: Record<string, string[]>
  }>
  beginResourceProfile: (options?: RuntimeResourceProfilerOptions) => Promise<void>
  capturePersistedLocaleNativeQuitDialog: () => Promise<{
    buttons: string[]
    detail: string
    includesRendererCatalog: boolean
    message: string
  } | null>
  completeOnboarding: () => Promise<Page>
  routeMarketplaceRequests: (origin: string) => Promise<void>
  configureFileBrowserFixture: () => Promise<void>
  configureFakeAgent: (options?: {
    crossFramework?: boolean
    providerBaseUrl?: string
  }) => Promise<Page>
  setNotebookMemorySample: (
    status: 'healthy' | 'pressured' | 'unavailable',
    delayMs?: number
  ) => Promise<void>
  configureLiveAgent: (
    settingsPath: string,
    model: string,
    credentialProfile?: string,
    framework?: AgentFrameworkId
  ) => Promise<Page>
  createTestDirectory: (name: string) => Promise<string>
  holdNextFakeSessionCreate: () => Promise<{ started: string; release: string; closed: string }>
  configureSessionPackageDialogs: (options?: {
    availableBytes?: number
    cancelSave?: boolean
  }) => Promise<string>
  observeSensitiveExportDialog: () => Promise<JSHandle<Electron.MessageBoxOptions[]>>
  restartWithPackage: (path: string) => Promise<Page>
  emitPackageFileOpen: (path: string) => Promise<void>
  emitBrowserImport: (url: string) => Promise<void>
  emitSessionPackageProgress: (snapshot: PackageOperationSnapshot) => Promise<void>
  emitSkillImportApprovalRequest: (request: ConversationSkillImportApprovalRequest) => Promise<void>
  emitUpdateStatus: (status: UpdateStatus) => Promise<void>
  enableFakeRemoteIt: () => Promise<Page>
  findOverlayIsVisible: () => Promise<boolean>
  captureFindOverlay: () => Promise<Buffer>
  launchSecondInstance: () => Promise<Page>
  mainWindowState: () => Promise<{ minimized: boolean; visible: boolean }>
  observeMainWindowMenuPopup: (offset: number) => Promise<JSHandle<NativeMenuProbe>>
  serveVideoPreviewsFrom: (origin: string) => Promise<void>
  trustLoopbackCertificate: (
    certificate: string,
    target?: 'source-preview' | 'main'
  ) => Promise<void>
  setDefaultSessionCookie: (url: string) => Promise<void>
  readClipboardText: () => Promise<string>
  observeNativeFileReveal: () => Promise<JSHandle<{ revealed: string[]; opened: string[] }>>
  markResourceProfilePhase: (phase: string) => Promise<void>
  pressMainWindowShortcut: (key: string, modifiers: ShortcutModifier[]) => Promise<void>
  readFakeAgentPrompts: () => Promise<readonly Readonly<{ sessionId: string; prompt: string }>[]>
  close: (gracefulTimeoutMs?: number) => Promise<void>
  requestMainWindowClose: () => Promise<void>
  restoreDelegatedHandoffCleanup: (childName: string) => Promise<void>
  emitPreviewContextMenuAtCssPoint: (point: { x: number; y: number }) => Promise<void>
  showMainWindow: () => Promise<void>
  ignoreNativeMouseEvents: () => Promise<void>
  restart: (options?: {
    resourceProfilePhase?: string
    gracefulTimeoutMs?: number
    retryPersistence?: boolean
  }) => Promise<Page>
  restartAfterCrash: (options?: { force?: boolean }) => Promise<Page>
  restartWithCorruptHistoricalSessionFile: (projectId: string) => Promise<Page>
  restartWithRawSessionFileFixture: (fixture: {
    projectId: string
    sessionId: string
    contents: string
  }) => Promise<Page>
  restartWithSessionFixture: (
    session: PersistedChatSession,
    notebookRuns?: NotebookRunRecord[],
    ...additionalSessions: PersistedChatSession[]
  ) => Promise<Page>
  sabotageDelegatedHandoffCleanup: (childName: string) => Promise<void>
  recordResourceTiming: (name: string, durationMs: number) => void
  captureResourceTimings: (prefix?: string) => Promise<void>
  sampleResourceProfileNow: () => Promise<void>
  setMainWindowSize: (width: number, height: number) => Promise<void>
  setMainWindowSizeAndViewport: (width: number, height: number) => Promise<void>
  auditSourceAttachments: () => Promise<JSHandle<boolean[]>>
  disconnectDesktopRuntime: () => Promise<void>
  captureSaveAs: (path: string) => Promise<void>
  captureGuestDownload: (url: string, path: string | null) => Promise<void>
  crashBrowserGuest: (url: string) => Promise<void>
  pressSourcePreviewShortcut: (
    url: string,
    key: string,
    modifiers?: ShortcutModifier[]
  ) => Promise<void>
  setMainWindowZoomFactor: (factor: number) => Promise<void>
  finishResourceProfile: () => Promise<RuntimeProfileResult>
}

const launchEnvironment = (
  storageRoot: string,
  fakeAgentBinRoot?: string,
  inheritedEnvironment: NodeJS.ProcessEnv = process.env,
  fakeRemoteItRoot?: string,
  windowMode: E2eWindowMode = 'hidden',
  sessionPerformanceTrace = false
): Record<string, string> => {
  const environment: Record<string, string> = {}

  for (const [key, value] of Object.entries(inheritedEnvironment)) {
    if (value !== undefined && key !== 'ELECTRON_RENDERER_URL') environment[key] = value
  }

  {
    // Acceptance processes must not discover the operator's provider credentials, home files,
    // or shared credential-bootstrap lock. Keep only OS launch inputs and fixture controls.
    const osInputs = new Set([
      'path',
      'pathext',
      'systemroot',
      'windir',
      'comspec',
      'temp',
      'tmp',
      'tmpdir',
      'number_of_processors',
      'processor_architecture',
      'systemdrive',
      // Keep the operator's transport policy while isolating provider credentials. Network
      // acceptance must not silently become a direct connection when HOME is isolated.
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
      // Keep the test display and Secret Service session when isolating Linux HOME.
      'display',
      'xauthority',
      'dbus_session_bus_address',
      'xdg_runtime_dir',
      'xdg_current_desktop',
      'desktop_session',
      'gnome_desktop_session_id',
      'kde_full_session',
      'kde_session_version'
    ])
    if (process.platform === 'win32')
      // Native OpenSSH requires ProgramData during initialization, even for version/config queries.
      for (const key of ['programfiles', 'programfiles(x86)', 'programw6432', 'programdata'])
        osInputs.add(key)
    for (const key of Object.keys(environment)) {
      if (
        !osInputs.has(key.toLowerCase()) &&
        !key.startsWith('OPEN_SCIENCE_E2E_') &&
        key !== 'OPEN_SCIENCE_WINDOWS_APPCONTAINER_CERT' &&
        key !== 'OPEN_SCIENCE_BROWSER_IMPORT_DISCOVERY_PORT' &&
        key !== 'OPEN_SCIENCE_ALLOW_MULTI_INSTANCE' &&
        key !== 'OPEN_SCIENCE_WEB_PORT' &&
        key !== 'OPEN_SCIENCE_MICROMAMBA_BIN'
      )
        delete environment[key]
    }
    // Retain OS installation inputs even when user state is isolated.
    if (process.platform === 'win32') {
      Object.assign(environment, buildShellProcessEnvironment('win32', inheritedEnvironment))
      // Plain environment snapshots (including worker copies) can have differently cased keys.
      const systemPath = (name: string): string | undefined =>
        Object.entries(environment).find(([key]) => key.toLowerCase() === name)?.[1]
      const windowsRoot = systemPath('systemroot') ?? systemPath('windir')
      // Fresh test profiles need built-in cmdlets, not the runner's AllUsers module collection.
      if (windowsRoot) {
        for (const key of Object.keys(environment))
          if (key.toLowerCase() === 'psmodulepath') delete environment[key]
        environment.PSModulePath = win32.join(
          windowsRoot,
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'Modules'
        )
      }
    }
    const fixtureHome = join(dirname(storageRoot), 'isolated home')
    environment.HOME = fixtureHome
    environment.USERPROFILE = fixtureHome
    environment.APPDATA = join(fixtureHome, 'AppData', 'Roaming')
    const localAppData =
      process.platform === 'win32'
        ? Object.entries(inheritedEnvironment).find(
            ([key]) => key.toLowerCase() === 'localappdata'
          )?.[1]
        : undefined
    environment.LOCALAPPDATA = localAppData ?? join(fixtureHome, 'AppData', 'Local')
    environment.XDG_CONFIG_HOME = join(fixtureHome, '.config')
    environment.XDG_DATA_HOME = join(fixtureHome, '.local', 'share')
    environment.OPEN_SCIENCE_E2E_ISOLATE_HOME = '1'
  }
  environment.OPEN_SCIENCE_INSTALLATION_STATE_ROOT = join(storageRoot, 'installation-state')
  environment.OPEN_SCIENCE_CONFIG_ROOT = storageRoot
  environment.OPEN_SCIENCE_USER_DATA = join(dirname(storageRoot), 'electron-profile')
  environment.OPEN_SCIENCE_STORAGE_ROOT = storageRoot
  environment.OPEN_SCIENCE_E2E_STORAGE_ROOT = storageRoot
  environment.OPEN_SCIENCE_E2E_HANDOFF_CAPTURE_ROOT = join(storageRoot, 'e2e-handoff-captures')
  environment.OPEN_SCIENCE_E2E_WINDOW_MODE = windowMode
  if (environment.OPEN_SCIENCE_WINDOWS_APPCONTAINER_CERT === '1') {
    environment.OPEN_SCIENCE_E2E_APPCONTAINER_DENIED_FILE = join(
      dirname(storageRoot),
      'outside-granted-roots.txt'
    )
  }
  // CONFIG_ROOT isolates the tool cache. Preserve LOCALAPPDATA: Windows derives the native
  // AppContainer Temp drive from it, independently of the TEMP/TMP environment variables.
  if (sessionPerformanceTrace) environment.OPEN_SCIENCE_PERF_SESSION_TRACE = '1'
  if (process.platform === 'darwin' && inheritedEnvironment.OPEN_SCIENCE_SELF_UPDATE_ACCEPTANCE) {
    // Foundation's native updater cache must follow the fixture home alongside Node and Electron.
    environment.CFFIXED_USER_HOME = environment.HOME
  }
  if (fakeRemoteItRoot) {
    environment.OPEN_SCIENCE_FAKE_REMOTEIT_STATE = join(
      dirname(storageRoot),
      'fake-remoteit-state.json'
    )
    environment.OPEN_SCIENCE_REMOTEIT_BIN =
      process.platform === 'win32' ? process.execPath : join(fakeRemoteItRoot, 'remoteit')
    if (process.platform !== 'win32')
      environment.PATH = fakeRemoteItRoot + delimiter + environment.PATH
  }
  if (fakeAgentBinRoot) {
    const inheritedPath = Object.entries(environment).find(
      ([key]) => key.toLowerCase() === 'path'
    )?.[1]
    for (const key of Object.keys(environment)) {
      if (key.toLowerCase() === 'path') delete environment[key]
    }
    environment.OPEN_SCIENCE_AGENT_FRAMEWORK = 'opencode'
    environment.PATH = `${fakeAgentBinRoot}${delimiter}${inheritedPath ?? ''}`
  }
  return environment
}

/** Hold only new service attachments so manual recovery can be exercised after automatic retries. */
const setFixtureServiceReconnectBlocked = (_electron: unknown, blocked: boolean): void => {
  const net = process.getBuiltinModule('node:net')
  const prototype = net.Socket.prototype as typeof net.Socket.prototype & {
    fixtureOriginalConnect?: typeof net.Socket.prototype.connect
  }
  if (!blocked) {
    if (prototype.fixtureOriginalConnect) {
      prototype.connect = prototype.fixtureOriginalConnect
      delete prototype.fixtureOriginalConnect
    }
    return
  }
  if (prototype.fixtureOriginalConnect) return
  const connect = prototype.connect
  prototype.fixtureOriginalConnect = connect
  prototype.connect = function (this: import('node:net').Socket, ...args: unknown[]) {
    const result = Reflect.apply(connect, this, args)
    if (/os-desktop-|open-science-/.test(JSON.stringify(args)))
      this.once('connect', () => this.destroy())
    return result
  } as typeof connect
}

/** Playwright serializes this callback into Electron's main process; keep it self-contained. */
const disconnectFixtureServiceConnection = (
  electron?: Pick<typeof import('electron'), 'BrowserWindow' | 'ipcMain'>,
  timing?: 'during-preflight' | 'after-preflight' | void
): { url: string; destroyed: boolean } | Promise<{ url: string; destroyed: boolean }> => {
  type Socket = {
    readable?: boolean
    writable?: boolean
    destroyed?: boolean
    _handle?: { constructor: { name: string } }
    destroy(): void
    [key: symbol]: unknown
  }
  const handles = (
    process as NodeJS.Process & { _getActiveHandles(): Socket[] }
  )._getActiveHandles()
  const matches = handles.flatMap((socket) => {
    if (
      !socket.readable ||
      !socket.writable ||
      socket.destroyed ||
      socket._handle?.constructor.name !== 'Pipe'
    )
      return []
    const websocket = Object.getOwnPropertySymbols(socket)
      .map(
        (key) => socket[key] as { _socket?: Socket; url?: string; readyState?: number } | undefined
      )
      .find(
        (owner) =>
          owner?._socket === socket &&
          owner.url === 'ws://localhost/desktop' &&
          owner.readyState === 1
      )
    return websocket ? [{ socket, websocket }] : []
  })
  if (matches.length !== 1)
    throw new Error(`Expected one verified Desktop service pipe, found ${matches.length}.`)
  const { socket, websocket } = matches[0]
  if (timing) {
    if (!electron) throw new Error('Electron is required to schedule service disconnection.')
    if (timing === 'after-preflight') {
      electron.ipcMain.prependOnceListener('sessions:flush-response', () => socket.destroy())
    } else {
      const contents = electron.BrowserWindow.getAllWindows()[0].webContents
      const send = contents.send
      contents.send = (channel, ...args) => {
        if (channel === 'sessions:flush-request') {
          contents.send = send
          socket.destroy()
        }
        send.call(contents, channel, ...args)
      }
    }
  } else {
    // Inspector evaluation can interrupt a native Pipe read; destroy on the normal event loop.
    return new Promise((resolve) => {
      setImmediate(() => {
        socket.destroy()
        resolve({ url: websocket.url!, destroyed: socket.destroyed === true })
      })
    })
  }
  return { url: websocket.url!, destroyed: socket.destroyed === true }
}

const hasFixtureReconnected = (
  before: { phase: string; epoch: number },
  after: { phase: string; epoch: number },
  previousGeneration: string,
  currentGeneration: string | undefined
): boolean =>
  before.phase === 'connected' &&
  after.phase === 'connected' &&
  after.epoch > before.epoch &&
  previousGeneration === currentGeneration

const configurePackagedMacKeychain = async (environment: NodeJS.ProcessEnv): Promise<void> => {
  const keychain = environment.OPEN_SCIENCE_E2E_MACOS_KEYCHAIN
  if (process.platform !== 'darwin' || !environment.OPEN_SCIENCE_E2E_EXECUTABLE || !keychain) return
  // Keychain search preferences follow HOME, so configure only this fixture's isolated home.
  if (!environment.HOME) throw new Error('Packaged Keychain setup requires an isolated HOME.')
  await mkdir(join(environment.HOME, 'Library', 'Preferences'), { recursive: true })
  execFileSync('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', keychain], {
    env: environment,
    timeout: 10_000,
    stdio: 'pipe'
  })
}

const launchOpenScience = async (
  { storageRoot, userDataRoot, fakeAgentBinRoot }: LaunchRoots,
  fakeAgentEnabled: boolean,
  fakeRemoteItEnabled: boolean,
  fakeRemoteItRoot: string,
  windowMode: E2eWindowMode,
  sessionPerformanceTrace: boolean,
  packagePath?: string
): Promise<ElectronApplication> => {
  // Packaged launches have no source preload to create isolated Windows known folders.
  // Runtime metadata reads Downloads during bootstrap, before Chromium initializes its profile.
  const fixtureHome = join(dirname(storageRoot), 'isolated home')
  await Promise.all(
    [join(fixtureHome, 'AppData', 'Roaming'), join(fixtureHome, 'Downloads')].map((directory) =>
      mkdir(directory, { recursive: true })
    )
  )
  const environment = launchEnvironment(
    storageRoot,
    fakeAgentEnabled ? fakeAgentBinRoot : undefined,
    process.env,
    fakeRemoteItEnabled ? fakeRemoteItRoot : undefined,
    windowMode,
    sessionPerformanceTrace
  )
  await configurePackagedMacKeychain(environment)
  const application = await electron.launch({
    ...electronLaunchTarget(userDataRoot),
    args: [...electronLaunchTarget(userDataRoot).args, ...(packagePath ? [packagePath] : [])],
    cwd: fakeRemoteItEnabled ? fakeRemoteItRoot : APP_ROOT,
    // Opt-in recordings stay outside disposable fixture profiles for before/after evidence.
    ...(process.env.OPEN_SCIENCE_E2E_VIDEO_DIR
      ? {
          recordVideo: {
            dir: process.env.OPEN_SCIENCE_E2E_VIDEO_DIR,
            size: { width: 1280, height: 900 }
          }
        }
      : {}),
    env: {
      ...environment,
      ...(process.platform === 'darwin' && !process.env.OPEN_SCIENCE_E2E_EXECUTABLE
        ? {
            NODE_OPTIONS: `--require=${JSON.stringify(resolve(APP_ROOT, 'e2e/fixtures/mock-node-credentials.cjs'))}`
          }
        : {}),
      OPEN_SCIENCE_CONFIG_ROOT: storageRoot,
      OPEN_SCIENCE_USER_DATA: userDataRoot
    }
  })

  // Linux source certification requires an unlocked Secret Service on its test D-Bus session.
  // Both ordinary Node and Electron use that same vault; no plaintext test fallback.

  return application
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const writeFakeAgentLauncher = async (binRoot: string): Promise<void> => {
  await mkdir(binRoot, { recursive: true })

  if (process.platform === 'win32') {
    await writeFile(
      join(binRoot, 'opencode.cmd'),
      `@echo off\r\n"${process.execPath}" "${FAKE_AGENT_PATH}" %*\r\n`,
      'utf8'
    )
    return
  }

  const launcher = join(binRoot, 'opencode')
  await writeFile(
    launcher,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(FAKE_AGENT_PATH)} "$@"\n`,
    'utf8'
  )
  await chmod(launcher, 0o755)
}

const writeFakeRemoteItCommands = async (root: string): Promise<void> => {
  await mkdir(root, { recursive: true })
  if (process.platform !== 'win32') {
    // The provider discovers PATH before its environment override. The backend
    // can also run in a different directory from its launching desktop process.
    await writeFile(
      join(root, 'remoteit'),
      `#!/bin/sh
cd "$(dirname "$0")" || exit 1
exec "${process.execPath}" "$@"
`,
      { mode: 0o700 }
    )
  }
  const source = `require(${JSON.stringify(FAKE_REMOTEIT_PATH)})\n`
  await Promise.all(
    ['exec-gql', 'service', 'status', 'version'].map((command) =>
      writeFile(join(root, command), source, 'utf8')
    )
  )
}

const removeTreeForCleanup = async (root: string): Promise<void> => {
  // Keep retries outside recursive rm so they cannot multiply with directory depth.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(root, { force: true, maxRetries: 0, recursive: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (
        !['EBUSY', 'ENOTEMPTY', 'EMFILE', 'ENFILE', 'EPERM'].includes(code ?? '') ||
        attempt === 4
      )
        throw error
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)))
    }
  }
}

const makeTreeWritable = async (root: string): Promise<void> => {
  await chmod(root, 0o700).catch(() => undefined)
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])

  await Promise.all(
    entries.map(async (entry) => {
      const path = join(root, entry.name)
      if (entry.isDirectory()) await makeTreeWritable(path)
      else if (!entry.isSymbolicLink()) await chmod(path, 0o600).catch(() => undefined)
    })
  )
}

// Protection may outlive Electron. Never erase its ownership/rollback evidence just because
// the desktop process exited, including when a UAC removal request was cancelled.
const assertProtectionCleanup = async (storageRoot: string): Promise<void> => {
  const sandboxRoot = join(storageRoot, 'notebook-sandbox')
  let installations: string[]
  try {
    installations = await readdir(sandboxRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const installation of installations) {
    const root = join(sandboxRoot, installation)
    const records = await readdir(root)
    const pending = records.some((name) =>
      ['receipt.json', 'creating.json', 'acl-state.json', 'receipt.json.tmp'].includes(name)
    )
    const leases = records.includes('acl-leases') ? await readdir(join(root, 'acl-leases')) : []
    if (pending || leases.length > 0) {
      throw new Error(
        'Notebook protection cleanup is unverified; retain the profile and ownership records.'
      )
    }
  }
}

// A finally error must not replace the failing assertion or restart error that led to cleanup.
const runWithCleanup = async <T>(
  body: () => Promise<T>,
  cleanup: () => Promise<void>
): Promise<T> => {
  let result!: T
  let bodyError: unknown
  let failed = false
  try {
    result = await body()
  } catch (error) {
    failed = true
    bodyError = error
  }
  try {
    await cleanup()
  } catch (cleanupError) {
    if (failed) {
      throw new AggregateError(
        [bodyError, cleanupError],
        `Test body and cleanup failed; first error: ${String(bodyError)}`,
        { cause: bodyError }
      )
    }
    throw cleanupError
  }
  if (failed) throw bodyError
  return result
}

const waitForRendererReady = async (page: Page): Promise<void> => {
  const deadline = performance.now() + (process.platform === 'win32' ? 180_000 : 90_000)
  const remainingTimeout = (): number => Math.max(1, deadline - performance.now())
  await page.waitForLoadState('domcontentloaded', { timeout: remainingTimeout() })
  // Hosted Windows spent 89s applying the real schema before application composition began.
  // Keep readiness bounded and share its budget with settings; the fixture owns startup time
  // independently of the test body's assertion budget.
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const bridge = globalThis as unknown as {
            api: { databaseStartup: { getState: () => Promise<{ phase: string }> } }
          }
          // Preserve startup diagnostics when a migration blocks before the journey can begin.
          return await bridge.api.databaseStartup.getState()
        }),
      { timeout: remainingTimeout() }
    )
    .toMatchObject({ phase: 'ready' })
  await page
    .getByTestId('settings-startup-loading')
    .waitFor({ state: 'hidden', timeout: remainingTimeout() })
}

const applyHiddenWindowPresentation = async (
  page: Page,
  windowMode: E2eWindowMode
): Promise<void> => {
  // Hidden BrowserWindows do not produce animation frames reliably, so make
  // presentation buffers commit immediately without changing normal-window tests.
  if (windowMode === 'hidden') await page.emulateMedia({ reducedMotion: 'reduce' })
}

const openMainWindow = async (
  application: ElectronApplication,
  rendererFailures: RendererFailureGate,
  windowMode: E2eWindowMode,
  onFirstReady?: (page: Page) => Promise<void>
): Promise<Page> => {
  // Windows runners can spend the same startup budget used by renderer readiness before
  // creating the first BrowserWindow. Keep Playwright's event wait aligned with that budget
  // instead of failing at its 30-second default.
  const page = await application.firstWindow({
    timeout: process.platform === 'win32' ? 180_000 : 30_000
  })
  if (process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE) {
    await page.route(
      'https://statics.aipoch.com/open-science/usecases/**/{cover,gallery-cover}.png',
      (route) =>
        route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><rect width="640" height="360" fill="#e7e5df"/></svg>'
        })
    )
  }
  await applyHiddenWindowPresentation(page, windowMode)
  await rendererFailures.observe(page)
  await waitForRendererReady(page)
  await onFirstReady?.(page)
  return page
}

const enableRendererRuntimeProfiling = async (page: Page): Promise<void> => {
  await page.evaluate(() => {
    ;(globalThis as typeof globalThis & { __OPEN_SCIENCE_PERF_PROFILE__?: boolean })[
      '__OPEN_SCIENCE_PERF_PROFILE__'
    ] = true
  })
}

class ElectronAppHarness implements ElectronApp {
  private readonly cleanupAudits: Array<() => Promise<void>> = []

  addCleanupAudit(audit: () => Promise<void>): void {
    this.cleanupAudits.push(audit)
  }
  private application: ElectronApplication | undefined
  private applicationProcess: ReturnType<typeof spawn> | undefined
  private currentPage: Page | undefined
  private mainLogDirectory: string | undefined
  private flushTimeline = ''
  private stopFlushDiagnostics: (() => void) | undefined
  private fakeAgentEnabled = false
  private fakeRemoteItEnabled = false
  private readonly rendererFailures = new RendererFailureGate()
  private resourceProfiler: RuntimeResourceProfiler | undefined
  private rendererRuntimeProfilingArmed = false
  private electronTraceArmed = false
  private electronTraceSequence = 0
  private electronTrace: { heapProfile: boolean } | undefined
  private readonly electronTraceArtifacts: ElectronContentTraceArtifact[] = []
  private readonly sabotagedDelegatedHandoffs = new Map<string, string>()

  private constructor(
    private readonly testRoot: string,
    private readonly roots: LaunchRoots,
    private readonly windowMode: E2eWindowMode
  ) {}

  static async create(
    windowMode: E2eWindowMode,
    testInfo: Pick<TestInfo, 'attach'>
  ): Promise<ElectronAppHarness> {
    const testRoot = await mkdtemp(
      join(
        tmpdir(),
        process.env.OPEN_SCIENCE_WINDOWS_APPCONTAINER_CERT === '1'
          ? 'open-science-electron-e2e-程序-한글-'
          : 'open-science-electron-e2e-'
      )
    )
    const canonicalRoot = await realpath(testRoot)
    const harness = new ElectronAppHarness(
      testRoot,
      {
        fakeAgentBinRoot: join(testRoot, 'fake-agent-bin'),
        fakeRemoteItRoot: join(testRoot, 'fake-remoteit'),
        fakeRemoteItState: join(testRoot, 'fake-remoteit-state.json'),
        storageRoot: join(canonicalRoot, 'storage'),
        userDataRoot: join(canonicalRoot, 'electron-profile')
      },
      windowMode
    )
    try {
      await mkdir(harness.roots.storageRoot, { recursive: true })
      if (process.env.OPEN_SCIENCE_WINDOWS_APPCONTAINER_CERT === '1') {
        await writeFile(join(testRoot, 'outside-granted-roots.txt'), 'isolation witness', 'utf8')
      }
      await writeFile(harness.roots.fakeRemoteItState, JSON.stringify({ services: [] }), 'utf8')
      await writeFakeAgentLauncher(harness.roots.fakeAgentBinRoot)
      await writeFakeRemoteItCommands(harness.roots.fakeRemoteItRoot)
      await harness.launch()
      // Specs start from English copy regardless of the Windows account's language. Set this
      // only for a fresh fixture; relaunches must retain locale choices made by the test.
      await harness.page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
      return harness
    } catch (error) {
      await harness
        .captureMainLog('startup-failure.log')
        .then((path) =>
          testInfo.attach('startup-main-process-log', { path, contentType: 'text/plain' })
        )
        .catch(() => undefined)
      try {
        await harness.dispose()
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Electron fixture startup and cleanup failed.'
        )
      }
      throw error
    }
  }

  get page(): Page {
    if (!this.currentPage) throw new Error('Electron application is not running.')
    return this.currentPage
  }

  allowRendererConsoleError(text: string): void {
    this.rendererFailures.allowConsoleError(text)
  }

  async captureBrowserViewport(): Promise<Buffer> {
    // Chromium's screenshot emulation can lay out the child webview at the
    // width of the entire window. Read the actual composed Electron surface.
    const window = await this.runningApplication.browserWindow(this.page)
    try {
      const png = await window.evaluate(async (main) =>
        (await main.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }))
          .toPNG()
          .toString('base64')
      )
      return Buffer.from(png, 'base64')
    } finally {
      await window.dispose()
    }
  }

  async captureMainLog(name: string): Promise<string> {
    if (!/^[a-z0-9-]+\.log$/u.test(name)) throw new Error(`Invalid E2E log name: ${name}`)
    const evidenceRoot = resolve('.scratch', 'notebook-lifecycle-e2e', 'evidence')
    await mkdir(evidenceRoot, { recursive: true })
    const destination = join(evidenceRoot, name)
    if (!this.mainLogDirectory) throw new Error('Electron log directory is unavailable.')
    await copyFile(join(this.mainLogDirectory, 'main.log'), destination)
    // Business owners now log in the isolated Node configuration root. Preserve these before
    // fixture teardown removes it, including backend startup stderr from each desktop launch.
    const backendLogDirectory = join(this.roots.storageRoot, 'logs')
    const backendLogs = await readdir(backendLogDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const file of backendLogs.sort()) {
      if (file !== 'main.log' && !/^desktop-backend-\d+-\d+\.log$/u.test(file)) continue
      await appendFile(
        destination,
        `\n--- Node backend: ${file} ---\n${await readFile(join(backendLogDirectory, file), 'utf8')}`
      )
    }
    const sandboxRoot = join(this.roots.storageRoot, 'notebook-sandbox')
    for (const installation of await readdir(sandboxRoot).catch(() => [])) {
      const state = await readFile(join(sandboxRoot, installation, 'acl-state.json'), 'utf8').catch(
        () => undefined
      )
      if (!state) continue
      const { leases } = JSON.parse(state) as {
        leases: Array<{ grants: Array<{ path: string; access: string }> }>
      }
      await appendFile(
        destination,
        `\n--- Active Notebook ACL roots ---\n${JSON.stringify(leases.map(({ grants }) => grants.map(({ path, access }) => ({ path, access }))))}\n`
      )
    }
    if (this.flushTimeline) {
      await appendFile(
        destination,
        `\n--- Electron E2E flush timeline ---\n${this.flushTimeline}`
      ).catch(() => undefined)
    }
    return destination
  }

  async beginResourceProfile(options: RuntimeResourceProfilerOptions = {}): Promise<void> {
    if (this.resourceProfiler) throw new Error('Runtime resource profiling is already active.')
    const traceRequested = process.env.OPEN_SCIENCE_PERF_ELECTRON_TRACE === '1'
    const heapProfileRequested = process.env.OPEN_SCIENCE_PERF_ELECTRON_HEAP_PROFILE === '1'
    this.electronTraceArmed = traceRequested || heapProfileRequested
    this.rendererRuntimeProfilingArmed = true
    const profileDataRoot = join(this.testRoot, 'profile-data')
    await mkdir(profileDataRoot, { recursive: true })
    await this.close()
    const settingsPath = join(this.roots.storageRoot, 'settings.json')
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>
    settings.dataRoot = profileDataRoot
    await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    await this.launch()
    const dataRoot = await this.page.evaluate(
      async () => (await window.api.storage.getInfo()).dataRoot
    )
    if (dataRoot !== profileDataRoot) {
      throw new Error('Runtime resource profile did not activate its isolated data root.')
    }
    const profiler = new RuntimeResourceProfiler({
      ...options,
      dataRoot,
      storageRoot: this.roots.storageRoot
    })
    this.resourceProfiler = profiler
    await profiler.attach(this.runningApplication)
  }

  async capturePersistedLocaleNativeQuitDialog(): Promise<{
    buttons: string[]
    detail: string
    includesRendererCatalog: boolean
    message: string
  } | null> {
    return this.runningApplication.evaluate(captureNativeQuitDialog)
  }

  async markResourceProfilePhase(phase: string): Promise<void> {
    if (!this.resourceProfiler) throw new Error('Runtime resource profiling is not active.')
    this.resourceProfiler.markPhase(phase)
    await this.resourceProfiler.sampleNow()
  }

  recordResourceTiming(name: string, durationMs: number): void {
    this.resourceProfiler?.recordTiming(name, durationMs)
  }

  async captureResourceTimings(prefix = ''): Promise<void> {
    if (!this.resourceProfiler) return
    const collect = (): { name: string; duration: number }[] => {
      const names = new Set([
        'open-science:ipc-registration',
        'open-science:renderer-bootstrap',
        'open-science:i18n-init',
        'open-science:i18n-locale-switch',
        'open-science:persistence-runtime-lookup-fallback',
        'open-science:persistence-runtime-lookup-catalog',
        'open-science:persistence-runtime-lookup-ownership',
        'open-science:persistence-runtime-lookup-read',
        'open-science:persistence-runtime-lookup-targeted',
        'open-science:startup-imports',
        'open-science:renderer-runtime-event-batch',
        'open-science:renderer-runtime-event-apply'
      ])
      const timings = performance
        .getEntriesByType('measure')
        .filter(
          (entry) => names.has(entry.name) || entry.name.startsWith('open-science:ipc-surface:')
        )
        .map(({ name, duration }) => ({ name, duration }))
      for (const name of new Set([...names, ...timings.map(({ name }) => name)])) {
        performance.clearMeasures(name)
      }
      for (const entry of performance.getEntriesByType('paint')) {
        if (entry.name === 'first-paint' || entry.name === 'first-contentful-paint') {
          timings.push({ name: entry.name, duration: entry.startTime })
        }
      }
      return timings
    }
    for (const timing of [
      ...(await this.runningApplication.evaluate(collect)),
      ...(await this.page.evaluate(collect))
    ])
      this.resourceProfiler.recordTiming(prefix + timing.name, timing.duration)
  }

  async sampleResourceProfileNow(): Promise<void> {
    if (!this.resourceProfiler) throw new Error('Runtime resource profiling is not active.')
    await this.resourceProfiler.sampleNow()
  }

  async finishResourceProfile(): Promise<RuntimeProfileResult> {
    const profiler = this.resourceProfiler
    if (!profiler) throw new Error('Runtime resource profiling is not active.')
    await this.stopElectronTrace()
    this.resourceProfiler = undefined
    profiler.detach()
    const result = await profiler.finish()
    await Promise.all(
      this.electronTraceArtifacts.map(async ({ path }, index) =>
        copyFile(path, join(result.outputDirectory, `electron-trace-${index + 1}.json`))
      )
    )
    return result
  }

  // Keep real renderer/preload navigation while replacing the external SSH directory read.
  // This isolated Electron process is disposed after the test, including its IPC handler.
  async configureFileBrowserFixture(): Promise<void> {
    await this.runningApplication.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('compute:list-dir')
      ipcMain.handle('compute:list-dir', () => ({
        entries: [],
        truncated: false,
        roots: { home: '/home/fixture', scratch: '/scratch/fixture' },
        resolvedPath: '/home/fixture'
      }))
    })
    await this.page.evaluate(async () => {
      const bridge = window as unknown as {
        api: {
          compute: {
            create: (request: { sshAlias: string; displayName: string }) => Promise<unknown>
            bookmarksSet: (providerId: string, paths: string[]) => Promise<unknown>
          }
        }
      }
      await bridge.api.compute.create({
        sshAlias: 'a11y-fixture',
        displayName: 'Accessibility fixture'
      })
      await bridge.api.compute.bookmarksSet('ssh:a11y-fixture', ['/scratch/fixture/pinned'])
    })
  }

  async interceptNextFolderRequest(
    fault:
      | 'delay-downgrade-reply'
      | 'delay-upgrade'
      | 'delay-revoke'
      | 'lose-revoke-reply'
      | 'disconnect-listing'
  ): Promise<JSHandle<{ reached: boolean; release: () => void }>> {
    return this.runningApplication.evaluateHandle(({ ipcMain }, fault) => {
      const channel = {
        'delay-downgrade-reply': 'local-fs:granted-roots:set-access',
        'delay-upgrade': 'local-fs:granted-roots:set-access',
        'delay-revoke': 'local-fs:granted-roots:remove',
        'lose-revoke-reply': 'local-fs:granted-roots:remove',
        'disconnect-listing': 'local-fs:list-dir'
      }[fault]
      const handlers = Reflect.get(ipcMain, '_invokeHandlers') as Map<
        string,
        (...args: unknown[]) => Promise<unknown>
      >
      const original = handlers.get(channel)
      if (!original) throw new Error(`Missing folder handler for ${channel}`)
      const gate = Promise.withResolvers<void>()
      const probe = { reached: false, release: () => gate.resolve() }
      handlers.set(channel, async (...args) => {
        handlers.set(channel, original)
        if (fault === 'disconnect-listing') {
          probe.reached = true
          const error = new Error('Desktop runtime is disconnected.')
          error.name = 'DesktopRuntimeWriteNotSubmittedError'
          throw error
        }
        if (fault === 'delay-upgrade' || fault === 'delay-revoke') {
          probe.reached = true
          await gate.promise
          return original(...args)
        }
        const result = await original(...args)
        probe.reached = true
        if (fault === 'delay-downgrade-reply') {
          await gate.promise
          return result
        }
        throw new Error('Fixture lost folder change acknowledgement')
      })
      return probe
    }, fault)
  }

  async openAdditionalRenderer({ mouseAndTouch = false } = {}): Promise<Page> {
    const next = this.runningApplication.waitForEvent('window')
    await this.runningApplication.evaluate(({ app }, mixedInput) => {
      const { createRequire } = process.getBuiltinModule('node:module')
      const { join, sep } = process.getBuiltinModule('node:path')
      const { realpathSync } = process.getBuiltinModule('node:fs')
      const mainRoot = realpathSync(join(app.getAppPath(), 'out', 'main'))
      const require = createRequire(join(app.getAppPath(), 'package.json'))
      const module = Object.values(require.cache).find(
        (entry) =>
          typeof entry?.filename === 'string' &&
          entry.filename.startsWith(mainRoot + sep) &&
          typeof entry.exports?.createMainWindow === 'function'
      )
      if (!module) throw new Error('Built main-window factory is not loaded.')
      if (mixedInput) {
        // Blink bit masks: the primary pointer is a hovering mouse; a coarse pointer is also available.
        app.commandLine.appendSwitch(
          'blink-settings',
          'primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2'
        )
      }
      module.exports.createMainWindow()
    }, mouseAndTouch)
    const page = await next
    await page.waitForFunction(() => Boolean(window.api?.databaseStartup))
    await waitForRendererReady(page)
    if (mouseAndTouch)
      await this.runningApplication.evaluate(({ app }) =>
        app.commandLine.removeSwitch('blink-settings')
      )
    return page
  }

  async readNotebookFixtureRuns(
    projectId: string,
    sessionId: string
  ): Promise<NotebookRunRecord[]> {
    const dataRoot = await this.page.evaluate(
      async () => (await window.api.storage.getInfo()).dataRoot
    )
    return new NotebookRunRepository(dataRoot).readSessionRuns(projectId, sessionId)
  }

  async restoreTeamFixtureSession(serverUrl: string): Promise<Page> {
    if (new URL(serverUrl).hostname !== '127.0.0.1')
      throw new Error('Expected loopback Team fixture')
    const tokens = {
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      tokenExpiresAt: Date.now() + 3600000
    }
    // Seed the supported legacy encoding in this disposable profile only. The real account owner
    // restores the session by validating it against the test server before the Team tab is shown.
    await writeFile(
      join(this.roots.storageRoot, 'team-credentials.json'),
      JSON.stringify({
        version: 1,
        serverUrl,
        credentialRef: 'plain:' + Buffer.from(JSON.stringify(tokens)).toString('base64'),
        updatedAt: Date.now()
      }),
      { mode: 0o600 }
    )
    return this.restart()
  }

  async authenticatedWebUrl(): Promise<string> {
    let port: number | undefined
    await expect
      .poll(async () => {
        try {
          port = (
            JSON.parse(
              await readFile(join(this.roots.storageRoot, 'web-service.json'), 'utf8')
            ) as { port: number }
          ).port
        } catch {
          return false
        }
        return Boolean(port)
      })
      .toBe(true)
    const token = (await readFile(join(this.roots.storageRoot, 'web-token'), 'utf8')).trim()
    return `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
  }

  async completeOnboarding(): Promise<Page> {
    await this.page.evaluate(async () => {
      const bridge = globalThis as unknown as {
        api: { settings: { markOnboardingComplete: () => Promise<unknown> } }
      }
      await bridge.api.settings.markOnboardingComplete()
    })
    await this.page.reload({ waitUntil: 'domcontentloaded' })
    return this.page
  }

  async configureLiveAgent(
    settingsPath: string,
    model: string,
    credentialProfile?: string,
    framework: AgentFrameworkId = 'open-science-agent'
  ): Promise<Page> {
    const source = JSON.parse(await readFile(settingsPath, 'utf8'))
    const provider = source.providers?.find(
      (candidate: { id: string }) => candidate.id === source.activeProviderId
    )
    if (!provider?.keyRef || source.activeModel !== model) {
      throw new Error('The requested live model must already be configured.')
    }
    if (framework === 'opencode' && !source.opencodePath) {
      throw new Error('OpenCode must already be configured for the OpenCode fixture.')
    }
    if (process.platform === 'win32' && provider.keyRef.startsWith('enc:') && !credentialProfile) {
      throw new Error('Encrypted Windows credentials require the source Electron profile.')
    }
    await this.close()
    if (process.platform === 'win32' && credentialProfile) {
      // Windows OSCrypt ciphertext belongs to the profile's DPAPI envelope. Copy only that
      // envelope into the disposable profile, never decrypted keys or the source profile itself.
      const original = JSON.parse(await readFile(join(credentialProfile, 'Local State'), 'utf8'))
      if (!original.os_crypt?.encrypted_key) throw new Error('Source profile has no OSCrypt key.')
      const statePath = join(this.roots.userDataRoot, 'Local State')
      const state = JSON.parse(await readFile(statePath, 'utf8'))
      state.os_crypt = original.os_crypt
      await writeFile(statePath, JSON.stringify(state), 'utf8')
    }
    const target = join(this.roots.storageRoot, 'settings.json')
    const settings = JSON.parse(await readFile(target, 'utf8'))
    if (framework === 'codex' && source.codex?.resolvedPath) {
      // The host admits only its profile-owned adapter; never patch the user's installed copy.
      const adapter = join(this.roots.storageRoot, 'codex-managed', 'adapter', 'dist', 'index.js')
      await mkdir(dirname(adapter), { recursive: true })
      await copyFile(source.codex.resolvedPath, adapter)
      await chmod(adapter, 0o755)
      source.codex = { ...source.codex, resolvedPath: adapter }
    }
    Object.assign(settings, {
      providers: [provider],
      activeProviderId: provider.id,
      activeModel: model,
      opencodePath: source.opencodePath,
      opencodeVersion: source.opencodeVersion,
      ...(framework === 'claude-code' && source.claude ? { claude: source.claude } : {}),
      ...(framework === 'codex' && source.codex ? { codex: source.codex } : {}),
      agentFramework: framework,
      localePreference: 'en',
      sessionDetailsModel: { mode: 'disabled' }
    })
    await writeFile(target, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    await this.launch()
    await this.page.evaluate((id) => window.api.settings.setAgentFramework({ id }), framework)
    return this.page
  }

  async configureFakeAgent(options?: {
    crossFramework?: boolean
    providerBaseUrl?: string
  }): Promise<Page> {
    await this.page.evaluate(
      async ({ providerName, providerBaseUrl }) => {
        const bridge = globalThis as unknown as {
          api: {
            settings: {
              setActiveProvider: (request: { id: string; model: string }) => Promise<unknown>
              setAgentFramework: (request: { id: 'opencode' }) => Promise<unknown>
              upsertProvider: (request: {
                apiEndpoints: ['chat-completions']
                baseUrl: string
                key: string
                model: string
                name: string
                supportsImageInput: true
                type: 'custom'
              }) => Promise<{ providers: Array<{ id: string; name: string }> }>
            }
          }
        }
        const snapshot = await bridge.api.settings.upsertProvider({
          type: 'custom',
          name: providerName,
          apiEndpoints: ['chat-completions'],
          baseUrl: providerBaseUrl ?? 'http://127.0.0.1:9/v1',
          model: 'e2e-model',
          key: 'e2e-key',
          supportsImageInput: true
        })
        const provider = snapshot.providers.find((item) => item.name === providerName)
        if (!provider) throw new Error('The E2E provider was not persisted.')

        await bridge.api.settings.setActiveProvider({ id: provider.id, model: 'e2e-model' })
        await bridge.api.settings.setAgentFramework({ id: 'opencode' })
      },
      { providerName: FAKE_PROVIDER_NAME, providerBaseUrl: options?.providerBaseUrl }
    )

    this.fakeAgentEnabled = true
    await this.close()
    const settingsPath = join(this.roots.storageRoot, 'settings.json')
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>
    settings.opencodePath = join(
      this.roots.fakeAgentBinRoot,
      process.platform === 'win32' ? 'opencode.cmd' : 'opencode'
    )
    settings.opencodeVersion = '1.0.0'
    if (options?.crossFramework) {
      // Both framework adapters remain real; this block replaces their external executables.
      const codebuddyPath = join(
        this.roots.fakeAgentBinRoot,
        process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy'
      )
      await writeFile(
        codebuddyPath,
        process.platform === 'win32'
          ? `@echo off\r\nif "%~1"=="--version" (echo ${CODEBUDDY_VERSION} & exit /b 0)\r\n"${process.execPath}" "${FAKE_AGENT_PATH}" %*\r\n`
          : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${CODEBUDDY_VERSION}; exit 0; fi\nexec ${shellQuote(process.execPath)} ${shellQuote(FAKE_AGENT_PATH)} "$@"\n`,
        'utf8'
      )
      if (process.platform !== 'win32') await chmod(codebuddyPath, 0o755)
      settings.codebuddyPath = codebuddyPath
      settings.codebuddyVersion = CODEBUDDY_VERSION
    }
    if (
      process.env.OPEN_SCIENCE_E2E_MICROMAMBA_EVENTS ||
      process.env.OPEN_SCIENCE_E2E_REAL_MICROMAMBA
    ) {
      // Keep lifecycle checks on the mutation path itself. Without an explicit channel,
      // named-environment creation first performs an unrelated live mirror probe.
      settings.packageMirror = {
        condaChannel: process.env.OPEN_SCIENCE_E2E_REAL_MICROMAMBA
          ? 'https://mirrors.ustc.edu.cn/anaconda/cloud/conda-forge/'
          : 'conda-forge'
      }
    }
    // Specs assert English copy. Pin the locale so the host language can't leak in — Main
    // resolves a 'system' preference from the OS language list, ignoring Chromium's --lang.
    settings.localePreference = 'en'
    if (process.platform === 'win32') {
      // Inherit would spawn a second fake Agent just to generate the Session title. That extra
      // process and its queued/running/terminal Session writes overlap the first user turn on
      // Windows CI and leave the conversation stuck on Thinking.
      settings.sessionDetailsModel = { mode: 'disabled' }
    }
    await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    await this.launch()
    return this.page
  }

  async createTestDirectory(name: string): Promise<string> {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`Invalid E2E directory name: ${name}`)
    const path = join(this.testRoot, name)
    await mkdir(path, { recursive: true })
    return path
  }

  async setNotebookMemorySample(
    status: 'healthy' | 'pressured' | 'unavailable',
    delayMs = 0
  ): Promise<void> {
    if (process.platform !== 'win32' || process.env.OPEN_SCIENCE_E2E_EXECUTABLE)
      throw new Error('Notebook memory samples can only be controlled in source Windows E2E.')
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 10_000)
      throw new Error('Invalid Notebook memory sample delay.')
    const path = join(this.roots.storageRoot, 'e2e-notebook-memory-sample.json')
    const next = `${path}.next`
    await writeFile(next, JSON.stringify({ status, delayMs }), 'utf8')
    await rename(next, path)
  }

  async holdNextFakeSessionCreate(): Promise<{ started: string; release: string; closed: string }> {
    const directory = await this.createTestDirectory('session-create-gate')
    const gate = {
      started: join(directory, 'started'),
      release: join(directory, 'release'),
      closed: join(directory, 'closed')
    }
    await writeFile(
      join(this.roots.storageRoot, 'e2e-session-create-gate.json'),
      JSON.stringify(gate),
      'utf8'
    )
    return gate
  }

  async emitSessionPackageProgress(snapshot: PackageOperationSnapshot): Promise<void> {
    // Presentation fixtures use the existing native event boundary, without a production test seam.
    const window = await this.runningApplication.browserWindow(this.page)
    await window.evaluate((window, snapshot) => {
      window.webContents.send('package-presentation:changed', snapshot)
    }, snapshot)
  }

  async restartWithPackage(path: string): Promise<Page> {
    await this.close()
    await this.launch(path)
    return this.page
  }

  async emitPackageFileOpen(path: string): Promise<void> {
    await this.runningApplication.evaluate(({ app }, path) => {
      app.emit('open-file', { preventDefault: () => undefined }, path)
    }, path)
  }

  async emitBrowserImport(url: string): Promise<void> {
    await this.runningApplication.evaluate(({ app }, url) => {
      app.emit('open-url', { preventDefault: () => undefined }, url)
    }, url)
  }

  async configureSessionPackageDialogs(options?: {
    availableBytes?: number
    cancelSave?: boolean
  }): Promise<string> {
    const archive = join(this.testRoot, 'research.science')
    if (options?.availableBytes !== undefined)
      await writeFile(
        join(this.roots.storageRoot, 'e2e-available-disk-bytes'),
        String(options.availableBytes)
      )
    await this.runningApplication.evaluate(
      ({ dialog }, { archive, cancelSave }) => {
        dialog.showSaveDialog = async () =>
          cancelSave ? { canceled: true, filePath: '' } : { canceled: false, filePath: archive }
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [archive] })
      },
      { archive, cancelSave: options?.cancelSave }
    )
    return archive
  }

  async observeSensitiveExportDialog(): Promise<JSHandle<Electron.MessageBoxOptions[]>> {
    return this.runningApplication.evaluateHandle(({ dialog }) => {
      const seen: Electron.MessageBoxOptions[] = []
      const original = dialog.showMessageBox
      dialog.showMessageBox = ((...args: unknown[]) => {
        const options = args.at(-1) as Electron.MessageBoxOptions
        if (!options.detail?.includes('SHA-256:')) return Reflect.apply(original, dialog, args)
        seen.push({ ...options, signal: undefined })
        dialog.showMessageBox = original
        return Promise.resolve({ response: 1, checkboxChecked: false })
      }) as typeof dialog.showMessageBox
      return seen
    })
  }

  async enableFakeRemoteIt(): Promise<Page> {
    this.fakeRemoteItEnabled = true
    return this.restart()
  }

  async findOverlayIsVisible(): Promise<boolean> {
    return this.runningApplication.evaluate(({ BrowserWindow }) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) return false

      return mainWindow.contentView.children.some((view) => {
        const contents = (view as Electron.WebContentsView).webContents
        if (!contents || contents.isDestroyed() || !contents.getURL().includes('/find-overlay/'))
          return false
        return view.getVisible()
      })
    })
  }

  async mainWindowState(): Promise<{ minimized: boolean; visible: boolean }> {
    return this.runningApplication.evaluate(({ BrowserWindow }) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) throw new Error('Open-Science main window was not found.')

      return { minimized: mainWindow.isMinimized(), visible: mainWindow.isVisible() }
    })
  }

  async observeMainWindowMenuPopup(offset: number): Promise<JSHandle<NativeMenuProbe>> {
    return this.runningApplication.evaluateHandle(({ BrowserWindow, Menu, screen }, nextOffset) => {
      const window = BrowserWindow.getAllWindows()[0]
      const area = screen.getDisplayMatching(window.getBounds()).workArea
      window.setPosition(area.x + nextOffset, area.y + nextOffset)
      const original = Menu.prototype.popup
      const probe: NativeMenuProbe = {
        anchor: null,
        shown: false,
        closed: false,
        close: () => undefined,
        dispose: () => {
          Menu.prototype.popup = original
          probe.close()
        }
      }
      Menu.prototype.popup = function (options = {}) {
        Menu.prototype.popup = original
        probe.anchor = { x: options.x, y: options.y, zoom: window.webContents.getZoomFactor() }
        this.once('menu-will-show', () => {
          probe.shown = true
        })
        this.once('menu-will-close', () => {
          probe.closed = true
        })
        probe.close = () => this.closePopup(options.window)
        // Observe the production call while still opening and closing a real native popup.
        return original.call(this, options)
      }
      return probe
    }, offset)
  }

  async auditSourceAttachments(): Promise<JSHandle<boolean[]>> {
    return this.runningApplication.evaluateHandle(({ BrowserWindow }) => {
      const decisions: boolean[] = []
      // Installed after production: observe its real preventDefault decision before guest creation.
      BrowserWindow.getAllWindows()[0].webContents.on('will-attach-webview', (event) => {
        decisions.push(event.defaultPrevented)
      })
      return decisions
    })
  }

  async serveVideoPreviewsFrom(origin: string): Promise<void> {
    await this.runningApplication.evaluate(({ ipcMain }, url) => {
      const channel = 'preview-resources:acquire'
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (_event, request: { path: string; mimeType: string }) => {
        const filename = request.path.split(/[\\/]/).at(-1)!
        return {
          id: `video-fixture-${filename}`,
          url: new URL(encodeURIComponent(filename), url).href,
          mimeType: request.mimeType,
          size: 0,
          version: 1
        }
      })
    }, origin)
  }

  // Trust only the current test's loopback certificate; retain normal verification elsewhere.
  async trustLoopbackCertificate(
    certificate: string,
    target: 'source-preview' | 'main' = 'source-preview'
  ): Promise<void> {
    await this.runningApplication.evaluate(
      ({ session }, { certificate, target }) => {
        const fixtureSession =
          target === 'main'
            ? session.defaultSession
            : session.fromPartition('persist:open-science-source-preview-v1')
        fixtureSession.setCertificateVerifyProc((request, callback) => {
          callback(
            request.hostname === '127.0.0.1' &&
              request.certificate.data.trim() === certificate.trim()
              ? 0
              : -3
          )
        })
      },
      { certificate, target }
    )
  }

  async setDefaultSessionCookie(url: string): Promise<void> {
    await this.runningApplication.evaluate(async ({ session }, cookieUrl) => {
      await session.defaultSession.cookies.set({
        url: cookieUrl,
        name: 'hostOnlyCookie',
        value: 'host-session',
        path: '/'
      })
    }, url)
  }

  async readClipboardText(): Promise<string> {
    return this.runningApplication.evaluate(({ clipboard }) => clipboard.readText())
  }

  // The source preload installs this probe before any production code binds shell methods.
  async observeNativeFileReveal(): Promise<JSHandle<{ revealed: string[]; opened: string[] }>> {
    return this.runningApplication.evaluateHandle(() => {
      const probe = (
        globalThis as unknown as Record<symbol, { revealed: string[]; opened: string[] }>
      )[Symbol.for('open-science.e2e.native-file-reveal')]
      if (!probe) throw new Error('Native file reveal probe was not installed before startup.')
      return probe
    })
  }

  async emitUpdateStatus(status: UpdateStatus): Promise<void> {
    await this.runningApplication.evaluate(({ BrowserWindow }, nextStatus) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) throw new Error('Open Science main window was not found.')
      mainWindow.webContents.send('update:status', nextStatus)
    }, status)
  }

  async emitSkillImportApprovalRequest(
    request: ConversationSkillImportApprovalRequest
  ): Promise<void> {
    await this.runningApplication.evaluate(({ BrowserWindow }, nextRequest) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) throw new Error('Open Science main window was not found.')
      mainWindow.webContents.send('skills:conversation-import-request', nextRequest)
    }, request)
  }

  async captureFindOverlay(): Promise<Buffer> {
    // Capture the child WebContentsView with Electron's native API. The CDP screenshot
    // path can fail for this independently composited view on macOS runners.
    const capture = (): Promise<string> =>
      this.runningApplication.evaluate(async ({ webContents }) => {
        const overlay = webContents
          .getAllWebContents()
          .find(
            (contents) => !contents.isDestroyed() && contents.getURL().includes('/find-overlay/')
          )
        if (!overlay) throw new Error('Find overlay was not found.')
        const image = await overlay.capturePage(undefined, { stayHidden: true, stayAwake: true })
        if (image.isEmpty()) throw new Error('Find overlay capture was empty.')
        return image.toPNG().toString('base64')
      })
    // Viz may reject a copy during a compositor update even after the DOM is ready.
    // Retry only that native capture error; persistent or unrelated failures still fail.
    for (let attempt = 0; ; attempt += 1) {
      try {
        return Buffer.from(await capture(), 'base64')
      } catch (error) {
        if (
          attempt >= 2 ||
          !(error instanceof Error) ||
          !error.message.includes('UnknownVizError')
        ) {
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }

  async ignoreNativeMouseEvents(): Promise<void> {
    const window = await this.runningApplication.browserWindow(this.page)
    await window.evaluate((window) => window.setIgnoreMouseEvents(true))
  }

  async showMainWindow(): Promise<void> {
    await this.runningApplication.evaluate(({ BrowserWindow }) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) throw new Error('Open-Science main window was not found.')
      mainWindow.show()
    })
    await expect.poll(() => this.mainWindowState()).toMatchObject({ visible: true })
  }

  async setMainWindowSize(width: number, height: number): Promise<void> {
    await this.runningApplication.evaluate(
      ({ BrowserWindow }, { width, height }) => {
        BrowserWindow.getAllWindows()[0].setSize(width, height)
      },
      { width, height }
    )
  }

  async setMainWindowSizeAndViewport(width: number, height: number): Promise<void> {
    await this.page.setViewportSize({ width, height })
    await this.setMainWindowSize(width, height)
    await expect
      .poll(() =>
        this.runningApplication.evaluate(({ BrowserWindow }) => {
          const bounds = BrowserWindow.getAllWindows()[0].getBounds()
          return { width: bounds.width, height: bounds.height }
        })
      )
      .toEqual({ width, height })
    await expect
      .poll(() => this.page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
      .toEqual({ width, height })
  }

  async disconnectDesktopRuntime(): Promise<void> {
    await this.runningApplication.evaluate(() => {
      const pipe = (
        process as NodeJS.Process & {
          _getActiveHandles(): {
            readable?: boolean
            writable?: boolean
            _handle?: { constructor: { name: string } }
            destroy(): void
          }[]
        }
      )
        ._getActiveHandles()
        .find(
          (handle) =>
            handle.readable && handle.writable && handle._handle?.constructor.name === 'Pipe'
        )
      if (!pipe) throw new Error('Desktop pipe missing')
      pipe.destroy()
    })
  }

  async captureSaveAs(path: string): Promise<void> {
    await this.runningApplication.evaluate(({ dialog }, filePath) => {
      const original = dialog.showSaveDialog
      dialog.showSaveDialog = async () => {
        dialog.showSaveDialog = original
        return { canceled: false, filePath }
      }
    }, path)
  }

  async captureGuestDownload(url: string, path: string | null): Promise<void> {
    await this.runningApplication.evaluate(
      ({ webContents }, args) => {
        const guest = webContents.getAllWebContents().find((c) => c.getURL() === args.url)
        if (!guest) throw Error('Guest unavailable')
        guest.session.once('will-download', (_event, item) => {
          if (!args.path) item.cancel()
          else
            item.setSavePath(
              process
                .getBuiltinModule('node:path')!
                .join(
                  args.path,
                  process.getBuiltinModule('node:path')!.basename(item.getFilename())
                )
            )
        })
      },
      { url, path }
    )
  }

  async crashBrowserGuest(url: string): Promise<void> {
    await this.runningApplication.evaluate(({ webContents }, url) => {
      const candidate = webContents
        .getAllWebContents()
        .find((w) => w.getType() === 'webview' && w.getURL() === url)
      if (!candidate) throw new Error('Missing browser guest.')
      candidate.forcefullyCrashRenderer()
    }, url)
  }

  async pressSourcePreviewShortcut(
    url: string,
    key: string,
    modifiers: ShortcutModifier[] = []
  ): Promise<void> {
    await this.runningApplication.evaluate(
      ({ webContents }, { url, key, modifiers }) => {
        const contents = webContents
          .getAllWebContents()
          .find(
            (candidate) =>
              candidate.getType() === 'webview' &&
              !candidate.isDestroyed() &&
              candidate.getURL() === url
          )
        if (!contents) throw new Error('Source preview was not found.')
        contents.focus()
        contents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
        contents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
      },
      { url, key, modifiers }
    )
  }

  async setMainWindowZoomFactor(factor: number): Promise<void> {
    const window = await this.runningApplication.browserWindow(this.page)
    await window.evaluate((window, zoom) => window.webContents.setZoomFactor(zoom), factor)
  }

  async launchSecondInstance(): Promise<Page> {
    const { appPath, executable } = await this.runningApplication.evaluate(({ app }) => ({
      appPath: app.getAppPath(),
      executable: process.execPath
    }))
    await new Promise<void>((resolveLaunch, rejectLaunch) => {
      const child = spawn(
        executable,
        [
          `--user-data-dir=${this.roots.userDataRoot}`,
          ...(process.env.OPEN_SCIENCE_E2E_EXECUTABLE ? [] : [appPath])
        ],
        {
          cwd: APP_ROOT,
          env: launchEnvironment(
            this.roots.storageRoot,
            this.fakeAgentEnabled ? this.roots.fakeAgentBinRoot : undefined,
            process.env,
            this.fakeRemoteItEnabled ? this.roots.fakeRemoteItRoot : undefined,
            this.windowMode
          ),
          stdio: 'ignore'
        }
      )
      child.once('error', rejectLaunch)
      child.once('exit', (code, signal) => {
        if (code === 0) resolveLaunch()
        else rejectLaunch(new Error(`Second Electron instance exited with ${code ?? signal}.`))
      })
    })
    return this.page
  }

  async pressMainWindowShortcut(key: string, modifiers: ShortcutModifier[]): Promise<void> {
    await this.runningApplication.evaluate(
      ({ BrowserWindow }, input) => {
        const mainWindow = BrowserWindow.getAllWindows()[0]
        if (!mainWindow) throw new Error('Open-Science main window was not found.')

        mainWindow.webContents.focus()
        mainWindow.webContents.sendInputEvent({
          type: 'keyDown',
          keyCode: input.key,
          modifiers: input.modifiers
        })
        mainWindow.webContents.sendInputEvent({
          type: 'keyUp',
          keyCode: input.key,
          modifiers: input.modifiers
        })
      },
      { key, modifiers }
    )
  }

  async requestMainWindowClose(): Promise<void> {
    await this.runningApplication.evaluate(({ BrowserWindow }) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) throw new Error('Open-Science main window was not found.')
      mainWindow.close()
    })
  }

  async emitPreviewContextMenuAtCssPoint(point: { x: number; y: number }): Promise<void> {
    await this.runningApplication.evaluate(({ BrowserWindow }, cssPoint) => {
      const mainWindow = BrowserWindow.getAllWindows()[0]
      if (!mainWindow) throw new Error('Open-Science main window was not found.')
      const { webContents } = mainWindow
      const frame = webContents.mainFrame.framesInSubtree.find(
        (candidate) =>
          candidate !== webContents.mainFrame && candidate.url.startsWith('open-science-preview:')
      )
      if (!frame) throw new Error('Managed HTML preview frame was not found.')
      const zoomFactor = webContents.getZoomFactor()
      // Playwright injects CSS coordinates; Electron's native context-menu event reports DIPs.
      const contextMenuPoint = {
        x: Math.round(cssPoint.x * zoomFactor),
        y: Math.round(cssPoint.y * zoomFactor)
      }
      webContents.emit(
        'context-menu',
        {} as Electron.Event,
        {
          ...contextMenuPoint,
          frame,
          isEditable: false,
          formControlType: 'none'
        } as Electron.ContextMenuParams
      )
    }, point)
  }

  async readFakeAgentPrompts(): Promise<
    readonly Readonly<{ sessionId: string; prompt: string }>[]
  > {
    const path = join(this.roots.storageRoot, 'e2e-handoff-captures', 'provider-prompts.jsonl')
    const content = await readFile(path, 'utf8').catch(() => '')
    return content
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { sessionId: string; prompt: string })
  }

  async sabotageDelegatedHandoffCleanup(childName: string): Promise<void> {
    const dataRoot = await this.isolatedDataRoot()
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const target = await this.findDelegatedHandoff(dataRoot, childName)
      if (target) {
        await rm(target, { force: true })
        await mkdir(target)
        this.sabotagedDelegatedHandoffs.set(childName, target)
        return
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
    }
    throw new Error(`Timed out finding the active Artifact handoff for ${childName}.`)
  }

  async restoreDelegatedHandoffCleanup(childName: string): Promise<void> {
    const target = this.sabotagedDelegatedHandoffs.get(childName)
    if (!target) throw new Error(`No sabotaged delegated handoff exists for ${childName}.`)
    await rm(target, { force: true, recursive: true })
    this.sabotagedDelegatedHandoffs.delete(childName)
  }

  captureBackend(): ReturnType<typeof observeFixtureService> {
    return observeFixtureService(this.roots.storageRoot)
  }

  async isolatedDataRoot(): Promise<string> {
    const dataRoot = await realpath(
      await this.page.evaluate(async () => (await window.api.storage.getInfo()).dataRoot)
    )
    const offset = relative(await realpath(this.testRoot), dataRoot)
    if (!offset || offset === '..' || offset.startsWith('..' + sep) || isAbsolute(offset))
      throw new Error('Data root is outside the Electron fixture: ' + dataRoot)
    return dataRoot
  }

  async captureBrandState(): Promise<BrandState> {
    return this.runningApplication.evaluate(({ app, BrowserWindow, Menu }) => ({
      name: app.getName(),
      packaged: app.isPackaged,
      resources: process.resourcesPath,
      profile: app.getPath('userData'),
      logs: app.getPath('logs'),
      title: BrowserWindow.getAllWindows()[0]?.getTitle() ?? '',
      menus: Menu.getApplicationMenu()?.items.map((item) => item.label) ?? []
    }))
  }

  async captureProcessState(): Promise<{ pid: number; executable: string; home: string }> {
    return this.runningApplication.evaluate(({ app }) => ({
      pid: process.pid,
      executable: process.execPath,
      home: app.getPath('home')
    }))
  }

  async waitForProcessExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const child = this.applicationProcess
    if (!child) throw new Error('Electron application was not launched.')
    if (child.exitCode != null || child.signalCode != null)
      return { code: child.exitCode, signal: child.signalCode }
    return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  }

  async restartWithBrandFixture(
    mode: 'legacy' | 'legacy-config' | 'custom' | 'onboarding'
  ): Promise<Page> {
    await this.close()
    await prepareBrandStorageFixture(
      this.roots.storageRoot,
      this.testRoot,
      mode,
      Boolean(process.env.OPEN_SCIENCE_E2E_EXECUTABLE)
    )
    await this.launch()
    return this.page
  }

  async restart(
    options: {
      resourceProfilePhase?: string
      gracefulTimeoutMs?: number
      retryPersistence?: boolean
    } = {}
  ): Promise<Page> {
    await this.closeForCleanup(true, options.gracefulTimeoutMs, options.retryPersistence)
    if (options.resourceProfilePhase) {
      if (!this.resourceProfiler) throw new Error('Runtime resource profiling is not active.')
      this.resourceProfiler.markPhase(options.resourceProfilePhase)
    }
    await this.launch(
      undefined,
      options.resourceProfilePhase === 'recovery' ? 'recovery-startup-ready' : 'startup-ready'
    )
    return this.page
  }

  async restartAfterCrash(options: { force?: boolean } = {}): Promise<Page> {
    const application = this.application
    if (!application) throw new Error('No Electron process is available to terminate.')
    const child = this.applicationProcess
    if (!child) throw new Error('No captured Electron child is available to terminate.')
    await this.stopElectronTrace(application)
    const service =
      process.platform === 'win32' && options.force
        ? await observeFixtureService(this.roots.storageRoot)
        : undefined
    const windowsTree =
      process.platform === 'win32'
        ? await captureWindowsElectronTree(application, child)
        : undefined
    const result = await terminateProcessTree(child, options.force ? 'SIGKILL' : undefined)
    if (windowsTree) await reapWindowsElectronTree(windowsTree)
    else if (!result.reaped)
      throw new Error('Electron crash simulation did not reap the process tree.')
    if (service) {
      // Confirm the crashed service released the profile before starting a new owner.
      const lease = await waitForRuntimeStopped({ ...service, requireCleanExit: false })
      lease.release()
    }
    this.resourceProfiler?.detach(application)
    this.application = undefined
    this.applicationProcess = undefined
    this.currentPage = undefined
    await this.launch()
    return this.page
  }

  async restartWithSessionFixture(
    session: PersistedChatSession,
    notebookRuns: NotebookRunRecord[] = [],
    ...additionalSessions: PersistedChatSession[]
  ): Promise<Page> {
    const sessions = [session, ...additionalSessions]
    for (const fixture of sessions) {
      if (![fixture.projectId, fixture.id].every((id) => /^[a-zA-Z0-9_-]+$/.test(id))) {
        throw new Error('Invalid E2E Session fixture identity.')
      }
    }
    const dataRoot = notebookRuns.length
      ? await this.page.evaluate(async () => (await window.api.storage.getInfo()).dataRoot)
      : undefined
    await this.close()
    for (const fixture of sessions) {
      const directory = join(this.roots.storageRoot, 'sessions', fixture.projectId)
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, `${fixture.id}.jsonl`),
        JSON.stringify({
          type: 'session_snapshot',
          journalVersion: 1,
          document: createSessionFile(fixture)
        }) + '\n'
      )
    }
    if (dataRoot && notebookRuns.length) {
      if (session.packageOrigin)
        await mkdir(
          join(dataRoot, 'artifacts', session.projectId, session.id, '.session-package'),
          { recursive: true }
        )
      const repository = new NotebookRunRepository(dataRoot)
      const lane = createRootNotebookLane(session.projectId, session.id, `root-frame-${session.id}`)
      await repository.loadOrCreate({
        projectId: session.projectId,
        sessionId: session.id,
        workspaceCwd: session.cwd,
        lane
      })
      for (const run of notebookRuns)
        await repository.appendRun({
          projectId: session.projectId,
          sessionId: session.id,
          lane,
          run
        })
    }
    // Rebuild the catalog from the fixture file, just as the historical-session fixture does.
    const client = createProjectDbClient(this.roots.storageRoot)
    try {
      await client.sessionProjectionState.deleteMany()
    } finally {
      await client.$disconnect()
    }
    await this.launch()
    return this.page
  }

  async restartWithRawSessionFileFixture(fixture: {
    projectId: string
    sessionId: string
    contents: string
  }): Promise<Page> {
    if (![fixture.projectId, fixture.sessionId].every((id) => /^[a-zA-Z0-9_-]+$/.test(id))) {
      throw new Error('Invalid E2E Session fixture identity.')
    }
    await this.close()
    const directory = join(this.roots.storageRoot, 'sessions', fixture.projectId)
    await mkdir(directory, { recursive: true })
    // Preserve the released fixture byte-for-byte instead of re-encoding it through the current
    // createSessionFile projection.
    const path = join(directory, `${fixture.sessionId}.json`)
    await writeFile(path, fixture.contents, 'utf8')
    // A current journal takes precedence over the explicitly requested legacy fixture.
    await rm(sessionJournalPath(path), { force: true })
    const client = createProjectDbClient(this.roots.storageRoot)
    try {
      await client.sessionProjectionState.deleteMany()
    } finally {
      await client.$disconnect()
    }
    await this.launch()
    return this.page
  }

  async restartWithCorruptHistoricalSessionFile(projectId: string): Promise<Page> {
    if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
      throw new Error(`Invalid E2E project id: ${projectId}`)
    }
    await this.close()
    const projectSessionsRoot = join(this.roots.storageRoot, 'sessions', projectId)
    await mkdir(projectSessionsRoot, { recursive: true })
    await writeFile(join(projectSessionsRoot, 'corrupt-e2e-session.json'), '{invalid json', 'utf8')

    // Exercise the historical-JSON backfill path. A healthy projection intentionally avoids
    // inventorying every Session JSON on startup, so an unindexed out-of-band file alone should not
    // trigger a scan.
    const client = createProjectDbClient(this.roots.storageRoot)
    try {
      await client.sessionProjectionState.deleteMany()
    } finally {
      await client.$disconnect()
    }

    await this.launch()
    return this.page
  }

  async dispose(): Promise<void> {
    this.resourceProfiler?.abort()
    this.resourceProfiler = undefined
    const errors: unknown[] = []
    try {
      await this.closeForCleanup()
      await assertProtectionCleanup(this.roots.storageRoot)
      for (const audit of this.cleanupAudits) await audit()
      await makeTreeWritable(this.testRoot)
      await removeTreeForCleanup(this.testRoot)
    } catch (error) {
      errors.push(error)
    }
    try {
      this.rendererFailures.assertNoFailures()
    } catch (error) {
      if (errors.length === 0) throw error
      errors.push(error)
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Electron fixture cleanup failed; inspect ${this.testRoot}: ${errors.map(String).join('; ')}`
      )
    }
  }

  // Keep production URL admission and redirect logic; route only the Node HTTP transport.
  async routeMarketplaceRequests(origin: string): Promise<void> {
    if (process.env.OPEN_SCIENCE_E2E_EXECUTABLE)
      throw new Error('Marketplace transport routing requires the source-test Node preload.')
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Invalid E2E origin.')
    await writeFile(join(this.roots.storageRoot, 'e2e-marketplace-origin'), origin, { mode: 0o600 })
  }

  private async launch(packagePath?: string, timingName = 'startup-ready'): Promise<void> {
    const launchStartedAt = performance.now()
    this.application = await launchOpenScience(
      this.roots,
      this.fakeAgentEnabled,
      this.fakeRemoteItEnabled,
      this.roots.fakeRemoteItRoot,
      this.windowMode,
      this.resourceProfiler !== undefined,
      packagePath
    )
    this.applicationProcess = this.application.process()
    if (this.electronTraceArmed) {
      const heapProfile = process.env.OPEN_SCIENCE_PERF_ELECTRON_HEAP_PROFILE === '1'
      try {
        await startElectronContentTrace(this.application, { heapProfile })
        this.electronTrace = { heapProfile }
      } catch (error) {
        process.stderr.write(
          `Electron content trace could not start; continuing without trace capture: ${error instanceof Error ? error.message : String(error)}\n`
        )
      }
    }
    await this.resourceProfiler?.attach(this.application)
    try {
      if (process.env.OPEN_SCIENCE_E2E_EXECUTABLE) {
        const evidence = await this.application.evaluate(({ app }) => ({
          packaged: app.isPackaged,
          appPath: app.getAppPath(),
          executable: process.execPath,
          appImage: process.env.APPIMAGE,
          appDir: process.env.APPDIR,
          version: app.getVersion()
        }))
        assertPackagedElectronIdentity(evidence)
        console.info('Packaged Electron identity:', JSON.stringify(evidence))
      }
      this.currentPage = await openMainWindow(
        this.application,
        this.rendererFailures,
        this.windowMode,
        this.rendererRuntimeProfilingArmed || this.resourceProfiler
          ? async (page) => {
              this.currentPage = page
              if (this.rendererRuntimeProfilingArmed) {
                await enableRendererRuntimeProfiling(page)
              }
              this.recordResourceTiming('first-' + timingName, performance.now() - launchStartedAt)
              await this.captureResourceTimings(
                timingName === 'recovery-startup-ready' ? 'first-recovery:' : 'first:'
              )
            }
          : undefined
      )
      this.recordResourceTiming(timingName, performance.now() - launchStartedAt)
      if (
        process.platform === 'win32' ||
        this.resourceProfiler ||
        process.env.OPEN_SCIENCE_E2E_FLUSH_DIAGNOSTICS === '1'
      ) {
        this.stopFlushDiagnostics = await observeElectronFlushDiagnostics(
          this.application,
          this.currentPage,
          (line) => {
            this.flushTimeline += line + '\n'
          }
        )
      }
    } finally {
      this.mainLogDirectory = await this.application
        .evaluate(({ app }) => app.getPath('logs'))
        .catch(() => undefined)
    }
  }

  private get runningApplication(): ElectronApplication {
    if (!this.application) throw new Error('Electron application is not running.')
    return this.application
  }

  async captureWebNetworkState(): Promise<{
    platform: string
    versions: Record<string, string | undefined>
    proxyDirectives: Record<string, string[]>
  }> {
    return this.runningApplication.evaluate(async ({ session }) => {
      const endpoints = ['https://mcp.exa.ai/mcp', 'https://example.org/']
      const proxyDirectives: Record<string, string[]> = {}
      for (const endpoint of endpoints) {
        proxyDirectives[endpoint] = (await session.defaultSession.resolveProxy(endpoint))
          .split(';')
          .map((directive) => directive.trim().split(/\s+/)[0])
      }
      // Never return proxy addresses, authentication, the environment or application settings.
      return {
        platform: process.platform,
        versions: {
          electron: process.versions.electron,
          chromium: process.versions.chrome,
          node: process.versions.node
        },
        proxyDirectives
      }
    })
  }

  private async findDelegatedHandoff(
    dataRoot: string,
    childName: string
  ): Promise<string | undefined> {
    const scope = await this.page.evaluate(async (name) => {
      for (const session of (await window.api.sessions.loadAll()).sessions) {
        const frame = session.conversationGraph?.frames.find((item) => item.delegateName === name)
        const attempt = session.runtimeContext?.delegatedWork?.records
          .find((record) => record.agentFrameId === frame?.id)
          ?.attempts.at(-1)
        if (attempt?.status === 'running')
          return { projectId: session.projectId, sessionId: session.id, attemptId: attempt.id }
      }
      return undefined
    }, childName)
    if (!scope) return undefined

    // HTTP routes keep the handoff on the host. Find the file owned by this durable Attempt.
    const artifactRoot = join(dataRoot, 'artifacts')
    const directory = join(artifactRoot, scope.projectId, scope.sessionId, '.execution-handoffs')
    const directoryPath = await realpath(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!directoryPath) return undefined
    const expected = join(scope.projectId, scope.sessionId, '.execution-handoffs')
    const actual = relative(artifactRoot, directoryPath)
    if (actual !== expected || actual.startsWith('..' + sep) || isAbsolute(actual))
      throw new Error(`Unexpected delegated Artifact directory: ${directoryPath}`)
    for (const file of await readdir(directoryPath, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue
      const path = join(directoryPath, file.name)
      const content = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (content && JSON.parse(content).executionId === scope.attemptId) return path
    }
    return undefined
  }

  async close(gracefulTimeoutMs?: number): Promise<void> {
    await this.closeForCleanup(true, gracefulTimeoutMs)
  }

  private async closeForCleanup(
    requireGraceful = false,
    gracefulTimeoutMs = CLEANUP_GRACEFUL_TIMEOUT_MS,
    retryPersistence = true
  ): Promise<void> {
    if (!this.application) return

    const application = this.application
    const child = this.applicationProcess
    if (!child) throw new Error('No captured Electron child is available to clean up.')
    const page = this.currentPage
    await this.stopElectronTrace(application)
    this.resourceProfiler?.detach(application)
    this.application = undefined
    this.applicationProcess = undefined
    this.currentPage = undefined
    let windowsTree: Map<number, string> | undefined
    let captureError: unknown
    let windowsClose: Promise<void> | undefined
    let service: Awaited<ReturnType<typeof observeFixtureService>>
    try {
      await runFixtureCleanup([
        async () => {
          service = await observeFixtureService(this.roots.storageRoot)
          if (service && !service.verified)
            process.stderr.write(
              'Fixture service birth identity is unavailable; require passive exit and lock/receipt confirmation.\n'
            )
        },
        () =>
          closeElectronApplicationForCleanup(
            {
              close: async () => {
                if (
                  process.platform === 'darwin' &&
                  (child.exitCode != null || child.signalCode != null)
                )
                  return
                if (process.platform === 'win32') {
                  windowsTree = await captureWindowsElectronTree(application, child).catch(
                    (error: unknown) => {
                      captureError = error
                      return undefined
                    }
                  )
                }
                if (requireGraceful && retryPersistence && page) {
                  const readWindowId = async (): Promise<number> =>
                    (await application.browserWindow(page)).evaluate((window) => window.id)
                  let windowId: number
                  try {
                    windowId = await readWindowId()
                  } catch (error) {
                    if (!String(error).includes('Resulting promise was garbage collected'))
                      throw error
                    windowId = await readWindowId()
                  }
                  await installRestartPersistenceRetry(
                    application,
                    windowId,
                    gracefulTimeoutMs === CLEANUP_GRACEFUL_TIMEOUT_MS
                      ? 5_000
                      : gracefulTimeoutMs / 2
                  )
                }
                const closing = application.close()
                if (process.platform === 'win32' && service?.verified) {
                  // Playwright waits for stdio to close. A retained background service can
                  // outlive Desktop, so clean it up once the captured Desktop process exits.
                  if (child.exitCode === null && child.signalCode === null)
                    await Promise.race([closing, once(child, 'exit')])
                  if (child.exitCode === 0) {
                    windowsClose = closing
                    return
                  }
                }
                await closing
              },
              forceClose: async () => {
                if (requireGraceful)
                  process.stderr.write(
                    `Electron before forced cleanup (exitCode=${child.exitCode}, signal=${child.signalCode}, verifiedService=${Boolean(service?.verified)}).\n`
                  )
                if (windowsTree && child.pid) {
                  const birth = windowsTree.get(child.pid)
                  if (birth && windowsProcessIdentityMatches(child.pid, birth))
                    await terminateProcessTree(child)
                  return reapWindowsElectronTree(windowsTree)
                }
                if (captureError)
                  process.stderr.write(
                    `Electron cleanup could not capture Windows identities: ${String(captureError)}\n`
                  )
                for (let attempt = 0; attempt < CLEANUP_REAP_ATTEMPTS; attempt += 1) {
                  if (
                    process.platform === 'win32' &&
                    (child.exitCode != null || child.signalCode != null)
                  )
                    throw new Error(
                      'Electron launcher exited without a verified process-tree snapshot.'
                    )
                  const result = await terminateProcessTree(child)
                  if (result.reaped) return
                  if (attempt + 1 < CLEANUP_REAP_ATTEMPTS)
                    await new Promise((resolve) => setTimeout(resolve, CLEANUP_REAP_RETRY_DELAY_MS))
                }
                throw new Error('Electron E2E forced close did not reap the process tree.')
              }
            },
            {
              gracefulTimeoutMs,
              forcedTimeoutMs: CLEANUP_FORCED_TIMEOUT_MS,
              requireGraceful
            }
          ),
        () => cleanupObservedFixtureService(service),
        async () => {
          if (windowsClose && !(await settlesWithin(windowsClose, CLEANUP_FORCED_TIMEOUT_MS)))
            throw new Error('Electron exited but Playwright did not close after service cleanup.')
        }
      ])
    } finally {
      this.stopFlushDiagnostics?.()
      this.stopFlushDiagnostics = undefined
    }
  }

  private async stopElectronTrace(application = this.application): Promise<void> {
    const trace = this.electronTrace
    if (!trace || !application) return
    this.electronTrace = undefined
    const destination = join(
      this.testRoot,
      'electron-traces',
      `trace-${String(++this.electronTraceSequence).padStart(2, '0')}.json`
    )
    try {
      this.electronTraceArtifacts.push(
        await stopElectronContentTrace(application, destination, trace)
      )
    } catch (error) {
      process.stderr.write(
        `Electron content trace could not be saved: ${error instanceof Error ? error.message : String(error)}\n`
      )
    }
  }
}

const test = base.extend<{ app: ElectronApp; windowMode: E2eWindowMode }>({
  // Conversation certification captures real UI evidence; hidden Linux windows can stop painting.
  // Packaged Windows also needs presentation for native clipboard focus.
  windowMode: [
    process.env.OPEN_SCIENCE_DEFAULT_AGENT_CERT === '1' ||
    (process.platform === 'win32' && process.env.OPEN_SCIENCE_E2E_EXECUTABLE)
      ? 'normal'
      : 'hidden',
    { option: true }
  ],
  // Playwright fixture callbacks require an object pattern even when no base fixture is needed.
  app: [
    async ({ windowMode }, install, testInfo) => {
      const app = await ElectronAppHarness.create(windowMode, testInfo)

      let bodyError: unknown
      try {
        await install(app)
      } catch (error) {
        bodyError = error
      }
      if (testInfo.status !== testInfo.expectedStatus) {
        // Preserve the original test failure even if shutdown left no readable log.
        await app
          .captureMainLog('test-failure.log')
          .then((path) => testInfo.attach('main-process-log', { path, contentType: 'text/plain' }))
          .catch(() => undefined)
      }
      try {
        await app.dispose()
      } catch (cleanupError) {
        await app
          .captureMainLog('cleanup-failure.log')
          .then((path) =>
            testInfo.attach('cleanup-main-process-log', { path, contentType: 'text/plain' })
          )
          .catch(() => undefined)
        if (bodyError !== undefined) {
          throw new AggregateError([bodyError, cleanupError], 'Electron test and cleanup failed.')
        }
        throw cleanupError
      }
      if (bodyError !== undefined) throw bodyError
    },
    // Windows startup can consume 180 seconds before the first window and another
    // 180 seconds while renderer readiness completes. Leave room for fixture setup
    // around those two bounded phases instead of expiring at 240 seconds.
    process.platform === 'win32' ? { timeout: 420_000 } : {}
  ]
})

export {
  assertPackagedElectronIdentity,
  configurePackagedMacKeychain,
  runWithCleanup,
  closeElectronApplicationForCleanup,
  installRestartPersistenceRetry,
  observeElectronFlushDiagnostics,
  electronLaunchTarget,
  launchOpenScience,
  launchEnvironment,
  disconnectFixtureServiceConnection,
  setFixtureServiceReconnectBlocked,
  hasFixtureReconnected,
  removeTreeForCleanup,
  test
}
export type { ElectronApp }
