import { SpecialistStorageFixture } from '../../../test/specialist-fixtures'
import { createHostSpecialistPackages } from './package/environment'
import { specialistDesktopCommandGroup } from './desktop-commands'
import { englishNativeTranslator } from '../locale/main-process-messages'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  createSpecialistApplicationOwner,
  registerSpecialistApplicationCommands,
  specialistApplicationCommandGroup
} from './application-commands'
import {
  createApplicationCommandRouter,
  type ApplicationCommand,
  type ApplicationInvocation
} from '../application-command-router'
import { ApplicationCallerLeaseRegistry } from '../caller-lifecycle'
import { createCallerContext, createWebCallerContext } from '../caller-context'
import { createUploadCommandOwner } from '../uploads/command-owner'
import { UploadRepository } from '../uploads/repository'
import { SpecialistService } from './service'
import { SessionBindingService } from './session-binding'
import { SpecialistPackageService } from '@aipoch/specialists/node'
import {
  SPECIALIST_PACKAGE_ARCHIVE_LIMITS,
  type SpecialistPackageCandidatePreview,
  type SpecialistPackageInstallResult
} from '@aipoch/specialists'
import type { SpecialistCatalogSnapshot } from '../../shared/specialist'

const native = vi.hoisted(() => ({ chooseFiles: vi.fn(), chooseSavePath: vi.fn() }))
vi.mock('../desktop-interaction', () => ({ desktopFileInteraction: () => native }))

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  native.chooseFiles.mockReset()
  native.chooseSavePath.mockReset()
  for (const clean of cleanup.splice(0).reverse()) await clean()
})
const zip = zipSync({
  'manifest.json': strToU8(
    JSON.stringify({
      schema_version: 1,
      id: 'web-research',
      version: '1.0.0',
      exported_with_app_version: '0.25.1'
    })
  ),
  'specialist.json': strToU8(
    JSON.stringify({
      name: 'Web Research',
      description: 'Reviews research.',
      system_prompt: 'Review the evidence.',
      skill_ids: [],
      connector_ids: []
    })
  )
})

type TestCaller = {
  release: () => void
  invocation: <const Args extends readonly unknown[]>(args: Args) => ApplicationInvocation<Args>
  invoke: <Result = unknown>(name: string, ...args: unknown[]) => Promise<Result>
}
type Fixture = {
  first: TestCaller
  second: TestCaller
  third: TestCaller
  upload: (
    bytes?: Uint8Array,
    transferId?: string,
    caller?: TestCaller
  ) => Promise<{ transferId: string }>
  uploads: ReturnType<typeof createUploadCommandOwner>
  packages: SpecialistPackageService
  root: string
  service: SpecialistService
  bindings: SessionBindingService
  marketplace: {
    list: ReturnType<typeof vi.fn>
    getRelease: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    inspectGitHubSource: ReturnType<typeof vi.fn>
    prepareInstall: ReturnType<typeof vi.fn>
    removeSource: ReturnType<typeof vi.fn>
    addSource: ReturnType<typeof vi.fn>
    install: ReturnType<typeof vi.fn>
    cancel: ReturnType<typeof vi.fn>
  }
  requestSwitch: ReturnType<typeof vi.fn>
  onProfilesChanged: ReturnType<typeof vi.fn>
}
const fixture = async (
  beforeCatalog: () => Promise<void> = async () => {},
  desktop = false,
  location: 'remote' | 'local' = 'remote'
): Promise<Fixture> => {
  const root = await mkdtemp(join(tmpdir(), 'specialist-web-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const uploads = createUploadCommandOwner(new UploadRepository(root))
  const repository = new SpecialistStorageFixture(root)
  const service = repository.domain.catalog
  const bindings = new SessionBindingService(service)
  const packages = createHostSpecialistPackages({
    storageDir: root,
    domain: repository.domain,
    catalog: async () => {
      await beforeCatalog()
      return {
        appVersion: '0.25.1',
        builtinSkills: [],
        skills: [],
        connectorIds: [],
        protectedSpecialistIds: ['reviewer']
      }
    }
  })
  const onProfilesChanged = vi.fn()
  const marketplace = {
    dispose: vi.fn(),
    inspectGitHubSource: vi.fn(),
    addSource: vi.fn(),
    removeSource: vi.fn(),
    prepareInstall: vi.fn(),
    install: vi.fn(),
    cancel: vi.fn(),
    list: vi.fn(async () => ({ sources: [], specialists: [], failures: [] })),
    getRelease: vi.fn(async () => {
      throw new Error('Marketplace release detail is not preconfigured.')
    })
  }
  const requestSwitch = vi.fn(async () => ({ status: 'applied' as const, contextReset: false }))
  const owner = createSpecialistApplicationOwner({
    service,
    packages,
    uploads,
    marketplace,
    sessionReconfiguration: { requestSwitch, resolveCurrent: (id) => bindings.resolve(id) },
    onProfilesChanged,
    desktop: {
      packages,
      translate: englishNativeTranslator,
      reportProgress: vi.fn()
    }
  })
  const router = createApplicationCommandRouter()
  registerSpecialistApplicationCommands(router.registrar, owner)
  cleanup.push(() => router.dispose())
  const leases = new ApplicationCallerLeaseRegistry()
  const caller = (id: string): TestCaller => {
    const context = desktop
      ? createCallerContext({
          clientId: id,
          lifecycleClientId: `electron:attachment:${id}`,
          leaseId: `attachment:${id}`,
          surface: 'electron',
          location: 'local',
          principalKind: 'human',
          actionOrigin: 'human'
        })
      : createWebCallerContext(id, { location })
    const lease = leases.acquire(context)
    cleanup.push(() => lease.release())
    const invocation = <const Args extends readonly unknown[]>(
      args: Args
    ): ApplicationInvocation<Args> => ({
      callerContext: context,
      callerLease: lease.lease,
      args
    })
    return {
      release: () => lease.release(),
      invocation,
      invoke: <Result = unknown>(name: string, ...args: unknown[]): Promise<Result> =>
        router.dispatcher.invoke(
          [
            ...specialistApplicationCommandGroup.commands,
            ...specialistDesktopCommandGroup.commands
          ].find((command) => command.name === name)! as ApplicationCommand<
            string,
            readonly unknown[],
            Result
          >,
          invocation(args)
        )
    }
  }
  const first = caller('first')
  const second = caller('second')
  const third = caller('third')
  const upload = async (
    bytes: Uint8Array = zip,
    transferId = 'package-one',
    uploader = first
  ): Promise<{ transferId: string }> => {
    await uploader.invoke('specialist:package-upload-begin', {
      transferId,
      name: 'research.zip',
      size: bytes.length
    })
    await uploads.appendTransfer(uploader.invocation([{ transferId, offset: 0, chunk: bytes }]))
    return { transferId }
  }
  return {
    first,
    second,
    third,
    bindings,
    upload,
    uploads,
    packages,
    root,
    service,
    marketplace,
    requestSwitch,
    onProfilesChanged
  }
}

describe('Specialist Remote Web application commands', () => {
  it('isolates desktop documents whose transport identities are not WebContents numbers', async () => {
    const f = await fixture(undefined, true)
    const previewCall = vi.spyOn(f.packages, 'preview')
    const first = await f.upload()
    const firstPreview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      first
    )
    const second = await f.upload(zip, 'second-package', f.second)
    await f.second.invoke('specialist:package-upload-preview', second)
    const ownerIds = previewCall.mock.calls.map((call) => call[1])
    expect(ownerIds).toHaveLength(2)
    expect(ownerIds.every((id) => Number.isSafeInteger(id) && id! < 0)).toBe(true)
    expect(new Set(ownerIds).size).toBe(2)
    expect(f.packages.report(firstPreview.candidateToken, ownerIds[0])).toBeDefined()
    expect(f.packages.report(firstPreview.candidateToken, ownerIds[1])).toBeUndefined()
    f.first.release()
    expect(f.packages.report(firstPreview.candidateToken, ownerIds[0])).toBeUndefined()
  })
  it('loads Marketplace snapshots on automatic refresh, forced refresh and retry through JSON RPC', async () => {
    const { installWebRendererContracts } = await import('../../renderer/web/api-installer')
    const { useMarketplaceStore, resetMarketplaceStoreForTests } =
      await import('../../renderer/src/stores/marketplace-store')
    const { first, marketplace } = await fixture()
    const api: Record<string, unknown> = {}
    installWebRendererContracts(api, {
      availableRpcChannels: new Set(['specialist:marketplace-list']),
      restrictedRpcChannels: new Set(),
      invoke: (channel, args) => {
        const body = JSON.parse(JSON.stringify({ args })) as { args: unknown[] }
        return first.invoke(channel, ...body.args)
      },
      subscribe: () => () => {},
      nativeAdapters: {}
    })
    resetMarketplaceStoreForTests()
    vi.stubGlobal('window', { api })
    cleanup.push(() => {
      resetMarketplaceStoreForTests()
      vi.unstubAllGlobals()
    })

    for (const options of [undefined, { forceRefresh: true }, undefined]) {
      marketplace.list.mockRejectedValueOnce(new Error('offline'))
      await useMarketplaceStore.getState().refresh(options)
      expect(useMarketplaceStore.getState().lastRefreshFailed).toBe(true)

      await useMarketplaceStore.getState().refresh(options)
      expect(useMarketplaceStore.getState()).toMatchObject({
        snapshot: { sources: [], specialists: [], failures: [] },
        lastRefreshFailed: false,
        isRefreshing: false
      })
    }
    expect(marketplace.list).toHaveBeenCalledTimes(6)
  })

  it('serves Marketplace browsing through the public commands and validates the list request', async () => {
    const { first, marketplace } = await fixture()
    const snapshot = { sources: [], specialists: [], failures: [] }
    marketplace.list.mockResolvedValue(snapshot)
    expect(await first.invoke('specialist:marketplace-list')).toEqual(snapshot)
    expect(marketplace.list).toHaveBeenLastCalledWith(undefined)
    await first.invoke('specialist:marketplace-list', { forceRefresh: true })
    expect(marketplace.list).toHaveBeenLastCalledWith({ forceRefresh: true })
    await expect(
      first.invoke('specialist:marketplace-list', { forceRefresh: 'yes' })
    ).rejects.toThrow('Marketplace list does not accept renderer data.')
    await expect(first.invoke('specialist:marketplace-list', {})).rejects.toThrow(
      'Marketplace list does not accept renderer data.'
    )
    expect(marketplace.list).toHaveBeenCalledTimes(2)
  })

  it('routes Marketplace release detail through the public command', async () => {
    const { first, marketplace } = await fixture()
    const release = { specialistId: 'web-research' }
    marketplace.getRelease.mockResolvedValue(release)
    const request = { sourceId: 'official', specialistId: 'web-research', version: '1.0.0' }
    expect(await first.invoke('specialist:marketplace-release-get', request)).toEqual(release)
    expect(marketplace.getRelease).toHaveBeenCalledWith(request)
  })

  it('switches a session Specialist through the public command with Electron IPC parity validation', async () => {
    const { first, requestSwitch } = await fixture()
    requestSwitch.mockResolvedValue({ status: 'applied', contextReset: false })
    expect(
      await first.invoke('specialist:set-session-specialist', {
        sessionId: 'session-1',
        specialistId: 'reviewer'
      })
    ).toEqual({ status: 'applied', contextReset: false })
    expect(requestSwitch).toHaveBeenLastCalledWith('session-1', 'reviewer')
    await first.invoke('specialist:set-session-specialist', { sessionId: 'session-1' })
    expect(requestSwitch).toHaveBeenLastCalledWith('session-1', undefined)
    await expect(
      first.invoke('specialist:set-session-specialist', { specialistId: 'reviewer' })
    ).rejects.toThrow('SET_SESSION_SPECIALIST: sessionId must be a string.')
    await expect(
      first.invoke('specialist:set-session-specialist', {
        sessionId: 'session-1',
        specialistId: 42
      })
    ).rejects.toThrow('SET_SESSION_SPECIALIST: specialistId must be a string or undefined.')
    expect(requestSwitch).toHaveBeenCalledTimes(2)
  })

  it.each(['abort', 'disconnect', 'expiry'] as const)(
    'releases an idle upload slot on %s',
    async (action) => {
      const f = await fixture()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const request = await f.upload()
      await f.upload(zip, 'second', f.second)
      if (action === 'abort') await f.first.invoke('specialist:package-upload-abort', request)
      if (action === 'disconnect') f.first.release()
      if (action === 'expiry') await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      await expect(f.upload(zip, 'third', f.third)).resolves.toEqual({ transferId: 'third' })
    }
  )

  it('keeps a disconnected preview reserved until its work settles', async () => {
    let resume!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
      resume = resolve
    })
    const f = await fixture(async () => {
      entered()
      await pending
    })
    const first = await f.upload()
    await f.upload(zip, 'second', f.second)
    const preview = f.first.invoke('specialist:package-upload-preview', first)
    const outcome = expect(preview).rejects.toThrow(/expired/)
    await started
    f.first.release()
    try {
      await expect(f.upload(zip, 'third', f.third)).rejects.toThrow(/Two Web Specialist imports/)
    } finally {
      resume()
    }
    await outcome
    await expect(f.upload(zip, 'third', f.third)).resolves.toEqual({ transferId: 'third' })
  })

  it('bounds retained Web imports to two without evicting existing candidates', async () => {
    const f = await fixture()
    const first = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    const second = await f.second.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload(zip, 'second', f.second)
    )
    await expect(f.upload(zip, 'third', f.third)).rejects.toMatchObject({
      name: 'ApplicationCommandError',
      code: 'command-failed',
      message:
        'Two Web Specialist imports are already active. Finish or cancel one, then try again.'
    })
    expect(await f.uploads.transferStatus(f.third.invocation([{ transferId: 'third' }]))).toBeNull()
    await f.third.invoke('specialist:package-cancel', { candidateToken: first.candidateToken })
    await expect(f.upload(zip, 'third', f.third)).rejects.toThrow(/Two Web Specialist imports/)
    expect(
      await f.first.invoke('specialist:package-install', { candidateToken: first.candidateToken })
    ).toMatchObject({ status: 'installed' })
    await expect(f.upload(zip, 'third', f.third)).resolves.toEqual({ transferId: 'third' })
    await f.second.invoke('specialist:package-cancel', { candidateToken: second.candidateToken })
    await expect(f.upload(zip, 'next')).resolves.toEqual({ transferId: 'next' })
  })

  it('releases a consumed candidate after installation fails', async () => {
    let catalogUnavailable = false
    const f = await fixture(async () => {
      if (catalogUnavailable) throw new Error('Catalog unavailable')
    })
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    await f.upload(zip, 'second', f.second)
    catalogUnavailable = true
    await expect(
      f.first.invoke('specialist:package-install', { candidateToken: preview.candidateToken })
    ).resolves.toMatchObject({ status: 'failed', code: 'commit-failed' })
    await expect(f.upload(zip, 'third', f.third)).resolves.toEqual({ transferId: 'third' })
  })

  it('retains a candidate awaiting overwrite confirmation', async () => {
    const f = await fixture()
    const initial = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    await f.first.invoke('specialist:package-install', { candidateToken: initial.candidateToken })
    const replacement = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload(zip, 'replacement')
    )
    await f.upload(zip, 'second', f.second)
    await expect(
      f.first.invoke('specialist:package-install', { candidateToken: replacement.candidateToken })
    ).resolves.toMatchObject({ status: 'failed', code: 'overwrite-confirmation-required' })
    await expect(f.upload(zip, 'third', f.third)).rejects.toThrow(/Two Web Specialist imports/)
    await expect(
      f.first.invoke('specialist:package-install', {
        candidateToken: replacement.candidateToken,
        confirmOverwrite: true
      })
    ).resolves.toMatchObject({ status: 'installed' })
    await expect(f.upload(zip, 'third', f.third)).resolves.toEqual({ transferId: 'third' })
  })

  it('keeps an installation reserved through caller release and rejects a concurrent replacement', async () => {
    let installing = false
    let resume!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
      resume = resolve
    })
    const f = await fixture(async () => {
      if (installing) {
        entered()
        await pending
      }
    })
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    await f.upload(zip, 'second', f.second)
    installing = true
    const installation = f.first.invoke('specialist:package-install', {
      candidateToken: preview.candidateToken
    })
    await started
    try {
      await expect(f.upload(zip, 'replacement')).rejects.toThrow(/in progress/)
      f.first.release()
      await expect(f.upload(zip, 'third', f.third)).rejects.toThrow(/Two Web Specialist imports/)
    } finally {
      resume()
    }
    await expect(installation).resolves.toMatchObject({ status: 'installed' })
    await expect(f.upload(zip, 'third', f.third)).resolves.toEqual({ transferId: 'third' })
  })

  it('uploads, previews, installs pending setup, configures and enables a Specialist through public commands', async () => {
    const f = await fixture()
    const request = await f.upload()
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      request
    )
    expect(preview.installable).toBe(true)
    expect(
      (await readdir(f.root, { recursive: true })).filter((path) => path.endsWith('.zip'))
    ).toEqual([])
    const installed = await f.first.invoke<SpecialistPackageInstallResult>(
      'specialist:package-install',
      { candidateToken: preview.candidateToken }
    )
    expect(installed).toMatchObject({
      status: 'installed',
      specialist: { setupPending: true, enabled: false }
    })
    if (installed.status !== 'installed') throw new Error('Expected installation')
    await f.first.invoke('specialist:update', {
      id: installed.specialist.id,
      revision: installed.specialist.revision,
      completeSetup: true
    })
    await f.first.invoke('specialist:set-enabled', { id: installed.specialist.id, enabled: true })
    const snapshot = await f.first.invoke<SpecialistCatalogSnapshot>('specialist:list')
    expect(snapshot.items).toContainEqual(
      expect.objectContaining({ id: 'web-research', setupPending: false, enabled: true })
    )
    expect(f.onProfilesChanged).toHaveBeenCalledTimes(2)
  })

  it('rejects foreign upload handles and foreign candidate installation or cancellation', async () => {
    const f = await fixture()
    const request = await f.upload()
    await expect(f.second.invoke('specialist:package-upload-preview', request)).rejects.toThrow(
      /belong/
    )
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      request
    )
    await f.second.invoke('specialist:package-cancel', { candidateToken: preview.candidateToken })
    expect(
      await f.second.invoke('specialist:package-install', {
        candidateToken: preview.candidateToken
      })
    ).toMatchObject({ status: 'failed' })
    expect(
      await f.first.invoke('specialist:package-install', { candidateToken: preview.candidateToken })
    ).toMatchObject({ status: 'installed' })
  })

  it('rejects oversize declarations and arbitrary paths before staging or preview', async () => {
    const f = await fixture()
    await expect(
      f.first.invoke('specialist:package-upload-begin', {
        transferId: 'large',
        name: 'large.zip',
        size: SPECIALIST_PACKAGE_ARCHIVE_LIMITS.compressedBytes + 1
      })
    ).rejects.toThrow()
    expect(await f.uploads.transferStatus(f.first.invocation([{ transferId: 'large' }]))).toBeNull()
    await expect(
      f.first.invoke('specialist:package-upload-preview', {
        transferId: 'fake',
        path: join(f.root, 'private.zip')
      })
    ).rejects.toThrow()
  })

  it('keeps archive validation and removes malformed completed ZIPs', async () => {
    const f = await fixture()
    const request = await f.upload(strToU8('not a ZIP'))
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      request
    )
    expect(preview.installable).toBe(false)
    expect(
      (await readdir(f.root, { recursive: true })).filter((path) => path.endsWith('.zip'))
    ).toEqual([])
    await expect(f.first.invoke('specialist:package-upload-preview', request)).rejects.toThrow(
      /belong/
    )
  })

  it('aborts partial uploads explicitly and expires candidates without installing', async () => {
    const f = await fixture()
    const request = await f.upload()
    await f.first.invoke('specialist:package-upload-abort', request)
    await expect(f.first.invoke('specialist:package-upload-preview', request)).rejects.toThrow(
      /belong/
    )
    const next = await f.upload(zip, 'package-two')
    const previewCall = vi.spyOn(f.packages, 'preview')
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      next
    )
    const ownerId = previewCall.mock.calls[0][1]
    expect(f.packages.report(preview.candidateToken, ownerId)).toBeDefined()
    f.first.release()
    expect(f.packages.report(preview.candidateToken, ownerId)).toBeUndefined()
    expect(
      (await f.service.listForSettingsSnapshot()).items.some((item) => item.id === 'web-research')
    ).toBe(false)
  })

  it('expires an idle preview and rejects its old candidate at installation', async () => {
    const f = await fixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const request = await f.upload()
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      request
    )
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(
      await f.first.invoke('specialist:package-install', { candidateToken: preview.candidateToken })
    ).toMatchObject({ status: 'failed', code: 'stale-candidate' })
  })

  it('removes an unfinished upload when its caller disconnects', async () => {
    const f = await fixture()
    await f.first.invoke('specialist:package-upload-begin', {
      transferId: 'partial',
      name: 'partial.zip',
      size: zip.length
    })
    await f.uploads.appendTransfer(
      f.first.invocation([{ transferId: 'partial', offset: 0, chunk: zip.slice(0, 10) }])
    )
    const files = async (): Promise<string[]> => {
      const paths = await readdir(f.root, { recursive: true })
      return paths.filter((path) => path.endsWith('.part'))
    }
    expect(await files()).toHaveLength(1)
    f.first.release()
    await vi.waitFor(async () => expect(await files()).toEqual([]))
  })
})

describe('Web Specialist Marketplace lifecycle', () => {
  it('uses distinct server-owned candidates per Web caller and preserves update confirmations', async () => {
    const f = await fixture()
    const request = {
      sourceId: 'official',
      specialistId: 'research',
      version: '1.0.1',
      selectedSkillIds: [],
      selectedConnectorIds: []
    }
    await f.first.invoke('specialist:marketplace-install-prepare', request)
    const id = f.marketplace.prepareInstall.mock.calls[0][1]
    expect(id).toBeLessThan(0)
    const update = {
      candidateToken: 'candidate',
      confirmOverwrite: true,
      skillConflictResolutions: []
    }
    await f.first.invoke('specialist:marketplace-install', update)
    expect(f.marketplace.install).toHaveBeenCalledWith(update, id)
    await f.second.invoke('specialist:marketplace-candidate-cancel', {
      candidateToken: 'candidate'
    })
    expect(f.marketplace.cancel.mock.calls[0][1]).not.toBe(id)
    await f.first.invoke('specialist:marketplace-candidate-cancel', { candidateToken: 'candidate' })
    expect(f.marketplace.cancel).toHaveBeenLastCalledWith('candidate', id)
    f.first.release()
    expect(f.marketplace.dispose).toHaveBeenCalledWith(id)
    await expect(f.first.invoke('specialist:marketplace-install', update)).rejects.toThrow()
    expect(f.marketplace.install).toHaveBeenCalledTimes(1)
  })

  it('disposes a verified candidate that arrives after its Web caller disconnects', async () => {
    const f = await fixture()
    let complete!: (value: unknown) => void
    f.marketplace.prepareInstall.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve
      })
    )
    const pending = f.first.invoke('specialist:marketplace-install-prepare', {})
    const rejected = expect(pending).rejects.toThrow()
    const id = f.marketplace.prepareInstall.mock.calls[0][1]
    f.first.release()
    const disposals = f.marketplace.dispose.mock.calls.length
    complete({ candidateToken: 'late' })
    await rejected
    expect(f.marketplace.dispose.mock.calls.length).toBeGreaterThan(disposals)
    expect(f.marketplace.dispose).toHaveBeenLastCalledWith(id)
  })

  it('previews and removes a real imported Specialist while preserving revision and protected-target checks', async () => {
    const f = await fixture()
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    const installed = await f.first.invoke<SpecialistPackageInstallResult>(
      'specialist:package-install',
      { candidateToken: preview.candidateToken }
    )
    expect(installed.status).toBe('installed')
    const deletion = await f.first.invoke<{ expectedRevision: number }>(
      'specialist:delete-preview',
      { id: 'web-research' }
    )
    await expect(
      f.first.invoke('specialist:delete', {
        id: 'web-research',
        expectedRevision: deletion.expectedRevision + 1,
        deleteSkillIds: []
      })
    ).resolves.toMatchObject({ status: 'failed', code: 'revision-conflict' })
    await expect(
      f.first.invoke('specialist:delete', {
        id: 'reviewer',
        expectedRevision: 1,
        deleteSkillIds: []
      })
    ).resolves.toMatchObject({ status: 'failed', code: 'protected-target' })
    await expect(
      f.first.invoke('specialist:delete', {
        id: 'web-research',
        expectedRevision: deletion.expectedRevision,
        deleteSkillIds: []
      })
    ).resolves.toMatchObject({ status: 'deleted' })
    expect(
      (await f.service.listForSettingsSnapshot()).items.some((item) => item.id === 'web-research')
    ).toBe(false)
  })
})

describe('Specialist desktop document ownership', () => {
  it('allows a local Web user to create a Specialist and prepare a duplicate without saving it', async () => {
    const f = await fixture(undefined, false, 'local')
    const input = {
      name: 'web-author',
      description: 'A local specialist',
      systemPrompt: 'Assist with research.'
    }
    const created = await f.first.invoke<{ id: string }>('specialist:create', input)
    const before = await f.service.listForSettingsSnapshot()
    const draft = await f.first.invoke<{ name: string }>('specialist:duplicate', { id: created.id })
    expect(draft.name).not.toEqual(input.name)
    const snapshot = await f.service.listForSettingsSnapshot()
    expect(snapshot.items.some((item) => item.id === created.id)).toBe(true)
    expect(snapshot.items).toEqual(before.items)
    const remote = await fixture()
    await expect(remote.first.invoke('specialist:create', input)).rejects.toThrow('local human')
    await expect(remote.first.invoke('specialist:duplicate', { id: created.id })).rejects.toThrow(
      'local human'
    )
  })

  it('resolves only the requested session for a local Web caller', async () => {
    const command = 'specialist:resolve-session-specialist'
    const local = await fixture(undefined, false, 'local')
    const profile = await local.service.create({
      name: 'Query test',
      description: 'Readback',
      systemPrompt: 'Review results.'
    })
    local.bindings.setBinding('bound-session', profile.id)
    await expect(
      local.first.invoke(command, { sessionId: 'bound-session' })
    ).resolves.toMatchObject({ kind: 'bound', profile: { id: profile.id } })
    await expect(local.first.invoke(command, { sessionId: 's' })).resolves.toEqual({ kind: 'main' })
    await expect(
      local.first.invoke(command, { sessionId: 's', specialistId: 'override' })
    ).rejects.toThrow()
    const remote = await fixture()
    await expect(remote.first.invoke(command, { sessionId: 's' })).rejects.toThrow('local human')
  })

  it('round-trips a local Web export, checks revision and selection, and rejects remote exports', async () => {
    const f = await fixture(undefined, false, 'local')
    const { id } = await f.first.invoke<{ id: string }>('specialist:create', {
      name: 'web-reviewer',
      description: 'Reviews results.',
      systemPrompt: 'Review results.'
    })
    const preview = await f.first.invoke<{ expectedRevision: number; fileName: string }>(
      'specialist:export-preview',
      { specialistId: id }
    )
    const request = {
      specialistId: id,
      expectedRevision: preview.expectedRevision,
      includedSkillIds: []
    }
    const archive = await f.first.invoke<{ suggestedName: string; dataBase64: string }>(
      'specialist:export-save',
      request
    )
    expect(archive.suggestedName).toBe(preview.fileName)
    const imported = await f.packages.preview(Buffer.from(archive.dataBase64, 'base64'))
    expect(imported.installable).toBe(true)
    await expect(
      f.first.invoke('specialist:export-save', {
        ...request,
        expectedRevision: request.expectedRevision + 1
      })
    ).rejects.toThrow('changed during export')
    await expect(
      f.first.invoke('specialist:export-save', { ...request, includedSkillIds: ['unreferenced'] })
    ).rejects.toThrow('does not reference')
    const remote = await fixture()
    await expect(
      remote.first.invoke('specialist:export-preview', { specialistId: id })
    ).rejects.toThrow('local human')
    await expect(remote.first.invoke('specialist:export-save', request)).rejects.toThrow(
      'local human'
    )
  })

  it('rejects Web authority for every native workflow before invoking an owner', async () => {
    const f = await fixture()
    for (const command of specialistDesktopCommandGroup.commands) {
      await expect(f.first.invoke(command.name, {})).rejects.toThrow('desktop app')
    }
    for (const action of ['inspect-github', 'add', 'remove']) {
      await expect(f.first.invoke(`specialist:marketplace-source-${action}`, {})).rejects.toThrow(
        'local human'
      )
    }
    expect(f.marketplace.addSource).not.toHaveBeenCalled()
    expect(f.marketplace.removeSource).not.toHaveBeenCalled()
    expect(f.marketplace.inspectGitHubSource).not.toHaveBeenCalled()
    expect(f.marketplace.prepareInstall).not.toHaveBeenCalled()
  })

  it('returns concurrent Marketplace progress by ID only to the local caller that started it', async () => {
    const f = await fixture(undefined, false, 'local')
    const channel = 'specialist:marketplace-download-progress-get'
    type ProgressCommand = Extract<
      (typeof specialistApplicationCommandGroup.commands)[number],
      { name: typeof channel }
    >
    type ProgressArgs =
      ProgressCommand extends ApplicationCommand<string, infer Args, unknown> ? Args : never
    expectTypeOf<ProgressArgs>().toEqualTypeOf<readonly [progressId?: string]>()
    const progress = {
      sourceId: 'source',
      specialistId: 'reviewer',
      version: '1',
      progressId: 'download-a',
      transferred: 40,
      total: 100,
      percent: 40
    }
    const finish: Array<() => void> = []
    const reports: Array<() => void> = []
    f.marketplace.prepareInstall.mockImplementation((request, _owner, report) => {
      reports.push(() => report({ ...progress, progressId: request.progressId }))
      if (request.progressId === 'download-a') reports.at(-1)!()
      return new Promise<void>((resolve) => finish.push(resolve))
    })
    const downloadA = f.first.invoke('specialist:marketplace-install-prepare', {
      progressId: 'download-a'
    })
    const downloadB = f.first.invoke('specialist:marketplace-install-prepare', {
      progressId: 'download-b'
    })
    await vi.waitFor(() => expect(f.marketplace.prepareInstall).toHaveBeenCalledTimes(2))
    await expect(f.first.invoke(channel)).resolves.toEqual(progress)
    await expect(f.first.invoke(channel, undefined)).resolves.toEqual(progress)
    await expect(f.first.invoke(channel, 'download-a')).resolves.toEqual(progress)
    await expect(f.first.invoke(channel, 'download-b')).resolves.toBeNull()
    await expect(f.second.invoke(channel, 'download-a')).resolves.toBeNull()
    const remote = await fixture()
    await expect(remote.first.invoke(channel)).rejects.toThrow('local human')
    finish[0]()
    await downloadA
    await expect(f.first.invoke(channel, 'download-a')).resolves.toBeNull()
    reports[1]()
    await expect(f.first.invoke(channel, 'download-b')).resolves.toMatchObject({
      progressId: 'download-b'
    })
    finish[1]()
    await downloadB
    await expect(f.first.invoke(channel)).resolves.toBeNull()
  })

  it.each([true, false])(
    'shares candidate identity across Marketplace actions (desktop=%s)',
    async (desktop) => {
      const f = await fixture(undefined, desktop, 'local')
      await f.first.invoke('specialist:marketplace-source-inspect-github', {})
      await f.first.invoke('specialist:marketplace-source-add', { candidateToken: 'source' })
      await f.first.invoke('specialist:marketplace-install-prepare', {})
      await f.first.invoke('specialist:marketplace-install', { candidateToken: 'install' })
      const id = f.marketplace.inspectGitHubSource.mock.calls[0][1]
      expect(id).toBeLessThan(0)
      expect(f.marketplace.addSource.mock.calls[0][1]).toBe(id)
      expect(f.marketplace.prepareInstall.mock.calls[0][1]).toBe(id)
      expect(f.marketplace.install.mock.calls[0][1]).toBe(id)
      await f.second.invoke('specialist:marketplace-source-inspect-github', {})
      expect(f.marketplace.inspectGitHubSource.mock.calls[1][1]).not.toBe(id)
      f.first.release()
      expect(f.marketplace.dispose).toHaveBeenCalledWith(id)
    }
  )

  it.each([
    'specialist:marketplace-source-inspect-github',
    'specialist:marketplace-install-prepare'
  ])('disposes late candidates returned after release during %s', async (channel) => {
    const f = await fixture(undefined, true)
    let complete!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      complete = resolve
    })
    const work = channel.endsWith('github')
      ? f.marketplace.inspectGitHubSource
      : f.marketplace.prepareInstall
    work.mockReturnValue(pending)
    const result = f.first.invoke(channel, {})
    const rejected = expect(result).rejects.toThrow()
    await vi.waitFor(() => expect(work).toHaveBeenCalledOnce())
    const id = work.mock.calls[0][1]
    f.first.release()
    const before = f.marketplace.dispose.mock.calls.length
    complete({ candidateToken: 'late' })
    await rejected
    expect(f.marketplace.dispose.mock.calls.length).toBeGreaterThan(before)
    expect(f.marketplace.dispose).toHaveBeenLastCalledWith(id)
  })
})

describe('Specialist native files through the shared owner', () => {
  it('selects and installs real ZIP bytes using the same document candidate identity', async () => {
    const f = await fixture(undefined, true)
    const path = join(f.root, 'research.zip')
    await writeFile(path, zip)
    native.chooseFiles.mockResolvedValue({ canceled: false, filePaths: [path] })
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-select'
    )
    expect(native.chooseFiles).toHaveBeenCalledWith(expect.any(Object), 'first')
    await expect(
      f.second.invoke('specialist:package-install', { candidateToken: preview.candidateToken })
    ).resolves.toMatchObject({ status: 'failed', code: 'stale-candidate' })
    await expect(
      f.first.invoke('specialist:package-install', { candidateToken: preview.candidateToken })
    ).resolves.toMatchObject({ status: 'installed' })
  })

  it('does not read a selected ZIP after its document is released', async () => {
    const f = await fixture(undefined, true)
    const preview = vi.spyOn(f.packages, 'preview')
    native.chooseFiles.mockImplementation(async () => {
      f.first.release()
      return { canceled: false, filePaths: [join(f.root, 'does-not-exist.zip')] }
    })
    await expect(f.first.invoke('specialist:package-select')).rejects.toThrow()
    expect(preview).not.toHaveBeenCalled()
  })

  it('keeps the destination intact when a document is revoked while choosing a report path', async () => {
    const f = await fixture(undefined, true)
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    const path = join(f.root, 'report.json')
    await writeFile(path, 'original')
    native.chooseSavePath.mockImplementation(async () => {
      f.first.release()
      return { canceled: false, filePath: path }
    })
    await expect(
      f.first.invoke('specialist:package-report-save', { candidateToken: preview.candidateToken })
    ).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('original')
  })

  it('publishes a selected report atomically and rejects another document report token', async () => {
    const f = await fixture(undefined, true)
    const preview = await f.first.invoke<SpecialistPackageCandidatePreview>(
      'specialist:package-upload-preview',
      await f.upload()
    )
    const path = join(f.root, 'report.json')
    native.chooseSavePath.mockResolvedValue({ canceled: false, filePath: path })
    await expect(
      f.second.invoke('specialist:package-report-save', { candidateToken: preview.candidateToken })
    ).resolves.toEqual({ saved: false })
    expect(native.chooseSavePath).not.toHaveBeenCalled()
    await expect(
      f.first.invoke('specialist:package-report-save', { candidateToken: preview.candidateToken })
    ).resolves.toEqual({ saved: true })
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      summary: { id: 'web-research' }
    })
  })
})
