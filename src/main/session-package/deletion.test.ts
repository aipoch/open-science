import { initDataRoot } from '../storage-root'
import { afterEach, expect, it, vi } from 'vitest'
import { dirname, join } from 'node:path'
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createProjectDbClient } from '../projects/prisma-client'
import * as fs from 'node:fs/promises'
import { sha256 } from '../artifacts/provenance-canonical'
import type { NotebookEnvironmentManifest } from '../../shared/notebook'
import { createUploadVersionReference } from '../../shared/uploads'
import {
  createLinearConversationGraph,
  forkEditedConversationMessage
} from '../../shared/conversation-graph'
import {
  createProvenanceTestFixture,
  createArtifactVersionRequest
} from '../artifacts/provenance-test-fixtures'
import { createPngInlineSource } from '../artifacts/artifact-test-fixtures'
import { createRootNotebookLane } from '../notebook/lane-identity'
import { NotebookRunRepository } from '../notebook/repository'
import { ReviewRepository } from '../reviewer/repository'
import { SessionRepository } from '../session-persistence/repository'
import {
  SessionJournalStore,
  sessionJournalPath,
  sessionLegacyBackupPath
} from '../session-persistence/journal'
import { SessionProjectionRepository } from '../session-persistence/projection'
import { SessionPersistenceCoordinator } from '../session-persistence/coordinator'
import { ManagedFileIndexRepository } from '../project-files/repository'
import { ProvenanceMessageSnapshotRepository } from '../artifacts/provenance-message-snapshot'
import { SessionPackageService } from './service'
import { ManagedFileVersionService } from '../managed-file-versions/service'
import { UploadRepository } from '../uploads/repository'

vi.mock('electron', () => ({
  app: { getPath: () => '/home/user', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>())
}))

const fixtures: Awaited<ReturnType<typeof createProvenanceTestFixture>>[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()))
})

const createDeletionCoordinator = (
  sessions: SessionRepository,
  fixture: Awaited<ReturnType<typeof createProvenanceTestFixture>>,
  service: SessionPackageService
): SessionPersistenceCoordinator =>
  new SessionPersistenceCoordinator(
    sessions,
    new ManagedFileIndexRepository(
      async () => fixture.client,
      fixture.storageRoot,
      new ManagedFileVersionService({
        storageRoot: fixture.storageRoot,
        getClient: async () => fixture.client
      }),
      new UploadRepository(fixture.storageRoot, { getClient: async () => fixture.client })
    ),
    undefined,
    new ProvenanceMessageSnapshotRepository({
      storageRoot: fixture.storageRoot,
      getClient: async () => fixture.client
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (session) => service.prepareSessionDeletion(session)
  )

const importedFixture = async (
  withUpload = false,
  withArtifact = false,
  separateConfig = false
): Promise<{
  source: Awaited<ReturnType<typeof createProvenanceTestFixture>>
  target: Awaited<ReturnType<typeof createProvenanceTestFixture>>
  service: SessionPackageService
  identity: { projectId: string; sessionId: string }
  sessions: SessionRepository
  coordinator: SessionPersistenceCoordinator
  content: string
  archive: string
}> => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  const configRoot = separateConfig ? join(target.storageRoot, 'configuration') : target.storageRoot
  await mkdir(configRoot, { recursive: true })
  await source.client.project.create({ data: { id: 'source', name: 'Source' } })
  await target.client.project.create({ data: { id: 'target', name: 'Destination' } })
  if (withUpload) {
    const key = 'uploads/source/upstream/upload-1/versions/version-1/content'
    await mkdir(dirname(join(source.storageRoot, key)), { recursive: true })
    await writeFile(join(source.storageRoot, key), 'Input data')
    await source.client.fileOriginSession.create({
      data: { projectId: 'source', sessionId: 'upstream' }
    })
    await source.client.uploadFile.create({
      data: {
        id: 'upload-1',
        projectId: 'source',
        sessionId: 'upstream',
        filename: 'input.txt',
        originalFilename: 'input.txt',
        versions: {
          create: {
            id: 'version-1',
            versionNumber: 1,
            state: 'ready',
            contentStorageKey: key,
            filename: 'input.txt',
            originalFilename: 'input.txt',
            sizeBytes: 10n,
            checksum: sha256('Input data')
          }
        }
      }
    })
    await source.client.uploadFile.update({
      where: { id: 'upload-1' },
      data: { currentVersionId: 'version-1' }
    })
  }
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: withUpload
      ? [
          {
            id: 'question',
            role: 'user',
            content: 'Use this input',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1,
            uploads: [
              {
                id: 'upload-1',
                versionId: 'version-1',
                versionNumber: 1,
                sessionId: 'upstream',
                name: 'input.txt',
                originalName: 'input.txt',
                size: 10,
                path: createUploadVersionReference('version-1', {
                  projectId: 'source',
                  sessionId: 'upstream',
                  fileId: 'upload-1'
                }),
                checksum: sha256('Input data')
              }
            ]
          }
        ]
      : [],
    createdAt: 1,
    updatedAt: 2
  })
  const notebook = join(source.storageRoot, 'notebooks', 'source', 'original', 'data')
  await mkdir(notebook, { recursive: true })
  await writeFile(join(notebook, 'result.txt'), 'Research result')
  if (withArtifact) {
    await source.compatibilityRepository.writePendingFile({
      projectId: 'source',
      sessionId: 'original',
      runId: 'artifact-run-1',
      filename: 'plot.png',
      mimeType: 'image/png',
      source: createPngInlineSource('Research plot')
    })
    const version = await source.repository.createVersion(
      createArtifactVersionRequest({
        projectId: 'source',
        appSessionId: 'original',
        artifactStorageSessionId: 'original'
      })
    )
    await new ReviewRepository(async () => source.client, {
      snapshotStorageRoot: source.storageRoot
    }).createReview({
      projectId: 'source',
      sessionId: 'original',
      turnMessageId: 'question',
      lifecycle: 'complete',
      outcome: 'flagged',
      scope: {
        turnMessageId: 'question',
        blocks: [],
        artifactVersionIds: [version.versionId],
        sourceDocumentVersionIds: []
      },
      scopeSnapshot: []
    })
  }
  const archive = join(source.storageRoot, 'research.science')
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  await exporter.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  await exporter.close()
  const service = new SessionPackageService({
    configRoot,
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const identity = await service.importFrom(archive, undefined, undefined, undefined, {
    projectId: 'target'
  })
  const sessions = new SessionRepository(
    configRoot,
    {},
    new SessionProjectionRepository(async () => target.client)
  )
  const coordinator = createDeletionCoordinator(sessions, target, service)
  const content = join(
    target.storageRoot,
    'notebooks',
    identity.projectId,
    identity.sessionId,
    'data',
    'result.txt'
  )
  return { source, target, service, identity, sessions, coordinator, content, archive }
}

it('repairs legacy children only when a package deletion journal and committed tombstone agree', async () => {
  const { service, identity, sessions, target } = await importedFixture(false)
  const parent = (await sessions.loadSession(identity.projectId, identity.sessionId))!
  await sessions.ensureSessionProjection(() => sessions.loadAll())
  const child = await sessions.saveSession({
    id: 'legacy-child',
    projectId: identity.projectId,
    parentSessionId: parent.id,
    title: 'Child',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  await rm(
    join(
      target.storageRoot,
      'artifacts',
      identity.projectId,
      parent.id,
      '.session-package',
      'receipt.json'
    )
  )
  await service.prepareSessionDeletion(parent)
  // Simulate an old release that deleted only the parent primary (JSON or JSONL, depending on the
  // release), leaving its child record and index behind.
  const parentDirectory = join(target.storageRoot, 'sessions', identity.projectId)
  await rm(join(parentDirectory, parent.id + '.json'), { force: true })
  await rm(join(parentDirectory, parent.id + '.jsonl'), { force: true })
  await service.recover({ collectDeletedPackages: true })
  expect((await sessions.loadSession(identity.projectId, child.id))?.parentSessionId).toBe(
    parent.id
  )
  const index = new SessionProjectionRepository(async () => target.client)
  await index.markPending(identity.projectId, parent.id, 'delete')
  await index.commitDelete(identity.projectId, parent.id)
  await service.recover({ collectDeletedPackages: true })
  const detached = await sessions.loadSession(identity.projectId, child.id)
  expect(detached?.parentSessionId).toBeUndefined()
  expect(detached?.deletedDiscussionSourceId).toBe(parent.id)
  expect((await index.list()).find((row) => row.id === child.id)?.parentSessionId).toBeUndefined()
  await service.close()
})

it.each(['receipt', 'manifest', 'missing-receipt'] as const)(
  'deletes the conversation but retains unverifiable package evidence (%s)',
  async (fault) => {
    const { service, identity, sessions, coordinator, content, target } =
      await importedFixture(true)
    const evidence = join(
      target.storageRoot,
      'artifacts',
      identity.projectId,
      identity.sessionId,
      '.session-package'
    )
    const damaged =
      fault === 'manifest'
        ? join(evidence, 'source', 'manifest.json')
        : join(evidence, 'receipt.json')
    if (fault === 'missing-receipt') await rm(damaged)
    else await writeFile(damaged, '{invalid')
    const session = await sessions.loadSession(identity.projectId, identity.sessionId)
    const versions = await target.client.uploadVersion.count()
    await expect(
      coordinator.deleteSession(identity.projectId, identity.sessionId)
    ).resolves.toBeUndefined()
    expect(await sessions.loadSession(identity.projectId, identity.sessionId)).toBeUndefined()
    await service.recover({ collectDeletedPackages: true })
    expect(await readFile(content, 'utf8')).toBe('Research result')
    expect(await target.client.uploadVersion.count()).toBe(versions)
    const journal = JSON.parse(
      await readFile(
        join(
          target.storageRoot,
          'session-package-cleanup',
          `${session!.packageOrigin!.importId}.json`
        ),
        'utf8'
      )
    )
    expect(journal).toMatchObject({ retainOnly: true, identities: [], directories: [] })
  }
)

it('collects a deleted imported package at startup without deleting its project or exported archive', async () => {
  const { service, identity, sessions, coordinator, content, archive, target } =
    await importedFixture()
  await sessions.saveManifest({ lastSessionId: identity.sessionId })
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  expect(await sessions.loadSession(identity.projectId, identity.sessionId)).toBeUndefined()
  expect(await readFile(content, 'utf8')).toBe('Research result')
  await service.close()
  const restarted = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  // Reconnection/import recovery after runtime hydration must never perform collection.
  await restarted.recover()
  expect(await readFile(content, 'utf8')).toBe('Research result')
  await restarted.recover({ collectDeletedPackages: true })
  await expect(stat(content)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(restarted.readOrigin(identity)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(
    await target.client.project.findUnique({ where: { id: identity.projectId } })
  ).not.toBeNull()
  expect(await target.client.fileOriginSession.count({ where: identity })).toBe(0)
  expect(
    await target.client.session.findUnique({ where: { id: identity.sessionId } })
  ).toMatchObject({ deletedAtMs: expect.any(BigInt) })
  expect((await stat(archive)).size).toBeGreaterThan(0)
  await restarted.recover({ collectDeletedPackages: true })
  await restarted.close()
})

it('removes native Version rows and retained upstream scopes as one import', async () => {
  const { service, identity, coordinator, target } = await importedFixture(true)
  const origin = await service.readOrigin(identity)
  expect(await target.client.uploadVersion.count()).toBe(1)
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await service.recover({ collectDeletedPackages: true })
  expect(await target.client.uploadVersion.count()).toBe(0)
  expect(await target.client.uploadFile.count()).toBe(0)
  expect(await target.client.fileOriginSession.count()).toBe(0)
  await expect(
    stat(join(target.storageRoot, 'artifacts', 'target', origin.identities.upstream))
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    stat(
      join(
        target.storageRoot,
        origin.files.find((file) => file.sourceStorageKey.startsWith('uploads/'))!.localStorageKey
      )
    )
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await service.close()
})

const externalHistory = async (
  root: string,
  initialTitle: string,
  id = 'other'
): Promise<{
  store: SessionJournalStore
  path: string
  update(title: string): Promise<void>
  retainLegacyBackup(title: string): Promise<void>
  sessions: SessionRepository
}> => {
  // No projection writer: reference retention in these tests must be proved by file history,
  // rather than accidentally being caught by an old SQL summary.
  const sessions = new SessionRepository(root)
  await sessions.saveSession({
    id,
    projectId: 'target',
    title: initialTitle,
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const store = new SessionJournalStore({ maxBytes: 1024 * 1024 })
  const path = join(root, 'sessions', 'target', `${id}.json`)
  expect((await store.read(path))?.format).toBe('journal')
  const update = async (title: string): Promise<void> => {
    const current = (await store.read(path))!
    const document = JSON.parse(JSON.stringify(current.document))
    document.session.title = title
    document.session.revision = current.revision + 1
    await store.write(path, {
      document,
      expectedRevision: current.revision
    })
  }
  const retainLegacyBackup = async (title: string): Promise<void> => {
    const document = JSON.parse(JSON.stringify((await store.read(path))!.document))
    document.session.title = title
    // Model already-retained history explicitly. Ordinary JSON saves now keep their format;
    // they must not be used to manufacture a migration backup as part of this fixture.
    await writeFile(sessionLegacyBackupPath(path), JSON.stringify(document))
  }
  return { store, path, update, retainLegacyBackup, sessions }
}

it('collects an unreferenced package beside valid current, appended and legacy backup history', async () => {
  const { service, identity, coordinator, target, content } = await importedFixture(true)
  const history = await externalHistory(target.storageRoot, 'Unrelated research')
  await history.retainLegacyBackup('Unrelated legacy research')
  await history.update('Unrelated appended research')
  await history.update('Unrelated current research')
  const paths = (await history.store.inspectStorage(history.path)).paths
  expect(paths).toEqual([sessionJournalPath(history.path), sessionLegacyBackupPath(history.path)])
  const before = await Promise.all(paths.map((path) => readFile(path, 'utf8')))
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await service.recover({ collectDeletedPackages: true })
  await expect(stat(content)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await target.client.uploadVersion.count()).toBe(0)
  expect((await history.sessions.loadSession('target', 'other'))?.title).toBe(
    'Unrelated current research'
  )
  expect(await Promise.all(paths.map((path) => readFile(path, 'utf8')))).toEqual(before)
  await service.close()
})

it.each(['current', 'transient-log', 'stitched-log', 'initial-snapshot', 'legacy-backup'] as const)(
  'retains the package when only external %s history references an imported version',
  async (reference) => {
    const { service, identity, coordinator, target, content } = await importedFixture(true)
    const versionId = (await service.readOrigin(identity)).identities['version-1']
    const history = await externalHistory(
      target.storageRoot,
      reference === 'current' || reference === 'initial-snapshot'
        ? versionId
        : reference === 'stitched-log'
          ? versionId.slice(0, -1)
          : 'Unrelated'
    )
    if (reference === 'transient-log' || reference === 'stitched-log') {
      await history.update(versionId)
      await history.update('Unrelated')
    } else if (reference === 'initial-snapshot') {
      await history.update('Unrelated')
    } else if (reference === 'legacy-backup') {
      await history.retainLegacyBackup(versionId)
      await history.update('Unrelated')
    }
    if (reference !== 'current')
      expect(JSON.stringify((await history.store.read(history.path))!.document)).not.toContain(
        versionId
      )
    await coordinator.deleteSession(identity.projectId, identity.sessionId)
    await service.recover({ collectDeletedPackages: true })
    expect(await readFile(content, 'utf8')).toBe('Research result')
    expect(await target.client.uploadVersion.count()).toBe(1)
    expect((await service.readOrigin(identity)).sourceManifest.source.projectId).toBe('source')
    await service.close()
  }
)

it.each(['damaged-log', 'unknown-sidecar', 'missing-primary', 'over-budget'] as const)(
  'retains the package when unrelated journal history has %s uncertainty',
  async (fault) => {
    const { service, identity, coordinator, target, content, sessions } =
      await importedFixture(true)
    // Deletion normally runs after startup projection hydration. Keep that realistic path so an
    // unrelated unreadable Session cannot make the child-identity catalog incomplete.
    await sessions.ensureSessionProjection(() => sessions.loadAll())
    const history = await externalHistory(target.storageRoot, 'Unrelated')
    await history.update('Still unrelated')
    const previousLog = sessionJournalPath(history.path)
    if (fault === 'damaged-log') await writeFile(previousLog, '{invalid complete record}\n')
    else if (fault === 'unknown-sidecar')
      await writeFile(`${history.path}.unrecognized-backup`, 'Unverifiable history')
    else if (fault === 'missing-primary') {
      await history.retainLegacyBackup('Unrelated legacy')
      await history.update('Still unrelated')
      await rm(previousLog)
    } else await fs.truncate(previousLog, 64 * 1024 ** 2 + 1)
    if (fault === 'unknown-sidecar')
      expect((await history.sessions.loadSession('target', 'other'))?.title).toBe('Still unrelated')
    await coordinator.deleteSession(identity.projectId, identity.sessionId)
    await service.recover({ collectDeletedPackages: true })
    expect(await readFile(content, 'utf8')).toBe('Research result')
    expect(await target.client.uploadVersion.count()).toBe(1)
    expect((await service.readOrigin(identity)).sourceManifest.source.projectId).toBe('source')
    await service.close()
  }
)

it('retains the package if an earlier Session gains transient historical references while a later Session is inspected', async () => {
  const { service, identity, coordinator, target, content } = await importedFixture(true)
  const versionId = (await service.readOrigin(identity)).identities['version-1']
  const earlier = await externalHistory(target.storageRoot, 'Unrelated', 'a-earlier')
  const later = await externalHistory(target.storageRoot, 'Unrelated', 'z-later')
  const inspect = SessionJournalStore.prototype.visitRetainedHistory
  let injected = false
  vi.spyOn(SessionJournalStore.prototype, 'visitRetainedHistory').mockImplementation(
    async function (this: SessionJournalStore, path, options) {
      if (path === later.path && !injected) {
        injected = true
        await earlier.update(versionId)
        await earlier.update('Unrelated')
      }
      return inspect.call(this, path, options)
    }
  )
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await service.recover({ collectDeletedPackages: true })
  expect(injected).toBe(true)
  expect(JSON.stringify((await earlier.store.read(earlier.path))!.document)).not.toContain(
    versionId
  )
  expect(await readFile(content, 'utf8')).toBe('Research result')
  expect(await target.client.uploadVersion.count()).toBe(1)
  expect((await service.readOrigin(identity)).sourceManifest.source.projectId).toBe('source')
  await service.close()
})

it('keeps cleanup intent in the configuration root when research data uses another root', async () => {
  const { service, identity, coordinator, target, content } = await importedFixture(
    false,
    false,
    true
  )
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await expect(stat(join(target.storageRoot, 'session-package-cleanup'))).rejects.toMatchObject({
    code: 'ENOENT'
  })
  const options = service.options
  expect(await readdir(join(options.configRoot!, 'session-package-cleanup'))).toHaveLength(1)
  await service.close()
  const restarted = new SessionPackageService(options)
  await restarted.recover({ collectDeletedPackages: true })
  await expect(stat(content)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(join(options.configRoot!, 'session-package-cleanup'))).toEqual([])
  await restarted.close()
})

it('collects Artifact and Review graphs transactionally with their source evidence', async () => {
  const { service, identity, coordinator, target } = await importedFixture(false, true)
  expect(await target.client.artifactVersion.count()).toBe(1)
  expect(await target.client.reviewScopeSnapshot.count()).toBe(1)
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await service.recover({ collectDeletedPackages: true })
  expect(await target.client.artifactVersion.count()).toBe(0)
  expect(await target.client.artifactLineage.count()).toBe(0)
  expect(await target.client.reviewScopeSnapshot.count()).toBe(0)
  expect(await target.client.review.count()).toBe(0)
  expect(await target.client.fileOriginSession.count()).toBe(0)
  await service.close()
})

it.each([
  'branch',
  'database',
  'notebook',
  'unreadable',
  'quarantine',
  'ownership',
  'task'
] as const)(
  'retains the whole package when an external %s reference or uncertainty exists',
  async (kind) => {
    const { service, identity, coordinator, target, sessions, content } =
      await importedFixture(true)
    const origin = await service.readOrigin(identity)
    const versionId = origin.identities['version-1']
    // References can be added after deletion and before the next launch.
    await coordinator.deleteSession(identity.projectId, identity.sessionId)
    if (kind === 'branch') {
      const graph = forkEditedConversationMessage(
        createLinearConversationGraph({
          sessionId: 'other',
          createdAt: 1,
          updatedAt: 2,
          messages: [
            {
              id: 'question',
              role: 'user',
              content: `Use ${versionId}`,
              status: 'complete',
              createdAt: 1,
              updatedAt: 1,
              eventIds: []
            }
          ]
        }),
        'question',
        'No reference in this branch',
        3
      )
      await sessions.saveSession({
        id: 'other',
        projectId: 'target',
        title: 'Other research',
        cwd: '',
        status: 'idle',
        messages: [],
        conversationGraph: graph,
        createdAt: 1,
        updatedAt: 3
      })
    } else if (kind === 'database') {
      await target.client.project.update({
        where: { id: 'target' },
        data: { agentContext: `Use ${versionId}` }
      })
    } else if (kind === 'notebook') {
      await mkdir(join(target.storageRoot, 'notebooks', 'target', 'other'), { recursive: true })
    } else if (kind === 'task') {
      await writeFile(
        join(target.storageRoot, 'task-runs.json'),
        JSON.stringify({ version: 1, runs: [{ output: versionId }] })
      )
    } else if (kind === 'unreadable' || kind === 'quarantine') {
      await mkdir(join(target.storageRoot, 'sessions', 'target'), { recursive: true })
      await writeFile(
        join(
          target.storageRoot,
          'sessions',
          'target',
          kind === 'unreadable' ? 'other.json' : 'other.json.invalid'
        ),
        'Unverifiable history'
      )
    }
    if (kind === 'ownership')
      await writeFile(
        join(
          target.storageRoot,
          'notebooks',
          'target',
          identity.sessionId,
          '.session-package-owner'
        ),
        'another owner'
      )
    await service.recover({ collectDeletedPackages: true })
    expect(await readFile(content, 'utf8')).toBe('Research result')
    expect(await target.client.uploadVersion.count()).toBe(1)
    expect((await service.readOrigin(identity)).sourceManifest.source.projectId).toBe('source')
    expect(await readdir(join(target.storageRoot, 'session-package-cleanup'))).toHaveLength(1)
    await service.close()
  }
)

it.each(['transaction', 'partial-files', 'final-directory'] as const)(
  'retries cleanup after a %s failure',
  async (boundary) => {
    const { service, identity, coordinator, target, content } = await importedFixture()
    await coordinator.deleteSession(identity.projectId, identity.sessionId)
    const realRm = fs.rm
    if (boundary === 'transaction')
      vi.spyOn(target.client, '$transaction').mockRejectedValueOnce(
        new Error('Database unavailable')
      )
    else
      vi.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
        const value = String(path)
        const isFinalDirectory = dirname(value).endsWith('session-package-trash')
        if (
          value.includes('session-package-trash') &&
          (boundary === 'final-directory'
            ? isFinalDirectory
            : value.includes(`notebooks-${identity.sessionId}`))
        ) {
          if (boundary === 'partial-files')
            await realRm(join(value, '.session-package-owner'), { force: true })
          throw new Error('Injected filesystem failure')
        }
        return realRm(path, options)
      })
    await service.recover({ collectDeletedPackages: true })
    expect(await readdir(join(target.storageRoot, 'session-package-cleanup'))).toHaveLength(1)
    if (boundary === 'transaction') expect(await readFile(content, 'utf8')).toBe('Research result')
    vi.restoreAllMocks()
    await service.close()
    const restarted = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    await restarted.recover({ collectDeletedPackages: true })
    expect(await readdir(join(target.storageRoot, 'session-package-cleanup'))).toEqual([])
    await expect(stat(content)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(target.storageRoot, 'session-package-trash'))).toEqual([])
    await restarted.close()
  }
)

it('keeps live authority after a failed deletion and refuses a replaced directory link', async () => {
  const { service, identity, coordinator, target, content, sessions } = await importedFixture()
  const saved = await sessions.loadSession(identity.projectId, identity.sessionId)
  vi.spyOn(sessions, 'deleteSession').mockRejectedValueOnce(new Error('Deletion failed'))
  await expect(coordinator.deleteSession(identity.projectId, identity.sessionId)).rejects.toThrow(
    'Deletion failed'
  )
  await service.recover({ collectDeletedPackages: true })
  expect((await sessions.loadSession(identity.projectId, identity.sessionId))?.id).toBe(saved?.id)
  expect(await readFile(content, 'utf8')).toBe('Research result')
  vi.restoreAllMocks()
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  const owned = dirname(dirname(content))
  const outside = join(target.storageRoot, 'unowned')
  await mkdir(outside)
  await writeFile(join(outside, '.session-package-owner'), saved!.packageOrigin!.importId)
  await writeFile(join(outside, 'keep.txt'), 'Do not remove')
  await rm(owned, { recursive: true })
  await symlink(outside, owned, process.platform === 'win32' ? 'junction' : 'dir')
  await service.recover({ collectDeletedPackages: true })
  expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('Do not remove')
  expect(await target.client.fileOriginSession.count({ where: identity })).toBe(1)
  await service.close()
})

it('does not let an empty Task journal or a Project ownership receipt prevent collection', async () => {
  const { service, identity, coordinator, target, content } = await importedFixture()
  await writeFile(
    join(target.storageRoot, 'task-runs.json'),
    JSON.stringify({ version: 1, runs: [] })
  )
  const evidence = join(target.storageRoot, 'execution-file-evidence')
  await mkdir(evidence)
  await writeFile(join(evidence, '.project-ownership-target.json'), '{}')
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await service.recover({ collectDeletedPackages: true })
  await expect(stat(content)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(evidence, '.project-ownership-target.json'), 'utf8')).toBe('{}')
  await service.close()
})

it.each([false, true])(
  'keeps the Session when its cleanup intent cannot be recorded durably (damaged receipt: %s)',
  async (damaged) => {
    const { service, identity, coordinator, target, sessions, content } = await importedFixture()
    if (damaged)
      await writeFile(
        join(
          target.storageRoot,
          'artifacts',
          identity.projectId,
          identity.sessionId,
          '.session-package',
          'receipt.json'
        ),
        '{invalid'
      )
    await writeFile(join(target.storageRoot, 'session-package-cleanup'), 'Occupied path')
    await expect(
      coordinator.deleteSession(identity.projectId, identity.sessionId)
    ).rejects.toThrow()
    await expect(service.recover({ collectDeletedPackages: true })).resolves.toBeUndefined()
    expect((await sessions.loadSession(identity.projectId, identity.sessionId))?.id).toBe(
      identity.sessionId
    )
    expect(await readFile(content, 'utf8')).toBe('Research result')
    await service.close()
  }
)

it('recognizes the navigation manifest while retaining a live external reference', async () => {
  // Exercise the persisted recovery boundary without a database migration: the live Session
  // reference must stop recovery before any native mutation is considered.
  const root = await mkdtemp(join(tmpdir(), 'open-science-package-navigation-'))
  initDataRoot(root)
  const client = createProjectDbClient(root)
  const importId = randomUUID()
  const sessionId = `import-${randomUUID()}`
  const service = new SessionPackageService({ storageRoot: root, getClient: async () => client })
  try {
    vi.spyOn(client.session, 'findFirst').mockResolvedValue(null)
    vi.spyOn(client.fileOriginSession, 'findUnique').mockResolvedValue({
      projectId: 'target',
      sessionId,
      state: 'retained',
      titleSnapshot: null,
      deletedAt: new Date(),
      deletionOperationId: null,
      retainedReviewIdsJson: null,
      createdAt: new Date(),
      updatedAt: new Date()
    })
    const sessions = new SessionRepository(root)
    await sessions.saveSession({
      id: 'other',
      projectId: 'target',
      title: sessionId,
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    })
    await sessions.saveManifest({ lastSessionId: 'other' })
    await mkdir(join(root, 'artifacts', 'target', sessionId), { recursive: true })
    await writeFile(
      join(root, 'artifacts', 'target', sessionId, '.session-package-owner'),
      importId
    )
    await mkdir(join(root, 'session-package-cleanup'))
    const path = join(root, 'session-package-cleanup', `${importId}.json`)
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 1,
        importId,
        projectId: 'target',
        sessionId,
        identities: [sessionId],
        directories: [{ scope: 'artifacts', sessionId }]
      })
    )
    await service.recover({ collectDeletedPackages: true })
    expect(JSON.parse(await readFile(path, 'utf8')).retentionReason).toContain(
      'External references'
    )
    expect((await sessions.loadSession('target', 'other'))?.title).toBe(sessionId)
  } finally {
    await service.close()
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps a fork usable after source deletion and preserves evidence when cleanup cannot exclude external history', async () => {
  const { service, identity, sessions, coordinator, target } = await importedFixture()
  const child = await service.fork(identity)
  const childContent = join(
    target.storageRoot,
    'notebooks',
    child.projectId,
    child.sessionId,
    'data',
    'result.txt'
  )
  expect(await readFile(childContent, 'utf8')).toBe('Research result')
  await coordinator.deleteSession(identity.projectId, identity.sessionId)
  await service.recover({ collectDeletedPackages: true })
  expect(await readFile(childContent, 'utf8')).toBe('Research result')
  expect(
    (await sessions.loadSession(child.projectId, child.sessionId))?.packageOrigin
  ).toBeUndefined()
  await coordinator.deleteSession(child.projectId, child.sessionId)
  await service.recover({ collectDeletedPackages: true })
  expect(await sessions.loadSession(child.projectId, child.sessionId)).toBeUndefined()
  // Each receipt has an external Notebook scope. Existing conservative cleanup retains bytes.
  expect(await readFile(childContent, 'utf8')).toBe('Research result')
  expect(await target.client.project.findUnique({ where: { id: child.projectId } })).not.toBeNull()
  await service.close()
})

it('keeps the source Notebook environment manifest readable after deleting its fork and restarting', async () => {
  const fixture = await createProvenanceTestFixture()
  fixtures.push(fixture)
  const { storageRoot, notebookRepository } = fixture
  initDataRoot(storageRoot)
  const getClient = async (): Promise<typeof fixture.client> => fixture.client
  const source = { projectId: 'project', sessionId: 'source' }
  await fixture.client.project.create({ data: { id: source.projectId, name: 'Research' } })
  const sessions = new SessionRepository(
    storageRoot,
    {},
    new SessionProjectionRepository(getClient)
  )
  await sessions.saveSession({
    id: source.sessionId,
    projectId: source.projectId,
    title: 'Notebook evidence',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const lane = createRootNotebookLane(source.projectId, source.sessionId, 'root-frame-source')
  await notebookRepository.loadOrCreate({ ...source, lane, workspaceCwd: storageRoot })
  const manifest: NotebookEnvironmentManifest = {
    schemaVersion: 1,
    captureKind: 'completed-run',
    capturedAt: '2026-09-02T00:00:00.000Z',
    installedInventory: {
      capturedAt: '2026-09-02T00:00:00.000Z',
      source: 'full-scan',
      validation: 'full-scan'
    },
    kernelKind: 'python',
    environmentName: 'default-python',
    runtimeSource: 'managed',
    inventorySources: ['kernel-native'],
    packages: [],
    complete: true,
    captureStatus: 'complete'
  }
  const checksum = sha256(`${JSON.stringify(manifest, null, 2)}\n`)
  const runId = 'environment-run'
  await notebookRepository.appendRun({
    ...source,
    lane,
    run: {
      runId,
      cellId: 'cell',
      source: 'user',
      kernelKind: 'python',
      status: 'completed',
      startedAt: 1,
      endedAt: 2,
      script: 'print(1)',
      text: { stdout: '1', stderr: '', traceback: '', plain: [] },
      outputs: [],
      workingFiles: [],
      environmentCapture: { state: 'available', manifestChecksum: checksum },
      environmentManifestChecksum: checksum,
      environmentManifest: manifest
    }
  })

  const service = new SessionPackageService({ storageRoot, getClient })
  try {
    const fork = await service.fork(source)
    const manifestKey = `runtime/provenance/environment-manifests/${checksum}.json`
    expect((await service.readOrigin(fork)).files).toContainEqual(
      expect.objectContaining({ sourceStorageKey: manifestKey, localStorageKey: manifestKey })
    )
    const coordinator = createDeletionCoordinator(sessions, fixture, service)
    await expect(coordinator.deleteSession(fork.projectId, fork.sessionId)).resolves.toBeUndefined()
    expect(await sessions.loadSession(fork.projectId, fork.sessionId)).toBeUndefined()
    await service.close()

    const restarted = new SessionPackageService({ storageRoot, getClient })
    try {
      await restarted.recover({ collectDeletedPackages: true })
      const restartedSessions = new SessionRepository(
        storageRoot,
        {},
        new SessionProjectionRepository(getClient)
      )
      expect(
        await restartedSessions.loadSessionWithDiagnostics(fork.projectId, fork.sessionId)
      ).toMatchObject({ status: 'missing' })
      expect(await restartedSessions.loadSession(source.projectId, source.sessionId)).toMatchObject(
        {
          id: source.sessionId
        }
      )
      const notebook = new NotebookRunRepository(storageRoot)
      const runs = await notebook.readSessionRuns(source.projectId, source.sessionId, {
        includeEnvironmentManifests: true
      })
      expect(runs).toMatchObject([
        { runId, environmentManifestChecksum: checksum, environmentManifest: manifest }
      ])
    } finally {
      await restarted.close()
    }
  } finally {
    await service.close()
  }
})
