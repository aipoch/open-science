import { acquireRuntimeDirectorySync } from '../src/main/runtime-ownership'
import { terminateProcessTree } from '../src/main/process-tree'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { test, expect } from '@playwright/test'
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

type LiveProofScenario = 'control' | 'encrypt once' | 'encrypt twice' | 'timeout once'
const syntheticProofError = 'synthetic-live-proof-exception-must-not-be-logged'

type LiveProofObservation = {
  pid: number
  launchedAt: number
  challengeAt?: number
  exitedAt?: number
  previousExited: boolean
}

function observeLiveProof(
  { safeStorage }: typeof import('electron'),
  { scenario, marker }: { scenario: LiveProofScenario; marker: string }
): void {
  // The Electron debugger is the only injection surface. All credential checks still run in
  // the ordinary Node backend, and only the reply for the selected challenge is affected.
  const attempts: LiveProofObservation[] = []
  const ids = new Set<string>()
  const nonces = new Set<string>()
  let encryptions = 0
  Reflect.set(globalThis, 'liveProofObservation', () => ({
    attempts,
    encryptions,
    distinctAttempts: ids.size,
    distinctNonces: nonces.size
  }))
  const encrypt = safeStorage.encryptString.bind(safeStorage)
  safeStorage.encryptString = (plaintext) => {
    if (plaintext.startsWith('{"challenge":"open-science:windows-recovery:v1:')) {
      encryptions++
      if (scenario === 'encrypt twice' || (scenario === 'encrypt once' && encryptions === 1))
        throw new Error(marker)
    }
    return encrypt(plaintext)
  }

  const { ChildProcess } = process.getBuiltinModule('node:child_process')!
  const prototype = ChildProcess.prototype as import('node:child_process').ChildProcess & {
    spawn(options: unknown): number
  }
  const spawn = prototype.spawn
  prototype.spawn = function (options: unknown): number {
    const previous = attempts.at(-1)
    const previousExited = previous === undefined || previous.exitedAt !== undefined
    const result = spawn.call(this, options)
    const pid = this.pid
    if (!pid || !this.spawnargs.includes('--desktop') || !this.spawnargs.includes('--serve'))
      return result
    const observation: LiveProofObservation = { pid, launchedAt: Date.now(), previousExited }
    attempts.push(observation)
    this.on('message', (message: unknown) => {
      const request = message as { kind?: string; attemptId?: string; nonce?: string } | null
      if (request?.kind !== 'windows-recovery-challenge' || !request.attemptId || !request.nonce)
        return
      observation.challengeAt = Date.now()
      ids.add(request.attemptId)
      nonces.add(request.nonce)
      if (scenario === 'timeout once' && attempts.length === 1) {
        const send = this.send
        this.send = ((message: { kind?: string }, ...args: unknown[]) => {
          if (message.kind === 'windows-recovery-proof') {
            this.send = send
            return true
          }
          return Reflect.apply(send, this, [message, ...args])
        }) as typeof send
      }
    })
    this.once('exit', () => {
      observation.exitedAt = Date.now()
    })
    return result
  }
}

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

test.describe('Windows isolated live proof', () => {
  test.skip(process.platform !== 'win32', 'Requires native Windows Chromium and DPAPI')

  for (const scenario of ['control', 'encrypt once', 'encrypt twice', 'timeout once'] as const) {
    // eslint-disable-next-line no-empty-pattern
    test(scenario, async ({}, testInfo) => {
      const root = await mkdtemp(join(tmpdir(), 'windows-live-proof-with spaces-'))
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
        await expect
          .poll(() => page.evaluate(() => window.api?.databaseStartup.getState()), {
            timeout: 60_000
          })
          .toMatchObject({ phase: 'ready' })
        await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
        const getState = (): Promise<DesktopRuntimeRecoveryState> =>
          page.evaluate(() => window.api.desktopRuntime!.getState())
        await expect.poll(getState).toMatchObject({ phase: 'connected' })
        const before = await getState()
        const readOwner = async (): Promise<RuntimeOwner> =>
          JSON.parse(await readFile(join(roots.storageRoot, 'runtime-owner.json'), 'utf8'))
        const owner = await readOwner()
        expect(owner.pid).toBe(server.pid)
        await app.evaluate(async ({ safeStorage, session }) => {
          if (!safeStorage.isEncryptionAvailable()) throw new Error('DPAPI is unavailable')
          await session.defaultSession.cookies.set({
            url: 'https://fixture.invalid/',
            name: 'live-proof-fixture',
            value: 'synthetic-cookie-value',
            expirationDate: Math.floor(Date.now() / 1000) + 3600
          })
          await session.defaultSession.cookies.flushStore()
        })
        await app.evaluate(observeLiveProof, { scenario, marker: syntheticProofError })
        const logPath = join(roots.userDataRoot, 'desktop-logs', 'main.log')
        const originalLog = await readFile(logPath)
        const startedAt = Date.now()
        expect(server.kill('SIGKILL')).toBe(true)
        let after: DesktopRuntimeRecoveryState | undefined
        await expect
          .poll(
            async () => {
              after = await getState()
              return (
                after.epoch > before.epoch && ['unavailable', 'connected'].includes(after.phase)
              )
            },
            { timeout: 20_000, intervals: [50, 100, 200] }
          )
          .toBe(true)
        const elapsedMs = Date.now() - startedAt
        const proof = (await app.evaluate(() =>
          Reflect.get(globalThis, 'liveProofObservation')()
        )) as {
          attempts: LiveProofObservation[]
          encryptions: number
          distinctAttempts: number
          distinctNonces: number
        }
        const replacement = after?.phase === 'connected' ? await readOwner() : undefined
        // Desktop publishes state before the asynchronous log sink necessarily drains.
        const terminalLog =
          after?.phase === 'connected'
            ? 'desktop runtime reconnected'
            : `"reason":"${after?.reason}"`
        let log = ''
        await expect
          .poll(async () => {
            log = (await readFile(logPath)).subarray(originalLog.length).toString('utf8')
            return log.includes(terminalLog)
          })
          .toBe(true)
        const logLines = log.split(/(?<=\n)/)
        const credentialLines = logLines.filter((line) => line.includes('live-proof-failed'))
        const reconnectLines = logLines.filter((line) =>
          line.includes('desktop runtime reconnected')
        )
        const diagnostic = JSON.parse(after?.diagnostics ?? '{}')
        const proofDetails = ['encrypt-failed', 'ipc-timeout'].filter((detail) =>
          credentialLines.some((line) => line.includes(`"detail":"${detail}"`))
        )
        const proofElapsedMs = credentialLines
          .filter((line) => line.includes('backend recovery startup status'))
          .map((line) => JSON.parse(line).data?.startupFailure?.diagnostic?.elapsedMs)
          .filter((value): value is number => Number.isInteger(value))
        const reconnectReportedRetry = reconnectLines.some((line) =>
          line.includes('"proofRetryCount":1')
        )
        const evidence = {
          scenario,
          elapsedMs,
          originalPid: owner.pid,
          originalRuntimeGeneration: before.generation,
          replacementPid: replacement?.pid,
          replacementRuntimeGeneration: after?.restartedGeneration,
          phase: after?.phase,
          reason: after?.reason,
          crashesInWindow: diagnostic.crashesInWindow,
          proofRetryCount: diagnostic.proofRetryCount,
          attempts: proof.attempts.map(
            ({ pid, launchedAt, challengeAt, exitedAt, previousExited }) => ({
              pid,
              launchMs: launchedAt - startedAt,
              challengeMs: challengeAt === undefined ? undefined : challengeAt - startedAt,
              exitMs: exitedAt === undefined ? undefined : exitedAt - startedAt,
              previousExited
            })
          ),
          encryptions: proof.encryptions,
          distinctAttempts: proof.distinctAttempts,
          distinctNonces: proof.distinctNonces,
          logBytes: Buffer.byteLength(log),
          proofDetails,
          proofElapsedMs,
          reconnectReportedRetry,
          credentialLogLineBytes: credentialLines.map((line) => Buffer.byteLength(line)),
          reconnectLogLineBytes: reconnectLines.map((line) => Buffer.byteLength(line))
        }
        // The attachment deliberately excludes raw log lines and all proof material.
        await testInfo.attach('windows-live-proof-evidence', {
          body: JSON.stringify(evidence, null, 2),
          contentType: 'application/json'
        })
        console.log('Windows live proof', JSON.stringify(evidence))

        const count = scenario === 'control' ? 1 : 2
        expect(proof).toMatchObject({
          encryptions: count,
          distinctAttempts: count,
          distinctNonces: count
        })
        expect(proof.attempts).toHaveLength(count)
        expect(new Set([owner.pid, ...proof.attempts.map(({ pid }) => pid)]).size).toBe(count + 1)
        expect(proof.attempts.every(({ previousExited }) => previousExited)).toBe(true)
        expect(elapsedMs).toBeLessThan(13_000)
        if (scenario === 'timeout once') {
          const firstProof = proof.attempts[0]
          expect(firstProof.exitedAt! - firstProof.challengeAt!).toBeGreaterThanOrEqual(2_900)
          expect(proofElapsedMs[0]).toBeGreaterThanOrEqual(2_900)
        }
        expect(log).not.toContain(syntheticProofError)
        expect(log).not.toContain('synthetic-cookie-value')
        expect(after?.diagnostics ?? '').not.toContain(syntheticProofError)
        for (const text of [...credentialLines, after?.diagnostics ?? '']) {
          expect(text).not.toMatch(/open-science:windows-recovery|"(?:nonce|encrypted)"/)
          expect(text).not.toContain('windows-live-proof-with spaces-')
        }

        if (scenario === 'encrypt twice') {
          expect(after).toMatchObject({
            phase: 'unavailable',
            reason: 'credential-recovery-required'
          })
          expect(diagnostic).toMatchObject({
            crashesInWindow: 1,
            credentialReason: 'windows-profile-key-unavailable',
            proofRetryCount: 1,
            credentialDiagnostic: { code: 'live-proof-failed', detail: 'encrypt-failed' }
          })
          expect(proof.attempts.every(({ exitedAt }) => exitedAt !== undefined)).toBe(true)
          expect(credentialLines.at(-1)).toContain('"proofRetryCount":1')
          expect(reconnectLines).toHaveLength(0)
          const surface = page.getByTestId('local-service-recovery')
          await expect(surface.getByRole('heading', { name: 'Could not reconnect' })).toBeVisible()
          await expect(surface.getByRole('button', { name: 'Quit and reopen' })).toBeVisible()
          await expect(surface.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
          return
        }
        expect(reconnectLines).toHaveLength(1)
        if (scenario === 'control') {
          expect(credentialLines).toHaveLength(0)
          expect(reconnectReportedRetry).toBe(false)
        } else {
          expect(proofDetails).toEqual([
            scenario === 'timeout once' ? 'ipc-timeout' : 'encrypt-failed'
          ])
          expect(reconnectReportedRetry).toBe(true)
        }
        expect(after).toMatchObject({ phase: 'connected', restartedGeneration: expect.any(String) })
        expect(after?.restartedGeneration).toBe(after?.generation)
        expect(after?.generation).not.toBe(before.generation)
        expect(replacement?.generation).not.toBe(owner.generation)
        expect(replacement?.pid).toBe(proof.attempts.at(-1)?.pid)
        expect(
          await app.evaluate(async ({ session }) => {
            const cookies = await session.defaultSession.cookies.get({ name: 'live-proof-fixture' })
            return cookies[0]?.value
          })
        ).toBe('synthetic-cookie-value')
      } finally {
        await cleanupRecoveryFixture({ app, server, env, root, storageRoot: roots.storageRoot })
      }
    })
  }
})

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
  'system shutdown during reopen',
  'connection loss during quit',
  'connection loss after quit preflight',
  'system shutdown',
  'system shutdown during confirmation'
] as const)
  test(`disconnected desktop handles ${scenario}`, async () => {
    const reopen =
      scenario === 'quit after failed reconnects' || scenario === 'system shutdown during reopen'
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
      if (reopen) {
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
      if (reopen) {
        // Exercise the save decision even when there is nothing pending locally.
        await page.evaluate(() => {
          const remove = window.api.sessions.onFlushRequest!(({ requestId }) => {
            remove()
            window.api.sessions.sendFlushResponse!({ requestId, status: 'conflict' })
          })
        })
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
      } else if (reopen) {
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
        if (
          scenario === 'system shutdown during confirmation' ||
          scenario === 'system shutdown during reopen'
        ) {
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
      if (reopen) await expect(readFile(relaunchMarker)).rejects.toMatchObject({ code: 'ENOENT' })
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
  const relaunchMarker = join(root, 'unexpected-relaunch')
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
  const newKey = 'sk-recovery-fixture-after-reconnect'
  const authorizations: (string | undefined)[] = []
  const gateway = createServer((request, response) => {
    authorizations.push(request.headers.authorization)
    request.resume()
    response.writeHead(
      [key, newKey].some((value) => request.headers.authorization === `Bearer ${value}`)
        ? 200
        : 401,
      {
        'content-type': 'application/json'
      }
    )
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
      const crashedPid = (await readOwner()).pid
      const crashStartedAt = Date.now()
      const killed = crash === 0 ? server.kill('SIGKILL') : await killReplacement(crashedPid)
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
      const elapsedMs = Date.now() - crashStartedAt
      states.push({
        previousGeneration: before.generation,
        generation: (await getState()).generation,
        crashedPid,
        replacementPid: (await readOwner()).pid,
        elapsedMs
      })
      expect(
        await page.evaluate(
          (id) => window.api.settings.validateProvider({ providerId: id }),
          provider
        )
      ).toMatchObject({ ok: true })
      expect(authorizations.splice(0).includes(`Bearer ${key}`)).toBe(true)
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

    const newProvider = await page.evaluate(
      async ({ baseUrl, key }) => {
        const name = 'Added after recovery'
        const settings = await window.api.settings.upsertProvider({
          type: 'custom',
          name,
          baseUrl,
          model: 'fixture-model',
          apiEndpoints: ['chat-completions'],
          key
        })
        return settings.providers.find((entry) => entry.name === name)!.id
      },
      { baseUrl, key: newKey }
    )
    expect(newProvider).not.toBe(provider)

    // A third real backend crash reaches the configured crash limit.
    const thirdCrashedPid = (await readOwner()).pid
    const thirdCrashAt = Date.now()
    expect(await killReplacement(thirdCrashedPid)).toBe(true)
    await expect.poll(getState).toMatchObject({ phase: 'unavailable', reason: 'crash-limit' })
    const crashLimitElapsedMs = Date.now() - thirdCrashAt
    await expect(
      surface.getByRole('heading', { name: 'Could not reconnect', exact: true })
    ).toBeVisible()
    await expect(surface.getByText('Quit and reopen Open-Science.', { exact: true })).toBeVisible()
    await expect(surface.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
    await expect(surface.locator('details')).not.toHaveAttribute('open', '')
    await screenshot('could-not-reconnect-en')
    const failure = await getState()
    expect(failure.reason).toBe('crash-limit')
    const { crashesInWindow } = JSON.parse(failure.diagnostics ?? '{}')
    expect(crashesInWindow).toBe(3)
    console.log(
      'Windows crash limit',
      JSON.stringify({
        recoveries: states,
        thirdCrashedPid,
        phase: failure.phase,
        reason: failure.reason,
        crashesInWindow,
        elapsedMs: crashLimitElapsedMs
      })
    )
    // Inject a renderer conflict using the quit handshake and its real request ID.
    await page.evaluate(() => {
      window.api.sessions.onFlushRequest!(({ requestId }) => {
        window.api.sessions.sendFlushResponse!({ requestId, status: 'conflict' })
      })
    })
    const desktop = app.process()
    await app.evaluate(({ app }, marker) => {
      app.relaunch = () => process.getBuiltinModule('node:fs')!.writeFileSync(marker, '')
    }, relaunchMarker)
    await surface.getByRole('button', { name: 'Quit and reopen', exact: true }).click()
    const confirmation = page.getByRole('alertdialog', { name: 'Saving is not finished' })
    await expect(confirmation).toBeVisible()
    await expect(page.getByText('Quit was canceled', { exact: true })).not.toBeVisible()
    await screenshot('quit-confirmation-en')
    // A repeated reopen request during save consent must not survive a forced exit.
    await page.evaluate(() => window.api.desktopRuntime!.quitAndReopen())
    await confirmation.getByRole('button', { name: 'Force quit', exact: true }).click()
    await expect.poll(() => desktop.exitCode, { timeout: 15_000 }).toBe(0)
    app = undefined
    const desktopLog = await readFile(join(roots.userDataRoot, 'desktop-logs', 'main.log'), 'utf8')
    const preflightConflicted = desktopLog.includes('"rendererPreflightOutcome":"conflict"')
    expect(preflightConflicted).toBe(true)
    await expect(readFile(relaunchMarker)).rejects.toMatchObject({ code: 'ENOENT' })
    // Launch only after observing force quit without relaunch. Reopen both stores from disk.
    app = await launchOpenScience(roots, false, false, roots.fakeRemoteItRoot, 'hidden', false)
    const cold = await app.firstWindow()
    await expect
      .poll(() => cold.evaluate(() => window.api?.databaseStartup.getState()), { timeout: 60_000 })
      .toMatchObject({ phase: 'ready' })
    expect((await readOwner()).pid).not.toBe(states.at(-1)!.replacementPid)
    for (const [id, expected] of [
      [provider, key],
      [newProvider, newKey]
    ]) {
      authorizations.length = 0
      expect(
        await cold.evaluate(
          (providerId) => window.api.settings.validateProvider({ providerId }),
          id
        )
      ).toMatchObject({ ok: true })
      expect(authorizations.includes(`Bearer ${expected}`)).toBe(true)
    }
    expect(
      await app.evaluate(({ session }) =>
        Promise.all(
          [session.defaultSession, session.fromPartition('persist:recovery-one')].map(
            async (store) => (await store.cookies.get({ name: 'recovery' }))[0]?.value
          )
        )
      )
    ).toEqual(['preserved-0', 'preserved-1'])
    await testInfo.attach('force-quit-after-failed-recovery', {
      body: JSON.stringify(
        { failure, preflightConflicted, desktopExitCode: desktop.exitCode },
        null,
        2
      ),
      contentType: 'application/json'
    })
  } finally {
    try {
      await cleanupRecoveryFixture({ app, server, env, root, storageRoot: roots.storageRoot })
    } finally {
      gateway.closeAllConnections()
      await new Promise<void>((resolve) => gateway.close(() => resolve()))
    }
  }
})
