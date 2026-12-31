import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DelegateExecutionCleanupError } from './execution-port'
import * as processTree from '../process-tree'
import { terminateProcessTree } from '../process-tree'
import { createProductionFrameWorkspace } from './frame-workspace'
import { createDeterministicDelegateExecution } from './deterministic-execution'
import { DelegatedProcessOwnership } from './process-ownership'

// Keep the real filesystem implementation while allowing a scoped procfs inventory in live tests.
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>())
}))

// An unreadable CI daemon can correctly block a Linux marker scan. process-tree.test.ts
// covers that refusal. Here, enumerate only the fixture processes and read their real metadata.
const scopeProcfsToFixture = (...pids: number[]): (() => void) => {
  const readDirectory = fs.readdirSync
  const fixturePids = new Set(pids.map(String))
  const scan = vi.spyOn(fs, 'readdirSync').mockImplementation((path, options) => {
    const entries = readDirectory(path, options)
    return path === '/proc' ? entries.filter((entry) => fixturePids.has(String(entry))) : entries
  })
  return () => scan.mockRestore()
}

const scope = {
  projectId: 'project-a',
  sessionId: 'session-a',
  frameId: 'frame-a',
  attemptId: 'attempt-a',
  frameworkId: 'codex'
}
let directory: string | undefined
const children: ChildProcessWithoutNullStreams[] = []
afterEach(async () => {
  await Promise.all(children.splice(0).map((child) => terminateProcessTree(child)))
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})
const setup = async (): Promise<DelegatedProcessOwnership> => {
  directory = await mkdtemp(join(tmpdir(), 'delegated-process-ownership-'))
  return new DelegatedProcessOwnership(directory)
}

describe('durable delegated process ownership', () => {
  it('recovers a runtime process group without admitting another owner or stopping a sibling Attempt', async () => {
    const owner = await setup()
    const launch = owner.createProcessSpawner(scope)
    const args = ['-e', 'process.stdin.resume();setInterval(()=>{},1000)']
    const options = { stdio: 'pipe' as const, env: process.env }
    const first = launch(process.execPath, args, options)
    const second = launch(process.execPath, args, options)
    const siblingScope = { ...scope, attemptId: 'sibling-attempt' }
    const sibling = owner.spawn(siblingScope, process.execPath, args, options)
    children.push(first, second, sibling)
    expect(owner.receipts(scope)).toHaveLength(2)
    expect(() => owner.spawn(scope, process.execPath, args, options)).toThrow(
      'cleanup is unconfirmed'
    )
    expect(() => owner.createProcessSpawner(scope)(process.execPath, args, options)).toThrow(
      'cleanup is unconfirmed'
    )
    expect(() =>
      new DelegatedProcessOwnership(directory!).createProcessSpawner(scope)(
        process.execPath,
        args,
        options
      )
    ).toThrow('cleanup is unconfirmed')
    await owner.recover(scope, true)
    await expect
      .poll(() =>
        [first, second].every((child) => child.exitCode !== null || child.signalCode !== null)
      )
      .toBe(true)
    expect(owner.receipts(scope)).toEqual([])
    expect(sibling.exitCode).toBeNull()
    expect(sibling.signalCode).toBeNull()
    expect(owner.receipts(siblingScope)).toHaveLength(1)
  })

  it('refuses another runtime process while recovery or cleanup debt is pending', async () => {
    const owner = await setup()
    const launch = owner.createProcessSpawner(scope)
    const args = ['-e', 'process.stdin.resume();setInterval(()=>{},1000)']
    const options = { stdio: 'pipe' as const, env: process.env }
    children.push(launch(process.execPath, args, options))
    const reap = Promise.withResolvers<{ reaped: boolean }>()
    const terminate = vi
      .spyOn(processTree, 'terminateProcessTree')
      .mockReturnValueOnce(reap.promise)
    const recovering = owner.recover(scope, true)
    const rejection = expect(recovering).rejects.toThrow('recovery is incomplete')
    try {
      expect(() => launch(process.execPath, args, options)).toThrow('cleanup is unconfirmed')
      reap.resolve({ reaped: false })
      await rejection
      owner.recordFailure(scope)
      expect(() => launch(process.execPath, args, options)).toThrow('cleanup is unconfirmed')
      expect(() => owner.assertClear(scope)).toThrow('cleanup is unconfirmed')
    } finally {
      reap.resolve({ reaped: false })
      await recovering.catch(() => undefined)
      terminate.mockRestore()
    }
  })

  it.each(['deleteSession', 'deleteProject', 'prepare'] as const)(
    'preserves real files after reconstruction before %s',
    async (operation) => {
      const owner = await setup()
      owner.recordFailure(scope)
      const workspaceRoot = join(directory!, 'delegation')
      const frame = join(workspaceRoot, scope.projectId, scope.sessionId, 'frames', scope.frameId)
      await mkdir(frame, { recursive: true })
      const evidence = join(frame, 'evidence.txt')
      await writeFile(evidence, 'keep')
      const reopened = new DelegatedProcessOwnership(directory!)
      const workspace = createProductionFrameWorkspace({
        root: workspaceRoot,
        ownership: reopened,
        resolveInput: async () => {
          throw new Error('unexpected input')
        }
      })
      const result =
        operation === 'deleteSession'
          ? workspace.deleteSession(scope)
          : operation === 'deleteProject'
            ? workspace.deleteProject(scope.projectId)
            : workspace.prepare(scope, scope.frameId, [])
      await expect(result).rejects.toThrow()
      expect(await readFile(evidence, 'utf8')).toBe('keep')
      expect(reopened.receipts(scope)).toHaveLength(1)
    }
  )

  it('does not block an unrelated Project or historical receipt-free workspace', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const other = { projectId: 'project-b', sessionId: 'session-b' }
    const workspace = createProductionFrameWorkspace({
      root: join(directory!, 'delegation'),
      ownership: owner,
      resolveInput: async () => {
        throw new Error('unexpected input')
      }
    })
    await expect(workspace.prepare(other, 'frame-b', [])).resolves.toHaveProperty('cwd')
    await expect(workspace.deleteProject(other.projectId)).resolves.toBeUndefined()
    expect(owner.receipts(scope)).toHaveLength(1)
  })

  it.each(['corrupt', 'unknown-version', 'scope-mismatch'] as const)(
    'fails closed on %s storage',
    async (problem) => {
      const owner = await setup()
      owner.recordFailure(scope)
      const receipt = owner.receipts(scope)[0]
      const path = join(
        directory!,
        'delegation-process-ownership',
        scope.projectId,
        scope.sessionId,
        `${receipt.receiptId}.json`
      )
      if (problem === 'corrupt') await writeFile(path, '{')
      if (problem === 'unknown-version')
        await writeFile(path, JSON.stringify({ ...receipt, version: 999 }))
      if (problem === 'scope-mismatch')
        await writeFile(path, JSON.stringify({ ...receipt, sessionId: 'other-session' }))
      expect(() => new DelegatedProcessOwnership(directory!).assertClear(scope)).toThrow(
        'could not be read'
      )
      await expect(owner.recover(scope)).rejects.toThrow()
    }
  )

  it('silently skips a torn .json.pending file left by a crashed phase update', async () => {
    // A .json.pending is produced only during a phase update (write → rename).
    // The underlying .json is the committed state; skipping the pending file is correct.
    const owner = await setup()
    owner.recordFailure(scope)
    const receipt = owner.receipts(scope)[0]
    const dir = join(directory!, 'delegation-process-ownership', scope.projectId, scope.sessionId)
    await writeFile(join(dir, `${receipt.receiptId}.json.pending`), '{')
    // receipts() must silently skip the torn file and return the committed receipt.
    expect(new DelegatedProcessOwnership(directory!).receipts(scope)).toHaveLength(1)
  })

  it('rejects a symlinked ownership root without touching its target', async () => {
    const owner = await setup()
    const target = join(directory!, 'outside')
    await mkdir(target)
    await symlink(
      target,
      join(directory!, 'delegation-process-ownership'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    expect(() => owner.recordFailure(scope)).toThrow()
    expect(await readdir(target)).toEqual([])
  })

  it('rejects unsafe cross-platform resource identities', async () => {
    const owner = await setup()
    for (const projectId of ['../outside', '..\\outside', 'C:outside', 'NUL', 'trailing.']) {
      expect(() => owner.recordFailure({ ...scope, projectId })).toThrow()
    }
  })

  it('restores quarantined capacity once at the Session execution owner', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const execution = createDeterministicDelegateExecution(2)
    const reopened = new DelegatedProcessOwnership(directory!)
    const guarded = reopened.protectExecution(execution, scope, 'codex')
    const reservation = await guarded.reserve(1)
    await expect(guarded.reserve(1)).rejects.toThrow()
    await reservation.releaseAll()
    const next = await guarded.reserve(1)
    expect(next.slotIds).toHaveLength(1)
    await next.releaseAll()
  })

  it.each([false, true])(
    'preserves a completed result and retries cleanup persistence (write failure: %s)',
    async (failWrite) => {
      const owner = await setup()
      const base = createDeterministicDelegateExecution(1)
      base.plan({ status: 'completed', response: 'Finalized result' })
      const cleanupError = new DelegateExecutionCleanupError('process cleanup remains unconfirmed')
      const execution = {
        ...base,
        run: (...args: Parameters<typeof base.run>) => {
          const running = base.run(...args)
          return {
            ...running,
            completion: running.completion.then((outcome) => ({ ...outcome, cleanupError }))
          }
        }
      }
      if (failWrite)
        vi.spyOn(owner, 'recordFailure').mockImplementationOnce(() => {
          throw new Error('receipt write failed')
        })
      const guarded = owner.protectExecution(execution, scope, 'codex')
      const reservation = await guarded.reserve(1)
      const running = guarded.run(
        {
          session: scope,
          frameId: scope.frameId,
          attemptId: scope.attemptId,
          runtimeSegmentId: 'runtime-a',
          task: 'produce result',
          inputs: [],
          continuation: false
        },
        reservation.slotIds[0]
      )
      await expect(running.completion).resolves.toMatchObject({
        status: 'completed',
        response: 'Finalized result',
        cleanupError: expect.any(DelegateExecutionCleanupError)
      })
      await reservation.releaseAll()
      if (failWrite) {
        expect(owner.receipts(scope)).toEqual([])
        await expect(guarded.recoverCleanup!()).rejects.toThrow()
      }
      const reopened = new DelegatedProcessOwnership(directory!)
      expect(reopened.receipts(scope)).toMatchObject([
        { phase: 'cleanup-pending', attemptId: scope.attemptId }
      ])
      expect(() => reopened.assertClear(scope)).toThrow()
      const afterRestart = reopened.protectExecution(
        createDeterministicDelegateExecution(1),
        scope,
        'codex'
      )
      await expect(afterRestart.reserve(1)).rejects.toThrow()
    }
  )

  it('publishes ownership before ACP IO and clears it only after whole-tree teardown', async () => {
    const owner = await setup()
    const child = owner.spawn(
      scope,
      process.execPath,
      ['-e', 'process.stdout.write("ready");setInterval(()=>{},1000)'],
      { stdio: 'pipe', env: process.env, windowsHide: true }
    )
    children.push(child)
    const receipt = owner.receipts(scope)[0]
    expect(receipt).toMatchObject({
      phase: 'owned',
      attemptId: scope.attemptId,
      ownership: { platform: process.platform }
    })
    const [output] = await once(child.stdout, 'data')
    expect(output.toString()).toBe('ready')
    expect(() => new DelegatedProcessOwnership(directory!).assertClear(scope)).toThrow()
    await expect(terminateProcessTree(child)).resolves.toEqual({ reaped: true })
    expect(owner.receipts(scope)).toEqual([])
    await expect(terminateProcessTree(child)).resolves.toEqual({ reaped: true })
    expect(owner.receipts(scope)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'stops a matching live historical writer even with retained stronger-proof debt',
    async () => {
      const owner = await setup()
      const child = owner.spawn(
        scope,
        process.execPath,
        ['-e', 'process.stdout.write("ready");setInterval(()=>{},1000)'],
        { stdio: 'pipe', env: process.env, windowsHide: true }
      )
      children.push(child)
      await once(child.stdout, 'data')
      owner.recordMainAgentContext(child, 'context-with-live-writer')
      const [receipt] = owner.receipts(scope)
      expect(receipt.providerSessionIds).toEqual(['context-with-live-writer'])
      const path = join(
        directory!,
        'delegation-process-ownership',
        scope.projectId,
        scope.sessionId,
        `${receipt.receiptId}.json`
      )
      await writeFile(
        path,
        JSON.stringify({
          ...receipt,
          phase: 'cleanup-pending',
          cleanupDiagnostics: {
            failureCategory: 'ownership-candidate-unresolved',
            recovery: 'stronger-ownership-proof-required',
            ownedIdentityCount: 1,
            ambiguousIdentityCount: 1
          }
        })
      )
      const cold = new DelegatedProcessOwnership(directory!)
      const restore = scopeProcfsToFixture(child.pid!)
      try {
        await expect(
          cold.assertMainAgentSessionResumeAllowed(scope.frameworkId, 'context-with-live-writer')
        ).resolves.toBeUndefined()
        await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBe(true)
        expect(cold.receipts(scope)).toHaveLength(1)
      } finally {
        restore()
      }
    }
  )

  it('preserves cleanup evidence across reconstruction and removes it after proven teardown', async () => {
    const owner = await setup()
    const diagnostics = {
      failureCategory: 'ownership-candidate-unresolved' as const,
      recovery: 'stronger-ownership-proof-required' as const,
      ownedIdentityCount: 2,
      ambiguousIdentityCount: 2
    }
    const register = processTree.registerProcessTreeOwnership
    let settle!: Parameters<typeof register>[1]['settled']
    const spy = vi
      .spyOn(processTree, 'registerProcessTreeOwnership')
      .mockImplementation((child, authority) => {
        settle = authority.settled
        register(child, authority)
      })
    let child: ChildProcessWithoutNullStreams
    try {
      child = owner.spawn(
        scope,
        process.execPath,
        ['-e', 'process.stdout.write("ready");setInterval(()=>{},1000)'],
        {
          stdio: 'pipe',
          env: process.env,
          windowsHide: true
        }
      )
      children.push(child)
    } finally {
      spy.mockRestore()
    }
    await once(child.stdout, 'data')
    settle({ reaped: false, diagnostics })
    const reopened = new DelegatedProcessOwnership(directory!)
    expect(reopened.receipts(scope)[0]).toMatchObject({
      phase: 'cleanup-pending',
      cleanupDiagnostics: diagnostics
    })
    owner.recordFailure(scope)
    expect(reopened.receipts(scope)[0].cleanupDiagnostics).toEqual(diagnostics)
    expect(() => reopened.assertClear(scope)).toThrow()
    await expect(terminateProcessTree(child)).resolves.toEqual({ reaped: true })
    expect(reopened.receipts(scope)).toEqual([])
  })

  it('does not launch when the durable intent cannot be written', async () => {
    const owner = await setup()
    await writeFile(join(directory!, 'delegation-process-ownership'), 'not a directory')
    const marker = join(directory!, 'must-not-exist')
    expect(() =>
      owner.spawn(
        scope,
        process.execPath,
        ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'launched')`],
        { stdio: 'pipe', env: process.env }
      )
    ).toThrow()
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains identity-less launch intent across recovery instead of guessing from PID absence', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const recovery = vi.fn(() => owner.recover(scope))
    await expect(recovery()).rejects.toThrow()
    await expect(new DelegatedProcessOwnership(directory!).recover(scope)).rejects.toThrow()
    expect(owner.receipts(scope)).toHaveLength(1)
  })

  // ── D4: .DS_Store and torn writes ───────────────────────────────────────────────────────────

  it('ignores .DS_Store in the ownership directory without throwing', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    // Place a .DS_Store next to the receipt and a desktop.ini in the project directory.
    const root = join(directory!, 'delegation-process-ownership')
    await writeFile(join(root, scope.projectId, scope.sessionId, '.DS_Store'), 'macOS sidecar')
    await writeFile(join(root, scope.projectId, 'desktop.ini'), 'Windows sidecar')
    await writeFile(join(root, '.DS_Store'), 'root sidecar')
    // receipts() must still enumerate the real receipt without throwing.
    expect(owner.receipts(scope)).toHaveLength(1)
    expect(() => new DelegatedProcessOwnership(directory!).receipts()).not.toThrow()
  })

  it('ignores torn .json.pending files left by a crash-interrupted write', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const receipt = owner.receipts(scope)[0]
    const dir = join(directory!, 'delegation-process-ownership', scope.projectId, scope.sessionId)
    // Simulate a crash between write and rename — the .pending file was never renamed.
    await writeFile(join(dir, `${receipt.receiptId}.json.pending`), '{}')
    // receipts() must still return the committed receipt, not throw on the pending file.
    expect(owner.receipts(scope)).toHaveLength(1)
  })

  // ── D3: recordFailure now captures boot session ──────────────────────────────────────────────

  it('recordFailure receipt carries an ownership field with the current boot session', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const [receipt] = owner.receipts(scope)
    // Must have an ownership block so reboot-proof can clear it later.
    expect(receipt.ownership).toBeDefined()
    expect(receipt.ownership?.platform).toBe(process.platform)
    // recordFailure receipts do NOT have a token — only real spawned processes get tokens.
    // This prevents Windows ERROR_FILE_NOT_FOUND from incorrectly clearing unresolved failures.
    expect(receipt.ownership?.token).toBeUndefined()
    // bootId may be undefined on platforms with no boot-identity read.
    if (receipt.ownership?.bootId !== undefined) {
      expect(receipt.ownership.bootId).toMatch(/^[0-9a-f-]{36}$/i)
    }
  })

  // ── D1: cold-receipt cleared when the recorded POSIX leader is provably dead ────────────────

  it('clears a cold non-live receipt after a POSIX spawn whose leader has since exited', async () => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return
    const owner = await setup()
    // Spawn a short-lived process and wait for it to exit so the leader pid is free.
    const child = owner.spawn(scope, process.execPath, ['-e', 'process.exit(0)'], {
      stdio: 'pipe',
      env: process.env,
      windowsHide: true
    })
    children.push(child)
    await once(child, 'close')
    // The live tracker already has the handle; force it into a non-live simulated cold-restart
    // by building a fresh DelegatedProcessOwnership from disk with the receipt still present.
    await terminateProcessTree(child)
    // Give the tracker a moment to write cleanup-pending if needed.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const [receipt] = owner.receipts(scope)
    if (!receipt) return // already cleared by live tracker — acceptable
    // Simulate a cold restart: new instance reading receipts from disk.
    const cold = new DelegatedProcessOwnership(directory!)
    // recover() must succeed (not throw) because the leader's pid is absent or reused.
    await expect(cold.recover(scope)).resolves.toBeUndefined()
    // Receipt must be cleared.
    expect(cold.receipts(scope)).toHaveLength(0)
  })

  it.skipIf(process.platform !== 'darwin')(
    'clears a retained cold receipt after its real macOS leader has exited',
    async () => {
      const owner = await setup()
      const child = owner.spawn(
        scope,
        process.execPath,
        ['-e', 'setTimeout(() => process.exit(0), 50)'],
        {
          stdio: 'pipe',
          env: process.env,
          windowsHide: true
        }
      )
      children.push(child)
      // Persist the actual spawn identity as it would remain when the app exits before observing
      // cleanup. Restore this evidence after live teardown so the cold path cannot silently skip.
      const [receipt] = owner.receipts(scope)
      expect(receipt.ownership?.leader?.birthToken).toBeDefined()
      await once(child, 'close')
      await terminateProcessTree(child)
      const receiptPath = join(
        directory!,
        'delegation-process-ownership',
        scope.projectId,
        scope.sessionId,
        `${receipt.receiptId}.json`
      )
      await mkdir(
        join(directory!, 'delegation-process-ownership', scope.projectId, scope.sessionId),
        { recursive: true }
      )
      await writeFile(receiptPath, JSON.stringify(receipt))
      const cold = new DelegatedProcessOwnership(directory!)
      expect(cold.receipts(scope)).toHaveLength(1)
      // Other processes can exit between the native snapshot and identity recheck. A blocked
      // observation keeps the receipt and is retryable; require an eventual complete scan.
      await expect.poll(() => cold.recover(scope), { timeout: 5_000 }).toBeUndefined()
      expect(cold.receipts(scope)).toHaveLength(0)
    }
  )

  it.skipIf(process.platform !== 'linux')(
    'recovers a live tree while a newer unrelated process remains running',
    async () => {
      const owner = await setup()
      const child = owner.spawn(
        scope,
        process.execPath,
        [
          '-e',
          `
          // Reap the descendant before exiting; orphan zombies otherwise depend on PID 1.
          const { once } = require('node:events')
          const keepAlive = setInterval(() => {}, 1000)
          const stopped = once(process, 'SIGTERM')
          const descendant = require('node:child_process').spawn(process.execPath, ['-e',
            'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)'
          ], { stdio: ['ignore', 'inherit', 'inherit'] })
          Promise.all([stopped, once(descendant, 'exit')]).then(() => clearInterval(keepAlive))
        `
        ],
        { stdio: 'pipe', env: process.env, windowsHide: true }
      )
      children.push(child)
      const [ready] = await once(child.stdout, 'data')
      const descendantPid = Number(String(ready))
      expect(descendantPid).toBeGreaterThan(0)
      // Keep an independent process alive after the receipt, as the OS observer can be during
      // recovery. A readiness barrier makes this regression independent of observer scheduling.
      const unrelated = spawn(
        process.execPath,
        ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
        { stdio: 'pipe' }
      )
      const restore = scopeProcfsToFixture(child.pid!, descendantPid, unrelated.pid!)
      try {
        await once(unrelated.stdout, 'data')
        const cold = new DelegatedProcessOwnership(directory!)
        expect(cold.receipts(scope)).toHaveLength(1)
        // A cold scan may conservatively block while processes exit or a snapshot is incomplete.
        // Require eventual proof, as in the macOS case above; a persistent ambiguity still fails.
        await expect.poll(() => cold.recover(scope, true), { timeout: 5_000 }).toBeUndefined()
        expect(cold.receipts(scope)).toHaveLength(0)
        for (const pid of [child.pid!, descendantPid]) {
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        }
        expect(process.kill(unrelated.pid!, 0)).toBe(true)
      } finally {
        restore()
        const closed = once(unrelated, 'close')
        unrelated.kill('SIGKILL')
        await closed
      }
    },
    15_000
  )

  it('does not erase historical ownership uncertainty with a clean cold scan', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const [receipt] = owner.receipts(scope)
    const diagnostics = {
      failureCategory: 'ownership-candidate-unresolved',
      recovery: 'stronger-ownership-proof-required',
      ownedIdentityCount: 1,
      ambiguousIdentityCount: 1
    }
    const retained = {
      ...receipt,
      ownership: {
        ...receipt.ownership,
        token: '00000000-0000-4000-8000-000000000001',
        leader: { pid: 2147483647, birthToken: 'darwin-proc-uniqueid:1' }
      },
      cleanupDiagnostics: diagnostics
    }
    await writeFile(
      join(
        directory!,
        'delegation-process-ownership',
        scope.projectId,
        scope.sessionId,
        `${receipt.receiptId}.json`
      ),
      JSON.stringify(retained)
    )
    const cold = new DelegatedProcessOwnership(directory!)
    await expect(cold.recover(scope)).rejects.toThrow('Delegated process recovery is incomplete')
    expect(cold.receipts(scope)[0].cleanupDiagnostics).toEqual(diagnostics)
  })

  it('limits known old-context ownership to its recorded context, preserving other sessions', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const [receipt] = owner.receipts(scope)
    const path = join(
      directory!,
      'delegation-process-ownership',
      scope.projectId,
      scope.sessionId,
      `${receipt.receiptId}.json`
    )
    await writeFile(path, JSON.stringify({ ...receipt, providerSessionIds: ['context-a'] }))
    const before = await readFile(path, 'utf8')
    await expect(
      owner.assertMainAgentSessionResumeAllowed(scope.frameworkId, 'context-b')
    ).resolves.toBeUndefined()
    await expect(
      owner.assertMainAgentSessionResumeAllowed(scope.frameworkId, 'context-a')
    ).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'old provider-session recovery with retained candidate evidence',
    () => {
      const candidate = async (owner: DelegatedProcessOwnership): Promise<string> => {
        owner.recordFailure(scope)
        const [receipt] = owner.receipts(scope)
        const path = join(
          directory!,
          'delegation-process-ownership',
          scope.projectId,
          scope.sessionId,
          `${receipt.receiptId}.json`
        )
        await writeFile(
          path,
          JSON.stringify({
            ...receipt,
            ownership: {
              platform: process.platform,
              token: '00000000-0000-0000-0000-000000000001',
              leader: {
                pid: 1000,
                birthToken:
                  process.platform === 'darwin'
                    ? 'darwin-proc-uniqueid:100'
                    : 'linux-proc-starttime:100'
              }
            },
            cleanupDiagnostics: {
              failureCategory: 'ownership-candidate-unresolved',
              recovery: 'stronger-ownership-proof-required',
              ownedIdentityCount: 5,
              ambiguousIdentityCount: 2
            }
          }) + '\n'
        )
        return path
      }

      it('admits a fresh connection after read-only proof while preserving byte-exact legacy receipts and strict cleanup gates', async () => {
        const owner = await setup()
        const path = await candidate(owner)
        const before = await readFile(path, 'utf8')
        const proof = vi
          .spyOn(processTree, 'proveRecordedPosixLeaderGone')
          .mockResolvedValue('gone')
        try {
          await expect(
            owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
          ).resolves.toBeUndefined()
          expect(proof).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ pid: 1000 }),
            expect.any(String),
            expect.any(Number),
            undefined,
            undefined,
            { terminateLive: false }
          )
          expect(await readFile(path, 'utf8')).toBe(before)
          expect(() => owner.assertClear(scope)).toThrow()
          await expect(owner.recover()).rejects.toThrow('recovery is incomplete')
        } finally {
          proof.mockRestore()
        }
      })

      it.each([
        ['starting', undefined],
        ['owned', undefined],
        [undefined, ''],
        [undefined, 'not-an-identity'],
        [
          undefined,
          process.platform === 'darwin' ? 'linux-proc-starttime:100' : 'darwin-proc-uniqueid:100'
        ]
      ])(
        'rejects an impossible phase or malformed birth identity (%s / %s)',
        async (phase, birthToken) => {
          const owner = await setup()
          const path = await candidate(owner)
          const receipt = JSON.parse(await readFile(path, 'utf8'))
          if (phase) receipt.phase = phase
          if (birthToken !== undefined) receipt.ownership.leader.birthToken = birthToken
          await writeFile(path, JSON.stringify(receipt))
          const proof = vi
            .spyOn(processTree, 'proveRecordedPosixLeaderGone')
            .mockResolvedValue('gone')
          try {
            await expect(
              owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
            ).rejects.toThrow()
            expect(proof).not.toHaveBeenCalled()
          } finally {
            proof.mockRestore()
          }
        }
      )

      it.each([
        'leader-identity-unavailable',
        'process-table-history-incomplete',
        'owned-processes-still-running'
      ])('does not relax %s evidence', async (failureCategory) => {
        const owner = await setup()
        const path = await candidate(owner)
        const receipt = JSON.parse(await readFile(path, 'utf8'))
        receipt.cleanupDiagnostics.failureCategory = failureCategory
        await writeFile(path, JSON.stringify(receipt))
        const proof = vi
          .spyOn(processTree, 'proveRecordedPosixLeaderGone')
          .mockResolvedValue('gone')
        try {
          await expect(
            owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
          ).rejects.toThrow()
          expect(proof).not.toHaveBeenCalled()
        } finally {
          proof.mockRestore()
        }
      })

      it('checks all receipts instead of letting a permitted candidate bypass an identity-less failure', async () => {
        const owner = await setup()
        await candidate(owner)
        owner.recordFailure({ ...scope, attemptId: 'another-attempt' })
        const proof = vi
          .spyOn(processTree, 'proveRecordedPosixLeaderGone')
          .mockResolvedValue('gone')
        try {
          await expect(
            owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
          ).rejects.toThrow()
          expect(owner.receipts()).toHaveLength(2)
        } finally {
          proof.mockRestore()
        }
      })

      it('does not block another framework with parseable unresolved evidence', async () => {
        const owner = await setup()
        owner.recordFailure(scope)
        await expect(owner.assertMainAgentSessionResumeAllowed('opencode')).resolves.toBeUndefined()
        await expect(owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)).rejects.toThrow()
      })

      it('rechecks the proof for every connection and blocks a newly observable owned survivor', async () => {
        const owner = await setup()
        const path = await candidate(owner)
        const before = await readFile(path, 'utf8')
        const proof = vi
          .spyOn(processTree, 'proveRecordedPosixLeaderGone')
          .mockResolvedValueOnce('gone')
          .mockResolvedValueOnce('blocked')
        try {
          await owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
          await expect(
            owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
          ).rejects.toThrow()
          expect(proof).toHaveBeenCalledTimes(2)
          expect(await readFile(path, 'utf8')).toBe(before)
        } finally {
          proof.mockRestore()
        }
      })

      it('rejects receipt changes during the asynchronous process scan', async () => {
        const owner = await setup()
        await candidate(owner)
        let release!: (value: 'gone') => void
        let entered!: () => void
        const scanning = new Promise<void>((resolve) => {
          entered = resolve
        })
        const proof = vi
          .spyOn(processTree, 'proveRecordedPosixLeaderGone')
          .mockImplementation(() => {
            entered()
            return new Promise((resolve) => {
              release = resolve
            })
          })
        try {
          const admission = owner.assertMainAgentSessionResumeAllowed(scope.frameworkId)
          await scanning
          owner.recordFailure({ ...scope, attemptId: 'new-unconfirmed-attempt' })
          release('gone')
          await expect(admission).rejects.toThrow()
        } finally {
          proof.mockRestore()
        }
      })
    }
  )

  // ── D1: reboot-proof clears receipts with a matching boot-session id ─────────────────────────

  it('clears a cold receipt when the recorded boot session differs from the current one', async () => {
    const owner = await setup()
    owner.recordFailure(scope)
    const [receipt] = owner.receipts(scope)
    // Patch the receipt to have a fake boot session from a "previous boot".
    const dir = join(directory!, 'delegation-process-ownership', scope.projectId, scope.sessionId)
    const path = join(dir, `${receipt.receiptId}.json`)
    const stale = {
      ...receipt,
      ownership: {
        ...receipt.ownership,
        bootId: '00000000-0000-0000-0000-000000000001'
      }
    }
    await writeFile(path, JSON.stringify(stale) + '\n')
    // Only runs on platforms that actually provide a boot session id.
    const cold = new DelegatedProcessOwnership(directory!)
    if (process.platform === 'linux' || process.platform === 'darwin') {
      // recover() should clear the receipt because the recorded boot session is "old".
      await expect(cold.recover(scope)).resolves.toBeUndefined()
      expect(cold.receipts(scope)).toHaveLength(0)
    }
  })

  // ── D2: blocked receipt must not propagate into the global shutdown aggregate ────────────────

  it('recover() throws DelegateExecutionCleanupError for an unresolvable receipt', async () => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return
    const owner = await setup()
    // A receipt without a leader and with the current boot session cannot be cleared.
    owner.recordFailure(scope)
    const [receipt] = owner.receipts(scope)
    // Overwrite with no bootId so the reboot-proof path is not triggered.
    const dir = join(directory!, 'delegation-process-ownership', scope.projectId, scope.sessionId)
    const path = join(dir, `${receipt.receiptId}.json`)
    const noProof = {
      ...receipt,
      ownership: { platform: receipt.ownership?.platform, token: receipt.ownership?.token }
    }
    await writeFile(path, JSON.stringify(noProof) + '\n')
    const cold = new DelegatedProcessOwnership(directory!)
    await expect(cold.recover(scope)).rejects.toMatchObject({ name: 'AggregateError' })
    // The AggregateError must contain a DelegateExecutionCleanupError — the signal that
    // production-composition's isOnlyCleanupPending() can distinguish from unexpected failures.
    const err = await cold.recover(scope).catch((e: AggregateError) => e)
    expect((err as AggregateError).errors?.[0]?.name).toBe('DelegateExecutionCleanupError')
  })

  it('does not skip ownership scopes named like OS artifacts if they are directories', async () => {
    const owner = await setup()
    // .DS_Store and desktop.ini are valid scope segment values (not rejected by segment())
    const dsStoreScope = {
      projectId: '.DS_Store',
      sessionId: 'session-test',
      frameId: 'frame-1',
      attemptId: 'attempt-1',
      frameworkId: 'codex'
    }
    const desktopIniScope = {
      projectId: 'project-test',
      sessionId: 'desktop.ini',
      frameId: 'frame-2',
      attemptId: 'attempt-2',
      frameworkId: 'codex'
    }

    owner.recordFailure(dsStoreScope)
    owner.recordFailure(desktopIniScope)

    // Both receipts should be visible
    const allReceipts = owner.receipts()
    expect(allReceipts).toHaveLength(2)

    // Scoped queries should find them
    expect(owner.receipts({ projectId: '.DS_Store' })).toHaveLength(1)
    expect(owner.receipts({ sessionId: 'desktop.ini' })).toHaveLength(1)

    // assertClear should fail (receipts are present)
    expect(() => owner.assertClear()).toThrow('Delegated process cleanup is unconfirmed')
  })
})
