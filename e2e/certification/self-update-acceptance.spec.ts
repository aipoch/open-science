import { expect, type TestInfo } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { UpdateStatus } from '../../src/shared/update'
import { runWithCleanup, test, type ElectronApp } from '../fixtures/electron-app'
import {
  captureFixtureProcess,
  cleanupFixtureProcess,
  observeFixtureService
} from '../fixtures/local-service-cleanup'
import { createProject } from './helpers'

const run = promisify(execFile)
const observationPath = process.env.OPEN_SCIENCE_SELF_UPDATE_ACCEPTANCE

type JsonChild = {
  pid: number | undefined
  next: () => Promise<unknown>
  release: () => Promise<void>
  request: () => void
  cleanup: () => Promise<void>
}
type MappingEvidence = { before: unknown; after: unknown; resource: string; lsof: string }
type WriterEvidence = {
  contenderPid: number | undefined
  blockedReason: UpdateStatus['reason']
  blockedMessage: string | undefined
}
type ShipItEvidence = { started: number; completed: number; pid: number; log: string }

function setting(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`The acceptance runner must set ${name}.`)
  return value
}

function jsonChild(executable: string, args: string[]): JsonChild {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const identity = captureFixtureProcess(child)
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    pid: child.pid,
    async next(): Promise<unknown> {
      const entry = await lines.next()
      if (entry.done) throw new Error(`No further evidence from ${executable}.`)
      return JSON.parse(entry.value)
    },
    async release(): Promise<void> {
      const done = once(child, 'exit')
      child.stdin.end()
      const [code, signal] = await done
      expect({ code, signal }).toEqual({ code: 0, signal: null })
    },
    request(): void {
      child.stdin.write('\n')
    },
    cleanup: () => cleanupFixtureProcess(identity)
  }
}

async function startMapping(installation: string): Promise<{
  observe: () => Promise<MappingEvidence>
  cleanup: () => Promise<void>
}> {
  const resource = join(installation, 'Contents/Resources/Assets.car')
  const inode = (await stat(resource, { bigint: true })).ino
  const holder = jsonChild(setting('OPEN_SCIENCE_SELF_UPDATE_MAPPING_FIXTURE'), [resource])
  try {
    const before = await holder.next()
    expect(before).toMatchObject({
      pid: holder.pid,
      size: (await stat(resource)).size,
      fnv1a64: expect.stringMatching(/^[a-f0-9]{16}$/)
    })
    const { stdout: lsof } = await run('/usr/sbin/lsof', [
      '-n',
      '-P',
      '-p',
      String(holder.pid),
      '-Fpfn'
    ])
    expect(lsof).toContain(`p${holder.pid}\n`)
    expect(lsof).toContain(`ftxt\nn${resource}\n`)
    return {
      async observe() {
        expect((await stat(resource, { bigint: true })).ino).not.toBe(inode)
        holder.request()
        const after = await holder.next()
        expect(after).toEqual(before)
        return { before, after, resource, lsof }
      },
      cleanup: holder.cleanup
    }
  } catch (error) {
    await holder.cleanup()
    throw error
  }
}

async function testConcurrentWriter(
  app: ElectronApp,
  configRoot: string,
  installation: string,
  sourceVersion: string
): Promise<WriterEvidence> {
  // A separate process acquires the same SQLite write transaction that installation protection
  // uses. Keep it open until the packaged app returns the real refusal for a busy coordinator.
  const key = createHash('sha256').update(installation).digest('hex')
  const path = join(configRoot, 'installation-state', key, 'coordinator.sqlite')
  expect((await stat(path)).isFile()).toBe(true)
  const writer = jsonChild(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(process.argv[1])
      db.exec('BEGIN EXCLUSIVE')
      console.log(JSON.stringify({ pid: process.pid, transaction: 'exclusive' }))
      process.stdin.on('end', () => db.close())
      process.stdin.resume()
    `,
    path
  ])
  return runWithCleanup(async () => {
    expect(await writer.next()).toEqual({ pid: writer.pid, transaction: 'exclusive' })
    const refused = await app.page.evaluate(() => window.api.update.apply({ relaunch: false }))
    expect(refused).toMatchObject({
      state: 'ready',
      current: sourceVersion,
      reason: 'installation-busy',
      error: 'Installation coordination is busy.'
    })
    await writer.release()
    expect(await bundleVersion(installation)).toBe(sourceVersion)
    return {
      contenderPid: writer.pid,
      blockedReason: refused.reason,
      blockedMessage: refused.error
    }
  }, writer.cleanup)
}

async function bundleVersion(installation: string): Promise<string> {
  const { stdout } = await run('/usr/bin/plutil', [
    '-extract',
    'CFBundleShortVersionString',
    'raw',
    '-o',
    '-',
    join(installation, 'Contents/Info.plist')
  ])
  return stdout.trim()
}

async function readOrMissing(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

async function shipItEvidence(
  logPath: string,
  oldLog: string,
  testInfo: TestInfo
): Promise<ShipItEvidence> {
  const newLog = await readOrMissing(logPath)
  expect(newLog.startsWith(oldLog)).toBe(true)
  const body = newLog.slice(oldLog.length)
  const log = 'shipit-stderr.log'
  await writeFile(testInfo.outputPath(log), body)
  await testInfo.attach('native-shipit', { body, contentType: 'text/plain' })
  const started = [...body.matchAll(/\bShipIt\[(\d+):[^\]]+\] Beginning installation/g)]
  const completed = [
    ...body.matchAll(/\bShipIt\[(\d+):[^\]]+\] Installation completed successfully/g)
  ]
  expect(started).toHaveLength(1)
  expect(completed.map((match) => match[1])).toEqual(started.map((match) => match[1]))
  return { started: started.length, completed: completed.length, pid: Number(started[0][1]), log }
}

type UpdateLog = {
  scope?: string
  msg?: string
  data?: {
    detail?: string
    reason?: { text?: string }
    operation?: string
    operationId?: string
    result?: string
    error?: string
  }
}

async function updateLogs(app: ElectronApp, testInfo: TestInfo): Promise<UpdateLog[]> {
  const path = await app.captureMainLog('self-update-acceptance.log')
  await testInfo.attach('self-update-main-log', { path, contentType: 'text/plain' })
  return (await readFile(path, 'utf8')).split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return []
    const entry = JSON.parse(line) as UpdateLog
    return entry.scope === 'update' ? [entry] : []
  })
}

async function validatePreparedBundle(path: string, cdHash: string): Promise<void> {
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', path])
  const { stderr } = await run('/usr/bin/codesign', ['-d', '--verbose=4', path])
  expect(stderr).toContain(`CDHash=${cdHash}\n`)
}

test.use({ windowMode: 'normal' })
test.skip(!observationPath, 'Requires the isolated signed self-update acceptance workflow.')

test('certifies the selected signed self-update path and workspace recovery', async ({
  app
}, testInfo) => {
  test.setTimeout(520_000)
  const sourceVersion = setting('OPEN_SCIENCE_SELF_UPDATE_SOURCE_VERSION')
  const targetVersion = setting('OPEN_SCIENCE_SELF_UPDATE_TARGET_VERSION')
  const installation = setting('OPEN_SCIENCE_SELF_UPDATE_INSTALLATION')
  const scenario = setting('OPEN_SCIENCE_SELF_UPDATE_SCENARIO')
  const trigger = setting('OPEN_SCIENCE_SELF_UPDATE_TRIGGER')
  const delivery = setting('OPEN_SCIENCE_SELF_UPDATE_PATH')
  const rejected = scenario === 'invalid_candidate'
  const zip = delivery === 'zip'

  expect(process.platform).toBe('darwin')
  const original = await app.captureBrandState()
  const originalProcess = await app.captureProcessState()
  const originalBundle = await stat(installation, { bigint: true })
  expect(original.packaged).toBe(true)
  expect(original.resources).toBe(join(installation, 'Contents/Resources'))
  expect(originalProcess.executable).toBe(setting('OPEN_SCIENCE_E2E_EXECUTABLE'))
  const configRoot = join(dirname(original.profile), 'storage')
  const shipItLog = join(
    originalProcess.home,
    'Library/Caches/com.aipoch.open-science.ShipIt/ShipIt_stderr.log'
  )
  const oldShipItLog = await readOrMissing(shipItLog)
  await app.completeOnboarding()
  const projectName = 'Self-update acceptance workspace'
  const projectId = await createProject(app.page, projectName)
  const before = await observeFixtureService(configRoot)
  expect(before).toBeDefined()

  const available = await app.page.evaluate(async () => {
    await window.api.update.setAutomaticDownloads(false)
    return window.api.update.check()
  })
  expect(available).toMatchObject({
    state: 'available',
    current: sourceVersion,
    latest: targetVersion,
    applyKind: 'restart'
  })

  let status = await app.page.evaluate(() => window.api.update.download())
  const installer = await app.page.evaluate(() => window.api.update.getInstaller())
  await writeFile(observationPath!, JSON.stringify({ status, installer }))
  let failurePhase: string | undefined
  let observedPath: string
  let observedTrigger: string
  let shipIt: ShipItEvidence | undefined
  let installFailure: UpdateStatus | undefined
  let concurrent:
    | (WriterEvidence & {
        overlappingCalls: number
        acceptedHandoffs: number
      })
    | undefined
  let prepared:
    | {
        path: string
        cdHash: string
        sourceInode: string
        candidateInode: string
        installedInode?: string
        supersededInode?: string
        exchanged?: boolean
        invalidated?: boolean
      }
    | undefined
  let occupancyScan: object | undefined
  let preparedInode: bigint | undefined
  const mapping =
    scenario === 'external_readonly_mapping' ? await startMapping(installation) : undefined
  await runWithCleanup(
    async () => {
      if (rejected && zip) {
        expect(status).toMatchObject({
          state: 'error',
          current: sourceVersion,
          latest: targetVersion,
          error: expect.stringMatching(/^sha512 checksum mismatch\b/)
        })
        expect(installer).toBeNull()
        const logs = await updateLogs(app, testInfo)
        expect(logs.some((entry) => entry.data?.operation === 'update-apply')).toBe(false)
        expect(await readOrMissing(shipItLog)).toBe(oldShipItLog)
        observedPath = 'zip_download'
        observedTrigger = 'download_rejected'
        failurePhase = 'zip_checksum'
      } else {
        expect(status).toMatchObject({
          state: 'ready',
          current: sourceVersion,
          latest: targetVersion,
          applyKind: 'restart',
          localPath: expect.any(String),
          artifactSha512: expect.stringMatching(/^[\w+/]{86}==$/)
        })
        expect(installer).toMatchObject({ format: zip ? 'zip' : 'app', platform: 'darwin' })
        if (!zip) {
          const bytes = Number(setting('OPEN_SCIENCE_SELF_UPDATE_DELTA_SIZE'))
          expect(status).toMatchObject({ totalBytes: bytes, downloadedBytes: bytes })
          const path = status.localPath!
          expect(path.startsWith(join(originalProcess.home, 'Library/Caches') + '/')).toBe(true)
          const cdHash = setting('OPEN_SCIENCE_SELF_UPDATE_TARGET_CDHASH')
          await validatePreparedBundle(path, cdHash)
          const staged = await stat(path, { bigint: true })
          expect(staged.dev).toBe(originalBundle.dev)
          expect(staged.ino).not.toBe(originalBundle.ino)
          preparedInode = staged.ino
          prepared = {
            path,
            cdHash,
            sourceInode: String(originalBundle.ino),
            candidateInode: String(staged.ino)
          }
          if (rejected) {
            const resource = join(path, 'Contents/Resources/app-update.yml')
            await writeFile(resource, '\n# changed after validated staging\n', { flag: 'a' })
            await expect(
              run('/usr/bin/codesign', ['--verify', '--deep', '--strict', path])
            ).rejects.toThrow(/codesign --verify --deep --strict/)
            prepared.invalidated = true
          }
        }

        const contested =
          scenario === 'concurrent_install'
            ? await testConcurrentWriter(app, configRoot, installation, sourceVersion)
            : undefined
        const scanner =
          scenario === 'occupancy_scan_unknown'
            ? jsonChild(setting('OPEN_SCIENCE_SELF_UPDATE_SCANNER_FIXTURE'), [
                String(originalProcess.pid)
              ])
            : undefined
        await runWithCleanup(
          async () => {
            if (scanner) expect(await scanner.next()).toEqual({ ready: true })
            if (trigger === 'quit') {
              const ready = await app.page.evaluate(() =>
                window.api.update.setAutomaticDownloads(true)
              )
              expect(ready).toMatchObject({ state: 'ready', automaticDownloads: true })
              status = ready
              const exit = app.waitForProcessExit()
              await app.close(150_000)
              expect(await exit).toEqual({ code: 0, signal: null })
              observedTrigger = 'ordinary_quit'
            } else {
              expect(trigger).toBe('manual')
              observedTrigger = 'manual_apply'
              if (rejected) {
                try {
                  await app.page.evaluate(() => window.api.update.apply({ relaunch: false }))
                } catch (error) {
                  // Recovering the original backend can reload the same window before apply replies.
                  if (!String(error).includes('Execution context was destroyed')) throw error
                }
                await expect
                  .poll(async () => {
                    installFailure = await app.page.evaluate(() => window.api.update.getStatus())
                    return installFailure
                  })
                  .toMatchObject({
                    state: 'error',
                    current: sourceVersion,
                    latest: targetVersion,
                    error: expect.stringMatching(/\b503\b/)
                  })
                expect(await app.page.evaluate(() => window.api.update.getInstaller())).toBeNull()
              } else {
                const exit = app.waitForProcessExit()
                const responses = await app.page
                  .evaluate(async (overlap) => {
                    const first = window.api.update.apply({ relaunch: false })
                    if (!overlap) return [await first]
                    return Promise.all([first, window.api.update.apply({ relaunch: false })])
                  }, Boolean(contested))
                  .catch((error: unknown) => {
                    // Native installation can close the renderer before the first invocation replies.
                    if (
                      !/Target page, context or browser has been closed|Execution context was destroyed/.test(
                        String(error)
                      )
                    )
                      throw error
                    return undefined
                  })
                if (responses)
                  expect(responses.map(({ state }) => state)).toEqual(
                    contested ? ['applying', 'applying'] : ['applying']
                  )
                expect(await exit).toEqual({ code: 0, signal: null })
              }
            }

            const logs = await updateLogs(app, testInfo)
            if (scanner) {
              const interruption = await scanner.next()
              expect(interruption).toMatchObject({
                parentPid: originalProcess.pid,
                executable: '/usr/sbin/lsof',
                scannerPid: expect.any(Number)
              })
              const warning = logs.find(
                ({ msg, data }) =>
                  msg === 'macOS installation occupancy could not be inspected' &&
                  data?.detail === 'occupancy-unknown' &&
                  data.reason?.text?.includes('/usr/sbin/lsof')
              )
              expect(warning?.data?.reason?.text).toBeTruthy()
              occupancyScan = {
                ...(interruption as object),
                detail: 'occupancy-unknown',
                reason: warning?.data?.reason?.text
              }
            }
            const applies = logs.filter(({ data }) => data?.operation === 'update-apply')
            if (trigger === 'quit') {
              expect(applies).toHaveLength(0)
            } else if (rejected) {
              const failure = logs.find(
                ({ msg, data }) =>
                  msg === 'macOS patch handoff failed; restoring service before ZIP fallback' &&
                  data?.error?.includes('codesign --verify --deep --strict')
              )
              expect(failure).toBeDefined()
              failurePhase = 'prepared_signature'
            } else {
              const handoffs = applies.filter(
                ({ msg, data }) =>
                  msg === 'operation completed' &&
                  data?.result === (zip ? 'handoff-requested' : 'sparkle-handoff')
              )
              expect(handoffs).toHaveLength(1)
              if (contested) {
                const starts = applies.filter(({ msg }) => msg === 'operation started')
                expect(starts).toHaveLength(2)
                expect(new Set(starts.map(({ data }) => data?.operationId)).size).toBe(2)
                concurrent = {
                  ...contested,
                  overlappingCalls: 2,
                  acceptedHandoffs: handoffs.length
                }
              }
            }
          },
          async () => scanner?.cleanup()
        )

        if (!rejected) {
          await expect
            .poll(() => bundleVersion(installation).catch(() => undefined), { timeout: 150_000 })
            .toBe(targetVersion)
          if (zip) {
            await expect
              .poll(
                async () => {
                  const log = (await readOrMissing(shipItLog)).slice(oldShipItLog.length)
                  return log.includes('Installation completed successfully')
                },
                { timeout: 40_000 }
              )
              .toBe(true)
            shipIt = await shipItEvidence(shipItLog, oldShipItLog, testInfo)
          } else {
            expect(await readOrMissing(shipItLog)).toBe(oldShipItLog)
            const [installed, superseded] = await Promise.all([
              stat(installation, { bigint: true }),
              stat(prepared!.path, { bigint: true })
            ])
            expect(installed.ino).toBe(preparedInode)
            expect(superseded.ino).toBe(originalBundle.ino)
            expect(await bundleVersion(prepared!.path)).toBe(sourceVersion)
            prepared!.installedInode = String(installed.ino)
            prepared!.supersededInode = String(superseded.ino)
            prepared!.exchanged = true
          }
        }
        observedPath = zip ? 'shipit' : 'prepared_delta'
      }

      // Launch the executable directly with this fixture's profile. If ShipIt also asks
      // LaunchServices to open B, that default profile has a separate instance lock.
      await app.restart()
      const relaunched = await app.captureBrandState()
      const relaunchedProcess = await app.captureProcessState()
      expect(relaunched).toMatchObject({
        packaged: true,
        resources: original.resources,
        profile: original.profile
      })
      expect(relaunchedProcess.pid).not.toBe(originalProcess.pid)
      expect(relaunchedProcess.executable).toBe(originalProcess.executable)
      expect((await app.page.evaluate(() => window.api.update.getAppInfo())).version).toBe(
        rejected ? sourceVersion : targetVersion
      )
      await expect
        .poll(() => app.page.evaluate(() => window.api.projects.list()))
        .toContainEqual(expect.objectContaining({ id: projectId, name: projectName }))
      await expect(
        app.page.getByRole('region', { name: 'Projects' }).getByText(projectName, { exact: true })
      ).toBeVisible()
      const after = await observeFixtureService(configRoot)
      expect(after?.generation).toBeTruthy()
      expect(after?.pid).not.toBe(before?.pid)
      const mappingEvidence = await mapping?.observe()
      await writeFile(
        observationPath!,
        JSON.stringify({
          status,
          installer,
          completed: true,
          resources: relaunched.resources,
          executable: relaunchedProcess.executable,
          backendReady: true,
          workspaceReady: true,
          failurePhase,
          installFailure,
          observedPath,
          observedTrigger,
          mapping: mappingEvidence,
          occupancyScan,
          concurrent,
          shipIt,
          prepared
        })
      )
    },
    async () => mapping?.cleanup()
  )
})
