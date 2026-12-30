// @vitest-environment jsdom
import type { AcpRuntimeEvent } from '../../../../shared/acp'
import {
  DesktopRuntimeDisconnectedError,
  DesktopRuntimeWriteNotSubmittedError
} from '../../../../shared/desktop-runtime-recovery'
import { useWorkspaceOperationErrors } from '../acp/workspace-operation-error'
import { rollbackRecoveredWorkspacePrompt } from '../acp/workspace-prompt-preparation'
import { resetSessionConversationIntentsForTests } from '../../stores/session-conversation-intents'
import { act } from 'react'
import {
  useDesktopRuntimeRecoveryStore,
  waitForDesktopSessionRecovery
} from '@/stores/desktop-runtime-recovery-store'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  SESSION_MANIFEST_VERSION,
  sessionMetadataReceipt,
  materializeSessionConversationGraph,
  setTurnOutcome,
  resolveTurnOutcome,
  type LoadAllSessionsResult,
  type PersistedChatSession,
  type SessionSummary
} from '../../../../shared/session-persistence'
import { i18next } from '@/i18n'
import { resolveSessionRecoveryPresentation } from '../../pages/workspace/workspace-session-recovery'
import { preserveImportedSession } from '../../../../main/session-persistence/imported-session'
import {
  createLinearConversationGraph,
  forkEditedConversationMessage
} from '../../../../shared/conversation-graph'
import {
  createInitialSessionState,
  useSessionStore,
  type ChatSession
} from '../../stores/session-store'
import {
  flushSessionPersistence,
  resetSessionPersistenceWriteFailuresForTests,
  saveSessionInOrder,
  useSessionPersistence,
  type SessionPersistenceState
} from './session-persistence'

const emptyLoadResult = (): LoadAllSessionsResult => ({
  sessions: [],
  manifest: { version: SESSION_MANIFEST_VERSION },
  diagnostics: {
    isComplete: true,
    warnings: [],
    isProjectDeletionRecoveryComplete: true
  }
})

const createPersistedSession = (
  overrides: Partial<PersistedChatSession> = {}
): PersistedChatSession => ({
  id: 'session-1',
  projectId: 'project-a',
  title: 'Restored',
  cwd: '/workspace/project-a',
  status: 'idle',
  messages: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides
})

describe('session persistence startup', () => {
  let container: HTMLDivElement
  let root: Root
  let loadAll: ReturnType<typeof vi.fn>
  let saveSession: ReturnType<typeof vi.fn>
  let saveManifest: ReturnType<typeof vi.fn>
  let reconcilePendingArtifactsApi: ReturnType<typeof vi.fn>
  let recoveryEpoch = 0
  let reportRendererFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    resetSessionConversationIntentsForTests()
    resetSessionPersistenceWriteFailuresForTests()
    await i18next.changeLanguage('en')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    loadAll = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('EACCES: /Users/private/.open-science/sessions could not be read')
      )
    saveSession = vi.fn(async (session) => session)
    saveManifest = vi.fn().mockResolvedValue(undefined)
    reconcilePendingArtifactsApi = vi.fn().mockResolvedValue([])
    reportRendererFailure = vi.fn()
    window.api = {
      sessions: {
        loadAll,
        saveSession,
        deleteSession: vi.fn().mockResolvedValue(undefined),
        saveManifest
      },
      artifacts: {
        reconcilePendingArtifacts: reconcilePendingArtifactsApi
      },
      diagnostics: {
        reportRendererFailure
      }
    } as unknown as Window['api']
    useSessionStore.setState(createInitialSessionState())
    useWorkspaceOperationErrors.setState({ errors: {} })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
      await i18next.changeLanguage('en')
    })
    container.remove()
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
  })

  const Probe = ({ sizeLimitTarget }: { sizeLimitTarget?: string } = {}): React.JSX.Element => {
    const persistence: SessionPersistenceState = useSessionPersistence(
      rollbackRecoveredWorkspacePrompt
    )

    return (
      <div
        data-hydrated={String(persistence.isHydrated)}
        data-loading={String(persistence.isLoading)}
        data-ready={String(persistence.isReady)}
        data-catalog-complete={String(persistence.hasCompleteSessionCatalog)}
        data-catalog-recovery={persistence.catalogRecovery.kind}
        data-catalog-recovery-reason={
          persistence.catalogRecovery.kind === 'repairable'
            ? persistence.catalogRecovery.reason
            : undefined
        }
        data-deletion-ready={String(persistence.canDeleteSessionsAndProjects)}
        data-write-retryable={String(persistence.writeErrorRetryable)}
        data-persistence-blocked={persistence.persistenceBlockedSessionIds.join(',')}
        data-checking={String(persistence.isCheckingWrites)}
        data-write-targets={persistence.writeIssues.map(({ target }) => target).join(',')}
        data-session-load-errors={JSON.stringify(persistence.sessionLoadErrorsBySession)}
      >
        <span data-testid="load-error">{persistence.loadError ?? 'sessions available'}</span>
        <span data-testid="load-warning">{persistence.loadWarning ?? 'no load warnings'}</span>
        <span data-testid="write-error">{persistence.writeError ?? 'changes saved'}</span>
        <button type="button" data-testid="retry-load" onClick={persistence.retryLoad}>
          Retry load
        </button>
        <button
          type="button"
          data-testid="dismiss-write-warning"
          onClick={persistence.dismissWriteWarning}
        >
          Dismiss write warning
        </button>
        <button type="button" data-testid="retry-writes" onClick={() => persistence.retryWrites()}>
          Retry writes
        </button>
        <button
          type="button"
          data-testid="retry-first"
          onClick={() => persistence.retryWrites('session:session-1')}
        >
          Retry first Session
        </button>
        <button type="button" data-testid="review-writes" onClick={persistence.reviewWriteIssues}>
          Review writes
        </button>
        <button
          type="button"
          data-testid="discard-write"
          onClick={() => {
            void persistence.discardWrite('session:session-1')
          }}
        >
          Discard retained changes
        </button>
        <button
          type="button"
          data-testid="new-conversation-after-size-limit"
          onClick={() => persistence.startNewConversationAfterSizeLimit(sizeLimitTarget)}
        >
          New conversation
        </button>
        <button
          type="button"
          data-testid="report-plan-size-limit"
          onClick={() => persistence.reportSessionSizeLimit('session-plan')}
        >
          Report Plan size limit
        </button>
        <button
          type="button"
          data-testid="dismiss-load-warning"
          onClick={persistence.dismissLoadWarning}
        >
          Dismiss warning
        </button>
      </div>
    )
  }

  const installHistory = (persisted: PersistedChatSession[]): ReturnType<typeof vi.fn> => {
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) =>
      structuredClone(persisted.find((session) => session.id === sessionId))
    )
    window.api.sessions.list = vi.fn().mockResolvedValue({
      sessions: persisted.map((session): SessionSummary => ({
        number: session.number!,
        id: session.id,
        projectId: session.projectId,
        title: session.title,
        status: session.status,
        presentedStatus: session.status,
        pinned: session.pinned === true,
        revision: session.revision ?? 0,
        activeMessageCount: session.messages.length,
        artifactCount: 0,
        filesRevision: 0,
        createdAt: 1,
        updatedAt: 1,
        needsStartupRecovery: false
      })),
      manifest: { version: SESSION_MANIFEST_VERSION },
      diagnostics: emptyLoadResult().diagnostics
    })
    window.api.sessions.loadOne = loadOne
    return loadOne
  }

  it('opens selected history through a page without loading or saving the complete transcript', async () => {
    const persisted = createPersistedSession({
      number: 1,
      messages: [
        {
          id: 'last-message',
          role: 'user',
          content: 'Latest page',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    const loadOne = installHistory([persisted])
    window.api.sessions.loadHistoryPage = vi.fn().mockResolvedValue({
      projectId: persisted.projectId,
      sessionId: persisted.id,
      revision: 0,
      session: persisted,
      totalItems: 200,
      hasMore: true,
      beforeCursor: 'earlier'
    })
    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().selectSession(persisted.id)
      await Promise.resolve()
    })
    expect(window.api.sessions.loadHistoryPage).toHaveBeenCalledOnce()
    expect(loadOne).not.toHaveBeenCalled()
    expect(saveSession).not.toHaveBeenCalled()
    const displayed = useSessionStore.getState().sessions[0]
    expect(displayed.messages[0].content).toBe('Latest page')
    expect(displayed.contentLoaded).toBe(false)
    expect(displayed.historyPage?.hasMore).toBe(true)
  })

  it('replays pending Session Details recovery after an existing history load finishes', async () => {
    const persisted = createPersistedSession({ number: 1 })
    const loadOne = installHistory([persisted])
    let resolveHistoryPage!: (value: {
      projectId: string
      sessionId: string
      revision: number
      session: PersistedChatSession
      totalItems: number
      hasMore: boolean
    }) => void
    const historyPage = new Promise<{
      projectId: string
      sessionId: string
      revision: number
      session: PersistedChatSession
      totalItems: number
      hasMore: boolean
    }>((resolve) => {
      resolveHistoryPage = resolve
    })
    window.api.sessions.loadHistoryPage = vi.fn().mockReturnValue(historyPage)

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().selectSession(persisted.id)
      await Promise.resolve()
    })
    expect(window.api.sessions.loadHistoryPage).toHaveBeenCalledOnce()

    await act(async () => {
      useSessionStore.getState().requestSessionDetailsRecovery({
        projectId: persisted.projectId,
        sessionId: persisted.id
      })
      await Promise.resolve()
    })
    expect(loadOne).not.toHaveBeenCalled()

    await act(async () => {
      resolveHistoryPage({
        projectId: persisted.projectId,
        sessionId: persisted.id,
        revision: 0,
        session: persisted,
        totalItems: 1,
        hasMore: false
      })
      await historyPage
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadOne).toHaveBeenCalledWith({
      projectId: persisted.projectId,
      sessionId: persisted.id,
      recoverSessionDetails: true,
      reportReadFailure: true
    })
  })

  it('recovers Session Details when an existing history page is reopened', async () => {
    const persisted = createPersistedSession({ number: 1 })
    const loadOne = installHistory([persisted])
    window.api.sessions.loadHistoryPage = vi.fn().mockResolvedValue({
      projectId: persisted.projectId,
      sessionId: persisted.id,
      revision: 0,
      session: persisted,
      totalItems: 1,
      hasMore: false
    })
    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().selectSession(persisted.id)
      await Promise.resolve()
    })
    expect(useSessionStore.getState().sessions[0].historyPage).toBeDefined()
    expect(loadOne).not.toHaveBeenCalled()

    await act(async () => {
      useSessionStore.getState().requestSessionDetailsRecovery({
        projectId: persisted.projectId,
        sessionId: persisted.id
      })
      await Promise.resolve()
    })

    expect(loadOne).toHaveBeenCalledWith({
      projectId: persisted.projectId,
      sessionId: persisted.id,
      recoverSessionDetails: true,
      reportReadFailure: true
    })
    expect(useSessionStore.getState().sessionDetailsRecoveryRequest).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].contentLoaded).not.toBe(false)
  })

  it('does not retry a failed recovery for a Session with an existing history page', async () => {
    const persisted = createPersistedSession({ number: 1 })
    const loadOne = installHistory([persisted])
    window.api.sessions.loadHistoryPage = vi.fn().mockResolvedValue({
      projectId: persisted.projectId,
      sessionId: persisted.id,
      revision: 0,
      session: persisted,
      totalItems: 1,
      hasMore: false
    })
    loadOne.mockRejectedValue(new Error('recovery failed'))

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().selectSession(persisted.id)
      await Promise.resolve()
    })
    await act(async () => {
      useSessionStore.getState().requestSessionDetailsRecovery({
        projectId: persisted.projectId,
        sessionId: persisted.id
      })
      await Promise.resolve()
    })

    await vi.waitFor(() => expect(loadOne).toHaveBeenCalledOnce())
    await act(async () => {
      useSessionStore.getState().selectSession(persisted.id)
      await Promise.resolve()
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loadOne).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessionDetailsRecoveryRequest).toEqual({
      projectId: persisted.projectId,
      sessionId: persisted.id
    })
    useSessionStore.setState({ sessionDetailsRecoveryRequest: undefined })
  })

  it.each([
    'none',
    'recovery',
    'elicitation draft',
    'interaction',
    'staged upload',
    'background stream'
  ] as const)(
    'reclaims inactive history pages while preserving %s ownership',
    async (protectedState) => {
      const histories = Array.from({ length: 18 }, (_, index) =>
        createPersistedSession({
          id: `paged-${index}`,
          number: index + 1,
          messages: [
            {
              id: `message-${index}`,
              role: 'user',
              content: `Page ${index}`,
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1
            }
          ]
        })
      )
      const loadOne = installHistory(histories)
      window.api.sessions.loadHistoryPage = vi.fn(async ({ sessionId }) => {
        const session = histories.find(({ id }) => id === sessionId)!
        return {
          projectId: session.projectId,
          sessionId,
          revision: 0,
          session,
          totalItems: 100,
          hasMore: true,
          beforeCursor: 'earlier'
        }
      })
      await act(async () => root.render(<Probe />))
      for (const history of histories) {
        await act(async () => {
          useSessionStore.getState().selectSession(history.id)
          await Promise.resolve()
        })
        if (history !== histories[0] || protectedState === 'none') continue
        await act(async () => {
          if (protectedState === 'background stream') {
            useSessionStore.setState({
              streamingMessages: {
                [history.messages[0].id]: {
                  sessionId: history.id,
                  content: 'Pending chunk',
                  eventIds: ['chunk'],
                  updatedAt: 2
                }
              }
            })
            return
          }
          useSessionStore.setState((state) => ({
            sessions: state.sessions.map((session) => {
              if (session.id !== history.id) return session
              switch (protectedState) {
                case 'recovery':
                  return { ...session, needsStartupRecovery: true }
                case 'elicitation draft':
                  return {
                    ...session,
                    elicitationEditDrafts: {
                      draft: { requestId: 'draft', values: {}, activeQuestionIndex: 0 }
                    }
                  }
                case 'interaction':
                  return {
                    ...session,
                    interactionState: { permission: true, elicitation: false, plan: false }
                  }
                case 'staged upload':
                  return {
                    ...session,
                    messages: session.messages.map((message) => ({
                      ...message,
                      uploads: [
                        {
                          id: 'file',
                          sessionId: '.pending',
                          name: 'file',
                          originalName: 'file',
                          size: 1
                        }
                      ]
                    }))
                  }
              }
            })
          }))
        })
      }
      const retained = useSessionStore.getState().sessions.filter((session) => session.historyPage)
      expect(retained.length).toBeLessThanOrEqual(protectedState === 'none' ? 16 : 17)
      const evicted = histories.find((history) => !retained.some((row) => row.id === history.id))!
      if (protectedState === 'none') expect(evicted.id).toBe(histories[0].id)
      else
        expect(retained.find(({ id }) => id === histories[0].id)?.messages[0].content).toBe(
          'Page 0'
        )
      expect(loadOne).not.toHaveBeenCalled()
      expect(saveSession).not.toHaveBeenCalled()
      await act(async () => {
        useSessionStore.getState().selectSession(evicted.id)
        await Promise.resolve()
      })
      expect(window.api.sessions.loadHistoryPage).toHaveBeenCalledTimes(19)
    }
  )

  it('shows retained terminal storage failures globally and retries only the exact execution', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    const event: AcpRuntimeEvent = {
      id: 'terminal-failure',
      timestamp: 1,
      kind: 'error',
      level: 'error',
      sessionId: 'session-other',
      promptMessageId: 'prompt-1',
      terminalCommitFailure: 'storage',
      interruptionCause: 'terminal-commit-failed',
      terminalScope: {
        projectId: 'project-other',
        executionId: 'execution-1',
        startedAt: 1,
        agentFrameId: 'frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1'
      }
    }
    const list = vi.fn().mockResolvedValue([event])
    const retry = vi.fn(async () => {
      list.mockResolvedValue([])
    })
    window.api.sessions.listRuntimeTerminalFailures = list
    window.api.sessions.retryRuntimeTerminalCommit = retry
    await act(async () => root.render(<Probe />))
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'Open-Science could not save the latest conversation changes. Retry before closing the app.'
    )
    await act(async () =>
      (container.querySelector('[data-testid="retry-writes"]') as HTMLButtonElement).click()
    )
    expect(retry).toHaveBeenCalledExactlyOnceWith({
      projectId: 'project-other',
      sessionId: 'session-other',
      promptMessageId: 'prompt-1',
      executionId: 'execution-1'
    })
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'changes saved'
    )
  })

  it.each(['idle', 'running'] as const)(
    'accepts refreshed %s summary metadata without saving it back',
    async (status) => {
      const selected = createPersistedSession({ id: 'selected', number: 1 })
      const initial = createPersistedSession({ number: 2, status })
      const refreshed = { ...initial, revision: 1, title: 'From catalog', pinned: true }
      installHistory([selected, initial])
      let refresh!: () => void
      window.api.sessions.onCatalogChanged = (listener) => {
        refresh = listener
        return vi.fn()
      }
      const rename = vi.fn(async () =>
        sessionMetadataReceipt({ ...refreshed, title: 'Local', revision: 2 })
      )
      const setPinned = vi.fn(async () =>
        sessionMetadataReceipt({ ...refreshed, title: 'Local', pinned: false, revision: 3 })
      )
      window.api.sessions.rename = rename
      window.api.sessions.setPinned = setPinned
      await act(async () => root.render(<Probe />))
      const loadOne = installHistory([selected, refreshed])
      await act(async () => {
        refresh()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(useSessionStore.getState().sessions[1]).toMatchObject({
        title: refreshed.title,
        pinned: true,
        contentLoaded: false,
        status
      })
      expect(rename).not.toHaveBeenCalled()
      expect(setPinned).not.toHaveBeenCalled()
      expect(saveSession).not.toHaveBeenCalled()
      await act(async () => {
        useSessionStore.getState().renameSession(initial.id, 'Local')
        await flushSessionPersistence()
        useSessionStore.getState().togglePinned(initial.id)
        await flushSessionPersistence()
      })
      expect(rename).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedTitle: refreshed.title,
          title: 'Local'
        })
      )
      expect(setPinned).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedPinned: true,
          pinned: false
        })
      )
      expect(loadOne).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: initial.id }))
    }
  )

  it('keeps the app ready while catalog hydration is pending and refreshes on completion', async () => {
    const first = createPersistedSession({ number: 1 })
    const second = createPersistedSession({ id: 'session-2', number: 2, title: 'Rebuilt' })
    const summary = (session: PersistedChatSession): SessionSummary => ({
      number: session.number!,
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      status: session.status,
      presentedStatus: session.status,
      pinned: false,
      revision: 0,
      activeMessageCount: session.messages.length,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: 1,
      updatedAt: 1,
      needsStartupRecovery: false
    })
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [summary(first)],
        manifest: { version: SESSION_MANIFEST_VERSION },
        diagnostics: {
          isComplete: true,
          catalogHydrationPending: true,
          warnings: [],
          isProjectDeletionRecoveryComplete: true
        }
      })
      .mockResolvedValueOnce({
        sessions: [summary(first), summary(second)],
        manifest: { version: SESSION_MANIFEST_VERSION },
        diagnostics: emptyLoadResult().diagnostics
      })
    let catalogChanged: (() => void) | undefined
    window.api.sessions.list = list
    window.api.sessions.onCatalogChanged = vi.fn((listener: () => void) => {
      catalogChanged = listener
      return vi.fn()
    })

    await act(async () => root.render(<Probe />))
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('div')?.dataset.catalogComplete).toBe('false')
    expect(container.querySelector('div')?.dataset.deletionReady).toBe('false')
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toBe(
      'sessions available'
    )

    await act(async () => {
      catalogChanged?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(list).toHaveBeenCalledTimes(2)
    expect(container.querySelector('div')?.dataset.catalogComplete).toBe('true')
    expect(container.querySelector('div')?.dataset.deletionReady).toBe('true')
    expect(useSessionStore.getState().sessions.map(({ id }) => id)).toEqual([first.id, second.id])
  })

  it.each(['storage', 'missing-record'] as const)(
    'clears the %s notice when another operation commits the retained result',
    async (terminalCommitFailure) => {
      loadAll.mockReset().mockResolvedValue(emptyLoadResult())
      const event: AcpRuntimeEvent = {
        id: 'failed-terminal',
        timestamp: 1,
        kind: 'error',
        level: 'error',
        sessionId: 'session-other',
        promptMessageId: 'prompt-1',
        terminalCommitFailure,
        terminalScope: {
          projectId: 'project-other',
          executionId: 'execution-1',
          startedAt: 1,
          agentFrameId: 'frame-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'segment-1'
        }
      }
      const list = vi.fn().mockResolvedValue([event])
      window.api.sessions.listRuntimeTerminalFailures = list
      let publish: (events: AcpRuntimeEvent[]) => void = () => undefined
      window.api.acp = {
        onEvent: (listener) => {
          publish = listener
          return () => undefined
        }
      } as Window['api']['acp']
      await act(async () => root.render(<Probe />))
      expect(list).toHaveBeenCalledTimes(1)
      // A normal committed event only requests fresh authority; an unrelated success cannot
      // erase this failed execution while Main still retains it.
      const committed: AcpRuntimeEvent = {
        ...event,
        id: 'unrelated-commit',
        kind: 'stop',
        level: 'info',
        publicationOwner: 'main',
        terminalCommitFailure: undefined
      }
      await act(async () => publish([committed]))
      expect(list).toHaveBeenCalledTimes(2)
      if (terminalCommitFailure === 'storage')
        expect(container.querySelector('[data-testid="write-error"]')?.textContent).not.toBe(
          'changes saved'
        )
      else expect(useWorkspaceOperationErrors.getState().errors['session-other']).toBeDefined()
      list.mockResolvedValue([])
      await act(async () => publish([{ ...committed, id: 'recovered-commit' }]))
      expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
        'changes saved'
      )
      expect(useWorkspaceOperationErrors.getState().errors['session-other']).toBeUndefined()
    }
  )

  it.each([
    'matching',
    'settled',
    'newer-start',
    'newer-execution',
    'settled-newer-execution',
    'settled-other-prompt',
    'settled-other-frame',
    'settled-other-branch',
    'settled-other-segment',
    'settled-no-admission',
    'settled-no-authority',
    'settled-new-run-during-load',
    'settled-unmounted-during-load',
    'settled-cleared-during-load'
  ] as const)(
    'applies a terminal failure overlay only to its admitted attempt (%s)',
    async (attempt) => {
      const settled = attempt.startsWith('settled')
      const acceptsOverlay = attempt === 'matching' || attempt === 'settled'
      const event: AcpRuntimeEvent = {
        id: 'failed-terminal',
        timestamp: 20,
        kind: 'error',
        level: 'error',
        sessionId: 'session-1',
        promptMessageId: 'prompt-1',
        terminalCommitFailure: 'storage',
        interruptionCause: 'terminal-commit-failed',
        terminalScope: {
          projectId: 'project-a',
          executionId: 'execution-1',
          startedAt: 10,
          agentFrameId: 'frame-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'segment-1'
        }
      }
      const admission = {
        executionId: 'execution-1',
        promptMessageId: 'prompt-1',
        promptRuntimeSegmentId: 'segment-1',
        rootFrameId: 'frame-1',
        agentFrameId: 'frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1'
      }
      const live = createPersistedSession({
        runtimeTranscriptOwner: 'main',
        status: settled ? 'error' : 'running',
        activeRun: settled
          ? undefined
          : { promptMessageId: 'prompt-1', startedAt: attempt === 'newer-start' ? 11 : 10 },
        resumeRecovery: settled
          ? {
              kind: 'resume-required',
              cause: 'connection-lost',
              promptMessageId: attempt === 'settled-other-prompt' ? 'prompt-2' : 'prompt-1'
            }
          : undefined,
        runtimeSessionAdmissions:
          attempt === 'settled-no-admission'
            ? undefined
            : [
                {
                  ...admission,
                  executionId: attempt.endsWith('newer-execution') ? 'execution-2' : 'execution-1',
                  agentFrameId: attempt === 'settled-other-frame' ? 'frame-2' : 'frame-1',
                  messageBranchId: attempt === 'settled-other-branch' ? 'branch-2' : 'branch-1',
                  runtimeSegmentId: attempt === 'settled-other-segment' ? 'segment-2' : 'segment-1'
                }
              ],
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Run',
            status: 'complete',
            eventIds: [],
            createdAt: 10,
            updatedAt: 10
          }
        ]
      })
      const overlay = setTurnOutcome(
        materializeSessionConversationGraph({
          ...live,
          status: 'idle',
          activeRun: undefined,
          resumeRecovery: {
            kind: 'resume-required',
            cause: 'connection-lost',
            promptMessageId: 'prompt-1'
          },
          runtimeSessionAdmissions: [admission]
        }),
        'prompt-1',
        {
          kind: 'interrupted',
          cause: 'terminal-commit-failed',
          settledAt: 20,
          recovery: 'resume'
        }
      )
      loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [live] })
      window.api.sessions.listRuntimeTerminalFailures = vi.fn().mockResolvedValue([event])
      const delayed = attempt.endsWith('during-load')
      let releaseAuthority: (value: PersistedChatSession) => void = () => undefined
      const pendingAuthority = new Promise<PersistedChatSession>((resolve) => {
        releaseAuthority = resolve
      })
      window.api.sessions.loadOne = vi
        .fn()
        .mockImplementation(() =>
          delayed
            ? pendingAuthority
            : Promise.resolve(attempt === 'settled-no-authority' ? undefined : overlay)
        )
      let publish: (events: AcpRuntimeEvent[]) => void = () => undefined
      const unsubscribe = vi.fn(() => undefined)
      window.api.acp = {
        onEvent: (listener) => {
          publish = listener
          return () => {
            unsubscribe()
          }
        }
      } as Window['api']['acp']
      await act(async () => root.render(<Probe />))
      if (delayed) {
        expect(window.api.sessions.loadOne).toHaveBeenCalledOnce()
        await act(async () => {
          if (attempt === 'settled-new-run-during-load') {
            useSessionStore.setState((state) => ({
              sessions: state.sessions.map((session) => ({
                ...session,
                status: 'running',
                activeRun: { promptMessageId: 'prompt-1', startedAt: 21 },
                resumeRecovery: undefined,
                runtimeSessionAdmissions: [{ ...admission, executionId: 'execution-2' }]
              }))
            }))
          } else if (attempt === 'settled-unmounted-during-load') {
            root.unmount()
            expect(unsubscribe).toHaveBeenCalledOnce()
            root = createRoot(container)
          } else {
            window.api.sessions.listRuntimeTerminalFailures = vi.fn().mockResolvedValue([])
            publish([
              {
                ...event,
                id: 'committed',
                publicationOwner: 'main',
                terminalCommitFailure: undefined
              }
            ])
          }
        })
        const before = useSessionStore.getState().sessions
        await act(async () => releaseAuthority(overlay))
        expect(useSessionStore.getState().sessions).toEqual(before)
        return
      }
      const source = useSessionStore.getState().sessions.find(({ id }) => id === live.id)!
      expect(source.activeRunRuntimeSegmentId).toBeUndefined()
      expect(source.activeRun).toEqual(acceptsOverlay ? undefined : live.activeRun)
      if (acceptsOverlay) {
        expect(resolveTurnOutcome(source, 'prompt-1')).toMatchObject({
          kind: 'interrupted',
          cause: 'terminal-commit-failed',
          settledAt: 20,
          recovery: 'resume'
        })
      } else {
        expect(resolveTurnOutcome(source, 'prompt-1')).not.toEqual(
          expect.objectContaining({ cause: 'terminal-commit-failed' })
        )
        expect(source.resumeRecovery).toEqual(live.resumeRecovery)
        expect(source.runtimeSessionAdmissions).toEqual(live.runtimeSessionAdmissions)
      }
      expect(resolveSessionRecoveryPresentation(source)).toEqual(
        settled && !acceptsOverlay ? { cause: 'connection-lost', error: undefined } : undefined
      )
      expect(source.status).toBe(acceptsOverlay ? 'idle' : live.status)
    }
  )

  it('keeps a missing record notice scoped to its Session without a global storage retry', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    const event: AcpRuntimeEvent = {
      id: 'missing-record',
      timestamp: 1,
      kind: 'error',
      level: 'error',
      sessionId: 'missing-session',
      promptMessageId: 'prompt-1',
      terminalCommitFailure: 'missing-record',
      terminalScope: {
        projectId: 'project-other',
        executionId: 'execution-1',
        startedAt: 1,
        agentFrameId: 'frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1'
      }
    }
    window.api.sessions.listRuntimeTerminalFailures = vi.fn().mockResolvedValue([event])
    window.api.sessions.retryRuntimeTerminalCommit = vi.fn()
    await act(async () => root.render(<Probe />))
    expect(useWorkspaceOperationErrors.getState().errors).toEqual({
      'missing-session': 'This session was deleted or is unavailable.'
    })
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'changes saved'
    )
    await act(async () =>
      (container.querySelector('[data-testid="retry-writes"]') as HTMLButtonElement).click()
    )
    expect(window.api.sessions.retryRuntimeTerminalCommit).not.toHaveBeenCalled()
  })

  it('releases a matching live run when Main reports a missing terminal record', async () => {
    const event: AcpRuntimeEvent = {
      id: 'missing-live-record',
      timestamp: 1,
      kind: 'error',
      level: 'error',
      sessionId: 'session-live',
      promptMessageId: 'prompt-live',
      terminalCommitFailure: 'missing-record',
      terminalScope: {
        projectId: 'project-a',
        executionId: 'execution-live',
        startedAt: 1,
        agentFrameId: 'frame-live',
        messageBranchId: 'branch-live',
        runtimeSegmentId: 'segment-live'
      }
    }
    const live = createPersistedSession({
      id: 'session-live',
      projectId: 'project-a',
      status: 'running',
      activeRun: { promptMessageId: 'prompt-live', startedAt: 1 }
    })
    loadAll.mockReset().mockResolvedValue({
      sessions: [live],
      manifest: { version: SESSION_MANIFEST_VERSION },
      diagnostics: emptyLoadResult().diagnostics
    })
    window.api.sessions.listRuntimeTerminalFailures = vi.fn().mockResolvedValue([event])
    window.api.sessions.loadOne = vi.fn().mockResolvedValue(undefined)
    await act(async () => root.render(<Probe />))
    await vi.waitFor(() => {
      const session = useSessionStore.getState().sessions.find(({ id }) => id === 'session-live')
      expect(session?.status).toBe('idle')
      expect(session?.activeRun).toBeUndefined()
      expect(session?.recordProblems).toEqual(['missing-record'])
    })
    expect(useWorkspaceOperationErrors.getState().errors['session-live']).toBe(
      'This session was deleted or is unavailable.'
    )
  })

  it.each(['metadata', 'conversation'] as const)(
    'releases idle history after its %s edits reach disk and restores the saved body',
    async (edit) => {
      const histories = Array.from({ length: 18 }, (_, i) =>
        createPersistedSession({ id: `saved-${edit}-${i}`, number: i + 1 })
      )
      installHistory(histories)
      saveSession.mockImplementation(async (session) => {
        const index = histories.findIndex(({ id }) => id === session.id)
        const durable: PersistedChatSession = structuredClone(session)
        if (edit === 'conversation' && durable.conversationGraph) {
          // Main sets the durable branch timestamp and omits empty artifact lists.
          durable.conversationGraph.branches = durable.conversationGraph.branches.map((branch) => ({
            ...branch,
            updatedAt: branch.updatedAt + 1
          }))
          if (!durable.artifacts?.length) delete durable.artifacts
        }
        histories[index] = durable
        return structuredClone(durable)
      })
      await act(async () => root.render(<Probe />))
      for (const { id } of histories) {
        await act(async () => {
          useSessionStore.getState().selectSession(id)
          await Promise.resolve()
        })
        await act(async () => {
          const store = useSessionStore.getState()
          if (edit === 'metadata') store.togglePinned(id)
          else {
            useSessionStore.setState((state) => ({
              sessions: state.sessions.map((s) =>
                s.id === id ? { ...s, isPending: false, artifacts: [] } : s
              )
            }))
            store.appendUserMessage({ sessionId: id, content: 'Question' })
            store.appendAgentMessageChunk({
              sessionId: id,
              streamId: `response-${id}`,
              eventId: `event-${id}`,
              content: 'Answer'
            })
            store.finishRun(id)
          }
          await flushSessionPersistence()
        })
      }
      expect(
        useSessionStore.getState().sessions.filter((s) => s.contentLoaded !== false)
      ).toHaveLength(16)
      expect(
        useSessionStore.getState().sessions.find((s) => s.id === histories[0].id)?.messages
      ).toEqual([])
      await act(async () => {
        useSessionStore.getState().selectSession(histories[0].id)
        await Promise.resolve()
      })
      const restored = useSessionStore.getState().sessions.find((s) => s.id === histories[0].id)!
      if (edit === 'metadata') expect(restored.pinned).toBe(true)
      else
        expect(restored.messages.map((m) => m.content)).toEqual(
          expect.arrayContaining(['Question', 'Answer'])
        )
    }
  )

  it.each(['eviction', 'catalog refresh'] as const)(
    'uses the last full save for sidebar edits after %s',
    async (mode) => {
      const histories = Array.from({ length: 17 }, (_, i) =>
        createPersistedSession({
          id: `history-${i}`,
          number: i + 1,
          title: 'Original',
          revision: 1
        })
      )
      const { id } = histories[0]
      const current = (): ChatSession =>
        useSessionStore.getState().sessions.find((s) => s.id === id)!
      let loadOne = installHistory(histories)
      const rename = vi.fn(async () =>
        sessionMetadataReceipt({ ...histories[0], title: 'V3', revision: 5 })
      )
      const setPinned = vi.fn(async () =>
        sessionMetadataReceipt({ ...histories[0], title: 'V3', pinned: false, revision: 6 })
      )
      window.api.sessions.rename = rename
      window.api.sessions.setPinned = setPinned
      saveSession.mockImplementation(async (session) => {
        histories[0] = { ...session, revision: (session.revision ?? 0) + 1 }
        return structuredClone(histories[0])
      })
      let refresh!: () => void
      window.api.sessions.onCatalogChanged = (listener) => {
        refresh = listener
        return vi.fn()
      }
      await act(async () => root.render(<Probe />))
      if (mode === 'eviction') {
        await act(async () => useSessionStore.getState().selectSession(id))
        expect(current().contentLoaded).not.toBe(false)
        await act(async () => {
          useSessionStore.getState().renameSession(id, 'V2')
          await flushSessionPersistence()
          useSessionStore.getState().togglePinned(id)
          await flushSessionPersistence()
        })
        expect(histories[0]).toMatchObject({ title: 'V2', pinned: true })
        for (const other of histories.slice(1)) {
          await act(async () => useSessionStore.getState().selectSession(other.id))
        }
      } else {
        histories[0] = { ...histories[0], title: 'V2', pinned: true, revision: 3 }
        await act(async () => {
          useSessionStore.getState().hydrateSessions(histories.slice(0, 2), undefined, {
            sessionId: histories[1].id
          })
        })
        expect(current().contentLoaded).not.toBe(false)
        histories[0] = { ...histories[0], revision: 4 }
        loadOne = installHistory(histories)
        await act(async () => refresh())
      }
      expect(current()).toMatchObject({ contentLoaded: false, title: 'V2', pinned: true })
      loadOne.mockClear()
      await act(async () => {
        useSessionStore.getState().renameSession(id, 'V3')
        await flushSessionPersistence()
        useSessionStore.getState().togglePinned(id)
        await flushSessionPersistence()
      })
      expect
        .soft(rename)
        .toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionId: id, expectedTitle: 'V2', title: 'V3' })
        )
      expect(setPinned).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: id, expectedPinned: true, pinned: false })
      )
      expect(loadOne).not.toHaveBeenCalled()
    }
  )

  it('keeps the oldest loaded body only while a pending prompt is binding to it', async () => {
    const histories = Array.from({ length: 18 }, (_, i) =>
      createPersistedSession({ id: `binding-${i}`, number: i + 1 })
    )
    const loadOne = installHistory(histories)
    await act(async () => root.render(<Probe />))
    const open = async (index: number): Promise<void> => {
      await act(async () => {
        useSessionStore.getState().selectSession(histories[index].id)
      })
    }
    const body = (index: number): ChatSession =>
      useSessionStore.getState().sessions.find((s) => s.id === histories[index].id)!
    const bindTo = async (pendingBindingSessionId?: string): Promise<void> => {
      await act(async () => {
        useSessionStore.setState(({ sessions }) => ({
          sessions: sessions.map((s) => (s.isPending ? { ...s, pendingBindingSessionId } : s))
        }))
      })
    }

    await open(0)
    await act(async () => {
      useSessionStore.getState().appendPendingUserMessage({
        projectId: histories[0].projectId,
        content: 'First prompt'
      })
    })
    await bindTo(histories[0].id)
    for (let i = 1; i <= 16; i++) await open(i)
    expect(body(0).contentLoaded).not.toBe(false)
    expect(body(1).contentLoaded).toBe(false)

    await bindTo(undefined)
    await open(17)
    expect(body(0).contentLoaded).toBe(false)
    expect(loadOne).toHaveBeenCalledTimes(18)
    expect(saveSession).not.toHaveBeenCalled()
  })

  it('reclaims an inactive edited history when its pending save settles', async () => {
    const histories = Array.from({ length: 17 }, (_, i) =>
      createPersistedSession({ id: `pending-pin-${i}`, number: i + 1 })
    )
    installHistory(histories)
    let acknowledge!: () => void
    saveSession.mockImplementationOnce(
      (submitted) =>
        new Promise((resolve) => {
          acknowledge = () => {
            histories[0] = structuredClone(submitted)
            resolve(structuredClone(submitted))
          }
        })
    )
    await act(async () => root.render(<Probe />))
    for (const history of histories) {
      await act(async () => {
        useSessionStore.getState().selectSession(history.id)
      })
      if (history === histories[0])
        await act(async () => {
          useSessionStore.getState().togglePinned(history.id)
        })
    }
    const first = (): ChatSession =>
      useSessionStore.getState().sessions.find(({ id }) => id === histories[0].id)!
    expect(first().contentLoaded).not.toBe(false)
    // No additional navigation or edit is needed to trim after the last write resolves.
    await act(async () => {
      acknowledge()
      await flushSessionPersistence()
    })
    expect(first()).toMatchObject({ contentLoaded: false, pinned: true })
  })

  it.each(
    (['read-only', 'failed-save', 'pending-save', 'running', 'pending-replay'] as const).flatMap(
      (mode) => [
        { mode, bodySize: 64 * 1024, count: 40, retained: 16 },
        { mode, bodySize: 8 * 1024 * 1024, count: 6, retained: 3 }
      ]
    )
  )(
    'bounds $bodySize-character historical bodies without discarding $mode state',
    async ({ mode, bodySize, count, retained }) => {
      const persisted = Array.from({ length: count }, (_, index) =>
        createPersistedSession({
          id: `history-${index}`,
          number: index + 1,
          pendingHistoryReplay:
            index === 0 && mode === 'pending-replay' ? { kind: 'all' } : undefined,
          messages: [
            {
              id: `message-${index}`,
              role: 'user',
              status: 'complete',
              eventIds: [],
              content: `History ${index}: ${'x'.repeat(bodySize)}`,
              createdAt: 1,
              updatedAt: 1
            }
          ]
        })
      )
      let finishSave: (() => void) | undefined
      const loadOne = installHistory(persisted)
      await act(async () => root.render(<Probe />))
      for (let index = 0; index < persisted.length; index++) {
        await act(async () => {
          useSessionStore.getState().selectSession(persisted[index].id)
          await Promise.resolve()
        })
        expect(
          useSessionStore.getState().sessions.find((session) => session.id === persisted[index].id)
            ?.messages[0]?.content
        ).toBe(persisted[index].messages[0].content)
        if (index === 0 && mode === 'running') {
          await act(async () => {
            useSessionStore.getState().appendUserMessage({
              sessionId: persisted[0].id,
              messageId: persisted[0].messages[0].id,
              content: persisted[0].messages[0].content,
              rearmExisting: true
            })
          })
          expect(
            useSessionStore.getState().sessions.find((session) => session.id === persisted[0].id)
              ?.status
          ).toBe('running')
        }
        if (index === 0 && mode === 'pending-save') {
          saveSession.mockImplementation(
            (session) =>
              new Promise((resolve) => {
                finishSave = () => resolve(session)
              })
          )
          await act(async () => {
            useSessionStore.getState().renameSession(persisted[0].id, 'Pending title')
            await Promise.resolve()
          })
        }
        if (index === 0 && mode === 'failed-save') {
          saveSession.mockRejectedValue(new Error('disk unavailable'))
          await act(async () => {
            useSessionStore.getState().renameSession(persisted[0].id, 'Unsaved title')
            await flushSessionPersistence().catch(() => undefined)
          })
        }
      }
      await act(async () => {
        const flushed = flushSessionPersistence().catch(() => undefined)
        // A write awaiting its durable acknowledgement must keep the source body alive.
        await Promise.resolve()
        if (mode === 'pending-save') {
          expect(
            useSessionStore.getState().sessions.find((session) => session.id === persisted[0].id)
              ?.messages[0]?.content
          ).toBe(persisted[0].messages[0].content)
          expect(finishSave).toBeTypeOf('function')
          finishSave?.()
        }
        await flushed
      })
      const state = useSessionStore.getState()
      expect(
        state.sessions.filter((session) => session.contentLoaded !== false).length
      ).toBeLessThanOrEqual(mode === 'read-only' ? retained : retained + 1)
      const first = state.sessions.find((session) => session.id === persisted[0].id)!
      if (mode === 'read-only') {
        expect(first.contentLoaded).toBe(false)
        expect(first.messages).toEqual([])
        expect(saveSession).not.toHaveBeenCalled()
      } else {
        expect(first.contentLoaded).not.toBe(false)
        expect(first.messages[0].content).toBe(persisted[0].messages[0].content)
        if (mode === 'failed-save') expect(first.title).toBe('Unsaved title')
        if (mode === 'pending-replay') expect(first.pendingHistoryReplay).toEqual({ kind: 'all' })
      }
      // Navigating back loads the original body; unloading must neither save empty content nor
      // trigger an immediate reload of every evicted summary through the saver subscription.
      expect(loadOne).toHaveBeenCalledTimes(count)
      await act(async () => {
        useSessionStore.getState().selectSession(persisted[count - 2].id)
      })
      expect(loadOne).toHaveBeenCalledTimes(count)
      await act(async () => {
        useSessionStore.getState().selectSession(persisted[0].id)
        await Promise.resolve()
      })
      expect(
        useSessionStore.getState().sessions.find((session) => session.id === persisted[0].id)
          ?.messages[0]?.content
      ).toBe(persisted[0].messages[0].content)
      expect(loadOne).toHaveBeenCalledTimes(mode === 'read-only' ? count + 1 : count)
      expect(saveSession.mock.calls.every(([session]) => session.messages.length === 1)).toBe(true)
      if (mode === 'read-only') {
        await act(async () => {
          useSessionStore.getState().renameSession(persisted[0].id, 'Renamed after reload')
          await flushSessionPersistence()
        })
        expect(saveSession).toHaveBeenCalledOnce()
        expect(saveSession.mock.calls[0][0]).toMatchObject({
          id: persisted[0].id,
          title: 'Renamed after reload',
          messages: persisted[0].messages
        })
      }
    }
  )

  it.each(['active', 'inactive'] as const)(
    'keeps an oversized %s branch open, then releases and reloads it on navigation',
    async (branch) => {
      const message = {
        id: 'large-message',
        role: 'user' as const,
        status: 'complete' as const,
        eventIds: [],
        content: '大'.repeat(33 * 1024 * 1024),
        createdAt: 1,
        updatedAt: 1
      }
      const graph = createLinearConversationGraph({
        sessionId: 'large-history',
        messages: [message],
        createdAt: 1,
        updatedAt: 1
      })
      const large = createPersistedSession({
        id: 'large-history',
        number: 1,
        messages: branch === 'active' ? [message] : [],
        conversationGraph:
          branch === 'active'
            ? graph
            : forkEditedConversationMessage(graph, message.id, 'empty-revision', 2)
      })
      const small = createPersistedSession({ id: 'small-history', number: 2 })
      const loadOne = installHistory([large, small])
      await act(async () => root.render(<Probe />))
      await act(async () => useSessionStore.getState().selectSession(large.id))
      const loaded = (): ChatSession =>
        useSessionStore.getState().sessions.find((item) => item.id === large.id)!
      expect(loaded().contentLoaded).not.toBe(false)
      expect(loaded().conversationGraph?.messages[0].content).toBe(message.content)
      expect(loaded().messages.length).toBe(branch === 'active' ? 1 : 0)
      expect(loadOne).toHaveBeenCalledOnce()
      await act(async () => useSessionStore.getState().selectSession(small.id))
      expect(loaded().contentLoaded).toBe(false)
      expect(loaded().conversationGraph).toBeUndefined()
      expect(saveSession).not.toHaveBeenCalled()
      await act(async () => useSessionStore.getState().selectSession(large.id))
      expect(loaded().conversationGraph?.messages[0].content).toBe(message.content)
      expect(loaded().conversationGraph?.branches).toEqual(large.conversationGraph?.branches)
      expect(loadOne).toHaveBeenCalledTimes(3)
      expect(saveSession).not.toHaveBeenCalled()
    }
  )

  it('saves imported history view changes without reporting a conversation storage failure', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    const imported = createPersistedSession({
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-1',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }),
      runtimeContext: { version: 1, revision: 1 },
      packageOrigin: {
        importId: 'import-1',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 1,
        manifestChecksum: 'a'.repeat(64)
      }
    })
    saveSession.mockImplementation(async (session) => preserveImportedSession(imported, session))
    await act(async () => root.render(<Probe />))
    await act(async () => useSessionStore.getState().upsertPersistedSession(imported))
    await act(async () => {
      useSessionStore.getState().renameSession(imported.id, 'Renamed imported history')
      await flushSessionPersistence().catch(() => undefined)
    })
    expect(saveSession).toHaveBeenCalled()
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'changes saved'
    )
  })

  it('does not reload persisted sessions when the locale changes', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    await act(async () => root.render(<Probe />))

    expect(loadAll).toHaveBeenCalledOnce()

    await act(async () => i18next.changeLanguage('ja'))

    expect(loadAll).toHaveBeenCalledOnce()
  })

  it('does not resurrect a deleted Session when lazy hydration finishes', async () => {
    const selected = createPersistedSession({ id: 'session-1' })
    const lazy = createPersistedSession({ id: 'session-2', updatedAt: 2 })
    let resolveLazyLoad: ((session: PersistedChatSession) => void) | undefined
    const loadOne = vi.fn(({ sessionId }: { sessionId: string }): Promise<PersistedChatSession> => {
      if (sessionId === selected.id) return Promise.resolve(selected)
      return new Promise<PersistedChatSession>((resolve) => {
        resolveLazyLoad = resolve
      })
    })
    const summary = (persisted: PersistedChatSession, number: number): SessionSummary => ({
      number,
      id: persisted.id,
      projectId: persisted.projectId,
      title: persisted.title,
      status: persisted.status,
      presentedStatus: persisted.status,
      pinned: false,
      revision: 0,
      activeMessageCount: persisted.messages.length,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: persisted.createdAt,
      updatedAt: persisted.updatedAt,
      needsStartupRecovery: false
    })
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    window.api = {
      ...window.api,
      sessions: {
        list: vi.fn().mockResolvedValue({
          sessions: [summary(selected, 1), summary(lazy, 2)],
          manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: selected.id },
          diagnostics: {
            isComplete: true,
            warnings: [],
            isProjectDeletionRecoveryComplete: true
          }
        }),
        loadAll,
        loadOne,
        saveSession,
        deleteSession: vi.fn().mockResolvedValue(undefined),
        saveManifest
      }
    } as unknown as Window['api']

    await act(async () => root.render(<Probe />))
    expect(useSessionStore.getState().selectedSessionId).toBe(selected.id)
    expect(loadOne).not.toHaveBeenCalled()

    // Entering Workspace selects the summary again. The whole-store subscription observes that
    // navigation write even when the selected id is unchanged and starts transcript hydration.
    await act(async () => {
      useSessionStore.getState().selectSession(selected.id)
      await Promise.resolve()
    })
    expect(loadOne).toHaveBeenCalledOnce()
    expect(loadOne).toHaveBeenLastCalledWith({
      projectId: selected.projectId,
      sessionId: selected.id,
      reportReadFailure: true
    })

    await act(async () => {
      useSessionStore.getState().selectSession(lazy.id)
      await Promise.resolve()
    })
    expect(loadOne).toHaveBeenCalledTimes(2)
    expect(loadOne).toHaveBeenLastCalledWith({
      projectId: lazy.projectId,
      sessionId: lazy.id,
      reportReadFailure: true
    })

    await act(async () => {
      useSessionStore.getState().deleteSession(lazy.id)
      resolveLazyLoad?.(lazy)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual([selected.id])
  })

  it('keeps session actions blocked after a load failure and recovers on retry', async () => {
    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.hydrated).toBe('false')
    expect(container.querySelector('div')?.dataset.loading).toBe('false')
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toBe(
      'Open-Science could not read saved conversation data. Retry to continue.'
    )
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).not.toContain(
      '/Users/private'
    )

    loadAll.mockResolvedValueOnce(emptyLoadResult())
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')?.click()
    )

    expect(loadAll).toHaveBeenCalledTimes(2)
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('div')?.dataset.catalogComplete).toBe('true')
    expect(container.querySelector('div')?.dataset.deletionReady).toBe('true')
    expect(container.querySelector('div')?.dataset.hydrated).toBe('true')
    expect(container.querySelector('div')?.dataset.loading).toBe('false')
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(
      'sessions available'
    )
  })

  it('keeps startup blocked while a failed load retry is pending', async () => {
    await act(async () => root.render(<Probe />))

    let resolveRetry: ((result: LoadAllSessionsResult) => void) | undefined
    loadAll.mockImplementationOnce(
      () =>
        new Promise<LoadAllSessionsResult>((resolve) => {
          resolveRetry = resolve
        })
    )

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')?.click()
    )

    expect(container.querySelector('div')?.dataset.hydrated).toBe('false')
    expect(container.querySelector('div')?.dataset.loading).toBe('true')
    expect(container.querySelector('div')?.dataset.ready).toBe('false')

    await act(async () => resolveRetry?.(emptyLoadResult()))

    expect(container.querySelector('div')?.dataset.hydrated).toBe('true')
    expect(container.querySelector('div')?.dataset.loading).toBe('false')
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
  })

  it('surfaces a save failure and retries the latest in-memory session', async () => {
    let writesFail = true
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    saveSession.mockImplementation(async (session, options) => {
      if (writesFail) {
        throw new Error(
          'ENOENT: could not write /Users/private/.open-science/sessions/project-a/session-1.json'
        )
      }
      return {
        ...session,
        runtimeConversationCommandIds: [
          ...new Set([
            ...(session.runtimeConversationCommandIds ?? []),
            ...(options?.conversationCommands?.map(({ id }: { id: string }) => id) ?? [])
          ])
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'First version',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'Open-Science could not save the latest conversation changes. Retry before closing the app.'
    )
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).not.toContain(
      '/Users/private'
    )
    expect(reportRendererFailure).toHaveBeenCalledWith({
      source: 'handled-error',
      surface: 'unknown',
      context: 'session-save',
      errorCategory: 'error',
      fingerprint: expect.stringMatching(/^[a-f0-9]{8}$/),
      sessionWrite: {
        target: 'session',
        sessionId: 'session-1',
        projectId: 'project-a',
        code: 'unknown',
        epoch: 0,
        phase: 'rejected'
      }
    })
    await expect(flushSessionPersistence()).rejects.toThrow('could not write')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="dismiss-write-warning"]')?.click()
    })
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'changes saved'
    )
    await expect(flushSessionPersistence()).rejects.toThrow('could not write')

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Latest version',
        cwd: '/workspace/project'
      })
      await Promise.resolve()
    })

    await act(async () => {
      await expect(flushSessionPersistence()).rejects.toThrow('could not write')
    })
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'Open-Science could not save'
    )

    writesFail = false
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')?.click()
    )

    expect(saveSession.mock.calls.at(-1)?.[0].messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ content: 'Latest version' })])
    )
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'changes saved'
    )
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('classifies a Session size limit as non-retryable and blocks only that Session', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    saveSession.mockRejectedValue(
      Object.assign(new Error('Session exceeds the persistence limit.'), {
        code: 'session-size-limit'
      })
    )

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Grow beyond the limit',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })

    const probe = container.querySelector('div')
    expect(probe?.dataset.writeRetryable).toBe('false')
    expect(probe?.dataset.persistenceBlocked).toBe('session-1')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'exceeded the 256 MiB storage limit'
    )

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')?.click()
      await Promise.resolve()
    })
    expect(saveSession).toHaveBeenCalledOnce()

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-conversation-after-size-limit"]')
        ?.click()
    })
    expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'changes saved'
    )
    expect(probe?.dataset.persistenceBlocked).toBe('session-1')
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('leaves other size-limit failures pending when continuing from one affected conversation', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    saveSession.mockRejectedValue(
      Object.assign(new Error('Session exceeds the persistence limit.'), {
        code: 'session-size-limit'
      })
    )
    await act(async () => root.render(<Probe sizeLimitTarget="session:session-1" />))
    for (const sessionId of ['session-1', 'session-2']) {
      await act(async () => {
        useSessionStore.getState().appendUserMessage({
          sessionId,
          content: `Oversized ${sessionId}`,
          cwd: '/workspace/project',
          projectId: 'project-a'
        })
      })
      await expect(flushSessionPersistence(`session:${sessionId}`)).rejects.toThrow()
    }
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-conversation-after-size-limit"]')!
        .click()
    })
    await expect(flushSessionPersistence('session:session-1')).resolves.toBeUndefined()
    await expect(flushSessionPersistence('session:session-2')).rejects.toThrow()
    await expect(flushSessionPersistence()).rejects.toThrow()
  })

  it('accepts an external Plan size-limit report into the shared recovery state', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    await act(async () => root.render(<Probe />))

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="report-plan-size-limit"]')?.click()
    )

    const probe = container.querySelector('div')
    expect(probe?.dataset.persistenceBlocked).toBe('session-plan')
    expect(probe?.dataset.writeRetryable).toBe('false')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'exceeded the 256 MiB storage limit'
    )
  })

  it('keeps an unrelated Session write failure retryable after a size-limit failure', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    let ordinaryWriteFails = true
    saveSession.mockImplementation(async (session) => {
      if (session.id === 'session-1') {
        throw Object.assign(new Error('Session exceeds the persistence limit.'), {
          code: 'session-size-limit'
        })
      }
      if (ordinaryWriteFails) throw new Error('disk full')
      return session
    })

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Oversized Session',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-2',
        content: 'Ordinary failed Session',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })

    const probe = container.querySelector('div')
    expect(probe?.dataset.persistenceBlocked).toBe('session-1')
    expect(probe?.dataset.writeRetryable).toBe('true')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'Open-Science could not save the latest conversation changes. Retry before closing the app.'
    )

    ordinaryWriteFails = false
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')?.click()
      await Promise.resolve()
    })

    expect(probe?.dataset.writeRetryable).toBe('false')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'exceeded the 256 MiB storage limit'
    )
  })

  it('keeps a failed Session blocking flush when another Session saves successfully', async () => {
    let failedSessionWritesFail = true
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    saveSession.mockImplementation(
      async (session, options: Parameters<Window['api']['sessions']['saveSession']>[1]) => {
        if (session.id === 'session-1' && failedSessionWritesFail) throw new Error('disk full')
        return {
          ...session,
          runtimeConversationCommandIds: options?.conversationCommands?.map(({ id }) => id) ?? []
        }
      }
    )

    await act(async () => root.render(<Probe />))

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Unsaved Session',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    const healthy = Array.from({ length: 9 }, (_, i) => `session-${i + 2}`)
    await act(async () => {
      for (const sessionId of healthy) {
        useSessionStore.getState().appendUserMessage({
          sessionId,
          content: 'Durable Session',
          cwd: '/workspace/project',
          projectId: 'project-a'
        })
      }
    })
    for (const sessionId of healthy)
      await expect(flushSessionPersistence(`session:${sessionId}`)).resolves.toBeUndefined()
    await expect(flushSessionPersistence()).rejects.toThrow('disk full')
    expect(saveSession.mock.calls.map(([session]) => session.id)).toEqual(['session-1', ...healthy])
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('session:session-1')

    failedSessionWritesFail = false
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-first"]')?.click()
      await Promise.resolve()
    })

    await expect(flushSessionPersistence()).resolves.toBeUndefined()
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('')
    const beforeFollowUp = saveSession.mock.calls.length
    await act(async () =>
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Follow-up after storage recovery',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
    )
    await expect(flushSessionPersistence('session:session-1')).resolves.toBeUndefined()
    expect(saveSession.mock.calls.length).toBe(beforeFollowUp + 1)
    expect(saveSession.mock.calls.at(-1)?.[0].messages.at(-1)?.content).toBe(
      'Follow-up after storage recovery'
    )
  })

  it('retains conflicting local changes until the user explicitly discards them', async () => {
    const restored = createPersistedSession({ revision: 1 })
    const latest = createPersistedSession({ revision: 2, title: 'Durable title' })
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [latest] })
    loadAll.mockResolvedValueOnce({ ...emptyLoadResult(), sessions: [restored] })
    saveSession.mockRejectedValue(
      Object.assign(new Error('Session revision conflict: expected 1, actual 2.'), {
        code: 'session-revision-conflict'
      })
    )
    await act(async () => root.render(<Probe />))
    await act(async () =>
      useSessionStore.getState().renameSession('session-1', 'Unsaved local title')
    )
    expect(useSessionStore.getState().sessions[0].title).toBe('Unsaved local title')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Unsaved local title')
    expect(saveSession).toHaveBeenCalledOnce()
    await expect(flushSessionPersistence()).rejects.toThrow()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="discard-write"]')!.click()
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Durable title')
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
    expect(reportRendererFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionWrite: expect.objectContaining({
          sessionId: 'session-1',
          recovery: expect.objectContaining({ event: 'forgotten', reason: 'explicit-discard' })
        })
      })
    )
  })

  it('checks current authority before an explicit conflict retry without losing the local intent', async () => {
    const restored = createPersistedSession({ revision: 1 })
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      sessions: [restored]
    })
    saveSession.mockRejectedValue(
      Object.assign(new Error('Session revision conflict: expected 1, actual 2.'), {
        code: 'session-revision-conflict'
      })
    )

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().renameSession('session-1', 'Local title')
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'This conversation changed in another window. Local changes are retained. Review the conversation, then retry or discard the retained changes.'
    )
    expect(saveSession).toHaveBeenCalledOnce()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // An incomplete legacy authority cannot justify resending the retained graph.
    expect(loadAll.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(saveSession).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].title).toBe('Local title')
    await expect(flushSessionPersistence()).rejects.toThrow()
  })

  it('clears an unresolved revision conflict after its Session is durably deleted', async () => {
    const restored = createPersistedSession({ revision: 1 })
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      sessions: [restored]
    })
    saveSession.mockRejectedValue(
      Object.assign(new Error('Session revision conflict: expected 1, actual 2.'), {
        code: 'session-revision-conflict'
      })
    )

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().renameSession('session-1', 'Conflicting title')
      await Promise.resolve()
    })
    await expect(flushSessionPersistence()).rejects.toMatchObject({
      code: 'session-revision-conflict'
    })

    await act(async () => {
      // Production removes renderer state only after the authoritative delete IPC succeeds.
      useSessionStore.getState().deleteSession('session-1')
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'changes saved'
    )
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('automatically clears a failed write target after its session is durably deleted', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    saveSession.mockRejectedValue(new Error('disk full'))

    await act(async () => root.render(<Probe />))

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Delete me after the failed save',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'Open-Science could not save the latest conversation changes. Retry before closing the app.'
    )
    await expect(flushSessionPersistence()).rejects.toThrow('disk full')

    await act(async () => {
      // Production removes renderer state only after the authoritative delete IPC succeeds.
      useSessionStore.getState().deleteSession('session-1')
      await Promise.resolve()
    })

    expect(saveSession).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'changes saved'
    )
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('ignores a save failure that arrives after its Session was deleted', async () => {
    let rejectSave: ((reason: Error) => void) | undefined
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    saveSession.mockImplementation(
      () =>
        new Promise<PersistedChatSession>((_resolve, reject) => {
          rejectSave = reject
        })
    )

    await act(async () => root.render(<Probe />))

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Delete me while the save is pending',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    expect(saveSession).toHaveBeenCalledOnce()

    await act(async () => {
      useSessionStore.getState().deleteSession('session-1')
      rejectSave?.(new Error('Session was deleted'))
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'changes saved'
    )
  })

  it.each([
    [new DesktopRuntimeDisconnectedError(), false],
    [new DesktopRuntimeDisconnectedError(), true],
    [
      Object.assign(new Error('Committed result could not be read'), {
        code: 'payload-write-unconfirmed'
      }),
      false
    ]
  ] as const)(
    'checks a late lost acknowledgement (%s) with diagnostics unavailable=%s',
    async (failure, diagnosticsUnavailable) => {
      if (diagnosticsUnavailable)
        reportRendererFailure.mockImplementation(() => {
          throw new Error('diagnostics unavailable')
        })
      const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
      loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
      let resolveRead!: (session: PersistedChatSession) => void
      window.api.sessions.loadOne = vi.fn(
        () =>
          new Promise<PersistedChatSession>((resolve) => {
            resolveRead = resolve
          })
      )
      saveSession.mockRejectedValueOnce(failure)
      await act(async () => root.render(<Probe />))
      await act(async () =>
        useSessionStore.getState().renameSession(original.id, 'Saved but reply lost')
      )
      expect(container.querySelector('div')?.dataset.checking).toBe('true')
      expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
        'changes saved'
      )
      expect(container.querySelector('div')?.dataset.writeTargets).toBe('session:session-1')
      await expect(flushSessionPersistence()).rejects.toThrow()
      const pendingSend = flushSessionPersistence(
        `session:${original.id}`,
        new AbortController().signal
      )
      const settled = Promise.allSettled([pendingSend])
      await act(async () =>
        resolveRead({ ...original, title: 'Saved but reply lost', revision: 2 })
      )
      expect((await settled)[0].status).toBe('fulfilled')
      expect(container.querySelector('div')?.dataset.checking).toBe('false')
      expect(container.querySelector('div')?.dataset.writeTargets).toBe('')
      await expect(flushSessionPersistence()).resolves.toBeUndefined()
      expect(saveSession).toHaveBeenCalledOnce()
      const notices = reportRendererFailure.mock.calls
        .map(([report]) => report.sessionWrite)
        .filter((write) => write?.recovery?.event === 'notice-changed')
      expect(notices.map((write) => write.recovery.notice)).toEqual(['checking', 'hidden'])
      expect(notices.every((write) => write.sessionId === original.id)).toBe(true)
    }
  )

  it.each([false, true])(
    'retries compact preferences only when their field remains safe (conflict: %s)',
    async (conflict) => {
      const original = createPersistedSession({
        revision: undefined,
        runtimeTranscriptOwner: 'main',
        title: 'Original'
      })
      const latest = {
        ...original,
        revision: 4,
        pinned: true,
        title: conflict ? 'Remote edit' : 'Original'
      }
      loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
      window.api.sessions.loadOne = vi.fn(async () => latest)
      saveSession.mockRejectedValueOnce(new DesktopRuntimeDisconnectedError())
      await act(async () => root.render(<Probe />))
      await act(async () => useSessionStore.getState().renameSession(original.id, 'Local edit'))
      await act(async () =>
        useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch: ++recoveryEpoch })
      )
      await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' }))
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
      )
      if (conflict) {
        expect(saveSession).toHaveBeenCalledTimes(1)
        await expect(flushSessionPersistence()).rejects.toThrow()
      } else {
        expect(saveSession.mock.calls.at(-1)?.[0]).toMatchObject({
          title: 'Local edit',
          pinned: true
        })
        expect(saveSession.mock.calls.at(-1)?.[1]).toMatchObject({ expectedRevision: 4 })
        await expect(flushSessionPersistence()).resolves.toBeUndefined()
      }
    }
  )

  it('unblocks the next send when confirmation arrives after the waiting send timed out', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    const read = Promise.withResolvers<PersistedChatSession>()
    const target = `session:${original.id}`
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    window.api.sessions.loadOne = vi.fn(() => read.promise)
    saveSession.mockRejectedValueOnce(new DesktopRuntimeDisconnectedError())
    await act(async () => root.render(<Probe />))
    await act(async () => useSessionStore.getState().renameSession(original.id, 'Confirmed'))
    expect(container.querySelector('div')?.dataset.checking).toBe('true')
    vi.useFakeTimers()
    try {
      const pending = flushSessionPersistence(target, new AbortController().signal)
      const settled = Promise.allSettled([pending])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect((await settled)[0].status).toBe('rejected')
      expect(container.querySelector('div')?.dataset.checking).toBe('false')
      expect(container.querySelector('div')?.dataset.writeTargets).toBe(target)
    } finally {
      vi.useRealTimers()
    }
    await act(async () => read.resolve({ ...original, title: 'Confirmed', revision: 2 }))
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('')
    await expect(
      flushSessionPersistence(target, new AbortController().signal)
    ).resolves.toBeUndefined()
    expect(saveSession).toHaveBeenCalledOnce()
  })

  it('avoids a forced snapshot when authority already confirms a retained retry', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    const latest = { ...original, title: 'Local edit', pinned: true, revision: 3 }
    window.api.sessions.loadOne = vi.fn(async () => latest)
    saveSession.mockRejectedValueOnce(
      Object.assign(new Error('Capacity busy'), { code: 'payload-capacity-busy' })
    )
    await act(async () => root.render(<Probe />))
    await act(async () => useSessionStore.getState().renameSession(original.id, 'Local edit'))
    expect(window.api.sessions.loadOne).not.toHaveBeenCalled()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(window.api.sessions.loadOne).toHaveBeenCalled()
    expect(saveSession).toHaveBeenCalledOnce()
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('preserves a newer local edit when a storage retry is acknowledged', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    window.api.sessions.loadOne = vi.fn(async () => original)
    saveSession.mockRejectedValueOnce(new DesktopRuntimeWriteNotSubmittedError())
    await act(async () => root.render(<Probe />))
    await act(async () => useSessionStore.getState().renameSession(original.id, 'First title'))
    const acknowledgment = Promise.withResolvers<PersistedChatSession>()
    saveSession.mockImplementationOnce(() => acknowledgment.promise)
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(saveSession).toHaveBeenCalledTimes(2)
    await act(async () => useSessionStore.getState().renameSession(original.id, 'Latest title'))
    await act(async () =>
      acknowledgment.resolve({ ...original, title: 'First title', revision: 2 })
    )
    expect(useSessionStore.getState().sessions[0].title).toBe('Latest title')
    await expect(flushSessionPersistence(`session:${original.id}`)).rejects.toThrow()
  })

  it('retains a not-submitted preference across reconnect and retries only on user action', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    window.api.sessions.loadOne = vi.fn(async () => original)
    saveSession.mockRejectedValueOnce(new DesktopRuntimeWriteNotSubmittedError())
    await act(async () => root.render(<Probe />))
    await act(async () =>
      useSessionStore.getState().renameSession(original.id, 'Retained local title')
    )
    await act(async () =>
      useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch: ++recoveryEpoch })
    )
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'reconciling' }))
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' }))
    expect(useSessionStore.getState().sessions[0].title).toBe('Retained local title')
    expect(saveSession).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'could not be confirmed as saved'
    )
    await expect(flushSessionPersistence()).rejects.toThrow()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(saveSession.mock.calls.at(-1)?.[0].title).toBe('Retained local title')
    expect(saveSession.mock.calls.at(-1)?.[1]).toMatchObject({
      expectedRevision: 1,
      conflictRebaseFields: ['title']
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Retained local title')
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
    expect(reportRendererFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionWrite: expect.objectContaining({
          sessionId: original.id,
          recovery: expect.objectContaining({ event: 'retry-started', expectedRevision: 1 })
        })
      })
    )
    expect(reportRendererFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionWrite: expect.objectContaining({
          sessionId: original.id,
          recovery: expect.objectContaining({ event: 'resolved', reason: 'save-acknowledged' })
        })
      })
    )
  })

  it.each(['full', 'metadata'] as const)(
    'retries every coalesced preference after a not-submitted %s save',
    async (mode) => {
      let authority = createPersistedSession({
        number: 1,
        revision: 1,
        runtimeTranscriptOwner: 'main',
        title: 'Original',
        pinned: false
      })
      const other = createPersistedSession({ id: 'other-session', number: 2 })
      if (mode === 'metadata') installHistory([other, authority])
      else loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [authority] })
      window.api.sessions.loadOne = vi.fn(async ({ sessionId }) =>
        structuredClone(sessionId === authority.id ? authority : other)
      )
      saveSession.mockImplementation(async (submitted, options) => {
        const next = { ...authority, revision: (authority.revision ?? 0) + 1 }
        for (const field of options?.conflictRebaseFields ?? []) {
          Object.assign(next, { [field]: submitted[field] })
        }
        authority = next
        return structuredClone(authority)
      })
      saveSession.mockRejectedValueOnce(new DesktopRuntimeWriteNotSubmittedError())
      await act(async () => root.render(<Probe />))
      const current = (): ChatSession =>
        useSessionStore.getState().sessions.find(({ id }) => id === authority.id)!
      expect(current().contentLoaded === false).toBe(mode === 'metadata')

      await act(async () => {
        useSessionStore.getState().togglePinned(authority.id)
        useSessionStore.getState().renameSession(authority.id, 'Renamed')
      })
      expect(saveSession).toHaveBeenCalledOnce()
      expect(saveSession.mock.calls[0][1]?.conflictRebaseFields).toEqual(['pinned', 'title'])
      await expect(flushSessionPersistence()).rejects.toThrow()
      expect(authority).toMatchObject({ title: 'Original', pinned: false })
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="dismiss-write-warning"]')!.click()
      )
      expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
        'changes saved'
      )
      expect(container.querySelector('div')?.dataset.persistenceBlocked).toBe(authority.id)
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="review-writes"]')!.click()
      )
      expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
        'could not be confirmed as saved'
      )
      expect(saveSession).toHaveBeenCalledOnce()

      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
      )

      expect(authority).toMatchObject({ title: 'Renamed', pinned: true })
      expect(current()).toMatchObject({
        title: 'Renamed',
        pinned: true
      })
      expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
        'changes saved'
      )
      await expect(flushSessionPersistence()).resolves.toBeUndefined()
    }
  )

  it('keeps the Session pending if the backend epoch changes while checking a manual retry', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    const load = vi.fn(async () => original)
    window.api.sessions.loadOne = load
    saveSession.mockRejectedValueOnce(new DesktopRuntimeWriteNotSubmittedError())
    await act(async () => root.render(<Probe />))
    await act(async () => useSessionStore.getState().renameSession(original.id, 'Keep local title'))
    const confirmation = Promise.withResolvers<PersistedChatSession>()
    load.mockImplementationOnce(() => confirmation.promise)
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-first"]')!.click()
    )
    await act(async () => {
      useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: ++recoveryEpoch })
      confirmation.resolve(original)
    })
    expect(saveSession).toHaveBeenCalledOnce()
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('session:session-1')
  })

  it('retries an independent terminal failure alongside retained local changes', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    window.api.sessions.loadOne = vi.fn(async ({ sessionId }) =>
      sessionId === original.id ? original : undefined
    )
    const event: AcpRuntimeEvent = {
      id: 'terminal-failure',
      timestamp: 1,
      kind: 'error',
      level: 'error',
      sessionId: 'other',
      promptMessageId: 'prompt-other',
      terminalCommitFailure: 'storage',
      terminalScope: {
        projectId: 'project-a',
        executionId: 'other-execution',
        startedAt: 1,
        agentFrameId: 'frame',
        messageBranchId: 'branch',
        runtimeSegmentId: 'segment'
      }
    }
    const list = vi.fn().mockResolvedValue([event])
    const retryTerminal = vi.fn(async () => {
      list.mockResolvedValue([])
    })
    window.api.sessions.listRuntimeTerminalFailures = list
    window.api.sessions.retryRuntimeTerminalCommit = retryTerminal
    saveSession.mockRejectedValueOnce(new DesktopRuntimeWriteNotSubmittedError())
    await act(async () => root.render(<Probe />))
    await act(async () =>
      useSessionStore.getState().renameSession(original.id, 'Retained local title')
    )
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-first"]')!.click()
    )
    expect(retryTerminal).not.toHaveBeenCalled()
    expect(saveSession.mock.calls.at(-1)?.[0].title).toBe('Retained local title')
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(retryTerminal).toHaveBeenCalledExactlyOnceWith({
      projectId: 'project-a',
      sessionId: 'other',
      promptMessageId: 'prompt-other',
      executionId: 'other-execution'
    })
    expect(saveSession.mock.calls.at(-1)?.[0].title).toBe('Retained local title')
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('keeps a failed write visible when reloading the saved catalog fails', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    loadAll.mockReset().mockResolvedValueOnce({ ...emptyLoadResult(), sessions: [original] })
    saveSession.mockRejectedValueOnce(new Error('disk full'))
    await act(async () => root.render(<Probe />))
    await act(async () => useSessionStore.getState().renameSession(original.id, 'Unsaved title'))
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'could not save'
    )
    loadAll.mockRejectedValueOnce(new Error('catalog unavailable'))

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
    )

    expect(container.querySelector('[data-testid="load-error"]')?.textContent).not.toBe(
      'sessions available'
    )
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'could not save'
    )
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('session:session-1')
    await expect(flushSessionPersistence()).rejects.toThrow()
  })

  it.each(['save', 'external'] as const)(
    'keeps %s size-limit failures blocked while rechecking the catalog',
    async (source) => {
      const original = createPersistedSession({
        id: source === 'save' ? 'session-1' : 'session-plan',
        revision: 1,
        runtimeTranscriptOwner: 'main'
      })
      loadAll.mockReset().mockResolvedValueOnce({ ...emptyLoadResult(), sessions: [original] })
      saveSession.mockRejectedValueOnce(
        Object.assign(new Error('Session exceeds the persistence limit.'), {
          code: 'session-size-limit'
        })
      )
      await act(async () => root.render(<Probe />))
      await act(async () => {
        if (source === 'save')
          useSessionStore.getState().renameSession(original.id, 'Unsaved title')
        else
          container
            .querySelector<HTMLButtonElement>('[data-testid="report-plan-size-limit"]')!
            .click()
      })
      let rejectReload!: (error: Error) => void
      loadAll.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectReload = reject
          })
      )

      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
      )

      expect(container.querySelector('div')?.dataset.persistenceBlocked).toBe(original.id)
      expect(container.querySelector('div')?.dataset.writeRetryable).toBe('false')
      expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
        'exceeded the 256 MiB storage limit'
      )
      await act(async () => rejectReload(new Error('catalog unavailable')))
      expect(container.querySelector('div')?.dataset.persistenceBlocked).toBe(original.id)
      expect(container.querySelector('div')?.dataset.writeRetryable).toBe('false')
      if (source === 'save') await expect(flushSessionPersistence()).rejects.toThrow()
    }
  )

  it('settles an incomplete reconnect read while keeping storage recovery and write gates active', async () => {
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    await act(async () => root.render(<Probe />))
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    const epoch = ++recoveryEpoch
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch }))
    loadAll.mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: false,
        isProjectDeletionRecoveryComplete: false,
        warnings: [],
        failure: 'startup-reconciliation-failed'
      }
    })
    const reconciled = vi.fn()
    void waitForDesktopSessionRecovery(epoch).then(reconciled)
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'reconciling' }))
    expect(reconciled).toHaveBeenCalledOnce()
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' }))
    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.loading).toBe('false')
    expect(container.querySelector('div')?.dataset.deletionReady).toBe('false')
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(
      'storage recovery could not finish'
    )
    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-2',
        content: 'Must not save',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
    })
    expect(saveSession).not.toHaveBeenCalled()
    expect(saveManifest).not.toHaveBeenCalled()
    loadAll.mockResolvedValue(emptyLoadResult())
    await act(async () =>
      (container.querySelector('[data-testid="retry-load"]') as HTMLButtonElement).click()
    )
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toBe(
      'sessions available'
    )
  })

  it.each(['payload-capacity-busy', 'payload-write-unconfirmed'])(
    'retries a command without a receipt only after proven non-submission (%s)',
    async (code) => {
      const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
      const command = {
        kind: 'select-branch',
        id: 'select-latest',
        timestamp: 2,
        branchId: 'branch-2',
        previousBranchId: 'branch-1'
      } as const
      loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
      window.api.sessions.loadOne = vi.fn(async () => original)
      saveSession.mockRejectedValueOnce(Object.assign(new Error('Transfer failed'), { code }))
      await act(async () => root.render(<Probe />))
      await act(async () => {
        await expect(
          saveSessionInOrder(original, undefined, undefined, {
            conversationCommands: [command]
          })
        ).rejects.toMatchObject({ code })
      })
      saveSession.mockResolvedValueOnce({
        ...original,
        revision: 2,
        runtimeConversationCommandIds: [command.id]
      })
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
      )
      if (code === 'payload-capacity-busy') {
        expect(saveSession).toHaveBeenCalledTimes(2)
        expect(saveSession.mock.lastCall?.[1]?.conversationCommands).toEqual([command])
        await expect(flushSessionPersistence(`session:${original.id}`)).resolves.toBeUndefined()
      } else {
        expect(saveSession).toHaveBeenCalledOnce()
        await expect(flushSessionPersistence(`session:${original.id}`)).rejects.toThrow()
      }
    }
  )

  it('rolls back a refused preparation replayed by storage retry before a new prompt can prepare', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    const prepare = {
      kind: 'prepare-prompt',
      id: 'prepare-refused',
      timestamp: 2,
      promptMessageId: 'refused',
      mode: 'new'
    } as const
    let durable = original
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    window.api.sessions.loadOne = vi.fn(async () => durable)
    saveSession.mockRejectedValueOnce(
      Object.assign(new Error('Capacity busy'), { code: 'payload-capacity-busy' })
    )
    saveSession.mockImplementation(async (_session, options) => {
      const command = options?.conversationCommands?.[0]
      if (command?.kind === 'prepare-prompt') {
        if (durable.promptPreparation) throw new Error('Session already has a preparation')
        durable = {
          ...durable,
          revision: (durable.revision ?? 0) + 1,
          promptPreparation: {
            id: command.id,
            projectId: original.projectId,
            sessionId: original.id,
            promptMessageId: command.promptMessageId,
            preparedAt: command.timestamp,
            mode: command.mode,
            previousState: { status: 'idle' },
            expectedState: { status: 'idle' }
          }
        }
      } else if (
        command?.kind === 'rollback-prompt' &&
        command.preparationId === durable.promptPreparation?.id
      ) {
        durable = {
          ...durable,
          revision: (durable.revision ?? 0) + 1,
          promptPreparation: undefined
        }
      }
      if (command)
        durable = {
          ...durable,
          runtimeConversationCommandIds: [
            ...(durable.runtimeConversationCommandIds ?? []),
            command.id
          ]
        }
      return durable
    })
    await act(async () => root.render(<Probe />))
    await act(async () => {
      await expect(
        saveSessionInOrder(original, undefined, undefined, { conversationCommands: [prepare] })
      ).rejects.toMatchObject({ code: 'payload-capacity-busy' })
    })
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(durable.promptPreparation).toBeUndefined()
    await expect(flushSessionPersistence(`session:${original.id}`)).resolves.toBeUndefined()
    await act(async () => {
      const next = { ...prepare, id: 'prepare-next', promptMessageId: 'next' }
      await expect(
        saveSessionInOrder(durable, undefined, undefined, { conversationCommands: [next] })
      ).resolves.toMatchObject({ promptPreparation: { id: next.id } })
    })
  })

  it('retains a confirmed unadmitted preparation through reconnect for exact storage retry', async () => {
    const original = createPersistedSession({ revision: 1, runtimeTranscriptOwner: 'main' })
    const prepare = {
      kind: 'prepare-prompt',
      id: 'prepare-disconnected',
      timestamp: 2,
      promptMessageId: 'draft',
      mode: 'new'
    } as const
    const durable: PersistedChatSession = {
      ...original,
      revision: 2,
      promptPreparation: {
        id: prepare.id,
        projectId: original.projectId,
        sessionId: original.id,
        promptMessageId: prepare.promptMessageId,
        preparedAt: prepare.timestamp,
        mode: prepare.mode,
        previousState: { status: 'idle' },
        expectedState: { status: 'idle' }
      },
      runtimeConversationCommandIds: [prepare.id]
    }
    const started = Promise.withResolvers<void>()
    const acknowledgment = Promise.withResolvers<PersistedChatSession>()
    loadAll.mockReset().mockResolvedValue({ ...emptyLoadResult(), sessions: [original] })
    window.api.sessions.loadOne = vi.fn(async () => durable)
    saveSession.mockImplementationOnce(() => {
      started.resolve()
      return acknowledgment.promise
    })
    await act(async () => root.render(<Probe />))
    await act(async () => {
      const pending = saveSessionInOrder(original, undefined, undefined, {
        conversationCommands: [prepare]
      })
      await started.promise
      useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch: ++recoveryEpoch })
      acknowledgment.reject(new DesktopRuntimeDisconnectedError())
      await expect(pending).rejects.toMatchObject({ code: 'desktop-runtime-disconnected' })
    })
    loadAll.mockResolvedValue({ ...emptyLoadResult(), sessions: [durable] })
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'reconciling' }))
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' }))
    expect(saveSession).toHaveBeenCalledOnce()
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('session:session-1')
    expect(container.querySelector('div')?.dataset.checking).toBe('false')
    expect(reportRendererFailure.mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            sessionWrite: expect.objectContaining({
              recovery: expect.objectContaining({ reason: 'prompt-rollback-required' })
            })
          })
        ]
      ])
    )
    saveSession.mockImplementationOnce(async (_, options) => ({
      ...durable,
      revision: 3,
      promptPreparation: undefined,
      runtimeConversationCommandIds: [prepare.id, options.conversationCommands[0].id]
    }))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 2 }), {
      conversationCommands: [
        expect.objectContaining({ kind: 'rollback-prompt', preparationId: prepare.id })
      ]
    })
    expect(container.querySelector('div')?.dataset.writeTargets).toBe('')
    await expect(flushSessionPersistence()).resolves.toBeUndefined()
  })

  it('acknowledges reconnect reads while retaining a failed manifest write for explicit retry', async () => {
    loadAll
      .mockReset()
      .mockResolvedValueOnce({
        ...emptyLoadResult(),
        diagnostics: { isComplete: false, warnings: [] }
      })
      .mockResolvedValue(emptyLoadResult())
    saveManifest
      .mockRejectedValueOnce(new Error('manifest disk full'))
      .mockRejectedValueOnce(new Error('manifest still full'))
      .mockResolvedValue(undefined)
    await act(async () => root.render(<Probe />))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
    )
    expect(saveManifest).toHaveBeenCalledOnce()
    expect(container.querySelector('div')?.dataset.ready).toBe('false')

    for (let recovery = 0; recovery < 2; recovery++) {
      const epoch = ++recoveryEpoch
      await act(async () =>
        useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch })
      )
      const acknowledged = vi.fn()
      void waitForDesktopSessionRecovery(epoch).then(acknowledged)
      await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'reconciling' }))
      expect(acknowledged).toHaveBeenCalledOnce()
      expect(container.querySelector('div')?.dataset.loading).toBe('false')
      await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' }))
      expect(container.querySelector('div')?.dataset.ready).toBe('false')
    }

    // A storage reload after transport recovery must not erase the outstanding write notice.
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
    )
    expect(saveManifest).toHaveBeenCalledOnce()
    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'could not save'
    )
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(saveManifest).toHaveBeenCalledTimes(2)
    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'could not save'
    )
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')!.click()
    )
    expect(saveManifest).toHaveBeenCalledTimes(3)
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'changes saved'
    )
    expect(saveSession).not.toHaveBeenCalled()
    expect(reconcilePendingArtifactsApi).not.toHaveBeenCalled()
  })

  it('keeps persistence blocked when the durable Session scan is incomplete', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: false,
        isProjectDeletionRecoveryComplete: true,
        warnings: [
          {
            kind: 'unreadable',
            projectId: 'project-a',
            fileName: 'session-1.json',
            recovered: false
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.hydrated).toBe('true')
    expect(container.querySelector('div')?.dataset.deletionReady).toBe('true')
    expect(container.querySelector('div')?.dataset.catalogRecovery).toBe('repairable')
    expect(container.querySelector('div')?.dataset.catalogRecoveryReason).toBe('session-scan')
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(
      'could not be read'
    )

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-2',
        content: 'Must not save against a partial scan',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    expect(saveSession).not.toHaveBeenCalled()
  })

  it('projects an unsupported Session version without starting persistence', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: false,
        isProjectDeletionRecoveryComplete: true,
        warnings: [
          {
            kind: 'unsupported-version',
            projectId: 'project-a',
            fileName: 'future.json',
            recovered: false
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.catalogRecovery).toBe('unsupported-version')

    await act(async () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-2',
        content: 'Must not overwrite future Session authority',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await Promise.resolve()
    })
    expect(saveSession).not.toHaveBeenCalled()
  })

  it.each([
    { kind: 'unreadable', recovery: 'repairable' },
    { kind: 'unsupported-version', recovery: 'unsupported-version' }
  ] as const)(
    'retains the loaded snapshot and $recovery guidance across failed list retries',
    async ({ kind, recovery }) => {
      const persisted = createPersistedSession({ number: 1 })
      installHistory([persisted])
      const list = vi.mocked(window.api.sessions.list!)
      const complete = await list()
      let rejectPending: (error: Error) => void = () => {}
      const pending = new Promise<typeof complete>((_resolve, reject) => {
        rejectPending = reject
      })
      list
        .mockReset()
        .mockResolvedValueOnce({
          ...complete,
          diagnostics: {
            isComplete: false,
            isProjectDeletionRecoveryComplete: true,
            warnings: [{ kind, projectId: 'project-a', fileName: 'other.json', recovered: false }]
          }
        })
        .mockReturnValueOnce(pending)
        .mockRejectedValue(new Error('EACCES'))
      await act(async () => root.render(<Probe />))
      act(() => useSessionStore.getState().selectSession(persisted.id))
      const snapshot = useSessionStore.getState().sessions
      const retry = async (): Promise<void> => {
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
        )
      }
      const expectReadOnlySnapshot = (): void => {
        expect(container.querySelector('div')?.dataset.hydrated).toBe('true')
        expect(container.querySelector('div')?.dataset.ready).toBe('false')
        expect(container.querySelector('div')?.dataset.catalogComplete).toBe('false')
        expect(container.querySelector('div')?.dataset.deletionReady).toBe('false')
        expect(container.querySelector('div')?.dataset.catalogRecovery).toBe(recovery)
        expect(useSessionStore.getState().sessions).toBe(snapshot)
        expect(useSessionStore.getState().selectedSessionId).toBe(persisted.id)
        expect(saveSession).not.toHaveBeenCalled()
        expect(saveManifest).not.toHaveBeenCalled()
        expect(window.api.sessions.deleteSession).not.toHaveBeenCalled()
      }
      await retry()
      expect(container.querySelector('div')?.dataset.loading).toBe('true')
      expectReadOnlySnapshot()
      await act(async () => rejectPending(new Error('EACCES')))
      expectReadOnlySnapshot()
      for (let attempt = 0; attempt < 2; attempt++) {
        await retry()
        expectReadOnlySnapshot()
      }
      expect(list).toHaveBeenCalledTimes(4)
      expect(container.querySelector('div')?.dataset.loading).toBe('false')
      expect(container.querySelector('[data-testid="load-error"]')?.textContent).not.toBe(
        'sessions available'
      )

      list.mockResolvedValueOnce(complete)
      await retry()
      expect(container.querySelector('div')?.dataset.hydrated).toBe('true')
      expect(container.querySelector('div')?.dataset.ready).toBe('true')
      expect(container.querySelector('div')?.dataset.catalogRecovery).toBe('ready')
      expect(container.querySelector('div')?.dataset.deletionReady).toBe('true')
      expect(useSessionStore.getState().selectedSessionId).toBe(persisted.id)
    }
  )

  it('preserves a live session selection when retrying a partial recovery', async () => {
    const manifestSession = createPersistedSession({ id: 'manifest-session' })
    const selectedSession = createPersistedSession({
      id: 'selected-session',
      projectId: 'project-b',
      cwd: '/workspace/project-b',
      updatedAt: 2
    })
    const sessions = [manifestSession, selectedSession]
    const manifest = {
      version: SESSION_MANIFEST_VERSION,
      lastSessionId: manifestSession.id
    }
    loadAll
      .mockReset()
      .mockResolvedValueOnce({
        sessions,
        manifest,
        diagnostics: { isComplete: false, warnings: [] }
      })
      .mockResolvedValueOnce({ sessions, manifest })
    let finishManifestSave: (() => void) | undefined
    const manifestSave = new Promise<void>((resolve) => {
      finishManifestSave = resolve
    })
    saveManifest.mockReturnValueOnce(manifestSave)

    await act(async () => root.render(<Probe />))

    expect(useSessionStore.getState().selectedSessionId).toBe(manifestSession.id)
    act(() => useSessionStore.getState().selectSession(selectedSession.id))

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')?.click()
      await Promise.resolve()
    })

    expect(useSessionStore.getState().selectedSessionId).toBe(selectedSession.id)
    expect(saveManifest).toHaveBeenCalledOnce()
    expect(saveManifest).toHaveBeenCalledWith({
      lastSessionId: selectedSession.id
    })
    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.loading).toBe('true')

    await act(async () => {
      finishManifestSave?.()
      await manifestSave
    })

    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('div')?.dataset.loading).toBe('false')
  })

  it.each(['switch', 'clear'] as const)(
    'preserves a user selection %s while the retry is pending',
    async (navigation) => {
      const first = createPersistedSession({ number: 1 })
      const second = createPersistedSession({ id: 'session-2', number: 2 })
      installHistory([first, second])
      const list = vi.mocked(window.api.sessions.list!)
      const complete = await list()
      let finish: (result: typeof complete) => void = () => {}
      const pending = new Promise<typeof complete>((resolve) => {
        finish = resolve
      })
      list
        .mockReset()
        .mockResolvedValueOnce({
          ...complete,
          diagnostics: { isComplete: false, warnings: [] }
        })
        .mockReturnValueOnce(pending)
      await act(async () => root.render(<Probe />))
      act(() => useSessionStore.getState().selectSession(first.id))
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
      )
      act(() => {
        if (navigation === 'switch') useSessionStore.getState().selectSession(second.id)
        else useSessionStore.getState().clearSelection()
      })
      await act(async () => finish(complete))
      const expectedId = navigation === 'switch' ? second.id : undefined
      expect(useSessionStore.getState().selectedSessionId).toBe(expectedId)
      expect(saveManifest).toHaveBeenCalledWith({ lastSessionId: expectedId })
      expect(container.querySelector('div')?.dataset.ready).toBe('true')
    }
  )

  it('preserves an explicitly empty selection when retrying a partial recovery', async () => {
    const manifestSession = createPersistedSession({ id: 'manifest-session' })
    const result = {
      sessions: [manifestSession],
      manifest: {
        version: SESSION_MANIFEST_VERSION,
        lastSessionId: manifestSession.id
      }
    }
    loadAll
      .mockReset()
      .mockResolvedValueOnce({
        ...result,
        diagnostics: { isComplete: false, warnings: [] }
      })
      .mockResolvedValueOnce(result)

    await act(async () => root.render(<Probe />))

    act(() => useSessionStore.getState().clearSelection())
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')?.click()
    )

    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
    expect(saveManifest).toHaveBeenCalledOnce()
    expect(saveManifest).toHaveBeenCalledWith({ lastSessionId: undefined })
  })

  it('keeps persistence blocked until a failed retry manifest write succeeds', async () => {
    const pendingArtifactPath =
      '/data/artifacts/project-a/manifest-session/.pending/run-1/chart.png'
    const manifestSession = createPersistedSession({
      id: 'manifest-session',
      messages: [
        {
          id: 'message-1',
          role: 'agent',
          content: 'Recovered output',
          status: 'complete',
          eventIds: [],
          artifactIds: ['artifact-session:run-1:chart.png'],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      artifacts: [
        {
          id: 'artifact-session:run-1:chart.png',
          kind: 'managed-file',
          path: pendingArtifactPath,
          name: 'chart.png',
          mimeType: 'image/png'
        }
      ]
    })
    const result = {
      sessions: [manifestSession],
      manifest: {
        version: SESSION_MANIFEST_VERSION,
        lastSessionId: manifestSession.id
      }
    }
    loadAll
      .mockReset()
      .mockResolvedValueOnce({
        ...result,
        diagnostics: { isComplete: false, warnings: [] }
      })
      .mockResolvedValueOnce(result)
    saveManifest
      .mockRejectedValueOnce(new Error('manifest disk full'))
      .mockResolvedValueOnce(undefined)

    await act(async () => root.render(<Probe />))

    act(() => useSessionStore.getState().clearSelection())
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')?.click()
    )

    expect(saveManifest).toHaveBeenCalledOnce()
    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.loading).toBe('false')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toBe(
      'Open-Science could not save the latest conversation changes. Retry before closing the app.'
    )
    expect(reconcilePendingArtifactsApi).not.toHaveBeenCalled()

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-writes"]')?.click()
    )

    expect(saveManifest).toHaveBeenCalledTimes(2)
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('[data-testid="write-error"]')?.textContent).toContain(
      'changes saved'
    )
    expect(reconcilePendingArtifactsApi).not.toHaveBeenCalled()
  })

  it('keeps persistence blocked when startup storage recovery is incomplete', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: false,
        warnings: [],
        failure: 'startup-reconciliation-failed',
        isProjectDeletionRecoveryComplete: false
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('false')
    expect(container.querySelector('div')?.dataset.deletionReady).toBe('false')
    expect(container.querySelector('div')?.dataset.catalogRecovery).toBe(
      'project-deletion-recovery'
    )
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(
      'storage recovery could not finish'
    )
  })

  it('loads healthy conversations while warning about quarantined corrupt files', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: true,
        warnings: [
          {
            kind: 'corrupt',
            projectId: 'project-a',
            fileName: 'broken.json',
            recovered: true
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('div')?.dataset.catalogComplete).toBe('false')
    expect(container.querySelector('div')?.dataset.catalogRecovery).toBe('damaged-authority')
    expect(container.querySelector('[data-testid="load-warning"]')?.textContent).toContain(
      'damaged and moved aside'
    )
  })

  it('dismisses a recovery warning without blocking healthy conversations', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: true,
        warnings: [
          {
            kind: 'corrupt',
            projectId: 'project-a',
            fileName: 'broken.json',
            recovered: true
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('[data-testid="load-warning"]')?.textContent).toContain(
      'damaged and moved aside'
    )
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="dismiss-load-warning"]')?.click()
    })
    expect(container.querySelector('[data-testid="load-warning"]')?.textContent).toBe(
      'no load warnings'
    )
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
  })

  it('loads conversations after corrupt selection data is isolated', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: true,
        warnings: [
          {
            kind: 'manifest-corrupt',
            fileName: 'manifest.json',
            recovered: true
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('[data-testid="load-warning"]')?.textContent).toContain(
      'Conversation selection data was damaged and moved aside'
    )
  })

  it('keeps conversations writable when selection data is unreadable', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: true,
        warnings: [
          {
            kind: 'manifest-unreadable',
            fileName: 'manifest.json',
            recovered: false
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('div')?.dataset.catalogComplete).toBe('true')
    expect(container.querySelector('[data-testid="load-warning"]')?.textContent).toContain(
      'Conversation selection data could not be read, so no conversation was selected'
    )
  })

  it('does not claim damaged selection data was moved when quarantine failed', async () => {
    loadAll.mockReset().mockResolvedValue({
      ...emptyLoadResult(),
      diagnostics: {
        isComplete: true,
        warnings: [
          {
            kind: 'manifest-corrupt',
            fileName: 'manifest.json',
            recovered: false
          }
        ]
      }
    })

    await act(async () => root.render(<Probe />))

    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(container.querySelector('[data-testid="load-warning"]')?.textContent).toContain(
      'Conversation selection data was damaged and could not be moved aside'
    )
  })

  it('loads the selected transcript when navigation changes during loadOne', async () => {
    const first = createPersistedSession({ number: 1 })
    const second = createPersistedSession({
      id: 'session-2',
      number: 2,
      messages: [
        {
          id: 'm2',
          role: 'user',
          content: 'Retain visible history',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    const loadOne = installHistory([first, second])
    const list = vi.mocked(window.api.sessions.list!)
    const complete = await list()
    list
      .mockReset()
      .mockResolvedValueOnce({ ...complete, diagnostics: { isComplete: false, warnings: [] } })
      .mockResolvedValue(complete)
    let release: (session: PersistedChatSession) => void = () => {}
    loadOne.mockImplementationOnce(
      () =>
        new Promise<PersistedChatSession>((resolve) => {
          release = resolve
        })
    )
    await act(async () => root.render(<Probe />))
    act(() => useSessionStore.getState().selectSession(first.id))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')!.click()
    )
    expect(loadOne).toHaveBeenCalledWith({
      projectId: first.projectId,
      sessionId: first.id,
      reportReadFailure: true
    })
    act(() => useSessionStore.getState().selectSession(second.id))
    await act(async () => release(first))
    expect(useSessionStore.getState().selectedSessionId).toBe(second.id)
    expect(container.querySelector('div')?.dataset.ready).toBe('true')
    expect(
      useSessionStore.getState().sessions.find((s) => s.id === second.id)?.contentLoaded
    ).not.toBe(false)
    expect(
      useSessionStore.getState().sessions.find((s) => s.id === second.id)?.messages[0]?.content
    ).toBe('Retain visible history')
    expect(loadOne).toHaveBeenCalledTimes(2)
    expect(saveSession).not.toHaveBeenCalled()
    expect(saveManifest).toHaveBeenCalledWith({ lastSessionId: second.id })
  })

  it('keeps a newer lazy-load error when an older request settles after retry', async () => {
    const session = createPersistedSession({ number: 1 })
    const summary: SessionSummary = {
      number: 1,
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      status: session.status,
      presentedStatus: session.status,
      pinned: false,
      revision: 0,
      activeMessageCount: 0,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      needsStartupRecovery: false
    }
    let resolveOldRequest: (value: PersistedChatSession) => void = () => undefined
    const oldRequest = new Promise<PersistedChatSession>((resolve) => {
      resolveOldRequest = resolve
    })
    loadAll.mockReset().mockResolvedValue(emptyLoadResult())
    window.api.sessions.list = vi.fn().mockResolvedValue({
      sessions: [summary],
      manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: session.id },
      diagnostics: emptyLoadResult().diagnostics
    })
    const loadOne = vi.fn(({ sessionId }: { sessionId: string }) => {
      expect(sessionId).toBe(session.id)
      return loadOne.mock.calls.length === 1
        ? oldRequest
        : Promise.reject({ code: 'response-too-large', message: 'private diagnostic' })
    })
    window.api.sessions.loadOne = loadOne

    await act(async () => root.render(<Probe />))
    await act(async () => {
      useSessionStore.getState().selectSession(session.id)
      await Promise.resolve()
    })
    expect(loadOne).toHaveBeenCalledOnce()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="retry-load"]')?.click()
    })
    await vi.waitFor(() => expect(loadOne).toHaveBeenCalledTimes(3))
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="load-error"]')?.textContent).toBe(
        'sessions available'
      )
    )
    expect(container.querySelector('div')?.dataset.sessionLoadErrors).toContain(
      `${session.projectId}\\u0000${session.id}`
    )

    expect(container.querySelector('div')?.dataset.sessionLoadErrors).toContain(
      'The requested conversation history exceeds the transfer limit.'
    )

    await act(async () => resolveOldRequest(session))

    expect(container.querySelector('div')?.dataset.sessionLoadErrors).toContain(
      `${session.projectId}\\u0000${session.id}`
    )
  })
})
