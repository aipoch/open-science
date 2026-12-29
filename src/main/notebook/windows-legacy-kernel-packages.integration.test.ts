import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import * as boot from '../system-boot-identity'
import * as processes from '../windows-process-query'
import { KernelProcessLifecycleOwner } from './kernel-process-lifecycle.windows-posix'
import * as recovery from './kernel-process-recovery.windows'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookRuntimeService } from './runtime-service'

// A repeated GUID and missing host cannot rule out surviving children after an app restart.
const releaseOwnership = configureTestRuntimeMetadata()
const original = {
  hostHash: 'a'.repeat(64),
  bootIdentity: 'windows-boot:11111111-1111-4111-8111-111111111111'
}

const changed = { ...original, bootIdentity: 'windows-boot:22222222-2222-4222-8222-222222222222' }

it.each([
  { scenario: 'same GUID and missing host', current: original, outcome: 'blocked' },
  {
    scenario: 'cancel during reboot verification with a parallel retry',
    current: original,
    outcome: 'cancel'
  },
  {
    scenario: 'same GUID with a verified subsequent full boot',
    current: original,
    outcome: 'restarted'
  },
  { scenario: 'different GUID on same machine', current: changed, outcome: 'released' },
  { scenario: 'matching terminal proof', current: original, terminal: true, outcome: 'released' },
  {
    scenario: 'different machine',
    current: { ...changed, hostHash: 'b'.repeat(64) },
    outcome: 'blocked'
  },
  { scenario: 'boot query unavailable', current: undefined, outcome: 'blocked' },
  {
    scenario: 'PID reused by an unrelated host',
    current: original,
    reused: true,
    outcome: 'blocked'
  },
  { scenario: 'only REPL remains', current: original, outcome: 'unrelated' }
])('230 → 405 default-python: $scenario', async ({ current, terminal, reused, outcome }) => {
  const processState = terminal ? 'started-and-reaped' : 'termination-unknown'
  const root = await mkdtemp(join(tmpdir(), 'legacy-kernel-'))
  const previous = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
  const path = join(root, '.open-science-process-tree-terminated-fixture.proof')
  const proof = { path, requestPath: path + '.request', token: 'fixture' }
  const intent = previous.beginSpawn(
    {
      laneKey: '["project","230","root",null,null]',
      processKey: outcome === 'unrelated' ? 'repl' : 'python:default-python',
      kernelEpochId: 'epoch-230'
    },
    undefined,
    proof
  )
  const child = { pid: 4242, commandIdentityMarker: intent.record.receiptId }
  const receipt = previous.recordSpawned(intent, child)
  await writeFile(
    receipt.path,
    JSON.stringify({
      ...intent.record,
      ...child,
      windowsBootObservation: original
    })
  )
  const proofContents = JSON.stringify({ version: 1, token: proof.token, processState })
  await writeFile(path, proofContents)
  vi.spyOn(boot, 'readWindowsBootObservation').mockResolvedValue(current)
  vi.spyOn(processes, 'windowsProcessStartTicks').mockReturnValue(
    reused ? '639000000000000000' : undefined
  )
  vi.spyOn(processes, 'windowsProcessCommandLine').mockReturnValue('unrelated.exe')
  const checkpoint = vi.spyOn(recovery, 'readWindowsBootCheckpoint').mockResolvedValue(undefined)
  let cancellation: AbortController | undefined
  if (outcome === 'restarted' || outcome === 'cancel') {
    const anchor = { bootId: 48, recordId: 1234, digest: 'b'.repeat(64) }
    checkpoint.mockResolvedValueOnce(anchor)
    const before = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
    await before.recover({ allowUnverifiedReceipts: true })
    expect(before.environmentBlocker('default-python')).toBe('kernel_cleanup_unverified')
    checkpoint.mockImplementation(async (saved) => {
      expect(saved).toEqual(anchor)
      if (outcome === 'cancel' && !cancellation) return undefined
      cancellation?.abort(new Error('cancelled during reboot verification'))
      return 'restarted'
    })
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.setTimerTickMode('nextTimerAsync')
  const installPackagesImpl = vi.fn(async () => ({ ok: true, needsRestart: false, log: '' }))
  const service = new NotebookRuntimeService({
    platform: 'win32',
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: root,
    dataRoot: root,
    projectId: 'project',
    environmentStateTracker: {
      prepareRun: vi.fn(),
      captureCompletedRun: vi.fn(),
      inspectPackages: vi
        .fn()
        .mockResolvedValueOnce({
          inventory: { source: 'full-scan', validation: 'full-scan' },
          packages: [
            {
              requested: 'packaging==26.3',
              name: 'packaging',
              status: 'installed',
              version: '26.3',
              versionStatus: 'known'
            }
          ]
        })
        .mockResolvedValue({
          inventory: { source: 'full-scan', validation: 'full-scan' },
          packages: [{ requested: 'boltons==24.0.0', name: 'boltons', status: 'missing' }]
        }),
      markPackageMutationDirty: vi.fn(),
      refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
    },
    installPackagesImpl
  })
  const install = (spec: string, signal?: AbortSignal): ReturnType<typeof service.managePackages> =>
    service.managePackages(
      {
        projectId: 'project',
        sessionId: '405',
        workspaceCwd: root,
        language: 'python',
        operation: 'install',
        packages: [spec]
      },
      signal
    )
  try {
    await expect(install('packaging==26.3')).resolves.toMatchObject({
      ok: true,
      environmentName: 'default-python',
      packageChanges: [{ name: 'packaging', change: 'unchanged', afterVersion: '26.3' }]
    })
    expect(installPackagesImpl).not.toHaveBeenCalled()
    if (outcome === 'cancel') cancellation = new AbortController()
    const cancelled = cancellation ? install('boltons==24.0.0', cancellation.signal) : undefined
    const [result, aborted] = await Promise.all([install('boltons==24.0.0'), cancelled])
    if (cancellation)
      expect(aborted).toMatchObject({ ok: false, error: 'cancelled during reboot verification' })
    if (outcome !== 'blocked') {
      expect(result).toMatchObject({ ok: true, environmentName: 'default-python' })
      expect(installPackagesImpl).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ environment: 'default-python', packages: ['boltons==24.0.0'] }),
        expect.any(Object)
      )
      expect(existsSync(receipt.path)).toBe(outcome === 'unrelated')
      return
    }
    expect(installPackagesImpl).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      ok: false,
      error: 'Notebook processes using this environment could not be stopped.'
    })
    expect(existsSync(receipt.path)).toBe(true)
    expect(await readFile(path, 'utf8')).toBe(proofContents)
  } finally {
    await service.dispose()
    vi.useRealTimers()
    vi.restoreAllMocks()
    await releaseOwnership()
    await rm(root, { recursive: true, force: true })
  }
})
