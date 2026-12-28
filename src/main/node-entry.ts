import {
  bindLaunchLogReader,
  restartWithLaunchLogReader
} from '../../packages/open-science/launch-log.mjs'
import { ResourceRecorder, installResourceRecorder } from './resource-diagnostics/recorder'
import { ResourceLogStore } from './resource-diagnostics/store'
import { resourceActivity } from './resource-diagnostics/activity'
import { ResourceRecording, installResourceRecording } from './resource-diagnostics/recording'
import {
  configureMainAgentProcessOwnership,
  closeMainAgentProcessOwnership
} from './acp/main-agent-process-ownership'
import { DelegatedProcessOwnership } from './delegation/process-ownership'
import { captureRuntimeWindowsProcessCleanup } from './process-tree-windows'
import {
  createLocalServiceLifetime,
  LOCAL_SERVICE_STOP_BUDGET_MS,
  LOCAL_SERVICE_STOP_ESCALATION_MS,
  serviceStopDeadline
} from './local-service-lifetime'
import { installNodeFatalErrors } from './node-fatal-errors'
import { withRuntimeShutdownLifetime } from './runtime-shutdown-lifetime'
import {
  installationRootForEntry,
  registerInstallationRuntime
} from './update/installation-protection'
import { randomUUID } from 'node:crypto'
import { writeRuntimeExit } from './runtime-stop-confirmation'
import { resolveDataRoot } from './storage-root'
import { backendStartupAttemptId, createBackendStartupReporter } from './backend-startup'
import {
  buildStartupDiagnostics,
  createLogger,
  diagnosticErrorFields,
  errorLogFields,
  flushLogs,
  initLogger
} from '@aipoch/diagnostics/node'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { ApplicationCommandByNameDispatcher } from './application-command-composition-contract'
import type { ApplicationEvent } from './application-events'
import { requireDesktopCaller } from './caller-context'
import {
  prepareCredentialValidation,
  resolveDevelopmentMacCredentialIdentity,
  selectStartupCredentialIdentity
} from './credential-identity/bootstrap'
import { readCredentialCiphertexts } from './credential-identity/ciphertext-inventory'
import { classifyCredentialFailure } from './credential-identity/diagnostic'
import { requestWindowsRecoveryProof } from './credential-identity/recovery-inventory'
import { readWindowsRecoveryInventory } from './credential-identity/windows-recovery'
import { consumeCredentialInventoryFromEnv } from './credential-identity/inventory-handoff'
import { selectDefaultCliCredentialProfile } from './credential-identity/legacy-cli-profile'
import {
  createNodeSecureStorageCipher,
  initializeNodeWindowsProfileKey
} from './credential-identity/node-cipher'
import { CredentialIdentityError } from './credential-identity/selection'
import { createDatabaseStartupLogging } from './database/database-startup-logging'
import {
  createDatabaseStartupOwner,
  waitForVerifiedDatabaseStartup
} from './database/database-startup-owner'
import {
  configureDesktopFileInteraction,
  configureDesktopShellInteraction,
  createRemoteDesktopFileInteraction,
  createRemoteDesktopShellInteraction,
  DesktopCapabilityUnavailable
} from './desktop-interaction'
import { currentDesktopCaller } from './desktop-native-contract'
import { createDesktopRuntimeLifecycle } from './desktop-runtime-lifecycle'
import { startDesktopRuntimeTransport } from './desktop-runtime-transport'
import { initializeApplicationDiagnostics } from './diagnostics/startup'
import { LocalePreferenceOwner } from './locale/owner'
import { createNetworkCommandOwner } from './network-ipc'
import { createRemoteNotificationDelivery } from './notifications/desktop-delivery'
import {
  configureOfficePreviewHost,
  createRemoteOfficePreviewHost
} from './office-preview/application-commands'
import { RemoteAccessService } from './remote-access/service'
import { addRendererBroadcastSink, broadcastToRenderers } from './renderer-broadcast'
import {
  configureDesktopReviewer,
  createRemoteReviewerResolver
} from './reviewer/paged-preview-host'
import { startRuntimeControl } from './runtime-control'
import { isRuntimeHelper, runRuntimeHelper } from './runtime-helper'
import { HARNESS_ACP_ARG } from './harness-acp/config'
import { flushHarnessHelperLogs, initHarnessHelperLogger } from './harness-acp/helper-log'
import { configureRuntimeLifecycle } from './runtime-lifecycle'
import { configureRuntimeMetadata } from './runtime-metadata'
import { configureRuntimeNetwork } from './runtime-network'
import { createNodeRuntimeNetwork } from './runtime-network-node'
import {
  acquireCredentialBootstrapLease,
  configureRuntimeDirectoryOwnership,
  RuntimeDirectoryOwnership,
  RuntimeOwnershipConflict
} from './runtime-ownership'
import { configureSecureStorageCipher } from './secure-storage'
import { configureCredentialStore, getCredentialStore } from './settings/credential-store-mode'
import { resolveBootstrapConfigRoot } from './storage/config-root'
import { resolveElectronProfile } from './storage/electron-profile'
import {
  cancelMigrationForQuit,
  isMigrationInProgress,
  isMigrationPending
} from './storage/migration-state'
import { parseWebModeOptions } from './web-service/options'

// Packaged migration certification reads this launch's SQLite verification, and the CLI
// surfaces terminal errors even if the process exits before the canonical queue flushes.
const captureOptions =
  process.env.OPEN_SCIENCE_CAPTURED_LAUNCH_OUTPUT === '1'
    ? {
        mirrorToConsole: (scope: string, message: string) =>
          (scope === 'main' && message.startsWith('database runtime verified: sqlite_version=')) ||
          (scope === 'credential-identity' && message === 'Secret Service metadata probe failed') ||
          (scope === 'node-runtime' &&
            (message === 'startup failed' || message === 'fatal local service failure'))
      }
    : {}

const startupReporter = createBackendStartupReporter()
const windowsRecoveryAttempt = process.env.OPEN_SCIENCE_WINDOWS_RECOVERY
delete process.env.OPEN_SCIENCE_WINDOWS_RECOVERY
// Helpers retain their own protocol and exit contract. Install before asynchronous bootstrap so
// early failures cannot escape the same diagnostic-and-exit path as runtime failures.
if (!isRuntimeHelper(process.argv))
  installNodeFatalErrors({
    process,
    report: (error, kind) => {
      createLogger('node-runtime').error('fatal local service failure', {
        kind,
        ...diagnosticErrorFields(error)
      })
    }
  })

async function main(): Promise<void> {
  const mainEntryPath = fileURLToPath(import.meta.url)
  const applicationPath = resolve(dirname(mainEntryPath), '../..')
  const metadata = JSON.parse(readFileSync(join(applicationPath, 'package.json'), 'utf8')) as {
    version: string
  }
  const helper = isRuntimeHelper(process.argv)
  const home = helper ? (process.env.OPEN_SCIENCE_HOST_HOME ?? homedir()) : homedir()
  const packaged = helper
    ? process.env.OPEN_SCIENCE_HOST_PACKAGED === '1'
    : !process.argv.includes('--development')
  configureRuntimeMetadata(() => ({
    version: metadata.version,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    packaged,
    applicationPath,
    homePath: home,
    downloadsPath: join(home, 'Downloads'),
    resourcesPath: join(applicationPath, 'resources')
  }))
  const configRoot = resolveBootstrapConfigRoot(home, packaged)
  // Helpers never acquire business ownership or construct a second application runtime, but they
  // still record structured diagnostics in the host log directory. Their stdout is protocol-only.
  // Each built-in Agent helper isolates its own log file so concurrent helpers never race on
  // rotation of the host's shared main.log.
  const harnessHelper = helper && process.argv.includes(HARNESS_ACP_ARG)
  if (harnessHelper) initHarnessHelperLogger(join(configRoot, 'logs'))
  if (await runRuntimeHelper(process.argv)) {
    if (harnessHelper) await flushHarnessHelperLogs()
    return
  }
  const generation = randomUUID()
  const installationLease = registerInstallationRuntime({
    installationRoot: installationRootForEntry(mainEntryPath),
    configRoot,
    generation,
    pid: process.pid
  })
  const launchLogControl = await bindLaunchLogReader().catch((error: unknown) => {
    createLogger('node-runtime').warn(
      'Launch log ownership unavailable; update admission remains protected',
      diagnosticErrorFields(error)
    )
    return undefined
  })
  const ownership = new RuntimeDirectoryOwnership()
  ownership.acquireSync(configRoot)
  configureRuntimeDirectoryOwnership(ownership)
  // Credential preflight can fail before full application diagnostics are initialized.
  initLogger({
    logDir: join(configRoot, 'logs'),
    ...captureOptions,
    consoleFormat: process.stdout.isTTY ? 'text' : 'json'
  })
  const resourceRecording = new ResourceRecording(
    process.platform === 'win32'
      ? async () => {
          const store = new ResourceLogStore({
            directory: join(configRoot, 'logs', 'resources'),
            rootDirectory: configRoot,
            preserveLive: true,
            onFailure: () => {
              createLogger('resource-diagnostics').warn('resource journal unavailable')
              resourceRecording.fail()
            }
          })
          await store.flush()
          if (store.status.failed) {
            await store.close(false)
            throw new Error('Resource journal unavailable')
          }
          const recorder = new ResourceRecorder({ runId: randomUUID(), store })
          installResourceRecorder(recorder)
          return {
            settled: () => recorder.settled(),
            close: async (clean: boolean) => {
              installResourceRecorder(undefined)
              await recorder.close(clean)
            }
          }
        }
      : undefined,
    (state) => broadcastToRenderers('resource-recording:changed', state)
  )
  installResourceRecording(resourceRecording)
  try {
    await configureMainAgentProcessOwnership(
      new DelegatedProcessOwnership(configRoot, 'main-agent-process-ownership')
    )
  } catch (error) {
    createLogger('node-runtime').error(
      'main agent process recovery incomplete',
      diagnosticErrorFields(error)
    )
  }
  const network = createNodeRuntimeNetwork()
  configureRuntimeNetwork(network)
  let runtime: Awaited<ReturnType<typeof import('./core-runtime').createCoreRuntime>> | undefined
  let web: ReturnType<typeof import('./web-service').createWebServiceController> | undefined
  let control: Awaited<ReturnType<typeof startRuntimeControl>> | undefined
  let desktop: Awaited<ReturnType<typeof startDesktopRuntimeTransport>> | undefined
  let notificationDelivery: ReturnType<typeof createRemoteNotificationDelivery> | undefined
  let cipher: ReturnType<typeof createNodeSecureStorageCipher> | undefined
  let remoteAccess: RemoteAccessService | undefined
  let stopping: Promise<void> | undefined
  let preparationOutcome: 'completed' | 'timeout' | 'failed' | undefined
  let preparationEpoch = 0
  const startupCancellation = new AbortController()
  let unsubscribeLocale: (() => void) | undefined
  let restartRequested = false
  let desktopWillRestart = false
  let stopRequested = false
  let profilePath: string | undefined
  let credentialFailure: CredentialIdentityError | undefined
  let startupExitCode: number | undefined
  let finishStartup!: () => void
  const startupFinished = new Promise<void>((resolve) => {
    finishStartup = resolve
  })
  const abortStartupIfStopping = (): void => {
    if (stopRequested) throw new Error('Node runtime startup was cancelled by a shutdown request.')
  }
  let disconnectDatabase: (() => Promise<void>) | undefined
  const stop = (deadlineAt = serviceStopDeadline(), forUpdate = false): Promise<void> => {
    stopRequested = true
    runtime?.applicationCommands.beginStopping()
    startupCancellation.abort()
    return (stopping ??= withRuntimeShutdownLifetime(async () => {
      lifetime?.close()
      let failed = false
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined
      let cleanup: ((final?: boolean) => Promise<void>) | undefined
      if (forUpdate) {
        try {
          const reap = captureRuntimeWindowsProcessCleanup()
          const cleanupDeadline = deadlineAt - LOCAL_SERVICE_STOP_ESCALATION_MS
          let reaping: Promise<void> | undefined
          cleanup = async (final = false) => {
            if (reaping) {
              await reaping
              if (!final) return
            }
            reaping = reap(Math.min(cleanupDeadline, Date.now() + 4_000))
              .catch((error) => {
                failed = true
                createLogger('node-runtime').error(
                  'update process cleanup failed',
                  diagnosticErrorFields(error)
                )
              })
              .finally(() => {
                reaping = undefined
              })
            await reaping
          }
          // A stuck disposer must not strand children when the Desktop escalates service stop.
          cleanupTimer = setTimeout(
            () => void cleanup!(),
            Math.max(0, cleanupDeadline - Date.now() - 4_000)
          )
        } catch (error) {
          failed = true
          createLogger('node-runtime').error(
            'update process ownership capture failed',
            diagnosticErrorFields(error)
          )
        }
      }
      // One process-wide deadline covers startup cancellation, preparation, every disposer and
      // the exit record. A failed drain is diagnostic; it cannot leave Node alive indefinitely.
      const deadline = setTimeout(
        () => {
          try {
            createLogger('node-runtime').error('local service shutdown deadline exceeded', {
              generation,
              budgetMs: LOCAL_SERVICE_STOP_BUDGET_MS
            })
          } finally {
            process.exit(1)
          }
        },
        Math.max(1, deadlineAt - Date.now())
      )
      await startupFinished
      try {
        const outcome = preparationOutcome ?? (await runtime?.prepareForQuit())
        if (outcome && outcome !== 'completed') failed = true
      } catch (error) {
        failed = true
        createLogger('node-runtime').error(
          'shutdown preparation failed',
          diagnosticErrorFields(error)
        )
      }
      let shutdownStep = 0
      for (const close of [
        () => remoteAccess?.shutdown(),
        () => control?.close(),
        () => desktop?.close(),
        () => web?.dispose(),
        () => runtime?.dispose(),
        () => closeMainAgentProcessOwnership(),
        () => disconnectDatabase?.(),
        async () => {
          clearTimeout(cleanupTimer)
          await cleanup?.(true)
        },
        () => network.close(),
        () => flushLogs()
      ]) {
        try {
          createLogger('node-runtime').info('shutdown step started', { step: shutdownStep })
          await close()
          createLogger('node-runtime').info('shutdown step completed', { step: shutdownStep })
        } catch (error) {
          failed = true
          createLogger('node-runtime').error('shutdown failed', diagnosticErrorFields(error))
        } finally {
          shutdownStep += 1
        }
      }
      try {
        unsubscribeLocale?.()
        cipher?.dispose()
      } catch {
        failed = true
      }
      try {
        await writeRuntimeExit(configRoot, {
          generation,
          pid: process.pid,
          outcome: failed || credentialFailure || startupExitCode ? 'failed' : 'clean'
        })
      } catch {
        failed = true
      }
      // A failed child-process drain must not release ownership while this process remains alive.
      await resourceRecording
        .close(!failed && !credentialFailure && !startupExitCode)
        .catch(() => undefined)
      installResourceRecording(undefined)
      installResourceRecorder(undefined)
      if (!failed) {
        try {
          await ownership.close()
          installationLease.release()
        } catch (error) {
          failed = true
          createLogger('node-runtime').error(
            'shutdown ownership release failed',
            diagnosticErrorFields(error)
          )
          try {
            await writeRuntimeExit(configRoot, { generation, pid: process.pid, outcome: 'failed' })
          } catch (recordError) {
            createLogger('node-runtime').error(
              'shutdown failure record failed',
              diagnosticErrorFields(recordError)
            )
          }
        }
      }
      const exitCode = failed || credentialFailure ? 1 : (startupExitCode ?? 0)
      process.exitCode = exitCode
      if (restartRequested && !desktopWillRestart && exitCode === 0) {
        const child = restartWithLaunchLogReader(launchLogControl)
        child.once('error', (error) => {
          createLogger('node-runtime').error('restart failed', diagnosticErrorFields(error))
          process.exitCode = 1
        })
        child.unref()
      }
      clearTimeout(deadline)
      process.exit(exitCode)
    }))
  }
  const lifetime = await createLocalServiceLifetime({
    configRoot,
    generation,
    explicitStart: !process.argv.includes('--desktop'),
    deferFirstConnectionTimeout: true,
    onStoppingAdmission: () => runtime?.applicationCommands.beginStopping(),
    stop: (reason, deadlineAt) => {
      // Cancellation must be visible before an already-resolving startup await resumes.
      void stop(deadlineAt, reason === 'update').catch((error) => {
        throw error
      })
    },
    report: (error) =>
      createLogger('node-runtime').error('service lifetime failed', diagnosticErrorFields(error))
  })
  const reportStopFailure = (error: unknown): void => {
    createLogger('node-runtime').error(
      'stop intent could not be recorded',
      diagnosticErrorFields(error)
    )
  }
  const requestStop = async (reason?: 'restart' | 'update', deadlineAt?: number): Promise<void> => {
    await lifetime.stop(true, reason ?? (restartRequested ? 'restart' : 'user-stop'), deadlineAt)
  }
  process.once('SIGINT', () => {
    void requestStop().catch(reportStopFailure)
  })
  process.once('SIGTERM', () => {
    void requestStop().catch(reportStopFailure)
  })
  configureRuntimeLifecycle({
    relaunch: () => {
      restartRequested = true
    },
    quit: () => {
      void (async () => {
        if (restartRequested && desktop?.isConnected()) {
          try {
            desktopWillRestart =
              (await desktop.requestNative({ operation: 'runtime-relaunch' })) === true
          } catch (error) {
            createLogger('node-runtime').warn(
              'desktop relaunch notification failed',
              errorLogFields(error)
            )
          }
        }
        await lifetime.stop(true, restartRequested ? 'restart' : 'user-stop')
      })().catch((error) => {
        throw error
      })
    },
    exit: (code) => process.exit(code)
  })
  try {
    startupReporter.phase('credentials')
    configureCredentialStore(process.argv, process.platform, true)
    const passwordStore = process.argv
      .find((arg) => arg.startsWith('--password-store='))
      ?.slice('--password-store='.length)
    const appData =
      process.platform === 'win32'
        ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
        : process.platform === 'darwin'
          ? join(home, 'Library', 'Application Support')
          : process.env.XDG_CONFIG_HOME || join(home, '.config')
    profilePath = resolveElectronProfile({ appData, configRoot, packaged })
    const profileSelection = selectDefaultCliCredentialProfile({
      home,
      configRoot,
      profilePath,
      packaged,
      credentialStore: getCredentialStore(),
      startupAttemptId: backendStartupAttemptId
    })
    profilePath = profileSelection.profilePath
    const credentialBootstrapLease = acquireCredentialBootstrapLease({
      home,
      profilePath,
      platform: process.platform
    })
    let identity: ReturnType<typeof selectStartupCredentialIdentity>
    try {
      identity = selectStartupCredentialIdentity({
        platform: process.platform,
        packaged,
        credentialStore: getCredentialStore(),
        linuxPasswordStore: passwordStore
      })
      ownership.acquireSync(profilePath)
      const preloadedCiphertexts = await consumeCredentialInventoryFromEnv({
        attemptId: backendStartupAttemptId ?? '',
        configRoot,
        profilePath
      })
      abortStartupIfStopping()
      // Candidate selection releases its temporary leases. Re-read under final ownership and
      // retain the verified configuration/profile inventory so changed ciphertexts cannot hide.
      let validationCiphertexts = profileSelection.validationCiphertexts
        ? [
            ...profileSelection.validationCiphertexts,
            ...(preloadedCiphertexts ?? []),
            ...readCredentialCiphertexts({ configRoot, profilePath })
          ]
        : preloadedCiphertexts
      if (windowsRecoveryAttempt !== undefined) {
        if (
          identity.backend !== 'windows-dpapi' ||
          !process.argv.includes('--desktop') ||
          windowsRecoveryAttempt !== backendStartupAttemptId ||
          validationCiphertexts !== undefined
        )
          throw new CredentialIdentityError('windows-profile-key-unavailable')
        const response = await requestWindowsRecoveryProof(windowsRecoveryAttempt)
        abortStartupIfStopping()
        // Decrypt the challenge with the same cached key that will serve application requests.
        cipher = createNodeSecureStorageCipher(identity, profilePath)
        validationCiphertexts = readWindowsRecoveryInventory(
          { configRoot, profilePath },
          cipher,
          response
        )
      }
      if (!packaged && identity.backend === 'mac-keychain') {
        validationCiphertexts ??= readCredentialCiphertexts({ configRoot, profilePath })
        identity = resolveDevelopmentMacCredentialIdentity(
          identity,
          profilePath,
          validationCiphertexts
        )
      }
      const validateCredentials = prepareCredentialValidation(
        identity,
        { configRoot, profilePath },
        validationCiphertexts
      )
      if (windowsRecoveryAttempt !== undefined && !process.connected)
        throw new CredentialIdentityError('windows-profile-key-unavailable')
      if (identity.backend === 'windows-dpapi' && windowsRecoveryAttempt === undefined) {
        await initializeNodeWindowsProfileKey(profilePath)
        abortStartupIfStopping()
      }
      cipher ??= createNodeSecureStorageCipher(identity, profilePath)
      configureSecureStorageCipher(cipher)
      validateCredentials(cipher, (error) => {
        credentialFailure = error
        createLogger('node-runtime').error(
          'credential recovery required',
          classifyCredentialFailure(error.reason, error.diagnostic)
        )
        void stop()
      })
      if (identity.backend !== 'file') cipher.isEncryptionAvailable()
    } finally {
      credentialBootstrapLease.release()
    }
    const diagnostics = initializeApplicationDiagnostics({
      logDir: join(configRoot, 'logs'),
      ...captureOptions,
      consoleFormat: process.stdout.isTTY ? 'text' : 'json',
      version: metadata.version,
      isPackaged: packaged,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.versions.node,
      cpuUsage: process.cpuUsage
    })
    startupReporter.phase('storage')
    const { prepareApplicationLocations } = await import('./storage/initialize-location')
    abortStartupIfStopping()
    const { settingsStore, repository } = await prepareApplicationLocations(
      configRoot,
      process.env.OPEN_SCIENCE_RESTART_DATA_ROOT
    )
    const launchingDesktop = process.argv.includes('--desktop')
    const existingSettings = await settingsStore.readExisting()
    abortStartupIfStopping()
    const startupSettings = existingSettings ?? (await repository.getSettings())
    abortStartupIfStopping()
    let desktopKiloDefaults: Promise<void> | undefined
    const initializeDesktopKiloDefaults = (): Promise<void> =>
      (desktopKiloDefaults ??= (async () => {
        // A desktop client can attach to a running CLI service. Check for settings saved
        // since that service started.
        const current =
          !existingSettings && !launchingDesktop ? await repository.getSettings() : undefined
        const upgrading =
          existingSettings !== undefined ||
          current?.onboardingCompletedAt !== undefined ||
          Boolean(current?.providers.length)
        if (runtime) await runtime.initializeDesktopKiloDefaults(upgrading)
        else await repository.initializeDesktopKiloDefaults(upgrading)
      })().catch((error) => {
        desktopKiloDefaults = undefined
        createLogger('settings').warn(
          'Could not initialize desktop Kilo defaults.',
          diagnosticErrorFields(error)
        )
      }))
    const localeOwner = new LocalePreferenceOwner(
      [Intl.DateTimeFormat().resolvedOptions().locale],
      repository,
      startupSettings.localePreference
    )
    unsubscribeLocale = localeOwner.subscribe((snapshot) =>
      broadcastToRenderers('locale:changed', snapshot)
    )
    const networkCommands = createNetworkCommandOwner()
    const { getProjectDbClient, disconnectProjectDbClient } =
      await import('./projects/prisma-client')
    disconnectDatabase = disconnectProjectDbClient
    abortStartupIfStopping()
    const databaseLogging = createDatabaseStartupLogging(diagnostics.log, metadata.version)
    const databaseStartup = createDatabaseStartupOwner({
      reportBlocked: databaseLogging.reportBlocked,
      verifyDatabase: async (onProgress) => {
        await getProjectDbClient(configRoot, databaseLogging.migrationOptions(onProgress))
      },
      buildDiagnostics: (error) =>
        buildStartupDiagnostics(error, { configRoot, dataRoot: startupSettings.dataRoot }),
      environment: {
        appVersion: metadata.version,
        platform: process.platform,
        arch: process.arch,
        electron: 'not used (Node backend)',
        node: process.versions.node
      }
    })
    // Module evaluation only needs the runtime metadata and composition definitions. Start it while
    // database verification runs so a slow SQLite open or migration does not serialize all startup
    // work behind the core runtime import.
    const coreRuntimeImport = import('./core-runtime')
    void coreRuntimeImport.catch(() => undefined)
    const earlyChannels = [
      'locale:initialize',
      'locale:set-preference',
      'network:get-info',
      'network:check-connectivity'
    ]
    const startupCommands: ApplicationCommandByNameDispatcher = {
      commandNames: () => runtime?.applicationCommands.desktop.commandNames() ?? earlyChannels,
      invoke: (name, invocation) => {
        if (runtime) {
          const commands = runtime.applicationCommands.desktop
          if (name === 'settings:get-settings') {
            return initializeDesktopKiloDefaults().then(() => commands.invoke(name, invocation))
          }
          return commands.invoke(name, invocation)
        }
        requireDesktopCaller(invocation.callerContext)
        switch (name) {
          case 'locale:initialize':
            return localeOwner.initialize(
              (invocation.args[0] as { cachedPreference?: unknown })?.cachedPreference
            )
          case 'locale:set-preference':
            return localeOwner.setPreference(
              (invocation.args[0] as { preference?: unknown })?.preference
            )
          case 'network:get-info':
            return networkCommands.getInfo()
          case 'network:check-connectivity':
            return networkCommands.checkConnectivity()
          default:
            throw new Error('The runtime is still starting.')
        }
      }
    }
    const runtimeStartupOptions: import('./desktop-runtime-info').RuntimeStartupOptions = {
      configRoot,
      dataRoot: resolveDataRoot(),
      profilePath: profilePath!,
      port: parseWebModeOptions(process.argv).port,
      host: '127.0.0.1',
      credentialStore: getCredentialStore(),
      ...(passwordStore ? { passwordStore } : {})
    }
    desktop = await startDesktopRuntimeTransport({
      onResourceActivity: (state) => resourceActivity.setDesktop(state),
      lifetime,
      version: metadata.version,
      generation,
      launch: process.argv.includes('--desktop') ? 'desktop' : 'cli',
      entryPath: realpathSync(mainEntryPath),
      startupOptions: runtimeStartupOptions,
      createLifecycle: () => {
        let lifecycle: ReturnType<typeof createDesktopRuntimeLifecycle> | undefined
        return {
          request: (operation, requestOptions) => {
            if (!runtime) throw new Error('The runtime is still starting.')
            lifecycle ??= createDesktopRuntimeLifecycle({
              ...runtime,
              isMigrationInProgress,
              cancelMigrationForQuit,
              prepareForQuit: async () => {
                const epoch = preparationEpoch
                const outcome = await runtime!.prepareForQuit()
                if (epoch === preparationEpoch) preparationOutcome = outcome
                return outcome
              },
              abortQuitPreparation: () => {
                preparationEpoch += 1
                preparationOutcome = undefined
                runtime!.abortQuitPreparation()
              }
            })
            return requestOptions
              ? lifecycle.request(operation, requestOptions)
              : lifecycle.request(operation)
          },
          disconnect: async () => {
            await lifecycle?.disconnect()
          }
        }
      },
      startup: databaseStartup,
      commands: startupCommands,
      events: {
        subscribe: (listener) =>
          addRendererBroadcastSink((channel, payload) =>
            listener({ channel, payload } as ApplicationEvent)
          )
      },
      // Native menus use the same command owners. Their attachment is not a renderer document
      // and therefore never counts as an approval UI merely because Electron is connected.
      hostCommands: {
        commandNames: () => [
          'desktop:update-gate',
          'desktop:update-inspect',
          'desktop:update-abort',
          'desktop:open-session',
          'locale:snapshot',
          'desktop:tray-sessions',
          'desktop:open-package',
          'desktop:browser-import',
          'desktop:browser-import-cancel',
          'desktop:package-operation-snapshot',
          'desktop:browser-import-discovery',
          'settings:get-settings',
          'storage:get-status',
          'sessions:list',
          'projects:list',
          'settings:set-close-preference'
        ],
        invoke: async (channel, invocation) => {
          if (channel === 'locale:snapshot') return localeOwner.snapshot()
          if (!runtime) throw new Error('The runtime is still starting.')
          if (channel === 'desktop:update-inspect')
            return runtime.inspectDesktopUpdate(invocation.callerLease.signal)
          if (channel === 'desktop:update-gate')
            return runtime.prepareDesktopUpdate(
              z
                .object({
                  force: z.boolean().optional(),
                  relaunch: z.boolean().optional(),
                  legacyShellRecoveryToken: z.string().min(1).max(512).optional()
                })
                .strict()
                .parse(invocation.args[0] ?? {})
            )
          if (channel === 'desktop:update-abort') {
            runtime.abortDesktopUpdate()
            return null
          }
          if (channel === 'desktop:open-session') {
            const [id] = invocation.args
            if (typeof id !== 'string' || !id || id.length > 512)
              throw new Error('Invalid Session identity.')
            runtime.taskNotifications.setPendingOpenSession(id)
            return null
          }
          if (channel === 'desktop:tray-sessions') return runtime.listTrayNavigationSessions()
          if (channel === 'desktop:open-package') {
            const [path] = invocation.args
            if (path !== null && (typeof path !== 'string' || path.length > 32768))
              throw new Error('Invalid Session package path.')
            runtime.openSessionPackageFile(path)
            return null
          }
          if (channel === 'desktop:browser-import-discovery') {
            await runtime.startBrowserPackageImportDiscovery(
              invocation.args[0] as number | undefined
            )
            return null
          }
          if (channel === 'desktop:package-operation-snapshot')
            return runtime.packageOperationSnapshot()
          if (channel === 'desktop:browser-import-cancel') {
            const id = invocation.args[0]
            if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
              throw new Error('Invalid transfer identity.')
            await runtime.cancelBrowserPackageImport(id)
            return null
          }
          if (channel === 'desktop:browser-import') {
            await runtime.beginBrowserPackageImport(invocation.args[0], invocation.args[1] === true)
            return runtime.packageOperationSnapshot()
          }
          if (
            ![
              'settings:get-settings',
              'settings:set-close-preference',
              'storage:get-status',
              'sessions:list',
              'projects:list'
            ].includes(channel)
          )
            throw new Error('Unknown desktop host command.')
          return startupCommands.invoke(channel, invocation)
        }
      },
      permissionApprovalPresence: {
        acquire: () => {
          // Startup calls cannot answer research permissions before business owners exist.
          return runtime?.permissionApprovalPresence.acquire()
        }
      },
      onNotificationAction: (token, action) => notificationDelivery?.handleAction(token, action),
      onConnect: () => {
        if (notificationDelivery)
          runtime?.notificationInbox.configureDesktop(notificationDelivery.inbox)
      },
      onDisconnect: () => {
        notificationDelivery?.disconnect()
        runtime?.notificationInbox.configureDesktop()
      },
      onControllerDisconnect: () => {
        void resourceRecording.stop().catch(() => undefined)
        runtime?.abortDesktopUpdate()
      },
      onNotificationView: async (state) => {
        if (state.reason === 'view')
          await runtime?.notificationInbox.syncViewState({
            visibleSessionId: state.visibleSessionId
          })
        else if (state.reason === 'focus') await runtime?.notificationInbox.handleAppFocus()
        else runtime?.notificationInbox.handleWindowCreated()
      },
      onNotificationError: (error) =>
        createLogger('notifications').warn(
          'desktop visibility update failed',
          errorLogFields(error)
        ),
      isStopping: () => stopRequested,
      requestShutdown: requestStop
    })
    abortStartupIfStopping()
    control = await startRuntimeControl(
      configRoot,
      'node',
      async (port) => {
        if (!web) throw new Error('The runtime is still starting.')
        return web.ensureStarted(port, { attached: false })
      },
      desktop.endpoint,
      runtimeStartupOptions,
      () => stopRequested,
      {
        lifetime,
        entryPath: realpathSync(mainEntryPath),
        launch: process.argv.includes('--desktop') ? 'desktop' : 'cli',
        inspectRestart: () => {
          if (desktop?.isConnected() || desktop?.hasLifecycleController()) return 'desktop_owned'
          if (!runtime || !web || !desktop) return 'unknown'
          const packageOperation = runtime.packageOperationSnapshot()
          if (isMigrationInProgress() || isMigrationPending()) return 'installation_busy'
          if (
            runtime.hasActivePackageTransfer() ||
            runtime.getActiveSettingsInstallId() ||
            ['running', 'awaiting-selection', 'cancelling'].includes(
              packageOperation?.state ?? ''
            ) ||
            packageOperation?.cleanupPending
          )
            return 'installation_busy'
          if (
            runtime.hasActiveReviewerWork() ||
            runtime.detectActiveSessions().length ||
            web.hasRestartBlockingWork?.()
          )
            return 'active'
          return 'idle'
        },
        holdRestartAdmission: () => {
          const releaseCommands = runtime?.applicationCommands.holdUpdateAdmission()
          const releaseWeb = web?.holdRestartAdmission?.()
          return () => {
            releaseWeb?.()
            releaseCommands?.()
          }
        }
      }
    )
    abortStartupIfStopping()
    // The first-App deadline begins only once Desktop can discover and attach to this runtime.
    lifetime.startFirstConnectionTimeout()
    startupReporter.phase('database')
    const state = await databaseStartup.start()
    abortStartupIfStopping()
    if (state.phase === 'blocked' && !process.argv.includes('--desktop'))
      throw Object.assign(new Error(state.error.message), state.error)
    await waitForVerifiedDatabaseStartup(databaseStartup, startupCancellation.signal)
    if (launchingDesktop) await initializeDesktopKiloDefaults()

    abortStartupIfStopping()
    startupReporter.phase('runtime')
    const { createCoreRuntime } = await coreRuntimeImport
    abortStartupIfStopping()
    configureDesktopFileInteraction(
      createRemoteDesktopFileInteraction(async (request, callerId, signal) => {
        if (!desktop) throw new DesktopCapabilityUnavailable(request.operation)
        // Film generation owns this background review even if the initiating document reloads.
        if (request.operation === 'research-video-check')
          return desktop.requestNative(request, undefined, signal)
        const caller = currentDesktopCaller()
        return desktop.requestNative(
          request,
          callerId ?? caller?.clientId,
          signal ?? caller?.signal
        )
      })
    )
    configureDesktopShellInteraction(
      createRemoteDesktopShellInteraction((request) => {
        if (!desktop) throw new DesktopCapabilityUnavailable(request.operation)
        const caller = currentDesktopCaller()
        return desktop.requestNative(request, caller?.clientId, caller?.signal)
      })
    )
    configureOfficePreviewHost(
      createRemoteOfficePreviewHost((request, clientId) => {
        if (!desktop) throw new DesktopCapabilityUnavailable(request.operation)
        return desktop.requestNative(request, clientId, currentDesktopCaller()?.signal)
      })
    )
    configureDesktopReviewer((resources) =>
      createRemoteReviewerResolver(resources, (operation, signal) => {
        if (!desktop?.isConnected())
          throw new DesktopCapabilityUnavailable('Reviewer DOCX/PPTX page rendering')
        return desktop.requestNative(operation, undefined, signal)
      })
    )
    runtime = await createCoreRuntime({
      confirmRendererDurability: async (policy) => {
        if (!desktop?.isConnected()) return true // No Electron document owns unsaved edits.
        return (await desktop.requestNative({ operation: 'renderer-flush', policy })) === true
      },
      notifyRendererDurabilityAborted: () => {
        if (desktop?.isConnected())
          void desktop
            .requestNative({ operation: 'renderer-flush-aborted' })
            .catch((error) =>
              createLogger('session-persistence').warn(
                'desktop flush rollback failed',
                errorLogFields(error)
              )
            )
      },
      canRequestCredential: () =>
        Boolean(
          desktop?.hasActiveDocuments() ||
          runtime?.permissionApprovalPresence.hasLocalCredentialClient()
        ),
      mainEntryPath,
      settingsStore,
      localeOwner,
      headless: true,
      notificationDelivery: (translate) =>
        (notificationDelivery = createRemoteNotificationDelivery(
          async (request) => {
            if (!desktop?.isConnected()) {
              if (request.operation === 'notification-focus') return true
              if (
                request.operation === 'notification-main-focus' ||
                request.operation === 'notification-visible'
              )
                return false
              if (
                request.operation === 'notification-availability' ||
                request.operation === 'notification-test'
              )
                return 'unavailable'
              throw new DesktopCapabilityUnavailable('Desktop notifications')
            }
            return desktop.requestNative(request)
          },
          translate,
          (error) =>
            createLogger('notifications').warn(
              'desktop notification delivery failed',
              errorLogFields(error)
            )
        )),
      reportOfficePreviewState: (clientId, state) =>
        desktop?.reportOfficePreviewState(clientId, state),
      reportMarketplaceProgress: (clientId, progress) =>
        desktop?.reportMarketplaceProgress(clientId, progress),
      reportReproducibilityCheck: (clientId, state) =>
        desktop?.reportReproducibilityCheck(clientId, state),
      reportUploadProgress: (clientId, progress) =>
        desktop?.reportUploadProgress(clientId, progress)
    })
    if (lifetime.snapshot().stopping) runtime.applicationCommands.beginStopping()
    abortStartupIfStopping()
    if (notificationDelivery) {
      const delivery = notificationDelivery
      if (desktop?.isConnected()) runtime.notificationInbox.configureDesktop(delivery.inbox)
      runtime.taskNotifications.setAttentionHandlers({
        request: delivery.requestAttention,
        clear: delivery.clearAttention
      })
      runtime.taskNotifications.setActivationHandler((sessionId) => {
        if (sessionId) runtime?.taskNotifications.setPendingOpenSession(sessionId)
        delivery.activate(sessionId)
      })
    }
    abortStartupIfStopping()
    const { createWebServiceController } = await import('./web-service')
    abortStartupIfStopping()
    remoteAccess = await RemoteAccessService.create()
    abortStartupIfStopping()
    runtime.bindRemoteAccess(remoteAccess)
    web = createWebServiceController({
      ...runtime,
      externalAccess: remoteAccess.webAccess,
      requestQuit: () => {
        void requestStop().catch(reportStopFailure)
      }
    })
    remoteAccess.attachWebController(web)
    startupReporter.phase('endpoint')
    const serving = await web.ensureStarted(parseWebModeOptions(process.argv).port, {
      attached: false
    })
    abortStartupIfStopping()
    process.stdout.write(`Open-Science is listening on http://127.0.0.1:${serving.port}\n`)
    void remoteAccess.restore()
    databaseStartup.complete()
    diagnostics.operation.complete()
    startupReporter.ready()
    finishStartup()
    if (stopRequested) await stop()
  } catch (error) {
    const cancelled = stopRequested
    if (credentialFailure || !cancelled) {
      startupExitCode = error instanceof RuntimeOwnershipConflict ? 75 : 1
      startupReporter.failed(credentialFailure ?? error)
      // stop() exits the process; record the failure before it flushes logs and releases resources.
      reportStartupError(credentialFailure ?? error)
    }
    finishStartup()
    await stop()
    if (credentialFailure) throw credentialFailure
    if (!cancelled) throw error
  }
}
let startupErrorReported = false
const reportStartupError = (error: unknown): void => {
  if (startupErrorReported) return
  startupErrorReported = true
  createLogger('node-runtime').error('startup failed', {
    ...diagnosticErrorFields(error),
    ...(error instanceof CredentialIdentityError
      ? { startupFailure: classifyCredentialFailure(error.reason, error.diagnostic) }
      : errorLogFields(error))
  })
}

void main().catch(async (error: unknown) => {
  try {
    startupReporter.failed(error)
    reportStartupError(error)
  } finally {
    if (isRuntimeHelper(process.argv) && process.argv.includes(HARNESS_ACP_ARG))
      await flushHarnessHelperLogs()
    process.exit(error instanceof RuntimeOwnershipConflict ? 75 : 1)
  }
})
