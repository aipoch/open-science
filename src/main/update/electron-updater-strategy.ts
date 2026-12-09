import type { MacSparkleUpdate } from './mac-sparkle'
import { basename } from 'node:path'
import { app, shell } from 'electron'
import { spawnSync } from 'node:child_process'
import type { RuntimeStartupOptions } from '../runtime-startup-options'
import { autoUpdater, CancellationToken, AppImageUpdater, DebUpdater } from 'electron-updater'

import { APP } from '../../shared/app-config'
import { isCurrentInFlight } from '../../shared/in-flight-promise'
import {
  isNewer,
  UpdateLifecycleError,
  UPDATE_INSTALLATION_REQUIRED,
  type UpdateApplyOptions,
  type UpdateDownloadOptions,
  type UpdateInstaller,
  type UpdateInstallerRevealResult,
  type UpdateStatus
} from '../../shared/update'
import { startDiagnosticOperation, type DiagnosticOperation } from '@aipoch/diagnostics/node'
import type { Logger } from '@aipoch/diagnostics/node'
import { createMacInstallationGuard, isMacReadOnlyUpdaterError } from '../mac-installation'
import { fetchManifest } from './manifest'
import {
  canStartUpdateDownload,
  toAvailableUpdateStatus,
  type DownloadPreference,
  type InstallGate,
  type UpdateStrategy
} from './strategy'
import type { ApplicationEventMap } from '../application-events'
import { broadcastToRenderers } from '../renderer-broadcast'
import { markApplicationShutdownTrigger } from '../application-shutdown-trigger'
import { type NativeTranslator } from '../locale/main-process-messages'
import { prepareWindowsUpdateHandoff, type WindowsUpdateHandoff } from './windows-update-handoff'
import {
  confirmInstaller,
  inspectConfirmedInstaller,
  inspectInstallerFile,
  installerMatchesStatus,
  withoutMissingInstaller,
  type ConfirmedInstaller,
  type InspectInstallerFile
} from './current-installer'

type UpdateBroadcast = <Channel extends 'update:status' | 'update:progress'>(
  channel: Channel,
  payload: ApplicationEventMap[Channel]
) => void

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
}

// The slice of electron-updater's CancellationToken we drive: pass it to downloadUpdate() so the
// in-flight HTTP download can be aborted, and read `cancelled` to distinguish a user cancel from a
// real download failure.
export interface MinimalCancellationToken {
  readonly cancelled: boolean
  cancel(): void
}

// Structural subset of electron-updater's autoUpdater we depend on, so tests can inject a fake without
// pulling a real Electron runtime.
export interface MinimalAutoUpdater {
  // Consumed by the repository's NSIS patch; never a path or command string.
  openScienceUpdateOperation?: string
  readonly installerPath?: string | null
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  on(event: string, listener: (...args: unknown[]) => void): unknown
  checkForUpdates(): Promise<unknown>
  downloadUpdate(cancellationToken?: MinimalCancellationToken): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

export type UpdateInstallationHooks = {
  getStartupOptions?: () => RuntimeStartupOptions
  // Resolving 'legacy' defers to electron-updater's own quitAndInstall for uncertified channels.
  executeInstall?: (
    status: UpdateStatus,
    options: UpdateApplyOptions,
    windowsOperationId?: string
  ) => Promise<void | 'legacy'>
  prepareInstall?: (
    status: UpdateStatus,
    options: UpdateApplyOptions
  ) => Promise<Partial<UpdateStatus> | void>
  beforeInstallHandoff?: (status: UpdateStatus) => Promise<void>
  cancelInstall?: () => Promise<Partial<UpdateStatus>>
  recoverInstall?: () => Promise<Partial<UpdateStatus>>
  recheckInstall?: () => Promise<Partial<UpdateStatus>>
}
export type ElectronUpdaterDeps = UpdateInstallationHooks & {
  retryInstaller?: UpdateStatus
  macSparkle?: Pick<MacSparkleUpdate, 'select' | 'prepare' | 'isReady' | 'install' | 'artifact'>
  downloadPreference?: Promise<DownloadPreference | undefined>
  translate?: NativeTranslator
  prepareInstallHandoff?: () => Promise<WindowsUpdateHandoff>
  installationGuard?: (interactive: boolean, knownReadOnly?: boolean) => boolean
  updater?: MinimalAutoUpdater
  currentVersion?: string
  platform?: NodeJS.Platform
  arch?: string
  broadcast?: UpdateBroadcast
  // Factory for the per-download cancellation token; defaults to electron-updater's CancellationToken.
  // Injectable so tests can drive cancel() without the real class.
  createCancellationToken?: () => MinimalCancellationToken
  // CDN manifest the release notes are read from (same version.json the installer flow uses).
  // Injectable for tests; defaults to the public stable manifest.
  fetchImpl?: typeof fetch
  manifestUrl?: string
  // Pre-install backend-shutdown gate, fixed when the strategy is constructed.
  installGate?: InstallGate
  // Releases resources the install gate may have held when the installer handoff is aborted.
  releaseInstallHandoff?: () => void
  // Diagnostics sink for update lifecycle operations; defaults to a no-op so unit tests stay quiet.
  log?: Logger
  // Marks the app lifecycle handoff immediately before quitAndInstall. Injectable for tests.
  markUpdateShutdown?: () => () => void
  // True when an x64 process is running under Rosetta 2 on Apple Silicon; false when definitively not;
  // undefined when the probe could not determine it. Electron-updater detects this via
  // sysctl.proc_translated and selects the arm64 artifact, so we must match that to show the correct
  // pre-download size. When undefined, the strategy omits size rather than risking the wrong arch.
  isRosetta?: () => boolean | undefined
  showItemInFolder?: (path: string) => void
  inspectInstallerFile?: InspectInstallerFile
}

// Detects whether an x64 process is running under Rosetta 2 on Apple Silicon. Electron-updater's
// MacUpdater.filterFilesForArch uses the same sysctl key to pick the arm64 entry, so we must match
// it to show the correct pre-download size. Prefers Electron's app.runningUnderARM64Translation — a
// definitive boolean — when available; falls back to sysctl only when the Electron property is absent
// (e.g. test without Electron). Returns undefined only when the sysctl fallback is inconclusive.
const defaultIsRosetta = (): boolean | undefined => {
  try {
    // Electron's property is a definitive boolean — return it directly without falling through.
    if (typeof app?.runningUnderARM64Translation === 'boolean') {
      return app.runningUnderARM64Translation
    }
  } catch {
    // app not available (test without Electron)
  }
  try {
    const result = spawnSync('sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8' })
    const value = result.stdout?.trim()
    if (value === '1') return true
    if (value === '0') return false
  } catch {
    // sysctl failed — can't determine
  }
  return undefined
}

// Default broadcast pushes to every live window (mirrors service.ts). Never runs in unit tests, which
// inject their own broadcast.
const defaultBroadcast: UpdateBroadcast = (channel, payload) =>
  broadcastToRenderers(channel, payload)

// Coerce electron-updater's releaseNotes (string | {note}[] | null) to a plain string for the dialog.
const notesToString = (notes: unknown): string => {
  if (typeof notes === 'string') return notes
  if (Array.isArray(notes)) {
    return notes
      .map((n) =>
        n && typeof n === 'object' && 'note' in n ? String((n as { note: unknown }).note) : ''
      )
      .join('\n')
  }
  return ''
}

// A file entry in electron-updater's UpdateInfo.files array.
type UpdateFeedFile = { url?: string; size?: number; sha512?: string }

// The file extension electron-updater downloads for each platform (the auto-update artifact, not the
// CDN manifest's installer entry): ZIP on macOS, NSIS .exe on Windows. Linux package format is not available on this port, so omit its estimate.
const PLATFORM_ARTIFACT_EXT: Record<string, string> = {
  darwin: '.zip',
  win32: '.exe'
}

// Architecture tokens that appear in electron-updater artifact filenames for each platform.
const PLATFORM_ARCH_TOKENS: Record<string, string[]> = {
  darwin: ['arm64', 'x64'],
  win32: ['x64', 'arm64'],
  linux: ['x64', 'arm64']
}

// Extracts the auto-update artifact size from the updater feed's files list. Matches both the platform's
// expected extension AND the current architecture token (e.g. `-arm64` or `-x64` in the URL), because
// production feeds carry per-arch entries (macOS latest-mac.yml lists both arm64 and x64 ZIPs). When
// multiple files match (ambiguous), returns undefined rather than risking the wrong size.
const extractArtifactSize = (
  files: UpdateFeedFile[] | undefined,
  platform: NodeJS.Platform,
  arch: string,
  updater: MinimalAutoUpdater
): number | undefined => {
  if (!files || files.length === 0) return undefined
  const targetExt =
    platform === 'linux'
      ? updater instanceof DebUpdater
        ? '.deb'
        : updater instanceof AppImageUpdater
          ? '.AppImage'
          : undefined
      : PLATFORM_ARTIFACT_EXT[platform]
  if (!targetExt) return undefined
  if (platform === 'linux') {
    const matches = files.filter((file) => file.url?.endsWith(targetExt) && file.size != null)
    return matches.length === 1 ? matches[0].size : undefined
  }
  const archToken = PLATFORM_ARCH_TOKENS[platform]?.find((token) => arch.includes(token))
  if (archToken) {
    // Match both extension and arch token — the exact artifact electron-updater will download.
    const matches = files.filter(
      (f) => f.size != null && f.url?.endsWith(targetExt) && f.url?.includes(archToken)
    )
    if (matches.length === 1) return matches[0].size
    // Ambiguous (0 or 2+ matches) — don't risk showing the wrong size.
    if (matches.length > 1) return undefined
  }
  // No arch token to disambiguate (or no matching file): fall back to a single unambiguous extension match.
  const extMatches = files.filter((f) => f.size != null && f.url?.endsWith(targetExt))
  if (extMatches.length === 1) return extMatches[0].size
  // Still ambiguous or no extension match: try any file with a size, but only if there's exactly one.
  const sized = files.filter((f) => f.size != null)
  if (sized.length === 1) return sized[0].size
  return undefined
}

// In-place auto-update strategy: wraps electron-updater for true download + restart on win/linux and
// on signed stable macOS (Squirrel.Mac). Emits the same UpdateStatus shape as UpdateService, always
// stamped applyKind:'restart'. The desktop policy schedules eligible background downloads.
// Keep the SDK's automatic download and install-on-quit disabled so it cannot bypass that policy.
export class ElectronUpdaterStrategy implements UpdateStrategy {
  private readonly updater: MinimalAutoUpdater
  private readonly currentVersion: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly broadcast: UpdateBroadcast
  private readonly fetchImpl?: typeof fetch
  private readonly manifestUrl: string
  private readonly log: Logger
  private readonly createCancellationToken: () => MinimalCancellationToken
  // The token for the current download, held so cancel() can abort it. Cleared once download() settles.
  private downloadToken?: MinimalCancellationToken
  // Keep the actual transfer identity distinct from a retry waiting for it to drain. Retain the
  // cancelled token after settlement so queued SDK events cannot resurrect a cancelled operation.
  private transferToken?: MinimalCancellationToken
  private downloadedForNextLaunch?: UpdateStatus
  // The current download()'s lifecycle promise, resolved only after the underlying downloadUpdate has
  // fully settled. A retry awaits this so it never reuses electron-updater's still-live downloadPromise
  // (which ignores a fresh token — see AppUpdater.downloadUpdate) or races an aborted download's cleanup.
  private downloadLifecycle?: Promise<void>
  // Monotonic id per started download; the finally only clears downloadLifecycle when it is still the
  // latest, so an older (drained) download can't clear a newer one's lifecycle.
  private downloadGeneration = 0
  private downloadOperation?: DiagnosticOperation
  // In-flight check() promise. Overlapping check()/download() await this instead of returning a
  // snapshot taken after `update-available` but before notes hydration finishes.
  private checkLifecycle?: Promise<UpdateStatus>
  private readyCheckStatus?: UpdateStatus
  private readyCheckError?: unknown
  private status: UpdateStatus
  private applying = false
  private cancelledDownloadVersion?: string
  private installerStarted = false
  private pendingInstallRollback?: () => void
  // Pre-install backend-shutdown gate, owned immutably for the strategy lifetime.
  private readOnlyInstallerFailure = false
  private readonly installationGuard: (interactive: boolean, knownReadOnly?: boolean) => boolean
  private readonly installGate?: InstallGate
  private readonly releaseInstallHandoff: () => void
  private readonly markUpdateShutdown: () => () => void
  private readonly prepareInstallHandoff?: () => Promise<WindowsUpdateHandoff>
  private updateHandoff?: WindowsUpdateHandoff
  private readonly showItemInFolder: (path: string) => void
  private readonly inspectInstallerFile: InspectInstallerFile
  private confirmedInstaller?: ConfirmedInstaller
  private installerInvalidated = false

  constructor(deps: ElectronUpdaterDeps = {}) {
    this.updater = deps.updater ?? (autoUpdater as unknown as MinimalAutoUpdater)
    this.currentVersion = deps.currentVersion ?? app?.getVersion?.() ?? '0.0.0'
    this.platform = deps.platform ?? process.platform
    // Resolve the effective arch: an x64 app under Rosetta on Apple Silicon downloads the arm64
    // artifact (electron-updater does the same), so promote x64 → arm64 to match the correct size.
    const rawArch = deps.arch ?? process.arch
    let arch = rawArch
    if (this.platform === 'darwin' && rawArch === 'x64') {
      const rosetta = (deps.isRosetta ?? defaultIsRosetta)()
      if (rosetta === true) {
        arch = 'arm64'
      } else if (rosetta === undefined) {
        // Can't determine Rosetta status — electron-updater might still pick arm64. Blank the arch
        // token so extractArtifactSize sees a multi-arch feed as ambiguous and omits the size.
        arch = ''
      }
    }
    this.macSparkle = this.platform === 'darwin' && arch === rawArch ? deps.macSparkle : undefined
    this.arch = arch
    this.broadcast = deps.broadcast ?? defaultBroadcast
    this.fetchImpl = deps.fetchImpl
    this.manifestUrl = deps.manifestUrl ?? APP.update.manifestUrl
    this.log = deps.log ?? NOOP_LOGGER
    this.showItemInFolder = deps.showItemInFolder ?? ((path) => shell.showItemInFolder(path))
    this.inspectInstallerFile = deps.inspectInstallerFile ?? inspectInstallerFile
    this.createCancellationToken = deps.createCancellationToken ?? (() => new CancellationToken())
    this.installationGuard = deps.installationGuard ?? createMacInstallationGuard()
    this.installationHooks = deps
    this.installGate = deps.installGate
    this.releaseInstallHandoff = deps.releaseInstallHandoff ?? (() => undefined)
    this.markUpdateShutdown =
      deps.markUpdateShutdown ?? (() => markApplicationShutdownTrigger('update'))
    this.prepareInstallHandoff =
      deps.prepareInstallHandoff ??
      (this.platform === 'win32' && !deps.updater && app.isPackaged
        ? async () => {
            const installerPath = this.status.retryInstallation
              ? this.status.localPath
              : this.updater.installerPath
            if (!installerPath) throw new Error('Downloaded installer path is unavailable')
            const startupOptions = deps.getStartupOptions?.()
            if (!startupOptions) throw new Error('Update startup configuration is unavailable')
            return prepareWindowsUpdateHandoff(app.getPath('appData'), {
              installerPath,
              applicationPath: process.execPath,
              profilePath: app.getPath('userData'),
              targetVersion: this.status.latest ?? '',
              startupOptions
            })
          }
        : undefined)
    this.status = { state: 'idle', current: this.currentVersion, applyKind: 'restart' }
    this.preferenceLoaded = deps.downloadPreference?.then((preference) => {
      if (preference) {
        this.downloadPreference = preference
        this.publishDownloadPreference()
      }
    })

    this.updater.autoDownload = false
    this.updater.autoInstallOnAppQuit = false
    this.subscribe()
    if (deps.retryInstaller) this.publishDownloadedInstaller(deps.retryInstaller)
  }

  private readonly macSparkle?: ElectronUpdaterDeps['macSparkle']
  private patchDownload?: AbortController
  private patchReadyVersion?: string
  private readonly installationHooks: UpdateInstallationHooks
  private downloadPreference?: DownloadPreference
  private readonly preferenceLoaded?: Promise<void>

  private subscribe(): void {
    this.updater.on('checking-for-update', () => {
      if (this.readyCheckStatus && this.status === this.readyCheckStatus) return
      this.setStatus({ state: 'checking' })
    })
    this.updater.on('update-available', (info) => {
      const i = info as { version?: string; releaseNotes?: unknown; files?: UpdateFeedFile[] }
      const readyStatus = this.readyCheckStatus
      const wasPatch = !!readyStatus && this.macSparkle?.isReady(readyStatus.latest)
      if (
        i.version &&
        (!readyStatus?.latest ||
          i.version === readyStatus.latest ||
          isNewer(i.version, readyStatus.latest))
      )
        this.macSparkle?.select(this.currentVersion, i.version, i.files ?? [])
      const artifactChanged =
        (wasPatch && i.version === readyStatus?.latest && !this.macSparkle?.isReady(i.version)) ||
        (readyStatus &&
          readyStatus.latest === i.version &&
          readyStatus.artifactSha512 &&
          i.files?.some((file) => file.sha512) &&
          !i.files.some((file) => file.sha512 === readyStatus.artifactSha512))
      if (
        readyStatus &&
        this.status === readyStatus &&
        artifactChanged &&
        readyStatus.recovery &&
        withoutMissingInstaller(readyStatus).state !== 'available'
      ) {
        this.confirmedInstaller = undefined
        this.installerInvalidated = true
        this.setStatus(withoutMissingInstaller(readyStatus, true))
        // Continue protecting this recovery snapshot if the provider emits another event or rejects
        // after announcing the changed artifact. Only the existing recovery flow may release it.
        this.readyCheckStatus = this.status
        return
      }
      if (
        readyStatus &&
        this.status === readyStatus &&
        (!i.version || !isNewer(i.version, readyStatus.latest ?? this.currentVersion)) &&
        !artifactChanged
      ) {
        return
      }
      this.patchReadyVersion = undefined
      const totalBytes =
        this.macSparkle?.artifact?.patchSize ??
        extractArtifactSize(i.files, this.platform, this.arch, this.updater)
      this.setStatus({
        state: 'available',
        latest: i.version,
        notes: notesToString(i.releaseNotes),
        ...(totalBytes != null ? { totalBytes } : {})
      })
      // electron-updater's *.yml feed carries no release notes, so the dialog would only get a
      // GitHub link. Hydrate the notes from the CDN manifest (the same version.json the installer
      // flow reads) so the "What's new" section renders in-app.
      if (i.version) void this.hydrateNotes(i.version)
    })
    this.updater.on('update-not-available', (info) => {
      if (this.readyCheckStatus && this.status === this.readyCheckStatus) return
      const i = info as { version?: string }
      this.setStatus({ state: 'up-to-date', latest: i.version })
    })
    this.updater.on('download-progress', (p) => {
      if (
        !this.transferToken ||
        this.transferToken.cancelled ||
        this.status.state !== 'downloading'
      )
        return
      const info = p as {
        percent?: number
        transferred?: number
        total?: number
        bytesPerSecond?: number
      }
      const percent = Math.round(info.percent ?? 0)
      const transferred = info.transferred ?? this.status.downloadedBytes ?? 0
      // Preserve the known artifact size when the event lacks a usable total, so a progress
      // event omitting it can't clobber the size extracted at check time with 0.
      const total = info.total || this.status.totalBytes || 0
      // electron-updater handles its own retries internally, so downloads only ever surface as the
      // 'downloading' phase with attempt 0; its native bytesPerSecond feeds the shared speed display.
      this.broadcast('update:progress', {
        phase: 'downloading',
        percent,
        transferred,
        total,
        bytesPerSecond: info.bytesPerSecond ?? 0,
        attempt: 0
      })
      this.setStatus({
        ...this.status,
        state: 'downloading',
        progress: percent,
        downloadedBytes: transferred,
        totalBytes: total
      })
    })
    this.updater.on('update-downloaded', (info) => {
      if (
        !this.transferToken ||
        this.transferToken.cancelled ||
        this.status.state !== 'downloading'
      )
        return
      const downloaded = info as
        | {
            version?: string
            downloadedFile?: string
            files?: Array<{ url?: string; sha512?: string }>
          }
        | undefined
      // A late SDK event from a superseded release cannot confirm the current artifact.
      if (downloaded?.version && this.status.latest && downloaded.version !== this.status.latest)
        return
      const extension = downloaded?.downloadedFile?.split('.').pop()?.toLowerCase()
      const candidates =
        downloaded?.files?.filter((file) =>
          file.url?.split('?')[0].toLowerCase().endsWith(`.${extension}`)
        ) ?? []
      const selected =
        candidates.length === 1
          ? candidates[0]
          : candidates.find(
              (file) =>
                file.url?.split('?')[0].split('/').pop() ===
                basename(downloaded?.downloadedFile ?? '')
            )
      const readyStatus: UpdateStatus = {
        ...this.status,
        state: 'ready',
        progress: 100,
        artifactSha512: selected?.sha512,
        localPath: (info as { downloadedFile?: string } | undefined)?.downloadedFile
      }
      this.patchReadyVersion = undefined
      delete readyStatus.installerMissing
      delete readyStatus.backgroundDownload
      if (this.downloadPreference?.enabled && this.downloadPreference.stageForNextLaunch) {
        this.downloadedForNextLaunch = readyStatus
      } else {
        this.publishDownloadedInstaller(readyStatus)
      }
    })
    this.updater.on('error', (err) => {
      if (this.applying && !this.installerStarted) return
      if (
        this.transferToken?.cancelled &&
        !this.installerStarted &&
        !this.checkLifecycle &&
        this.status.state !== 'checking'
      )
        return
      if (this.readyCheckStatus && this.status === this.readyCheckStatus) {
        this.readyCheckError = err
        return
      }
      if (this.installerStarted) {
        this.pendingInstallRollback?.()
        this.pendingInstallRollback = undefined
        this.releaseAbortedInstallHandoff()
        const operation = startDiagnosticOperation(this.log, {
          operation: 'update-installer',
          fields: { strategy: 'in-place' }
        })
        operation.phase('handoff')
        operation.fail(err, { result: 'error' })
      }
      this.readOnlyInstallerFailure ||= isMacReadOnlyUpdaterError(err, this.platform)
      this.applying = false
      this.installerStarted = false
      this.setStatus({
        ...this.status,
        state: 'error',
        error: isMacReadOnlyUpdaterError(err, this.platform)
          ? UPDATE_INSTALLATION_REQUIRED
          : err instanceof Error
            ? err.message
            : 'Update error'
      })
    })
  }

  private releaseAbortedInstallHandoff(): void {
    const progress = this.updateHandoff
    this.updateHandoff = undefined
    this.updater.openScienceUpdateOperation = undefined
    try {
      progress?.cancel()
    } catch (error) {
      this.log.warn('update handoff cancellation failed', error)
    }
    try {
      this.releaseInstallHandoff()
    } catch (error) {
      this.log.warn('update install handoff cleanup failed', error)
    }
  }

  // Always re-stamps current + applyKind so every broadcast status is self-consistent regardless of
  // which event produced it.
  publishLifecycleStatus(status: Partial<UpdateStatus>): void {
    this.setStatus({ ...this.status, ...status, state: this.status.state })
  }

  private setStatus(partial: Partial<UpdateStatus>): void {
    if (this.applying && partial.state !== 'applying') return
    this.status = {
      ...partial,
      ...(this.downloadPreference ? { automaticDownloads: this.downloadPreference.enabled } : {}),
      state: partial.state ?? this.status.state,
      current: this.currentVersion,
      applyKind: 'restart'
    }
    if (this.installerInvalidated && this.status.state === 'ready' && !this.status.localPath)
      this.status = withoutMissingInstaller(this.status)
    if (this.confirmedInstaller && !installerMatchesStatus(this.confirmedInstaller, this.status))
      this.confirmedInstaller = undefined
    this.broadcast('update:status', this.status)
  }

  private publishDownloadedInstaller(status: UpdateStatus): void {
    this.installerInvalidated = false
    this.confirmedInstaller = confirmInstaller(status, this.platform, this.inspectInstallerFile)
    this.setStatus(status)
  }

  private async finishNextLaunchPreparation(token: MinimalCancellationToken): Promise<void> {
    const downloaded = this.downloadedForNextLaunch
    this.downloadedForNextLaunch = undefined
    if (!downloaded || token.cancelled || this.status.state !== 'downloading') return
    const isCurrent = (): boolean =>
      !token.cancelled &&
      this.status.state === 'downloading' &&
      this.status.latest === downloaded.latest
    await this.downloadPreference?.stageForNextLaunch?.(downloaded, isCurrent)
    if (isCurrent()) {
      this.publishDownloadedInstaller({
        ...this.status,
        state: 'ready',
        progress: 100,
        localPath: downloaded.localPath,
        artifactSha512: downloaded.artifactSha512,
        backgroundDownload: undefined,
        installerMissing: undefined
      })
    }
  }

  private blockForInstallation(interactive: boolean): boolean {
    if (!this.installationGuard(interactive, this.readOnlyInstallerFailure)) return false
    this.setStatus({ ...this.status, state: 'error', error: UPDATE_INSTALLATION_REQUIRED })
    this.log.warn('update requires installation', { reason: 'read-only-volume' })
    return true
  }

  getStatus(): UpdateStatus {
    return this.status
  }

  private async inspectCurrentInstaller(): ReturnType<typeof inspectConfirmedInstaller> {
    const artifact = this.confirmedInstaller
    const result = await inspectConfirmedInstaller(
      artifact,
      this.inspectInstallerFile,
      (value) => this.confirmedInstaller === value && installerMatchesStatus(value, this.status)
    )
    if (result.kind === 'missing' && this.confirmedInstaller === artifact) {
      this.confirmedInstaller = undefined
      this.installerInvalidated = true
      this.setStatus(
        withoutMissingInstaller(
          this.status,
          this.applying || this.installerStarted || Boolean(this.recoveryAction)
        )
      )
    }
    return result
  }

  async getInstaller(): Promise<UpdateInstaller | null> {
    const result = await this.inspectCurrentInstaller()
    return result.kind === 'ready' &&
      this.confirmedInstaller === result.artifact &&
      installerMatchesStatus(result.artifact, this.status)
      ? result.installer
      : null
  }

  async revealInstaller(): Promise<UpdateInstallerRevealResult> {
    const result = await this.inspectCurrentInstaller()
    if (result.kind !== 'ready') return result.kind
    if (
      this.confirmedInstaller !== result.artifact ||
      !installerMatchesStatus(result.artifact, this.status)
    )
      return 'unavailable'
    try {
      this.showItemInFolder(result.path)
      return 'revealed'
    } catch {
      return 'unavailable'
    }
  }

  // Fetch the CDN manifest and, when it matches the offered update and actually carries notes,
  // merge them into the current status. Any failure (network, parse, version drift) leaves the
  // GitHub-link fallback in place — notes are best-effort and never block the update.
  private async hydrateNotes(version: string): Promise<void> {
    try {
      const manifest = await fetchManifest(this.manifestUrl, this.fetchImpl)
      if (
        manifest.version === version &&
        (manifest.notes || manifest.localizedNotes) &&
        this.status.latest === version
      ) {
        this.setStatus({
          ...this.status,
          notes: manifest.notes || this.status.notes,
          localizedNotes: manifest.localizedNotes
        })
      }
    } catch {
      // Keep the fallback that links out to the GitHub release.
    }
  }

  async check(): Promise<UpdateStatus> {
    // Keep provider checks mutually exclusive with downloads. A ready update may still be refreshed,
    // but its events are reconciled against the downloaded version by the subscribers above.
    if (this.applying || this.downloadLifecycle) {
      return this.status
    }
    if (this.checkLifecycle) return this.checkLifecycle

    this.transferToken = undefined
    const readyStatus = this.status.state === 'ready' ? this.status : undefined
    const operation = startDiagnosticOperation(this.log, {
      operation: 'update-check',
      fields: { strategy: 'in-place' }
    })
    this.readyCheckStatus = readyStatus
    this.readyCheckError = undefined
    const lifecycle = (async () => {
      try {
        operation.phase('query-provider')
        let providerFailure: unknown
        try {
          await this.updater.checkForUpdates()
        } catch (error) {
          providerFailure = error
          if (!this.readyCheckStatus || this.status !== this.readyCheckStatus) {
            this.setStatus({
              state: 'error',
              error: error instanceof Error ? error.message : 'Update check failed'
            })
          }
        }
        providerFailure ??= this.readyCheckError
        if (providerFailure) {
          operation.fail(providerFailure, { result: 'error' })
        } else if (this.status.state === 'error') {
          operation.fail(new Error('Updater check failed'), { result: 'error' })
        } else {
          operation.complete({ result: this.status.state })
        }
        return this.status
      } finally {
        this.readyCheckStatus = undefined
        this.readyCheckError = undefined
      }
    })()
    this.checkLifecycle = lifecycle
    try {
      return await lifecycle
    } finally {
      if (isCurrentInFlight(this.checkLifecycle, lifecycle)) this.checkLifecycle = undefined
    }
  }

  private publishDownloadPreference(): void {
    const checkingReadyArtifact = this.readyCheckStatus === this.status
    this.setStatus(this.status)
    if (checkingReadyArtifact) this.readyCheckStatus = this.status
  }

  async setAutomaticDownloads(enabled: boolean): Promise<UpdateStatus> {
    const preference = this.downloadPreference
    if (!preference || typeof enabled !== 'boolean')
      throw new Error('Unsupported download preference')
    preference.setEnabled(enabled)
    if (!enabled && this.status.state === 'downloading' && this.status.backgroundDownload) {
      return this.cancel()
    }
    this.publishDownloadPreference()
    return this.status
  }

  getBackgroundDownloadOffer(): UpdateStatus | undefined {
    if (
      this.downloadPreference?.enabled &&
      !this.checkLifecycle &&
      !this.downloadLifecycle &&
      this.status.state === 'available' &&
      this.status.latest !== this.cancelledDownloadVersion
    )
      return this.status
    return undefined
  }

  async downloadInBackground(version: string): Promise<UpdateStatus> {
    if (this.getBackgroundDownloadOffer()?.latest !== version) return this.status
    return this.startDownload({ nonInteractive: true }, true)
  }

  download(options: UpdateDownloadOptions = {}): Promise<UpdateStatus> {
    return this.startDownload(options, false)
  }

  private async startDownload(
    options: UpdateDownloadOptions,
    background: boolean,
    usePatch = true
  ): Promise<UpdateStatus> {
    // An active download is in flight; ignore repeat clicks / concurrent renderers. Starting a second
    // would overwrite downloadToken and orphan the first (cancel() could no longer stop it). This guard
    // and the token claim below are synchronous so a racing download()/cancel() sees a consistent slot.
    if (this.applying || this.downloadToken) return this.status
    // The startup scheduler and notes hydration keep check() in flight after `update-available` has
    // already marked the status `available`. Returning that snapshot dropped RPC/UI download requests,
    // including the Windows upgrade-smoke harness talking to 0.18.0+. Wait for the check, then start.
    if (this.checkLifecycle) {
      // A waiting download is cancellable before the provider check releases its status.
      const waitingToken = this.createCancellationToken()
      this.downloadToken = waitingToken
      try {
        await this.checkLifecycle
        if (waitingToken.cancelled) return this.status
      } finally {
        if (this.downloadToken === waitingToken) this.downloadToken = undefined
      }
    }
    if (this.applying || this.downloadToken) return this.status
    if (!canStartUpdateDownload(this.status)) return this.status
    if (this.blockForInstallation(!options.nonInteractive)) return this.status

    const operation = startDiagnosticOperation(this.log, {
      operation: 'update-download',
      fields: { strategy: 'in-place' }
    })
    this.downloadOperation = operation

    // A just-cancelled download may still be settling: cancel() returns before electron-updater's
    // underlying downloadPromise rejects. downloadUpdate() reuses that live promise and ignores a fresh
    // token while it exists (see AppUpdater.downloadUpdate), so a retry must first drain it. Capture it
    // and await it INSIDE the new lifecycle — awaiting here (before claiming the token) would defer a
    // microtask and let a concurrent download() slip past the guard.
    const previous = this.downloadLifecycle
    const generation = ++this.downloadGeneration
    const token = this.createCancellationToken()
    this.downloadToken = token
    this.setStatus({
      ...this.status,
      state: 'downloading',
      backgroundDownload: background || undefined,
      progress: 0,
      downloadedBytes: 0,
      downloadProgress: undefined,
      error: undefined,
      blockedBy: undefined
    })

    const lifecycle = (async () => {
      try {
        // Let the prior cancelled download's promise clear (and its cleanup finish) before starting.
        // Swallow its outcome — it is owned by its own lifecycle.
        if (previous) {
          operation.phase('wait-for-previous')
          await previous.catch(() => {})
        }
        // A cancel() during the drain means never start this download.
        if (token.cancelled) return
        const artifact = this.macSparkle?.artifact
        if (usePatch && this.macSparkle && artifact) {
          const cancellation = new AbortController()
          this.patchDownload = cancellation
          try {
            const prepared = await this.macSparkle.prepare(
              this.status.latest,
              cancellation.signal,
              (bytes) => {
                if (!token.cancelled)
                  this.setStatus({
                    ...this.status,
                    progress: Math.floor((bytes * 100) / artifact.patchSize),
                    downloadedBytes: bytes
                  })
              }
            )
            if (token.cancelled) return
            if (prepared) {
              this.patchReadyVersion = this.status.latest
              this.installerInvalidated = false
              const ready: UpdateStatus = {
                ...this.status,
                state: 'ready',
                progress: 100,
                localPath: prepared,
                installerMissing: undefined,
                backgroundDownload: undefined,
                totalBytes: artifact.patchSize,
                downloadedBytes: artifact.patchSize,
                artifactSha512: artifact.zipSha512
              }
              this.confirmedInstaller = confirmInstaller(ready, 'darwin', this.inspectInstallerFile)
              this.setStatus(ready)
              operation.complete({ result: 'sparkle-patch' })
              return
            }
          } catch (error) {
            if (token.cancelled) return
            this.log.warn('macOS patch unavailable; downloading ZIP', { error: String(error) })
          } finally {
            if (this.patchDownload === cancellation) this.patchDownload = undefined
          }
          this.setStatus({
            ...this.status,
            totalBytes: artifact.zipSize,
            progress: 0,
            downloadedBytes: 0
          })
        }
        if (this.installerInvalidated) {
          // The SDK's same-process cache shortcut checks existence only. Discard its invalidated
          // receipt through its own cleanup before another transfer may emit a completed artifact.
          this.transferToken = undefined
          operation.phase('reset-invalidated-cache')
          const helper = Reflect.get(this.updater, 'downloadedUpdateHelper') as
            { clear?: () => Promise<void> } | undefined
          if (typeof helper?.clear !== 'function')
            throw new Error('The installer is missing or has changed. Download the update again.')
          await helper.clear()
          if (token.cancelled) return
        }
        operation.phase('transfer')
        if (this.platform === 'win32' && !this.downloadPreference && this.preferenceLoaded) {
          await this.preferenceLoaded
          if (token.cancelled) return
        }
        this.transferToken = token
        this.downloadedForNextLaunch = undefined
        await this.updater.downloadUpdate(token)
        await this.finishNextLaunchPreparation(token)
        if (token.cancelled) return
        if (this.status.state === 'error') {
          operation.fail(new Error('Updater download failed'), { result: 'error' })
        } else {
          operation.complete({ result: this.status.state })
        }
      } catch (error) {
        // A user cancel rejects downloadUpdate too; don't surface it as an error. cancel() has already
        // reset the status to 'available', so leave it untouched here. Caught so the lifecycle never
        // rejects and can't poison the next download()'s drain.
        if (!token.cancelled) {
          this.setStatus({
            ...this.status,
            state: 'error',
            error: error instanceof Error ? error.message : 'Download failed'
          })
          operation.fail(error, { result: 'error' })
        }
      } finally {
        if (this.downloadToken === token) this.downloadToken = undefined
        if (this.downloadOperation === operation) this.downloadOperation = undefined
      }
    })()
    this.downloadLifecycle = lifecycle
    try {
      await lifecycle
    } finally {
      if (this.downloadGeneration === generation) this.downloadLifecycle = undefined
    }
    return this.status
  }

  // Aborts the in-flight electron-updater download by cancelling its token and resets the status to
  // 'available' so the UI leaves the downloading state. Does not clear downloadLifecycle: the next
  // download() awaits it so it never reuses the still-settling (cancelled) downloadPromise. No-op when
  // nothing is downloading.
  async cancel(): Promise<UpdateStatus> {
    if (this.installerStarted || this.status.recovery?.canCancel === false) return this.status
    if (
      this.installationHooks.cancelInstall &&
      (this.applying || this.recoveryAction || this.status.recovery || this.status.cliConfirmation)
    ) {
      if (this.cancellationAction) return this.cancellationAction
      // Invoke cancellation now so it can abort a read-only recheck; publishing its result waits
      // for the older status writer to settle, preventing late checks from reviving stale state.
      const previous = this.recoveryAction
      const cancellation = this.installationHooks.cancelInstall()
      const settled = cancellation.then(
        (result) => ({ result }),
        (error) => ({ error })
      )
      const action = (async () => {
        await previous
        const outcome = await settled
        this.applying = false
        if ('error' in outcome) this.setLifecycleFailure(outcome.error)
        else this.setStatus({ ...this.status, state: 'ready', ...outcome.result })
        return this.status
      })()
      this.cancellationAction = action
      try {
        return await action
      } finally {
        if (this.cancellationAction === action) this.cancellationAction = undefined
      }
    }
    if (this.applying) return this.status
    this.patchDownload?.abort()
    this.downloadToken?.cancel()
    this.downloadToken = undefined
    if (this.status.state === 'downloading') {
      this.cancelledDownloadVersion = this.status.latest
      this.setStatus(toAvailableUpdateStatus(this.status))
    }
    this.downloadOperation?.cancel({ reason: 'user' })
    return this.status
  }

  private recoveryAction: Promise<UpdateStatus> | undefined
  private cancellationAction: Promise<UpdateStatus> | undefined

  private setLifecycleFailure(error: unknown): void {
    this.setStatus({
      ...this.status,
      state: 'ready',
      error: error instanceof Error ? error.message : 'Installation recovery failed.',
      reason: error instanceof UpdateLifecycleError ? error.reason : 'install-failed',
      ...(error instanceof UpdateLifecycleError && error.recovery
        ? { recovery: error.recovery }
        : {})
    })
  }

  private failInstallationOperation(operation: DiagnosticOperation, error: unknown): void {
    this.applying = false
    const recovery = error instanceof UpdateLifecycleError ? error.recovery : undefined
    operation.fail(error, {
      result: 'error',
      reason: error instanceof UpdateLifecycleError ? error.reason : 'install-failed',
      detail: recovery?.detail,
      blockingProcesses: recovery?.blockingProcesses
        ?.map((entry) => (entry.name ? `${entry.pid}:${entry.name}` : String(entry.pid)))
        .join(',')
    })
    this.setLifecycleFailure(error)
  }

  private async runRecoveryAction(
    action: () => Promise<Partial<UpdateStatus>>
  ): Promise<UpdateStatus> {
    if (this.recoveryAction) return this.recoveryAction
    const pending = (async () => {
      try {
        const result = await action()
        this.applying = false
        this.setStatus({ ...this.status, state: 'ready', ...result })
      } catch (error) {
        this.applying = false
        this.setLifecycleFailure(error)
      }
      return this.status
    })()
    this.recoveryAction = pending
    try {
      return await pending
    } finally {
      this.recoveryAction = undefined
    }
  }

  async recheck(): Promise<UpdateStatus> {
    if (this.applying || this.installerStarted || !this.installationHooks.recheckInstall)
      return this.status
    return this.runRecoveryAction(this.installationHooks.recheckInstall)
  }

  async recover(): Promise<UpdateStatus> {
    if (this.applying || !this.installationHooks.recoverInstall) return this.status
    return this.runRecoveryAction(this.installationHooks.recoverInstall)
  }

  // Triggered by the user's "Restart to update" click once the download is ready. On Windows,
  // NSIS owns the visible installation progress after Electron releases its files. Updated installs
  // skip setup/finish pages and relaunch automatically; headless callers can still install silently.
  async apply(options: UpdateApplyOptions = {}): Promise<UpdateStatus> {
    // Ignore stale/out-of-order renderer calls until electron-updater reports a completed download,
    // then claim the update synchronously so repeat clicks or concurrent renderers cannot start a
    // second teardown/install. The broadcast also gives the renderer immediate feedback during the
    // shutdown gate, which can take up to 15 seconds on Windows.
    if (this.status.state !== 'ready' || this.applying || this.installerInvalidated)
      return this.status
    if (this.blockForInstallation(options.relaunch !== false)) return this.status
    this.applying = true
    this.installerStarted = false
    this.setStatus({
      ...this.status,
      state: 'applying',
      error: undefined,
      reason: undefined,
      outcome: undefined,
      canForce: undefined,
      blockedBy: undefined,
      blockedTasks: undefined,
      legacyShellRecovery: undefined
    })

    const operation = startDiagnosticOperation(this.log, {
      operation: 'update-apply',
      fields: { strategy: 'in-place' }
    })

    try {
      const preparation = this.installationHooks.prepareInstall
        ? await this.installationHooks.prepareInstall(this.status, options)
        : undefined
      if (preparation) {
        this.applying = false
        this.setStatus({ ...this.status, state: 'ready', ...preparation })
        return this.status
      }
    } catch (error) {
      this.failInstallationOperation(operation, error)
      return this.status
    }
    if (!this.applying) return this.status

    if (this.stopInvalidatedInstall()) return this.status

    // Persist the next profile before stopping the backend. A failed write must leave the current
    // application usable; NSIS alone owns the subsequent installation UI.
    if (options.relaunch !== false && this.prepareInstallHandoff) {
      try {
        this.updateHandoff = await this.prepareInstallHandoff()
        if (!this.applying) {
          this.releaseAbortedInstallHandoff()
          return this.status
        }
      } catch (error) {
        this.releaseAbortedInstallHandoff()
        this.applying = false
        this.setStatus({
          ...this.status,
          state: 'error',
          reason: 'install-failed',
          error: error instanceof Error ? error.message : 'Could not prepare update handoff.'
        })
        operation.fail(error, { result: 'error' })
        return this.status
      }
    }

    // Stop the agent, Reviewer, and notebook process trees BEFORE handing off to the installer. Its
    // uninstall step deletes the running app's files, and on Windows an executable/DLL still mapped by
    // a background child (agent CLI, python kernel, conda) is locked — the classic "Failed to uninstall
    // old application files" error. If the teardown is degraded (budget elapsed, or taskkill fell back
    // and may have left grandchildren), refuse the install rather than fail mid-uninstall: the gate is
    // non-latching, so the app stays usable and the user can retry (fewer live processes next time).
    if (this.installGate) {
      operation.phase('install-gate')
      let readiness: Awaited<ReturnType<InstallGate>>
      try {
        readiness = await this.installGate({
          force: options.force,
          ...(options.legacyShellRecoveryToken
            ? { legacyShellRecoveryToken: options.legacyShellRecoveryToken }
            : {})
        })
      } catch (error) {
        this.releaseAbortedInstallHandoff()
        this.log.error('update install gate failed', error)
        this.applying = false
        this.setStatus({
          ...this.status,
          state: 'ready',
          error:
            error instanceof Error
              ? error.message
              : 'Could not stop background processes before updating.',
          reason: error instanceof UpdateLifecycleError ? error.reason : 'runtime-stop-timeout',
          ...(error instanceof UpdateLifecycleError && error.recovery
            ? { recovery: error.recovery }
            : {})
        })
        operation.fail(error, { result: 'error' })
        return this.status
      }
      if (!this.applying) {
        this.releaseAbortedInstallHandoff()
        operation.cancel({ reason: 'apply-interrupted' })
        return this.status
      }
      if ((!readiness.completed || !readiness.reaped) && !readiness.runtimeStopped) {
        this.releaseAbortedInstallHandoff()
        this.log.error('update install gate refused: backend teardown degraded', readiness)
        this.applying = false
        this.setStatus({
          ...this.status,
          state: 'ready',
          reason:
            readiness.reason ??
            (readiness.blockedBy?.length ? 'active-work' : 'runtime-stop-unclean'),
          recovery: readiness.recovery,
          error:
            readiness.blockedBy?.length === 1 && readiness.blockedBy[0] === 'delegated'
              ? 'Subagents are still running. Return to their tasks and stop them before restarting to update.'
              : readiness.blockedBy?.length === 1 && readiness.blockedBy[0] === 'settings-install'
                ? 'An Agent Runtime is still installing. Wait for it to finish before restarting to update.'
                : readiness.blockedBy?.length
                  ? 'Research work is still running. Stop it before restarting to update.'
                  : 'Could not fully stop background processes before updating. Please try again.',
          ...(readiness.blockedBy ? { blockedBy: readiness.blockedBy } : {}),
          blockedTasks: readiness.blockedTasks,
          canForce: readiness.canForce === true,
          ...(readiness.legacyShellRecovery
            ? { legacyShellRecovery: readiness.legacyShellRecovery }
            : {})
        })
        operation.fail(new Error('Install gate refused'), {
          reason: 'install-gate-refused',
          gateCompleted: readiness.completed,
          processTreesReaped: readiness.reaped,
          ...(readiness.blockedBy ? { blockedBy: readiness.blockedBy.join(',') } : {})
        })
        return this.status
      }
      this.log.info('update install gate cleared; proceeding to quitAndInstall')
    }

    if (this.stopInvalidatedInstall()) return this.status

    try {
      await this.installationHooks.beforeInstallHandoff?.(this.status)
    } catch (error) {
      this.releaseAbortedInstallHandoff()
      this.failInstallationOperation(operation, error)
      return this.status
    }
    if (!this.applying) return this.status
    if (this.stopInvalidatedInstall()) return this.status
    operation.phase('install')
    const rollbackTrigger = this.markUpdateShutdown()
    this.pendingInstallRollback = rollbackTrigger
    this.installerStarted = true
    const patchVersion = this.patchReadyVersion
    try {
      if (patchVersion && this.macSparkle) {
        await this.macSparkle.install(
          patchVersion,
          () => this.applying && this.patchReadyVersion === patchVersion
        )
        try {
          if (options.relaunch !== false) app.relaunch()
        } catch (error) {
          this.log.warn('Could not schedule relaunch after macOS replacement', {
            error: String(error)
          })
        }
        app.quit()
        operation.complete({ result: 'sparkle-handoff' })
        return this.status
      }
      // A supervised installer can exit the application before this hook returns.
      this.updateHandoff?.handoff()
      const executed = await this.installationHooks.executeInstall?.(
        this.status,
        options,
        this.updateHandoff?.operationId
      )
      if (!this.installationHooks.executeInstall || executed === 'legacy') {
        this.updater.openScienceUpdateOperation = this.updateHandoff?.operationId
        this.updater.quitAndInstall(
          this.platform !== 'win32' || options.relaunch === false,
          options.relaunch ?? true
        )
      }
    } catch (error) {
      rollbackTrigger()
      this.pendingInstallRollback = undefined
      this.releaseAbortedInstallHandoff()
      if (patchVersion && this.installationHooks.recoverInstall) {
        operation.fail(error, { result: 'sparkle-handoff-failed' })
        this.log.warn('macOS patch handoff failed; restoring service before ZIP fallback', {
          error: String(error)
        })
        try {
          const recovered = await this.installationHooks.recoverInstall()
          this.applying = false
          this.installerStarted = false
          if (recovered.recovery) {
            this.setStatus({ ...this.status, state: 'ready', ...recovered })
            return this.status
          }
        } catch (recoveryError) {
          this.applying = false
          this.installerStarted = false
          this.setLifecycleFailure(recoveryError)
          return this.status
        }
        if (error instanceof UpdateLifecycleError && error.reason === 'installation-busy') {
          this.setLifecycleFailure(error)
          return this.status
        }
        this.patchReadyVersion = undefined
        this.setStatus(toAvailableUpdateStatus(this.status))
        const downloaded = await this.startDownload({ nonInteractive: true }, false, false)
        if (
          downloaded.state === 'ready' &&
          downloaded.localPath &&
          downloaded.latest === patchVersion
        )
          return this.apply({ relaunch: options.relaunch })
        return this.status
      }
      this.applying = false
      this.installerStarted = false
      this.setStatus({
        ...this.status,
        state: 'error',
        reason: 'install-failed',
        error: error instanceof Error ? error.message : 'Could not start the update installer.'
      })
      operation.fail(error, { result: 'error' })
      return this.status
    }
    operation.complete({ result: 'handoff-requested' })
    return this.status
  }

  private stopInvalidatedInstall(): boolean {
    if (!this.installerInvalidated) return false
    this.releaseAbortedInstallHandoff()
    this.applying = false
    this.setStatus(withoutMissingInstaller({ ...this.status, state: 'ready' }))
    return true
  }
}
