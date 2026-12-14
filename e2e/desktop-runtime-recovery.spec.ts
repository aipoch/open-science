import { acquireRuntimeDirectorySync } from '../src/main/runtime-ownership'
import { terminateProcessTree } from '../src/main/process-tree'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { test, expect } from '@playwright/test'
import { chromium, type Browser } from 'playwright'
import { listWindowsProcesses, windowsProcessCommandLine } from '../src/main/windows-process-query'
import { processBirthIdentity } from '../src/main/process-birth-identity'
import { terminateWindowsProcessesByIdentity } from '../src/main/process-tree-windows'
import { mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import type { ElectronApplication } from 'playwright'
import type { DesktopRuntimeRecoveryState } from '../src/shared/desktop-runtime-recovery'
import {
  launchOpenScience,
  launchEnvironment,
  disconnectFixtureServiceConnection,
  closeElectronApplicationForCleanup,
  setFixtureServiceReconnectBlocked
} from './fixtures/electron-app'
import { openSettingsPage } from './fixtures/settings-preferences'
import { createProjectViaUi, homeNewProjectButton } from './fixtures/project'

type RuntimeOwner = { pid: number; port: number; generation: string }

const processHasExited = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    throw error
  }
}

const cleanupRecoveryFixture = async ({
  app,
  server,
  owner,
  env,
  root,
  storageRoot
}: {
  app?: ElectronApplication
  server?: ChildProcess
  owner?: RuntimeOwner
  env: NodeJS.ProcessEnv
  root: string
  storageRoot: string
}): Promise<void> => {
  try {
    const runtime =
      owner ??
      (await readFile(join(storageRoot, 'runtime-owner.json'), 'utf8')
        .then((value) => JSON.parse(value) as RuntimeOwner)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        }))
    if (app) {
      const desktop = app.process()
      await closeElectronApplicationForCleanup(
        {
          close: async () => {
            await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined)
            await expect
              .poll(() => desktop.exitCode !== null || desktop.signalCode !== null)
              .toBe(true)
          },
          forceClose: async () => {
            if (!(await terminateProcessTree(desktop)).reaped)
              throw new Error('Recovery fixture desktop process tree was not reaped.')
          }
        },
        { gracefulTimeoutMs: 5_000, forcedTimeoutMs: 10_000 }
      )
    }
    try {
      // The backend belongs to this unique profile even after app.close() clears the app handle.
      await promisify(execFile)(process.execPath, [resolve('cli/index.mjs'), 'stop', '--force'], {
        env,
        timeout: 30_000
      })
    } finally {
      // Only the actual fixture-spawned child can receive a signal; never signal a discovered PID.
      if (server && server.exitCode === null && server.signalCode === null) server.kill('SIGTERM')
      if (server)
        await expect.poll(() => server.exitCode !== null || server.signalCode !== null).toBe(true)
    }
    if (runtime)
      await expect.poll(() => processHasExited(runtime.pid), { timeout: 30_000 }).toBe(true)
  } catch (error) {
    throw new Error(`Recovery fixture cleanup failed; retained evidence at ${root}`, {
      cause: error
    })
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

async function waitForFixtureBackend(server: ChildProcess, storageRoot: string): Promise<void> {
  await expect
    .poll(
      async () => {
        if (server.exitCode !== null || server.signalCode)
          throw new Error('Fixture backend exited before bootstrap')
        try {
          const state = JSON.parse(await readFile(join(storageRoot, 'web-service.json'), 'utf8'))
          const token = (await readFile(join(storageRoot, 'web-token'), 'utf8')).trim()
          return (
            await fetch(`http://127.0.0.1:${state.port}/api/bootstrap`, {
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(1000)
            })
          ).ok
        } catch {
          return false
        }
      },
      { timeout: 60_000 }
    )
    .toBe(true)
}

// Uses the actual Electron main process and private pipe; no application test IPC is installed.
for (const borrowed of [false, true])
  test(`automatic recovery restores files and drafts with ${borrowed ? 'borrowed' : 'owned'} backend`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-recovery-with spaces-'))
    const roots = {
      storageRoot: join(root, 'storage'),
      userDataRoot: join(root, 'profile'),
      fakeAgentBinRoot: join(root, 'bin'),
      fakeRemoteItRoot: join(root, 'remote'),
      fakeRemoteItState: join(root, 'remote-state.json')
    }
    await mkdir(roots.storageRoot)
    const env = {
      ...launchEnvironment(roots.storageRoot),
      OPEN_SCIENCE_USER_DATA: roots.userDataRoot,
      ...(process.platform === 'darwin' && !process.env.OPEN_SCIENCE_E2E_EXECUTABLE
        ? {
            NODE_OPTIONS: `--require=${JSON.stringify(resolve('e2e/fixtures/mock-node-credentials.cjs'))}`
          }
        : {})
    }
    const server = borrowed
      ? spawn(process.execPath, [resolve('out/backend/index.cjs'), '--development', '--serve'], {
          env,
          stdio: 'ignore'
        })
      : undefined
    const serverExit = server
      ? new Promise<void>((resolve) => server.once('exit', () => resolve()))
      : undefined
    let app: ElectronApplication | undefined
    let owner: RuntimeOwner | undefined
    try {
      if (server) await waitForFixtureBackend(server, roots.storageRoot)
      app = await launchOpenScience(roots, false, false, roots.fakeRemoteItRoot, 'hidden', false)
      const page = await app.firstWindow()
      await expect
        .poll(() => page.evaluate(() => window.api?.databaseStartup.getState()), {
          timeout: 60_000
        })
        .toMatchObject({ phase: 'ready' })
      await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
      await expect
        .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()))
        .toMatchObject({ phase: 'connected' })
      owner = JSON.parse(
        await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8')
      ) as RuntimeOwner
      await page.evaluate(() => window.api.settings.markOnboardingComplete())
      await page.reload({ waitUntil: 'domcontentloaded' })
      await createProjectViaUi(page, 'Recovery file fixture')
      await expect(page.getByRole('textbox', { name: 'Ask anything' })).toBeVisible()
      const seeded = await page.evaluate(
        async (imageCount) => {
          const project = (await window.api.projects.list()).find(
            (entry) => entry.name === 'Recovery file fixture'
          )!
          const image = Uint8Array.from(
            atob(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
            ),
            (char) => char.charCodeAt(0)
          )
          const sessionId = 'recovery-files-session'
          await window.api.sessions.saveSession({
            id: sessionId,
            projectId: project.id,
            title: 'Recovery files',
            cwd: (await window.api.storage.getInfo()).dataRoot,
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
            messages: []
          })
          const attachments = []
          for (let index = 0; index < imageCount; index++) {
            const transferId = crypto.randomUUID()
            await window.api.uploads.beginTransfer({
              transferId,
              name: `recovery-image-${index}.png`,
              mimeType: 'image/png',
              size: image.length
            })
            await window.api.uploads.appendTransfer({ transferId, offset: 0, chunk: image })
            attachments.push(await window.api.uploads.finishTransfer({ transferId }))
          }
          await window.api.uploads.finalizeSession({
            projectId: project.id,
            sessionId,
            attachments
          })
          return { projectId: project.id, sessionId }
        },
        borrowed ? 1 : 5
      )
      if (!borrowed)
        await app.evaluate(({ ipcMain }) => {
          type Probe = {
            release?: () => void
            active: number
            maximum: number
            starts: number
            byteLimits: number[]
          }
          const probe: Probe = { active: 0, maximum: 0, starts: 0, byteLimits: [] }
          ;(globalThis as typeof globalThis & { thumbnailProbe: Probe }).thumbnailProbe = probe
          const gate = new Promise<void>((resolve) => {
            probe.release = resolve
          })
          const handlers = Reflect.get(ipcMain, '_invokeHandlers') as Map<
            string,
            (event: unknown, request: { path: string; maxBytes: number }) => Promise<unknown>
          >
          const original = handlers.get('uploads:read-preview')!
          if (!original) throw new Error('Upload preview handler missing')
          handlers.set('uploads:read-preview', async (event, request) => {
            probe.active++
            probe.maximum = Math.max(probe.maximum, probe.active)
            probe.starts++
            probe.byteLimits.push(request.maxBytes)
            try {
              await gate
              return await original(event, request)
            } finally {
              probe.active--
            }
          })
        })
      const composer = page.getByRole('textbox', { name: 'Ask anything' })
      await composer.fill('Keep this unsent draft @recovery')
      await expect(
        page.getByRole('option').filter({ hasText: 'recovery-image' }).first()
      ).toBeVisible()
      if (!borrowed) {
        // One real IPC smoke covers the shared physical budget across popup instances.
        await expect
          .poll(() =>
            app!.evaluate(
              () =>
                (globalThis as typeof globalThis & { thumbnailProbe: { starts: number } })
                  .thumbnailProbe.starts
            )
          )
          .toBe(4)
        await composer.press('Escape')
        await composer.fill('Keep this unsent draft @recovery')
        await expect(page.getByRole('option').first()).toBeVisible()
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            )
        )
        expect(
          await app.evaluate(() => {
            const probe = (
              globalThis as typeof globalThis & {
                thumbnailProbe: { active: number; maximum: number; starts: number }
              }
            ).thumbnailProbe
            return { active: probe.active, maximum: probe.maximum, starts: probe.starts }
          })
        ).toEqual({ active: 4, maximum: 4, starts: 4 })
        await app.evaluate(() =>
          (
            globalThis as typeof globalThis & { thumbnailProbe: { release(): void } }
          ).thumbnailProbe.release()
        )
        await expect
          .poll(() =>
            app!.evaluate(() => {
              const probe = (
                globalThis as typeof globalThis & {
                  thumbnailProbe: { active: number; starts: number }
                }
              ).thumbnailProbe
              return probe.starts > 4 && probe.active === 0
            })
          )
          .toBe(true)
        const probe = await app.evaluate(
          () =>
            (
              globalThis as typeof globalThis & {
                thumbnailProbe: { maximum: number; byteLimits: number[] }
              }
            ).thumbnailProbe
        )
        expect(probe.maximum).toBe(4)
        expect(probe.byteLimits.every((limit) => limit === 256 * 1024)).toBe(true)
      }
      await page.evaluate(async (request) => {
        await Promise.all([
          window.api.settings.getSettings(),
          window.api.compute.list(),
          window.api.sessions.loadOne(request)
        ])
      }, seeded)
      // Observe recovery through the real preload/IPC event boundary without external internet.
      await app.evaluate(({ ipcMain, powerMonitor }) => {
        const handlers = (
          ipcMain as typeof ipcMain & {
            _invokeHandlers: Map<string, (...args: unknown[]) => unknown>
          }
        )._invokeHandlers
        const original = handlers.get('network:check-connectivity')!
        if (!original) throw new Error('Network handler missing')
        const probe = { calls: 0 }
        ;(
          globalThis as typeof globalThis & { recoveryNetworkProbe: typeof probe }
        ).recoveryNetworkProbe = probe
        const check = (): boolean => {
          probe.calls++
          return true
        }
        handlers.set('network:check-connectivity', check)
        // Recovery re-registers the relay. Keep observing the new public IPC handler too.
        const handle = ipcMain.handle.bind(ipcMain)
        ipcMain.handle = (channel, listener) =>
          handle(channel, channel === 'network:check-connectivity' ? check : listener)
        powerMonitor.emit('resume')
      })
      await expect
        .poll(() =>
          app!.evaluate(
            () =>
              (globalThis as typeof globalThis & { recoveryNetworkProbe: { calls: number } })
                .recoveryNetworkProbe.calls
          )
        )
        .toBeGreaterThan(0)
      const networkChecksBeforeLoss = await app.evaluate(
        () =>
          (globalThis as typeof globalThis & { recoveryNetworkProbe: { calls: number } })
            .recoveryNetworkProbe.calls
      )
      const before = owner
      await app.evaluate(setFixtureServiceReconnectBlocked, true)
      expect(await app.evaluate(disconnectFixtureServiceConnection)).toEqual({
        url: 'ws://localhost/desktop',
        destroyed: true
      })
      await expect(
        page
          .getByTestId('local-service-recovery')
          .getByRole('heading', { name: 'Reconnecting…', exact: true })
      ).toBeVisible()
      await app.evaluate(setFixtureServiceReconnectBlocked, false)
      await expect
        .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()), { timeout: 20_000 })
        .toMatchObject({ phase: 'connected' })
      await expect(
        page
          .getByTestId('local-service-recovery')
          .getByRole('heading', { name: 'Reconnecting…', exact: true })
      ).not.toBeVisible()
      await expect
        .poll(() =>
          app!.evaluate(
            () =>
              (globalThis as typeof globalThis & { recoveryNetworkProbe: { calls: number } })
                .recoveryNetworkProbe.calls
          )
        )
        .toBeGreaterThan(networkChecksBeforeLoss)
      await expect(composer).toContainText('Keep this unsent draft')
      await composer.fill('Keep this unsent draft @recovery-image-0')
      const selected = page.getByRole('option').filter({ hasText: 'recovery-image-0.png' })
      await expect(selected).toBeVisible()
      await selected.click()
      await expect(composer).toContainText('Keep this unsent draft')
      await expect(composer).toContainText('recovery-image-0.png')
      expect(
        (await page.evaluate(() => window.api.sessions.loadAll())).sessions.every(
          (entry) => entry.messages.length === 0
        )
      ).toBe(true)

      expect(
        JSON.parse(await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8'))
      ).toEqual(before)
      await page.evaluate(async () => {
        await window.api.settings.getSettings()
        await window.api.sessions.list()
        await window.api.compute.list()
      })
      const savedBeforeLoss = await page.evaluate(
        (request) => window.api.sessions.loadOne(request),
        seeded
      )
      await app.evaluate(setFixtureServiceReconnectBlocked, true)
      const settings = await openSettingsPage(page, 'Network')
      await settings.getByRole('button', { name: 'Configure proxy' }).click()
      const proxyMode = settings.getByRole('combobox', { name: 'Proxy mode' })
      await proxyMode.click()
      await page.getByRole('option', { name: 'Direct', exact: true }).click()
      const save = settings.getByRole('button', { name: 'Save', exact: true })
      await save.focus()
      const saveBounds = (await save.boundingBox())!
      const lostTitle = 'saved-once-response-loss-fixture'
      await app.evaluate((_electron, marker) => {
        type Pipe = {
          readable?: boolean
          writable?: boolean
          _handle?: { constructor: { name: string } }
          [key: symbol]: unknown
          emit(event: string, ...args: unknown[]): boolean
          destroy(): void
        }
        const handles = (
          process as NodeJS.Process & { _getActiveHandles(): Pipe[] }
        )._getActiveHandles()
        const pipe = handles.find(
          (handle) =>
            handle.readable &&
            handle.writable &&
            handle._handle?.constructor.name === 'Pipe' &&
            Object.getOwnPropertySymbols(handle).some((key) => {
              const owner = handle[key] as
                { _socket?: Pipe; url?: string; readyState?: number } | undefined
              return (
                owner?._socket === handle &&
                owner.url === 'ws://localhost/desktop' &&
                owner.readyState === 1
              )
            })
        )!
        if (!pipe) throw new Error('Desktop pipe missing')
        const emit = pipe.emit
        pipe.emit = function (event, ...args): boolean {
          if (
            event === 'data' &&
            Buffer.isBuffer(args[0]) &&
            args[0].includes(Buffer.from(marker))
          ) {
            pipe.emit = emit
            pipe.destroy()
            return true
          }
          return emit.call(this, event, ...args)
        }
      }, lostTitle)
      const saveOutcome = await page.evaluate(
        async ({ session, title }) => {
          try {
            await window.api.sessions.saveSession({ ...session!, title })
            return 'unexpected success'
          } catch (error) {
            return error && typeof error === 'object' && 'message' in error
              ? error.message
              : String(error)
          }
        },
        { session: savedBeforeLoss, title: lostTitle }
      )
      expect(saveOutcome).toContain('result of a submitted operation is unknown')
      const recoveryDialog = page.getByRole('dialog', { name: 'Reconnecting…', exact: true })
      await expect(recoveryDialog).toBeVisible()
      const savePoint = {
        x: saveBounds.x + saveBounds.width / 2,
        y: saveBounds.y + saveBounds.height / 2
      }
      expect(
        await page.evaluate(
          ({ x, y }) =>
            document.elementFromPoint(x, y)?.closest('[data-slot="settings-dialog"]') === null,
          savePoint
        )
      ).toBe(true)
      await page.mouse.click(savePoint.x, savePoint.y)
      await page.keyboard.press('Escape')
      await page.keyboard.press('Tab')
      expect(await recoveryDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
      await page.screenshot({ path: test.info().outputPath('proxy-disconnected.png') })
      await app.evaluate(setFixtureServiceReconnectBlocked, false)
      await expect
        .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()), { timeout: 20_000 })
        .toMatchObject({ phase: 'connected' })
      await expect(proxyMode).toHaveText('Direct')
      expect(
        (await page.evaluate(() => window.api.settings.getSettings())).networkProxy?.mode ??
          'system'
      ).toBe('system')
      await save.click()
      await expect(settings.getByText('Proxy settings saved.')).toBeVisible()
      await page.screenshot({ path: test.info().outputPath('proxy-restored.png') })
      await page.keyboard.press('Escape')
      const savedAfterRecovery = await page.evaluate(
        (request) => window.api.sessions.loadOne(request),
        seeded
      )
      expect(savedAfterRecovery?.title).toBe(lostTitle)
      expect(savedAfterRecovery?.revision).toBe((savedBeforeLoss?.revision ?? 0) + 1)
      await expect(composer).toContainText('Keep this unsent draft')
      expect(
        JSON.parse(await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8'))
      ).toEqual(before)
      const token = (await readFile(join(roots.storageRoot, 'web-token'), 'utf8')).trim()
      const health = await fetch(`http://127.0.0.1:${before.port}/owner`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-open-science-runtime-generation': before.generation
        },
        signal: AbortSignal.timeout(5000)
      })
      expect(health.status).toBe(200)
      expect(await health.json()).toMatchObject({ pid: before.pid, generation: before.generation })
      expect(processHasExited(before.pid)).toBe(false)
      await app.close()
      app = undefined
      if (server) {
        expect(server.exitCode).toBeNull()
        expect(
          JSON.parse(await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8'))
        ).toEqual(before)
        await promisify(execFile)(process.execPath, [resolve('cli/index.mjs'), 'stop', '--force'], {
          env,
          timeout: 30_000
        })
        await serverExit
        expect(server.exitCode).toBe(0)
      } else {
        await expect.poll(() => processHasExited(before.pid), { timeout: 30_000 }).toBe(true)
      }
    } finally {
      await cleanupRecoveryFixture({
        app,
        server,
        owner,
        env,
        root,
        storageRoot: roots.storageRoot
      })
    }
  })

// eslint-disable-next-line no-empty-pattern
test('exits from the recovery notice when the original backend has really stopped', async ({}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), 'open-science-unavailable-recovery-with spaces-'))
  const roots = {
    storageRoot: join(root, 'storage'),
    userDataRoot: join(root, 'profile'),
    fakeAgentBinRoot: join(root, 'bin'),
    fakeRemoteItRoot: join(root, 'remote'),
    fakeRemoteItState: join(root, 'remote.json')
  }
  await mkdir(roots.storageRoot)
  const env = {
    ...launchEnvironment(roots.storageRoot),
    OPEN_SCIENCE_USER_DATA: roots.userDataRoot
  }
  let app: ElectronApplication | undefined
  let owner: RuntimeOwner | undefined
  try {
    app = await launchOpenScience(roots, false, false, roots.fakeRemoteItRoot, 'hidden', false)
    await app.evaluate(({ dialog }) => {
      dialog.showErrorBox = (_title, message) => {
        process
          .getBuiltinModule('node:fs')
          .writeFileSync(
            process.env.OPEN_SCIENCE_CONFIG_ROOT + '/unexpected-error-box.txt',
            message
          )
      }
    })
    const page = await app.firstWindow()
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    await expect
      .poll(() => page.evaluate(() => window.api?.desktopRuntime?.getState()), { timeout: 60_000 })
      .toMatchObject({ phase: 'connected' })
    await expect
      .poll(() => page.evaluate(() => window.api.databaseStartup.getState()), { timeout: 60_000 })
      .toMatchObject({ phase: 'ready' })
    owner = JSON.parse(
      await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8')
    ) as RuntimeOwner
    await page.evaluate(() => window.api.settings.markOnboardingComplete())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(homeNewProjectButton(page)).toBeVisible()
    try {
      await promisify(execFile)(process.execPath, [resolve('cli/index.mjs'), 'stop', '--force'], {
        env,
        timeout: 30_000
      })
    } catch (error) {
      const processes = await promisify(execFile)('ps', [
        '-o',
        'pid=,ppid=,stat=,etime=,command=',
        '-p',
        `${owner!.pid},${app.process().pid}`
      ]).catch(() => ({ stdout: 'Unavailable' }))
      let directoryLock: string
      try {
        acquireRuntimeDirectorySync(roots.storageRoot).release()
        directoryLock = 'available'
      } catch (lockError) {
        directoryLock = String(lockError)
      }
      const evidence = {
        at: new Date().toISOString(),
        processes: processes.stdout,
        directoryLock,
        exitRecord: await readFile(join(roots.storageRoot, 'runtime-exit.json'), 'utf8').catch(
          () => 'missing'
        ),
        owner: await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8').catch(
          () => 'missing'
        )
      }
      console.log('CLI stop failure evidence', JSON.stringify(evidence))
      await testInfo.attach('cli-stop-failure', {
        body: JSON.stringify(evidence),
        contentType: 'application/json'
      })
      throw error
    }
    expect(
      await readFile(join(roots.storageRoot, 'unexpected-error-box.txt'), 'utf8').catch(() => '')
    ).toBe('')
    await expect
      .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()))
      .toMatchObject({ phase: 'unavailable', reason: 'service-stopped' })
    if (process.platform === 'win32') {
      const stopped = await page.evaluate(() => window.api.desktopRuntime!.getState())
      await page
        .getByTestId('local-service-recovery')
        .getByRole('button', { name: 'Retry', exact: true })
        .click()
      await expect
        .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()), { timeout: 30_000 })
        .toMatchObject({ phase: 'connected', restartedGeneration: expect.any(String) })
      const restarted = await page.evaluate(() => window.api.desktopRuntime!.getState())
      expect(restarted.generation).not.toBe(stopped.generation)
      await promisify(execFile)(process.execPath, [resolve('cli/index.mjs'), 'stop', '--force'], {
        env,
        timeout: 30_000
      })
      await expect
        .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()))
        .toMatchObject({ phase: 'unavailable', reason: 'service-stopped' })
    }
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
    })
    const desktopProcess = app.process()
    await page.getByRole('button', { name: 'Quit', exact: true }).click()
    await page
      .getByRole('alertdialog', { name: 'Saving is not finished' })
      .getByRole('button', { name: 'Force quit', exact: true })
      .click()
    await expect.poll(() => desktopProcess.exitCode, { timeout: 10_000 }).toBe(0)
    app = undefined
  } finally {
    for (const [name, path] of [
      ['runtime-log', join(roots.storageRoot, 'logs', 'main.log')],
      ['desktop-log', join(roots.userDataRoot, 'desktop-logs', 'main.log')],
      ['error-box', join(roots.storageRoot, 'unexpected-error-box.txt')]
    ])
      await testInfo.attach(name, {
        body: await readFile(path).catch(() => Buffer.from('Unavailable')),
        contentType: 'text/plain'
      })
    await cleanupRecoveryFixture({ app, owner, env, root, storageRoot: roots.storageRoot })
  }
})

for (const scenario of [
  'native quit',
  'native quit without window',
  'repeated notice quit',
  'quit after failed reconnects',
  'connection loss during quit',
  'connection loss after quit preflight',
  'system shutdown',
  'system shutdown during confirmation'
] as const)
  test(`disconnected desktop handles ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-disconnected-quit-with spaces-'))
    const roots = {
      storageRoot: join(root, 'storage'),
      userDataRoot: join(root, 'profile'),
      fakeAgentBinRoot: join(root, 'bin'),
      fakeRemoteItRoot: join(root, 'remote'),
      fakeRemoteItState: join(root, 'remote.json')
    }
    await mkdir(roots.storageRoot)
    const env = {
      ...launchEnvironment(roots.storageRoot),
      OPEN_SCIENCE_USER_DATA: roots.userDataRoot
    }
    let app: ElectronApplication | undefined
    let owner: RuntimeOwner | undefined
    try {
      app = await launchOpenScience(roots, false, false, roots.fakeRemoteItRoot, 'hidden', false)
      const page = await app.firstWindow()
      await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
      await expect
        .poll(() => page.evaluate(() => window.api?.databaseStartup.getState()), {
          timeout: 60_000
        })
        .toMatchObject({ phase: 'ready' })
      owner = JSON.parse(
        await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8')
      ) as RuntimeOwner
      await page.evaluate(() => window.api.settings.markOnboardingComplete())
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(homeNewProjectButton(page)).toBeVisible()
      await app.evaluate(setFixtureServiceReconnectBlocked, true)
      await app.evaluate(
        disconnectFixtureServiceConnection,
        scenario === 'connection loss during quit'
          ? 'during-preflight'
          : scenario === 'connection loss after quit preflight'
            ? 'after-preflight'
            : undefined
      )
      await expect
        .poll(() => page.evaluate(() => window.api.desktopRuntime?.getState()))
        .toMatchObject({
          phase:
            scenario === 'connection loss during quit' ||
            scenario === 'connection loss after quit preflight'
              ? 'connected'
              : 'disconnected'
        })
      if (scenario === 'quit after failed reconnects') {
        await expect
          .poll(
            async () => {
              const state = await page.evaluate(() => window.api.desktopRuntime!.getState())
              if (state.phase === 'disconnected' || state.phase === 'unavailable')
                return state.reason
              return undefined
            },
            { timeout: 45_000 }
          )
          .toBe('recovery-timeout')
        const recovery = page.getByTestId('local-service-recovery')
        await expect(
          recovery.getByRole('heading', { name: 'Could not reconnect', exact: true })
        ).toBeVisible()
        await expect(recovery.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
      }
      const relaunchMarker = join(root, 'unexpected-relaunch')
      if (scenario === 'quit after failed reconnects') {
        await app.evaluate(({ app }, marker) => {
          app.relaunch = () => process.getBuiltinModule('node:fs')!.writeFileSync(marker, '')
        }, relaunchMarker)
      }
      if (scenario === 'native quit without window') {
        await app.evaluate(({ dialog }) => {
          dialog.showMessageBox = (async (...args: unknown[]) => {
            const options = args.at(-1) as { message: string }
            if (!['Quit Open-Science?', 'Saving is not finished'].includes(options.message))
              throw new Error(`Unexpected native quit confirmation: ${options.message}`)
            return {
              response: options.message === 'Saving is not finished' ? 2 : 1,
              checkboxChecked: false
            }
          }) as typeof dialog.showMessageBox
        })
      }
      const desktopProcess = app.process()
      if (scenario === 'system shutdown') {
        if (process.platform === 'win32') {
          await app.evaluate(() => {
            setImmediate(() => process.emit('SIGTERM'))
          })
        } else desktopProcess.kill('SIGTERM')
      } else if (scenario === 'quit after failed reconnects') {
        await page.getByRole('button', { name: 'Quit and reopen', exact: true }).click()
      } else if (scenario === 'repeated notice quit') {
        await page
          .evaluate(() => {
            void window.api.desktopRuntime!.quit()
            void window.api.desktopRuntime!.quit()
          })
          .catch((error: unknown) => {
            if (!page.isClosed()) throw error
          })
      } else {
        await app.evaluate(({ app, BrowserWindow }, noWindow) => {
          if (noWindow) for (const window of BrowserWindow.getAllWindows()) window.destroy()
          app.quit()
        }, scenario === 'native quit without window')
      }
      if (scenario !== 'system shutdown' && scenario !== 'native quit without window') {
        const confirmation = page.getByRole('alertdialog', { name: 'Saving is not finished' })
        await expect(confirmation).toBeVisible()
        if (scenario === 'system shutdown during confirmation') {
          if (process.platform === 'win32') {
            await app.evaluate(() => {
              setImmediate(() => process.emit('SIGTERM'))
            })
          } else desktopProcess.kill('SIGTERM')
        } else {
          await confirmation.getByRole('button', { name: 'Stay', exact: true }).click()
          await expect(confirmation).not.toBeVisible()
          expect(desktopProcess.exitCode).toBeNull()
          await expect
            .poll(() => page.evaluate(() => window.api.desktopRuntime!.getState()))
            .toMatchObject({ closing: false })
          await app.evaluate(({ app }) => app.quit())
          await confirmation.getByRole('button', { name: 'Force quit', exact: true }).click()
        }
      }
      await expect.poll(() => desktopProcess.exitCode, { timeout: 15_000 }).toBe(0)
      if (scenario === 'quit after failed reconnects')
        await expect(readFile(relaunchMarker)).rejects.toMatchObject({ code: 'ENOENT' })
      app = undefined
    } finally {
      await cleanupRecoveryFixture({ app, owner, env, root, storageRoot: roots.storageRoot })
    }
  })

// eslint-disable-next-line no-empty-pattern
test('Windows reconnects twice with active Cookie stores after the cold inventory expires', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'Requires native Windows Chromium and DPAPI')
  test.setTimeout(260_000)
  const root = await mkdtemp(join(tmpdir(), 'windows-cookie-recovery-'))
  const relaunchMarker = `--open-science-e2e-recovery-launch=${root}`
  const usingRelaunchPid = (commandLine: string | undefined): boolean =>
    commandLine !== undefined &&
    commandLine.includes(relaunchMarker) &&
    !commandLine.includes('--type=')
  let reopenedBrowser: Browser | undefined
  let executablePath: string | undefined
  const roots = {
    storageRoot: join(root, 'storage'),
    userDataRoot: join(root, 'profile'),
    fakeAgentBinRoot: join(root, 'bin'),
    fakeRemoteItRoot: join(root, 'remote'),
    fakeRemoteItState: join(root, 'remote-state.json')
  }
  await mkdir(roots.storageRoot)
  const env = {
    ...launchEnvironment(roots.storageRoot),
    OPEN_SCIENCE_USER_DATA: roots.userDataRoot
  }
  const key = 'sk-recovery-fixture-rotated'
  const authorizations: (string | undefined)[] = []
  const gateway = createServer((request, response) => {
    authorizations.push(request.headers.authorization)
    request.resume()
    response.writeHead(request.headers.authorization === `Bearer ${key}` ? 200 : 401, {
      'content-type': 'application/json'
    })
    response.end(
      JSON.stringify({
        id: 'windows-recovery-fixture',
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }
        ]
      })
    )
  })
  await new Promise<void>((resolve, reject) => {
    gateway.once('error', reject)
    gateway.listen(0, '127.0.0.1', resolve)
  })

  // Keep a child handle so only this test's own backend can be terminated.
  const server = spawn(
    process.execPath,
    [resolve('out/backend/index.cjs'), '--development', '--serve=0'],
    { env, stdio: 'ignore' }
  )
  let app: ElectronApplication | undefined
  try {
    await waitForFixtureBackend(server, roots.storageRoot)
    app = await launchOpenScience(roots, false, false, roots.fakeRemoteItRoot, 'hidden', false)
    const page = await app.firstWindow()
    const startedAt = Date.now()
    await expect
      .poll(() => page.evaluate(() => window.api?.databaseStartup.getState()), {
        timeout: 60_000
      })
      .toMatchObject({ phase: 'ready' })
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    const readOwner = async (): Promise<RuntimeOwner> =>
      JSON.parse(await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8'))
    expect((await readOwner()).pid).toBe(server.pid)
    await page.evaluate(() => window.api.settings.markOnboardingComplete())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await createProjectViaUi(page, 'Windows recovery fixture')
    const composer = page.getByRole('textbox', { name: 'Ask anything' })
    const draft = 'Keep this unsent Windows recovery draft'
    await composer.fill(draft)

    const profile = await app.evaluate(async ({ app, session, safeStorage }) => {
      const cookieStores = [session.defaultSession, session.fromPartition('persist:recovery-one')]
      for (const [index, store] of cookieStores.entries()) {
        await store.cookies.set({
          url: 'https://fixture.invalid/',
          name: 'recovery',
          value: `preserved-${index}`,
          expirationDate: Math.floor(Date.now() / 1000) + 3600
        })
        await store.cookies.flushStore()
      }
      return {
        pid: process.pid,
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        systemEncryption: safeStorage.isEncryptionAvailable(),
        app: app.getName(),
        storagePaths: cookieStores.map((store) => store.storagePath)
      }
    })
    expect(profile.systemEncryption).toBe(true)
    // Keep actual launcher child handles before unref. A recorded PID alone cannot authorize a signal.
    await app.evaluate(() => {
      const children = new Map<number, import('node:child_process').ChildProcess>()
      Object.assign(globalThis, { recoveryChildren: children })
      const { ChildProcess } = process.getBuiltinModule('node:child_process')
      const unref = ChildProcess.prototype.unref
      ChildProcess.prototype.unref = function (): void {
        const pid = this.pid
        if (pid && this.spawnargs.includes('--desktop') && this.spawnargs.includes('--serve')) {
          children.set(pid, this)
          this.once('exit', () => children.delete(pid))
        }
        return unref.call(this)
      }
    })
    const killReplacement = (pid: number): Promise<boolean | undefined> =>
      app!.evaluate((_electron, pid) => {
        const children = Reflect.get(globalThis, 'recoveryChildren') as Map<
          number,
          import('node:child_process').ChildProcess
        >
        return children.get(pid)?.kill('SIGKILL')
      }, pid)
    const baseUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
    const provider = await page.evaluate(
      async ({ baseUrl, key }) => {
        const snapshot = await window.api.settings.upsertProvider({
          type: 'custom',
          name: 'Windows recovery provider',
          baseUrl,
          model: 'fixture-model',
          apiEndpoints: ['chat-completions'],
          key
        })
        return snapshot.providers.find((entry) => entry.name === 'Windows recovery provider')!.id
      },
      { baseUrl, key }
    )

    // Wall time is part of the protocol shared by independent Electron and Node clocks.
    await new Promise((resolve) => setTimeout(resolve, 61_000))
    const files = await Promise.all(
      profile.storagePaths.map(async (storagePath) => {
        expect(storagePath).toBeTruthy()
        return Promise.all(
          ['Cookies', 'Network/Cookies'].map(async (candidate) => {
            const path = join(storagePath!, candidate)
            const file = relative(roots.userDataRoot, path)
            try {
              const handle = await open(path, 'r')
              await handle.close()
              return { file, result: 'readable' }
            } catch (error) {
              return { file, result: (error as NodeJS.ErrnoException).code }
            }
          })
        )
      })
    )
    await testInfo.attach('windows-cookie-locks', {
      body: JSON.stringify(
        { ...profile, storagePaths: undefined, files, elapsedMs: Date.now() - startedAt },
        null,
        2
      ),
      contentType: 'application/json'
    })
    for (const candidates of files)
      expect(candidates.map(({ result }) => result)).toContain('EBUSY')

    const getState = (): Promise<DesktopRuntimeRecoveryState> =>
      page.evaluate(() => window.api.desktopRuntime!.getState())
    const surface = page.getByTestId('local-service-recovery')
    const screenshot = async (name: string): Promise<void> => {
      const path = testInfo.outputPath(`${name}.png`)
      await page.screenshot({ path, animations: 'disabled' })
      await testInfo.attach(name, { path, contentType: 'image/png' })
    }
    const states = []
    for (const crash of [0, 1]) {
      const before = await getState()
      expect(before.phase).toBe('connected')
      const killed =
        crash === 0 ? server.kill('SIGKILL') : await killReplacement((await readOwner()).pid)
      expect(killed).toBe(true)
      if (crash === 0) {
        await expect(
          surface.getByRole('heading', { name: 'Reconnecting…', exact: true })
        ).toBeVisible()
        expect(await surface.getByRole('button').count()).toBe(0)
        expect(await surface.locator('details').count()).toBe(0)
        await screenshot('reconnecting-en')
      }
      await expect
        .poll(
          async () => {
            const state = await getState()
            return (
              state.phase === 'connected' &&
              !!state.restartedGeneration &&
              state.restartedGeneration !== before.generation
            )
          },
          { timeout: 25_000 }
        )
        .toBe(true)
      states.push({
        previousGeneration: before.generation,
        generation: (await getState()).generation,
        replacementPid: (await readOwner()).pid
      })
      expect(
        await page.evaluate(
          (id) => window.api.settings.validateProvider({ providerId: id }),
          provider
        )
      ).toMatchObject({ ok: true })
      expect(authorizations.splice(0)).toContain(`Bearer ${key}`)
      await expect(composer).toContainText(draft)
      expect(
        await app.evaluate(async ({ session }) =>
          Promise.all(
            [session.defaultSession, session.fromPartition('persist:recovery-one')].map(
              async (store) => (await store.cookies.get({ name: 'recovery' }))[0]?.value
            )
          )
        )
      ).toEqual(['preserved-0', 'preserved-1'])
    }
    await testInfo.attach('successful-recoveries', {
      body: JSON.stringify(states, null, 2),
      contentType: 'application/json'
    })

    // A third real backend crash reaches the configured crash limit.
    expect(await killReplacement((await readOwner()).pid)).toBe(true)
    await expect(
      surface.getByRole('heading', { name: 'Could not reconnect', exact: true })
    ).toBeVisible()
    await expect(surface.getByText('Quit and reopen Open-Science.', { exact: true })).toBeVisible()
    await expect(surface.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
    await expect(surface.locator('details')).not.toHaveAttribute('open', '')
    await screenshot('could-not-reconnect-en')
    const failure = await getState()
    expect(failure.reason).toBe('crash-limit')
    // Inject a renderer conflict using the quit handshake and its real request ID.
    await page.evaluate(() => {
      window.api.sessions.onFlushRequest!(({ requestId }) => {
        window.api.sessions.sendFlushResponse!({ requestId, status: 'conflict' })
      })
    })
    const desktop = app.process()
    // Reserve a loopback endpoint to observe the actual replacement renderer.
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((resolve, reject) =>
      probe.close((error) => (error ? reject(error) : resolve()))
    )
    executablePath = desktop.spawnfile
    await app.evaluate(
      (_electron, { port, marker }) => {
        process.argv.push(`--remote-debugging-port=${port}`, marker)
      },
      { port, marker: relaunchMarker }
    )
    await surface.getByRole('button', { name: 'Quit and reopen', exact: true }).click()
    const confirmation = page.getByRole('alertdialog', { name: 'Saving is not finished' })
    await expect(confirmation).toBeVisible()
    await expect(page.getByText('Quit was canceled', { exact: true })).not.toBeVisible()
    await screenshot('quit-confirmation-en')
    // A duplicate request while consent is pending must not schedule a second launch.
    await page.evaluate(() => window.api.desktopRuntime!.quitAndReopen())
    await confirmation.getByRole('button', { name: 'Force quit', exact: true }).click()
    await expect.poll(() => desktop.exitCode, { timeout: 15_000 }).toBe(0)
    app = undefined
    const desktopLog = await readFile(join(roots.userDataRoot, 'desktop-logs', 'main.log'), 'utf8')
    const preflightConflicted = desktopLog.includes('"rendererPreflightOutcome":"conflict"')
    expect(preflightConflicted).toBe(true)
    const endpoint = `http://127.0.0.1:${port}`
    await expect
      .poll(
        async () => {
          try {
            return (await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) }))
              .ok
          } catch {
            return false
          }
        },
        { timeout: 30_000 }
      )
      .toBe(true)
    reopenedBrowser = await chromium.connectOverCDP(endpoint)
    const context = reopenedBrowser.contexts()[0]!
    const reopened = context.pages()[0] ?? (await context.waitForEvent('page'))
    await expect
      .poll(() => reopened.evaluate(() => window.api?.desktopRuntime?.getState()), {
        timeout: 30_000
      })
      .toMatchObject({ phase: 'connected', closing: false })
    await expect(homeNewProjectButton(reopened)).toBeVisible()
    const reopenedOwner = await readOwner()
    expect(reopenedOwner.generation).not.toBe(failure.generation)
    await testInfo.attach('restart-after-failed-recovery', {
      body: JSON.stringify(
        { failure, preflightConflicted, desktopExitCode: desktop.exitCode, reopenedOwner },
        null,
        2
      ),
      contentType: 'application/json'
    })
    // Give the relaunched Electron instance time to close its Chromium stores and helpers.
    await reopened
      .evaluate(() => {
        void window.api.desktopRuntime!.quit()
      })
      .catch((error: unknown) => {
        if (!reopened.isClosed()) throw error
      })
  } finally {
    try {
      await reopenedBrowser?.close()
      if (executablePath) {
        const owned = new Map<number, string>()
        for (const candidate of listWindowsProcesses()) {
          if (candidate.executablePath?.toLowerCase() !== executablePath.toLowerCase()) continue
          const identity = processBirthIdentity(candidate.pid)
          if (identity && usingRelaunchPid(windowsProcessCommandLine(candidate.pid)))
            owned.set(candidate.pid, identity)
        }
        if (reopenedBrowser && owned.size > 0) {
          // Playwright's connection state can outlive the remote Electron process.
          // Wait for the observed Windows processes to close, then reap any stragglers.
          await expect
            .poll(
              () => [...owned].every(([pid, identity]) => processBirthIdentity(pid) !== identity),
              {
                timeout: 5000
              }
            )
            .toBe(true)
            .catch(() => undefined)
        }
        await terminateWindowsProcessesByIdentity(owned, Date.now() + 5000)
      }
      await cleanupRecoveryFixture({ app, server, env, root, storageRoot: roots.storageRoot })
    } finally {
      gateway.closeAllConnections()
      await new Promise<void>((resolve) => gateway.close(() => resolve()))
    }
  }
})
