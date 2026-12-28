import { initDataRoot } from '../storage-root'
import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ArchiveAvailabilityError, SessionExportBlockedError } from '../archive/availability-error'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { dialog, shell } from 'electron'
import {
  createArtifactVersionRequest,
  createProvenanceTestFixture
} from '../artifacts/provenance-test-fixtures'
import { SessionRepository } from '../session-persistence/repository'
import { SessionProjectionRepository } from '../session-persistence/projection'
import { createFrameNotebookLane } from '../notebook/lane-identity'
import { NotebookRunRepository } from '../notebook/repository'
import { englishNativeTranslator, translateNativeMessage } from '../locale/main-process-messages'
import { PackageImportRecoveryRequiredError, SessionPackageService } from './service'
import { SessionPackageDesktop } from './desktop'
import { TeamCaseFailure } from './team-cases'
import { BrowserPackageImport } from './browser-import'
import { findBrowserImportPort } from './test-helpers/browser-import-port'
// @ts-expect-error The published ESM entry uses a sibling browser-import.d.ts.
import { prepareBrowserImport } from '../../../packages/open-science/browser-import.mjs'
import { sessionPackageCommandContracts } from '../../shared/session-package'
import * as fileIo from '../bounded-file-io'
import * as fs from 'node:fs'
import nativeFs from 'node:fs'
import * as zlib from 'node:zlib'
import * as storageUsage from '../storage/usage'
import * as fsPromises from 'node:fs/promises'
import { c as createTar, x as extractTar } from 'tar'
import { paceFileIo } from '../file-io-pacing'
import { withPackageTransfer } from './transfer'
import { initLogger, flushLogs } from '@aipoch/diagnostics/node'
import { projectDiagnosticLog } from '../session-diagnostics/projection'

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>())
}))

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>())
}))
vi.mock('node:zlib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:zlib')>())
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/home/user', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { showItemInFolder: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() }
}))
// Drive confirmation for tests that exercise work after the user approves the import.
const createConfirmingDesktop = (
  options: ConstructorParameters<typeof SessionPackageDesktop>[0]
): SessionPackageDesktop => {
  const desktop = new SessionPackageDesktop({
    ...options,
    onOperationChanged: (snapshot) => {
      options.onOperationChanged?.(snapshot)
      if (snapshot.state !== 'awaiting-selection' || !snapshot.importPreview) return
      queueMicrotask(() => {
        const current = desktop.operations.snapshot
        if (
          current?.id === snapshot.id &&
          current.state === 'awaiting-selection' &&
          current.importPreview
        )
          desktop.respond({ action: 'confirm-import', operationId: snapshot.id })
      })
    }
  })
  return desktop
}
const packageFailureMessage =
  'Could not complete the Session package operation. Check the package and available disk space, then try again.'
const causeMessages = (error: unknown): string[] => {
  const messages: string[] = []
  for (let current = error; current instanceof Error; current = current.cause)
    messages.push(current.message)
  return messages
}
const fixtures: Awaited<ReturnType<typeof createProvenanceTestFixture>>[] = []

it('preserves allowlisted archive diagnostics through Desktop and its durable receipt', async () => {
  const correlationId = '449ce896-0b08-4de2-8a94-06c911674e14'
  const profile = await createProvenanceTestFixture()
  fixtures.push(profile)
  const error = new Error(
    'RO-Crate metadata does not match the Session package. File: README.md; field: sha256; expected: ' +
      `${'a'.repeat(64)}; actual: ${'b'.repeat(64)}.`
  )
  const service = {
    ensurePackageTemporaryRoot: async () => undefined,
    importFrom: async () => {
      throw error
    },
    packageTemporaryRoot: profile.storageRoot
  } as unknown as SessionPackageService
  const settled = Promise.withResolvers<void>()
  const desktop = new SessionPackageDesktop({
    service,
    exportReceiptProfile: profile.storageRoot,
    onOperationChanged: () => {
      if (!desktop.operations.active) settled.resolve()
    },
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  try {
    await writeFile(join(profile.storageRoot, 'invalid.science'), 'fixture')
    const initial = await desktop.respond({
      action: 'agent-import',
      sourcePath: join(profile.storageRoot, 'invalid.science'),
      target: { projectId: 'project-1' },
      correlationId
    })
    const operationId = initial!.id
    await settled.promise
    expect(desktop.operations.snapshot).toMatchObject({
      id: operationId,
      state: 'failed',
      agent: { failure: 'ro-crate-mismatch' }
    })
    const recovered = new SessionPackageDesktop({
      service,
      exportReceiptProfile: profile.storageRoot,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined
    })
    const receipt = await recovered.respond({ action: 'lookup-agent-operation', operationId })
    expect(receipt?.agent?.failure).toBe('ro-crate-mismatch')
  } finally {
    await desktop.operations.close()
  }
})

it('recovers operation-owned import cleanup after the Desktop owner is restarted', async () => {
  const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const inspectImportRecovery = vi.fn(async () => ({
    operationId,
    projectId: 'project-1',
    sessionId: 'session-1',
    committed: true
  }))
  const recover = vi.fn(async () => undefined)
  const withPackageCleanupWriteMock = vi.fn(
    async (_operationId: string, work: () => Promise<unknown>) => work()
  )
  const withPackageCleanupWrite = withPackageCleanupWriteMock as unknown as <T>(
    operationId: string,
    work: () => Promise<T>
  ) => Promise<T>
  const desktop = new SessionPackageDesktop({
    service: { inspectImportRecovery, recover } as unknown as SessionPackageService,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    withPackageCleanupWrite,
    afterImport: async () => undefined
  })
  try {
    await expect(
      desktop.respond({ action: 'lookup-agent-operation', operationId })
    ).resolves.toMatchObject({
      id: operationId,
      state: 'succeeded',
      cleanupPending: true,
      result: { imported: { projectId: 'project-1', sessionId: 'session-1' } }
    })
    await expect(desktop.respond({ action: 'retry-cleanup', operationId })).resolves.toMatchObject({
      id: operationId,
      state: 'succeeded',
      cleanupPending: false,
      result: { imported: { projectId: 'project-1', sessionId: 'session-1' } }
    })
    expect(withPackageCleanupWriteMock).toHaveBeenCalledWith(operationId, expect.any(Function))
    expect(recover).toHaveBeenCalledWith({ operationId })
  } finally {
    await desktop.close()
  }
})

it.each([
  { status: 'failed', exitCode: -1 },
  { status: 'failed', exitCode: 1 },
  { status: 'completed', exitCode: 0 },
  { status: 'timeout', exitCode: null }
] as const)(
  'exports a settled Session after a $status Shell run with exit code $exitCode',
  async ({ status, exitCode }) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    initDataRoot(fixture.storageRoot)
    const request = { projectId: 'project-1', sessionId: 'session-1' }
    await fixture.client.project.create({ data: { id: request.projectId, name: 'Research' } })
    const sessions = new SessionRepository(fixture.storageRoot)
    await sessions.saveSession({
      id: request.sessionId,
      projectId: request.projectId,
      title: 'Research',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const lane = createFrameNotebookLane(
      request.projectId,
      request.sessionId,
      'root-frame-session-1'
    )
    await fixture.notebookRepository.loadOrCreate({
      ...request,
      lane,
      workspaceCwd: fixture.storageRoot
    })
    // The supplied diagnostic contains this terminal Shell outcome. Persist it through the
    // normal writer; exporting must read it through a fresh Notebook repository instance.
    await fixture.notebookRepository.appendRun({
      ...request,
      lane,
      run: {
        runId: 'run-1',
        cellId: 'cell-1',
        source: 'agent',
        kernelKind: 'bash',
        status,
        startedAt: 1,
        endedAt: 2,
        exitCode,
        script: '',
        text: { stdout: '', stderr: '', traceback: '', plain: [] },
        outputs: [],
        artifacts: [],
        workingFiles: []
      }
    })
    const filePath = join(fixture.storageRoot, 'settled.science')
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const release = vi.fn()
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined,
      reserveExport: async () => release,
      onOperationChanged: (snapshot) => {
        if (snapshot.kind === 'export' && snapshot.state === 'awaiting-selection')
          queueMicrotask(() =>
            desktop.respond({ action: 'select', operationId: snapshot.id, excludedStorageKeys: [] })
          )
      }
    })
    const notebookPath = join(
      fixture.storageRoot,
      'notebooks',
      request.projectId,
      request.sessionId,
      'run.json'
    )
    const before = await readFile(notebookPath)
    try {
      const outcomes: unknown[] = []
      for (let attempt = 0; attempt < 4; attempt++) {
        outcomes.push(
          await desktop.export(request).catch((error: unknown) => ({
            phase: desktop.operations.snapshot?.progress.phase,
            reasons: causeMessages(error)
          }))
        )
        expect(desktop.operations.active).toBe(false)
      }
      expect(release).toHaveBeenCalledTimes(4)
      expect(await readFile(notebookPath)).toEqual(before)
      expect(outcomes).toEqual(Array.from({ length: 4 }, () => ({ saved: true, filePath })))
      expect((await readFile(filePath)).length).toBeGreaterThan(0)
      const imported = await service.importFrom(filePath)
      await expect(
        new NotebookRunRepository(fixture.storageRoot).findExisting(
          imported.projectId,
          imported.sessionId
        )
      ).resolves.toMatchObject({ runs: [expect.objectContaining({ status, exitCode })] })
    } finally {
      await desktop.close()
      await service.close()
      initDataRoot(undefined)
    }
  }
)

afterEach(async () => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()))
})

it('leaves the save-location wait while processing files after destination selection', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  const request = { projectId: 'project-1', sessionId: 'session-1' }
  await fixture.client.project.create({ data: { id: request.projectId, name: 'Research' } })
  await new SessionRepository(fixture.storageRoot).saveSession({
    id: request.sessionId,
    projectId: request.projectId,
    title: 'Research',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  const source = join(
    fixture.storageRoot,
    'notebooks',
    request.projectId,
    request.sessionId,
    'data.bin'
  )
  await mkdir(dirname(source), { recursive: true })
  await writeFile(source, Buffer.alloc(64 * 1024))
  const filePath = join(fixture.storageRoot, 'research.science')
  let selected = false
  vi.mocked(dialog.showSaveDialog).mockImplementation(async () => {
    selected = true
    return { canceled: false, filePath }
  })
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: async () => undefined,
    onOperationChanged: (snapshot) => {
      if (snapshot.state === 'awaiting-selection')
        queueMicrotask(() =>
          desktop.respond({
            action: 'select',
            operationId: snapshot.id,
            excludedStorageKeys: []
          })
        )
    }
  })
  const digest = fileIo.digestFileWithinBudget
  const phases: string[] = []
  vi.spyOn(fileIo, 'digestFileWithinBudget').mockImplementation((...args) => {
    // Observe real post-picker file processing without replacing hashing or the service.
    if (selected) phases.push(desktop.operations.snapshot!.progress.phase)
    return digest(...args)
  })
  try {
    await expect(desktop.export(request)).resolves.toEqual({ saved: true, filePath })
    expect(dialog.showSaveDialog).toHaveBeenCalledOnce()
    expect(phases.length).toBeGreaterThan(0)
    expect(phases).not.toContain('choosing-location')
  } finally {
    await desktop.close()
    await service.close()
    initDataRoot(undefined)
  }
})

it.each([
  [new SessionExportBlockedError('permission'), 'permission request'],
  [
    new Error('Required Web execution evidence cannot be shared under the current data policy.'),
    'Could not create the session package'
  ],
  [new ArchiveAvailabilityError('project-archived'), 'Restore the archived project'],
  [
    new Error('Wait for the application handoff to finish before transferring research.'),
    'application handoff'
  ]
] as const)(
  'reports a blocked export before opening the save picker: %s',
  async (failure, message) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      reserveExport: async () => {
        throw failure
      },
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined
    })
    try {
      await expect(desktop.export({ projectId: 'p', sessionId: 's' })).rejects.toThrow(message)
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'failed',
        exportBlocked: true,
        error: expect.stringContaining(message)
      })
      expect(dialog.showSaveDialog).not.toHaveBeenCalled()
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it.each([
  {
    name: 'unversioned reference',
    exportMessage:
      'A historical file reference in this session has no immutable version. Use Export conversation to save the messages.',
    versionId: undefined,
    notebookJson: undefined,
    reason: 'Legacy file references must have immutable Versions before packaging.'
  },
  {
    name: 'missing version',
    exportMessage:
      'This session could not be packaged. Open the session menu and choose Export conversation to save the messages.',
    versionId: 'missing-version',
    notebookJson: undefined,
    reason: 'Session or Notebook references missing file evidence.'
  },
  {
    name: 'unrecognized parser failure',
    exportMessage:
      'Could not create the session package. Export diagnostics from the session menu for troubleshooting.',
    versionId: undefined,
    notebookJson: 'private-study-canary private-research-canary',
    reason: undefined
  }
])(
  'retains safe preparation diagnostics for $name',
  async ({ versionId, notebookJson, reason, exportMessage }) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    initDataRoot(fixture.storageRoot)
    const logDir = join(fixture.storageRoot, 'logs')
    initLogger({ logDir, mirrorToConsole: false })
    const sessions = new SessionRepository(fixture.storageRoot)
    await fixture.client.project.create({ data: { id: 'project-1', name: 'Research' } })
    await sessions.saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Research',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        {
          id: 'message-1',
          role: 'agent',
          content: '',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 2,
          parts: [
            {
              type: 'artifact',
              source: 'artifact',
              id: 'artifact-1',
              versionId,
              name: 'private-study-canary.txt',
              path: 'private-research-canary'
            }
          ]
        }
      ]
    })
    if (notebookJson) {
      const notebookRoot = join(fixture.storageRoot, 'notebooks', 'project-1', 'session-1')
      await mkdir(notebookRoot, { recursive: true })
      await writeFile(join(notebookRoot, 'run.json'), notebookJson)
    }
    const request = { projectId: 'project-1', sessionId: 'session-1' }
    const before = await sessions.loadSession(request.projectId, request.sessionId)
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const release = vi.fn()
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      reserveExport: async () => release,
      afterImport: async () => undefined
    })
    try {
      const failure = await desktop.export(request).catch((error: unknown) => error)
      expect(desktop.operations.snapshot?.exportBlocked).toBe(true)
      if (reason) expect(causeMessages(failure)).toEqual([exportMessage, reason])
      else {
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).cause).toBeInstanceOf(SyntaxError)
        expect(((failure as Error).cause as Error).message).toContain('private-')
      }
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'failed',
        progress: { phase: 'preparing' },
        error: exportMessage
      })
      expect(desktop.operations.active).toBe(false)
      expect(release).toHaveBeenCalledOnce()
      expect(dialog.showSaveDialog).not.toHaveBeenCalled()
      expect(await sessions.loadSession(request.projectId, request.sessionId)).toEqual(before)
      await flushLogs()
      const logs = (await readFile(join(logDir, 'main.log'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((record) => record.scope === 'session-package')
      expect(JSON.stringify(logs)).not.toContain('private-study-canary')
      expect(JSON.stringify(logs)).not.toContain('private-research-canary')
      const warning = logs.find((record) => record.msg === 'Session package operation failed')
      const expected = {
        operationId: desktop.operations.snapshot!.id,
        phase: 'preparing',
        errorCategory: reason ? 'error' : 'syntax',
        ...(reason ? { error: { message: reason } } : {})
      }
      expect(warning?.data).toEqual(expected)
      expect(projectDiagnosticLog(warning)).toMatchObject({ diagnostics: expected })
      const snapshotFailures = logs.filter(
        (record) =>
          record.data?.operation === 'session-package.export-snapshot' &&
          record.data?.outcome === 'failed'
      )
      expect(snapshotFailures).toHaveLength(1)
      const snapshotFailure = snapshotFailures[0]
      const snapshotEvidence = {
        ...request,
        operation: 'session-package.export-snapshot',
        operationId: expect.any(String),
        phase: notebookJson ? 'read-notebooks' : 'collect-records',
        outcome: 'failed',
        errorCategory: reason ? 'error' : 'syntax',
        durationMs: expect.any(Number)
      }
      expect(snapshotFailure.data).toMatchObject(snapshotEvidence)
      expect(projectDiagnosticLog(snapshotFailure)).toMatchObject({ diagnostics: snapshotEvidence })
      expect(
        logs
          .filter((record) => record.data?.operationId === snapshotFailure.data.operationId)
          .map((record) => record.data.phase)
          .filter(Boolean)
      ).toContain('load-session')
    } finally {
      await desktop.close()
      await service.close()
      await flushLogs()
      initDataRoot(undefined)
    }
  }
)

it.each([
  { destination: 'existing', mode: 'plain' },
  { destination: 'new', mode: 'plain' },
  { destination: 'existing', mode: 'cancel' }
] as const)(
  'resumes one committed import after repeated publication failures ($destination/$mode)',
  async ({ destination, mode }) => {
    const source = await createProvenanceTestFixture()
    const target = await createProvenanceTestFixture()
    fixtures.push(source, target)
    initDataRoot(target.storageRoot)
    await source.client.project.create({ data: { id: 'source', name: 'Source' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'original',
      projectId: 'source',
      title: 'Retry committed history',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    if (destination === 'existing')
      await target.client.project.create({ data: { id: 'target', name: 'Target' } })
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const archive = join(source.storageRoot, 'committed.science')
    await exporter.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    const published: Array<{ projectId: string; sessionId: string }> = []
    const configRoot = join(target.storageRoot, 'config')
    const options = {
      storageRoot: target.storageRoot,
      configRoot,
      getClient: async () => target.client,
      onSessionPublished: async (publication: { projectId: string; sessionId: string }) => {
        published.push({ projectId: publication.projectId, sessionId: publication.sessionId })
        if (published.length <= (mode === 'cancel' ? 2 : 1)) {
          if (mode === 'cancel') desktop.operations.cancel()
          throw new Error('Publication temporarily unavailable')
        }
      }
    }
    const service = new SessionPackageService(options)
    const importFrom = vi.spyOn(service, 'importFrom')
    const inspect = vi.spyOn(service, 'inspect')
    const reserve = vi.fn<(projectId: string) => Promise<() => void>>(async () => () => undefined)
    const afterImport = vi.fn(async () => undefined)
    const desktop = createConfirmingDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      reserveImport: reserve,
      afterImport
    })
    const request =
      destination === 'existing' ? { projectId: 'target' } : { projectName: 'Imported' }
    if (mode === 'plain')
      vi.spyOn(SessionProjectionRepository.prototype, 'prepareSave').mockRejectedValueOnce(
        new Error('Projection temporarily unavailable')
      )
    try {
      const failure = await desktop
        .import(undefined, 'client', request, archive)
        .catch((error: unknown) => error)
      expect(failure).toMatchObject({ message: packageFailureMessage, cause: expect.any(Error) })
      expect(causeMessages(failure)).toContain(
        mode === 'plain'
          ? 'Projection temporarily unavailable'
          : 'Publication temporarily unavailable'
      )
      expect(desktop.operations.snapshot).toMatchObject({ state: 'failed' })
      expect(desktop.operations.snapshot?.result?.recovery).toBeUndefined()
      const requestId = desktop.operations.snapshot!.importRequestId
      const [witness] = await target.client.fileOriginSession.findMany()
      expect(witness).toBeDefined()
      const identity = { projectId: witness.projectId, sessionId: witness.sessionId }
      expect(await target.client.fileOriginSession.count()).toBe(1)
      expect(await target.client.session.count()).toBe(mode === 'plain' ? 0 : 1)
      expect(await readdir(join(configRoot, 'session-package-imports'))).toHaveLength(1)
      // Keep the original file for the ordinary retry that previously duplicated imports.
      // Other cases also prove recovery does not depend on that file remaining available.
      if (destination === 'new' || mode === 'cancel') await fsPromises.rm(archive)
      desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
      await vi.waitFor(() => expect(published).toHaveLength(mode === 'cancel' ? 2 : 1))
      await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('failed'))
      expect(desktop.operations.snapshot?.importRequestId).toBe(requestId)
      expect(await target.client.fileOriginSession.count()).toBe(1)
      if (destination === 'new') {
        // A running app can recover on data-root reconnect before the user retries.
        await service.recover()
        expect(await readdir(join(configRoot, 'session-package-imports'))).toEqual([])
      }
      const remove = fsPromises.rm
      const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
        if (dirname(String(path)) === join(target.storageRoot, 'session-package-imports'))
          throw new Error('Staging cleanup temporarily unavailable')
        return remove(path, ...args)
      })
      desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
      await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('succeeded'))
      const snapshot = desktop.operations.snapshot!
      expect(snapshot).toMatchObject({ cleanupPending: true, result: { imported: identity } })
      expect(() => desktop.respond({ action: 'retry-import', operationId: snapshot.id })).toThrow(
        'Wait for the current package operation'
      )
      cleanup.mockRestore()
      await desktop.respond({ action: 'retry-cleanup', operationId: snapshot.id })
      expect(desktop.operations.snapshot?.cleanupPending).toBe(false)
      expect(importFrom).toHaveBeenCalledOnce()
      expect(inspect).not.toHaveBeenCalled()
      expect(afterImport).toHaveBeenCalledExactlyOnceWith(identity, 'client', destination === 'new')
      expect(reserve.mock.calls.map(([id]) => id)).toEqual(
        destination === 'existing' ? ['target', 'target', 'target'] : []
      )
      expect(
        published.every(
          (item) => item.projectId === identity.projectId && item.sessionId === identity.sessionId
        )
      ).toBe(true)
      await desktop.close()
      await service.close()
      const restarted = new SessionPackageService(options)
      try {
        await restarted.recover()
        expect(await target.client.fileOriginSession.count()).toBe(1)
        expect(await target.client.session.count()).toBe(1)
        expect(await target.client.project.count()).toBe(1)
        expect((await new SessionRepository(configRoot).loadAll()).sessions).toHaveLength(1)
        expect(await readdir(join(configRoot, 'session-package-imports'))).toEqual([])
      } finally {
        await restarted.close()
      }
    } finally {
      await desktop.close()
      await service.close()
      await exporter.close()
    }
  },
  60_000
)

it.each(['same', 'different'] as const)(
  'starts an explicit import as a new request for the %s destination at the same path',
  async (destination) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    initDataRoot(fixture.storageRoot)
    const archive = join(fixture.storageRoot, 'explicit.science')
    await writeFile(archive, 'private source bytes')
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const resume = vi.fn(async () => ({ projectId: 'target', sessionId: 'old-import' }))
    const nextIdentity = {
      projectId: destination === 'same' ? 'target' : 'new-target',
      sessionId: 'new-import'
    }
    const importFrom = vi
      .spyOn(service, 'importFrom')
      .mockRejectedValueOnce(
        new PackageImportRecoveryRequiredError(
          { projectId: 'target', sessionId: 'old-import' },
          resume,
          new Error('Publication unavailable')
        )
      )
      .mockResolvedValueOnce(nextIdentity)
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined
    })
    try {
      await expect(
        desktop.import(undefined, undefined, { projectId: 'target' }, archive)
      ).rejects.toMatchObject({
        message: packageFailureMessage,
        cause: expect.objectContaining({
          cause: expect.objectContaining({ message: 'Publication unavailable' })
        })
      })
      await expect(
        desktop.import(
          undefined,
          undefined,
          {
            projectId: destination === 'same' ? 'target' : 'new-target'
          },
          archive
        )
      ).resolves.toEqual(nextIdentity)
      expect(importFrom).toHaveBeenCalledTimes(2)
      expect(resume).not.toHaveBeenCalled()
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it('closes during committed publication without losing its error or retained journal', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
  await new SessionRepository(fixture.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Close committed import',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  let entered!: () => void
  const publication = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const options = { storageRoot: fixture.storageRoot, getClient: async () => fixture.client }
  const service = new SessionPackageService({
    ...options,
    onSessionPublished: async () => {
      entered()
      await gate
      throw new Error('Publication interrupted while closing')
    }
  })
  const archive = join(fixture.storageRoot, 'close.science')
  await service.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  const importFrom = vi.spyOn(service, 'importFrom')
  const afterImport = vi.fn(async () => undefined)
  const desktop = createConfirmingDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport
  })
  const imported = desktop
    .import(undefined, undefined, { projectId: 'source' }, archive)
    .catch((error: unknown) => error)
  try {
    await publication
    const closing = desktop.close()
    release()
    const error = await imported
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ message: packageFailureMessage, cause: expect.any(Error) })
    expect(causeMessages(error)).toContain('Publication interrupted while closing')
    await closing
    expect(importFrom).toHaveBeenCalledOnce()
    expect(afterImport).not.toHaveBeenCalled()
    expect(await fixture.client.fileOriginSession.count()).toBe(1)
    expect(await readdir(join(fixture.storageRoot, 'session-package-imports'))).toHaveLength(1)
    await service.close()
    const restarted = new SessionPackageService(options)
    try {
      await restarted.recover()
      expect(await fixture.client.fileOriginSession.count()).toBe(1)
      expect(await fixture.client.session.count()).toBe(1)
      expect(await readdir(join(fixture.storageRoot, 'session-package-imports'))).toEqual([])
    } finally {
      await restarted.close()
    }
  } finally {
    release()
    await imported
    await desktop.close()
    await service.close()
  }
}, 60_000)

it('clears an unconfirmed import only after the absent witness and its cleanup are resolved', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
  await new SessionRepository(fixture.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Unconfirmed import',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const archive = join(fixture.storageRoot, 'unconfirmed.science')
  await service.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  // The driver fails before committing, and the first witness read is also unavailable.
  vi.spyOn(fixture.client, '$transaction').mockRejectedValueOnce(
    new Error('Commit not acknowledged')
  )
  vi.spyOn(fixture.client.fileOriginSession, 'findUnique').mockRejectedValueOnce(
    new Error('Commit witness unavailable')
  )
  const importFrom = vi.spyOn(service, 'importFrom')
  const desktop = createConfirmingDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  try {
    const failure = await desktop
      .import(undefined, undefined, { projectId: 'source' }, archive)
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ message: packageFailureMessage, cause: expect.any(Error) })
    expect(causeMessages(failure)).toContain('Commit witness unavailable')
    const remove = fsPromises.rm
    const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
      if (dirname(String(path)) === join(fixture.storageRoot, 'session-package-imports'))
        throw new Error('Staging cleanup unavailable')
      return remove(path, ...args)
    })
    desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
    await vi.waitFor(() =>
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'failed',
        cleanupPending: true
      })
    )
    expect(importFrom).toHaveBeenCalledOnce()
    expect(await fixture.client.fileOriginSession.count()).toBe(0)
    expect(() =>
      desktop.respond({
        action: 'retry-import',
        operationId: desktop.operations.snapshot!.id
      })
    ).toThrow('Wait for the current package operation')
    cleanup.mockRestore()
    await desktop.respond({ action: 'retry-cleanup', operationId: desktop.operations.snapshot!.id })
    desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
    await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('succeeded'), {
      timeout: 10000
    })
    expect(importFrom).toHaveBeenCalledTimes(2)
    expect(await fixture.client.fileOriginSession.count()).toBe(1)
    expect(await fixture.client.session.count()).toBe(1)
    expect(await readdir(join(fixture.storageRoot, 'session-package-imports'))).toEqual([])
  } finally {
    await desktop.close()
    await service.close()
  }
}, 60_000)

it.each(['menu', 'drop', 'open'] as const)(
  'retries the original %s package and destination without reopening either picker',
  async (entry) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
    await fixture.client.project.create({ data: { id: 'target', name: 'Target' } })
    const repo = new SessionRepository(fixture.storageRoot)
    await repo.saveSession({
      id: 'session',
      projectId: 'source',
      title: 'Retry evidence',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const archive = join(fixture.storageRoot, 'retry.science')
    await service.exportTo({ projectId: 'source', sessionId: 'session' }, archive)
    const importFrom = vi
      .spyOn(service, 'importFrom')
      .mockRejectedValueOnce(new Error('Temporary validation failure'))
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
    let destinations = 0
    const selectedOperations = new Set<string>()
    const reserve = vi.fn<(projectId: string) => Promise<() => void>>(async () => () => undefined)
    const desktop = createConfirmingDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      reserveImport: reserve,
      afterImport: async () => undefined,
      onOperationChanged: (snapshot) => {
        if (
          snapshot.state === 'awaiting-selection' &&
          !snapshot.importPreview &&
          !selectedOperations.has(snapshot.id)
        ) {
          selectedOperations.add(snapshot.id)
          destinations++
          queueMicrotask(() =>
            desktop.respond({
              action: 'select-project',
              operationId: snapshot.id,
              target: { projectId: 'target' }
            })
          )
        }
      }
    })
    try {
      if (entry === 'open') desktop.enqueueFile(archive)
      else
        await expect(
          desktop.import(
            undefined,
            'client',
            { projectId: 'target' },
            entry === 'drop' ? archive : undefined
          )
        ).rejects.toThrow()
      await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('failed'))
      const failed = desktop.operations.snapshot!
      expect(failed.importRequestId).toEqual(expect.any(String))
      expect(failed.importTarget).toEqual({ projectId: 'target' })
      desktop.respond({ action: 'retry-import', operationId: failed.id })
      await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('succeeded'), {
        timeout: 10000
      })
      expect(dialog.showOpenDialog).toHaveBeenCalledTimes(entry === 'menu' ? 1 : 0)
      expect(destinations).toBe(entry === 'open' ? 1 : 0)
      expect(reserve.mock.calls.map(([project]) => project)).toEqual(['target', 'target'])
      expect(importFrom).toHaveBeenCalledTimes(2)
      expect(desktop.operations.snapshot?.result?.imported?.projectId).toBe('target')
      expect(() => desktop.respond({ action: 'retry-import', operationId: failed.id })).toThrow(
        'no longer active'
      )
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it('keeps a missing original retryable and lets the user deliberately choose another package', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  await fixture.client.project.create({ data: { id: 'target', name: 'Target' } })
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const importFrom = vi.spyOn(service, 'importFrom').mockRejectedValue(new Error('Invalid package'))
  const original = join(fixture.storageRoot, 'missing.science')
  await writeFile(original, 'invalid package')
  const replacement = join(fixture.storageRoot, 'replacement.science')
  await writeFile(replacement, 'different invalid package')
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  try {
    await expect(
      desktop.import(undefined, undefined, { projectId: 'target' }, original)
    ).rejects.toThrow()
    await fsPromises.unlink(original)
    desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
    await vi.waitFor(() =>
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'failed',
        error: expect.stringContaining('The original package is unavailable.'),
        importTarget: { projectId: 'target' },
        importRequestId: expect.any(String)
      })
    )
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    expect(importFrom).toHaveBeenCalledTimes(1)
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({
      canceled: false,
      filePaths: [replacement]
    })
    await expect(
      desktop.import(undefined, undefined, desktop.operations.snapshot!.importTarget)
    ).rejects.toThrow()
    expect(dialog.showOpenDialog).toHaveBeenCalledOnce()
    expect(desktop.operations.snapshot?.importFilename).toBe('replacement.science')
    desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
    await vi.waitFor(() => expect(importFrom).toHaveBeenCalledTimes(3))
    await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('failed'))
    expect(dialog.showOpenDialog).toHaveBeenCalledOnce()
    expect(desktop.operations.snapshot?.importFilename).toBe('replacement.science')
  } finally {
    await desktop.close()
    await service.close()
  }
})

it('accepts dropped packages with an existing Project or deferred destination selection', () => {
  const parse = sessionPackageCommandContracts.import.args.parse
  for (const target of [undefined, {}, { projectId: 'target' }]) {
    const args = [target, '/data/research.SCIENCE']
    expect(parse(args)).toEqual(args)
  }
  for (const args of [
    [{ projectName: 'New' }, '/data/research.science'],
    [{ projectId: '' }, '/data/research.science'],
    [{ projectId: 'target' }, '/data/data.csv'],
    [{}, '/data/data.csv'],
    [{}, ''],
    [{}, `${'a'.repeat(32768)}.science`],
    [{ projectId: 'target' }, '']
  ]) {
    expect(() => parse(args)).toThrow()
  }
})

it('confirms an import into the drop target Project without asking for a destination', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
  await fixture.client.project.create({ data: { id: 'target', name: 'Target' } })
  const repo = new SessionRepository(fixture.storageRoot)
  await repo.saveSession({
    id: 'session',
    projectId: 'source',
    title: 'Dropped research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const archive = join(fixture.storageRoot, 'research.science')
  await service.exportTo({ projectId: 'source', sessionId: 'session' }, archive)
  const reserveImport = vi.fn(async () => release)
  const release = vi.fn()
  const afterImport = vi.fn(async () => undefined)
  const states: string[] = []
  let promptedForProject = false
  const desktop = createConfirmingDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    reserveImport,
    afterImport,
    onOperationChanged: (snapshot) => {
      states.push(snapshot.progress.phase)
      if (
        snapshot.state === 'awaiting-selection' &&
        snapshot.importFilename &&
        !snapshot.importPreview
      ) {
        promptedForProject = true
        queueMicrotask(() => desktop.respond({ action: 'cancel', operationId: snapshot.id }))
      }
    }
  })
  const result = await desktop.import(undefined, 'desktop-client', { projectId: 'target' }, archive)
  expect(promptedForProject).toBe(false)
  expect(dialog.showOpenDialog).not.toHaveBeenCalled()
  expect(dialog.showMessageBox).not.toHaveBeenCalled()
  expect(reserveImport).toHaveBeenCalledExactlyOnceWith('target', expect.any(AbortSignal))
  expect(release).toHaveBeenCalledOnce()
  expect(result?.projectId).toBe('target')
  expect(afterImport).toHaveBeenCalledWith(result, 'desktop-client', false)
  expect(states).not.toContain('copying')
  expect(states).toContain('confirming')
  expect(states.indexOf('importing')).toBeGreaterThan(states.indexOf('validating'))
  const saved = await repo.loadSession('target', result!.sessionId)
  expect(saved?.title).toBe('Dropped research')
  expect(saved?.packageOrigin).toBeDefined()
})

it.each([
  { kind: 'export', failure: 'cancel' },
  { kind: 'export', failure: 'ENOSPC' },
  { kind: 'import', failure: 'cancel' },
  { kind: 'import', failure: 'ENOSPC' }
] as const)(
  'closes the active $kind file before releasing the Session on $failure',
  async ({ kind, failure }) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    await fixture.client.project.create({ data: { id: 'source', name: 'Cancellation' } })
    await new SessionRepository(fixture.storageRoot).saveSession({
      id: 'session',
      projectId: 'source',
      title: 'Cancellation',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const payload = join(fixture.storageRoot, 'notebooks/source/session/data/results.bin')
    await mkdir(dirname(payload), { recursive: true })
    await writeFile(payload, Buffer.alloc(2 * 1024 ** 2))
    const destination = join(fixture.storageRoot, 'existing.science')
    await writeFile(destination, 'Keep existing output')
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: destination })
    const opened = new Set<number>()
    const openAtRelease: number[] = []
    const release = vi.fn(() => {
      openAtRelease.push(opened.size)
    })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const archive = join(fixture.storageRoot, 'source.science')
    if (kind === 'import')
      await service.exportTo({ projectId: 'source', sessionId: 'session' }, archive)
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      reserveExport: async () => release,
      reserveImport: async () => release,
      afterImport: async () => undefined,
      onOperationChanged: (snapshot) => {
        if (snapshot.kind === 'export' && snapshot.state === 'awaiting-selection')
          queueMicrotask(() =>
            desktop.respond({ action: 'select', operationId: snapshot.id, excludedStorageKeys: [] })
          )
      }
    })
    // Observe native descriptors without replacing the tar writer or service. Delay one real read
    // completion so cancellation happens with a file operation still in flight on every platform.
    const originalOpen = nativeFs.open
    const originalRead = nativeFs.read
    const originalWrite = nativeFs.write
    const originalClose = nativeFs.close
    const originalCreateWriteStream = fs.createWriteStream
    let output: fs.WriteStream | undefined
    vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      const stream = originalCreateWriteStream(...args)
      if (desktop.operations.snapshot?.progress.phase === 'compressing') output = stream
      return stream
    })
    vi.spyOn(nativeFs, 'open').mockImplementation((...args) => {
      const callback = args.at(-1) as (error: NodeJS.ErrnoException | null, fd: number) => void
      const track =
        desktop.operations.snapshot?.progress.phase ===
          (kind === 'export' ? 'compressing' : 'validating') &&
        /[/\\]objects[/\\]/.test(String(args[0]))
      return Reflect.apply(originalOpen, nativeFs, [
        ...args.slice(0, -1),
        (error: NodeJS.ErrnoException | null, fd: number) => {
          if (!error && track) opened.add(fd)
          callback(error, fd)
        }
      ])
    })
    vi.spyOn(nativeFs, 'close').mockImplementation((fd, callback) =>
      originalClose(fd, (error) => {
        if (!error) opened.delete(fd)
        callback?.(error)
      })
    )
    let cancelled = false
    let readsAfterFailure = 0
    vi.spyOn(nativeFs, 'read').mockImplementation((...args) => {
      if (kind === 'export' && opened.has(args[0]) && !cancelled) {
        cancelled = true
        if (failure === 'cancel') desktop.operations.cancel()
        else
          output!.destroy(Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }))
        setTimeout(() => Reflect.apply(originalRead, nativeFs, args), 50)
        return
      }
      if (kind === 'export' && opened.has(args[0]) && cancelled) readsAfterFailure++
      return Reflect.apply(originalRead, nativeFs, args)
    })
    vi.spyOn(nativeFs, 'write').mockImplementation((...args) => {
      if (kind === 'import' && opened.has(args[0]) && !cancelled) {
        cancelled = true
        if (failure === 'cancel') {
          desktop.operations.cancel()
          setTimeout(() => Reflect.apply(originalWrite, nativeFs, args), 50)
        } else {
          const callback = args.at(-1) as (error: NodeJS.ErrnoException) => void
          setTimeout(
            () => callback(Object.assign(new Error('No space left on device'), { code: 'ENOSPC' })),
            50
          )
        }
        return
      }
      return Reflect.apply(originalWrite, nativeFs, args)
    })
    try {
      const pending =
        kind === 'export'
          ? desktop.export({ projectId: 'source', sessionId: 'session' })
          : desktop.import(undefined, undefined, { projectId: 'source' })
      if (failure === 'cancel')
        await expect(pending).resolves.toEqual(kind === 'export' ? { saved: false } : null)
      else
        await expect(pending).rejects.toThrow(
          kind === 'export' ? 'not enough space' : 'Could not complete'
        )
      expect(cancelled).toBe(true)
      expect(release).toHaveBeenCalledOnce()
      expect(openAtRelease).toEqual([0])
      expect(opened.size).toBe(0)
      expect(readsAfterFailure).toBe(0)
      expect(desktop.operations.active).toBe(false)
      expect(await readFile(destination, 'utf8')).toBe('Keep existing output')
    } finally {
      await vi.waitFor(() => expect(opened.size).toBe(0))
      await desktop.close()
      await service.close()
    }
  }
)

it('lists omitted items in the import confirmation', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
  await new SessionRepository(fixture.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const archive = join(fixture.storageRoot, 'session.science')
  await service.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  const unpacked = join(fixture.storageRoot, 'unpacked')
  await mkdir(unpacked)
  await extractTar({ file: archive, cwd: unpacked, gzip: true })
  const manifestPath = join(unpacked, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const descriptions = Array.from(
    { length: 40 },
    (_, index) => `File ${index}: ${'result '.repeat(30)}`
  )
  manifest.omissions = descriptions.map((description) => ({ kind: 'external', description }))
  await writeFile(manifestPath, JSON.stringify(manifest))
  await createTar({ file: archive, cwd: unpacked, gzip: true }, await readdir(unpacked))
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
  let observed: import('../../shared/session-package').SessionPackagePreview | undefined
  const desktop = createConfirmingDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined,
    onOperationChanged: (snapshot) => {
      if (snapshot.importPreview) observed = snapshot.importPreview
    }
  })
  expect(await desktop.import(undefined, undefined, { projectName: 'Imported' })).not.toBeNull()
  expect(observed?.omissions.map((item) => item.description)).toEqual(descriptions)
  expect(dialog.showMessageBox).not.toHaveBeenCalled()
  await desktop.close()
  await service.close()
})

it('rejects extraction before writing payloads when the data volume is full', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  const archive = join(fixture.storageRoot, 'source.science')
  await fsPromises.copyFile(
    join(__dirname, 'fixtures/session-package-v0.31.1-minimal.science'),
    archive
  )
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
  const filesystem = await fsPromises.statfs(fixture.storageRoot)
  const statfs = vi.spyOn(fsPromises, 'statfs').mockResolvedValue({ ...filesystem, bavail: 0 })
  const capacity = vi.spyOn(storageUsage, 'availableBytes')
  const copy = vi.spyOn(fileIo, 'copyFileWithinBudget')
  const desktop = new SessionPackageDesktop({
    service: new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    }),
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  await expect(desktop.import(undefined, undefined, { projectName: 'Imported' })).rejects.toThrow(
    'Not enough disk space'
  )
  expect(copy).not.toHaveBeenCalled()
  expect(capacity).toHaveBeenCalledTimes(1)
  expect(statfs).toHaveBeenCalledTimes(1)
  expect(String(capacity.mock.calls[0][0])).toContain('session-package-imports')
  expect(desktop.operations.snapshot?.state).toBe('failed')
  expect(vi.mocked(dialog.showMessageBox)).not.toHaveBeenCalled()
  await desktop.close()
})

it.each(['insufficient', 'sufficient', 'unavailable'] as const)(
  'checks the chosen export volume after the save picker with %s capacity',
  async (capacityResult) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    await fixture.client.project.create({ data: { id: 'project-1', name: 'Capacity' } })
    await new SessionRepository(fixture.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Capacity',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    const destination = join(fixture.storageRoot, 'existing.science')
    await writeFile(destination, 'Keep existing file')
    let chosen = false
    const queried: { path: string; afterPicker: boolean }[] = []
    vi.mocked(dialog.showSaveDialog).mockImplementation(async () => {
      chosen = true
      return { canceled: false, filePath: destination }
    })
    const capacity = vi.spyOn(storageUsage, 'availableBytes').mockImplementation(async (path) => {
      queried.push({ path, afterPicker: chosen })
      if (dirname(path) !== fixture.storageRoot) return 100 * 1024 ** 3
      if (capacityResult === 'unavailable') throw new Error('Unsupported statfs')
      return capacityResult === 'insufficient' ? 0 : 3 * 1024 ** 3
    })
    const release = vi.fn()
    const desktop = new SessionPackageDesktop({
      service: new SessionPackageService({
        storageRoot: fixture.storageRoot,
        getClient: async () => fixture.client
      }),
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined,
      reserveExport: async () => release,
      onOperationChanged: (snapshot) => {
        if (snapshot.kind === 'export' && snapshot.state === 'awaiting-selection')
          queueMicrotask(() =>
            desktop.respond({ action: 'select', operationId: snapshot.id, excludedStorageKeys: [] })
          )
      }
    })
    const result = desktop.export({ projectId: 'project-1', sessionId: 'session-1' })
    if (capacityResult === 'insufficient') {
      await expect(result).rejects.toThrow('Not enough disk space')
      expect(await readFile(destination, 'utf8')).toBe('Keep existing file')
      expect(desktop.operations.snapshot?.state).toBe('failed')
    } else {
      await expect(result).resolves.toMatchObject({ saved: true })
      expect((await stat(destination)).size).toBeGreaterThan(0)
    }
    expect(dialog.showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: expect.stringMatching(/^Capacity-\d{4}-\d{2}-\d{2}\.science$/)
      })
    )
    expect(capacity).toHaveBeenCalledTimes(4)
    expect(queried.every((query) => query.afterPicker)).toBe(true)
    expect(queried[0].path).toContain('open-science-package-export-')
    expect(queried[1].path).toContain('open-science-package-export-')
    expect(queried[2].path).toContain('open-science-package-validation-')
    expect(dirname(queried[3].path)).toBe(fixture.storageRoot)
    expect(release).toHaveBeenCalledTimes(1)
    expect(
      (await readdir(fixture.storageRoot)).filter((name) => name.startsWith('.open-science-save-'))
    ).toEqual([])
    await desktop.close()
  }
)

it.each([
  { kind: 'export', phase: 'compressing', failure: 'ENOSPC' },
  { kind: 'export', phase: 'compressing', failure: 'cancel' },
  { kind: 'import', phase: 'validating', failure: 'ENOSPC' },
  { kind: 'import', phase: 'importing', failure: 'ENOSPC' }
] as const)('cleans a partial $kind $phase write on $failure', async ({ kind, phase, failure }) => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Write failure' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Write failure',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  const payload = join(
    source.storageRoot,
    'notebooks',
    'project-1',
    'session-1',
    'data',
    'results.csv'
  )
  await mkdir(dirname(payload), { recursive: true })
  await writeFile(payload, 'sample,value\nA,1\n'.repeat(1024))
  const sourceService = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const archive = join(source.storageRoot, 'source.science')
  if (kind === 'import')
    await sourceService.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const destination = join(target.storageRoot, 'existing.science')
  await writeFile(destination, 'Keep the existing user file')
  vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: destination })
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
  const release = vi.fn()
  const afterImport = vi.fn(async () => undefined)
  const service =
    kind === 'export'
      ? sourceService
      : new SessionPackageService({
          storageRoot: target.storageRoot,
          getClient: async () => target.client
        })
  const desktop = createConfirmingDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport,
    reserveExport: async () => release,
    onOperationChanged: (snapshot) => {
      if (snapshot.kind === 'export' && snapshot.state === 'awaiting-selection')
        queueMicrotask(() =>
          desktop.respond({ action: 'select', operationId: snapshot.id, excludedStorageKeys: [] })
        )
    }
  })
  const original = fileIo.copyFileWithinBudget
  let partialPath = ''
  let reached!: () => void
  const writing = new Promise<void>((resolve) => {
    reached = resolve
  })
  if (phase === 'compressing') {
    const createGzip = zlib.createGzip
    const createWriteStream = fs.createWriteStream
    vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      if (desktop.operations.snapshot?.progress.phase === 'compressing')
        partialPath = String(args[0])
      return createWriteStream(...args)
    })
    vi.spyOn(zlib, 'createGzip').mockImplementation((options) => {
      const stream = createGzip(options)
      stream.once('data', () => {
        reached()
        if (failure === 'ENOSPC')
          stream.destroy(Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }))
      })
      return stream
    })
  }
  vi.spyOn(fileIo, 'copyFileWithinBudget').mockImplementation(async (...args) => {
    if (phase === 'compressing') return original(...args)
    if (desktop.operations.snapshot?.progress.phase !== phase) return original(...args)
    partialPath = args[1]
    await writeFile(partialPath, 'partial output', { flag: 'wx' })
    args[4]?.(Buffer.byteLength('partial output'))
    reached()
    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' })
  })
  const pending = (
    kind === 'export'
      ? desktop.export({ projectId: 'project-1', sessionId: 'session-1' })
      : desktop.import(undefined, undefined, { projectName: 'Imported' })
  ).catch((error: unknown) => error)
  await writing
  expect(desktop.operations.active).toBe(true)
  if (failure === 'cancel') desktop.operations.cancel()
  const result = await pending
  if (failure === 'cancel') expect(result).toEqual({ saved: false })
  else expect(result).toBeInstanceOf(Error)
  expect(desktop.operations.snapshot?.state).toBe(failure === 'cancel' ? 'cancelled' : 'failed')
  expect(desktop.operations.active).toBe(false)
  expect(desktop.operations.snapshot?.result).toBeUndefined()
  await expect(stat(partialPath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(destination, 'utf8')).toBe('Keep the existing user file')
  expect(
    (await readdir(target.storageRoot)).filter((name) => name.startsWith('.open-science-save-'))
  ).toEqual([])
  expect(await target.client.project.count()).toBe(0)
  expect(await new SessionRepository(target.storageRoot).loadAll()).toMatchObject({ sessions: [] })
  expect(afterImport).not.toHaveBeenCalled()
  if (kind === 'export') expect(release).toHaveBeenCalledOnce()
  expect(await readFile(payload, 'utf8')).toContain('sample,value')
  await desktop.close()
  await service.close()
})

it.each([false, true])(
  'imports reviewed bytes and retains the destination (existing: %s)',
  async (existing) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Reviewed research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Selected evidence',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    const sourceService = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const archive = join(source.storageRoot, 'reviewed.science')
    await sourceService.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    const service = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
    const afterImport = vi.fn(async () => {
      throw new Error('Notification transport closed after durable import')
    })
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport
    })
    if (existing)
      await target.client.project.create({ data: { id: 'existing', name: 'Destination' } })
    const request = existing ? { projectId: 'existing' } : { projectName: 'Restored work' }
    expect(sessionPackageCommandContracts.import.args.parse([request])).toEqual([request])
    const pending = desktop.import(undefined, undefined, request)
    const settled = pending.catch(() => null)
    try {
      await vi.waitFor(() =>
        expect(desktop.operations.snapshot?.importPreview?.title).toBe('Selected evidence')
      )
      await writeFile(archive, 'Replaced after preview')
      desktop.respond({ action: 'confirm-import', operationId: desktop.operations.snapshot!.id })
    } finally {
      if (desktop.operations.active && desktop.operations.snapshot?.importPreview)
        await desktop.close()
    }
    const imported = await settled
    expect(desktop.operations.snapshot?.importTarget).toEqual(request)
    if (existing) expect(imported?.projectId).toBe('existing')
    expect(imported).not.toBeNull()
    expect(desktop.operations.snapshot?.result).toEqual({ imported })
    expect(() =>
      sessionPackageCommandContracts.operation.result.parse(desktop.operations.snapshot)
    ).not.toThrow()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(afterImport).toHaveBeenCalledWith(imported, undefined, !existing)
    expect(
      await new SessionRepository(target.storageRoot).loadSession(
        imported!.projectId,
        imported!.sessionId
      )
    ).toMatchObject({ title: 'Selected evidence', packageOrigin: expect.any(Object) })
    await service.close()
    await expect(service.importFrom(archive)).rejects.toThrow('closed')
  }
)

it('does not publish a project when the native file picker is cancelled', async () => {
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(target)
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] })
  const afterImport = vi.fn(async () => undefined)
  const desktop = new SessionPackageDesktop({
    service: new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    }),
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport
  })
  await expect(desktop.import()).resolves.toBeNull()
  expect(dialog.showMessageBox).not.toHaveBeenCalled()
  expect(afterImport).not.toHaveBeenCalled()
  expect(await new SessionRepository(target.storageRoot).loadAll()).toMatchObject({ sessions: [] })
})

it('stops waiting for a native picker on shutdown and rejects later import admission', async () => {
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(target)
  vi.mocked(dialog.showOpenDialog).mockReturnValue(new Promise(() => undefined))
  const afterImport = vi.fn(async () => undefined)
  const desktop = new SessionPackageDesktop({
    service: new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    }),
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport
  })
  const pending = desktop.import().catch((error: unknown) => error)
  await vi.waitFor(() => expect(dialog.showOpenDialog).toHaveBeenCalled())
  await desktop.close()
  expect(await pending).toBeInstanceOf(Error)
  await expect(desktop.import()).rejects.toThrow('closed')
  expect(afterImport).not.toHaveBeenCalled()
})

it('cancels without waiting for a native picker and ignores a later file selection', async () => {
  let choose!: (selection: Electron.OpenDialogReturnValue) => void
  vi.mocked(dialog.showOpenDialog).mockReturnValue(
    new Promise((resolve) => {
      choose = resolve
    })
  )
  const getClient = vi.fn(async () => {
    throw new Error('Database must not be accessed')
  })
  const afterImport = vi.fn(async () => undefined)
  const desktop = new SessionPackageDesktop({
    service: new SessionPackageService({ storageRoot: '/unused', getClient }),
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport
  })
  const pending = desktop.import()
  await vi.waitFor(() => expect(dialog.showOpenDialog).toHaveBeenCalled())
  desktop.operations.cancel()
  await expect(pending).resolves.toBeNull()
  expect(desktop.operations.snapshot?.state).toBe('cancelled')
  expect(desktop.operations.active).toBe(false)
  choose({ canceled: false, filePaths: ['/unused/late.science'] })
  await Promise.resolve()
  expect(getClient).not.toHaveBeenCalled()
  expect(afterImport).not.toHaveBeenCalled()
  await desktop.close()
})

it.each(['invalid', 'cancelled', 'rolled-back'] as const)(
  'retains cleanup retry after a failed or cancelled import (%s) without replacing its outcome',
  async (outcome) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    await fixture.client.project.create({ data: { id: 'source', name: 'Research' } })
    await new SessionRepository(fixture.storageRoot).saveSession({
      id: 'original',
      projectId: 'source',
      title: 'Shared research',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const archive = join(fixture.storageRoot, 'research.science')
    await service.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    if (outcome === 'invalid') await writeFile(archive, 'Invalid archive')
    if (outcome === 'rolled-back')
      await fixture.client.$executeRawUnsafe(
        `CREATE TRIGGER reject_import BEFORE INSERT ON "FileOriginSession" BEGIN SELECT RAISE(ABORT, 'Injected publication failure'); END`
      )
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
    const imported = vi.spyOn(service, 'importFrom')
    const afterImport = vi.fn(async () => undefined)
    const desktop = createConfirmingDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport,
      onOperationChanged: (snapshot) => {
        if (
          outcome === 'cancelled' &&
          snapshot.progress.importStage === 'verify-archive' &&
          snapshot.state === 'running'
        )
          desktop.operations.cancel()
      }
    })
    const remove = fsPromises.rm
    const retained = new Set<string>()
    const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
      const matches =
        outcome === 'rolled-back'
          ? dirname(String(path)) === join(fixture.storageRoot, 'artifacts', 'source') &&
            basename(String(path)).startsWith('import-')
          : dirname(String(path)) === join(fixture.storageRoot, 'session-package-imports')
      if (matches) {
        retained.add(String(path))
        throw new Error('Private cleanup failed')
      }
      return remove(path, ...args)
    })
    try {
      const pending = desktop.import(undefined, undefined, { projectId: 'source' })
      const result = await pending.catch((error: unknown) => error)
      const snapshot = desktop.operations.snapshot!
      expect(retained.size).toBe(1)
      expect(snapshot).toMatchObject({
        state: outcome === 'cancelled' ? 'cancelled' : 'failed',
        cleanupPending: true
      })
      if (outcome === 'cancelled') expect(result).toBeNull()
      else if (outcome === 'invalid')
        expect(result).toMatchObject({
          cause: { message: expect.stringContaining('TAR_BAD_ARCHIVE') }
        })
      // Prisma maps the trigger's SQLITE_CONSTRAINT result to P2003 for this model operation.
      else expect(result).toMatchObject({ cause: { code: 'P2003' } })
      await expect(
        desktop.respond({ action: 'retry-cleanup', operationId: snapshot.id })
      ).rejects.toThrow('Temporary files could not be removed')
      cleanup.mockRestore()
      await desktop.respond({ action: 'retry-cleanup', operationId: snapshot.id })
      expect(desktop.operations.snapshot).toMatchObject({
        state: snapshot.state,
        cleanupPending: false
      })
      for (const path of retained)
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(join(fixture.storageRoot, 'session-package-imports'))).toEqual([])
      expect(imported).toHaveBeenCalledOnce()
      expect(afterImport).not.toHaveBeenCalled()
      expect((await new SessionRepository(fixture.storageRoot).loadAll()).sessions).toHaveLength(1)
      expect(await fixture.client.fileOriginSession.count()).toBe(0)
    } finally {
      cleanup.mockRestore()
      await desktop.close()
      await service.close()
    }
  }
)

it.each(['import', 'dialog'] as const)(
  'keeps an imported Session successful when %s staging cleanup fails',
  async (scope) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    fixtures.push(source)
    await source.client.project.create({ data: { id: 'source', name: 'Research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'original',
      projectId: 'source',
      title: 'Shared research',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const service = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const archive = join(source.storageRoot, 'research.science')
    await service.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
    const imported = vi.spyOn(service, 'importFrom')
    const afterImport = vi.fn(async () => undefined)
    const desktop = createConfirmingDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport
    })
    const remove = fsPromises.rm
    const retained: string[] = []
    const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
      const matches =
        scope === 'dialog'
          ? basename(String(path)).startsWith('open-science-package-dialog-')
          : dirname(String(path)) === join(source.storageRoot, 'session-package-imports')
      if (matches) {
        retained.push(String(path))
        throw new Error('Private cleanup failed')
      }
      return remove(path, ...args)
    })
    const result = await desktop.import(undefined, undefined, { projectId: 'source' })
    expect(result).not.toBeNull()
    const snapshot = desktop.operations.snapshot!
    expect(snapshot).toMatchObject({
      state: 'succeeded',
      cleanupPending: true,
      result: { imported: result }
    })
    await expect(
      desktop.respond({ action: 'retry-cleanup', operationId: snapshot.id })
    ).rejects.toThrow('Temporary files could not be removed')
    expect(desktop.operations.snapshot).toMatchObject({ state: 'succeeded', cleanupPending: true })
    cleanup.mockRestore()
    await desktop.respond({ action: 'retry-cleanup', operationId: snapshot.id })
    expect(desktop.operations.snapshot).toMatchObject({ state: 'succeeded', cleanupPending: false })
    expect(imported).toHaveBeenCalledOnce()
    expect(afterImport).toHaveBeenCalledOnce()
    expect((await new SessionRepository(source.storageRoot).loadAll()).sessions).toHaveLength(2)
    for (const path of retained) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

it('retries pending staging cleanup while closing', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'source', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Shared research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const archive = join(source.storageRoot, 'research.science')
  await service.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [archive] })
  const desktop = createConfirmingDesktop({
    service,
    exportReceiptProfile: source.storageRoot,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  const remove = fsPromises.rm
  const retained: string[] = []
  let failedOnce = false
  const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
    if (!failedOnce && basename(String(path)).startsWith('open-science-package-dialog-')) {
      failedOnce = true
      retained.push(String(path))
      throw new Error('Private cleanup failed')
    }
    return remove(path, ...args)
  })
  try {
    const result = await desktop.import(undefined, undefined, { projectId: 'source' }, undefined, {
      agent: {
        correlationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        sourcePath: archive
      }
    })
    expect(result).not.toBeNull()
    expect(desktop.operations.snapshot).toMatchObject({ cleanupPending: true })

    cleanup.mockRestore()
    await desktop.close()

    expect(desktop.operations.snapshot).toMatchObject({ cleanupPending: false })
    await expect(stat(retained[0])).rejects.toMatchObject({ code: 'ENOENT' })
    const receipts = await readdir(join(source.storageRoot, 'session-package-import-receipts'))
    expect(receipts).toHaveLength(1)
    expect(
      JSON.parse(
        await readFile(
          join(source.storageRoot, 'session-package-import-receipts', receipts[0]),
          'utf8'
        )
      )
    ).toMatchObject({ cleanupPending: false })
  } finally {
    cleanup.mockRestore()
    await desktop.close()
    await service.close()
  }
})

it.each(['none', 'dialog', 'export'] as const)(
  'reports the saved result despite %s cleanup failure',
  async (cleanupScope) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    fixtures.push(source)
    await source.client.project.create({ data: { id: 'project-1', name: 'Saved research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Saved research',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      activities: [
        {
          id: 'incomplete-web',
          kind: 'tool',
          title: 'Web Fetch',
          providerToolName: 'mcp__open_science_web__web_fetch',
          appOwned: true,
          rawInput: { url: 'https://example.org/' },
          status: 'failed',
          sortIndex: 0,
          eventIds: [],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      messages: []
    })
    const remove = fsPromises.rm
    const retained: string[] = []
    const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
      if (
        cleanupScope !== 'none' &&
        basename(String(path)).startsWith(`open-science-package-${cleanupScope}-`)
      ) {
        retained.push(String(path))
        throw new Error('Temporary cleanup failed')
      }
      return remove(path, ...args)
    })
    const filePath = join(source.storageRoot, 'saved.science')
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath })
    const release = vi.fn()
    const changes: string[] = []
    const desktop = new SessionPackageDesktop({
      service: new SessionPackageService({
        storageRoot: source.storageRoot,
        getClient: async () => source.client
      }),
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined,
      reserveExport: async () => release,
      onOperationChanged: (snapshot) => {
        changes.push(snapshot.progress.phase)
        if (snapshot.kind === 'export' && snapshot.state === 'awaiting-selection')
          queueMicrotask(() =>
            desktop.respond({ action: 'select', operationId: snapshot.id, excludedStorageKeys: [] })
          )
      }
    })
    expect(() => desktop.respond({ action: 'reveal', operationId: 'unknown' })).toThrow(
      'No completed export'
    )
    await expect(
      desktop.export({ projectId: 'project-1', sessionId: 'session-1' })
    ).resolves.toEqual({ saved: true, filePath })
    const snapshot = desktop.operations.snapshot!
    expect(snapshot.result?.webOmissions).toContainEqual({
      component: 'fetch_body',
      reason: 'invalid',
      count: 1
    })
    expect(snapshot.summary).toBeUndefined()
    expect(() => sessionPackageCommandContracts.operation.result.parse(snapshot)).not.toThrow()
    expect(() =>
      sessionPackageCommandContracts.operation.args.parse([
        { action: 'reveal', operationId: snapshot.id, filePath: '/unowned' }
      ])
    ).toThrow()
    expect(snapshot).toMatchObject({
      state: 'succeeded',
      result: { filePath },
      progress: {
        phase: 'compressing',
        completedBytes: expect.any(Number),
        totalBytes: expect.any(Number)
      }
    })
    if (cleanupScope !== 'none') {
      expect(snapshot).toMatchObject({ cleanupPending: true })
      expect(retained.length).toBeGreaterThan(0)
      const before = await readFile(filePath)
      cleanup.mockRestore()
      await desktop.respond({ action: 'retry-cleanup', operationId: snapshot.id })
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'succeeded',
        cleanupPending: false,
        result: { filePath }
      })
      expect(await readFile(filePath)).toEqual(before)
      for (const path of retained)
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(dialog.showSaveDialog).toHaveBeenCalledOnce()
    }
    expect(changes).toContain('choosing-location')
    expect(release).toHaveBeenCalledOnce()
    desktop.respond({ action: 'reveal', operationId: snapshot.id })
    expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(filePath)
    expect(() => desktop.respond({ action: 'reveal', operationId: 'stale' })).toThrow(
      'No completed export'
    )
  }
)

it('waits for confirmation of the selected file in the operation window', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  const input = join(fixture.storageRoot, 'review.science')
  await writeFile(input, 'fixture archive')
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [input] })
  vi.mocked(dialog.showMessageBox).mockImplementation(() => new Promise(() => undefined))
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const preview = {
    title: 'Source research',
    projectName: 'Source',
    branchCount: 1,
    messageCount: 2,
    fileCount: 0,
    totalBytes: 42,
    omissions: []
  }
  const importFrom = vi
    .spyOn(service, 'importFrom')
    .mockImplementation(async (_path, signal, _progress, confirm) => {
      await confirm?.(preview, signal!)
      return { projectId: 'target', sessionId: 'imported' }
    })
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  const pending = desktop.import(undefined, undefined, { projectId: 'target' })
  // Attach immediately: the old native-confirmation path may reject before observation.
  const settled = pending.catch(() => null)
  try {
    await vi.waitFor(() => expect(importFrom).toHaveBeenCalledOnce())
    expect(importFrom.mock.calls[0][0]).toBe(input)
    expect(desktop.operations.snapshot).toMatchObject({
      state: 'awaiting-selection',
      progress: { phase: 'confirming' },
      importPreview: preview,
      importTarget: { projectId: 'target' }
    })
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    desktop.respond({ action: 'confirm-import', operationId: desktop.operations.snapshot!.id })
    await expect(settled).resolves.toEqual({ projectId: 'target', sessionId: 'imported' })
  } finally {
    await desktop.close()
    await settled
    await service.close()
  }
})

it('queues and deduplicates OS files without reading the archives before selection', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  const first = join(fixture.storageRoot, 'first.science')
  const second = join(fixture.storageRoot, 'second.science')
  await writeFile(first, 'first')
  await writeFile(second, 'second')
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const reserve = vi.fn<(projectId: string) => Promise<() => void>>(async () => () => undefined)
  const copy = vi.spyOn(fileIo, 'copyFileWithinBudget')
  const importFrom = vi.spyOn(service, 'importFrom')
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    reserveImport: reserve,
    afterImport: async () => undefined
  })
  try {
    desktop.enqueueFile(first)
    desktop.enqueueFile(first)
    desktop.enqueueFile(second)
    await vi.waitFor(() =>
      expect(desktop.operations.snapshot).toMatchObject({
        importFilename: 'first.science',
        state: 'awaiting-selection',
        progress: { phase: 'selecting' },
        pendingImports: [{ filename: 'second.science' }]
      })
    )
    expect(copy).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
    expect(desktop.hasActiveTransfer()).toBe(false)
    expect(JSON.stringify(desktop.operations.snapshot)).not.toContain(fixture.storageRoot)
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    const discarded = vi.fn()
    await desktop.enqueueFile(join(fixture.storageRoot, 'discard.science'), discarded)
    const requestId = desktop.operations.snapshot!.pendingImports!.find(
      (file) => file.filename === 'discard.science'
    )!.id
    desktop.respond({
      action: 'discard-import',
      operationId: desktop.operations.snapshot!.id,
      requestId
    })
    expect(discarded).toHaveBeenCalledOnce()
    const initial = desktop.operations.snapshot!
    desktop.respond({ action: 'cancel', operationId: initial.id })
    await vi.waitFor(() =>
      expect(desktop.operations.snapshot).toMatchObject({
        importFilename: 'second.science',
        state: 'awaiting-selection',
        progress: { phase: 'selecting' },
        pendingImports: []
      })
    )
    expect(() =>
      desktop.respond({
        action: 'select-project',
        operationId: initial.id,
        target: { projectId: 'target' }
      })
    ).toThrow('no longer active')
    await desktop.close()
    expect(copy).not.toHaveBeenCalled()
    expect(importFrom).not.toHaveBeenCalled()
  } finally {
    await desktop.close()
    await service.close()
  }
})

it('checks admission before reading an OS file and keeps a failed request retryable', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  const input = join(fixture.storageRoot, 'research.science')
  await writeFile(input, 'not read before admission')
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const admit = vi
    .fn(() => undefined)
    .mockImplementationOnce(() => {
      throw new Error('Project was archived')
    })
  const reserve = vi.fn(async () => () => undefined)
  vi.spyOn(service, 'importFrom').mockResolvedValue({
    projectId: 'archived',
    sessionId: 'imported'
  })
  const copy = vi.spyOn(fileIo, 'copyFileWithinBudget')
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    reserveImport: reserve,
    assertCanStart: admit,
    afterImport: async () => undefined
  })
  const released = vi.fn()
  try {
    desktop.enqueueFile(input, released)
    await vi.waitFor(() =>
      expect(desktop.operations.snapshot).toMatchObject({
        state: 'failed',
        error: 'Project was archived'
      })
    )
    expect(copy).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
    desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2))
    expect(desktop.operations.snapshot?.importTarget).toEqual({})
    await vi.waitFor(() => expect(desktop.operations.snapshot?.progress.phase).toBe('selecting'))
    desktop.respond({
      action: 'select-project',
      operationId: desktop.operations.snapshot!.id,
      target: { projectName: 'Retry project' }
    })
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(released).toHaveBeenCalledOnce())
  } finally {
    await desktop.close()
    expect(released).toHaveBeenCalledOnce()
    await service.close()
  }
})

it('retries the same opened file once when it is already queued after failure', async () => {
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const files = ['first', 'second'].map((name) => join(fixture.storageRoot, name + '.science'))
  for (const file of files) await writeFile(file, 'test')
  const gate = Promise.withResolvers<void>()
  const importFrom = vi.spyOn(service, 'importFrom').mockImplementation(async () => {
    await gate.promise
    throw new Error('Failed to import')
  })
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  try {
    await desktop.enqueueFile(files[0])
    await vi.waitFor(() => expect(desktop.operations.snapshot?.progress.phase).toBe('selecting'))
    desktop.respond({
      action: 'select-project',
      operationId: desktop.operations.snapshot!.id,
      target: { projectName: 'Retry project' }
    })
    await vi.waitFor(() => expect(importFrom).toHaveBeenCalledOnce())
    await desktop.enqueueFile(files[1])
    gate.resolve()
    await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('failed'))
    await desktop.enqueueFile(files[0])
    await vi.waitFor(() => expect(desktop.operations.snapshot?.pendingImports).toHaveLength(2))
    desktop.respond({ action: 'retry-import', operationId: desktop.operations.snapshot!.id })
    await vi.waitFor(() => expect(importFrom).toHaveBeenCalledTimes(2))
    expect(desktop.operations.snapshot).toMatchObject({
      importFilename: 'first.science',
      state: 'failed',
      pendingImports: [{ filename: 'second.science' }]
    })
    desktop.reportOpenOverflow()
    expect(desktop.operations.snapshot?.importQueueFull).toBe(true)
    desktop.respond({
      action: 'dismiss-queue-warning',
      operationId: desktop.operations.snapshot!.id
    })
    expect(desktop.operations.snapshot?.importQueueFull).toBe(false)
  } finally {
    await desktop.close()
    await service.close()
  }
})

it.each(['confirm-import', 'cancel'] as const)(
  'keeps the new Project from an opened file as a draft until %s',
  async (decision) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
    await new SessionRepository(fixture.storageRoot).saveSession({
      id: 'session',
      projectId: 'source',
      title: 'Study',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const archive = join(fixture.storageRoot, 'research.science')
    await service.exportTo({ projectId: 'source', sessionId: 'session' }, archive)
    const reserveImport = vi.fn(async () => () => undefined)
    const afterImport = vi.fn(async () => undefined)
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      reserveImport,
      afterImport
    })
    try {
      await desktop.enqueueFile(archive)
      await vi.waitFor(() =>
        expect(desktop.operations.snapshot).toMatchObject({
          state: 'awaiting-selection',
          progress: { phase: 'selecting' }
        })
      )
      const operationId = desktop.operations.snapshot!.id
      expect(reserveImport).not.toHaveBeenCalled()
      expect(await fixture.client.project.count()).toBe(1)
      desktop.respond({
        action: 'select-project',
        operationId,
        target: { projectName: 'Reproduction study' }
      })
      await vi.waitFor(() =>
        expect(desktop.operations.snapshot).toMatchObject({
          id: operationId,
          state: 'awaiting-selection',
          progress: { phase: 'confirming' },
          importTarget: { projectName: 'Reproduction study' },
          importPreview: { projectName: 'Source' }
        })
      )
      expect(await fixture.client.project.count()).toBe(1)
      expect(await fixture.client.fileOriginSession.count()).toBe(0)
      desktop.respond({ action: decision, operationId })
      await vi.waitFor(() =>
        expect(desktop.operations.snapshot?.state).toBe(
          decision === 'cancel' ? 'cancelled' : 'succeeded'
        )
      )
      if (decision === 'cancel') {
        expect(await fixture.client.project.count()).toBe(1)
        expect(await fixture.client.fileOriginSession.count()).toBe(0)
        expect(afterImport).not.toHaveBeenCalled()
      } else {
        const imported = desktop.operations.snapshot!.result!.imported!
        await expect(
          fixture.client.project.findUnique({ where: { id: imported.projectId } })
        ).resolves.toMatchObject({ name: 'Reproduction study' })
        expect(afterImport).toHaveBeenCalledWith(imported, undefined, true)
      }
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it('applies Auto and live fixed rate changes to Fork I/O', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] })
  const result = { projectId: 'project', sessionId: 'child' }
  const service = {
    fork: vi.fn(async () =>
      withPackageTransfer(async () => {
        const pace = async (duration: number): Promise<void> => {
          let finished = false
          const pending = paceFileIo(32 * 1024 ** 2)!.then(() => {
            finished = true
          })
          await vi.advanceTimersByTimeAsync(duration - 1)
          expect(finished).toBe(false)
          await vi.advanceTimersByTimeAsync(1)
          await pending
          expect(finished).toBe(true)
        }
        await pace(2000)
        expect(desktop.operations.transferBytesPerSecond).toBe(1024 ** 3)
        expect(desktop.operations.snapshot?.ioBytesPerSecond).toBe(16 * 1024 ** 2)
        for (const rate of [128, 256, 512, 1024]) {
          desktop.respond({
            action: 'set-speed',
            operationId: desktop.operations.snapshot!.id,
            bytesPerSecond: rate * 1024 ** 2
          })
          await pace((32 / rate) * 1000)
        }
        desktop.respond({
          action: 'set-speed',
          operationId: desktop.operations.snapshot!.id,
          bytesPerSecond: null
        })
        expect(desktop.operations.transferBytesPerSecond).toBe(1024 ** 3)
        await pace(2000)
        expect(desktop.operations.transferBytesPerSecond).toBe(1024 ** 3)
        return result
      })
    )
  } as unknown as SessionPackageService
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: vi.fn()
  })
  try {
    expect(await desktop.fork({ projectId: 'project', sessionId: 'source' })).toEqual(result)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    await desktop.close()
    vi.useRealTimers()
  }
})

it('keeps a committed Fork result when notifying the renderer fails', async () => {
  const result = { projectId: 'project', sessionId: 'child' }
  const service = { fork: vi.fn(async () => result) } as unknown as SessionPackageService
  const release = vi.fn()
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    reserveExport: vi.fn(async () => release),
    afterImport: vi.fn(async () => {
      throw new Error('Renderer disconnected')
    })
  })
  expect(await desktop.fork({ projectId: 'project', sessionId: 'source' })).toEqual(result)
  expect(desktop.operations.snapshot).toMatchObject({
    kind: 'fork',
    state: 'succeeded',
    result: { imported: result }
  })
  expect(release).toHaveBeenCalledOnce()
  expect(dialog.showSaveDialog).not.toHaveBeenCalled()
  await desktop.close()
})

it('returns a bounded, redacted reason at the public Fork failure boundary', async () => {
  const secret = 'sk-proj-' + 'a'.repeat(80)
  const service = {
    fork: vi.fn(async () => {
      throw new Error(`Missing evidence; token=${secret} ${'detail '.repeat(500)}`)
    })
  } as unknown as SessionPackageService
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: vi.fn()
  })
  const error = await desktop
    .fork({ projectId: 'project', sessionId: 'source' })
    .catch((error) => error)
  expect(error.message).toContain('Could not fork this Session')
  expect(error.message).not.toContain(secret)
  expect(error.message.length).toBeLessThan(1600)
  const observable = sessionPackageCommandContracts.operation.result.parse(
    desktop.operations.snapshot
  )
  expect(observable?.error).toBe(error.message)
  await desktop.close()
})

it.each(['committed', 'unconfirmed'] as const)(
  'preserves %s Fork recovery identity and prevents a duplicate submission',
  async (outcome) => {
    const { ForkRecoveryRequiredError } = await import('./fork-session')
    const recovery = { projectId: 'project', sessionId: 'child', operationId: 'operation', outcome }
    const fork = vi.fn(async () => {
      throw new ForkRecoveryRequiredError(recovery, new Error('Lost acknowledgement'))
    })
    const desktop = new SessionPackageDesktop({
      service: { fork } as unknown as SessionPackageService,
      translate: englishNativeTranslator,
      withDataRootWrite: (work) => work(),
      afterImport: vi.fn()
    })
    const request = { projectId: 'project', sessionId: 'source' }
    await expect(desktop.fork(request)).rejects.toThrow('Restart the app')
    expect(
      sessionPackageCommandContracts.operation.result.parse(desktop.operations.snapshot)
    ).toMatchObject({ state: 'failed', result: { recovery } })
    await expect(desktop.fork(request)).rejects.toThrow('Restart the app')
    expect(fork).toHaveBeenCalledOnce()
    await desktop.close()
  }
)

it.each([
  ['en', false],
  ['zh-Hans', false],
  ['zh-Hans', true]
] as const)(
  'asks the user to update before importing a future package (%s, automatic target: %s)',
  async (locale, automaticTarget) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    initDataRoot(fixture.storageRoot)
    await writeFile(
      join(fixture.storageRoot, 'manifest.json'),
      JSON.stringify({
        format: 'open-science-session',
        schemaVersion: 2
      })
    )
    const archive = join(fixture.storageRoot, 'future.science')
    await createTar({ cwd: fixture.storageRoot, file: archive, gzip: true }, ['manifest.json'])
    const getClient = vi.fn(async () => fixture.client)
    const afterImport = vi.fn(async () => undefined)
    const service = new SessionPackageService({ storageRoot: fixture.storageRoot, getClient })
    const desktop = new SessionPackageDesktop({
      service,
      afterImport,
      withDataRootWrite: async (work) => work(),
      translate: (key, options) => translateNativeMessage(locale, key, options)
    })
    try {
      const message =
        locale === 'en'
          ? 'This Session package requires a newer version of Open Science. Update Open Science, then try importing it again.'
          : '此会话研究包需要更新版本的 Open Science。请更新 Open Science 后重新导入。'
      await expect(
        desktop.import(
          undefined,
          undefined,
          automaticTarget ? {} : { projectName: 'Research' },
          archive,
          { validateBeforeTarget: true }
        )
      ).rejects.toThrow(message)
      expect(desktop.operations.snapshot).toMatchObject({ state: 'failed', error: message })
      expect(afterImport).not.toHaveBeenCalled()
      expect(getClient).not.toHaveBeenCalled()
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it('reports a localized location and rule without exposing the matched value', async () => {
  const { PackageSensitiveContentError } = await import('./sensitive-content')
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const failure = new PackageSensitiveContentError(
    'notebooks/project/session/data.txt @17?token=synthetic-private-value',
    'assignment'
  )
  vi.spyOn(service, 'exportTo').mockRejectedValue(failure)
  const desktop = new SessionPackageDesktop({
    service,
    translate: (key, options) => translateNativeMessage('zh-Hans', key, options),
    withDataRootWrite: async (work) => work(),
    afterImport: async () => {}
  })
  try {
    await expect(desktop.export({ projectId: 'project', sessionId: 'session' })).rejects.toThrow(
      '疑似凭据的赋值'
    )
    expect(desktop.operations.snapshot?.error).toContain('data.txt @17')
    expect(desktop.operations.snapshot?.error).not.toContain('synthetic-private-value')
  } finally {
    await desktop.close()
    await service.close()
  }
})

it.each(['minimal', 'full', 'headless', 'forwarded'] as const)(
  'resumes %s sensitive exports without repeating selection or destination',
  async (mode) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    initDataRoot(fixture.storageRoot)
    await fixture.client.project.create({ data: { id: 'project-1', name: 'Private research' } })
    const sessions = new SessionRepository(fixture.storageRoot)
    await sessions.saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Private research',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        {
          id: 'message',
          role: 'agent',
          content: 'Authorization: Bearer synthetic-private-value',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 2
        }
      ]
    })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    await fixture.stagePng('Optional research data', 'optional.png')
    const version = await fixture.repository.createVersion(
      createArtifactVersionRequest({ filename: 'optional.png' })
    )
    const versionRecord = await fixture.client.artifactVersion.findUniqueOrThrow({
      where: { id: version.versionId }
    })
    let request = { projectId: 'project-1', sessionId: 'session-1' }
    if (mode === 'forwarded') {
      const source = join(fixture.storageRoot, 'source.science')
      await service.exportTo(request, source, { allowSensitiveContent: true })
      request = await service.importFrom(source, undefined, undefined, undefined, {
        projectId: 'project-1'
      })
    }
    const exportTo = vi.spyOn(service, 'exportTo')
    const review =
      Promise.withResolvers<import('../../shared/session-package').PackageOperationSnapshot>()
    const release = vi.fn()
    const reserveExport = vi.fn(async () => release)
    const destination = join(fixture.storageRoot, 'private.science')
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: destination })
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: (work) => work(),
      afterImport: async () => undefined,
      reserveExport,
      onOperationChanged: (snapshot) => {
        if (snapshot.sensitiveExportReview) review.resolve(snapshot)
        if (
          snapshot.kind === 'export' &&
          snapshot.state === 'awaiting-selection' &&
          snapshot.progress.phase === 'selecting'
        )
          queueMicrotask(() =>
            desktop.respond({
              action: 'select',
              operationId: snapshot.id,
              excludedStorageKeys:
                mode === 'minimal' ? snapshot.files!.map((file) => file.storageKey) : [],
              includePdfNotes: mode === 'full'
            })
          )
      }
    })
    const selectFiles = vi.spyOn(desktop.operations, 'selectFiles')
    try {
      expect(() =>
        desktop.respond({ action: 'export-with-sensitive-content', operationId: 'missing' })
      ).toThrow()
      const exporting = desktop.export(
        request,
        undefined,
        mode === 'headless' ? destination : undefined
      )
      if (mode === 'headless') {
        const pending = await Promise.race([
          review.promise,
          exporting.then(() => {
            throw new Error('Export ended before review.')
          })
        ])
        expect(pending.sensitiveContent?.length).toBeGreaterThan(0)
        await expect(stat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(() =>
          desktop.respond(
            { action: 'export-with-sensitive-content', operationId: 'stale' },
            'desktop'
          )
        ).toThrow()
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
          response: 1,
          checkboxChecked: false
        })
        await desktop.respond(
          { action: 'export-with-sensitive-content', operationId: pending.id },
          'desktop'
        )
      }
      await expect(exporting).resolves.toMatchObject({ saved: true, filePath: destination })
      expect(desktop.operations.snapshot?.state).toBe('succeeded')
      if (mode !== 'headless') {
        expect(desktop.operations.snapshot?.sensitiveContent?.length).toBeGreaterThan(0)
        expect(dialog.showMessageBox).not.toHaveBeenCalled()
      }
      expect(exportTo).toHaveBeenCalledOnce()
      expect(selectFiles).toHaveBeenCalledTimes(mode === 'headless' ? 0 : 1)
      expect(dialog.showSaveDialog).toHaveBeenCalledTimes(mode === 'headless' ? 0 : 1)
      expect(reserveExport).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
      const expanded = join(fixture.storageRoot, 'expanded')
      await mkdir(expanded)
      await extractTar({ file: destination, cwd: expanded })
      const manifest = JSON.parse(await readFile(join(expanded, 'manifest.json'), 'utf8'))
      const optionalFile = manifest.inventory.find(
        (entry: { storageKey?: string }) => entry.storageKey === versionRecord.contentStorageKey
      )
      if (mode === 'minimal') expect(optionalFile).toBeUndefined()
      else {
        expect(optionalFile).toBeDefined()
        expect(await readFile(join(expanded, optionalFile.path))).toEqual(
          await readFile(version.path)
        )
      }
      const document = JSON.parse(await readFile(join(expanded, 'session.json'), 'utf8'))
      expect(document.session.messages[0].content).toBe(
        'Authorization: Bearer synthetic-private-value'
      )
      expect(() =>
        desktop.respond(
          { action: 'export-with-sensitive-content', operationId: desktop.operations.snapshot!.id },
          'desktop'
        )
      ).toThrow()
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it.each(['import', 'fork', 'unrelated-failure', 'cleanup-pending', 'running'] as const)(
  'rejects acknowledgement for %s operations',
  async (scenario) => {
    const exportTo = vi.fn()
    const desktop = new SessionPackageDesktop({
      service: { exportTo } as unknown as SessionPackageService,
      translate: englishNativeTranslator,
      withDataRootWrite: (work) => work(),
      afterImport: async () => undefined
    })
    const { buildSensitiveContentEvidence } = await import('./sensitive-content')
    const pending = desktop.operations.run(
      scenario === 'import' || scenario === 'fork' ? scenario : 'export',
      { projectId: 'project', sessionId: 'session' },
      async () => {
        if (scenario !== 'unrelated-failure')
          desktop.operations.setSensitiveContent([
            buildSensitiveContentEvidence(
              'secret',
              { offset: 0, length: 6, rule: 'token' },
              'session.json'
            )
          ])
        if (scenario === 'cleanup-pending') desktop.operations.setCleanupPending(true)
        if (scenario === 'running') {
          expect(() =>
            desktop.respond({
              action: 'export-with-sensitive-content',
              operationId: desktop.operations.snapshot!.id
            })
          ).toThrow()
        }
        throw new Error('Test failure')
      }
    )
    await expect(pending).rejects.toThrow('Test failure')
    if (scenario !== 'running')
      expect(() =>
        desktop.respond({
          action: 'export-with-sensitive-content',
          operationId: desktop.operations.snapshot!.id
        })
      ).toThrow()
    expect(exportTo).not.toHaveBeenCalled()
    await desktop.close()
  }
)

await (
  await import('../../../test/runtime-host')
).configureTestElectronHost(await import('electron'))

it.each(['valid', 'invalid'] as const)(
  'validates a fully received %s browser package before the user chooses the project',
  async (kind) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    const contents = new Uint8Array(
      kind === 'valid'
        ? await readFile(join(__dirname, 'fixtures/session-package-v0.31.1-minimal.science'))
        : Buffer.from('not a package')
    )
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const inspect = vi.spyOn(service, 'inspect')
    const importProgress: number[] = []
    const desktop = new SessionPackageDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined,
      onOperationChanged: (snapshot) => {
        if (snapshot.progress.overallPercent !== undefined)
          importProgress.push(snapshot.progress.overallPercent)
      }
    })
    const progress: number[] = []
    const staging = join(fixture.storageRoot, 'browser-staging')
    const bridge = new BrowserPackageImport({
      root: staging,
      receive: (path, consumed) => desktop.enqueueFile(path, consumed, true),
      onChanged: (transfers) => {
        if (transfers[0]) progress.push(transfers[0].completedBytes)
      }
    })
    const fetch = globalThis.fetch
    const origin = 'https://research.example'
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      fetch(input, { ...init, headers: { ...init?.headers, Origin: origin } })
    )
    try {
      const transfer = prepareBrowserImport(new Blob([contents]), {
        filename: 'browser.science',
        origin,
        port: await findBrowserImportPort()
      })
      await bridge.begin(transfer.url)
      await expect(transfer.send()).resolves.toEqual({ received: true })
      expect(progress.at(-1)).toBe(contents.length)
      await vi.waitFor(() =>
        expect(desktop.operations.snapshot?.state).toBe(
          kind === 'valid' ? 'awaiting-selection' : 'failed'
        )
      )
      expect(inspect).toHaveBeenCalledOnce()
      expect(await fixture.client.session.count()).toBe(0)
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      if (kind === 'valid') {
        const operationId = desktop.operations.snapshot!.id
        desktop.respond({
          action: 'select-project',
          operationId,
          target: { projectName: 'Browser import' }
        })
        await vi.waitFor(() =>
          expect(desktop.operations.snapshot?.progress.phase).toBe('confirming')
        )
        expect(await fixture.client.session.count()).toBe(0)
        desktop.respond({ action: 'confirm-import', operationId })
        await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('succeeded'))
        expect(await fixture.client.session.count()).toBe(1)
        expect(
          importProgress.every(
            (value, index) => value < 100 && (index === 0 || value >= importProgress[index - 1])
          )
        ).toBe(true)
        await vi.waitFor(async () => expect(await readdir(staging)).toEqual([]))
      }
    } finally {
      await desktop.close()
      await bridge.close()
      await service.close()
    }
  }
)

it('cancels and releases only the browser source owned by the import queue', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  const first = join(fixture.storageRoot, 'first.science')
  const second = join(fixture.storageRoot, 'second.science')
  const contents = await readFile(
    join(__dirname, 'fixtures/session-package-v0.31.1-minimal.science')
  )
  await writeFile(first, contents)
  await writeFile(second, contents)
  const released: string[] = []
  try {
    await desktop.enqueueFile(first, () => released.push('first'))
    await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('awaiting-selection'))
    await desktop.enqueueFile(second, () => released.push('second'))
    await desktop.cancelReceivedFile(second)
    expect(released).toEqual(['second'])
    expect(desktop.operations.snapshot?.pendingImports).toEqual([])
    expect(desktop.operations.snapshot?.state).toBe('awaiting-selection')
    await desktop.cancelReceivedFile(first)
    expect(released).toEqual(['second', 'first'])
    expect(desktop.operations.snapshot?.state).toBe('cancelled')
    expect(await fixture.client.session.count()).toBe(0)
  } finally {
    await desktop.close()
    await service.close()
  }
})

it.each(['existing', 'new', 'cancelled'] as const)(
  'downloads a catalog package with a %s destination outcome',
  async (destination) => {
    const fixture = await createProvenanceTestFixture()
    initDataRoot(fixture.storageRoot)
    fixtures.push(fixture)
    await fixture.client.project.create({ data: { id: 'source', name: 'Source' } })
    await fixture.client.project.create({ data: { id: 'target', name: 'Target' } })
    const repo = new SessionRepository(fixture.storageRoot)
    await repo.saveSession({
      id: 'session',
      projectId: 'source',
      title: 'Catalog research',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const service = new SessionPackageService({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    })
    const archive = join(fixture.storageRoot, 'catalog.science')
    await service.exportTo({ projectId: 'source', sessionId: 'session' }, archive)
    const bytes = await readFile(archive)
    const { createHash } = await import('node:crypto')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        Response.json([
          {
            name: 'catalog',
            title: 'Catalog research',
            cover: { file_name: 'cover.png' },
            case: {
              file_name: 'catalog.science',
              bytes: bytes.length,
              sha256: createHash('sha256').update(bytes).digest('hex')
            }
          }
        ])
      )
      .mockResolvedValueOnce(new Response(bytes))
    const imported = vi.spyOn(service, 'importFrom')
    const inspect = vi.spyOn(service, 'inspect')
    const desktop = createConfirmingDesktop({
      service,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined,
      onOperationChanged: (snapshot) => {
        if (snapshot.state !== 'awaiting-selection' || snapshot.importPreview) return
        queueMicrotask(() =>
          desktop.respond(
            destination === 'cancelled'
              ? { action: 'cancel', operationId: snapshot.id }
              : {
                  action: 'select-project',
                  operationId: snapshot.id,
                  target: { projectName: 'Imported catalog research' }
                }
          )
        )
      }
    })
    try {
      await expect(
        desktop.import(
          undefined,
          'client',
          destination === 'existing' ? { projectId: 'target' } : {},
          { useCase: 'catalog' }
        )
      ).rejects.toThrow()
      expect(desktop.operations.snapshot?.state).toBe('failed')
      // A download failure retries the same catalog source, without opening the native picker.
      await desktop.respond({
        action: 'retry-import',
        operationId: desktop.operations.snapshot!.id
      })
      if (destination === 'cancelled') {
        expect(desktop.operations.snapshot?.state).toBe('cancelled')
        expect(desktop.operations.snapshot?.result?.imported).toBeUndefined()
      } else {
        expect(desktop.operations.snapshot?.state).toBe('succeeded')
        const result = desktop.operations.snapshot!.result!.imported!
        expect((await repo.loadSession(result.projectId, result.sessionId))?.title).toBe(
          'Catalog research'
        )

        expect(
          (await fixture.client.project.findUnique({ where: { id: result.projectId } }))?.name
        ).toBe(destination === 'existing' ? 'Target' : 'Imported catalog research')
      }
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(3)
      if (destination === 'cancelled') expect(imported).not.toHaveBeenCalled()
      const downloadPath = imported.mock.calls[0]?.[0] ?? inspect.mock.calls[0][0]
      await vi.waitFor(async () =>
        expect(
          await stat(downloadPath).then(
            () => true,
            () => false
          )
        ).toBe(false)
      )
    } finally {
      await desktop.close()
      await service.close()
    }
  }
)

it.each(['retry', 'discard'] as const)(
  'releases a staged Web import exactly once after %s',
  async (action) => {
    const fixture = await createProvenanceTestFixture()
    fixtures.push(fixture)
    initDataRoot(fixture.storageRoot)
    const source = join(fixture.storageRoot, 'staged.science')
    await writeFile(source, 'package')
    const importFrom = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary import failure'))
      .mockResolvedValue({ projectId: 'p', sessionId: 's' })
    const released = vi.fn(async () => {
      await fsPromises.rm(source)
    })
    const desktop = new SessionPackageDesktop({
      service: { importFrom } as unknown as SessionPackageService,
      translate: englishNativeTranslator,
      withDataRootWrite: async (work) => work(),
      afterImport: async () => undefined
    })
    try {
      await expect(
        desktop.import(undefined, undefined, { projectId: 'p' }, source, {
          onReleased: released
        })
      ).rejects.toThrow()
      expect(released).not.toHaveBeenCalled()
      const failed = desktop.operations.snapshot!
      if (action === 'retry') {
        desktop.respond({ action: 'retry-import', operationId: failed.id })
        await vi.waitFor(() => expect(desktop.operations.snapshot?.state).toBe('succeeded'))
      } else {
        await desktop.respond({
          action: 'discard-import',
          operationId: failed.id,
          requestId: failed.importRequestId!
        })
      }
      await vi.waitFor(() => expect(released).toHaveBeenCalledOnce())
      await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await desktop.close()
    }
    expect(released).toHaveBeenCalledOnce()
  }
)

it('uploads the reviewed sensitive package directly to an organization case', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  await fixture.client.project.create({ data: { id: 'project-1', name: 'Org upload project' } })
  const sessions = new SessionRepository(fixture.storageRoot)
  await sessions.saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Sensitive upload session',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'message',
        role: 'agent',
        content: 'Authorization: Bearer synthetic-upload-secret',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 2
      }
    ]
  })

  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })

  const webOmission = { component: 'fetch_body', reason: 'policy-unknown', count: 1 } as const
  const exportTo = service.exportTo.bind(service)
  vi.spyOn(service, 'exportTo').mockImplementation(async (...args) => ({
    ...(await exportTo(...args)),
    webOmissions: [webOmission]
  }))
  vi.mocked(dialog.showSaveDialog).mockClear()

  let stagedArchiveDuringUpload = ''
  const phases: string[] = []
  const uploader = vi.fn(
    async (input: {
      archivePath: string
      filename: string
      name: string
      description?: string
      clientUploadId: string
      onProgress?: (completed: number, total: number) => void
    }) => {
      stagedArchiveDuringUpload = input.archivePath
      const info = await stat(input.archivePath)
      expect(info.size).toBeGreaterThan(0)
      input.onProgress?.(info.size, info.size)
      return {
        id: 'case_org_1',
        name: input.name,
        code: 'ABCD5678',
        description: input.description ?? '',
        size_bytes: info.size,
        sha256: 'd'.repeat(64),
        created_at: '2026-11-18T00:00:00Z',
        owner: { id: 'usr_1', display_name: 'Alice' },
        can_delete: true,
        original_filename: input.filename,
        summary: {
          schema_version: 1,
          features: [],
          file_count: 1,
          total_bytes: info.size,
          excluded_files: 0,
          omission_count: 0,
          omissions: []
        }
      }
    }
  )

  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: async () => undefined,
    onOperationChanged: (snapshot) => {
      phases.push(`${snapshot.state}:${snapshot.progress.phase}`)
      if (
        snapshot.kind === 'export' &&
        snapshot.state === 'awaiting-selection' &&
        snapshot.progress.phase === 'selecting'
      ) {
        expect(snapshot.sessionTitle).toBe('Sensitive upload session')
        queueMicrotask(() =>
          desktop.respond({
            action: 'select',
            operationId: snapshot.id,
            excludedStorageKeys: [],
            destination: 'org-case',
            orgCase: {
              name: 'Renamed Case',
              description: 'Clean notes'
            }
          })
        )
      }
    }
  })
  const unregister = desktop.registerTeamCaseUploader(uploader)

  try {
    const exporting = desktop.export({ projectId: 'project-1', sessionId: 'session-1' })
    await expect.poll(() => desktop.operations.snapshot?.sensitiveExportReview).toBeDefined()
    expect(uploader).not.toHaveBeenCalled()
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()

    const pending = desktop.operations.snapshot!
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    await desktop.respond(
      { action: 'export-with-sensitive-content', operationId: pending.id },
      'desktop'
    )
    await expect(exporting).resolves.toMatchObject({ saved: true })
    expect(desktop.operations.snapshot).toMatchObject({
      id: pending.id,
      state: 'succeeded',
      exportDestination: 'org-case',
      result: {
        uploadedCase: { id: 'case_org_1', name: 'Renamed Case', code: 'ABCD5678' },
        webOmissions: [webOmission]
      }
    })

    expect(uploader).toHaveBeenCalledTimes(1)
    expect(uploader.mock.calls[0]?.[0]).toMatchObject({
      name: 'Renamed Case',
      description: 'Clean notes'
    })
    expect(uploader.mock.calls[0]?.[0].filename).toMatch(/Renamed Case-\d{4}-\d{2}-\d{2}\.science$/)
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
    expect(phases).toContain('running:uploading')
    await expect(stat(stagedArchiveDuringUpload)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    unregister()
    await desktop.close()
    await service.close()
  }
})

it('maps organization upload errors and cleans up staged archives on failure or cancellation', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  await fixture.client.project.create({ data: { id: 'project-1', name: 'Upload failures' } })
  const sessions = new SessionRepository(fixture.storageRoot)
  await sessions.saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Plain session',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })

  let stagedArchivePath = ''
  let cancelResolve: (() => void) | undefined
  const uploader = vi
    .fn()
    .mockImplementationOnce(async (input: { archivePath: string }) => {
      stagedArchivePath = input.archivePath
      throw new TeamCaseFailure('package-too-large')
    })
    .mockImplementationOnce(
      async (input: { archivePath: string }, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          stagedArchivePath = input.archivePath
          signal.addEventListener(
            'abort',
            () => {
              cancelResolve?.()
              reject(new TeamCaseFailure('cancelled'))
            },
            { once: true }
          )
        })
    )

  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: async () => undefined,
    uploadTeamCase: uploader,
    onOperationChanged: (snapshot) => {
      if (snapshot.kind === 'export' && snapshot.state === 'awaiting-selection') {
        queueMicrotask(() =>
          desktop.respond({
            action: 'select',
            operationId: snapshot.id,
            excludedStorageKeys: [],
            destination: 'org-case',
            orgCase: { name: 'Plain session', description: '' }
          })
        )
      }
    }
  })

  try {
    await expect(
      desktop.export({ projectId: 'project-1', sessionId: 'session-1' })
    ).rejects.toThrow('maximum upload size allowed')
    expect(desktop.operations.snapshot).toMatchObject({
      state: 'failed',
      exportDestination: 'org-case'
    })
    await expect(stat(stagedArchivePath)).rejects.toMatchObject({ code: 'ENOENT' })

    const cancelled = new Promise<void>((resolve) => {
      cancelResolve = resolve
    })
    const cancellingExport = desktop.export({ projectId: 'project-1', sessionId: 'session-1' })
    await vi.waitFor(() => expect(desktop.operations.snapshot?.progress.phase).toBe('uploading'))
    desktop.operations.cancel()
    await cancelled
    await expect(cancellingExport).resolves.toEqual({ saved: false })
    expect(desktop.operations.snapshot?.state).toBe('cancelled')
    await expect(stat(stagedArchivePath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await desktop.close()
    await service.close()
  }
})

it('awaits each cancelled Use Case download release and keeps a failed release retryable', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const payload = Buffer.from('catalog archive')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('.science')
        ? new Response(payload)
        : Response.json([
            {
              name: 'catalog',
              title: 'Catalog',
              cover: { file_name: 'cover.png' },
              case: {
                file_name: 'Catalog.science',
                bytes: payload.length,
                sha256: createHash('sha256').update(payload).digest('hex')
              }
            }
          ])
    )
  )
  const checking = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const inspect = vi.spyOn(service, 'inspect')
  for (const check of checking) {
    inspect.mockImplementationOnce(async (path, signal) => {
      check.resolve(path)
      const stop = Promise.withResolvers<never>()
      if (signal!.aborted) throw signal!.reason
      signal!.addEventListener('abort', () => stop.reject(signal!.reason), { once: true })
      return stop.promise
    })
  }
  const disposing = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<void>()
  const attempts: string[] = []
  const remove = fsPromises.rm
  vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
    if (basename(String(path)).startsWith('open-science-use-case-')) {
      attempts.push(String(path))
      if (attempts.length === 1) {
        disposing.resolve()
        await complete.promise
        throw Object.assign(new Error('database is busy'), { code: 'EBUSY' })
      }
    }
    return remove(path, options)
  })
  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: (work) => work(),
    afterImport: async () => undefined
  })
  try {
    const first = desktop.import(undefined, 'client', {}, { useCase: 'catalog' })
    const firstPath = await checking[0].promise
    desktop.operations.cancel()
    await disposing.promise
    expect(desktop.operations.snapshot?.state).toBe('cancelling')
    complete.resolve()
    await expect(first).resolves.toBeNull()
    const cancelled = desktop.operations.snapshot!
    expect(cancelled).toMatchObject({ state: 'cancelled', cleanupPending: true })
    await desktop.respond({ action: 'retry-cleanup', operationId: cancelled.id })
    await expect(stat(firstPath)).rejects.toMatchObject({ code: 'ENOENT' })

    const second = desktop.import(undefined, 'client', {}, { useCase: 'catalog' })
    const secondPath = await checking[1].promise
    desktop.operations.cancel()
    await expect(second).resolves.toBeNull()
    await expect(stat(secondPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await desktop.close()
    expect(attempts).toEqual([dirname(firstPath), dirname(firstPath), dirname(secondPath)])
  } finally {
    complete.resolve()
    vi.unstubAllGlobals()
    await desktop.close()
    await service.close()
  }
})

it('reports specific failure reasons on use-case download failures', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  initDataRoot(fixture.storageRoot)
  const service = new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  })
  const payload = Buffer.from('catalog archive')
  const manifestEntry = {
    name: 'catalog',
    title: 'Catalog',
    cover: { file_name: 'cover.png' },
    case: {
      file_name: 'Catalog.science',
      bytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex')
    }
  }
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json([manifestEntry]))
    .mockResolvedValueOnce(new Response(Buffer.alloc(payload.length)))
    .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
    .mockRejectedValueOnce(new Error('unexpected internal failure'))
  vi.stubGlobal('fetch', fetchMock)
  const remove = fsPromises.rm
  let failedDirectory: string | undefined
  vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
    if (!failedDirectory && basename(String(path)).startsWith('open-science-use-case-')) {
      failedDirectory = String(path)
      throw Object.assign(new Error('download directory is busy'), { code: 'EBUSY' })
    }
    return remove(path, options)
  })

  const desktop = new SessionPackageDesktop({
    service,
    translate: englishNativeTranslator,
    withDataRootWrite: async (work) => work(),
    afterImport: async () => undefined
  })
  try {
    await expect(desktop.import(undefined, 'client', {}, { useCase: 'catalog' })).rejects.toThrow(
      'failed verification'
    )
    expect(desktop.operations.snapshot).toMatchObject({
      state: 'failed',
      cleanupPending: true,
      useCaseDownload: { slug: 'catalog' },
      error: 'The downloaded example failed verification. Try again shortly.'
    })
    await desktop.respond({ action: 'retry-cleanup', operationId: desktop.operations.snapshot!.id })
    await expect(stat(failedDirectory!)).rejects.toMatchObject({ code: 'ENOENT' })

    await expect(desktop.import(undefined, 'client', {}, { useCase: 'catalog' })).rejects.toThrow(
      'timed out'
    )
    expect(desktop.operations.snapshot).toMatchObject({
      state: 'failed',
      useCaseDownload: { slug: 'catalog' },
      error: 'The example download timed out. Check your connection and try again.'
    })

    await expect(desktop.import(undefined, 'client', {}, { useCase: 'catalog' })).rejects.toThrow(
      'Could not download this example. Try again.'
    )
    expect(desktop.operations.snapshot).toMatchObject({
      state: 'failed',
      useCaseDownload: { slug: 'catalog' },
      error: 'Could not download this example. Try again.'
    })
  } finally {
    vi.unstubAllGlobals()
    await desktop.close()
    await service.close()
  }
})
