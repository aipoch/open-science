import { describe, expect, it, vi } from 'vitest'

import { PROJECT_NAME_MAX_LENGTH } from '../../shared/projects'
import { ProjectRepository, type ProjectClient } from './repository'

const createRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'project-1',
  name: 'Research',
  description: 'A project',
  agentContext: '',
  isExample: false,
  pinned: false,
  archivedAt: null,
  deletedAt: null,
  createdAt: new Date(1710000000000),
  updatedAt: new Date(1710000000100),
  ...overrides
})

// Builds a mock project delegate; each method is a spy the tests can assert against.
const createMockClient = (
  methods: Partial<
    Record<'findMany' | 'findUnique' | 'create' | 'update' | 'updateMany' | 'delete', unknown>
  >
): {
  client: ProjectClient
  executeRaw: ReturnType<typeof vi.fn>
  project: Record<string, ReturnType<typeof vi.fn>>
  projectDeletionIntent: Record<string, ReturnType<typeof vi.fn>>
  projectPreviewState: { deleteMany: ReturnType<typeof vi.fn> }
  sessionReplayProgress: { deleteMany: ReturnType<typeof vi.fn> }
  sessionDiscussionSnapshot: { deleteMany: ReturnType<typeof vi.fn> }
  projectLiterature: { deleteMany: ReturnType<typeof vi.fn> }
  pdfAnnotationSourceBinding: {
    findMany: ReturnType<typeof vi.fn>
    findFirst: ReturnType<typeof vi.fn>
    deleteMany: ReturnType<typeof vi.fn>
  }
  pdfAnnotationDocument: { delete: ReturnType<typeof vi.fn> }
  pdfAnnotation: { deleteMany: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> }
  bookmark: { deleteMany: ReturnType<typeof vi.fn> }
  visionEvidence: { deleteMany: ReturnType<typeof vi.fn> }
  memoryEntry: { deleteMany: ReturnType<typeof vi.fn> }
  memorySettings: { update: ReturnType<typeof vi.fn> }
} => {
  const project = {
    findMany: vi.fn(methods.findMany as never),
    findUnique: vi.fn(methods.findUnique as never),
    create: vi.fn(methods.create as never),
    update: vi.fn(methods.update as never),
    updateMany: vi.fn(methods.updateMany as never),
    delete: vi.fn(methods.delete as never)
  }

  const projectDeletionIntent = {
    upsert: vi.fn().mockResolvedValue(undefined),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    findMany: vi.fn().mockResolvedValue([])
  }
  const executeRaw = vi.fn().mockResolvedValue(1)
  const projectLiterature = { deleteMany: vi.fn(() => Promise.resolve({ count: 1 })) }
  const projectPreviewState = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) }
  const sessionReplayProgress = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) }
  const sessionDiscussionSnapshot = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) }
  const pdfAnnotation = {
    findMany: vi.fn().mockResolvedValue([{ id: 'annotation-1' }]),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 })
  }
  const pdfAnnotationSourceBinding = {
    findMany: vi.fn().mockResolvedValue([{ documentId: 'document-1' }]),
    findFirst: vi.fn().mockResolvedValue(null),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 })
  }
  const pdfAnnotationDocument = {
    findUnique: vi.fn().mockResolvedValue({ id: 'document-1', pdfDocumentId: null }),
    delete: vi.fn().mockResolvedValue({})
  }
  const bookmark = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) }
  const visionEvidence = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) }
  const memoryEntry = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) }
  const memorySettings = {
    update: vi.fn().mockResolvedValue({ revision: 7 })
  }
  const client = {
    $executeRaw: executeRaw,
    $queryRawUnsafe: vi.fn().mockResolvedValue([{ secure_delete: 1n }]),
    $transaction: vi.fn((operation: (transaction: unknown) => unknown) => operation(client)),
    project,
    projectDeletionIntent,
    projectPreviewState,
    sessionReplayProgress,
    sessionDiscussionSnapshot,
    bookmark,
    pdfAnnotation,
    pdfAnnotationSourceBinding,
    pdfAnnotationDocument,
    pdfAnnotationImport: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    tagAssignment: { deleteMany: vi.fn() },
    projectLiterature,
    visionEvidence,
    memoryEntry,
    memorySettings
  } as unknown as ProjectClient

  return {
    sessionReplayProgress,
    sessionDiscussionSnapshot,
    client,
    executeRaw,
    project,
    projectDeletionIntent,
    projectPreviewState,
    bookmark,
    pdfAnnotation,
    pdfAnnotationSourceBinding,
    pdfAnnotationDocument,
    projectLiterature,
    visionEvidence,
    memoryEntry,
    memorySettings
  }
}

describe('project repository', () => {
  it('lists projects most-recently-updated first as epoch-ms timestamps', async () => {
    const { client, project } = createMockClient({
      findMany: () => Promise.resolve([createRow()])
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.list()).resolves.toEqual([
      {
        id: 'project-1',
        name: 'Research',
        description: 'A project',
        sessionDefaults: {},
        isExample: false,
        createdAt: 1710000000000,
        updatedAt: 1710000000100
      }
    ])
    expect(project.findMany).toHaveBeenCalledWith({
      where: { deletedAt: null },
      orderBy: { updatedAt: 'desc' }
    })
  })

  it('hides projects with a committed deletion intent before soft deletion completes', async () => {
    const deletingProject = createRow({ id: 'project-deleting', name: 'Deleting' })
    const activeProject = createRow({ id: 'project-active', name: 'Active' })
    const { client, projectDeletionIntent } = createMockClient({
      findMany: () => Promise.resolve([deletingProject, activeProject])
    })
    projectDeletionIntent.findMany.mockResolvedValue([{ projectId: 'project-deleting' }])
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.list()).resolves.toEqual([
      expect.objectContaining({ id: 'project-active', name: 'Active' })
    ])
  })

  it('keeps every project available when one row has malformed Session defaults', async () => {
    const { client } = createMockClient({
      findMany: () =>
        Promise.resolve([
          createRow({ id: 'corrupt-project', sessionDefaults: '{not-json' }),
          createRow({ id: 'healthy-project', sessionDefaults: '{}' })
        ])
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    const projects = await repository.list()

    expect(projects.map(({ id }) => id)).toEqual(['corrupt-project', 'healthy-project'])
    expect(projects[0]?.sessionDefaults).toEqual({
      permissionProfile: 'ask',
      delegationPolicy: 'deny'
    })
  })

  it('returns null when a project is not found', async () => {
    const { client } = createMockClient({ findUnique: () => Promise.resolve(null) })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.get('missing')).resolves.toBeNull()
  })

  it('hides a soft-deleted project', async () => {
    const { client } = createMockClient({
      findUnique: () => Promise.resolve(createRow({ deletedAt: new Date(1710000000200) }))
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.get('project-1')).resolves.toBeNull()
  })

  it('preserves valid safety defaults when another stored default fails validation', async () => {
    const { client } = createMockClient({
      findUnique: () =>
        Promise.resolve(
          createRow({
            sessionDefaults:
              '{"permissionProfile":"ask","delegationPolicy":"deny","memoryEnabled":"not-a-boolean"}'
          })
        )
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.get('project-1')).resolves.toMatchObject({
      id: 'project-1',
      name: 'Research',
      sessionDefaults: { permissionProfile: 'ask', delegationPolicy: 'deny' }
    })
  })

  it('uses conservative values when stored safety defaults fail validation', async () => {
    const { client } = createMockClient({
      findUnique: () =>
        Promise.resolve(
          createRow({
            sessionDefaults:
              '{"permissionProfile":"unrestricted","delegationPolicy":"sometimes","memoryEnabled":false}'
          })
        )
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.get('project-1')).resolves.toMatchObject({
      sessionDefaults: {
        permissionProfile: 'ask',
        delegationPolicy: 'deny',
        memoryEnabled: false
      }
    })
  })

  it('checks active existence without hydrating optional Project configuration', async () => {
    const { client, project } = createMockClient({
      findUnique: () => Promise.resolve({ deletedAt: null })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.exists('project-1')).resolves.toBe(true)
    expect(project.findUnique).toHaveBeenCalledWith({
      where: { id: 'project-1' },
      select: { deletedAt: true }
    })
  })

  it('trims the name and defaults the description on create', async () => {
    const { client, project } = createMockClient({
      create: () => Promise.resolve(createRow({ name: 'Trimmed', description: '' }))
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.create({ name: '  Trimmed  ' })

    expect(project.create).toHaveBeenCalledWith({
      data: {
        name: 'Trimmed',
        description: '',
        agentContext: '',
        optimizationPrompt: ''
      }
    })
  })

  it('rejects a blank project name without touching the database', async () => {
    const { client, project } = createMockClient({})
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.create({ name: '   ' })).rejects.toThrow('Project name is required.')
    expect(project.create).not.toHaveBeenCalled()
  })

  it('patches only the provided fields on update', async () => {
    const sessionDefaults = {
      permissionProfile: 'auto',
      memoryEnabled: false,
      agentTracingEnabled: true
    } as const
    const updated = createRow({
      name: 'Renamed',
      updatedAt: new Date(1710000000200),
      sessionDefaults: JSON.stringify(sessionDefaults)
    })
    const { client, project } = createMockClient({
      findUnique: () => Promise.resolve(updated),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(
      repository.update({
        id: 'project-1',
        name: '  Renamed  ',
        sessionDefaults,
        expectedUpdatedAt: 1710000000100
      })
    ).resolves.toMatchObject({ sessionDefaults })

    expect(project.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'project-1',
        deletedAt: null,
        updatedAt: new Date(1710000000100)
      },
      data: {
        name: 'Renamed',
        sessionDefaults: JSON.stringify(sessionDefaults),
        updatedAt: expect.any(Date)
      }
    })
    expect(project.update).not.toHaveBeenCalled()
  })

  it('rejects an ordinary update when the Project changed elsewhere', async () => {
    const { client, project } = createMockClient({
      updateMany: () => Promise.resolve({ count: 0 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(
      repository.update({
        id: 'project-1',
        name: 'Renamed',
        expectedUpdatedAt: 1710000000100
      })
    ).rejects.toThrow('Project changed elsewhere.')

    expect(project.findUnique).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'saves a tracing setting of %s without replacing other defaults',
    async (enabled) => {
      const defaults = { memoryEnabled: false, permissionProfile: 'auto' }
      const sessionDefaults = { ...defaults, agentTracingEnabled: enabled }
      const { client, project } = createMockClient({
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(createRow({ sessionDefaults: JSON.stringify(defaults) }))
          .mockResolvedValueOnce(createRow({ sessionDefaults: JSON.stringify(sessionDefaults) })),
        updateMany: () => Promise.resolve({ count: 1 })
      })
      const repository = new ProjectRepository(() => Promise.resolve(client))

      await expect(
        repository.update({
          id: 'project-1',
          expectedUpdatedAt: 1710000000100,
          agentTracingEnabled: enabled
        })
      ).resolves.toMatchObject({ sessionDefaults })
      expect(project.updateMany).toHaveBeenCalledWith({
        where: { id: 'project-1', deletedAt: null, updatedAt: new Date(1710000000100) },
        data: {
          sessionDefaults: JSON.stringify({
            permissionProfile: 'auto',
            memoryEnabled: false,
            agentTracingEnabled: enabled
          }),
          updatedAt: expect.any(Date)
        }
      })
    }
  )

  it('returns an ordinary update after the write commits despite malformed Session defaults', async () => {
    const updated = createRow({
      name: 'Renamed',
      sessionDefaults: '{not-json',
      updatedAt: new Date(1710000000200)
    })
    const { client, project } = createMockClient({
      findUnique: () => Promise.resolve(updated),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(
      repository.update({
        id: 'project-1',
        name: 'Renamed',
        expectedUpdatedAt: 1710000000100
      })
    ).resolves.toMatchObject({ name: 'Renamed', sessionDefaults: {} })

    expect(project.updateMany).toHaveBeenCalledOnce()
  })

  it('does not roll back concurrent activity time while changing pin placement', async () => {
    let persisted = createRow()
    const concurrentUpdatedAt = new Date(1710000000200)
    const { client, executeRaw, project } = createMockClient({
      findUnique: () => Promise.resolve(persisted),
      update: ({ data }: { data: Record<string, unknown> }) => {
        persisted = { ...persisted, updatedAt: concurrentUpdatedAt, ...data }
        return Promise.resolve(persisted)
      }
    })
    executeRaw.mockImplementation(() => {
      persisted = { ...persisted, pinned: true, updatedAt: concurrentUpdatedAt }
      return Promise.resolve(1)
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(
      repository.update({
        id: 'project-1',
        pinned: true,
        expectedUpdatedAt: 1710000000100
      })
    ).resolves.toMatchObject({ pinned: true, updatedAt: concurrentUpdatedAt.getTime() })

    expect(executeRaw).toHaveBeenCalledOnce()
    expect(project.update).not.toHaveBeenCalled()
  })

  it('soft-deletes a project while removing active-only derived children', async () => {
    const {
      client,
      project,
      projectPreviewState,
      sessionReplayProgress,
      sessionDiscussionSnapshot,
      bookmark,
      pdfAnnotation,
      pdfAnnotationSourceBinding,
      pdfAnnotationDocument,
      visionEvidence,
      memoryEntry,
      memorySettings
    } = createMockClient({
      findUnique: () => Promise.resolve(createRow()),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.delete('project-1')).resolves.toEqual({ memoryRevision: 7 })

    expect(projectPreviewState.deleteMany).toHaveBeenCalledWith({
      where: { projectId: 'project-1' }
    })
    expect(bookmark.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'project-1' } })
    expect(sessionReplayProgress.deleteMany).toHaveBeenCalledWith({
      where: { projectId: 'project-1' }
    })
    expect(sessionDiscussionSnapshot.deleteMany).toHaveBeenCalledWith({
      where: { sourceProjectId: 'project-1' }
    })
    expect(pdfAnnotationSourceBinding.deleteMany).toHaveBeenCalledWith({
      where: {
        projectId: 'project-1',
        sourceKind: undefined,
        sourceFileId: undefined,
        versionId: undefined
      }
    })
    expect(pdfAnnotation.findMany).toHaveBeenCalledWith({
      where: { documentId: 'document-1' },
      select: { id: true }
    })
    expect(pdfAnnotationDocument.delete).toHaveBeenCalledWith({ where: { id: 'document-1' } })
    expect(visionEvidence.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'project-1' } })
    expect(memoryEntry.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'project-1' } })
    expect(memorySettings.update).toHaveBeenCalledWith({
      where: { id: 'memory-settings' },
      data: { revision: { increment: 1 } },
      select: { revision: true }
    })
    expect(project.updateMany).toHaveBeenCalledWith({
      where: { id: 'project-1', deletedAt: null },
      data: {
        deletedAt: expect.any(Date),
        updatedAt: new Date(1710000000100)
      }
    })
    expect(project.delete).not.toHaveBeenCalled()
  })

  it('changes archive visibility with compare-and-set while preserving activity time', async () => {
    const archived = createRow({
      updatedAt: new Date(1710000000100),
      archivedAt: new Date(1710000000200)
    })
    const findUnique = vi.fn().mockResolvedValue(archived)
    const { client, executeRaw, project } = createMockClient({
      findUnique,
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(
      repository.updateArchive(
        { id: 'project-1', archived: true, expectedArchiveRevision: 0 },
        1710000000200
      )
    ).resolves.toMatchObject({ archivedAt: 1710000000200, updatedAt: 1710000000100 })

    expect(executeRaw).toHaveBeenCalledOnce()
    expect(project.updateMany).not.toHaveBeenCalled()
  })

  it('persists, lists, and clears project deletion intents', async () => {
    const { client, projectDeletionIntent } = createMockClient({})
    projectDeletionIntent.findMany.mockResolvedValue([{ projectId: 'project-1' }])
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.createDeletionIntent('project-1')
    await expect(repository.listDeletionIntents()).resolves.toEqual(['project-1'])
    await repository.deleteDeletionIntent('project-1')

    expect(projectDeletionIntent.upsert).toHaveBeenCalledWith({
      where: { projectId: 'project-1' },
      create: { projectId: 'project-1' },
      update: {}
    })
    expect(projectDeletionIntent.findMany).toHaveBeenCalledWith({
      orderBy: { createdAt: 'asc' },
      select: { projectId: true }
    })
    expect(projectDeletionIntent.deleteMany).toHaveBeenCalledWith({
      where: { projectId: 'project-1' }
    })
  })

  it('projects retained names for pending cleanup without dropping historical orphans', async () => {
    const { client, project, projectDeletionIntent } = createMockClient({})
    projectDeletionIntent.findMany.mockResolvedValue([
      { projectId: 'project-1' },
      { projectId: 'project-orphan' }
    ])
    project.findMany.mockResolvedValue([
      { id: 'project-1', name: 'R'.repeat(PROJECT_NAME_MAX_LENGTH + 1) }
    ])
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await expect(repository.listDeletionCleanupProjects()).resolves.toEqual([
      { projectId: 'project-1', projectName: 'R'.repeat(PROJECT_NAME_MAX_LENGTH) },
      { projectId: 'project-orphan' }
    ])
    expect(project.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['project-1', 'project-orphan'] } },
      select: { id: true, name: true }
    })
  })

  it('persists a trimmed Agent Context on create', async () => {
    const { client, project } = createMockClient({
      create: () => Promise.resolve(createRow({ agentContext: 'Always cite DOIs.' }))
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.create({ name: 'Research', agentContext: '  Always cite DOIs.  ' })

    expect(project.create).toHaveBeenCalledWith({
      data: {
        name: 'Research',
        description: '',
        agentContext: 'Always cite DOIs.',
        optimizationPrompt: ''
      }
    })
  })

  it('patches the Agent Context on update without touching other fields', async () => {
    const { client, project } = createMockClient({
      findUnique: () => Promise.resolve(createRow({ agentContext: 'Prefer Python.' })),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.update({
      id: 'project-1',
      agentContext: '  Prefer Python.  ',
      expectedUpdatedAt: 1710000000100
    })

    expect(project.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'project-1',
        deletedAt: null,
        updatedAt: new Date(1710000000100)
      },
      data: { agentContext: 'Prefer Python.', updatedAt: expect.any(Date) }
    })
  })

  it('keeps the Agent Context when pinning in the same update', async () => {
    const { client, executeRaw, project } = createMockClient({
      findUnique: () =>
        Promise.resolve(createRow({ pinned: true, agentContext: 'Always cite DOIs.' })),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.update({
      id: 'project-1',
      pinned: true,
      agentContext: 'Always cite DOIs.',
      expectedUpdatedAt: 1710000000100
    })

    // A combined pin + Agent Context edit must not enter the pin-only raw-SQL fast path, which
    // would silently drop the Agent Context.
    expect(executeRaw).not.toHaveBeenCalled()
    expect(project.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'project-1',
        deletedAt: null,
        updatedAt: new Date(1710000000100)
      },
      data: {
        pinned: true,
        agentContext: 'Always cite DOIs.',
        updatedAt: expect.any(Date)
      }
    })
  })

  it('persists the optimization prompt when pinning in the same update', async () => {
    const { client, executeRaw, project } = createMockClient({
      findUnique: () =>
        Promise.resolve(createRow({ pinned: true, optimizationPrompt: 'Keep it concise.' })),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.update({
      id: 'project-1',
      pinned: true,
      optimizationPrompt: 'Keep it concise.',
      expectedUpdatedAt: 1710000000100
    })

    expect(executeRaw).not.toHaveBeenCalled()
    expect(project.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'project-1',
        deletedAt: null,
        updatedAt: new Date(1710000000100)
      },
      data: {
        pinned: true,
        optimizationPrompt: 'Keep it concise.',
        updatedAt: expect.any(Date)
      }
    })
  })

  it('maps a non-empty Agent Context from stored rows and omits an empty one', async () => {
    const { client } = createMockClient({
      findMany: () =>
        Promise.resolve([
          createRow({ id: 'with-context', agentContext: 'Always cite DOIs.' }),
          createRow({ id: 'without-context', agentContext: '' })
        ])
    })
    const repository = new ProjectRepository(() => Promise.resolve(client))

    const projects = await repository.list()

    expect(projects[0]).toMatchObject({ id: 'with-context', agentContext: 'Always cite DOIs.' })
    expect(projects[1]).toMatchObject({ id: 'without-context' })
    expect('agentContext' in projects[1]!).toBe(false)
  })

  it('scopes PRAGMA secure_delete = ON to project deletion and restores OFF on success and failure', async () => {
    const { client, memoryEntry, project } = createMockClient({
      findMany: () => Promise.resolve([createRow()]),
      findUnique: () => Promise.resolve(createRow()),
      create: () => Promise.resolve(createRow()),
      updateMany: () => Promise.resolve({ count: 1 })
    })
    const queryRawUnsafe = client.$queryRawUnsafe as ReturnType<typeof vi.fn>
    const repository = new ProjectRepository(() => Promise.resolve(client))

    await repository.list()
    await repository.get('project-1')
    await repository.exists('project-1')
    await repository.create({ name: 'Non-delete' })
    await repository.update({ id: 'project-1', name: 'Updated', expectedUpdatedAt: 1710000000100 })
    await repository.updateArchive(
      { id: 'project-1', archived: true, expectedArchiveRevision: 0 },
      1710000000200
    )
    expect(queryRawUnsafe).not.toHaveBeenCalled()

    let checkpointCalls = 0
    queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql === 'PRAGMA journal_mode') return Promise.resolve([{ journal_mode: 'wal' }])
      if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
        checkpointCalls += 1
        return Promise.resolve(
          checkpointCalls === 1
            ? [{ busy: 1n, log: 2n, checkpointed: 1n }]
            : [{ busy: 0n, log: 0n, checkpointed: 0n }]
        )
      }
      return Promise.resolve([])
    })

    await repository.delete('project-1')

    expect(queryRawUnsafe.mock.calls.map(([sql]) => sql)).toEqual([
      'PRAGMA secure_delete = ON',
      'PRAGMA journal_mode',
      'PRAGMA wal_checkpoint(TRUNCATE)',
      'PRAGMA wal_checkpoint(TRUNCATE)',
      'PRAGMA secure_delete = OFF'
    ])
    expect(queryRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(
      memoryEntry.deleteMany.mock.invocationCallOrder[0]!
    )
    expect(project.updateMany.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      queryRawUnsafe.mock.invocationCallOrder[1]!
    )
    expect(queryRawUnsafe.mock.invocationCallOrder[3]!).toBeLessThan(
      queryRawUnsafe.mock.invocationCallOrder[4]!
    )

    queryRawUnsafe.mockClear()
    queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql === 'PRAGMA journal_mode') return Promise.resolve([{ journal_mode: 'wal' }])
      if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
        return Promise.resolve([{ busy: 1n, log: 2n, checkpointed: 1n }])
      }
      return Promise.resolve([])
    })
    await expect(repository.delete('project-1')).rejects.toThrow(
      'WAL checkpoint could not truncate the journal after secure deletion'
    )
    expect(queryRawUnsafe.mock.calls.at(-1)?.[0]).toBe('PRAGMA secure_delete = OFF')

    queryRawUnsafe.mockClear()
    memoryEntry.deleteMany.mockRejectedValueOnce(new Error('forced delete failure'))
    await expect(repository.delete('project-1')).rejects.toThrow('forced delete failure')
    expect(queryRawUnsafe.mock.calls.map(([sql]) => sql)).toEqual([
      'PRAGMA secure_delete = ON',
      'PRAGMA secure_delete = OFF'
    ])
  })
})
