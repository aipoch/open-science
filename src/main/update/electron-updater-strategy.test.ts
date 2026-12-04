import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import * as protection from './installation-protection'
import { MacSparkleUpdate } from './mac-sparkle'
import type { WindowsUpdateHandoff } from './windows-update-handoff'
import { UPDATE_INSTALLATION_REQUIRED, UpdateLifecycleError } from '../../shared/update'
import { EventEmitter } from 'node:events'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { windowsDownloadPreference } from './windows-background-download'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { Logger } from '@aipoch/diagnostics/node'
import { ElectronUpdaterStrategy, type ElectronUpdaterDeps } from './electron-updater-strategy'
import { createActiveResearchSafeInstallGate, createDurableInstallGate } from './strategy'
import {
  clearApplicationShutdownTrigger,
  currentApplicationShutdownTrigger
} from '../application-shutdown-trigger'

afterEach(() => clearApplicationShutdownTrigger())

// The default autoUpdater is never exercised here (every test injects a FakeUpdater); mock the module
// so importing the strategy doesn't pull a real Electron runtime into the test process. A stub
// CancellationToken stands in for the real class so the default token factory works in download().
vi.mock('electron', async (load) => {
  const electron = await load<typeof import('electron')>()
  return { ...electron, app: { ...electron.app, quit: vi.fn(), relaunch: vi.fn() } }
})
vi.mock('electron-updater', () => ({
  AppImageUpdater: class {},
  DebUpdater: class {},
  autoUpdater: {},
  CancellationToken: class {
    cancelled = false
    cancel(): void {
      this.cancelled = true
    }
  }
}))

type FakeToken = { cancelled: boolean; cancel(): void }

// Faithful fake of electron-updater's autoUpdater. Critically, downloadUpdate models AppUpdater's real
// re-entrancy (out/AppUpdater.js): while a download is in progress it returns the SAME live
// downloadPromise and IGNORES the passed token; the promise is only cleared in a finally after the
// underlying download settles. This is what makes a naive "release the slot in cancel()" retry reuse
// the cancelled download instead of starting a fresh one.
class FakeUpdater extends EventEmitter {
  autoDownload = true
  autoInstallOnAppQuit = true
  // The download body each call runs. Default: emit progress + downloaded and resolve. Tests override
  // it to hang, to inspect the token, or to count real starts.
  runDownload: (token?: FakeToken) => Promise<void> = async () => {
    this.emit('download-progress', {
      percent: 42,
      transferred: 4200,
      total: 10000,
      bytesPerSecond: 12345
    })
    this.emit('update-downloaded', { version: '0.3.0' })
  }
  private downloadPromise: Promise<void> | null = null
  checkForUpdates = vi.fn(async () => {
    this.emit('checking-for-update')
    this.emit('update-available', {
      version: '0.3.0',
      releaseNotes: 'notes',
      files: [{ url: 'https://cdn/Open-Science-0.3.0.zip', size: 10000 }]
    })
  })
  downloadUpdate = vi.fn((token?: FakeToken): Promise<void> => {
    if (this.downloadPromise != null) return this.downloadPromise
    this.downloadPromise = this.runDownload(token).finally(() => {
      this.downloadPromise = null
    })
    return this.downloadPromise
  })
  quitAndInstall = vi.fn()
}

const markUpdateReady = async (
  strategy: ElectronUpdaterStrategy,
  updater: FakeUpdater
): Promise<void> => {
  if (strategy.getStatus().state === 'idle') updater.emit('update-available', {})
  await strategy.download()
}

// Fake fetch returning a version.json manifest, so notes hydration never touches the network.
const manifestFetch = (manifest: object): typeof fetch =>
  vi.fn(
    async () =>
      new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
  ) as unknown as typeof fetch

// Fake fetch that always fails, standing in for "no manifest reachable".
const offlineFetch = (): typeof fetch =>
  vi.fn(async () => {
    throw new Error('no network in test')
  }) as unknown as typeof fetch

const createLogSpy = (): Logger => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
})

const diagnosticRecords = (log: Logger): Record<string, unknown>[] =>
  (['debug', 'info', 'warn', 'error'] as const).flatMap((level) =>
    vi.mocked(log[level]).mock.calls.map(([, data]) => data as Record<string, unknown>)
  )

// Generic fixtures use a macOS ZIP feed; keep their platform deterministic on Linux/Windows CI.
const createStrategy = (deps: ElectronUpdaterDeps): ElectronUpdaterStrategy =>
  new ElectronUpdaterStrategy({ platform: 'darwin', arch: 'arm64', ...deps })

describe('ElectronUpdaterStrategy', () => {
  it.each([true, false])(
    'rechecks and retries a recovered installer offline (relaunch=%s)',
    async (relaunch) => {
      const root = await mkdtemp(join(tmpdir(), 'windows-retry-'))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      const localPath = join(root, 'setup.exe')
      await writeFile(localPath, 'cached installer')
      const updater = new FakeUpdater()
      const executeInstall = vi.fn(async () => {})
      const showItemInFolder = vi.fn()
      const prepareInstallHandoff = vi.fn(async () => ({
        operationId: 'retry-operation',
        handoff: vi.fn(),
        cancel: vi.fn()
      }))
      const strategy = createStrategy({
        prepareInstallHandoff,
        recheckInstall: async () => ({ reason: undefined }),
        platform: 'win32',
        updater,
        executeInstall,
        showItemInFolder,
        currentVersion: '1.0.0',
        retryInstaller: {
          state: 'ready',
          current: '1.0.0',
          latest: '1.1.0',
          localPath,
          retryInstallation: true
        }
      })
      expect(strategy.getBackgroundDownloadOffer()).toBeUndefined()
      expect(await strategy.revealInstaller()).toBe('revealed')
      expect(showItemInFolder).toHaveBeenCalledWith(localPath)
      expect(executeInstall).not.toHaveBeenCalled()
      expect(await strategy.recheck()).toMatchObject({
        state: 'ready',
        localPath,
        retryInstallation: true
      })
      await strategy.apply({ relaunch })
      expect(prepareInstallHandoff).toHaveBeenCalledTimes(relaunch ? 1 : 0)
      expect(executeInstall).toHaveBeenCalledWith(
        expect.objectContaining({ localPath, retryInstallation: true }),
        expect.objectContaining({ relaunch }),
        relaunch ? 'retry-operation' : undefined
      )
      expect(updater.downloadUpdate).not.toHaveBeenCalled()
      expect(updater.quitAndInstall).not.toHaveBeenCalled()
    }
  )

  it.each([
    'success',
    'invalid-pair',
    'handoff-failure',
    'invalid-signature',
    'target-changed',
    'candidate-changed'
  ] as const)(
    'uses an admitted signed macOS patch and preserves ZIP fallback (%s)',
    async (scenario) => {
      const updater = new FakeUpdater()
      const directory = await mkdtemp(join(tmpdir(), 'mac-sparkle-strategy-'))
      onTestFinished(() => rm(directory, { recursive: true, force: true }))
      const { publicKey, privateKey } = generateKeyPairSync('ed25519')
      const signed = (b: Buffer): string => sign(null, b, privateKey).toString('base64')
      const hash = (b: Buffer): string => createHash('sha512').update(b).digest('base64')
      const patch = Buffer.from('patch')
      const zip = Buffer.from('larger complete ZIP')
      const file = {
        url: 'releases/0.3.0/aipoch-open-science-0.3.0-mac-arm64.zip',
        sha512: hash(zip),
        size: zip.length,
        sparkleDelta: {
          from: '0.2.0',
          sourceBuild: '2',
          targetBuild: '3',
          size: patch.length,
          signature: signed(patch),
          zipSignature: signed(zip),
          sha512: hash(patch),
          pairSignature: signed(
            Buffer.from(
              JSON.stringify([
                '0.2.0',
                '0.3.0',
                scenario === 'invalid-pair' ? 'x64' : 'arm64',
                '2',
                '3',
                hash(zip),
                hash(patch)
              ])
            )
          )
        }
      }
      const request = vi.fn(async () => new Response(new Uint8Array(patch)))
      const source = join(directory, 'installed.app')
      await mkdir(source)
      const currentVersion = join(source, 'version')
      await writeFile(currentVersion, '0.2.0')
      const applyDelta = vi.fn(async (target: string, input: string) => {
        expect(await readFile(input)).toEqual(patch)
        await mkdir(target)
      })
      const verifyBundle = vi.fn(async (path: string) => {
        expect((await stat(path)).isDirectory()).toBe(true)
      })
      const exchange = vi.fn(() => {
        if (scenario === 'handoff-failure') throw new Error('Replacement failed')
      })
      const admission = vi
        .spyOn(protection, 'replaceInstallationIfIdle')
        .mockImplementation(async (_options, { verify, commit }) => {
          await verify?.()
          commit()
        })
      onTestFinished(() => admission.mockRestore())
      const sparkle = new MacSparkleUpdate(
        Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64'),
        directory,
        'arm64',
        source,
        { exchange, allowedProcessIds: () => [] },
        request,
        applyDelta,
        verifyBundle
      )
      const recoverInstall = vi.fn(async () => ({}))
      const beforeInstallHandoff = vi.fn(async () => {})
      const strategy = createStrategy({
        updater,
        currentVersion: '0.2.0',
        fetchImpl: offlineFetch(),
        macSparkle: sparkle,
        downloadPreference: Promise.resolve({ enabled: true, setEnabled: vi.fn() }),
        recoverInstall,
        beforeInstallHandoff
      })
      updater.checkForUpdates.mockImplementation(async () => {
        updater.emit('update-available', { version: '0.3.0', files: [file] })
      })
      updater.runDownload = async () => {
        updater.emit('update-downloaded', {
          version: '0.3.0',
          files: [file],
          downloadedFile: join(directory, 'update.zip')
        })
      }
      await strategy.check()
      expect(strategy.getBackgroundDownloadOffer()).toBe(strategy.getStatus())
      const ready = await strategy.downloadInBackground('0.3.0')
      expect(ready.state).toBe('ready')
      if (scenario === 'invalid-pair') {
        expect(request).not.toHaveBeenCalled()
        expect(updater.downloadUpdate).toHaveBeenCalledOnce()
        return
      }
      expect(await strategy.getInstaller()).toMatchObject({
        fileName: 'Open-Science.app',
        format: 'app'
      })
      expect(applyDelta).toHaveBeenCalledOnce()
      expect(verifyBundle).toHaveLastResolvedWith(undefined)
      expect(admission).not.toHaveBeenCalled()
      expect(await sparkle.prepare('0.3.0', new AbortController().signal)).toBe(ready.localPath)
      if (
        scenario === 'invalid-signature' ||
        scenario === 'target-changed' ||
        scenario === 'candidate-changed'
      ) {
        verifyBundle.mockImplementationOnce(async (path) => {
          if (scenario === 'invalid-signature') throw new Error('Invalid prepared signature')
          if (scenario === 'target-changed') {
            const changed = new Date(0)
            await utimes(source, changed, changed)
          } else {
            await rename(path, path + '.verified')
            await mkdir(path)
          }
        })
        await expect(sparkle.install('0.3.0')).rejects.toThrow(
          scenario === 'invalid-signature'
            ? 'Invalid prepared signature'
            : 'Prepared installation changed before replacement'
        )
        expect(exchange).not.toHaveBeenCalled()
        expect(await readFile(currentVersion, 'utf8')).toBe('0.2.0')
        return
      }
      // A metadata-only change on first macOS launch must not invalidate the installed directory.
      if (process.platform !== 'win32') await chmod(source, 0o700)
      await strategy.apply({ relaunch: false })
      expect(applyDelta).toHaveBeenCalledOnce()
      expect(beforeInstallHandoff.mock.invocationCallOrder[0]).toBeLessThan(
        exchange.mock.invocationCallOrder[0]
      )
      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          href: `https://statics.aipoch.com/open-science/app/stable/${file.url}.from-0.2.0.delta`
        }),
        expect.anything()
      )
      if (scenario === 'success') {
        expect(exchange).toHaveBeenCalledExactlyOnceWith(ready.localPath, source)
        expect(updater.quitAndInstall).not.toHaveBeenCalled()
      } else {
        expect(recoverInstall).toHaveBeenCalledOnce()
        expect(updater.downloadUpdate).toHaveBeenCalledOnce()
        expect(beforeInstallHandoff).toHaveBeenCalledTimes(2)
        expect(updater.quitAndInstall).toHaveBeenCalledOnce()
      }
    }
  )
  it('honors persisted opt-out, cancels an owned transfer, and keeps manual download available', async ({
    onTestFinished
  }) => {
    const updater = new FakeUpdater()
    const profile = await mkdtemp(join(tmpdir(), 'update-preference-'))
    onTestFinished(() => rm(profile, { recursive: true, force: true }))
    const preference = windowsDownloadPreference(profile)
    expect(preference.enabled).toBe(true)
    preference.setEnabled(false)
    const strategy = createStrategy({
      updater,
      downloadPreference: Promise.resolve(windowsDownloadPreference(profile)),
      fetchImpl: offlineFetch()
    })
    await strategy.check()
    await strategy.downloadInBackground('0.3.0')
    expect(updater.downloadUpdate).not.toHaveBeenCalled()
    await strategy.setAutomaticDownloads(true)
    expect(windowsDownloadPreference(profile).enabled).toBe(true)
    const transfer = Promise.withResolvers<void>()
    updater.runDownload = () => transfer.promise
    const pending = strategy.downloadInBackground('0.3.0')
    expect(strategy.getStatus()).toMatchObject({ state: 'downloading', backgroundDownload: true })
    expect(await strategy.setAutomaticDownloads(false)).toMatchObject({
      state: 'available',
      automaticDownloads: false
    })
    expect(updater.downloadUpdate.mock.calls[0][0]?.cancelled).toBe(true)
    transfer.resolve()
    await pending
    await strategy.setAutomaticDownloads(true)
    await strategy.check()
    expect(strategy.getBackgroundDownloadOffer()).toBeUndefined()
    await strategy.download()
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2)
  })

  it('publishes Windows readiness only after the next-launch installer is prepared', async () => {
    const updater = new FakeUpdater()
    const directory = await mkdtemp(join(tmpdir(), 'windows-next-launch-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const installer = join(directory, 'setup.exe')
    await writeFile(installer, 'downloaded installer')
    const started = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    const broadcast = vi.fn()
    const stageForNextLaunch = vi.fn(async () => {
      started.resolve()
      await receipt.promise
    })
    const strategy = createStrategy({
      updater,
      platform: 'win32',
      currentVersion: '0.2.0',
      broadcast,
      downloadPreference: Promise.resolve({
        enabled: true,
        setEnabled: vi.fn(),
        stageForNextLaunch
      }),
      fetchImpl: offlineFetch()
    })
    updater.runDownload = async () => {
      updater.emit('update-downloaded', {
        version: '0.3.0',
        downloadedFile: installer,
        files: [{ url: 'setup.exe', sha512: 'checksum' }]
      })
    }
    await strategy.check()
    const download = strategy.downloadInBackground('0.3.0')
    await started.promise
    try {
      expect(strategy.getStatus().state).toBe('downloading')
      expect(await strategy.getInstaller()).toBeNull()
      expect((await strategy.apply()).state).toBe('downloading')
      expect(broadcast).not.toHaveBeenCalledWith(
        'update:status',
        expect.objectContaining({ state: 'ready' })
      )
    } finally {
      receipt.resolve()
    }
    expect(await download).toMatchObject({ state: 'ready', latest: '0.3.0' })
    expect(await strategy.getInstaller()).toMatchObject({ fileName: 'setup.exe', format: 'exe' })
    expect(updater.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('retries a failed background transfer after a fresh check offers the same version', async () => {
    const updater = new FakeUpdater()
    updater.downloadUpdate.mockRejectedValueOnce(new Error('Connection interrupted'))
    const strategy = createStrategy({
      updater,
      downloadPreference: Promise.resolve({ enabled: true, setEnabled: vi.fn() }),
      fetchImpl: offlineFetch()
    })
    await strategy.check()
    expect((await strategy.downloadInBackground('0.3.0')).state).toBe('error')
    expect(strategy.getBackgroundDownloadOffer()).toBeUndefined()
    await strategy.check()
    expect((await strategy.downloadInBackground('0.3.0')).state).toBe('ready')
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2)
  })

  it.each(['up-to-date', 'error'])(
    'releases a waiting download after a provider check returns %s',
    async (outcome) => {
      const updater = new FakeUpdater()
      let releaseCheck!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseCheck = resolve
      })
      updater.checkForUpdates.mockImplementationOnce(async () => {
        updater.emit('checking-for-update')
        await gate
        if (outcome === 'error') throw new Error('offline')
        updater.emit('update-not-available', { version: '0.2.0' })
      })
      const strategy = createStrategy({
        updater,
        currentVersion: '0.2.0',
        broadcast: vi.fn(),
        fetchImpl: offlineFetch()
      })
      const checking = strategy.check()
      const downloading = strategy.download()
      releaseCheck()
      await checking
      expect((await downloading).state).toBe(outcome)
      expect(updater.downloadUpdate).not.toHaveBeenCalled()

      await strategy.check()
      expect((await strategy.download()).state).toBe('ready')
      expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    }
  )

  it('lets only a fresh retry transfer after cancelling a waiting download', async () => {
    const updater = new FakeUpdater()
    let releaseCheck!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    updater.checkForUpdates.mockImplementationOnce(async () => {
      updater.emit('checking-for-update')
      await gate
      updater.emit('update-available', { version: '0.3.0' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const checking = strategy.check()
    const first = strategy.download()
    await strategy.cancel()
    const retry = strategy.download()
    const duplicate = strategy.download()
    releaseCheck()
    await Promise.all([checking, first, retry, duplicate])
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(strategy.getStatus().state).toBe('ready')
  })

  it('U01: cancel prevents an in-place download waiting for check', async () => {
    const updater = new FakeUpdater()
    let releaseCheck!: () => void
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('checking-for-update')
      await checkGate
      updater.emit('update-available', { version: '0.3.0' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })

    const checking = strategy.check()
    expect(strategy.getStatus().state).toBe('checking')
    const downloading = strategy.download()
    await strategy.cancel()
    releaseCheck()
    await checking
    const result = await downloading

    expect.soft(updater.downloadUpdate).not.toHaveBeenCalled()
    expect.soft(result.state).toBe('available')
  })

  it('disables auto download/install on construction', () => {
    const updater = new FakeUpdater()
    createStrategy({ updater, currentVersion: '0.2.0', broadcast: vi.fn() })
    expect(updater.autoDownload).toBe(false)
    expect(updater.autoInstallOnAppQuit).toBe(false)
  })

  it('maps check → available with restart applyKind', async () => {
    const broadcast = vi.fn()
    const updater = new FakeUpdater()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast,
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    expect(status.state).toBe('available')
    expect(status.latest).toBe('0.3.0')
    expect(status.applyKind).toBe('restart')
    expect(broadcast).toHaveBeenCalledWith(
      'update:status',
      expect.objectContaining({ state: 'available' })
    )
  })

  it('records a completed in-place check without release notes or feed URLs', async () => {
    const updater = new FakeUpdater()
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch(),
      manifestUrl: 'https://diagnostic-private.example/version.json?token=secret',
      log
    })

    await strategy.check()

    const records = diagnosticRecords(log)
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-check',
          outcome: 'completed',
          result: 'available'
        })
      ])
    )
    const serialized = JSON.stringify(records)
    expect(serialized).not.toContain('diagnostic-private')
    expect(serialized).not.toContain('notes')
  })

  it('maps download → progress then ready', async () => {
    const broadcast = vi.fn()
    const updater = new FakeUpdater()
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast,
      fetchImpl: offlineFetch(),
      log
    })
    await strategy.check()
    vi.mocked(log.info).mockClear()
    const status = await strategy.download()
    expect(broadcast).toHaveBeenCalledWith('update:progress', {
      phase: 'downloading',
      percent: 42,
      transferred: 4200,
      total: 10000,
      bytesPerSecond: 12345,
      attempt: 0
    })
    expect(status.state).toBe('ready')
    expect(diagnosticRecords(log)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-download',
          outcome: 'completed',
          result: 'ready'
        })
      ])
    )
  })

  it('preserves a completed in-place download when a check is requested during transfer', async () => {
    const updater = new FakeUpdater()
    let checkCalls = 0
    let releaseLateCheck: (() => void) | undefined
    const lateCheckGate = new Promise<void>((resolve) => {
      releaseLateCheck = resolve
    })
    updater.checkForUpdates = vi.fn(async () => {
      checkCalls += 1
      updater.emit('checking-for-update')
      if (checkCalls === 1) {
        updater.emit('update-available', {
          version: '0.3.0',
          releaseNotes: 'notes',
          files: [{ url: 'https://cdn/Open-Science-0.3.0.zip', size: 10000 }]
        })
        return
      }
      await lateCheckGate
      updater.emit('update-not-available', { version: '0.2.0' })
    })
    let releaseDownload: (() => void) | undefined
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve
    })
    updater.runDownload = async () => {
      await downloadGate
      updater.emit('update-downloaded', { version: '0.3.0' })
    }
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })

    await strategy.check()
    const downloading = strategy.download()
    const checking = strategy.check()
    releaseDownload?.()
    await downloading
    releaseLateCheck?.()
    await checking

    const readyStatus = strategy.getStatus()
    expect(await strategy.check()).toBe(readyStatus)
    expect(checkCalls).toBe(2)
    expect(strategy.getStatus().state).toBe('ready')
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'preserves in-place ready on check failure but accepts a strictly newer update on %s',
    async (platform) => {
      const updater = new FakeUpdater()
      const strategy = new ElectronUpdaterStrategy({
        updater,
        platform,
        currentVersion: '0.2.0',
        broadcast: vi.fn(),
        fetchImpl: offlineFetch()
      })
      await strategy.check()
      await strategy.download()
      const readyStatus = strategy.getStatus()

      updater.checkForUpdates = vi.fn(async () => {
        updater.emit('error', new Error('offline'))
      })
      expect(await strategy.check()).toBe(readyStatus)

      updater.checkForUpdates = vi.fn(async () => {
        updater.emit('checking-for-update')
        updater.emit('update-available', {
          version: '0.4.0',
          releaseNotes: 'newer notes',
          files: [{ url: 'https://cdn/Open-Science-0.4.0.zip', size: 12000 }]
        })
      })
      const available = await strategy.check()
      expect(available).toEqual(expect.objectContaining({ state: 'available', latest: '0.4.0' }))
      expect(available.totalBytes).toBe(platform === 'linux' ? undefined : 12000)
    }
  )

  it('coalesces overlapping in-place checks onto the in-flight provider query', async () => {
    const updater = new FakeUpdater()
    let releaseCheck: (() => void) | undefined
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('checking-for-update')
      await checkGate
      updater.emit('update-available', { version: '0.3.0', releaseNotes: 'notes' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })

    const first = strategy.check()
    const second = strategy.check()
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
    releaseCheck?.()
    const [left, right] = await Promise.all([first, second])
    expect(left).toBe(right)
    expect(left.state).toBe('available')
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('waits for an in-flight provider check before starting an in-place download', async () => {
    const updater = new FakeUpdater()
    let releaseCheck: (() => void) | undefined
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('checking-for-update')
      await checkGate
      updater.emit('update-available', { version: '0.3.0', releaseNotes: 'notes' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })

    const checking = strategy.check()
    expect(strategy.getStatus().state).toBe('checking')
    const downloading = strategy.download()
    expect(updater.downloadUpdate).not.toHaveBeenCalled()

    releaseCheck?.()
    expect((await checking).state).toBe('available')
    expect((await downloading).state).toBe('ready')
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('does not let pending notes hydration block an available in-place download', async () => {
    const updater = new FakeUpdater()
    let releaseNotes: (() => void) | undefined
    const notesGate = new Promise<void>((resolve) => {
      releaseNotes = resolve
    })
    const fetchImpl = vi.fn(async () => {
      await notesGate
      return new Response(
        JSON.stringify({
          version: '0.3.0',
          releaseDate: '',
          notes: 'cdn notes',
          localizedNotes: { 'zh-Hans': 'CDN 说明' },
          downloads: {}
        }),
        { status: 200 }
      )
    }) as unknown as typeof fetch
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl
    })

    const checking = strategy.check()
    expect(strategy.getStatus()).toEqual(
      expect.objectContaining({ state: 'available', latest: '0.3.0', notes: 'notes' })
    )
    const downloading = strategy.download()
    await Promise.resolve()
    await Promise.resolve()

    expect(
      await Promise.race([
        checking.then(() => 'settled'),
        new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 0))
      ])
    ).toBe('settled')
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect((await downloading).state).toBe('ready')

    releaseNotes?.()
    await vi.waitFor(() => {
      expect(strategy.getStatus()).toEqual(
        expect.objectContaining({
          state: 'ready',
          notes: 'cdn notes',
          localizedNotes: { 'zh-Hans': 'CDN 说明' }
        })
      )
    })
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'preserves the offer and retries after a failed in-place download on %s',
    async (platform) => {
      const updater = new FakeUpdater()
      let starts = 0
      updater.runDownload = async () => {
        starts += 1
        if (starts === 1) throw new Error('private updater diagnostic detail')
        updater.emit('update-downloaded', { version: '0.3.0' })
      }
      const log = createLogSpy()
      const strategy = new ElectronUpdaterStrategy({
        updater,
        platform,
        currentVersion: '0.2.0',
        broadcast: vi.fn(),
        fetchImpl: offlineFetch(),
        log
      })
      await strategy.check()
      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        vi.mocked(log[level]).mockClear()
      }

      const failed = await strategy.download()
      const retry = await strategy.download()

      expect.soft(failed).toEqual(
        expect.objectContaining({
          state: 'error',
          current: '0.2.0',
          latest: '0.3.0',
          notes: 'notes',
          error: 'private updater diagnostic detail'
        })
      )
      expect.soft(failed.totalBytes).toBe(platform === 'linux' ? undefined : 10000)
      expect.soft(retry.state).toBe('ready')
      expect.soft(retry.error).toBeUndefined()
      expect.soft(starts).toBe(2)
      const records = diagnosticRecords(log)
      expect(records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'update-download',
            outcome: 'failed',
            phase: 'transfer',
            errorCategory: 'error'
          })
        ])
      )
      expect(JSON.stringify(records)).not.toContain('private updater diagnostic detail')
    }
  )

  it('cancel aborts an in-flight download and resets the status to available', async () => {
    const updater = new FakeUpdater()
    let release: (() => void) | undefined
    let seenToken: FakeToken | undefined
    // Hang the download until released, then mimic electron-updater rejecting a cancelled download.
    updater.runDownload = async (token) => {
      seenToken = token
      updater.emit('download-progress', {
        percent: 40,
        transferred: 4000,
        total: 10000,
        bytesPerSecond: 12000
      })
      await new Promise<void>((resolve) => (release = resolve))
      if (token?.cancelled) throw new Error('cancelled')
    }
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch(),
      log
    })
    await strategy.check()
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.mocked(log[level]).mockClear()
    }

    const downloading = strategy.download()
    await vi.waitFor(() => {
      expect(strategy.getStatus()).toMatchObject({
        state: 'downloading',
        downloadedBytes: 4000,
        totalBytes: 10000
      })
    })
    const cancelled = await strategy.cancel()
    expect(cancelled.state).toBe('available')
    expect(cancelled).not.toHaveProperty('progress')
    expect(cancelled).not.toHaveProperty('downloadedBytes')
    expect(cancelled).not.toHaveProperty('downloadProgress')
    expect(cancelled.totalBytes).toBe(10000)
    expect(seenToken?.cancelled).toBe(true)

    // The rejected downloadUpdate must not clobber the reset status with an error.
    release?.()
    const final = await downloading
    expect(final.state).toBe('available')
    expect(final.error).toBeUndefined()
    expect(diagnosticRecords(log)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-download',
          outcome: 'cancelled',
          reason: 'user'
        })
      ])
    )
  })

  it('cancel is a no-op when nothing is downloading', async () => {
    const updater = new FakeUpdater()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    await strategy.check()
    const status = await strategy.cancel()
    expect(status.state).toBe('available')
  })

  it('ignores a second download() while one is already in flight', async () => {
    const updater = new FakeUpdater()
    let release: (() => void) | undefined
    let starts = 0
    updater.runDownload = async () => {
      starts += 1
      await new Promise<void>((resolve) => (release = resolve))
      updater.emit('update-downloaded', { version: '0.3.0' })
    }
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    await strategy.check()

    const first = strategy.download()
    const second = strategy.download()
    expect(starts).toBe(1)

    release?.()
    await Promise.all([first, second])
    expect(starts).toBe(1)
    expect(strategy.getStatus().state).toBe('ready')
  })

  it('does not download an installer again after the lifecycle is ready', async () => {
    const updater = new FakeUpdater()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    await strategy.check()

    const ready = await strategy.download()
    const repeated = await strategy.download()

    expect(ready.state).toBe('ready')
    expect(repeated).toBe(ready)
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('supports cancel followed by an immediate retry to completion', async () => {
    const updater = new FakeUpdater()
    let starts = 0
    let release: (() => void) | undefined
    // Models the real AppUpdater: the first (cancelled) download stays live until released; the retry
    // must NOT reuse it. Only a strategy that drains the old lifecycle before retrying lets the fake's
    // downloadPromise clear so downloadUpdate starts a genuine second download.
    updater.runDownload = async (token) => {
      starts += 1
      if (starts === 1) {
        await new Promise<void>((resolve) => (release = resolve))
        if (token?.cancelled) throw new Error('cancelled')
      } else {
        updater.emit('download-progress', { percent: 55, transferred: 5500, total: 10000 })
        updater.emit('update-downloaded', { version: '0.3.0' })
      }
    }
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    await strategy.check()

    const first = strategy.download()
    const cancelled = await strategy.cancel()
    expect(cancelled.state).toBe('available')

    // Release the cancelled download so its live promise settles and clears, unblocking the retry's
    // drain. A real retry then starts a second, genuine download that completes.
    release?.()
    const retry = await strategy.download()
    expect(retry.state).toBe('ready')
    expect(starts).toBe(2)

    const firstFinal = await first
    expect(firstFinal.error).toBeUndefined()
  })

  it('reports up-to-date when no update is available', async () => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-not-available', { version: '0.2.0' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn()
    })
    const status = await strategy.check()
    expect(status.state).toBe('up-to-date')
  })

  it('surfaces errors as status error', async () => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('error', new Error('raw provider diagnostic detail'))
    })
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      log
    })
    const status = await strategy.check()
    expect(status.state).toBe('error')
    expect(status.error).toBe('raw provider diagnostic detail')
    const records = diagnosticRecords(log)
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-check',
          outcome: 'failed',
          phase: 'query-provider',
          errorCategory: 'error'
        })
      ])
    )
    expect(JSON.stringify(records)).not.toContain('raw provider diagnostic detail')
  })

  it.each([
    ['idle', () => {}],
    ['checking', (updater: FakeUpdater) => updater.emit('checking-for-update')],
    ['up-to-date', (updater: FakeUpdater) => updater.emit('update-not-available', {})],
    ['available', (updater: FakeUpdater) => updater.emit('update-available', {})],
    [
      'downloading',
      (updater: FakeUpdater) =>
        updater.emit('download-progress', { percent: 10, transferred: 1000, total: 10000 })
    ],
    ['error', (updater: FakeUpdater) => updater.emit('error', new Error('download failed'))]
  ])('ignores apply while the update state is %s', async (state, enterState) => {
    const updater = new FakeUpdater()
    const broadcast = vi.fn()
    const installGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const markUpdateShutdown = vi.fn(() => vi.fn())
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast,
      installGate,
      markUpdateShutdown
    })
    let finishDownload: (() => void) | undefined
    let downloading: Promise<unknown> | undefined
    if (state === 'downloading') {
      updater.runDownload = () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve
        })
      updater.emit('update-available', {})
      downloading = strategy.download()
    } else enterState(updater)
    expect(strategy.getStatus().state).toBe(state)
    const statusBeforeApply = strategy.getStatus()
    broadcast.mockClear()

    const status = await strategy.apply()

    expect(status).toBe(statusBeforeApply)
    expect(strategy.getStatus()).toBe(statusBeforeApply)
    expect(broadcast).not.toHaveBeenCalled()
    expect(installGate).not.toHaveBeenCalled()
    expect(markUpdateShutdown).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    finishDownload?.()
    await downloading
  })

  it('Windows hands off to visible NSIS progress after the install gate', async () => {
    const updater = new FakeUpdater()
    const gate = vi.fn(async () => ({ completed: true, reaped: true }))
    const strategy = createStrategy({
      platform: 'win32',
      updater,
      currentVersion: '1.0.0',
      broadcast: vi.fn(),
      installGate: gate
    })
    await markUpdateReady(strategy, updater)
    await strategy.apply()
    expect(gate).toHaveBeenCalledOnce()
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true)
    expect(gate.mock.invocationCallOrder[0]).toBeLessThan(
      updater.quitAndInstall.mock.invocationCallOrder[0]
    )
  })

  it('apply installs silently and relaunches (quitAndInstall(true, true))', async () => {
    const updater = new FakeUpdater()
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      log
    })
    await markUpdateReady(strategy, updater)
    await strategy.apply()
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(currentApplicationShutdownTrigger()).toBe('update')
    expect(diagnosticRecords(log)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-apply',
          outcome: 'completed',
          result: 'handoff-requested'
        })
      ])
    )
  })

  it('can install silently without relaunching for a headless caller', async () => {
    const updater = new FakeUpdater()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn()
    })
    await markUpdateReady(strategy, updater)

    await strategy.apply({ relaunch: false })

    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, false)
  })

  it('rolls back the update handoff when quitAndInstall throws', async () => {
    const updater = new FakeUpdater()
    const releaseInstallHandoff = vi.fn()
    updater.quitAndInstall.mockImplementation(() => {
      throw new Error('installer unavailable')
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: vi.fn(async () => ({ completed: true, reaped: true })),
      releaseInstallHandoff
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(status.state).toBe('error')
    expect(currentApplicationShutdownTrigger()).toBe('quit')
    expect(releaseInstallHandoff).toHaveBeenCalledOnce()
  })

  it('apply runs the install gate before quitAndInstall when the teardown is clean', async () => {
    const updater = new FakeUpdater()
    const backendTeardownGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const confirmRendererDurability = vi.fn(async () => true)
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: createDurableInstallGate(backendTeardownGate, confirmRendererDurability)
    })
    await markUpdateReady(strategy, updater)

    await strategy.apply()

    expect(backendTeardownGate).toHaveBeenCalledOnce()
    expect(confirmRendererDurability).toHaveBeenCalledOnce()
    expect(backendTeardownGate.mock.invocationCallOrder[0]).toBeLessThan(
      confirmRendererDurability.mock.invocationCallOrder[0]
    )
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('blocks restart when renderer durability cannot be confirmed after teardown', async () => {
    const updater = new FakeUpdater()
    const backendTeardownGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const confirmRendererDurability = vi.fn(async () => false)
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: createDurableInstallGate(backendTeardownGate, confirmRendererDurability)
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(backendTeardownGate).toHaveBeenCalledOnce()
    expect(confirmRendererDurability).toHaveBeenCalledOnce()
    expect(backendTeardownGate.mock.invocationCallOrder[0]).toBeLessThan(
      confirmRendererDurability.mock.invocationCallOrder[0]
    )
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(status).toMatchObject({
      state: 'ready',
      error: 'Could not fully stop background processes before updating. Please try again.'
    })
  })

  it('forces active work through teardown and durability before installing', async () => {
    const updater = new FakeUpdater()
    let active = true
    const teardown = vi.fn(async () => {
      active = false
      return { completed: true, reaped: true }
    })
    const durability = vi.fn(async () => true)
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: createActiveResearchSafeInstallGate(
        () => (active ? ['agent'] : []),
        createDurableInstallGate(teardown, durability)
      )
    })
    await markUpdateReady(strategy, updater)
    await strategy.apply()
    expect(teardown).not.toHaveBeenCalled()
    await strategy.apply({ force: true })
    expect(teardown).toHaveBeenCalledOnce()
    expect(durability).toHaveBeenCalledOnce()
    expect(teardown.mock.invocationCallOrder[0]).toBeLessThan(
      durability.mock.invocationCallOrder[0]
    )
    expect(durability.mock.invocationCallOrder[0]).toBeLessThan(
      updater.quitAndInstall.mock.invocationCallOrder[0]
    )
    expect(updater.quitAndInstall).toHaveBeenCalledOnce()
  })

  it.each(['migration', 'durability', 'unreaped', 'remaining-work'] as const)(
    'does not force through %s refusal',
    async (reason) => {
      const updater = new FakeUpdater()
      const teardown = vi.fn(async () => ({ completed: true, reaped: reason !== 'unreaped' }))
      const durability = vi.fn(async () => reason !== 'durability')
      const strategy = createStrategy({
        updater,
        currentVersion: '0.2.0',
        broadcast: vi.fn(),
        installGate: createActiveResearchSafeInstallGate(
          () => (reason === 'remaining-work' ? ['agent'] : []),
          createDurableInstallGate(teardown, durability),
          () => reason === 'migration'
        )
      })
      await markUpdateReady(strategy, updater)
      const status = await strategy.apply({ force: true })
      expect(status.state).toBe('ready')
      expect(updater.quitAndInstall).not.toHaveBeenCalled()
      if (reason === 'migration') expect(teardown).not.toHaveBeenCalled()
      if (reason === 'unreaped') expect(durability).not.toHaveBeenCalled()
    }
  )

  it('blocks restart before backend teardown when delegated work is running', async () => {
    const updater = new FakeUpdater()
    const backendTeardownGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: createActiveResearchSafeInstallGate(() => ['delegated'], backendTeardownGate)
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(status).toMatchObject({
      state: 'ready',
      error: expect.stringMatching(/subagents are still running/i),
      blockedBy: ['delegated']
    })
    expect(backendTeardownGate).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('blocks restart while an Agent Runtime installation is active', async () => {
    const updater = new FakeUpdater()
    const backendTeardownGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: createActiveResearchSafeInstallGate(
        () => ['settings-install'],
        backendTeardownGate
      )
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(status).toMatchObject({
      state: 'ready',
      error:
        'An Agent Runtime is still installing. Wait for it to finish before restarting to update.',
      blockedBy: ['settings-install']
    })
    expect(backendTeardownGate).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('blocks restart for root-agent, notebook, and reviewer work without tearing them down', async () => {
    const updater = new FakeUpdater()
    const backendTeardownGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: createActiveResearchSafeInstallGate(
        () => ['agent', 'notebook', 'reviewer'],
        backendTeardownGate
      )
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(status).toMatchObject({
      state: 'ready',
      error: expect.stringMatching(/research work is still running/i),
      blockedBy: ['agent', 'notebook', 'reviewer']
    })
    expect(backendTeardownGate).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('reports preparation immediately and ignores a repeat apply while teardown is pending', async () => {
    const updater = new FakeUpdater()
    const broadcast = vi.fn()
    let finishGate: (() => void) | undefined
    const gate = vi.fn(
      () =>
        new Promise<{ completed: true; reaped: true }>((resolve) => {
          finishGate = () => resolve({ completed: true, reaped: true })
        })
    )
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast,
      installGate: gate
    })
    await markUpdateReady(strategy, updater)

    const applying = strategy.apply()
    expect(strategy.getStatus().state).toBe('applying')
    expect(broadcast).toHaveBeenCalledWith(
      'update:status',
      expect.objectContaining({ state: 'applying' })
    )

    await strategy.apply()
    expect(gate).toHaveBeenCalledTimes(1)

    updater.emit('checking-for-update')
    await strategy.check()
    await strategy.download()
    expect(updater.checkForUpdates).not.toHaveBeenCalled()
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(strategy.getStatus().state).toBe('applying')

    finishGate?.()
    await applying
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('apply refuses to install and reports an error when the teardown times out', async () => {
    const updater = new FakeUpdater()
    const gate = vi.fn(async () => ({ completed: false, reaped: false }))
    const releaseInstallHandoff = vi.fn()
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: gate,
      releaseInstallHandoff,
      log
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(releaseInstallHandoff).toHaveBeenCalledOnce()
    expect(status.state).toBe('ready')
    expect(diagnosticRecords(log)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-apply',
          outcome: 'failed',
          phase: 'install-gate',
          reason: 'install-gate-refused',
          gateCompleted: false,
          processTreesReaped: false
        })
      ])
    )
  })

  it('records a thrown install-gate failure without its error message', async () => {
    const updater = new FakeUpdater()
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: () => Promise.reject(new Error('private teardown diagnostic detail')),
      log
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(status.state).toBe('ready')

    const records = diagnosticRecords(log)
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-apply',
          outcome: 'failed',
          phase: 'install-gate',
          errorCategory: 'error'
        })
      ])
    )
    expect(JSON.stringify(records)).not.toContain('private teardown diagnostic detail')
  })

  it('ignores stale updater errors during preparation', async () => {
    const updater = new FakeUpdater()
    let finishGate: (() => void) | undefined
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: () =>
        new Promise((resolve) => {
          finishGate = () => resolve({ completed: true, reaped: true })
        })
    })
    await markUpdateReady(strategy, updater)

    const applying = strategy.apply()
    updater.emit('error', new Error('stale download failure'))
    expect(strategy.getStatus().state).toBe('applying')
    finishGate?.()
    const status = await applying

    expect(status.state).toBe('applying')
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('restores an actionable error after the installer handoff starts', async () => {
    const updater = new FakeUpdater()
    const releaseInstallHandoff = vi.fn()
    const log = createLogSpy()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: vi.fn(async () => ({ completed: true, reaped: true })),
      releaseInstallHandoff,
      log
    })
    await markUpdateReady(strategy, updater)

    await strategy.apply()
    expect(currentApplicationShutdownTrigger()).toBe('update')
    updater.emit('error', new Error('installer failed'))

    expect(strategy.getStatus().state).toBe('error')
    expect(strategy.getStatus().error).toBe('installer failed')
    expect(currentApplicationShutdownTrigger()).toBe('quit')
    expect(releaseInstallHandoff).toHaveBeenCalledOnce()
    expect(diagnosticRecords(log)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'update-installer',
          outcome: 'failed',
          phase: 'handoff',
          errorCategory: 'error'
        })
      ])
    )
  })

  it('restores an actionable error when quitAndInstall throws', async () => {
    const updater = new FakeUpdater()
    updater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('installer launch failed')
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn()
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(status.state).toBe('error')
    expect(status.error).toBe('installer launch failed')
  })

  it('restores an actionable error when the install gate throws', async () => {
    const updater = new FakeUpdater()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch(),
      installGate: vi.fn(async () => Promise.reject(new Error('teardown failed')))
    })
    await strategy.check()
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(status.state).toBe('ready')
    expect(status.latest).toBe('0.3.0')
    expect(status.error).toBe('teardown failed')
    expect(status.reason).toBe('runtime-stop-timeout')
  })

  it('apply refuses to install when the teardown completed but a tree was not cleanly reaped', async () => {
    const updater = new FakeUpdater()
    const gate = vi.fn(async () => ({ completed: true, reaped: false }))
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      installGate: gate
    })
    await markUpdateReady(strategy, updater)

    const status = await strategy.apply()

    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(status.state).toBe('ready')
  })

  it('hydrates notes from the CDN manifest when the version matches', async () => {
    const updater = new FakeUpdater()
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: manifestFetch({ version: '0.3.0', downloads: {}, notes: '## Highlights\n- new' })
    })
    await strategy.check()
    await vi.waitFor(() => {
      expect(strategy.getStatus().notes).toBe('## Highlights\n- new')
    })
  })

  it('keeps the GitHub-link fallback when the manifest version does not match', async () => {
    const updater = new FakeUpdater()
    // No releaseNotes in the feed, so without a matching manifest the notes stay empty.
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', { version: '0.3.0' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: manifestFetch({ version: '0.3.1', downloads: {}, notes: 'stale notes' })
    })
    const status = await strategy.check()
    expect(status.notes).toBe('')
  })

  it('keeps the fallback when the manifest fetch fails', async () => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', { version: '0.3.0' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    expect(status.notes).toBe('')
  })

  it('extracts totalBytes from the updater feed artifact for the current platform', async () => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', {
        version: '0.3.0',
        files: [
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 99000 },
          { url: 'https://cdn/app-0.3.0.dmg', size: 12000 }
        ]
      })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      platform: 'darwin',
      arch: 'arm64',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    // darwin/arm64 → the arm64 ZIP (99000), not the DMG (12000).
    expect(status.totalBytes).toBe(99000)
  })

  it('matches the correct architecture in a multi-arch macOS feed', async () => {
    // Real latest-mac.yml carries both arm64 and x64 ZIPs; x64 must not pick arm64's size.
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', {
        version: '0.3.0',
        files: [
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 95000 },
          { url: 'https://cdn/app-0.3.0-x64.zip', size: 105000 }
        ]
      })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      platform: 'darwin',
      arch: 'x64',
      isRosetta: () => false,
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    expect(status.totalBytes).toBe(105000)
  })

  it('omits totalBytes when multiple files match the platform and arch ambiguously', async () => {
    // If two files somehow match the same platform+arch+extension, don't guess.
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', {
        version: '0.3.0',
        files: [
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 95000 },
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 105000 }
        ]
      })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      platform: 'darwin',
      arch: 'arm64',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    expect(status.totalBytes).toBeUndefined()
  })

  it('resolves x64 under Rosetta to arm64 for artifact size selection', async () => {
    // An x64 app running under Rosetta 2 on Apple Silicon downloads the arm64 ZIP (electron-updater's
    // MacUpdater.filterFilesForArch does the same via sysctl.proc_translated). The pre-download size
    // must match the arm64 entry, not the x64 one.
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', {
        version: '0.3.0',
        files: [
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 95000 },
          { url: 'https://cdn/app-0.3.0-x64.zip', size: 105000 }
        ]
      })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      platform: 'darwin',
      arch: 'x64',
      isRosetta: () => true,
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    // x64 + Rosetta → effective arm64 → picks 95000, not 105000.
    expect(status.totalBytes).toBe(95000)
  })

  it('keeps x64 arch when not under Rosetta', async () => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', {
        version: '0.3.0',
        files: [
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 95000 },
          { url: 'https://cdn/app-0.3.0-x64.zip', size: 105000 }
        ]
      })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      platform: 'darwin',
      arch: 'x64',
      isRosetta: () => false,
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    // Native Intel x64 → picks 105000.
    expect(status.totalBytes).toBe(105000)
  })

  it('omits totalBytes when Rosetta status is uncertain and feed has both arches', async () => {
    // When the Rosetta probe returns undefined (e.g. sysctl failed), electron-updater might still
    // pick arm64. Don't guess — omit the size so the user sees no pre-download size label.
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', {
        version: '0.3.0',
        files: [
          { url: 'https://cdn/app-0.3.0-arm64.zip', size: 95000 },
          { url: 'https://cdn/app-0.3.0-x64.zip', size: 105000 }
        ]
      })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      platform: 'darwin',
      arch: 'x64',
      isRosetta: () => undefined,
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    expect(status.totalBytes).toBeUndefined()
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'preserves check-time totalBytes when download-progress omits total on %s',
    async (platform) => {
      // Preserve known estimates when progress omits total; Linux stays unknown without a format.
      const updater = new FakeUpdater()
      updater.checkForUpdates = vi.fn(async () => {
        updater.emit('update-available', { version: '0.3.0', files: [{ size: 50000 }] })
      })
      updater.runDownload = async () => {
        // Progress intentionally omits total, preserving the check-time estimate if known.
        updater.emit('download-progress', { percent: 10, transferred: 5000 })
        updater.emit('update-downloaded', { version: '0.3.0' })
      }
      const strategy = new ElectronUpdaterStrategy({
        updater,
        platform,
        currentVersion: '0.2.0',
        broadcast: vi.fn(),
        fetchImpl: offlineFetch()
      })
      await strategy.check()
      expect(strategy.getStatus().totalBytes).toBe(platform === 'linux' ? undefined : 50000)

      const status = await strategy.download()
      // Progress uses the existing zero sentinel when neither source supplies a known total.
      expect(status.totalBytes).toBe(platform === 'linux' ? 0 : 50000)
      expect(status.downloadedBytes).toBe(5000)
    }
  )

  it('omits totalBytes when the updater feed has no artifact size', async () => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-available', { version: '0.3.0' })
    })
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    const status = await strategy.check()
    expect(status.totalBytes).toBeUndefined()
  })

  it('resets downloadedBytes to 0 when starting a new download', async () => {
    // A retry after cancel must not carry over the previous download's transferred bytes.
    const updater = new FakeUpdater()
    let starts = 0
    let release: (() => void) | undefined
    updater.runDownload = async (token) => {
      starts += 1
      if (starts === 1) {
        await new Promise<void>((resolve) => (release = resolve))
        if (token?.cancelled) throw new Error('cancelled')
      } else {
        updater.emit('download-progress', { percent: 55, transferred: 5500, total: 10000 })
        updater.emit('update-downloaded', { version: '0.3.0' })
      }
    }
    const strategy = createStrategy({
      updater,
      currentVersion: '0.2.0',
      broadcast: vi.fn(),
      fetchImpl: offlineFetch()
    })
    await strategy.check()

    const first = strategy.download()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(strategy.getStatus().downloadedBytes).toBe(0)

    await strategy.cancel()
    release?.()
    const retry = await strategy.download()
    expect(retry.state).toBe('ready')
    expect(starts).toBe(2)
    // The retry's progress event should report fresh transferred, not stale bytes.
    expect(retry.downloadedBytes).toBe(5500)
    await first
  })
})

describe('Windows native installer handoff', () => {
  const platform = 'win32' as const
  it('keeps the application alive until its profile handoff is durably prepared', async () => {
    const updater = new FakeUpdater()
    let acknowledge!: (value: WindowsUpdateHandoff) => void
    const prepareInstallHandoff = vi.fn(
      () =>
        new Promise<WindowsUpdateHandoff>((resolve) => {
          acknowledge = resolve
        })
    )
    const strategy = new ElectronUpdaterStrategy({
      updater,
      platform,
      broadcast: vi.fn(),
      prepareInstallHandoff
    })
    await markUpdateReady(strategy, updater)
    const apply = strategy.apply()
    await vi.waitFor(() => expect(prepareInstallHandoff).toHaveBeenCalledOnce())
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    acknowledge({
      operationId: '00000000-0000-4000-8000-000000000001',
      handoff: vi.fn(),
      cancel: vi.fn()
    })
    await apply
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true)
  })

  it('refuses installation before backend shutdown when the profile handoff cannot be prepared', async () => {
    const updater = new FakeUpdater()
    const installGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const releaseInstallHandoff = vi.fn()
    const strategy = new ElectronUpdaterStrategy({
      updater,
      platform,
      broadcast: vi.fn(),
      releaseInstallHandoff,
      installGate,
      prepareInstallHandoff: async () => {
        throw new Error('Handoff preparation failed')
      }
    })
    await markUpdateReady(strategy, updater)
    expect(await strategy.apply()).toMatchObject({
      state: 'error',
      reason: 'install-failed',
      error: 'Handoff preparation failed'
    })
    expect(installGate).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(releaseInstallHandoff).toHaveBeenCalledOnce()
    expect(currentApplicationShutdownTrigger()).not.toBe('update')
  })

  it('retains an uncertain handoff when the installer reports a submission error', async () => {
    const updater = new FakeUpdater()
    const cancel = vi.fn()
    const strategy = new ElectronUpdaterStrategy({
      updater,
      platform,
      broadcast: vi.fn(),
      prepareInstallHandoff: async () => ({
        operationId: '00000000-0000-4000-8000-000000000001',
        handoff: vi.fn(),
        cancel
      })
    })
    await markUpdateReady(strategy, updater)
    await strategy.apply()
    updater.emit('error', new Error('Installer spawn failed'))
    expect(cancel).toHaveBeenCalledOnce()
    expect(strategy.getStatus()).toMatchObject({ state: 'error' })
  })

  it.each(['custom', 'legacy', 'failure'] as const)(
    'commits the profile handoff before the custom installer can exit the application: %s',
    async (outcome) => {
      const updater = new FakeUpdater()
      const handoff = vi.fn()
      const cancel = vi.fn()
      const executeInstall = vi.fn(async () => {
        expect(handoff).toHaveBeenCalledOnce()
        if (outcome === 'failure') throw new Error('Installer acknowledgement unavailable')
        return outcome === 'legacy' ? ('legacy' as const) : undefined
      })
      const strategy = new ElectronUpdaterStrategy({
        updater,
        platform,
        broadcast: vi.fn(),
        executeInstall,
        prepareInstallHandoff: async () => ({ operationId: 'test-operation', handoff, cancel })
      })
      await markUpdateReady(strategy, updater)
      await strategy.apply()
      expect(executeInstall).toHaveBeenCalledOnce()
      expect(handoff).toHaveBeenCalledOnce()
      expect(updater.quitAndInstall).toHaveBeenCalledTimes(outcome === 'legacy' ? 1 : 0)
      expect(cancel).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0)
      if (outcome === 'failure')
        expect(strategy.getStatus()).toMatchObject({
          reason: 'install-failed',
          error: 'Installer acknowledgement unavailable'
        })
    }
  )

  it.each([false, true])(
    'logs and cancels a refused final profile handoff (foreign process: %s)',
    async (foreignProcess) => {
      const updater = new FakeUpdater()
      const handoff = vi.fn()
      const cancel = vi.fn()
      const executeInstall = vi.fn()
      const log = createLogSpy()
      const failure = foreignProcess
        ? new UpdateLifecycleError(
            'installation-busy',
            'Another process is using this installation.',
            {
              phase: 'stopped',
              runtime: 'stopped-clean',
              installation: 'unchanged',
              canCancel: true,
              canRecover: true,
              canRetryInstall: false,
              detail: 'foreign-process',
              blockingProcesses: [{ pid: 123 }]
            }
          )
        : new Error('Preparation failed')
      const strategy = new ElectronUpdaterStrategy({
        updater,
        platform,
        broadcast: vi.fn(),
        executeInstall,
        log,
        beforeInstallHandoff: async () => {
          throw failure
        },
        prepareInstallHandoff: async () => ({ operationId: 'test-operation', handoff, cancel })
      })
      await markUpdateReady(strategy, updater)
      await strategy.apply()
      expect(cancel).toHaveBeenCalledOnce()
      expect(handoff).not.toHaveBeenCalled()
      expect(executeInstall).not.toHaveBeenCalled()
      expect(updater.quitAndInstall).not.toHaveBeenCalled()
      expect(diagnosticRecords(log)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'update-apply',
            outcome: 'failed',
            reason: foreignProcess ? 'installation-busy' : 'install-failed',
            ...(foreignProcess ? { detail: 'foreign-process', blockingProcesses: '123' } : {})
          })
        ])
      )
      if (foreignProcess)
        expect(strategy.getStatus()).toMatchObject({
          reason: 'installation-busy',
          recovery: (failure as UpdateLifecycleError).recovery
        })
    }
  )

  it('does not prepare a successor profile for non-relaunching updates', async () => {
    const updater = new FakeUpdater()
    const prepareInstallHandoff = vi.fn()
    const strategy = new ElectronUpdaterStrategy({
      updater,
      platform,
      broadcast: vi.fn(),
      prepareInstallHandoff
    })
    await markUpdateReady(strategy, updater)
    await strategy.apply({ relaunch: false })
    expect(prepareInstallHandoff).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, false)
  })
})

describe('read-only installation update admission', () => {
  it('blocks repeated downloads without starting a transfer and publishes actionable status', async () => {
    const updater = new FakeUpdater()
    const broadcast = vi.fn()
    const installationGuard = vi.fn(() => true)
    const strategy = createStrategy({
      updater,
      installationGuard,
      broadcast,
      fetchImpl: offlineFetch()
    })
    updater.emit('update-available', { version: '0.3.0' })
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await strategy.download({ nonInteractive: true })).toMatchObject({
        state: 'error',
        error: UPDATE_INSTALLATION_REQUIRED,
        latest: '0.3.0'
      })
    }
    expect(updater.downloadUpdate).not.toHaveBeenCalled()
    expect(installationGuard).toHaveBeenLastCalledWith(false, false)
    expect(broadcast).toHaveBeenLastCalledWith(
      'update:status',
      expect.objectContaining({ error: UPDATE_INSTALLATION_REQUIRED })
    )
    installationGuard.mockReturnValue(false)
    expect((await strategy.download()).state).toBe('ready')
    expect(updater.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('rechecks before apply and force cannot stop work or launch the installer on read-only media', async () => {
    const updater = new FakeUpdater()
    const installationGuard = vi.fn(() => false)
    const installGate = vi.fn(async () => ({ completed: true, reaped: true }))
    const strategy = createStrategy({
      updater,
      installationGuard,
      installGate,
      broadcast: () => {}
    })
    await markUpdateReady(strategy, updater)
    installationGuard.mockReturnValue(true)
    expect(await strategy.apply({ force: true, relaunch: false })).toMatchObject({
      state: 'error',
      error: UPDATE_INSTALLATION_REQUIRED
    })
    expect(installationGuard).toHaveBeenLastCalledWith(false, false)
    expect(installGate).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('normalizes a native read-only handoff error at the broadcast boundary', async () => {
    const updater = new FakeUpdater()
    const broadcast = vi.fn()
    const releaseInstallHandoff = vi.fn()
    const strategy = createStrategy({
      updater,
      installationGuard: () => false,
      broadcast,
      releaseInstallHandoff
    })
    await markUpdateReady(strategy, updater)
    await strategy.apply()
    updater.emit(
      'error',
      Object.assign(new Error('Cannot update while running on a read-only volume. detail'), {
        code: 8
      })
    )
    expect(releaseInstallHandoff).toHaveBeenCalledOnce()
    expect(broadcast).toHaveBeenLastCalledWith(
      'update:status',
      expect.objectContaining({ state: 'error', error: UPDATE_INSTALLATION_REQUIRED })
    )
  })
  it('preserves authoritative force permission and lets cancellation win over a late recheck', async () => {
    const updater = new FakeUpdater()
    let finish!: () => void
    const cancelInstall = vi.fn(async () => ({
      reason: undefined,
      recovery: undefined,
      outcome: 'cancelled' as const
    }))
    const strategy = createStrategy({
      updater,
      broadcast: vi.fn(),
      installGate: async () => ({
        completed: false,
        reaped: false,
        blockedBy: ['agent'],
        canForce: true
      }),
      recheckInstall: () =>
        new Promise((resolve) => {
          finish = () => resolve({ reason: 'active-work', canForce: true })
        }),
      cancelInstall
    })
    await markUpdateReady(strategy, updater)
    expect(await strategy.apply()).toMatchObject({ reason: 'active-work', canForce: true })
    const checking = strategy.recheck()
    const cancelling = strategy.cancel()
    expect(cancelInstall).toHaveBeenCalledOnce()
    finish()
    await checking
    expect(await cancelling).toMatchObject({ outcome: 'cancelled', reason: undefined })
    expect(strategy.getStatus().outcome).toBe('cancelled')
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('keeps the same candidate while another profile or research delays restarting', async () => {
    const updater = new FakeUpdater()
    const prepareInstall = vi
      .fn()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(
        new UpdateLifecycleError(
          'installation-busy',
          'Another service is using this installation.',
          {
            detail: 'other-runtime',
            phase: 'preparing',
            runtime: 'running',
            installation: 'unchanged',
            canCancel: true,
            canRecover: false,
            canRetryInstall: false
          }
        )
      )
    const installGate = vi
      .fn()
      .mockResolvedValue({ completed: true, reaped: true })
      .mockResolvedValueOnce({
        completed: false,
        reaped: false,
        blockedBy: ['agent'],
        canForce: true
      })
    const strategy = createStrategy({ updater, platform: 'darwin', prepareInstall, installGate })
    await strategy.check()
    const candidate = { latest: '0.3.0', localPath: '/cached/update.zip', artifactSha512: 'digest' }
    updater.runDownload = async () => {
      updater.emit('update-downloaded', {
        version: candidate.latest,
        downloadedFile: candidate.localPath,
        files: [{ url: 'https://cdn/update.zip', sha512: candidate.artifactSha512 }]
      })
    }
    await markUpdateReady(strategy, updater)

    expect(await strategy.apply()).toMatchObject({
      ...candidate,
      state: 'ready',
      reason: 'installation-busy',
      recovery: { detail: 'other-runtime' }
    })
    expect(installGate).not.toHaveBeenCalled()
    expect(await strategy.apply()).toMatchObject({
      ...candidate,
      state: 'ready',
      reason: 'active-work',
      recovery: undefined
    })
    expect(updater.quitAndInstall).not.toHaveBeenCalled()

    expect(await strategy.apply()).toMatchObject({
      ...candidate,
      reason: undefined,
      canForce: undefined
    })
    expect(updater.downloadUpdate).toHaveBeenCalledOnce()
    expect(updater.quitAndInstall).toHaveBeenCalledOnce()
  })
})

it.each([false, true])('uses exclusive custom installer hook, failure=%s', async (fail) => {
  const updater = new FakeUpdater()
  const executeInstall = vi.fn(async () => {
    if (fail) throw new Error('executor unavailable')
  })
  const strategy = createStrategy({
    updater,
    currentVersion: '0.2.0',
    broadcast: vi.fn(),
    executeInstall
  })
  await markUpdateReady(strategy, updater)
  await strategy.apply()
  expect(executeInstall).toHaveBeenCalledOnce()
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
  if (fail) expect(strategy.getStatus().error).toContain('executor unavailable')
})

it('falls through to electron-updater quitAndInstall when the custom hook defers as legacy', async () => {
  const updater = new FakeUpdater()
  const executeInstall = vi.fn(async () => 'legacy' as const)
  const strategy = createStrategy({
    updater,
    currentVersion: '0.2.0',
    broadcast: vi.fn(),
    executeInstall
  })
  await markUpdateReady(strategy, updater)
  await strategy.apply()
  expect(executeInstall).toHaveBeenCalledOnce()
  expect(updater.quitAndInstall).toHaveBeenCalledOnce()
})
