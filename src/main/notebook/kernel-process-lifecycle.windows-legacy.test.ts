import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi, type Mock, type MockInstance } from 'vitest'

import type { readWindowsBootCheckpoint } from './kernel-process-recovery.windows'
import * as windows from '../windows-process-query'
import {
  KernelProcessLifecycleOwner,
  type KernelProcessReceipt,
  type KernelProcessRecord,
  type WindowsProcessTreeProof
} from './kernel-process-lifecycle.windows-posix'

const info = vi.hoisted(() => vi.fn())
vi.mock('@aipoch/diagnostics/node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aipoch/diagnostics/node')>()),
  createLogger: () => ({ info })
}))

const boot = {
  hostHash: 'a'.repeat(64),
  bootIdentity: 'windows-boot:11111111-1111-4111-8111-111111111111'
}
const target = { allowUnverifiedReceipts: true, targetEnvironment: 'default-python' }
let root: string

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  info.mockClear()
  rmSync(root, { recursive: true, force: true })
})

function legacyReceipt(): {
  owner: KernelProcessLifecycleOwner
  host: MockInstance<typeof windows.windowsProcessStartTicks>
  observe: Mock<() => Promise<typeof boot>>
  receipt: KernelProcessReceipt
  record: KernelProcessRecord
  proof: WindowsProcessTreeProof
  publish: (processState: string, token?: string) => void
} {
  root = mkdtempSync(join(tmpdir(), 'legacy-notebook-'))
  const options = { storageRoot: root, platform: 'win32' as const }
  const previous = new KernelProcessLifecycleOwner(options)
  const path = join(root, '.open-science-process-tree-terminated-fixture.proof')
  const proof = { path, requestPath: path + '.request', token: 'private-token' }
  const scope = {
    laneKey: 'session-230',
    processKey: 'python:default-python',
    kernelEpochId: 'old'
  }
  const intent = previous.beginSpawn(scope, undefined, proof)
  const receipt = previous.recordSpawned(intent, { pid: 4242 })
  const record = { ...JSON.parse(readFileSync(receipt.path, 'utf8')), windowsBootObservation: boot }
  writeFileSync(receipt.path, JSON.stringify(record))
  const host = vi.spyOn(windows, 'windowsProcessStartTicks').mockReturnValue(undefined)
  const observe = vi.fn(async () => boot)
  const owner = new KernelProcessLifecycleOwner({ ...options, readWindowsBootObservation: observe })
  function publish(processState: string, token = proof.token): void {
    writeFileSync(path, JSON.stringify({ version: 1, token, processState }))
  }
  publish('termination-unknown')
  return { owner, host, observe, receipt, record, proof, publish }
}

it.each(['malformed', 'mismatched'])(
  'retains %s pending Windows records at startup',
  async (kind) => {
    root = mkdtempSync(join(tmpdir(), 'pending-notebook-'))
    const options = { storageRoot: root, platform: 'win32' as const }
    const intent = new KernelProcessLifecycleOwner(options).beginSpawn({
      laneKey: 'old',
      processKey: 'python:default-python',
      kernelEpochId: 'old'
    })
    const contents =
      kind === 'malformed' ? '{' : JSON.stringify({ ...intent.record, receiptId: 'replacement' })
    writeFileSync(intent.path, contents)
    const owner = new KernelProcessLifecycleOwner(options)
    await owner.recover({ allowUnverifiedReceipts: true })
    expect(readFileSync(intent.path, 'utf8')).toBe(contents)
    expect(owner.environmentBlocker('default-python')).toBe('kernel_record_unreadable')
  }
)

it.each(['owned', 'reused'] as const)(
  'protects a proofless Windows PID reported as %s',
  async (probe) => {
    root = mkdtempSync(join(tmpdir(), 'proofless-notebook-'))
    const options = { storageRoot: root, platform: 'win32' as const }
    const previous = new KernelProcessLifecycleOwner(options)
    const intent = previous.beginSpawn({
      laneKey: 'old',
      processKey: 'python:default-python',
      kernelEpochId: 'old'
    })
    previous.recordSpawned(intent, { pid: 4242 })
    const terminate = vi.fn(async () => ({ reaped: true }))
    const owner = new KernelProcessLifecycleOwner({
      ...options,
      controller: { probe: async () => probe, terminate }
    })
    await owner.recover(target)
    expect(terminate).not.toHaveBeenCalled()
    expect(owner.hasReceipts()).toBe(true)
  }
)

it('retries interrupted cleanup without losing the receipt or terminal proof', async () => {
  const { owner, receipt, publish, proof } = legacyReceipt()
  publish('never-started')
  const draft = receipt.path + '.4242.tmp'
  mkdirSync(draft)
  await owner.recover(target)
  expect(owner.environmentBlocker('default-python')).toBe('kernel_cleanup_unverified')
  expect(existsSync(proof.path)).toBe(true)
  expect(info).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ outcome: 'cleanup-failed' })
  )
  rmSync(draft, { recursive: true })
  await owner.recover(target)
  expect(owner.environmentBlocker('default-python')).toBeUndefined()
  expect(existsSync(proof.path)).toBe(false)
})

it('keeps protection if terminal proof is replaced before settlement', async () => {
  const { owner, host, publish } = legacyReceipt()
  publish('started-and-reaped')
  host.mockImplementationOnce(() => {
    queueMicrotask(() => publish('termination-unknown'))
    return undefined
  })
  await owner.recover(target)
  expect(owner.environmentBlocker('default-python')).toBe('kernel_cleanup_unverified')
  publish('never-started')
  await owner.recover(target)
  expect(owner.environmentBlocker('default-python')).toBeUndefined()
})

it('uses an injected exit probe across a reboot without requiring Windows APIs', async () => {
  const { host } = legacyReceipt()
  host.mockImplementation(() => {
    throw new Error('unavailable on this platform')
  })
  const owner = new KernelProcessLifecycleOwner({
    platform: 'win32',
    storageRoot: root,
    controller: { probe: async () => 'dead', terminate: vi.fn() },
    readWindowsBootObservation: async () => laterBoot
  })
  await owner.recover(target)
  expect(owner.hasReceipts()).toBe(false)
})

it('settles once when startup and a strict scan overlap', async () => {
  const { owner, observe, proof } = legacyReceipt()
  observe.mockResolvedValue(laterBoot)
  await Promise.all([owner.recover(target), owner.recover()])
  expect(owner.hasReceipts()).toBe(false)
  expect(existsSync(proof.path)).toBe(false)
})

it('keeps a mismatched active PID fenced even with terminal proof', async () => {
  const { owner, record, receipt, publish } = legacyReceipt()
  writeFileSync(receipt.path, JSON.stringify({ ...record, pid: 5252 }))
  publish('never-started')
  await owner.recover(target)
  expect(owner.hasReceiptsForEnvironment('default-python')).toBe(true)
})

it.each(['ownerToken', 'ownerInstanceId', 'receiptId', 'commandIdentityMarker'])(
  'preserves the replacement and proof when %s changes during the boot check',
  async (field) => {
    const { owner, observe, receipt, record, proof, publish } = legacyReceipt()
    publish('never-started')
    const replacement = JSON.stringify({ ...record, [field]: 'replacement' })
    observe.mockImplementation(async () => {
      writeFileSync(receipt.path, replacement)
      return laterBoot
    })
    await owner.recover(target)
    expect(owner.hasReceiptsForEnvironment('default-python')).toBe(true)
    expect(readFileSync(receipt.path, 'utf8')).toBe(replacement)
    expect(existsSync(proof.path)).toBe(true)
  }
)

const laterBoot = { ...boot, bootIdentity: 'windows-boot:22222222-2222-4222-8222-222222222222' }

it('reports only sanitized changes in boot evidence and settlement', async () => {
  const { owner, observe } = legacyReceipt()
  await owner.recover(target)
  await owner.recover(target)
  observe.mockResolvedValue(laterBoot)
  await owner.recover(target)
  expect(info.mock.calls.map(([, fields]) => fields)).toEqual([
    {
      stage: 'environment',
      boot: 'same',
      outcome: 'unverified-process',
      elapsedMs: expect.any(Number)
    },
    { stage: 'environment', boot: 'changed', outcome: 'reboot', elapsedMs: expect.any(Number) }
  ])
})

it('requires host exit even across a changed GUID and never signals the recorded PID', async () => {
  const { owner, host, observe, proof } = legacyReceipt()
  observe.mockResolvedValue(laterBoot)
  host.mockReturnValue('639293606473454458')
  await owner.recover(target)
  expect(owner.hasReceipts()).toBe(true)
  expect(existsSync(proof.requestPath)).toBe(false)
  host.mockImplementation(() => {
    throw new Error('access denied')
  })
  await owner.recover(target)
  expect(owner.hasReceipts()).toBe(true)
  host.mockReturnValue(undefined)
  await owner.recover(target)
  expect(owner.hasReceipts()).toBe(false)
})

it('checks late proof on each write without polling an absent supervisor', async () => {
  const { owner, proof, publish } = legacyReceipt()
  vi.useFakeTimers()
  const start = Date.now()
  for (const options of [{ allowUnverifiedReceipts: true }, target]) {
    const recovery = owner.recover(options)
    await vi.runAllTimersAsync()
    await recovery
    expect(owner.hasReceiptsForEnvironment('default-python')).toBe(true)
    expect(Date.now() - start).toBe(0)
    expect(existsSync(proof.requestPath)).toBe(false)
    publish('started-and-reaped', 'foreign')
  }
  publish('started-and-reaped')
  await owner.recover(target)
  expect(owner.hasReceiptsForEnvironment('default-python')).toBe(false)
})

const anchor = { bootId: 12, recordId: 345, digest: 'b'.repeat(64) }

function reopen(readCheckpoint: typeof readWindowsBootCheckpoint): KernelProcessLifecycleOwner {
  return new KernelProcessLifecycleOwner({
    storageRoot: root,
    platform: 'win32',
    readWindowsBootObservation: async () => boot,
    readWindowsBootCheckpoint: readCheckpoint
  })
}

it('keeps the first GUID without a checkpoint when the previous PID is inaccessible', async () => {
  const { receipt, host, record } = legacyReceipt()
  delete record.windowsBootObservation
  writeFileSync(receipt.path, JSON.stringify(record))
  host.mockImplementation(() => {
    throw new Error('access denied')
  })
  const owner = reopen(async () => anchor)
  await owner.recover(target)
  expect(owner.environmentBlocker('default-python')).toBe('kernel_cleanup_unverified')
  expect(JSON.parse(readFileSync(receipt.path, 'utf8'))).toEqual({
    ...record,
    windowsBootObservation: boot
  })
})

it('binds the first boot observation and checkpoint in one scan before a same-GUID restart', async () => {
  const { receipt, record } = legacyReceipt()
  delete record.windowsBootObservation
  writeFileSync(receipt.path, JSON.stringify(record))
  const owner = reopen(async () => anchor)
  await owner.recover({ allowUnverifiedReceipts: true })
  expect(owner.environmentBlocker('default-python')).toBe('kernel_cleanup_unverified')
  expect(JSON.parse(readFileSync(receipt.path, 'utf8'))).toMatchObject({
    windowsBootObservation: boot,
    windowsBootCheckpoint: anchor
  })
  const restarted = reopen(async (previous) =>
    previous?.digest === anchor.digest ? 'restarted' : undefined
  )
  await restarted.recover(target)
  expect(restarted.hasReceipts()).toBe(false)
})

it('keeps the first checkpoint across concurrent scans and same-boot reopen', async () => {
  const { receipt } = legacyReceipt()
  const read = vi.fn(async () => anchor)
  const owner = reopen(read)
  await Promise.all([owner.recover(target), owner.recover({ allowUnverifiedReceipts: true })])
  expect(read).toHaveBeenCalledTimes(1)
  expect(JSON.parse(readFileSync(receipt.path, 'utf8')).windowsBootCheckpoint).toEqual(anchor)
  const unchanged = vi.fn(async () => undefined)
  await reopen(unchanged).recover(target)
  expect(unchanged).toHaveBeenCalledWith(anchor)
  expect(JSON.parse(readFileSync(receipt.path, 'utf8')).windowsBootCheckpoint).toEqual(anchor)
})

it('requires a prior checkpoint and continuous history to settle a same-GUID reboot', async () => {
  const { receipt, proof } = legacyReceipt()
  const restarted = vi.fn(async () => 'restarted' as const)
  await reopen(restarted).recover(target)
  expect(existsSync(receipt.path)).toBe(true)
  await reopen(async () => anchor).recover(target)
  const fresh = { ...anchor, bootId: 27, recordId: 700 }
  await reopen(async () => fresh).recover(target)
  expect(JSON.parse(readFileSync(receipt.path, 'utf8')).windowsBootCheckpoint).toEqual(fresh)
  await reopen(restarted).recover(target)
  expect(restarted).toHaveBeenLastCalledWith(fresh)
  expect(info).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ boot: 'checkpoint-restart', outcome: 'reboot' })
  )
  expect(existsSync(receipt.path)).toBe(false)
  expect(existsSync(proof.path)).toBe(false)
})

it.each([
  { ownerToken: 'new-owner' },
  { spawnedAt: 123 },
  { folderWrites: { sessionId: 'another', paths: [] } },
  { windowsBootCheckpoint: { ...anchor, bootId: 0 } },
  { windowsBootCheckpoint: { ...anchor, recordId: 0.5 } },
  { windowsBootCheckpoint: { ...anchor, digest: 'bad' } },
  { windowsBootCheckpoint: { ...anchor, digest: 'c'.repeat(64) } },
  { windowsBootCheckpoint: null }
])('rejects a copied or malformed checkpoint after %j', async (change) => {
  const { receipt, proof } = legacyReceipt()
  await reopen(async () => anchor).recover(target)
  const saved = JSON.parse(readFileSync(receipt.path, 'utf8'))
  const replacement = JSON.stringify({ ...saved, ...change })
  writeFileSync(receipt.path, replacement)
  const owner = reopen(async () => 'restarted')
  await owner.recover(target)
  expect(owner.environmentBlocker('default-python')).toBe('kernel_record_unreadable')
  expect(readFileSync(receipt.path, 'utf8')).toBe(replacement)
  expect(existsSync(proof.path)).toBe(true)
})

it.each(['host', 'proof', 'receipt', 'removed'])(
  'rechecks %s before publishing a checkpoint or settling a reboot',
  async (change) => {
    const { receipt, host, proof, publish } = legacyReceipt()
    for (const restarted of [false, true]) {
      if (restarted) await reopen(async () => anchor).recover(target)
      const saved = readFileSync(receipt.path, 'utf8')
      const replacement = JSON.stringify({ ...JSON.parse(saved), ownerToken: 'new-owner' })
      const owner = reopen(async () => {
        if (change === 'host') host.mockReturnValue('639293606473454458')
        if (change === 'proof') publish('never-started', 'foreign')
        if (change === 'receipt') writeFileSync(receipt.path, replacement)
        if (change === 'removed') rmSync(receipt.path)
        return restarted ? 'restarted' : anchor
      })
      await owner.recover(target)
      if (change === 'removed') expect(existsSync(receipt.path)).toBe(false)
      else
        expect(readFileSync(receipt.path, 'utf8')).toBe(change === 'receipt' ? replacement : saved)
      expect(existsSync(proof.path)).toBe(true)
      host.mockReturnValue(undefined)
      publish('termination-unknown')
      writeFileSync(receipt.path, saved)
    }
  }
)
