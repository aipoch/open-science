import { readNativeEvidence } from '../artifacts/execution-evidence-log'
import { createHash } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it } from 'vitest'

import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { ManagedFileIndexRepository } from '../project-files/repository'
import { UploadRepository } from '../uploads/repository'
import { ImmutableInputAuthority } from '../immutable-input-authority'
import { ManagedFileVersionService } from '../managed-file-versions/service'
import { ArtifactProvenanceRepository } from '../artifacts/provenance-repository'
import { NotebookInputRegistry } from './input-registry'
import { createNotebookInputPreviewKey } from '../../shared/notebook'
import { getNotebookInputRoot } from './input-staging'
import {
  getNotebookDataRoot,
  getNotebookSessionRoot,
  getNotebookFileEvidenceLocation
} from './repository'
import { createRootNotebookLane } from './lane-identity'
import {
  startWorkingFileObservation,
  completeWorkingFileEvidence,
  deleteWorkingFileEvidenceProject
} from './working-file-observer'
import { materializeNotebookPromptInput } from './prompt-input-materialization'

// Hosted Windows runners migrate a fresh database for each case under disk
// contention. The Windows full-test workflow default is 60s; the heavier
// Version-recheck case finishes later without hanging.
const WINDOWS_SQLITE_TEST_TIMEOUT_MS = 120_000

let storageRoot: string | undefined
let client: PrismaClient | undefined

afterEach(async () => {
  await client?.$disconnect()
  client = undefined
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true })
  storageRoot = undefined
})

const checksum = (content: string): string => createHash('sha256').update(content).digest('hex')

const writeManagedContent = async (storageKey: string, content: string): Promise<void> => {
  if (!storageRoot) throw new Error('Test storage is not initialized.')
  const path = join(storageRoot, ...storageKey.split('/'))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

const createUpload = async (input: {
  projectId: string
  sessionId: string
  uploadFileId: string
  versionId: string
  filename: string
  content: string
}): Promise<string> => {
  if (!client) throw new Error('Test database is not initialized.')
  const storageKey = `uploads/${input.projectId}/${input.sessionId}/${input.uploadFileId}/${input.versionId}/content`
  await writeManagedContent(storageKey, input.content)
  await client.fileOriginSession.upsert({
    where: {
      projectId_sessionId: { projectId: input.projectId, sessionId: input.sessionId }
    },
    create: { projectId: input.projectId, sessionId: input.sessionId },
    update: {}
  })
  await client.uploadFile.create({
    data: {
      id: input.uploadFileId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      filename: input.filename,
      originalFilename: input.filename,
      versions: {
        create: {
          id: input.versionId,
          versionNumber: 1,
          state: 'ready',
          contentStorageKey: storageKey,
          filename: input.filename,
          originalFilename: input.filename,
          contentType: 'text/csv',
          sizeBytes: BigInt(Buffer.byteLength(input.content)),
          checksum: checksum(input.content),
          createdAt: new Date('2026-07-27T10:00:00.000Z')
        }
      }
    }
  })
  await client.uploadFile.update({
    where: { id: input.uploadFileId },
    data: { currentVersionId: input.versionId }
  })
  return storageKey
}

const createArtifact = async (input: {
  projectId: string
  sessionId: string
  artifactId: string
  versionId: string
  filename: string
  content: string
}): Promise<void> => {
  if (!client) throw new Error('Test database is not initialized.')
  const contentStorageKey = `artifacts/${input.projectId}/${input.sessionId}/.provenance/${input.artifactId}/versions/${input.versionId}/content`
  await writeManagedContent(contentStorageKey, input.content)
  await client.fileOriginSession.upsert({
    where: {
      projectId_sessionId: { projectId: input.projectId, sessionId: input.sessionId }
    },
    create: { projectId: input.projectId, sessionId: input.sessionId },
    update: {}
  })
  await client.artifactLineage.create({
    data: {
      id: input.artifactId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      normalizedFilename: input.filename.toLowerCase(),
      filename: input.filename,
      versions: {
        create: {
          id: input.versionId,
          versionNumber: 1,
          filename: input.filename,
          artifactRunId: 'artifact-run-source',
          rootFrameId: 'root-source',
          agentFrameId: 'agent-source',
          messageBranchId: 'branch-source',
          runtimeSegmentId: 'runtime-source',
          promptMessageId: 'prompt-source',
          state: 'finalized',
          contentStorageKey,
          evidenceStorageKey: `${dirname(contentStorageKey)}/evidence.json`,
          contentType: 'text/csv',
          sizeBytes: BigInt(Buffer.byteLength(input.content)),
          checksum: checksum(input.content),
          evidenceJson: '{}',
          evidenceChecksum: checksum('{}'),
          evidenceSchemaVersion: 1,
          managedVisibleAt: new Date('2026-07-27T10:05:00.000Z'),
          createdAt: new Date('2026-07-27T10:05:00.000Z')
        }
      }
    }
  })
  await client.artifactLineage.update({
    where: { id: input.artifactId },
    data: { currentVersionId: input.versionId }
  })
}

const setup = async (): Promise<NotebookInputRegistry> => {
  storageRoot = await realpath(await mkdtemp(join(tmpdir(), 'open-science-input-registry-')))
  client = createProjectDbClient(storageRoot)
  await migrateApplicationDatabase(client)
  await client.project.createMany({
    data: [
      { id: 'project-1', name: 'Project one' },
      { id: 'project-2', name: 'Project two' }
    ]
  })
  return new NotebookInputRegistry({
    storageRoot,
    inputAuthority: new ImmutableInputAuthority({
      storageRoot,
      managedFileVersions: new ManagedFileVersionService({
        storageRoot,
        getClient: () => Promise.resolve(client!)
      })
    }),
    resolveVersionIdentity: async (projectId, versionId) => {
      const catalog = new ManagedFileIndexRepository(
        () => Promise.resolve(client!),
        storageRoot!,
        new ManagedFileVersionService({
          storageRoot: storageRoot!,
          getClient: () => Promise.resolve(client!)
        }),
        new UploadRepository(storageRoot!, { getClient: () => Promise.resolve(client!) })
      )
      const [version] = await catalog.readHostArtifactCatalog({
        projectId,
        versionId,
        finalizedArtifactsOnly: true
      })
      return version
        ? {
            sourceFileId: version.sourceFileId,
            sourceKind:
              version.source === 'upload'
                ? ('upload-version' as const)
                : ('artifact-version' as const)
          }
        : undefined
    }
  })
}

describe('NotebookInputRegistry', () => {
  it.each(['unlink', 'project-delete'] as const)(
    'shares upload evidence with one isolated execution copy through %s',
    async (cleanup) => {
      const registry = await setup()
      const content = 'x\n'.padEnd(1024 * 1024, '1')
      const storageKey = await createUpload({
        projectId: 'project-1',
        sessionId: 'source-session-1',
        uploadFileId: 'upload-1',
        versionId: 'upload-version-1',
        filename: 'large.csv',
        content
      })
      const request = {
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1',
        uploads: [
          {
            id: 'upload-1',
            versionId: 'upload-version-1',
            versionNumber: 1,
            sessionId: 'source-session-1',
            name: 'large.csv',
            originalName: 'large.csv',
            path: '/untrusted-renderer-path',
            size: content.length
          }
        ],
        references: []
      }
      const [input] = await registry.registerTurn(request)
      const dataRoot = getNotebookDataRoot(storageRoot!, request.projectId, request.appSessionId)
      const workingPath = join(dataRoot, input!.notebookPath)
      const originalPath = join(storageRoot!, storageKey)
      const original = await stat(originalPath, { bigint: true })
      const working = await stat(workingPath, { bigint: true })
      // The worker can share an upload only when its numeric identity survives transport.
      const maxSafeId = BigInt(Number.MAX_SAFE_INTEGER)
      const canShareUpload = original.dev <= maxSafeId && original.ino <= maxSafeId
      expect([working.dev, working.ino]).not.toEqual([original.dev, original.ino])
      await expect(
        stat(getNotebookInputRoot(storageRoot!, request.projectId, request.appSessionId))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      await registry.registerTurn({ ...request, promptMessageId: 'prompt-2' })
      expect((await stat(workingPath, { bigint: true })).ino).toBe(working.ino)
      const location = getNotebookFileEvidenceLocation(
        storageRoot!,
        request.projectId,
        request.appSessionId,
        createRootNotebookLane(request.projectId, request.appSessionId, 'root-frame-active-session')
      )
      const evidencePaths: string[] = []
      for (let index = 0; index < 3; index++) {
        const runId = `shared-upload-${index}`
        const observation = await startWorkingFileObservation({
          dataRoot,
          notebookSessionRoot: getNotebookSessionRoot(
            storageRoot!,
            request.projectId,
            request.appSessionId
          ),
          cwd: dataRoot,
          language: 'python',
          code: `open('${input!.notebookPath}').read()`,
          runId,
          fileEvidenceStorageRoot: storageRoot!,
          fileEvidenceRoot: location.root,
          fileEvidenceStoragePrefix: location.storageKeyPrefix,
          registeredInputFiles: registry.getTurnInputs(request)
        })
        const result = await observation.finish()
        expect(result.fileEvidence.fileReads).toBe('complete')
        await completeWorkingFileEvidence(
          { ...location, storageRoot: storageRoot! },
          {
            runId,
            fileEvidence: result.fileEvidence
          }
        )
        const sidecar = JSON.parse(
          (
            await readNativeEvidence(
              storageRoot!,
              result.fileEvidence.storageKey!,
              result.fileEvidence.checksum!,
              16 * 1024 ** 2
            )
          ).toString()
        )
        const evidencePath = join(storageRoot!, sidecar.relations[0].generation.contentStorageKey)
        evidencePaths.push(evidencePath)
      }
      const poolPath = join(
        storageRoot!,
        'execution-file-evidence',
        request.projectId,
        'blobs',
        `sha256-${checksum(content)}`
      )
      const pool = await stat(poolPath, { bigint: true })
      expect(pool.dev === original.dev && pool.ino === original.ino).toBe(canShareUpload)
      expect([pool.dev, pool.ino]).not.toEqual([working.dev, working.ino])
      for (const path of evidencePaths) {
        const evidence = await stat(path, { bigint: true })
        expect([evidence.dev, evidence.ino]).toEqual([pool.dev, pool.ino])
      }
      await chmod(workingPath, 0o644)
      await writeFile(workingPath, 'changed working input')
      await expect(readFile(originalPath, 'utf8')).resolves.toBe(content)
      await expect(readFile(poolPath, 'utf8')).resolves.toBe(content)
      if (cleanup === 'unlink') {
        await rm(originalPath)
        for (const path of evidencePaths)
          await expect(readFile(path, 'utf8')).resolves.toBe(content)
      } else {
        const provenance = new ArtifactProvenanceRepository({
          storageRoot: storageRoot!,
          getClient: async () => client!
        })
        await provenance.deleteProjectProvenance(request.projectId)
        expect(await client!.uploadVersion.count()).toBe(0)
        await expect(stat(originalPath)).rejects.toMatchObject({ code: 'ENOENT' })
        for (const path of [poolPath, ...evidencePaths]) {
          expect((await stat(path)).size).toBe(canShareUpload ? 0 : content.length)
        }
      }
      await deleteWorkingFileEvidenceProject(storageRoot!, request.projectId)
      for (const path of [poolPath, ...evidencePaths]) {
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      await expect(readFile(workingPath, 'utf8')).resolves.toBe('changed working input')
    }
  )

  it.each(['interrupted', 'corrupt'] as const)(
    'does not publish or retain a %s direct input copy',
    async (failure) => {
      storageRoot = await realpath(await mkdtemp(join(tmpdir(), 'open-science-direct-input-')))
      const content = 'expected input'
      await expect(
        materializeNotebookPromptInput({
          storageRoot,
          projectId: 'project-1',
          appSessionId: 'session-1',
          input: {
            inputFileVersionId: 'version-1',
            sourceKind: 'upload-version',
            sourceFileId: 'upload-1',
            sourceProjectId: 'project-1',
            sourceSessionId: 'source-session',
            filename: 'input.csv',
            sizeBytes: content.length,
            checksum: checksum(content),
            storageKey: 'unused',
            association: 'turn-attached'
          },
          copyContent: async (path) => {
            await writeFile(path, 'partial')
            if (failure === 'interrupted') throw new Error('Interrupted copy')
          }
        })
      ).rejects.toThrow(failure === 'interrupted' ? 'Interrupted copy' : 'immutable Version')
      await expect(
        readdir(join(getNotebookDataRoot(storageRoot, 'project-1', 'session-1'), 'inputs'))
      ).resolves.toEqual([])
    }
  )

  it('rejects a replaced Notebook data-root symlink before materializing prompt inputs', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    const dataRoot = getNotebookDataRoot(storageRoot!, 'project-1', 'active-session')
    const outsideRoot = join(storageRoot!, 'outside')
    await mkdir(dirname(dataRoot), { recursive: true })
    await mkdir(outsideRoot)
    await symlink(outsideRoot, dataRoot, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(
      registry.registerTurn({
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1',
        uploads: [
          {
            id: 'upload-1',
            versionId: 'upload-version-1',
            versionNumber: 1,
            sessionId: 'source-session-1',
            name: 'groups.csv',
            originalName: 'groups.csv',
            path: '/untrusted-renderer-path',
            size: 8
          }
        ],
        references: []
      })
    ).rejects.toThrow('trusted Notebook storage')
    await expect(
      readFile(join(outsideRoot, 'inputs', 'groups-dbdc13461d5e.csv'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('materializes prompt inputs without committing a refused turn registration', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    const request = {
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/untrusted-renderer-path',
          size: 8
        }
      ],
      references: []
    }

    await expect(registry.registerTurn({ ...request, materializeOnly: true })).resolves.toEqual([
      expect.objectContaining({ notebookPath: 'inputs/groups-dbdc13461d5e.csv' })
    ])
    expect(registry.getTurnInputs(request)).toEqual([])

    await registry.registerTurn(request)
    expect(registry.getTurnInputs(request)).toHaveLength(1)
  })

  it('prepares inputs once and commits synchronously without repeating storage access', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    const request = {
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/untrusted-renderer-path',
          size: 8
        }
      ],
      references: []
    }

    const prepared = await registry.prepareTurn(request)
    expect(prepared.inputs).toEqual([
      expect.objectContaining({ notebookPath: 'inputs/groups-dbdc13461d5e.csv' })
    ])
    expect(registry.getTurnInputs(request)).toEqual([])
    // Removing storage after preparation makes any repeated materialization fail.
    // Windows cannot unlink the database while the fixture's Prisma client holds it open.
    await client!.$disconnect()
    client = undefined
    await rm(storageRoot!, { recursive: true, force: true })
    expect(prepared.commit()).toBeUndefined()
    expect(registry.getTurnInputs(request)).toHaveLength(1)
    expect(prepared.commit()).toBeUndefined()
    expect(registry.getTurnInputs(request)).toHaveLength(1)
  })

  it('rejects a conflicting registration committed after preparation', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    const request = {
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/untrusted-renderer-path',
          size: 8
        }
      ],
      references: []
    }

    const prepared = await registry.prepareTurn(request)
    await registry.registerTurn({ ...request, uploads: [] })
    expect(() => prepared.commit()).toThrow('conflict')
    expect(registry.getTurnInputs(request)).toEqual([])
  })

  describe('discarding a refused preparation', () => {
    const groupsContent = 'group\nA\n'
    const groupsRequest = {
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/untrusted-renderer-path',
          size: 8
        }
      ],
      references: []
    }
    const setupGroups = async (): Promise<{ registry: NotebookInputRegistry; path: string }> => {
      const registry = await setup()
      await createUpload({
        projectId: 'project-1',
        sessionId: 'source-session-1',
        uploadFileId: 'upload-1',
        versionId: 'upload-version-1',
        filename: 'groups.csv',
        content: groupsContent
      })
      return {
        registry,
        path: join(
          getNotebookDataRoot(storageRoot!, 'project-1', 'active-session'),
          'inputs',
          'groups-dbdc13461d5e.csv'
        )
      }
    }

    it('removes the working copy it created, is idempotent, and rejects a later commit', async () => {
      const { registry, path } = await setupGroups()
      const prepared = await registry.prepareTurn(groupsRequest)
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      const first = prepared.discard()
      expect(prepared.discard()).toBe(first)
      await expect(first).resolves.toBeUndefined()
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(prepared.discard()).resolves.toBeUndefined()
      expect(() => prepared.commit()).toThrow('discarded')
      expect(registry.getTurnInputs(groupsRequest)).toEqual([])
      // A later preparation recreates the copy instead of trusting a stale path.
      const retry = await registry.prepareTurn(groupsRequest)
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      retry.commit()
      expect(registry.getTurnInputs(groupsRequest)).toHaveLength(1)
    })

    it('keeps a working copy that already existed before the preparation', async () => {
      const { registry, path } = await setupGroups()
      await registry.registerTurn({ ...groupsRequest, materializeOnly: true })
      const prepared = await registry.prepareTurn({ ...groupsRequest, promptMessageId: 'prompt-2' })
      await prepared.discard()
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)

      // A separate registry (for example after restart) only reuses the existing file.
      const restarted = new NotebookInputRegistry({
        storageRoot: storageRoot!,
        inputAuthority: new ImmutableInputAuthority({
          storageRoot: storageRoot!,
          managedFileVersions: new ManagedFileVersionService({
            storageRoot: storageRoot!,
            getClient: () => Promise.resolve(client!)
          })
        })
      })
      await (await restarted.prepareTurn(groupsRequest)).discard()
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
    })

    it('keeps a working copy referenced by a committed turn', async () => {
      const { registry, path } = await setupGroups()
      const creator = await registry.prepareTurn(groupsRequest)
      const accepted = await registry.prepareTurn({ ...groupsRequest, promptMessageId: 'prompt-2' })
      accepted.commit()
      await creator.discard()
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      await expect(accepted.discard()).resolves.toBeUndefined()
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      expect(
        registry.getTurnInputs({ ...groupsRequest, promptMessageId: 'prompt-2' })
      ).toHaveLength(1)
    })

    it('keeps a working copy still held by another pending preparation', async () => {
      const { registry, path } = await setupGroups()
      const creator = await registry.prepareTurn(groupsRequest)
      const other = await registry.prepareTurn({ ...groupsRequest, promptMessageId: 'prompt-2' })
      await creator.discard()
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      other.commit()
      expect(
        registry.getTurnInputs({ ...groupsRequest, promptMessageId: 'prompt-2' })
      ).toHaveLength(1)
    })

    it('keeps the working copy for a preparation that starts while a discard runs', async () => {
      const { registry, path } = await setupGroups()
      const refused = await registry.prepareTurn(groupsRequest)
      const discarding = refused.discard()
      const next = registry.prepareTurn({ ...groupsRequest, promptMessageId: 'prompt-2' })
      const [, prepared] = await Promise.all([discarding, next])
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      prepared.commit()
      expect(
        registry.getTurnInputs({ ...groupsRequest, promptMessageId: 'prompt-2' })
      ).toHaveLength(1)
    })

    it('does not discard a committed preparation', async () => {
      const { registry, path } = await setupGroups()
      const prepared = await registry.prepareTurn(groupsRequest)
      prepared.commit()
      await prepared.discard()
      await expect(readFile(path, 'utf8')).resolves.toBe(groupsContent)
      expect(registry.getTurnInputs(groupsRequest)).toHaveLength(1)
    })

    it('leaves a working copy whose bytes changed after preparation', async () => {
      const { registry, path } = await setupGroups()
      const prepared = await registry.prepareTurn(groupsRequest)
      await chmod(path, 0o644)
      await writeFile(path, 'group\nB\n')
      await expect(prepared.discard()).resolves.toBeUndefined()
      await expect(readFile(path, 'utf8')).resolves.toBe('group\nB\n')
    })
  })

  it('rejects a prepared registration after its Session was cleared', async () => {
    const registry = await setup()
    const request = {
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [],
      references: []
    }
    const prepared = await registry.prepareTurn(request)
    registry.clearSession(request.appSessionId)
    expect(() => prepared.commit()).toThrow('Session was cleared')
    expect(registry.getTurnInputs(request)).toEqual([])
    const current = await registry.prepareTurn(request)
    expect(current.commit()).toBeUndefined()
  })

  it('freezes exact Upload and Artifact Versions in turn order without exposing absolute paths', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    await createArtifact({
      projectId: 'project-1',
      sessionId: 'source-session-2',
      artifactId: 'artifact-1',
      versionId: 'artifact-version-1',
      filename: 'normalized.csv',
      content: 'value\n1\n'
    })

    const promptInputs = await registry.registerTurn({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/untrusted-renderer-path',
          size: 8
        }
      ],
      references: [
        {
          id: 'artifact-1',
          sourceFileId: 'artifact-1',
          versionId: 'artifact-version-1',
          source: 'artifact',
          name: 'normalized.csv',
          path: '/another-untrusted-path'
        }
      ]
    })

    expect(promptInputs).toEqual([
      {
        sourceKind: 'upload-version',
        inputFileVersionId: 'upload-version-1',
        filename: 'groups.csv',
        notebookPath: 'inputs/groups-dbdc13461d5e.csv'
      },
      {
        sourceKind: 'artifact-version',
        inputFileVersionId: 'artifact-version-1',
        filename: 'normalized.csv',
        notebookPath: 'inputs/normalized-1a8098611195.csv'
      }
    ])
    expect(promptInputs.every(({ notebookPath }) => !isAbsolute(notebookPath))).toBe(true)
    expect(promptInputs.every(({ notebookPath }) => !notebookPath.includes('..'))).toBe(true)
    await expect(
      readFile(
        join(
          getNotebookDataRoot(storageRoot!, 'project-1', 'active-session'),
          promptInputs[0]!.notebookPath
        ),
        'utf8'
      )
    ).resolves.toBe('group\nA\n')
    await expect(
      readFile(
        join(
          getNotebookDataRoot(storageRoot!, 'project-1', 'active-session'),
          promptInputs[1]!.notebookPath
        ),
        'utf8'
      )
    ).resolves.toBe('value\n1\n')

    const inputs = registry.getTurnInputs({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1'
    })
    expect(inputs.map((input) => [input.sourceKind, input.inputFileVersionId])).toEqual([
      ['upload-version', 'upload-version-1'],
      ['artifact-version', 'artifact-version-1']
    ])
    expect(inputs[0]).toMatchObject({
      sourceFileId: 'upload-1',
      sourceSessionId: 'source-session-1',
      association: 'turn-attached'
    })
    expect(inputs[0]?.storageKey).not.toContain('/untrusted-renderer-path')
    await expect(
      registry.readPreview({
        path: createNotebookInputPreviewKey({
          projectId: 'project-1',
          sourceKind: 'upload-version',
          sourceFileId: 'upload-1',
          inputFileVersionId: 'upload-version-1'
        }),
        encoding: 'utf8'
      })
    ).resolves.toMatchObject({ content: 'group\nA\n', size: 8 })
  })

  it('skips legacy Project File references without blocking immutable turn inputs', async () => {
    const registry = await setup()
    await createArtifact({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      artifactId: 'artifact-1',
      versionId: 'artifact-version-1',
      filename: 'normalized.csv',
      content: 'value\n1\n'
    })

    await expect(
      registry.registerTurn({
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1',
        uploads: [],
        references: [
          {
            id: 'legacy-upload',
            source: 'upload',
            name: 'legacy.csv',
            path: '/legacy/path.csv'
          },
          {
            id: 'artifact-1',
            sourceFileId: 'artifact-1',
            versionId: 'artifact-version-1',
            source: 'artifact',
            name: 'normalized.csv',
            path: '/ignored'
          }
        ]
      })
    ).resolves.toEqual([
      expect.objectContaining({
        inputFileVersionId: 'artifact-version-1',
        notebookPath: 'inputs/normalized-1a8098611195.csv'
      })
    ])

    expect(
      registry.getTurnInputs({
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1'
      })
    ).toEqual([
      expect.objectContaining({
        sourceKind: 'artifact-version',
        inputFileVersionId: 'artifact-version-1'
      })
    ])
  })

  it('keeps same-name input Versions distinct without nested or parent-relative paths', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-2',
      uploadFileId: 'upload-2',
      versionId: 'upload-version-2',
      filename: 'groups.csv',
      content: 'group\nB\n'
    })

    const promptInputs = await registry.registerTurn({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/ignored-a',
          size: 8
        },
        {
          id: 'upload-2',
          versionId: 'upload-version-2',
          versionNumber: 1,
          sessionId: 'source-session-2',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/ignored-b',
          size: 8
        }
      ],
      references: []
    })

    expect(promptInputs.map(({ notebookPath }) => notebookPath)).toEqual([
      'inputs/groups-dbdc13461d5e.csv',
      'inputs/groups-872ae8afd45b.csv'
    ])
    expect(promptInputs.every(({ notebookPath }) => notebookPath.split('/').length === 2)).toBe(
      true
    )
  })

  it('keeps a near-limit input name portable after adding its immutable suffix', async () => {
    const registry = await setup()
    const filename = `${'a'.repeat(240)}.csv`
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename,
      content: 'group\nA\n'
    })

    const [promptInput] = await registry.registerTurn({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: filename,
          originalName: filename,
          path: '/ignored',
          size: 8
        }
      ],
      references: []
    })

    expect(Buffer.byteLength(promptInput!.notebookPath.split('/').at(-1)!)).toBeLessThanOrEqual(255)
    expect(promptInput!.notebookPath).toMatch(/^inputs\/a+-dbdc13461d5e\.csv$/)
  })

  it('upgrades only resolver-used Versions on an execution-scoped run lease', async () => {
    const registry = await setup()
    const storageKey = await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    await registry.registerTurn({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'source-session-1',
          name: 'groups.csv',
          originalName: 'groups.csv',
          path: '/ignored',
          size: 8
        }
      ],
      references: []
    })

    const lease = await registry.openRun({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1'
    })
    expect(lease.getRunInputFiles()).toEqual([
      expect.objectContaining({ association: 'turn-attached' })
    ])
    await expect(
      lease.resolve({
        sourceKind: 'artifact-version',
        inputFileVersionId: 'upload-version-1'
      })
    ).rejects.toThrow(/not registered/i)
    const stagedPath = await lease.resolve({
      sourceKind: 'upload-version',
      inputFileVersionId: 'upload-version-1'
    })
    expect(stagedPath).not.toBe(await realpath(join(storageRoot!, ...storageKey.split('/'))))
    expect(stagedPath).toContain(getNotebookInputRoot(storageRoot!, 'project-1', 'active-session'))
    await expect(readFile(stagedPath, 'utf8')).resolves.toBe('group\nA\n')
    if (process.platform !== 'win32') expect((await stat(stagedPath)).mode & 0o222).toBe(0)
    await chmod(stagedPath, 0o644)
    await writeFile(stagedPath, 'group\nB\n')
    const [repairedPath, concurrentPath] = await Promise.all([
      lease.resolve({
        sourceKind: 'upload-version',
        inputFileVersionId: 'upload-version-1'
      }),
      lease.resolve({
        sourceKind: 'upload-version',
        inputFileVersionId: 'upload-version-1'
      })
    ])
    expect(repairedPath).toBe(stagedPath)
    expect(concurrentPath).toBe(stagedPath)
    await expect(readFile(stagedPath, 'utf8')).resolves.toBe('group\nA\n')
    await expect(lease.close()).resolves.toEqual([
      expect.objectContaining({ association: 'resolver-accessed', accessEvidence: 'resolver' })
    ])
    expect(() => lease.getRunInputFiles()).toThrow(/closed/i)
  })

  it('opens only the current producer output unless the exact Version is attached to the turn', async () => {
    const registry = await setup()
    await createArtifact({
      projectId: 'project-1',
      sessionId: 'source-session',
      artifactId: 'image-a',
      versionId: 'image-v1',
      filename: 'image.png',
      content: 'image-content'
    })
    const scope = {
      appSessionId: 'source-session',
      artifactRunId: 'artifact-run-source',
      rootFrameId: 'root-source',
      agentFrameId: 'agent-source',
      messageBranchId: 'branch-source',
      runtimeSegmentId: 'runtime-source',
      promptMessageId: 'prompt-source',
      assertActive: () => {}
    }
    const request = {
      projectId: 'project-1',
      sourceKind: 'artifact-version' as const,
      sourceFileId: 'image-a',
      inputFileVersionId: 'image-v1',
      scope
    }
    const opened = await registry.openTurnContent(request)
    expect(opened?.input).toMatchObject({
      inputFileVersionId: 'image-v1',
      association: 'resolver-accessed'
    })
    expect(Buffer.from(await opened!.lease.readRange(0, opened!.lease.size)).toString()).toBe(
      'image-content'
    )
    await opened!.lease.close()
    for (const field of [
      'appSessionId',
      'artifactRunId',
      'rootFrameId',
      'agentFrameId',
      'messageBranchId',
      'runtimeSegmentId',
      'promptMessageId'
    ]) {
      await expect(
        registry.openTurnContent({ ...request, scope: { ...scope, [field]: 'other' } })
      ).resolves.toBeUndefined()
    }
    await expect(
      registry.openTurnContent({ ...request, sourceFileId: 'forged-file' })
    ).resolves.toBeUndefined()
    await expect(
      registry.openTurnContent({ ...request, projectId: 'project-2' })
    ).resolves.toBeUndefined()

    const nextScope = { ...scope, artifactRunId: 'next-run', promptMessageId: 'next-prompt' }
    await registry.registerTurn({
      projectId: request.projectId,
      appSessionId: scope.appSessionId,
      promptMessageId: nextScope.promptMessageId,
      uploads: [],
      references: [
        {
          id: 'image-a',
          sourceFileId: 'image-a',
          versionId: 'image-v1',
          source: 'artifact',
          name: 'image.png',
          path: '/ignored'
        }
      ]
    })
    const attached = await registry.openTurnContent({ ...request, scope: nextScope })
    expect(attached?.input.inputFileVersionId).toBe('image-v1')
    await attached!.lease.close()
    registry.clearSession(scope.appSessionId)
    await expect(
      registry.openTurnContent({ ...request, scope: nextScope })
    ).resolves.toBeUndefined()
  })

  it('requires exact turn registration for Upload input and rejects another Session', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session',
      uploadFileId: 'image-upload',
      versionId: 'image-upload-v1',
      filename: 'image.png',
      content: 'image-content'
    })
    const scope = {
      appSessionId: 'source-session',
      artifactRunId: 'run',
      rootFrameId: 'root',
      agentFrameId: 'agent',
      messageBranchId: 'branch',
      runtimeSegmentId: 'segment',
      promptMessageId: 'prompt',
      assertActive: () => {}
    }
    const request = {
      projectId: 'project-1',
      sourceKind: 'upload-version' as const,
      sourceFileId: 'image-upload',
      inputFileVersionId: 'image-upload-v1',
      scope
    }
    await expect(registry.openTurnContent(request)).resolves.toBeUndefined()
    const turn = {
      projectId: 'project-1',
      appSessionId: scope.appSessionId,
      promptMessageId: scope.promptMessageId,
      references: [],
      uploads: [
        {
          id: 'image-upload',
          versionId: 'image-upload-v1',
          versionNumber: 1,
          sessionId: scope.appSessionId,
          name: 'image.png',
          originalName: 'image.png',
          path: '/ignored',
          size: 13
        }
      ]
    }
    await registry.registerTurn(turn)
    const opened = await registry.openTurnContent(request)
    expect(opened?.input.sourceKind).toBe('upload-version')
    await opened!.lease.close()
    await registry.registerTurn({ ...turn, appSessionId: 'another-session' })
    await expect(
      registry.openTurnContent({ ...request, scope: { ...scope, appSessionId: 'another-session' } })
    ).resolves.toBeUndefined()
  })

  it('adds validated workflow Artifact Versions to a run and de-duplicates turn inputs', async () => {
    const registry = await setup()
    await createArtifact({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      artifactId: 'panel-a',
      versionId: 'panel-a-v1',
      filename: 'panel_A.png',
      content: 'panel-a'
    })
    await createArtifact({
      projectId: 'project-1',
      sessionId: 'source-session-2',
      artifactId: 'panel-b',
      versionId: 'panel-b-v1',
      filename: 'panel_B.png',
      content: 'panel-b'
    })
    const turn = {
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt-1'
    }
    await registry.registerTurn({
      ...turn,
      uploads: [],
      references: [
        {
          id: 'panel-a',
          sourceFileId: 'panel-a',
          versionId: 'panel-a-v1',
          source: 'artifact',
          name: 'panel_A.png',
          path: '/ignored'
        }
      ]
    })

    const lease = await registry.openRun({
      ...turn,
      artifactVersionInputs: ['panel-a-v1', 'panel-b-v1', 'panel-b-v1']
    })
    expect(
      lease.getRunInputFiles().map(({ sourceKind, inputFileVersionId, association }) => ({
        sourceKind,
        inputFileVersionId,
        association
      }))
    ).toEqual([
      {
        sourceKind: 'artifact-version',
        inputFileVersionId: 'panel-a-v1',
        association: 'turn-attached'
      },
      {
        sourceKind: 'artifact-version',
        inputFileVersionId: 'panel-b-v1',
        association: 'turn-attached'
      }
    ])
  })

  it('accepts an explicit native upload Version as immutable Notebook provenance', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session',
      uploadFileId: 'csv',
      versionId: 'csv-v1',
      filename: 'input.csv',
      content: 'x\n42\n'
    })
    const lease = await registry.openRun({
      projectId: 'project-1',
      appSessionId: 'active-session',
      promptMessageId: 'prompt',
      artifactVersionInputs: ['csv-v1', 'csv-v1']
    })
    expect(lease.getRunInputFiles()).toEqual([
      expect.objectContaining({
        sourceKind: 'upload-version',
        sourceFileId: 'csv',
        inputFileVersionId: 'csv-v1'
      })
    ])
    const path = await lease.resolve({ sourceKind: 'upload-version', inputFileVersionId: 'csv-v1' })
    await expect(readFile(path, 'utf8')).resolves.toBe('x\n42\n')
    await lease.close()
  })

  it.each(['cross-project', 'deleted-session', 'unready-version', 'ambiguous-version'] as const)(
    'rejects an explicit upload provenance input with %s ownership',
    async (condition) => {
      const registry = await setup()
      await createUpload({
        projectId: 'project-1',
        sessionId: 'source-session',
        uploadFileId: 'csv',
        versionId: 'csv-v1',
        filename: 'input.csv',
        content: 'x\n42\n'
      })
      if (condition === 'deleted-session') {
        await client!.fileOriginSession.update({
          where: { projectId_sessionId: { projectId: 'project-1', sessionId: 'source-session' } },
          data: { state: 'deleting', deletionOperationId: 'delete-1', retainedReviewIdsJson: '[]' }
        })
      }
      if (condition === 'unready-version') {
        await client!.uploadVersion.update({ where: { id: 'csv-v1' }, data: { state: 'staging' } })
      }
      if (condition === 'ambiguous-version') {
        await createArtifact({
          projectId: 'project-1',
          sessionId: 'source-session',
          artifactId: 'artifact',
          versionId: 'csv-v1',
          filename: 'other.csv',
          content: 'x\n0\n'
        })
      }
      await expect(
        registry.openRun({
          projectId: condition === 'cross-project' ? 'project-2' : 'project-1',
          appSessionId: 'active-session',
          promptMessageId: 'prompt',
          artifactVersionInputs: ['csv-v1']
        })
      ).rejects.toThrow(
        condition === 'ambiguous-version' ? 'ambiguous' : 'unavailable in this Project'
      )
    }
  )

  it('fails closed when a workflow Artifact Version is unavailable in the Project', async () => {
    const registry = await setup()
    await expect(
      registry.openRun({
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1',
        artifactVersionInputs: ['missing-panel-version']
      })
    ).rejects.toThrow('Artifact Version is unavailable in this Project: missing-panel-version')
  })

  it(
    'rechecks Version state and immutable metadata before a run',
    async () => {
      const registry = await setup()
      await createUpload({
        projectId: 'project-1',
        sessionId: 'source-session-1',
        uploadFileId: 'upload-1',
        versionId: 'upload-version-1',
        filename: 'groups.csv',
        content: 'group\nA\n'
      })
      const attachment = {
        id: 'upload-1',
        versionId: 'upload-version-1',
        versionNumber: 1,
        sessionId: 'source-session-1',
        name: 'groups.csv',
        originalName: 'groups.csv',
        path: '/ignored',
        size: 8
      }
      await client!.uploadVersion.update({
        where: { id: 'upload-version-1' },
        data: { state: 'staging' }
      })
      await expect(
        registry.registerTurn({
          projectId: 'project-1',
          appSessionId: 'active-session',
          promptMessageId: 'prompt-staging',
          uploads: [attachment],
          references: []
        })
      ).rejects.toThrow(/unavailable in this Project/)

      await client!.uploadVersion.update({
        where: { id: 'upload-version-1' },
        data: { state: 'ready' }
      })
      const turn = {
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-ready'
      }
      await registry.registerTurn({ ...turn, uploads: [attachment], references: [] })
      await client!.uploadVersion.update({
        where: { id: 'upload-version-1' },
        data: { versionNumber: 2 }
      })
      await expect(registry.openRun(turn)).rejects.toThrow(/registration no longer matches/i)
    },
    WINDOWS_SQLITE_TEST_TIMEOUT_MS
  )

  it('rejects same-size input corruption during turn registration', async () => {
    const registry = await setup()
    const storageKey = await createUpload({
      projectId: 'project-1',
      sessionId: 'source-session-1',
      uploadFileId: 'upload-1',
      versionId: 'upload-version-1',
      filename: 'groups.csv',
      content: 'group\nA\n'
    })
    await writeManagedContent(storageKey, 'group\nB\n')

    await expect(
      registry.registerTurn({
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1',
        uploads: [
          {
            id: 'upload-1',
            versionId: 'upload-version-1',
            versionNumber: 1,
            sessionId: 'source-session-1',
            name: 'groups.csv',
            originalName: 'groups.csv',
            path: '/ignored',
            size: 8
          }
        ],
        references: []
      })
    ).rejects.toThrow(/corrupt|checksum/i)
  })

  it('rejects cross-Project identities and conflicting registration for the same prompt', async () => {
    const registry = await setup()
    await createUpload({
      projectId: 'project-2',
      sessionId: 'session-2',
      uploadFileId: 'upload-2',
      versionId: 'upload-version-2',
      filename: 'private.csv',
      content: 'private'
    })

    await expect(
      registry.registerTurn({
        projectId: 'project-1',
        appSessionId: 'active-session',
        promptMessageId: 'prompt-1',
        uploads: [],
        references: [
          {
            id: 'upload-2',
            sourceFileId: 'upload-2',
            versionId: 'upload-version-2',
            source: 'upload',
            name: 'private.csv',
            path: '/ignored'
          }
        ]
      })
    ).rejects.toThrow(/unavailable in this Project/)
  })
})
