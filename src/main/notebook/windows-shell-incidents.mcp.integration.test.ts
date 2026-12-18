import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { NotebookNetworkSandbox } from '@aipoch/notebook-network-sandbox'
import { expect, it, vi } from 'vitest'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import type { NotebookRunDocument } from '../../shared/notebook'
import { DEFAULT_NOTEBOOK_NETWORK_SETTINGS } from '../../shared/notebook-network'
import * as processTree from '../process-tree'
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
  .each(['clear', 'live', 'unproven', 'file-lock', 'receipt-lock'] as const)(
  'records the Windows standard stdio incident: %s',
  async (scenario) => {
    const python = execFileSync(
      process.env.OPEN_SCIENCE_TEST_PYTHON ?? 'python',
      ['-c', 'import sys; print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 }
    ).trim()
    const root = await mkdtemp(join(tmpdir(), 'notebook-shell-incident-'))
    vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
    vi.stubEnv('OPEN_SCIENCE_INSTALLATION_STATE_ROOT', join(root, 'installations'))
    vi.stubEnv('OPEN_SCIENCE_INSTALLATION_OWNER', undefined)
    const owner = new NotebookNetworkSandboxOwner({
      configRoot: root,
      resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
      temporaryRoot: join(root, 'commands'),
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
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: scopeA.projectId,
      shellConcurrencyLimit: 2,
      memoryPolicy: healthyNotebookMemoryPolicy(),
      processSandbox: owner,
      shellRuntimeBinding: shellRuntime,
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
    const restarts: Array<{ temporaryRoot: string; protectedMode: boolean | undefined }> = []
    let original: Awaited<ReturnType<NotebookNetworkSandbox['wrap']>> | undefined
    let hideProof = scenario === 'live' || scenario === 'unproven'
    let allowStop = scenario !== 'live'
    let releaseLock: (() => Promise<void>) | undefined
    let originalDispatched = false
    let phase = 'setup'
    const report = (event: string, evidence: unknown): void => {
      process.stdout.write(
        'INCIDENT ' + JSON.stringify({ scenario, phase, event, evidence }) + '\n'
      )
    }
    const ownerWrap = owner.wrap.bind(owner)
    vi.spyOn(owner, 'wrap').mockImplementation(async (request) => {
      const started = performance.now()
      try {
        const result = await ownerWrap(request)
        report('prepare', {
          runtime: request.runtime,
          session: request.sessionId,
          project: request.projectId,
          ms: Math.round(performance.now() - started)
        })
        return {
          ...result,
          cleanup: async (reason, outcome) => {
            const cleanupStarted = performance.now()
            const cleaned = await result.cleanup(reason, outcome)
            report('owner-cleanup', {
              reason,
              runtime: request.runtime,
              session: request.sessionId,
              project: request.projectId,
              ms: Math.round(performance.now() - cleanupStarted),
              ...cleaned
            })
            return cleaned
          }
        }
      } catch (error) {
        report('prepare-rejected', {
          runtime: request.runtime,
          session: request.sessionId,
          project: request.projectId,
          ms: Math.round(performance.now() - started),
          error: String(error)
        })
        throw error
      }
    })
    const terminate = vi.spyOn(processTree, 'terminateProcessTree')
    const wrap = NotebookNetworkSandbox.prototype.wrap
    const packageWrap = vi
      .spyOn(NotebookNetworkSandbox.prototype, 'wrap')
      .mockImplementation(async function (this: NotebookNetworkSandbox, request) {
        const wrapped = await wrap.call(this, request)
        if (!request.windowsShellControlPipe) return wrapped
        restarts.push({
          temporaryRoot: request.env!.TEMP!,
          protectedMode: request.windowsProtectionRequired
        })
        if (original) return wrapped
        original = wrapped
        expect(wrapped.requestProcessTreeTermination).toBeTypeOf('function')
        expect(wrapped.confirmProcessTreeTermination).toBeTypeOf('function')
        expect(wrapped.confirmProcessState).toBeTypeOf('function')
        return {
          ...wrapped,
          requestProcessTreeTermination: async () => {
            if (allowStop) return wrapped.requestProcessTreeTermination!()
            // Only A's timed-out termination requests trigger this injected fallback failure.
            terminate.mockResolvedValueOnce({ reaped: false })
            return false
          },
          confirmProcessTreeTermination: () =>
            hideProof ? Promise.resolve(false) : wrapped.confirmProcessTreeTermination!(),
          confirmProcessState: () =>
            hideProof ? Promise.resolve('termination-unknown') : wrapped.confirmProcessState!(),
          cleanup: async (reason, outcome) => {
            const cleaned = await wrapped.cleanup(reason, outcome)
            report('package-cleanup-original', { reason, ...cleaned })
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
    try {
      const entry = join(process.cwd(), 'out/backend/index.cjs')
      report('build', {
        cwd: process.cwd(),
        entry,
        sha256: createHash('sha256')
          .update(await readFile(entry))
          .digest('hex'),
        node: process.version,
        python
      })
      const a = await open(scopeA)
      const b = await open(scopeB)
      const c = await open(scopeC)
      const primed = await shell(
        a,
        'prime',
        "$global:incidentValue = 'original'; Write-Output $PID; Write-Output $PSVersionTable.PSVersion.ToString()"
      )
      expect(primed).toMatchObject({
        status: 'completed',
        exitCode: 0,
        shellCommandState: 'receipt-complete'
      })
      expect(restarts).toHaveLength(1)
      expect(restarts[0].protectedMode).toBe(false)
      const [pidText, psVersion] = String(primed.stdout).trim().split(/\r?\n/u)
      expect(psVersion).toMatch(/^5\.1\./u)
      const pid = Number(pidText)
      const birth = windowsProcessStartTicks(pid)
      expect(birth).toBeTruthy()
      const temporaryRoot = restarts[0].temporaryRoot
      const gateway = new URL(original!.env.HTTPS_PROXY!)
      expect(gateway.hostname).toBe('127.0.0.1')
      const gatewayPort = Number(gateway.port)
      expect(await probeLoopbackGateway(gatewayPort)).toBe('connected')
      const lockPath = join(temporaryRoot, 'incident.lock')
      const verifyLock = async (): Promise<string> => {
        try {
          await unlink(lockPath)
          return 'deleted'
        } catch (error) {
          return (error as NodeJS.ErrnoException).code ?? 'unknown'
        }
      }
      if (scenario === 'file-lock' || scenario === 'receipt-lock') {
        releaseLock = await lockFile(python, lockPath)
        expect(await verifyLock()).toMatch(/EPERM|EBUSY|EACCES/u)
      }
      const heartbeat = async (label: string): Promise<void> => {
        const challenge = randomUUID()
        await writeFile(join(handoff, 'ping'), challenge)
        await expect
          .poll(() => readFile(join(handoff, 'pong'), 'utf8').catch(() => ''), { timeout: 3_000 })
          .toBe(String(pid) + ':' + challenge)
        expect(windowsProcessStartTicks(pid)).toBe(birth)
        report(label, { pid, birth, challenge })
      }
      const onceText = String(pid) + ';'
      const receiptControl = scenario === 'receipt-lock'
      const originalCode = [
        '[IO.File]::AppendAllText(' + powershellQuote(marker) + ', "$PID;")',
        "Write-Output 'partial-out'",
        "[Console]::Error.WriteLine('partial-err')",
        ...(receiptControl
          ? []
          : [
              '$lastChallenge = ""',
              'for ($i = 0; $i -lt 1800; $i++) {',
              "  $ping = Join-Path $env:OPEN_SCIENCE_HANDOFF_DIR 'ping'",
              '  if (Test-Path -LiteralPath $ping) {',
              '    $challenge = [IO.File]::ReadAllText($ping)',
              '    if ($challenge -and $lastChallenge -ne $challenge) {',
              '      $lastChallenge = $challenge',
              "      [IO.File]::WriteAllText((Join-Path $env:OPEN_SCIENCE_HANDOFF_DIR 'pong'), ([string]$PID + ':' + $challenge))",
              '    }',
              '  }',
              '  Start-Sleep -Milliseconds 100',
              '}'
            ])
      ].join('\n')
      phase = 'trigger'
      originalDispatched = true
      const result = await shell(a, 'original-run', originalCode, 2_000)
      const failure =
        scenario === 'file-lock'
          ? 'files'
          : scenario === 'live' || scenario === 'unproven'
            ? 'process'
            : undefined
      const facts = {
        status: receiptControl ? 'completed' : 'timeout',
        exitCode: receiptControl ? 0 : null,
        shellCommandState: receiptControl ? 'receipt-complete' : 'receipt-missing',
        ...(failure ? { shellCleanupFailure: failure } : {})
      }
      expect(result).toMatchObject(facts)
      expect(result.shellCleanupFailure).toBe(failure)
      expect(result.stdout).toContain('partial-out')
      expect(result.stderr).toContain('partial-err')
      expect(await readFile(marker, 'utf8')).toBe(onceText)
      expect(result.hint ?? '').not.toMatch(/may.have.run|cleanup-verified/u)
      if (!receiptControl) expect(result.hint).toContain('No complete receipt was received')
      if (receiptControl)
        expect(await call(a, 'shutdown-after-receipt', 'notebook_shutdown')).toMatchObject({
          status: 'shutdown'
        })
      const verifyFault = async (label: string): Promise<void> => {
        if (scenario === 'live') {
          await heartbeat(label)
          return
        }
        await expect.poll(() => windowsProcessStartTicks(pid), { timeout: 5_000 }).not.toBe(birth)
        const gatewayState = await probeLoopbackGateway(gatewayPort)
        // Check before opening any new Shell in the clear control, where ports can be reused.
        if (scenario !== 'clear' || label === 'original-identity-before-probes')
          expect(gatewayState).toBe('ECONNREFUSED')
        const lockError = releaseLock ? await verifyLock() : undefined
        if (releaseLock) expect(lockError).toMatch(/EPERM|EBUSY|EACCES/u)
        report(label, {
          pid,
          birth,
          currentBirth: windowsProcessStartTicks(pid),
          proofHidden: hideProof,
          gatewayState,
          lockError
        })
      }
      await verifyFault('original-identity-before-probes')
      phase = 'fault-held'
      const same = await shell(a, 'same-session-shell', 'Write-Output "same-session:$PID"')
      const sibling = await shell(b, 'same-project-shell', 'Write-Output "same-project:$PID"')
      const foreign = await shell(c, 'other-project-shell', 'Write-Output "other-project:$PID"')
      const pythonResult = await call(b, 'cold-python', 'notebook_execute', {
        language: 'python',
        code: 'incident_value = 42\nprint(incident_value)'
      })
      const replClient = receiptControl ? b : a
      const replResult = await call(replClient, 'cold-repl', 'repl_execute', {
        code: 'globalThis.incidentValue = 73; console.log(incidentValue)'
      })
      await verifyFault('original-identity-after-probes')
      for (const [label, probe] of [
        ['same-session', same],
        ['same-project', sibling],
        ['other-project', foreign]
      ] as const) {
        if (scenario === 'clear') {
          expect(probe).toMatchObject({
            status: 'completed',
            exitCode: 0,
            stdout: expect.stringContaining(label + ':')
          })
        } else {
          expect(probe).toMatchObject({
            status: receiptControl && label === 'same-session' ? 'cancelled' : 'failed',
            exitCode: null,
            shellCommandState: 'not-submitted',
            errorCode: 'shell-cleanup-incomplete'
          })
          expect(probe.stdout ?? '').toBe('')
        }
      }
      expect(restarts).toHaveLength(scenario === 'clear' ? 4 : 1)
      expect(pythonResult).toMatchObject({ status: 'completed', stdout: '42\n' })
      expect(replResult).toMatchObject({ status: 'completed', stdout: '73\n' })
      if (scenario !== 'clear') await stat(temporaryRoot)
      const state = await call(a, 'agent-history-stdout', 'notebook_state', {
        runIds: [result.runId],
        outputStream: 'stdout'
      })
      expect(state).toMatchObject({ ...facts, text: expect.stringContaining('partial-out') })
      const stderr = await call(a, 'agent-history-stderr', 'notebook_state', {
        runIds: [result.runId],
        outputStream: 'stderr'
      })
      expect(stderr).toMatchObject({ ...facts, text: expect.stringContaining('partial-err') })

      phase = 'recovery'
      allowStop = true
      if (scenario === 'live') expect(await original?.requestProcessTreeTermination?.()).toBe(true)
      hideProof = false
      await releaseLock?.()
      if (scenario === 'file-lock') {
        // One full Windows deletion budget elapses without a new request.
        await delay(3_200)
        expect((await stat(temporaryRoot + '.receipt')).isFile()).toBe(true)
        report('still-retained-after-unlock', { msWithoutRequest: 3_200 })
      }
      releaseLock = undefined
      if (receiptControl) {
        const afterUnlock = await shell(
          a,
          'first-shell-after-unlock',
          'Write-Output "after-unlock"'
        )
        expect(afterUnlock).toMatchObject({
          status: 'cancelled',
          shellCommandState: 'not-submitted'
        })
        expect(await call(a, 'shutdown-retry', 'notebook_shutdown')).toMatchObject({
          status: 'shutdown'
        })
      }
      const recovered = await shell(
        a,
        'recovered-shell',
        '$global:nextValue = \'kept\'; Write-Output "$PID/$incidentValue"'
      )
      expect(recovered).toMatchObject({
        status: 'completed',
        exitCode: 0,
        shellCommandState: 'receipt-complete'
      })
      expect(recovered.stdout).toMatch(/^\d+\/\r?\n$/u)
      expect(Number(String(recovered.stdout).split('/')[0])).not.toBe(pid)
      await expect(stat(temporaryRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(temporaryRoot + '.receipt')).rejects.toMatchObject({ code: 'ENOENT' })
      if (scenario === 'live') {
        const oldStop = await original?.requestProcessTreeTermination?.()
        report('late-old-native-stop', oldStop)
      }
      const reused = await shell(a, 'replacement-reuse', 'Write-Output "$PID/$nextValue"')
      expect(reused.stdout).toBe(String(recovered.stdout).replace('/', '/kept'))
      expect(await readFile(marker, 'utf8')).toBe(onceText)
      const readRuns = async (scope: typeof scopeA): Promise<NotebookRunDocument['runs']> => {
        const dir = getNotebookSessionRoot(root, scope.projectId, scope.sessionId)
        return (JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')) as NotebookRunDocument)
          .runs
      }
      const originalRuns = await readRuns(scopeA)
      const saved = originalRuns.filter((run) => run.runId === result.runId)
      expect(saved).toHaveLength(1)
      const [persisted] = saved
      expect(persisted).toMatchObject(facts)
      expect(persisted.text.stdout).toContain('partial-out')
      expect(persisted.text.stderr).toContain('partial-err')
      report('persisted-original', {
        runId: persisted.runId,
        status: persisted.status,
        exitCode: persisted.exitCode,
        shellCommandState: persisted.shellCommandState,
        shellCleanupFailure: persisted.shellCleanupFailure,
        stdout: persisted.text.stdout,
        stderr: persisted.text.stderr,
        shellConcurrency: persisted.shellConcurrency,
        runRows: saved.length,
        marker: onceText
      })
      for (const [scope, reply] of [
        [scopeA, same],
        [scopeB, sibling],
        [scopeC, foreign]
      ] as const) {
        const run = (await readRuns(scope)).find((item) => item.runId === reply.runId)
        expect(run?.shellConcurrency).toEqual({ limit: 2, slot: 1 })
        report('probe-admission', {
          project: scope.projectId,
          session: scope.sessionId,
          runId: run?.runId,
          shellConcurrency: run?.shellConcurrency
        })
      }
      expect(
        await call(b, 'python-after-recovery', 'notebook_execute', {
          language: 'python',
          code: 'print(incident_value)'
        })
      ).toMatchObject({ status: 'completed', stdout: '42\n' })
      expect(
        await call(replClient, 'repl-after-recovery', 'repl_execute', {
          code: 'console.log(incidentValue)'
        })
      ).toMatchObject({ status: 'completed', stdout: '73\n' })
    } finally {
      phase = 'teardown'
      allowStop = true
      hideProof = false
      terminate.mockRestore()
      const errors: unknown[] = []
      for (const cleanup of [
        () => releaseLock?.(),
        async () => {
          if (scenario === 'live' && originalDispatched)
            await original?.requestProcessTreeTermination?.()
        },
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
      packageWrap.mockRestore()
      vi.unstubAllEnvs()
      if (errors.length) {
        report('teardown-failed', { root, errors: errors.map(String) })
        expect.soft(errors, 'Incident teardown failed. Retained root: ' + root).toEqual([])
      } else await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  },
  150_000
)
