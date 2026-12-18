import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { dialog } from 'electron'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { basename, dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { englishNativeTranslator } from '../locale/main-process-messages'
import { teamCaseDetailSchema } from '../../shared/team-cases'
import type {
  PackageSelectionSummary,
  SessionPackagePreview,
  SessionPackageRequest
} from '../../shared/session-package'
import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PACKAGE_NOTE_INLINE_BYTES,
  packageAttachmentDraftFromIndex
} from '../../shared/package-attachment'
import { SessionPackageDesktop } from './desktop'
import { PackageAttachmentStore } from './package-attachment-store'
import {
  snapshotPackageAttachments,
  type PreparedAttachmentSnapshot
} from './package-attachment-snapshot'
import { PackageSensitiveContentError, buildSensitiveContentEvidence } from './sensitive-content'
import type { SessionPackageService } from './service'
import { recordPackageAttachmentTransfer } from '../uploads/package-attachment-pending'

const testTemporaryRoot = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  return mkdtemp(join(tmpdir(), 'package-download-tests-'))
})
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  tmpdir: () => testTemporaryRoot
}))
afterAll(() => rm(testTemporaryRoot, { recursive: true, force: true }))

vi.mock('electron', () => ({
  app: { getPath: () => '/home/user', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { showItemInFolder: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() }
}))

await (
  await import('../../../test/runtime-host')
).configureTestElectronHost(await import('electron'))

type ExportToOptions = {
  archiveDestination?: () => string
  attachmentSnapshot?: () => PreparedAttachmentSnapshot | undefined
  onSensitiveContent?: (finding: PackageSensitiveContentError) => void
  signal: AbortSignal
  selectFiles?: (
    files: unknown[],
    signal: AbortSignal,
    summary: PackageSelectionSummary,
    title: string
  ) => Promise<unknown>
}
type ExportTo = (
  request: SessionPackageRequest,
  archive: string,
  options: ExportToOptions
) => Promise<SessionPackagePreview>
type DeliverArchive = (archive: string, options: ExportToOptions) => Promise<SessionPackagePreview>

const request = { projectId: 'project-1', sessionId: 'session-1' }
const stagingDirectory = tmpdir()
const temporaryDirectories: string[] = []

const createTemporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'stage-download-test-'))
  temporaryDirectories.push(directory)
  return directory
}

const selectEverything = async (
  options: ExportToOptions,
  title: string,
  packageAttachments?: PackageSelectionSummary['packageAttachments']
): Promise<void> => {
  if (!options.selectFiles) throw new Error('Expected the desktop file-selection callback.')
  const summary = { retainedFiles: [], metadataBytes: 0, packageAttachments }
  await options.selectFiles([], options.signal, summary, title)
}

const writeArchive = async (archive: string): Promise<SessionPackagePreview> => {
  await writeFile(archive, 'package-bytes')
  return {
    title: 'Package fixture',
    projectName: 'Project fixture',
    branchCount: 1,
    messageCount: 0,
    fileCount: 0,
    totalBytes: Buffer.byteLength('package-bytes'),
    omissions: []
  }
}

const dateStamp = (now = new Date()): string =>
  [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-')

type DesktopOverrides = Pick<
  ConstructorParameters<typeof SessionPackageDesktop>[0],
  'withDataRootWrite' | 'uploadTeamCase'
>
const createDesktop = (
  exportTo: ExportTo,
  store?: PackageAttachmentStore,
  overrides?: DesktopOverrides
): { desktop: SessionPackageDesktop } => {
  const service = { exportTo, packageAttachments: store, options: {} }
  const desktop = new SessionPackageDesktop({
    service: service as unknown as SessionPackageService,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: async () => undefined,
    ...overrides,
    onOperationChanged: (snapshot) => {
      if (
        !store &&
        snapshot.kind === 'export' &&
        snapshot.state === 'awaiting-selection' &&
        snapshot.progress.phase === 'selecting'
      )
        queueMicrotask(() => {
          void desktop.respond({
            action: 'select',
            operationId: snapshot.id,
            excludedStorageKeys: []
          })
        })
    }
  })
  return { desktop }
}

afterEach(async () => {
  vi.clearAllMocks()
  vi.mocked(dialog.showSaveDialog).mockReset()
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  )
})

async function attachmentExportFixture(
  introduction: string,
  introductionFormat?: 'html'
): Promise<{
  root: string
  store: PackageAttachmentStore
  previous: Awaited<ReturnType<PackageAttachmentStore['read']>>
  createExportDesktop: (
    deliverArchive?: DeliverArchive,
    overrides?: DesktopOverrides
  ) => SessionPackageDesktop
}> {
  const root = await createTemporaryDirectory()
  const store = new PackageAttachmentStore(root)
  await store.commit(request, 'setup', {
    ...packageAttachmentDraftFromIndex(undefined),
    introductionFormat,
    introduction
  })
  const previous = await store.read(request)

  const createExportDesktop = (
    deliverArchive: DeliverArchive = writeArchive,
    overrides?: DesktopOverrides
  ): SessionPackageDesktop =>
    createDesktop(
      async (_request, archive, options) => {
        await selectEverything(options, 'HTML export', await store.selection(request, false))
        return deliverArchive(archive, options)
      },
      store,
      overrides
    ).desktop

  return { root, store, previous, createExportDesktop }
}

it('retains whole HTML without publishing it in snapshots and rebases a staged Markdown replacement', async () => {
  const html = '<p>猫' + 'a'.repeat(PACKAGE_INTRODUCTION_HTML_MAX_BYTES - 10) + '</p>'
  expect(Buffer.byteLength(html)).toBe(PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
  const { root, store, previous, createExportDesktop } = await attachmentExportFixture(html, 'html')
  const desktop = createExportDesktop()
  vi.mocked(dialog.showSaveDialog)
    .mockResolvedValueOnce({ canceled: true, filePath: '' })
    .mockResolvedValueOnce({ canceled: true, filePath: '' })
    .mockResolvedValueOnce({ canceled: false, filePath: join(root, 'target.science') })
  const exporting = desktop.export(request)
  try {
    await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('awaiting-selection'))
    const operationId = desktop.operations.snapshot!.id
    const select = (): ReturnType<SessionPackageDesktop['respond']> =>
      desktop.respond({ action: 'select', operationId, excludedStorageKeys: [] })
    const updateDraft = (
      draft: ReturnType<typeof packageAttachmentDraftFromIndex>
    ): ReturnType<SessionPackageDesktop['respond']> =>
      desktop.respond({ action: 'update-attachment-draft', operationId, draft })
    expect(desktop.operations.snapshot?.summary?.packageAttachments?.introduction).toBeUndefined()
    await expect(
      desktop.respond({ action: 'read-attachment-note-page', operationId, offset: 0 })
    ).rejects.toThrow('Unknown package description.')
    const replacementHtml = html.replace('猫', '鳥')
    const originalDraft = packageAttachmentDraftFromIndex(previous)
    const htmlDraft = { ...originalDraft, introduction: replacementHtml }
    expect(() => updateDraft({ ...htmlDraft, introduction: html + 'a' })).toThrow(
      'Package description is too large.'
    )
    const updated = await updateDraft(htmlDraft)
    expect(updated?.packageAttachmentDraft?.introduction).toBeUndefined()
    await select()
    await vi.waitFor(() => {
      expect(dialog.showSaveDialog).toHaveBeenCalledOnce()
      expect(desktop.operations.snapshot?.state).toBe('awaiting-selection')
    })
    expect(desktop.operations.snapshot?.packageAttachmentDraft?.introduction).toBeUndefined()
    expect(desktop.operations.attachmentDraft?.introduction === replacementHtml).toBe(true)
    expect(await store.read(request)).toEqual(previous)
    const pendingId = randomUUID()
    const name = 'introduction.md'
    const pendingPath = join(root, name)
    const replacement = 'Replacement'
    const pending = { originalName: name, size: replacement.length }
    await writeFile(pendingPath, replacement)
    await recordPackageAttachmentTransfer(`pkg-${operationId}-${randomUUID()}`, {
      ...pending,
      id: pendingId,
      sessionId: '.pending',
      path: pendingPath,
      name
    })
    await updateDraft({
      ...originalDraft,
      introductionFormat: 'md',
      files: [...originalDraft.files, { ...pending, pendingId, categoryId: null }]
    })
    await expect(
      desktop.respond({ action: 'read-attachment-note-page', operationId, pendingId, offset: 0 })
    ).resolves.toMatchObject({
      packageNotePage: {
        offset: 0,
        end: replacement.length,
        text: replacement,
        source: { id: pendingId }
      }
    })
    await select()
    await vi.waitFor(() => {
      expect(dialog.showSaveDialog).toHaveBeenCalledTimes(2)
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'awaiting-selection',
        packageAttachmentDraft: {
          introductionFormat: 'md',
          files: expect.arrayContaining([expect.objectContaining({ pendingId })])
        }
      })
    })
    expect(await store.read(request)).toEqual(previous)
    expect(await readFile(pendingPath, 'utf8')).toBe(replacement)
    await store.commit(request, 'concurrent', {
      ...originalDraft,
      introductionFormat: 'md',
      introduction: 'Concurrent'
    })
    const fresh = (await store.read(request))!
    await select()
    await vi.waitFor(() =>
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'awaiting-selection',
        error: expect.stringMatching(/attachments changed/),
        packageAttachmentDraft: {
          baseRevision: fresh.revision,
          files: [expect.objectContaining({ id: fresh.files[0].id, pendingId })]
        }
      })
    )
    await desktop.respond({ action: 'cancel', operationId })
    await expect(exporting).resolves.toEqual({ saved: false })
    expect(desktop.operations.attachmentDraft).toBeUndefined()
    expect(await store.read(request)).toEqual(fresh)
    await expect(readFile(pendingPath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await desktop.close()
    await exporting.catch(() => undefined)
  }
})

it.each(['disk', 'team', 'post-upload publication'] as const)(
  'preserves the saved introduction after a failure at %s',
  async (failure) => {
    const saved = 'Saved Markdown'
    const { root, store, previous, createExportDesktop } = await attachmentExportFixture(saved)
    const dir = join(root, 'uploads/attachment', request.projectId, request.sessionId)
    const name = 'introduction.html'
    const legacy = {
      ...previous!.files[0],
      id: 'att_legacy',
      name,
      originalName: name,
      mimeType: 'text/html'
    }
    await writeFile(join(dir, name), saved)
    await writeFile(
      join(dir, 'attachment.json'),
      JSON.stringify({ ...previous, files: [...previous!.files, legacy] })
    )
    const html = '<p>' + 'x'.repeat(PACKAGE_NOTE_INLINE_BYTES) + '</p>'
    const teamDelivery = failure !== 'disk'
    const retryPublication = failure === 'post-upload publication'
    const deliveryError = teamDelivery
      ? new Error('Test upload failure')
      : Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    const uploadTeamCase = vi.fn(async () => {
      if (!retryPublication) throw deliveryError
      return teamCaseDetailSchema.parse({
        id: 'case-1',
        name: 'Research',
        code: 'C1',
        size_bytes: 1,
        sha256: 'a'.repeat(64),
        created_at: new Date(0).toISOString(),
        owner: { id: 'owner' },
        summary: {
          schema_version: 1,
          file_count: 1,
          total_bytes: 1,
          excluded_files: 0,
          omission_count: 0
        }
      })
    })
    const deliverArchive: DeliverArchive = async (archive, options) => {
      expect(await store.read(request)).toEqual(previous)
      const prepared = options.attachmentSnapshot!()
      const snapshot = join(root, 'snapshot')
      await snapshotPackageAttachments(root, request, snapshot, [], request, prepared)
      expect(
        (await readFile(join(snapshot, 'attachment/introduction/introduction.html'), 'utf8')) ===
          html
      ).toBe(true)
      if (!teamDelivery) throw deliveryError
      return writeArchive(archive)
    }
    let attempts = 0
    const desktop = createExportDesktop(deliverArchive, {
      withDataRootWrite: async (work) => {
        if (++attempts === 2 && retryPublication) throw new Error('Test local publication failure')
        return work()
      },
      uploadTeamCase
    })
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({
      canceled: false,
      filePath: join(root, 'target.science')
    })
    const exporting = desktop.export(request)
    try {
      await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('awaiting-selection'))
      const operationId = desktop.operations.snapshot!.id
      await desktop.respond({
        action: 'update-attachment-draft',
        operationId,
        draft: {
          ...packageAttachmentDraftFromIndex(previous),
          introductionFormat: 'html',
          introduction: html
        }
      })
      await desktop.respond({
        action: 'select',
        operationId,
        excludedStorageKeys: [],
        ...(teamDelivery
          ? { destination: 'org-case', orgCase: { name: 'Research', description: '' } }
          : {})
      })
      if (retryPublication) {
        await expect(exporting).resolves.toMatchObject({
          saved: true,
          uploadedCase: { id: 'case-1' }
        })
        expect(desktop.operations.snapshot?.cleanupPending).toBe(true)
      } else await expect(exporting).rejects.toHaveProperty('cause', deliveryError)
      expect(uploadTeamCase).toHaveBeenCalledTimes(teamDelivery ? 1 : 0)
      expect(await store.read(request)).toEqual(previous)
      expect(await readFile(join(dir, name), 'utf8')).toBe(saved)
      expect((await store.selection(request, false)).introduction).toBe(saved)
      if (retryPublication) {
        await expect(
          desktop.respond({ action: 'retry-cleanup', operationId })
        ).resolves.toMatchObject({
          state: 'succeeded',
          cleanupPending: false
        })
        const [{ id, sha256 }] = (await store.read(request))!.files
        const { path } = await store.locate(request, id, sha256)
        expect((await readFile(path, 'utf8')) === html).toBe(true)
        expect(uploadTeamCase).toHaveBeenCalledOnce()
      }
    } finally {
      await desktop.close()
      await exporting.catch(() => undefined)
    }
  }
)

it('stages the .science download for stageDownload callers without a native dialog', async () => {
  const exportTo = vi.fn(
    async (_request: SessionPackageRequest, archive: string, options: ExportToOptions) => {
      await selectEverything(options, 'Web Session')
      return writeArchive(archive)
    }
  )
  const { desktop } = createDesktop(exportTo)
  try {
    const first = await desktop.export(request, undefined, undefined, { stageDownload: true })
    expect(first).toMatchObject({ saved: true })
    const firstPath = first.filePath!
    expect(dirname(dirname(dirname(firstPath)))).toBe(stagingDirectory)
    expect(extname(firstPath)).toBe('.science')
    expect(basename(firstPath)).toContain('Web Session')
    expect(basename(firstPath)).toContain(dateStamp())
    expect(await readFile(firstPath, 'utf8')).toBe('package-bytes')
    // The renderer downloads this path, so main never opens the native save dialog.
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()

    const second = await desktop.export(request, undefined, undefined, { stageDownload: true })
    expect(second).toMatchObject({ saved: true })
    // Same day and title: private export directories preserve both downloads.
    expect(second.filePath).not.toBe(firstPath)
    expect(dirname(second.filePath!)).not.toBe(dirname(firstPath))
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
  } finally {
    await desktop.close()
  }
})

it('keeps the confirmed Web export on its browser download path', async () => {
  const exportTo = vi.fn(
    async (_request: SessionPackageRequest, archive: string, options: ExportToOptions) => {
      options.onSensitiveContent?.(
        new PackageSensitiveContentError(
          'session.json @0?token=synthetic-private-value',
          'token',
          buildSensitiveContentEvidence(
            'token=synthetic-private-value',
            { offset: 0, length: 5, rule: 'token' },
            'session.json'
          )
        )
      )
      await selectEverything(options, 'Private Session')
      return writeArchive(archive)
    }
  )
  const { desktop } = createDesktop(exportTo)
  try {
    const exporting = desktop.export(request, undefined, undefined, { stageDownload: true })
    await expect.poll(() => desktop.operations.snapshot?.sensitiveExportReview).toBeDefined()
    const pending = desktop.operations.snapshot!
    expect(pending.sensitiveExportReview?.destination).toBeUndefined()
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    await desktop.respond(
      { action: 'export-with-sensitive-content', operationId: pending.id },
      'desktop'
    )
    await expect(exporting).resolves.toMatchObject({ saved: true })
    expect(exportTo).toHaveBeenCalledOnce()
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
    const stagedPath = desktop.operations.snapshot!.result!.filePath!
    expect(dirname(dirname(dirname(stagedPath)))).toBe(stagingDirectory)
    expect(extname(stagedPath)).toBe('.science')
    expect(await readFile(stagedPath, 'utf8')).toBe('package-bytes')
  } finally {
    await desktop.close()
  }
})

it('keeps the Electron save-dialog path when stageDownload is not requested', async () => {
  const destination = join(await createTemporaryDirectory(), 'electron.science')
  vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: destination })
  const exportTo = vi.fn(
    async (_request: SessionPackageRequest, archive: string, options: ExportToOptions) => {
      await selectEverything(options, 'Desktop Session')
      expect(options.archiveDestination?.()).toBe(destination)
      return writeArchive(options.archiveDestination?.() ?? archive)
    }
  )
  const { desktop } = createDesktop(exportTo)
  try {
    await expect(desktop.export(request)).resolves.toEqual({ saved: true, filePath: destination })
    expect(dialog.showSaveDialog).toHaveBeenCalledOnce()
    expect(await readFile(destination, 'utf8')).toBe('package-bytes')
  } finally {
    await desktop.close()
  }
})

it('keeps explicit-destination CLI exports dialog-free and outside the staging directory', async () => {
  const destination = join(await createTemporaryDirectory(), 'cli.science')
  const exportTo = vi.fn(
    async (_request: SessionPackageRequest, archive: string, options: ExportToOptions) => {
      expect(options.selectFiles).toBeUndefined()
      return writeArchive(archive)
    }
  )
  const { desktop } = createDesktop(exportTo)
  try {
    await expect(desktop.export(request, 'cli-client', destination)).resolves.toEqual({
      saved: true,
      filePath: destination
    })
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
    expect(await readFile(destination, 'utf8')).toBe('package-bytes')
  } finally {
    await desktop.close()
  }
})

it('isolates hosts and prunes only their own expired export directories', async () => {
  const exportTo: ExportTo = async (_request, archive, options) => {
    await selectEverything(options, 'Same title')
    return writeArchive(archive)
  }
  const first = createDesktop(exportTo).desktop
  const second = createDesktop(exportTo).desktop
  try {
    const [a, b] = await Promise.all([
      first.export(request, undefined, undefined, { stageDownload: true }),
      second.export(request, undefined, undefined, { stageDownload: true })
    ])
    expect(a.filePath).not.toBe(b.filePath)
    expect(basename(a.filePath!)).toBe(basename(b.filePath!))
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(dirname(a.filePath!), old, old)
    await utimes(dirname(b.filePath!), old, old)
    await first.export(request, undefined, undefined, { stageDownload: true })
    await expect(stat(a.filePath!)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(b.filePath!, 'utf8')).toBe('package-bytes')
    await first.close()
    expect(await readFile(b.filePath!, 'utf8')).toBe('package-bytes')
  } finally {
    await first.close()
    await second.close()
  }
})

it('reclaims an exited host download root without touching a live host or legacy files', async () => {
  const exportTo: ExportTo = async (_request, archive, options) => {
    await selectEverything(options, 'Web Session')
    return writeArchive(archive)
  }
  const previous = createDesktop(exportTo).desktop
  const other = createDesktop(exportTo).desktop
  const next = createDesktop(exportTo).desktop
  const legacy = await mkdtemp(join(stagingDirectory, 'open-science-package-exports-'))
  const legacyArchive = join(legacy, 'legacy.science')
  const host = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore']
  })
  const exited = once(host, 'close')
  // Observe launch errors even if a fixture operation fails before we await the exit.
  void exited.catch(() => {})
  let abandoned: string | undefined
  try {
    const oldDownload = await previous.export(request, undefined, undefined, {
      stageDownload: true
    })
    const oldRoot = dirname(dirname(oldDownload.filePath!))
    const otherRoot = join(
      stagingDirectory,
      basename(oldRoot).replace(`-${process.pid}-`, `-${host.pid}-`)
    )
    if (otherRoot !== oldRoot) await rename(oldRoot, otherRoot)
    abandoned = otherRoot
    await writeArchive(legacyArchive)

    await other.export(request, undefined, undefined, { stageDownload: true })
    const oldArchive = join(
      otherRoot,
      basename(dirname(oldDownload.filePath!)),
      basename(oldDownload.filePath!)
    )
    expect(await readFile(oldArchive, 'utf8')).toBe('package-bytes')
    host.stdin.end()
    expect((await exited)[0]).toBe(0)

    await next.export(request, undefined, undefined, { stageDownload: true })
    await expect(stat(otherRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(legacyArchive, 'utf8')).toBe('package-bytes')
  } finally {
    host.stdin.end()
    await exited.catch(() => {})
    await Promise.all([previous.close(), other.close(), next.close()])
    if (abandoned) await rm(abandoned, { recursive: true, force: true })
    await rm(legacy, { recursive: true, force: true })
  }
})

it('keeps the admitted export policy when a concurrent desktop export is rejected', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const { desktop } = createDesktop(async (_request, archive, options) => {
    await blocked
    await selectEverything(options, 'Concurrent Session')
    return writeArchive(archive)
  })
  try {
    const pending = desktop.export(request, undefined, undefined, { stageDownload: true })
    await expect(desktop.export(request)).rejects.toThrow('already in progress')
    release()
    const result = await pending
    expect(result.filePath).toContain(stagingDirectory)
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
  } finally {
    release()
    await desktop.close()
  }
})

it('releases superseded introduction uploads while retaining the other format until cancellation', async () => {
  const { root, previous, createExportDesktop } = await attachmentExportFixture('Before')
  const desktop = createExportDesktop()
  const exporting = desktop.export(request)
  try {
    await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('awaiting-selection'))
    const operationId = desktop.operations.snapshot!.id
    const update = async (introductionFormat: 'md' | 'html'): Promise<string> => {
      const pendingId = randomUUID()
      const path = join(root, pendingId)
      await writeFile(path, 'image')
      await recordPackageAttachmentTransfer(`pkg-${operationId}-${randomUUID()}`, {
        id: pendingId,
        sessionId: '.pending',
        path,
        name: 'logo.png',
        originalName: 'logo.png',
        size: 5
      })
      await desktop.respond({
        action: 'update-attachment-draft',
        operationId,
        draft: {
          ...packageAttachmentDraftFromIndex(previous),
          introductionFormat,
          introduction: 'Sample',
          introductionAssets: [{ pendingId, path: 'assets/logo.png', size: 5 }]
        }
      })
      return path
    }
    const first = await update('md')
    const html = await update('html')
    expect(await readFile(first, 'utf8')).toBe('image')
    const next = await update('md')
    await expect(stat(first)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(html, 'utf8')).toBe('image')
    await desktop.respond({ action: 'cancel', operationId })
    await exporting
    for (const path of [html, next])
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await desktop.close()
    await exporting.catch(() => undefined)
  }
})
