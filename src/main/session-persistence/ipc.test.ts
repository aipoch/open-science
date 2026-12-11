import { createComputeExecution } from '@aipoch/compute/node'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as projectDatabase from '../projects/prisma-client'
import * as storageRoot from '../storage-root'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { configureTestElectronHost } from '../../../test/runtime-host'
import { ELECTRON_APPLICATION_COMMAND_CHANNELS } from '../../shared/renderer-contract-catalog'
import { registerApplicationCommandElectronAdapter } from '../application-command-electron-adapter'
import { RuntimeWriterOwner } from './runtime-writer'

import type { Logger } from '@aipoch/diagnostics/node'
import type { ComputeJob } from '../../shared/compute'
import {
  createEmptySessionManifest,
  materializeSessionConversationGraph,
  SessionDeletionCommittedError,
  SessionRevisionConflictError,
  SessionSizeLimitError,
  type LoadAllSessionsResult,
  type PersistedChatSession
} from '../../shared/session-persistence'
import type { ComputeJobRepository } from '../compute/job-repository'
import type { ComputeHostRepository } from '../compute/repository'
import {
  ProjectDeletionCoordinator,
  type ProjectDeletionRepository,
  type ProjectSessionDeletion
} from '../projects/deletion-coordinator'
import type { ReviewRepository } from '../reviewer/repository'

const { broadcastLifecycleEvent, getLifecycleClientId, ipcHandlers, registrationFailure } =
  vi.hoisted(() => ({
    broadcastLifecycleEvent: vi.fn(),
    getLifecycleClientId: vi.fn(
      (event: { sender: { id: number } }) => `electron:${event.sender.id}`
    ),
    ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    registrationFailure: {
      channel: undefined as string | undefined,
      error: undefined as Error | undefined,
      rejectDuplicates: false
    }
  }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      if (registrationFailure.channel === channel) throw registrationFailure.error
      if (registrationFailure.rejectDuplicates && ipcHandlers.has(channel))
        throw new Error(`Attempted to register a second handler for '${channel}'`)
      ipcHandlers.set(channel, handler)
    }
  }
}))
vi.mock('../lifecycle-broadcast', () => ({
  broadcastLifecycleEvent,
  getLifecycleClientId
}))

import { SessionDeletionOwner } from '../session-deletion/owner'
import { beginMigration, clearMigrationPending } from '../storage/migration-state'
import {
  canReconcileSessionAbsences,
  coordinateSessionPersistenceWithProjectDeletions,
  createDefaultSessionRepository,
  createSessionPersistenceHandlers,
  createSessionPersistenceHandlersWithAttributionAuthority,
  loadSessionMetadataAfterProjectRecovery,
  loadSessionsAfterProjectRecovery,
  registerSessionPersistenceIpcHandlers,
  withSessionDeletionCleanup,
  type SessionPersistenceBackend,
  type SessionPersistenceHandlers
} from './ipc'
import { MainMessageAttributionAuthority } from './message-attribution-authority'

beforeEach(() => {
  ipcHandlers.clear()
  broadcastLifecycleEvent.mockClear()
  getLifecycleClientId.mockClear()
  registrationFailure.channel = undefined
  registrationFailure.error = undefined
  registrationFailure.rejectDuplicates = false
})
afterEach(() => clearMigrationPending())

const createSession = (): PersistedChatSession => ({
  id: 'session-1',
  projectId: 'project-a',
  title: 'Session',
  cwd: '/workspace/project',
  status: 'idle',
  messages: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000
})

// Minimal mock review repository that satisfies the cascade contract.
const createMockReviewRepository = (): ReviewRepository =>
  ({
    deleteReviewsForSession: vi.fn().mockResolvedValue(undefined),
    deleteReviewsForProject: vi.fn().mockResolvedValue(undefined)
  }) as unknown as ReviewRepository

describe('session deletion finalizers', () => {
  it('preserves all cleanup failures and retries finalizers on a later deletion request', async () => {
    const projectionFailure = new SessionDeletionCommittedError(new Error('projection failed'))
    const permissionFailure = new Error('permission pruning failed')
    const bindingFailure = new Error('binding cleanup failed')
    const deleteAuthority = vi
      .fn()
      .mockRejectedValueOnce(projectionFailure)
      .mockResolvedValue(undefined)
    const prunePermissions = vi
      .fn()
      .mockRejectedValueOnce(permissionFailure)
      .mockResolvedValue(undefined)
    const clearBinding = vi.fn().mockImplementationOnce(() => {
      throw bindingFailure
    })
    const deleteSession = withSessionDeletionCleanup(
      withSessionDeletionCleanup(deleteAuthority, prunePermissions),
      clearBinding
    )

    await expect(deleteSession('project-a', 'session-1')).rejects.toMatchObject({
      name: 'SessionDeletionCommittedError',
      cause: expect.objectContaining({
        errors: [
          expect.objectContaining({
            cause: expect.objectContaining({ errors: [projectionFailure, permissionFailure] })
          }),
          bindingFailure
        ]
      })
    })
    await expect(deleteSession('project-a', 'session-1')).resolves.toBeUndefined()
    expect(prunePermissions).toHaveBeenCalledTimes(2)
    expect(clearBinding).toHaveBeenCalledTimes(2)
  })

  it.each(['authority', 'projection', 'permissions', 'binding', 'attachments', 'none'] as const)(
    'preserves the commit boundary and attempts finalizers after %s failure',
    async (failurePhase) => {
      const failure = new Error(`injected ${failurePhase} failure`)
      const calls: string[] = []
      const deleteAuthority = vi.fn(async () => {
        calls.push('authority')
        if (failurePhase === 'authority') throw failure
        if (failurePhase === 'projection') throw new SessionDeletionCommittedError(failure)
      })
      const prunePermissions = vi.fn(async () => {
        calls.push('permissions')
        if (failurePhase === 'permissions') throw failure
      })
      const clearBinding = vi.fn(() => {
        calls.push('binding')
        if (failurePhase === 'binding') throw failure
      })
      const removeAttachments = vi.fn(async () => {
        calls.push('attachments')
        if (failurePhase === 'attachments') throw Object.assign(failure, { code: 'EACCES' })
      })
      const commitSessionDeletion = vi.fn(async () => {})
      const deleteSession = vi.fn(
        withSessionDeletionCleanup(
          withSessionDeletionCleanup(
            withSessionDeletionCleanup(deleteAuthority, prunePermissions),
            clearBinding
          ),
          removeAttachments
        )
      )
      const owner = new SessionDeletionOwner({
        runtime: {
          liveSessionProjectId: () => undefined,
          deleteSession: vi.fn().mockResolvedValue({ sessionIds: [] })
        },
        persistence: {
          deleteSession: ({ projectId, sessionId }) => deleteSession(projectId, sessionId)
        },
        backgroundResults: {
          prepareSessionDeletion: vi.fn(),
          abortSessionDeletion: vi.fn(),
          commitSessionDeletion
        },
        log: { warn: vi.fn() }
      })
      const request = { projectId: 'project-a', sessionId: 'session-1' }

      const result = await owner.delete(request)

      if (failurePhase === 'authority') {
        expect(result).toEqual({ status: 'failed', reason: 'persistence', runtimeDetached: true })
        expect(calls).toEqual(['authority'])
        expect(commitSessionDeletion).not.toHaveBeenCalled()
        await expect(deleteSession.mock.results[0].value).rejects.toBe(failure)
      } else {
        expect.soft(calls).toEqual(['authority', 'permissions', 'binding', 'attachments'])
        expect
          .soft(commitSessionDeletion)
          .toHaveBeenCalledWith(request.projectId, request.sessionId)
        expect.soft(prunePermissions).toHaveBeenCalledWith(request.projectId, request.sessionId)
        expect.soft(clearBinding).toHaveBeenCalledWith(request.projectId, request.sessionId)
        expect(result).toEqual({
          status: 'deleted',
          runtimeDetached: true,
          ...(failurePhase === 'none' ? {} : { cleanupPending: true })
        })
        if (failurePhase !== 'none') {
          await expect(deleteSession.mock.results[0].value).rejects.toBeInstanceOf(
            SessionDeletionCommittedError
          )
        }
      }
    }
  )
})

describe('session persistence IPC handlers', () => {
  it('lists live terminal failures and validates the exact execution before retry', async () => {
    const request = {
      projectId: 'project-a',
      sessionId: 'session-1',
      promptMessageId: 'prompt',
      executionId: 'execution'
    }
    const retry = vi.fn(async () => undefined)
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn(),
      listRuntimeTerminalFailures: vi.fn(() => []),
      retryRuntimeTerminalCommit: retry
    }
    const handlers = createSessionPersistenceHandlers(repository, createMockReviewRepository())
    await expect(handlers.listRuntimeTerminalFailures()).resolves.toEqual([])
    await handlers.retryRuntimeTerminalCommit(request)
    expect(retry).toHaveBeenCalledExactlyOnceWith(request)
    await expect(
      handlers.retryRuntimeTerminalCommit({ ...request, executionId: '' })
    ).rejects.toThrow()
    expect(retry).toHaveBeenCalledOnce()
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), handlers)
    await expect(ipcHandlers.get('sessions:list-runtime-terminal-failures')?.()).resolves.toEqual(
      []
    )
    expect(ipcHandlers.has('sessions:retry-runtime-terminal-commit')).toBe(false)
    expect(retry).toHaveBeenCalledOnce()
  })
  it('installs persistence reads alongside the standard command adapter without duplicate terminal retry registration', () => {
    registrationFailure.rejectDuplicates = true
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository())
    const persistenceChannels = [...ipcHandlers.keys()]
    expect(() =>
      registerApplicationCommandElectronAdapter({
        commandNames: () => ELECTRON_APPLICATION_COMMAND_CHANNELS,
        invoke: vi.fn(async () => undefined)
      })
    ).not.toThrow()
    expect(persistenceChannels).not.toContain('sessions:retry-runtime-terminal-commit')
    expect(typeof ipcHandlers.get('sessions:retry-runtime-terminal-commit')).toBe('function')
    expect(ipcHandlers.size).toBe(
      persistenceChannels.length + ELECTRON_APPLICATION_COMMAND_CHANNELS.length
    )
  })
  it('saves a Session for Project B while Project A cleanup remains failed', async () => {
    const projects: ProjectDeletionRepository = {
      exists: vi.fn().mockResolvedValue(false),
      delete: vi.fn().mockResolvedValue(undefined),
      createDeletionIntent: vi.fn().mockResolvedValue(undefined),
      deleteDeletionIntent: vi.fn().mockResolvedValue(undefined),
      listDeletionIntents: vi.fn().mockResolvedValue(['project-a']),
      listDeletionCleanupProjects: vi.fn().mockResolvedValue([{ projectId: 'project-a' }])
    }
    const sessions: ProjectSessionDeletion = {
      deleteProjectSessions: vi.fn(async (projectId: string) => {
        if (projectId === 'project-a') throw new Error('Project A derived cleanup failed')
        return { status: 'completed' as const }
      }),
      getProjectSessionDeletionState: vi.fn().mockResolvedValue('absent'),
      completeProjectSessionDeletion: vi.fn().mockResolvedValue(undefined),
      listLegacyProjectSessionTombstones: vi.fn().mockResolvedValue([])
    }
    const projectDeletion = new ProjectDeletionCoordinator(projects, sessions)
    const projectBSession = { ...createSession(), projectId: 'project-b' }
    const saveSession = vi.fn(async () => ({ created: false, session: projectBSession }))
    const repository = coordinateSessionPersistenceWithProjectDeletions(
      {
        loadAll: vi.fn(),
        loadOne: vi.fn(),
        loadHistoryPage: vi.fn(),
        saveSession,
        deleteSession: vi.fn(),
        saveManifest: vi.fn()
      },
      projectDeletion
    )

    await expect(repository.saveSession(projectBSession)).resolves.toEqual({
      created: false,
      session: projectBSession
    })
    expect(saveSession).toHaveBeenCalledOnce()
  })

  it('waits only for the Project owned by each Session mutation', async () => {
    const session = createSession()
    const waitForProjectOperations = vi.fn().mockResolvedValue(undefined)
    const projectDeletion = {
      recoverPendingDeletions: vi
        .fn()
        .mockRejectedValue(new Error('strict global recovery must not gate Session mutations')),
      waitForProjectOperations
    }
    const repository = coordinateSessionPersistenceWithProjectDeletions(
      {
        loadAll: vi.fn(),
        loadOne: vi.fn(),
        loadHistoryPage: vi.fn(),
        saveSession: vi.fn().mockResolvedValue({ created: false, session }),
        setDelegationPolicy: vi.fn().mockResolvedValue(session),
        updateArchive: vi.fn().mockResolvedValue(session),
        deleteSession: vi.fn().mockResolvedValue(undefined),
        saveManifest: vi.fn().mockResolvedValue(undefined)
      },
      projectDeletion
    )

    await repository.saveSession(session)
    await repository.setDelegationPolicy?.(session.projectId, session.id, 'allow')
    await repository.updateArchive?.({
      projectId: session.projectId,
      sessionId: session.id,
      archived: true,
      expectedRevision: 0
    })
    await repository.deleteSession(session.projectId, session.id)
    await repository.saveManifest({ lastSessionId: session.id })

    expect(waitForProjectOperations.mock.calls).toEqual([
      [[session.projectId]],
      [[session.projectId]],
      [[session.projectId]],
      [[session.projectId]],
      [[]]
    ])
    expect(projectDeletion.recoverPendingDeletions).not.toHaveBeenCalled()
  })

  it('keeps absence-based reconciliation closed for quarantined Session authority', () => {
    expect(
      canReconcileSessionAbsences({
        sessions: [],
        manifest: createEmptySessionManifest(),
        diagnostics: {
          isComplete: true,
          warnings: [
            {
              kind: 'corrupt',
              projectId: 'project-1',
              fileName: 'session-1.invalid-1.json',
              recovered: true
            }
          ],
          isProjectDeletionRecoveryComplete: true
        }
      })
    ).toBe(false)
  })

  it('opens absence-based reconciliation only after both authorities are complete', () => {
    const result = {
      sessions: [],
      manifest: createEmptySessionManifest(),
      diagnostics: {
        isComplete: true,
        warnings: [],
        isProjectDeletionRecoveryComplete: true
      }
    }

    expect(canReconcileSessionAbsences(result)).toBe(true)
    expect(
      canReconcileSessionAbsences({
        ...result,
        diagnostics: { ...result.diagnostics, isProjectDeletionRecoveryComplete: false }
      })
    ).toBe(false)
  })

  it('reads cached Session metadata only after Project deletion recovery', async () => {
    const order: string[] = []
    const projectRecovery = {
      recoverPendingDeletions: vi.fn(async () => {
        order.push('recovery')
      })
    }
    const snapshot = {
      sessions: [{ id: 'session-1', projectId: 'project-a', title: 'Session' }],
      isComplete: true
    }
    const sessionLoader = {
      sessionMetadataSnapshot: vi.fn(async () => {
        order.push('snapshot')
        return snapshot
      })
    }

    await expect(
      loadSessionMetadataAfterProjectRecovery(projectRecovery, sessionLoader)
    ).resolves.toBe(snapshot)
    expect(order).toEqual(['recovery', 'snapshot'])
  })

  it('does not expose cached Session metadata when Project deletion recovery fails', async () => {
    const failure = new Error('Project deletion recovery failed')
    const projectRecovery = {
      recoverPendingDeletions: vi.fn().mockRejectedValue(failure)
    }
    const sessionLoader = { sessionMetadataSnapshot: vi.fn() }

    await expect(
      loadSessionMetadataAfterProjectRecovery(projectRecovery, sessionLoader)
    ).rejects.toBe(failure)
    expect(sessionLoader.sessionMetadataSnapshot).not.toHaveBeenCalled()
  })

  it('hydrates a read-only Session snapshot when Project deletion recovery fails', async () => {
    const failure = new Error('Project deletion journal is locked at /private/sessions')
    const warn = vi.fn<Logger['warn']>()
    const degraded = {
      sessions: [createSession()],
      manifest: { version: 1 as const },
      diagnostics: {
        isComplete: false,
        warnings: [],
        failure: 'startup-reconciliation-failed' as const
      }
    }
    const projectRecovery = {
      recoverPendingDeletions: vi.fn().mockRejectedValue(failure)
    }
    const sessionLoader = {
      loadAll: vi.fn(),
      loadAllReadOnly: vi.fn().mockResolvedValue(degraded)
    }

    await expect(
      loadSessionsAfterProjectRecovery(projectRecovery, sessionLoader, { warn })
    ).resolves.toEqual({
      ...degraded,
      diagnostics: {
        ...degraded.diagnostics,
        isProjectDeletionRecoveryComplete: false
      }
    })

    expect(sessionLoader.loadAll).not.toHaveBeenCalled()
    expect(sessionLoader.loadAllReadOnly).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith('project deletion recovery failed', {
      operation: 'session-hydration',
      phase: 'recover-project-deletions',
      outcome: 'degraded',
      errorCategory: 'error'
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('journal is locked')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/sessions')
  })

  it('runs ordinary startup loading after Project deletion recovery succeeds', async () => {
    const loaded = { sessions: [createSession()], manifest: { version: 1 as const } }
    const projectRecovery = {
      recoverPendingDeletions: vi.fn().mockResolvedValue(undefined)
    }
    const sessionLoader = {
      loadAll: vi.fn().mockResolvedValue(loaded),
      loadAllReadOnly: vi.fn()
    }

    await expect(loadSessionsAfterProjectRecovery(projectRecovery, sessionLoader)).resolves.toEqual(
      {
        ...loaded,
        diagnostics: {
          isComplete: true,
          warnings: [],
          isProjectDeletionRecoveryComplete: true
        }
      }
    )

    expect(projectRecovery.recoverPendingDeletions).toHaveBeenCalledOnce()
    expect(sessionLoader.loadAll).toHaveBeenCalledOnce()
    expect(sessionLoader.loadAllReadOnly).not.toHaveBeenCalled()
  })

  it('does not accept a physical managed-file cleanup hook', () => {
    // Session persistence owns authoritative JSON and index visibility only. Keeping the factory at
    // two parameters prevents deletion flows from acquiring a dependency that can remove file bytes.
    expectTypeOf<Parameters<typeof createSessionPersistenceHandlers>>().toEqualTypeOf<
      [repository: SessionPersistenceBackend, reviewRepository: ReviewRepository]
    >()
  })

  it.each(['list', 'loadAll', 'searchMessages'] as const)(
    'rechecks failed Compute restoration through %s after Session recovery',
    async (read) => {
      let corrupt = true
      let activeCount = 0
      const catalog = (): LoadAllSessionsResult => ({
        sessions: [],
        manifest: { version: 1 as const },
        diagnostics: {
          isComplete: true,
          isProjectDeletionRecoveryComplete: true,
          warnings: corrupt
            ? [
                {
                  kind: 'corrupt' as const,
                  projectId: 'old-project',
                  fileName: 'old.json',
                  recovered: true
                }
              ]
            : []
        }
      })
      const job = {
        job_id: 'queued-job',
        session_id: 'new-session',
        project_id: 'new-project',
        provider_id: 'host',
        status: 'queued'
      } as ComputeJob
      const dispatch = vi.fn(async () => undefined)
      const manager = createComputeExecution().createQueue({
        jobs: {
          findQueuedJobs: async () => (job.status === 'queued' ? [job] : []),
          countActiveBySession: async () => activeCount,
          findSessionConcurrencyJobs: async () => [job],
          countActiveByProvider: async () => 0,
          updateIfStatus: async () => {
            job.status = 'submitted'
            return job
          }
        } as unknown as ComputeJobRepository,
        hosts: { get: async () => ({ concurrencyLimit: 20 }) } as unknown as ComputeHostRepository,
        dispatch: dispatch,
        sessionPolicy: {
          resolve: async () =>
            corrupt
              ? { status: 'blocked', reason: 'unavailable' }
              : { status: 'ready', limit: 1, revision: 0 },
          save: async () => undefined
        }
      })
      const handlers = createSessionPersistenceHandlersWithAttributionAuthority(
        {
          loadAll: async () => catalog(),
          list: async () => catalog()
        } as unknown as SessionPersistenceBackend,
        createMockReviewRepository(),
        new MainMessageAttributionAuthority(),
        async () => {
          await manager.startQueueReconciliation({ retryFailedOnly: true }).catch(() => undefined)
        }
      )
      // The search catalog must retry the same recovery path as the ordinary Session list.
      const readCatalog = async (): Promise<void> => {
        if (read === 'searchMessages') {
          await handlers.searchMessages({ query: '', projectIds: [], limit: 10 })
        } else {
          await handlers[read]()
        }
      }
      await manager.startQueueReconciliation()
      await readCatalog()
      await manager.reconcileQueuedJobs()
      expect(dispatch).not.toHaveBeenCalled()
      // A valid replacement now supersedes the retained quarantine; no deletion is involved.
      corrupt = false
      activeCount = 1
      await readCatalog()
      await manager.reconcileQueuedJobs()
      expect(dispatch).not.toHaveBeenCalled()
      expect(await manager.getStatus('new-session')).toMatchObject({ session_limit: 1 })
      expect(await manager.getStatus('new-session')).not.toHaveProperty('queue_blocked_reason')
      activeCount = 0
      await manager.reconcileQueuedJobs()
      expect(dispatch).toHaveBeenCalledWith('queued-job', expect.any(Function))
      await manager.stopQueueReconciliation()
    }
  )

  it('routes each command to the repository', async () => {
    const session = createSession()
    const loadResult = { sessions: [session], manifest: { version: 1 as const } }
    const repository = {
      loadAll: vi.fn().mockResolvedValue(loadResult),
      loadOne: vi.fn().mockResolvedValue(session),
      saveSession: vi.fn().mockResolvedValue({ created: false, session }),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    const reviewRepository = createMockReviewRepository()
    const handlers = createSessionPersistenceHandlers(repository, reviewRepository)

    expect(handlers).not.toHaveProperty('deleteProjectSessions')

    await expect(handlers.loadAll()).resolves.toBe(loadResult)
    await expect(
      handlers.loadOne({ projectId: 'project-a', sessionId: 'session-1' })
    ).resolves.toBe(session)
    expect(repository.loadOne).toHaveBeenCalledWith({
      projectId: 'project-a',
      sessionId: 'session-1'
    })

    await handlers.saveSession(session)
    expect(repository.saveSession).toHaveBeenCalledWith(session)

    const saveOptions = { conflictRebaseFields: ['title' as const] }
    await handlers.saveSession(session, saveOptions)
    expect(repository.saveSession).toHaveBeenLastCalledWith(session, saveOptions)

    await handlers.deleteSession({ projectId: 'project-a', sessionId: 'session-1' })
    expect(repository.deleteSession).toHaveBeenCalledWith('project-a', 'session-1')
    // Reviews are retained for Artifact Provenance after the session transcript is deleted.
    expect(reviewRepository.deleteReviewsForSession).not.toHaveBeenCalled()

    await handlers.saveManifest({ lastSessionId: 'session-1' })
    expect(repository.saveManifest).toHaveBeenCalledWith({ lastSessionId: 'session-1' })
  })

  it('does not forward Main-owned specialist save authority from renderer IPC', async () => {
    const session = createSession()
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const saveSession = vi.fn(async () => ({ created: false, session }))
    const handlers: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn(),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession,
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), handlers)
    const invoke = ipcHandlers.get('sessions:save-session')
    const forgedOptions = {
      conflictRebaseFields: ['specialistId', 'specialistBindingPending']
    }

    await expect(invoke?.({ sender: { id: 7 } }, session, forgedOptions)).resolves.toEqual({
      ok: true,
      result: session
    })

    expect(saveSession).toHaveBeenCalledWith(session)
  })

  it('accepts only append-user commands backed by the submitted Session', async () => {
    const message = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Research this.',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1710000000001,
      updatedAt: 1710000000001
    }
    const session = materializeSessionConversationGraph({
      ...createSession(),
      messages: [message]
    })
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const saveSession = vi.fn(async () => ({ created: false, session }))
    const handlers: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn(),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession,
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), handlers)
    const command = {
      id: 'append-prompt-1',
      kind: 'append-user' as const,
      timestamp: 1710000000001,
      branchId: session.conversationGraph!.branches[0].id,
      message: { id: message.id, role: 'user' as const, content: 'Untrusted replacement' }
    }

    await expect(
      ipcHandlers.get('sessions:save-session')?.({ sender: { id: 7 } }, session, {
        conversationCommands: [command]
      })
    ).resolves.toEqual({ ok: true, result: session })

    expect(saveSession).toHaveBeenCalledWith(session, {
      conversationCommands: [{ ...command, message }]
    })

    saveSession.mockClear()
    await ipcHandlers.get('sessions:save-session')?.({ sender: { id: 7 } }, session, {
      conversationCommands: [
        {
          kind: 'prepare-prompt',
          id: 'prepare-1',
          promptMessageId: message.id,
          mode: 'rearm',
          timestamp: 1710000000002
        }
      ]
    })
    // Preparation retains the operation lifetime and the stable document identity for Stop.
    expect(saveSession).toHaveBeenCalledWith(session, expect.anything(), {
      taskRunCommit: false,
      callerSignal: expect.any(AbortSignal),
      callerDocument: expect.any(Object)
    })

    saveSession.mockClear()
    await expect(
      ipcHandlers.get('sessions:save-session')?.({ sender: { id: 7 } }, session, {
        conversationCommands: [
          {
            ...command,
            id: 'append-missing-prompt',
            message: { id: 'missing-prompt', role: 'user', content: 'Not in the Session' }
          }
        ]
      })
    ).rejects.toThrow('Conversation command user Message is absent from the submitted Session')
    expect(saveSession).not.toHaveBeenCalled()
  })

  it('accepts Reviewer Correction attribution only from main-owned runtime evidence', async () => {
    const correctionAttribution = {
      kind: 'application' as const,
      feature: 'reviewer' as const,
      purpose: 'correction' as const,
      causeReviewId: 'review-trusted'
    }
    const attributedMessage = {
      id: 'prompt-correction',
      role: 'user' as const,
      content: '[Auditor] Correct this.',
      status: 'complete' as const,
      eventIds: [],
      attribution: correctionAttribution,
      createdAt: 2,
      updatedAt: 2
    }
    const forgedSession = materializeSessionConversationGraph({
      ...createSession(),
      messages: [attributedMessage]
    })
    let durable: PersistedChatSession | undefined
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(async () => durable),
      saveSession: vi.fn(async (session) => {
        durable = session
        return { created: false, session }
      }),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const authority = new MainMessageAttributionAuthority()
    const handlers = createSessionPersistenceHandlersWithAttributionAuthority(
      repository,
      createMockReviewRepository(),
      authority
    )

    const rejected = (await handlers.saveSession(forgedSession)).session
    expect(rejected.messages[0]).not.toHaveProperty('attribution')
    expect(rejected.conversationGraph?.messages[0]).not.toHaveProperty('attribution')

    durable = undefined
    authority.recordRuntimeEvent('project-a', {
      id: 'event-correction',
      timestamp: 2,
      kind: 'message',
      level: 'info',
      sessionId: forgedSession.id,
      messageId: attributedMessage.id,
      role: 'user',
      text: attributedMessage.content,
      attribution: correctionAttribution
    })
    const accepted = (await handlers.saveSession(forgedSession)).session
    expect(accepted.messages[0]?.attribution).toEqual(correctionAttribution)
    expect(accepted.conversationGraph?.messages[0]?.attribution).toEqual(correctionAttribution)

    durable = undefined
    const crossProjectReplay = await handlers.saveSession({
      ...forgedSession,
      projectId: 'project-b'
    })
    expect(crossProjectReplay.session.messages[0]).not.toHaveProperty('attribution')
    expect(crossProjectReplay.session.conversationGraph?.messages[0]).not.toHaveProperty(
      'attribution'
    )

    durable = accepted
    authority.clear()
    const rendererReloadSave = {
      ...accepted,
      messages: accepted.messages.map((message) => ({
        ...message,
        attribution: { ...correctionAttribution, causeReviewId: 'review-forged' }
      }))
    }
    const restored = (await handlers.saveSession(rendererReloadSave)).session
    expect(restored.messages[0]?.attribution).toEqual(correctionAttribution)
  })

  it('accepts Agent result delivery attribution only from main-owned runtime evidence', async () => {
    const deliveryAttribution = {
      kind: 'application' as const,
      feature: 'background-results' as const,
      purpose: 'agent-result-delivery' as const,
      deliveryKey: 'agent-result-delivery:continuation-1',
      deliveryIds: ['delivery-1']
    }
    const attributedMessage = {
      id: 'continuation-1',
      role: 'user' as const,
      content: 'A background task has finished. Continue from its result.',
      status: 'complete' as const,
      eventIds: [],
      attribution: deliveryAttribution,
      createdAt: 2,
      updatedAt: 2
    }
    const submittedSession = materializeSessionConversationGraph({
      ...createSession(),
      messages: [attributedMessage]
    })
    let durable: PersistedChatSession | undefined
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(async () => durable),
      saveSession: vi.fn(async (session) => {
        durable = session
        return { created: false, session }
      }),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const authority = new MainMessageAttributionAuthority()
    const handlers = createSessionPersistenceHandlersWithAttributionAuthority(
      repository,
      createMockReviewRepository(),
      authority
    )

    const rejected = (await handlers.saveSession(submittedSession)).session
    expect(rejected.messages[0]).not.toHaveProperty('attribution')
    expect(rejected.conversationGraph?.messages[0]).not.toHaveProperty('attribution')

    durable = undefined
    authority.recordRuntimeEvent('project-a', {
      id: 'event-continuation-1',
      timestamp: 2,
      kind: 'message',
      level: 'info',
      sessionId: submittedSession.id,
      messageId: attributedMessage.id,
      role: 'user',
      text: attributedMessage.content,
      attribution: deliveryAttribution
    })
    const accepted = (await handlers.saveSession(submittedSession)).session
    expect(accepted.messages[0]?.attribution).toEqual(deliveryAttribution)
    expect(accepted.conversationGraph?.messages[0]?.attribution).toEqual(deliveryAttribution)

    durable = accepted
    authority.clear()
    const reloaded = (await handlers.saveSession(accepted)).session
    expect(reloaded.messages[0]?.attribution).toEqual(deliveryAttribution)
    expect(reloaded.conversationGraph?.messages[0]?.attribution).toEqual(deliveryAttribution)
  })

  it('keeps Compute completion presentation across history without trusting renderer attribution', async () => {
    const computeAttribution = {
      kind: 'application' as const,
      feature: 'compute' as const,
      purpose: 'job-completion-analysis' as const,
      deliveryKey: 'compute_done:session-1:job-1',
      jobIds: ['job-1']
    }
    const liveSession = materializeSessionConversationGraph({
      ...createSession(),
      messages: [
        {
          id: 'compute-delivery-message-1',
          role: 'user',
          content: 'A remote job has finished. Please analyze the results.',
          status: 'complete',
          eventIds: [],
          attribution: computeAttribution,
          createdAt: 2,
          updatedAt: 2
        }
      ]
    })
    let durable: PersistedChatSession | undefined
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(async () => durable),
      saveSession: vi.fn(async (session) => {
        durable = session
        return { created: false, session }
      }),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const authority = new MainMessageAttributionAuthority()
    const handlers = createSessionPersistenceHandlersWithAttributionAuthority(
      repository,
      createMockReviewRepository(),
      authority
    )

    const presentationOnly = (await handlers.saveSession(liveSession)).session
    expect(presentationOnly.messages[0]).not.toHaveProperty('attribution')
    expect(presentationOnly.messages[0]?.presentation).toEqual({
      kind: 'compute-job-completion'
    })
    expect(presentationOnly.conversationGraph?.messages[0]?.presentation).toEqual({
      kind: 'compute-job-completion'
    })

    durable = presentationOnly
    const presentationReload = (await handlers.saveSession(presentationOnly)).session
    expect(presentationReload.messages[0]?.presentation).toEqual({
      kind: 'compute-job-completion'
    })

    durable = undefined
    authority.recordRuntimeEvent('project-a', {
      id: 'compute-delivery-event-1',
      timestamp: 2,
      kind: 'message',
      level: 'info',
      sessionId: liveSession.id,
      messageId: 'compute-delivery-message-1',
      role: 'user',
      text: 'A remote job has finished. Please analyze the results.',
      attribution: computeAttribution
    })
    await handlers.saveSession(liveSession)
    const historyReplay = await repository.loadOne({
      projectId: 'project-a',
      sessionId: 'session-1'
    })

    expect(historyReplay?.messages[0]?.attribution).toEqual(computeAttribution)
    expect(historyReplay?.conversationGraph?.messages[0]?.attribution).toEqual(computeAttribution)
  })

  it('does not report a successful session deletion when the repository fails', async () => {
    const repository = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockResolvedValue({ created: false, session: createSession() }),
      deleteSession: vi.fn().mockRejectedValueOnce(new Error('repository failed')),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    const handlers = createSessionPersistenceHandlers(repository, createMockReviewRepository())

    await expect(
      handlers.deleteSession({ projectId: 'project-a', sessionId: 'session-1' })
    ).rejects.toThrow('repository failed')

    repository.deleteSession.mockResolvedValueOnce(undefined)
    await expect(
      handlers.deleteSession({ projectId: 'project-a', sessionId: 'session-1' })
    ).resolves.toBeUndefined()
  })

  it('retains session review rows after the authoritative session deletion succeeds', async () => {
    const order: string[] = []
    const repository = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockResolvedValue({ created: false, session: createSession() }),
      deleteSession: vi.fn(async () => {
        order.push('session')
      }),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    const reviewRepository = createMockReviewRepository()
    vi.mocked(reviewRepository.deleteReviewsForSession).mockImplementation(async () => {
      order.push('reviews')
    })
    const handlers = createSessionPersistenceHandlers(repository, reviewRepository)

    await handlers.deleteSession({ projectId: 'project-a', sessionId: 'session-1' })

    expect(order).toEqual(['session'])
  })

  it('registers each persistence channel and forwards renderer requests', async () => {
    const session = createSession()
    const durableSession = {
      ...session,
      title: 'Durable projection',
      messages: [
        {
          id: 'message-1',
          role: 'user' as const,
          content: 'Legacy upload',
          status: 'complete' as const,
          eventIds: [],
          uploads: [
            {
              id: 'upload-1',
              versionId: 'upload-version-1',
              versionNumber: 1,
              sessionId: 'session-1',
              name: 'legacy.csv',
              originalName: 'legacy.csv',
              size: 11,
              sha256: 'a'.repeat(64)
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    }
    const loadResult = { sessions: [session], manifest: { version: 1 as const } }
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn().mockResolvedValue(loadResult),
      loadOne: vi.fn().mockResolvedValue(durableSession),
      saveSession: vi
        .fn()
        .mockResolvedValueOnce({ created: true, session: durableSession })
        .mockResolvedValueOnce({ created: false, session: durableSession }),
      updateArchive: vi.fn().mockResolvedValue({ ...durableSession, archivedAt: 3 }),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    const reviewRepository = createMockReviewRepository()
    const openRecoveryFolder = vi.fn().mockResolvedValue(undefined)
    registerSessionPersistenceIpcHandlers(
      repository,
      reviewRepository,
      undefined,
      undefined,
      openRecoveryFolder
    )

    expect([...ipcHandlers.keys()]).toEqual([
      'sessions:load-all',
      'sessions:list',
      'sessions:load-usage',
      'sessions:search-messages',
      'sessions:load-one',
      'sessions:load-history-page',
      'sessions:list-runtime-terminal-failures',
      'sessions:save-session',
      'sessions:save-manifest',
      'sessions:open-recovery-folder'
    ])

    const deleteRequest = { projectId: 'project-a', sessionId: 'session-1' }
    const manifestRequest = { lastSessionId: 'session-1' }
    const event = { sender: { id: 2 } }
    await expect(ipcHandlers.get('sessions:load-all')?.()).resolves.toBe(loadResult)
    await expect(ipcHandlers.get('sessions:load-one')?.(event, deleteRequest)).resolves.toBe(
      durableSession
    )
    await expect(ipcHandlers.get('sessions:save-session')?.(event, session)).resolves.toEqual({
      ok: true,
      result: durableSession
    })
    const updatedSession = { ...session, title: 'Updated session', updatedAt: 1710000000001 }
    await ipcHandlers.get('sessions:save-session')?.(event, updatedSession)
    await ipcHandlers.get('sessions:save-manifest')?.(undefined, manifestRequest)
    await ipcHandlers.get('sessions:open-recovery-folder')?.(event, { projectId: 'project-a' })

    expect(repository.saveSession).toHaveBeenCalledWith(session)
    expect(repository.loadOne).toHaveBeenCalledWith(deleteRequest)
    expect(repository.updateArchive).not.toHaveBeenCalled()
    expect(repository.deleteSession).not.toHaveBeenCalled()
    expect(reviewRepository.deleteReviewsForSession).not.toHaveBeenCalled()
    expect(repository.saveManifest).toHaveBeenCalledWith(manifestRequest)
    expect(openRecoveryFolder).toHaveBeenCalledWith({ projectId: 'project-a' })
    expect(broadcastLifecycleEvent).toHaveBeenCalledWith('session:created', {
      session: durableSession,
      originClientId: 'electron:2'
    })
    expect(broadcastLifecycleEvent).toHaveBeenCalledWith('session:updated', {
      session: durableSession,
      originClientId: 'electron:2'
    })
  })

  it('dispatches through the injected application handler identity', async () => {
    const loadResult = { sessions: [createSession()], manifest: { version: 1 as const } }
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const injected: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn().mockResolvedValue(loadResult),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }

    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), injected)

    await expect(ipcHandlers.get('sessions:load-all')?.()).resolves.toBe(loadResult)
    expect(injected.loadAll).toHaveBeenCalledOnce()
    expect(repository.loadAll).not.toHaveBeenCalled()
  })

  it('wakes Session-owned work only after the durable save boundary completes', async () => {
    const session = createSession()
    const order: string[] = []
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const injected: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn(),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(async () => {
        order.push('saved')
        return { created: false, session }
      }),
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const wake = vi.fn(async () => {
      order.push('woken')
    })
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), injected, wake)

    await ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, session)

    await vi.waitFor(() => expect(order).toEqual(['saved', 'woken']))
    expect(wake).toHaveBeenCalledWith(session)
  })

  it('preserves an injected handler identity when registration fails', async () => {
    const failure = new Error('registration failed')
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const injected: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    registrationFailure.channel = 'sessions:load-all'
    registrationFailure.error = failure

    expect(() =>
      registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), injected)
    ).toThrow(failure)

    registrationFailure.channel = undefined
    registrationFailure.error = undefined
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), injected)
    await ipcHandlers.get('sessions:load-all')?.()
    expect(injected.loadAll).toHaveBeenCalledOnce()
  })

  it('rejects session persistence while a data-root migration is pending', async () => {
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockResolvedValue({ created: false, session: createSession() }),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository())
    beginMigration()

    await expect(
      ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, createSession())
    ).rejects.toThrow(/moving your data/i)
    expect(repository.saveSession).not.toHaveBeenCalled()
  })

  it('does not broadcast a stale projection when durable save propagation fails', async () => {
    const failure = new Error('durable projection unavailable')
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockRejectedValue(failure),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository())

    await expect(
      ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, createSession())
    ).rejects.toBe(failure)
    expect(broadcastLifecycleEvent).not.toHaveBeenCalled()
  })

  it('returns a revision-conflict outcome without rejecting the Electron IPC handler', async () => {
    const conflict = new SessionRevisionConflictError(3, 4)
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const handlers: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn(),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockRejectedValue(conflict),
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), handlers)

    await expect(
      ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, createSession())
    ).resolves.toEqual({
      ok: false,
      error: {
        code: 'session-revision-conflict',
        message: conflict.message
      }
    })
    expect(broadcastLifecycleEvent).not.toHaveBeenCalled()
  })

  it('returns a size-limit outcome without rejecting the Electron IPC handler', async () => {
    const failure = new SessionSizeLimitError()
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const handlers: SessionPersistenceHandlers = {
      listRuntimeTerminalFailures: vi.fn(async () => []),
      retryRuntimeTerminalCommit: vi.fn(async () => undefined),
      searchMessages: vi.fn(),
      loadAll: vi.fn(),
      list: vi.fn(),
      loadUsage: vi.fn(),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockRejectedValue(failure),
      setDelegationPolicy: vi.fn(),
      updateArchive: vi.fn(),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository(), handlers)

    await expect(
      ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, createSession())
    ).resolves.toEqual({
      ok: false,
      error: {
        code: 'session-size-limit',
        message: failure.message
      }
    })
    expect(broadcastLifecycleEvent).not.toHaveBeenCalled()
  })

  it('uses the shared runtime writer fence on the desktop persistence transport', async () => {
    const session = createSession()
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn().mockResolvedValue({ created: false, session }),
      deleteSession: vi.fn(),
      saveManifest: vi.fn()
    }
    const writer = new RuntimeWriterOwner()
    const lease = writer.claim('electron:1')
    registerSessionPersistenceIpcHandlers(
      repository,
      createMockReviewRepository(),
      undefined,
      undefined,
      undefined,
      writer
    )
    const save = ipcHandlers.get('sessions:save-session')!
    await expect(
      save({ sender: { id: 2 } }, session, { runtimeWriterToken: lease.token })
    ).rejects.toMatchObject({ code: 'SESSION_RUNTIME_WRITER_LOST' })
    expect(repository.saveSession).not.toHaveBeenCalled()
    await expect(
      save({ sender: { id: 1 } }, session, { runtimeWriterToken: lease.token })
    ).resolves.toEqual({ ok: true, result: session })
    await expect(save({ sender: { id: 2 } }, session)).resolves.toEqual({
      ok: true,
      result: session
    })
    expect(repository.saveSession).toHaveBeenCalledTimes(2)
  })

  it('captures the lifecycle origin before awaiting a durable save', async () => {
    const session = createSession()
    let completeSave!: () => void
    const savePending = new Promise<void>((resolve) => {
      completeSave = resolve
    })
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(async () => {
        await savePending
        return { created: false, session }
      }),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository())

    const save = ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, session)

    expect(getLifecycleClientId).toHaveBeenCalledOnce()
    expect(getLifecycleClientId).toHaveReturnedWith('electron:1')
    completeSave()
    await expect(save).resolves.toEqual({ ok: true, result: session })
  })

  it('publishes a lifecycle event only after the durable Session transition is readable', async () => {
    const session = createSession()
    let durableReadable = false
    const repository: SessionPersistenceBackend = {
      loadAll: vi.fn().mockResolvedValue({ sessions: [], manifest: { version: 1 as const } }),
      loadOne: vi.fn(),
      loadHistoryPage: vi.fn(),
      saveSession: vi.fn(async () => {
        durableReadable = true
        return { created: true, session }
      }),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    }
    broadcastLifecycleEvent.mockImplementationOnce(() => {
      expect(durableReadable).toBe(true)
    })
    registerSessionPersistenceIpcHandlers(repository, createMockReviewRepository())

    await ipcHandlers.get('sessions:save-session')?.({ sender: { id: 1 } }, session)

    expect(repository.saveSession).toHaveBeenCalledOnce()
    expect(broadcastLifecycleEvent).toHaveBeenCalledOnce()
  })
})

await configureTestElectronHost(await import('electron'))

describe('production recovery deletion compute ownership adapter', () => {
  it.each([
    'running',
    'success',
    'other-project',
    'other-session',
    'database-failure',
    'project-alias'
  ])('checks durable ownership before deleting copies: %s', async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), 'session-recovery-compute-'))
    const client = projectDatabase.createProjectDbClient(root)
    const configRoot = vi.spyOn(storageRoot, 'resolveConfigRoot').mockReturnValue(root)
    const getClient = vi.spyOn(projectDatabase, 'getProjectDbClient').mockResolvedValue(client)
    try {
      storageRoot.initDataRoot(root, 1)
      await projectDatabase.migrateApplicationDatabase(client)
      await client.computeJob.create({
        data: {
          id: 'job-1',
          providerId: 'ssh:host',
          shape: 'direct_ssh',
          projectId: scenario === 'other-project' ? 'project-b' : 'project-a',
          sessionId: scenario === 'other-session' ? 'session-2' : 'session-1',
          status: scenario === 'running' ? 'running' : 'success',
          intent: 'research',
          command: 'true',
          commandHash: 'hash',
          sensitiveDataEncrypted: false
        }
      })
      const directory = join(root, 'sessions', 'project-a')
      const copy = join(directory, 'session-1.json.invalid-100-1')
      await mkdir(directory, { recursive: true })
      await writeFile(copy, '{broken')
      if (scenario === 'database-failure')
        getClient.mockRejectedValue(new Error('Database unavailable'))
      const repository = createDefaultSessionRepository()
      const deletion = repository.deleteRecoveryFile({
        projectId: scenario === 'project-alias' ? 'PROJECT-A' : 'project-a',
        fileName: 'session-1.json'
      })
      if (scenario === 'other-project' || scenario === 'other-session') {
        await expect(deletion).resolves.toBeUndefined()
        expect(await readdir(directory)).toEqual([])
      } else if (scenario === 'project-alias') {
        // Case-insensitive filesystems must reject the alias; others see no such directory.
        await deletion.catch((error: Error) => {
          expect(error.message).toContain('identity does not match')
        })
        expect(await readFile(copy, 'utf8')).toBe('{broken')
      } else {
        await expect(deletion).rejects.toThrow(
          scenario === 'database-failure'
            ? 'Database unavailable'
            : 'Session recovery files still own compute jobs.'
        )
        expect(await readFile(copy, 'utf8')).toBe('{broken')
        expect(await repository.loadSessionWithDiagnostics('project-a', 'session-1')).toMatchObject(
          { status: 'unreadable' }
        )
      }
      expect(await client.computeJob.count()).toBe(1)
    } finally {
      getClient.mockRestore()
      configRoot.mockRestore()
      await client.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  })
})
