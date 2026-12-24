import { processBirthIdentity } from '../process-birth-identity'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultController,
  KernelProcessLifecycleOwner,
  type KernelProcessSpawnIntent
} from './kernel-process-lifecycle.windows-posix'
import { readProcessStartToken } from '@aipoch/environment'
import {
  capturePosixProcessTreeIdentity,
  trackOwnedPosixProcessTree,
  terminateProcessTree
} from '../process-tree'
import * as windowsProcessQuery from '../windows-process-query'

const reapWindowsOwnedJob = vi.hoisted(() => vi.fn<(name: string) => Promise<boolean>>())

vi.mock('../process-tree-windows', () => ({ reapWindowsOwnedJob }))
const inspectWindowsJob = vi.hoisted(() =>
  vi.fn<typeof import('./kernel-process-recovery.windows').inspectWindowsJob>()
)
vi.mock(import('./kernel-process-recovery.windows'), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectWindowsJob,
  readWindowsBootCheckpoint: async () => undefined
}))

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const BOOT_TOKEN = '11111111-1111-4111-8111-111111111111'

describe('KernelProcessLifecycleOwner', () => {
  const bootA = '11111111-1111-4111-8111-111111111111'
  const bootB = '22222222-2222-4222-8222-222222222222'
  let root: string | undefined
  const trackedChildren: ChildProcess[] = []

  it('retains only unresolved prior writers for folder access recovery', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-folder-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const folderWrites = { sessionId: 'A', paths: [join(root, 'data')] }
    const receipt = owner.recordSpawned(
      owner.beginSpawn({
        laneKey: 'lane',
        processKey: 'repl',
        kernelEpochId: 'epoch',
        folderWrites
      }),
      { pid: 4242, posixBirthToken: 'fixture' }
    )
    expect(owner.previousFolderWriters()).toEqual([])
    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root })
    expect(restarted.previousFolderWriters()).toEqual([
      { ...folderWrites, receiptId: receipt.receiptId }
    ])
    owner.complete(receipt, true)
    expect(restarted.previousFolderWriters()).toEqual([])
    const legacy = owner.recordSpawned(
      owner.beginSpawn({
        laneKey: JSON.stringify(['project', 'B']),
        processKey: 'repl',
        kernelEpochId: 'old'
      }),
      { pid: 4243, posixBirthToken: 'fixture' }
    )
    expect(restarted.previousFolderWriters()).toEqual([
      { receiptId: legacy.receiptId, sessionId: 'B', paths: [], unknown: true }
    ])
  })

  afterEach(async () => {
    await Promise.all(trackedChildren.splice(0).map((child) => terminateProcessTree(child)))
    vi.restoreAllMocks()
    reapWindowsOwnedJob.mockReset()
    inspectWindowsJob.mockReset()
    if (root) await rm(root, { recursive: true, force: true })
    root = undefined
  })

  it('exempts only active epochs owned by the current service from an environment receipt check', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-environment-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const scope = {
      laneKey: 'lane',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch'
    }
    owner.recordSpawned(owner.beginSpawn(scope), { pid: 4242, posixBirthToken: 'fixture' })
    const active = { activeEpochIds: new Set([scope.kernelEpochId]) }
    expect(owner.hasReceiptsForEnvironment('default-python', active)).toBe(false)
    expect(owner.hasReceiptsForEnvironment('default-python')).toBe(true)
    expect(owner.hasReceiptsForEnvironment('default-r')).toBe(false)

    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root })
    expect(restarted.hasReceiptsForEnvironment('default-python', active)).toBe(true)
  })

  it('does not fence admission on unpublished temporary records left by a failed write', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-temporary-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const scope = { laneKey: 'lane', processKey: 'python:default-python', kernelEpochId: 'epoch' }
    const intent = owner.beginSpawn(scope)
    await writeFile(`${intent.path}.123-test.tmp`, JSON.stringify(intent.record))
    owner.abandonSpawn(intent)
    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root })
    await restarted.ensureReady()
    const retried = restarted.beginSpawn(scope)
    expect(retried.record.processKey).toBe('python:default-python')
    expect(() => restarted.beginSpawn(scope)).toThrow('KERNEL_STARTUP_FENCE')
  })

  it('allows the real process host to publish its receipt and execute code', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-host-execution-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const intent = owner.beginSpawn({
      laneKey: 'lane',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch'
    })
    const host = spawn(
      process.execPath,
      [
        join(__dirname, '../../../resources/notebook/kernel_process_host.js'),
        intent.path,
        intent.record.receiptId,
        process.execPath,
        '-e',
        'process.stdout.write("42")'
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }
    )
    let output = ''
    host.stdout.on('data', (chunk) => {
      output += chunk.toString()
    })
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.once('error', reject)
      host.once('close', resolve)
    })
    expect(exitCode).toBe(0)
    expect(output).toBe('42')
    const record = JSON.parse(await readFile(intent.activePath(host.pid!), 'utf8'))
    expect(record.pid).toBe(host.pid)
  })

  it('forwards the contained kernel executable and arguments through the process host', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-host-forwarding-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root })
    const intent = owner.beginSpawn({
      laneKey: 'lane',
      processKey: 'repl',
      kernelEpochId: 'epoch'
    })
    const marker = join(root, 'forwarded.json')
    const script = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(1), electron: process.env.ELECTRON_RUN_AS_NODE }))`
    ].join('')
    const host = spawn(
      process.execPath,
      [
        join(__dirname, '../../../resources/notebook/kernel_process_host.js'),
        intent.path,
        intent.record.receiptId,
        process.execPath,
        '-e',
        script,
        'kernel-forwarded-a',
        'kernel-forwarded-b'
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }
    )
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.once('error', reject)
      host.once('close', resolve)
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({
      argv: ['kernel-forwarded-a', 'kernel-forwarded-b'],
      electron: '1'
    })
    const record = JSON.parse(await readFile(intent.activePath(host.pid!), 'utf8'))
    expect(record.commandIdentityMarker).toBe(intent.record.receiptId)
  })

  it('reaps a verified stale owner before opening process admission', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-owner-'))
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform,
      ownerInstanceId: 'owner-a',
      controller: {
        probe: vi.fn(async () => 'owned' as const),
        terminate: vi.fn(async () => ({ reaped: true }))
      }
    })
    await first.ensureReady()
    const intent = first.beginSpawn({
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch-a'
    })
    first.recordSpawned(intent, {
      pid: 4242,
      posixBirthToken: 'fixture-birth',
      processStartToken: '100',
      commandIdentityMarker: 'marker-a'
    })

    const terminate = vi.fn(async () => ({ reaped: true }))
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform,
      ownerInstanceId: 'owner-b',
      controller: { probe: vi.fn(async () => 'owned' as const), terminate }
    })
    await restarted.ensureReady()

    expect(terminate).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerInstanceId: 'owner-a',
        kernelEpochId: 'epoch-a',
        laneKey: '["project-1","session-1","root",null,null]',
        processKey: 'python:default-python',
        pid: 4242
      }),
      ...(platform === 'darwin' ? [expect.any(Function)] : [])
    )
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
  })

  it.each([
    { probe: 'owned', reaped: true, draft: 'matching', removed: true },
    { probe: 'dead', reaped: false, draft: 'matching', removed: true },
    { probe: 'reused', reaped: false, draft: 'matching', removed: true },
    { probe: 'owned', reaped: false, draft: 'matching', removed: false },
    { probe: 'unknown', reaped: false, draft: 'matching', removed: false },
    { probe: 'owned', reaped: true, draft: 'foreign', removed: false },
    { probe: 'owned', reaped: true, draft: 'empty', removed: false },
    { probe: 'owned', reaped: true, draft: 'partial', removed: false },
    { probe: 'unknown', reaped: false, draft: 'partial', removed: false }
  ] as const)(
    'handles interrupted host receipt writes after recovery ($probe, reaped=$reaped, draft=$draft)',
    async ({ probe, reaped, draft, removed }) => {
      root = await mkdtemp(join(tmpdir(), 'kernel-process-interrupted-receipt-'))
      const first = new KernelProcessLifecycleOwner({
        storageRoot: root,
        platform: 'linux',
        ownerInstanceId: 'owner-a'
      })
      await first.ensureReady()
      const intent = first.beginSpawn({
        laneKey: 'lane',
        processKey: 'repl',
        kernelEpochId: 'epoch-interrupted'
      })
      const receipt = first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
      const temporary = `${receipt.path}.4242.tmp`
      const contents = await readFile(receipt.path, 'utf8')
      const draftContents = {
        matching: contents,
        foreign: JSON.stringify({ ...JSON.parse(contents), ownerToken: 'different-owner' }),
        empty: '',
        partial: contents.slice(0, contents.indexOf('ownerToken'))
      }[draft]
      await writeFile(temporary, draftContents)
      // The host publishes the active filename before persisting its PID in the receipt.
      await writeFile(receipt.path, JSON.stringify(intent.record))
      const terminate = vi.fn(async () => {
        expect(await readFile(temporary, 'utf8')).toBe(draftContents)
        return { reaped }
      })
      const restarted = new KernelProcessLifecycleOwner({
        storageRoot: root,
        platform: 'linux',
        ownerInstanceId: 'owner-b',
        controller: { probe: async () => probe, terminate }
      })
      if (probe === 'unknown' || (probe === 'owned' && !reaped)) {
        await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
      } else {
        await restarted.ensureReady()
        const next = restarted.beginSpawn({
          laneKey: intent.record.laneKey,
          processKey: intent.record.processKey,
          kernelEpochId: 'next-epoch'
        })
        restarted.abandonSpawn(next)
      }
      expect(terminate).toHaveBeenCalledTimes(probe === 'owned' ? 1 : 0)
      if (removed) {
        await expect(readFile(temporary, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      } else {
        expect(await readFile(temporary, 'utf8')).toBe(draftContents)
      }
    }
  )

  it('retains an unverified old writer and keeps admission fenced', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-fence-'))
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a',
      controller: {
        probe: vi.fn(async () => 'unknown' as const),
        terminate: vi.fn(async () => ({ reaped: false }))
      }
    })
    await first.ensureReady()
    const intent = first.beginSpawn({
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'repl',
      kernelEpochId: 'epoch-repl'
    })
    first.recordSpawned(intent, {
      pid: 5252,
      posixBirthToken: 'fixture-birth',
      commandIdentityMarker: 'marker-repl'
    })

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b',
      controller: {
        probe: vi.fn(async () => 'unknown' as const),
        terminate: vi.fn(async () => ({ reaped: false }))
      }
    })

    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    const [entry] = await readdir(join(root, 'runtime', 'kernel-processes'))
    expect(
      JSON.parse(await readFile(join(root, 'runtime', 'kernel-processes', entry!), 'utf8'))
    ).toMatchObject({
      ownerInstanceId: 'owner-a',
      processKey: 'repl',
      pid: 5252
    })
  })

  it('keeps an exact process fence while tolerant recovery admits unrelated kernels', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-scoped-recovery-'))
    const scope = {
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'r:default-r',
      kernelEpochId: 'epoch-r'
    }
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a',
      controller: {
        probe: vi.fn(async () => 'unknown' as const),
        terminate: vi.fn(async () => ({ reaped: false }))
      }
    })
    await first.ensureReady()
    const intent = first.beginSpawn(scope)
    first.recordSpawned(intent, { pid: 5252, posixBirthToken: 'fixture-birth' })

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b',
      controller: {
        probe: vi.fn(async () => 'unknown' as const),
        terminate: vi.fn(async () => ({ reaped: false }))
      }
    })

    await expect(restarted.recover({ allowUnverifiedReceipts: true })).resolves.toBeUndefined()
    const unrelated = restarted.beginSpawn({
      ...scope,
      processKey: 'repl',
      kernelEpochId: 'epoch-repl'
    })
    restarted.abandonSpawn(unrelated)
    expect(() => restarted.beginSpawn(scope)).toThrow('KERNEL_STARTUP_FENCE')
  })

  it('skips probes for receipts outside the recovering lane', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-scoped-probes-'))
    const target = {
      laneKey: 'target-lane',
      processKey: 'r:default-r',
      kernelEpochId: 'epoch-target'
    }
    const unrelated = {
      laneKey: 'unrelated-lane',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch-unrelated'
    }
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a'
    })
    await first.ensureReady()
    first.recordSpawned(first.beginSpawn(target), { pid: 5252, posixBirthToken: 'target-birth' })
    first.recordSpawned(first.beginSpawn(unrelated), {
      pid: 6262,
      posixBirthToken: 'unrelated-birth'
    })

    const probe = vi.fn(async () => 'unknown' as const)
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b',
      controller: { probe, terminate: vi.fn(async () => ({ reaped: false })) }
    })

    await restarted.ensureReadyForLane(target.laneKey)

    expect(probe).toHaveBeenCalledOnce()
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ laneKey: target.laneKey }),
      ...(process.platform === 'darwin' ? [expect.any(Function)] : [])
    )
    expect(() => restarted.beginSpawn(target)).toThrow('KERNEL_STARTUP_FENCE')
  })

  it('reuses completed lane recovery until that lane publishes a new receipt', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-scoped-cache-'))
    const probe = vi.fn(async () => 'dead' as const)
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-restarted',
      controller: {
        probe,
        terminate: vi.fn(async () => ({ reaped: true }))
      }
    })
    const lane = 'target-lane'

    await restarted.ensureReadyForLane(lane)
    await restarted.ensureReadyForLane(lane)
    expect(probe).not.toHaveBeenCalled()

    const other = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-other'
    })
    const external = other.beginSpawn({
      laneKey: lane,
      processKey: 'python:default-python',
      kernelEpochId: 'epoch-external'
    })
    other.recordSpawned(external, { pid: 5252, posixBirthToken: 'external-birth' })

    await restarted.ensureReadyForLane(lane)
    expect(probe).toHaveBeenCalledOnce()
  })

  it('does not cancel a pending startup while tolerant recovery scans another lane', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-pending-recovery-'))
    const owner = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a'
    })
    const intent = owner.beginSpawn({
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'r:default-r',
      kernelEpochId: 'epoch-r'
    })
    await owner.ensureReadyForLane('["project-2","session-2","root",null,null]')
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toContain(
      intent.path.split(/[\\/]/).pop()!
    )

    const receipt = owner.recordSpawned(intent, { pid: 5252, posixBirthToken: 'fixture-birth' })
    owner.complete(receipt, true)
  })

  it('cleans a pending startup left by a crashed owner before admitting that lane', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-stale-pending-'))
    const scope = {
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'r:default-r',
      kernelEpochId: 'epoch-r'
    }
    const crashed = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a'
    })
    crashed.beginSpawn(scope)

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b'
    })
    await restarted.ensureReadyForLane(scope.laneKey)

    const retry = restarted.beginSpawn(scope)
    restarted.abandonSpawn(retry)
  })

  it('admits another lane when a pending host promotes its receipt during recovery', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-promoted-pending-'))
    const previous = new KernelProcessLifecycleOwner({ storageRoot: root })
    const intents = ['lane-a', 'lane-b']
      .map((laneKey) =>
        previous.beginSpawn({ laneKey, processKey: 'r:default-r', kernelEpochId: 'epoch-r' })
      )
      .sort((left, right) => left.path.localeCompare(right.path))
    const [active, pending] = intents
    previous.recordSpawned(active!, { pid: 4242, posixBirthToken: 'fixture-birth' })
    const probe = vi.fn(async () => {
      // Recovery already captured both filenames. A host publishes the pending receipt while
      // recovery awaits the preceding active process probe, before it reads the pending path.
      previous.recordSpawned(pending!, { pid: 5252, posixBirthToken: 'fixture-birth' })
      return 'unknown' as const
    })
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      controller: { probe, terminate: vi.fn(async () => ({ reaped: false })) }
    })

    await expect(restarted.ensureReadyForLane('lane-a')).resolves.toBeUndefined()
    expect(probe).toHaveBeenCalledOnce()
    const unrelated = restarted.beginSpawn({
      laneKey: 'unrelated-lane',
      processKey: 'repl',
      kernelEpochId: 'epoch-repl'
    })
    restarted.abandonSpawn(unrelated)
    expect(() => restarted.beginSpawn(pending!.record)).toThrow('KERNEL_STARTUP_FENCE')
  })

  it('reports an unreadable receipt in the background and keeps strict recovery fail-closed', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-invalid-receipt-'))
    const directory = join(root, 'runtime', 'kernel-processes')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'unparseable.json'), '{"processKey":"r:default-r"}')
    const onRecoveryDeferred = vi.fn()
    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root, onRecoveryDeferred })

    await expect(restarted.recover({ allowUnverifiedReceipts: true })).resolves.toBeUndefined()
    expect(onRecoveryDeferred).toHaveBeenCalledExactlyOnceWith({ reason: 'invalid-receipt' })
    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    expect(await readdir(directory)).toEqual(['unparseable.json'])
  })

  it('preserves an invalid pending intent outside the active ledger after cancelling it', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-invalid-intent-'))
    const scope = { laneKey: 'lane-a', processKey: 'repl', kernelEpochId: 'epoch-a' }
    const first = new KernelProcessLifecycleOwner({ storageRoot: root })
    const intent = first.beginSpawn(scope)
    const invalidContents = '{'
    await writeFile(intent.path, invalidContents)
    const onRecoveryDeferred = vi.fn()
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'restart-owner',
      onRecoveryDeferred
    })

    await restarted.ensureReady()

    expect(restarted.hasReceipts()).toBe(false)
    await expect(readFile(intent.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(`${intent.path}.cancelled-restart-owner`, 'utf8')).resolves.toBe(
      invalidContents
    )
    expect(onRecoveryDeferred).toHaveBeenCalledExactlyOnceWith({ reason: 'invalid-receipt' })
    restarted.abandonSpawn(restarted.beginSpawn(scope))
  })

  it('rejects a mismatched epoch hash without accepting its filename as legacy', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-invalid-epoch-'))
    const first = new KernelProcessLifecycleOwner({ storageRoot: root })
    const scope = { laneKey: 'lane-a', processKey: 'repl', kernelEpochId: 'epoch-a' }
    const receipt = first.recordSpawned(first.beginSpawn(scope), {
      pid: 4242,
      posixBirthToken: 'fixture-birth'
    })
    const epochHash = createHash('sha256').update(scope.kernelEpochId).digest('hex')
    const wrongHash = createHash('sha256').update('wrong-epoch').digest('hex')
    const mismatchedPath = receipt.path.replace(`.${epochHash}.active.`, `.${wrongHash}.active.`)
    await rename(receipt.path, mismatchedPath)

    const onRecoveryDeferred = vi.fn()
    const probe = vi.fn(async () => 'dead' as const)
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      onRecoveryDeferred,
      controller: { probe, terminate: vi.fn() }
    })
    await restarted.ensureReadyForLane(scope.laneKey)
    expect(onRecoveryDeferred).toHaveBeenCalledExactlyOnceWith({ reason: 'invalid-receipt' })
    expect(probe).not.toHaveBeenCalled()
    expect(restarted.hasReceipts()).toBe(true)
    const permitted = restarted.beginSpawn(scope)
    restarted.abandonSpawn(permitted)
    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
  })

  it('retries an owned process whose termination is still unconfirmed', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-termination-unconfirmed-'))
    const scope = { laneKey: 'lane-a', processKey: 'repl', kernelEpochId: 'epoch-a' }
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'linux' })
    const receipt = first.recordSpawned(first.beginSpawn(scope, 'private-fixture-owner-token'), {
      pid: 4242,
      posixBirthToken: 'fixture-birth'
    })
    const terminate = vi.fn().mockResolvedValue({ reaped: false })
    const onRecoveryDeferred = vi.fn()
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'linux',
      controller: { probe: async () => 'owned', terminate },
      onRecoveryDeferred
    })

    await restarted.ensureReadyForLane(scope.laneKey)
    await restarted.ensureReadyForLane(scope.laneKey)
    expect(terminate).toHaveBeenCalledTimes(2)
    expect(restarted.hasReceipts()).toBe(true)
    expect(onRecoveryDeferred).toHaveBeenCalledExactlyOnceWith({
      reason: 'termination-unconfirmed',
      lane: scope.laneKey,
      processKey: scope.processKey,
      kernelEpochId: scope.kernelEpochId,
      receiptId: receipt.receiptId,
      probe: 'owned',
      reaped: false
    })

    terminate.mockResolvedValueOnce({ reaped: true })
    await restarted.ensureReadyForLane(scope.laneKey)
    expect(restarted.hasReceipts()).toBe(false)
  })

  it('drops a reboot-stale POSIX group receipt without terminating its recycled numeric id', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-reused-group-'))
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a',
      platform: 'linux',
      readBootToken: () => bootA,
      controller: {
        probe: vi.fn(async () => 'owned' as const),
        terminate: vi.fn(async () => ({ reaped: true }))
      }
    })
    await first.ensureReady()
    const intent = first.beginSpawn({
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch-reused-group'
    })
    first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b',
      platform: 'linux',
      readBootToken: () => bootB
    })

    await restarted.ensureReady()

    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
  })

  it.each(['linux', 'darwin'] as const)(
    'does not probe or signal a numeric %s group after a proven reboot',
    async (platform) => {
      const kill = vi.spyOn(process, 'kill')
      const controller = defaultController(platform, () => bootB)

      await expect(
        controller.probe({
          version: 1,
          receiptId: 'receipt-a',
          ownerInstanceId: 'owner-a',
          ownerToken: 'owner-token-a',
          platform,
          spawnedAt: 1,
          laneKey: 'lane-a',
          processKey: 'repl',
          kernelEpochId: 'epoch-a',
          pid: process.pid,
          bootToken: bootA
        })
      ).resolves.toBe('dead')

      expect(kill).not.toHaveBeenCalledWith(-process.pid, 0)
    }
  )

  it('preserves a proofless legacy Windows receipt without signalling its recorded PID', async () => {
    const kill = vi.spyOn(process, 'kill')
    const record = {
      version: 1 as const,
      receiptId: 'receipt-windows-exited',
      ownerInstanceId: 'owner-a',
      ownerToken: 'owner-token-a',
      platform: 'win32' as const,
      spawnedAt: 1,
      laneKey: 'lane-a',
      processKey: 'repl',
      kernelEpochId: 'epoch-a',
      pid: 4242
    }
    const controller = defaultController('win32')
    await expect(controller.probe(record)).resolves.toBe('unknown')
    await expect(controller.terminate(record)).resolves.toEqual({ reaped: false })
    expect(kill).not.toHaveBeenCalled()
  })

  const oldWindowsStartTicks = '639293606473454458'
  const newWindowsStartTicks = '639293606473454459'
  it.each([
    ['exited', undefined, true, true],
    ['reused', newWindowsStartTicks, true, false],
    ['still running', oldWindowsStartTicks, true, false],
    ['inaccessible', new Error('Open process for query failed (5)'), true, false],
    ['exited with wrong proof token', undefined, false, false]
  ] as const)(
    'settles a legacy Windows receipt only after valid proof and verified host exit (%s)',
    async (_state, finalStartTicks, validProof, settled) => {
      root = await mkdtemp(join(tmpdir(), 'kernel-windows-host-proof-race-'))
      const proofPath = join(root, '.open-science-process-tree-terminated-fixture.proof')
      const proof = { path: proofPath, requestPath: `${proofPath}.request`, token: 'fixture' }
      const scope = { laneKey: 'lane-a', processKey: 'repl', kernelEpochId: 'epoch-a' }
      const options = { storageRoot: root, platform: 'win32' as const }
      const first = new KernelProcessLifecycleOwner(options)
      const intent = first.beginSpawn(scope, undefined, proof)
      const pid = 4242
      const receipt = first.recordSpawned(intent, {
        pid,
        commandIdentityMarker: intent.record.receiptId
      })
      const hostIdentity = vi
        .spyOn(windowsProcessQuery, 'windowsProcessStartTicks')
        .mockReturnValue(oldWindowsStartTicks)
      vi.spyOn(windowsProcessQuery, 'windowsProcessCommandLine').mockReturnValue(
        `electron.exe kernel_process_host.js "${intent.path}" ${receipt.receiptId} python.exe`
      )
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
      const restarted = new KernelProcessLifecycleOwner({
        ...options,
        readWindowsBootObservation: async () => undefined
      })
      const terminalProof = JSON.stringify({
        version: 1,
        token: validProof ? proof.token : 'different-token',
        processState: 'started-and-reaped'
      })

      await restarted.ensureReadyForLane(scope.laneKey)
      await expect(readFile(proof.requestPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(receipt.path, 'utf8')).resolves.toContain(receipt.receiptId)
      if (finalStartTicks instanceof Error) {
        hostIdentity.mockImplementation(() => {
          throw finalStartTicks
        })
      } else {
        hostIdentity.mockReturnValue(finalStartTicks)
      }
      await writeFile(proof.path, terminalProof)
      await restarted.ensureReadyForLane(scope.laneKey)

      if (settled) {
        for (const path of [receipt.path, proof.path, proof.requestPath]) {
          await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
        }
      } else {
        await expect(readFile(receipt.path, 'utf8')).resolves.toContain(receipt.receiptId)
        await expect(readFile(proof.path, 'utf8')).resolves.toBe(terminalProof)
      }
      expect(kill).not.toHaveBeenCalled()
      expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
    }
  )

  it.each(['reused before command query', 'reused during command query'] as const)(
    'retains a legacy Windows receipt when host ownership cannot be verified (%s)',
    async (state) => {
      root = await mkdtemp(join(tmpdir(), 'kernel-windows-unverified-host-'))
      const proofPath = join(root, '.open-science-process-tree-terminated-fixture.proof')
      const proof = { path: proofPath, requestPath: `${proofPath}.request`, token: 'fixture' }
      const options = { storageRoot: root, platform: 'win32' as const }
      const first = new KernelProcessLifecycleOwner(options)
      const scope = { laneKey: 'lane-a', processKey: 'repl', kernelEpochId: 'epoch-a' }
      const intent = first.beginSpawn(scope, undefined, proof)
      const receipt = first.recordSpawned(intent, {
        pid: 4242,
        commandIdentityMarker: intent.record.receiptId
      })
      const hostIdentity = vi
        .spyOn(windowsProcessQuery, 'windowsProcessStartTicks')
        .mockReturnValue(newWindowsStartTicks)
      const commandLine = vi
        .spyOn(windowsProcessQuery, 'windowsProcessCommandLine')
        .mockReturnValue('unrelated.exe')
      if (state === 'reused during command query') {
        hostIdentity.mockReturnValueOnce(oldWindowsStartTicks)
        commandLine.mockReturnValueOnce(`electron.exe kernel_process_host.js ${receipt.receiptId}`)
      }
      const terminalProof = JSON.stringify({
        version: 1,
        token: proof.token,
        processState: 'started-and-reaped'
      })
      await writeFile(proof.path, terminalProof)
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
      const restarted = new KernelProcessLifecycleOwner({
        ...options,
        readWindowsBootObservation: async () => undefined
      })

      await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
      await expect(readFile(receipt.path, 'utf8')).resolves.toContain(receipt.receiptId)
      await expect(readFile(proof.path, 'utf8')).resolves.toBe(terminalProof)
      expect(kill).not.toHaveBeenCalled()
      expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
    }
  )

  it('admits the original Windows kernel only after observing a later boot on the same host', async () => {
    vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue(undefined)
    root = await mkdtemp(join(tmpdir(), 'kernel-windows-reboot-'))
    const options = { storageRoot: root, platform: 'win32' as const }
    const previous = new KernelProcessLifecycleOwner(options)
    const scope = {
      laneKey: 'old-session',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch'
    }
    previous.recordSpawned(previous.beginSpawn(scope), { pid: 4242 })
    const host = 'a'.repeat(64)
    const recover = (hostHash?: string, boot = bootA): Promise<KernelProcessSpawnIntent> => {
      const owner = new KernelProcessLifecycleOwner({
        ...options,
        readWindowsBootObservation: async () =>
          hostHash ? { hostHash, bootIdentity: `windows-boot:${boot}` } : undefined
      })
      return owner.ensureReady().then(() => owner.beginSpawn(scope))
    }

    await expect(recover(host)).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await expect(recover(host)).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await expect(recover()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await expect(recover('b'.repeat(64), bootB)).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await expect(recover(host, bootB)).resolves.toMatchObject({ record: scope })
  })

  it.each(['started-and-reaped', 'never-started'] as const)(
    'clears a Windows receipt after the persisted supervisor proof reports %s',
    async (processState) => {
      root = await mkdtemp(join(tmpdir(), 'kernel-process-windows-proof-'))
      const proofPath = join(root, '.open-science-process-tree-terminated-proof.proof')
      const proof = {
        path: proofPath,
        token: 'proof-token',
        requestPath: `${proofPath}.request`
      }
      const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
      await first.ensureReady()
      const intent = first.beginSpawn(
        {
          laneKey: 'lane-a',
          processKey: 'repl',
          kernelEpochId: 'epoch-a'
        },
        'owner-token-a',
        proof
      )
      first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
      await writeFile(proof.path, JSON.stringify({ version: 1, token: proof.token, processState }))

      vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue(undefined)
      const restarted = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
      await restarted.ensureReady()

      expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
      await expect(readFile(proof.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it.each([
    'windows-job-scope-mismatch',
    'windows-job-access-denied',
    'windows-job-unknown'
  ] as const)(
    'keeps a named Job fenced and reports %s without requesting termination',
    async (reason) => {
      root = await mkdtemp(join(tmpdir(), 'kernel-job-inconclusive-'))
      const options = { storageRoot: root, platform: 'win32' as const }
      const owner = new KernelProcessLifecycleOwner(options)
      const scope = { laneKey: 'lane', processKey: 'python:default-python', kernelEpochId: 'epoch' }
      const intent = owner.beginSpawn(scope, undefined, undefined, true, 'a'.repeat(64))
      const receipt = owner.recordSpawned(intent, { pid: 4242 })
      const onRecoveryDeferred = vi.fn()
      inspectWindowsJob.mockResolvedValue(reason)
      const reopened = new KernelProcessLifecycleOwner({ ...options, onRecoveryDeferred })
      await reopened.recover({ allowUnverifiedReceipts: true })
      expect(onRecoveryDeferred).toHaveBeenCalledWith(expect.objectContaining({ reason }))
      expect(reopened.hasReceiptsForEnvironment('default-python')).toBe(true)
      expect(inspectWindowsJob).toHaveBeenCalledWith(intent.record.windowsJobName, 'a'.repeat(64))
      expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
      expect(JSON.parse(await readFile(receipt.path, 'utf8')).receiptId).toBe(receipt.receiptId)
    }
  )

  it('requires continuous boot evidence for a missing unscoped Job with a repeated GUID', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-job-checkpoint-'))
    const checkpoint = { bootId: 20, recordId: 100, digest: 'a'.repeat(64) }
    const options = {
      storageRoot: root,
      platform: 'win32' as const,
      readWindowsBootObservation: async () => ({
        hostHash: 'a'.repeat(64),
        bootIdentity: `windows-boot:${bootA}`
      }),
      readWindowsBootCheckpoint: vi.fn(async (previous?: typeof checkpoint) =>
        previous ? ('restarted' as const) : checkpoint
      )
    }
    const owner = new KernelProcessLifecycleOwner(options)
    const scope = { laneKey: 'lane', processKey: 'python:default-python', kernelEpochId: 'epoch' }
    owner.recordSpawned(owner.beginSpawn(scope, undefined, undefined, true), { pid: 4242 })
    vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue(undefined)
    const scan = (): Promise<void> =>
      new KernelProcessLifecycleOwner(options).recover({ allowUnverifiedReceipts: true })
    inspectWindowsJob.mockResolvedValue('windows-job-unscoped')
    await scan()
    expect(owner.hasReceipts()).toBe(true)
    inspectWindowsJob.mockResolvedValue('active')
    await scan()
    expect(owner.hasReceipts()).toBe(true)
    inspectWindowsJob.mockResolvedValue('windows-job-unscoped')
    await scan()
    expect(options.readWindowsBootCheckpoint).toHaveBeenLastCalledWith(checkpoint)
    expect(owner.hasReceipts()).toBe(false)
    expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
  })

  it('retains a missing unscoped Job until a verified restart on the original machine', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-job-boot-'))
    const options = { storageRoot: root, platform: 'win32' as const }
    const owner = new KernelProcessLifecycleOwner(options)
    const scope = { laneKey: 'lane', processKey: 'repl', kernelEpochId: 'epoch' }
    owner.recordSpawned(owner.beginSpawn(scope, undefined, undefined, true), { pid: 4242 })
    inspectWindowsJob.mockResolvedValue('windows-job-unscoped')
    vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue(undefined)
    const reopen = (boot: string, host = 'a'): KernelProcessLifecycleOwner =>
      new KernelProcessLifecycleOwner({
        ...options,
        readWindowsBootObservation: async () => ({
          hostHash: host.repeat(64),
          bootIdentity: `windows-boot:${boot}`
        })
      })
    await reopen(bootA).recover({ allowUnverifiedReceipts: true })
    await expect(reopen(bootA).ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await expect(reopen(bootB, 'b').ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await reopen(bootB).ensureReady()
    expect(owner.hasReceipts()).toBe(false)
  })

  it('shares concurrent Job recovery and protects a replacement owner from a late result', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-job-replaced-'))
    const options = { storageRoot: root, platform: 'win32' as const }
    const first = new KernelProcessLifecycleOwner(options)
    const scope = { laneKey: 'lane', processKey: 'repl', kernelEpochId: 'epoch' }
    const intent = first.beginSpawn(scope, undefined, undefined, true)
    const receipt = first.recordSpawned(intent, { pid: 4242 })
    const replacement = { ...intent.record, pid: 4242, ownerInstanceId: 'other-owner' }
    const restarted = new KernelProcessLifecycleOwner(options)
    let finish!: () => void
    const result = new Promise<'dead'>((resolve) => {
      finish = () => resolve('dead')
    })
    inspectWindowsJob.mockReturnValue(result)
    const recover = (): Promise<void> => restarted.recover({ allowUnverifiedReceipts: true })
    const checks = Promise.all([recover(), recover()])
    await writeFile(receipt.path, JSON.stringify(replacement))
    finish()
    await checks
    expect(JSON.parse(await readFile(receipt.path, 'utf8'))).toEqual(replacement)
    expect(inspectWindowsJob).toHaveBeenCalledOnce()
    expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
  })

  it.each(['ensureReady', 'recover'] as const)(
    'retries a named Windows Job after %s cannot confirm exit',
    async (initialRecovery) => {
      const readHostIdentity = vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks')
      const readHostCommandLine = vi.spyOn(windowsProcessQuery, 'windowsProcessCommandLine')
      root = await mkdtemp(join(tmpdir(), 'kernel-process-job-'))
      const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
      const scope = { laneKey: 'lane', processKey: 'repl', kernelEpochId: 'epoch' }
      const intent = first.beginSpawn(scope, undefined, undefined, true)
      first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
      inspectWindowsJob.mockResolvedValueOnce('windows-job-unknown')
      const restarted = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
      await expect(restarted[initialRecovery]()).rejects.toThrow('KERNEL_STARTUP_FENCE')
      expect(() => restarted.beginSpawn(scope)).toThrow('KERNEL_STARTUP_FENCE')

      inspectWindowsJob.mockResolvedValueOnce('dead')
      const retry = restarted.ensureReady()
      expect(restarted.ensureReady()).toBe(retry)
      await retry
      expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
      expect(inspectWindowsJob).toHaveBeenCalledTimes(2)
      expect(inspectWindowsJob).toHaveBeenLastCalledWith(
        `Local\\OpenScience.Notebook.${intent.record.receiptId}`,
        undefined
      )
      expect(readHostIdentity).not.toHaveBeenCalled()
      expect(readHostCommandLine).not.toHaveBeenCalled()
      expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
    }
  )

  it.each([
    'different-receipt',
    'different-namespace',
    'different-platform',
    'different-filename',
    'invalid-scope'
  ])('does not authorize a named Job from a %s receipt', async (mismatch) => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-invalid-job-'))
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    const intent = first.beginSpawn(
      { laneKey: 'lane', processKey: 'repl', kernelEpochId: 'epoch' },
      undefined,
      undefined,
      true
    )
    const receipt = first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
    const record = JSON.parse(await readFile(receipt.path, 'utf8'))
    if (mismatch === 'different-receipt') record.windowsJobName += '-other'
    if (mismatch === 'different-namespace') {
      record.windowsJobName = `Local\\OpenScience.Delegation.${record.receiptId}`
    }
    if (mismatch === 'different-platform') record.platform = 'linux'
    if (mismatch === 'different-filename') {
      record.receiptId = bootB
      record.windowsJobName = `Local\\OpenScience.Notebook.${bootB}`
    }
    if (mismatch === 'invalid-scope') record.windowsJobScope = ''
    await writeFile(receipt.path, JSON.stringify(record))
    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    expect(inspectWindowsJob).not.toHaveBeenCalled()
    expect(reapWindowsOwnedJob).not.toHaveBeenCalled()
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toHaveLength(1)
  })

  it('retains a Windows tree proof until receipt completion settles', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-windows-proof-settlement-'))
    const proofPath = join(root, '.open-science-process-tree-terminated-proof.proof')
    const proof = {
      path: proofPath,
      token: 'proof-token',
      requestPath: `${proofPath}.request`
    }
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    await owner.ensureReady()
    const intent = owner.beginSpawn(
      {
        laneKey: 'lane-a',
        processKey: 'repl',
        kernelEpochId: 'epoch-a'
      },
      'owner-token-a',
      proof
    )
    const receipt = owner.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
    await writeFile(
      proof.path,
      JSON.stringify({ version: 1, token: proof.token, processState: 'started-and-reaped' })
    )

    await expect(readFile(proof.path, 'utf8')).resolves.toContain(proof.token)
    owner.complete(receipt, true)
    await expect(readFile(proof.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechecks a failed Windows startup when the supervisor proof becomes terminal', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-late-proof-'))
    const proofPath = join(root, '.open-science-process-tree-terminated-proof.proof')
    const proof = { path: proofPath, token: 'proof-token', requestPath: `${proofPath}.request` }
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    const intent = first.beginSpawn(
      { laneKey: 'lane-a', processKey: 'python:default-python', kernelEpochId: 'epoch-a' },
      undefined,
      proof
    )
    first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
    vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue(undefined)
    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    await writeFile(
      proof.path,
      JSON.stringify({ version: 1, token: proof.token, processState: 'started-and-reaped' })
    )

    const retryError = await restarted.ensureReady().then(
      () => undefined,
      (error: unknown) => error
    )
    // A fresh owner accepts the exact same terminal proof; only the cached failed call is stale.
    await new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' }).ensureReady()
    expect(retryError).toBeUndefined()
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
  })

  it('rechecks late Windows proof on the same lane without a ledger directory change', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-scoped-late-proof-'))
    const scope = { laneKey: 'lane-a', processKey: 'repl', kernelEpochId: 'epoch-a' }
    const proofPath = join(root, '.open-science-process-tree-terminated-proof.proof')
    const proof = { path: proofPath, token: 'proof-token', requestPath: `${proofPath}.request` }
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    const receipt = first.recordSpawned(first.beginSpawn(scope, undefined, proof), { pid: 4242 })
    const unresolvedProof = JSON.stringify({
      version: 1,
      token: proof.token,
      processState: 'termination-unknown'
    })
    await writeFile(proof.path, unresolvedProof)
    const ledger = join(root, 'runtime', 'kernel-processes')
    const ledgerMtime = (await stat(ledger)).mtimeMs
    const onRecoveryDeferred = vi.fn()
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'win32',
      readWindowsBootObservation: async () => undefined,
      onRecoveryDeferred
    })

    vi.spyOn(windowsProcessQuery, 'windowsProcessStartTicks').mockReturnValue(undefined)
    vi.useFakeTimers()
    try {
      const recovery = restarted.ensureReadyForLane(scope.laneKey)
      await vi.runAllTimersAsync()
      await expect(recovery).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
    expect(onRecoveryDeferred).toHaveBeenCalledExactlyOnceWith({
      reason: 'unverified-process',
      lane: scope.laneKey,
      processKey: scope.processKey,
      kernelEpochId: scope.kernelEpochId,
      receiptId: receipt.receiptId,
      probe: 'unknown'
    })
    expect(restarted.hasReceipts()).toBe(true)
    await expect(readFile(proof.path, 'utf8')).resolves.toBe(unresolvedProof)

    await writeFile(
      proof.path,
      JSON.stringify({ version: 1, token: proof.token, processState: 'started-and-reaped' })
    )
    expect((await stat(ledger)).mtimeMs).toBe(ledgerMtime)
    await restarted.ensureReadyForLane(scope.laneKey)
    expect(restarted.hasReceipts()).toBe(false)
    await expect(readFile(proof.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a Windows reused-PID receipt fenced until its tree proof is terminal', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-windows-reused-proof-'))
    const proofPath = join(
      root,
      'proof-parent-created-after-recovery',
      '.open-science-process-tree-terminated-proof.proof'
    )
    const proof = {
      path: proofPath,
      token: 'proof-token',
      requestPath: `${proofPath}.request`
    }
    const controller = {
      probe: vi.fn().mockResolvedValue('reused' as const),
      terminate: vi.fn().mockResolvedValue({ reaped: false })
    }
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'win32',
      controller
    })
    await first.ensureReady()
    const intent = first.beginSpawn(
      {
        laneKey: 'lane-a',
        processKey: 'repl',
        kernelEpochId: 'epoch-a'
      },
      'owner-token-a',
      proof
    )
    first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'win32',
      controller
    })
    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toHaveLength(1)

    await mkdir(join(root, 'proof-parent-created-after-recovery'), { recursive: true })
    await writeFile(
      proof.path,
      JSON.stringify({ version: 1, token: proof.token, processState: 'started-and-reaped' })
    )
    const recovered = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'win32',
      controller
    })
    await recovered.ensureReady()
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
  })

  it('recovers only receipts matching targetEnvironment when allowUnverifiedReceipts is enabled', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-target-env-'))
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, ownerInstanceId: 'owner-a' })
    const pyReceipt = first.recordSpawned(
      first.beginSpawn({
        laneKey: 'lane-py',
        processKey: 'python:default-python',
        kernelEpochId: 'epoch-py'
      }),
      { pid: 4101, posixBirthToken: 'birth-py' }
    )
    const rReceipt = first.recordSpawned(
      first.beginSpawn({
        laneKey: 'lane-r',
        processKey: 'r:default-r',
        kernelEpochId: 'epoch-r'
      }),
      { pid: 4102, posixBirthToken: 'birth-r' }
    )
    const replReceipt = first.recordSpawned(
      first.beginSpawn({
        laneKey: 'lane-repl',
        processKey: 'repl',
        kernelEpochId: 'epoch-repl'
      }),
      { pid: 4103, posixBirthToken: 'birth-repl' }
    )
    const probedKeys: string[] = []
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b',
      controller: {
        probe: vi.fn(async (record) => {
          probedKeys.push(record.processKey)
          return record.processKey === 'python:default-python' ? 'dead' : 'unknown'
        }),
        terminate: vi.fn(async () => ({ reaped: false }))
      }
    })

    await restarted.recover({
      allowUnverifiedReceipts: true,
      targetEnvironment: 'default-python'
    })

    expect(probedKeys).toEqual(['python:default-python'])
    expect(restarted.hasReceiptsForEnvironment('default-python')).toBe(false)
    expect(restarted.hasReceiptsForEnvironment('default-r')).toBe(true)
    await expect(readFile(pyReceipt.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(rReceipt.path, 'utf8')).resolves.toContain(rReceipt.receiptId)
    await expect(readFile(replReceipt.path, 'utf8')).resolves.toContain(replReceipt.receiptId)
  })

  it('skips unrecognized process keys during targeted recovery while keeping them fenced', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-target-env-unknown-'))
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, ownerInstanceId: 'owner-a' })
    const unknownActiveReceipt = first.recordSpawned(
      first.beginSpawn({
        laneKey: 'lane-unknown-active',
        processKey: 'julia:other-env',
        kernelEpochId: 'epoch-unknown-active'
      }),
      { pid: 4104, posixBirthToken: 'birth-unknown-active' }
    )
    const unknownPendingIntent = first.beginSpawn({
      laneKey: 'lane-unknown-pending',
      processKey: 'custom:other-env',
      kernelEpochId: 'epoch-unknown-pending'
    })
    const probe = vi.fn(async () => 'dead' as const)
    const terminate = vi.fn(async () => ({ reaped: false }))
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b',
      controller: { probe, terminate }
    })

    await restarted.recover({
      allowUnverifiedReceipts: true,
      targetEnvironment: 'default-python'
    })

    expect(probe).not.toHaveBeenCalled()
    expect(terminate).not.toHaveBeenCalled()
    expect(restarted.hasReceiptsForEnvironment('default-python')).toBe(true)
    expect(restarted.environmentBlocker('default-python')).toBe('kernel_record_unreadable')
    await expect(readFile(unknownActiveReceipt.path, 'utf8')).resolves.toContain(
      unknownActiveReceipt.receiptId
    )
    await expect(readFile(unknownPendingIntent.path, 'utf8')).resolves.toContain(
      unknownPendingIntent.record.receiptId
    )
  })

  it.skipIf(process.platform !== 'darwin')(
    'treats a missing macOS process group as dead without a boot token',
    async () => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('missing'), { code: 'ESRCH' })
      })

      await expect(
        defaultController('darwin').probe({
          version: 1,
          receiptId: 'receipt-mac',
          ownerInstanceId: 'owner-a',
          ownerToken: 'owner-token-a',
          platform: 'darwin',
          spawnedAt: 1,
          laneKey: 'lane-a',
          processKey: 'repl',
          kernelEpochId: 'epoch-a',
          pid: 4242
        })
      ).resolves.toBe('dead')
    }
  )

  it.skipIf(process.platform !== 'darwin')(
    'recovers a real macOS group after its leader exits',
    async () => {
      root = await mkdtemp(join(tmpdir(), 'kernel-mac-leaderless-'))
      const first = new KernelProcessLifecycleOwner({ storageRoot: root })
      const token = first.createOwnerToken()
      const intent = first.beginSpawn(
        { laneKey: 'lane', processKey: 'python:default-python', kernelEpochId: 'old' },
        token
      )
      const leader = spawn(
        process.execPath,
        [
          '-e',
          `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(String(child.pid));
      setInterval(() => {}, 1000);
    `
        ],
        {
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, ...first.environment(token) }
        }
      )
      const exited = once(leader, 'exit')
      let childPid: number | undefined
      try {
        childPid = Number((await once(leader.stdout!, 'data'))[0].toString())
        first.recordSpawned(intent, {
          pid: leader.pid!,
          posixBirthToken: processBirthIdentity(leader.pid!)
        })
        leader.kill('SIGKILL')
        await exited
        expect(processIsAlive(childPid)).toBe(true)
        await new KernelProcessLifecycleOwner({ storageRoot: root }).ensureReady()
        await vi.waitFor(() => expect(processIsAlive(childPid!)).toBe(false))
        expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
      } finally {
        try {
          process.kill(-leader.pid!, 'SIGKILL')
        } catch {
          /* already reaped */
        }
        await exited
        if (childPid)
          await vi.waitFor(() => expect(processIsAlive(childPid!)).toBe(false), { timeout: 5000 })
      }
    },
    15000
  )

  it('persists Darwin recovery identities across a failed cleanup and a new owner', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-mac-checkpoint-'))
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'darwin' })
    const intent = first.beginSpawn({
      laneKey: 'lane',
      processKey: 'python:default-python',
      kernelEpochId: 'old'
    })
    const receipt = first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })
    const identities = [{ pid: 4243, uniqueId: '123456' }]
    const failed = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'darwin',
      controller: {
        probe: async () => 'owned',
        terminate: async (_record, checkpoint) => {
          checkpoint!(identities)
          return { reaped: false }
        }
      }
    })
    await expect(failed.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    expect(JSON.parse(await readFile(receipt.path, 'utf8')).darwinRecoveryProcesses).toEqual(
      identities
    )
    const probe = vi.fn(async () => 'unknown' as const)
    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      platform: 'darwin',
      controller: { probe, terminate: async () => ({ reaped: false }) }
    })
    await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ darwinRecoveryProcesses: identities }),
      expect.any(Function)
    )
  })

  it.skipIf(process.platform !== 'darwin')(
    'reaps a real child forked into a new session during TERM',
    async () => {
      root = await mkdtemp(join(tmpdir(), 'kernel-mac-term-fork-'))
      const childFile = join(root, 'child-pid')
      const first = new KernelProcessLifecycleOwner({ storageRoot: root })
      const token = first.createOwnerToken()
      const intent = first.beginSpawn(
        { laneKey: 'lane', processKey: 'python:default-python', kernelEpochId: 'term-fork' },
        token
      )
      const leader = spawn(
        process.execPath,
        [
          '-e',
          `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
        require('node:fs').writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
        process.exit(0);
      });
      process.stdout.write('ready');
      setInterval(() => {}, 1000);
    `
        ],
        {
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, ...first.environment(token) }
        }
      )
      const exited = once(leader, 'exit')
      try {
        await once(leader.stdout!, 'data')
        first.recordSpawned(intent, {
          pid: leader.pid!,
          posixBirthToken: processBirthIdentity(leader.pid!)
        })
        await new KernelProcessLifecycleOwner({ storageRoot: root }).ensureReady()
        await exited
        const childPid = Number(await readFile(childFile, 'utf8'))
        expect(processIsAlive(childPid)).toBe(false)
        expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
      } finally {
        leader.kill('SIGKILL')
        await exited
        const childPid = Number(await readFile(childFile, 'utf8').catch(() => '0'))
        if (childPid) {
          try {
            process.kill(childPid, 'SIGKILL')
          } catch {
            /* already reaped */
          }
          await vi.waitFor(() => expect(processIsAlive(childPid)).toBe(false), { timeout: 5000 })
        }
      }
    },
    15000
  )

  it('does not claim a leaderless same-boot POSIX group by numeric id alone', async () => {
    vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === -4242) return true
      throw Object.assign(new Error('missing'), { code: 'ESRCH' })
    })

    await expect(
      defaultController('linux', () => bootA).probe({
        version: 1,
        receiptId: 'receipt-reused',
        ownerInstanceId: 'owner-a',
        ownerToken: 'owner-token-a',
        platform: 'linux',
        spawnedAt: 1,
        laneKey: 'lane-a',
        processKey: 'repl',
        kernelEpochId: 'epoch-a',
        pid: 4242,
        bootToken: bootA
      })
    ).resolves.toBe('unknown')
  })

  it('rolls back an interrupted pre-admission spawn intent on the next startup', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-pre-spawn-'))
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a'
    })
    await first.ensureReady()
    first.beginSpawn({
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'python:default-python',
      kernelEpochId: 'epoch-pre-spawn'
    })

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b'
    })
    await restarted.ensureReady()

    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
  })

  it('cleans proof files when recovery cancels a stale pending receipt', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-pending-proof-'))
    const proofPath = join(root, '.open-science-process-tree-terminated-proof.proof')
    const proof = {
      path: proofPath,
      token: 'proof-token',
      requestPath: `${proofPath}.request`
    }
    const first = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    await first.ensureReady()
    first.beginSpawn(
      {
        laneKey: 'lane-a',
        processKey: 'repl',
        kernelEpochId: 'epoch-a'
      },
      'owner-token-a',
      proof
    )
    await writeFile(proof.path, 'proof')
    await writeFile(proof.requestPath, proof.token)

    const restarted = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    await restarted.ensureReady()

    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
    await expect(readFile(proof.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(proof.requestPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains the published POSIX birth receipt when a late parent supplies a different birth', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-birth-conflict-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'linux' })
    await owner.ensureReady()
    const intent = owner.beginSpawn({
      laneKey: 'lane',
      processKey: 'repl',
      kernelEpochId: 'epoch'
    })
    owner.recordSpawned(intent, { pid: 4242, posixBirthToken: 'linux-proc-starttime:100' })
    expect(() =>
      owner.recordSpawned(intent, {
        pid: 4242,
        posixBirthToken: 'linux-proc-starttime:200'
      })
    ).toThrow('identity changed')
    expect(JSON.parse(await readFile(intent.activePath(4242), 'utf8')).posixBirthToken).toBe(
      'linux-proc-starttime:100'
    )
  })

  it('retains the fence instead of publishing a POSIX process without birth proof', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-birth-missing-'))
    const owner = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'linux' })
    await owner.ensureReady()
    const intent = owner.beginSpawn({
      laneKey: 'lane',
      processKey: 'repl',
      kernelEpochId: 'epoch'
    })
    expect(() => owner.recordSpawned(intent, { pid: 4242 })).toThrow('birth identity')
    expect(JSON.parse(await readFile(intent.activePath(4242), 'utf8')).pid).toBeUndefined()
    expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toHaveLength(1)
  })

  it('prevents a delayed process host from activating after recovery cancels its intent', async () => {
    root = await mkdtemp(join(tmpdir(), 'kernel-process-cancelled-host-'))
    const first = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-a'
    })
    await first.ensureReady()
    const intent = first.beginSpawn({
      laneKey: '["project-1","session-1","root",null,null]',
      processKey: 'repl',
      kernelEpochId: 'epoch-delayed-host'
    })
    const marker = join(root, 'must-not-run.txt')

    const restarted = new KernelProcessLifecycleOwner({
      storageRoot: root,
      ownerInstanceId: 'owner-b'
    })
    await restarted.ensureReady()

    const host = spawn(
      process.execPath,
      [
        join(__dirname, '../../../resources/notebook/kernel_process_host.js'),
        intent.path,
        intent.record.receiptId,
        process.execPath,
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unsafe')`
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
    )
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.once('error', reject)
      host.once('exit', resolve)
    })

    expect(exitCode).toBe(125)
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  describe.runIf(process.platform !== 'win32')('POSIX startup recovery', () => {
    it.each(['host-first', 'parent-first', 'host-first-parent-without-birth'])(
      'recovers the real process host with publication order %s',
      async (order) => {
        root = await mkdtemp(join(tmpdir(), 'kernel-process-host-recovery-'))
        const first = new KernelProcessLifecycleOwner({
          storageRoot: root,
          ownerInstanceId: 'owner-a',
          readBootToken: () => BOOT_TOKEN
        })
        await first.ensureReady()
        const ownerToken = first.createOwnerToken()
        const intent = first.beginSpawn(
          {
            laneKey: '["project-1","session-1","root",null,null]',
            processKey: 'repl',
            kernelEpochId: 'epoch-host-crash-window'
          },
          ownerToken
        )
        const host = spawn(
          process.execPath,
          [
            ...(order === 'parent-first'
              ? ['-e', "process.stdin.once('data', () => require(process.argv[1]))"]
              : []),
            join(__dirname, '../../../resources/notebook/kernel_process_host.js'),
            intent.path,
            intent.record.receiptId,
            process.execPath,
            '-e',
            'setInterval(() => undefined, 1_000)'
          ],
          {
            detached: true,
            stdio: order === 'parent-first' ? ['pipe', 'ignore', 'ignore'] : 'ignore',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...first.environment(ownerToken) }
          }
        )
        const pid = host.pid!
        if (order === 'parent-first') {
          trackOwnedPosixProcessTree(host)
          trackedChildren.push(host)
          first.recordSpawned(intent, {
            pid,
            posixBirthToken: capturePosixProcessTreeIdentity(host)?.birthToken
          })
          host.stdin!.end('start')
        }
        await vi.waitFor(async () => {
          // The parent can publish the birth token first. Only the host writes its identity marker.
          const record = JSON.parse(await readFile(intent.activePath(pid), 'utf8'))
          expect(record.commandIdentityMarker).toBe(intent.record.receiptId)
          expect(record.posixBirthToken).toEqual(expect.any(String))
        })

        if (order === 'host-first-parent-without-birth') first.recordSpawned(intent, { pid })

        const restarted = new KernelProcessLifecycleOwner({
          storageRoot: root,
          ownerInstanceId: 'owner-b',
          readBootToken: () => BOOT_TOKEN
        })
        await restarted.ensureReady()

        await vi.waitFor(() => expect(processIsAlive(pid)).toBe(false), { timeout: 5_000 })
        expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
      },
      15_000
    )

    it.each(['current', 'legacy'])(
      'verifies and reaps a real orphaned process group before admission (%s)',
      async (format) => {
        root = await mkdtemp(join(tmpdir(), 'kernel-process-posix-recovery-'))
        const first = new KernelProcessLifecycleOwner({
          storageRoot: root,
          ownerInstanceId: 'owner-a',
          readBootToken: () => BOOT_TOKEN
        })
        await first.ensureReady()
        const ownerToken = first.createOwnerToken()
        const intent = first.beginSpawn(
          {
            laneKey: '["project-1","session-1","root",null,null]',
            processKey: 'python:default-python',
            kernelEpochId: 'epoch-posix'
          },
          ownerToken
        )
        const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1_000)'], {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, ...first.environment(ownerToken) }
        })
        trackOwnedPosixProcessTree(child)
        trackedChildren.push(child)
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve)
          child.once('error', reject)
        })
        const pid = child.pid!
        first.recordSpawned(intent, {
          pid,
          processStartToken: readProcessStartToken(pid),
          posixBirthToken: capturePosixProcessTreeIdentity(child)?.birthToken
        })

        if (format === 'legacy') {
          const path = intent.activePath(pid)
          const record = JSON.parse(await readFile(path, 'utf8'))
          delete record.posixBirthToken
          await writeFile(path, JSON.stringify(record))
        }
        const restarted = new KernelProcessLifecycleOwner({
          storageRoot: root,
          ownerInstanceId: 'owner-b',
          readBootToken: () => BOOT_TOKEN
        })
        try {
          await restarted.ensureReady()
          await vi.waitFor(() => expect(processIsAlive(pid)).toBe(false), { timeout: 5_000 })
          expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toEqual([])
        } finally {
          await terminateProcessTree(child)
        }
      },
      15_000
    )
  })

  describe.skipIf(process.platform !== 'win32')('Windows startup recovery', () => {
    it('keeps a legacy proofless receipt fenced after the host exits', async () => {
      root = await mkdtemp(join(tmpdir(), 'kernel-process-windows-recovery-'))
      const probe = vi.fn().mockResolvedValue('unknown' as const)
      const terminate = vi.fn().mockResolvedValue({ reaped: false })
      const first = new KernelProcessLifecycleOwner({
        storageRoot: root,
        ownerInstanceId: 'owner-a',
        platform: 'win32',
        controller: { probe, terminate }
      })
      await first.ensureReady()
      const intent = first.beginSpawn(
        {
          laneKey: '["project-1","session-1","root",null,null]',
          processKey: 'repl',
          kernelEpochId: 'epoch-windows'
        },
        'owner-token-a'
      )
      first.recordSpawned(intent, { pid: 4242, posixBirthToken: 'fixture-birth' })

      const restarted = new KernelProcessLifecycleOwner({
        storageRoot: root,
        ownerInstanceId: 'owner-b',
        platform: 'win32',
        controller: { probe, terminate }
      })

      await expect(restarted.ensureReady()).rejects.toThrow('KERNEL_STARTUP_FENCE')
      expect(await readdir(join(root, 'runtime', 'kernel-processes'))).toHaveLength(1)
      expect(terminate).not.toHaveBeenCalled()
    })
  })
})
