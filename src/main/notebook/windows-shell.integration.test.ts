import { join } from 'node:path'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { connect, Server } from 'node:net'
import * as processTree from '../process-tree'
import { build } from 'esbuild'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  NotebookShellProcessAdapter,
  runShellCommand,
  type NotebookShellProcessRequest
} from './shell-process'
import { ShellProcessOwnershipRegistry } from './shell-process-ownership.windows-posix'
import { createNotebookEnvironmentLifecycle } from './environment-lifecycle-workflows'
import { windowsSupervisedLaunch } from '../../../packages/notebook-network-sandbox/runtime/src/platform/windows-appcontainer'
import type { NotebookProcessSandbox, NotebookSandboxProcessState } from './process-sandbox'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookRuntimeService } from './runtime-service'
import { NotebookKernelExecutor } from './kernel-executor'
import type { NotebookExecutionRequest } from './execution-contract'
import { NotebookRunRepository } from './repository'
import { NotebookNetworkSandboxOwner } from './network-sandbox-owner'
import { DEFAULT_NOTEBOOK_NETWORK_SETTINGS } from '../../shared/notebook-network'
import { NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS } from '../../shared/notebook'
import { NotebookNetworkSandbox } from '@aipoch/notebook-network-sandbox'
import { createRootNotebookLane } from './lane-identity'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { windowsProcessStartTicks } from '../windows-process-query'

configureTestRuntimeMetadata()

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>())
}))

const POWERSHELL_PROCESS_TIMEOUT_MS = 30_000
const POWERSHELL_TEST_TIMEOUT_MS = POWERSHELL_PROCESS_TIMEOUT_MS + 5_000
const NOTEBOOK_KERNEL_EXECUTION_TIMEOUT_MS = 30_000
const NOTEBOOK_KERNEL_WAIT_TIMEOUT_MS = NOTEBOOK_KERNEL_EXECUTION_TIMEOUT_MS + 15_000

// Use the production native supervisor when requested, while keeping the workload harmless and
// independent of machine PowerShell startup speed, network access, and AppContainer installation.
const fixtureSandbox = (
  root: string,
  code: string | ((pipeName: string) => string),
  observe?: (event: Record<string, unknown>) => void
): NotebookProcessSandbox => ({
  wrap: async (invocation) => {
    const controlPipe = typeof code === 'function' ? invocation.windowsShellControlPipe : undefined
    if (typeof code === 'function' && (!controlPipe || !invocation.superviseProcessTree))
      throw new Error('The fixture requires a supervised Shell control pipe')
    const workload = typeof code === 'string' ? code : code(controlPipe!)
    const launch = invocation.superviseProcessTree
      ? windowsSupervisedLaunch({
          executable: process.execPath,
          args: ['-e', workload],
          command: '',
          windowsShellControlPipe: controlPipe,
          cwd: root,
          env: { ...invocation.env, TEMP: root },
          gatewayPort: 1,
          gatewayCredentials: { username: 'unused', password: 'unused' },
          hostPath: join(
            process.cwd(),
            'packages/notebook-network-sandbox/vendor/windows',
            process.arch,
            'notebook-appcontainer-host.exe'
          ),
          ownershipRoot: root
        })
      : { argv: [process.execPath, '-e', workload], env: invocation.env }
    return {
      executable: launch.argv[0],
      args: launch.argv.slice(1),
      env: launch.env,
      ...('confirmProcessTreeTermination' in launch
        ? {
            confirmProcessTreeTermination: async () => {
              const confirmed = await launch.confirmProcessTreeTermination()
              observe?.({ phase: 'native-proof', confirmed })
              return confirmed
            },
            requestProcessTreeTermination: async () => launch.requestProcessTreeTermination(),
            confirmProcessState: async () => launch.confirmProcessState()
          }
        : {}),
      annotateStderr: (stderr) => stderr,
      cleanup: async (reason, outcome) => {
        observe?.({
          phase: 'sandbox-cleanup',
          reason,
          processesTerminated: outcome.processesTerminated,
          canReconcile: Boolean(outcome.confirmTermination)
        })
        return {
          processesTerminated: outcome.processesTerminated,
          networkClosed: true,
          temporaryResourcesRemoved: true
        }
      }
    }
  }
})

// The supervised Node fixture stands in for the interpreter. Read the real frame before
// exiting, without emitting either PowerShell receipt marker.
const FIXTURE_SHELL_COMMAND = 'short-lived command'

const fixtureAfterShellFrame =
  (code: string) =>
  (pipeName: string): string => `
const fs = require('node:fs');
const pipe = fs.openSync(${JSON.stringify(`\\\\.\\pipe\\${pipeName}`)}, 'r');
const chunk = Buffer.alloc(4096);
let frame = '';
try {
  while (!frame.includes('\\n')) {
    const count = fs.readSync(pipe, chunk);
    if (!count) throw new Error('Shell closed the control pipe before writing a frame');
    frame += chunk.toString('ascii', 0, count);
  }
} finally {
  fs.closeSync(pipe);
}
const command = ${JSON.stringify(Buffer.from(FIXTURE_SHELL_COMMAND).toString('base64'))};
if (!Buffer.from(frame, 'base64').toString('utf8').includes(command))
  throw new Error('Expected the Shell command frame');
${code}
`

const shellRequest = (root: string): NotebookShellProcessRequest => ({
  command: FIXTURE_SHELL_COMMAND,
  runId: 'notebook-run-short-process',
  cwd: root,
  handoffDir: root,
  runtimeRoot: root,
  projectId: 'project',
  sessionId: 'session',
  runtimeBinding: { kind: 'powershell', version: '5.1' },
  timeoutMs: POWERSHELL_PROCESS_TIMEOUT_MS
})

const hostPath = process.env.PATH

function realWindowsPython(): string {
  return execFileSync(
    process.env.OPEN_SCIENCE_TEST_PYTHON ?? 'python',
    ['-c', 'import sys; print(sys.executable)'],
    {
      env: { ...process.env, PATH: hostPath },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000
    }
  ).trim()
}

function nativeWindowsTestOwner(root: string): NotebookNetworkSandboxOwner {
  return new NotebookNetworkSandboxOwner({
    resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
    temporaryRoot: join(root, 'commands'),
    getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
    persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
    requestDecision: async () => 'deny',
    allowRuntimeAccessPrompt: false
  })
}

async function authenticateGateway(proxy: URL): Promise<boolean> {
  const socket = connect(Number(proxy.port), proxy.hostname)
  socket.setTimeout(3_000, () => socket.destroy(new Error('Gateway handshake timed out')))
  try {
    await once(socket, 'connect')
    const greeting = once(socket, 'data')
    socket.write(Buffer.from([5, 1, 2]))
    expect((await greeting)[0]).toEqual(Buffer.from([5, 2]))
    const username = Buffer.from(decodeURIComponent(proxy.username))
    const password = Buffer.from(decodeURIComponent(proxy.password))
    const authentication = once(socket, 'data')
    socket.write(
      Buffer.concat([
        Buffer.from([1, username.length]),
        username,
        Buffer.from([password.length]),
        password
      ])
    )
    return (await authentication)[0][1] === 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return false
    throw error
  } finally {
    socket.destroy()
  }
}

async function kernelsDuringFirstShellCleanup(protectedMode: boolean): Promise<void> {
  const executable = realWindowsPython()
  const root = await mkdtemp(join(tmpdir(), 'shell-first-cleanup-'))
  const workspace = join(root, 'workspace')
  const runtimeRoot = join(root, 'runtime')
  const outside = join(root, 'outside')
  const otherWorkspace = join(root, 'other-project')
  const outsideFile = join(outside, 'sentinel.txt')
  await mkdir(workspace)
  await mkdir(outside)
  await mkdir(otherWorkspace)
  await writeFile(outsideFile, 'HOST_ACCESS')
  if (!protectedMode) vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
  const owner = nativeWindowsTestOwner(root)
  const registry = new ShellProcessOwnershipRegistry(root)
  const shell = new NotebookShellProcessAdapter('win32', owner, registry)
  const executor = new NotebookKernelExecutor({ processSandbox: owner })
  const elsewhere = new NotebookKernelExecutor({ processSandbox: owner })
  const cleanupEntered = Promise.withResolvers<void>()
  const releaseCleanup = Promise.withResolvers<void>()
  // Keep the real Shell deadline paused through cold Python startup. Trigger the
  // timeout path only after verifying that both processes are alive together.
  const pythonReady = Promise.withResolvers<void>()
  const wrapProcess = owner.wrap.bind(owner)
  const shellDeadline = vi.spyOn(owner, 'wrap').mockImplementation(async (invocation) => {
    const launch = await wrapProcess(invocation)
    if (invocation.runtime !== 'bash') return launch
    return {
      ...launch,
      beginExecution: (execution) => {
        const end = launch.beginExecution!(execution)
        const wait = execution!.onNetworkWaitChange!
        wait(true)
        void pythonReady.promise.then(() => wait(false))
        return end
      }
    }
  })
  const marker = join(workspace, 'marker.txt')
  let shellProof: string | undefined
  let shellProxy: URL | undefined
  const kernelProxies: URL[] = []
  const launcher = protectedMode ? 'launch' : 'supervise'
  const launches: string[] = []
  const wrap = NotebookNetworkSandbox.prototype.wrap
  const wrapping = vi
    .spyOn(NotebookNetworkSandbox.prototype, 'wrap')
    .mockImplementation(async function (this: NotebookNetworkSandbox, request) {
      const wrapped = await wrap.call(this, request)
      if (wrapped.argv[1] === launcher) {
        launches.push(wrapped.argv[1])
        if (request.kernelEpochId) {
          if (wrapped.env.HTTPS_PROXY) kernelProxies.push(new URL(wrapped.env.HTTPS_PROXY))
        } else {
          shellProof = wrapped.processTreeProof?.path
          if (wrapped.env.HTTPS_PROXY) shellProxy = new URL(wrapped.env.HTTPS_PROXY)
        }
      }
      return wrapped
    })
  const remove = fsPromises.rm
  const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (...args) => {
    await remove(...args)
    if (protectedMode && shellProof && args[0] === shellProof) {
      // Protected jobs can share a live listener. Pause after native proof removal, once
      // that command's credentials have already been detached from the shared listener.
      cleanupEntered.resolve()
      await releaseCleanup.promise
    }
  })
  const closeListener = Server.prototype.close
  const gatewayClose = vi.spyOn(Server.prototype, 'close').mockImplementation(function (
    this: Server,
    callback
  ) {
    const address = this.address()
    if (
      !protectedMode &&
      address &&
      typeof address !== 'string' &&
      String(address.port) === shellProxy?.port
    ) {
      return closeListener.call(this, (error) => {
        cleanupEntered.resolve()
        void releaseCleanup.promise.then(() => callback?.(error))
      })
    }
    return closeListener.call(this, callback)
  })
  const request = {
    cwd: workspace,
    notebookSessionRoot: workspace,
    dataRoot: root,
    runtimeRoot,
    sessionId: 'session',
    projectId: 'project',
    timeoutMs: NOTEBOOK_KERNEL_EXECUTION_TIMEOUT_MS
  }
  const pending: Array<ReturnType<typeof executor.execute>> = []
  const execute = (
    kernel: NotebookKernelExecutor,
    input: NotebookExecutionRequest
  ): ReturnType<typeof executor.execute> => {
    const result = kernel.execute(input)
    pending.push(result)
    return result
  }
  const workload = shell.execute({
    ...shellRequest(workspace),
    runtimeRoot,
    timeoutMs: 1_000,
    command: `[IO.File]::AppendAllText((Join-Path $env:OPEN_SCIENCE_HANDOFF_DIR 'marker.txt'), [string]$PID)
while (!(Test-Path -LiteralPath (Join-Path $env:OPEN_SCIENCE_HANDOFF_DIR 'release-shell'))) { Start-Sleep -Milliseconds 50 }`
  })
  try {
    await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toMatch(/^\d+$/), {
      timeout: 10_000
    })
    const shellPid = Number(await readFile(marker, 'utf8'))
    const shellBirth = windowsProcessStartTicks(shellPid)
    expect(shellBirth).toBeDefined()
    expect(shellProxy).toBeInstanceOf(URL)
    expect(await authenticateGateway(shellProxy!)).toBe(true)
    const original = await execute(executor, {
      ...request,
      code: 'import os; kept = 42; print(os.getpid())',
      resolvedInterpreter: { command: executable }
    })
    expect(original, original.stderr).toMatchObject({
      status: 'completed',
      stdout: expect.stringMatching(/^\d+\n$/)
    })
    expect(windowsProcessStartTicks(shellPid)).toBe(shellBirth)
    pythonReady.resolve()

    await Promise.race([
      cleanupEntered.promise,
      workload.then((result) => {
        throw new Error(`Shell exited without entering native cleanup: ${JSON.stringify(result)}`)
      })
    ])
    expect(registry.hasReceipts()).toBe(true)
    expect(windowsProcessStartTicks(shellPid)).not.toBe(shellBirth)
    const results = Promise.all([
      execute(executor, {
        ...request,
        code: 'print(kept)',
        resolvedInterpreter: { command: executable }
      }),
      execute(executor, {
        ...request,
        kind: 'repl',
        code: 'globalThis.kept = 43; console.log(kept)'
      }),
      execute(elsewhere, {
        ...request,
        cwd: otherWorkspace,
        notebookSessionRoot: otherWorkspace,
        sessionId: 'other-session',
        projectId: 'other-project',
        code: `import os
from pathlib import Path
Path('new-kernel.txt').write_text('new')
try:
    access = Path(${JSON.stringify(outsideFile)}).read_text()
except PermissionError:
    access = 'DENIED'
print(os.getpid(), access)`,
        resolvedInterpreter: { command: executable }
      })
    ])
    const during = await vi.waitUntil(() => results, { timeout: NOTEBOOK_KERNEL_WAIT_TIMEOUT_MS })
    expect(during, during.map((result) => result.stderr).join('\n')).toMatchObject([
      { status: 'completed', stdout: '42\n' },
      { status: 'completed', stdout: '43\n' },
      {
        status: 'completed',
        stdout: expect.stringMatching(protectedMode ? /^\d+ DENIED\n$/ : /^\d+ HOST_ACCESS\n$/)
      }
    ])
    const crossProjectPid = during[2].stdout.trim().split(' ')[0]
    expect(registry.hasReceipts()).toBe(true)
    expect(kernelProxies).toHaveLength(3)
    expect(launches).toEqual(Array<string>(4).fill(launcher))
    expect(await authenticateGateway(shellProxy!)).toBe(false)
    if (protectedMode)
      expect(kernelProxies.every((proxy) => proxy.port === shellProxy!.port)).toBe(true)
    expect(await Promise.all(kernelProxies.map(authenticateGateway))).toEqual([true, true, true])
    releaseCleanup.resolve()
    await expect(workload).resolves.toMatchObject({ timedOut: true, exitCode: null })
    expect(registry.hasReceipts()).toBe(false)
    expect(await authenticateGateway(shellProxy!)).toBe(false)
    expect(await Promise.all(kernelProxies.map(authenticateGateway))).toEqual([true, true, true])
    expect(await readFile(marker, 'utf8')).toBe(String(shellPid))
    expect(await readFile(join(otherWorkspace, 'new-kernel.txt'), 'utf8')).toBe('new')
    await expect(
      execute(executor, {
        ...request,
        code: 'print(os.getpid(), kept)',
        resolvedInterpreter: { command: executable }
      })
    ).resolves.toMatchObject({ status: 'completed', stdout: `${original.stdout.trim()} 42\n` })
    await expect(
      execute(executor, {
        ...request,
        kind: 'repl',
        code: 'console.log(kept)'
      })
    ).resolves.toMatchObject({ status: 'completed', stdout: '43\n' })
    await expect(
      execute(elsewhere, {
        ...request,
        cwd: otherWorkspace,
        notebookSessionRoot: otherWorkspace,
        sessionId: 'other-session',
        projectId: 'other-project',
        code: "print(os.getpid(), Path('new-kernel.txt').read_text())",
        resolvedInterpreter: { command: executable }
      })
    ).resolves.toMatchObject({ status: 'completed', stdout: `${crossProjectPid} new\n` })
  } finally {
    pythonReady.resolve()
    shellDeadline.mockRestore()
    releaseCleanup.resolve()
    // Release the real workload even if an assertion fails before its command deadline.
    await writeFile(join(workspace, 'release-shell'), '')
    await workload
    await Promise.allSettled(pending)
    cleanup.mockRestore()
    gatewayClose.mockRestore()
    wrapping.mockRestore()
    const shutdown = await shell.shutdown()
    const kernels = await Promise.all([executor.shutdown(), elsewhere.shutdown()])
    try {
      // Report disposal failures alongside the original launch or execution failure.
      await expect.soft(owner.dispose()).resolves.toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      if (shutdown.reaped && kernels.every((kernel) => kernel.reaped)) {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  }
}

const rscript = process.env.OPEN_SCIENCE_TEST_RSCRIPT
const rCondaPrefix = process.env.OPEN_SCIENCE_TEST_R_CONDA_PREFIX

async function kernelDuringShellCleanupRetry(useR: boolean, protectedMode = false): Promise<void> {
  const executable = useR ? rscript! : realWindowsPython()
  const root = await mkdtemp(join(tmpdir(), 'shell-cleanup-retry-'))
  const marker = join(root, 'shell-marker.txt')
  if (!protectedMode) vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
  const owner = nativeWindowsTestOwner(root)
  const registry = new ShellProcessOwnershipRegistry(root)
  const shell = new NotebookShellProcessAdapter('win32', owner, registry)
  const executor = new NotebookKernelExecutor({ processSandbox: owner })
  const retryEntered = Promise.withResolvers<void>()
  const releaseRetry = Promise.withResolvers<void>()
  const stop = new AbortController()
  let retryExpected = false
  let confirmRealProof: (() => Promise<boolean>) | undefined
  const wrap = NotebookNetworkSandbox.prototype.wrap
  const wrapping = vi
    .spyOn(NotebookNetworkSandbox.prototype, 'wrap')
    .mockImplementation(async function (this: NotebookNetworkSandbox, request) {
      const wrapped = await wrap.call(this, request)
      if (confirmRealProof || request.kernelEpochId) return wrapped
      expect(wrapped.argv[1]).toBe(protectedMode ? 'launch' : 'supervise')
      confirmRealProof = wrapped.confirmProcessTreeTermination
      expect(confirmRealProof).toBeTypeOf('function')
      return {
        ...wrapped,
        // Admission can only use this launch's original proof. Hide its first read and
        // hold the retry separately from the real Job termination.
        confirmProcessState: async () => 'termination-unknown',
        confirmProcessTreeTermination: async () => {
          if (!retryExpected) return false
          retryEntered.resolve()
          await releaseRetry.promise
          return wrapped.confirmProcessTreeTermination!()
        }
      }
    })
  const request = {
    ...shellRequest(root),
    runtimeRoot: join(root, 'runtime')
  }
  const original = shell.execute({
    ...request,
    signal: stop.signal,
    command:
      "[IO.File]::AppendAllText((Join-Path $env:OPEN_SCIENCE_HANDOFF_DIR 'shell-marker.txt'), [string]$PID); Start-Sleep -Seconds 30"
  })
  let successor: ReturnType<typeof shell.execute> | undefined
  let kernel: ReturnType<typeof executor.execute> | undefined
  const kernelRequest = {
    cwd: root,
    notebookSessionRoot: root,
    dataRoot: root,
    runtimeRoot: request.runtimeRoot,
    sessionId: 'third-session',
    projectId: 'project',
    timeoutMs: 10_000,
    language: useR ? ('r' as const) : ('python' as const),
    resolvedInterpreter: {
      command: executable,
      ...(useR && rCondaPrefix ? { condaPrefix: rCondaPrefix } : {})
    }
  }
  try {
    await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toMatch(/^\d+$/), {
      timeout: 10_000
    })
    const originalPid = await readFile(marker, 'utf8')
    stop.abort()
    await expect(original).resolves.toMatchObject({
      cancelled: true,
      exitCode: null,
      shellCommandState: 'receipt-missing',
      stopFailure: { stage: 'process' }
    })
    expect(registry.hasReceipts()).toBe(true)
    await expect(confirmRealProof!()).resolves.toBe(true)
    retryExpected = true
    successor = shell.execute({
      ...request,
      sessionId: 'other-session',
      command: "Write-Output 'SUCCESSOR_SHELL'; exit 0"
    })
    await Promise.race([
      retryEntered.promise,
      successor.then((result) => {
        throw new Error(`Shell B did not wait for Shell A's retry: ${JSON.stringify(result)}`)
      })
    ])
    let during: Awaited<ReturnType<typeof executor.execute>> | undefined
    kernel = executor.execute({
      ...kernelRequest,
      code: useR ? 'kept <- 42; cat("PROBE_42\\n")' : 'kept = 42; print("PROBE_42")'
    })
    void kernel.then((value) => {
      during = value
    })
    await vi.waitFor(
      () =>
        expect(
          during,
          'The interpreter must run while another Shell waits for the retry'
        ).toMatchObject({
          status: 'completed',
          stdout: useR ? 'PROBE_42' : 'PROBE_42\n'
        }),
      { timeout: 15_000 }
    )
    expect(registry.hasReceipts()).toBe(true)
    releaseRetry.resolve()
    const result = await successor
    expect(result, result.stderr).toMatchObject({
      exitCode: null,
      shellCommandState: 'receipt-missing'
    })
    expect(result.stdout.trim()).toBe('SUCCESSOR_SHELL')
    expect(registry.hasReceipts()).toBe(false)
    expect(await readFile(marker, 'utf8')).toBe(originalPid)
    await expect(
      executor.execute({
        ...kernelRequest,
        code: useR ? 'cat(paste0("KEEP_", kept, "\\n"))' : 'print(f"KEEP_{kept}")'
      })
    ).resolves.toMatchObject({ status: 'completed', stdout: useR ? 'KEEP_42' : 'KEEP_42\n' })
  } finally {
    stop.abort()
    releaseRetry.resolve()
    await original
    await successor
    await kernel
    wrapping.mockRestore()
    const shutdown = await shell.shutdown()
    const kernelShutdown = await executor.shutdown()
    try {
      await owner.dispose()
    } finally {
      vi.unstubAllEnvs()
      if (shutdown.reaped && kernelShutdown.reaped) {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  }
}

const runPowerShell = (command: string, version?: '7.6'): ReturnType<typeof runShellCommand> =>
  runShellCommand({
    command,
    ...(version ? { runtimeBinding: { kind: 'powershell' as const, version } } : {}),
    cwd: process.cwd(),
    handoffDir: process.cwd(),
    runtimeRoot: join(process.cwd(), '.open-science-test-runtime'),
    sessionId: 'windows-shell-session',
    projectId: 'windows-shell-project',
    // Cold Windows PowerShell 5.1 module discovery on hosted runners can exceed Vitest's 15-second
    // default, while native-only and parser-error paths finish in under a second. Production allows
    // 120 seconds; this tighter process budget still detects a genuinely stuck shell.
    timeoutMs: POWERSHELL_PROCESS_TIMEOUT_MS
  })

it.runIf(process.platform === 'win32')(
  'force closes the original Windows Shell through its supervisor after incomplete cleanup',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'shell-force-close-'))
    const pidPath = join(root, 'shell.pid')
    const registry = new ShellProcessOwnershipRegistry(root)
    const sandbox = fixtureSandbox(
      root,
      `require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
       setTimeout(() => {}, 25000);`
    )
    let terminateJob: (() => Promise<boolean>) | undefined
    const requestTermination = vi.fn(async () => (await terminateJob?.()) ?? false)
    requestTermination.mockResolvedValueOnce(false)
    const terminateTree = vi
      .spyOn(processTree, 'terminateProcessTree')
      .mockResolvedValueOnce({ reaped: false })
    const adapter = new NotebookShellProcessAdapter(
      'win32',
      {
        wrap: async (invocation) => {
          const wrapped = await sandbox.wrap(invocation)
          terminateJob = wrapped.requestProcessTreeTermination
          return { ...wrapped, requestProcessTreeTermination: requestTermination }
        }
      },
      registry
    )
    const execution = adapter.execute(shellRequest(root))
    try {
      await Promise.race([
        vi.waitFor(async () => expect(await readFile(pidPath, 'utf8')).toMatch(/^\d+$/), {
          timeout: 10_000
        }),
        execution.then((result) => {
          throw new Error(`Shell exited before the test stopped it: ${result.stderr}`)
        })
      ])
      const [resource] = adapter.resources()
      await expect(resource.release()).resolves.toMatchObject({ reaped: false })
      await expect(resource.release()).resolves.toMatchObject({ reaped: false })
      await expect(execution).resolves.toMatchObject({ ownedTreeReaped: false })
      expect(requestTermination).toHaveBeenCalledOnce()
      expect(registry.hasReceipts()).toBe(true)
      expect(resource.hasLiveProcess?.()).toBe(true)

      const [monitored] = adapter.monitoredProcesses()
      expect(monitored.status).toBe('cleanup-failed')
      expect(monitored.hasLiveProcess?.()).toBe(true)
      await monitored.terminate(true)

      expect(requestTermination).toHaveBeenCalledTimes(2)
      expect(terminateTree).toHaveBeenCalledOnce()
      expect(resource.hasLiveProcess?.()).toBe(false)
      expect(adapter.resources()).toEqual([])
      expect(registry.hasReceipts()).toBe(false)
    } finally {
      await terminateJob?.()
      await adapter.shutdown()
      terminateTree.mockRestore()
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  },
  POWERSHELL_TEST_TIMEOUT_MS
)

it.runIf(process.platform === 'win32')(
  'can force close a surviving Windows Shell descendant after the supervisor exits',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'shell-supervisor-exited-'))
    const pidPath = join(root, 'descendant.pid')
    const stopPath = join(root, 'stop')
    const descendant = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      setInterval(() => { if (fs.existsSync(${JSON.stringify(stopPath)})) process.exit(0) }, 25);
      setTimeout(() => process.exit(0), 15000).unref();`
    const supervisor = `
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', ${JSON.stringify(descendant)}], { detached: true, stdio: 'ignore' });
      child.unref();`
    const registry = new ShellProcessOwnershipRegistry(root)
    const requestTermination = vi.fn(async () => false)
    // Model a supervisor exit without its terminal proof, leaving a descendant in the outer Job.
    const adapter = new NotebookShellProcessAdapter(
      'win32',
      {
        wrap: async () => ({
          executable: process.execPath,
          args: ['-e', supervisor],
          env: process.env,
          confirmProcessTreeTermination: async () => false,
          requestProcessTreeTermination: requestTermination,
          annotateStderr: (stderr) => stderr,
          cleanup: async (_reason, outcome) => ({
            processesTerminated: outcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: false
          })
        })
      },
      registry
    )
    let pid: number | undefined
    let birth: string | undefined
    try {
      await expect(adapter.execute(shellRequest(root))).resolves.toMatchObject({
        ownedTreeReaped: false
      })
      await vi.waitFor(async () => expect(await readFile(pidPath, 'utf8')).toMatch(/^\d+$/), {
        timeout: 10_000
      })
      pid = Number(await readFile(pidPath, 'utf8'))
      birth = windowsProcessStartTicks(pid)
      expect(birth).toBeDefined()
      const [resource] = adapter.resources()
      expect(resource.hasLiveProcess?.()).toBe(true)
      await expect(resource.release(true)).resolves.toMatchObject({
        reaped: false,
        processesTerminated: true
      })
      expect(requestTermination).toHaveBeenCalledOnce()
      expect(resource.hasLiveProcess?.()).toBe(false)
      await expect.poll(() => windowsProcessStartTicks(pid!), { timeout: 4_000 }).not.toBe(birth)
      expect(registry.hasReceipts()).toBe(true)
    } finally {
      await writeFile(stopPath, '')
      if (pid !== undefined && birth)
        await expect.poll(() => windowsProcessStartTicks(pid!)).not.toBe(birth)
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  },
  POWERSHELL_TEST_TIMEOUT_MS
)

describe.runIf(process.platform === 'win32')(
  'Windows standard execution without protection setup',
  () => {
    it.each(['5.1', '7.6'] as const)(
      'captures unmodified native output while retaining error handling in PowerShell %s',
      async (version) => {
        const root = await mkdtemp(join(tmpdir(), 'shell-stderr-'))
        const adapter = new NotebookShellProcessAdapter('win32')
        const execute = (command: string): ReturnType<typeof adapter.execute> =>
          adapter.execute({
            ...shellRequest(root),
            runtimeRoot: join(root, 'runtime'),
            runtimeBinding: { kind: 'powershell', version },
            command
          })
        try {
          await writeFile(
            join(root, 'fixture.cmd'),
            '@echo off\r\necho %~1 %~2\r\necho advisory 1>&2\r\nexit /b 0\r\n'
          )
          const batch = await execute(
            `Set-StrictMode -Version Latest
$env:Path = (Get-Location).ProviderPath + ';' + $env:Path
$raw = fixture.cmd upgrade --check 2>$null
[Console]::Write("$?|$LASTEXITCODE|$raw")`
          )
          expect(batch).toMatchObject({ exitCode: 0, stdout: 'True|0|upgrade --check', stderr: '' })
          const direct = await execute("cmd.exe /d /c 'echo sample& echo advisory 1>&2& exit /b 0'")
          expect(direct.exitCode).toBe(0)
          expect(direct.stdout.trim()).toBe('sample')
          expect(direct.stderr.trim()).toBe('advisory')
          const nested = await execute(
            `function Get-Sample {
  [CmdletBinding()]param()
  $value = & cmd.exe /d /c 'echo sample& echo advisory 1>&2& exit /b 0' 2>$null
  [Console]::Write("reached|$LASTEXITCODE|$value")
}
Get-Sample`
          )
          expect(nested).toMatchObject({ exitCode: 0, stdout: 'reached|0|sample', stderr: '' })
          const classMethod = await execute(
            `class CaptureSample {
  static [string] Read() {
    $value = cmd.exe /d /c 'echo class& echo advisory 1>&2' 2>$null
    return $value
  }
}
[Console]::Write([CaptureSample]::Read())`
          )
          expect(classMethod).toMatchObject({ exitCode: 0, stdout: 'class', stderr: '' })
          const alias = await execute(
            `Set-Alias Invoke-SampleNative cmd.exe
$value = Invoke-SampleNative /d /c 'echo alias& echo advisory 1>&2' 2>$null
[Console]::Write($value)`
          )
          expect(alias).toMatchObject({ exitCode: 0, stdout: 'alias', stderr: '' })
          const variable = await execute(
            `function Invoke-Sample {
  $payload = $args[0]
  $tool = "cmd.exe"
  $value = & $tool /d /c "$payload" 2>$null
  [Console]::Write($value)
}
Invoke-Sample 'echo variable& echo advisory 1>&2& exit /b 0'`
          )
          expect(variable).toMatchObject({ exitCode: 0, stdout: 'variable', stderr: '' })
          const preference = await execute(
            `& { $ErrorActionPreference = 'SilentlyContinue'; Get-Item ./missing-file; [Console]::Write('continued') }`
          )
          expect(preference).toMatchObject({ exitCode: 0, stdout: 'continued', stderr: '' })
          const discarded = await execute(
            `$raw = & cmd.exe /d /c 'echo sample& echo advisory 1>&2& exit /b 0' 2>$null
[Console]::Write("reached|$LASTEXITCODE|$raw")`
          )
          expect(discarded).toMatchObject({ exitCode: 0, stdout: 'reached|0|sample', stderr: '' })
          const merged = await execute(
            `$merged = & cmd.exe /d /c 'echo sample& echo advisory 1>&2& exit /b 7' 2>&1 | Out-String
[Console]::Write($merged)`
          )
          expect(merged).toMatchObject({ exitCode: 7, stderr: '' })
          expect(merged.stdout).toContain('sample')
          expect(merged.stdout).toContain('advisory')
          const status = await execute(
            `$before = $Error.Count
$result = cmd.exe /d /c 'exit /b 7' 2>$null
[Console]::Write("$?|$LASTEXITCODE|$($Error.Count - $before)")`
          )
          expect(status).toMatchObject({ exitCode: 7, stdout: 'False|7|0', stderr: '' })
          const shadowed = await execute(
            `function shadow.cmd { Get-Item ./missing-file; 'continued' }
$raw = shadow.cmd 2>$null
[Console]::Write('continued')`
          )
          expect(shadowed).toMatchObject({ exitCode: 1, stdout: '' })
          expect(shadowed.stderr).toContain('missing-file')
          const localExit = await execute(
            `& {
  $local:LASTEXITCODE = 71
  $value = cmd.exe /d /c 'echo sample' 2>$null
  [Console]::Write("$?|$LASTEXITCODE|$value;")
  $local:LASTEXITCODE = 0
  $value = cmd.exe /d /c 'exit /b 7' 2>$null
  [Console]::Write("$?|$LASTEXITCODE|$global:LASTEXITCODE")
}`
          )
          expect(localExit).toMatchObject({
            exitCode: 7,
            stdout: 'True|71|sample;False|0|7',
            stderr: ''
          })
          const readOnly = await execute(
            `& {
  Set-Variable ErrorActionPreference Stop -Option ReadOnly
  $value = cmd.exe /d /c 'echo sample' 2>$null
  [Console]::Write($value)
}`
          )
          expect(readOnly).toMatchObject({ exitCode: 0, stdout: 'sample', stderr: '' })
          const failed = await execute('Get-Item ./missing-file; [Console]::Write("continued")')
          expect(failed).toMatchObject({ exitCode: 1, stdout: '' })
          expect(failed.stderr).toContain('missing-file')
          const handled = await execute(
            'Get-Item ./missing-file -ErrorAction SilentlyContinue; [Console]::Write($raw)'
          )
          expect(handled).toMatchObject({ exitCode: 0, stdout: 'sample', stderr: '' })
        } finally {
          await adapter.shutdown()
          await rm(root, { recursive: true, force: true })
        }
      },
      POWERSHELL_TEST_TIMEOUT_MS
    )

    it(
      'honors native stderr redirection in a one-shot Windows PowerShell command',
      async () => {
        const result = await runPowerShell(
          `#${'x'.repeat(6500)}
$raw = & cmd.exe /d /c 'echo sample& echo advisory 1>&2& exit /b 7' 2>$null
[Console]::Write("reached|$LASTEXITCODE|$raw")`
        )
        expect(result).toMatchObject({ exitCode: 7, stdout: 'reached|7|sample', stderr: '' })
      },
      POWERSHELL_TEST_TIMEOUT_MS
    )

    it('runs and retains a real PowerShell session through the supervised standard launcher', async () => {
      const root = await mkdtemp(join(tmpdir(), 'shell-standard-admission-'))
      const denied = join(root, 'declared-denied')
      await mkdir(denied)
      await writeFile(join(denied, 'sentinel.txt'), 'HOST_ACCESS')
      vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
        windowsRuntimeRoot: join(root, 'protected-runtimes'),
        temporaryRoot: join(root, 'commands'),
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        getFolderRestrictionEnabled: async () => true,
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny'
      })
      const adapter = new NotebookShellProcessAdapter('win32', owner)
      const request = {
        ...shellRequest(root),
        runtimeRoot: join(root, 'runtime'),
        protectedDirs: [denied]
      }
      const wrap = owner.wrap.bind(owner)
      const launches: string[] = []
      const wrapping = vi.spyOn(owner, 'wrap').mockImplementation(async (invocation) => {
        const wrapped = await wrap(invocation)
        launches.push(wrapped.args[0])
        return wrapped
      })
      try {
        expect(await owner.windowsProtectionConfigured()).toBe(false)
        const first = await adapter.execute({
          ...request,
          command: '$standardValue = 42; [Console]::Write($standardValue)'
        })
        expect(first, JSON.stringify(first)).toMatchObject({ exitCode: 0, stdout: '42' })
        const second = await adapter.execute({
          ...request,
          command: '[Console]::Write($standardValue + 1)'
        })
        expect(second, JSON.stringify(second)).toMatchObject({ exitCode: 0, stdout: '43' })
        const capture = await adapter.execute({
          ...request,
          command: `$raw = cmd.exe /d /c 'echo sample& echo advisory 1>&2& exit /b 0' 2>$null
[Console]::Write($raw)`
        })
        expect(capture).toMatchObject({ exitCode: 0, stdout: 'sample', stderr: '' })

        // Standard supervision is not filesystem isolation, even when callers declare deny roots.
        // Exercise only synthetic fixtures; protected-mode denial is covered separately below.
        const quote = (path: string): string => `'${path.replaceAll("'", "''")}'`
        const access = await adapter.execute({
          ...request,
          command: `[Console]::Write([IO.File]::ReadAllText(${quote(join(denied, 'sentinel.txt'))}))`
        })
        expect(access, JSON.stringify(access)).toMatchObject({ exitCode: 0, stdout: 'HOST_ACCESS' })
        expect(wrapping.mock.calls[0][0].filesystem.deniedReadRoots).toContain(denied)
        expect(wrapping.mock.calls[0][0].filesystem.readOnlyRoots).toContain(request.runtimeRoot)
        expect(launches).toEqual(['supervise'])
        expect(await owner.windowsProtectionConfigured()).toBe(false)
      } finally {
        const shutdown = await adapter.shutdown()
        await owner.dispose()
        wrapping.mockRestore()
        vi.unstubAllEnvs()
        expect(shutdown).toEqual({ reaped: true })
        expect(await readdir(join(root, 'commands'))).toEqual([])
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }, 60_000)

    it(
      'stops a standard supervised PowerShell at spawn using its original Job proof',
      async () => {
        const root = await mkdtemp(join(tmpdir(), 'shell-standard-stop-at-spawn-'))
        const marker = join(root, 'stop-marker')
        vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
        const owner = nativeWindowsTestOwner(root)
        const registry = new ShellProcessOwnershipRegistry(root)
        const claimed = Promise.withResolvers<ChildProcess>()
        const beginLaunch = registry.beginLaunch.bind(registry)
        vi.spyOn(registry, 'beginLaunch').mockImplementation((metadata) => {
          const launch = beginLaunch(metadata)
          return {
            ...launch,
            claim(child, platform) {
              try {
                return launch.claim(child, platform)
              } finally {
                claimed.resolve(child)
              }
            }
          }
        })
        const proofs: boolean[] = []
        const wrap = owner.wrap.bind(owner)
        vi.spyOn(owner, 'wrap').mockImplementation(async (invocation) => {
          const wrapped = await wrap(invocation)
          expect(wrapped.args[0]).toBe('supervise')
          return {
            ...wrapped,
            requestProcessTreeTermination: async () => {
              const proved = await wrapped.requestProcessTreeTermination!()
              proofs.push(proved)
              return proved
            }
          }
        })
        const adapter = new NotebookShellProcessAdapter('win32', owner, registry)
        try {
          const running = adapter.execute({
            ...shellRequest(root),
            runtimeRoot: join(root, 'runtime'),
            command:
              '[IO.File]::WriteAllText((Join-Path (Get-Location) stop-marker), "cell executed")'
          })
          const child = await Promise.race([
            claimed.promise,
            running.then((result) => {
              throw new Error(result.stderr)
            })
          ])
          const [owned] = adapter.monitoredProcesses()
          expect(owned.identity).toBe(child)
          expect(owned).toMatchObject({ status: 'running', pid: child.pid })
          expect(owned.lastCell).toBeUndefined()
          expect(registry.hasReceipts()).toBe(true)
          const [, result] = await Promise.all([owned.terminate(), running])
          expect(result).toMatchObject({
            cancelled: true,
            exitCode: null,
            shellCommandState: 'not-submitted'
          })
          await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
          expect(proofs).toEqual([true])
          expect(adapter.monitoredProcesses()).toEqual([])
          expect(registry.hasReceipts()).toBe(false)
        } finally {
          try {
            expect(await adapter.shutdown()).toEqual({ reaped: true })
          } finally {
            await owner.dispose()
            vi.unstubAllEnvs()
            await rm(root, { recursive: true, force: true, maxRetries: 5 })
          }
        }
      },
      POWERSHELL_TEST_TIMEOUT_MS
    )

    it('cleans up successive PowerShell launches under a directory junction', async () => {
      const root = await mkdtemp(join(tmpdir(), 'shell-junction-'))
      const target = join(root, 'target')
      await mkdir(target)
      await fsPromises.symlink(target, join(root, 'commands'), 'junction')
      vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
      const owner = nativeWindowsTestOwner(root)
      const shell = new NotebookShellProcessAdapter('win32', owner)
      try {
        for (const value of ['first', 'second']) {
          const result = await shell.execute({
            ...shellRequest(root),
            runtimeRoot: join(root, 'runtime'),
            command: `Write-Output '${value}'; exit 0`
          })
          expect.soft(result).toMatchObject({
            exitCode: null,
            shellCommandState: 'receipt-missing',
            stdout: expect.stringContaining(value)
          })
          expect.soft(result.errorCode).toBeUndefined()
          expect.soft(await readdir(target)).toEqual([])
        }
      } finally {
        try {
          await shell.shutdown()
          await owner.dispose()
        } finally {
          vi.unstubAllEnvs()
          await rm(root, { recursive: true, force: true, maxRetries: 5 })
        }
      }
    }, 45_000)

    it('retains Shell ownership across a retargeted directory junction without blocking Python', async () => {
      const root = await mkdtemp(join(tmpdir(), 'shell-retarget-'))
      const commands = join(root, 'commands')
      const original = join(root, 'original')
      const replacement = join(root, 'replacement')
      await mkdir(original)
      await mkdir(replacement)
      await fsPromises.symlink(original, commands, 'junction')
      vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
      const owner = nativeWindowsTestOwner(root)
      const executor = new NotebookKernelExecutor({ processSandbox: owner })
      try {
        const shell = await owner.wrap({
          executable: 'powershell.exe',
          args: [],
          commandText: 'fixture',
          runtime: 'bash',
          sessionId: 'session',
          projectId: 'project',
          cwd: root,
          env: {},
          filesystem: {
            readOnlyRoots: [],
            readWriteRoots: [root],
            deniedReadRoots: [],
            deniedWriteRoots: []
          }
        })
        // Move the same directory and receipt so only the parent identity changes.
        const entries = await readdir(original)
        expect(entries).toHaveLength(2)
        for (const name of entries) await rename(join(original, name), join(replacement, name))
        await fsPromises.unlink(commands)
        await fsPromises.symlink(replacement, commands, 'junction')
        const outcome = { processesTerminated: true, processState: 'never-started' } as const
        try {
          expect(await shell.cleanup('spawn-failed', outcome)).toMatchObject({
            temporaryResourcesRemoved: false
          })
          expect(await readdir(replacement)).toEqual(entries)
          await expect(
            executor.execute({
              cwd: root,
              notebookSessionRoot: root,
              dataRoot: root,
              runtimeRoot: join(root, 'runtime'),
              sessionId: 'other-session',
              projectId: 'other-project',
              language: 'python',
              resolvedInterpreter: { command: realWindowsPython() },
              code: 'print(42)',
              timeoutMs: 10_000
            })
          ).resolves.toMatchObject({ status: 'completed', stdout: '42\n' })
        } finally {
          await executor.shutdown()
          await fsPromises.unlink(commands)
          await fsPromises.symlink(original, commands, 'junction')
          for (const name of entries) await rename(join(replacement, name), join(original, name))
        }
        expect(await shell.cleanup('spawn-failed', outcome)).toMatchObject({
          temporaryResourcesRemoved: true
        })
        expect(await readdir(original)).toEqual([])
      } finally {
        vi.unstubAllEnvs()
        await owner.dispose()
        await rm(root, { recursive: true, force: true, maxRetries: 5 })
      }
    }, 45_000)

    it('runs independent kernels during native standard Shell cleanup', async () => {
      await kernelsDuringFirstShellCleanup(false)
    }, 65_000)

    it('starts Python during another Session’s native Shell cleanup retry after cancellation', async () => {
      await kernelDuringShellCleanupRetry(false)
    }, 55_000)

    it.skipIf(!rscript)(
      'starts R during another Session’s native Shell cleanup retry after cancellation',
      async () => {
        await kernelDuringShellCleanupRetry(true)
      },
      55_000
    )

    it('keeps a replacement directory when late native Shell cleanup resumes', async () => {
      const root = await mkdtemp(join(tmpdir(), 'shell-replaced-temp-'))
      vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
      const owner = nativeWindowsTestOwner(root)
      const registry = new ShellProcessOwnershipRegistry(root)
      const shell = new NotebookShellProcessAdapter('win32', owner, registry)
      const cleanupEntered = Promise.withResolvers<void>()
      const releaseCleanup = Promise.withResolvers<void>()
      const wrap = NotebookNetworkSandbox.prototype.wrap
      let shellProof: string | undefined
      let shellTemp: string | undefined
      const originalTemp = join(root, 'original-command-temp')
      let swapped = false
      const wrapping = vi
        .spyOn(NotebookNetworkSandbox.prototype, 'wrap')
        .mockImplementation(async function (this: NotebookNetworkSandbox, request) {
          const wrapped = await wrap.call(this, request)
          expect(wrapped.argv[1]).toBe('supervise')
          shellProof = wrapped.processTreeProof?.path
          shellTemp = request.env?.TEMP
          return wrapped
        })
      const remove = fsPromises.rm
      const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (...args) => {
        await remove(...args)
        if (shellProof && args[0] === shellProof) {
          cleanupEntered.resolve()
          await releaseCleanup.promise
        }
      })
      const workload = shell.execute({
        ...shellRequest(root),
        runtimeRoot: join(root, 'runtime'),
        command: 'exit 0'
      })
      try {
        await Promise.race([
          cleanupEntered.promise,
          workload.then((result) => {
            throw new Error(
              `Shell exited without entering native cleanup: ${JSON.stringify(result)}`
            )
          })
        ])
        expect(shellTemp).toBeDefined()
        await rename(shellTemp!, originalTemp)
        swapped = true
        await mkdir(shellTemp!)
        const marker = join(shellTemp!, 'replacement.txt')
        await writeFile(marker, 'replacement')
        releaseCleanup.resolve()
        await workload
        await expect(readFile(marker, 'utf8')).resolves.toBe('replacement')
      } finally {
        releaseCleanup.resolve()
        await workload
        cleanup.mockRestore()
        wrapping.mockRestore()
        try {
          if (swapped) {
            // Put the original test directory back so only its owner can finish recovery.
            await rename(shellTemp!, join(root, 'replacement-command-temp')).catch((error) => {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            })
            await rename(originalTemp, shellTemp!)
          }
          await expect(shell.shutdown()).resolves.toEqual({ reaped: true })
          await owner.dispose()
          await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        } finally {
          vi.unstubAllEnvs()
        }
      }
    }, 45_000)
  }
)

describe.runIf(process.platform === 'win32')('Windows notebook shell integration', () => {
  let protectionRoot: string
  let protectionOwner: NotebookNetworkSandboxOwner
  const previousStorageRoot = process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT
  const previousPath = process.env.PATH
  beforeAll(async () => {
    // Keep unrelated hosted SDK trees out of recursive AppContainer grants.
    // Production Shell preparation adds the bundled Node/npm paths.
    process.env.PATH = [
      join(process.env.SystemRoot!, 'System32'),
      join(process.env.SystemRoot!, 'System32', 'Wbem'),
      join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0')
    ].join(';')
    protectionRoot = await mkdtemp(join(tmpdir(), 'shell-protection-'))
    process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT = protectionRoot
    protectionOwner = new NotebookNetworkSandboxOwner({
      resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
      temporaryRoot: join(protectionRoot, 'commands'),
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    expect(await protectionOwner.installWindows()).toEqual({ cancelled: false })
  }, 180_000)
  afterAll(async () => {
    try {
      if (protectionOwner) {
        expect(await protectionOwner.removeWindows()).toEqual({ cancelled: false })
        await protectionOwner.dispose()
      }
      if (protectionRoot) await rm(protectionRoot, { recursive: true, force: true })
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      if (previousStorageRoot === undefined) delete process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT
      else process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT = previousStorageRoot
    }
  }, 180_000)

  it('runs independent kernels during native AppContainer Shell cleanup', async () => {
    await kernelsDuringFirstShellCleanup(true)
  }, 65_000)

  it('starts Python during AppContainer Shell cleanup retry', async () => {
    await kernelDuringShellCleanupRetry(false, true)
  }, 55_000)

  it.skipIf(!rscript)(
    'starts R during AppContainer Shell cleanup retry',
    async () => {
      await kernelDuringShellCleanupRetry(true, true)
    },
    55_000
  )

  it.each(['ro', 'rw'] as const)(
    'keeps Folder %s authority after native Shell cd and relaunch',
    async (access) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-folder-authority-'))
      const workspace = join(root, 'workspace')
      const granted = join(root, 'granted')
      const handoffDir = join(workspace, 'handoff')
      const runtimeRoot = join(root, 'runtime')
      const file = join(granted, 'data.txt')
      const outside = join(root, 'ungranted.txt')
      for (const path of [workspace, granted, handoffDir, runtimeRoot])
        await mkdir(path, { recursive: true })
      await writeFile(file, 'original')
      await writeFile(outside, 'private')
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
        temporaryRoot: join(workspace, 'commands'),
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        getGrantedLocalRoots: async () => [
          { id: 'folder', name: 'granted', path: await fsPromises.realpath(granted), access }
        ],
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny'
      })
      let adapter = new NotebookShellProcessAdapter('win32', owner)
      const quote = (path: string): string => `'${path.replaceAll("'", "''")}'`
      const execute = (command: string, cwd = workspace): ReturnType<typeof adapter.execute> =>
        adapter.execute({
          command,
          cwd,
          notebookSessionRoot: workspace,
          handoffDir,
          runtimeRoot,
          sessionId: 'folder-session',
          projectId: 'folder-project',
          runtimeBinding: { kind: 'powershell', version: '7.6' },
          timeoutMs: POWERSHELL_PROCESS_TIMEOUT_MS
        })
      try {
        const initial = await execute(
          `Set-Location -LiteralPath ${quote(granted)}; Get-Content -LiteralPath data.txt -Raw`
        )
        expect(initial.exitCode).toBe(0)
        expect(initial.stdout.trim()).toBe('original')
        for (const restarted of [false, true]) {
          if (restarted) {
            expect(await adapter.shutdown()).toEqual({ reaped: true })
            adapter = new NotebookShellProcessAdapter('win32', owner)
          }
          const cwd = restarted ? granted : workspace
          expect((await execute('Get-Content -LiteralPath data.txt -Raw', cwd)).exitCode).toBe(0)
          expect(
            (
              await execute(
                'Set-Content -LiteralPath data.txt -Value changed -ErrorAction Stop',
                cwd
              )
            ).exitCode === 0
          ).toBe(access === 'rw')
          expect(
            (await execute(`Get-Content -LiteralPath ${quote(outside)} -ErrorAction Stop`, cwd))
              .exitCode
          ).not.toBe(0)
          expect(
            (
              await execute(
                `Set-Content -LiteralPath ${quote(join(workspace, 'workspace.txt'))} -Value allowed -ErrorAction Stop`,
                cwd
              )
            ).exitCode
          ).toBe(0)
        }
        expect((await readFile(file, 'utf8')).trim()).toBe(access === 'rw' ? 'changed' : 'original')
      } finally {
        const stopped = await adapter.shutdown()
        await owner.dispose()
        expect(stopped).toEqual({ reaped: true })
        if (stopped.reaped)
          await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    },
    120_000
  )

  it.for([false, true])(
    'shares npm tools across live Sessions and retains them after Session deletion (protected: %s)',
    { timeout: 180_000 },
    async (protectedMode) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-shared-tools-目录 with spaces-'))
      if (!protectedMode) vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
      const runtimeRoot = join(root, 'runtime')
      const first = join(root, 'session-one')
      const second = join(root, 'session-two')
      await mkdir(runtimeRoot)
      await mkdir(first)
      await mkdir(second)
      await mkdir(join(first, 'fixture'))
      await writeFile(
        join(first, 'fixture/package.json'),
        JSON.stringify({
          name: 'fixture-shared-cli',
          version: '1.0.0',
          bin: { 'fixture-cli': 'cli.js' }
        })
      )
      await writeFile(
        join(first, 'fixture/cli.js'),
        '#!/usr/bin/env node\nprocess.stdout.write("SHARED_TOOL_READY")\n'
      )
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
        temporaryRoot: join(root, 'commands'),
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny'
      })
      let adapter = new NotebookShellProcessAdapter('win32', owner)
      const request = (cwd: string, command: string): NotebookShellProcessRequest => ({
        ...shellRequest(root),
        runtimeRoot,
        cwd,
        handoffDir: cwd,
        sessionId: cwd === first ? 'fixture-session-one' : 'fixture-session-two',
        runtimeBinding: { kind: 'powershell', version: '7.6' },
        command
      })
      try {
        const ready = await adapter.execute(request(second, '[Console]::Write("SESSION_READY")'))
        expect(ready, JSON.stringify(ready)).toMatchObject({
          exitCode: 0,
          stdout: 'SESSION_READY'
        })
        const installed = await adapter.execute({
          ...request(
            first,
            'npm.cmd install -g ./fixture --offline --install-links --ignore-scripts --no-audit --no-fund'
          ),
          timeoutMs: NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS
        })
        expect(installed, JSON.stringify(installed)).toMatchObject({ exitCode: 0 })
        const shared = await adapter.execute(request(second, 'fixture-cli.cmd'))
        expect(shared, JSON.stringify(shared)).toMatchObject({
          exitCode: 0,
          stdout: 'SHARED_TOOL_READY'
        })
        expect(await adapter.shutdown()).toEqual({ reaped: true })
        await rm(first, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        adapter = new NotebookShellProcessAdapter('win32', owner)
        expect(await adapter.execute(request(second, 'fixture-cli.cmd'))).toMatchObject({
          exitCode: 0,
          stdout: 'SHARED_TOOL_READY'
        })
        const tools = join(runtimeRoot, 'npm', `win32-${process.arch}`)
        expect(
          JSON.parse(
            await readFile(join(tools, 'node_modules/fixture-shared-cli/package.json'), 'utf8')
          ).name
        ).toBe('fixture-shared-cli')
      } finally {
        const shutdown = await adapter.shutdown()
        try {
          await owner.dispose()
        } finally {
          vi.unstubAllEnvs()
        }
        expect.soft(shutdown).toEqual({ reaped: true })
        if (shutdown.reaped)
          await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  )

  it.for([false, true])(
    'separates PowerShell control input through the native owner (protected: %s)',
    { timeout: 60_000 },
    async (protectedMode) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-native-stdin-'))
      if (!protectedMode) vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', root)
      await mkdir(join(root, 'workspace'))
      await mkdir(join(root, 'runtime'))
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
        temporaryRoot: join(root, 'commands'),
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny'
      })
      const registry = new ShellProcessOwnershipRegistry(root)
      const adapter = new NotebookShellProcessAdapter('win32', owner, registry)
      const wrap = owner.wrap.bind(owner)
      const launches: string[] = []
      const wrapping = vi.spyOn(owner, 'wrap').mockImplementation(async (invocation) => {
        const wrapped = await wrap(invocation)
        launches.push(wrapped.args[0])
        return wrapped
      })
      const request = {
        ...shellRequest(root),
        cwd: join(root, 'workspace'),
        handoffDir: join(root, 'workspace'),
        runtimeRoot: join(root, 'runtime')
      }
      try {
        const first = await adapter.execute({
          ...request,
          command: '$value = "kept"; [Console]::Write($null -eq [Console]::ReadLine())'
        })
        expect(first, JSON.stringify(first)).toMatchObject({
          stdout: 'True',
          exitCode: 0
        })
        // Both modes must preserve variables across control messages.
        {
          const second = await adapter.execute({
            ...request,
            command: `#${'x'.repeat(24_000)}\n[Console]::Write($value)`
          })
          expect(second, JSON.stringify(second)).toMatchObject({ stdout: 'kept', exitCode: 0 })
        }
        expect(registry.hasReceipts()).toBe(true)
        expect(launches).toEqual([protectedMode ? 'launch' : 'supervise'])
      } finally {
        const shutdown = await adapter.shutdown()
        await owner.dispose()
        wrapping.mockRestore()
        vi.unstubAllEnvs()
        expect(shutdown).toEqual({ reaped: true })
        expect(registry.hasReceipts()).toBe(false)
        if (launches.length > 0) expect(await readdir(join(root, 'commands'))).toEqual([])
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  )

  it('persists two real protected REPL commands and releases their native owner on shutdown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'repl-native-persistence-'))
    const owner = new NotebookNetworkSandboxOwner({
      resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
      temporaryRoot: join(root, 'commands'),
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'native-repl',
      repository: new NotebookRunRepository(root),
      processSandbox: owner
    })
    const wrap = owner.wrap.bind(owner)
    const launches: string[] = []
    const wrapping = vi.spyOn(owner, 'wrap').mockImplementation(async (invocation) => {
      const wrapped = await wrap(invocation)
      launches.push(wrapped.args[0])
      return wrapped
    })
    const scope = { sessionId: 'repl-persistence', workspaceCwd: root }
    const nonce = `REPL_${randomUUID()}`
    let cleanupVerified = false
    try {
      await expect(
        service.executeControl({
          ...scope,
          code: `globalThis.persistedNonce = ${JSON.stringify(nonce)}; console.log(persistedNonce)`
        })
      ).resolves.toMatchObject({ status: 'completed', stdout: `${nonce}\n` })
      await expect(
        service.executeControl({
          ...scope,
          code: 'console.log(persistedNonce + "_FOLLOWING")'
        })
      ).resolves.toMatchObject({ status: 'completed', stdout: `${nonce}_FOLLOWING\n` })
      expect(launches).toEqual(['launch'])
      const persisted = await new NotebookRunRepository(root).loadOrCreate({
        ...scope,
        projectId: 'native-repl',
        lane: createRootNotebookLane(
          'native-repl',
          scope.sessionId,
          `root-frame-${scope.sessionId}`
        )
      })
      expect(persisted.runs).toHaveLength(2)
      expect(
        persisted.runs.map((run) => ({
          status: run.status,
          kernelKind: run.kernelKind,
          stdout: run.text.stdout
        }))
      ).toEqual([
        { status: 'completed', kernelKind: 'repl', stdout: `${nonce}\n` },
        { status: 'completed', kernelKind: 'repl', stdout: `${nonce}_FOLLOWING\n` }
      ])
      expect(new Set(persisted.runs.map((run) => run.runId)).size).toBe(2)
      await expect(service.shutdownAll()).resolves.toEqual({ reaped: true })
      expect(await readdir(join(root, 'commands'))).toEqual([])
      expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
      cleanupVerified = true
    } finally {
      wrapping.mockRestore()
      const shutdown = await service.shutdownAll().catch(() => ({ reaped: false }))
      await service.dispose().catch(() => undefined)
      await owner.dispose().catch(() => undefined)
      vi.unstubAllEnvs()
      // Termination is verified before removal; Windows may still hold a transient directory lock.
      if (cleanupVerified || shutdown.reaped) {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  }, 60_000)

  it.each([false, true])(
    'blocks B until A supplies its original native proof, then persists B exactly once (receipt retry: %s)',
    async (receiptRetry) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-native-admission-'))
      const info = vi.fn()
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: join(process.cwd(), 'packages/notebook-network-sandbox/vendor'),
        temporaryRoot: join(root, 'commands'),
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny',
        logger: { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() }
      })
      const registry = new ShellProcessOwnershipRegistry(root)
      const adapter = new NotebookShellProcessAdapter('win32', owner, registry)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'native-admission',
        repository: new NotebookRunRepository(root),
        shellProcess: adapter,
        shellRuntimeBinding: { kind: 'powershell', version: '5.1' }
      })
      const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      await once(sentinel, 'spawn')
      const launch = NotebookNetworkSandbox.prototype.wrap
      let allowProof = false
      const proofs: Array<() => Promise<boolean>> = []
      const proofReads: number[] = []
      const native = vi
        .spyOn(NotebookNetworkSandbox.prototype, 'wrap')
        .mockImplementation(async function (this: NotebookNetworkSandbox, request) {
          const wrapped = await launch.call(this, request)
          expect(wrapped.argv[1]).toBe('launch')
          expect(wrapped.confirmProcessTreeTermination).toBeTypeOf('function')
          expect(wrapped.confirmProcessState).toBeTypeOf('function')
          const first = proofs.length === 0
          const index = proofs.length
          proofReads.push(0)
          let confirmed = false
          const confirm = async (): Promise<boolean> => {
            proofReads[index]++
            const result = await wrapped.confirmProcessTreeTermination!()
            confirmed ||= result
            return result
          }
          const confirmState = async (): Promise<NotebookSandboxProcessState> => {
            proofReads[index]++
            const result = await wrapped.confirmProcessState!()
            confirmed ||= result !== 'termination-unknown'
            return result
          }
          proofs.push(async () => confirmed || (await confirmState()) !== 'termination-unknown')
          return {
            ...wrapped,
            // Inject only unavailable evidence. The real native Job and original receipt remain in use.
            confirmProcessTreeTermination: () =>
              first && !allowProof ? Promise.resolve(false) : confirm(),
            confirmProcessState: () =>
              first && !allowProof
                ? Promise.resolve('termination-unknown' as const)
                : confirmState()
          }
        })
      const scope = (sessionId: string): { sessionId: string; workspaceCwd: string } => ({
        sessionId,
        workspaceCwd: root
      })
      const nonceA = `A_${randomUUID()}`
      const nonceB = `B_${randomUUID()}`
      let receiptRemoval: ReturnType<typeof vi.spyOn> | undefined
      let allNativeProofs = false
      try {
        const a = await service.executeShell({
          ...scope('A'),
          command: `Write-Output '${nonceA}'; exit 0`
        })
        expect(a).toMatchObject({
          status: 'failed',
          exitCode: null,
          shellCommandState: 'receipt-missing',
          shellCleanupFailure: 'process'
        })
        expect(a.stdout).toContain(nonceA)
        expect(info).toHaveBeenCalledWith(
          'sandbox cleanup completed',
          expect.objectContaining({
            processesTerminated: false,
            networkClosed: true,
            temporaryResourcesRemoved: false
          })
        )
        expect(proofs).toHaveLength(1)
        const retained = await readdir(join(root, 'commands'))
        expect(retained).toHaveLength(2)
        const receiptName = retained.find((name) => name.endsWith('.receipt'))!
        const receipt = await readFile(join(root, 'commands', receiptName), 'utf8')
        expect(registry.hasReceipts()).toBe(true)
        for (let attempt = 0; attempt < 2; attempt++) {
          const blocked = await service.executeShell({
            ...scope('B'),
            command: `Write-Output '${nonceB}'; exit 0`
          })
          expect(blocked).toMatchObject({
            errorCode: 'shell-cleanup-incomplete',
            shellCommandState: 'not-submitted',
            shellCleanupFailure: expect.any(String)
          })
          expect(blocked.stderr).toContain('SHELL_CLEANUP_INCOMPLETE')
          expect(proofs).toHaveLength(1)
          expect(await readdir(join(root, 'commands'))).toEqual(retained)
          expect(await readFile(join(root, 'commands', receiptName), 'utf8')).toBe(receipt)
          const blockedRuns = (await service.state(scope('B'))).runs
          expect(blockedRuns).toHaveLength(attempt + 1)
          expect(blockedRuns.every((run) => run.status === 'failed')).toBe(true)
          expect(sentinel.exitCode).toBeNull()
        }
        if (receiptRetry) {
          const remove = fsPromises.rm
          let rejected = false
          receiptRemoval = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
            if (!rejected && path === join(root, 'commands', receiptName)) {
              rejected = true
              throw new Error('Injected original command receipt removal failure')
            }
            return remove(path, options)
          })
        }
        allowProof = true
        if (receiptRetry) {
          const stillBlocked = await service.executeShell({
            ...scope('B'),
            command: `Write-Output '${nonceB}'; exit 0`
          })
          expect(stillBlocked).toMatchObject({ errorCode: 'shell-cleanup-incomplete' })
          expect(proofs).toHaveLength(1)
          expect(await readFile(join(root, 'commands', receiptName), 'utf8')).toBe(receipt)
        }
        const b = await service.executeShell({
          ...scope('B'),
          command: `Write-Output '${nonceB}'; exit 0`
        })
        expect(b).toMatchObject({
          exitCode: null,
          shellCommandState: 'receipt-missing',
          status: 'failed'
        })
        expect(b.errorCode).toBeUndefined()
        expect(b.stdout.trim()).toBe(nonceB)
        expect(proofs).toHaveLength(2)
        expect(proofReads).toEqual([1, 1])
        expect((await service.state(scope('A'))).runs).toHaveLength(1)
        const bRuns = (await service.state(scope('B'))).runs
        expect(bRuns).toHaveLength(receiptRetry ? 4 : 3)
        const dispatched = bRuns.filter((run) => run.shellCommandState === 'receipt-missing')
        expect(dispatched).toHaveLength(1)
        expect(dispatched[0].text.stdout.trim()).toBe(nonceB)
        expect(await readdir(join(root, 'commands'))).toEqual([])
        expect(registry.hasReceipts()).toBe(false)
        expect(sentinel.exitCode).toBeNull()
      } finally {
        allowProof = true
        receiptRemoval?.mockRestore()
        allNativeProofs = (await Promise.all(proofs.map((confirm) => confirm()))).every(Boolean)
        native.mockRestore()
        const exited = once(sentinel, 'exit')
        sentinel.kill()
        await exited
        await service.dispose()
        await owner.dispose().catch(() => undefined)
        vi.unstubAllEnvs()
        // Preserve evidence when the original native owner cannot prove termination.
        if (allNativeProofs) await rm(root, { recursive: true, force: true })
      }
    },
    60_000
  )
})

describe.runIf(process.platform === 'win32')('Windows notebook Shell without protection', () => {
  it.each([undefined, '0'])(
    'preserves the Shell workload Node-mode environment: %s',
    async (nodeMode) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-workload-env-'))
      try {
        const registry = new ShellProcessOwnershipRegistry(root)
        const adapter = new NotebookShellProcessAdapter(
          'win32',
          fixtureSandbox(
            root,
            fixtureAfterShellFrame(
              'process.stdout.write(process.env.ELECTRON_RUN_AS_NODE ?? "unset")'
            )
          ),
          registry
        )
        const result = await adapter.execute({
          ...shellRequest(root),
          environment: { ...process.env, ELECTRON_RUN_AS_NODE: nodeMode }
        })
        expect(result).toMatchObject({
          stdout: nodeMode ?? 'unset',
          exitCode: null,
          shellCommandState: 'receipt-missing'
        })
        expect(registry.hasReceipts()).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  )

  it('allows updating after the application exits during hosted shell launch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shell-interrupted-owner-'))
    const controller = join(
      process.cwd(),
      'src/main/notebook',
      `.windows-interrupted-shell-${randomUUID()}.cjs`
    )
    try {
      await build({
        entryPoints: [join(__dirname, 'fixtures/windows-interrupted-shell-launch.ts')],
        outfile: controller,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        define: { 'import.meta.url': '__filename' },
        logLevel: 'silent'
      })
      await promisify(execFile)(
        join(process.cwd(), 'node_modules/electron/dist/electron.exe'),
        [
          controller,
          root,
          join(
            process.cwd(),
            'packages/notebook-network-sandbox/vendor/windows',
            process.arch,
            'notebook-appcontainer-host.exe'
          ),
          join(process.cwd(), 'resources/notebook/kernel_process_host.js')
        ],
        {
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            NODE_PATH: join(process.cwd(), 'node_modules')
          },
          windowsHide: true,
          timeout: 20_000
        }
      ).catch((error) => {
        if (
          error.killed ||
          error.code !== 1 ||
          error.signal !== null ||
          error.stdout !== '' ||
          error.stderr !== ''
        )
          throw error
      })
      await vi.waitFor(
        async () => {
          await expect(readFile(join(root, 'workload-started'), 'utf8')).resolves.toBe('started')
        },
        { timeout: 10_000, interval: 50 }
      )
      const restarted = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'project'
      })
      try {
        await expect(restarted.shutdownAll()).resolves.toEqual({ reaped: true })
      } finally {
        await restarted.dispose()
      }
    } finally {
      await rm(controller, { force: true })
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30_000)

  it.each(['execute', 'prepare'] as const)(
    'keeps environment status recoverable after a short-lived shell process exits via %s',
    async (entry) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-status-short-process-'))
      const registry = new ShellProcessOwnershipRegistry(root)
      const adapter = new NotebookShellProcessAdapter(
        'win32',
        fixtureSandbox(root, fixtureAfterShellFrame('process.stdout.write("finished")')),
        registry
      )
      try {
        const result =
          entry === 'execute'
            ? await adapter.execute(shellRequest(root))
            : await (await adapter.prepare(shellRequest(root))).execute()
        const lifecycle = createNotebookEnvironmentLifecycle({
          root,
          provisioner: undefined,
          projectProgress: () => undefined,
          waitForRecovery: () => new ShellProcessOwnershipRegistry(root).recover()
        })
        await expect(lifecycle.status(), JSON.stringify(result)).resolves.toMatchObject({
          provisioning: false
        })
        expect(result).toMatchObject({
          stdout: 'finished',
          exitCode: null,
          shellCommandState: 'receipt-missing'
        })
        expect(result.stderr).toContain('Shell interpreter exited')
        expect(registry.hasReceipts()).toBe(false)
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'project',
          repository: new NotebookRunRepository(root)
        })
        await expect(service.recoverInterruptedOperations()).resolves.toBeUndefined()
        await expect(service.shutdownAll()).resolves.toEqual({ reaped: true })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )

  it('preserves an unsubmitted command and retains unconfirmed launch cleanup evidence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shell-unconfirmed-launch-'))
    // Keep identity capture unavailable without racing the short-lived child against the query.
    const registry = new ShellProcessOwnershipRegistry(root, {
      processStartIdentity: () => undefined
    })
    const sandbox = fixtureSandbox(root, 'process.exit(0)')
    // Exercise the existing adapter contract when no native tree proof is available.
    const adapter = new NotebookShellProcessAdapter(
      'win32',
      { wrap: (invocation) => sandbox.wrap({ ...invocation, superviseProcessTree: false }) },
      registry
    )
    const info = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      repository: new NotebookRunRepository(root),
      shellProcess: adapter,
      shellRuntimeBinding: { kind: 'powershell', version: '5.1' },
      logger: { info, warn: vi.fn(), error: vi.fn() }
    })
    const terminate = processTree.terminateProcessTree
    const termination = vi
      .spyOn(processTree, 'terminateProcessTree')
      .mockImplementationOnce(async (...args) => {
        // Clean up the real fixture while withholding proof that the tree was reaped.
        await terminate(...args)
        return { reaped: false }
      })
    try {
      const request = { sessionId: 'session', workspaceCwd: root, command: 'short-lived command' }
      const result = await service.executeShell(request)
      expect(termination).toHaveBeenCalledOnce()
      expect(result).toMatchObject({
        status: 'failed',
        exitCode: null,
        shellCommandState: 'not-submitted',
        shellCleanupFailure: 'unknown'
      })
      expect((await service.state(request)).runs[0]).toMatchObject({ status: 'failed' })
      expect(info).toHaveBeenCalledWith(
        'shell execution completed',
        expect.objectContaining({ status: 'failed', cleanupState: 'incomplete' })
      )
      expect(registry.hasReceipts()).toBe(true)
      await expect(new ShellProcessOwnershipRegistry(root).recover()).rejects.toMatchObject({
        code: 'SHELL_PROCESS_RECOVERY_BLOCKED'
      })
      await expect(service.shutdownAll()).resolves.toMatchObject({ reaped: false })
    } finally {
      termination.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['exit', 'timeout', 'cancel'] as const)(
    'reaps a detached descendant before releasing ownership after %s',
    async (ending) => {
      const root = await mkdtemp(join(tmpdir(), 'shell-owned-descendant-'))
      const pidPath = join(root, 'descendant.pid')
      const code = `
// Model cold startup beyond the old 500ms budget before the descendant exists.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
const child = require('node:child_process').spawn(process.execPath,
  ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
child.unref();
${ending === 'exit' ? '' : 'setInterval(() => {}, 1000);'}
`
      const events: Record<string, unknown>[] = []
      const observe = (event: Record<string, unknown>): void => {
        events.push(event)
      }
      const actual =
        await vi.importActual<typeof import('node:child_process')>('node:child_process')
      // Observe the real taskkill without changing its arguments, result or invocation count.
      vi.mocked(spawn).mockImplementation((...args) => {
        const child = actual.spawn(...args)
        if (args[0] === 'taskkill') {
          const event = {
            phase: 'taskkill',
            stdout: '',
            stderr: '',
            exitCode: null as number | null,
            signal: null as NodeJS.Signals | null
          }
          observe(event)
          child.stdout?.on('data', (chunk: Buffer) => {
            event.stdout = (event.stdout + chunk.toString()).slice(0, 4096)
          })
          child.stderr?.on('data', (chunk: Buffer) => {
            event.stderr = (event.stderr + chunk.toString()).slice(0, 4096)
          })
          child.once('exit', (code, signal) => {
            event.exitCode = code
            event.signal = signal
          })
        }
        return child
      })
      const terminate = processTree.terminateProcessTree
      const termination = vi
        .spyOn(processTree, 'terminateProcessTree')
        .mockImplementation(async (...args) => {
          const result = await terminate(...args)
          observe({ phase: 'terminate-result', ...result })
          return result
        })
      const registry = new ShellProcessOwnershipRegistry(root)
      const adapter = new NotebookShellProcessAdapter(
        'win32',
        fixtureSandbox(root, fixtureAfterShellFrame(code), observe),
        registry
      )
      const controller = new AbortController()
      const execution = adapter.execute({
        ...shellRequest(root),
        timeoutMs: POWERSHELL_PROCESS_TIMEOUT_MS,
        signal: controller.signal
      })
      try {
        if (ending === 'cancel') {
          await vi.waitFor(async () => expect(await readFile(pidPath, 'utf8')).toMatch(/^\d+$/), {
            timeout: 10_000
          })
          controller.abort()
        }
        const result = await execution
        const pid = Number(await readFile(pidPath, 'utf8'))
        expect(pid).toBeGreaterThan(0)
        // Windows can acknowledge Job termination before the descendant's process object is
        // fully signalled. Wait for read-only absence; never signal a saved, possibly reused PID.
        await vi.waitFor(
          () =>
            expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })),
          { timeout: 4000 }
        )
        const diagnostic = JSON.stringify({
          ending,
          events,
          hasReceipts: registry.hasReceipts(),
          result: {
            errorCode: result.errorCode,
            ownedTreeReaped: result.ownedTreeReaped,
            cancelled: result.cancelled,
            exitCode: result.exitCode
          }
        })
        expect(result.errorCode, diagnostic).toBeUndefined()
        expect(result.ownedTreeReaped).not.toBe(false)
        if (ending === 'exit')
          expect(result).toMatchObject({ exitCode: null, shellCommandState: 'receipt-missing' })
        if (ending === 'timeout')
          expect(result.stderr).toContain(`timed out after ${POWERSHELL_PROCESS_TIMEOUT_MS}ms`)
        if (ending === 'cancel') expect(result.cancelled).toBe(true)
        expect(registry.hasReceipts()).toBe(false)
        await expect(new ShellProcessOwnershipRegistry(root).recover()).resolves.toBeUndefined()
      } finally {
        controller.abort()
        await execution
        termination.mockRestore()
        vi.mocked(spawn).mockImplementation(actual.spawn)
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )

  it(
    'releases ownership after retrying temporary cleanup with termination already proved',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'shell-cleanup-retry-'))
      const registry = new ShellProcessOwnershipRegistry(root)
      const sandbox = fixtureSandbox(
        root,
        fixtureAfterShellFrame('process.stdout.write("finished")')
      )
      const outcomes: boolean[] = []
      const adapter = new NotebookShellProcessAdapter(
        'win32',
        {
          wrap: async (invocation) => {
            const wrapped = await sandbox.wrap(invocation)
            return {
              ...wrapped,
              cleanup: async (reason, outcome) => {
                outcomes.push(outcome.processesTerminated)
                const result = await wrapped.cleanup(reason, outcome)
                return { ...result, temporaryResourcesRemoved: outcomes.length > 1 }
              }
            }
          }
        },
        registry
      )
      try {
        const result = await adapter.execute(shellRequest(root))
        expect(result).toMatchObject({
          ownedTreeReaped: false,
          stdout: 'finished',
          stopFailure: { stage: 'files' }
        })
        expect(outcomes).toEqual([true])
        expect(registry.hasReceipts()).toBe(true)
        expect(await adapter.shutdown()).toEqual({ reaped: true })
        expect(outcomes).toEqual([true, true])
        expect(registry.hasReceipts()).toBe(false)
      } finally {
        const shutdown = await adapter.shutdown()
        if (shutdown.reaped) await rm(root, { recursive: true, force: true })
      }
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )

  it('retains the receipt when the native termination proof cannot be verified', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shell-missing-proof-'))
    const registry = new ShellProcessOwnershipRegistry(root)
    const sandbox = fixtureSandbox(
      root,
      fixtureAfterShellFrame('process.stdout.write("frame read")')
    )
    let proofAvailable = false
    const adapter = new NotebookShellProcessAdapter(
      'win32',
      {
        wrap: async (invocation) => {
          const wrapped = await sandbox.wrap(invocation)
          return {
            ...wrapped,
            confirmProcessTreeTermination: async () => {
              // Reap the real fixture but model an unreadable proof at the existing system port.
              const confirmed = await wrapped.confirmProcessTreeTermination?.()
              return proofAvailable && confirmed === true
            },
            requestProcessTreeTermination: async () =>
              proofAvailable && (await wrapped.requestProcessTreeTermination?.()) === true,
            confirmProcessState: async () =>
              (proofAvailable && (await wrapped.confirmProcessState?.())) || 'termination-unknown'
          }
        }
      },
      registry
    )
    try {
      const result = await adapter.execute(shellRequest(root))
      expect(result).toMatchObject({
        stdout: 'frame read',
        exitCode: null,
        shellCommandState: 'receipt-missing',
        ownedTreeReaped: false,
        stopFailure: { stage: 'process' }
      })
      expect(registry.hasReceipts()).toBe(true)
      const [target] = adapter.monitoredProcesses()
      expect(target.identity).toBe(result.stopIdentity)
      await expect(target.terminate(false)).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
      expect(adapter.monitoredProcesses()[0]?.identity).toBe(target.identity)
      expect(registry.hasReceipts()).toBe(true)
    } finally {
      proofAvailable = true
      await adapter.monitoredProcesses()[0]?.terminate(false)
      await expect(adapter.shutdown()).resolves.toEqual({ reaped: true })
      expect(registry.hasReceipts()).toBe(false)
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('preserves multi-chunk output after the supervised interpreter exits without a receipt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shell-supervised-output-'))
    const registry = new ShellProcessOwnershipRegistry(root)
    const adapter = new NotebookShellProcessAdapter(
      'win32',
      fixtureSandbox(
        root,
        fixtureAfterShellFrame(
          'process.stdout.write("x".repeat(256 * 1024)); process.stderr.write("y".repeat(12 * 1024))'
        )
      ),
      registry
    )
    try {
      const result = await adapter.execute(shellRequest(root))
      expect(result).toMatchObject({
        stdout: 'x'.repeat(256 * 1024),
        stderr:
          'y'.repeat(12 * 1024) +
          '\nShell interpreter exited before the command receipt was complete.',
        exitCode: null,
        shellCommandState: 'receipt-missing'
      })
      expect(result.truncated).not.toBe(true)
      expect(registry.hasReceipts()).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it(
    'stops after a failing cmdlet',
    async () => {
      const result = await runPowerShell(
        'Get-Item "missing-open-science-file"; Write-Output "continued"'
      )

      expect(result.exitCode).toBe(1)
      expect(result.stdout).not.toContain('continued')
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )

  it(
    'propagates a native process exit code',
    async () => {
      const executable = process.execPath.replaceAll("'", "''")
      const result = await runPowerShell(`& '${executable}' -e 'process.exit(7)' | Out-Null`)

      expect(result.exitCode).toBe(7)
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )

  it.each(['5.1', '7.6'] as const)(
    'preserves UTF-8 output with only the selected PowerShell %s module paths',
    async (version) => {
      const result = await runPowerShell(
        `
Write-Output "分析完成"
Write-Output "__OPEN_SCIENCE_VERSION__=$($PSVersionTable.PSVersion.Major).$($PSVersionTable.PSVersion.Minor)"
Write-Output "__OPEN_SCIENCE_PSMODULEPATH__=$env:PSModulePath"
Write-Output "__OPEN_SCIENCE_INTERNAL__=[$env:OPEN_SCIENCE_PSMODULEPATH]"
`,
        version === '7.6' ? version : undefined
      )

      expect(result, JSON.stringify(result)).toMatchObject({ exitCode: 0 })
      expect(result.stdout).toContain('分析完成')
      expect(result.stdout).toContain(`__OPEN_SCIENCE_VERSION__=${version}`)
      const modules =
        version === '7.6'
          ? [
              join(
                process.cwd(),
                'packages/notebook-network-sandbox/vendor/windows-runtime',
                process.arch,
                'powershell/Modules'
              )
            ]
          : [
              join(process.env.ProgramFiles!, 'WindowsPowerShell', 'Modules'),
              join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
            ]
      const modulePath = result.stdout.match(/^__OPEN_SCIENCE_PSMODULEPATH__=(.*)$/mu)?.[1]?.trim()
      expect(modulePath?.split(';').map((entry) => entry.toLowerCase())).toEqual(
        modules.map((entry) => entry.toLowerCase())
      )
      expect(result.stdout).toContain('__OPEN_SCIENCE_INTERNAL__=[]')
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )

  it(
    'rejects a trailing continuation without consuming the wrapper',
    async () => {
      const result = await runPowerShell('Write-Output "isolated" `')

      expect(result.exitCode, JSON.stringify(result)).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('Create')
    },
    POWERSHELL_TEST_TIMEOUT_MS
  )
})
