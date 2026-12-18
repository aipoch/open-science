import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { NotebookNetworkSandbox } from '@aipoch/notebook-network-sandbox'
import { expect, it, vi } from 'vitest'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import type { NotebookRunDocument } from '../../shared/notebook'
import { DEFAULT_NOTEBOOK_NETWORK_SETTINGS } from '../../shared/notebook-network'
import * as processTree from '../process-tree'
import { windowsProcessStartTicks } from '../windows-process-query'
import {
  KernelProcessLifecycleOwner,
  type KernelProcessRecoveryController
} from './kernel-process-lifecycle.windows-posix'
import { createRootNotebookLane, notebookLaneKey } from './lane-identity'
import { NotebookLocalRpcServer } from './local-rpc-server'
import { createNotebookMcpServer, createNotebookMcpServerConfig } from './mcp-server'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookNetworkSandboxOwner } from './network-sandbox-owner'
import { getNotebookSessionRoot } from './repository'
import { NotebookRuntimeService } from './runtime-service'

const resetRuntimeOwnership = configureTestRuntimeMetadata()

it.skipIf(process.platform === 'win32').each(['execute', 'shutdown'] as const)(
  'runs a real replacement REPL through MCP and rechecks late ownership evidence on %s',
  async (recheck) => {
    const root = await mkdtemp(join(tmpdir(), 'notebook-degraded-mcp-'))
    const scope = { projectId: 'project', sessionId: 'session', workspaceCwd: root }
    const rootFrameId = 'root-frame-session'
    const lane = createRootNotebookLane(scope.projectId, scope.sessionId, rootFrameId)
    const laneKey = notebookLaneKey(lane)
    const processKey = 'repl'
    const ledgerPrefix = createHash('sha256')
      .update(laneKey + '\0' + processKey)
      .digest('hex')
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: scope.projectId,
      memoryPolicy: healthyNotebookMemoryPolicy()
    })
    const rpc = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const client = new Client({ name: 'notebook-recovery-test', version: '1.0.0' })
    let server: ReturnType<typeof createNotebookMcpServer> | undefined
    try {
      const previous = new KernelProcessLifecycleOwner({ storageRoot: root })
      const oldEpoch = 'old-epoch'
      const intent = previous.beginSpawn({ laneKey, processKey, kernelEpochId: oldEpoch })
      const oldPid = 4242
      const receipt = previous.recordSpawned(intent, { pid: oldPid, posixBirthToken: 'fixture' })
      const ledger = dirname(receipt.path)
      const oldName = `${ledgerPrefix}.active.${oldPid}.${receipt.receiptId}.json`
      const oldPath = join(ledger, oldName)
      await rename(receipt.path, oldPath)
      const oldRecord = await readFile(oldPath, 'utf8')
      // Inject only the inconclusive OS observation. Receipt recovery, the RPC, and the new
      // kernel process use the production path, with no signals sent to the synthetic PID.
      const lifecycle = (
        service as unknown as {
          kernelProcessLifecycle: { controller: KernelProcessRecoveryController }
        }
      ).kernelProcessLifecycle
      const probe = vi.spyOn(lifecycle.controller, 'probe').mockResolvedValue('unknown')
      const terminate = vi.spyOn(lifecycle.controller, 'terminate')
      await service.recoverInterruptedOperations()

      const connection = await rpc.issueSessionConnection(
        scope.sessionId,
        scope.projectId,
        rootFrameId,
        true,
        service.createExecutionIntent(scope)
      )
      server = createNotebookMcpServer({ ...scope, ...connection })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      const response = await client.callTool({
        name: 'repl_execute',
        arguments: { code: 'console.log("replacement-kernel-ok")' }
      })
      const result = JSON.stringify(response)
      expect(response.isError, result).not.toBe(true)
      expect(result).not.toMatch(/KERNEL_STARTUP_FENCE|cleanup-verified/u)
      const reply = (response.content as Array<{ type: string; text?: string }>).find(
        (item) => item.type === 'text'
      )
      expect(JSON.parse(reply?.text ?? '{}')).toMatchObject({
        status: 'completed',
        stdout: 'replacement-kernel-ok\n'
      })
      await vi.waitFor(() =>
        expect(probe).toHaveBeenCalledWith(
          expect.objectContaining({ laneKey, processKey, kernelEpochId: oldEpoch }),
          ...(process.platform === 'darwin' ? [expect.any(Function)] : [])
        )
      )
      expect(terminate).not.toHaveBeenCalled()
      expect(await readFile(oldPath, 'utf8')).toBe(oldRecord)
      const entries = await readdir(ledger)
      const replacements = entries.filter(
        (name) =>
          name.startsWith(`${ledgerPrefix}.`) && name.includes('.active.') && name !== oldName
      )
      expect(replacements).toHaveLength(1)
      const replacementRecord = JSON.parse(await readFile(join(ledger, replacements[0]), 'utf8'))
      expect(replacementRecord).toMatchObject({ laneKey, processKey })
      expect(replacementRecord.kernelEpochId).not.toBe(oldEpoch)
      expect(replacementRecord.ownerToken === intent.record.ownerToken).toBe(false)
      expect((await service.state(scope)).runs.at(-1)).toMatchObject({
        status: 'completed',
        kernelEpochId: replacementRecord.kernelEpochId
      })

      if (recheck === 'execute') {
        probe.mockResolvedValue('dead')
        const continued = await client.callTool({
          name: 'repl_execute',
          arguments: { code: 'console.log("continued")' }
        })
        expect(continued.isError, JSON.stringify(continued)).not.toBe(true)
        expect((await service.state(scope)).runs.at(-1)).toMatchObject({
          status: 'completed',
          kernelEpochId: replacementRecord.kernelEpochId
        })
        await vi.waitFor(() =>
          expect(readFile(oldPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
        )
      } else {
        await expect(service.shutdownAll()).resolves.toMatchObject({ reaped: false })
        probe.mockResolvedValue('dead')
        const afterShutdown = vi.fn(async () => undefined)
        await expect(service.shutdownAll({ afterShutdown })).resolves.toMatchObject({
          reaped: true
        })
        expect(afterShutdown).toHaveBeenCalledOnce()
        await expect(readFile(oldPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally {
      await client.close()
      await server?.close()
      await rpc.close()
      await service.dispose()
      await resetRuntimeOwnership()
      await rm(root, { recursive: true, force: true })
    }
  },
  20_000
)

// Requires npm run build:backend and a local CPython (OPEN_SCIENCE_TEST_PYTHON or python on PATH).
// Set OPEN_SCIENCE_TEST_RSCRIPT to include a local R with jsonlite. Protected mode needs Windows elevation.
it
  .runIf(process.platform === 'win32' && process.env.RUN_WINDOWS_NOTEBOOK_STDIO_MCP === '1')
  .each(['standard', 'protected'] as const)(
  'executes independent kernels over Windows %s stdio MCP while a timed-out Shell is alive',
  async (mode) => {
    const python = execFileSync(
      process.env.OPEN_SCIENCE_TEST_PYTHON ?? 'python',
      ['-c', 'import sys; print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 }
    ).trim()
    const rscript = process.env.OPEN_SCIENCE_TEST_RSCRIPT
    const interpreters = { python, r: rscript }
    const root = await mkdtemp(join(tmpdir(), 'notebook-stdio-windows-'))
    vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
    vi.stubEnv('OPEN_SCIENCE_INSTALLATION_STATE_ROOT', join(root, 'installations'))
    vi.stubEnv('OPEN_SCIENCE_INSTALLATION_OWNER', undefined)
    if (mode === 'protected') {
      const system32 = join(process.env.SystemRoot!, 'System32')
      // The AppContainer journals only the system family and fixture runtimes for these calls.
      vi.stubEnv('PATH', [system32, join(system32, 'Wbem')].join(';'))
    }
    const commandRoot = join(root, 'commands')
    const shellRuntime = { kind: 'powershell', version: '5.1' } as const
    const owner = new NotebookNetworkSandboxOwner({
      resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
      temporaryRoot: commandRoot,
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: 'stdio-project',
      // Model an active Agent turn. Four idle data kernels would trigger capacity reclamation.
      isSessionBusy: (_projectId, sessionId) => sessionId === 'session-a',
      memoryPolicy: healthyNotebookMemoryPolicy(),
      processSandbox: owner,
      shellRuntimeBinding: shellRuntime,
      discoverRuntimes: async (language) => {
        const interpreter = interpreters[language]
        return interpreter
          ? [
              {
                language,
                provenance: 'user-own',
                envId: interpreter,
                interpreterPath: interpreter,
                label: `Local ${language}`,
                version: 'local',
                runnable: true
              }
            ]
          : []
      },
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: {
            enabled: Object.fromEntries(
              Object.values(interpreters)
                .filter(Boolean)
                .map((path) => [path, true])
            ),
            installAuthorized: {}
          },
          manualInterpreters: [],
          packageMirror: {}
        })
      }
    })
    const rpc = new NotebookLocalRpcServer(service)
    const clients: Client[] = []
    const launches: string[] = []
    let revealProof = false
    let stopOriginal: (() => Promise<boolean>) | undefined
    const terminate = vi.spyOn(processTree, 'terminateProcessTree')
    const wrap = NotebookNetworkSandbox.prototype.wrap
    const nativeShell = vi
      .spyOn(NotebookNetworkSandbox.prototype, 'wrap')
      .mockImplementation(async function (this: NotebookNetworkSandbox, request) {
        const wrapped = await wrap.call(this, request)
        if (!request.windowsShellControlPipe) return wrapped
        launches.push(wrapped.argv[1])
        if (launches.length > 1) return wrapped
        stopOriginal = wrapped.requestProcessTreeTermination
        expect(stopOriginal).toBeTypeOf('function')
        const originalProof = wrapped.confirmProcessTreeTermination
        const originalState = wrapped.confirmProcessState
        expect(originalProof).toBeTypeOf('function')
        expect(originalState).toBeTypeOf('function')
        return {
          ...wrapped,
          // Fail both stop attempts for this timeout only. Keep the original Job owner for teardown.
          requestProcessTreeTermination: async () => {
            terminate.mockResolvedValueOnce({ reaped: false })
            return false
          },
          // Withhold the result of the original native Job's proof until explicitly released.
          confirmProcessTreeTermination: () =>
            revealProof ? originalProof!() : Promise.resolve(false),
          confirmProcessState: () =>
            revealProof ? originalState!() : Promise.resolve('termination-unknown' as const)
        }
      })
    const open = async (sessionId: string): Promise<Client> => {
      const scope = { projectId: 'stdio-project', sessionId, workspaceCwd: join(root, sessionId) }
      await mkdir(scope.workspaceCwd)
      await service.bindRuntime({ ...scope, language: 'python', runtimeId: python })
      if (rscript) await service.bindRuntime({ ...scope, language: 'r', runtimeId: rscript })
      const rpcConnection = await rpc.issueSessionConnection(
        sessionId,
        scope.projectId,
        `root-frame-${sessionId}`,
        false,
        service.createExecutionIntent(scope)
      )
      expect(rpcConnection.socketPath).toMatch(/^\\\\\.\\pipe\\/u)
      const config = createNotebookMcpServerConfig({
        ...scope,
        ...rpcConnection,
        command: process.execPath,
        entryPath: join(process.cwd(), 'out/backend/index.cjs'),
        memoryTools: false,
        shellRuntime
      })
      const client = new Client({ name: 'windows-stdio-kernel-recovery', version: '1.0.0' })
      clients.push(client)
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: Object.fromEntries([
          ...config.env.map(({ name, value }) => [name, value]),
          ['OPEN_SCIENCE_E2E_STORAGE_ROOT', root]
        ]),
        stderr: 'pipe'
      })
      const diagnostics: string[] = []
      transport.stderr?.on('data', (chunk: Buffer) => diagnostics.push(chunk.toString('utf8')))
      client.onerror = (error) => diagnostics.push(error.message)
      try {
        await client.connect(transport, { timeout: 20_000 })
      } catch (cause) {
        throw new Error(`Notebook stdio initialization failed. ${diagnostics.join('\n')}`, {
          cause
        })
      }
      return client
    }
    const call = async (
      client: Client,
      name: string,
      args: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      const reply = await client.callTool({ name, arguments: args })
      const content = reply.content as Array<{ type: string; text?: string }>
      const raw = content.find((item) => item.type === 'text')?.text ?? ''
      const result = JSON.parse(raw)
      const isExecution = ['bash_execute', 'notebook_execute', 'repl_execute'].includes(name)
      expect(Boolean(reply.isError), raw).toBe(
        isExecution && ['failed', 'timeout', 'interrupted'].includes(result.status)
      )
      return result
    }
    const runPython = (client: Client, code: string): Promise<Record<string, unknown>> =>
      call(client, 'notebook_execute', { language: 'python', code })
    const runR = (client: Client, code: string): Promise<Record<string, unknown>> =>
      call(client, 'notebook_execute', { language: 'r', code })
    const runRepl = (client: Client, code: string): Promise<Record<string, unknown>> =>
      call(client, 'repl_execute', { code })
    let protectionSetupComplete = mode === 'standard'
    let shouldRemoveProtection = false
    try {
      if (mode === 'protected') {
        expect(await owner.windowsProtectionConfigured()).toBe(false)
        const setup = await owner.installWindows()
        protectionSetupComplete = true
        shouldRemoveProtection = !setup.cancelled
        expect(setup).toEqual({ cancelled: false })
      }
      const a = await open('session-a')
      const b = await open('session-b')
      expect(await runPython(a, 'retained = 42; print(retained)')).toMatchObject({
        status: 'completed',
        stdout: '42\n'
      })
      const originalRepl = await runRepl(a, 'globalThis.retained = 73; console.log(retained)')
      expect(originalRepl, JSON.stringify(originalRepl)).toMatchObject({
        status: 'completed',
        stdout: '73\n'
      })
      if (rscript) {
        expect(await runR(a, 'retained <- 86; cat(retained, "\\n", sep="")')).toMatchObject({
          status: 'completed',
          stdout: '86'
        })
      }
      const existingCommands = await readdir(commandRoot)
      const sessionRoot = getNotebookSessionRoot(root, 'stdio-project', 'session-a')
      const marker = join(sessionRoot, 'handoff', 'shell.txt')
      const stalled = await call(a, 'bash_execute', {
        command: `$dir = $env:OPEN_SCIENCE_HANDOFF_DIR
[IO.File]::AppendAllText((Join-Path $dir 'shell.txt'), "$PID;")
Write-Output 'shell-started'
[Console]::Error.WriteLine('shell-stderr')
for ($i = 0; $i -lt 900; $i++) {
  if (Test-Path -LiteralPath (Join-Path $dir 'ping')) { break }
  Start-Sleep -Milliseconds 100
}
[IO.File]::WriteAllText((Join-Path $dir 'pong'), [string]$PID)
Start-Sleep -Seconds 25`,
        timeoutMs: 5_000
      })
      const outcome = {
        status: 'timeout',
        exitCode: null,
        shellCommandState: 'receipt-missing',
        shellCleanupFailure: 'process'
      }
      expect(stalled).toMatchObject({
        ...outcome,
        stdout: expect.stringContaining('shell-started'),
        stderr: expect.stringContaining('shell-stderr')
      })
      expect(launches).toEqual([mode === 'standard' ? 'supervise' : 'launch'])
      const once = await readFile(marker, 'utf8')
      expect(once).toMatch(/^\d+;$/)
      const pid = Number(once.slice(0, -1))
      const birth = windowsProcessStartTicks(pid)
      expect(birth).toBeDefined()
      const shellReceipts = (await readdir(commandRoot)).filter(
        (name) => name.endsWith('.receipt') && !existingCommands.includes(name)
      )
      expect(shellReceipts).toHaveLength(1)

      expect(await runPython(a, 'print(retained)')).toMatchObject({
        status: 'completed',
        stdout: '42\n'
      })
      const coldPython = await runPython(b, 'fresh = "fresh-python"; print(fresh)')
      expect.soft(coldPython, JSON.stringify(coldPython)).toMatchObject({
        status: 'completed',
        stdout: 'fresh-python\n'
      })
      if (rscript) {
        expect(await runR(a, 'cat(retained, "\\n", sep="")')).toMatchObject({
          status: 'completed',
          stdout: '86'
        })
        const coldR = await runR(b, 'fresh <- "fresh-r"; cat(fresh)')
        expect.soft(coldR, JSON.stringify(coldR)).toMatchObject({
          status: 'completed',
          stdout: 'fresh-r'
        })
      }
      expect(await runRepl(a, 'console.log(retained)')).toMatchObject({
        status: 'completed',
        stdout: '73\n'
      })
      expect(await runRepl(b, 'globalThis.kept = 91; console.log(kept)')).toMatchObject({
        status: 'completed',
        stdout: '91\n'
      })
      expect(await call(a, 'notebook_restart', { kernel: 'repl' })).toMatchObject({
        status: 'restarted',
        kernel: 'repl'
      })
      const restartedRepl = await runRepl(
        a,
        'globalThis.fresh = "fresh-repl"; console.log(typeof retained, fresh)'
      )
      expect.soft(restartedRepl, JSON.stringify(restartedRepl)).toMatchObject({
        status: 'completed',
        stdout: 'undefined fresh-repl\n'
      })
      const afterRestart = await runPython(a, 'print(retained)')
      expect(afterRestart, JSON.stringify(afterRestart)).toMatchObject({
        status: 'completed',
        stdout: '42\n'
      })
      expect(
        await call(b, 'notebook_restart', { language: 'python', environment: 'default-python' })
      ).toMatchObject({ status: 'restarted', language: 'python' })
      expect(
        await runPython(b, 'print("fresh" in globals()); fresh = "restarted-python"')
      ).toMatchObject({ status: 'completed', stdout: 'False\n' })
      if (rscript) {
        expect(
          await call(b, 'notebook_restart', { language: 'r', environment: 'default-r' })
        ).toMatchObject({ status: 'restarted', language: 'r' })
        expect(await runR(b, 'cat(exists("fresh")); fresh <- "restarted-r"')).toMatchObject({
          status: 'completed',
          stdout: 'FALSE'
        })
      }
      // Authenticate locally without contacting an external destination.
      const probe = `import os, socket, urllib.parse
p = urllib.parse.urlsplit(os.environ["HTTPS_PROXY"])
with socket.create_connection((p.hostname, p.port), timeout=3) as s:
    s.sendall(bytes([5, 1, 2]))
    assert s.recv(2) == bytes([5, 2])
    u, pw = [urllib.parse.unquote(v).encode() for v in (p.username, p.password)]
    s.sendall(bytes([1, len(u)]) + u + bytes([len(pw)]) + pw)
    assert s.recv(2) == bytes([1, 0])
print(fresh)`
      expect(await runPython(b, probe)).toMatchObject({
        status: 'completed',
        stdout: 'restarted-python\n'
      })
      // Demand a new response after every kernel has run, excluding stale PID files and PID reuse.
      await writeFile(join(dirname(marker), 'ping'), '')
      await expect.poll(() => readFile(join(dirname(marker), 'pong'), 'utf8')).toBe(String(pid))
      expect(windowsProcessStartTicks(pid)).toBe(birth)
      expect(await stopOriginal!()).toBe(true)
      stopOriginal = undefined
      await expect.poll(() => windowsProcessStartTicks(pid)).not.toBe(birth)
      const blocked = await call(b, 'bash_execute', { command: "Write-Output 'new-shell'" })
      expect(blocked).toMatchObject({
        errorCode: 'shell-cleanup-incomplete',
        shellCommandState: 'not-submitted',
        shellCleanupFailure: expect.any(String)
      })
      expect(await readdir(commandRoot)).toEqual(expect.arrayContaining(shellReceipts))
      revealProof = true
      expect(await call(b, 'bash_execute', { command: "Write-Output 'new-shell'" })).toMatchObject({
        exitCode: 0,
        stdout: expect.stringContaining('new-shell')
      })
      expect(await readFile(marker, 'utf8')).toBe(once)
      for (const stream of ['stdout', 'stderr'] as const) {
        expect(
          await call(a, 'notebook_state', { runIds: [stalled.runId], outputStream: stream })
        ).toMatchObject({ ...outcome, runId: stalled.runId, stream, text: stalled[stream] })
      }
      const history = JSON.parse(
        await readFile(join(sessionRoot, 'run.json'), 'utf8')
      ) as NotebookRunDocument
      expect(history.runs.filter((run) => run.runId === stalled.runId)).toEqual([
        expect.objectContaining({
          ...outcome,
          text: expect.objectContaining({ stdout: stalled.stdout, stderr: stalled.stderr })
        })
      ])
      expect(await runRepl(a, 'console.log(fresh)')).toMatchObject({
        status: 'completed',
        stdout: 'fresh-repl\n'
      })
      expect(await readdir(commandRoot)).not.toContain(shellReceipts[0])
      expect(await runRepl(b, 'console.log(kept)')).toMatchObject({
        status: 'completed',
        stdout: '91\n'
      })
      expect(await runPython(b, probe)).toMatchObject({
        status: 'completed',
        stdout: 'restarted-python\n'
      })
      if (rscript) {
        expect(await runR(b, 'cat(fresh)')).toMatchObject({
          status: 'completed',
          stdout: 'restarted-r'
        })
      }
      expect(await runPython(a, 'print(retained)')).toMatchObject({
        status: 'completed',
        stdout: '42\n'
      })
    } finally {
      revealProof = true
      terminate.mockRestore()
      let cleanupVerified = false
      try {
        await stopOriginal?.()
        await Promise.all(clients.map((client) => client.close()))
        await rpc.close()
        await expect(service.shutdownAll()).resolves.toMatchObject({ reaped: true })
        if (shouldRemoveProtection) {
          expect(await owner.removeWindows()).toEqual({ cancelled: false })
          expect(await owner.windowsProtectionConfigured()).toBe(false)
        }
        cleanupVerified = protectionSetupComplete
      } finally {
        try {
          await service.dispose()
          await owner.dispose()
          await resetRuntimeOwnership()
          if (cleanupVerified)
            await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        } finally {
          nativeShell.mockRestore()
          vi.unstubAllEnvs()
        }
      }
    }
  },
  180_000
)
