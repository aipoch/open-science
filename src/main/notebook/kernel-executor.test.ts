import {
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams
} from 'node:child_process'
import * as childProcess from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  kernelExecutableReadRoot,
  NotebookKernelExecutor,
  type KernelProcessKind
} from './kernel-executor'
import { framePythonRequest } from './kernel-protocol'
import {
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  envPrefix,
  pythonBin,
  rBin,
  rScriptBin
} from '@aipoch/environment'
import { terminateProcessTree } from '../process-tree'
import { TimeoutController } from './timeout-controller'
import {
  NotebookFolderPermissionsChangedError,
  type NotebookProcessSandbox
} from './process-sandbox'
import { NOTEBOOK_PROTOCOL_LINE_LIMIT_BYTES, NOTEBOOK_TEXT_LIMIT_BYTES } from './content-limits'
import type { NotebookExecutionRequest, NotebookExecutionResult } from './runtime-service'
import { NotebookHelperModuleHost } from './helper-module-host'
import { NotebookNetworkSandboxOwner } from './network-sandbox-owner'
import { DEFAULT_NOTEBOOK_NETWORK_SETTINGS } from '../../shared/notebook-network'
import { KernelProcessLifecycleOwner } from './kernel-process-lifecycle.windows-posix'
import { verifyReplayCapture } from './scientific-replay.test-support'
import * as windowsNotebookRuntime from './windows-notebook-runtime'
import * as windowsOwnedProcess from '../process-tree-windows'
import { shellNpmPaths } from './shell-npm-environment'
import { prepareNotebookWorkloadCache } from '@aipoch/environment'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

// -- TimeoutController: pure state machine, driven with fake timers + a signal recorder. ------------

// Fake scheduler: timers only fire when the test explicitly fires them, so the arm -> soft -> hard
// transitions are deterministic without real time.
const makeTimerHarness = (): {
  timers: Map<number, () => void>
  schedule: (fn: () => void) => number
  cancel: (handle: unknown) => void
  fireOldest: () => void
} => {
  const timers = new Map<number, () => void>()
  let nextId = 1
  const schedule = (fn: () => void): number => {
    const id = nextId++
    timers.set(id, fn)
    return id
  }
  const cancel = (handle: unknown): void => {
    timers.delete(handle as number)
  }
  const fireOldest = (): void => {
    const [id] = timers.keys()
    const fn = timers.get(id)
    timers.delete(id)
    fn?.()
  }
  return { timers, schedule, cancel, fireOldest }
}

describe('TimeoutController', () => {
  it('soft timeout sends SIGINT, marks timedOut, and arms the hard timer', () => {
    const h = makeTimerHarness()
    const signals: NodeJS.Signals[] = []
    let hardCalls = 0
    const controller = new TimeoutController({
      kill: (signal) => signals.push(signal),
      onHardTimeout: () => (hardCalls += 1),
      schedule: h.schedule,
      cancel: h.cancel,
      hardGraceMs: 50
    })

    controller.arm(100)
    expect(controller.timedOut).toBe(false)
    expect(h.timers.size).toBe(1)

    h.fireOldest() // soft timeout
    expect(signals).toEqual(['SIGINT'])
    expect(controller.timedOut).toBe(true)
    expect(hardCalls).toBe(0)
    expect(h.timers.size).toBe(1) // hard timer now armed
  })

  it('hard timeout sends SIGKILL and invokes onHardTimeout', () => {
    const h = makeTimerHarness()
    const signals: NodeJS.Signals[] = []
    let hardCalls = 0
    const controller = new TimeoutController({
      kill: (signal) => signals.push(signal),
      onHardTimeout: () => (hardCalls += 1),
      schedule: h.schedule,
      cancel: h.cancel,
      hardGraceMs: 50
    })

    controller.arm(100)
    h.fireOldest() // soft -> SIGINT + arm hard
    h.fireOldest() // hard -> SIGKILL

    expect(signals).toEqual(['SIGINT', 'SIGKILL'])
    expect(hardCalls).toBe(1)
  })

  it('a response before the soft timeout fires no signals', () => {
    const h = makeTimerHarness()
    const signals: NodeJS.Signals[] = []
    const controller = new TimeoutController({
      kill: (signal) => signals.push(signal),
      onHardTimeout: () => {},
      schedule: h.schedule,
      cancel: h.cancel
    })

    controller.arm(100)
    controller.disarm() // response arrived

    expect(signals).toEqual([])
    expect(controller.timedOut).toBe(false)
    expect(h.timers.size).toBe(0)
  })

  it('a response after the soft timeout still reports timedOut and never SIGKILLs', () => {
    const h = makeTimerHarness()
    const signals: NodeJS.Signals[] = []
    const controller = new TimeoutController({
      kill: (signal) => signals.push(signal),
      onHardTimeout: () => {},
      schedule: h.schedule,
      cancel: h.cancel,
      hardGraceMs: 50
    })

    controller.arm(100)
    h.fireOldest() // soft -> SIGINT, hard armed
    controller.disarm() // late response arrives before hard fires

    expect(signals).toEqual(['SIGINT'])
    expect(controller.timedOut).toBe(true)
    expect(h.timers.size).toBe(0) // hard timer cancelled
  })
})

describe('NotebookKernelExecutor request arbitration', () => {
  it('does not arm the timeout after cancellation wins during synchronous dispatch', async () => {
    vi.useFakeTimers()
    try {
      const cancellation = new AbortController()
      const kill = vi.fn((signal: NodeJS.Signals) => {
        void signal
        return true
      })
      const proc = {
        kind: 'python',
        env: DEFAULT_PY_ENV,
        key: `python:${DEFAULT_PY_ENV}`,
        alive: true,
        interpreterIdentity: '',
        child: {
          kill,
          stdin: {
            write: () => {
              cancellation.abort()
              return true
            }
          }
        }
      } as unknown as RequestArbitrationProc
      const internals = executorRequestInternals(new NotebookKernelExecutor({ platform: 'linux' }))
      internals.procs.set(`python:${DEFAULT_PY_ENV}`, proc)
      const request = internals.sendRequest(
        proc,
        'request-1',
        {
          code: 'slow()',
          cwd: '/workspace',
          notebookSessionRoot: '/workspace/notebook',
          dataRoot: '/workspace/notebook/data',
          runtimeRoot: '/runtime',
          timeoutMs: 10,
          signal: cancellation.signal
        },
        () => undefined
      )

      vi.advanceTimersByTime(10)
      internals.settlePendingResponse(proc, proc.pending, {
        reqId: 'request-1',
        stdout: '',
        stderr: '',
        error: null,
        errorLine: null,
        result: null,
        cwd: '/workspace',
        figures: []
      })

      await expect(request).resolves.toMatchObject({ cancelled: true, timedOut: false })
      expect(kill.mock.calls.filter(([signal]) => signal === 'SIGINT')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

// -- Driver against a fake python loop, gated on a resolvable system python3. ------------------------

const FIXTURE = join(__dirname, '../../../test/fixtures/fake_loop.py')

// First on-disk python3 wins; the driver tests skip entirely when none is present.
const resolvePython3 = (): string | undefined =>
  [
    process.env.OPEN_SCIENCE_TEST_PY_ENV,
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3'
  ].find((candidate): candidate is string => typeof candidate === 'string' && existsSync(candidate))

const python3 = resolvePython3()
const gate = python3 ? describe : describe.skip
const posixGate = describe.skipIf(process.platform === 'win32' || !python3)
const rExecutable = ['/usr/local/bin/R', '/opt/homebrew/bin/R'].find(existsSync)
const rScriptExecutable = ['/usr/local/bin/Rscript', '/opt/homebrew/bin/Rscript'].find(existsSync)

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Symlinks an env's python interpreter to the system python3 under a runtime root, so the strict
// resolver (env interpreter only -- no system-PATH fallback) finds it and spawns the fake loop.
const stubEnvPython = async (
  runtimeRootDir: string,
  name: string,
  platform: NodeJS.Platform = 'linux'
): Promise<void> => {
  const bin = pythonBin(envPrefix(runtimeRootDir, name, platform), platform)
  await mkdir(dirname(bin), { recursive: true })
  await symlink(python3 as string, bin)
  // Windows CreateProcess needs an .exe sibling when the emulated POSIX command has no suffix.
  // Keep the extensionless entry too: it is the interpreter path selected by the resolver under test.
  if (process.platform === 'win32' && platform !== 'win32') {
    await symlink(python3 as string, `${bin}.exe`)
  }
}

const stubEnvR = async (runtimeRootDir: string, name: string): Promise<void> => {
  const prefix = envPrefix(runtimeRootDir, name)
  await mkdir(dirname(rBin(prefix)), { recursive: true })
  await symlink(rExecutable as string, rBin(prefix))
  await symlink(rScriptExecutable as string, rScriptBin(prefix))
}

// Makes a temp cwd AND stubs its default-python env interpreter, so a default-env execute() passes the
// readiness gate and spawns the fake loop under an on-disk env interpreter (never a system python).
const makeDefaultEnvCwd = async (
  prefix: string,
  platform: NodeJS.Platform = 'linux'
): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await stubEnvPython(join(dir, 'runtime'), DEFAULT_PY_ENV, platform)
  return dir
}

type EnsureProc = (
  key: string,
  kind: KernelProcessKind,
  env: string,
  request: NotebookExecutionRequest
) => Promise<ProcStateLike>
type ExecutorInternals = { procs: Map<string, ProcStateLike>; ensureProc: EnsureProc }
type ProcStateLike = {
  child: ChildProcessWithoutNullStreams
  env: string
  pending?: { timeout?: TimeoutController }
}
type RequestArbitrationProc = {
  pending?: unknown
}
type RequestArbitrationInternals = {
  procs: Map<string, RequestArbitrationProc>
  sendRequest: (
    proc: RequestArbitrationProc,
    reqId: string,
    request: NotebookExecutionRequest,
    onDispatch: () => void
  ) => Promise<{ cancelled: boolean; timedOut: boolean }>
  settlePendingResponse: (
    proc: RequestArbitrationProc,
    pending: unknown,
    response: {
      reqId: string
      stdout: string
      stderr: string
      error: string | null
      errorLine: number | null
      result: string | null
      cwd: string
      figures: []
    }
  ) => void
}
const executorRequestInternals = (executor: NotebookKernelExecutor): RequestArbitrationInternals =>
  executor as unknown as RequestArbitrationInternals
// Composite process key: 'repl' for the control kernel, `${kind}:${env}` for data kernels. `env`
// defaults to the language's default env so existing single-env call sites need no change.
const procKeyFor = (kind: 'python' | 'r' | 'repl', env?: string): string =>
  kind === 'repl' ? 'repl' : `${kind}:${env ?? (kind === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV)}`
const procFor = (
  executor: NotebookKernelExecutor,
  kind: 'python' | 'r' | 'repl',
  env?: string
): ProcStateLike | undefined =>
  (executor as unknown as ExecutorInternals).procs.get(procKeyFor(kind, env))

const abortOnNextStdinWrite = (
  child: ChildProcessWithoutNullStreams,
  cancellation: AbortController
): void => {
  const originalWrite = child.stdin.write
  const write = originalWrite.bind(child.stdin)
  let abortOnWrite = true
  child.stdin.write = ((
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    cb?: (error?: Error | null) => void
  ) => {
    const result =
      typeof encoding === 'function'
        ? write(chunk, encoding)
        : encoding === undefined
          ? write(chunk, cb)
          : write(chunk, encoding, cb)
    if (abortOnWrite) {
      abortOnWrite = false
      child.stdin.write = originalWrite
      cancellation.abort()
    }
    return result
  }) as typeof child.stdin.write
}

let cwdDir: string | undefined

const makeExecutor = (): NotebookKernelExecutor =>
  new NotebookKernelExecutor({ pythonBin: python3, pythonLoopPath: FIXTURE, platform: 'linux' })

const baseRequest = (
  cwd: string
): {
  cwd: string
  notebookSessionRoot: string
  inputRoot: string
  dataRoot: string
  runtimeRoot: string
} => ({
  cwd,
  notebookSessionRoot: join(cwd, 'nb'),
  inputRoot: join(cwd, 'inputs'),
  dataRoot: join(cwd, 'nb', 'data'),
  runtimeRoot: join(cwd, 'runtime')
})

gate('NotebookKernelExecutor process monitoring', () => {
  it('terminates an exact interpreter and rejects its old handle after cold restart', async () => {
    const directory = await makeDefaultEnvCwd('os-process-monitor-')
    const executor = makeExecutor()
    try {
      await executor.execute({ ...baseRequest(directory), code: 'monitor' })
      const [original] = executor.monitoredProcesses()
      expect(original.pid).toBeGreaterThan(0)
      expect(original.status).toBe('idle')
      expect(original.lastCell).toEqual({ code: 'monitor', truncated: false })
      await original.terminate()
      expect(executor.monitoredProcesses()).toEqual([])
      expect(processIsAlive(original.pid!)).toBe(false)
      await executor.execute({ ...baseRequest(directory), code: 'continue' })
      const [replacement] = executor.monitoredProcesses()
      expect(replacement.identity).not.toBe(original.identity)
      expect(replacement.lastCell).toEqual({ code: 'continue', truncated: false })
      await expect(original.terminate()).rejects.toThrow('changed')
      expect(processIsAlive(replacement.pid!)).toBe(true)
    } finally {
      await executor.shutdown()
      await rm(directory, { recursive: true, force: true })
    }
  })
})

gate('NotebookKernelExecutor failed-cell output capture', () => {
  it.each(['timeout', 'cancelled'] as const)(
    'still cancels generation freezing when an execution is %s',
    async (status) => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-interrupted-cell-capture-'))
      const request = baseRequest(cwdDir)
      await mkdir(request.dataRoot, { recursive: true })
      const cancellation = new AbortController()
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py')
      })
      const arm = TimeoutController.prototype.arm
      let expireExecution: (() => void) | undefined
      // This case tests evidence after interruption. Trigger the real timeout only once the
      // partial file exists, so a busy CI worker cannot interrupt Python before it writes.
      const deadline =
        status === 'timeout'
          ? vi.spyOn(TimeoutController.prototype, 'arm').mockImplementation(function (
              this: TimeoutController
            ) {
              expireExecution = () => arm.call(this, 0)
            })
          : undefined
      try {
        // This case covers interrupted output, not cold Python startup within a two-second deadline.
        await expect(
          executor.execute({
            ...request,
            cwd: request.dataRoot,
            resolvedInterpreter: { command: python3! },
            code: 'pass'
          })
        ).resolves.toMatchObject({ status: 'completed' })
        const execution = executor.execute({
          ...request,
          cwd: request.dataRoot,
          fileEvidenceStorageRoot: cwdDir,
          resolvedInterpreter: { command: python3! },
          runId: 'interrupted-write',
          signal: cancellation.signal,
          timeoutMs: status === 'timeout' ? 2_000 : undefined,
          code: "from pathlib import Path\nimport time\nPath('result.txt').write_text('partial')\ntime.sleep(60)"
        })
        await vi.waitFor(
          () => expect(existsSync(join(request.dataRoot, 'result.txt'))).toBe(true),
          { timeout: 10_000 }
        )
        if (status === 'cancelled') cancellation.abort()
        else {
          expect(deadline).toHaveBeenCalledWith(2_000)
          expect(expireExecution).toBeDefined()
          expireExecution!()
        }
        const result = await execution
        expect(result.status).toBe(status)
        expect(result.workingFiles).toMatchObject([{ relativePath: 'data/result.txt' }])
        expect(result.workingFiles![0].generationId).toBeUndefined()
        expect(result.workingFiles![0].checksum).toBeUndefined()
        expect(result.fileEvidence?.reasonCodes).toContain('execution-incomplete')
      } finally {
        cancellation.abort()
        await executor.shutdown()
        deadline?.mockRestore()
      }
    },
    30_000
  )

  it.each(['ValueError', 'SystemExit'])(
    'freezes bytes written before %s and preserves them after a repair',
    async (exception) => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-failed-cell-capture-'))
      const request = {
        ...baseRequest(cwdDir),
        fileEvidenceStorageRoot: cwdDir,
        resolvedInterpreter: { command: python3! }
      }
      await mkdir(request.dataRoot, { recursive: true })
      request.cwd = request.dataRoot
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py')
      })
      try {
        const failed = await executor.execute({
          ...request,
          runId: 'failed-write',
          code: `from pathlib import Path\nPath('result.txt').write_text('partial')\nraise ${exception}('validation failed')`
        })
        expect(failed.status).toBe('failed')
        expect(failed.fileEvidence).toMatchObject({
          state: 'partial',
          writerAttribution: 'partial',
          reasonCodes: expect.arrayContaining(['execution-incomplete'])
        })
        expect(await readFile(join(request.dataRoot, 'result.txt'), 'utf8')).toBe('partial')
        const captured = await verifyReplayCapture(cwdDir, failed, ['data/result.txt'])
        const generation = captured.relations.find((r) => r.relation === 'created')!.generation!
        const repaired = await executor.execute({
          ...request,
          runId: 'repaired-write',
          code: "Path('result.txt').write_text('repaired')"
        })
        expect(repaired.status).toBe('completed')
        await verifyReplayCapture(cwdDir, repaired, ['data/result.txt'])
        expect(await readFile(join(cwdDir, generation.contentStorageKey!), 'utf8')).toBe('partial')
        expect(repaired.workingFiles![0].checksum).not.toBe(generation.checksum)
      } finally {
        await executor.shutdown()
      }
    },
    30_000
  )
})

beforeEach(() => {
  // A linked Windows python.exe searches its new executable directory for Python's DLLs.
  // Only this test process inherits the installed test interpreter's DLL directory.
  if (process.platform === 'win32' && python3) {
    vi.stubEnv('PATH', `${dirname(python3)};${process.env.PATH ?? ''}`)
  }
  // OS-adapter tests simulate Windows on every host. Native runtime isolation is covered by
  // windows-notebook-runtime.integration.test.ts; these protocol children use the test host Node.
  vi.spyOn(windowsNotebookRuntime, 'resolveWindowsNotebookRuntime').mockReturnValue({
    root: dirname(process.execPath),
    node: process.execPath,
    powershell: 'C:\\runtime\\pwsh.exe'
  })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  if (cwdDir) {
    await rm(cwdDir, { recursive: true, force: true, maxRetries: 5 })
    cwdDir = undefined
  }
})

it.skipIf(!python3).each([
  { kind: 'python' as const, owned: true },
  { kind: 'repl' as const, owned: false },
  { kind: 'repl' as const, owned: true }
])(
  'suppresses only the proxy advisory for $kind with ownership $owned',
  async ({ kind, owned }) => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-proxy-warning-', process.platform)
    const preload = join(cwdDir, 'warnings.cjs')
    // Emit the same advisory on newer Node versions where EnvHttpProxyAgent is already stable.
    await writeFile(
      preload,
      `process.emitWarning('EnvHttpProxyAgent is experimental', { code: 'UNDICI-EHPA' })
process.emitWarning('keep this diagnostic', { code: 'OTHER_WARNING' })`
    )
    const owner = new KernelProcessLifecycleOwner({ storageRoot: cwdDir })
    await owner.ensureReady()
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      replLoopPath: REPL_LOOP,
      platform: process.platform,
      processLifecycle: owned ? owner : undefined,
      laneKey: owned ? '["project","session","root",null,null]' : undefined,
      processSandbox: {
        wrap: async (invocation) => ({
          ...invocation,
          env: {
            ...invocation.env,
            NODE_USE_ENV_PROXY: '1',
            HTTP_PROXY: 'http://127.0.0.1:9',
            NODE_OPTIONS: `--require ${JSON.stringify(preload)}`
          },
          annotateStderr: (stderr) => stderr,
          cleanup: async (_reason, outcome) => ({
            processesTerminated: outcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
        })
      }
    })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        kind: kind === 'repl' ? 'repl' : undefined,
        sessionId: 'session',
        projectId: 'project',
        code: kind === 'repl' ? 'console.log("saved")' : 'saved'
      })
      expect(result.status, result.stderr || result.traceback).toBe('completed')
      expect(result.stdout).toContain('saved')
      expect(result.stderr).toContain('OTHER_WARNING')
      expect(result.stderr).not.toContain('UNDICI-EHPA')
    } finally {
      await executor.shutdown()
    }
  }
)

// These adapter tests launch the real protocol host on POSIX; Windows Job containment is covered
// by the native Windows integration suite. Keep the receipt platform consistent with the executor
// without requesting a Windows-only native Job from this test host.
const windowsAdapterLifecycle = (storageRoot: string): KernelProcessLifecycleOwner => {
  const owner = new KernelProcessLifecycleOwner({ storageRoot, platform: 'win32' })
  if (process.platform !== 'win32') {
    const beginSpawn = owner.beginSpawn.bind(owner)
    vi.spyOn(owner, 'beginSpawn').mockImplementation((scope, token, proof) =>
      beginSpawn(scope, token, proof, false)
    )
  }
  return owner
}

it.each([false, true])(
  'hides Windows kernel consoles with durable ownership %s while preserving execution and cleanup',
  async (owned) => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-hidden-console-'))
    const lifecycle = windowsAdapterLifecycle(cwdDir)
    await lifecycle.ensureReady()
    const spawn = vi.mocked(childProcess.spawn)
    spawn.mockClear()
    const ownedSpawn = vi.spyOn(windowsOwnedProcess, 'spawnWindowsOwnedProcess')
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      platform: 'win32',
      processLifecycle: owned ? lifecycle : undefined,
      laneKey: owned ? '["project","session","root",null,null]' : undefined,
      processSandbox: {
        resolveWindowsRuntime: async () => null,
        wrap: async (invocation) => ({
          ...invocation,
          annotateStderr: (stderr) => stderr,
          cleanup: async (_reason, outcome) => ({
            processesTerminated: outcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
        })
      }
    })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        kind: 'repl',
        code: 'console.log("CONSOLE_TEST_READY")',
        sessionId: 'session',
        projectId: 'project'
      })
      expect(result.status, result.stderr || result.traceback).toBe('completed')
      expect(result.stdout).toContain('CONSOLE_TEST_READY')
      const expectedArgs = [
        process.execPath,
        expect.arrayContaining([
          expect.stringContaining(owned ? 'kernel_process_host.js' : 'repl_loop.js')
        ]),
        expect.objectContaining({ windowsHide: true, detached: false })
      ]
      if (owned && process.platform === 'win32') {
        expect(ownedSpawn).toHaveBeenCalledWith(
          expect.stringMatching(/^Local\\OpenScience\.Notebook\./),
          ...expectedArgs
        )
      } else expect(spawn).toHaveBeenCalledWith(...expectedArgs)
    } finally {
      await expect(executor.shutdown()).resolves.toEqual({ reaped: true })
    }
    if (owned) expect(await readdir(join(cwdDir, 'runtime', 'kernel-processes'))).toEqual([])
  }
)

it('executes an x64-only managed R through the public kernel boundary', async () => {
  cwdDir = await mkdtemp(join(tmpdir(), 'os-managed-r-x64-'))
  const request = baseRequest(cwdDir)
  const bin = join(envPrefix(request.runtimeRoot, DEFAULT_R_ENV, 'win32'), 'Lib', 'R', 'bin', 'x64')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'R.exe'), 'fixture')
  await writeFile(join(bin, 'Rscript.exe'), 'fixture')
  const wrap = vi.fn<NotebookProcessSandbox['wrap']>(async (invocation) => {
    // The existing OS adapter boundary substitutes a portable protocol child only after validating
    // the real selected executable. No interpreter override bypasses managed readiness or selection.
    await stat(invocation.executable)
    expect(invocation.executable).toBe(join(bin, 'Rscript.exe'))
    return {
      executable: process.execPath,
      args: [
        '-e',
        `
        let input = Buffer.alloc(0)
        process.stdin.on('data', chunk => {
          input = Buffer.concat([input, chunk])
          const newline = input.indexOf(10)
          if (newline < 0) return
          const [req_id, size] = input.subarray(0, newline).toString().split(' ')
          if (input.length < newline + 1 + Number(size)) return
          input = input.subarray(newline + 1 + Number(size))
          console.log(JSON.stringify({ req_id, stdout: '2', stderr: '', error: null, figures: [] }))
        })
      `
      ],
      env: invocation.env,
      annotateStderr: (stderr) => stderr,
      cleanup: async (_reason, outcome) => ({
        processesTerminated: outcome.processesTerminated,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })
    }
  })
  const executor = new NotebookKernelExecutor({ platform: 'win32', processSandbox: { wrap } })
  try {
    const result = await executor.execute({
      ...request,
      language: 'r',
      code: '1 + 1',
      sessionId: 'x64-test',
      projectId: 'x64-test'
    })
    expect(result.status, result.stderr || result.traceback).toBe('completed')
    expect(result.stdout).toBe('2')
    expect(wrap).toHaveBeenCalledOnce()
  } finally {
    await executor.shutdown()
  }
})

it.each([
  { name: 'Python', request: { language: 'python' as const } },
  { name: 'R', request: { language: 'r' as const } },
  { name: 'REPL', request: { language: 'python' as const, kind: 'repl' as const } }
])(
  'preserves standard admission and process-tree supervision for every persistent $name kernel',
  async ({ request: kernelRequest }) => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-windows-supervision-'))
    const request = baseRequest(cwdDir)
    const python = pythonBin(envPrefix(request.runtimeRoot, DEFAULT_PY_ENV, 'win32'), 'win32')
    const rscript = join(
      envPrefix(request.runtimeRoot, DEFAULT_R_ENV, 'win32'),
      'Lib',
      'R',
      'bin',
      'x64',
      'Rscript.exe'
    )
    const r = join(dirname(rscript), 'R.exe')
    await mkdir(dirname(python), { recursive: true })
    await mkdir(dirname(rscript), { recursive: true })
    await writeFile(python, 'fixture')
    await writeFile(r, 'fixture')
    await writeFile(rscript, 'fixture')

    const wrap = vi.fn<NotebookProcessSandbox['wrap']>(async () => {
      throw new Error('sandbox invocation captured')
    })
    const executor = new NotebookKernelExecutor({
      platform: 'win32',
      processSandbox: {
        wrap,
        ensureRuntimeAccess: async () => ({
          windowsProtectionRequired: false,
          windowsRuntimeAccessRequired: false
        })
      }
    })
    try {
      await expect(
        executor.execute({
          ...request,
          ...kernelRequest,
          code: '1',
          sessionId: 'windows-supervision',
          projectId: 'windows-supervision'
        })
      ).resolves.toMatchObject({ status: 'failed', stderr: 'sandbox invocation captured' })
      expect(wrap).toHaveBeenCalledWith(expect.objectContaining({ superviseProcessTree: true }))
      expect(wrap.mock.calls[0][0].windowsProtectionRequired).toBe(
        kernelRequest.language === 'r' ? false : undefined
      )
    } finally {
      await executor.shutdown()
    }
  }
)

describe.skipIf(process.platform === 'win32')('managed R kernel isolation', () => {
  it('ignores user startup files and uses only the managed environment library', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-managed-r-kernel-home-'))
    const request = baseRequest(cwdDir)
    const prefix = envPrefix(request.runtimeRoot, DEFAULT_R_ENV)
    const managedHome = join(request.runtimeRoot, 'home')
    const managedLibrary = join(prefix, 'lib', 'R', 'library')
    const hostHome = join(cwdDir, 'host-home')
    const hostLibrary = join(hostHome, 'R', 'library')
    const rscript = rScriptBin(prefix)
    const inheritedKeys = ['HOME', 'R_USER', 'R_LIBS_USER'] as const
    const inherited = Object.fromEntries(inheritedKeys.map((key) => [key, process.env[key]]))
    await mkdir(dirname(rscript), { recursive: true })
    await mkdir(hostLibrary, { recursive: true })
    await writeFile(rBin(prefix), '')
    await writeFile(join(hostHome, '.Rprofile'), 'stop("host .Rprofile loaded")\n')
    await writeFile(join(hostHome, '.Renviron'), 'OPEN_SCIENCE_HOST_RENVIRON=loaded\n')
    await writeFile(join(hostLibrary, 'host-package'), 'private\n')
    await writeFile(
      rscript,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs')",
        `const hostHome = ${JSON.stringify(hostHome)}`,
        `const expectedHome = ${JSON.stringify(managedHome)}`,
        `const expectedLibrary = ${JSON.stringify(managedLibrary)}`,
        "if (!process.argv.includes('--vanilla') && (fs.existsSync(hostHome + '/.Rprofile') || fs.existsSync(hostHome + '/.Renviron'))) process.exit(41)",
        'if (process.env.HOME !== expectedHome || process.env.R_USER !== expectedHome) process.exit(42)',
        'if (process.env.R_LIBS_USER !== expectedLibrary) process.exit(43)',
        'let input = Buffer.alloc(0)',
        "process.stdin.on('data', (chunk) => {",
        '  input = Buffer.concat([input, chunk])',
        '  for (;;) {',
        '    const newline = input.indexOf(10)',
        '    if (newline < 0) return',
        "    const [reqId, rawLength] = input.subarray(0, newline).toString('utf8').split(' ')",
        '    const length = Number(rawLength)',
        '    if (input.length < newline + 1 + length) return',
        '    input = input.subarray(newline + 1 + length)',
        '    process.stdout.write(JSON.stringify({',
        '      req_id: reqId, stdout: "isolated managed R kernel", stderr: "",',
        '      error: null, error_line: null, result: null, cwd: process.cwd(), figures: []',
        '    }) + "\\n")',
        '  }',
        '})'
      ].join('\n') + '\n'
    )
    await chmod(rscript, 0o755)
    process.env.HOME = hostHome
    process.env.R_USER = hostHome
    process.env.R_LIBS_USER = hostLibrary
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(cwdDir, 'ignored-r-loop.R'),
      platform: 'linux'
    })
    try {
      await expect(
        executor.execute({ ...request, code: '1 + 1', language: 'r' })
      ).resolves.toMatchObject({
        status: 'completed',
        stdout: 'isolated managed R kernel'
      })
    } finally {
      await executor.shutdown()
      for (const key of inheritedKeys) {
        const value = inherited[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe.skipIf(process.platform === 'win32' || !python3)('managed Python kernel isolation', () => {
  it('cannot import a package that exists only in the host user site through public execute', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-managed-python-kernel-home-'))
    const request = baseRequest(cwdDir)
    const hostHome = join(cwdDir, 'host-home')
    await mkdir(hostHome, { recursive: true })
    const discovered = spawnSync(
      python3 as string,
      ['-c', 'import site; print(site.getusersitepackages())'],
      { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: hostHome } }
    )
    expect(discovered.status, discovered.stderr).toBe(0)
    const userSite = discovered.stdout.trim()
    await mkdir(userSite, { recursive: true })
    await writeFile(join(userSite, 'open_science_managed_sentinel.py'), 'VALUE = "private"\n')
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const previousHome = process.env.HOME
    process.env.HOME = hostHome
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    try {
      const result = await executor.execute({
        ...request,
        code: 'import open_science_managed_sentinel'
      })
      expect(result.status).toBe('failed')
      expect(JSON.stringify(result)).toMatch(/open_science_managed_sentinel/u)
    } finally {
      await executor.shutdown()
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  })
})

gate('NotebookKernelExecutor (fake loop)', () => {
  it('rebuilds a stale sandbox before dispatching the first cell exactly once', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-folder-change-'))
    let preparations = 0
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      processSandbox: {
        wrap: async (invocation) => {
          const attempt = ++preparations
          return {
            executable: invocation.executable,
            args: invocation.args,
            env: invocation.env,
            beginSpawn: () => {
              if (attempt === 1) throw new NotebookFolderPermissionsChangedError()
              return { started: vi.fn(), notStarted: vi.fn() }
            },
            annotateStderr: (stderr) => stderr,
            cleanup: async () => ({
              processesTerminated: true,
              networkClosed: true,
              temporaryResourcesRemoved: true
            })
          }
        }
      }
    })
    try {
      await expect(
        executor.execute({
          ...baseRequest(cwdDir),
          resolvedInterpreter: { command: python3! },
          code: 'fresh',
          sessionId: 'session',
          projectId: 'project'
        })
      ).resolves.toMatchObject({ status: 'completed', stdout: 'fresh' })
      expect(preparations).toBe(2)
    } finally {
      await executor.shutdown()
    }
  })

  it('wraps persistent kernel startup with the shared process sandbox', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-network-sandbox-')
    const request = baseRequest(cwdDir)
    const requestController = new AbortController()
    const cleanup = vi.fn().mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    const endExecution = vi.fn()
    const beginExecution = vi.fn(() => endExecution)
    const annotateStderr = vi.fn(
      (stderr: string) => `${stderr}<sandbox_violations>blocked</sandbox_violations>`
    )
    const processSandbox: NotebookProcessSandbox = {
      wrap: vi.fn(async (invocation) => ({
        executable: invocation.executable,
        args: invocation.args,
        env: { OPEN_SCIENCE_SANDBOX_TEST: 'wrapped' },
        beginExecution,
        annotateStderr,
        cleanup
      }))
    }
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      processSandbox
    })

    try {
      await expect(
        executor.execute({
          ...request,
          code: 'wrapped',
          sessionId: 'session-1',
          projectId: 'project-1',
          signal: requestController.signal
        })
      ).resolves.toMatchObject({
        status: 'completed',
        stdout: 'wrapped',
        stderr: '<sandbox_violations>blocked</sandbox_violations>'
      })
      await expect(
        executor.execute({
          ...request,
          code: 'wrapped again',
          sessionId: 'session-1',
          projectId: 'project-1'
        })
      ).resolves.toMatchObject({ status: 'completed', stdout: 'wrapped again' })
      expect(processSandbox.wrap).toHaveBeenCalledOnce()
      expect(processSandbox.wrap).toHaveBeenCalledWith(
        expect.objectContaining({
          filesystem: expect.objectContaining({
            readOnlyRoots: expect.arrayContaining([
              request.runtimeRoot,
              request.inputRoot,
              FIXTURE
            ]),
            readWriteRoots: expect.arrayContaining([join(request.runtimeRoot, 'cache', 'notebook')])
          })
        })
      )
      const [sandboxInvocation] = vi.mocked(processSandbox.wrap).mock.calls[0]
      expect(sandboxInvocation).not.toHaveProperty('signal')
      expect(sandboxInvocation.filesystem.readWriteRoots).not.toContain(request.dataRoot)
      expect(sandboxInvocation.filesystem.deniedWriteRoots).toContain(request.inputRoot)
      expect(sandboxInvocation.filesystem.deniedWriteRoots).not.toContain(request.runtimeRoot)
      expect(beginExecution).toHaveBeenCalledTimes(2)
      expect(beginExecution).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          commandText: 'wrapped',
          executionReference: expect.any(String),
          signal: requestController.signal,
          onNetworkWaitChange: expect.any(Function)
        })
      )
      expect(beginExecution).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          commandText: 'wrapped again',
          executionReference: expect.any(String)
        })
      )
      expect(endExecution).toHaveBeenCalledTimes(2)
      expect(annotateStderr).toHaveBeenCalled()
    } finally {
      await executor.shutdown()
    }
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('allows the sandbox to read a resolved interpreter prefix outside the runtime root', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-resolved-prefix-sandbox-'))
    const request = { ...baseRequest(cwdDir), inputRoot: undefined }
    const restoredPrefix = join(cwdDir, 'restored-environments', 'lock-checksum')
    const processSandbox: NotebookProcessSandbox = {
      wrap: vi.fn(async (invocation) => ({
        executable: invocation.executable,
        args: invocation.args,
        env: invocation.env,
        beginExecution: () => () => undefined,
        annotateStderr: (stderr: string) => stderr,
        cleanup: async (_reason: unknown, outcome: { processesTerminated: boolean }) => ({
          processesTerminated: outcome.processesTerminated,
          networkClosed: true,
          temporaryResourcesRemoved: true
        })
      }))
    }
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      processSandbox
    })

    try {
      await expect(
        executor.execute({
          ...request,
          code: 'restored runtime',
          sessionId: 'session-1',
          projectId: 'project-1',
          resolvedInterpreter: {
            command: python3 as string,
            condaPrefix: restoredPrefix
          }
        })
      ).resolves.toMatchObject({ status: 'completed' })

      const [sandboxInvocation] = vi.mocked(processSandbox.wrap).mock.calls[0]
      expect(sandboxInvocation.filesystem.readOnlyRoots).toContain(restoredPrefix)
      expect(sandboxInvocation.filesystem.deniedWriteRoots).toEqual([])
    } finally {
      await executor.shutdown()
    }
  })

  it('inspects only an already-live kernel and forwards the private-variable option', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-namespace-')
    const executor = makeExecutor()
    try {
      await expect(
        executor.inspectNamespace({
          language: 'python',
          environment: DEFAULT_PY_ENV
        })
      ).resolves.toEqual({ status: 'unavailable' })
      expect(procFor(executor, 'python')).toBeUndefined()

      await executor.execute({ ...baseRequest(cwdDir), code: 'activate' })
      await expect(
        executor.inspectNamespace({
          language: 'python',
          environment: DEFAULT_PY_ENV,
          includePrivate: true
        })
      ).resolves.toEqual({
        status: 'available',
        variableCount: 2,
        variablesTruncated: false,
        variables: [
          { name: 'answer', type: 'int', sizeBytes: 28, preview: '42' },
          { name: '_private', type: 'str', preview: "'hidden'", private: true }
        ]
      })
    } finally {
      await executor.shutdown()
    }
  })

  it('drops a kernel when namespace inspection exceeds its hard timeout', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-namespace-timeout-')
    const hangingFixture = join(cwdDir, 'fake_loop_namespace_hang.py')
    const fixtureSource = await readFile(FIXTURE, 'utf8')
    const hangingFixtureSource = fixtureSource.replace(
      'if os.environ.get("OPEN_SCIENCE_FAKE_NAMESPACE_HANG") == "1":',
      'if True:'
    )
    expect(hangingFixtureSource).not.toBe(fixtureSource)
    await writeFile(hangingFixture, hangingFixtureSource)
    const onTerminated = vi.fn()
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: hangingFixture,
      platform: 'linux',
      namespaceInspectionTimeoutMs: 25,
      onTerminated
    })
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'activate' })

      await expect(
        executor.inspectNamespace({ language: 'python', environment: DEFAULT_PY_ENV })
      ).rejects.toThrow('namespace inspection timed out after 25ms')
      expect(procFor(executor, 'python')).toBeUndefined()
      expect(onTerminated).toHaveBeenCalledWith(
        'python',
        DEFAULT_PY_ENV,
        undefined,
        expect.any(String)
      )
    } finally {
      await executor.shutdown()
    }
  })

  it('AUDIT: retains each persistent process cwd when another kernel changes the request directory', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-cwd-evidence-')
    const request = baseRequest(cwdDir)
    const firstDir = join(request.dataRoot, 'analysis')
    const otherDir = join(request.dataRoot, 'other')
    await mkdir(firstDir, { recursive: true })
    await mkdir(otherDir, { recursive: true })
    await stubEnvPython(request.runtimeRoot, 'other')
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    try {
      const changed = await executor.execute({
        ...request,
        cwd: request.dataRoot,
        code: `import os; os.chdir(${JSON.stringify(firstDir)})`
      })
      expect(changed.status).toBe('completed')
      expect(changed.cwdAfter).toBe(realpathSync(firstDir))
      const other = await executor.execute({
        ...request,
        cwd: otherDir,
        environment: 'other',
        code: '1'
      })
      expect(other.status).toBe('completed')
      const written = await executor.execute({
        ...request,
        cwd: otherDir,
        code: 'with open("generated.csv", "w", newline="\\n") as output: output.write("x,y\\n1,2\\n")'
      })
      expect(written.status).toBe('completed')
      expect(await readFile(join(firstDir, 'generated.csv'), 'utf8')).toBe('x,y\n1,2\n')
      expect(existsSync(join(otherDir, 'generated.csv'))).toBe(false)
      expect.soft(written).toHaveProperty('cwdBefore', realpathSync(firstDir))
      expect(written.workingFiles).toContainEqual(
        expect.objectContaining({
          path: resolve(firstDir, 'generated.csv'),
          relativePath: 'data/analysis/generated.csv'
        })
      )
    } finally {
      await executor.shutdown()
    }
  }, 30_000)

  it('AUDIT: observes producer files in the directory selected by helper initialization', async () => {
    cwdDir = realpathSync(await makeDefaultEnvCwd('os-kernel-helper-cwd-evidence-'))
    const request = baseRequest(cwdDir)
    const producerDir = join(request.dataRoot, 'analysis')
    await mkdir(producerDir, { recursive: true })
    await writeFile(join(producerDir, 'input.csv'), '42')
    await writeFile(join(request.dataRoot, 'input.csv'), 'wrong input')
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) => ({
        id,
        language: 'python',
        source: `import os; os.chdir(${JSON.stringify(producerDir)})\ndef helper_answer():\n    return 42`,
        exports: ['helper_answer']
      })
    })
    const plan = await helperHost.plan(
      { id: 'helper-cwd-epoch', processKey: 'python:default-python' },
      await helperHost.preflight('python', ['cwd-helper'])
    )
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    try {
      const result = await executor.execute({
        ...request,
        cwd: request.dataRoot,
        helperModules: plan.injections,
        language: 'python',
        runId: 'helper-cwd-run',
        code: [
          'with open("input.csv") as source: data = source.read()',
          'with open("generated.csv", "w") as output: output.write(data)'
        ].join('\n')
      })
      expect(result).toMatchObject({
        status: 'completed',
        cwdBefore: realpathSync(request.dataRoot),
        cwdAfter: realpathSync(producerDir),
        helperModulesInitialized: ['cwd-helper']
      })
      expect(await readFile(join(producerDir, 'generated.csv'), 'utf8')).toBe('42')
      expect(result.confirmedReadPaths).toEqual(['data/analysis/input.csv'])
      expect(result.workingFiles).toContainEqual(
        expect.objectContaining({
          path: resolve(producerDir, 'generated.csv'),
          relativePath: 'data/analysis/generated.csv'
        })
      )
    } finally {
      await executor.shutdown()
    }
  }, 30_000)

  it('runs a cell, echoes stdout, and reports the working directory', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-exec-')
    const executor = makeExecutor()
    try {
      const result = await executor.execute({ ...baseRequest(cwdDir), code: 'hello' })
      expect(result.status).toBe('completed')
      expect(result.kernelDispatched).toBe(true)
      expect(result.stdout).toBe('hello')
      // The loop reports its resolved cwd (macOS maps /var -> /private/var).
      expect(result.cwdAfter).toBe(realpathSync(cwdDir))
      expect(result.outputs).toContainEqual({ type: 'stream', name: 'stdout', text: 'hello' })
    } finally {
      await executor.shutdown()
    }
  })

  it('reports the exit code and stderr when a kernel exits before replying', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-startup-exit-'))
    const crashingLoop = join(cwdDir, 'crashing_loop.py')
    await writeFile(
      crashingLoop,
      [
        'import sys',
        'sys.stderr.write("PowerShell FileSystem provider initialization failed.\\n")',
        'sys.stderr.flush()',
        // Consume the request before exiting so this tests exit diagnostics, not a competing EPIPE.
        'sys.stdin.readline()',
        'raise SystemExit(23)'
      ].join('\n')
    )
    const executor = new NotebookKernelExecutor({ pythonLoopPath: crashingLoop })

    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: 'import numpy',
        resolvedInterpreter: { command: python3 as string }
      })

      expect(result).toMatchObject({ status: 'failed', kernelDispatched: true })
      expect(result.stderr).toContain('Notebook kernel process exited with exit code 23.')
      expect(result.stderr).not.toMatch(
        /notebook_restart|automatically rerun|reduce memory demand/i
      )
      expect(result.stderr).toContain('PowerShell FileSystem provider initialization failed.')
      expect(result.recovery).toMatchObject({
        execution: 'may-have-run',
        retryAfter: 'runtime-ready',
        kernel: {
          kind: 'python',
          environment: 'default-python',
          exitCode: 23,
          signal: null,
          cause: 'unknown'
        }
      })
    } finally {
      await executor.shutdown()
    }
  })

  it('annotates crash stderr before releasing its sandbox context', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-startup-sandbox-exit-'))
    const crashingLoop = join(cwdDir, 'crashing_sandbox_loop.py')
    await writeFile(
      crashingLoop,
      [
        'import sys',
        'sys.stderr.write("Permission denied: C:/hidden/credentials.txt\\n")',
        'sys.stderr.flush()',
        'sys.stdin.readline()',
        'raise SystemExit(25)'
      ].join('\n')
    )
    let cleaned = false
    const cleanup = vi.fn(async () => {
      cleaned = true
      return {
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      }
    })
    const annotateStderr = vi.fn((stderr: string) =>
      cleaned ? stderr : `${stderr}<sandbox_violations>hidden path</sandbox_violations>`
    )
    const processSandbox: NotebookProcessSandbox = {
      wrap: vi.fn(async (invocation) => ({
        executable: invocation.executable,
        args: invocation.args,
        env: invocation.env,
        beginExecution: () => () => undefined,
        annotateStderr,
        cleanup
      }))
    }
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: crashingLoop,
      processSandbox
    })

    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: 'kernel exits in sandbox',
        sessionId: 'session-1',
        projectId: 'project-1',
        resolvedInterpreter: { command: python3 as string }
      })

      expect(result).toMatchObject({ status: 'failed' })
      expect(result.stderr).toContain('<sandbox_violations>hidden path</sandbox_violations>')
      expect(annotateStderr).toHaveBeenCalled()
    } finally {
      await executor.shutdown()
    }
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('settles when a dead kernel descendant keeps its stdio pipes open', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-descendant-stdio-'))
    const releaseFile = join(cwdDir, 'release-descendant')
    const finishedFile = join(cwdDir, 'descendant-finished')
    const descendantCode = [
      'import os, time',
      `release_file = ${JSON.stringify(releaseFile)}`,
      `finished_file = ${JSON.stringify(finishedFile)}`,
      'while not os.path.exists(release_file): time.sleep(0.01)',
      `os.chdir(${JSON.stringify(tmpdir())})`,
      'with open(finished_file, "w", encoding="utf-8") as marker: marker.write("done")'
    ].join('\n')
    const crashingLoop = join(cwdDir, 'crashing_loop_with_descendant.py')
    await writeFile(
      crashingLoop,
      [
        'import subprocess, sys',
        `subprocess.Popen([sys.executable, "-c", ${JSON.stringify(descendantCode)}], stdout=sys.stdout, stderr=sys.stderr, close_fds=False)`,
        'raise SystemExit(24)'
      ].join('\n')
    )
    const executor = new NotebookKernelExecutor({ pythonLoopPath: crashingLoop })
    const execution = executor.execute({
      ...baseRequest(cwdDir),
      code: 'kernel exits',
      resolvedInterpreter: { command: python3 as string }
    })

    try {
      const settledBeforeDescendant = await Promise.race([
        execution.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_500))
      ])

      expect(settledBeforeDescendant).toBe(true)
      await expect(execution).resolves.toMatchObject({ status: 'failed' })
    } finally {
      await writeFile(releaseFile, 'release')
      await execution
      await executor.shutdown()
      for (let attempt = 0; attempt < 200 && !existsSync(finishedFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
  })

  it('drops a kernel whose stdout exceeds the bounded protocol line', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-protocol-line-limit-')
    const terminated: string[] = []
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      onTerminated: (kind) => terminated.push(kind)
    })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: `__OVERSIZED_LINE__:${NOTEBOOK_PROTOCOL_LINE_LIMIT_BYTES + 1}`
      })

      expect(result.status).toBe('failed')
      expect(result.stderr).toContain(
        `exceeded the ${NOTEBOOK_PROTOCOL_LINE_LIMIT_BYTES}-byte transport limit`
      )
      expect(terminated).toEqual(['python'])
      expect(procFor(executor, 'python')).toBeUndefined()

      await expect(
        executor.execute({ ...baseRequest(cwdDir), code: 'after-oversized-line' })
      ).resolves.toMatchObject({ status: 'completed', stdout: 'after-oversized-line' })
    } finally {
      await executor.shutdown()
    }
  })

  it('settles execution when protocol overflow drops the kernel before request dispatch', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-pre-dispatch-protocol-overflow-')
    const executor = makeExecutor()
    const internals = executor as unknown as ExecutorInternals
    const ensureProc = internals.ensureProc.bind(executor)
    let injectOverflow = true
    internals.ensureProc = async (...args) => {
      const proc = await ensureProc(...args)
      if (!injectOverflow) return proc

      injectOverflow = false
      proc.child.stdin.write(
        framePythonRequest(
          'pre-dispatch-overflow',
          `__OVERSIZED_LINE__:${NOTEBOOK_PROTOCOL_LINE_LIMIT_BYTES + 1}`
        )
      )
      await vi.waitFor(() => expect(procFor(executor, 'python')).toBeUndefined())
      return proc
    }

    try {
      await expect(
        executor.execute({ ...baseRequest(cwdDir), code: 'must-not-dispatch' })
      ).resolves.toMatchObject({
        status: 'failed',
        kernelDispatched: false,
        stderr: expect.stringContaining(
          `exceeded the ${NOTEBOOK_PROTOCOL_LINE_LIMIT_BYTES}-byte transport limit`
        )
      })
      await expect(
        executor.execute({ ...baseRequest(cwdDir), code: 'after-pre-dispatch-overflow' })
      ).resolves.toMatchObject({ status: 'completed', stdout: 'after-pre-dispatch-overflow' })
    } finally {
      await executor.shutdown()
    }
  })

  it('records cancellation before kernel dispatch', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-pre-dispatch-cancel-')
    const executor = makeExecutor()
    const cancellation = new AbortController()
    cancellation.abort()
    try {
      await expect(
        executor.execute({
          ...baseRequest(cwdDir),
          code: 'never-runs',
          signal: cancellation.signal
        })
      ).resolves.toMatchObject({ status: 'cancelled', kernelDispatched: false })
    } finally {
      await executor.shutdown()
    }
  })

  it('does not record dispatch when writing the kernel request throws', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-write-failure-')
    const executor = makeExecutor()
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams
      vi.spyOn(child.stdin, 'write').mockImplementationOnce(() => {
        throw new Error('kernel pipe is closed')
      })

      await expect(
        executor.execute({ ...baseRequest(cwdDir), code: 'never-runs' })
      ).resolves.toMatchObject({ status: 'failed', kernelDispatched: false })
      await expect(
        executor.execute({ ...baseRequest(cwdDir), code: 'after-failure' })
      ).resolves.toMatchObject({ status: 'completed', kernelDispatched: true })
    } finally {
      await executor.shutdown()
    }
  })

  it('records files created by a data-kernel cell as trusted working files', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-working-file-')
    const dataRoot = join(cwdDir, 'nb', 'data')
    await mkdir(dataRoot, { recursive: true })
    const executor = makeExecutor()
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        cwd: dataRoot,
        code: '__WRITE_FILE__'
      })

      expect(result.status).toBe('completed')
      expect(result.workingFiles).toEqual([
        expect.objectContaining({
          path: resolve(dataRoot, 'generated.csv'),
          relativePath: 'data/generated.csv',
          kind: 'other',
          size: 8
        })
      ])
    } finally {
      await executor.shutdown()
    }
  })

  it('records files created by a data-kernel cell in the shared handoff directory', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-handoff-working-file-')
    const sessionRoot = join(cwdDir, 'nb')
    const dataRoot = join(sessionRoot, 'data')
    const handoffRoot = join(sessionRoot, 'handoff')
    await Promise.all([
      mkdir(dataRoot, { recursive: true }),
      mkdir(handoffRoot, { recursive: true })
    ])
    const executor = makeExecutor()
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        cwd: dataRoot,
        code: '__WRITE_HANDOFF_FILE__'
      })

      expect(result.status).toBe('completed')
      expect(result.workingFiles).toEqual([
        expect.objectContaining({
          path: resolve(handoffRoot, 'generated.csv'),
          relativePath: 'handoff/generated.csv',
          kind: 'other',
          size: 8
        })
      ])
    } finally {
      await executor.shutdown()
    }
  })

  it('records overwritten outputs without claiming unchanged data files', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-overwritten-file-')
    const dataRoot = join(cwdDir, 'nb', 'data')
    await mkdir(dataRoot, { recursive: true })
    await Promise.all([
      writeFile(join(dataRoot, 'generated.csv'), 'x,y\n1,2\n'),
      writeFile(join(dataRoot, 'input.csv'), 'sample,value\na,1\n')
    ])
    const executor = makeExecutor()
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        cwd: dataRoot,
        code: '__OVERWRITE_FILE__'
      })

      expect(result.workingFiles).toEqual([
        expect.objectContaining({
          path: resolve(dataRoot, 'generated.csv'),
          relativePath: 'data/generated.csv',
          size: 8
        })
      ])
    } finally {
      await executor.shutdown()
    }
  })

  it('fails closed instead of cross-attributing files from overlapping kernels', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-overlapping-files-')
    await stubEnvPython(join(cwdDir, 'runtime'), 'analysis')
    const dataRoot = join(cwdDir, 'nb', 'data')
    await mkdir(dataRoot, { recursive: true })
    const executor = makeExecutor()
    try {
      const [first, second] = await Promise.all([
        executor.execute({
          ...baseRequest(cwdDir),
          cwd: dataRoot,
          code: '__WRITE_DELAYED_A__'
        }),
        executor.execute({
          ...baseRequest(cwdDir),
          cwd: dataRoot,
          environment: 'analysis',
          code: '__WRITE_DELAYED_B__'
        })
      ])

      expect(first.status).toBe('completed')
      expect(second.status).toBe('completed')
      expect(first.workingFiles).toEqual([])
      expect(second.workingFiles).toEqual([])
    } finally {
      await executor.shutdown()
    }
  })

  it('runs a registry-resolved interpreter with NO managed env on disk (BYO seam)', async () => {
    // No stubEnvPython here: the managed default-python bin does not exist. A resolvedInterpreter
    // (as the Runtime Registry supplies for an external/overlay interpreter) must bypass the managed
    // readiness gate and spawn that interpreter directly — proving the executor is no longer hard-
    // bound to the app conda prefix.
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-resolved-'))
    const executor = makeExecutor()
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: 'hello',
        resolvedInterpreter: { command: python3 as string }
      })
      expect(result.status).toBe('completed')
      expect(result.stdout).toBe('hello')
    } finally {
      await executor.shutdown()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'keeps the external Python user site available through the public execute path',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-external-user-site-'))
      const hostHome = join(cwdDir, 'host-home')
      await mkdir(hostHome, { recursive: true })
      const discovered = spawnSync(
        python3 as string,
        ['-c', 'import site; print(site.getusersitepackages())'],
        { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: hostHome } }
      )
      expect(discovered.status, discovered.stderr).toBe(0)
      const userSite = discovered.stdout.trim()
      await mkdir(userSite, { recursive: true })
      await writeFile(join(userSite, 'open_science_external_sentinel.py'), 'VALUE = "available"\n')
      const previousHome = process.env.HOME
      process.env.HOME = hostHome
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
        platform: 'linux'
      })
      try {
        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            code: 'import open_science_external_sentinel; print(open_science_external_sentinel.VALUE)',
            resolvedInterpreter: { command: python3 as string }
          })
        ).resolves.toMatchObject({ status: 'completed', stdout: 'available\n' })
      } finally {
        await executor.shutdown()
        if (previousHome === undefined) delete process.env.HOME
        else process.env.HOME = previousHome
      }
    }
  )

  it('reuses the same loop process across executes of the same language', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-reuse-')
    const executor = makeExecutor()
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'a' })
      const first = procFor(executor, 'python')?.child
      await executor.execute({ ...baseRequest(cwdDir), code: 'b' })
      const second = procFor(executor, 'python')?.child
      expect(first).toBeDefined()
      expect(second).toBe(first) // not respawned
    } finally {
      await executor.shutdown()
    }
  })

  it.each(['exit', 'idle', 'timeout'] as const)(
    'reports the original process epoch on %s after reusing it for a later request',
    async (termination) => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-event-epoch-')
      const h = makeTimerHarness()
      const onTerminated = vi.fn()
      const onIdleShutdown = vi.fn()
      const executor = new NotebookKernelExecutor({
        pythonBin: python3,
        pythonLoopPath: FIXTURE,
        platform: 'linux',
        idleTimeoutMs: 1_000,
        scheduleIdleTimer: h.schedule,
        cancelIdleTimer: h.cancel,
        onTerminated,
        onIdleShutdown
      })
      try {
        await executor.execute({
          ...baseRequest(cwdDir),
          code: 'warm',
          kernelEpochId: 'original-epoch'
        })
        await executor.execute({
          ...baseRequest(cwdDir),
          code: 'reuse',
          kernelEpochId: 'later-request-epoch'
        })
        if (termination === 'timeout') {
          await executor.execute({
            ...baseRequest(cwdDir),
            code: '__IGNORE_SIGINT__',
            timeoutMs: 100,
            kernelEpochId: 'timeout-request-epoch'
          })
        } else {
          const child = procFor(executor, 'python')!.child
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          if (termination === 'idle') h.fireOldest()
          else child.kill('SIGKILL')
          await exited
        }
        if (termination === 'idle') {
          expect(onIdleShutdown).toHaveBeenCalledExactlyOnceWith(
            'python',
            DEFAULT_PY_ENV,
            'original-epoch'
          )
          expect(onTerminated).not.toHaveBeenCalled()
        } else {
          expect(onTerminated).toHaveBeenCalledExactlyOnceWith(
            'python',
            DEFAULT_PY_ENV,
            termination === 'exit' ? expect.objectContaining({ reason: 'exit' }) : undefined,
            'original-epoch'
          )
          expect(onIdleShutdown).not.toHaveBeenCalled()
        }
      } finally {
        await executor.shutdown()
      }
    },
    15_000
  )

  it('durably binds the OS process to its lane and Kernel epoch until shutdown reaps it', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-durable-owner-', process.platform)
    const owner = new KernelProcessLifecycleOwner({
      storageRoot: cwdDir,
      ownerInstanceId: 'test-owner'
    })
    await owner.ensureReady()
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: process.platform,
      processLifecycle: owner,
      laneKey: '["project-1","session-1","root",null,null]'
    })
    const ledger = join(cwdDir, 'runtime', 'kernel-processes')
    try {
      await executor.execute({
        ...baseRequest(cwdDir),
        code: 'owned',
        kernelEpochId: 'epoch-owned'
      })
      const [entry] = await readdir(ledger)
      expect(JSON.parse(await readFile(join(ledger, entry!), 'utf8'))).toMatchObject({
        ownerInstanceId: 'test-owner',
        kernelEpochId: 'epoch-owned',
        laneKey: '["project-1","session-1","root",null,null]',
        processKey: 'python:default-python',
        pid: expect.any(Number),
        ownerToken: expect.any(String)
      })
    } finally {
      await executor.shutdown()
    }
    expect(await readdir(ledger)).toEqual([])
  })

  posixGate('reaps the persistent kernel process group when its loop leader crashes', () => {
    it('releases durable ownership before respawning the crashed lane', async () => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-crash-owner-')
      const owner = new KernelProcessLifecycleOwner({ storageRoot: cwdDir })
      await owner.ensureReady()
      const descendantPidPath = join(cwdDir, 'descendant.pid')
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: FIXTURE,
        processLifecycle: owner,
        laneKey: '["project-1","session-1","root",null,null]'
      })
      try {
        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            code: `__SPAWN_DESCENDANT_AND_CRASH__:${descendantPidPath}`,
            kernelEpochId: 'epoch-crashed'
          })
        ).resolves.toMatchObject({ status: 'failed' })

        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            code: 'replacement',
            kernelEpochId: 'epoch-replacement'
          })
        ).resolves.toMatchObject({ status: 'completed' })
      } finally {
        await executor.shutdown()
      }
    })

    it('does not leave a descendant writer alive after the leader exits', async () => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-crash-tree-')
      const descendantPidPath = join(cwdDir, 'descendant.pid')
      const executor = makeExecutor()
      let descendantPid: number | undefined
      try {
        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            code: `__SPAWN_DESCENDANT_AND_CRASH__:${descendantPidPath}`
          })
        ).resolves.toMatchObject({ status: 'failed' })
        descendantPid = Number(await readFile(descendantPidPath, 'utf8'))
        await vi.waitFor(() => expect(processIsAlive(descendantPid as number)).toBe(false), {
          timeout: 5_000
        })
      } finally {
        if (descendantPid && processIsAlive(descendantPid)) {
          try {
            process.kill(descendantPid, 'SIGKILL')
          } catch {
            // The process may have exited between the probe and cleanup.
          }
        }
        await executor.shutdown()
      }
    }, 15_000)
  })

  it('replaces the kernel when the runtime changes (managed -> external), never reusing the old process', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-switch-')
    const executor = makeExecutor()
    try {
      // 1) Managed default run (no resolvedInterpreter): proc keyed python:default-python.
      await executor.execute({ ...baseRequest(cwdDir), code: 'a' })
      const managed = procFor(executor, 'python')?.child
      expect(managed).toBeDefined()

      // 2) Switch the default env to an external (BYO) interpreter. The interpreter identity differs, so
      // ensureProc must DROP the managed kernel and spawn a fresh one under the SAME (kind, env) key —
      // never reuse the managed process (which would run the cell with the previous interpreter + stale
      // in-memory state). Exactly one proc per (kind, env) so the (kind, env)-keyed status stays correct.
      await executor.execute({
        ...baseRequest(cwdDir),
        code: 'b',
        resolvedInterpreter: { command: python3 as string }
      })
      const procs = (executor as unknown as ExecutorInternals).procs
      expect(procs.size).toBe(1) // old proc dropped, not left alongside
      const current = procFor(executor, 'python')?.child
      expect(current).toBeDefined()
      expect(current).not.toBe(managed) // a fresh process, not the reused managed kernel
    } finally {
      await executor.shutdown()
    }
  })

  it('replaces a resolved kernel when only its conda activation prefix changes', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-r-prefix-switch-'))
    const executor = makeExecutor()
    const request = {
      ...baseRequest(cwdDir),
      resolvedInterpreter: {
        command: python3 as string,
        condaPrefix: 'C:\\conda\\envs\\analysis-a'
      }
    }
    try {
      await executor.execute({ ...request, code: 'a' })
      const first = procFor(executor, 'python')?.child
      expect(first).toBeDefined()

      await executor.execute({
        ...request,
        code: 'b',
        resolvedInterpreter: {
          ...request.resolvedInterpreter,
          condaPrefix: 'C:\\conda\\envs\\analysis-b'
        }
      })

      const procs = (executor as unknown as ExecutorInternals).procs
      expect(procs.size).toBe(1)
      expect(procFor(executor, 'python')?.child).not.toBe(first)
    } finally {
      await executor.shutdown()
    }
  })

  it.skipIf(process.platform === 'win32').each(['timeout', 'cancelled'] as const)(
    'does not trust non-execution evidence from a loop response after %s',
    async (status) => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-interrupted-evidence-')
      const loopPath = join(cwdDir, 'interrupt-evidence.py')
      const readyPath = join(cwdDir, 'waiting')
      await writeFile(
        loopPath,
        [
          'import json, os, sys, time',
          'for line in sys.stdin:',
          '    request = json.loads(line)',
          '    if request["code"] == "wait":',
          '        try:',
          `            open(${JSON.stringify(readyPath)}, "w").close()`,
          '            time.sleep(60)',
          '        except KeyboardInterrupt:',
          '            pass',
          '    print(json.dumps({"req_id": request["req_id"], "stdout": "loop responded", "error": "interrupted", "execution_started": False, "cwd": os.getcwd()}), flush=True)'
        ].join('\n')
      )
      const executor = new NotebookKernelExecutor({
        pythonBin: python3,
        pythonLoopPath: loopPath,
        platform: 'linux'
      })
      const cancellation = new AbortController()
      try {
        const request = baseRequest(cwdDir)
        await expect(executor.execute({ ...request, code: 'warm' })).resolves.toMatchObject({
          status: 'failed',
          executionStarted: false
        })
        const run = executor.execute({
          ...request,
          code: 'wait',
          signal: cancellation.signal,
          timeoutMs: status === 'timeout' ? 1_000 : undefined
        })
        if (status === 'cancelled') {
          await vi.waitFor(() => expect(existsSync(readyPath)).toBe(true))
          cancellation.abort()
        }
        const result = await run
        expect(result).toMatchObject({ status, kernelDispatched: true, stdout: 'loop responded' })
        expect(result).not.toHaveProperty('executionStarted')
      } finally {
        await executor.shutdown()
      }
    },
    15_000
  )

  it('soft-interrupts a long run with SIGINT and reports a timeout', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-soft-')
    const executor = makeExecutor()
    try {
      // Warm the loop, then watch the exact SIGINT the soft timeout delivers.
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams
      const killSpy = vi.spyOn(child, 'kill')

      const timed = await executor.execute({
        ...baseRequest(cwdDir),
        code: '__SLEEP__',
        timeoutMs: 100
      })
      expect(timed).toMatchObject({ status: 'timeout', kernelDispatched: true })
      expect(killSpy).toHaveBeenCalledWith('SIGINT')
      expect(killSpy).not.toHaveBeenCalledWith('SIGKILL')

      // The loop caught the interrupt and survives: the same process serves the next run.
      const next = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(next.status).toBe('completed')
      expect(procFor(executor, 'python')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('cancels a long run with SIGINT and preserves the kernel process', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-cancel-')
    const executor = makeExecutor()
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams
      const killSpy = vi.spyOn(child, 'kill')
      const cancellation = new AbortController()

      const run = executor.execute({
        ...baseRequest(cwdDir),
        code: '__SLEEP__',
        signal: cancellation.signal
      })
      await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())
      cancellation.abort()

      await expect(run).resolves.toMatchObject({ status: 'cancelled' })
      expect(killSpy).toHaveBeenCalledWith('SIGINT')
      expect(killSpy).not.toHaveBeenCalledWith('SIGKILL')

      const next = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(next.status).toBe('completed')
      expect(procFor(executor, 'python')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('consumes a late R interrupt before two queued cells and preserves the namespace', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-r-cancel-ack-'))
    const executor = new NotebookKernelExecutor({
      rLoopPath: FIXTURE,
      platform: 'linux'
    })
    const request = {
      ...baseRequest(cwdDir),
      language: 'r' as const,
      resolvedInterpreter: { command: python3 as string }
    }
    try {
      await expect(
        executor.execute({ ...request, code: '__SET_NAMESPACE__' })
      ).resolves.toMatchObject({ status: 'completed' })
      await expect(
        executor.execute({ ...request, code: '__MASK_SYS_SLEEP__' })
      ).resolves.toMatchObject({ status: 'completed' })
      const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams
      const killSpy = vi.spyOn(child, 'kill').mockImplementation(() => true)
      const cancellation = new AbortController()
      const cancelled = executor.execute({
        ...request,
        code: '__CANCEL_RESPONSE_BEFORE_ACK__',
        signal: cancellation.signal
      })
      await vi.waitFor(() => expect(procFor(executor, 'r')?.pending).toBeDefined())

      cancellation.abort()

      await expect(cancelled).resolves.toMatchObject({ status: 'cancelled' })
      expect(killSpy).toHaveBeenCalledWith('SIGINT')

      const first = await executor.execute({ ...request, code: '__CHECK_NAMESPACE__' })
      const second = await executor.execute({ ...request, code: '__CHECK_NAMESPACE__' })
      expect([first.status, second.status]).toEqual(['completed', 'completed'])
      expect(procFor(executor, 'r')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('accepts a successful R interrupt probe after user code catches the interrupt', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-r-caught-interrupt-'))
    const executor = new NotebookKernelExecutor({
      rLoopPath: FIXTURE,
      platform: 'linux'
    })
    const request = {
      ...baseRequest(cwdDir),
      language: 'r' as const,
      resolvedInterpreter: { command: python3 as string }
    }
    try {
      await expect(
        executor.execute({ ...request, code: '__SET_NAMESPACE__' })
      ).resolves.toMatchObject({ status: 'completed' })
      const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams
      const killSpy = vi.spyOn(child, 'kill').mockImplementation(() => true)
      const cancellation = new AbortController()
      const cancelled = executor.execute({
        ...request,
        code: '__CANCEL_CAUGHT_INTERRUPT__',
        signal: cancellation.signal
      })
      await vi.waitFor(() => expect(procFor(executor, 'r')?.pending).toBeDefined())

      cancellation.abort()

      await expect(cancelled).resolves.toMatchObject({ status: 'cancelled' })
      expect(killSpy).toHaveBeenCalledWith('SIGINT')
      await expect(
        executor.execute({ ...request, code: '__CHECK_NAMESPACE__' })
      ).resolves.toMatchObject({ status: 'completed' })
      expect(procFor(executor, 'r')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('consumes a late R timeout interrupt before reusing the preserved namespace', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-r-timeout-ack-'))
    const executor = new NotebookKernelExecutor({
      rLoopPath: FIXTURE,
      platform: 'linux'
    })
    const request = {
      ...baseRequest(cwdDir),
      language: 'r' as const,
      resolvedInterpreter: { command: python3 as string }
    }
    try {
      await expect(
        executor.execute({ ...request, code: '__SET_NAMESPACE__' })
      ).resolves.toMatchObject({ status: 'completed' })
      const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams
      const killSpy = vi.spyOn(child, 'kill').mockImplementation(() => true)

      await expect(
        executor.execute({
          ...request,
          code: '__CANCEL_RESPONSE_BEFORE_ACK__',
          timeoutMs: 20
        })
      ).resolves.toMatchObject({ status: 'timeout' })
      expect(killSpy).toHaveBeenCalledWith('SIGINT')

      const first = await executor.execute({ ...request, code: '__CHECK_NAMESPACE__' })
      const second = await executor.execute({ ...request, code: '__CHECK_NAMESPACE__' })
      expect([first.status, second.status]).toEqual(['completed', 'completed'])
      expect(procFor(executor, 'r')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it.each(['win32', 'linux'] as const)(
    'settles cancellation before process teardown on %s',
    async (platform) => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-cancel-drain-', platform)
      let release!: () => void
      const stopping = new Promise<void>((resolve) => {
        release = resolve
      })
      let teardownStarted = false
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: FIXTURE,
        platform,
        cancellationGraceMs: 1,
        terminateTree: async (...args) => {
          teardownStarted = true
          await stopping
          return terminateProcessTree(...args)
        }
      })
      try {
        await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
        const cancellation = new AbortController()
        const run = executor.execute({
          ...baseRequest(cwdDir),
          code: '__IGNORE_SIGINT__',
          signal: cancellation.signal
        })
        await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())
        cancellation.abort()
        await vi.waitFor(() => expect(teardownStarted).toBe(true))
        await expect(run).resolves.toMatchObject({ status: 'cancelled', kernelDispatched: true })
        expect(executor.resources()).toEqual([
          expect.objectContaining({ phase: 'cleanup-pending' })
        ])
      } finally {
        release()
        await executor.shutdown()
      }
    },
    15_000
  )

  it.each(['win32', 'linux'] as const)(
    'settles cancellation and retains an unreaped process tree on %s',
    async (platform) => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-cancel-unreaped-', platform)
      const unreapedChildren = new Set<ChildProcess>()
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: FIXTURE,
        platform,
        cancellationGraceMs: 1,
        terminateTree: async (child) => {
          unreapedChildren.add(child)
          return { reaped: false }
        }
      })
      try {
        await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
        const cancellation = new AbortController()
        const run = executor.execute({
          ...baseRequest(cwdDir),
          code: '__IGNORE_SIGINT__',
          signal: cancellation.signal
        })
        await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())
        cancellation.abort()
        await expect(run).resolves.toMatchObject({ status: 'cancelled', kernelDispatched: true })
        expect([...unreapedChildren][0]?.exitCode).toBeNull()
        await expect(
          executor.execute({ ...baseRequest(cwdDir), code: 'again' })
        ).resolves.toMatchObject({ status: 'completed', stdout: 'again' })
        await expect(executor.terminate('python', DEFAULT_PY_ENV)).rejects.toThrow(
          'persistent process tree was not reaped'
        )
        await expect(executor.shutdown()).resolves.toEqual({ reaped: false })
      } finally {
        await executor.shutdown()
        for (const child of unreapedChildren) await terminateProcessTree(child)
      }
    },
    15_000
  )

  it.runIf(process.platform !== 'win32')(
    'retains an unreaped owner when a cancelled kernel exits before the grace timer',
    async () => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-cancel-early-exit-', 'linux')
      const children = new Set<ChildProcess>()
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: FIXTURE,
        platform: 'linux',
        cancellationGraceMs: 10_000,
        terminateTree: async (child) => {
          children.add(child)
          return { reaped: false }
        }
      })
      try {
        await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
        const child = procFor(executor, 'python')?.child
        if (!child) throw new Error('Expected a running kernel')
        const cancellation = new AbortController()
        const run = executor.execute({
          ...baseRequest(cwdDir),
          code: '__IGNORE_SIGINT__',
          signal: cancellation.signal
        })
        await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())
        cancellation.abort()
        // An actual child exit wins before the grace timer; the OS reaping boundary reports that
        // surviving descendants could not be confirmed stopped.
        child.kill('SIGKILL')
        await expect(run).resolves.toMatchObject({ status: 'cancelled', kernelDispatched: true })
        await expect.soft(executor.shutdown()).resolves.toEqual({ reaped: false })
        await expect(
          executor.execute({ ...baseRequest(cwdDir), code: 'again' })
        ).resolves.toMatchObject({ status: 'completed', stdout: 'again' })
      } finally {
        await executor.shutdown()
        for (const child of children) await terminateProcessTree(child)
      }
    },
    15_000
  )

  it.each(['win32', 'linux'] as const)(
    'reports rejected cancellation cleanup as unreaped on %s',
    async (platform) => {
      cwdDir = await makeDefaultEnvCwd('os-kernel-cancel-cleanup-reject-', platform)
      const terminated = vi.fn()
      const cleanup = vi.fn(async () => {
        throw new Error('sandbox cleanup rejected')
      })
      const executor = new NotebookKernelExecutor({
        pythonLoopPath: FIXTURE,
        platform,
        cancellationGraceMs: 1,
        onTerminated: terminated,
        processSandbox: {
          wrap: async (invocation) => ({
            ...invocation,
            annotateStderr: (stderr: string) => stderr,
            cleanup
          })
        }
      })
      try {
        expect(
          await executor.execute({
            ...baseRequest(cwdDir),
            sessionId: 'session-1',
            projectId: 'project-1',
            code: 'warm'
          })
        ).toMatchObject({ status: 'completed', stderr: '' })
        const cancellation = new AbortController()
        const run = executor.execute({
          ...baseRequest(cwdDir),
          sessionId: 'session-1',
          projectId: 'project-1',
          code: '__IGNORE_SIGINT__',
          signal: cancellation.signal
        })
        await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())
        cancellation.abort()
        await expect(run).resolves.toMatchObject({ status: 'cancelled', kernelDispatched: true })
        expect
          .soft(terminated)
          .toHaveBeenCalledWith('python', DEFAULT_PY_ENV, undefined, expect.any(String))
        await expect.soft(executor.shutdown()).resolves.toEqual({ reaped: false })
        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            sessionId: 'session-1',
            projectId: 'project-1',
            code: 'again'
          })
        ).resolves.toMatchObject({ status: 'completed', stdout: 'again' })
      } finally {
        await executor.shutdown().catch(() => undefined)
      }
    },
    15_000
  )

  it('drops and respawns the kernel when Windows cancellation cannot preserve it', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-windows-cancel-', 'win32')
    const terminated: Array<['python' | 'r' | 'repl', string]> = []
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: 'win32',
      onTerminated: (kind, env) => terminated.push([kind, env])
    })
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child
      const cancellation = new AbortController()
      const run = executor.execute({
        ...baseRequest(cwdDir),
        code: '__SLEEP__',
        signal: cancellation.signal
      })
      await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())

      cancellation.abort()

      await expect(run).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
      expect(procFor(executor, 'python')).toBeUndefined()
      expect(terminated).toEqual([['python', DEFAULT_PY_ENV]])

      const next = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(next.status).toBe('completed')
      expect(procFor(executor, 'python')?.child).not.toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('drops a POSIX kernel that does not acknowledge cancellation within the grace period', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-posix-cancel-grace-')
    const terminated: Array<['python' | 'r' | 'repl', string]> = []
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      cancellationGraceMs: 50,
      onTerminated: (kind, env) => terminated.push([kind, env])
    })
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child
      const cancellation = new AbortController()
      const run = executor.execute({
        ...baseRequest(cwdDir),
        code: '__IGNORE_SIGINT__',
        signal: cancellation.signal
      })
      await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())

      cancellation.abort()

      await expect(run).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
      expect(procFor(executor, 'python')).toBeUndefined()
      expect(terminated).toEqual([['python', DEFAULT_PY_ENV]])

      const next = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(next.status).toBe('completed')
      expect(procFor(executor, 'python')?.child).not.toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('does not arm an execution timeout when a data-kernel request omits timeoutMs', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-unbounded-')
    const executor = makeExecutor()
    try {
      const resultPromise = executor.execute({ ...baseRequest(cwdDir), code: '__SLEEP__' })
      await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())

      expect(procFor(executor, 'python')?.pending?.timeout).toBeUndefined()
      await executor.shutdown()
      await expect(resultPromise).resolves.toMatchObject({ status: 'failed' })
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('shutdown terminates a loop that only soft-timed-out (child.killed but still alive)', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-shutdown-soft-')
    const executor = makeExecutor()
    await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
    const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams

    const timed = await executor.execute({
      ...baseRequest(cwdDir),
      code: '__SLEEP__',
      timeoutMs: 100
    })
    expect(timed).toMatchObject({ status: 'timeout', kernelDispatched: true })
    // Node marks child.killed once the soft-timeout SIGINT is sent, even though the loop caught it
    // and is still alive (proven by reuse in the previous test) -- the process itself has not exited.
    expect(child.killed).toBe(true)
    expect(child.exitCode).toBeNull()
    expect(child.signalCode).toBeNull()

    await executor.shutdown()

    // A killChild that early-returns on the stale child.killed flag would never actually terminate
    // this still-running process. It must be genuinely gone once shutdown() resolves.
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  }, 15_000)

  it('hard-kills a loop that ignores SIGINT, then respawns on the next execute', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-hard-')
    const executor = makeExecutor()
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams
      const killSpy = vi.spyOn(child, 'kill')

      const timed = await executor.execute({
        ...baseRequest(cwdDir),
        code: '__IGNORE_SIGINT__',
        timeoutMs: 100
      })
      expect(timed).toMatchObject({ status: 'timeout', kernelDispatched: true })
      // Soft interrupt is a direct SIGINT to the loop; the hard kill is routed through
      // terminateProcessTree (which enumerates descendants before killing), so it no longer shows up
      // as a direct child.kill('SIGKILL'). What matters is the wedged loop is gone and actually dead.
      expect(killSpy).toHaveBeenCalledWith('SIGINT')
      expect(procFor(executor, 'python')).toBeUndefined() // dropped from the map
      // terminateProcessTree escalates SIGTERM -> SIGKILL over its grace windows, so allow a few seconds.
      await vi.waitFor(
        () => expect(child.exitCode !== null || child.signalCode !== null).toBe(true),
        { timeout: 8000, interval: 100 }
      )

      // The next execute respawns a fresh loop.
      const next = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(next.status).toBe('completed')
      const respawned = procFor(executor, 'python')?.child
      expect(respawned).toBeDefined()
      expect(respawned).not.toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('reads a captured figure file into a base64 display output and unlinks it', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-fig-')
    const executor = makeExecutor()
    try {
      const result = await executor.execute({ ...baseRequest(cwdDir), code: '__FIGURE__' })
      expect(result.status).toBe('completed')
      const display = result.outputs.find((output) => output.type === 'display')
      expect(display).toBeDefined()
      const data = (display as { data: Record<string, string> }).data
      expect(Object.keys(data)).toContain('image/png')
      // Base64 of a real PNG: decodes back to the PNG magic bytes.
      expect(Buffer.from(data['image/png'], 'base64').subarray(1, 4).toString('ascii')).toBe('PNG')
      // The figures dir is emptied after the read (unlinked).
      const figuresDir = (executor as unknown as { figuresDir?: string }).figuresDir
      expect(figuresDir).toBeDefined()
      expect(existsSync(join(figuresDir as string, 'fake.png'))).toBe(false)
    } finally {
      await executor.shutdown()
    }
  })

  it('fires onTerminated when a hard-timeout drops a wedged loop (G3)', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-hard-term-')
    const terminated: string[] = []
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      onTerminated: (kind) => terminated.push(kind)
    })
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const timed = await executor.execute({
        ...baseRequest(cwdDir),
        code: '__IGNORE_SIGINT__',
        timeoutMs: 100
      })
      expect(timed).toMatchObject({ status: 'timeout', kernelDispatched: true })
      // The hard-kill drop surfaces a 'terminated' kernel status, exactly once for the python kind.
      expect(terminated).toEqual(['python'])
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('fires onTerminated when a live loop crashes (unexpected exit), but not on shutdown (G3)', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-crash-term-')
    const terminated: string[] = []
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      onTerminated: (kind) => terminated.push(kind)
    })
    await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
    const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams

    // Kill the still-live loop out from under the executor to simulate a crash; its exit handler must
    // surface a single 'terminated' for the python kind.
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill('SIGKILL')
    await exited

    expect(terminated).toEqual(['python'])
    expect(procFor(executor, 'python')).toBeUndefined() // dropped from the map

    // An intentional teardown is not a termination: shutdown() must not add another onTerminated.
    await executor.shutdown()
    expect(terminated).toEqual(['python'])
  }, 15_000)
})

posixGate('NotebookKernelExecutor (real Python loop mutation policy)', () => {
  it('injects a registered helper on a private frame before the unchanged producer frame', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) =>
        id === 'registered-test-helper'
          ? {
              id,
              language: 'python',
              source: [
                'import math as private_math',
                'PRIVATE_CONSTANT = 40',
                'def private_helper(value):',
                '    return private_math.floor(value)',
                'def public_add(value):',
                '    return PRIVATE_CONSTANT + private_helper(value)'
              ].join('\n'),
              exports: ['public_add']
            }
          : undefined
    })
    const helperModules = (
      await helperHost.plan(
        { id: 'test-epoch', processKey: 'python:default-python' },
        await helperHost.preflight('python', ['registered-test-helper'])
      )
    ).injections

    try {
      await executor.execute({ ...request, code: 'warmup_value = 1', language: 'python' })
      const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams
      const originalWrite = child.stdin.write.bind(child.stdin)
      const frames: string[] = []
      child.stdin.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        frames.push(String(chunk))
        return originalWrite(chunk, ...(args as []))
      }) as typeof child.stdin.write

      const producerCode = [
        'producer_state = public_add(2.9)',
        'print(producer_state)',
        "private_names = ['private_math', 'PRIVATE_CONSTANT', 'private_helper', '__os_private', '__os_names', '__os_missing', '__os_target', '__os_target_globals', '__os_collisions', '__os_staged']",
        'print(all(name not in globals() for name in private_names))'
      ].join('\n')
      const result = await executor.execute({
        ...request,
        code: producerCode,
        language: 'python',
        helperModules
      })
      const persisted = await executor.execute({
        ...request,
        code: 'print(producer_state)',
        language: 'python'
      })

      expect(result).toMatchObject({ status: 'completed', stdout: '42\nTrue\n' })
      expect(persisted).toMatchObject({ status: 'completed', stdout: '42\n' })
      expect(frames).toHaveLength(3)
      expect(JSON.parse(frames[0] ?? '{}')).not.toMatchObject({ code: producerCode })
      expect(JSON.parse(frames[1] ?? '{}')).toMatchObject({ code: producerCode })
    } finally {
      await executor.shutdown()
    }
  })

  it('protects the registered generation parent while injected exports remain usable', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-protected-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const generationRoot = join(cwdDir, 'registered', 'generation-1')
    const sourcePath = join(generationRoot, 'kernel.py')
    const source = 'def protected_answer():\n    return 42'
    await mkdir(generationRoot, { recursive: true })
    await writeFile(sourcePath, source)
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) => ({
        id,
        language: 'python',
        source,
        exports: ['protected_answer'],
        registeredGeneration: 'generation-1',
        generationRoot
      })
    })
    const ownership = { id: 'protected-epoch', processKey: 'python:default-python' }
    const plan = await helperHost.plan(
      ownership,
      await helperHost.preflight('python', ['protected-helper'])
    )
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })

    try {
      await executor.execute({
        ...request,
        language: 'python',
        code: 'kernel_warmed_before_helper = True'
      })
      const blocked = await executor.execute({
        ...request,
        language: 'python',
        helperModules: plan.injections,
        protectedDirs: [...plan.protectedGenerationRoots],
        code: `open(${JSON.stringify(sourcePath)}).read()`
      })
      helperHost.commitInitialized(ownership, blocked.helperModulesInitialized ?? [])
      const helperFreePlan = await helperHost.plan(
        ownership,
        await helperHost.preflight('python', undefined, ownership)
      )
      const attack = await executor.execute({
        ...request,
        language: 'python',
        protectedDirs: [...helperFreePlan.protectedGenerationRoots],
        code: [
          'import __main__',
          'normal_persistent_global = 41',
          'policy_factory_visible = "_install_protected_paths_policy" in globals()',
          'policy_updater_visible = hasattr(__main__, "_extend_protected_dirs")',
          'try:',
          '    _protected_dirs.clear()',
          'except Exception:',
          '    pass',
          'globals()["_protected_dirs"] = []',
          'globals()["_extend_protected_dirs"] = lambda entries: None',
          'setattr(__main__, "_protected_dirs", [])',
          'setattr(__main__, "_extend_protected_dirs", lambda entries: None)',
          'for candidate_name in ("_protected_paths_audit", "_install_protected_paths_policy", "_extend_protected_dirs"):',
          '    candidate = globals().get(candidate_name, getattr(__main__, candidate_name, None))',
          '    for reflected in (getattr(candidate, "__defaults__", None) or ()):',
          '        if hasattr(reflected, "clear"):',
          '            reflected.clear()',
          '    for cell in (getattr(candidate, "__closure__", None) or ()):',
          '        reflected = cell.cell_contents',
          '        if hasattr(reflected, "clear"):',
          '            reflected.clear()',
          'print(policy_factory_visible, policy_updater_visible)'
        ].join('\n')
      })
      const attempts = [
        `open(${JSON.stringify(sourcePath)}).read()`,
        [
          'import importlib.util',
          `spec = importlib.util.spec_from_file_location("protected_kernel", ${JSON.stringify(sourcePath)})`,
          'module = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(module)'
        ].join('\n'),
        `import shutil; shutil.copyfile(${JSON.stringify(sourcePath)}, ${JSON.stringify(join(cwdDir, 'copied.py'))})`
      ]
      const blockedFollowups: NotebookExecutionResult[] = []
      for (const code of attempts) {
        blockedFollowups.push(
          await executor.execute({
            ...request,
            language: 'python',
            protectedDirs: [...helperFreePlan.protectedGenerationRoots],
            code
          })
        )
      }
      const usable = await executor.execute({
        ...request,
        language: 'python',
        protectedDirs: [...helperFreePlan.protectedGenerationRoots],
        code: 'print(protected_answer())'
      })

      expect(blocked).toMatchObject({
        status: 'failed',
        helperModulesInitialized: ['protected-helper']
      })
      expect(blocked.traceback).toContain('Access to protected application files is not allowed')
      expect(blocked.traceback).not.toContain(source)
      expect(helperFreePlan.protectedGenerationRoots).toEqual([generationRoot])
      expect(attack).toMatchObject({ status: 'completed', stdout: 'False False\n' })
      expect(blockedFollowups).toHaveLength(3)
      for (const followup of blockedFollowups) {
        expect(followup.status).toBe('failed')
        expect(followup.traceback).toContain('Access to protected application files is not allowed')
        expect(followup.traceback).not.toContain(source)
      }
      expect(usable).toMatchObject({ status: 'completed', stdout: '42\n' })
      const persistent = await executor.execute({
        ...request,
        language: 'python',
        protectedDirs: [...helperFreePlan.protectedGenerationRoots],
        code: 'print(normal_persistent_global + 1)'
      })
      expect(persistent).toMatchObject({ status: 'completed', stdout: '42\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('fails helper initialization atomically without dispatching the producer sentinel', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-failure-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) => ({
        id,
        language: 'python',
        source: 'def staged_export():\n    return 42',
        exports: ['staged_export', 'missing_export']
      })
    })
    const helperModules = (
      await helperHost.plan(
        { id: 'test-epoch', processKey: 'python:default-python' },
        await helperHost.preflight('python', ['registered-test-helper'])
      )
    ).injections
    const sentinel = join(cwdDir, 'producer-sentinel.txt')

    try {
      const result = await executor.execute({
        ...request,
        language: 'python',
        helperModules,
        code: `open(${JSON.stringify(sentinel)}, "w").write("ran")`
      })
      const healthy = await executor.execute({
        ...request,
        language: 'python',
        code: `print("staged_export" in globals(), "missing_export" in globals())`
      })

      expect(result).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(result.traceback).toMatch(/HELPER_MISSING_EXPORT.*registered-test-helper/s)
      expect(result.traceback).not.toContain('missing_export')
      expect(existsSync(sentinel)).toBe(false)
      expect(healthy).toMatchObject({ status: 'completed', stdout: 'False False\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('AUDIT: preserves process cwd and a sanitized diagnostic when helper initialization fails', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-missing-dependency-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) => ({
        id,
        language: 'python',
        source: [
          'import open_science_definitely_missing_dependency',
          'def dependency_export():',
          '    return 42'
        ].join('\n'),
        exports: ['dependency_export']
      })
    })
    const plan = await helperHost.plan(
      { id: 'missing-dependency-epoch', processKey: 'python:default-python' },
      await helperHost.preflight('python', ['dependency-helper'])
    )
    const sentinel = join(cwdDir, 'missing-dependency-producer-sentinel.txt')
    const processDir = join(cwdDir, 'analysis')
    await mkdir(processDir)

    try {
      const changed = await executor.execute({
        ...request,
        code: `import os; os.chdir(${JSON.stringify(processDir)})`
      })
      expect(changed).toMatchObject({
        status: 'completed',
        cwdAfter: realpathSync(processDir)
      })
      const result = await executor.execute({
        ...request,
        language: 'python',
        helperModules: plan.injections,
        code: `open(${JSON.stringify(sentinel)}, "w").write("ran")`
      })
      const globals = await executor.execute({
        ...request,
        language: 'python',
        code: 'print("dependency_export" in globals())'
      })

      expect(result).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(result.traceback).toContain(
        'Python ModuleNotFoundError: No module named "open_science_definitely_missing_dependency".'
      )
      expect.soft(result).toHaveProperty('cwdBefore', realpathSync(processDir))
      expect.soft(result.cwdAfter).toBe(realpathSync(processDir))
      expect(result.traceback).toContain('inspect_packages')
      expect(result.traceback).toContain('manage_packages')
      expect(result.traceback).not.toContain('def dependency_export')
      expect(result.helperModulesInitialized).toBeUndefined()
      expect(existsSync(sentinel)).toBe(false)
      expect(globals).toMatchObject({ status: 'completed', stdout: 'False\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('fails closed when an initialization exception carries an unsafe module name and secrets', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-sanitized-error-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const secret = 'helper-secret-token-123'
    const protectedPath = '/private/registered/generation/kernel.py'
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) => ({
        id,
        language: 'python',
        source: `raise ModuleNotFoundError(${JSON.stringify(`${secret} at ${protectedPath}`)}, name=${JSON.stringify(protectedPath)})\ndef never_published():\n    return 1`,
        exports: ['never_published']
      })
    })
    const plan = await helperHost.plan(
      { id: 'sanitized-error-epoch', processKey: 'python:default-python' },
      await helperHost.preflight('python', ['sanitized-helper'])
    )

    try {
      const result = await executor.execute({
        ...request,
        language: 'python',
        helperModules: plan.injections,
        code: 'never_published()'
      })
      const globals = await executor.execute({
        ...request,
        language: 'python',
        code: 'print("never_published" in globals())'
      })

      expect(result).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(result.traceback).toMatch(/HELPER_INITIALIZATION_FAILED.*sanitized-helper/)
      expect(result.traceback).toContain('Python ModuleNotFoundError.')
      expect(result.traceback).not.toContain('No module named')
      expect(result.traceback).not.toContain(secret)
      expect(result.traceback).not.toContain(protectedPath)
      expect(result.traceback).not.toContain('never_published')
      expect(result.helperModulesInitialized).toBeUndefined()
      expect(globals).toMatchObject({ status: 'completed', stdout: 'False\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('rolls back every staged export when a later helper is missing an export', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-plan-failure-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) =>
        id === 'first-helper'
          ? {
              id,
              language: 'python',
              source: 'def first_export():\n    return 1',
              exports: ['first_export']
            }
          : id === 'later-helper'
            ? {
                id,
                language: 'python',
                source: 'def sibling_export():\n    return 2',
                exports: ['sibling_export', 'missing_export']
              }
            : undefined
    })
    const plan = await helperHost.plan(
      { id: 'plan-failure-epoch', processKey: 'python:default-python' },
      await helperHost.preflight('python', ['first-helper', 'later-helper'])
    )
    const sentinel = join(cwdDir, 'plan-failure-producer-sentinel.txt')

    try {
      const result = await executor.execute({
        ...request,
        language: 'python',
        helperModules: plan.injections,
        code: `open(${JSON.stringify(sentinel)}, "w").write("ran")`
      })
      const globals = await executor.execute({
        ...request,
        language: 'python',
        code: `print([name for name in ["first_export", "sibling_export", "missing_export"] if name in globals()])`
      })

      expect(result).toMatchObject({
        status: 'failed',
        kernelDispatched: false
      })
      expect(result.traceback).toMatch(/HELPER_MISSING_EXPORT.*later-helper/)
      expect(result.helperModulesInitialized).toBeUndefined()
      expect(existsSync(sentinel)).toBe(false)
      expect(globals).toMatchObject({ status: 'completed', stdout: '[]\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('validates a later helper collision before executing any helper or producer code', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-plan-collision-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const helperSentinel = join(cwdDir, 'plan-collision-helper-sentinel.txt')
    const producerSentinel = join(cwdDir, 'plan-collision-producer-sentinel.txt')
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) =>
        id === 'first-helper'
          ? {
              id,
              language: 'python',
              source: [
                `open(${JSON.stringify(helperSentinel)}, "w").write("ran")`,
                'def first_export():',
                '    return 1'
              ].join('\n'),
              exports: ['first_export']
            }
          : id === 'later-helper'
            ? {
                id,
                language: 'python',
                source: 'def occupied_export():\n    return 2',
                exports: ['occupied_export']
              }
            : undefined
    })
    const plan = await helperHost.plan(
      { id: 'plan-collision-epoch', processKey: 'python:default-python' },
      await helperHost.preflight('python', ['first-helper', 'later-helper'])
    )

    try {
      await executor.execute({ ...request, language: 'python', code: 'occupied_export = 7' })
      const result = await executor.execute({
        ...request,
        language: 'python',
        helperModules: plan.injections,
        code: `open(${JSON.stringify(producerSentinel)}, "w").write("ran")`
      })
      const globals = await executor.execute({
        ...request,
        language: 'python',
        code: 'print(occupied_export, "first_export" in globals())'
      })

      expect(result).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(result.traceback).toMatch(/HELPER_EXPORT_COLLISION.*later-helper/)
      expect(result.helperModulesInitialized).toBeUndefined()
      expect(existsSync(helperSentinel)).toBe(false)
      expect(existsSync(producerSentinel)).toBe(false)
      expect(globals).toMatchObject({ status: 'completed', stdout: '7 False\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('rejects an initial global collision without publishing sibling exports or producer code', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-helper-collision-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })
    const helperHost = new NotebookHelperModuleHost({
      resolve: async (id) => ({
        id,
        language: 'python',
        source: [
          'def sibling_export():',
          '    return 42',
          'def collision_export():',
          '    return 99'
        ].join('\n'),
        exports: ['sibling_export', 'collision_export']
      })
    })
    const plan = await helperHost.plan(
      { id: 'collision-epoch', processKey: 'python:default-python' },
      await helperHost.preflight('python', ['collision-helper'])
    )
    const sentinel = join(cwdDir, 'collision-producer-sentinel.txt')

    try {
      await executor.execute({ ...request, language: 'python', code: 'collision_export = 7' })
      const result = await executor.execute({
        ...request,
        language: 'python',
        helperModules: plan.injections,
        code: `open(${JSON.stringify(sentinel)}, "w").write("ran")`
      })
      const healthy = await executor.execute({
        ...request,
        language: 'python',
        code: 'print(collision_export, "sibling_export" in globals())'
      })

      expect(result).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(result.traceback).toMatch(/HELPER_EXPORT_COLLISION.*collision-helper/)
      expect(existsSync(sentinel)).toBe(false)
      expect(healthy).toMatchObject({ status: 'completed', stdout: '7 False\n' })
    } finally {
      await executor.shutdown()
    }
  })

  it('bounds producer output before it crosses the loop protocol', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-output-limit-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code: `print("x" * ${NOTEBOOK_TEXT_LIMIT_BYTES + 1024})`,
        language: 'python'
      })
      expect(result.status).toBe('completed')
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(
        NOTEBOOK_TEXT_LIMIT_BYTES
      )
      expect(result.truncated).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  it('retains an exception diagnostic after stdout fills the normal output budget', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-diagnostic-reserve-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code: `print("x" * ${NOTEBOOK_TEXT_LIMIT_BYTES + 1024})\nraise RuntimeError("diagnostic survives")`,
        language: 'python'
      })
      expect(result.status).toBe('failed')
      expect(result.traceback).toContain('RuntimeError: diagnostic survives')
      expect(
        Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.traceback, 'utf8')
      ).toBeLessThanOrEqual(NOTEBOOK_TEXT_LIMIT_BYTES)
      expect(result.truncated).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  it('cancels a run without clearing the persistent Python namespace', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-cancel-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })

    try {
      await expect(
        executor.execute({ ...request, code: 'preserved_after_cancel = 41', language: 'python' })
      ).resolves.toMatchObject({ status: 'completed' })
      const child = procFor(executor, 'python')?.child
      const cancellation = new AbortController()
      const run = executor.execute({
        ...request,
        code: 'import time\ntime.sleep(30)',
        language: 'python',
        signal: cancellation.signal
      })
      await vi.waitFor(() => expect(procFor(executor, 'python')?.pending).toBeDefined())
      cancellation.abort()

      await expect(run).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
      const next = await executor.execute({
        ...request,
        code: 'print(preserved_after_cancel + 1)',
        language: 'python'
      })
      expect(next).toMatchObject({ status: 'completed', stdout: '42\n' })
      expect(procFor(executor, 'python')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('blocks dynamically assembled venv and pip subprocess entry points', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-python-loop-package-guard-'))
    const request = baseRequest(cwdDir)
    await stubEnvPython(request.runtimeRoot, DEFAULT_PY_ENV)
    await symlink(request.runtimeRoot, join(cwdDir, 'runtime-link'))
    const truncatePath = join(request.runtimeRoot, 'truncate-target.txt')
    await writeFile(truncatePath, 'unchanged', 'utf8')
    const executor = new NotebookKernelExecutor({
      pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
      platform: 'linux'
    })

    try {
      const echoResult = await executor.execute({
        ...request,
        code:
          `import subprocess\n` +
          `completed = subprocess.run(["echo", "pip install pandas"], stdout=subprocess.PIPE, text=True, check=True)\n` +
          `print(completed.stdout.strip())`,
        language: 'python'
      })
      expect(echoResult.status).toBe('completed')
      expect(echoResult.stdout).toContain('pip install pandas')

      const venvResult = await executor.execute({
        ...request,
        code: `getattr(__import__("ve" + "nv"), "create")("blocked-env")`,
        language: 'python'
      })
      expect(venvResult.status).toBe('failed')
      expect(venvResult.traceback).toMatch(/manage_packages/)
      expect(existsSync(join(cwdDir, 'blocked-env'))).toBe(false)

      const pipInspectionResult = await executor.execute({
        ...request,
        code:
          `import subprocess, sys\n` +
          `subprocess.run([sys.executable, "-m", "p" + "ip", "li" + "st", "--help"])`,
        language: 'python'
      })
      expect(pipInspectionResult.status).toBe('completed')

      const pipResult = await executor.execute({
        ...request,
        code:
          `import subprocess, sys\n` +
          `subprocess.run([sys.executable, "-m", "p" + "ip", "in" + "stall", "--help"])`,
        language: 'python'
      })
      expect(pipResult.status).toBe('failed')
      expect(pipResult.traceback).toMatch(/manage_packages/)

      const rInstallerResult = await executor.execute({
        ...request,
        code:
          `import subprocess\n` +
          `runner = "R" + "script"\n` +
          `operation = "install" + ".packages('dplyr')"\n` +
          `subprocess.run([runner, "-e", operation])`,
        language: 'python'
      })
      expect(rInstallerResult.status).toBe('failed')
      expect(rInstallerResult.traceback).toMatch(/manage_packages/)

      const ensurepipResult = await executor.execute({
        ...request,
        code: `getattr(__import__("ensure" + "pip"), "boot" + "strap")()`,
        language: 'python'
      })
      expect(ensurepipResult.status).toBe('failed')
      expect(ensurepipResult.traceback).toMatch(/manage_packages/)

      const inProcessPipResult = await executor.execute({
        ...request,
        code:
          `entry = getattr(__import__("pip._internal", fromlist=["main"]), "main")\n` +
          `entry(["in" + "stall", "pandas"])`,
        language: 'python'
      })
      expect(inProcessPipResult.status).toBe('failed')
      expect(inProcessPipResult.traceback).toMatch(/manage_packages/)

      const pipCommandFactoryResult = await executor.execute({
        ...request,
        code:
          `commands = __import__("pip._internal.commands", fromlist=["create_command"])\n` +
          `command = commands.create_command("in" + "stall")\n` +
          `command.main(["--help"])`,
        language: 'python'
      })
      expect(pipCommandFactoryResult.status).toBe('failed')
      expect(pipCommandFactoryResult.traceback).toMatch(/manage_packages/)

      const symlinkWriteResult = await executor.execute({
        ...request,
        code: `open("runtime-link/blocked-from-link.txt", "w").write("changed")`,
        language: 'python'
      })
      expect(symlinkWriteResult.status).toBe('failed')
      expect(symlinkWriteResult.traceback).toMatch(/manage_packages/)
      expect(existsSync(join(request.runtimeRoot, 'blocked-from-link.txt'))).toBe(false)

      const truncateResult = await executor.execute({
        ...request,
        code: `import os\n` + `getattr(os, "trun" + "cate")(${JSON.stringify(truncatePath)}, 0)`,
        language: 'python'
      })
      expect(truncateResult.status).toBe('failed')
      expect(truncateResult.traceback).toMatch(/manage_packages/)
      expect(await readFile(truncatePath, 'utf8')).toBe('unchanged')

      const descriptorPath = join(request.runtimeRoot, 'descriptor-mode-python.txt')
      await writeFile(descriptorPath, 'unchanged', 'utf8')
      await chmod(descriptorPath, 0o700)
      const descriptorResult = await executor.execute({
        ...request,
        code:
          `import os\n` +
          `descriptor = os.open(${JSON.stringify(descriptorPath)}, os.O_RDONLY)\n` +
          `try:\n` +
          `    os.fchmod(descriptor, 0o600)\n` +
          `finally:\n` +
          `    os.close(descriptor)`,
        language: 'python'
      })
      expect(descriptorResult.status).toBe('failed')
      expect(descriptorResult.traceback).toMatch(/manage_packages/)
      expect((await stat(descriptorPath)).mode & 0o777).toBe(0o700)

      const posixSpawnPath = join(request.runtimeRoot, 'blocked-from-posix-spawn.txt')
      const posixSpawnResult = await executor.execute({
        ...request,
        code:
          `import os\n` +
          `os.posix_spawn('/bin/sh', ['sh', '-c', ` +
          `'touch "$OPEN_SCIENCE_RUNTIME_DIR/blocked-from-posix-spawn.txt"'], os.environ)`,
        language: 'python'
      })
      expect(posixSpawnResult.status).toBe('failed')
      expect(posixSpawnResult.traceback).toMatch(/manage_packages/)
      expect(existsSync(posixSpawnPath)).toBe(false)
    } finally {
      await executor.shutdown()
    }
  })
})

describe.skipIf(!process.env.OPEN_SCIENCE_TEST_RSCRIPT || !process.env.OPEN_SCIENCE_TEST_R_LIBRARY)(
  'external R personal library integration',
  () => {
    it('loads installed glue through a read-only library grant and replaces the kernel after revocation', async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-external-r-library-'))
      const library = realpathSync(process.env.OPEN_SCIENCE_TEST_R_LIBRARY!)
      const wrap = vi.fn<NotebookProcessSandbox['wrap']>(async (invocation) => ({
        executable: invocation.executable,
        args: invocation.args,
        env: invocation.env,
        annotateStderr: (stderr) => stderr,
        cleanup: async () => ({
          processesTerminated: true,
          networkClosed: true,
          temporaryResourcesRemoved: true
        })
      }))
      const executor = new NotebookKernelExecutor({
        rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
        processSandbox: { wrap }
      })
      const request = {
        ...baseRequest(cwdDir),
        language: 'r' as const,
        sessionId: 'library-session',
        projectId: 'library-project',
        resolvedInterpreter: { command: process.env.OPEN_SCIENCE_TEST_RSCRIPT!, rLibrary: library }
      }
      try {
        const loaded = await executor.execute({
          ...request,
          code: 'library(glue); cat(glue::glue("loaded {1 + 1}"))'
        })
        expect(loaded).toMatchObject({ status: 'completed', stdout: 'loaded 2' })
        const invocation = wrap.mock.calls[0][0]
        expect(invocation.env.R_LIBS_USER).toBe(library)
        expect(invocation.filesystem.readOnlyRoots).toContain(library)
        expect(invocation.filesystem.readWriteRoots).not.toContain(library)
        const oldChild = procFor(executor, 'r')!.child
        const revoked = await executor.execute({
          ...request,
          resolvedInterpreter: { command: request.resolvedInterpreter.command },
          code: 'cat("glue" %in% loadedNamespaces())'
        })
        expect(revoked).toMatchObject({ status: 'completed', stdout: 'FALSE' })
        expect(procFor(executor, 'r')!.child).not.toBe(oldChild)
        expect(wrap.mock.calls[1][0].filesystem.readOnlyRoots).not.toContain(library)
      } finally {
        await executor.shutdown()
      }
    })
  }
)

it.skipIf(process.platform !== 'darwin' || !process.env.OPEN_SCIENCE_TEST_R_ENV)(
  'starts an external Conda R kernel without allowing writes into the interpreter',
  async () => {
    const interpreter = realpathSync(join(process.env.OPEN_SCIENCE_TEST_R_ENV!, 'bin', 'Rscript'))
    const prefix = dirname(dirname(interpreter))
    cwdDir = await mkdtemp(join(tmpdir(), 'os-external-conda-r-'))
    const request = baseRequest(cwdDir)
    const outside = join(cwdDir, 'ungranted.txt')
    await Promise.all([
      mkdir(request.inputRoot),
      mkdir(request.dataRoot, { recursive: true }),
      mkdir(request.runtimeRoot),
      writeFile(outside, 'outside')
    ])
    const owner = new NotebookNetworkSandboxOwner({
      resourceRoot: resolve(
        import.meta.dirname,
        '../../../packages/notebook-network-sandbox/vendor'
      ),
      temporaryRoot: join(cwdDir, 'commands'),
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      getFolderRestrictionEnabled: async () => true,
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const executor = new NotebookKernelExecutor({
      rLoopPath: resolve(import.meta.dirname, '../../../resources/notebook/r_loop.R'),
      processSandbox: owner
    })
    try {
      const result = await executor.execute({
        ...request,
        cwd: request.notebookSessionRoot,
        language: 'r',
        sessionId: 'external-r-session',
        projectId: 'external-r-project',
        resolvedInterpreter: { command: interpreter },
        code: [
          'cat(mean(c(8, 12, 16)), "\\n", sep="")',
          `cat(file.access(${JSON.stringify(join(prefix, 'lib', 'R'))}, mode=2), "\\n", sep="")`,
          `cat(file.access(${JSON.stringify(outside)}, mode=4), "\\n", sep="")`
        ].join('\n')
      })
      expect(result, result.stderr).toMatchObject({ status: 'completed', stdout: '12\n-1\n-1' })
    } finally {
      await executor.shutdown()
      await owner.dispose()
    }
  },
  30_000
)

describe.skipIf(!rExecutable || !rScriptExecutable)('NotebookKernelExecutor (real R loop)', () => {
  it('bounds R output before it crosses the loop protocol', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-output-limit-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code: `cat(strrep("x", ${NOTEBOOK_TEXT_LIMIT_BYTES + 1024}))`,
        language: 'r'
      })
      expect(result.status).toBe('completed')
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(
        NOTEBOOK_TEXT_LIMIT_BYTES
      )
      expect(result.truncated).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  it('keeps the R protocol aligned when user code removes the primary output sink', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-sink-guard-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const guarded = await executor.execute({
        ...request,
        code: '{ base::sink(NULL); sink(NULL); cat("still captured") }',
        language: 'r'
      })
      expect(guarded.status).toBe('completed')
      expect(guarded.stdout).toContain('still captured')

      const next = await executor.execute({ ...request, code: '40 + 2', language: 'r' })
      expect(next.status).toBe('completed')
      expect(next.stdout).toContain('42')
    } finally {
      await executor.shutdown()
    }
  })

  it('retains an R error after stdout fills the normal output budget', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-diagnostic-reserve-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code: `cat(strrep("x", ${NOTEBOOK_TEXT_LIMIT_BYTES + 1024})); stop("diagnostic survives")`,
        language: 'r'
      })
      expect(result.status).toBe('failed')
      expect(result.traceback).toContain('diagnostic survives')
      expect(
        Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.traceback, 'utf8')
      ).toBeLessThanOrEqual(NOTEBOOK_TEXT_LIMIT_BYTES)
      expect(result.truncated).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  // Windows maps SIGINT to process termination, so cancellation cannot keep this namespace.
  it.skipIf(process.platform === 'win32')(
    'cancels a run without clearing the persistent R namespace',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-cancel-'))
      const request = baseRequest(cwdDir)
      await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
      const executor = new NotebookKernelExecutor({
        rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
        platform: 'linux'
      })

      try {
        await expect(
          executor.execute({ ...request, code: 'preserved_after_cancel <- 41', language: 'r' })
        ).resolves.toMatchObject({ status: 'completed' })
        const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams
        const cancellation = new AbortController()
        // Abort in the same turn as the request write so SIGINT can land while the loop is still
        // reading the framed request. Waiting until Sys.sleep starts hides the read-path crash.
        abortOnNextStdinWrite(child, cancellation)
        const run = executor.execute({
          ...request,
          code: 'Sys.sleep(30)',
          language: 'r',
          signal: cancellation.signal
        })

        await expect(run).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
        const next = await executor.execute({
          ...request,
          code: 'cat(preserved_after_cancel + 1)',
          language: 'r'
        })
        expect(next).toMatchObject({ status: 'completed', stdout: '42', traceback: '' })
        expect(procFor(executor, 'r')?.child).toBe(child)
      } finally {
        await executor.shutdown()
      }
    },
    15_000
  )

  it.skipIf(process.platform === 'win32')(
    'does not let user R code poison cancellation interrupt state',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-interrupt-poison-'))
      const request = baseRequest(cwdDir)
      await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
      const executor = new NotebookKernelExecutor({
        rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
        platform: 'linux'
      })

      try {
        await expect(
          executor.execute({
            ...request,
            code:
              'interrupt_during_read <- TRUE; during_read <- TRUE; ' +
              'getwd <- function(...) 1; preserved_after_cancel <- 41',
            language: 'r'
          })
        ).resolves.toMatchObject({ status: 'completed' })
        const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams
        const cancellation = new AbortController()
        abortOnNextStdinWrite(child, cancellation)
        await expect(
          executor.execute({
            ...request,
            code: 'Sys.sleep(30)',
            language: 'r',
            signal: cancellation.signal
          })
        ).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
        const next = await executor.execute({
          ...request,
          code: 'cat(preserved_after_cancel + 1)',
          language: 'r'
        })
        expect(next).toMatchObject({ status: 'completed', stdout: '42', traceback: '' })
        expect(procFor(executor, 'r')?.child).toBe(child)
      } finally {
        await executor.shutdown()
      }
    },
    15_000
  )

  it.skipIf(process.platform === 'win32')(
    'preserves a fully read R request when SIGINT lands before dispatch',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-frame-cancel-'))
      const request = baseRequest(cwdDir)
      await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
      const sourcePath = join(__dirname, '../../../resources/notebook/r_loop.R')
      const loopPath = join(cwdDir, 'r_loop.R')
      const frameDecoded = 'code <- if (n > 0L) rawToChar(acc, multiple = FALSE) else ""'
      const marker = '__OPEN_SCIENCE_R_FRAME_DECODED__'
      const loop = await readFile(sourcePath, 'utf8')
      expect(loop).toContain(frameDecoded)
      await writeFile(
        loopPath,
        loop.replace(
          frameDecoded,
          `${frameDecoded}\n      if (identical(code, "Sys.sleep(30)")) {\n        cat("${marker}\\n")\n        flush(stdout())\n        Sys.sleep(0.5)\n      }`
        )
      )
      const executor = new NotebookKernelExecutor({ rLoopPath: loopPath, platform: 'linux' })

      try {
        await expect(
          executor.execute({ ...request, code: 'preserved_after_cancel <- 41', language: 'r' })
        ).resolves.toMatchObject({ status: 'completed' })
        const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams
        const frameDecodedByR = new Promise<void>((resolve) => {
          const onData = (chunk: Buffer): void => {
            if (!chunk.toString().includes(marker)) return
            child.stdout.off('data', onData)
            resolve()
          }
          child.stdout.on('data', onData)
        })
        const cancellation = new AbortController()
        const run = executor.execute({
          ...request,
          code: 'Sys.sleep(30)',
          language: 'r',
          signal: cancellation.signal
        })

        await frameDecodedByR
        cancellation.abort()
        await expect(run).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
        const next = await executor.execute({
          ...request,
          code: 'cat(preserved_after_cancel + 1)',
          language: 'r'
        })
        expect(next).toMatchObject({ status: 'completed', stdout: '42', traceback: '' })
        expect(procFor(executor, 'r')?.child).toBe(child)
      } finally {
        await executor.shutdown()
      }
    },
    15_000
  )

  it.skipIf(process.platform === 'win32')(
    'preserves the R namespace across an in-eval cancel and 50 dispatch cancels',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-cancel-stress-'))
      const request = baseRequest(cwdDir)
      await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
      const executor = new NotebookKernelExecutor({
        rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
        platform: 'linux'
      })

      try {
        await expect(
          executor.execute({ ...request, code: 'preserved_after_cancel <- 41', language: 'r' })
        ).resolves.toMatchObject({ status: 'completed' })
        const child = procFor(executor, 'r')?.child as ChildProcessWithoutNullStreams

        const inEval = new AbortController()
        const sleeping = executor.execute({
          ...request,
          code: 'Sys.sleep(30)',
          language: 'r',
          signal: inEval.signal
        })
        await vi.waitFor(() => expect(procFor(executor, 'r')?.pending).toBeDefined())
        await new Promise((resolve) => setTimeout(resolve, 150))
        inEval.abort()
        await expect(sleeping).resolves.toMatchObject({ status: 'cancelled', traceback: '' })

        for (let i = 0; i < 50; i++) {
          const cancellation = new AbortController()
          abortOnNextStdinWrite(child, cancellation)
          const result = await executor.execute({
            ...request,
            code: 'Sys.sleep(1)',
            language: 'r',
            signal: cancellation.signal
          })
          expect(result, `dispatch cancellation ${i + 1}`).toMatchObject({
            status: 'cancelled',
            traceback: ''
          })
        }

        const next = await executor.execute({
          ...request,
          code: 'cat(preserved_after_cancel + 1)',
          language: 'r'
        })
        expect(next).toMatchObject({ status: 'completed', stdout: '42', traceback: '' })
        expect(procFor(executor, 'r')?.child).toBe(child)
      } finally {
        await executor.shutdown()
      }
    },
    60_000
  )

  it('does not preload optional plotting packages for non-plotting cells', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-lazy-graphics-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })
    try {
      await expect(
        executor.execute({ ...request, code: 'cat("ragg" %in% loadedNamespaces())', language: 'r' })
      ).resolves.toMatchObject({ status: 'completed', stdout: 'FALSE' })
    } finally {
      await executor.shutdown()
    }
  })

  it.each([
    {
      name: 'base graphics through a PNG device',
      fileName: 'base-only.png',
      code: (path: string) =>
        'if (!isTRUE(capabilities("png"))) stop("png unavailable"); ' +
        `grDevices::png(${JSON.stringify(path)}); graphics::plot(1:3); grDevices::dev.off()`,
      unavailable: /png unavailable/u,
      verifySignature: (bytes: Buffer) => expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG')
    },
    {
      name: 'ggplot2 through ggsave to TIFF',
      fileName: 'ggsave-only.tiff',
      code: (path: string) =>
        'if (!requireNamespace("ggplot2", quietly = TRUE)) stop("ggplot2 unavailable"); ' +
        'if (!isTRUE(capabilities("tiff"))) stop("tiff unavailable"); ' +
        'p <- ggplot2::ggplot(data.frame(x = 1:3, y = 1:3), ggplot2::aes(x, y)) + ' +
        'ggplot2::geom_point(); ' +
        `ggplot2::ggsave(${JSON.stringify(path)}, plot = p, device = "tiff")`,
      unavailable: /ggplot2 unavailable|tiff unavailable/u,
      verifySignature: (bytes: Buffer) =>
        expect(bytes.subarray(0, 2).toString('ascii')).toMatch(/^(II|MM)$/u)
    },
    {
      name: 'ragg through a TIFF device',
      fileName: 'ragg-only.tiff',
      code: (path: string) =>
        'if (!requireNamespace("ragg", quietly = TRUE)) stop("ragg unavailable"); ' +
        `ragg::agg_tiff(${JSON.stringify(path)}); graphics::plot(1:3); grDevices::dev.off()`,
      unavailable: /ragg unavailable/u,
      verifySignature: (bytes: Buffer) =>
        expect(bytes.subarray(0, 2).toString('ascii')).toMatch(/^(II|MM)$/u)
    },
    {
      name: 'grid graphics through a PDF device',
      fileName: 'grid-only.pdf',
      code: (path: string) =>
        `grDevices::pdf(${JSON.stringify(path)}); ` +
        'grid::grid.newpage(); grid::grid.rect(); grDevices::dev.off()',
      unavailable: undefined,
      verifySignature: (bytes: Buffer) =>
        expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    },
    {
      name: 'lattice through a PNG device',
      fileName: 'lattice-only.png',
      code: (path: string) =>
        'if (!requireNamespace("lattice", quietly = TRUE)) stop("lattice unavailable"); ' +
        'if (!isTRUE(capabilities("png"))) stop("png unavailable"); ' +
        'p <- lattice::xyplot(y ~ x, data = data.frame(x = 1:3, y = 1:3)); ' +
        `grDevices::png(${JSON.stringify(path)}, width = 800, height = 600); ` +
        'print(p); grDevices::dev.off()',
      unavailable: /lattice unavailable|png unavailable/u,
      verifySignature: (bytes: Buffer) => expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG')
    }
  ])('records $name as a working file and captured PNG', async (savedCase) => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-saved-image-'))
    const request = baseRequest(cwdDir)
    await mkdir(request.dataRoot, { recursive: true })
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const savedPath = join(request.dataRoot, savedCase.fileName)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code: savedCase.code(savedPath),
        language: 'r'
      })

      if (savedCase.unavailable?.test(result.traceback)) return

      expect(result.status).toBe('completed')
      expect(
        result.outputs.filter(
          (output) => output.type === 'display' && typeof output.data['image/png'] === 'string'
        )
      ).toHaveLength(1)
      expect(result.workingFiles).toEqual([
        expect.objectContaining({
          path: savedPath,
          relativePath: `data/${savedCase.fileName}`,
          size: expect.any(Number)
        })
      ])
      savedCase.verifySignature(await readFile(savedPath))
    } finally {
      await executor.shutdown()
    }
  })

  it('records and captures every saved image when one R run mixes graphics systems', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-mixed-saved-images-'))
    const request = baseRequest(cwdDir)
    await mkdir(request.dataRoot, { recursive: true })
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const paths = {
      base: join(request.dataRoot, '01-base.png'),
      ggplot: join(request.dataRoot, '02-ggplot.tiff'),
      grid: join(request.dataRoot, '03-grid.pdf'),
      lattice: join(request.dataRoot, '04-lattice.png')
    }
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code: [
          'if (!requireNamespace("ggplot2", quietly = TRUE)) stop("ggplot2 unavailable")',
          'if (!requireNamespace("lattice", quietly = TRUE)) stop("lattice unavailable")',
          'if (!isTRUE(capabilities("png"))) stop("png unavailable")',
          'if (!isTRUE(capabilities("tiff"))) stop("tiff unavailable")',
          `grDevices::png(${JSON.stringify(paths.base)}); graphics::plot(1:3); grDevices::dev.off()`,
          'gg <- ggplot2::ggplot(data.frame(x = 1:3, y = 1:3), ggplot2::aes(x, y)) + ggplot2::geom_point()',
          `ggplot2::ggsave(${JSON.stringify(paths.ggplot)}, plot = gg, device = "tiff")`,
          `grDevices::pdf(${JSON.stringify(paths.grid)}); grid::grid.newpage(); grid::grid.circle(); grDevices::dev.off()`,
          'trellis <- lattice::xyplot(y ~ x, data = data.frame(x = 1:3, y = 1:3))',
          `grDevices::png(${JSON.stringify(paths.lattice)}, width = 800, height = 600); print(trellis); grDevices::dev.off()`
        ].join('; '),
        language: 'r'
      })

      if (
        /ggplot2 unavailable|lattice unavailable|png unavailable|tiff unavailable/u.test(
          result.traceback
        )
      ) {
        return
      }

      const workingFiles = result.workingFiles ?? []
      expect(result.status).toBe('completed')
      expect(
        result.outputs.filter(
          (output) => output.type === 'display' && typeof output.data['image/png'] === 'string'
        )
      ).toHaveLength(4)
      expect(workingFiles).toHaveLength(4)
      expect(workingFiles.map((file) => file.path)).toEqual(
        expect.arrayContaining(Object.values(paths))
      )
      expect(workingFiles.every((file) => (file.size ?? 0) > 0)).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  it('rejects a package installer even when the main-process guard is bypassed', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-package-guard-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const echoResult = await executor.execute({
        ...request,
        code: 'output <- system2("echo", "pip install pandas", stdout=TRUE); cat(output)',
        language: 'r'
      })
      expect(echoResult.status).toBe('completed')
      expect(echoResult.stdout).toContain('pip install pandas')

      const result = await executor.execute({
        ...request,
        code: 'utils::install.packages("dplyr")',
        language: 'r'
      })

      expect(result.status).toBe('failed')
      expect(result.traceback).toMatch(/manage_packages/)
    } finally {
      await executor.shutdown()
    }
  })

  it('keeps installer aliases blocked after user code shadows the policy helper names', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-package-alias-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const shadow = await executor.execute({
        ...request,
        code:
          'package_mutation_call_name <- function(expr) NULL; ' +
          'is_package_mutation_name <- function(name) FALSE',
        language: 'r'
      })
      expect(shadow.status).toBe('completed')

      const alias = await executor.execute({
        ...request,
        code: 'installer <- utils::install.packages',
        language: 'r'
      })
      expect(alias.status).toBe('failed')
      expect(alias.traceback).toMatch(/manage_packages/)
    } finally {
      await executor.shutdown()
    }
  })

  it('blocks a dynamically assembled lookup of the canonical R installer', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-package-dynamic-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code:
          'installer <- get(paste0("install", ".packages"), envir=asNamespace("utils")); ' +
          'installer("dplyr")',
        language: 'r'
      })
      expect(result.status).toBe('failed')
      expect(result.traceback).toMatch(/manage_packages/)
    } finally {
      await executor.shutdown()
    }
  })

  it('blocks the internal R system primitive from bypassing the persistent process guard', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-internal-system-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const blockedPath = join(request.runtimeRoot, 'blocked-internal-system.txt')
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code:
          `target <- ${JSON.stringify(blockedPath)}; ` +
          'command <- paste("touch", shQuote(target)); ' +
          '.Internal(system(command, FALSE, 0L, TRUE))',
        language: 'r'
      })

      expect(result.status).toBe('failed')
      expect(result.traceback).toMatch(/manage_packages/)
      expect(existsSync(blockedPath)).toBe(false)

      const descriptorPath = join(request.runtimeRoot, 'descriptor-mode-r.txt')
      await writeFile(descriptorPath, 'unchanged', 'utf8')
      await chmod(descriptorPath, 0o700)
      const descriptorResult = await executor.execute({
        ...request,
        code: `Sys.chmod(${JSON.stringify(descriptorPath)}, mode="0600")`,
        language: 'r'
      })
      expect(descriptorResult.status).toBe('failed')
      expect(descriptorResult.traceback).toMatch(/manage_packages/)
      expect((await stat(descriptorPath)).mode & 0o777).toBe(0o700)
    } finally {
      await executor.shutdown()
    }
  })

  it('blocks managed-runtime writes routed through a temporary R variable', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-runtime-guard-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const blockedPath = join(request.runtimeRoot, 'blocked-r.txt')
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const result = await executor.execute({
        ...request,
        code:
          'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-r.txt"); ' +
          'writeLines("changed", target)',
        language: 'r'
      })
      expect(result.status).toBe('failed')
      expect(result.traceback).toMatch(/manage_packages/)
      expect(existsSync(blockedPath)).toBe(false)

      const childPath = join(request.runtimeRoot, 'blocked-r-child.txt')
      const childResult = await executor.execute({
        ...request,
        code:
          'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-r-child.txt"); ' +
          'system(paste("touch", shQuote(target)))',
        language: 'r'
      })
      expect(childResult.status).toBe('failed')
      expect(childResult.traceback).toMatch(/manage_packages/)
      expect(existsSync(childPath)).toBe(false)

      const packageCommandResult = await executor.execute({
        ...request,
        code:
          'installer <- paste0("p", "ip"); operation <- paste0("in", "stall"); ' +
          'system2(installer, c(operation, "dplyr"))',
        language: 'r'
      })
      expect(packageCommandResult.status).toBe('failed')
      expect(packageCommandResult.traceback).toMatch(/manage_packages/)
    } finally {
      await executor.shutdown()
    }
  })

  it('blocks additional base R write and process APIs from reaching the managed runtime', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-r-loop-runtime-apis-'))
    const request = baseRequest(cwdDir)
    await stubEnvR(request.runtimeRoot, DEFAULT_R_ENV)
    const sourcePath = join(cwdDir, 'source.txt')
    await writeFile(sourcePath, 'source', 'utf8')
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R'),
      platform: 'linux'
    })

    try {
      const cases = [
        {
          name: 'file.append',
          path: join(request.runtimeRoot, 'blocked-file-append.txt'),
          code:
            'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-file-append.txt"); ' +
            `file.append(target, ${JSON.stringify(sourcePath)})`
        },
        {
          name: 'file.copy',
          path: join(request.runtimeRoot, 'blocked-file-copy.txt'),
          code:
            'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-file-copy.txt"); ' +
            `file.copy(${JSON.stringify(sourcePath)}, target, overwrite=TRUE)`
        },
        {
          name: 'download.file',
          path: join(request.runtimeRoot, 'blocked-download.txt'),
          code:
            'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-download.txt"); ' +
            'download.file("https://example.invalid/report", target)'
        },
        {
          name: 'fifo',
          path: join(request.runtimeRoot, 'blocked-fifo'),
          code:
            'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-fifo"); ' +
            'fifo(target, open="w", blocking=FALSE)'
        },
        {
          name: 'pipe',
          path: join(request.runtimeRoot, 'blocked-pipe.txt'),
          code:
            'target <- file.path(Sys.getenv("OPEN_SCIENCE_RUNTIME_DIR"), "blocked-pipe.txt"); ' +
            'pipe(paste("touch", shQuote(target)), open="r")'
        }
      ]

      for (const testCase of cases) {
        const result = await executor.execute({ ...request, code: testCase.code, language: 'r' })
        expect(result.status, testCase.name).toBe('failed')
        expect(result.traceback, testCase.name).toMatch(/manage_packages/)
        expect(existsSync(testCase.path), testCase.name).toBe(false)
      }
    } finally {
      await executor.shutdown()
    }
  })
})

gate('NotebookKernelExecutor idle-timeout shutdown', () => {
  it('drops an idle proc when the idle timer fires, and respawns fresh on the next execute', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-idle-')
    const h = makeTimerHarness()
    const idleShutdowns: string[] = []
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      idleTimeoutMs: 1_000,
      scheduleIdleTimer: h.schedule,
      cancelIdleTimer: h.cancel,
      onIdleShutdown: (kind) => idleShutdowns.push(kind)
    })
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child as ChildProcessWithoutNullStreams
      // The proc went idle after the request completed: exactly one idle timer is now armed.
      expect(h.timers.size).toBe(1)

      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      h.fireOldest() // simulate the idle window elapsing
      await exited

      expect(procFor(executor, 'python')).toBeUndefined() // dropped from the map
      expect(idleShutdowns).toEqual(['python'])

      // The next execute lazily respawns a brand-new process (namespace cleared).
      const next = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(next.status).toBe('completed')
      const respawned = procFor(executor, 'python')?.child
      expect(respawned).toBeDefined()
      expect(respawned).not.toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('disarms the idle timer at the start of the next request, so it can never fire mid-request', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-idle-disarm-')
    const h = makeTimerHarness()
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      idleTimeoutMs: 1_000,
      scheduleIdleTimer: h.schedule,
      cancelIdleTimer: h.cancel
    })
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      expect(h.timers.size).toBe(1) // armed once idle after the first request

      // ensureProc()/execute() disarm the timer synchronously before the first await, so it is gone
      // the instant the next request starts -- well before the (slow, real) loop round-trip settles.
      const pending = executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(h.timers.size).toBe(0)

      const result = await pending
      expect(result.status).toBe('completed')
      expect(h.timers.size).toBe(1) // re-armed once idle again
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('never idle-shuts-down a proc that is mid-request when the timer fires', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-idle-inflight-')
    const h = makeTimerHarness()
    const idleShutdowns: string[] = []
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      idleTimeoutMs: 1_000,
      scheduleIdleTimer: h.schedule,
      cancelIdleTimer: h.cancel,
      onIdleShutdown: (kind) => idleShutdowns.push(kind)
    })
    const internals = executor as unknown as {
      procs: Map<string, { pending?: unknown }>
      handleIdleTimeout: (proc: unknown) => void
    }
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      const child = procFor(executor, 'python')?.child

      // __SLEEP__ blocks the child for real, so proc.pending is deterministically still set while we
      // inspect it -- no race against how fast a real response could come back over the pipe.
      const runPromise = executor.execute({
        ...baseRequest(cwdDir),
        code: '__SLEEP__',
        timeoutMs: 300
      })
      await vi.waitFor(
        () => expect(internals.procs.get(procKeyFor('python'))?.pending).toBeDefined(),
        { timeout: 1_000, interval: 10 }
      )
      const proc = internals.procs.get(procKeyFor('python'))

      // Directly invoke the idle-fire handler as if a stale timer raced past the disarm point:
      // handleIdleTimeout's own `pending` guard must refuse to drop a proc that is mid-request.
      internals.handleIdleTimeout(proc)

      expect(idleShutdowns).toEqual([])
      expect(procFor(executor, 'python')?.child).toBe(child)

      await runPromise
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('arms NO idle timer by default, so the kernel namespace persists across a pause', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-idle-off-')
    const h = makeTimerHarness()
    // No idleTimeoutMs and no OPEN_SCIENCE_KERNEL_IDLE_MS → idle reclaim is disabled (the default).
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      scheduleIdleTimer: h.schedule,
      cancelIdleTimer: h.cancel
    })
    try {
      const first = await executor.execute({ ...baseRequest(cwdDir), code: 'warm' })
      expect(first.status).toBe('completed')
      // Idle after the request, but with idle reclaim off no timer is armed and the proc stays alive.
      expect(h.timers.size).toBe(0)
      const child = procFor(executor, 'python')?.child
      expect(child).toBeDefined()
      // The next cell reuses the SAME process (namespace intact) rather than a fresh respawn — even a
      // fired timer couldn't drop it, because none was ever scheduled.
      const second = await executor.execute({ ...baseRequest(cwdDir), code: 'again' })
      expect(second.status).toBe('completed')
      expect(procFor(executor, 'python')?.child).toBe(child)
    } finally {
      await executor.shutdown()
    }
  }, 15_000)
})

// -- Named environments: per-(kind, env) process keying. --------------------------------------------

gate('NotebookKernelExecutor named environments', () => {
  it('routes an omitted environment to the default env key (backward compat)', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-default-env-')
    const executor = makeExecutor()
    try {
      await executor.execute({ ...baseRequest(cwdDir), code: 'x' })
      const internals = executor as unknown as { procs: Map<string, ProcStateLike> }
      // The default python run keys under `python:default-python`, not the bare kind.
      expect(internals.procs.has(procKeyFor('python'))).toBe(true)
      expect(procFor(executor, 'python')?.env).toBe(DEFAULT_PY_ENV)
    } finally {
      await executor.shutdown()
    }
  })

  it('keeps a named env and the default env as two coexisting procs with independent idle timers', async () => {
    cwdDir = await makeDefaultEnvCwd('os-kernel-coexist-')
    const req = baseRequest(cwdDir)
    await stubEnvPython(req.runtimeRoot, 'my-analysis')
    const h = makeTimerHarness()
    const idleShutdowns: Array<[string, string]> = []
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      idleTimeoutMs: 1_000,
      scheduleIdleTimer: h.schedule,
      cancelIdleTimer: h.cancel,
      onIdleShutdown: (kind, env) => idleShutdowns.push([kind, env])
    })
    try {
      await executor.execute({ ...req, code: 'a' }) // default-python
      await executor.execute({ ...req, code: 'b', environment: 'my-analysis' }) // named env

      const def = procFor(executor, 'python')
      const named = procFor(executor, 'python', 'my-analysis')
      expect(def).toBeDefined()
      expect(named).toBeDefined()
      // Two distinct processes/namespaces coexist in the map.
      expect(def?.child).not.toBe(named?.child)
      const internals = executor as unknown as { procs: Map<string, ProcStateLike> }
      expect(internals.procs.size).toBe(2)
      // Each idle proc armed its own timer, dropped independently.
      expect(h.timers.size).toBe(2)

      h.fireOldest() // default-python idle window elapses first (armed first)
      h.fireOldest() // named env idle window elapses next
      expect(idleShutdowns).toEqual([
        ['python', DEFAULT_PY_ENV],
        ['python', 'my-analysis']
      ])
      expect(procFor(executor, 'python')).toBeUndefined()
      expect(procFor(executor, 'python', 'my-analysis')).toBeUndefined()
    } finally {
      await executor.shutdown()
    }
  }, 15_000)

  it('fires onTerminated with the resolved env when a named-env loop crashes', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-named-term-'))
    const req = baseRequest(cwdDir)
    await stubEnvPython(req.runtimeRoot, 'my-analysis')
    const terminated: Array<[string, string]> = []
    const executor = new NotebookKernelExecutor({
      pythonBin: python3,
      pythonLoopPath: FIXTURE,
      platform: 'linux',
      onTerminated: (kind, env) => terminated.push([kind, env])
    })
    await executor.execute({ ...req, code: 'warm', environment: 'my-analysis' })
    const child = procFor(executor, 'python', 'my-analysis')
      ?.child as ChildProcessWithoutNullStreams

    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill('SIGKILL')
    await exited

    expect(terminated).toEqual([['python', 'my-analysis']])
    expect(procFor(executor, 'python', 'my-analysis')).toBeUndefined()
    await executor.shutdown()
  }, 15_000)
})

// -- Spawn env: no spawn, no python3 required; exercises the private env builder directly. -----------

type BuildEnvFn = (
  kind: 'python' | 'r' | 'repl',
  request: ReturnType<typeof baseRequest> & {
    code: string
    mcpRpcEndpoint?: string
    mcpRpcSocketPath?: string
    mcpRpcToken?: string
  },
  figuresDir: string
) => NodeJS.ProcessEnv

describe('NotebookKernelExecutor spawn env', () => {
  beforeEach(async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-spawn-env-'))
    // Direct buildEnv calls bypass spawnLoop, which prepares the runtime/cache parents before
    // the Windows REPL prepares its shared npm prefix. Keep the same real filesystem boundary.
    prepareNotebookWorkloadCache(baseRequest(cwdDir).runtimeRoot)
  })

  it('grants the complete macOS app bundle to the Electron-backed repl kernel', () => {
    const executable = '/Applications/Open-Science.app/Contents/MacOS/Open-Science'

    expect(kernelExecutableReadRoot(executable, 'repl', 'darwin')).toBe(
      '/Applications/Open-Science.app'
    )
    expect(kernelExecutableReadRoot(executable, 'python', 'darwin')).toBe(
      '/Applications/Open-Science.app/Contents/MacOS'
    )
  })

  it('injects OPEN_SCIENCE_HANDOFF_DIR under the notebook session root for every kernel language', () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    const request = { ...baseRequest(cwdDir!), code: 'x' }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)

    const expected = join(request.notebookSessionRoot, 'handoff')
    expect(buildEnv('python', request, '/tmp/figs').OPEN_SCIENCE_HANDOFF_DIR).toBe(expected)
    expect(buildEnv('r', request, '/tmp/figs').OPEN_SCIENCE_HANDOFF_DIR).toBe(expected)
    expect(buildEnv('repl', request, '/tmp/figs').OPEN_SCIENCE_HANDOFF_DIR).toBe(expected)
  })

  it('projects cache-only Data Storage paths for every kernel language', () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    const request = { ...baseRequest(cwdDir!), code: 'x' }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)
    const cacheRoot = join(request.runtimeRoot, 'cache', 'notebook')

    for (const kind of ['python', 'r', 'repl'] as const) {
      expect(buildEnv(kind, request, '/tmp/figs')).toMatchObject({
        OPEN_SCIENCE_NOTEBOOK_CACHE_DIR: cacheRoot,
        PIP_CACHE_DIR: join(cacheRoot, 'pip'),
        UV_CACHE_DIR: join(cacheRoot, 'uv'),
        HF_HUB_CACHE: join(cacheRoot, 'huggingface', 'hub'),
        HF_XET_CACHE: join(cacheRoot, 'huggingface', 'xet'),
        HF_ASSETS_CACHE: join(cacheRoot, 'huggingface', 'assets'),
        TORCH_HOME: join(cacheRoot, 'torch')
      })
    }
  })

  it('gives non-Linux repl kernels ELECTRON_RUN_AS_NODE plus the connector RPC endpoint/token', () => {
    const executor = new NotebookKernelExecutor({
      replLoopPath: '/tmp/repl_loop.js',
      platform: 'win32'
    })
    const request = {
      ...baseRequest(cwdDir!),
      code: 'x',
      mcpRpcEndpoint: 'http://127.0.0.1:9/x',
      mcpRpcSocketPath: '\\\\.\\pipe\\open-science-notebook',
      mcpRpcToken: 'tok'
    }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)

    const replEnv = buildEnv('repl', request, '/tmp/figs')
    expect(replEnv.ELECTRON_RUN_AS_NODE).toBe(process.versions.electron ? '1' : undefined)
    expect(replEnv.OPEN_SCIENCE_MCP_RPC_ENDPOINT).toBe('http://127.0.0.1:9/x')
    expect(replEnv.OPEN_SCIENCE_MCP_RPC_SOCKET_PATH).toBe('\\\\.\\pipe\\open-science-notebook')
    expect(replEnv.OPEN_SCIENCE_MCP_RPC_TOKEN).toBe('tok')
  })

  it('routes the Linux repl RPC token through inherited fd 3 instead of the environment', () => {
    const executor = new NotebookKernelExecutor({
      replLoopPath: '/tmp/repl_loop.js',
      platform: 'linux'
    })
    const request = {
      ...baseRequest(cwdDir!),
      code: 'x',
      mcpRpcEndpoint: 'http://127.0.0.1:9/x',
      mcpRpcToken: 'tok'
    }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)

    const replEnv = buildEnv('repl', request, '/tmp/figs')
    expect(replEnv.OPEN_SCIENCE_MCP_RPC_TOKEN).toBeUndefined()
    expect(replEnv.OPEN_SCIENCE_MCP_RPC_TOKEN_FD).toBe('3')
  })

  it('withholds the connector RPC env from python/r data kernels (host.mcp is repl-only)', () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    const request = {
      ...baseRequest(cwdDir!),
      code: 'x',
      mcpRpcEndpoint: 'http://127.0.0.1:9/x',
      mcpRpcSocketPath: '\\\\.\\pipe\\open-science-notebook',
      mcpRpcToken: 'tok'
    }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)

    for (const kind of ['python', 'r'] as const) {
      const env = buildEnv(kind, request, '/tmp/figs')
      // Defense-in-depth: even if a data request carried the RPC connection, the data kernel never
      // receives it, so python/r have no outbound connector (host.mcp) access.
      expect(env.OPEN_SCIENCE_MCP_RPC_ENDPOINT).toBeUndefined()
      expect(env.OPEN_SCIENCE_MCP_RPC_SOCKET_PATH).toBeUndefined()
      expect(env.OPEN_SCIENCE_MCP_RPC_TOKEN).toBeUndefined()
      // Only the repl kernel runs the app binary as plain Node.
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    }
  })

  it('activates the complete Windows conda PATH before spawning a named managed R kernel', () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE, platform: 'win32' })
    const request = {
      ...baseRequest(cwdDir!),
      code: 'x',
      environment: 'r-stats'
    }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)
    const prefix = envPrefix(request.runtimeRoot, 'r-stats')

    expect(buildEnv('r', request, '/tmp/figs').PATH?.split(';').slice(0, 6)).toEqual([
      win32.normalize(prefix),
      win32.join(prefix, 'Library', 'mingw-w64', 'bin'),
      win32.join(prefix, 'Library', 'usr', 'bin'),
      win32.join(prefix, 'Library', 'bin'),
      win32.join(prefix, 'Scripts'),
      win32.join(prefix, 'bin')
    ])
  })

  it('does not contaminate an external Windows R interpreter with managed conda DLL paths', () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE, platform: 'win32' })
    const request = {
      ...baseRequest(cwdDir!),
      code: 'x',
      resolvedInterpreter: { command: 'C:\\ExternalR\\bin\\Rscript.exe' }
    }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)
    const env = buildEnv('r', request, '/tmp/figs')

    expect(env.OPEN_SCIENCE_R_ENV_PREFIX).toBeUndefined()
    expect(env.PATH).toBe(process.env.PATH)
  })

  it.each(['win32', 'darwin', 'linux'] as const)(
    'exposes the authorized personal library only to the external R kernel on %s',
    (platform) => {
      const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE, platform })
      const request = {
        ...baseRequest(cwdDir!),
        code: 'x',
        resolvedInterpreter: { command: '/external/Rscript', rLibrary: '/personal/library' }
      }
      const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)
      vi.stubEnv('R_LIBS_USER', '/unrelated/host-library')
      try {
        expect(buildEnv('r', request, '/tmp/figs').R_LIBS_USER).toBe('/personal/library')
        expect(buildEnv('python', request, '/tmp/figs').R_LIBS_USER).toBeUndefined()
        expect(buildEnv('repl', request, '/tmp/figs').R_LIBS_USER).toBeUndefined()
      } finally {
        vi.unstubAllEnvs()
      }
    }
  )

  it('activates an external Windows conda R interpreter with its own DLL paths', () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE, platform: 'win32' })
    const prefix = 'C:\\Users\\HM\\miniforge3\\envs\\analysis'
    const request = {
      ...baseRequest(cwdDir!),
      code: 'x',
      resolvedInterpreter: {
        command: `${prefix}\\Lib\\R\\bin\\Rscript.exe`,
        condaPrefix: prefix
      }
    }
    const buildEnv = (executor as unknown as { buildEnv: BuildEnvFn }).buildEnv.bind(executor)
    const env = buildEnv('r', request, '/tmp/figs')

    expect(env.OPEN_SCIENCE_R_ENV_PREFIX).toBe(prefix)
    expect(env.PATH?.split(';').slice(0, 6)).toEqual([
      win32.normalize(prefix),
      win32.join(prefix, 'Library', 'mingw-w64', 'bin'),
      win32.join(prefix, 'Library', 'usr', 'bin'),
      win32.join(prefix, 'Library', 'bin'),
      win32.join(prefix, 'Scripts'),
      win32.join(prefix, 'bin')
    ])
  })
})

// -- shutdown() reaped guarantee vs. in-flight teardowns (the Windows update-install gate). ----------

type PendingTeardownsInternals = {
  pendingTeardowns: Map<
    object,
    { completion: Promise<{ reaped: boolean }>; retry: () => Promise<{ reaped: boolean }> }
  >
}

describe('NotebookKernelExecutor shutdown reaping', () => {
  it('allows restart while retaining an earlier unreaped process tree for shutdown', async () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    const internals = executor as unknown as PendingTeardownsInternals
    internals.pendingTeardowns.set(
      {},
      {
        completion: Promise.resolve({ reaped: false }),
        retry: async () => ({ reaped: false })
      }
    )

    await expect(executor.restart()).resolves.toBeUndefined()
    await expect(executor.shutdown()).resolves.toEqual({ reaped: false })
  })

  it('awaits an outstanding pending teardown and reports reaped:false while its tree is still dying', async () => {
    // A hard-timeout/idle drop moved its tree kill into pendingTeardowns and removed the proc from the
    // map, so shutdown()'s per-proc loop never sees it. shutdown() must still await that teardown: the
    // update-install gate relies on reaped:true meaning EVERY interpreter file handle was released.
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    const internals = executor as unknown as PendingTeardownsInternals

    let settle!: (result: { reaped: boolean }) => void
    const teardown = new Promise<{ reaped: boolean }>((resolve) => {
      settle = resolve
    })
    internals.pendingTeardowns.set(
      {},
      {
        completion: teardown,
        retry: () => teardown
      }
    )

    // shutdown() must not resolve while the old tree is still being reaped.
    let resolved = false
    const shutdownPromise = executor.shutdown().then((result) => {
      resolved = true
      return result
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(resolved).toBe(false)

    // The old tree could not be cleanly reaped (a lingering handle): shutdown must report reaped:false.
    settle({ reaped: false })
    const result = await shutdownPromise
    expect(resolved).toBe(true)
    expect(result.reaped).toBe(false)
  })

  it('reports reaped:true only once every pending teardown reaped its whole tree', async () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    const internals = executor as unknown as PendingTeardownsInternals
    internals.pendingTeardowns.set(
      {},
      {
        completion: Promise.resolve({ reaped: true }),
        retry: async () => ({ reaped: true })
      }
    )

    const result = await executor.shutdown()
    expect(result.reaped).toBe(true)
  })
})

// -- Repl kind end-to-end against the real repl_loop.js under the test's node (process.execPath). ----

const REPL_LOOP = join(__dirname, '../../../resources/notebook/repl_loop.js')

const delayedSandboxCleanup = (
  options: { executable?: string; args?: string[] } = {}
): {
  processSandbox: NotebookProcessSandbox
  cleanup: ReturnType<typeof vi.fn>
  release: () => void
} => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const cleanup = vi.fn(async (_reason, processOutcome: { processesTerminated: boolean }) => {
    await gate
    return {
      processesTerminated: processOutcome.processesTerminated,
      networkClosed: true,
      temporaryResourcesRemoved: true
    }
  })
  return {
    processSandbox: {
      wrap: vi.fn(async (invocation) => ({
        executable: options.executable ?? invocation.executable,
        args: options.args ?? invocation.args,
        env: invocation.env,
        annotateStderr: (stderr: string) => stderr,
        cleanup
      }))
    },
    cleanup,
    release
  }
}

describe('NotebookKernelExecutor repl kind (real repl_loop.js)', () => {
  it('executes standard Windows REPL without resolving or downloading a protected runtime', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-standard-repl-'))
    const resolver = vi
      .spyOn(windowsNotebookRuntime, 'resolveWindowsNotebookRuntime')
      .mockImplementation(() => {
        throw new Error('Protected runtime must not be used in standard mode')
      })
    resolver.mockClear()
    const resolveWindowsRuntime = vi.fn(async () => null)
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      platform: 'win32',
      processSandbox: {
        resolveWindowsRuntime,
        wrap: async (invocation) => ({
          ...invocation,
          annotateStderr: (stderr) => stderr,
          cleanup: async (_reason, outcome) => ({
            processesTerminated: outcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
        })
      }
    })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        sessionId: 'fixture-session',
        projectId: 'fixture-project',
        kind: 'repl',
        code: 'console.log("STANDARD_READY")'
      })
      expect(result, JSON.stringify(result)).toMatchObject({
        status: 'completed',
        stdout: expect.stringContaining('STANDARD_READY')
      })
      expect(resolveWindowsRuntime).toHaveBeenCalledOnce()
      expect(resolver).not.toHaveBeenCalled()
    } finally {
      await executor.shutdown()
      resolver.mockRestore()
    }
  }, 15_000)
  it('retains original exit cleanup proof when recovery admits a successor during the retry delay', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-exit-retry-epoch-'))
    let proofAvailable = false
    let releaseDelay: (() => void) | undefined
    const schedule = globalThis.setTimeout
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay: number | undefined,
      ...args: unknown[]
    ) => {
      if (delay === 100 && !releaseDelay) {
        releaseDelay = () => callback(...args)
        return schedule(() => {}, 0)
      }
      return schedule(callback, delay, ...args)
    }) as typeof setTimeout)
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      platform: 'win32',
      terminateTree: async (child) => {
        await terminateProcessTree(child)
        return { reaped: false }
      },
      processSandbox: {
        wrap: async (invocation) => ({
          ...invocation,
          confirmProcessTreeTermination: async () => proofAvailable,
          annotateStderr: (stderr) => stderr,
          cleanup: async (_reason, outcome) => ({
            processesTerminated: outcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
        })
      }
    })
    const request = {
      ...baseRequest(cwdDir),
      kind: 'repl' as const,
      sessionId: 'retry-session',
      projectId: 'retry-project'
    }
    const original = executor.execute({ ...request, code: 'process.exit(23)' }).then(
      (result) => result,
      (error: unknown) => error
    )
    try {
      // The gate is installed only after the real child starts and exits. Allow cold Windows
      // process startup under concurrent suite load without changing the controlled retry delay.
      await vi.waitFor(() => expect(releaseDelay).toBeDefined(), { timeout: 10_000 })
      proofAvailable = true
      await expect(executor.restart()).resolves.toBeUndefined()
      await expect(
        executor.execute({
          ...request,
          code: 'globalThis.successorNonce = 2919; console.log(successorNonce)'
        })
      ).resolves.toMatchObject({ status: 'completed', stdout: expect.stringContaining('2919') })
      releaseDelay!()
      await expect(original).resolves.toMatchObject({
        status: 'failed',
        recovery: { kernel: { exitCode: 23 }, retryAfter: 'runtime-ready' }
      })
      await expect(
        executor.execute({ ...request, code: 'console.log(successorNonce)' })
      ).resolves.toMatchObject({ status: 'completed', stdout: expect.stringContaining('2919') })
    } finally {
      proofAvailable = true
      releaseDelay?.()
      timer.mockRestore()
      await original
      await executor.shutdown()
    }
  })

  it.skipIf(process.platform === 'win32').each(['execute', 'restart', 'shutdown'] as const)(
    'retries an unconfirmed OS teardown through %s without a native helper',
    async (recovery) => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-os-proof-retry-'))
      let proofAvailable = false
      const terminateTree = vi.fn<typeof terminateProcessTree>(async () => ({
        reaped: proofAvailable
      }))
      const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, terminateTree })
      const request = { ...baseRequest(cwdDir), kind: 'repl' as const }
      try {
        await expect(
          executor.execute({ ...request, code: 'process.exit(7)' })
        ).resolves.toMatchObject({
          status: 'failed',
          recovery: { execution: 'may-have-run', retryAfter: 'runtime-ready' }
        })
        await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledTimes(3))
        proofAvailable = true
        if (recovery === 'restart') await expect(executor.restart()).resolves.toBeUndefined()
        if (recovery === 'shutdown')
          await expect(executor.shutdown()).resolves.toEqual({ reaped: true })
        if (recovery === 'execute') {
          await expect(executor.execute({ ...request, code: 'return 42' })).resolves.toMatchObject({
            status: 'completed'
          })
        }
        if (recovery === 'execute') expect(terminateTree).toHaveBeenCalledTimes(3)
        else await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledTimes(4))
      } finally {
        terminateTree.mockImplementation(terminateProcessTree)
        await executor.shutdown()
      }
    }
  )

  it.skipIf(process.platform === 'win32')(
    'deduplicates concurrent owner confirmation and executor retries, retaining successful proof',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-concurrent-proof-'))
      let confirm: (() => Promise<boolean>) | undefined
      let release!: (result: { reaped: boolean }) => void
      const terminateTree = vi
        .fn()
        .mockResolvedValueOnce({ reaped: false })
        .mockResolvedValueOnce({ reaped: false })
        .mockResolvedValueOnce({ reaped: false })
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              release = resolve
            })
        )
      const executor = new NotebookKernelExecutor({
        replLoopPath: REPL_LOOP,
        terminateTree,
        processSandbox: {
          wrap: async (invocation) => ({
            ...invocation,
            annotateStderr: (stderr) => stderr,
            cleanup: async (_reason, outcome) => {
              confirm = outcome.confirmTermination
              return {
                processesTerminated: outcome.processesTerminated,
                networkClosed: true,
                temporaryResourcesRemoved: true
              }
            }
          })
        }
      })
      try {
        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            kind: 'repl',
            code: 'process.exit(7)',
            sessionId: 'a',
            projectId: 'project'
          })
        ).resolves.toMatchObject({ status: 'failed', recovery: { execution: 'may-have-run' } })
        await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledTimes(3))
        expect(confirm).toBeTypeOf('function')
        const confirmations = [confirm!(), confirm!()]
        const shutdown = executor.shutdown()
        await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledTimes(4))
        release({ reaped: false })
        await expect(Promise.all(confirmations)).resolves.toEqual([false, false])
        await expect(shutdown).resolves.toEqual({ reaped: false })
        const confirmed = confirm!()
        await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledTimes(5))
        release({ reaped: true })
        await expect(confirmed).resolves.toBe(true)
        await expect(executor.shutdown()).resolves.toEqual({ reaped: true })
        await expect(confirm!()).resolves.toBe(true)
        expect(terminateTree).toHaveBeenCalledTimes(5)
      } finally {
        terminateTree.mockResolvedValue({ reaped: true })
        release?.({ reaped: true })
        await executor.shutdown()
      }
    }
  )

  it.runIf(process.platform === 'darwin' && Boolean(python3))(
    'recovers cross-session REPL admission through the production owner and package after a Python exit',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-cross-session-proof-'))
      const temporaryRoot = join(cwdDir, 'command-temp')
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: resolve(
          import.meta.dirname,
          '../../../packages/notebook-network-sandbox/vendor'
        ),
        temporaryRoot,
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny'
      })
      let proofAvailable = false
      const terminateTree = vi.fn(async (child: ChildProcess) => {
        const actual = await terminateProcessTree(child)
        return proofAvailable ? actual : { reaped: false }
      })
      const python = new NotebookKernelExecutor({
        pythonLoopPath: resolve('resources/notebook/python_loop.py'),
        processSandbox: owner,
        terminateTree
      })
      const repl = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, processSandbox: owner })
      const replRequest = {
        ...baseRequest(cwdDir),
        notebookSessionRoot: cwdDir,
        kind: 'repl' as const,
        sessionId: 'session-b',
        projectId: 'project',
        code: 'return 42'
      }
      const pythonRequest = {
        ...baseRequest(cwdDir),
        notebookSessionRoot: cwdDir,
        language: 'python' as const,
        sessionId: 'session-a',
        projectId: 'project',
        resolvedInterpreter: {
          command: python3!,
          condaPrefix: dirname(dirname(realpathSync(python3!)))
        },
        code: 'import os; os._exit(7)'
      }
      try {
        await expect(python.execute(pythonRequest)).resolves.toMatchObject({
          status: 'failed',
          recovery: { execution: 'may-have-run', retryAfter: 'runtime-ready' }
        })
        const retainedTemporaryResources = await readdir(temporaryRoot)
        expect(retainedTemporaryResources.length).toBeGreaterThan(0)
        const recoveredRepl = await repl.execute(replRequest)
        expect(recoveredRepl, recoveredRepl.stderr).toMatchObject({
          status: 'completed',
          kernelDispatched: true
        })
        const activeResources = await readdir(temporaryRoot)
        expect(activeResources).toEqual(expect.arrayContaining(retainedTemporaryResources))
        const replResources = activeResources.filter(
          (name) => !retainedTemporaryResources.includes(name)
        )
        expect(replResources.length).toBeGreaterThan(0)
        const checksBeforeSameKeyRetry = terminateTree.mock.calls.length
        expect(checksBeforeSameKeyRetry).toBeGreaterThan(0)

        // A new epoch may execute while A's old cleanup and temporary resources remain retained.
        await expect(
          python.execute({ ...pythonRequest, code: 'print("admitted")' })
        ).resolves.toMatchObject({ status: 'completed', stdout: 'admitted\n' })
        expect(await readdir(temporaryRoot)).toEqual(expect.arrayContaining(activeResources))
        const unknownOutcomes = await Promise.all(
          terminateTree.mock.results.map((result) => result.value)
        )
        expect(unknownOutcomes.every((outcome) => outcome.reaped === false)).toBe(true)

        proofAvailable = true
        await expect(python.shutdown()).resolves.toEqual({ reaped: true })
        const completedProofChecks = terminateTree.mock.calls.length
        const oldChild = terminateTree.mock.calls[0]![0]
        expect(
          terminateTree.mock.calls
            .slice(0, checksBeforeSameKeyRetry)
            .every(([child]) => child === oldChild)
        ).toBe(true)
        expect(
          terminateTree.mock.calls
            .slice(checksBeforeSameKeyRetry)
            .some(([child]) => child === oldChild)
        ).toBe(true)
        expect(
          terminateTree.mock.calls
            .slice(checksBeforeSameKeyRetry)
            .some(([child]) => child !== oldChild)
        ).toBe(true)
        expect(await readdir(temporaryRoot)).toEqual(replResources)
        await expect(repl.execute(replRequest)).resolves.toMatchObject({
          status: 'completed',
          kernelDispatched: true
        })
        expect(terminateTree).toHaveBeenCalledTimes(completedProofChecks)
      } finally {
        proofAvailable = true
        await python.shutdown()
        await repl.shutdown()
        await owner.dispose().catch(() => undefined)
      }
    },
    20_000
  )

  it('retires a broken stdin pipe before a new request can reuse it', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-broken-stdin-'))
    const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP })
    const request = { ...baseRequest(cwdDir), kind: 'repl' as const }
    try {
      await expect(
        executor.execute({ ...request, code: 'globalThis.stale = 5' })
      ).resolves.toMatchObject({ status: 'completed' })
      const child = procFor(executor, 'repl')!.child
      const run = executor.execute({ ...request, code: 'await new Promise(() => {})' })
      await vi.waitFor(() => expect(procFor(executor, 'repl')?.pending).toBeDefined())
      child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }))
      await expect(run).resolves.toMatchObject({
        status: 'failed',
        kernelDispatched: true,
        stderr: expect.stringContaining('Notebook kernel stdin pipe failed.'),
        recovery: { execution: 'may-have-run', retryAfter: 'runtime-ready' }
      })
      await expect(
        executor.execute({ ...request, code: 'console.log(typeof stale)' })
      ).resolves.toMatchObject({ status: 'completed', stdout: 'undefined\n' })
      expect(procFor(executor, 'repl')?.child).not.toBe(child)
    } finally {
      await executor.shutdown()
    }
  })

  it('reports diagnostics when the REPL exits before replying', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-exit-diagnostic-'))
    const terminations: unknown[][] = []
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      onTerminated: (...args) => terminations.push(args),
      terminateTree: async () => ({ reaped: true })
    })

    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        kind: 'repl',
        code: "process.stderr.write('api_key=secret\\n'); process.exit(23)"
      })

      expect(result.status).toBe('failed')
      expect(result.stderr).toContain('Notebook kernel process exited with exit code 23.')
      expect(result.stderr).not.toMatch(
        /notebook_restart|automatically rerun|reduce memory demand/i
      )
      expect(terminations).toHaveLength(1)
      expect(terminations[0]).toEqual([
        'repl',
        '',
        { reason: 'exit', exitCode: 23, signal: null, stderr: 'api_key=[redacted]\n' },
        expect.any(String)
      ])
    } finally {
      await executor.shutdown()
    }
  })

  it.each(['execute', 'restart', 'shutdown'] as const)(
    'handles receipt completion through %s while admitting a new epoch',
    async (recovery) => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-receipt-retry-'))
      const owner = new KernelProcessLifecycleOwner({ storageRoot: cwdDir })
      await owner.ensureReady()
      const complete = owner.complete.bind(owner)
      let receiptWritable = false
      vi.spyOn(owner, 'complete').mockImplementation((receipt, reaped) => {
        if (reaped && !receiptWritable) throw new Error('Receipt temporarily locked')
        complete(receipt, reaped)
      })
      const terminateTree = vi.fn(terminateProcessTree)
      const executor = new NotebookKernelExecutor({
        replLoopPath: REPL_LOOP,
        processLifecycle: owner,
        laneKey: '["project-1","session-1","root",null,null]',
        terminateTree
      })
      const request = {
        ...baseRequest(cwdDir),
        kind: 'repl' as const,
        code: "console.log('blocked')"
      }
      const ledger = join(cwdDir, 'runtime', 'kernel-processes')
      try {
        await expect(
          executor.execute({ ...request, code: "console.log('warm')" })
        ).resolves.toMatchObject({ status: 'completed', stdout: expect.stringContaining('warm') })
        const receipts = await readdir(ledger)
        expect(receipts).toHaveLength(1)
        const [oldReceipt] = receipts
        await expect(executor.restart()).resolves.toBeUndefined()
        await vi.waitFor(() =>
          expect(
            executor.monitoredProcesses().some(({ status }) => status === 'cleanup-failed')
          ).toBe(true)
        )
        await expect(executor.execute(request)).resolves.toMatchObject({ status: 'completed' })
        expect(await readdir(ledger)).toContain(oldReceipt)
        expect(terminateTree).toHaveBeenCalledOnce()

        receiptWritable = true
        if (recovery === 'restart') await expect(executor.restart()).resolves.toBeUndefined()
        if (recovery === 'shutdown')
          await expect(executor.shutdown()).resolves.toEqual({ reaped: true })
        if (recovery !== 'execute') {
          await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledTimes(2))
          await vi.waitFor(async () => expect(await readdir(ledger)).not.toContain(oldReceipt))
        }
        await expect(
          executor.execute({ ...request, code: "console.log('recovered')" })
        ).resolves.toMatchObject({
          status: 'completed',
          stdout: expect.stringContaining('recovered')
        })
        expect(terminateTree).toHaveBeenCalledTimes(recovery === 'execute' ? 1 : 2)
        if (recovery === 'execute') expect(await readdir(ledger)).toContain(oldReceipt)
        else expect(await readdir(ledger)).not.toContain(oldReceipt)
      } finally {
        receiptWritable = true
        await executor.shutdown()
      }
    }
  )

  it.each(['available', 'absent', 'os-error'] as const)(
    'never repeats Windows PID-only teardown while retrying a late native proof (%s)',
    async (nativeProof) => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-windows-late-proof-'))
      let proofAvailable = false
      const confirm = vi.fn(async () => proofAvailable)
      const terminateTree = vi.fn(async () => {
        if (nativeProof === 'os-error') throw new Error('OS termination attempt failed')
        return { reaped: false }
      })
      const executor = new NotebookKernelExecutor({
        replLoopPath: REPL_LOOP,
        platform: 'win32',
        terminateTree,
        processSandbox: {
          wrap: async (invocation) => ({
            ...invocation,
            ...(nativeProof !== 'absent' ? { confirmProcessTreeTermination: confirm } : {}),
            annotateStderr: (stderr) => stderr,
            cleanup: async (_reason, outcome) => ({
              processesTerminated: outcome.processesTerminated,
              networkClosed: true,
              temporaryResourcesRemoved: true
            })
          })
        }
      })
      try {
        await expect(
          executor.execute({
            ...baseRequest(cwdDir),
            kind: 'repl',
            code: 'process.exit(7)',
            sessionId: 'session',
            projectId: 'project'
          })
        ).resolves.toMatchObject({ status: 'failed', recovery: { execution: 'may-have-run' } })
        if (nativeProof !== 'absent')
          await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3))
        await expect(executor.shutdown()).resolves.toEqual({ reaped: false })
        proofAvailable = true
        await expect(executor.shutdown()).resolves.toEqual({ reaped: nativeProof !== 'absent' })
        expect(terminateTree).toHaveBeenCalledOnce()
        expect(confirm).toHaveBeenCalledTimes(nativeProof !== 'absent' ? 5 : 0)
      } finally {
        await executor.shutdown()
      }
    }
  )

  it('retains Windows ownership until the native supervisor host has exited', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-supervisor-exit-'))
    const lifecycle = windowsAdapterLifecycle(cwdDir)
    await lifecycle.ensureReady()
    const complete = vi.spyOn(lifecycle, 'complete')
    const confirm = vi.fn(async () => true)
    const cleanup = vi.fn(async () => ({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    }))
    const terminateTree = vi.fn(terminateProcessTree)
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      platform: 'win32',
      processLifecycle: lifecycle,
      laneKey: '["project","session","root",null,null]',
      terminateTree,
      processSandbox: {
        resolveWindowsRuntime: async () => null,
        wrap: async (invocation) => ({
          ...invocation,
          confirmProcessTreeTermination: confirm,
          confirmProcessState: async () => 'started-and-reaped',
          requestProcessTreeTermination: async () => true,
          annotateStderr: (stderr) => stderr,
          cleanup
        })
      }
    })
    let child: ChildProcessWithoutNullStreams | undefined
    let shutdown: Promise<unknown> | undefined
    try {
      await executor.execute({
        ...baseRequest(cwdDir),
        kind: 'repl',
        code: 'return 1',
        sessionId: 'session',
        projectId: 'project'
      })
      child = procFor(executor, 'repl')!.child
      shutdown = executor.shutdown()
      await vi.waitFor(() => expect(confirm).toHaveBeenCalled())
      await new Promise<void>((resolve) => setImmediate(resolve))
      // Job containment can already be empty while its native supervisor is restoring ACLs.
      // Neither filesystem cleanup nor durable ownership settlement may outrun that host.
      expect(child.exitCode).toBeNull()
      expect(complete).not.toHaveBeenCalled()
      expect(cleanup).not.toHaveBeenCalled()
      expect(terminateTree).not.toHaveBeenCalled()
      expect((await readdir(join(cwdDir, 'runtime', 'kernel-processes'))).length).toBeGreaterThan(0)
      // Model the desktop caller's unchanged 15-second budget while the host is held alive.
      // The transport suite separately exercises that budget over the authenticated socket.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const bounded = Promise.race([
          shutdown.then(() => 'cleaned'),
          new Promise<string>((resolve) => setTimeout(() => resolve('budget-expired'), 15_000))
        ])
        await vi.advanceTimersByTimeAsync(15_000)
        expect(await bounded).toBe('budget-expired')
        expect(child.exitCode).toBeNull()
        expect(complete).not.toHaveBeenCalled()
        expect(cleanup).not.toHaveBeenCalled()
        expect(terminateTree).not.toHaveBeenCalled()
        expect((await readdir(join(cwdDir, 'runtime', 'kernel-processes'))).length).toBeGreaterThan(
          0
        )
        expect(confirm).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
      await terminateProcessTree(child)
      await expect(shutdown).resolves.toEqual({ reaped: true })
      expect(complete).toHaveBeenCalledWith(expect.anything(), true)
      expect(cleanup).toHaveBeenCalled()
      expect(await readdir(join(cwdDir, 'runtime', 'kernel-processes'))).toEqual([])
    } finally {
      if (child) await terminateProcessTree(child)
      await shutdown
      await executor.shutdown()
    }
  })

  it('retains native termination proof when durable receipt settlement must retry', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-native-receipt-retry-'))
    const lifecycle = new KernelProcessLifecycleOwner({ storageRoot: cwdDir })
    await lifecycle.ensureReady()
    const complete = lifecycle.complete.bind(lifecycle)
    let writable = false
    vi.spyOn(lifecycle, 'complete').mockImplementation((receipt, reaped) => {
      if (reaped && !writable) throw new Error('Receipt temporarily locked')
      complete(receipt, reaped)
    })
    const confirm = vi.fn(async () => true)
    const terminateTree = vi.fn(async (child: ChildProcess) => {
      await terminateProcessTree(child)
      return { reaped: false }
    })
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processLifecycle: lifecycle,
      laneKey: '["project","session","root",null,null]',
      terminateTree,
      processSandbox: {
        wrap: async (invocation) => ({
          ...invocation,
          confirmProcessTreeTermination: confirm,
          annotateStderr: (stderr) => stderr,
          cleanup: async (_reason, outcome) => ({
            processesTerminated: outcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
        })
      }
    })
    try {
      await expect(
        executor.execute({
          ...baseRequest(cwdDir),
          kind: 'repl',
          code: "console.log('warm')",
          sessionId: 'session',
          projectId: 'project'
        })
      ).resolves.toMatchObject({ status: 'completed', stdout: expect.stringContaining('warm') })
      expect(await readdir(join(cwdDir, 'runtime', 'kernel-processes'))).toHaveLength(1)
      await expect(executor.shutdown()).resolves.toEqual({ reaped: false })
      writable = true
      await expect(executor.shutdown()).resolves.toEqual({ reaped: true })
      expect(terminateTree).toHaveBeenCalledOnce()
      expect(confirm).toHaveBeenCalledOnce()
      expect(await readdir(join(cwdDir, 'runtime', 'kernel-processes'))).toEqual([])
    } finally {
      writable = true
      await executor.shutdown()
    }
  })

  it('reports an outer Windows REPL timeout before tree cleanup', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-windows-timeout-'))
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let stopping = false
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      platform: 'win32',
      terminateTree: async (child) => {
        stopping = true
        await gate
        return terminateProcessTree(child)
      }
    })
    const request = {
      ...baseRequest(cwdDir),
      kind: 'repl' as const,
      code: "console.log('blocked')"
    }
    try {
      await executor.execute({ ...request, code: "console.log('warm')" })
      const child = procFor(executor, 'repl')!.child
      const kill = vi.spyOn(child, 'kill')
      const execution = executor.execute({
        ...request,
        code: 'await new Promise(() => {})',
        timeoutMs: 20
      })
      await vi.waitFor(() => expect(stopping).toBe(true))
      expect(kill).not.toHaveBeenCalledWith('SIGINT')
      await expect(execution).resolves.toMatchObject({ status: 'timeout', kernelDispatched: true })
      expect(executor.resources()).toEqual([expect.objectContaining({ phase: 'cleanup-pending' })])
    } finally {
      release()
      await executor.shutdown()
    }
  })

  it.each(['valid', 'missing', 'error'] as const)(
    'reconciles an exited tree only with its retained native proof (%s)',
    async (proof) => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-native-proof-'))
      let proofAvailable = false
      const confirm = vi.fn(async () => {
        if (proof === 'error') throw new Error('Proof unavailable')
        return proof === 'valid' && proofAvailable
      })
      const wrap = vi.fn<NotebookProcessSandbox['wrap']>(async (invocation) => ({
        ...invocation,
        confirmProcessTreeTermination: confirm,
        annotateStderr: (stderr) => stderr,
        cleanup: async (_reason, outcome) => ({
          processesTerminated:
            outcome.processesTerminated ||
            Boolean(await outcome.confirmTermination?.().catch(() => false)),
          networkClosed: true,
          temporaryResourcesRemoved: true
        })
      }))
      const executor = new NotebookKernelExecutor({
        replLoopPath: REPL_LOOP,
        processSandbox: { wrap },
        // Model Windows taskkill losing an already-exited leader. The real child exits itself.
        terminateTree: async (child) =>
          child.exitCode === 7 ? { reaped: false } : terminateProcessTree(child)
      })
      const request = {
        ...baseRequest(cwdDir),
        kind: 'repl' as const,
        sessionId: 'session-1',
        projectId: 'project-1'
      }
      try {
        await expect(
          executor.execute({ ...request, code: 'process.exit(7)' })
        ).resolves.toMatchObject({
          status: 'failed',
          recovery: { execution: 'may-have-run', retryAfter: 'runtime-ready' }
        })
        await expect(executor.shutdown()).resolves.toEqual({ reaped: false })
        proofAvailable = true
        const retry = executor.execute({ ...request, code: "console.log('recovered')" })
        await expect(retry).resolves.toMatchObject({
          status: 'completed',
          stdout: expect.stringContaining('recovered')
        })
        expect(wrap).toHaveBeenCalledTimes(2)
        await expect(executor.shutdown()).resolves.toEqual({ reaped: proof === 'valid' })
      } finally {
        await executor.shutdown()
      }
    }
  )

  it('registers POSIX kernel ownership before reporting an incomplete post-exit reap', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-owned-cleanup-'))
    let releaseReaping: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseReaping = resolve
    })
    const registerOwnedProcessGroup = vi.fn()
    const terminateTree = vi.fn(async () => {
      await gate
      return { reaped: false }
    })
    const sandbox = delayedSandboxCleanup()
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      platform: 'linux',
      processSandbox: sandbox.processSandbox,
      registerOwnedProcessGroup,
      terminateTree
    })

    try {
      const execution = executor.execute({
        ...baseRequest(cwdDir),
        code: 'process.exit(7)',
        kind: 'repl',
        sessionId: 'session-1',
        projectId: 'project-1'
      })

      await vi.waitFor(() => expect(registerOwnedProcessGroup).toHaveBeenCalledOnce())
      await vi.waitFor(() => expect(terminateTree).toHaveBeenCalledOnce())
      await expect(execution).resolves.toMatchObject({ status: 'failed', kernelDispatched: true })
      releaseReaping?.()
      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'exit',
          expect.objectContaining({ processesTerminated: false })
        )
      )
      sandbox.release()
      await expect(executor.shutdown()).resolves.toEqual({ reaped: false })
    } finally {
      releaseReaping?.()
      sandbox.release()
      await executor.shutdown()
    }
  })

  it.runIf(process.platform !== 'win32')(
    'reaps a kernel helper after its leader exits',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-orphan-'))
      const pidFile = join(cwdDir, 'helper.pid')
      const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
      let helperPid: number | undefined

      try {
        await executor.execute({
          ...baseRequest(cwdDir),
          code: [
            "const { spawn } = require('node:child_process')",
            "const fs = require('node:fs')",
            `const helper = spawn(process.execPath, ['-e', ${JSON.stringify("process.on('SIGTERM',()=>{});setInterval(()=>{},1000)")}], { stdio: 'ignore', detached: true })`,
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid))`,
            'setTimeout(() => process.exit(0), 25)',
            "return 'scheduled'"
          ].join(';'),
          kind: 'repl'
        })
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true))
        helperPid = Number(await readFile(pidFile, 'utf8'))
        await vi.waitFor(() => expect(procFor(executor, 'repl')).toBeUndefined())

        await expect(executor.shutdown()).resolves.toEqual({ reaped: true })
        await vi.waitFor(() => expect(() => process.kill(helperPid as number, 0)).toThrow())
      } finally {
        await executor.shutdown()
        if (helperPid) {
          try {
            process.kill(helperPid, 'SIGKILL')
          } catch {
            // Expected once the owned kernel group has been reaped.
          }
        }
      }
    },
    15_000
  )

  it('settles an unexpected exit while sandbox cleanup is still pending', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-exit-cleanup-'))
    const sandbox = delayedSandboxCleanup()
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processSandbox: sandbox.processSandbox
    })

    try {
      const execution = executor.execute({
        ...baseRequest(cwdDir),
        code: 'process.exit(7)',
        kind: 'repl',
        sessionId: 'session-1',
        projectId: 'project-1'
      })

      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'exit',
          expect.objectContaining({
            processesTerminated: process.platform !== 'win32'
          })
        )
      )
      await expect(execution).resolves.toMatchObject({
        status: 'failed',
        recovery: { execution: 'may-have-run', retryAfter: 'runtime-ready' }
      })
      expect(sandbox.cleanup).toHaveBeenCalledOnce()
    } finally {
      sandbox.release()
      await executor.shutdown()
    }
  })

  it('waits for sandbox cleanup before spawn failure completes its caller', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-spawn-cleanup-'))
    const sandbox = delayedSandboxCleanup({
      executable: join(cwdDir, 'missing-kernel-executable')
    })
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processSandbox: sandbox.processSandbox
    })
    let completed = false

    try {
      const execution = executor
        .execute({
          ...baseRequest(cwdDir),
          code: 'return 1',
          kind: 'repl',
          sessionId: 'session-1',
          projectId: 'project-1'
        })
        .then((result) => {
          completed = true
          return result
        })

      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'spawn-failed',
          expect.objectContaining({
            processesTerminated: true
          })
        )
      )
      expect(completed).toBe(false)
      sandbox.release()
      await expect(execution).resolves.toMatchObject({ status: 'failed' })
      expect(sandbox.cleanup).toHaveBeenCalledOnce()
    } finally {
      sandbox.release()
      await executor.shutdown()
    }
  })

  it('waits for exactly one sandbox cleanup when spawn throws synchronously', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-sync-spawn-cleanup-'))
    const sandbox = delayedSandboxCleanup({ args: ['\0'] })
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processSandbox: sandbox.processSandbox
    })
    let completed = false

    try {
      const execution = executor
        .execute({
          ...baseRequest(cwdDir),
          code: 'return 1',
          kind: 'repl',
          sessionId: 'session-1',
          projectId: 'project-1'
        })
        .then((result) => {
          completed = true
          return result
        })

      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'spawn-failed',
          expect.objectContaining({
            processesTerminated: true
          })
        )
      )
      expect(completed).toBe(false)
      sandbox.release()

      const result = await execution
      expect(result).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(result.stderr).toContain('null bytes')
      expect(sandbox.cleanup).toHaveBeenCalledOnce()
    } finally {
      sandbox.release()
      await executor.shutdown()
    }
  })

  it('returns from targeted restart before cleanup but awaits it on shutdown', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-terminate-cleanup-'))
    const sandbox = delayedSandboxCleanup()
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processSandbox: sandbox.processSandbox
    })
    let completed = false

    try {
      await executor.execute({
        ...baseRequest(cwdDir),
        code: 'return 1',
        kind: 'repl',
        sessionId: 'session-1',
        projectId: 'project-1'
      })
      const restart = executor.restartProcess('repl', '').then(() => {
        completed = true
      })

      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'cancel',
          expect.objectContaining({ processesTerminated: true })
        )
      )
      expect(completed).toBe(true)
      await restart
      completed = false
      const shutdown = executor.shutdown().then(() => {
        completed = true
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(completed).toBe(false)
      sandbox.release()
      await shutdown
      expect(sandbox.cleanup).toHaveBeenCalledOnce()
    } finally {
      sandbox.release()
      await executor.shutdown()
    }
  })

  it('waits for an error-triggered sandbox cleanup before shutdown completes', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-error-cleanup-'))
    const sandbox = delayedSandboxCleanup()
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processSandbox: sandbox.processSandbox
    })
    let completed = false

    try {
      await executor.execute({
        ...baseRequest(cwdDir),
        code: 'return 1',
        kind: 'repl',
        sessionId: 'session-1',
        projectId: 'project-1'
      })
      procFor(executor, 'repl')?.child.emit('error', new Error('kernel handle failed'))
      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'spawn-failed',
          expect.objectContaining({
            processesTerminated: true
          })
        )
      )
      const shutdown = executor.shutdown().then((result) => {
        completed = true
        return result
      })

      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(completed).toBe(false)
      sandbox.release()
      await expect(shutdown).resolves.toEqual({ reaped: true })
      expect(sandbox.cleanup).toHaveBeenCalledOnce()
    } finally {
      sandbox.release()
      await executor.shutdown()
    }
  })

  it('waits for sandbox cleanup before shutdown completes', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-shutdown-cleanup-'))
    const sandbox = delayedSandboxCleanup()
    const executor = new NotebookKernelExecutor({
      replLoopPath: REPL_LOOP,
      processSandbox: sandbox.processSandbox
    })
    let completed = false

    try {
      await executor.execute({
        ...baseRequest(cwdDir),
        code: 'return 1',
        kind: 'repl',
        sessionId: 'session-1',
        projectId: 'project-1'
      })
      const shutdown = executor.shutdown().then((result) => {
        completed = true
        return result
      })

      await vi.waitFor(() =>
        expect(sandbox.cleanup).toHaveBeenCalledWith(
          'cancel',
          expect.objectContaining({ processesTerminated: true })
        )
      )
      expect(completed).toBe(false)
      sandbox.release()
      await expect(shutdown).resolves.toEqual({ reaped: true })
      expect(sandbox.cleanup).toHaveBeenCalledOnce()
    } finally {
      sandbox.release()
      await executor.shutdown()
    }
  })

  it('starts the Linux repl with an fd-only RPC token', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-rpc-fd-'))
    const token = 'kernel-fd-only-token'
    const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code:
          `const fs = require('node:fs'); ` +
          `return JSON.stringify({ ` +
          `envTokenPresent: Object.hasOwn(process.env, 'OPEN_SCIENCE_MCP_RPC_TOKEN'), ` +
          `procContainsToken: process.platform === 'linux' && fs.readFileSync('/proc/self/environ').includes(${JSON.stringify(token)}) })`,
        kind: 'repl',
        mcpRpcToken: token
      })
      expect(result.status).toBe('completed')
      expect(result.outputs).toContainEqual({
        type: 'display',
        data: {
          'text/plain': JSON.stringify({ envTokenPresent: false, procContainsToken: false })
        }
      })
    } finally {
      await executor.shutdown()
    }
  })

  it('executes a control-plane repl cell without a managed runtime root', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-no-runtime-'))
    const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
    try {
      const result = await executor.execute({
        code: 'return 1',
        cwd: cwdDir,
        kind: 'repl',
        notebookSessionRoot: '',
        dataRoot: '',
        runtimeRoot: ''
      })
      expect(result.status).toBe('completed')
      expect(result.outputs).toContainEqual({
        type: 'display',
        data: { 'text/plain': '1' }
      })
    } finally {
      await executor.shutdown()
    }
  })

  it.runIf(
    process.platform === 'darwin' ||
      (process.platform === 'win32' && process.env.OPEN_SCIENCE_WINDOWS_APP_CONTAINER_TEST === '1')
  )(
    'executes the repl loop through the production network sandbox',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-sandbox-'))
      const inputRoot = `${cwdDir}-inputs`
      const inputPath = join(inputRoot, 'content')
      const replLoopPath = join(inputRoot, 'repl_loop.js')
      await mkdir(inputRoot, { recursive: true })
      await writeFile(inputPath, 'verified input')
      await writeFile(replLoopPath, await readFile(REPL_LOOP))
      // Keep the fixture's module scope local even when isolated temporary files live in a repo.
      await writeFile(join(inputRoot, 'package.json'), JSON.stringify({ type: 'commonjs' }))
      const owner = new NotebookNetworkSandboxOwner({
        resourceRoot: resolve(
          import.meta.dirname,
          '../../../packages/notebook-network-sandbox/vendor'
        ),
        getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
        requestDecision: async () => 'deny'
      })
      const executor = new NotebookKernelExecutor({
        replLoopPath,
        processSandbox: owner
      })

      try {
        const result = await executor.execute({
          ...baseRequest(cwdDir),
          notebookSessionRoot: cwdDir,
          inputRoot,
          code:
            `const fs = require('node:fs'); const value = fs.readFileSync(${JSON.stringify(inputPath)}, 'utf8'); ` +
            `let writeDenied = false; try { fs.writeFileSync(${JSON.stringify(inputPath)}, 'changed') } catch { writeDenied = true } ` +
            'return { value, writeDenied }',
          kind: 'repl',
          sessionId: 'sandbox-repl-session',
          projectId: 'sandbox-repl-project'
        })
        expect(result.status, result.stderr || result.traceback).toBe('completed')
        expect(result.outputs).toContainEqual({
          type: 'display',
          data: {
            'text/plain': JSON.stringify({ value: 'verified input', writeDenied: true })
          }
        })
      } finally {
        await executor.shutdown()
        await owner.dispose()
        await rm(inputRoot, { recursive: true, force: true })
      }
    },
    20_000
  )

  it('bounds control output before it crosses the loop protocol', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-output-limit-'))
    const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: `console.log("x".repeat(${NOTEBOOK_TEXT_LIMIT_BYTES + 1024}))`,
        kind: 'repl'
      })
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(
        NOTEBOOK_TEXT_LIMIT_BYTES
      )
      expect(result.truncated).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  it('retains a control error after stdout fills the normal output budget', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-diagnostic-reserve-'))
    const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: `console.log("x".repeat(${NOTEBOOK_TEXT_LIMIT_BYTES + 1024})); throw new Error("diagnostic survives")`,
        kind: 'repl'
      })
      expect(result.status).toBe('failed')
      expect(result.traceback).toContain('Error: diagnostic survives')
      expect(
        Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.traceback, 'utf8')
      ).toBeLessThanOrEqual(NOTEBOOK_TEXT_LIMIT_BYTES)
      expect(result.truncated).toBe(true)
    } finally {
      await executor.shutdown()
    }
  })

  it('spawns the repl loop via process.execPath and returns the mapped return value', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-'))
    const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
    try {
      const result = await executor.execute({
        ...baseRequest(cwdDir),
        code: 'console.log("hi"); return 1 + 1',
        kind: 'repl'
      })
      expect(result.status).toBe('completed')
      expect(result.stdout).toBe('hi\n')
      // The awaited IIFE return value surfaces as a text/plain display output (mapLoopOutputs).
      expect(result.outputs).toContainEqual({ type: 'display', data: { 'text/plain': '2' } })

      // The control kernel runs the app binary (here: the test node) with the repl loop as its arg.
      const child = procFor(executor, 'repl')?.child as ChildProcessWithoutNullStreams & {
        spawnfile: string
        spawnargs: string[]
      }
      expect(child.spawnfile).toBe(process.execPath)
      expect(child.spawnargs).toContain(REPL_LOOP)
    } finally {
      await executor.shutdown()
    }
  })

  it.each([true, false])(
    'preserves the Windows repl main module with runtime root: %s',
    async (hasRuntimeRoot) => {
      // This portable adapter test substitutes an ordinary test Node; native isolation is exercised
      // separately by windows-notebook-runtime.integration.test.ts with the patched binaries.
      const runtime = vi
        .spyOn(windowsNotebookRuntime, 'resolveWindowsNotebookRuntime')
        .mockReturnValue({
          root: dirname(process.execPath),
          node: process.execPath,
          powershell: 'C:\\runtime\\pwsh.exe'
        })
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-windows-main-'))
      const cleanup = vi.fn()
      const wrap = vi.fn<NotebookProcessSandbox['wrap']>(async (invocation) => ({
        executable: invocation.executable,
        args: invocation.args,
        env: invocation.env,
        beginExecution: () => () => undefined,
        annotateStderr: (stderr) => stderr,
        cleanup
      }))
      const executor = new NotebookKernelExecutor({
        replLoopPath: REPL_LOOP,
        platform: 'win32',
        processSandbox: { wrap }
      })
      const request = {
        ...baseRequest(cwdDir),
        ...(!hasRuntimeRoot ? { runtimeRoot: '' } : {})
      }

      try {
        const result = await executor.execute({
          ...request,
          code: 'return 1',
          kind: 'repl',
          sessionId: 'session-1',
          projectId: 'project-1'
        })

        expect(result.status, result.stderr || result.traceback).toBe('completed')
        expect(wrap).toHaveBeenCalledWith(
          expect.objectContaining({
            executable: process.execPath,
            args: ['--disable-warning=UNDICI-EHPA', '--preserve-symlinks-main', REPL_LOOP],
            env: expect.objectContaining({
              NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main'
            })
          })
        )
        const invocation = wrap.mock.calls[0][0]
        expect(invocation).not.toHaveProperty('electronAsNode')
        const npmPrefix = invocation.env.NPM_CONFIG_PREFIX
        if (hasRuntimeRoot) {
          expect(npmPrefix).toBe(
            realpathSync.native(shellNpmPaths(request.runtimeRoot, 'win32').prefix)
          )
          expect(invocation.filesystem.readWriteRoots).toContain(npmPrefix)
        } else {
          expect(npmPrefix).toBeUndefined()
          expect(invocation.env.NPM_CONFIG_CACHE).toBeUndefined()
          expect(invocation.env.OPEN_SCIENCE_CANONICAL_NPM_PREFIX).toBeUndefined()
          expect(invocation.filesystem.readWriteRoots).toEqual([
            request.notebookSessionRoot,
            expect.any(String)
          ])
          expect(invocation.filesystem.readWriteRoots.every((path) => path.length > 0)).toBe(true)
          expect(existsSync(join(cwdDir, 'runtime'))).toBe(false)
        }
      } finally {
        await executor.shutdown()
        runtime.mockRestore()
      }
    }
  )

  it('marks the Windows standard-mode fallback as Electron-as-Node', async () => {
    cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-electron-fallback-'))
    const stop = new Error('capture fallback launch intent')
    const wrap = vi.fn<NotebookProcessSandbox['wrap']>().mockRejectedValue(stop)
    const executor = new NotebookKernelExecutor({
      platform: 'win32',
      processSandbox: { wrap, resolveWindowsRuntime: async () => null }
    })
    try {
      await executor.execute({
        ...baseRequest(cwdDir),
        code: 'return 1',
        kind: 'repl',
        sessionId: 'fallback-session',
        projectId: 'fallback-project'
      })
      expect(wrap).toHaveBeenCalledWith(
        expect.objectContaining({ executable: process.execPath, electronAsNode: true })
      )
    } finally {
      await executor.shutdown()
    }
  })

  it.each(['python', 'r'] as const)(
    'does not mark the %s data kernel as Electron-as-Node',
    async (kind) => {
      cwdDir = await mkdtemp(join(tmpdir(), `os-kernel-${kind}-launch-intent-`))
      const stop = new Error('capture launch intent')
      const wrap = vi.fn<NotebookProcessSandbox['wrap']>().mockRejectedValue(stop)
      const executor = new NotebookKernelExecutor({
        platform: 'win32',
        processSandbox: { wrap }
      })

      try {
        const spawnLoop = (
          executor as unknown as {
            spawnLoop: (
              processKind: KernelProcessKind,
              environment: string,
              request: NotebookExecutionRequest,
              generation: number
            ) => Promise<unknown>
          }
        ).spawnLoop.bind(executor)
        const request = {
          ...baseRequest(cwdDir),
          sessionId: 'data-kernel-session',
          projectId: 'data-kernel-project',
          resolvedInterpreter: { command: process.execPath }
        } as NotebookExecutionRequest

        await expect(
          spawnLoop(kind, kind === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV, request, 0)
        ).rejects.toBe(stop)
        expect(wrap).toHaveBeenCalledTimes(1)
        expect(wrap.mock.calls[0]?.[0]).not.toHaveProperty('electronAsNode')
      } finally {
        await executor.shutdown()
      }
    }
  )

  it.runIf(process.platform === 'win32')(
    'cancels by terminating and lazily respawning the kernel on Windows',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-windows-cancel-'))
      const terminated: Array<['python' | 'r' | 'repl', string]> = []
      const executor = new NotebookKernelExecutor({
        replLoopPath: REPL_LOOP,
        onTerminated: (kind, env) => terminated.push([kind, env])
      })
      try {
        await executor.execute({ ...baseRequest(cwdDir), code: 'return 1', kind: 'repl' })
        const child = procFor(executor, 'repl')?.child
        const cancellation = new AbortController()
        const run = executor.execute({
          ...baseRequest(cwdDir),
          code: 'await new Promise(() => {})',
          kind: 'repl',
          signal: cancellation.signal
        })
        await vi.waitFor(() => expect(procFor(executor, 'repl')?.pending).toBeDefined())
        cancellation.abort()

        await expect(run).resolves.toMatchObject({ status: 'cancelled', traceback: '' })
        expect(terminated).toEqual([['repl', '']])
        const next = await executor.execute({
          ...baseRequest(cwdDir),
          code: 'return 2',
          kind: 'repl'
        })
        expect(next.status).toBe('completed')
        expect(procFor(executor, 'repl')?.child).not.toBe(child)
      } finally {
        await executor.shutdown()
      }
    },
    15_000
  )

  it.skipIf(process.platform === 'win32')(
    'allows read-only child argv but blocks descriptor permission changes in the managed runtime',
    async () => {
      cwdDir = await mkdtemp(join(tmpdir(), 'os-kernel-repl-runtime-guard-'))
      const request = baseRequest(cwdDir)
      const descriptorPath = join(request.runtimeRoot, 'descriptor-mode-node.txt')
      await mkdir(request.runtimeRoot, { recursive: true })
      await writeFile(descriptorPath, 'unchanged', 'utf8')
      await chmod(descriptorPath, 0o700)
      const executor = new NotebookKernelExecutor({ replLoopPath: REPL_LOOP, platform: 'linux' })
      try {
        const echoResult = await executor.execute({
          ...request,
          code:
            `const { execFileSync } = require('node:child_process'); ` +
            `return execFileSync('echo', ['pip install pandas'], { encoding: 'utf8' }).trim()`,
          kind: 'repl'
        })
        expect(echoResult.status, echoResult.traceback).toBe('completed')
        expect(echoResult.outputs).toContainEqual({
          type: 'display',
          data: { 'text/plain': 'pip install pandas' }
        })

        const descriptorResult = await executor.execute({
          ...request,
          code:
            `const fs = require('node:fs'); ` +
            `const fd = fs.openSync(${JSON.stringify(descriptorPath)}, 'r'); ` +
            `try { fs.fchmodSync(fd, 0o600) } finally { fs.closeSync(fd) }`,
          kind: 'repl'
        })
        expect(descriptorResult.status).toBe('failed')
        expect(descriptorResult.traceback).toMatch(/manage_packages/)
        expect((await stat(descriptorPath)).mode & 0o777).toBe(0o700)
      } finally {
        await executor.shutdown()
      }
    }
  )
})

// -- Readiness gate: no spawn, no python3 required. -------------------------------------------------

describe('NotebookKernelExecutor readiness gate', () => {
  it('reports the missing default R interpreter without claiming preparation is running', async () => {
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    try {
      const result = await executor.execute({
        ...baseRequest('/tmp'),
        code: 'x',
        language: 'r'
      })
      expect(result.status).toBe('failed')
      expect(result.kernelDispatched).toBe(false)
      expect(result.stderr).toMatch(/R interpreter.*default-r.*was not found/)
      expect(result.stderr).toContain('does not establish whether preparation is running')
    } finally {
      await executor.shutdown()
    }
  })

  it('fails clearly when the default env interpreter is absent (no system-python fallback)', async () => {
    // baseRequest('/tmp') points at a runtime root with no provisioned default-python interpreter.
    // The strict resolver has no system-PATH fallback, so this must surface the readiness error
    // rather than spawn a system python.
    const executor = new NotebookKernelExecutor({ pythonLoopPath: FIXTURE })
    try {
      const result = await executor.execute({ ...baseRequest('/tmp'), code: 'x' })
      expect(result.status).toBe('failed')
      expect(result.kernelDispatched).toBe(false)
      expect(result.stderr).toMatch(/Python interpreter.*default-python.*was not found/)
      expect(result.stderr).toContain('The cell was not dispatched')
    } finally {
      await executor.shutdown()
    }
  })

  it('rejects a named env whose interpreter is absent, naming the env', async () => {
    const executor = new NotebookKernelExecutor({ pythonBin: python3, pythonLoopPath: FIXTURE })
    try {
      const result = await executor.execute({
        ...baseRequest('/tmp'),
        code: 'x',
        environment: 'ghost-env'
      })
      expect(result.status).toBe('failed')
      expect(result.kernelDispatched).toBe(false)
      expect(result.stderr).toMatch(/interpreter for environment "ghost-env" was not found/)
      expect(result.stderr).not.toMatch(/does not exist|Create it first|manage_environments/)
    } finally {
      await executor.shutdown()
    }
  })
})

it
  .skipIf(
    !python3 ||
      process.platform === 'win32' ||
      (process.platform === 'linux' && process.env.VITEST_PORTABLE_CI === '1')
  )
  .each([
    { access: 'ro' as const, alias: false },
    { access: 'rw' as const, alias: false },
    { access: 'ro' as const, alias: true },
    { access: 'rw' as const, alias: true }
  ])(
  'keeps folder authority $access after chdir and kernel restart (alias=$alias)',
  async ({ access, alias }) => {
    const root = await mkdtemp(join(tmpdir(), 'os-kernel-folder-authority-'))
    const workspace = join(root, 'workspace')
    const granted = join(root, 'granted')
    const ungranted = join(root, 'ungranted.txt')
    const protectedFile = join(granted, 'protected.txt')
    const file = join(granted, 'data.txt')
    const request = { ...baseRequest(workspace), notebookSessionRoot: workspace }
    for (const directory of [
      workspace,
      granted,
      request.inputRoot,
      request.dataRoot,
      request.runtimeRoot
    ])
      await mkdir(directory, { recursive: true })
    await Promise.all([file, ungranted, protectedFile].map((path) => writeFile(path, 'original')))
    const destination = alias ? join(workspace, 'linked-folder') : granted
    if (alias) await symlink(granted, destination, 'dir')
    const owner = new NotebookNetworkSandboxOwner({
      resourceRoot: resolve(
        import.meta.dirname,
        '../../../packages/notebook-network-sandbox/vendor'
      ),
      temporaryRoot: join(workspace, 'commands'),
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      getFolderRestrictionEnabled: async () => true,
      getGrantedLocalRoots: async () => [
        { id: 'folder', name: 'granted', path: realpathSync(granted), access }
      ],
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const executor = new NotebookKernelExecutor({
      processSandbox: owner,
      pythonLoopPath: resolve(import.meta.dirname, '../../../resources/notebook/python_loop.py')
    })
    const run = (code: string, cwd = workspace): Promise<NotebookExecutionResult> =>
      executor.execute({
        ...request,
        cwd,
        code,
        language: 'python',
        resolvedInterpreter: { command: python3! },
        protectedDirs: [protectedFile],
        sessionId: 'folder-session',
        projectId: 'folder-project'
      })
    try {
      expect(await run(`open('workspace.txt', 'w').write('workspace')`)).toMatchObject({
        status: 'completed'
      })
      const write = `open(${JSON.stringify(file)}, 'w').write('changed')`
      expect(await run(write)).toMatchObject({ status: access === 'rw' ? 'completed' : 'failed' })
      const moved = await run(`import os; os.chdir(${JSON.stringify(destination)})`)
      expect(moved, moved.traceback).toMatchObject({ status: 'completed' })
      expect(realpathSync(moved.cwdAfter!)).toBe(realpathSync(granted))
      for (const restarted of [false, true]) {
        if (restarted) await executor.restart()
        expect(await run(`print(open('data.txt').read())`, moved.cwdAfter)).toMatchObject({
          status: 'completed'
        })
        expect(await run(write, moved.cwdAfter)).toMatchObject({
          status: access === 'rw' ? 'completed' : 'failed'
        })
        for (const denied of [ungranted, protectedFile])
          expect(
            await run(`print(open(${JSON.stringify(denied)}).read())`, moved.cwdAfter)
          ).toMatchObject({ status: 'failed' })
        expect(
          await run(
            `open(${JSON.stringify(join(workspace, 'workspace.txt'))}, 'w').write('still writable')`,
            moved.cwdAfter
          )
        ).toMatchObject({ status: 'completed' })
      }
      // A reported filesystem-root cwd must never become a new grant on the next launch.
      const atRoot = await run(`import os; os.chdir('/')`, moved.cwdAfter)
      expect(atRoot).toMatchObject({ status: 'completed', cwdAfter: '/' })
      await executor.restart()
      expect(
        await run(`print(open(${JSON.stringify(ungranted)}).read())`, atRoot.cwdAfter)
      ).toMatchObject({ status: 'failed' })
      expect(await readFile(file, 'utf8')).toBe(access === 'rw' ? 'changed' : 'original')
      expect(await readFile(protectedFile, 'utf8')).toBe('original')
    } finally {
      await executor.shutdown()
      await owner.dispose()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000
)

;(await import('../../../test/runtime-metadata')).configureTestRuntimeMetadata()
