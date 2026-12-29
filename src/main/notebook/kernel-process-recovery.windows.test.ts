import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { inspectWindowsChildJobProcessIds, spawnWindowsOwnedProcess } from '../process-tree-windows'
import * as windowsProcessQuery from '../windows-process-query'
import { resolveWindowsPowerShellExecutable } from '../windows-powershell'
import { KernelProcessLifecycleOwner } from './kernel-process-lifecycle.windows-posix'
import {
  inspectWindowsJob,
  readWindowsBootCheckpoint,
  readWindowsJobScope
} from './kernel-process-recovery.windows'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookRuntimeService } from './runtime-service'

const scope = { laneKey: 'old-session', processKey: 'python:default-python', kernelEpochId: 'old' }

// Requires two complete boots retained in this machine's System log.
it.runIf(process.platform === 'win32' && process.env.RUN_WINDOWS_BOOT_CHECKPOINT === '1')(
  'requires an exact previous boot event pair and protects the current boot',
  async () => {
    const current = await readWindowsBootCheckpoint()
    expect(current).toEqual({
      bootId: expect.any(Number),
      recordId: expect.any(Number),
      digest: expect.stringMatching(/^[a-f0-9]{64}$/)
    })
    if (!current || current === 'restarted') throw new Error('Missing initial checkpoint')
    expect(await readWindowsBootCheckpoint(current)).toBeUndefined()
    const previous = execFileSync(
      resolveWindowsPowerShellExecutable(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'
$entries = @(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-Boot';Id=20,27} -MaxEvents 4)
$digest = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($entries[3].ToXml()+$entries[2].ToXml()))).Replace('-','').ToLowerInvariant()
@{bootId=($entries[3].Properties[2].Value+1);recordId=$entries[2].RecordId;digest=$digest} | ConvertTo-Json -Compress`
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    )
    const anchor = JSON.parse(previous)
    expect(await readWindowsBootCheckpoint(anchor)).toBe('restarted')
    expect(await readWindowsBootCheckpoint({ ...anchor, digest: '0'.repeat(64) })).toEqual(current)
    expect(await readWindowsBootCheckpoint({ ...anchor, recordId: anchor.recordId + 1 })).toEqual(
      current
    )
  },
  15000
)

describe.runIf(process.platform === 'win32')('Windows Notebook Job recovery', () => {
  let root: string
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('rejects a duplicate Job before user code and cancels an unactivated host', async () => {
    root = await mkdtemp(join(tmpdir(), 'notebook-job-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const intent = owner.beginSpawn(scope, undefined, undefined, true, await readWindowsJobScope())
    const name = intent.record.windowsJobName!
    const options = { cwd: root, env: process.env, stdio: 'pipe' as const }
    const sentinel = 'require("node:fs").writeFileSync("executed", "yes")'
    const existing = spawnWindowsOwnedProcess(
      name,
      process.execPath,
      ['-e', 'process.stdin.resume()'],
      options
    )
    const exited = once(existing, 'exit')
    try {
      expect(() =>
        spawnWindowsOwnedProcess(name, process.execPath, ['-e', sentinel], options)
      ).toThrow('Create exclusive Job')
      owner.abandonSpawn(intent)
      expect(owner.hasReceipts()).toBe(false)
      const pending = owner.beginSpawn(
        scope,
        undefined,
        undefined,
        true,
        await readWindowsJobScope()
      )
      const reopened = new KernelProcessLifecycleOwner({ storageRoot: root })
      await reopened.ensureReady()
      const host = spawnWindowsOwnedProcess(
        pending.record.windowsJobName!,
        process.execPath,
        [
          join(__dirname, '../../../resources/notebook/kernel_process_host.js'),
          pending.path,
          pending.record.receiptId,
          process.execPath,
          '-e',
          sentinel
        ],
        options
      )
      expect((await once(host, 'exit'))[0]).toBe(125)
      expect(existsSync(join(root, 'executed'))).toBe(false)
      expect(inspectWindowsChildJobProcessIds(existing)).toContain(existing.pid)
    } finally {
      existing.stdin.end()
      await exited
    }
  }, 30000)

  it('accepts a missing Job only within the recorded Local namespace', async () => {
    root = await mkdtemp(join(tmpdir(), 'notebook-job-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const current = await readWindowsJobScope()
    expect(current).toMatch(/^[0-9a-f]{64}$/)
    const path = join(root, '.open-science-process-tree-terminated-missing.proof')
    const proof = { path, token: 'missing', requestPath: path + '.request' }
    await writeFile(
      path,
      JSON.stringify({ version: 1, token: proof.token, processState: 'termination-unknown' })
    )
    const intent = owner.beginSpawn(scope, undefined, proof, true, current)
    const name = intent.record.windowsJobName!
    expect(await inspectWindowsJob(name, '0'.repeat(64))).toBe('windows-job-scope-mismatch')
    expect(await inspectWindowsJob(name + ';exit', current)).toBe('windows-job-unknown')
    const receipt = owner.recordSpawned(intent, { pid: 4242 })
    await new KernelProcessLifecycleOwner({ storageRoot: root }).ensureReady()
    expect(existsSync(receipt.path)).toBe(false)
    expect(existsSync(proof.path)).toBe(false)
  }, 30000)

  it('requires matching terminal proof and host exit for a missing unscoped Job', async () => {
    root = await mkdtemp(join(tmpdir(), 'notebook-job-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const path = join(root, '.open-science-process-tree-terminated-old.proof')
    const proof = { path, token: 'old', requestPath: path + '.request' }
    const intent = owner.beginSpawn(scope, undefined, proof, true)
    const receipt = owner.recordSpawned(intent, { pid: 4242 })
    const reopened = new KernelProcessLifecycleOwner({
      storageRoot: root,
      readWindowsBootObservation: async () => undefined
    })
    const host = vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue('123')
    const terminal = { version: 1, token: proof.token, processState: 'started-and-reaped' }
    await writeFile(path, JSON.stringify(terminal))
    await reopened.recover({ allowUnverifiedReceipts: true })
    expect(existsSync(receipt.path)).toBe(true)
    host.mockReturnValue(undefined)
    await writeFile(path, JSON.stringify({ ...terminal, token: 'wrong' }))
    await reopened.recover({ allowUnverifiedReceipts: true })
    expect(existsSync(receipt.path)).toBe(true)
    expect(existsSync(proof.requestPath)).toBe(false)
    await writeFile(path, JSON.stringify(terminal))
    await reopened.ensureReady()
    expect(existsSync(receipt.path)).toBe(false)
  }, 30000)

  it('admits one fresh-session install after an interrupted supervisor leaves a child and no terminal proof', async () => {
    root = await mkdtemp(join(tmpdir(), 'notebook-job-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const path = join(root, '.open-science-process-tree-terminated-interrupted.proof')
    const proof = { path, token: 'interrupted', requestPath: path + '.request' }
    await writeFile(
      path,
      JSON.stringify({ version: 1, token: proof.token, processState: 'termination-unknown' })
    )
    const intent = owner.beginSpawn(scope, undefined, proof, true, await readWindowsJobScope())
    const workload = `
      const fs = require('node:fs')
      fs.writeFileSync('ready', String(process.pid))
      setInterval(() => { if (fs.existsSync('finish')) process.exit(0) }, 20)
      setTimeout(() => process.exit(1), 25000)
    `
    const host = spawnWindowsOwnedProcess(
      intent.record.windowsJobName!,
      process.execPath,
      [
        '-e',
        `
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(workload)}],
          { detached: true, stdio: 'ignore', windowsHide: true }).unref()
        process.exit(1)
      `
      ],
      { cwd: root, env: process.env, stdio: 'pipe' }
    )
    const receipt = owner.recordSpawned(intent, { pid: host.pid! })
    const installPackagesImpl = vi.fn(async () => ({ ok: true, needsRestart: false, log: '' }))
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      memoryPolicy: healthyNotebookMemoryPolicy(),
      mirrorProbe: { probe: vi.fn().mockRejectedValue(new Error('offline')) },
      environmentStateTracker: {
        prepareRun: vi.fn(),
        captureCompletedRun: vi.fn(),
        inspectPackages: vi.fn().mockResolvedValue({
          inventory: { source: 'full-scan', validation: 'full-scan' },
          packages: [{ requested: 'boltons==24.0.0', name: 'boltons', status: 'missing' }]
        }),
        markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
        refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
      },
      installPackagesImpl
    })
    try {
      await once(host, 'exit')
      await vi.waitFor(() => expect(existsSync(join(root, 'ready'))).toBe(true), { timeout: 5000 })
      await service.recoverInterruptedOperations()
      expect(existsSync(receipt.path)).toBe(true)
      expect(existsSync(path)).toBe(true)
      const workloadPid = Number(await readFile(join(root, 'ready'), 'utf8'))
      expect(inspectWindowsChildJobProcessIds(host)).toContain(workloadPid)
      expect(service.hasUnreapedKernelProcesses('default-python')).toBe(true)
      const request = {
        projectId: 'default-project',
        sessionId: 'fresh-session',
        workspaceCwd: root,
        language: 'python' as const,
        operation: 'install' as const,
        packages: ['boltons==24.0.0']
      }
      await expect(service.managePackages(request)).resolves.toMatchObject({
        ok: false,
        reason: 'kernel_in_use',
        installerStarted: false
      })
      expect(installPackagesImpl).not.toHaveBeenCalled()
      expect(inspectWindowsChildJobProcessIds(host)).toContain(workloadPid)
      await writeFile(join(root, 'finish'), '')
      await vi.waitFor(() => expect(inspectWindowsChildJobProcessIds(host)).toEqual([]))
      const result = await service.managePackages(request)
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
      expect(installPackagesImpl).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ environment: 'default-python', packages: ['boltons==24.0.0'] }),
        expect.any(Object)
      )
      expect(existsSync(receipt.path)).toBe(false)
      expect(existsSync(path)).toBe(false)
    } finally {
      host.kill()
      await service.dispose()
    }
  }, 30000)

  it('preserves the live kernel and its variables when a client reopens', async () => {
    root = await mkdtemp(join(tmpdir(), 'notebook-job-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const intent = owner.beginSpawn(scope, undefined, undefined, true, await readWindowsJobScope())
    const child = spawnWindowsOwnedProcess(
      intent.record.windowsJobName!,
      process.execPath,
      ['-e', 'let x=41;process.stdin.on("data",()=>console.log(++x));console.log(x)'],
      { cwd: root, env: process.env, stdio: 'pipe' }
    )
    const exited = once(child, 'exit')
    try {
      const receipt = owner.recordSpawned(intent, { pid: child.pid! })
      expect(String((await once(child.stdout, 'data'))[0]).trim()).toBe('41')
      const onRecoveryDeferred = vi.fn()
      const reopened = new KernelProcessLifecycleOwner({ storageRoot: root, onRecoveryDeferred })
      const onActiveReceipt = vi.fn()
      await reopened.recover({ allowUnverifiedReceipts: true, onActiveReceipt })
      expect(onActiveReceipt).toHaveBeenCalledExactlyOnceWith(receipt.receiptId)
      expect(existsSync(receipt.path)).toBe(true)
      expect(onRecoveryDeferred).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'active-process', probe: 'active' })
      )
      child.stdin.write('continue')
      expect(String((await once(child.stdout, 'data'))[0]).trim()).toBe('42')
    } finally {
      if (child.exitCode === null) child.stdin.end()
      await exited
    }
  }, 30000)
})
