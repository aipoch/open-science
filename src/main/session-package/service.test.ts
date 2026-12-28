import { createNodeSecureStorageCipher } from '../credential-identity/node-cipher'
import {
  SessionSecretVault,
  SessionSecretRequestBroker,
  installSessionSecrets
} from '../session-secrets'
import { createReproductionRecipes } from '@aipoch/reproducibility'
import { reproductionRecipes } from '../artifacts/reproducibility-host'
import { parseArtifactExecutionSnapshot } from '../artifacts/provenance-execution-snapshot-decoder'
import { resolveSessionPackageWebPolicy } from './web-evidence'
import { createSessionJobHistoryReader } from '../compute/job-repository'
import { readImportedComputeJobs } from './stored-origin'
import { operationReplaySource, sceneResearchEvidence } from '../research-video/replay-source'
import { readFilmEvidence } from '../research-video/session-evidence'
import sharp from 'sharp'
import type { ImageTask, ImageTaskResult } from '../../shared/image-task'
import { ImageTaskOwner } from '../image-model/tasks'
import { readStoredImageTasks, writeStoredImageTask } from '../image-model/stored-tasks'
import { configureTestElectronHost } from '../../../test/runtime-host'
import { PdfAnnotationRepository } from '../pdf-annotations/repository'
import { replayAnnotationId } from '../../shared/replay-reference'
import { writePackageRoCrateMetadata } from './ro-crate'
import { initDataRoot } from '../storage-root'
import {
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  packageAttachmentDraftSchema,
  packageNoteFileDestination,
  resolvePackageNoteLink,
  type PackageAttachmentDraft,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import { createUploadVersionReference } from '../../shared/uploads'
import {
  beginPackageAttachmentTransfers,
  discardPackageAttachmentTransfers,
  recordPackageAttachmentTransfer
} from '../uploads/package-attachment-pending'
import { randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import { dirname } from 'node:path'
import { mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { c as createTar, x as extractTar } from 'tar'
import { fileChecksum, packageEntry, readPackageArchive } from './archive'
import { readNotebookFileGenerations } from '../notebook/analysis-file-evidence'
import { readLoggedEvidence, readNativeEvidence } from '../artifacts/execution-evidence-log'
import { parseNativeRecords, remapStorageKey } from './native-snapshot'
import { validatePackageRecords } from './validation'
import { ProjectRepository } from '../projects/repository'
import { migrateApplicationDatabase } from '../projects/prisma-client'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import {
  createArtifactVersionRequest,
  createProvenanceTestFixture
} from '../artifacts/provenance-test-fixtures'
import { ArtifactProvenanceRepository } from '../artifacts/provenance-repository'
import { ProvenanceMessageSnapshotRepository } from '../artifacts/provenance-message-snapshot'
import { ReviewRepository } from '../reviewer/repository'
import { createFrameNotebookLane } from '../notebook/lane-identity'
import { createRootNotebookLane } from '../notebook/lane-identity'
import type { NotebookEnvironmentManifest } from '../../shared/notebook'
import { sha256 } from '../artifacts/provenance-canonical'
import { createPngBytes } from '../artifacts/artifact-test-fixtures'
import { SessionRepository } from '../session-persistence/repository'
import { SessionJournalStore } from '../session-persistence/journal'
import {
  MAX_PERSISTED_SESSION_BYTES,
  type PersistedSessionFile
} from '../../shared/session-persistence'
import { SessionProjectionAfterCommitError } from '../session-persistence/save-session'
import { healthyNotebookMemoryPolicy } from '../notebook/memory-policy.test-support'
import { NotebookRuntimeService } from '../notebook/runtime-service'
import { NotebookLocalRpcServer } from '../notebook/local-rpc-server'
import { builtinConnectorRegistry } from '../connectors/registry'
import { ConnectorService } from '../connectors/service'
import {
  startWorkingFileObservation,
  beginComputeJobFileEvidence,
  publishComputeJobFileEvidence,
  settleComputeJobFileEvidence,
  runEvidenceWorker,
  completeWorkingFileEvidence,
  maintainWorkingFileEvidence,
  deleteWorkingFileEvidenceProject,
  ensureWorkingFileEvidenceProject
} from '../notebook/working-file-observer'
import { ImmutableInputAuthority } from '../immutable-input-authority'
import { ManagedFileVersionService } from '../managed-file-versions/service'
import { FileTaskRunJournal } from '../tasks/task-run-journal'
import {
  createLinearConversationGraph,
  forkEditedConversationMessage,
  activateConversationBranch,
  resolveActiveConversationMessages,
  projectConversationMessage
} from '../../shared/conversation-graph'
import { PackageImportRecoveryRequiredError, SessionPackageService } from './service'
import { SessionPackageResources } from './package-resources'
import * as selection from './selection'
import * as fsPromises from 'node:fs/promises'
import * as storageUsage from '../storage/usage'
import * as fileIo from '../bounded-file-io'
import { createArtifactVersionLocator } from '../../shared/artifact-provenance'
import { PrismaClient } from '@prisma/client'
import { withPackageTransfer } from './transfer'
import { PackageCleanupPendingError } from './cleanup'

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>())
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/home/user', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => false }
}))

const fixtures: Awaited<ReturnType<typeof createProvenanceTestFixture>>[] = []

async function createPackageSession(title: string): Promise<{
  source: (typeof fixtures)[number]
  scope: { projectId: string; sessionId: string }
  service: SessionPackageService
}> {
  const source = await createProvenanceTestFixture()
  fixtures.push(source)
  initDataRoot(source.storageRoot)
  const scope = { projectId: 'project-1', sessionId: 'session-1' }
  await source.client.project.create({ data: { id: scope.projectId, name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: scope.sessionId,
    projectId: scope.projectId,
    title,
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
  return { source, scope, service }
}

it('keeps session grants out of the archive and never transfers them to a fork', async () => {
  const { source, scope, service } = await createPackageSession('Session scope')
  const cipher = createNodeSecureStorageCipher(
    { backend: 'mac-keychain', appName: 'Test', exists: true },
    source.storageRoot,
    {
      readPassword: () => Buffer.from('test-only'),
      unprotect: () => {
        throw Error()
      }
    }
  )
  const vault = new SessionSecretVault(source.storageRoot, cipher)
  const dispose = installSessionSecrets(
    new SessionSecretRequestBroker(
      vault,
      () => true,
      () => {}
    )
  )
  const value = 'demo-test-only-8173'
  const envVar = 'DEMO_API_TOKEN'
  try {
    vault.save(
      {
        ...scope,
        id: 'id',
        purpose: 'Test a local service',
        envVar,
        persistent: true,
        sourceMessageId: 'source'
      },
      value
    )
    const [{ ciphertextBase64 }] = JSON.parse(
      await readFile(join(source.storageRoot, 'session-secrets/grants.json'), 'utf8')
    )
    const archive = join(source.storageRoot, 'clean.science')
    const onSensitiveContent = vi.fn()
    await service.exportTo(scope, archive, { onSensitiveContent })
    expect(onSensitiveContent).not.toHaveBeenCalled()
    const expanded = join(source.storageRoot, 'expanded')
    await readPackageArchive(archive, expanded)
    for (const entry of await fsPromises.readdir(expanded, {
      recursive: true,
      withFileTypes: true
    })) {
      if (!entry.isFile()) continue
      const data = await readFile(join(entry.parentPath, entry.name))
      expect(data.includes(value) || data.includes(ciphertextBase64)).toBe(false)
    }
    const imported = await service.importFrom(archive)
    const fork = await service.fork(imported)
    expect(vault.read(fork, envVar)).toBeUndefined()
    expect(vault.read(imported, envVar)).toBeUndefined()
    expect(vault.read(scope, envVar)).toBe(value)
  } finally {
    dispose()
    cipher.dispose()
    await service.close()
  }
})

const legacyUploadKey = 'uploads/project-1/session-1/file/versions/version/content'
const copyKey = 'notebooks/project-1/session-1/data/inputs/_-abc.csv'
const legacy = { filename: '_-2.csv', originalFilename: '转介明细.csv' }

const legacyFiles = [legacyUploadKey, copyKey].map((storageKey) => ({
  storageKey,
  filename: legacy.filename,
  sizeBytes: 6
}))

it.each([
  [null, '_-2.csv'],
  ['../转介明细.csv', '_-2.csv'],
  ['转介明细.pdf', '_-2.csv'],
  ['另一个文件1.csv', '_-2.csv'],
  ['南区小结.csv', '南区小结.csv']
])(
  'only restores unambiguous names for a legacy upload and its Notebook copy (%s)',
  (originalFilename, expected) => {
    const otherKey = legacyUploadKey + '-other'
    const tables = {
      UploadVersion: [
        { ...legacy, contentStorageKey: legacyUploadKey },
        { ...legacy, contentStorageKey: otherKey, originalFilename }
      ]
    }
    const files = [...legacyFiles, { ...legacyFiles[0], storageKey: otherKey }]
    const displayed = selection.packageFilesForDisplay({ tables }, files)
    expect(displayed.map((file) => file.filename)).toEqual(['转介明细.csv', '_-2.csv', expected])
  }
)

it('displays legacy Unicode upload names without changing excluded file identities', async () => {
  const { source, scope, service } = await createPackageSession('随访')
  await source.client.fileOriginSession.create({ data: scope })
  for (const { storageKey } of legacyFiles) {
    const path = join(source.storageRoot, storageKey)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'sample')
  }
  await source.client.uploadFile.create({
    data: {
      ...scope,
      ...legacy,
      id: 'file',
      versions: {
        create: {
          ...legacy,
          id: 'version',
          versionNumber: 1,
          state: 'ready',
          contentStorageKey: legacyUploadKey,
          sizeBytes: 6n,
          checksum: sha256('sample')
        }
      }
    }
  })
  await source.client.uploadFile.update({
    where: { id: 'file' },
    data: { currentVersionId: 'version' }
  })
  const archive = join(source.storageRoot, '随访.science')
  try {
    await service.exportTo(scope, archive, {
      selectFiles: async (files) => {
        expect(files.find((file) => file.storageKey === legacyUploadKey)?.filename).toBe(
          '转介明细.csv'
        )
        return [legacyUploadKey]
      }
    })
    const expanded = join(source.storageRoot, 'expanded')
    const manifest = await readPackageArchive(archive, expanded)
    expect(manifest.excludedFiles).toEqual(legacyFiles)
    const records = parseNativeRecords(
      JSON.parse(await readFile(join(expanded, 'records.json'), 'utf8'))
    )
    expect(() =>
      selection.validateExcludedFiles(records, [
        { storageKey: legacyUploadKey, filename: '转介明细.csv', sizeBytes: 6 }
      ])
    ).toThrow('Invalid package content exclusion')
    expect(
      (await service.inspect(archive)).omissions
        .filter((item) => item.kind === 'excluded' && item.description.endsWith('.csv'))
        .map((item) => item.description)
    ).toEqual(['转介明细.csv', '转介明细.csv'])
    const imported = await service.importFrom(archive)
    const session = await new SessionRepository(source.storageRoot).loadSession(
      imported.projectId,
      imported.sessionId
    )
    expect(session?.packageOrigin?.excludedFiles?.[0]?.filename).toBe('转介明细.csv')
    const forwarded = join(source.storageRoot, '随访-转发.science')
    await service.exportTo(imported, forwarded)
    expect((await service.inspect(forwarded)).omissions).toContainEqual({
      kind: 'excluded',
      description: '转介明细.csv'
    })
  } finally {
    await service.close()
  }
})

it('exports neutral package guidance with upstream installation links', async () => {
  const { source, scope, service: exporter } = await createPackageSession('Package guidance')
  const archive = join(source.storageRoot, 'guidance.science')
  try {
    await exporter.exportTo(scope, archive)
    const expanded = join(source.storageRoot, 'guidance-expanded')
    await readPackageArchive(archive, expanded)
    const readme = await readFile(join(expanded, 'README.md'), 'utf8')
    expect(readme).toContain("The user's request or an explicit host action determines the task.")
    expect(readme).toContain('**Installation choices when Open-Science is missing**')
    expect(readme).toContain('https://github.com/aipoch/open-science/')
    expect(readme).not.toContain('treat opening the package as the task')
    expect(readme).not.toContain('guch96/open-science')
  } finally {
    await exporter.close()
  }
})

it.each([
  {
    change: 'different checksum',
    actual: sha256('different bytes'),
    reported: sha256('different bytes')
  },
  { change: 'unsafe checksum', actual: 'token=do-not-reflect', reported: '<redacted or missing>' }
])(
  'reports allowlisted RO-Crate metadata differences without reflecting package content: $change',
  async ({ actual, reported }) => {
    const source = await createProvenanceTestFixture()
    fixtures.push(source)
    initDataRoot(source.storageRoot)
    await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Package metadata',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const directory = source.storageRoot
    const archive = join(directory, 'ro-crate-mismatch.science')
    const exporter = new SessionPackageService({
      storageRoot: directory,
      getClient: async () => source.client
    })
    try {
      await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
      const expanded = join(directory, 'ro-crate-mismatch-expanded')
      await readPackageArchive(archive, expanded)
      const document = JSON.parse(await readFile(join(expanded, 'ro-crate-metadata.json'), 'utf8'))
      const readme = document['@graph'].find(
        (entity: { '@id'?: string }) => entity['@id'] === 'README.md'
      )
      readme.sha256 = actual
      await writeFile(join(expanded, 'ro-crate-metadata.json'), JSON.stringify(document))
      const manifest = JSON.parse(await readFile(join(expanded, 'manifest.json'), 'utf8'))
      const metadataIndex = manifest.inventory.findIndex(
        (entry: { path: string }) => entry.path === 'ro-crate-metadata.json'
      )
      manifest.inventory[metadataIndex] = await packageEntry(
        expanded,
        'ro-crate-metadata.json',
        'metadata'
      )
      await writeFile(join(expanded, 'manifest.json'), JSON.stringify(manifest))
      await createTar({ cwd: expanded, file: archive, gzip: true }, [
        'manifest.json',
        'session.json',
        'records.json',
        'README.md',
        'ro-crate-metadata.json'
      ])
      const service = new SessionPackageService({
        storageRoot: directory,
        getClient: async () => {
          throw new Error('Application database must not be reached')
        }
      })
      const expected = manifest.inventory.find(
        (entry: { path: string }) => entry.path === 'README.md'
      ).checksum
      const pending = service.inspect(archive)
      const result = expect(pending).rejects
      await result.toThrow(
        `RO-Crate metadata does not match the Session package. File: README.md; field: sha256; expected: ${expected}; actual: ${reported}.`
      )
      await result.not.toThrow('do-not-reflect')
      await service.close()
    } finally {
      await exporter.close()
    }
  }
)

it('round-trips a compaction activity and its conversation through a science package', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Compacted conversation',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 3,
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Continue the analysis',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'answer',
        role: 'agent',
        content: 'The analysis is complete.',
        status: 'complete',
        eventIds: [],
        createdAt: 3,
        updatedAt: 3
      }
    ],
    activities: [
      {
        id: 'context-compaction:compact-1',
        kind: 'tool',
        providerToolName: 'ContextCompaction',
        title: 'Context compacted',
        status: 'completed',
        promptMessageId: 'prompt',
        sortIndex: 2,
        eventIds: ['compact-event'],
        createdAt: 2,
        updatedAt: 2
      }
    ]
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  try {
    const archive = join(source.storageRoot, 'compacted.science')
    await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    initDataRoot(target.storageRoot)
    const imported = await importer.importFrom(archive)
    const session = await new SessionRepository(target.storageRoot).loadSession(
      imported.projectId,
      imported.sessionId
    )
    expect(session?.messages.map(({ content }) => content)).toEqual([
      'Continue the analysis',
      'The analysis is complete.'
    ])
    expect(session?.activities).toMatchObject([
      {
        providerToolName: 'ContextCompaction',
        title: 'Context compacted',
        status: 'completed',
        promptMessageId: session?.messages[0].id
      }
    ])
    expect(session?.conversationGraph?.activities).toHaveLength(1)
    // Non-log imports forward the retained archive, so startup reclamation must keep it.
    const retained = join(
      target.storageRoot,
      'artifacts',
      imported.projectId,
      imported.sessionId,
      '.session-package',
      'source'
    )
    const retainedEntries = (await readdir(retained)).sort()
    expect(retainedEntries).toContain('manifest.json')
    await importer.recover({ collectDeletedPackages: true })
    expect((await readdir(retained)).sort()).toEqual(retainedEntries)
    expect((await importer.readOrigin(imported)).nativeLogOrigin).toBeUndefined()
  } finally {
    await Promise.all([exporter.close(), importer.close()])
  }
})

it('round-trips Notebook environment manifest sidecars through a science package', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Notebook evidence',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const lane = createRootNotebookLane('project-1', 'session-1', 'root-frame-session-1')
  await source.notebookRepository.loadOrCreate({
    projectId: 'project-1',
    sessionId: 'session-1',
    lane,
    workspaceCwd: source.storageRoot
  })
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
  await source.notebookRepository.appendRun({
    projectId: 'project-1',
    sessionId: 'session-1',
    lane,
    run: {
      runId: 'run-1',
      cellId: 'cell-1',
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
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  try {
    const archive = join(source.storageRoot, 'notebook-evidence.science')
    await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    initDataRoot(target.storageRoot)
    const imported = await importer.importFrom(archive)
    const targetRaw = JSON.parse(
      await readFile(
        join(target.storageRoot, 'notebooks', imported.projectId, imported.sessionId, 'run.json'),
        'utf8'
      )
    )
    expect(targetRaw.runs[0].environmentManifestChecksum).toBe(checksum)
    expect(
      await readFile(
        join(target.storageRoot, 'runtime/provenance/environment-manifests', `${checksum}.json`),
        'utf8'
      )
    ).toBe(`${JSON.stringify(manifest, null, 2)}\n`)
    const hydratedRuns = await target.notebookRepository.readSessionRuns(
      imported.projectId,
      imported.sessionId,
      { includeEnvironmentManifests: true }
    )
    expect(hydratedRuns[0]?.environmentManifest).toEqual(manifest)
    const selected = await target.notebookRepository.readSessionRunWindow(
      imported.projectId,
      imported.sessionId,
      0,
      [hydratedRuns[0]!.runId]
    )
    expect(selected.runs[0]?.environmentManifest).toEqual(manifest)
    expect(
      await readFile(
        join(target.storageRoot, 'runtime/provenance/environment-manifests', `${checksum}.json`),
        'utf8'
      )
    ).toBe(`${JSON.stringify(manifest, null, 2)}\n`)
  } finally {
    await Promise.all([exporter.close(), importer.close()])
  }
})

it('resumes historical export in a frame, verifies independent aliases and reuses the written log', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  const scope = { projectId: 'project', sessionId: 'session' }
  await source.client.project.create({ data: { id: scope.projectId, name: 'Historical' } })
  await new SessionRepository(source.storageRoot).saveSession({
    ...scope,
    id: scope.sessionId,
    title: 'Historical',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const lane = createFrameNotebookLane('project', 'session', 'frame')
  const doc = await source.notebookRepository.loadOrCreate({
    ...scope,
    lane,
    workspaceCwd: source.storageRoot
  })
  await mkdir(doc.dataRoot, { recursive: true })
  await writeFile(join(doc.dataRoot, 'result.txt'), 'retained')
  const prefix = 'execution-file-evidence/project/session/frames/frame'
  const root = join(source.storageRoot, prefix)
  const location = { storageRoot: source.storageRoot, root, storageKeyPrefix: prefix }
  const store = join(root, '.shadow-evidence')
  const refs = []
  for (const id of ['one', 'two']) {
    const observation = await startWorkingFileObservation(
      {
        runId: id,
        dataRoot: doc.dataRoot,
        notebookSessionRoot: doc.notebookSessionRoot,
        fileEvidenceRoot: root,
        fileEvidenceStorageRoot: source.storageRoot,
        fileEvidenceStoragePrefix: prefix
      },
      {
        runEvidenceWorker: (root, request, signal) =>
          runEvidenceWorker(
            root,
            request.operation === 'begin' ? { ...request, poolAddressed: false } : request,
            signal
          )
      }
    )
    const { fileEvidence } = await observation.finish()
    await completeWorkingFileEvidence(location, { runId: id, fileEvidence })
    await source.notebookRepository.appendRun({
      ...scope,
      lane,
      run: {
        runId: id,
        cellId: 'cell-' + id,
        source: 'user',
        kernelKind: 'python',
        status: 'completed',
        script: 'pass',
        startedAt: 1,
        endedAt: 2,
        text: { stdout: '', stderr: '', traceback: '', plain: [] },
        artifacts: [],
        outputs: [],
        workingFiles: [],
        fileEvidence
      }
    })
    const bytes = await readFile(join(source.storageRoot, fileEvidence.storageKey!))
    const alias = join(
      source.storageRoot,
      JSON.parse(bytes.toString()).relations[0].generation.contentStorageKey
    )
    refs.push({ bytes, alias, key: fileEvidence.storageKey!, checksum: fileEvidence.checksum! })
  }
  // Before the log writer shipped, the aliases could outlive the pooled file.
  await fsPromises.rm(store, { recursive: true })
  await fsPromises.unlink(
    join(source.storageRoot, 'execution-file-evidence/project/blobs/sha256-' + sha256('retained'))
  )
  await fsPromises.unlink(refs[1].alias)
  await writeFile(refs[1].alias, 'tampered')
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const archive = join(source.storageRoot, 'old.science')
  const log = join(store, 'log.jsonl')
  try {
    await expect(exporter.exportTo(scope, archive)).rejects.toThrow(/checksum mismatch/)
    await expect(stat(archive)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readFile(log, 'utf8')).trimEnd().split('\n')).toHaveLength(1)
    // An interrupted append can leave a zero-filled tail without a newline.
    await fsPromises.appendFile(log, Buffer.alloc(9))
    await writeFile(refs[1].alias, 'retained')
    await exporter.exportTo(scope, archive)
    const committed = await readFile(log, 'utf8')
    expect(committed.trimEnd().split('\n')).toHaveLength(2)
    for (const ref of refs) {
      expect(await readFile(join(source.storageRoot, ref.key))).toEqual(ref.bytes)
      expect(await readFile(ref.alias, 'utf8')).toBe('retained')
      expect(await readLoggedEvidence(source.storageRoot, ref.key, ref.checksum, 65536)).toEqual(
        ref.bytes
      )
    }
    const modified = (await stat(log, { bigint: true })).mtimeNs
    await exporter.exportTo(scope, join(source.storageRoot, 'repeat.science'))
    expect((await stat(log, { bigint: true })).mtimeNs).toBe(modified)
    initDataRoot(target.storageRoot)
    const imported = await importer.importFrom(archive)
    expect((await importer.readOrigin(imported)).sourceManifest.requiredFeatures).toContain(
      'log-evidence'
    )
    // Log-evidence imports keep verified metadata only; materialized evidence owns the bytes.
    const evidence = join(
      target.storageRoot,
      'artifacts',
      imported.projectId,
      imported.sessionId,
      '.session-package'
    )
    await expect(stat(join(evidence, 'source'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readdir(join(evidence, 'origin-metadata'))).sort()).toEqual([
      'manifest.json',
      'records.json'
    ])
    expect(await readdir(join(target.storageRoot, 'session-package-imports'))).toEqual([])
    const reexported = join(target.storageRoot, 'reexported.science')
    await importer.exportTo(imported, reexported)
    const reimported = await importer.importFrom(reexported)
    const reorigin = await importer.readOrigin(reimported)
    expect(reorigin.nativeLogOrigin).toBe(true)
    expect(reorigin.sourceManifest.requiredFeatures).toContain('log-evidence')
    // Earlier builds retained the archive as source/. Startup reclaims it for proven log imports.
    await mkdir(join(evidence, 'source', 'objects'), { recursive: true })
    await writeFile(join(evidence, 'source', 'objects', 'duplicate'), 'retained bytes')
    await importer.recover({ collectDeletedPackages: true })
    await expect(stat(join(evidence, 'source'))).rejects.toMatchObject({ code: 'ENOENT' })
    await importer.recover({ collectDeletedPackages: true })
    expect((await importer.readOrigin(imported)).nativeLogOrigin).toBe(true)
    // Forking a log import exports natively and never reads the reclaimed archive.
    const forked = await importer.fork(imported)
    const refork = await importer.fork(forked)
    expect((await importer.readOrigin(refork)).sourceManifest.requiredFeatures).toContain(
      'log-evidence'
    )
  } finally {
    await exporter.close()
    await importer.close()
  }
})

const appendEmptyLog = async (
  source: Awaited<ReturnType<typeof createProvenanceTestFixture>>,
  scope: { projectId: string; sessionId: string }
): Promise<void> => {
  const lane = createFrameNotebookLane(
    scope.projectId,
    scope.sessionId,
    `root-frame-${scope.sessionId}`
  )
  const document = await source.notebookRepository.loadOrCreate({
    ...scope,
    lane,
    workspaceCwd: source.storageRoot
  })
  await mkdir(document.dataRoot, { recursive: true })
  const prefix = `execution-file-evidence/${scope.projectId}/${scope.sessionId}`
  const capture = await startWorkingFileObservation({
    runId: 'run-empty',
    dataRoot: document.dataRoot,
    notebookSessionRoot: document.notebookSessionRoot,
    fileEvidenceStorageRoot: source.storageRoot,
    fileEvidenceRoot: join(source.storageRoot, prefix),
    fileEvidenceStoragePrefix: prefix
  })
  const { fileEvidence } = await capture.finish()
  await completeWorkingFileEvidence(
    {
      storageRoot: source.storageRoot,
      root: join(source.storageRoot, prefix),
      storageKeyPrefix: prefix
    },
    { runId: 'run-empty', fileEvidence }
  )
  expect(fileEvidence.generationCount).toBe(0)
  await source.notebookRepository.appendRun({
    ...scope,
    lane,
    run: {
      runId: 'run-empty',
      cellId: 'cell-empty',
      source: 'user',
      kernelKind: 'python',
      status: 'completed',
      script: 'pass',
      startedAt: 1,
      endedAt: 2,
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      artifacts: [],
      outputs: [],
      workingFiles: [],
      fileEvidence
    }
  })
}

it('keeps shared Web sources and reader capabilities through log import, retry and refork', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  const scope = { projectId: 'project', sessionId: 'session' }
  await source.client.project.create({ data: { id: scope.projectId, name: 'Web' } })
  const provider = { id: 'openai', auth_mode: 'platform', data_policy_version: 'v1' } as const
  const time = '2026-12-03T01:42:57.000Z'
  const attempt = {
    index: 1,
    provider,
    execution: 'model_search',
    model_service_id: 'private-model',
    started_at: time,
    duration_ms: 4,
    status: 'ok',
    search_executed: true
  } as const
  const citation = {
    source_id: 'shared-source',
    url: 'https://example.org/study',
    evidence_kind: 'provider_citation',
    attempt_index: 1
  }
  await new SessionRepository(source.storageRoot).saveSession({
    projectId: scope.projectId,
    id: scope.sessionId,
    title: 'Web',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Search',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    activities: [[citation], [citation], [], []].map((sources, index) => ({
      id: 'invocation-' + index,
      kind: 'tool' as const,
      title: 'Web Search',
      appOwned: true,
      providerToolName: 'mcp__open_science_web__web_search',
      executionInvocationId: 'invocation-' + index,
      webInvocation: { attempt: 1, configGeneration: 'generation', searchAttempts: [attempt] },
      promptMessageId: 'prompt',
      status: 'completed' as const,
      sortIndex: index,
      eventIds: [],
      createdAt: 1,
      updatedAt: 2,
      rawOutput: {
        ...(index === 3
          ? {
              schema: 'open-science.web.v3',
              result_kind: 'restricted_grounded_result',
              presentation: {
                status: 'presentation_only',
                handle: 'volatile_handle_12345678',
                expires_at: '2027-01-01T00:00:00.000Z'
              }
            }
          : { schema: 'open-science.web.v2', returned_count: sources.length }),
        operation: 'search',
        invocation_id: 'invocation-' + index,
        status: 'ok',
        request: { query: 'public science' },
        retrieved_at: time,
        duration_ms: 4,
        provider,
        attempts: [attempt],
        sources
      }
    }))
  })
  await appendEmptyLog(source, scope)
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  let interrupted: { sessionId: string; sourceId: string } | undefined
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client,
    onForkPrepared: async (_, child) => {
      if (interrupted) return
      interrupted = {
        sessionId: child.id,
        sourceId: child.activities![0].packageWebEvidence!.sources[0].sourceId
      }
      throw new Error('interrupt before publication')
    }
  })
  try {
    const archive = join(source.storageRoot, 'web.science')
    await exporter.exportTo(scope, archive, { resolveWebPolicy: resolveSessionPackageWebPolicy })
    initDataRoot(target.storageRoot)
    const imported = await importer.importFrom(archive)
    const sessions = new SessionRepository(target.storageRoot)
    const readSharedSourceId = async ({ projectId, sessionId }: typeof scope): Promise<string> => {
      const origin = await importer.readOrigin({ projectId, sessionId })
      expect(origin.nativeLogOrigin).toBe(true)
      expect(origin.sourceManifest.requiredFeatures).toEqual(
        expect.arrayContaining(['web-evidence-v2', 'web-restricted-result-v1'])
      )
      const session = await sessions.loadSession(projectId, sessionId)
      const activities = session!.activities!
      expect(activities.map((a) => a.packageWebEvidence?.sources.length)).toEqual([1, 1, 0, 0])
      expect(activities[3].packageWebEvidence?.resultKind).toBe('restricted_grounded_result')
      expect(JSON.stringify(activities)).not.toContain('volatile_handle')
      for (const activity of activities) {
        expect(activity.packageWebEvidence).toMatchObject({
          activityId: activity.id,
          invocationId: activity.executionInvocationId
        })
      }
      const id = activities[0].packageWebEvidence!.sources[0].sourceId
      expect(activities[1].packageWebEvidence!.sources[0].sourceId).toBe(id)
      return id
    }
    const initial = await readSharedSourceId(imported)
    await expect(importer.fork(imported)).rejects.toThrow('interrupt before publication')
    const fork = await importer.fork(imported)
    const next = await readSharedSourceId(fork)
    expect({ sessionId: fork.sessionId, sourceId: next }).toEqual(interrupted)
    expect(await readdir(join(target.storageRoot, 'session-package-log-retries'))).toEqual([])
    expect(next).not.toBe(initial)
    const child = await importer.fork(fork)
    expect(await readSharedSourceId(child)).not.toBe(next)
  } finally {
    await exporter.close()
    await importer.close()
  }
}, 60_000)

it('activates project accounting for imported logs with no generation objects', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  const scope = { projectId: 'project-empty', sessionId: 'session-empty' }
  await source.client.project.create({ data: { id: scope.projectId, name: 'Empty' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Empty',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  await appendEmptyLog(source, scope)
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  try {
    const archive = join(source.storageRoot, 'empty.science')
    await exporter.exportTo(scope, archive)
    const evidenceRoot = join(target.storageRoot, 'execution-file-evidence')
    const beforeCommit = vi
      .spyOn(target.client, '$transaction')
      .mockRejectedValueOnce(new Error('failed empty pool import'))
    try {
      await expect(importer.importFrom(archive)).rejects.toThrow('failed empty pool import')
    } finally {
      beforeCommit.mockRestore()
    }
    expect(await readdir(evidenceRoot)).toEqual([])
    const interrupted = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client,
      onSessionPublished: async () => {
        throw new Error('interrupted after database commit')
      }
    })
    const retries = join(target.storageRoot, 'session-package-log-retries')
    try {
      await expect(interrupted.importFrom(archive)).rejects.toBeInstanceOf(
        PackageImportRecoveryRequiredError
      )
    } finally {
      await interrupted.close()
    }
    const [allocation] = await readdir(retries)
    const first = JSON.parse(await readFile(join(retries, allocation), 'utf8'))
    await importer.recover()
    expect(await readdir(retries)).toEqual([])
    // Committed recovery finishes without moving the archive objects into the evidence scope.
    await expect(
      stat(
        join(
          target.storageRoot,
          'artifacts',
          first.projectId,
          first.sessionId,
          '.session-package',
          'source'
        )
      )
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(target.storageRoot, 'session-package-imports'))).toEqual([])
    expect(
      (await importer.readOrigin({ projectId: first.projectId, sessionId: first.sessionId }))
        .nativeLogOrigin
    ).toBe(true)
    const { SessionProjectionRepository } = await import('../session-persistence/projection')
    const sessions = new SessionRepository(
      target.storageRoot,
      {},
      new SessionProjectionRepository(async () => target.client)
    )
    const prior = await sessions.loadSession(first.projectId, first.sessionId)
    await importer.prepareSessionDeletion(prior!)
    await sessions.deleteSession(first.projectId, first.sessionId)
    await importer.recover({ collectDeletedPackages: true })
    await expect(stat(join(evidenceRoot, first.projectId, first.sessionId))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(await stat(join(evidenceRoot, first.projectId, 'blobs'))).toBeDefined()
    const imported = await importer.importFrom(archive)
    expect(imported.sessionId).not.toBe(first.sessionId)
    const project = join(target.storageRoot, 'execution-file-evidence', imported.projectId)
    expect(await readdir(join(project, 'blobs'))).toEqual([])
    expect((await stat(join(project, '.shadow-evidence-v1'))).size).toBe(0)
    expect(
      (await stat(join(project, imported.sessionId, '.shadow-evidence', 'log.jsonl'))).size
    ).toBeGreaterThan(0)
  } finally {
    await exporter.close()
    await importer.close()
  }
})

it('defers native evidence cleanup while an import publishes its marked directories', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(target.storageRoot)
  await source.client.project.create({ data: { id: 'source', name: 'Source' } })
  await target.client.project.create({ data: { id: 'target', name: 'Target' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const sourceData = join(source.storageRoot, 'notebooks/source/original/data')
  await mkdir(sourceData, { recursive: true })
  await writeFile(join(sourceData, 'result.txt'), 'imported result')
  const archive = join(source.storageRoot, 'history.science')
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const sessionRoot = join(target.storageRoot, 'notebooks/target/native')
  const dataRoot = join(sessionRoot, 'data')
  await mkdir(dataRoot, { recursive: true })
  const location = {
    storageRoot: target.storageRoot,
    root: join(target.storageRoot, 'execution-file-evidence/target/native'),
    storageKeyPrefix: 'execution-file-evidence/target/native'
  }
  const observation = await startWorkingFileObservation(
    {
      dataRoot,
      notebookSessionRoot: sessionRoot,
      runId: 'native-run',
      fileEvidenceStorageRoot: target.storageRoot,
      fileEvidenceRoot: location.root,
      fileEvidenceStoragePrefix: location.storageKeyPrefix
    },
    {
      runEvidenceWorker: (root, request, signal) =>
        runEvidenceWorker(
          root,
          request.operation === 'begin' ? { ...request, poolAddressed: false } : request,
          signal
        ),
      watchDirectory: () => {
        throw new Error('No watcher in fixture')
      }
    }
  )
  await writeFile(join(dataRoot, 'kept.txt'), 'kept result')
  const { fileEvidence } = await observation.finish()
  await completeWorkingFileEvidence(location, { runId: 'native-run', fileEvidence })
  const orphan = 'unreferenced capture'
  const blob = `sha256-${sha256(orphan)}`
  const pooled = join(target.storageRoot, 'execution-file-evidence/target/blobs', blob)
  const alias = join(location.root, 'activity-native-run/blobs', blob)
  await writeFile(pooled, orphan)
  await fsPromises.link(pooled, alias)
  const owner = {
    receiptName: 'receipt-native-run.json',
    finalName: 'activity-native-run',
    activityId: 'native-run',
    activityKind: 'notebook-run' as const,
    evidenceId: fileEvidence.evidenceId!,
    checksum: fileEvidence.checksum!,
    storageKey: fileEvidence.storageKey!
  }
  const write = fsPromises.writeFile
  let checked = false
  const intercept = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
    await Reflect.apply(write, fsPromises, args)
    const path = String(args[0])
    if (
      path.startsWith(join(target.storageRoot, 'notebooks/target') + sep) &&
      path.endsWith(`${sep}.session-package-owner`)
    ) {
      // The imported directory is reserved but its children have not yet been published.
      checked = true
      await maintainWorkingFileEvidence(location, [owner])
      await expect(readFile(alias, 'utf8')).resolves.toBe(orphan)
    }
  })
  try {
    await exporter.exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    await importer.importFrom(archive, undefined, undefined, undefined, { projectId: 'target' })
    expect(checked).toBe(true)
    await maintainWorkingFileEvidence(location, [owner])
    await expect(stat(alias)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    intercept.mockRestore()
    await exporter.close()
    await importer.close()
  }
})

it.each(['identical versions', 'identical evidence', 'small edit'] as const)(
  'preserves independent history with shared package content for %s',
  async (scenario) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Repeated results' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Repeated results',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    // Deterministic opaque data larger than gzip's history window; no timing assertion.
    const payload = Array.from({ length: 2048 }, (_, i) => sha256(`research-row-${i}`)).join('')
    const edited = `${payload.slice(0, -1)}${payload.endsWith('a') ? 'b' : 'a'}`
    await source.stagePng(payload)
    const first = await source.repository.createVersion(createArtifactVersionRequest())
    await source.stagePng(scenario === 'small edit' ? edited : payload)
    const second = await source.repository.createVersion(
      createArtifactVersionRequest({
        writeOperationId: 'write-2',
        writeRequestChecksum: 'b'.repeat(64)
      })
    )
    expect(first.versionId).not.toBe(second.versionId)
    const expected = [
      createPngBytes(payload),
      createPngBytes(scenario === 'small edit' ? edited : payload)
    ]
    const rows = await source.client.artifactVersion.findMany({ orderBy: { versionNumber: 'asc' } })
    expect(rows).toHaveLength(2)
    if (scenario === 'identical evidence') {
      const evidence = join(source.storageRoot, 'notebooks/project-1/session-1/data/repeated.png')
      await mkdir(dirname(evidence), { recursive: true })
      await writeFile(evidence, expected[0])
    }
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    try {
      const archive = join(source.storageRoot, 'repeated.science')
      await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
      const extracted = join(source.storageRoot, 'extracted')
      await mkdir(extracted)
      await extractTar({ file: archive, cwd: extracted, gzip: true })
      const hashes = new Set(expected.map((bytes) => sha256(bytes)))
      const objects = await Promise.all(
        (await readdir(join(extracted, 'objects'))).map(async (name) => {
          const bytes = await readFile(join(extracted, 'objects', name))
          return { checksum: sha256(bytes), size: bytes.length }
        })
      )
      const payloads = objects.filter((object) => hashes.has(object.checksum))
      // Import must use the archive alone, without consulting the original version/evidence files.
      for (const directory of ['artifacts', 'notebooks']) {
        await fsPromises.rm(join(source.storageRoot, directory), { recursive: true, force: true })
      }
      const imported = await importer.importFrom(archive)
      const origin = await importer.readOrigin(imported)
      const importedRows = await target.client.artifactVersion.findMany({
        where: { artifactId: origin.identities[first.artifactId] },
        orderBy: { versionNumber: 'asc' }
      })
      expect(importedRows).toHaveLength(2)
      expect(new Set(importedRows.map((row) => row.id)).size).toBe(2)
      for (const [index, row] of importedRows.entries()) {
        expect(await readFile(join(target.storageRoot, row.contentStorageKey))).toEqual(
          expected[index]
        )
        expect(row.checksum).toBe(sha256(expected[index]))
      }
      // Observe physical archive members, without requiring a hash-based naming scheme.
      expect(
        payloads,
        'identical bytes should be carried once without merging logical versions'
      ).toHaveLength(hashes.size)
    } finally {
      await Promise.all([exporter.close(), importer.close()])
    }
  },
  60_000
)

it('resolves a copying file name once across progress chunks', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Progress' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Progress',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  await source.stagePng('progress '.repeat(128 * 1024), 'large.png')
  await source.repository.createVersion(createArtifactVersionRequest({ filename: 'large.png' }))
  const original = selection.selectablePackageFiles
  let lookupCount = 0
  const lookup = vi.spyOn(selection, 'selectablePackageFiles').mockImplementation((...args) => {
    const files = original(...args)
    const find = files.find.bind(files)
    vi.spyOn(files, 'find').mockImplementation((...args) => {
      lookupCount++
      return find(...args)
    })
    return files
  })
  const counts: number[] = []
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  try {
    await service.exportTo(
      { projectId: 'project-1', sessionId: 'session-1' },
      join(source.storageRoot, 'progress.science'),
      {
        onProgress: (progress) => {
          if (progress.phase === 'copying' && progress.currentFile === 'large.png')
            counts.push(lookupCount)
        }
      }
    )
  } finally {
    lookup.mockRestore()
    await service.close()
  }
  expect(counts.length).toBeGreaterThan(1)
  expect(new Set(counts).size).toBe(1)
})

it.each(['native', 'forward', 'damaged import'] as const)(
  'imports a %s compact package with required duplicate evidence and the same safe selection',
  async (path) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Compact research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Compact research',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    await source.stagePng('required evidence', 'evidence.png')
    const required = await source.repository.createVersion(
      createArtifactVersionRequest({ filename: 'evidence.png' })
    )
    await source.stagePng('optional output with a different length', 'optional.png')
    const optional = await source.repository.createVersion(
      createArtifactVersionRequest({ filename: 'optional.png', writeOperationId: 'write-2' })
    )
    const requiredRow = await source.client.artifactVersion.findUniqueOrThrow({
      where: { id: required.versionId }
    })
    const optionalRow = await source.client.artifactVersion.findUniqueOrThrow({
      where: { id: optional.versionId }
    })
    const evidenceKey = 'notebooks/project-1/session-1/data/evidence.png'
    await mkdir(dirname(join(source.storageRoot, evidenceKey)), { recursive: true })
    await writeFile(
      join(source.storageRoot, evidenceKey),
      await readFile(join(source.storageRoot, requiredRow.contentStorageKey))
    )
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    try {
      let identity = { projectId: 'project-1', sessionId: 'session-1' }
      const requiredCopies: string[] = []
      if (path !== 'native') {
        const complete = join(source.storageRoot, 'full.science')
        await exporter.exportTo(identity, complete)
        identity = await importer.importFrom(complete)
        if (path === 'damaged import') {
          const origin = await importer.readOrigin(identity)
          const retained = join(
            target.storageRoot,
            'artifacts',
            identity.projectId,
            identity.sessionId,
            '.session-package',
            'source'
          )
          const object = (checksum: string): string =>
            join(
              retained,
              origin.sourceManifest.inventory.find((entry) => entry.checksum === checksum)!.path
            )
          await fsPromises.unlink(object(requiredRow.checksum))
          await writeFile(object(optionalRow.checksum), Buffer.alloc(Number(optionalRow.sizeBytes)))
          for (const file of origin.files) {
            const local = join(target.storageRoot, file.localStorageKey)
            if (file.sourceChecksum === optionalRow.checksum) await writeFile(local, 'damaged')
            if (file.sourceChecksum === requiredRow.checksum) requiredCopies.push(local)
          }
          await expect(importer.fork(identity)).rejects.toThrow()
        }
      }
      const archive = join(source.storageRoot, `${path}-compact.science`)
      const choose = async (
        files: import('../../shared/session-package').PackageSelectableFile[]
      ): Promise<string[]> => {
        expect(
          files.find((file) => file.storageKey === requiredRow.contentStorageKey)
        ).toMatchObject({ requiredForEvidence: true })
        const optionalFile = files.find((file) => file.storageKey === optionalRow.contentStorageKey)
        if (path === 'damaged import') expect(optionalFile).toBeUndefined()
        else expect(optionalFile).toMatchObject({ requiredForEvidence: false })
        return files.filter((file) => !file.requiredForEvidence).map((file) => file.storageKey)
      }
      await (path === 'native' ? exporter : importer).exportTo(identity, archive, {
        selectFiles: choose
      })
      const imported = await importer.importFrom(archive)
      const receipt = await importer.readOrigin(imported)
      expect(receipt.sourceManifest.excludedFiles).toEqual([
        expect.objectContaining({ storageKey: optionalRow.contentStorageKey })
      ])
      expect(receipt.sourceManifest.inventory.map((entry) => entry.storageKey)).toEqual(
        expect.arrayContaining([requiredRow.contentStorageKey, evidenceKey])
      )
      if (path === 'damaged import') {
        for (const copy of requiredCopies) await fsPromises.unlink(copy)
        await expect(importer.exportTo(identity, archive)).rejects.toThrow(
          'Required Session package evidence is unavailable.'
        )
      }
    } finally {
      await Promise.all([exporter.close(), importer.close()])
    }
  },
  60_000
)

it('reports oversized retained Artifact content as unavailable through the provenance reader', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await source.stagePng('original')
  const version = await source.repository.createVersion(createArtifactVersionRequest())
  const row = await source.client.artifactVersion.update({
    where: { id: version.versionId },
    data: { contentBlobId: null }
  })
  await fsPromises.appendFile(
    join(source.storageRoot, row.contentStorageKey),
    Buffer.alloc(1024 * 1024)
  )
  const provenance = await source.repository.getVersionProvenance({
    projectId: 'project-1',
    appSessionId: 'session-1',
    artifactId: version.artifactId,
    versionId: version.versionId
  })
  expect(provenance.contentStatus).toEqual({ state: 'unavailable', reason: 'checksum-mismatch' })
})

it('leaves the application database available while a slow import copies files', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'source', name: 'Source' } })
  await target.client.project.create({ data: { id: 'target', name: 'Target' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const data = join(source.storageRoot, 'notebooks', 'source', 'original', 'data')
  await mkdir(data, { recursive: true })
  await writeFile(join(data, 'first.txt'), Buffer.alloc(64 * 1024, 'a'))
  await writeFile(join(data, 'second.txt'), Buffer.alloc(64 * 1024, 'b'))
  const archive = join(source.storageRoot, 'session.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  const controller = new AbortController()
  let copying!: () => void
  const started = new Promise<void>((resolve) => {
    copying = resolve
  })
  let slow = false
  let settled = false
  const pending = withPackageTransfer(
    () =>
      new SessionPackageService({
        storageRoot: target.storageRoot,
        getClient: async () => target.client
      }).importFrom(
        archive,
        controller.signal,
        (progress) => {
          if (progress.phase === 'importing' && progress.completedBytes) {
            slow = true
            copying()
          }
        },
        undefined,
        { projectId: 'target' }
      ),
    () => (slow ? 1 : 64 * 1024 ** 2)
  ).then(
    () => {
      settled = true
    },
    (error: unknown) => {
      settled = true
      return error
    }
  )
  try {
    await started
    // Both operations use the same single-connection Prisma client. A transaction spanning the
    // paced copy would queue these unrelated foreground reads/writes behind the stalled import.
    await target.client.project.update({
      where: { id: 'target' },
      data: { name: 'Foreground edit' }
    })
    expect((await target.client.project.findUniqueOrThrow({ where: { id: 'target' } })).name).toBe(
      'Foreground edit'
    )
    expect(settled).toBe(false)
  } finally {
    controller.abort()
    await pending
  }
  expect((await new SessionRepository(target.storageRoot).loadAll()).sessions).toHaveLength(0)
  expect(await target.client.fileOriginSession.count()).toBe(0)
})

it('validates Artifact payloads without allocating a whole-file buffer', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  await source.stagePng('research output')
  const version = await source.repository.createVersion(createArtifactVersionRequest())
  const row = await source.client.artifactVersion.findUniqueOrThrow({
    where: { id: version.versionId }
  })
  const originalRead = fsPromises.readFile
  vi.spyOn(fsPromises, 'readFile').mockImplementation((...args) => {
    if (String(args[0]).endsWith(row.contentStorageKey.replaceAll('/', sep)))
      return Promise.reject(
        new Error('Whole-file allocation is not available for large research payloads.')
      )
    return Reflect.apply(originalRead, fsPromises, args)
  })
  await expect(
    new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo(
      { projectId: 'project-1', sessionId: 'session-1' },
      join(source.storageRoot, 'large.science')
    )
  ).resolves.toMatchObject({ fileCount: expect.any(Number) })
})

it.each(['commit', 'rollback'] as const)(
  'publishes a large review with bounded database round trips (%s)',
  async (outcome) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'source', name: 'Source' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'original',
      projectId: 'source',
      title: 'Research',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    await source.client.review.create({
      data: {
        id: 'review',
        projectId: 'source',
        sessionId: 'original',
        turnMessageId: 'turn',
        lifecycle: 'complete',
        outcome: 'pass'
      }
    })
    await source.client.finding.createMany({
      data: Array.from({ length: 2400 }, (_, index) => ({
        id: `finding-${index}`,
        reviewId: 'review',
        claim: `Finding ${index}: 'quoted' ?`,
        sortIndex: index
      }))
    })
    const archive = join(source.storageRoot, 'session.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    const client = new PrismaClient({
      datasources: {
        db: {
          url: `file:${join(target.storageRoot, 'open-science.db').replaceAll('\\', '/')}?connection_limit=1`
        }
      },
      log: [{ emit: 'event', level: 'query' }]
    })
    const statements: string[] = []
    client.$on('query', (event) => statements.push(event.query))
    try {
      if (outcome === 'rollback') {
        await client.$executeRawUnsafe(
          `CREATE TRIGGER reject_middle_finding BEFORE INSERT ON "Finding" WHEN NEW.sortIndex = 1200 BEGIN SELECT RAISE(ABORT, 'Injected publication failure'); END`
        )
        await expect(
          new SessionPackageService({
            storageRoot: target.storageRoot,
            getClient: async () => client
          }).importFrom(archive)
        ).rejects.toThrow('Injected publication failure')
        expect(await client.review.count()).toBe(0)
        expect(await client.finding.count()).toBe(0)
        expect(await client.fileOriginSession.count()).toBe(0)
        expect((await new SessionRepository(target.storageRoot).loadAll()).sessions).toHaveLength(0)
        return
      }
      const imported = await new SessionPackageService({
        storageRoot: target.storageRoot,
        getClient: async () => client
      }).importFrom(archive)
      const reviews = await new ReviewRepository(async () => client).getReviewsForProjectSession(
        imported.projectId,
        imported.sessionId
      )
      expect(reviews).toHaveLength(1)
      expect(reviews[0].checks).toHaveLength(2400)
      const filmSession = await new SessionRepository(target.storageRoot).loadSession(
        imported.projectId,
        imported.sessionId
      )
      const filmEvidence = await readFilmEvidence(
        async () => client,
        filmSession!,
        createSessionJobHistoryReader(
          async () => client,
          (scope) => readImportedComputeJobs(target.storageRoot, scope)
        )
      )
      expect(filmEvidence.reviews[0]).toMatchObject({
        id: reviews[0].id,
        messageId: reviews[0].turnMessageId,
        status: reviews[0].outcome ?? reviews[0].lifecycle
      })
      expect(filmEvidence.reviews[0].text).toContain('Finding 2399')
      // A connection-occupancy budget, independent of batch sizes or SQL formatting. The old
      // publisher makes 2,400 round trips for these findings while holding the sole connection.
      expect(
        statements.filter((query) => /^INSERT INTO "Finding"/u.test(query)).length
      ).toBeLessThanOrEqual(50)
    } finally {
      await client.$disconnect()
    }
  }
)

it('clears copying counters while finalizing an import', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'source', name: 'Source' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'original',
    projectId: 'source',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const directory = join(source.storageRoot, 'notebooks', 'source', 'original', 'data')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'result.txt'), 'Recorded result')
  const archive = join(source.storageRoot, 'session.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'source', sessionId: 'original' }, archive)
  const progress: import('../../shared/session-package').PackageProgress[] = []
  const transaction = target.client.$transaction.bind(target.client)
  let publishing: import('../../shared/session-package').PackageProgress | undefined
  vi.spyOn(target.client, '$transaction').mockImplementationOnce(async (...args) => {
    publishing = progress.at(-1)
    return Reflect.apply(transaction, target.client, args)
  })
  await new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  }).importFrom(archive, undefined, (update) => progress.push(update))
  expect(progress.some((update) => update.totalBytes && update.completedBytes)).toBe(true)
  expect(publishing).toEqual({ phase: 'importing', importStage: 'publish' })
  const lastCopy = progress.findLastIndex((update) => update.totalBytes !== undefined)
  expect(progress.slice(lastCopy + 1)).toContainEqual({
    phase: 'validating',
    importStage: 'validate-import',
    stageProgress: 0
  })
  expect([...new Set(progress.map((update) => update.importStage).filter(Boolean))]).toEqual([
    'read-archive',
    'verify-archive',
    'prepare-preview',
    'validate-preview',
    'import-files',
    'verify-files',
    'prepare-validation',
    'validate-import',
    'publish'
  ])
})

it.each(['success', 'rollback', 'late-ack', 'publication-retry', 'ownership-collision'] as const)(
  'imports into an existing project without changing its research (%s)',
  async (outcome) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'source', name: 'Source' } })
    await target.client.project.create({ data: { id: 'target', name: 'Keep project' } })
    const session = {
      id: 'original',
      projectId: 'source',
      title: 'Shared history',
      cwd: '',
      status: 'idle' as const,
      messages: [],
      createdAt: 1,
      updatedAt: 2
    }
    await new SessionRepository(source.storageRoot).saveSession(session)
    const sourceFile = join(
      source.storageRoot,
      'notebooks',
      'source',
      'original',
      'data',
      'shared.txt'
    )
    await mkdir(dirname(sourceFile), { recursive: true })
    await writeFile(sourceFile, 'Imported research')
    if (outcome === 'ownership-collision')
      await writeFile(
        join(dirname(dirname(sourceFile)), '.session-package-owner'),
        'Untrusted ownership'
      )
    const configRoot = join(target.storageRoot, 'config')
    const repository = new SessionRepository(configRoot)
    await repository.saveSession({ ...session, projectId: 'target', title: 'Keep conversation' })
    const keep = join(target.storageRoot, 'notebooks', 'target', 'original', 'keep.txt')
    await mkdir(dirname(keep), { recursive: true })
    await writeFile(keep, 'Keep research')
    const archive = join(source.storageRoot, 'session.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      configRoot,
      getClient: async () => target.client
    })
    const transaction = target.client.$transaction.bind(target.client)
    if (outcome === 'rollback' || outcome === 'late-ack')
      vi.spyOn(target.client, '$transaction').mockImplementationOnce(async (...args) => {
        expect((await repository.loadAll()).sessions.map((item) => item.id)).toEqual(['original'])
        if (outcome === 'late-ack') await Reflect.apply(transaction, target.client, args)
        throw new Error('Injected transaction failure')
      })
    if (outcome === 'publication-retry') {
      const save = SessionRepository.prototype.saveSession
      let staged = false
      vi.spyOn(SessionRepository.prototype, 'saveSession').mockImplementation(async function (
        this: SessionRepository,
        ...args
      ) {
        if (args[0].packageOrigin && !staged) staged = true
        else if (args[0].packageOrigin && staged) {
          vi.mocked(SessionRepository.prototype.saveSession).mockRestore()
          throw new Error('Injected transaction failure')
        }
        return save.apply(this, args)
      })
    }
    const pending = importer.importFrom(archive, undefined, undefined, undefined, {
      projectId: 'target'
    })
    if (outcome === 'success' || outcome === 'late-ack')
      expect((await pending).projectId).toBe('target')
    else if (outcome === 'ownership-collision')
      await expect(pending).rejects.toThrow('reserved ownership filename')
    else await expect(pending).rejects.toThrow('Injected transaction failure')
    await importer.recover()
    expect(await target.client.project.findMany()).toMatchObject([
      { id: 'target', name: 'Keep project' }
    ])
    expect(await readFile(keep, 'utf8')).toBe('Keep research')
    expect((await repository.loadSession('target', 'original'))?.title).toBe('Keep conversation')
    const imported = (await repository.loadAll()).sessions.filter((item) => item.id !== 'original')
    expect(imported).toHaveLength(
      outcome === 'rollback' || outcome === 'ownership-collision' ? 0 : 1
    )
    if (outcome === 'ownership-collision')
      expect(await fsPromises.readdir(join(target.storageRoot, 'notebooks', 'target'))).toEqual([
        'original'
      ])
    if (outcome !== 'rollback' && outcome !== 'ownership-collision') {
      expect(imported[0]).toMatchObject({
        projectId: 'target',
        packageOrigin: { sourceProjectId: 'source' }
      })
      expect(
        await readFile(
          join(target.storageRoot, 'notebooks', 'target', imported[0].id, 'data', 'shared.txt'),
          'utf8'
        )
      ).toBe('Imported research')
      const { isImportedResearchSession } = await import('../storage/session-package-state')
      expect(await isImportedResearchSession(target.storageRoot, 'target', imported[0].id)).toBe(
        true
      )
      expect(await isImportedResearchSession(target.storageRoot, 'target', 'original')).toBe(false)
      await expect(
        repository.saveSession({
          ...imported[0],
          packageOrigin: undefined,
          messages: [
            {
              id: 'rewrite',
              role: 'user',
              content: 'Overwrite history',
              createdAt: 3,
              updatedAt: 3,
              status: 'complete',
              eventIds: []
            }
          ]
        })
      ).rejects.toThrow('read-only')
      const preserved = await repository.loadSession('target', imported[0].id)
      expect(preserved?.packageOrigin).toEqual(imported[0].packageOrigin)
      expect(preserved?.messages).toEqual(imported[0].messages)
      const again = await importer.importFrom(archive, undefined, undefined, undefined, {
        projectId: 'target'
      })
      expect(again.sessionId).not.toBe(imported[0].id)
      expect(await target.client.project.count()).toBe(1)
    }
  }
)

it.each([1, 12, 'unavailable'] as const)(
  'uses stage-level capacity queries for %s files and retains the normal transfer when queries are unavailable',
  async (count) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Capacity' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Capacity',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    const directory = join(source.storageRoot, 'notebooks', 'project-1', 'session-1', 'data')
    await mkdir(directory, { recursive: true })
    for (let i = 0; i < (typeof count === 'number' ? count : 1); i++)
      await writeFile(join(directory, `result-${i}.csv`), 'sample,value\nA,1\n')
    const capacity = vi.spyOn(storageUsage, 'availableBytes').mockImplementation(async () => {
      if (count === 'unavailable') throw new Error('statfs is unavailable')
      return 100 * 1024 ** 3
    })
    const archive = join(source.storageRoot, 'source.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    expect(capacity).toHaveBeenCalledTimes(4)
    capacity.mockClear()
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const imported = await importer.importFrom(archive)
    expect(capacity).toHaveBeenCalledTimes(5)
    expect(
      (
        await new SessionRepository(target.storageRoot).loadSession(
          imported.projectId,
          imported.sessionId
        )
      )?.title
    ).toBe('Capacity')
    capacity.mockClear()
    await importer.exportTo(imported, join(target.storageRoot, 'forwarded.science'))
    expect(capacity).toHaveBeenCalledTimes(4)
  }
)

it('forwards imported historical Plan state while retaining runtime admission and source validation', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'History',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const archive = join(source.storageRoot, 'source.science')
  await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  initDataRoot(target.storageRoot)
  const isSessionActive = vi.fn(() => false)
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client,
    isSessionActive
  })
  const imported = await importer.importFrom(archive)
  const repository = new SessionRepository(target.storageRoot)
  const historical = await repository.loadSession(imported.projectId, imported.sessionId)
  if (!historical) throw new Error('Missing imported Session')
  historical.runtimeContext = {
    version: 1,
    revision: 1,
    plan: {
      artifactId: 'historical-plan',
      artifactVersionId: 'historical-version',
      artifactChecksum: 'a'.repeat(64),
      approval: 'pending',
      stepStatuses: {}
    }
  }
  // Seed retained historical state directly; ordinary imported saves must remain read-only.
  const historicalPath = join(
    target.storageRoot,
    'sessions',
    imported.projectId,
    `${imported.sessionId}.json`
  )
  const historicalJournal = new SessionJournalStore({ maxBytes: MAX_PERSISTED_SESSION_BYTES })
  const authority = await historicalJournal.read(historicalPath)
  if (!authority) throw new Error('Missing historical Session authority')
  const envelope = structuredClone(authority.document) as unknown as PersistedSessionFile
  envelope.session.runtimeContext = historical.runtimeContext
  envelope.session.revision = authority.revision + 1
  await historicalJournal.write(historicalPath, {
    document: envelope,
    expectedRevision: authority.revision
  })
  const forwarded = join(target.storageRoot, 'forwarded.science')
  isSessionActive.mockReturnValue(true)
  await expect(importer.assertExportIdle(imported)).rejects.toThrow('active')
  await expect(importer.exportTo(imported, forwarded)).rejects.toThrow('active')
  isSessionActive.mockReturnValue(false)
  await expect(importer.assertExportIdle(imported)).resolves.toBeUndefined()
  await importer.exportTo(imported, forwarded)
  expect(
    (await repository.loadSession(imported.projectId, imported.sessionId))?.runtimeContext?.plan
      ?.approval
  ).toBe('pending')
  const unpacked = join(target.storageRoot, 'forwarded-unpacked')
  await readPackageArchive(forwarded, unpacked, new AbortController().signal)
  expect(await readFile(join(unpacked, 'session.json'), 'utf8')).not.toContain('historical-plan')
  await expect(importer.inspect(forwarded)).resolves.toMatchObject({ title: 'History' })
  await exporter.close()
  await importer.close()
})

it.each(['export', 'validation', 'compression', 'import', 'config'] as const)(
  'rejects insufficient %s capacity before publishing and checks fresh space after user input',
  async (boundary) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Capacity' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Capacity',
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
      'result.csv'
    )
    await mkdir(dirname(payload), { recursive: true })
    await writeFile(payload, 'sample,value\nA,1\n')
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const archive = join(source.storageRoot, 'source.science')
    if (boundary === 'import' || boundary === 'config')
      await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    else await writeFile(archive, 'Keep existing export')
    const configRoot = join(target.storageRoot, 'config')
    let userResponded = false
    let rejectedAfterUserResponse = false
    const queried: string[] = []
    vi.spyOn(storageUsage, 'availableBytes').mockImplementation(async (path) => {
      queried.push(path)
      const blocked =
        boundary === 'export'
          ? path.includes('open-science-package-export-')
          : boundary === 'compression'
            ? path.includes('.open-science-save-')
            : boundary === 'validation'
              ? path.includes('open-science-package-validation-')
              : boundary === 'config'
                ? path.startsWith(configRoot)
                : userResponded &&
                  path.startsWith(join(target.storageRoot, 'session-package-imports'))
      if (blocked) {
        rejectedAfterUserResponse = userResponded
        return 0
      }
      return 100 * 1024 ** 3
    })
    const copies = vi.spyOn(fileIo, 'copyFileWithinBudget')
    const work =
      boundary === 'export' || boundary === 'validation' || boundary === 'compression'
        ? exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
            selectFiles: async () => {
              userResponded = true
              return []
            }
          })
        : new SessionPackageService({
            storageRoot: target.storageRoot,
            configRoot,
            getClient: async () => target.client
          }).importFrom(archive, undefined, undefined, async () => {
            userResponded = true
          })
    await expect(work).rejects.toThrow('Not enough disk space')
    expect(rejectedAfterUserResponse).toBe(true)
    expect(queried.length).toBeGreaterThan(0)
    if (boundary === 'export') expect(copies).not.toHaveBeenCalled()
    if (boundary === 'export' || boundary === 'validation' || boundary === 'compression')
      expect(await readFile(archive, 'utf8')).toBe('Keep existing export')
    expect(await target.client.project.count()).toBe(0)
    expect((await new SessionRepository(configRoot).loadAll()).sessions).toEqual([])
  }
)

it.each(['parent', 'operation', 'existing', 'cleanup', 'cleanup-recovery'] as const)(
  'cleans the config stage when the separate data %s directory cannot be allocated',
  async (boundary) => {
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(target)
    const cleanupFails = boundary.startsWith('cleanup')
    const configRoot = join(target.storageRoot, 'config')
    const dataRoot = join(target.storageRoot, 'data')
    const dataStages = join(dataRoot, 'session-package-imports')
    const originalMkdir = fsPromises.mkdir
    const failure = Object.assign(new Error('Data stage admission failed'), {
      code: boundary === 'existing' ? 'EEXIST' : 'ENOSPC'
    })
    let unclaimedFile: string | undefined
    const mkdirSpy = vi.spyOn(fsPromises, 'mkdir').mockImplementation(async (...args) => {
      const path = String(args[0])
      if (
        (boundary === 'parent' && path === dataStages) ||
        (boundary !== 'parent' && dirname(path) === dataStages)
      ) {
        if (boundary === 'existing') {
          await originalMkdir(path)
          unclaimedFile = join(path, 'keep.txt')
          await writeFile(unclaimedFile, 'Unclaimed data')
        }
        throw failure
      }
      return originalMkdir(...args)
    })
    const originalRm = fsPromises.rm
    const rmSpy = vi.spyOn(fsPromises, 'rm').mockImplementation(async (...args) => {
      if (cleanupFails && dirname(String(args[0])) === join(configRoot, 'session-package-imports'))
        throw Object.assign(new Error('Cleanup denied'), { code: 'EACCES' })
      return originalRm(...args)
    })
    try {
      const service = new SessionPackageService({
        storageRoot: dataRoot,
        configRoot,
        getClient: async () => target.client
      })
      const pending = service.importFrom(join(target.storageRoot, 'not-yet-opened.science'))
      const outcome = await pending.catch((error: unknown) => error)
      if (cleanupFails) {
        expect(outcome).toBeInstanceOf(PackageCleanupPendingError)
        expect(outcome).toMatchObject({ outcome: { error: failure } })
      } else expect(outcome).toBe(failure)
      expect(await fsPromises.readdir(join(configRoot, 'session-package-imports'))).toHaveLength(
        cleanupFails ? 1 : 0
      )
      if (unclaimedFile) expect(await readFile(unclaimedFile, 'utf8')).toBe('Unclaimed data')
      expect(await target.client.project.count()).toBe(0)
      if (cleanupFails) {
        rmSpy.mockRestore()
        if (!(outcome instanceof PackageCleanupPendingError))
          throw new Error('Expected pending cleanup')
        if (boundary === 'cleanup') await outcome.retryCleanup()
        // Recovery remains idempotent after an in-process cleanup retry.
        await service.recover()
        expect(await fsPromises.readdir(join(configRoot, 'session-package-imports'))).toEqual([])
      }
      await service.close()
    } finally {
      mkdirSpy.mockRestore()
      rmSpy.mockRestore()
    }
  }
)

it.each(['direct', 'forward'] as const)(
  'exports selected content through %s while retaining explicit omitted Artifact metadata across import and restart',
  async (path) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Selected research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Optional plot',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    await source.stagePng('optional large output')
    const version = await source.repository.createVersion(createArtifactVersionRequest())
    const row = await source.client.artifactVersion.findUniqueOrThrow({
      where: { id: version.versionId }
    })
    const inputCopyKey = 'notebooks/project-1/session-1/data/inputs/optional-plot.png'
    const session = await new SessionRepository(source.storageRoot).loadSession(
      'project-1',
      'session-1'
    )
    const frameId = session!.conversationGraph!.activeFrameId
    const frameCopyKey = `notebooks/project-1/session-1/frames/${frameId}/data/inputs/plot.png`
    const differentKey = 'notebooks/project-1/session-1/data/inputs/different.txt'
    const content = await readFile(join(source.storageRoot, row.contentStorageKey))
    for (const key of [inputCopyKey, frameCopyKey]) {
      await mkdir(dirname(join(source.storageRoot, key)), { recursive: true })
      await writeFile(join(source.storageRoot, key), content)
    }
    await writeFile(join(source.storageRoot, differentKey), Buffer.alloc(content.length, 'x'))
    const choose = vi.fn(
      async (files: import('../../shared/session-package').PackageSelectableFile[]) => {
        expect(files.find((file) => file.storageKey === row.contentStorageKey)).toMatchObject({
          requiredForEvidence: false
        })
        return files.filter((file) => !file.requiredForEvidence).map((file) => file.storageKey)
      }
    )
    const archive = join(source.storageRoot, 'selected.science')
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    if (path === 'forward') {
      const complete = join(source.storageRoot, 'complete.science')
      await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, complete)
      const imported = await importer.importFrom(complete)
      await importer.exportTo(imported, archive, { selectFiles: choose })
    } else {
      await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
        selectFiles: choose
      })
    }
    expect(choose).toHaveBeenCalledOnce()
    const identity = await importer.importFrom(archive)
    const receipt = await importer.readOrigin(identity)
    expect(receipt.sourceManifest.excludedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ storageKey: row.contentStorageKey, filename: 'plot.png' }),
        expect.objectContaining({ storageKey: inputCopyKey, filename: 'plot.png' }),
        expect.objectContaining({ storageKey: frameCopyKey, filename: 'plot.png' })
      ])
    )
    expect(
      receipt.sourceManifest.inventory.some((entry) => entry.storageKey === row.contentStorageKey)
    ).toBe(false)
    expect(
      receipt.sourceManifest.inventory.some((entry) => entry.storageKey === inputCopyKey)
    ).toBe(false)
    expect(
      receipt.sourceManifest.inventory.some((entry) => entry.storageKey === frameCopyKey)
    ).toBe(false)
    expect(
      receipt.sourceManifest.inventory.some((entry) => entry.storageKey === differentKey)
    ).toBe(true)
    await expect(
      stat(
        join(
          target.storageRoot,
          'notebooks',
          identity.projectId,
          identity.sessionId,
          'data/inputs/optional-plot.png'
        )
      )
    ).rejects.toMatchObject({ code: 'ENOENT' })
    const importedVersionId = receipt.identities[version.versionId]
    const localVersion = await target.client.artifactVersion.findUniqueOrThrow({
      where: { id: importedVersionId }
    })
    await expect(
      stat(join(target.storageRoot, localVersion.contentStorageKey))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await target.client.$disconnect()
    const reader = new ArtifactProvenanceRepository(target.repositoryOptions)
    await expect(
      reader.getVersionProvenance({
        projectId: identity.projectId,
        appSessionId: identity.sessionId,
        artifactId: receipt.identities[version.artifactId],
        versionId: importedVersionId
      })
    ).resolves.toMatchObject({ contentStatus: { state: 'unavailable', reason: 'missing' } })
    expect(
      (
        await new SessionRepository(target.storageRoot).loadSession(
          identity.projectId,
          identity.sessionId
        )
      )?.packageOrigin?.excludedFiles
    ).toEqual(expect.arrayContaining([expect.objectContaining({ filename: 'plot.png' })]))
  },
  // Multiple real archive imports each migrate a validation database; hosted Windows I/O
  // exceeded two minutes even with one worker. Keep this bound local to these round trips.
  process.platform === 'win32' ? 180_000 : 60_000
)
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()))
})

it(
  'reopens finalized provenance messages against the imported graph and keeps source hashes intact',
  async () => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
    const attempt = {
      index: 1,
      provider: { id: 'openai', auth_mode: 'platform', data_policy_version: 'v1' },
      execution: 'model_search',
      model_service_id: 'sender-model-reference',
      started_at: '2026-12-03T01:42:57.000Z',
      duration_ms: 4,
      status: 'ok',
      search_executed: true
    } as const
    const session = await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Finalized plot',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      activities: [
        {
          id: 'cancelled-fetch',
          rawInput: { url: 'https://example.org/study' },
          kind: 'tool',
          title: 'Web Fetch',
          status: 'failed',
          appOwned: true,
          toolDisposition: 'cancelled',
          providerToolName: 'mcp__open_science_web__web_fetch',
          promptMessageId: 'prompt-1',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 2
        },
        {
          id: 'notebook',
          kind: 'tool',
          title: 'Notebook',
          status: 'completed',
          providerToolName: 'mcp__open_science_notebook__repl_execute',
          promptMessageId: 'prompt-1',
          eventIds: [],
          sortIndex: 2,
          createdAt: 1,
          updatedAt: 2,
          rawOutput: { cursor: 'notebook-plot-position', value: 4 }
        },
        {
          id: 'search',
          executionInvocationId: 'search-id',
          kind: 'tool',
          title: 'Web Search',
          status: 'completed',
          appOwned: true,
          providerToolName: 'mcp__open_science_web__web_search',
          promptMessageId: 'prompt-1',
          eventIds: [],
          sortIndex: 3,
          createdAt: 1,
          updatedAt: 2,
          rawOutput: {
            schema: 'open-science.web.v2',
            operation: 'search',
            invocation_id: 'search-id',
            status: 'ok',
            request: { query: 'public science' },
            retrieved_at: attempt.started_at,
            duration_ms: 4,
            provider: attempt.provider,
            attempts: [attempt],
            synthesis: {
              kind: 'model_synthesis',
              text: 'Public search summary.',
              attempt_index: 1
            },
            sources: [],
            returned_count: 0
          },
          webInvocation: {
            attempt: 1,
            configGeneration: 'generation',
            searchAttempts: [attempt]
          }
        }
      ],
      messages: [
        {
          id: 'prompt-1',
          role: 'user',
          content: 'Draw a plot',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'message-1',
          role: 'agent',
          content: 'Saved plot.png',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ]
    })
    const graph = (
      await new SessionRepository(source.storageRoot).loadSession('project-1', 'session-1')
    )?.conversationGraph
    if (!graph) throw new Error('Source graph was not materialized')
    const request = createArtifactVersionRequest({
      rootFrameId: graph.rootFrameId,
      agentFrameId: graph.activeFrameId,
      messageBranchId: graph.branches[0].id,
      runtimeSegmentId: graph.runtimeSegments[0].id,
      promptMessageId: 'prompt-1'
    })
    const repository = new ArtifactProvenanceRepository({
      ...source.repositoryOptions,
      loadSession: async () => session
    })
    await source.stagePng('finalized plot')
    const version = await repository.createVersion(request)
    await repository.finalizeRun({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactRunId: request.artifactRunId,
      artifactVersionIds: [version.versionId],
      rootFrameId: request.rootFrameId,
      agentFrameId: request.agentFrameId,
      messageBranchId: request.messageBranchId,
      runtimeSegmentId: request.runtimeSegmentId!,
      promptMessageId: request.promptMessageId!,
      messageId: 'message-1'
    })
    await new ProvenanceMessageSnapshotRepository({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).captureFinalizedMessages(session)
    await new SessionRepository(source.storageRoot).saveSession({
      ...session,
      conversationGraph: {
        ...graph,
        messages: graph.messages.map((message) =>
          message.id === 'message-1'
            ? {
                ...message,
                parts: [
                  {
                    type: 'artifact',
                    source: 'artifact',
                    id: version.artifactId,
                    versionId: version.versionId,
                    name: 'plot.png',
                    path: createArtifactVersionLocator({
                      projectId: 'project-1',
                      appSessionId: 'session-1',
                      artifactId: version.artifactId,
                      versionId: version.versionId
                    })
                  }
                ]
              }
            : message
        )
      }
    })
    const snapshot = await source.client.artifactMessageSnapshot.findFirstOrThrow()
    const original = join(source.storageRoot, snapshot.storageKey)
    expect(await readFile(original, 'utf8')).toContain('sender-model-reference')
    const archive = join(source.storageRoot, 'finalized.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
      resolveWebPolicy: resolveSessionPackageWebPolicy
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const imported = await importer.importFrom(archive)
    const origin = await importer.readOrigin(imported)
    const importedSession = await new SessionRepository(target.storageRoot).loadSession(
      imported.projectId,
      imported.sessionId
    )
    expect(
      importedSession?.messages.find((message) => message.id === origin.identities['message-1'])
        ?.parts
    ).toMatchObject([
      {
        path: createArtifactVersionLocator({
          projectId: imported.projectId,
          appSessionId: imported.sessionId,
          artifactId: origin.identities[version.artifactId],
          versionId: origin.identities[version.versionId]
        })
      }
    ])
    const read = await new ArtifactProvenanceRepository(
      target.repositoryOptions
    ).getVersionProvenance({
      projectId: imported.projectId,
      appSessionId: imported.sessionId,
      artifactId: origin.identities[version.artifactId],
      versionId: origin.identities[version.versionId]
    })
    expect(read.messages).toMatchObject({
      state: 'available',
      items: [
        { id: origin.identities['prompt-1'], content: 'Draw a plot' },
        { id: origin.identities['message-1'], content: 'Saved plot.png' }
      ]
    })
    expect(await fileChecksum(original)).toBe(snapshot.checksum)
    const portable = origin.sourceManifest.inventory.find(
      (entry) => entry.storageKey === snapshot.storageKey
    )!
    expect(portable.checksum).not.toBe(snapshot.checksum)
    const contents = await readFile(
      join(
        target.storageRoot,
        'artifacts',
        imported.projectId,
        imported.sessionId,
        '.session-package',
        'source',
        portable.path
      ),
      'utf8'
    )
    expect(contents).toContain('public science')
    expect(contents).toContain('notebook-plot-position')
    expect(contents).toContain('Public search summary.')
    for (const activities of [
      importedSession?.activities,
      importedSession?.conversationGraph?.activities
    ]) {
      const search = activities?.find(
        (activity) => activity.packageWebEvidence?.operation === 'search'
      )
      expect(search?.packageWebEvidence?.synthesis?.text).toBe('Public search summary.')
    }
    expect(contents).not.toContain('sender-model-reference')
    const evidence = origin.files.find((entry) => entry.sourceStorageKey.endsWith('/evidence.json'))
    expect(evidence).toBeDefined()
    expect(evidence?.localChecksum).not.toBe(evidence?.sourceChecksum)
    const sourceEntry = origin.sourceManifest.inventory.find(
      (entry) => entry.storageKey === evidence?.sourceStorageKey
    )!
    const retainedSource = join(
      target.storageRoot,
      'artifacts',
      imported.projectId,
      imported.sessionId,
      '.session-package',
      'source',
      sourceEntry.path
    )
    expect(await fileChecksum(retainedSource)).toBe(evidence?.sourceChecksum)
    expect(await fileChecksum(join(target.storageRoot, evidence!.localStorageKey))).toBe(
      evidence?.localChecksum
    )
    const forwarded = join(target.storageRoot, 'forwarded.science')
    await importer.exportTo(imported, forwarded, {
      resolveWebPolicy: resolveSessionPackageWebPolicy
    })
    const forwardedImport = await importer.importFrom(forwarded)
    const forwardedOrigin = await importer.readOrigin(forwardedImport)
    expect(forwardedOrigin.sourceManifest).toEqual(origin.sourceManifest)
    expect(
      forwardedOrigin.files.find((entry) => entry.sourceStorageKey === evidence?.sourceStorageKey)
        ?.sourceChecksum
    ).toBe(evidence?.sourceChecksum)
  },
  process.platform === 'win32' ? 120_000 : 60_000
)

it('keeps terminal Task and Compute results as evidence without installing jobs or recovery authority', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Task results',
    cwd: '',
    status: 'idle',
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Count samples',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    activities: [
      {
        id: 'submission',
        kind: 'tool',
        title: 'Submit compute job',
        status: 'completed',
        promptMessageId: 'prompt',
        rawOutput: { job_id: 'job-1' },
        sortIndex: 1,
        eventIds: [],
        createdAt: 1,
        updatedAt: 2
      }
    ],
    createdAt: 1,
    updatedAt: 2
  })
  await new FileTaskRunJournal(source.storageRoot).replace([
    {
      id: 'task-1',
      projectId: 'project-1',
      sessionId: 'session-1',
      cwd: '',
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      output: 'Task result',
      artifacts: [],
      preferredComputeHostIds: ['private-host']
    }
  ])
  await source.client.computeJob.create({
    data: {
      id: 'job-1',
      projectId: 'project-1',
      sessionId: 'session-1',
      providerId: 'private-host',
      shape: 'direct_ssh',
      status: 'success',
      intent: 'Count samples',
      command: 'wc -l samples.csv',
      commandHash: sha256('wc -l samples.csv'),
      stdoutTail: '42',
      sensitiveDataEncrypted: false,
      finishedAt: new Date(2)
    }
  })
  const readInherited = vi.fn(async () => [])
  const readOriginalJobs = createSessionJobHistoryReader(async () => source.client, readInherited)
  expect(await readOriginalJobs({ projectId: 'project-1', id: 'session-1' })).toMatchObject([
    { id: 'job-1', stdout: '42' }
  ])
  expect(readInherited).not.toHaveBeenCalled()
  const archive = join(source.storageRoot, 'tasks.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const imported = await importer.importFrom(archive)
  const origin = await importer.readOrigin(imported)
  expect(origin.history).toMatchObject({
    taskRuns: [{ status: 'completed', output: 'Task result' }],
    computeJobs: [{ status: 'success', stdout: '42' }]
  })
  await fsPromises.unlink(archive)
  const fork = await importer.fork(imported)
  expect((await importer.readOrigin(fork)).history).toEqual(origin.history)
  const refork = await importer.fork(fork)
  expect((await importer.readOrigin(refork)).history).toMatchObject({
    taskRuns: [{ status: 'completed', output: 'Task result' }],
    computeJobs: [{ status: 'success', stdout: '42' }]
  })
  const readJobs = createSessionJobHistoryReader(
    async () => target.client,
    (scope) => readImportedComputeJobs(target.storageRoot, scope)
  )
  const sessions = new SessionRepository(target.storageRoot)
  for (const scope of [imported, refork]) {
    const session = (await sessions.loadSession(scope.projectId, scope.sessionId))!
    const evidence = await readFilmEvidence(async () => target.client, session, readJobs)
    expect(evidence.jobs).toHaveLength(1)
    const replay = operationReplaySource(session, scope, evidence)
    expect(replay.replay!.events.filter((event) => event.kind === 'remote-job')).toEqual([
      expect.objectContaining({ status: 'success', text: expect.stringContaining('42') })
    ])
    expect(sceneResearchEvidence(session, scope, evidence)).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('42') })
    )
  }
  await expect(new FileTaskRunJournal(target.storageRoot).load()).resolves.toEqual([])
  await expect(target.client.computeJob.count()).resolves.toBe(0)
})

it('forwards the remapped frozen Compute input after deleting its source archive and reforking', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  const scope = { projectId: 'compute-project', sessionId: 'compute-session' }
  const owner = { storageRoot: source.storageRoot, ...scope, jobId: 'compute-run' }
  await source.client.project.create({ data: { id: scope.projectId, name: 'Compute' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Compute',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const input = join(source.storageRoot, 'input.csv')
  await writeFile(input, 'original')
  const [frozen] = await beginComputeJobFileEvidence({
    ...owner,
    inputs: [{ localPath: input, dstFilename: 'sample.csv', label: 'input' }]
  })
  await writeFile(input, 'modified')
  expect(await readFile(frozen.frozenPath, 'utf8')).toBe('original')
  const evidence = await publishComputeJobFileEvidence({ ...owner, outputs: [] })
  await source.client.computeJob.create({
    data: {
      id: owner.jobId,
      ...scope,
      providerId: 'test',
      shape: 'direct_ssh',
      status: 'success',
      intent: 'read frozen input',
      command: 'cat sample.csv',
      commandHash: sha256('cat sample.csv'),
      sensitiveDataEncrypted: false,
      finishedAt: new Date(2),
      fileEvidence: JSON.stringify(evidence)
    }
  })
  await settleComputeJobFileEvidence({ ...owner, fileEvidence: evidence })
  await expect(stat(join(source.storageRoot, evidence.storageKey!))).rejects.toMatchObject({
    code: 'ENOENT'
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const archive = join(source.storageRoot, 'compute.science')
  try {
    await exporter.exportTo(scope, archive)
    initDataRoot(target.storageRoot)
    let child = await importer.importFrom(archive)
    await fsPromises.rm(archive)
    const origin = await importer.readOrigin(child)
    expect(origin.sourceManifest.requiredFeatures).toContain('compute-log-evidence')
    // Log-evidence imports never retain the archive objects; forks and re-export use metadata.
    await expect(
      stat(
        join(
          target.storageRoot,
          'artifacts',
          child.projectId,
          child.sessionId,
          '.session-package',
          'source'
        )
      )
    ).rejects.toMatchObject({ code: 'ENOENT' })
    for (let hop = 0; hop < 2; hop++) {
      child = await importer.fork(child)
      const records = (await importer.readOrigin(child)).history!.computeJobs
      expect(records).toHaveLength(1)
      expect(records[0].id).not.toBe(owner.jobId)
      expect(records[0].fileEvidence?.checksum).not.toBe(evidence.checksum)
    }
    await importer.exportTo(child, archive)
    const copy = await importer.importFrom(archive)
    expect((await importer.readOrigin(copy)).sourceManifest.requiredFeatures).toContain(
      'compute-log-evidence'
    )
    expect(
      await readFile(
        join(
          target.storageRoot,
          'execution-file-evidence',
          child.projectId,
          'blobs',
          'sha256-' + sha256('original')
        ),
        'utf8'
      )
    ).toBe('original')
  } finally {
    await exporter.close()
    await importer.close()
  }
})

it('exports scheduler cancellation as cancelled evidence without a local cancel operation', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Scheduler results' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Scheduler results',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  for (const [id, errorCode] of [
    ['cancelled-externally', 'job_cancelled'],
    ['execution-failed', 'job_failed']
  ]) {
    await source.client.computeJob.create({
      data: {
        id,
        projectId: 'project-1',
        sessionId: 'session-1',
        providerId: 'ssh:cluster',
        shape: 'scheduler_cluster',
        executionMode: 'slurm',
        status: 'failed',
        errorCode,
        intent: 'Collect scheduler results',
        command: 'analysis',
        commandHash: sha256('analysis'),
        sensitiveDataEncrypted: false,
        finishedAt: new Date(2)
      }
    })
  }
  expect(await source.client.computeJobOperation.count()).toBe(0)
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  try {
    const archive = join(source.storageRoot, 'scheduler-results.science')
    await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    const expanded = join(source.storageRoot, 'scheduler-results-expanded')
    await readPackageArchive(archive, expanded)
    const records = JSON.parse(await readFile(join(expanded, 'records.json'), 'utf8'))
    expect(records.history.computeJobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'cancelled-externally',
          status: 'failed',
          cancelled: true,
          error: 'job_cancelled'
        }),
        expect.objectContaining({
          id: 'execution-failed',
          status: 'failed',
          cancelled: false,
          error: 'job_failed'
        })
      ])
    )
  } finally {
    await exporter.close()
  }
})

it('does not remove an unclaimed directory when recovering an interrupted import', async () => {
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(target)
  const operation = '12345678-1234-4123-8123-123456789012'
  await mkdir(join(target.storageRoot, 'session-package-imports', operation), { recursive: true })
  const unrelated = join(target.storageRoot, 'artifacts', `import-${operation}`, 'keep.txt')
  await mkdir(dirname(unrelated), { recursive: true })
  await writeFile(unrelated, 'unrelated research')
  await new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  }).recover()
  await expect(readFile(unrelated, 'utf8')).resolves.toBe('unrelated research')
})

it('rejects a linked Notebook root without including files outside the selected Session', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const outside = await createProvenanceTestFixture()
  initDataRoot(outside.storageRoot)
  fixtures.push(source, outside)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Linked data',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  await writeFile(join(outside.storageRoot, 'unrelated.txt'), 'Other research')
  await mkdir(join(source.storageRoot, 'notebooks', 'project-1'), { recursive: true })
  await symlink(
    outside.storageRoot,
    join(source.storageRoot, 'notebooks', 'project-1', 'session-1'),
    'junction'
  )
  await expect(
    new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo(
      { projectId: 'project-1', sessionId: 'session-1' },
      join(source.storageRoot, 'linked.science')
    )
  ).rejects.toThrow(/link/)
  expect(await readFile(join(outside.storageRoot, 'unrelated.txt'), 'utf8')).toBe('Other research')
})

it('blocks recognized credentials in Notebook files instead of silently exporting or rewriting them', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Sensitive research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const file = join(source.storageRoot, 'notebooks', 'project-1', 'session-1', 'config.txt')
  await mkdir(dirname(file), { recursive: true })
  const secret = 'Authorization: Bearer synthetic-private-value'
  await writeFile(file, secret)
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  await expect(
    service.exportTo(
      { projectId: 'project-1', sessionId: 'session-1' },
      join(source.storageRoot, 'private.science')
    )
  ).rejects.toThrow('Sensitive content detected')
  await expect(readFile(file, 'utf8')).resolves.toBe(secret)
})

it('rejects a Notebook file changed during export without replacing the destination', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Changing input',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const file = join(
    source.storageRoot,
    'notebooks',
    'project-1',
    'session-1',
    'data',
    'observations.txt'
  )
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, 'Original observation')
  const archive = join(source.storageRoot, 'research.science')
  await writeFile(archive, 'Previous export')
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  await expect(
    service.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
      onProgress: ({ phase }) => {
        if (phase === 'copying') writeFileSync(file, 'Changed observation')
      }
    })
  ).rejects.toThrow('changed during export')
  await expect(readFile(archive, 'utf8')).resolves.toBe('Previous export')
})

it('allows excluded Side Chat projection updates while exporting the parent Session', async () => {
  const source = await createProvenanceTestFixture()
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  const sessions = new SessionRepository(source.storageRoot)
  await sessions.saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Stable parent research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const archive = join(source.storageRoot, 'side-chat-update.science')
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })

  await expect(
    service.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
      selectFiles: async () => {
        const current = await sessions.loadSession('project-1', 'session-1')
        if (!current) throw new Error('Session fixture is missing')
        await sessions.saveSession({
          ...current,
          runtimeContext: {
            version: 1,
            revision: 1,
            sideChat: {
              version: 1,
              id: 'side-chat-1',
              lifecycle: 'open',
              frameworkId: 'codex',
              historyPreamble: 'Auxiliary context',
              entries: [
                {
                  id: 'assistant-1',
                  kind: 'message',
                  role: 'assistant',
                  text: 'New auxiliary output'
                }
              ],
              createdAt: 1,
              updatedAt: 3
            }
          },
          updatedAt: 3
        })
        return []
      }
    })
  ).resolves.toBeDefined()
  const expanded = join(source.storageRoot, 'side-chat-update-expanded')
  await mkdir(expanded)
  await extractTar({ file: archive, cwd: expanded })
  const envelope = JSON.parse(await readFile(join(expanded, 'session.json'), 'utf8')) as {
    session: { runtimeContext?: Record<string, unknown> }
  }
  expect(envelope.session.runtimeContext?.sideChat).toBeUndefined()
})

it('aborts active export and queued work when its lifecycle owner closes', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Closing export',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  let closing: Promise<void> | undefined
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client,
    isSessionActive: () => {
      closing = service.close()
      return false
    }
  })
  const archive = join(source.storageRoot, 'closed.science')
  const active = service.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const queued = service.inspect(archive)
  const outcomes = await Promise.allSettled([active, queued])
  expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected'])
  await closing
  await expect(stat(archive)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['readable', 'unavailable'] as const)(
  'reconciles a lost database acknowledgement with a %s commit witness',
  async (witness) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Durable history',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const archive = join(source.storageRoot, 'durable.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    const transaction = target.client.$transaction.bind(target.client)
    let unpublishedSessions: unknown
    const failure = vi
      .spyOn(target.client, '$transaction')
      .mockImplementationOnce(async (...args) => {
        unpublishedSessions = (await new SessionRepository(target.storageRoot).loadAll()).sessions
        await Reflect.apply(transaction, target.client, args)
        throw new Error('Lost commit acknowledgement')
      })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    if (witness === 'unavailable') {
      const witnessRead = vi
        .spyOn(target.client.fileOriginSession, 'findUnique')
        .mockRejectedValueOnce(new Error('Commit witness unavailable'))
        .mockRejectedValueOnce(new Error('Commit witness still unavailable'))
      const error = await importer.importFrom(archive).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(PackageImportRecoveryRequiredError)
      const recovery = error as PackageImportRecoveryRequiredError
      expect(recovery.cause).toMatchObject({ message: 'Commit witness unavailable' })
      await expect(recovery.resume()).rejects.toMatchObject({
        identity: recovery.identity,
        cause: expect.objectContaining({ message: 'Commit witness still unavailable' })
      })
      expect(await target.client.fileOriginSession.count()).toBe(1)
      expect(await target.client.session.count()).toBe(0)
      expect(
        await fsPromises.readdir(join(target.storageRoot, 'session-package-imports'))
      ).toHaveLength(1)
      witnessRead.mockRestore()
      await expect(recovery.resume()).resolves.toEqual(recovery.identity)
      expect(await target.client.fileOriginSession.count()).toBe(1)
      expect(await target.client.session.count()).toBe(1)
    } else {
      await expect(importer.importFrom(archive)).resolves.toEqual({
        projectId: expect.any(String),
        sessionId: expect.any(String)
      })
    }
    failure.mockRestore()
    expect(unpublishedSessions).toEqual([])
    await importer.recover()
    const project = await target.client.project.findFirstOrThrow()
    const sessions = await new SessionRepository(target.storageRoot).loadAll()
    expect(sessions.sessions).toMatchObject([{ projectId: project.id, title: 'Durable history' }])
  }
)

it.each([
  'organized',
  'deleted',
  'projection-pending',
  'owner-direct',
  'owner-error',
  'owner-identity-mismatch'
] as const)(
  'preserves an already-published Session during staging recovery (%s)',
  async (state) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'source', name: 'Source' } })
    await target.client.project.create({ data: { id: 'target', name: 'Target' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'original',
      projectId: 'source',
      title: 'Original title',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const archive = join(source.storageRoot, 'session.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'source', sessionId: 'original' }, archive)
    const configRoot = join(target.storageRoot, 'config')
    const options: ConstructorParameters<typeof SessionPackageService>[0] = {
      configRoot,
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    }
    const { SessionProjectionRepository } = await import('../session-persistence/projection')
    const failure =
      state === 'projection-pending'
        ? 'Projection commit interrupted'
        : 'Staging cleanup interrupted'
    if (state === 'projection-pending') {
      vi.spyOn(SessionProjectionRepository.prototype, 'commitSave').mockRejectedValueOnce(
        new Error(failure)
      )
    } else {
      const remove = fsPromises.rm
      const cleanup = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, ...args) => {
        if (dirname(String(path)) === join(target.storageRoot, 'session-package-imports')) {
          cleanup.mockRestore()
          throw new Error(failure)
        }
        return remove(path, ...args)
      })
    }
    const importPromise = new SessionPackageService(options).importFrom(
      archive,
      undefined,
      undefined,
      undefined,
      { projectId: 'target' }
    )
    if (state === 'projection-pending') {
      const error = await importPromise.catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(PackageImportRecoveryRequiredError)
      const recovery = error as PackageImportRecoveryRequiredError
      expect(recovery.cause).toBeInstanceOf(SessionProjectionAfterCommitError)
      expect(recovery.cause).toMatchObject({
        committedSession: {
          projectId: 'target',
          title: 'Original title',
          packageOrigin: expect.any(Object)
        },
        cause: expect.objectContaining({ message: failure })
      })
    } else {
      await expect(importPromise).rejects.toThrow(failure)
    }
    const repository = new SessionRepository(
      configRoot,
      {},
      new SessionProjectionRepository(options.getClient)
    )
    const [published] = (await repository.loadAll()).sessions
    expect(published.packageOrigin).toBeDefined()
    if (state === 'organized' || state === 'owner-direct')
      await repository.saveSession({ ...published, title: 'My organized research', pinned: true })
    else if (state === 'deleted') await repository.deleteSession(published.projectId, published.id)
    const publication = vi.fn().mockResolvedValue(undefined)
    options.onSessionPublished = publication
    const publicationWork = vi.fn<NonNullable<typeof options.runSessionPublication>>(
      async (_projectId, _sessionId, work) => work()
    )
    if (state === 'owner-direct') options.runSessionPublication = publicationWork
    else if (state === 'owner-error')
      options.runSessionPublication = async () => {
        throw new Error('Live owner unavailable')
      }
    else if (state === 'owner-identity-mismatch') {
      const read = SessionRepository.prototype.loadSessionWithDiagnostics
      vi.spyOn(SessionRepository.prototype, 'loadSessionWithDiagnostics').mockImplementation(
        async function (this: SessionRepository, ...args) {
          const loaded = await Reflect.apply(read, this, args)
          return loaded.status === 'found' &&
            args[0] === published.projectId &&
            args[1] === published.id
            ? {
                ...loaded,
                session: {
                  ...loaded.session,
                  packageOrigin: { ...published.packageOrigin!, importId: 'another-import' }
                }
              }
            : loaded
        }
      )
    }
    const recovery = new SessionPackageService(options)
    if (['owner-error', 'owner-identity-mismatch'].includes(state)) {
      const save = vi.spyOn(SessionRepository.prototype, 'saveSession')
      await expect(recovery.recover()).rejects.toThrow(
        state === 'owner-error'
          ? 'Live owner unavailable'
          : 'Import publication Session identity mismatch.'
      )
      expect(save).not.toHaveBeenCalled()
      expect(publication).not.toHaveBeenCalled()
      expect(await readdir(join(configRoot, 'session-package-imports'))).toHaveLength(1)
      if (state === 'owner-identity-mismatch')
        vi.mocked(SessionRepository.prototype.loadSessionWithDiagnostics).mockRestore()
      expect(await repository.loadSession(published.projectId, published.id)).toEqual(published)
      await recovery.close()
      return
    }
    await expect(recovery.recover()).resolves.toBeUndefined()
    await expect(recovery.recover()).resolves.toBeUndefined()
    const current = await repository.loadSession(published.projectId, published.id)
    if (state === 'owner-direct') expect(publicationWork).toHaveBeenCalledTimes(1)
    if (state === 'organized' || state === 'owner-direct')
      expect(current).toMatchObject({
        title: 'My organized research',
        pinned: true,
        number: published.number
      })
    else if (state === 'deleted') expect(current).toBeUndefined()
    else expect(current).toMatchObject({ title: 'Original title', number: published.number })
    expect(await new SessionProjectionRepository(options.getClient).pending()).toEqual([])
    expect(await fsPromises.readdir(join(configRoot, 'session-package-imports'))).toEqual([])
    expect(await target.client.project.count()).toBe(1)
  }
)

it('transfers conversation branches and delivered Side Chat relays without auxiliary Side Chats', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  const sourceConfigRoot = join(source.storageRoot, 'config')
  const targetConfigRoot = join(target.storageRoot, 'config')
  const sourceSessions = new SessionRepository(sourceConfigRoot)
  const graph = forkEditedConversationMessage(
    createLinearConversationGraph({
      sessionId: 'session-1',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        {
          id: 'question',
          role: 'user',
          content: 'Compare the samples',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'answer',
          role: 'agent',
          content: 'The original result',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        },
        {
          id: 'relay-to-main',
          role: 'user',
          content: 'Use a black line in the main analysis.',
          status: 'complete',
          eventIds: [],
          responseToMessageId: 'question',
          relayedFrom: { kind: 'side-chat', direction: 'to-main' },
          createdAt: 3,
          updatedAt: 3
        }
      ]
    }),
    'question',
    'alternative',
    3
  )
  await sourceSessions.saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Sample comparison',
    cwd: '',
    status: 'idle',
    messages: [],
    conversationGraph: graph,
    providerSessionId: 'private-provider-session',
    runtimeContext: {
      version: 1,
      revision: 1,
      networkApprovals: [
        {
          version: 1,
          kind: 'sandbox-network',
          state: 'continuing',
          requestId: 'network-fixture',
          sessionId: 'session-1',
          executionId: 'execution-fixture',
          commandFingerprint: 'a'.repeat(64),
          hostname: 'service.example.test',
          port: 443,
          runtime: 'bash',
          originatingPromptMessageId: graph.messages[0].id,
          agentFrameId: graph.activeFrameId,
          messageBranchId: graph.frames[0].activeBranchId,
          createdAt: 1
        }
      ],
      sideChat: {
        version: 1,
        id: 'side-chat-1',
        lifecycle: 'interrupted',
        frameworkId: 'opencode',
        historyPreamble: 'Research context',
        providerSessionId: 'private-side-provider',
        entries: [
          {
            id: 'side-entry-1',
            kind: 'message',
            role: 'assistant',
            text: 'An alternative explanation'
          }
        ],
        createdAt: 1,
        updatedAt: 2
      },
      sideChats: [
        {
          version: 1,
          id: 'side-chat-2',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          historyPreamble: 'More private Side Chat context',
          entries: [],
          createdAt: 2,
          updatedAt: 3
        }
      ]
    },
    permissionProfile: 'full',
    createdAt: 1,
    updatedAt: 3
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    configRoot: sourceConfigRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    configRoot: targetConfigRoot,
    getClient: async () => target.client
  })
  const archive = join(source.storageRoot, 'research.science')
  await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const preview = await importer.inspect(archive)
  expect(preview).toMatchObject({ title: 'Sample comparison', branchCount: 2, messageCount: 3 })
  const imported = await importer.importFrom(archive)
  expect(imported.projectId).not.toBe('project-1')
  expect(imported.sessionId).not.toBe('session-1')
  const retainedSource = join(
    target.storageRoot,
    'artifacts',
    imported.projectId,
    imported.sessionId,
    '.session-package',
    'source'
  )
  const retainedSessionPath = join(retainedSource, 'session.json')
  const retainedEnvelope = JSON.parse(await readFile(retainedSessionPath, 'utf8')) as {
    version: number
    session: { runtimeContext?: Record<string, unknown> }
  }
  expect(retainedEnvelope.session.runtimeContext?.networkApprovals).toBeUndefined()
  retainedEnvelope.session.runtimeContext = {
    ...(retainedEnvelope.session.runtimeContext ?? { version: 1, revision: 1 }),
    sideChat: {
      version: 1,
      id: '../malformed-legacy-side-chat',
      lifecycle: 'open',
      frameworkId: 'claude-code',
      historyPreamble: 'Legacy retained Side Chat',
      providerSessionId: 'private-legacy-provider',
      entries: [
        {
          id: 'private-entry',
          kind: 'message',
          role: 'assistant',
          text: 'Private malformed legacy transcript'
        }
      ],
      createdAt: 1,
      updatedAt: 2
    }
  }
  // Retained packages can use the historical bare Session format. Keep the malformed Side Chat in
  // those raw bytes to prove forwarding checks before the Session sanitizer drops it.
  await writeFile(retainedSessionPath, JSON.stringify(retainedEnvelope.session))
  const retainedManifestPath = join(retainedSource, 'manifest.json')
  const retainedManifest = JSON.parse(await readFile(retainedManifestPath, 'utf8')) as {
    inventory: Array<{ path: string; kind: 'session' | 'records' | 'readme' | 'file' | 'notebook' }>
  }
  const retainedSessionEntry = retainedManifest.inventory.find(
    (entry) => entry.path === 'session.json'
  )
  if (!retainedSessionEntry) throw new Error('Retained package Session entry is missing')
  Object.assign(retainedSessionEntry, await packageEntry(retainedSource, 'session.json', 'session'))
  await writeFile(retainedManifestPath, JSON.stringify(retainedManifest))
  const retainedReceiptPath = join(dirname(retainedSource), 'receipt.json')
  const retainedReceipt = JSON.parse(await readFile(retainedReceiptPath, 'utf8')) as {
    manifestChecksum: string
  }
  retainedReceipt.manifestChecksum = await fileChecksum(retainedManifestPath)
  await writeFile(retainedReceiptPath, JSON.stringify(retainedReceipt))
  const forwarded = join(target.storageRoot, 'forwarded.science')
  await importer.exportTo(imported, forwarded)
  const forwardedRoot = join(target.storageRoot, 'forwarded-package')
  await mkdir(forwardedRoot)
  await extractTar({ file: forwarded, cwd: forwardedRoot })
  const forwardedEnvelope = JSON.parse(
    await readFile(join(forwardedRoot, 'session.json'), 'utf8')
  ) as {
    session: {
      runtimeContext?: Record<string, unknown>
      conversationGraph?: { messages: Array<Record<string, unknown>> }
    }
  }
  expect(forwardedEnvelope.session.runtimeContext?.networkApprovals).toBeUndefined()
  expect(forwardedEnvelope.session.runtimeContext?.sideChat).toBeUndefined()
  expect(forwardedEnvelope.session.conversationGraph?.messages).toContainEqual(
    expect.objectContaining({
      content: 'Use a black line in the main analysis.',
      relayedFrom: { kind: 'side-chat', direction: 'to-main' }
    })
  )
  await target.client.$disconnect()
  const reopened = await new SessionRepository(targetConfigRoot).loadSession(
    imported.projectId,
    imported.sessionId
  )
  const origin = await importer.readOrigin(imported)
  expect(reopened?.conversationGraph?.branches.map((branch) => branch.id)).toEqual(
    graph.branches.map((branch) => origin.identities[branch.id])
  )
  expect(reopened?.conversationGraph?.messages.map((message) => message.content)).toEqual([
    'Compare the samples',
    'The original result',
    'Use a black line in the main analysis.'
  ])
  expect(reopened?.providerSessionId).toBeUndefined()
  expect(reopened?.runtimeContext?.networkApprovals).toBeUndefined()
  expect(reopened?.runtimeContext?.sideChat).toBeUndefined()
  expect(reopened?.runtimeContext?.sideChats).toBeUndefined()
  expect(origin.identities['side-chat-1']).toBeUndefined()
  expect(origin.identities['side-chat-2']).toBeUndefined()
  expect(
    reopened?.conversationGraph?.messages.find(
      (message) => message.id === origin.identities['relay-to-main']
    )
  ).toMatchObject({
    content: 'Use a black line in the main analysis.',
    responseToMessageId: origin.identities.question,
    relayedFrom: { kind: 'side-chat', direction: 'to-main' }
  })
  expect(reopened?.status).toBe('idle')
  expect(reopened?.packageOrigin?.sourceSessionId).toBe('session-1')
  if (!reopened) throw new Error('Imported Session was not readable')
  const restoredGraph = activateConversationBranch(
    reopened.conversationGraph!,
    origin.identities[graph.branches[0].id]
  )
  await new SessionRepository(targetConfigRoot).saveSession({
    ...reopened,
    conversationGraph: restoredGraph,
    messages: resolveActiveConversationMessages(restoredGraph).map(projectConversationMessage),
    filesRevision: (reopened.filesRevision ?? 0) + 1
  })
  const restored = await new SessionRepository(targetConfigRoot).loadSession(
    imported.projectId,
    imported.sessionId
  )
  expect(restored?.messages.map((message) => message.content)).toEqual([
    'Compare the samples',
    'The original result',
    'Use a black line in the main analysis.'
  ])
  expect(
    restored?.messages.find(
      (message) => message.content === 'Use a black line in the main analysis.'
    )
  ).toMatchObject({ relayedFrom: { kind: 'side-chat', direction: 'to-main' } })
  expect(restored?.packageOrigin).toEqual(reopened.packageOrigin)
  await expect(
    new SessionRepository(targetConfigRoot).saveSession({
      ...restored!,
      messages: restored!.messages.map((message) => ({ ...message, content: 'Changed research' }))
    })
  ).rejects.toThrow('read-only')
  await expect(
    new SessionRepository(targetConfigRoot).saveSession({
      ...reopened,
      packageOrigin: undefined,
      status: 'running'
    })
  ).rejects.toThrow('read-only')
  const duplicate = await importer.importFrom(archive)
  expect(duplicate.projectId).not.toBe(imported.projectId)
  expect(duplicate.sessionId).not.toBe(imported.sessionId)
  expect((await importer.readOrigin(duplicate)).identities[graph.rootFrameId]).not.toBe(
    origin.identities[graph.rootFrameId]
  )
  await expect(target.client.project.count()).resolves.toBe(2)
})

it('rejects self-consistent archive hashes when the embedded evidence contradicts its version', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Plot',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  await source.stagePng('plot')
  await source.repository.createVersion(createArtifactVersionRequest())
  const archive = join(source.storageRoot, 'tampered.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const expanded = join(source.storageRoot, 'expanded')
  await mkdir(expanded)
  await extractTar({ cwd: expanded, file: archive })
  const records = JSON.parse(await readFile(join(expanded, 'records.json'), 'utf8'))
  const row = records.tables.ArtifactVersion[0]
  const evidence = JSON.parse(row.evidenceJson)
  evidence.filename = 'contradictory-filename.png'
  row.evidenceJson = JSON.stringify(evidence)
  row.evidenceChecksum = sha256(row.evidenceJson)
  await writeFile(join(expanded, 'records.json'), JSON.stringify(records))
  const manifest = JSON.parse(await readFile(join(expanded, 'manifest.json'), 'utf8'))
  const evidenceEntry = manifest.inventory.find(
    (entry: { storageKey?: string }) => entry.storageKey === row.evidenceStorageKey
  )
  await writeFile(join(expanded, evidenceEntry.path), row.evidenceJson)
  for (const entry of manifest.inventory) {
    entry.sizeBytes = (await stat(join(expanded, entry.path))).size
    entry.checksum = await fileChecksum(join(expanded, entry.path))
  }
  await writePackageRoCrateMetadata(
    expanded,
    manifest,
    JSON.parse(await readFile(join(expanded, 'records.json'), 'utf8'))
  )
  await writeFile(join(expanded, 'manifest.json'), JSON.stringify(manifest))
  await createTar({ cwd: expanded, file: archive, gzip: true }, [
    'manifest.json',
    'session.json',
    'records.json',
    'README.md',
    'ro-crate-metadata.json',
    'objects'
  ])
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  await expect(importer.inspect(archive)).rejects.toThrow('metadata mismatch')
  await expect(importer.importFrom(archive)).rejects.toThrow('metadata mismatch')
  await expect(new ProjectRepository(async () => target.client).list()).resolves.toEqual([])
})

it.each(['root', 'frame'] as const)(
  'keeps exact cross-Session input bytes and %s Notebook execution evidence after import',
  async (laneKind) => {
    const {
      source,
      scope,
      service: selectiveExporter
    } = await createPackageSession('Computed plot')
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(target)
    const inputStorageKey =
      'uploads/project-1/source-session/upload-1/versions/upload-version-1/content'
    const content = 'group\nA\n'
    const filename = '门诊.txt'
    const inputPath = `inputs/${laneKind === 'root' ? '_' : '门诊'}-${sha256(content).slice(0, 12)}.txt`
    const script = `draw_plot("${inputPath}")`
    await mkdir(dirname(join(source.storageRoot, inputStorageKey)), { recursive: true })
    await writeFile(join(source.storageRoot, inputStorageKey), content)
    await source.client.fileOriginSession.create({
      data: { projectId: 'project-1', sessionId: 'source-session' }
    })
    await source.client.uploadFile.create({
      data: {
        id: 'upload-1',
        projectId: 'project-1',
        sessionId: 'source-session',
        filename,
        originalFilename: filename,
        versions: {
          create: {
            id: 'upload-version-1',
            versionNumber: 1,
            state: 'ready',
            contentStorageKey: inputStorageKey,
            filename,
            originalFilename: filename,
            contentType: 'text/plain',
            sizeBytes: BigInt(Buffer.byteLength(content)),
            checksum: sha256(content),
            createdAt: new Date(1000)
          }
        }
      }
    })
    await source.client.uploadFile.update({
      where: { id: 'upload-1' },
      data: { currentVersionId: 'upload-version-1' }
    })
    const anchors = createArtifactVersionRequest(
      laneKind === 'root'
        ? {
            rootFrameId: 'root-frame-session-1',
            agentFrameId: 'root-frame-session-1'
          }
        : {}
    )
    const lane = createFrameNotebookLane('project-1', 'session-1', anchors.agentFrameId)
    const document = await source.notebookRepository.loadOrCreate({
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: source.storageRoot,
      lane
    })
    const plot = join(document.notebookSessionRoot, 'data', 'plot.png')
    await mkdir(dirname(plot), { recursive: true })
    const observation = await startWorkingFileObservation(
      {
        dataRoot: document.dataRoot,
        notebookSessionRoot: document.notebookSessionRoot,
        fileEvidenceStorageRoot: source.storageRoot,
        fileEvidenceRoot: join(
          source.storageRoot,
          'execution-file-evidence',
          'project-1',
          'session-1'
        ),
        fileEvidenceStoragePrefix: 'execution-file-evidence/project-1/session-1',
        runId: 'notebook-run-1'
      },
      {
        watchDirectory: () => {
          throw new Error('Watcher unavailable in fixture')
        }
      }
    )
    await writeFile(plot, createPngBytes('portable plot'))
    const observed = await observation.finish()
    await completeWorkingFileEvidence(
      {
        storageRoot: source.storageRoot,
        root: join(source.storageRoot, 'execution-file-evidence/project-1/session-1'),
        storageKeyPrefix: 'execution-file-evidence/project-1/session-1'
      },
      { runId: 'notebook-run-1', fileEvidence: observed.fileEvidence }
    )
    expect(observed.fileEvidence.generationCount).toBe(1)
    const metadata = await stat(plot)
    await source.notebookRepository.appendRun({
      projectId: 'project-1',
      sessionId: 'session-1',
      lane,
      run: {
        runId: 'notebook-run-1',
        cellId: 'cell-1',
        source: 'agent',
        kernelKind: 'python',
        status: 'completed',
        startedAt: 1,
        endedAt: 2,
        script,
        fileEvidence: observed.fileEvidence,
        text: { stdout: 'done', stderr: '', traceback: '', plain: [] },
        outputs: [],
        artifacts: [],
        workingFiles: [
          {
            path: plot,
            relativePath: 'data/plot.png',
            kind: 'other',
            size: metadata.size,
            mtimeMs: metadata.mtimeMs,
            createdByRunId: 'notebook-run-1'
          }
        ],
        rootFrameId: anchors.rootFrameId,
        agentFrameId: anchors.agentFrameId,
        messageBranchId: anchors.messageBranchId,
        runtimeSegmentId: anchors.runtimeSegmentId!,
        promptMessageId: anchors.promptMessageId!,
        environmentCapture: { state: 'unavailable', reason: 'environment-capture-failed' },
        inputFiles: [
          {
            inputFileVersionId: 'upload-version-1',
            sourceKind: 'upload-version',
            sourceFileId: 'upload-1',
            sourceVersionNumber: 1,
            sourceCreatedAt: new Date(1000).toISOString(),
            sourceProjectId: 'project-1',
            sourceSessionId: 'source-session',
            filename,
            contentType: 'text/plain',
            sizeBytes: Buffer.byteLength(content),
            checksum: sha256(content),
            storageKey: inputStorageKey,
            association: 'resolver-accessed'
          }
        ]
      }
    })
    // Seal the root fixture with the pre-Unicode path, independently of today's naming policy.
    const sealWithPath = (
      path: string
    ): typeof reproductionRecipes.sealArtifactReproducibilityRecipe =>
      createReproductionRecipes({
        inputPath: () => path,
        fileIO: { digestFile: fileIo.digestFileWithinBudget }
      }).sealArtifactReproducibilityRecipe
    if (laneKind === 'root')
      vi.spyOn(reproductionRecipes, 'sealArtifactReproducibilityRecipe').mockImplementationOnce(
        sealWithPath(inputPath)
      )
    await source.stagePng('portable plot')
    const version = await source.repository.createVersion({
      ...anchors,
      notebookSessionId: 'session-1',
      producerRunId: 'notebook-run-1',
      sourceFileObservation: {
        path: await realpath(plot),
        sizeBytes: metadata.size,
        mtimeMs: metadata.mtimeMs
      }
    })
    const sourceIdentity = {
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: version.artifactId,
      versionId: version.versionId
    }
    await expect(source.repository.getVersionCore(sourceIdentity)).resolves.toMatchObject({
      descriptor: { versionId: version.versionId }
    })
    // The dependency pins v1 even after the source file advances to an unrelated current head.
    await source.client.uploadVersion.create({
      data: {
        id: 'upload-version-2',
        uploadFileId: 'upload-1',
        versionNumber: 2,
        basedOnVersionId: 'upload-version-1',
        state: 'ready',
        contentStorageKey:
          'uploads/project-1/source-session/upload-1/versions/upload-version-2/content',
        filename,
        originalFilename: filename,
        sizeBytes: BigInt(0),
        checksum: sha256(''),
        createdAt: new Date(2000)
      }
    })
    await source.client.uploadFile.update({
      where: { id: 'upload-1' },
      data: { currentVersionId: 'upload-version-2' }
    })
    // This input was only read in a Notebook run; no Artifact points to it.
    const secondKey = 'uploads/project-1/source-session/upload-1/versions/upload-version-2/content'
    await mkdir(dirname(join(source.storageRoot, secondKey)), { recursive: true })
    await writeFile(join(source.storageRoot, secondKey), 'group\nB\n')
    await source.client.uploadVersion.update({
      where: { id: 'upload-version-2' },
      data: {
        sizeBytes: BigInt(8),
        checksum: sha256('group\nB\n'),
        contentType: 'text/plain'
      }
    })
    const previousRun = (
      await source.notebookRepository.readSessionRuns('project-1', 'session-1')
    )[0]
    const repeatedObservation = await startWorkingFileObservation(
      {
        dataRoot: document.dataRoot,
        notebookSessionRoot: document.notebookSessionRoot,
        fileEvidenceStorageRoot: source.storageRoot,
        fileEvidenceRoot: join(source.storageRoot, 'execution-file-evidence/project-1/session-1'),
        fileEvidenceStoragePrefix: 'execution-file-evidence/project-1/session-1',
        runId: 'notebook-run-2'
      },
      {
        watchDirectory: () => {
          throw new Error('Watcher unavailable in fixture')
        }
      }
    )
    const repeatedEvidence = await repeatedObservation.finish()
    await completeWorkingFileEvidence(
      {
        storageRoot: source.storageRoot,
        root: join(source.storageRoot, 'execution-file-evidence/project-1/session-1'),
        storageKeyPrefix: 'execution-file-evidence/project-1/session-1'
      },
      { runId: 'notebook-run-2', fileEvidence: repeatedEvidence.fileEvidence }
    )
    await source.notebookRepository.appendRun({
      projectId: 'project-1',
      sessionId: 'session-1',
      lane,
      run: {
        ...previousRun,
        runId: 'notebook-run-2',
        cellId: 'cell-2',
        startedAt: 3,
        endedAt: 4,
        script: 'read_input()',
        fileEvidence: repeatedEvidence.fileEvidence,
        workingFiles: [],
        inputFiles: [
          {
            ...previousRun.inputFiles![0],
            inputFileVersionId: 'upload-version-2',
            sourceVersionNumber: 2,
            sourceCreatedAt: new Date(2000).toISOString(),
            checksum: sha256('group\nB\n'),
            storageKey: secondKey,
            sizeBytes: 8
          }
        ]
      }
    })
    const archive = join(source.storageRoot, 'inputs.science')
    const review = await new ReviewRepository(async () => source.client, {
      snapshotStorageRoot: source.storageRoot
    }).createReview({
      projectId: 'project-1',
      sessionId: 'session-1',
      turnMessageId: 'question',
      lifecycle: 'complete',
      outcome: 'flagged',
      scope: {
        turnMessageId: 'question',
        blocks: [],
        artifactVersionIds: [version.versionId],
        sourceDocumentVersionIds: ['upload-version-1']
      },
      scopeSnapshot: []
    })
    const sourceVersion = await source.client.artifactVersion.findUniqueOrThrow({
      where: { id: version.versionId }
    })
    const snapshot = parseArtifactExecutionSnapshot(sourceVersion.executionSnapshotJson!)
    const forged = sealWithPath('inputs/other.txt')({
      ...snapshot,
      provenanceGraph: snapshot.provenanceGraph!
    })
    expect(() =>
      parseArtifactExecutionSnapshot(JSON.stringify({ ...snapshot, reproducibilityRecipe: forged }))
    ).toThrow('schema is invalid')
    // A generation blob and Notebook working file retain the same plot bytes. A selection that
    // claims to omit those bytes must fail before any user-visible archive is published.
    await expect(
      selectiveExporter.exportTo(scope, archive, {
        selectFiles: async (files) => {
          // Input users, derived versions, Review scope and Notebook inputs all reach the
          // public selection inventory in a stable order, across Artifact and Upload identities.
          expect(
            files.find((file) => file.storageKey === sourceVersion.contentStorageKey)
          ).toMatchObject({ requiredForEvidence: true })
          expect(files.find((file) => file.storageKey === inputStorageKey)?.dependentFiles).toEqual(
            [sourceVersion.filename, filename, `Review ${review.id}`, 'Notebook notebook-run-1']
          )
          expect(
            files.find((file) => file.storageKey === sourceVersion.contentStorageKey)
              ?.dependentFiles
          ).toEqual([`Review ${review.id}`])
          expect(files.find((file) => file.storageKey === secondKey)?.dependentFiles).toContain(
            'Notebook notebook-run-2'
          )
          return [sourceVersion.contentStorageKey]
        }
      })
    ).rejects.toThrow('excluded file also exists')
    await expect(stat(archive)).rejects.toMatchObject({ code: 'ENOENT' })
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const destination = laneKind === 'frame' ? 'existing-project' : undefined
    if (destination) {
      await target.client.project.create({ data: { id: destination, name: 'Existing research' } })
      await ensureWorkingFileEvidenceProject(target.storageRoot, destination)
      const pool = join(target.storageRoot, 'execution-file-evidence', destination, 'blobs')
      await mkdir(pool, { recursive: true })
      const existing = 'sha256-' + sha256('pre-existing pool object')
      await writeFile(join(pool, existing), 'pre-existing pool object')
      const sourcePool = join(source.storageRoot, 'execution-file-evidence', 'project-1', 'blobs')
      const candidate = (await readdir(sourcePool)).find((name) => name.startsWith('sha256-'))!
      const invalid = join(pool, candidate)
      await writeFile(invalid, 'corrupt duplicate content')
      await expect(
        importer.importFrom(archive, undefined, undefined, undefined, {
          projectId: destination
        })
      ).rejects.toThrow(/blob (metadata|checksum) mismatch/i)
      await expect(stat(join(pool, '..', '.shadow-evidence-v1'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      await fsPromises.unlink(invalid)
      const failPublication = vi
        .spyOn(target.client, '$transaction')
        .mockImplementationOnce(async () => {
          expect((await readdir(pool)).length).toBeGreaterThan(1)
          throw new Error('interrupted after pool publication')
        })
      try {
        await expect(
          importer.importFrom(archive, undefined, undefined, undefined, {
            projectId: destination
          })
        ).rejects.toThrow('interrupted after pool publication')
      } finally {
        failPublication.mockRestore()
      }
      expect(await readdir(pool)).toEqual([existing])
      expect(await readFile(join(pool, existing), 'utf8')).toBe('pre-existing pool object')
    }
    async function interruptDerivation(
      operation: () => Promise<unknown>,
      sourceRun: string
    ): Promise<string> {
      let interruptedLog: string | undefined
      const write = fsPromises.writeFile
      const fault = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
        await Reflect.apply(write, fsPromises, args)
        const path = String(args[0])
        if (
          path.endsWith(join('.shadow-evidence', 'log.jsonl')) &&
          path.includes(sep + 'destination' + sep)
        ) {
          interruptedLog = await readFile(path, 'utf8')
          const retries = join(target.storageRoot, 'session-package-log-retries')
          const [name] = await readdir(retries)
          const allocation = JSON.parse(await readFile(join(retries, name), 'utf8'))
          expect(allocation.identities[sourceRun]).toEqual(expect.any(String))
          throw new Error('interrupted after evidence derivation')
        }
      })
      try {
        await expect(operation()).rejects.toThrow('interrupted after evidence derivation')
      } finally {
        fault.mockRestore()
      }
      await importer.recover()
      if (!interruptedLog) throw new Error('Expected an interrupted log')
      return interruptedLog
    }
    const interruptedLog =
      laneKind === 'root'
        ? await interruptDerivation(() => importer.importFrom(archive), 'notebook-run-1')
        : undefined
    const denyLinks =
      laneKind === 'frame'
        ? vi
            .spyOn(fsPromises, 'link')
            .mockRejectedValue(Object.assign(new Error('links unavailable'), { code: 'EXDEV' }))
        : undefined
    const imported = await importer.importFrom(archive, undefined, undefined, undefined, {
      projectId: destination
    })
    const history = await importer.readOrigin(imported)
    const laneDirectory = join(
      target.storageRoot,
      'execution-file-evidence',
      imported.projectId,
      imported.sessionId,
      '.shadow-evidence'
    )
    const localLog = await readFile(join(laneDirectory, 'log.jsonl'), 'utf8')
    if (laneKind === 'root') expect(localLog).toBe(interruptedLog)
    const expectedViews = (await readdir(join(laneDirectory, 'views'))).sort()
    const firstRecord = JSON.parse(localLog.split('\n')[0].split('\t')[0])
    expect(firstRecord.sources).toEqual([
      {
        activityId: 'notebook-run-1',
        evidenceId: observed.fileEvidence.evidenceId,
        checksum: observed.fileEvidence.checksum,
        manifestChecksum: await fileChecksum(
          join(
            target.storageRoot,
            'artifacts',
            imported.projectId,
            imported.sessionId,
            '.session-package',
            'origin-metadata',
            'manifest.json'
          )
        )
      }
    ])
    expect(history.identities['upload-version-2']).toEqual(expect.any(String))
    const forwardingSelection = vi.fn(
      async (files: import('../../shared/session-package').PackageSelectableFile[]) => {
        expect(
          files.find(
            (file) =>
              file.storageKey ===
              remapStorageKey(sourceVersion.contentStorageKey, history.identities)
          )
        ).toMatchObject({ requiredForEvidence: true })
        expect(
          files.find((file) => file.storageKey === remapStorageKey(secondKey, history.identities))
            ?.dependentFiles
        ).toContain(`Notebook ${history.identities['notebook-run-2']}`)
        return []
      }
    )
    await importer.exportTo(imported, join(target.storageRoot, 'forward-inputs.science'), {
      selectFiles: forwardingSelection
    })
    expect(forwardingSelection).toHaveBeenCalledOnce()
    const importedRun = (
      await target.notebookRepository.readSessionRuns(imported.projectId, imported.sessionId)
    )[0]
    const importedEvidence = importedRun.fileEvidence!
    expect(importedEvidence.storageKey).toBe(
      `execution-file-evidence/${imported.projectId}/${imported.sessionId}/activity-${importedRun.runId}/evidence.json`
    )
    const sidecarText = (
      await readNativeEvidence(
        target.storageRoot,
        importedEvidence.storageKey!,
        importedEvidence.checksum!,
        64 * 1024 ** 2
      )
    ).toString()
    expect(sha256(sidecarText)).toBe(importedEvidence.checksum)
    const sidecar = JSON.parse(sidecarText)
    expect(sidecar.relations.length).toBeGreaterThan(0)
    expect(
      await readNotebookFileGenerations(target.storageRoot, importedRun, { remaining: 1024 ** 2 })
    ).toContainEqual({
      path: sidecar.relations[0].relativePath,
      checksum: sidecar.relations[0].generation.checksum,
      relation: sidecar.relations[0].relation
    })
    expect(sidecar.activityId).toBe(importedRun.runId)
    const importedRuns = await target.notebookRepository.readSessionRuns(
      imported.projectId,
      imported.sessionId
    )
    const secondSidecar = JSON.parse(
      (
        await readNativeEvidence(
          target.storageRoot,
          importedRuns[1].fileEvidence!.storageKey!,
          importedRuns[1].fileEvidence!.checksum!,
          64 * 1024 ** 2
        )
      ).toString()
    )
    const importedBlob = join(target.storageRoot, sidecar.relations[0].generation.contentStorageKey)
    const secondBlob = join(
      target.storageRoot,
      secondSidecar.relations[0].generation.contentStorageKey
    )
    const importedBlobStats = await stat(importedBlob)
    expect(await stat(secondBlob)).toMatchObject({
      dev: importedBlobStats.dev,
      ino: importedBlobStats.ino
    })
    const importedWorkingFile = join(
      target.storageRoot,
      history.files.find(
        (file) =>
          file.sourceStorageKey.startsWith('notebooks/') &&
          file.sourceStorageKey.endsWith('/data/plot.png')
      )!.localStorageKey
    )
    expect((await stat(importedWorkingFile)).ino).not.toBe(importedBlobStats.ino)
    await expect(
      readFile(
        join(target.storageRoot, ...sidecar.relations[0].generation.contentStorageKey.split('/'))
      )
    ).resolves.toEqual(createPngBytes('portable plot'))
    const reader = new ArtifactProvenanceRepository(target.repositoryOptions)
    const identity = {
      projectId: imported.projectId,
      appSessionId: imported.sessionId,
      artifactId: history.identities[version.artifactId],
      versionId: history.identities[version.versionId]
    }
    await expect(
      reader.readDependencyRelations({
        projectId: imported.projectId,
        versionId: identity.versionId,
        direction: 'up'
      })
    ).resolves.toMatchObject([{ dependsOnVersionId: history.identities['upload-version-1'] }])
    await expect(reader.getVersionProvenance(identity)).resolves.toMatchObject({
      execution: { runs: [{ script }] }
    })
    const localVersion = await target.client.artifactVersion.findUniqueOrThrow({
      where: { id: identity.versionId }
    })
    const sourceRecipe = snapshot.reproducibilityRecipe!
    const localRecipe = parseArtifactExecutionSnapshot(
      localVersion.executionSnapshotJson!
    ).reproducibilityRecipe!
    for (const recipe of [sourceRecipe, localRecipe])
      expect(recipe.frontiers.flatMap((frontier) => frontier.crossingFiles)).toContainEqual(
        expect.objectContaining({ materializationPath: inputPath })
      )
    expect(localRecipe.targetVersionId).toBe(identity.versionId)
    expect(localRecipe.recipeId).not.toBe(sourceRecipe.recipeId)
    expect(localRecipe.graphChecksum).not.toBe(sourceRecipe.graphChecksum)
    const preservedRecords = JSON.parse(
      await readFile(
        join(
          target.storageRoot,
          'artifacts',
          imported.projectId,
          imported.sessionId,
          '.session-package',
          'origin-metadata',
          'records.json'
        ),
        'utf8'
      )
    ) as import('./native-snapshot').PackageRecords
    expect(
      preservedRecords.tables.ArtifactVersion.find((row) => row.id === version.versionId)
        ?.executionSnapshotJson
    ).toBe(sourceVersion.executionSnapshotJson)
    expect(JSON.parse(localVersion.executionSnapshotJson!).analysisRevision).toMatchObject({
      lineageBuilder: JSON.parse(sourceVersion.executionSnapshotJson!).analysisRevision
        .lineageBuilder
    })
    await fsPromises.rm(archive)
    await expect(
      stat(
        join(
          target.storageRoot,
          'artifacts',
          imported.projectId,
          imported.sessionId,
          '.session-package',
          'source'
        )
      )
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await importer.exportTo(imported, join(target.storageRoot, 'without-source.science'))
    const runs = await target.notebookRepository.readSessionRuns(
      imported.projectId,
      imported.sessionId
    )
    expect(runs.map((run) => run.script)).toEqual([script, 'read_input()'])
    const files = new ManagedFileVersionService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    await expect(
      files.inspect({
        projectId: imported.projectId,
        source: 'upload',
        fileId: history.identities['upload-1']
      })
    ).resolves.toMatchObject({ canEdit: false })
    await expect(
      files.saveTextEdit({
        projectId: imported.projectId,
        source: 'upload',
        fileId: history.identities['upload-1'],
        basedOnVersionId: history.identities['upload-version-1'],
        expectedHeadVersionId: history.identities['upload-version-1'],
        content: 'Changed evidence',
        operationId: 'edit-imported-input'
      })
    ).rejects.toThrow('read-only')
    const lineageCount = await target.client.artifactLineage.count()
    await expect(
      files.adoptLegacyArtifact({
        projectId: imported.projectId,
        sessionId: imported.sessionId,
        sourceFileId: 'new-legacy-artifact',
        logicalFilename: 'new-evidence.txt',
        content: Buffer.from('new evidence')
      })
    ).rejects.toThrow('read-only')
    expect(await target.client.artifactLineage.count()).toBe(lineageCount)
    const executorFactory = vi.fn(() => {
      throw new Error('An imported Session must never create an executor')
    })
    const notebook = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      projectId: imported.projectId,
      configRoot: target.storageRoot,
      dataRoot: target.storageRoot,
      repository: target.notebookRepository,
      executorFactory
    })
    const request = {
      projectId: imported.projectId,
      sessionId: imported.sessionId,
      workspaceCwd: target.storageRoot
    }
    await expect(notebook.state(request)).resolves.toMatchObject({
      runCount: 2,
      runs: [{ script }, { script: 'read_input()' }],
      environments: []
    })
    await expect(
      notebook.execute({ ...request, code: 'print(1)', source: 'user', language: 'python' })
    ).rejects.toThrow('read-only')
    expect(executorFactory).not.toHaveBeenCalled()
    // Fork uses the same complete evidence copier, but publishes writable ownership. Verify
    // Notebook history, upstream Upload inputs and derived execution evidence survive together.
    const interruptedFork =
      laneKind === 'frame'
        ? await interruptDerivation(() => importer.fork(imported), importedRun.runId)
        : undefined
    const forked = await importer.fork(imported)
    const forkDirectory = join(
      target.storageRoot,
      'artifacts',
      forked.projectId,
      forked.sessionId,
      '.session-fork'
    )
    await expect(stat(join(forkDirectory, 'source'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readdir(join(forkDirectory, 'origin-metadata'))).sort()).toEqual([
      'manifest.json',
      'records.json'
    ])
    const forkHistory = await importer.readOrigin(forked)
    // Upstream inputs retain evidence ownership; the child may read but cannot rewrite them.
    await expect(
      files.inspect({
        projectId: forked.projectId,
        source: 'upload',
        fileId: forkHistory.identities[history.identities['upload-1']]
      })
    ).resolves.toMatchObject({ canEdit: false })
    const forkedRuns = await target.notebookRepository.readSessionRuns(
      forked.projectId,
      forked.sessionId
    )
    expect(forkedRuns.map((run) => run.script)).toEqual([script, 'read_input()'])
    expect(forkedRuns[0].runId).not.toBe(importedRun.runId)
    const forkedEvidence = forkedRuns[0].fileEvidence!
    const forkedEvidenceText = (
      await readNativeEvidence(
        target.storageRoot,
        forkedEvidence.storageKey!,
        forkedEvidence.checksum!,
        64 * 1024 ** 2
      )
    ).toString()
    expect(sha256(forkedEvidenceText)).toBe(forkedEvidence.checksum)
    const forkedSidecars = await Promise.all(
      forkedRuns.map(async (run) =>
        JSON.parse(
          (
            await readNativeEvidence(
              target.storageRoot,
              run.fileEvidence!.storageKey!,
              run.fileEvidence!.checksum!,
              64 * 1024 ** 2
            )
          ).toString()
        )
      )
    )
    const forkedBlobs = forkedSidecars.map((item) =>
      join(target.storageRoot, item.relations[0].generation.contentStorageKey)
    )
    const forkedBlobStats = await stat(forkedBlobs[0])
    expect(await stat(forkedBlobs[1])).toMatchObject({
      dev: forkedBlobStats.dev,
      ino: forkedBlobStats.ino
    })
    const secondFork = await importer.fork(forked)
    for (const [scope, hops] of [
      [forked, 2],
      [secondFork, 3]
    ] as const) {
      const dir = join(
        target.storageRoot,
        'execution-file-evidence',
        scope.projectId,
        scope.sessionId,
        '.shadow-evidence'
      )
      expect((await readdir(join(dir, 'views'))).sort()).toEqual(expectedViews)
      if (hops === 2 && interruptedFork)
        expect(await readFile(join(dir, 'log.jsonl'), 'utf8')).toBe(interruptedFork)
      const head = JSON.parse(
        (await readFile(join(dir, 'log.jsonl'), 'utf8')).split('\n')[0].split('\t')[0]
      )
      expect(head.sources).toHaveLength(hops)
      expect(head.sources[0]).toEqual(firstRecord.sources[0])
    }
    denyLinks?.mockRestore()
    expect(forkedBlobs[0]).toBe(importedBlob)
    expect(forkedBlobStats.ino).toBe(importedBlobStats.ino)
    await expect(
      files.adoptLegacyArtifact({
        projectId: forked.projectId,
        sessionId: forked.sessionId,
        sourceFileId: 'fork-new-artifact',
        logicalFilename: 'continued.txt',
        content: Buffer.from('new evidence')
      })
    ).resolves.toBeDefined()
    const continuedNotebook = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      projectId: forked.projectId,
      configRoot: target.storageRoot,
      dataRoot: target.storageRoot,
      repository: target.notebookRepository,
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: 'continued',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    try {
      const execution = await continuedNotebook.execute({
        projectId: forked.projectId,
        sessionId: forked.sessionId,
        workspaceCwd: target.storageRoot,
        code: 'print("continued")',
        source: 'user',
        language: 'python'
      })
      expect(execution).toMatchObject({ status: 'completed' })
      expect(
        (await target.notebookRepository.readSessionRuns(forked.projectId, forked.sessionId)).length
      ).toBeGreaterThan(forkedRuns.length)
    } finally {
      await continuedNotebook.shutdownAll()
    }
    await expect(
      deleteWorkingFileEvidenceProject(target.storageRoot, imported.projectId)
    ).resolves.toBeUndefined()
  },
  // Real database publication, two forks and fault-injected retry share this fixture.
  90_000
)

it.each(['checksum', 'sidecar'] as const)(
  'rejects a Review-only Session with a corrupt %s before deriving evidence',
  async (corruption) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    fixtures.push(source)
    await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Reviewed history',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const reviews = new ReviewRepository(async () => source.client, {
      snapshotStorageRoot: source.storageRoot
    })
    const review = await reviews.createReview({
      projectId: 'project-1',
      sessionId: 'session-1',
      turnMessageId: 'question',
      lifecycle: 'complete',
      outcome: 'pass',
      scope: { turnMessageId: 'question', blocks: [], artifactVersionIds: [] },
      scopeSnapshot: []
    })
    const snapshot = await source.client.reviewScopeSnapshot.findUniqueOrThrow({
      where: { reviewId: review.id }
    })
    if (corruption === 'checksum')
      await source.client.reviewScopeSnapshot.update({
        where: { id: snapshot.id },
        data: { checksum: '0'.repeat(64) }
      })
    else
      await writeFile(join(source.storageRoot, ...snapshot.storageKey.split('/')), '{"blocks":[]}')
    const service = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    await expect(
      service.exportTo(
        { projectId: 'project-1', sessionId: 'session-1' },
        join(source.storageRoot, 'review.science')
      )
    ).rejects.toThrow('Review snapshot')
  }
)

it('preserves a completed Review and its findings without restarting the Review', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  const elicitation = {
    message: 'Choose a method',
    fields: [
      {
        id: 'method',
        kind: 'single-select' as const,
        label: 'Method',
        options: [
          { value: 'r', label: 'R' },
          { value: 'python', label: 'Python' }
        ]
      }
    ],
    state: 'answered' as const,
    answers: [{ fieldId: 'method', value: 'r' }],
    respondedAt: 3
  }
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Reviewed work',
    cwd: '',
    status: 'idle',
    messages: [
      {
        id: 'question',
        role: 'user',
        content: 'Compare methods',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    activities: [
      {
        id: 'ask-method',
        kind: 'tool',
        title: 'ask_user',
        status: 'completed',
        eventIds: [],
        createdAt: 2,
        updatedAt: 3,
        sortIndex: 2,
        promptMessageId: 'question',
        elicitation
      }
    ],
    createdAt: 1,
    updatedAt: 2
  })
  await source.stagePng('Evidence reviewed from another Session')
  const reviewedVersion = await source.repository.createVersion(
    createArtifactVersionRequest({ appSessionId: 'reviewed-source' })
  )
  const reviews = new ReviewRepository(async () => source.client, {
    snapshotStorageRoot: source.storageRoot
  })
  const review = await reviews.createReview({
    projectId: 'project-1',
    sessionId: 'session-1',
    turnMessageId: 'question',
    lifecycle: 'complete',
    outcome: 'flagged',
    scope: {
      turnMessageId: 'question',
      blocks: [],
      artifactVersionIds: [reviewedVersion.versionId]
    },
    scopeSnapshot: []
  })
  await reviews.addChecks(review.id, [
    {
      status: 'warn',
      claim: 'Sample count is small',
      evidence: 'Only three samples',
      locator: {
        blockRef: { messageId: 'question', blockIndex: 0 },
        contentHash: sha256('Only three samples')
      }
    }
  ])
  const archive = join(source.storageRoot, 'review.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const imported = await importer.importFrom(archive)
  const restoredSession = await new SessionRepository(target.storageRoot).loadSession(
    imported.projectId,
    imported.sessionId
  )
  expect(
    restoredSession?.activities?.find((activity) => activity.elicitation)?.elicitation
  ).toMatchObject(elicitation)
  const origin = await importer.readOrigin(imported)
  expect(origin.identities[reviewedVersion.versionId]).toEqual(expect.any(String))
  await expect(
    target.repository.getVersionCore({
      projectId: imported.projectId,
      appSessionId: origin.identities['reviewed-source'],
      artifactId: origin.identities[reviewedVersion.artifactId],
      versionId: origin.identities[reviewedVersion.versionId]
    })
  ).resolves.toMatchObject({ descriptor: { name: 'plot.png' } })
  await expect(
    new ReviewRepository(async () => target.client).getReviewsForProjectSession(
      imported.projectId,
      imported.sessionId
    )
  ).resolves.toMatchObject([
    { lifecycle: 'complete', outcome: 'flagged', checks: [{ claim: 'Sample count is small' }] }
  ])
})

it('imports both immutable Artifact Versions and keeps original evidence distinct from local identities', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Plot history',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  await source.stagePng('first result')
  const first = await source.repository.createVersion(createArtifactVersionRequest())
  await source.stagePng('second result')
  await source.repository.createVersion(
    createArtifactVersionRequest({
      writeOperationId: 'write-2',
      writeRequestChecksum: 'b'.repeat(64)
    })
  )
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const archive = join(source.storageRoot, 'plots.science')
  await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const result = await importer.importFrom(archive)
  const history = await importer.readOrigin(result)
  const artifactId = history.identities[first.artifactId]
  const versionId = history.identities[first.versionId]
  expect(artifactId).not.toBe(first.artifactId)
  const provenance = new ArtifactProvenanceRepository(target.repositoryOptions)
  const identity = {
    projectId: result.projectId,
    appSessionId: result.sessionId,
    artifactId,
    versionId
  }
  await expect(provenance.getLineage(identity)).resolves.toMatchObject({
    versions: [{ versionNumber: 1 }, { versionNumber: 2 }]
  })
  await expect(provenance.getVersionCore(identity)).resolves.toMatchObject({
    descriptor: { versionId }
  })
  expect(history.sourceManifest.source.sessionId).toBe('session-1')
  // An interrupted turn's committed bytes remain pending evidence after copying. Import must
  // not publish them as the active head and poison the next application's startup audit.
  await expect(
    target.client.artifactLineage.findUnique({ where: { id: artifactId } })
  ).resolves.toMatchObject({ currentVersionId: null })
  const copiedVersions = await target.client.artifactVersion.findMany({ where: { artifactId } })
  expect(copiedVersions).toHaveLength(2)
  expect(copiedVersions.every((version) => version.state === 'pending')).toBe(true)
  await expect(migrateApplicationDatabase(target.client)).resolves.toBeDefined()
})

it('exports duplicate Artifact Version bytes as one self-contained object', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Duplicate history',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const payload = 'identical artifact bytes'
  await source.stagePng(payload, 'first.png')
  const first = await source.repository.createVersion(
    createArtifactVersionRequest({ filename: 'first.png' })
  )
  await source.stagePng(payload, 'second.png')
  const second = await source.repository.createVersion(
    createArtifactVersionRequest({
      filename: 'second.png',
      writeOperationId: 'write-2',
      writeRequestChecksum: 'b'.repeat(64)
    })
  )
  const archive = join(source.storageRoot, 'deduplicated.science')
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const request = { projectId: 'project-1', sessionId: 'session-1' }
  await exporter.exportTo(request, archive)

  const expanded = join(source.storageRoot, 'deduplicated')
  const manifest = await readPackageArchive(archive, expanded)
  const rows = await source.client.artifactVersion.findMany({
    where: { id: { in: [first.versionId, second.versionId] } },
    select: { contentStorageKey: true, checksum: true }
  })
  const contentStorageKeys = new Set(rows.map((row) => row.contentStorageKey))
  const entries = manifest.inventory.filter(
    (entry) => entry.storageKey && contentStorageKeys.has(entry.storageKey)
  )
  expect(manifest.requiredFeatures).toContain('content-dedupe')
  expect(entries).toHaveLength(2)
  expect(new Set(entries.map((entry) => entry.path))).toHaveLength(1)
  expect(new Set(entries.map((entry) => entry.checksum))).toEqual(
    new Set(rows.map((row) => row.checksum))
  )

  // A second Version can claim the same digest while its source bytes have changed.
  const duplicate = join(source.storageRoot, entries[1].storageKey!)
  const changed = await readFile(duplicate)
  changed[changed.length - 1] ^= 1
  await writeFile(duplicate, changed)
  try {
    await exporter.exportTo(request, archive)
    const recovered = await readPackageArchive(archive, join(source.storageRoot, 'recovered'))
    expect(recovered.excludedFiles).toEqual([])
    expect(
      recovered.inventory.filter((entry) => contentStorageKeys.has(entry.storageKey!))
    ).toHaveLength(2)
    expect(await readFile(duplicate)).toEqual(changed)
    await writeFile(join(source.storageRoot, entries[0].storageKey!), 'unavailable')
    const partial = join(source.storageRoot, 'partial.science')
    await exporter.exportTo(request, partial)
    const remaining = await readPackageArchive(partial, join(source.storageRoot, 'partial'))
    expect(new Set(remaining.excludedFiles.map((file) => file.storageKey))).toEqual(
      contentStorageKeys
    )
    expect(remaining.inventory.some((entry) => contentStorageKeys.has(entry.storageKey!))).toBe(
      false
    )
  } finally {
    await exporter.close()
  }

  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const imported = await importer.importFrom(archive)
  const history = await importer.readOrigin(imported)
  expect(history.files.map((file) => file.sourceStorageKey)).toEqual(
    expect.arrayContaining([...contentStorageKeys])
  )
})

it.each([
  'pdf-context',
  'pdf-annotation',
  'text-annotation',
  'image-annotation',
  'image-task',
  'image-task-restart',
  'image-task-error'
] as const)('includes a foreign immutable file referenced only by %s', async (kind) => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'References' } })
  const isImageTask = kind.startsWith('image-task')
  const filename = isImageTask ? 'image.png' : 'paper.pdf'
  const pixel = (background: string): ReturnType<typeof sharp> =>
    sharp({ create: { width: 1, height: 1, channels: 3, background } })
  const content = isImageTask
    ? await pixel('black').png().toBuffer()
    : Buffer.from('%PDF-1.4\nfixture evidence\n%%EOF')
  const storageKey = `uploads/project-1/foreign-session/file-1/versions/version-1/${filename}`
  await mkdir(dirname(join(source.storageRoot, storageKey)), { recursive: true })
  await writeFile(join(source.storageRoot, storageKey), content)
  await source.client.fileOriginSession.create({
    data: { projectId: 'project-1', sessionId: 'foreign-session' }
  })
  await source.client.uploadFile.create({
    data: {
      id: 'file-1',
      projectId: 'project-1',
      sessionId: 'foreign-session',
      filename,
      originalFilename: filename,
      versions: {
        create: {
          id: 'version-1',
          versionNumber: 1,
          state: 'ready',
          contentStorageKey: storageKey,
          filename,
          originalFilename: filename,
          contentType: isImageTask ? 'image/png' : 'application/pdf',
          sizeBytes: BigInt(content.length),
          checksum: sha256(content)
        }
      }
    }
  })
  await source.client.uploadFile.update({
    where: { id: 'file-1' },
    data: { currentVersionId: 'version-1' }
  })
  const fileSource = {
    kind: 'upload-version' as const,
    projectId: 'project-1',
    sessionId: 'foreign-session',
    versionId: 'version-1',
    name: filename,
    path: createUploadVersionReference('version-1', {
      projectId: 'project-1',
      sessionId: 'foreign-session',
      fileId: 'file-1'
    }),
    checksum: sha256(content)
  }
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Read the evidence',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'question',
        role: 'user',
        content: 'Explain the reference',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        ...(kind === 'pdf-context'
          ? {
              pdfContext: {
                version: 1,
                bindings: [
                  {
                    version: 1,
                    bindingId: 'binding-1',
                    sourceKind: 'upload-version',
                    sourceFileId: 'file-1',
                    sourceVersionId: 'version-1',
                    sourceSessionId: 'foreign-session',
                    name: filename,
                    mimeType: 'application/pdf',
                    sizeBytes: content.length,
                    checksum: sha256(content),
                    linkedAt: 1
                  }
                ]
              }
            }
          : {}),
        annotations:
          kind === 'pdf-annotation'
            ? [
                {
                  id: 'annotation-1',
                  kind: 'pdf',
                  target: 'agent',
                  source: fileSource,
                  selector: {
                    kind: 'text',
                    pageNumber: 1,
                    exact: 'evidence',
                    position: { start: 0, end: 8 },
                    quads: [{ x: 0, y: 0, width: 0.5, height: 0.1 }],
                    extractorVersion: 'fixture'
                  }
                }
              ]
            : kind === 'text-annotation'
              ? [
                  {
                    id: 'annotation-1',
                    kind: 'text',
                    target: 'agent',
                    quote: 'evidence',
                    source: {
                      kind: 'project-file',
                      projectId: 'project-1',
                      path: fileSource.path
                    }
                  }
                ]
              : kind === 'image-annotation'
                ? [
                    {
                      id: 'annotation-1',
                      kind: 'image-point',
                      target: 'agent',
                      note: 'evidence',
                      source: { ...fileSource, mimeType: 'image/png' },
                      point: { x: 0.5, y: 0.5 },
                      naturalSize: { width: 100, height: 100 }
                    }
                  ]
                : []
      }
    ]
  })
  const writeEdit = async (
    input: ImageTask['edit']['source'],
    color: string,
    prompt: string
  ): Promise<ImageTaskResult> => {
    const authority = new ImmutableInputAuthority({
      storageRoot: source.storageRoot,
      managedFileVersions: new ManagedFileVersionService({
        storageRoot: source.storageRoot,
        getClient: async () => source.client
      })
    })
    const inputFile = await authority.resolveVersion({
      projectId: input.projectId,
      sourceKind: input.sourceKind,
      expectedSourceFileId: input.sourceFileId,
      inputFileVersionId: input.sourceVersionId
    })
    const jpeg = await pixel(color).jpeg().toBuffer()
    const id = crypto.randomUUID()
    const output = await source.repository.writeAppGeneratedVersion({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactStorageSessionId: 'session-1',
      artifactRunId: id,
      imageTaskId: id,
      rootFrameId: 'root-frame-session-1',
      agentFrameId: 'root-frame-session-1',
      messageBranchId: 'message-branch-session-1',
      runtimeSegmentId: null,
      promptMessageId: null,
      filename: 'image.jpg',
      content: jpeg,
      contentType: 'image/jpeg',
      producer: {
        kind: 'connector',
        connectorId: 'image-model',
        toolId: 'edit_image',
        invocationId: id,
        implementationVersion: '1',
        normalizedArguments: {
          imageTaskId: id,
          imageServiceId: 'version-1',
          sourceVersionId: input.sourceVersionId
        },
        inputFiles: [inputFile!]
      }
    })
    await source.repository.publishImageTaskVersion({
      projectId: 'project-1',
      appSessionId: 'session-1',
      taskId: id,
      versionId: output.versionId,
      sourceVersionId: input.sourceVersionId
    })
    const { artifactId, versionId, versionNumber, name, mimeType, size, checksum } = output
    const result = { artifactId, versionId, versionNumber, name, mimeType, size, checksum }
    await writeStoredImageTask(source.storageRoot, {
      id,
      projectId: 'project-1',
      sessionId: 'session-1',
      frameId: 'root-frame-session-1',
      branchId: 'message-branch-session-1',
      prompt,
      executionModel: { provider: 'Archive image service', model: 'version-1' },
      state: 'succeeded',
      result,
      createdAt: 1,
      updatedAt: 2,
      edit: {
        version: 1,
        source: input,
        model: { serviceId: '11111111-1111-4111-8111-111111111111', modelId: 'version-1' },
        options: { size: 'version-1' },
        naturalSize: { width: 1, height: 1 },
        regions: []
      }
    })
    return result
  }
  if (isImageTask) {
    const first = await writeEdit(
      {
        projectId: 'project-1',
        sourceSessionId: 'foreign-session',
        sourceKind: 'upload-version',
        sourceFileId: 'file-1',
        sourceVersionId: 'version-1',
        name: filename,
        mimeType: 'image/png'
      },
      'white',
      'Keep version-1'
    )
    if (kind === 'image-task') {
      const parent = {
        projectId: 'project-1',
        sourceSessionId: 'session-1',
        sourceKind: 'artifact-version' as const,
        sourceFileId: first.artifactId,
        sourceVersionId: first.versionId,
        name: first.name,
        mimeType: 'image/jpeg' as const
      }
      await writeEdit(parent, 'blue', 'Blue variant')
      await writeEdit(parent, 'green', 'Green variant')
    }
  }
  const recovered = vi.fn()
  const taskOwner = new ImageTaskOwner({
    verifyResults: (tasks) => source.repository.verifyImageTaskResults(tasks),
    root: () => source.storageRoot,
    retainWrite: () => () => {},
    mutate: (_scope, work) => work(),
    authorize: async () => {},
    prepare: async () => {
      throw new Error('Export must not generate images')
    },
    recover: recovered,
    reportError: (error) => {
      throw error
    }
  })
  if (kind === 'image-task-restart') {
    const [task] = await readStoredImageTasks(source.storageRoot, {
      projectId: 'project-1',
      sessionId: 'session-1'
    })
    recovered.mockResolvedValue(task.result)
    await writeStoredImageTask(source.storageRoot, { ...task, state: 'running', result: undefined })
  }
  if (kind === 'image-task-error') {
    const [task] = await readStoredImageTasks(source.storageRoot, {
      projectId: 'project-1',
      sessionId: 'session-1'
    })
    await writeStoredImageTask(source.storageRoot, {
      ...task,
      state: 'failed',
      result: undefined,
      error: {
        code: 'QUOTA_EXCEEDED',
        httpStatus: 429,
        providerCode: 'SetLimitExceeded',
        requestId: '31f808fd-8eef-9004-b128-deaf00000000'
      }
    })
  }
  const archive = join(source.storageRoot, 'reference.science')
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client,
    readImageTasks: (scope) => taskOwner.list(scope)
  })
  if (kind === 'image-task') {
    const [task] = await readStoredImageTasks(source.storageRoot, {
      projectId: 'project-1',
      sessionId: 'session-1'
    })
    const row = await source.client.artifactVersion.findUniqueOrThrow({
      where: { id: task.result!.versionId }
    })
    const file = join(source.storageRoot, ...row.contentStorageKey.split('/'))
    const original = await readFile(file)
    const changed = Buffer.from(original)
    changed[changed.length - 1] ^= 1
    try {
      await expect(
        exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
          onProgress: ({ phase }) => {
            if (phase === 'validating') writeFileSync(file, changed)
          }
        })
      ).rejects.toThrow('changed during export')
    } finally {
      await writeFile(file, original)
    }
  }
  await exporter.prepareExport({ projectId: 'project-1', sessionId: 'session-1' })
  await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  expect(recovered).toHaveBeenCalledTimes(kind === 'image-task-restart' ? 1 : 0)
  if (kind === 'image-task') {
    const directory = join(source.storageRoot, 'mismatched-source')
    const manifest = await readPackageArchive(archive, directory)
    const records = parseNativeRecords(
      JSON.parse(await readFile(join(directory, 'records.json'), 'utf8'))
    )
    const first = records.imageTasks!.find(
      (task) => task.edit.source.sourceKind === 'upload-version'
    )!
    const child = records.imageTasks!.find(
      (task) => task.edit.source.sourceKind === 'artifact-version'
    )!
    child.state = 'outcome-unknown'
    child.result = undefined
    child.edit.source = first.edit.source
    await expect(validatePackageRecords(directory, manifest, records)).rejects.toThrow(
      'Image task output does not match its source Version.'
    )
  }
  await taskOwner.close()
  const readImportedTasks = vi.fn(async () => {
    throw new Error('Imported history is read-only')
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client,
    readImageTasks: readImportedTasks
  })
  const imported = await importer.importFrom(archive)
  await importer.prepareExport(imported)
  expect(readImportedTasks).not.toHaveBeenCalled()
  const origin = await importer.readOrigin(imported)
  expect(origin.identities['version-1']).toBeDefined()
  const version = await target.client.uploadVersion.findUniqueOrThrow({
    where: { id: origin.identities['version-1'] }
  })
  expect(await readFile(join(target.storageRoot, version.contentStorageKey))).toEqual(content)
  const session = await new SessionRepository(target.storageRoot).loadSession(
    imported.projectId,
    imported.sessionId
  )
  if (kind === 'pdf-context')
    expect(session?.messages[0].pdfContext?.bindings[0].sourceVersionId).toBe(version.id)
  else if (isImageTask) {
    const task = (await readStoredImageTasks(target.storageRoot, imported)).find(
      (entry) => entry.edit.source.sourceKind === 'upload-version'
    )!
    expect(task.edit.source.sourceVersionId).toBe(version.id)
    expect(task.edit.model.modelId).toBe('version-1')
    expect(task.executionModel).toEqual({ provider: 'Archive image service', model: 'version-1' })
    if (task.result) {
      const resultVersion = await target.client.artifactVersion.findUniqueOrThrow({
        where: { id: task.result.versionId }
      })
      expect(JSON.parse(resultVersion.evidenceJson!)).toMatchObject({
        connector_execution: {
          normalized_arguments: { imageServiceId: 'version-1', imageTaskId: task.id }
        }
      })
    }
    expect(task.edit.options.size).toBe('version-1')
    expect(task.prompt).toBe('Keep version-1')
    if (kind === 'image-task-error')
      expect(task.error).toEqual({
        code: 'QUOTA_EXCEEDED',
        httpStatus: 429,
        providerCode: 'SetLimitExceeded',
        requestId: '31f808fd-8eef-9004-b128-deaf00000000'
      })
  } else expect(session?.messages[0].annotations).toHaveLength(1)
  const fork = await importer.fork(imported)
  const forkOrigin = await importer.readOrigin(fork)
  const forkSession = (await new SessionRepository(target.storageRoot).loadSession(
    fork.projectId,
    fork.sessionId
  ))!
  const forkVersion = await target.client.uploadVersion.findUniqueOrThrow({
    where: { id: forkOrigin.identities['version-1'] }
  })
  expect(await readFile(join(target.storageRoot, forkVersion.contentStorageKey))).toEqual(content)
  if (kind === 'pdf-context') {
    const binding = forkSession.messages[0].pdfContext!.bindings[0]
    expect(binding.sourceVersionId).toBe(forkVersion.id)
    expect(binding.bindingId).not.toBe(session!.messages[0].pdfContext!.bindings[0].bindingId)
  } else if (isImageTask) {
    const task = (await readStoredImageTasks(target.storageRoot, fork)).find(
      (entry) => entry.edit.source.sourceKind === 'upload-version'
    )!
    const previous = (await readStoredImageTasks(target.storageRoot, imported)).find(
      (entry) => entry.edit.source.sourceKind === 'upload-version'
    )!
    expect(task.edit.source.sourceVersionId).toBe(forkVersion.id)
    expect(task.id).not.toBe(previous.id)
    expect(task.edit).not.toHaveProperty('id')
    expect(task.edit.model.modelId).toBe('version-1')
    if (kind === 'image-task') {
      const originals = await readStoredImageTasks(source.storageRoot, {
        projectId: 'project-1',
        sessionId: 'session-1'
      })
      for (const [scope, mapping] of [
        [imported, origin.identities],
        [fork, forkOrigin.identities]
      ] as const) {
        const restored = await readStoredImageTasks(target.storageRoot, scope)
        await target.repository.verifyImageTaskResults(restored)
        expect(restored).toHaveLength(3)
        for (const original of originals) {
          const result = original.result!
          const copy = restored.find((entry) => entry.prompt === original.prompt)!
          expect(copy.edit.source.sourceVersionId).toBe(
            mapping[original.edit.source.sourceVersionId]
          )
          expect(copy.edit.source.sourceFileId).toBe(mapping[original.edit.source.sourceFileId])
          expect(copy.result).toMatchObject({
            artifactId: mapping[result.artifactId],
            versionId: mapping[result.versionId],
            versionNumber: result.versionNumber,
            checksum: result.checksum,
            mimeType: 'image/jpeg'
          })
          const row = await target.client.artifactVersion.findUniqueOrThrow({
            where: { id: copy.result!.versionId }
          })
          expect(sha256(await readFile(join(target.storageRoot, row.contentStorageKey)))).toBe(
            result.checksum
          )
        }
      }
    }
  } else {
    const annotation = forkSession.messages[0].annotations![0]
    expect(annotation.id).not.toBe(session!.messages[0].annotations![0].id)
    if (annotation.source.kind === 'project-file')
      expect(annotation.source.path).toContain(forkVersion.id)
    else expect(annotation.source).toMatchObject({ versionId: forkVersion.id })
  }
  if (kind === 'image-task-restart') {
    const edge = await source.client.artifactVersionInput.findFirstOrThrow({
      where: { sourceUploadVersionId: 'version-1' }
    })
    const query = {
      projectId: 'project-1',
      versionId: edge.artifactVersionId,
      direction: 'up'
    } as const
    await source.client.artifactVersionInput.update({
      where: { id: edge.id },
      data: { sourceCreatedAt: null }
    })
    await expect(source.repository.readDependencyRelations(query)).resolves.toMatchObject([
      { dependsOnVersionId: 'version-1' }
    ])
    await source.client.artifactVersionInput.update({
      where: { id: edge.id },
      data: { sourceCreatedAt: new Date(0) }
    })
    await expect(source.repository.readDependencyRelations(query)).rejects.toThrow(
      'Artifact dependency relation is corrupt'
    )
  }
})

it('excludes local Plan and AskUser ownership and receipts from the archive and resulting Fork', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  initDataRoot(target.storageRoot)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  const scope = { projectId: 'project-1', sessionId: 'session-1' }
  const sourceSessions = new SessionRepository(source.storageRoot)
  const document = {
    schema_version: 1 as const,
    task_summary: 'Compare groups.',
    phases: [
      {
        name: 'Analysis',
        delegations: [
          {
            name: 'Comparison',
            steps: [{ title: 'Compare groups', description: 'Compute group means.' }]
          }
        ]
      }
    ],
    desired_outputs: ['Group means'],
    feasibility: { confidence: 'high' as const, rationale: 'The two groups are available.' }
  }
  const content = JSON.stringify(document, null, 2)
  await source.compatibilityRepository.writePendingFile({
    projectId: scope.projectId,
    sessionId: 'artifact-session-1',
    runId: 'artifact-run-1',
    filename: 'plan.json',
    mimeType: 'application/json',
    source: { kind: 'inline', content, encoding: 'utf8' }
  })
  const version = await source.repository.createVersion(
    createArtifactVersionRequest({
      filename: 'plan.json',
      contentType: 'application/json',
      promptMessageId: 'plan-prompt'
    })
  )
  await sourceSessions.saveSession({
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Plan outcome',
    cwd: '',
    status: 'idle',
    messages: [
      {
        id: 'plan-prompt',
        role: 'user',
        content: 'Compare groups.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    activities: [
      {
        id: 'question-tool',
        kind: 'tool',
        title: 'Choose a statistic',
        status: 'completed',
        promptMessageId: 'plan-prompt',
        sortIndex: 0,
        eventIds: [],
        createdAt: 2,
        updatedAt: 2,
        elicitation: {
          message: 'Choose a statistic',
          fields: [{ id: 'method', label: 'Statistic', kind: 'text' }],
          state: 'answered',
          answers: [{ fieldId: 'method', value: 'Median' }],
          taskRequestId: 'local-question-id',
          taskRunId: 'local-question-run',
          taskResponse: {
            action: 'accept',
            source: 'user_relay',
            reviewedRevision: 1,
            checksum: 'a'.repeat(64)
          }
        }
      }
    ],
    createdAt: 1,
    updatedAt: 2,
    runtimeContext: {
      version: 1,
      revision: 1,
      delegatedWork: {
        records: [],
        questionRequests: [
          {
            requestId: 'child-question',
            canonicalDigest: 'b'.repeat(64),
            sourceFrameId: 'child-frame',
            sourceAttemptId: 'child-attempt',
            sourceRuntimeSegmentId: 'child-runtime',
            sourceMessageBranchId: 'child-branch',
            rootOriginMessageId: 'plan-prompt',
            rootBranchId: 'root-branch',
            sourceName: 'Statistics',
            questions: [
              {
                question: 'Which statistic?',
                options: [{ label: 'Median' }, { label: 'Mean' }]
              }
            ],
            askedAt: 1,
            status: 'confirmed',
            draftAnswers: [],
            draftQuestionIndex: 0,
            answers: [{ questionIndex: 0, value: 'Median' }],
            respondedAt: 2,
            continuationAttemptId: 'continued-child-attempt',
            taskResponse: { source: 'known_context', reviewedRevision: 1, checksum: 'c'.repeat(64) }
          }
        ]
      },
      plan: {
        artifactId: version.artifactId,
        artifactVersionId: version.versionId,
        artifactChecksum: sha256(content),
        document,
        approval: 'approved',
        originatingPromptMessageId: 'plan-prompt',
        originatingTaskRunId: 'local-plan-run',
        stepStatuses: {},
        externalResponse: {
          source: 'user_relay',
          action: 'approved',
          reviewedRevision: 0,
          commandId: 'local-plan-receipt',
          promptMessageId: 'plan-prompt',
          handedOff: true
        }
      }
    }
  })
  const saved = await sourceSessions.loadSession(scope.projectId, scope.sessionId)
  expect(saved?.runtimeContext).toMatchObject({
    plan: {
      originatingTaskRunId: 'local-plan-run',
      externalResponse: { commandId: 'local-plan-receipt' }
    },
    delegatedWork: { questionRequests: [{ taskResponse: { source: 'known_context' } }] }
  })
  expect(saved?.activities?.[0].elicitation?.taskRunId).toBe('local-question-run')
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const archive = join(source.storageRoot, 'plan.science')
  try {
    await exporter.exportTo(scope, archive)
    const expanded = join(source.storageRoot, 'plan-expanded')
    await readPackageArchive(archive, expanded, new AbortController().signal)
    const stored = await readFile(join(expanded, 'session.json'), 'utf8')
    expect(stored).not.toContain('local-plan-receipt')
    expect(stored).not.toContain('externalResponse')
    expect(stored).not.toContain('local-question-id')
    expect(stored).not.toContain('local-question-run')
    expect(stored).not.toContain('local-plan-run')
    expect(stored).not.toContain('taskResponse')
    expect(stored).not.toContain('c'.repeat(64))
    expect(stored).toContain('Which statistic?')
    const imported = await importer.importFrom(archive)
    const forked = await importer.fork(imported)
    const forkedSession = await new SessionRepository(target.storageRoot).loadSession(
      forked.projectId,
      forked.sessionId
    )
    expect(forkedSession).toBeDefined()
    expect(JSON.stringify(forkedSession)).not.toContain('local-plan-receipt')
    expect(JSON.stringify(forkedSession)).not.toContain('local-question-id')
    expect(JSON.stringify(forkedSession)).not.toContain('local-question-run')
    expect(JSON.stringify(forkedSession)).not.toContain('local-plan-run')
    expect(JSON.stringify(forkedSession)).not.toContain('taskResponse')
    expect(forkedSession?.activities?.[0].elicitation?.answers).toEqual([
      { fieldId: 'method', value: 'Median' }
    ])
  } finally {
    await exporter.close()
    await importer.close()
  }
})

it('drops an undelivered Side Chat relay instead of blocking Session export', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Queued context',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2,
    runtimeContext: {
      version: 1,
      revision: 1,
      sideChatRelays: [
        { id: 'relay-1', sideChatId: 'side-1', text: 'Queued instruction', createdAt: 2 }
      ]
    }
  })
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const archive = join(source.storageRoot, 'queued.science')
  await expect(
    service.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  ).resolves.toBeDefined()
  const expanded = join(source.storageRoot, 'queued-expanded')
  await mkdir(expanded)
  await extractTar({ file: archive, cwd: expanded })
  const envelope = JSON.parse(await readFile(join(expanded, 'session.json'), 'utf8')) as {
    session: { runtimeContext?: { sideChatRelays?: unknown[] } }
  }
  expect(envelope.session.runtimeContext?.sideChatRelays).toBeUndefined()
})

it('blocks recognized sensitive content when forwarding an externally created package', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const target = await createProvenanceTestFixture()
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'External research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const archive = join(source.storageRoot, 'external.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const expanded = join(source.storageRoot, 'external-package')
  await mkdir(expanded)
  await extractTar({ cwd: expanded, file: archive })
  const document = JSON.parse(await readFile(join(expanded, 'session.json'), 'utf8'))
  document.session.title = 'Authorization: Bearer synthetic-private-value'
  await writeFile(join(expanded, 'session.json'), JSON.stringify(document))
  const manifest = JSON.parse(await readFile(join(expanded, 'manifest.json'), 'utf8'))
  manifest.source.title = document.session.title
  for (const entry of manifest.inventory) {
    entry.sizeBytes = (await stat(join(expanded, entry.path))).size
    entry.checksum = await fileChecksum(join(expanded, entry.path))
  }
  await writePackageRoCrateMetadata(
    expanded,
    manifest,
    JSON.parse(await readFile(join(expanded, 'records.json'), 'utf8'))
  )
  await writeFile(join(expanded, 'manifest.json'), JSON.stringify(manifest))
  await createTar({ cwd: expanded, file: archive, gzip: true }, [
    'manifest.json',
    ...manifest.inventory.map((entry: { path: string }) => entry.path)
  ])
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const imported = await importer.importFrom(archive)
  await expect(
    importer.exportTo(imported, join(target.storageRoot, 'forward.science'))
  ).rejects.toThrow('Sensitive content detected')
  expect((await importer.readOrigin(imported)).sourceManifest.source.title).toBe(
    document.session.title
  )
})

it('includes retained Notebook bytes in the content-selection summary even without optional files', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Workspace evidence' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Results',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  const key = 'notebooks/project-1/session-1/data/result.csv'
  await mkdir(dirname(join(source.storageRoot, key)), { recursive: true })
  await writeFile(join(source.storageRoot, key), Buffer.alloc(1024, 'a'))
  const choose = vi.fn(async () => [])
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  await service.exportTo(
    { projectId: 'project-1', sessionId: 'session-1' },
    join(source.storageRoot, 'results.science'),
    { selectFiles: choose }
  )
  expect(choose).toHaveBeenCalledWith(
    [],
    expect.any(AbortSignal),
    expect.objectContaining({
      retainedFiles: [expect.objectContaining({ storageKey: key, sizeBytes: 1024 })],
      metadataBytes: expect.any(Number)
    }),
    'Results'
  )
})

it.each(['accept', 'reject', 'cancel'] as const)(
  'owns the reviewed import staging through %s',
  async (decision) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Reviewed import' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Reviewed bytes',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    const archive = join(source.storageRoot, 'reviewed.science')
    await new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
    const controller = new AbortController()
    const confirm = vi.fn(async (preview) => {
      expect(preview.title).toBe('Reviewed bytes')
      await writeFile(archive, 'No longer a readable archive')
      if (decision === 'reject') throw new Error('Import declined')
      if (decision === 'cancel') controller.abort(new Error('Import cancelled'))
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const pending = importer.importFrom(archive, controller.signal, undefined, confirm)
    if (decision === 'accept') {
      const identity = await pending
      expect(
        await new SessionRepository(target.storageRoot).loadSession(
          identity.projectId,
          identity.sessionId
        )
      ).toMatchObject({ title: 'Reviewed bytes' })
    } else {
      await expect(pending).rejects.toThrow(
        decision === 'reject' ? 'Import declined' : 'Import cancelled'
      )
      expect(await new SessionRepository(target.storageRoot).loadAll()).toMatchObject({
        sessions: []
      })
    }
    expect(confirm).toHaveBeenCalledOnce()
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(target.storageRoot, 'session-package-imports'))).toEqual([])
  }
)

it('does not spend processing time while the user chooses export content', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Patient selection' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Patient selection',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  // Make the platform timeout observable by the same fake clock as processing timers.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('Processing deadline elapsed')), ms)
    return controller.signal
  })
  let resume!: () => void
  let selectionSignal: AbortSignal | undefined
  const selection = new Promise<void>((resolve) => {
    resume = resolve
  })
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const pending = service
    .exportTo(
      { projectId: 'project-1', sessionId: 'session-1' },
      join(source.storageRoot, 'patient.science'),
      {
        selectFiles: async (_files, signal) => {
          selectionSignal = signal
          await selection
          return []
        }
      }
    )
    .catch((error: unknown) => error)
  try {
    await vi.waitFor(() => expect(selectionSignal).toBeDefined())
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(selectionSignal?.aborted).toBe(false)
  } finally {
    resume()
    timeout.mockRestore()
    vi.useRealTimers()
  }
  expect(await pending).toMatchObject({ title: 'Patient selection' })
})

it('still aborts processing after the budget expires while copying', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Bounded processing' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Bounded processing',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  const key = 'notebooks/project-1/session-1/data/large.csv'
  await mkdir(dirname(join(source.storageRoot, key)), { recursive: true })
  await writeFile(join(source.storageRoot, key), Buffer.alloc(1024 * 1024, 'a'))
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  let copying = false
  const archive = join(source.storageRoot, 'timed-out.science')
  try {
    await expect(
      service.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
        onProgress: (progress) => {
          if (progress.phase === 'copying' && !copying) {
            copying = true
            vi.advanceTimersByTime(11 * 60_000)
          }
        }
      })
    ).rejects.toThrow(/abort|timed out/i)
  } finally {
    vi.useRealTimers()
  }
  expect(copying).toBe(true)
  await expect(stat(archive)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await stat(join(source.storageRoot, key))).size).toBe(1024 * 1024)
})

type ReproducibilityCase = {
  source: Awaited<ReturnType<typeof createProvenanceTestFixture>>
  archive: string
  version: { artifactId: string; versionId: string }
  row: { contentStorageKey: string; checksum: string | null }
  request: { projectId: string; appSessionId: string; artifactId: string; versionId: string }
  store: InstanceType<
    typeof import('../artifacts/artifact-reproducibility-receipts').ArtifactReproducibilityReceiptStore
  >
  originalReceipt: { receiptChecksum: string }
  failedAttempt: { attemptId: string }
  batch: unknown
  lock: string
  lockChecksum: string
  output: Buffer
  listArtifactReproducibilityReceipts: typeof import('../artifacts/artifact-reproducibility-receipts').listArtifactReproducibilityReceipts
  getArtifactReproducibilityCheckLog: typeof import('../artifacts/artifact-reproducibility-receipts').getArtifactReproducibilityCheckLog
  getArtifactReproducibilityOutput: typeof import('../artifacts/artifact-reproducibility-receipts').getArtifactReproducibilityOutput
}

async function createReproducibilityCase(omitOutput: boolean): Promise<ReproducibilityCase> {
  const {
    ArtifactReproducibilityReceiptStore,
    listArtifactReproducibilityReceipts,
    getArtifactReproducibilityCheckLog,
    getArtifactReproducibilityOutput
  } = await import('../artifacts/artifact-reproducibility-receipts')
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  await source.client.project.create({ data: { id: 'project-1', name: 'Probe' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Probe',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: []
  })
  await source.stagePng('probe')
  const version = await source.repository.createVersion(createArtifactVersionRequest())
  const row = await source.client.artifactVersion.findUniqueOrThrow({
    where: { id: version.versionId }
  })
  const request = {
    projectId: 'project-1',
    appSessionId: 'session-1',
    artifactId: version.artifactId,
    versionId: version.versionId
  }
  const store = new ArtifactReproducibilityReceiptStore({
    resolveVersionDirectory: async () => dirname(join(source.storageRoot, row.contentStorageKey))
  })
  const lock = JSON.stringify({
    schemaVersion: 1,
    format: 'environment-lock-bundle',
    kernelKind: 'python',
    environmentName: 'default-python',
    components: [
      {
        ecosystem: 'conda',
        format: 'conda-explicit-md5',
        resolution: 'locked',
        explicitLock:
          '@EXPLICIT\nhttps://repo.example.test/python-3.12.conda#0123456789abcdef0123456789abcdef\n',
        packages: ['python']
      }
    ]
  })
  const lockChecksum = sha256(lock)
  await mkdir(join(source.storageRoot, 'runtime/provenance/environment-locks'), {
    recursive: true
  })
  await writeFile(
    join(source.storageRoot, 'runtime/provenance/environment-locks', `${lockChecksum}.json`),
    lock
  )
  const output = Buffer.from('source result\n')
  expect(await store.retainOutput(request, output)).toBe(true)
  const originalReceipt = await store.append(request, {
    schemaVersion: 1,
    receiptId: 'probe-check',
    startedAt: '2026-09-02T00:00:00.000Z',
    completedAt: '2026-09-02T00:01:00.000Z',
    outcome: 'different',
    artifactVersion: { ...request, targetChecksum: row.checksum! },
    frontier: { frontierId: 'original-inputs', claimScope: 'end-to-end' },
    recipe: { recipeId: 'b'.repeat(64), graphChecksum: 'c'.repeat(64) },
    environmentLocks: [
      {
        requirementId: 'python:analysis',
        kernelKind: 'python',
        environmentName: 'default-python',
        lockChecksum
      }
    ],
    completedStepIds: ['notebook:run-1'],
    comparisons: [
      {
        stepId: 'notebook:run-1',
        entityId: 'file-1',
        relativePath: 'result.csv',
        expectedChecksum: 'e'.repeat(64),
        expectedSizeBytes: output.length,
        actualChecksum: sha256(output),
        actualSizeBytes: output.length,
        status: 'different',
        reason: 'checksum-mismatch',
        outputCaptured: true
      }
    ]
  })
  const failedAttempt = await store.recordFailure(
    request,
    {
      attemptId: 'failed-source-check',
      startedAt: '2026-09-02T00:04:00.000Z',
      completedAt: '2026-09-02T00:05:00.000Z',
      artifactVersion: request,
      frontierId: 'original-inputs',
      phase: 'restoring-environments'
    },
    { entries: [], truncated: false }
  )
  expect((await store.list(request)).receipts).toHaveLength(1)
  const { SessionReproducibilityStore } = await import('../artifacts/session-reproducibility-store')
  const batch = {
    batchId: 'source-batch',
    projectId: request.projectId,
    appSessionId: request.appSessionId,
    createdAt: '2026-09-02T00:00:00.000Z',
    status: 'completed' as const,
    targets: [
      {
        artifactId: request.artifactId,
        versionId: request.versionId,
        name: 'probe.png',
        status: 'different' as const,
        receiptChecksum: originalReceipt.receiptChecksum
      }
    ]
  }
  await new SessionReproducibilityStore(source.storageRoot).save(batch)
  const archive = join(source.storageRoot, `probe-${omitOutput ? 'omitted' : 'complete'}.science`)
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive, {
    selectFiles: async (files) => {
      const reproduced = files.filter((file) => file.source === 'reproducibility')
      expect(reproduced).toHaveLength(1)
      return omitOutput ? reproduced.map((file) => file.storageKey) : []
    }
  })
  return {
    source,
    archive,
    version,
    row,
    request,
    store,
    originalReceipt,
    failedAttempt,
    batch,
    lock,
    lockChecksum,
    output,
    listArtifactReproducibilityReceipts,
    getArtifactReproducibilityCheckLog,
    getArtifactReproducibilityOutput
  }
}

const reproducibilityCases = new Map<boolean, ReturnType<typeof createReproducibilityCase>>()
const getReproducibilityCase = (
  omitOutput: boolean
): ReturnType<typeof createReproducibilityCase> => {
  const existing = reproducibilityCases.get(omitOutput)
  if (existing) return existing
  const created = createReproducibilityCase(omitOutput)
  reproducibilityCases.set(omitOutput, created)
  return created
}

afterAll(async () => {
  const cases = await Promise.all(reproducibilityCases.values())
  await Promise.all(cases.map(({ source }) => source.dispose()))
})

// Each lifecycle scenario starts from a shared immutable package for each selection mode. The
// target fixture remains isolated so rollback, reuse and deletion assertions stay independent.
it.each(
  [false, true].flatMap((omitOutput) =>
    (['reuse', 'rollback', 'forward-and-delete'] as const).map((scenario) => ({
      omitOutput,
      scenario
    }))
  )
)(
  'preserves source reproducibility receipts and logs with omitted outputs=$omitOutput ($scenario)',
  async ({ omitOutput, scenario }) => {
    const {
      source,
      archive,
      version,
      request,
      store,
      originalReceipt,
      failedAttempt,
      batch,
      lock,
      lockChecksum,
      output,
      listArtifactReproducibilityReceipts,
      getArtifactReproducibilityCheckLog,
      getArtifactReproducibilityOutput
    } = await getReproducibilityCase(omitOutput)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(target)
    const extracted = join(source.storageRoot, `extracted-${scenario}`)
    await mkdir(extracted)
    await extractTar({ file: archive, cwd: extracted })
    const manifest = JSON.parse(await readFile(join(extracted, 'manifest.json'), 'utf8'))
    expect(
      JSON.parse(await readFile(join(extracted, 'records.json'), 'utf8')).reproducibility
        .sourceSessionCheck
    ).toEqual(batch)
    const receipts = manifest.inventory.filter((entry: { storageKey?: string }) =>
      entry.storageKey?.includes('reproducibility-checks')
    )
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const imported = await importer.importFrom(archive)
    const origin = await importer.readOrigin(imported)
    const importedRow = await target.client.artifactVersion.findUniqueOrThrow({
      where: { id: origin.identities[version.versionId] }
    })
    const scope = {
      projectId: imported.projectId,
      appSessionId: imported.sessionId,
      artifactId: origin.identities[version.artifactId],
      versionId: importedRow.id
    }
    const after = await listArtifactReproducibilityReceipts(target.repository, scope)
    expect(receipts.length).toBeGreaterThan(0)
    expect(after.receipts).toEqual([originalReceipt])
    expect(after.latestFailedAttempt).toEqual(failedAttempt)
    expect(
      await getArtifactReproducibilityCheckLog(target.repository, {
        ...scope,
        attemptId: failedAttempt.attemptId
      })
    ).toEqual(await store.getCheckLog({ ...request, attemptId: failedAttempt.attemptId }))
    expect(after.sourceArtifactVersion).toEqual(request)
    expect(
      await readFile(
        join(
          dirname(join(target.storageRoot, importedRow.contentStorageKey)),
          'reproducibility-locks',
          `${lockChecksum}.json`
        ),
        'utf8'
      )
    ).toBe(lock)
    expect(
      await stat(join(target.storageRoot, 'runtime/provenance/environment-locks')).catch(
        () => undefined
      )
    ).toBeUndefined()
    expect(
      await getArtifactReproducibilityCheckLog(target.repository, {
        ...scope,
        receiptChecksum: originalReceipt.receiptChecksum
      })
    ).toEqual(
      await store.getCheckLog({ ...request, receiptChecksum: originalReceipt.receiptChecksum })
    )
    if (omitOutput) {
      await expect(
        getArtifactReproducibilityOutput(
          target.repository,
          scope,
          originalReceipt.receiptChecksum,
          'file-1'
        )
      ).rejects.toThrow('not included')
      expect(
        manifest.excludedFiles.some((file: { filename: string }) => file.filename === 'result.csv')
      ).toBe(true)
    } else {
      await expect(
        getArtifactReproducibilityOutput(
          target.repository,
          scope,
          originalReceipt.receiptChecksum,
          'file-1'
        )
      ).resolves.toEqual(output)
    }
    if (scenario === 'reuse') {
      const reusedSession = {
        id: 'reuse-source',
        projectId: imported.projectId,
        title: 'Reuse evidence',
        cwd: '',
        status: 'idle' as const,
        messages: [
          {
            id: 'reuse-message',
            role: 'user' as const,
            content: 'Inspect retained evidence',
            status: 'complete' as const,
            eventIds: [],
            createdAt: 1,
            updatedAt: 1,
            delegatedInputVersionIds: [importedRow.id]
          }
        ],
        createdAt: 1,
        updatedAt: 2
      }
      await new SessionRepository(target.storageRoot).saveSession(reusedSession)
      const reusedArchive = join(target.storageRoot, 'reused.science')
      await importer.exportTo(
        { projectId: imported.projectId, sessionId: reusedSession.id },
        reusedArchive
      )
      const reuseTarget = await createProvenanceTestFixture()
      initDataRoot(reuseTarget.storageRoot)
      fixtures.push(reuseTarget)
      const reuseService = new SessionPackageService({
        storageRoot: reuseTarget.storageRoot,
        getClient: async () => reuseTarget.client
      })
      const reusedImport = await reuseService.importFrom(reusedArchive)
      const reusedOrigin = await reuseService.readOrigin(reusedImport)
      const reusedScope = {
        projectId: reusedImport.projectId,
        appSessionId: reusedOrigin.identities[scope.appSessionId],
        artifactId: reusedOrigin.identities[scope.artifactId],
        versionId: reusedOrigin.identities[scope.versionId]
      }
      expect(
        (await listArtifactReproducibilityReceipts(reuseTarget.repository, reusedScope)).receipts
      ).toEqual([originalReceipt])
      await new SessionRepository(target.storageRoot).deleteSession(
        imported.projectId,
        reusedSession.id
      )
    } else if (scenario === 'rollback') {
      const rollbackTarget = await createProvenanceTestFixture()
      initDataRoot(rollbackTarget.storageRoot)
      fixtures.push(rollbackTarget)
      const rollbackService = new SessionPackageService({
        storageRoot: rollbackTarget.storageRoot,
        getClient: async () => rollbackTarget.client
      })
      await expect(
        rollbackService.importFrom(archive, undefined, (progress) => {
          if (progress.phase === 'importing') throw new Error('Stop before publication')
        })
      ).rejects.toThrow('Stop before publication')
      expect(await rollbackTarget.client.artifactVersion.count()).toBe(0)
      expect(await readdir(join(rollbackTarget.storageRoot, 'artifacts')).catch(() => [])).toEqual(
        []
      )
    } else {
      const forwarded = join(target.storageRoot, 'forwarded.science')
      await importer.exportTo(imported, forwarded)
      const forwardedRoot = join(target.storageRoot, 'forwarded')
      await mkdir(forwardedRoot)
      await extractTar({ file: forwarded, cwd: forwardedRoot })
      expect(await readFile(join(forwardedRoot, 'records.json'), 'utf8')).toBe(
        await readFile(join(extracted, 'records.json'), 'utf8')
      )
      const { SessionProjectionRepository } = await import('../session-persistence/projection')
      const sessions = new SessionRepository(
        target.storageRoot,
        {},
        new SessionProjectionRepository(async () => target.client)
      )
      const session = await sessions.loadSession(imported.projectId, imported.sessionId)
      await importer.prepareSessionDeletion(session!)
      await sessions.deleteSession(imported.projectId, imported.sessionId)
      await importer.recover({ collectDeletedPackages: true })
      await expect(
        stat(dirname(join(target.storageRoot, importedRow.contentStorageKey)))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await target.client.artifactVersion.count()).toBe(0)
    }
    expect(
      await readFile(
        join(source.storageRoot, 'runtime/provenance/environment-locks', `${lockChecksum}.json`),
        'utf8'
      )
    ).toBe(lock)
  },
  // Multiple real archive imports each migrate a validation database; hosted Windows I/O
  // exceeded 60 seconds even with one worker. Keep this bound local to these round trips.
  process.platform === 'win32' ? 120_000 : 60_000
)

it('retains a later Version lock when an earlier owner cannot supply the same checksum', async () => {
  const { ArtifactReproducibilityReceiptStore } =
    await import('../artifacts/artifact-reproducibility-receipts')
  const fixture = await createProvenanceTestFixture()
  initDataRoot(fixture.storageRoot)
  fixtures.push(fixture)
  await fixture.client.project.create({ data: { id: 'project-1', name: 'Lock ownership' } })
  await new SessionRepository(fixture.storageRoot).saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Locks',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  for (const filename of ['one.png', 'two.png']) {
    await fixture.stagePng(filename, filename)
    await fixture.repository.createVersion(
      createArtifactVersionRequest({ filename, writeOperationId: filename })
    )
  }
  const rows = await fixture.client.artifactVersion.findMany({ orderBy: { id: 'asc' } })
  expect(rows).toHaveLength(2)
  const lock = JSON.stringify({
    schemaVersion: 1,
    format: 'environment-lock-bundle',
    kernelKind: 'python',
    environmentName: 'analysis',
    components: [
      {
        ecosystem: 'conda',
        format: 'conda-explicit-md5',
        resolution: 'locked',
        explicitLock:
          '@EXPLICIT\nhttps://repo.example.test/python.conda#0123456789abcdef0123456789abcdef\n',
        packages: ['python']
      }
    ]
  })
  const checksum = sha256(lock)
  await mkdir(join(fixture.storageRoot, 'runtime/provenance/environment-locks'), {
    recursive: true
  })
  await writeFile(
    join(fixture.storageRoot, 'runtime/provenance/environment-locks', `${checksum}.json`),
    lock
  )
  for (const [index, row] of rows.entries()) {
    const scope = {
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: row.artifactId,
      versionId: row.id
    }
    const directory = dirname(join(fixture.storageRoot, row.contentStorageKey))
    await new ArtifactReproducibilityReceiptStore({
      resolveVersionDirectory: async () => directory
    }).append(scope, {
      schemaVersion: 1,
      receiptId: `check-${index}`,
      startedAt: '2026-09-02T00:00:00.000Z',
      completedAt: '2026-09-02T00:01:00.000Z',
      outcome: 'matched',
      artifactVersion: { ...scope, targetChecksum: row.checksum! },
      frontier: { frontierId: 'original-inputs', claimScope: 'end-to-end' },
      recipe: { recipeId: 'b'.repeat(64), graphChecksum: 'c'.repeat(64) },
      environmentLocks: [
        {
          requirementId: 'python:analysis',
          kernelKind: 'python',
          environmentName: 'analysis',
          lockChecksum: checksum
        }
      ],
      completedStepIds: ['run'],
      comparisons: [
        {
          stepId: 'run',
          entityId: 'output',
          relativePath: row.filename,
          expectedChecksum: row.checksum!,
          actualChecksum: row.checksum!,
          expectedSizeBytes: Number(row.sizeBytes),
          actualSizeBytes: Number(row.sizeBytes),
          status: 'matched'
        }
      ]
    })
    if (index === 0)
      await writeFile(
        join(directory, 'reproducibility-source.json'),
        JSON.stringify({
          sourceScope: scope,
          entityIds: {},
          omittedOutputChecksums: [],
          lockChecksums: [checksum]
        })
      )
  }
  const archive = join(fixture.storageRoot, 'locks.science')
  await new SessionPackageService({
    storageRoot: fixture.storageRoot,
    getClient: async () => fixture.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const extracted = join(fixture.storageRoot, 'locks-extracted')
  await mkdir(extracted)
  await extractTar({ file: archive, cwd: extracted })
  const records = JSON.parse(await readFile(join(extracted, 'records.json'), 'utf8'))
  expect(records.reproducibility.versions[0].environmentLocks[0].serialized).toBeUndefined()
  expect(records.reproducibility.versions[1].environmentLocks[0].serialized).toBe(lock)
})

it('creates a named destination only after validation and final confirmation', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  const destination = await createProvenanceTestFixture()
  initDataRoot(destination.storageRoot)
  fixtures.push(source, destination)
  await source.client.project.create({ data: { id: 'source', name: 'Original project' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: 'session',
    projectId: 'source',
    title: 'Research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: destination.storageRoot,
    getClient: async () => destination.client
  })
  const archive = join(source.storageRoot, 'research.science')
  await exporter.exportTo({ projectId: 'source', sessionId: 'session' }, archive)
  const target = { projectName: 'Reproduction study' }
  const cancelled = vi.fn(async () => {
    expect(await destination.client.project.count()).toBe(0)
    throw new Error('User cancelled confirmation')
  })
  await expect(
    importer.importFrom(archive, undefined, undefined, cancelled, target)
  ).rejects.toThrow('User cancelled confirmation')
  expect(cancelled).toHaveBeenCalledOnce()
  expect(await destination.client.project.count()).toBe(0)
  const confirmed = vi.fn(async () => {
    expect(await destination.client.project.count()).toBe(0)
  })
  const result = await importer.importFrom(archive, undefined, undefined, confirmed, target)
  expect(confirmed).toHaveBeenCalledOnce()
  expect(await destination.client.project.findMany()).toMatchObject([
    { id: result.projectId, name: target.projectName }
  ])
  expect((await new SessionRepository(destination.storageRoot).loadAll()).sessions).toHaveLength(1)
})

it('compares large Session metadata without allocating serialized comparison copies', async () => {
  const source = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  fixtures.push(source)
  await source.client.project.create({ data: { id: 'project-1', name: 'Metadata' } })
  const request = { projectId: 'project-1', sessionId: 'session-1' }
  const sessions = new SessionRepository(source.storageRoot)
  await sessions.saveSession({
    id: request.sessionId,
    projectId: request.projectId,
    title: 'Metadata',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'message-1',
        role: 'user',
        content: 'research evidence '.repeat(8192),
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 2
      }
    ]
  })
  const service = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const stringify = JSON.stringify
  let serializedBytes = 0
  const serialization = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
    const json = stringify(value, ...args)
    if ((value?.id === request.sessionId || value?.session?.id === request.sessionId) && json)
      serializedBytes += Buffer.byteLength(json)
    return json
  })
  const path = join(source.storageRoot, 'metadata.science')
  let metadataBytes = 0
  try {
    await service.exportTo(request, path, {
      selectFiles: async (_files, _signal, summary) => {
        metadataBytes = summary.metadataBytes
        return []
      }
    })
  } finally {
    serialization.mockRestore()
    await service.close()
  }
  expect(metadataBytes).toBeGreaterThan(256 * 1024)
  // One archive payload is necessary; source consistency checks must not allocate two more.
  expect(serializedBytes).toBeLessThan(2 * metadataBytes)
})

it.each(['inactive branch', 'task history'] as const)(
  'rejects changed %s metadata before replacing an export',
  async (changed) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    fixtures.push(source)
    await source.client.project.create({ data: { id: 'project-1', name: 'Metadata' } })
    const request = { projectId: 'project-1', sessionId: 'session-1' }
    const graph = forkEditedConversationMessage(
      createLinearConversationGraph({
        sessionId: request.sessionId,
        createdAt: 1,
        updatedAt: 2,
        messages: [
          {
            id: 'question',
            role: 'user',
            content: 'research evidence '.repeat(8192),
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 2
          }
        ]
      }),
      'question',
      'Alternative question',
      3
    )
    await new SessionRepository(source.storageRoot).saveSession({
      id: request.sessionId,
      projectId: request.projectId,
      title: 'Metadata',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 3,
      messages: resolveActiveConversationMessages(graph).map(projectConversationMessage),
      conversationGraph: graph
    })
    const archive = join(source.storageRoot, 'metadata.science')
    await writeFile(archive, 'Keep existing export')
    const service = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    try {
      await expect(
        service.exportTo(request, archive, {
          selectFiles: async () => {
            if (changed === 'inactive branch') {
              const path = join(
                source.storageRoot,
                'sessions',
                request.projectId,
                `${request.sessionId}.json`
              )
              const journal = new SessionJournalStore({ maxBytes: MAX_PERSISTED_SESSION_BYTES })
              const authority = await journal.read(path)
              if (!authority) throw new Error('Missing export Session authority')
              const document = structuredClone(
                authority.document
              ) as unknown as PersistedSessionFile
              const inactiveMessage = document.session.conversationGraph.messages.find(
                (message) => message.id === 'question'
              )
              if (!inactiveMessage) throw new Error('Missing inactive branch message')
              inactiveMessage.content += ' changed'
              // Keep active projection, title and timestamps untouched. Journal commits advance
              // revision, which exportRelevantSession excludes from its research-state comparison.
              document.session.revision = authority.revision + 1
              await journal.write(path, {
                document,
                expectedRevision: authority.revision
              })
            } else {
              await new FileTaskRunJournal(source.storageRoot).replace([
                {
                  id: 'task-1',
                  ...request,
                  cwd: '',
                  status: 'completed',
                  startedAt: 1,
                  completedAt: 2,
                  output: 'New result',
                  artifacts: [],
                  preferredComputeHostIds: []
                }
              ])
            }
            return []
          }
        })
      ).rejects.toThrow('The Session changed during export')
      expect(await readFile(archive, 'utf8')).toBe('Keep existing export')
    } finally {
      await service.close()
    }
  }
)

it.each([false, true])(
  'uses a temporary validation database only for native rows (Artifact: %s)',
  async (withArtifact) => {
    const source = await createProvenanceTestFixture()
    initDataRoot(source.storageRoot)
    const target = await createProvenanceTestFixture()
    initDataRoot(target.storageRoot)
    fixtures.push(source, target)
    await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Research',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const notebookKey = 'notebooks/project-1/session-1/data/notes.txt'
    await mkdir(dirname(join(source.storageRoot, notebookKey)), { recursive: true })
    await writeFile(join(source.storageRoot, notebookKey), 'Retained research notes')
    if (withArtifact) {
      await source.stagePng('plot')
      await source.repository.createVersion(createArtifactVersionRequest())
    }
    const databases: boolean[] = []
    const remove = fsPromises.rm
    vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
      if (typeof path === 'string' && path.includes('open-science-package-validation-'))
        databases.push((await readdir(path)).includes('open-science.db'))
      return remove(path, options)
    })
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const archive = join(source.storageRoot, 'research.science')
    try {
      await exporter.exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
      await expect(importer.inspect(archive)).resolves.toMatchObject({ title: 'Research' })
      if (withArtifact) {
        const root = importer.packageTemporaryRoot
        const seed = (await readdir(root)).find((name) =>
          name.startsWith('open-science-package-validation-seed-')
        )!
        await fsPromises.utimes(join(root, seed), new Date(0), new Date(0))
      }
      const imported = await importer.importFrom(archive)
      expect(
        await readFile(
          join(
            target.storageRoot,
            'notebooks',
            imported.projectId,
            imported.sessionId,
            'data/notes.txt'
          ),
          'utf8'
        )
      ).toBe('Retained research notes')
      expect(databases.length).toBeGreaterThan(0)
      expect(databases.every((created) => created === withArtifact)).toBe(true)
      if (!withArtifact) {
        const expanded = join(source.storageRoot, 'expanded-empty-records')
        await mkdir(expanded)
        await extractTar({ cwd: expanded, file: archive })
        const records = JSON.parse(await readFile(join(expanded, 'records.json'), 'utf8'))
        expect(
          Object.values(records.tables).every((rows) => Array.isArray(rows) && rows.length === 0)
        ).toBe(true)
        records.reproducibility = {
          versions: [],
          sourceSessionCheck: {
            batchId: 'foreign-check',
            projectId: 'another-project',
            appSessionId: 'session-1',
            createdAt: '2026-09-02T00:00:00.000Z',
            status: 'completed',
            targets: [
              {
                artifactId: 'foreign-artifact',
                versionId: 'foreign-version',
                name: 'plot.png',
                status: 'blocked',
                reason: 'evidence-unavailable'
              }
            ]
          }
        }
        await writeFile(join(expanded, 'records.json'), JSON.stringify(records))
        const manifest = JSON.parse(await readFile(join(expanded, 'manifest.json'), 'utf8'))
        for (const entry of manifest.inventory) {
          entry.sizeBytes = (await stat(join(expanded, entry.path))).size
          entry.checksum = await fileChecksum(join(expanded, entry.path))
        }
        await writeFile(join(expanded, 'manifest.json'), JSON.stringify(manifest))
        await createTar({ cwd: expanded, file: archive, gzip: true }, [
          'manifest.json',
          ...manifest.inventory.map((entry: { path: string }) => entry.path)
        ])
        await expect(importer.inspect(archive)).rejects.toThrow(
          'Source Session check identity mismatch'
        )
        await expect(importer.importFrom(archive)).rejects.toThrow(
          'Source Session check identity mismatch'
        )
        expect(await target.client.project.count()).toBe(1)
        expect((await new SessionRepository(target.storageRoot).loadAll()).sessions).toHaveLength(1)
        expect(databases.every((created) => !created)).toBe(true)
      }
    } finally {
      await exporter.close()
      await importer.close()
    }
  },
  process.platform === 'win32' ? 120_000 : 60_000
)

it('round-trips delegated Notebook lanes and Compute receipts into replay without execution authority', async () => {
  const { execFileSync } = await import('node:child_process')
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  await source.client.project.create({ data: { id: 'project-1', name: 'Delegate Compute replay' } })
  const scope = { projectId: 'project-1', sessionId: 'session-1' }
  const now = Date.UTC(2026, 8, 30, 4)
  const script =
    'const values = [2, 4, 6, 8]; console.log(JSON.stringify({n: values.length, mean: values.reduce((a,b) => a+b, 0) / values.length}))'
  // Real local calculation; remote transport and provider turns remain explicit recorded fixtures.
  const stdout = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })
  expect(JSON.parse(stdout)).toEqual({ n: 4, mean: 5 })
  const graph = createLinearConversationGraph({
    sessionId: scope.sessionId,
    createdAt: now,
    updatedAt: now + 2000,
    messages: [
      {
        id: 'root-question',
        role: 'user',
        content: 'Compare delegated analysis and a simulated Compute job for samples 2, 4, 6, 8.',
        status: 'complete',
        eventIds: [],
        createdAt: now,
        updatedAt: now
      }
    ]
  })
  const runs: import('../../shared/notebook').NotebookRunRecord[] = []
  const frameworks = ['claude-code', 'opencode', 'codex-response', 'codex-bridge']
  for (const [index, frameworkId] of frameworks.entries()) {
    const id = `delegate-${index}`
    const branchId = `branch-${index}`
    const promptId = `question-${index}`
    const runtimeSegmentId = `segment-${index}`
    graph.frames.push({
      id,
      kind: 'delegate',
      delegateName: `Statistics ${frameworkId}`,
      parentFrameId: graph.rootFrameId,
      originMessageId: 'root-question',
      originBindingState: 'validated',
      status: 'completed',
      activeBranchId: branchId,
      createdAt: now + 1000
    })
    graph.branches.push({
      id: branchId,
      agentFrameId: id,
      headMessageId: promptId,
      createdAt: now + 1000,
      updatedAt: now + 3000
    })
    graph.messages.push({
      id: promptId,
      agentFrameId: id,
      introducedOnBranchId: branchId,
      runtimeSegmentId,
      role: 'user',
      content: `Calculate the sample mean. Recorded provider: ${frameworkId}.`,
      status: 'complete',
      eventIds: [],
      createdAt: now + 1000,
      updatedAt: now + 1000
    })
    graph.runtimeSegments.push({
      id: runtimeSegmentId,
      agentFrameId: id,
      frameworkId,
      startedAt: now + 1000,
      endedAt: now + 3000
    })
    runs.push({
      runId: `run-${index}`,
      cellId: `cell-${index}`,
      source: 'agent',
      kernelKind: 'repl',
      script,
      status: 'completed',
      startedAt: now + 2000,
      endedAt: now + 3000,
      rootFrameId: graph.rootFrameId,
      agentFrameId: id,
      messageBranchId: branchId,
      runtimeSegmentId,
      promptMessageId: promptId,
      text: { stdout, stderr: '', traceback: '', plain: [] },
      outputs: [{ type: 'stream', name: 'stdout', text: stdout }],
      artifacts: [],
      workingFiles: []
    })
  }
  runs.push({
    ...runs[0],
    runId: 'compute-submit',
    cellId: 'compute-cell',
    agentFrameId: graph.rootFrameId,
    messageBranchId: graph.branches[0].id,
    promptMessageId: 'root-question',
    runtimeSegmentId: undefined,
    script: 'await host.compute.create("ssh:simulated").submitJob("Sample mean", "node mean.js")',
    text: {
      stdout: '{"job_id":"job-mean","status":"submitted"}',
      stderr: '',
      traceback: '',
      plain: []
    },
    outputs: []
  })
  await new SessionRepository(source.storageRoot).saveSession({
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Delegate and Compute replay example',
    cwd: '',
    status: 'idle',
    createdAt: now,
    updatedAt: now + 5000,
    messages: graph.messages.filter((message) => message.agentFrameId === graph.rootFrameId),
    conversationGraph: graph
  })
  for (const run of runs) {
    const lane = createFrameNotebookLane(scope.projectId, scope.sessionId, run.agentFrameId!)
    await source.notebookRepository.loadOrCreate({
      ...scope,
      lane,
      workspaceCwd: source.storageRoot
    })
    await source.notebookRepository.appendRun({ ...scope, lane, run })
  }
  await source.client.computeJob.create({
    data: {
      id: 'job-mean',
      ...scope,
      providerId: 'ssh:simulated',
      shape: 'direct_ssh',
      status: 'success',
      intent: 'Sample mean (simulated remote transport)',
      command: 'node mean.js',
      commandHash: sha256('node mean.js'),
      producerRunId: 'compute-submit',
      stdoutTail: stdout,
      exitCode: 0,
      sensitiveDataEncrypted: false,
      createdAt: new Date(now + 3000),
      finishedAt: new Date(now + 5000)
    }
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const archive = join(source.storageRoot, 'delegate-compute.science')
  try {
    await exporter.exportTo(scope, archive)
    initDataRoot(target.storageRoot)
    const imported = await importer.importFrom(archive)
    const session = (await new SessionRepository(target.storageRoot).loadSession(
      imported.projectId,
      imported.sessionId
    ))!
    const importedRuns = await target.notebookRepository.readSessionRuns(
      imported.projectId,
      imported.sessionId
    )
    expect(importedRuns).toHaveLength(5)
    expect(session.conversationGraph!.branches).toHaveLength(5)
    for (const frame of session.conversationGraph!.frames.filter(
      (frame) => frame.kind === 'delegate'
    )) {
      const branchRuns = importedRuns.filter((run) => run.agentFrameId === frame.id)
      expect(branchRuns).toHaveLength(1)
      expect(branchRuns[0].messageBranchId).toBe(frame.activeBranchId)
      expect(branchRuns[0].text.stdout).toBe(stdout)
    }
    const origin = await importer.readOrigin(imported)
    const history = origin.history!
    expect(history.computeJobs).toHaveLength(1)
    expect(history.computeJobs[0].stdout).toBe(stdout)
    const readJobs = createSessionJobHistoryReader(
      async () => target.client,
      (scope) => readImportedComputeJobs(target.storageRoot, scope)
    )
    const evidence = await readFilmEvidence(async () => target.client, session, readJobs)
    const producer = importedRuns.find((run) => run.runId === evidence.jobs[0].producerRunId)!
    expect(producer.runId).toBe(origin.identities[history.computeJobs[0].producerRunId!])
    evidence.runs = [
      {
        id: producer.runId,
        messageId: producer.promptMessageId,
        branchId: producer.messageBranchId,
        recordedAt: producer.startedAt,
        code: producer.script,
        output: producer.text.stdout,
        language: producer.kernelKind,
        status: producer.status
      }
    ]
    for (const frame of session.conversationGraph!.frames) {
      const replay = operationReplaySource(
        session,
        { ...imported, branchId: frame.activeBranchId },
        evidence
      )
      const jobs = replay.replay!.events.filter((event) => event.kind === 'remote-job')
      if (frame.id === producer.agentFrameId) {
        expect(jobs).toHaveLength(1)
        expect(JSON.parse(jobs[0].text).stdout).toBe(stdout)
      } else expect(jobs).toEqual([])
    }
    expect(await target.client.computeJob.count()).toBe(0)
    // Optional local artifact for the separate isolated Electron import journey.
    if (process.env.REPLAY_EXAMPLE_ARCHIVE)
      await fsPromises.copyFile(archive, process.env.REPLAY_EXAMPLE_ARCHIVE)
  } finally {
    await exporter.close()
    await importer.close()
  }
})

it('round-trips portable history without local Session selection links', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  initDataRoot(source.storageRoot)
  initDataRoot(target.storageRoot)
  fixtures.push(source, target)
  await source.client.project.create({ data: { id: 'project-1', name: 'Research' } })
  const repository = new SessionRepository(source.storageRoot)
  await repository.saveSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Question about a Session',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'q',
        role: 'user',
        content: '[Selected step](#session-replay:source-project:snapshot-1) Why?',
        parts: [
          { type: 'text', text: '[Selected step](#session-replay:source-project:snapshot-1) Why?' }
        ],
        annotations: [
          {
            id: replayAnnotationId(
              {
                projectId: 'source-project',
                sourceSessionId: 'source-session',
                branchId: 'main',
                stepId: 'file'
              },
              'snapshot-1'
            ),
            kind: 'text',
            target: 'agent',
            quote: 'Saved selection label',
            source: {
              kind: 'project-file',
              projectId: 'source-project',
              sessionId: 'source-session',
              fileSource: 'artifact',
              sourceFileId: 'foreign-file',
              versionId: 'foreign-version',
              path: createArtifactVersionLocator({
                projectId: 'source-project',
                appSessionId: 'source-session',
                artifactId: 'foreign-file',
                versionId: 'foreign-version'
              })
            }
          }
        ],
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    runtimeContext: {
      version: 1,
      revision: 1,
      sessionContext: {
        version: 1,
        bindings: [
          {
            projectId: 'source-project',
            sessionId: 'source-session',
            contextId: 'snapshot-1',
            title: 'Source',
            branchId: 'main',
            promptMessageId: 'q'
          }
        ]
      }
    }
  })
  const archive = join(source.storageRoot, 'session-selection.science')
  await new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  }).exportTo({ projectId: 'project-1', sessionId: 'session-1' }, archive)
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const imported = await importer.importFrom(archive)
  const restored = await new SessionRepository(target.storageRoot).loadSession(
    imported.projectId,
    imported.sessionId
  )
  expect(restored?.runtimeContext?.sessionContext).toBeUndefined()
  expect(restored?.messages[0].content).toContain('Saved selection label')
  expect(restored?.messages[0].parts?.at(-1)).toEqual({
    type: 'text',
    text: '\n\nSaved selection label'
  })
  expect(restored?.messages[0].annotations ?? []).toEqual([])
  expect(JSON.stringify(restored)).not.toContain('foreign-version')
  expect(JSON.stringify(restored)).not.toContain('#session-replay:')
  expect(restored?.messages[0].content).toContain('Selected step (local Session link omitted) Why?')
  expect(
    (await repository.loadSession('project-1', 'session-1'))?.runtimeContext?.sessionContext
      ?.bindings
  ).toHaveLength(1)
  const forwarded = join(target.storageRoot, 'session-selection-forwarded.science')
  await importer.exportTo(imported, forwarded)
  const again = await importer.importFrom(forwarded)
  expect(
    (await new SessionRepository(target.storageRoot).loadSession(again.projectId, again.sessionId))
      ?.runtimeContext?.sessionContext
  ).toBeUndefined()
})

it.each(
  (['upload', 'artifact'] as const).flatMap((kind) =>
    (['opt-in', 'forwarding', 'receipt-only'] as const).map((scenario) => ({ kind, scenario }))
  )
)(
  'preserves shared $kind PDF notes privacy through $scenario',
  async ({ kind, scenario }) => {
    const source = await createProvenanceTestFixture()
    const target = await createProvenanceTestFixture()
    fixtures.push(source, target)
    initDataRoot(source.storageRoot)
    await source.client.project.create({ data: { id: 'project-1', name: 'PDF source' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Paper',
      cwd: '',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: []
    })
    const bytes = Buffer.from('%PDF-1.4\npackage notes fixture\n%%EOF')
    const storageKey = `${kind}s/project-1/session-1/file/versions/version/paper.pdf`
    await mkdir(dirname(join(source.storageRoot, storageKey)), { recursive: true })
    await writeFile(join(source.storageRoot, storageKey), bytes)
    await source.client.fileOriginSession.create({
      data: { projectId: 'project-1', sessionId: 'session-1' }
    })
    if (kind === 'upload') {
      await source.client.uploadFile.create({
        data: {
          id: 'file',
          projectId: 'project-1',
          sessionId: 'session-1',
          filename: 'paper.pdf',
          originalFilename: 'paper.pdf',
          versions: {
            create: {
              id: 'version',
              versionNumber: 1,
              state: 'ready',
              contentStorageKey: storageKey,
              filename: 'paper.pdf',
              originalFilename: 'paper.pdf',
              contentType: 'application/pdf',
              sizeBytes: BigInt(bytes.length),
              checksum: sha256(bytes)
            }
          }
        }
      })
      await source.client.uploadFile.update({
        where: { id: 'file' },
        data: { currentVersionId: 'version' }
      })
    } else {
      await source.client.artifactLineage.create({
        data: {
          id: 'file',
          projectId: 'project-1',
          sessionId: 'session-1',
          filename: 'paper.pdf',
          normalizedFilename: 'paper.pdf',
          versions: {
            create: {
              id: 'version',
              versionNumber: 1,
              state: 'finalized',
              originKind: 'legacy',
              contentStorageKey: storageKey,
              filename: 'paper.pdf',
              contentType: 'application/pdf',
              sizeBytes: BigInt(bytes.length),
              checksum: sha256(bytes)
            }
          }
        }
      })
      await source.client.artifactLineage.update({
        where: { id: 'file' },
        data: { currentVersionId: 'version' }
      })
    }
    const pdf = {
      kind: kind === 'upload' ? ('upload-version' as const) : ('artifact-version' as const),
      projectId: 'project-1',
      sessionId: 'session-1',
      sourceFileId: 'file',
      versionId: 'version',
      checksum: sha256(bytes),
      name: 'paper.pdf',
      path:
        kind === 'artifact'
          ? createArtifactVersionLocator({
              projectId: 'project-1',
              appSessionId: 'session-1',
              artifactId: 'file',
              versionId: 'version'
            })
          : createUploadVersionReference('version', {
              projectId: 'project-1',
              sessionId: 'session-1',
              fileId: 'file'
            })
    }
    const notes = new PdfAnnotationRepository(async () => source.client)
    await notes.registerVerifiedSource(pdf, bytes.length)
    await notes.create({
      id: 'shared-note',
      projectId: 'project-1',
      sessionId: 'session-1',
      target: { source: pdf, selector: { kind: 'document-note', coordinateVersion: 1 } },
      kind: 'document-note',
      note: 'Shared private observation',
      tagIds: []
    })
    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const importer = new SessionPackageService({
      storageRoot: target.storageRoot,
      getClient: async () => target.client
    })
    const scope = { projectId: 'project-1', sessionId: 'session-1' }
    try {
      if (scenario !== 'receipt-only') {
        const plain = join(source.storageRoot, 'plain.science')
        if (scenario === 'opt-in') await exporter.exportTo(scope, plain)
        const shared = join(source.storageRoot, 'shared.science')
        await exporter.exportTo(scope, shared, {
          selectFiles: async () => ({ excludedStorageKeys: [], includePdfNotes: true })
        })
        initDataRoot(target.storageRoot)
        const imported = await importer.importFrom(shared)
        const snapshot = await importer.readPdfNotes(imported)
        expect(snapshot.items.map((note) => note.note)).toEqual(['Shared private observation'])
        expect(snapshot.readonlyIds).toEqual(snapshot.items.map((note) => note.id))
        expect(await target.client.pdfAnnotation.count()).toBe(0)
        const fork = await importer.fork(imported)
        expect((await importer.readPdfNotes(fork)).items.map((note) => note.note)).toEqual([
          'Shared private observation'
        ])
        if (scenario === 'opt-in') {
          const plainSession = await importer.importFrom(plain)
          expect((await importer.readPdfNotes(plainSession)).items).toEqual([])
          return
        }
        const forwarded = join(target.storageRoot, 'forward.science')
        await importer.exportTo(imported, forwarded, {
          selectFiles: async (files) => ({
            excludedStorageKeys: files.map((file) => file.storageKey),
            includePdfNotes: true
          })
        })
        const excluded = await importer.importFrom(forwarded)
        expect((await importer.readPdfNotes(excluded)).items).toEqual([])
        const refork = join(target.storageRoot, 'fork.science')
        await importer.exportTo(fork, refork, {
          selectFiles: async () => ({ excludedStorageKeys: [], includePdfNotes: true })
        })
        const roundtrip = await importer.importFrom(refork)
        expect((await importer.readPdfNotes(roundtrip)).items.map((note) => note.note)).toEqual([
          'Shared private observation'
        ])
        expect(await target.client.pdfAnnotation.count()).toBe(0)
        return
      }

      const nativeImport = {
        nativeRefs: [{ id: '12R', pageNumber: 1 }],
        pageCount: 1,
        unsupportedCount: 0,
        truncated: false
      }
      await notes.createMany([], { scope, source: pdf, result: nativeImport })
      await notes.delete({ ...scope, id: 'shared-note' })
      initDataRoot(source.storageRoot)
      const receiptFile = join(source.storageRoot, 'receipt-only.science')
      await exporter.exportTo(scope, receiptFile, {
        selectFiles: async () => ({ excludedStorageKeys: [], includePdfNotes: true })
      })
      initDataRoot(target.storageRoot)
      const receiptSession = await importer.importFrom(receiptFile)
      const restored =
        kind === 'upload'
          ? await target.client.uploadVersion.findFirstOrThrow({
              where: { uploadFile: { sessionId: receiptSession.sessionId } }
            })
          : await target.client.artifactVersion.findFirstOrThrow({
              where: { artifact: { sessionId: receiptSession.sessionId } }
            })
      const restoredFileId =
        'uploadFileId' in restored ? restored.uploadFileId : restored.artifactId
      const receiptScope = {
        ...receiptSession,
        sourceFileId: restoredFileId,
        versionId: restored.id
      }
      expect(await importer.readPdfNotes(receiptScope)).toMatchObject({
        items: [],
        nativeImport,
        source: {
          ...receiptSession,
          kind: pdf.kind,
          sourceFileId: restoredFileId,
          versionId: restored.id,
          checksum: pdf.checksum
        }
      })
      const wrongFile = await importer.readPdfNotes({ ...receiptScope, sourceFileId: 'unrelated' })
      expect(wrongFile.source).toBeUndefined()
      expect(wrongFile.nativeImport).toBeUndefined()
    } finally {
      await Promise.all([exporter.close(), importer.close()])
    }
  },
  // Bound each privacy scenario separately: the combined journey exceeded this Windows budget
  // while repeatedly migrating validation databases. Keep all real round trips and assertions.
  process.platform === 'win32' ? 120_000 : 60_000
)

await configureTestElectronHost(await import('electron'))

it('exports, imports, forwards and forks package attachment bytes and categories independently', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(target.storageRoot)
  const identity = { projectId: 'project-1', sessionId: 'session-1' }
  await source.client.project.create({ data: { id: identity.projectId, name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: identity.sessionId,
    projectId: identity.projectId,
    title: 'Supplement',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  await exporter.packageAttachments.commit(identity, 'operation', {
    baseRevision: 0,
    categories: [{ id: 'cat_data', name: '实验数据' }],
    files: [],
    introduction: '实验说明'
  })
  const path = join(source.storageRoot, 'research.science')
  await exporter.exportTo(identity, path)
  const imported = await importer.importFrom(path)
  const forwarded = join(target.storageRoot, 'forwarded.science')
  await importer.exportTo(imported, forwarded)
  const forwardedRoot = join(target.storageRoot, 'forwarded-attachment-index')
  const manifest = await readPackageArchive(forwarded, forwardedRoot)
  expect(
    JSON.parse(await readFile(join(forwardedRoot, 'attachment', 'attachment.json'), 'utf8'))
  ).toMatchObject({
    projectId: manifest.source.projectId,
    sessionId: manifest.source.sessionId
  })
  const fork = await importer.fork(imported)
  for (const targetId of [imported, fork]) {
    const index = await importer.packageAttachments.read(targetId)
    expect(index).toMatchObject({
      ...targetId,
      revision: 1,
      categories: [{ name: '实验数据' }],
      files: [{ name: 'introduction.md', sha256: sha256('实验说明') }]
    })
    expect(
      await readFile(
        join(
          target.storageRoot,
          'uploads',
          'attachment',
          targetId.projectId,
          targetId.sessionId,
          'introduction.md'
        ),
        'utf8'
      )
    ).toBe('实验说明')
  }
  expect(await exporter.packageAttachments.readForkIndex(identity)).toBeNull()
  expect(await importer.packageAttachments.readForkIndex(imported)).toBeNull()
  const index = (await importer.packageAttachments.readForkIndex(fork))!
  expect(index.files.map((file) => file.name)).toEqual(['introduction.md'])
  await importer.packageAttachments.remove(fork, index.files[0].id)
  expect((await importer.packageAttachments.readForkIndex(fork))?.files).toEqual([])
  expect((await importer.packageAttachments.read(imported))?.files).toHaveLength(1)

  await target.client.session.update({
    where: { id: imported.sessionId },
    data: { deletedAtMs: BigInt(Date.now()) }
  })
  await importer.recover({ collectDeletedPackages: true })
  expect(await importer.packageAttachments.read(imported)).toBeNull()
})

it('checks exported attachment content for sensitive data before publishing the archive', async () => {
  const source = await createProvenanceTestFixture()
  fixtures.push(source)
  const identity = { projectId: 'project-1', sessionId: 'session-1' }
  await source.client.project.create({ data: { id: identity.projectId, name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: identity.sessionId,
    projectId: identity.projectId,
    title: 'Supplement',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  await exporter.packageAttachments.commit(identity, 'operation', {
    baseRevision: 0,
    categories: [],
    files: [],
    introduction: 'password=Y6wV3qP9bR2sT8nD'
  })
  const destination = join(source.storageRoot, 'blocked.science')
  await expect(exporter.exportTo(identity, destination)).rejects.toThrow(
    'Sensitive content detected'
  )
  await expect(stat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('exports reference-only connectors attempted inside a failed Notebook REPL run', async () => {
  const source = await createProvenanceTestFixture()
  fixtures.push(source)
  initDataRoot(source.storageRoot)
  const identity = { projectId: 'project-1', sessionId: 'session-1' }
  await source.client.project.create({ data: { id: identity.projectId, name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: identity.sessionId,
    projectId: identity.projectId,
    title: 'Literature search',
    cwd: '',
    status: 'idle',
    messages: [],
    activities: [
      {
        id: 'repl-call',
        sortIndex: 0,
        kind: 'tool',
        status: 'failed',
        title: 'Notebook REPL',
        providerToolName: 'mcp__open_science_notebook__repl_execute',
        eventIds: [],
        createdAt: 1,
        updatedAt: 2
      }
    ],
    createdAt: 1,
    updatedAt: 2
  })
  const timeout = vi.fn(async () => {
    throw new Error('Fixture connector timed out')
  })
  const connectorService = new ConnectorService({
    registry: builtinConnectorRegistry,
    getConnectors: () => ({
      enabledIds: [],
      enabledConnectorIds: ['pubmed', 'europepmc'],
      autoAllowIds: ['pubmed', 'europepmc']
    }),
    resolveApiKey: () => undefined,
    localToolHandlers: {
      'pubmed/get_article_metadata': timeout,
      'europepmc/search_europepmc': timeout
    }
  })
  const notebook = new NotebookRuntimeService({
    configRoot: source.storageRoot,
    dataRoot: source.storageRoot,
    projectId: identity.projectId,
    repository: source.notebookRepository,
    memoryPolicy: healthyNotebookMemoryPolicy()
  })
  const rpc = new NotebookLocalRpcServer(notebook, { connectorService })
  notebook.setMcpRpcConnectionResolver(({ sessionId, projectId, agentFrameId, executionCwd }) =>
    rpc.issueControlConnection(sessionId, projectId, agentFrameId, undefined, executionCwd)
  )
  const resources = new SessionPackageResources(
    {
      listSkills: vi.fn().mockResolvedValue([]),
      listConnectors: vi.fn().mockResolvedValue({
        connectors: [
          { id: 'pubmed', name: 'pubmed', displayName: 'PubMed' },
          { id: 'europepmc', name: 'europepmc', displayName: 'Europe PMC' },
          { id: 'chemistry', name: 'chemistry', displayName: 'Chemistry' }
        ],
        customServers: []
      }),
      buildSkillExport: vi.fn(),
      buildCustomServerTemplateExport: vi.fn(),
      previewSkillArchive: vi.fn()
    },
    async () => [],
    () => ({
      attachmentImportStatus: vi.fn(),
      previewExport: vi.fn(),
      export: vi.fn(),
      validateAttachment: vi.fn()
    })
  )
  const exporter = new SessionPackageService({
    resources,
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  try {
    const rejected = await notebook.executeControl({
      ...identity,
      workspaceCwd: source.storageRoot,
      code: "await host.mcp('pubmed', 'search_articles', {});"
    })
    expect(rejected.status).toBe('failed')
    const result = await notebook.executeControl({
      ...identity,
      workspaceCwd: source.storageRoot,
      code: `
        await host.mcp('pubmed', 'get_article_metadata', { pmids: ['12345'] }).catch(() => {});
        await host.mcp('chemistry', 'not_a_registered_tool', {}).catch(() => {});
        await host.mcp('europepmc', 'search_europepmc', { query: 'fixture query' });
      `
    })
    expect(result.status).toBe('failed')
    expect(timeout).toHaveBeenCalledTimes(2)
    const idle = await notebook.executeControl({
      ...identity,
      workspaceCwd: source.storageRoot,
      code: "if (false) await host.mcp('chemistry', 'pubchem_get_properties', { cids: [1] });"
    })
    expect(idle.status).toBe('completed')
    const runs = await source.notebookRepository.readSessionRuns(
      identity.projectId,
      identity.sessionId
    )
    expect(runs.map((run) => run.connectorAttempts)).toEqual([
      ['pubmed'],
      ['pubmed', 'europepmc'],
      undefined
    ])
    const expected = [
      { kind: 'connector', id: 'pubmed', name: 'PubMed' },
      { kind: 'connector', id: 'europepmc', name: 'Europe PMC' }
    ]
    const archive = join(source.storageRoot, 'notebook-connectors.science')
    const unpacked = join(source.storageRoot, 'notebook-connectors')
    await exporter.exportTo(identity, archive, {
      selectFiles: async (_files, signal, summary) => {
        const candidates = summary.packageAttachments?.resources ?? []
        expect(candidates).toEqual(expected.map((item) => ({ ...item, referenceOnly: true })))
        const draft = { baseRevision: 0, files: [], categories: [] }
        await exporter.packageAttachments.commit(
          identity,
          'connector-selection',
          draft,
          'save',
          resources.prepare('connector-selection', candidates, null, draft, signal)
        )
        return []
      }
    })
    const manifest = await readPackageArchive(archive, unpacked)
    expect(manifest.requiredFeatures).toContain('attachment-resources-v1')
    const attachments = join(unpacked, 'attachment')
    expect(await readdir(attachments)).toEqual(['attachment.json'])
    expect(JSON.parse(await readFile(join(attachments, 'attachment.json'), 'utf8'))).toMatchObject({
      files: [],
      resourceReferences: expected
    })
  } finally {
    await Promise.all([exporter.close(), notebook.dispose(), rpc.close()])
  }
})

it.each([50, PACKAGE_ATTACHMENT_FILE_LIMIT])(
  'exports all %i ordinary attachments without adding an introduction',
  async (count) => {
    const source = await createProvenanceTestFixture()
    fixtures.push(source)
    initDataRoot(source.storageRoot)
    const identity = { projectId: 'project-1', sessionId: 'session-1' }
    await source.client.project.create({ data: { id: identity.projectId, name: 'Research' } })
    await new SessionRepository(source.storageRoot).saveSession({
      id: identity.sessionId,
      projectId: identity.projectId,
      title: 'Attachment capacity',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })
    const directory = join(
      source.storageRoot,
      'uploads',
      'attachment',
      identity.projectId,
      identity.sessionId
    )
    const content = 'Attachment data'
    const checksum = sha256(content)
    const files = Array.from({ length: count }, (_, i) => {
      const name = `file-${i}.txt`
      return {
        id: `att_${i}`,
        name,
        originalName: name,
        categoryId: null,
        size: Buffer.byteLength(content),
        sha256: checksum,
        mimeType: 'text/plain',
        addedAt: '2026-01-01T00:00:00Z'
      }
    })
    const index = {
      ...identity,
      schemaVersion: 1,
      revision: 1,
      categories: [],
      files
    } satisfies PackageAttachmentIndex
    await mkdir(directory, { recursive: true })
    await Promise.all(files.map(({ name }) => writeFile(join(directory, name), content)))
    await writeFile(join(directory, 'attachment.json'), JSON.stringify(index))

    const exporter = new SessionPackageService({
      storageRoot: source.storageRoot,
      getClient: async () => source.client
    })
    const archive = join(source.storageRoot, 'at-capacity.science')
    const unpacked = join(source.storageRoot, 'at-capacity-unpacked')
    try {
      await exporter.exportTo(identity, archive)
      const manifest = await readPackageArchive(archive, unpacked)
      expect(manifest.requiredFeatures?.includes('attachment-capacity-v1')).toBe(count > 50)
      const attachments = join(unpacked, 'attachment')
      expect((await readdir(attachments)).sort()).toEqual(
        ['attachment.json', ...files.map(({ name }) => name)].sort()
      )
      expect(JSON.parse(await readFile(join(attachments, 'attachment.json'), 'utf8'))).toEqual(
        index
      )
    } finally {
      await exporter.close()
    }
  },
  process.platform === 'win32' ? 120_000 : 60_000
)

it('imports the replacement and both ordinary files at the destinations written in the package note', async () => {
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(target.storageRoot)
  const identity = { projectId: 'project-1', sessionId: 'session-1' }
  await source.client.project.create({ data: { id: identity.projectId, name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: identity.sessionId,
    projectId: identity.projectId,
    title: 'Supplement',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const operation = randomUUID()
  const firstId = randomUUID()
  const canonicalName = `att_${firstId}-methods.md`
  const secondId = randomUUID()
  const secondName = `att_${secondId}-${canonicalName}`
  const stage = async (
    pendingId: string,
    originalName: string,
    text: string
  ): Promise<PackageAttachmentDraft['files'][number]> => {
    const path = join(source.storageRoot, pendingId)
    const bytes = Buffer.from(text)
    await writeFile(path, bytes)
    const row = { pendingId, originalName, size: bytes.length, categoryId: null }
    await recordPackageAttachmentTransfer(`pkg-${operation}-${randomUUID()}`, {
      ...row,
      id: pendingId,
      name: originalName,
      sessionId: '.pending',
      path
    })
    return row
  }
  const resource = { kind: 'skill' as const, id: 'methods', name: 'Methods' }
  await exporter.packageAttachments.commit(
    identity,
    operation,
    { baseRevision: 0, categories: [], files: [] },
    'save',
    [{ ...resource, archive: { fileName: 'Methods.md', bytes: Buffer.from('Skill content') } }]
  )
  const before = (await exporter.packageAttachments.read(identity))!
  const firstDestination = packageNoteFileDestination(canonicalName)
  const secondDestination = packageNoteFileDestination(secondName)
  const markdown = `[Methods file](${firstDestination})\n\n[Other file](${secondDestination})`
  beginPackageAttachmentTransfers(operation)
  try {
    await stage(firstId, 'methods.md', 'Original methods')
    const second = await stage(secondId, canonicalName, 'Other file')
    const replacement = await stage(randomUUID(), 'METHODS.md', 'Replacement methods')
    await discardPackageAttachmentTransfers(operation, [firstId])
    const draft = packageAttachmentDraftSchema.parse({
      baseRevision: before.revision,
      categories: [],
      files: [
        ...before.files.map(({ id, originalName, size, categoryId }) => ({
          id,
          originalName,
          size,
          categoryId
        })),
        { ...replacement, canonicalName },
        { ...second, canonicalName: secondName }
      ],
      introduction: markdown
    })
    await exporter.packageAttachments.commit(identity, operation, draft)
  } finally {
    await discardPackageAttachmentTransfers(operation)
  }
  const archive = join(source.storageRoot, 'research.science')
  await exporter.exportTo(identity, archive)
  const imported = await importer.importFrom(archive)
  const importedIndex = (await importer.packageAttachments.read(imported))!
  const importedDir = join(
    target.storageRoot,
    'uploads/attachment',
    imported.projectId,
    imported.sessionId
  )
  expect(await readFile(join(importedDir, 'introduction.md'), 'utf8')).toBe(markdown)
  for (const [destination, originalName, text] of [
    [firstDestination, 'METHODS.md', 'Replacement methods'],
    [secondDestination, canonicalName, 'Other file']
  ]) {
    const link = resolvePackageNoteLink(importedIndex, destination)
    expect(link).toEqual({ file: expect.objectContaining({ originalName }) })
    if (!link || !('file' in link)) throw new Error('Expected an imported attachment link')
    expect(link.file.resource).toBeUndefined()
    expect(await readFile(join(importedDir, link.file.name), 'utf8')).toBe(text)
  }
})

it('round trips Skill, Connector and Specialist folders through export, import and forwarding', async () => {
  const { packPackageResourceFolder } = await import('../../shared/package-resource-folder')
  const { readPackageConnectorTemplate } = await import('./package-connector-template')
  const source = await createProvenanceTestFixture()
  const target = await createProvenanceTestFixture()
  fixtures.push(source, target)
  initDataRoot(source.storageRoot)
  const scope = { projectId: 'project-1', sessionId: 'session-1' }
  await source.client.project.create({ data: { id: scope.projectId, name: 'Research' } })
  await new SessionRepository(source.storageRoot).saveSession({
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Connector folder',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 2
  })
  const { UserSkillRepository } = await import('@aipoch/skills')
  const { parseSkillDocument } = await import('@aipoch/skills/document')
  const { validateSpecialistZip } = await import('@aipoch/specialists/node')
  const skills = new UserSkillRepository(source.storageRoot)
  const resources = new SessionPackageResources(
    {
      listSkills: vi.fn(),
      listConnectors: vi.fn(),
      buildSkillExport: vi.fn(),
      buildCustomServerTemplateExport: vi.fn(),
      previewSkillArchive: (zip) => skills.previewZip(zip)
    },
    vi.fn(),
    () => ({
      attachmentImportStatus: vi.fn(),
      previewExport: vi.fn(),
      export: vi.fn(),
      validateAttachment: async (zip) =>
        validateSpecialistZip(
          zip,
          {
            appVersion: '1.0.0',
            builtinSkills: [],
            skills: [],
            connectorIds: [],
            protectedSpecialistIds: []
          },
          parseSkillDocument
        ).preview
    })
  )
  const exporter = new SessionPackageService({
    storageRoot: source.storageRoot,
    getClient: async () => source.client
  })
  const importer = new SessionPackageService({
    storageRoot: target.storageRoot,
    getClient: async () => target.client
  })
  const op = randomUUID()
  beginPackageAttachmentTransfers(op)
  try {
    const template = { mcpServers: { research: { command: 'research-mcp' } } }
    const folders: Record<'connector' | 'skill' | 'specialist', Record<string, string>> = {
      connector: { 'config.json': JSON.stringify(template) },
      skill: {
        'SKILL.md':
          '---\nname: digest-notes\ndescription: Collect notes.\n---\nRead references/notes.md.',
        'references/notes.md': 'Notes'
      },
      specialist: {
        'manifest.json': JSON.stringify({
          schema_version: 1,
          id: 'synthesis',
          version: '1.0.0',
          exported_with_app_version: '1.0.0'
        }),
        'specialist.json': JSON.stringify({
          name: 'Synthesizer',
          description: 'Synthesizes notes.',
          system_prompt: 'Organize notes.',
          skill_ids: [],
          connector_ids: []
        })
      }
    }
    const signal = new AbortController().signal
    const uploads = []
    for (const kind of ['connector', 'skill', 'specialist'] as const) {
      const members = Object.entries(folders[kind]).map(([path, content]) =>
        Object.defineProperty(new File([content], path.split('/').at(-1)!), 'webkitRelativePath', {
          value: `${kind}/${path}`
        })
      )
      const zip = await packPackageResourceFolder(kind, members, signal)
      const path = join(source.storageRoot, zip.name)
      await writeFile(path, Buffer.from(await zip.arrayBuffer()))
      const id = randomUUID()
      await recordPackageAttachmentTransfer(`pkg-${op}-${randomUUID()}`, {
        id,
        path,
        name: zip.name,
        originalName: zip.name,
        size: zip.size,
        sessionId: '.pending'
      })
      const item = await resources.inspect(op, kind, id)
      expect(item).toHaveProperty('pendingId', id)
      if (!('pendingId' in item)) throw Error('Expected a valid resource')
      uploads.push(item)
    }
    const draft = { baseRevision: 0, categories: [], files: [], resourceUploads: uploads }
    await exporter.packageAttachments.commit(
      scope,
      op,
      draft,
      'save',
      resources.prepare(op, [], null, draft, signal)
    )
    const archive = join(source.storageRoot, 'export.science')
    await exporter.exportTo(scope, archive)
    initDataRoot(target.storageRoot)
    const imported = await importer.importFrom(archive)
    expect((await importer.readOrigin(imported)).sourceManifest.requiredFeatures).toContain(
      'attachment-connector-zip-v1'
    )
    const index = await importer.packageAttachments.read(imported)
    expect(index?.files).toMatchObject(
      uploads.map(({ kind }) => ({
        originalName: kind + '.zip',
        resource: { kind },
        mimeType: 'application/zip'
      }))
    )
    const forwarded = join(target.storageRoot, 'forwarded.science')
    await importer.exportTo(imported, forwarded)
    const directory = join(target.storageRoot, 'unpacked')
    expect((await readPackageArchive(forwarded, directory)).requiredFeatures).toContain(
      'attachment-connector-zip-v1'
    )
    const bytes = await readFile(join(directory, 'attachment/connector.zip'))
    expect(JSON.parse(readPackageConnectorTemplate('connector.zip', bytes).contents)).toEqual(
      template
    )
  } finally {
    await discardPackageAttachmentTransfers(op)
    await Promise.all([exporter.close(), importer.close()])
  }
})
