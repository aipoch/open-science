import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { NotebookNetworkSandbox } from '@aipoch/notebook-network-sandbox'
import { expect, it, onTestFinished, vi } from 'vitest'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import type { NotebookRunDocument } from '../../shared/notebook'
import { DEFAULT_NOTEBOOK_NETWORK_SETTINGS } from '../../shared/notebook-network'
import * as fsPromises from 'node:fs/promises'
import { windowsProcessStartTicks } from '../windows-process-query'
import { NotebookLocalRpcServer } from './local-rpc-server'
import { createNotebookMcpServerConfig } from './mcp-server'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookNetworkSandboxOwner } from './network-sandbox-owner'
import { getNotebookSessionRoot } from './repository'
import { NotebookRuntimeService } from './runtime-service'

const resetRuntimeOwnership = configureTestRuntimeMetadata()
const shellRuntime = { kind: 'powershell', version: '5.1' } as const
const powershellQuote = (value: string): string => "'" + value.replaceAll("'", "''") + "'"

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>())
}))

// The lock holder is outside the Notebook Job. Closing its own stdin releases its one handle.
async function lockFile(python: string, path: string): Promise<() => Promise<void>> {
  const child = spawn(
    python,
    [
      '-u',
      '-c',
      'import sys\nwith open(sys.argv[1], "wb"):\n print("locked", flush=True)\n sys.stdin.buffer.read(1)',
      path
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  const closed = once(child, 'close')
  // The spawn error is also delivered by the ready wait or this close promise.
  void closed.catch(() => undefined)
  const release = async (): Promise<void> => {
    child.stdin.destroy()
    const watchdog = setTimeout(() => child.kill(), 2_000)
    try {
      await closed
    } finally {
      clearTimeout(watchdog)
    }
  }
  try {
    const [chunk] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8_000) })
    expect(String(chunk)).toContain('locked')
    return release
  } catch (error) {
    await release()
    throw error
  }
}

function probeLoopbackGateway(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = (result: string): void => {
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(2_000, () => finish('timeout'))
    socket.once('connect', () => finish('connected'))
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code ?? 'error'))
  })
}

// Build the backend in this checkout first. This runs only Windows standard supervision.
it
  .runIf(process.platform === 'win32' && process.env.RUN_WINDOWS_NOTEBOOK_STDIO_MCP === '1')
  .each(['file-lock', 'receipt-lock', 'unlock-without-request'] as const)(
  'hands off a locked private root with Windows standard stdio: %s',
  async (scenario) => {
    const python = execFileSync(
      process.env.OPEN_SCIENCE_TEST_PYTHON ?? 'python',
      ['-c', 'import sys; print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 }
    ).trim()
    const root = await mkdtemp(join(tmpdir(), 'notebook-shell-incident-'))
    const commands = join(root, 'commands')
    const commandTarget = join(root, 'private')
    await mkdir(commandTarget)
    await symlink(commandTarget, commands, 'junction')
    vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
    vi.stubEnv('OPEN_SCIENCE_INSTALLATION_STATE_ROOT', join(root, 'installations'))
    vi.stubEnv('OPEN_SCIENCE_INSTALLATION_OWNER', undefined)
    const owner = new NotebookNetworkSandboxOwner({
      configRoot: root,
      resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
      temporaryRoot: commands,
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const scopeA = { projectId: 'incident', sessionId: 'original', workspaceCwd: join(root, 'a') }
    const scopeB = { projectId: 'incident', sessionId: 'other', workspaceCwd: join(root, 'b') }
    const scopeC = {
      projectId: 'other-project',
      sessionId: 'foreign',
      workspaceCwd: join(root, 'c')
    }
    const waitingForRoots = Promise.withResolvers<void>()
    const returnRoots = Promise.withResolvers<void>()
    const waitingForAdmission = Promise.withResolvers<void>()
    const returnAdmission = Promise.withResolvers<void>()
    let pauseNextRootLookup = false
    let pauseNextAdmission = false
    const memoryPolicy = healthyNotebookMemoryPolicy()
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: scopeA.projectId,
      shellConcurrencyLimit: 2,
      shellBackgroundExecutionEnabled: true,
      memoryPolicy: {
        ...memoryPolicy,
        getState: async (request) => {
          if (pauseNextAdmission) {
            pauseNextAdmission = false
            waitingForAdmission.resolve()
            await returnAdmission.promise
          }
          return memoryPolicy.getState(request)
        }
      },
      processSandbox: owner,
      shellRuntimeBinding: shellRuntime,
      getGrantedLocalRoots: async () => {
        if (pauseNextRootLookup) {
          pauseNextRootLookup = false
          waitingForRoots.resolve()
          await returnRoots.promise
        }
        return []
      },
      discoverRuntimes: async (language) =>
        language === 'python'
          ? [
              {
                language,
                provenance: 'user-own',
                envId: python,
                interpreterPath: python,
                label: 'Local Python',
                version: 'local',
                runnable: true
              }
            ]
          : [],
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: { enabled: { [python]: true }, installAuthorized: {} },
          manualInterpreters: [],
          packageMirror: {}
        })
      }
    })
    const rpc = new NotebookLocalRpcServer(service)
    const clients: Client[] = []
    const shellRoot = getNotebookSessionRoot(root, scopeA.projectId, scopeA.sessionId)
    const handoff = join(shellRoot, 'handoff')
    const marker = join(handoff, 'once')

    const launches: string[] = []
    let original: Awaited<ReturnType<NotebookNetworkSandbox['wrap']>> | undefined
    let originalCleanups = 0
    let detachedId: string | undefined
    let detachedAt = 0
    let releaseLock: (() => Promise<void>) | undefined
    const report = (event: string, evidence: unknown): void => {
      process.stdout.write(
        'WINDOWS FILE CLEANUP ' + JSON.stringify({ scenario, event, evidence }) + '\n'
      )
    }
    const remove = vi.spyOn(fsPromises, 'rm')
    const ownerWrap = owner.wrap.bind(owner)
    vi.spyOn(owner, 'wrap').mockImplementation(async (request) => {
      const wrapped = await ownerWrap(request)
      return {
        ...wrapped,
        cleanup: async (reason, outcome) => {
          const result = await wrapped.cleanup(reason, outcome)
          if (result.fileCleanupDetached) {
            detachedId ??= result.temporaryCleanupId
            detachedAt = performance.now()
            report('owner-handoff', { reason, ...result })
          }
          return result
        }
      }
    })
    const wrap = NotebookNetworkSandbox.prototype.wrap
    vi.spyOn(NotebookNetworkSandbox.prototype, 'wrap').mockImplementation(async function (
      this: NotebookNetworkSandbox,
      request
    ) {
      const wrapped = await wrap.call(this, request)
      if (!request.windowsShellControlPipe) return wrapped
      expect(request.windowsProtectionRequired).toBe(false)
      launches.push(request.env!.TEMP!)
      if (original) return wrapped
      original = wrapped
      return {
        ...wrapped,
        cleanup: async (reason, outcome) => {
          originalCleanups++
          const cleaned = await wrapped.cleanup(reason, outcome)
          expect(cleaned).toMatchObject({
            processState: 'started-and-reaped',
            processesTerminated: true,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
          report('original-package-cleanup', cleaned)
          return cleaned
        }
      }
    })

    const open = async (scope: typeof scopeA): Promise<Client> => {
      await mkdir(scope.workspaceCwd)
      await service.bindRuntime({ ...scope, language: 'python', runtimeId: python })
      const connection = await rpc.issueSessionConnection(
        scope.sessionId,
        scope.projectId,
        'root-frame-' + scope.sessionId,
        false,
        service.createExecutionIntent(scope)
      )
      expect(connection.socketPath).toMatch(/^\\\\\.\\pipe\\/u)
      const config = createNotebookMcpServerConfig({
        ...scope,
        ...connection,
        command: process.execPath,
        entryPath: join(process.cwd(), 'out/backend/index.cjs'),
        memoryTools: false,
        shellRuntime
      })
      const client = new Client({ name: 'windows-shell-incidents', version: '1.0.0' })
      clients.push(client)
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        stderr: 'pipe',
        env: {
          ...Object.fromEntries(config.env.map(({ name, value }) => [name, value])),
          OPEN_SCIENCE_E2E_STORAGE_ROOT: root
        }
      })
      transport.stderr?.on('data', (chunk: Buffer) =>
        report('stdio-stderr', chunk.toString('utf8'))
      )
      await client.connect(transport, { timeout: 20_000 })
      return client
    }
    const call = async (
      client: Client,
      label: string,
      name: string,
      args: Record<string, unknown> = {}
    ): Promise<Record<string, unknown>> => {
      const started = performance.now()
      const response = await client.callTool({ name, arguments: args }, undefined, {
        timeout: 20_000
      })
      const text =
        (response.content as Array<{ type: string; text?: string }>).find(
          (item) => item.type === 'text'
        )?.text ?? ''
      const result = text.startsWith('{') ? JSON.parse(text) : { toolMessage: text }
      report(label, {
        ms: Math.round(performance.now() - started),
        isError: Boolean(response.isError),
        ...result
      })
      return result
    }
    const shell = (
      client: Client,
      label: string,
      command: string,
      timeoutMs = 6_000
    ): Promise<Record<string, unknown>> =>
      call(client, label, 'bash_execute', { command, timeoutMs })

    onTestFinished(async () => {
      returnRoots.resolve()
      returnAdmission.resolve()
      const errors: unknown[] = []
      for (const cleanup of [
        () => releaseLock?.(),
        () => Promise.all(clients.map((client) => client.close())),
        () => rpc.close(),
        async () => expect(await service.shutdownAll()).toMatchObject({ reaped: true }),
        () => service.dispose(),
        () => owner.dispose(),
        resetRuntimeOwnership
      ]) {
        try {
          await cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      if (detachedId) {
        // A failed assertion can leave the retry timer in flight; join the original owner's work.
        await owner
          .retryConfirmedShellFileCleanup({
            id: detachedId,
            projectId: scopeA.projectId,
            sessionId: scopeA.sessionId
          })
          .catch((error: unknown) => errors.push(error))
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
      if (errors.length > 0) throw new AggregateError(errors, 'Windows Shell test teardown failed.')
    })

    const entry = join(process.cwd(), 'out/backend/index.cjs')
    report('build', {
      sha256: createHash('sha256')
        .update(await readFile(entry))
        .digest('hex'),
      node: process.version,
      python
    })
    const a = await open(scopeA)
    const autonomous = scenario === 'unlock-without-request'
    const receiptControl = scenario === 'receipt-lock'
    const primed = await shell(
      a,
      'prime',
      [
        "$global:originalValue = 'old'",
        'Write-Output $PID',
        'Write-Output $PSVersionTable.PSVersion.ToString()'
      ].join('; ')
    )
    expect(primed).toMatchObject({ status: 'completed', shellCommandState: 'receipt-complete' })
    const [pidText, psVersion] = String(primed.stdout).trim().split(/\r?\n/u)
    expect(psVersion).toMatch(/^5\.1\./u)
    const pid = Number(pidText)
    const birth = windowsProcessStartTicks(pid)
    expect(birth).toBeTruthy()
    const old = (await service.getProcessMonitor()).instances.find((item) => item.kind === 'shell')
    expect(old).toBeDefined()
    expect(launches).toHaveLength(1)
    const temporaryRoot = launches[0]!
    const tempReceipt = temporaryRoot + '.receipt'
    const oldLaunchReceipts = (await readdir(join(root, 'shell-process-ownership'))).filter(
      (file) => file.startsWith(String(primed.runId) + '.')
    )
    expect(oldLaunchReceipts.length).toBeGreaterThan(0)
    const gatewayPort = Number(new URL(original!.env.HTTPS_PROXY!).port)
    expect(await probeLoopbackGateway(gatewayPort)).toBe('connected')
    const lockPath = join(temporaryRoot, 'locked')
    releaseLock = await lockFile(python, lockPath)
    const expectLock = async (): Promise<void> => {
      await expect(unlink(lockPath)).rejects.toMatchObject({
        code: expect.stringMatching(/EPERM|EBUSY|EACCES/u)
      })
    }
    await expectLock()
    const readRuns = async (): Promise<NotebookRunDocument['runs']> =>
      (JSON.parse(await readFile(join(shellRoot, 'run.json'), 'utf8')) as NotebookRunDocument).runs

    const originalRun = shell(
      a,
      'original-run',
      [
        '[IO.File]::AppendAllText(' + powershellQuote(marker) + ', "$PID;")',
        "Write-Output 'partial-out'",
        "[Console]::Error.WriteLine('partial-err')",
        ...(receiptControl ? [] : ['Start-Sleep -Seconds 90'])
      ].join('\n'),
      scenario === 'file-lock' ? 5_000 : 2_000
    )
    const queued: string[] = []
    const delayed: Array<ReturnType<typeof shell>> = []
    if (scenario === 'file-lock') {
      await expect.poll(() => readFile(marker, 'utf8').catch(() => '')).toBe(pid + ';')
      for (const command of [
        'Write-Output "old queued command"',
        '[IO.File]::AppendAllText(' + powershellQuote(marker) + ', "replayed;")'
      ]) {
        const receipt = await call(a, 'queue-old', 'bash_execute', { command, background: true })
        expect(receipt.runId).toEqual(expect.any(String))
        queued.push(String(receipt.runId))
      }
      expect(
        (await readRuns()).filter((run) => queued.includes(run.runId)).map((run) => run.status)
      ).toEqual(['queued', 'queued'])
      for (const [label, waiting] of [
        ['roots', waitingForRoots.promise],
        ['memory-admission', waitingForAdmission.promise]
      ] as const) {
        pauseNextRootLookup = label === 'roots'
        pauseNextAdmission = label === 'memory-admission'
        const request = shell(
          a,
          'old-request-after-' + label,
          '[IO.File]::AppendAllText(' + powershellQuote(marker) + ', "late;")'
        )
        void request.catch(() => undefined)
        delayed.push(request)
        await waiting
      }
    }
    const result = await originalRun
    const facts = {
      status: receiptControl ? 'completed' : 'timeout',
      exitCode: receiptControl ? 0 : null,
      shellCommandState: receiptControl ? 'receipt-complete' : 'receipt-missing',
      ...(receiptControl ? {} : { shellCleanupFailure: 'files' })
    }
    expect(result).toMatchObject(facts)
    expect(result.stdout).toContain('partial-out')
    expect(result.stderr).toContain('partial-err')
    if (receiptControl)
      expect(await call(a, 'shutdown-after-receipt', 'notebook_shutdown')).toMatchObject({
        status: 'shutdown'
      })

    expect(detachedId).toEqual(expect.any(String))
    const evidencePath = join(root, 'notebook-file-cleanup', detachedId + '.json')
    expect(await stat(evidencePath)).toBeDefined()
    const oldRemovalAttempts = (): number =>
      remove.mock.calls.filter(([path]) => path === temporaryRoot).length
    if (autonomous) {
      // Release while the original owner's retry budget is live. No further MCP request.
      expect(oldRemovalAttempts()).toBeLessThan(6)
      await releaseLock()
      releaseLock = undefined
      await expect
        .poll(() => stat(evidencePath).catch(() => undefined), { timeout: 4_000 })
        .toBeUndefined()
      await expect(stat(temporaryRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(tempReceipt)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(oldRemovalAttempts()).toBeGreaterThan(1)
      expect(oldRemovalAttempts()).toBeLessThanOrEqual(6)
      expect(service.ownedResources().filter(({ group }) => group === 'shell')).toEqual([])
      expect(await readdir(join(root, 'shell-process-ownership'))).toEqual([])
      report('autonomous-cleanup', {
        attempts: oldRemovalAttempts(),
        ageMs: performance.now() - detachedAt
      })
      return
    }

    expect(windowsProcessStartTicks(pid)).not.toBe(birth)
    expect(await probeLoopbackGateway(gatewayPort)).toBe('ECONNREFUSED')
    await expectLock()
    expect(
      (await readdir(join(root, 'shell-process-ownership'))).filter((file) =>
        oldLaunchReceipts.includes(file)
      )
    ).toEqual([])
    expect(service.ownedResources().filter(({ group }) => group === 'shell')).toEqual([])
    for (const stream of ['stdout', 'stderr']) {
      expect(
        await call(a, 'original-' + stream, 'notebook_state', {
          runIds: [result.runId],
          outputStream: stream
        })
      ).toMatchObject({
        ...facts,
        text: expect.stringContaining(stream === 'stdout' ? 'partial-out' : 'partial-err')
      })
    }

    const b = await open(scopeB)
    const c = await open(scopeC)
    const replacements: number[] = []
    for (const [client, label] of [
      [a, 'same-session'],
      [b, 'same-project'],
      [c, 'other-project']
    ] as const) {
      const next = await shell(
        client,
        label,
        '$global:nextValue = "kept"; Write-Output "$PID/$originalValue"'
      )
      expect(next).toMatchObject({
        status: 'completed',
        exitCode: 0,
        shellCommandState: 'receipt-complete',
        stdout: expect.stringMatching(/^\d+\/\r?\n$/u)
      })
      replacements.push(Number(String(next.stdout).split('/')[0]))
      await expectLock()
      if (client === a && delayed.length) {
        returnRoots.resolve()
        returnAdmission.resolve()
        for (const result of await Promise.all(delayed)) {
          expect(result).toMatchObject({
            status: 'cancelled',
            shellCommandState: 'not-submitted'
          })
        }
      }
    }
    expect(new Set([pid, ...replacements]).size).toBe(4)
    expect(new Set(launches).size).toBe(4)
    expect(originalCleanups).toBe(1)
    const replacementBirth = windowsProcessStartTicks(replacements[0]!)
    expect(replacementBirth).toBeTruthy()
    await expect
      .poll(async () =>
        (await readRuns())
          .filter((run) => queued.includes(run.runId))
          .map(({ status, shellCommandState, text }) => ({
            status,
            shellCommandState,
            stdout: text.stdout
          }))
      )
      .toEqual(
        queued.map(() => ({
          status: 'cancelled',
          shellCommandState: 'not-submitted',
          stdout: ''
        }))
      )

    if (!receiptControl) {
      expect(
        await call(b, 'cold-python', 'notebook_execute', {
          language: 'python',
          code: 'print(42)'
        })
      ).toMatchObject({ status: 'completed', stdout: '42\n' })
      expect(
        await call(a, 'cold-repl', 'repl_execute', {
          code: 'console.log(73)'
        })
      ).toMatchObject({ status: 'completed', stdout: '73\n' })
    }
    await expect.poll(oldRemovalAttempts, { timeout: 4_000 }).toBe(6)
    await expectLock()
    await delay(300)
    expect(oldRemovalAttempts()).toBe(6)
    expect(await stat(evidencePath)).toBeDefined()
    await releaseLock()
    releaseLock = undefined
    await delay(250)
    expect(await stat(temporaryRoot)).toBeDefined()
    expect(oldRemovalAttempts()).toBe(6)
    report('exhausted-file-cleanup', { attempts: oldRemovalAttempts() })
    const target = { ...scopeA, id: old!.id, notebookCleanupId: detachedId! }
    await expect(
      owner.retryConfirmedShellFileCleanup({
        id: detachedId!,
        projectId: scopeA.projectId,
        sessionId: scopeB.sessionId
      })
    ).rejects.toThrow('does not match the requested command')

    if (!receiptControl) {
      const displaced = temporaryRoot + '-displaced'
      await rename(temporaryRoot, displaced)
      try {
        await mkdir(temporaryRoot)
        await writeFile(join(temporaryRoot, 'replacement'), 'keep')
        await expect(service.terminateMonitoredProcess(target)).rejects.toThrow('identity changed')
        expect(await readFile(join(temporaryRoot, 'replacement'), 'utf8')).toBe('keep')
      } finally {
        await fsPromises.rm(temporaryRoot, { recursive: true, force: true })
        await rename(displaced, temporaryRoot)
      }
      await rename(tempReceipt, tempReceipt + '-displaced')
      try {
        // Identical text does not supply the original receipt identity.
        await writeFile(tempReceipt, await readFile(tempReceipt + '-displaced'))
        await expect(service.terminateMonitoredProcess(target)).rejects.toThrow('identity changed')
        expect(await stat(temporaryRoot)).toBeDefined()
      } finally {
        await unlink(tempReceipt)
        await rename(tempReceipt + '-displaced', tempReceipt)
      }
      const replacementParent = join(root, 'replacement-parent')
      await mkdir(replacementParent)
      await unlink(commands)
      await symlink(replacementParent, commands, 'junction')
      try {
        await expect(service.terminateMonitoredProcess(target)).rejects.toThrow('identity changed')
      } finally {
        await unlink(commands)
        await symlink(commandTarget, commands, 'junction')
      }
    }
    await service.terminateMonitoredProcess(target)
    const attemptsAfterTargeted = oldRemovalAttempts()
    await expect(
      owner.retryConfirmedShellFileCleanup({
        id: detachedId!,
        projectId: scopeA.projectId,
        sessionId: scopeA.sessionId
      })
    ).resolves.toBe(false)
    expect(oldRemovalAttempts()).toBe(attemptsAfterTargeted)
    await expect(stat(temporaryRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(tempReceipt)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(evidencePath)).rejects.toMatchObject({ code: 'ENOENT' })
    await original?.requestProcessTreeTermination?.()
    expect(windowsProcessStartTicks(replacements[0]!)).toBe(replacementBirth)
    expect(await shell(a, 'replacement-reuse', 'Write-Output "$PID/$nextValue"')).toMatchObject({
      shellCommandState: 'receipt-complete',
      stdout: replacements[0] + '/kept\r\n'
    })
    expect(await readFile(marker, 'utf8')).toBe(pid + ';')
    const saved = (await readRuns()).filter((run) => run.runId === result.runId)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      ...facts,
      text: {
        stdout: expect.stringContaining('partial-out'),
        stderr: expect.stringContaining('partial-err')
      }
    })
    expect(originalCleanups).toBe(1)
  },
  55_000
)
