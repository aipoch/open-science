// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CompletionHandoffLifecycleEvent,
  SpecialistListItem
} from '../../../../shared/specialist'
import {
  SessionSizeLimitError,
  type PersistedChatSession,
  type SessionDeletionResult
} from '../../../../shared/session-persistence'
import { createLinearConversationGraph } from '../../../../shared/conversation-graph'
import { useArchiveUndoStore } from '@/stores/archive-undo-store'
import {
  createInitialSessionState,
  useSessionStore,
  type ChatSession
} from '@/stores/session-store'
import { useWorkspaceSessionController } from './workspace-session-controller'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = (overrides: Partial<ChatSession> = {}): ChatSession => ({
  id: 'session-a',
  projectId: 'project-a',
  title: 'Original title',
  cwd: 'workspace',
  status: 'idle',
  messages: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides
})

const sessionWithRunningChild = (): ChatSession => {
  const rootPrompt = {
    id: 'root-prompt',
    role: 'user' as const,
    content: 'Delegate this work',
    status: 'complete' as const,
    eventIds: [],
    createdAt: 1,
    updatedAt: 1
  }
  const graph = createLinearConversationGraph({
    sessionId: 'session-a',
    messages: [rootPrompt],
    createdAt: 1,
    updatedAt: 1
  })
  graph.frames.push({
    id: 'child-frame',
    parentFrameId: graph.rootFrameId,
    originMessageId: rootPrompt.id,
    originBindingState: 'validated',
    kind: 'delegate',
    status: 'running',
    activeBranchId: 'child-branch',
    createdAt: 2
  })
  graph.branches.push({
    id: 'child-branch',
    agentFrameId: 'child-frame',
    createdAt: 2,
    updatedAt: 2
  })
  return session({
    messages: [rootPrompt],
    conversationGraph: graph,
    runtimeContext: {
      version: 1,
      revision: 1,
      delegatedWork: {
        records: [
          {
            agentFrameId: 'child-frame',
            attempts: [
              {
                id: 'child-attempt',
                status: 'running',
                resolvedAgent: { kind: 'main' },
                runtimeSegmentIds: [],
                startedAt: 2
              }
            ]
          }
        ]
      }
    }
  })
}

const sessionWithPendingDelegatedQuestion = (): ChatSession => {
  const pending = sessionWithRunningChild()
  const graph = pending.conversationGraph
  const delegatedWork = pending.runtimeContext?.delegatedWork
  const child = graph?.frames.find(({ id }) => id === 'child-frame')
  const root = graph?.frames.find(({ id }) => id === graph.rootFrameId)
  const attempt = delegatedWork?.records[0]?.attempts[0]
  if (!graph || !delegatedWork || !child || !root || !attempt) {
    throw new Error('Invalid delegated Session fixture')
  }

  Object.assign(child, { status: 'completed', delegateName: 'Researcher' })
  Object.assign(attempt, { status: 'completed', endedAt: 3 })
  Object.assign(delegatedWork, {
    questionRequests: [
      {
        requestId: 'question-1',
        canonicalDigest: 'a'.repeat(64),
        sourceFrameId: child.id,
        sourceAttemptId: attempt.id,
        sourceRuntimeSegmentId: 'runtime-1',
        sourceMessageBranchId: child.activeBranchId,
        rootOriginMessageId: 'root-prompt',
        rootBranchId: root.activeBranchId,
        sourceName: 'Researcher',
        questions: [{ question: 'Choose a source' }],
        askedAt: 3,
        status: 'pending',
        draftAnswers: [],
        draftQuestionIndex: 0
      }
    ]
  })
  return pending
}

const specialist = (id: string, name: string): Extract<SpecialistListItem, { kind: 'custom' }> =>
  ({ kind: 'custom', id, name, enabled: true }) as Extract<SpecialistListItem, { kind: 'custom' }>

const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

type Options = Parameters<typeof useWorkspaceSessionController>[0]
type ControllerHook = {
  result: { current: ReturnType<typeof useWorkspaceSessionController> }
  rerender: (next: ChatSession) => void
  unmount: () => void
}

const renderController = (overrides: Partial<Options> = {}): ControllerHook => {
  let activeSession = overrides.activeSession ?? session()
  const container = document.createElement('div')
  const root = createRoot(container)
  const result = {
    current: undefined as unknown as ReturnType<typeof useWorkspaceSessionController>
  }
  const defaults: Options = {
    activeSession,
    selectedSessionId: activeSession.id,
    isPersistenceHydrated: true,
    isPersistenceReady: true,
    canDeleteConversations: true,
    specialistCatalogLoaded: true,
    specialistItems: [],
    loadSpecialists: vi.fn().mockResolvedValue(undefined),
    promptInFlightSessionIds: [],
    sendPreparationInFlightSessionIds: [],
    saveAsSkillInFlightSessionIds: [],
    hasUnfinishedTransfers: vi.fn(() => false),
    beginSessionDeletion: vi.fn(() => true),
    settleSessionDeletion: vi.fn(),
    deleteSession: vi.fn().mockResolvedValue({ status: 'deleted', runtimeDetached: true })
  }
  const Harness = (): null => {
    result.current = useWorkspaceSessionController({
      ...defaults,
      ...overrides,
      activeSession
    })
    return null
  }
  const render = (): void => act(() => root.render(createElement(Harness)))
  render()
  return {
    result,
    rerender: (next: ChatSession): void => {
      activeSession = next
      render()
    },
    unmount: (): void => act(() => root.unmount())
  }
}

const mounted: Array<ReturnType<typeof renderController>> = []
const originalApi = window.api
const originalSessionArchive = useSessionStore.getState().updateSessionArchive

beforeEach(() => {
  window.api = {} as Window['api']
  useSessionStore.setState(createInitialSessionState())
  useArchiveUndoStore.setState({ notices: [], restoringKey: undefined })
})

afterEach(() => {
  for (const hook of mounted.splice(0)) hook.unmount()
  window.api = originalApi
})

describe('workspace session controller', () => {
  it.each(['deleted', 'disabled'] as const)(
    'blocks sending after the catalog reflects a %s bound Specialist',
    (operation) => {
      const active = session({ specialistId: 'literature' })
      const profile = specialist('literature', 'LITERATURE_EXPERT')
      const items = [profile]
      const hook = renderController({ activeSession: active, specialistItems: items })
      mounted.push(hook)
      expect(hook.result.current.view.specialist.sendAvailable).toBe(true)
      if (operation === 'deleted') items.splice(0)
      else profile.enabled = false
      hook.rerender(active)
      expect(hook.result.current.view.specialist.unavailable).toBe(true)
      expect(hook.result.current.view.specialist.sendAvailable).toBe(false)
    }
  )

  it('does not treat a newer saved binding as the applied target of an older handoff', async () => {
    const active = session({ specialistId: 'specialist-c', specialistBindingPending: true })
    const saved = specialist('specialist-c', 'Specialist C')
    let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = {
      specialist: {
        resolveSessionSpecialist: vi.fn().mockResolvedValue({ kind: 'bound', profile: saved }),
        onHandoffLifecycleEvent: vi.fn((listener) => {
          handoffListener = listener
          return () => undefined
        })
      }
    } as unknown as Window['api']
    const hook = renderController({ activeSession: active, specialistItems: [saved] })
    mounted.push(hook)
    await act(async () => {
      handoffListener?.({
        id: 'handoff-b',
        sessionId: active.id,
        sequence: 2,
        observedAt: 2,
        phase: 'continued',
        target: 'Specialist B',
        provenance: { originatingTurnId: 'turn-b', attachmentIds: [], artifactIds: [] }
      })
      await Promise.resolve()
    })
    hook.rerender(useSessionStore.getState().sessions[0])
    expect(useSessionStore.getState().sessions[0].specialistBindingPending).toBe(true)
    expect(hook.result.current.view.specialist.reconfigureError?.committed).toBe(true)
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: 'specialist-c'
    })
  })

  it('continued event retains choice made during continuation', async () => {
    const active = session({ specialistId: 'specialist-a', status: 'running' })
    const applied = specialist('specialist-b', 'Specialist B')
    let pendingListener:
      ((pending: { sessionId: string; targetName: string | null }) => void) | undefined
    let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = {
      specialist: {
        resolveSessionSpecialist: vi.fn().mockResolvedValue({ kind: 'bound', profile: applied }),
        onPendingSwitch: vi.fn((listener) => {
          pendingListener = listener
          return () => undefined
        }),
        onHandoffLifecycleEvent: vi.fn((listener) => {
          handoffListener = listener
          return () => undefined
        })
      }
    } as unknown as Window['api']
    const hook = renderController({ activeSession: active, specialistItems: [applied] })
    mounted.push(hook)
    const handoff = {
      id: 'handoff-1',
      sessionId: active.id,
      sequence: 1,
      observedAt: 1,
      target: applied.name,
      provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
    }
    act(() => pendingListener?.({ sessionId: active.id, targetName: applied.name }))
    await act(async () => {
      handoffListener?.({ ...handoff, phase: 'continuation-start' })
      await Promise.resolve()
    })
    hook.rerender(useSessionStore.getState().sessions[0])
    act(() => hook.result.current.actions.selectSpecialist('specialist-c'))
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: 'specialist-c'
    })
    await act(async () => {
      handoffListener?.({ ...handoff, sequence: 2, observedAt: 2, phase: 'continued' })
      await Promise.resolve()
    })
    hook.rerender(useSessionStore.getState().sessions[0])
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: 'specialist-c'
    })
  })

  it.each([
    ['pending-switch', 'local'],
    ['pending-switch', 'broadcast'],
    ['awaiting-approval', 'local'],
    ['awaiting-approval', 'main'],
    ['awaiting-approval', 'broadcast'],
    ['switching', 'local'],
    ['switching', 'broadcast'],
    ['reconfiguring', 'local'],
    ['reconfiguring', 'broadcast']
  ] as const)(
    'retains newer %s / %s intent before the first continuation',
    async (phase, source) => {
      const active = session({ specialistId: 'specialist-a', status: 'running' })
      const applied = specialist('specialist-b', 'Specialist B')
      const newer = specialist('specialist-c', 'Specialist C')
      let pendingListener:
        ((pending: { sessionId: string; targetName: string | null }) => void) | undefined
      let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
      useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
      window.api = {
        specialist: {
          resolveSessionSpecialist: vi.fn().mockResolvedValue({ kind: 'bound', profile: applied }),
          onPendingSwitch: vi.fn((listener) => {
            pendingListener = listener
            return () => undefined
          }),
          onHandoffLifecycleEvent: vi.fn((listener) => {
            handoffListener = listener
            return () => undefined
          })
        }
      } as unknown as Window['api']
      const hook = renderController({ activeSession: active, specialistItems: [applied, newer] })
      mounted.push(hook)
      const handoff = {
        id: 'handoff-1',
        sessionId: active.id,
        sequence: 1,
        observedAt: 1,
        target: applied.name,
        provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
      }
      act(() => {
        if (phase === 'pending-switch') {
          pendingListener?.({ sessionId: active.id, targetName: applied.name })
        } else handoffListener?.({ ...handoff, phase })
      })
      const selectedId = source === 'main' ? undefined : newer.id
      act(() => {
        if (source === 'broadcast')
          pendingListener?.({ sessionId: active.id, targetName: newer.name })
        else hook.result.current.actions.selectSpecialist(selectedId)
      })
      const remainingPhases: CompletionHandoffLifecycleEvent['phase'][] = [
        ...(phase === 'awaiting-approval' ? (['switching', 'reconfiguring'] as const) : []),
        'continuation-start',
        'continued'
      ]
      for (const [index, nextPhase] of remainingPhases.entries()) {
        await act(async () => {
          handoffListener?.({
            ...handoff,
            phase: nextPhase,
            sequence: index + 2,
            observedAt: index + 2
          })
          await Promise.resolve()
        })
        hook.rerender(useSessionStore.getState().sessions[0])
        expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
          hasPendingSwitch: true,
          pendingSpecialistId: selectedId
        })
        expect(hook.result.current.view.specialist.historyId).toBe(selectedId)
      }
    }
  )

  it.each([
    ['continuation-start', 'local'],
    ['continuation-start', 'broadcast'],
    ['continued', 'local'],
    ['continued', 'broadcast']
  ] as const)('%s must retain newer %s intent', async (phase, intentSource) => {
    const active = session({ specialistId: 'specialist-a', status: 'running' })
    const applied = specialist('specialist-b', 'Specialist B')
    const newer = specialist('specialist-c', 'Specialist C')
    const resolution = deferred<{ kind: 'bound'; profile: SpecialistListItem }>()
    let pendingListener:
      ((pending: { sessionId: string; targetName: string | null }) => void) | undefined
    let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = {
      specialist: {
        resolveSessionSpecialist: vi.fn().mockReturnValue(resolution.promise),
        onPendingSwitch: vi.fn((listener) => {
          pendingListener = listener
          return () => undefined
        }),
        onHandoffLifecycleEvent: vi.fn((listener) => {
          handoffListener = listener
          return () => undefined
        })
      }
    } as unknown as Window['api']
    const hook = renderController({ activeSession: active, specialistItems: [applied, newer] })
    mounted.push(hook)
    act(() => pendingListener?.({ sessionId: active.id, targetName: applied.name }))
    act(() =>
      handoffListener?.({
        id: 'handoff-1',
        sessionId: active.id,
        sequence: 1,
        observedAt: 1,
        phase,
        target: applied.name,
        provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
      })
    )
    act(() => {
      if (intentSource === 'local') hook.result.current.actions.selectSpecialist(newer.id)
      else pendingListener?.({ sessionId: active.id, targetName: newer.name })
    })
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: newer.id
    })
    await act(async () => {
      resolution.resolve({ kind: 'bound', profile: applied })
      await resolution.promise
    })
    hook.rerender(useSessionStore.getState().sessions[0])
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: newer.id
    })
  })

  it.each(['local', 'broadcast'])(
    'ignores handoff history loaded after newer %s intent',
    async (source) => {
      const active = session({ specialistId: 'specialist-a', status: 'running' })
      const target = specialist('specialist-c', 'Specialist C')
      const history = deferred<CompletionHandoffLifecycleEvent[]>()
      let pendingListener:
        ((pending: { sessionId: string; targetName: string | null }) => void) | undefined
      const resolver = vi
        .fn()
        .mockResolvedValue({ kind: 'bound', profile: specialist('specialist-b', 'Specialist B') })
      useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
      window.api = {
        specialist: {
          getHandoffEvents: vi.fn(() => history.promise),
          resolveSessionSpecialist: resolver,
          onPendingSwitch: vi.fn((listener) => {
            pendingListener = listener
            return () => undefined
          })
        }
      } as unknown as Window['api']
      const hook = renderController({ activeSession: active, specialistItems: [target] })
      mounted.push(hook)
      act(() => {
        if (source === 'local') hook.result.current.actions.selectSpecialist(target.id)
        else pendingListener?.({ sessionId: active.id, targetName: target.name })
      })
      await act(async () => {
        history.resolve([
          {
            id: 'old-handoff',
            sessionId: active.id,
            sequence: 1,
            observedAt: 1,
            phase: 'continued',
            target: 'Specialist B',
            provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
          }
        ])
        await history.promise
      })
      hook.rerender(useSessionStore.getState().sessions[0])
      expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
        hasPendingSwitch: true,
        pendingSpecialistId: target.id
      })
      expect(resolver).not.toHaveBeenCalled()
    }
  )

  it('loads an unopened Session before opening Edit session', async () => {
    const summary = session({ contentLoaded: false, activeMessageCount: 1 })
    const persisted: PersistedChatSession = {
      id: summary.id,
      projectId: summary.projectId,
      revision: 3,
      title: summary.title,
      description: 'Durable description',
      cwd: summary.cwd,
      status: summary.status,
      messages: [],
      createdAt: summary.createdAt,
      updatedAt: 2
    }
    const loadOne = vi.fn().mockResolvedValue(persisted)
    window.api = { sessions: { loadOne } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [summary], selectedSessionId: summary.id })
    const hook = renderController({ activeSession: summary })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.openEdit(summary)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadOne).toHaveBeenCalledWith({ projectId: 'project-a', sessionId: 'session-a' })
    expect(hook.result.current.view.dialogs.edit).toMatchObject({
      titleDraft: 'Original title',
      descriptionDraft: 'Durable description',
      isSaving: false
    })
  })

  it('keeps the latest Edit-session intent when an older lazy load finishes last', async () => {
    const first = session({ id: 'session-a', contentLoaded: false })
    const second = session({ id: 'session-b', title: 'Second title', contentLoaded: false })
    const firstLoad = deferred<PersistedChatSession | undefined>()
    const secondLoad = deferred<PersistedChatSession | undefined>()
    const loadOne = vi.fn(({ sessionId }: { sessionId: string }) =>
      sessionId === first.id ? firstLoad.promise : secondLoad.promise
    )
    window.api = { sessions: { loadOne } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [first, second], selectedSessionId: first.id })
    const hook = renderController({ activeSession: first })
    mounted.push(hook)

    act(() => {
      hook.result.current.actions.openEdit(first)
      hook.result.current.actions.openEdit(second)
    })
    await act(async () => {
      secondLoad.resolve({ ...second, revision: 1, messages: [] })
      await secondLoad.promise
    })
    await act(async () => {
      firstLoad.resolve({ ...first, revision: 1, messages: [] })
      await firstLoad.promise
    })

    expect(hook.result.current.view.dialogs.edit?.session.id).toBe(second.id)
  })

  it('submits title and description through the dedicated edit command and applies its authority', async () => {
    const active = session({ revision: 2, description: 'Before' })
    const edited: PersistedChatSession = {
      ...active,
      title: 'After',
      description: '',
      sessionDetailsSource: 'manual',
      revision: 3,
      updatedAt: 3
    }
    const editDetails = vi.fn().mockResolvedValue(edited)
    window.api = { sessions: { editDetails } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    act(() => {
      hook.result.current.actions.openEdit(active)
      hook.result.current.actions.changeEditTitleDraft('  After  ')
      hook.result.current.actions.changeEditDescriptionDraft('')
    })
    act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(editDetails).toHaveBeenCalledWith({
      projectId: active.projectId,
      sessionId: active.id,
      expectedTitle: 'Original title',
      expectedDescription: 'Before',
      title: '  After  ',
      description: ''
    })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'After',
      description: '',
      sessionDetailsSource: 'manual',
      revision: 3
    })
    expect(hook.result.current.view.dialogs.edit).toBeNull()
  })

  it('reports Edit session size failures through the Session recovery owner', async () => {
    const active = session()
    const onSessionSizeLimit = vi.fn()
    window.api = {
      sessions: { editDetails: vi.fn().mockRejectedValue(new SessionSizeLimitError()) }
    } as unknown as Window['api']
    const hook = renderController({ activeSession: active, onSessionSizeLimit })
    mounted.push(hook)

    act(() => hook.result.current.actions.openEdit(active))
    act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onSessionSizeLimit).toHaveBeenCalledWith(active.id)
  })

  it('does not close a newly opened Edit dialog when the previous save succeeds', async () => {
    const first = session({ id: 'session-a', title: 'First' })
    const second = session({ id: 'session-b', title: 'Second' })
    const firstSave = deferred<PersistedChatSession>()
    window.api = {
      sessions: { editDetails: vi.fn().mockReturnValue(firstSave.promise) }
    } as unknown as Window['api']
    useSessionStore.setState({ sessions: [first, second], selectedSessionId: first.id })
    const hook = renderController({ activeSession: first })
    mounted.push(hook)

    act(() => hook.result.current.actions.openEdit(first))
    act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))
    act(() => hook.result.current.actions.openEdit(second))

    await act(async () => {
      firstSave.resolve({ ...first, revision: 2 })
      await firstSave.promise
    })

    expect(hook.result.current.view.dialogs.edit).toMatchObject({
      session: { id: second.id },
      titleDraft: second.title,
      isSaving: false
    })
  })

  it.each([
    [
      Object.assign(new Error('Session details changed elsewhere.'), {
        code: 'session-details-conflict'
      }),
      "This session's title or description changed in another window. Your changes were not saved. Close and reopen the editor to review the latest details."
    ],
    [new Error('disk failure'), 'Could not save session details.']
  ])('keeps Edit session open with a visible save error', async (failure, expectedMessage) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const active = session({ description: 'Original description' })
    const editDetails = vi.fn().mockRejectedValue(failure)
    window.api = { sessions: { editDetails } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    try {
      act(() => hook.result.current.actions.openEdit(active))
      act(() => hook.result.current.actions.changeEditTitleDraft('Unsaved title'))
      act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(hook.result.current.view.dialogs.edit).toMatchObject({
        titleDraft: 'Unsaved title',
        descriptionDraft: 'Original description',
        isSaving: false,
        error: expectedMessage
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('does not clear a new Edit save state when the previous save fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const first = session({ id: 'session-a', title: 'First' })
    const second = session({ id: 'session-b', title: 'Second' })
    const firstSave = deferred<PersistedChatSession>()
    const secondSave = deferred<PersistedChatSession>()
    window.api = {
      sessions: {
        editDetails: vi
          .fn()
          .mockReturnValueOnce(firstSave.promise)
          .mockReturnValueOnce(secondSave.promise)
      }
    } as unknown as Window['api']
    useSessionStore.setState({ sessions: [first, second], selectedSessionId: first.id })
    const hook = renderController({ activeSession: first })
    mounted.push(hook)

    act(() => hook.result.current.actions.openEdit(first))
    act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))
    act(() => hook.result.current.actions.openEdit(second))
    act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))

    try {
      await act(async () => {
        firstSave.reject(new Error('first save failed'))
        await firstSave.promise.catch(() => undefined)
      })

      expect(hook.result.current.view.dialogs.edit).toMatchObject({
        session: { id: second.id },
        isSaving: true
      })
    } finally {
      await act(async () => {
        secondSave.resolve({ ...second, revision: 2 })
        await secondSave.promise
        await Promise.resolve()
      })
      warn.mockRestore()
    }
  })

  it('renames a Session title inline through the session-details mutation', async () => {
    const active = session({ description: 'Keep me' })
    const edited: PersistedChatSession = {
      ...active,
      title: 'Renamed inline',
      description: 'Keep me',
      sessionDetailsSource: 'manual',
      revision: 2,
      updatedAt: 2
    }
    const rename = vi.fn().mockResolvedValue({
      id: edited.id,
      projectId: edited.projectId,
      title: edited.title,
      description: edited.description,
      pinned: false,
      revision: edited.revision,
      updatedAt: edited.updatedAt
    })
    const editDetails = vi.fn()
    window.api = { sessions: { editDetails, rename } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    await act(async () => {
      await hook.result.current.actions.renameTitle(active, '  Renamed inline  ')
    })

    expect(rename).toHaveBeenCalledWith({
      projectId: active.projectId,
      sessionId: active.id,
      expectedTitle: 'Original title',
      title: 'Renamed inline'
    })
    expect(editDetails).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Renamed inline',
      sessionDetailsSource: 'manual'
    })
    // A metadata receipt does not acknowledge the loaded transcript revision.
    expect(useSessionStore.getState().sessions[0].revision).toBe(active.revision)
  })

  it.each(['inline rename', 'Edit dialog'] as const)(
    'does not restore a deleted Session when an earlier %s receipt arrives',
    async (entry) => {
      const active = session({ revision: 2, description: 'Keep me' })
      const receipt = deferred<PersistedChatSession>()
      const editDetails = vi.fn().mockReturnValue(receipt.promise)
      window.api = { sessions: { editDetails, rename: editDetails } } as unknown as Window['api']
      useSessionStore.getState().hydrateSessions([active])
      const hook = renderController({ activeSession: active })
      mounted.push(hook)
      let rename: Promise<boolean> | undefined
      if (entry === 'inline rename') {
        act(() => {
          rename = hook.result.current.actions.renameTitle(active, 'Renamed')
        })
      } else {
        act(() => hook.result.current.actions.openEdit(active))
        act(() => hook.result.current.actions.changeEditTitleDraft('Renamed'))
        act(() => hook.result.current.actions.confirmEdit({ preventDefault: vi.fn() } as never))
      }
      expect(editDetails).toHaveBeenCalledOnce()
      // Another client's deletion notification uses this same public store action.
      act(() => useSessionStore.getState().deleteSession(active.id))
      expect(useSessionStore.getState().sessions).toEqual([])
      await act(async () => {
        receipt.resolve({ ...active, title: 'Renamed', revision: 3, updatedAt: 3 })
        await receipt.promise
        await rename
      })
      expect(useSessionStore.getState().sessions).toEqual([])
      expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
    }
  )

  it('ignores blank or unchanged inline rename titles', () => {
    const active = session()
    const editDetails = vi.fn()
    window.api = { sessions: { editDetails, rename: editDetails } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    act(() => {
      void hook.result.current.actions.renameTitle(active, '   ')
      void hook.result.current.actions.renameTitle(active, 'Original title')
    })

    expect(editDetails).not.toHaveBeenCalled()
  })

  it('renames an unopened Session without loading its transcript', async () => {
    const summary = session({ contentLoaded: false, activeMessageCount: 1 })
    const latestSummary = { ...summary, title: 'Title updated in another window' }
    const persisted: PersistedChatSession = {
      id: summary.id,
      projectId: summary.projectId,
      title: 'Title updated in another window',
      description: 'Durable description',
      cwd: summary.cwd,
      status: summary.status,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Rename me',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt
    }
    const loadOne = vi.fn().mockResolvedValue(persisted)
    const rename = vi.fn().mockResolvedValue({
      id: persisted.id,
      projectId: persisted.projectId,
      title: 'Renamed',
      description: persisted.description,
      pinned: false,
      revision: 1,
      updatedAt: persisted.updatedAt
    })
    const editDetails = vi.fn()
    window.api = {
      sessions: { loadOne, editDetails, rename }
    } as unknown as Window['api']
    useSessionStore.setState({ sessions: [latestSummary], selectedSessionId: summary.id })
    const hook = renderController({ activeSession: latestSummary })
    mounted.push(hook)

    await act(async () => {
      await hook.result.current.actions.renameTitle(latestSummary, 'Renamed', summary.title)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadOne).not.toHaveBeenCalled()
    expect(rename).toHaveBeenCalledWith({
      projectId: 'project-a',
      sessionId: 'session-a',
      expectedTitle: 'Original title',
      title: 'Renamed'
    })
    expect(editDetails).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      contentLoaded: false,
      messages: []
    })
  })

  it('retains an unopened Session when a title-only rename fails', async () => {
    const summary = session({ contentLoaded: false, activeMessageCount: 1 })
    const loadOne = vi.fn()
    const rename = vi.fn().mockRejectedValue(new Error('save failure'))
    window.api = { sessions: { loadOne, rename } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [summary], selectedSessionId: summary.id })
    const hook = renderController({ activeSession: summary })
    mounted.push(hook)
    await act(async () => {
      await expect(hook.result.current.actions.renameTitle(summary, 'Renamed')).rejects.toThrow(
        'save failure'
      )
    })
    expect(loadOne).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toBe(summary)
  })

  it('loads an unopened Session before opening conversation export', async () => {
    const summary = session({ contentLoaded: false, activeMessageCount: 1 })
    const persisted: PersistedChatSession = {
      id: summary.id,
      projectId: summary.projectId,
      title: summary.title,
      cwd: summary.cwd,
      status: summary.status,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Export me',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt
    }
    const loadOne = vi.fn().mockResolvedValue(persisted)
    window.api = { sessions: { loadOne } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [summary], selectedSessionId: summary.id })
    const hook = renderController({ activeSession: summary })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.openExportConversation(summary)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadOne).toHaveBeenCalledWith({
      projectId: summary.projectId,
      sessionId: summary.id
    })
    expect(hook.result.current.view.dialogs.exportConversation?.messages).toHaveLength(1)
    expect(useSessionStore.getState().sessions[0]?.contentLoaded).not.toBe(false)
  })

  it('does not resurrect a deleted Session when export hydration finishes', async () => {
    const summary = session({ contentLoaded: false, activeMessageCount: 1 })
    const persisted: PersistedChatSession = {
      id: summary.id,
      projectId: summary.projectId,
      title: summary.title,
      cwd: summary.cwd,
      status: summary.status,
      messages: [],
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt
    }
    const load = deferred<PersistedChatSession | undefined>()
    const loadOne = vi.fn(() => load.promise)
    window.api = { sessions: { loadOne } } as unknown as Window['api']
    useSessionStore.setState({ sessions: [summary], selectedSessionId: summary.id })
    const hook = renderController({ activeSession: summary })
    mounted.push(hook)

    act(() => hook.result.current.actions.openExportConversation(summary))
    expect(loadOne).toHaveBeenCalledOnce()

    await act(async () => {
      useSessionStore.getState().deleteSession(summary.id)
      load.resolve(persisted)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(useSessionStore.getState().sessions).toEqual([])
    expect(hook.result.current.view.dialogs.exportConversation).toBeNull()
  })

  it('does not open conversation export after its lazy-load intent is closed', async () => {
    const summary = session({ contentLoaded: false, activeMessageCount: 1 })
    const load = deferred<PersistedChatSession | undefined>()
    window.api = {
      sessions: { loadOne: vi.fn().mockReturnValue(load.promise) }
    } as unknown as Window['api']
    useSessionStore.setState({ sessions: [summary], selectedSessionId: summary.id })
    const hook = renderController({ activeSession: summary })
    mounted.push(hook)

    act(() => {
      hook.result.current.actions.openExportConversation(summary)
      hook.result.current.actions.closeExportConversation()
    })
    await act(async () => {
      load.resolve({ ...summary, revision: 1, messages: [] })
      await load.promise
    })

    expect(hook.result.current.view.dialogs.exportConversation).toBeNull()
  })

  it('localizes an unopened Session export load failure', async () => {
    const summary = session({ contentLoaded: false })
    window.api = {
      sessions: { loadOne: vi.fn().mockRejectedValue(new Error('private path leaked')) }
    } as unknown as Window['api']
    const hook = renderController({ activeSession: summary })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.openExportConversation(summary)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(hook.result.current.view.exportError).toBe('Could not load this session for export.')
  })

  it('preserves an own pending Main value when capturing a branch intent', () => {
    const active = session({ status: 'running', specialistId: 'specialist-a' })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    act(() => hook.result.current.actions.selectSpecialist(undefined))

    expect(hook.result.current.lifecycle.captureSendIntent(true)).toEqual({
      draftSpecialistId: null,
      hasPendingSwitch: false,
      pendingSpecialistId: undefined
    })
    expect(hook.result.current.view.specialist.hasPendingSwitch).toBe(true)
  })

  it('exposes Specialist send admission while the active catalog is unresolved', () => {
    const active = session({ specialistId: 'specialist-a' })
    const hook = renderController({
      activeSession: active,
      specialistCatalogLoaded: false,
      specialistItems: []
    })
    mounted.push(hook)

    expect(hook.result.current.view.specialist.sendAvailable).toBe(false)
    expect(hook.result.current.lifecycle.canStartSend()).toBe(false)
  })

  it('checks Specialist readiness for an inactive Session', () => {
    const active = session()
    const inactive = session({ id: 'session-b', specialistId: 'specialist-b' })
    useSessionStore.setState({ sessions: [active, inactive], selectedSessionId: active.id })
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B')]
    })
    mounted.push(hook)

    expect(hook.result.current.lifecycle.canStartSend(inactive.id)).toBe(true)
  })

  it('blocks sends until active and background Session content is loaded', () => {
    const active = session({ contentLoaded: false })
    const inactive = session({ id: 'session-b', contentLoaded: false })
    useSessionStore.setState({ sessions: [active, inactive], selectedSessionId: active.id })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    expect(hook.result.current.lifecycle.canStartSend()).toBe(false)
    expect(hook.result.current.lifecycle.canStartSend(inactive.id)).toBe(false)
  })

  it('keeps a stale archive rejected until a new user action uses refreshed authority', async () => {
    const active = session({ revision: 3 })
    const refreshed = { ...active, revision: 4 }
    const archived = { ...refreshed, revision: 5, archivedAt: 2 }
    const updateArchive = vi
      .fn()
      .mockRejectedValueOnce(new Error('Session revision conflict: expected 3, actual 4.'))
      .mockResolvedValueOnce(archived)
    window.api = {
      sessions: { updateArchive, loadOne: vi.fn().mockResolvedValue(refreshed) }
    } as unknown as Window['api']
    const enqueueSession = vi.fn()
    const clearSelection = vi.fn()
    useArchiveUndoStore.setState({ enqueueSession })
    useSessionStore.setState({
      sessions: [active],
      selectedSessionId: active.id,
      updateSessionArchive: originalSessionArchive,
      clearSelection
    })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)
    await act(async () => hook.result.current.actions.archive(active))
    expect(updateArchive).toHaveBeenCalledOnce()
    expect(updateArchive).toHaveBeenLastCalledWith({
      projectId: active.projectId,
      sessionId: active.id,
      archived: true,
      expectedRevision: 3
    })
    expect(hook.result.current.view.exportError).toContain('Session revision conflict:')
    expect(enqueueSession).not.toHaveBeenCalled()
    expect(clearSelection).not.toHaveBeenCalled()
    const current = useSessionStore.getState().sessions[0]
    expect(current.revision).toBe(4)
    expect(current.archivedAt).toBeUndefined()
    hook.rerender(current)
    await act(async () => hook.result.current.actions.archive(current))
    expect(updateArchive).toHaveBeenCalledTimes(2)
    expect(updateArchive).toHaveBeenLastCalledWith({
      projectId: active.projectId,
      sessionId: active.id,
      archived: true,
      expectedRevision: 4
    })
    expect(enqueueSession).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 5, archivedAt: 2 })
    )
    expect(clearSelection).toHaveBeenCalledOnce()
    expect(hook.result.current.view.exportError).toBeNull()
  })

  it('archives durably before enqueueing undo and clearing the active selection', async () => {
    const active = session()
    const order: string[] = []
    const updateSessionArchive = vi.fn().mockImplementation(async () => {
      order.push('archive')
      return { ...active, archivedAt: 2 }
    })
    const clearSelection = vi.fn(() => order.push('clear'))
    const enqueueSession = vi.fn(() => order.push('undo'))
    useSessionStore.setState({
      sessions: [active],
      selectedSessionId: active.id,
      updateSessionArchive,
      clearSelection
    })
    useArchiveUndoStore.setState({ enqueueSession })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.archive(active)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(order).toEqual(['archive', 'undo', 'clear'])
    expect(hook.result.current.lifecycle.canArchive(active)).toBe(true)
  })

  it('reports archive size failures through the Session recovery owner', async () => {
    const active = session()
    const onSessionSizeLimit = vi.fn()
    useSessionStore.setState({
      sessions: [active],
      selectedSessionId: active.id,
      updateSessionArchive: vi.fn().mockRejectedValue(new SessionSizeLimitError())
    })
    const hook = renderController({ activeSession: active, onSessionSizeLimit })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.archive(active)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onSessionSizeLimit).toHaveBeenCalledWith(active.id)
  })

  it('does not archive while context compaction owns the Session', () => {
    const active = session()
    const updateSessionArchive = vi.fn()
    useSessionStore.setState({
      sessions: [active],
      selectedSessionId: active.id,
      updateSessionArchive
    })
    useSessionStore.getState().beginCompaction(active.id)
    const compacting = useSessionStore.getState().sessions[0]
    const hook = renderController({ activeSession: compacting })
    mounted.push(hook)

    expect(hook.result.current.lifecycle.canArchive(compacting)).toBe(false)
    act(() => hook.result.current.actions.archive(compacting))
    expect(updateSessionArchive).not.toHaveBeenCalled()
  })

  it('does not archive an idle Session while a current child Attempt is running on any branch', () => {
    const active = sessionWithRunningChild()
    const graph = active.conversationGraph
    if (!graph) throw new Error('expected conversation graph')
    const rootFrame = graph.frames.find(({ id }) => id === graph.rootFrameId)
    graph.branches.push({
      id: 'alternate-root-branch',
      agentFrameId: graph.rootFrameId,
      createdAt: 3,
      updatedAt: 3
    })
    if (rootFrame) rootFrame.activeBranchId = 'alternate-root-branch'
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    expect(hook.result.current.lifecycle.canArchive(active)).toBe(false)
  })

  it('does not archive an idle Session while a delegated question awaits an answer', () => {
    const active = sessionWithPendingDelegatedQuestion()
    const updateSessionArchive = vi.fn()
    useSessionStore.setState({ sessions: [active], updateSessionArchive })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)

    expect(hook.result.current.lifecycle.canArchive(active)).toBe(false)
    act(() => hook.result.current.actions.archive(active))
    expect(updateSessionArchive).not.toHaveBeenCalled()
  })

  it('does not archive while Save as skill owns prompt admission', () => {
    const active = session()
    const updateSessionArchive = vi.fn()
    useSessionStore.setState({ sessions: [active], updateSessionArchive })
    const hook = renderController({
      activeSession: active,
      saveAsSkillInFlightSessionIds: [active.id]
    })
    mounted.push(hook)

    expect(hook.result.current.lifecycle.canArchive(active)).toBe(false)
    act(() => hook.result.current.actions.archive(active))
    expect(updateSessionArchive).not.toHaveBeenCalled()
  })

  it('fails closed and retains pending identity when the send barrier rejects', async () => {
    const active = session({ status: 'running' })
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const setSessionSpecialist = vi.fn().mockRejectedValue(new Error('switch rejected'))
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-a', 'Specialist A')]
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.selectSpecialist('specialist-a'))
    let ready = true
    await act(async () => {
      ready = await hook.result.current.lifecycle.prepareSpecialistSend(active.id, 'specialist-a')
    })

    expect(ready).toBe(false)
    expect(hook.result.current.lifecycle.captureSendIntent(false).hasPendingSwitch).toBe(true)
    expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
      specialistName: 'Specialist A',
      message: 'switch rejected'
    })
    expect(hook.result.current.view.specialist.barrierInFlight).toBe(false)
  })

  it('exposes feedback when an idle Session Specialist switch rejects', async () => {
    const active = session({ specialistId: 'specialist-a' })
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const setSessionSpecialist = vi
      .fn()
      .mockRejectedValueOnce(new Error('switch rejected'))
      .mockResolvedValueOnce({ status: 'applied' as const, contextReset: false })
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [
        specialist('specialist-a', 'Specialist A'),
        specialist('specialist-b', 'Specialist B')
      ]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })

    expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
      specialistName: 'Specialist B',
      message: 'switch rejected',
      committed: false
    })
    expect(hook.result.current.view.specialist.historyId).toBe('specialist-a')
    expect(hook.result.current.view.specialist.barrierInFlight).toBe(false)

    await act(async () => {
      expect(hook.result.current.actions.retrySpecialistSelection()).toBe(true)
      await Promise.resolve()
    })

    expect(setSessionSpecialist).toHaveBeenCalledTimes(2)
    expect(setSessionSpecialist).toHaveBeenLastCalledWith({
      sessionId: active.id,
      specialistId: 'specialist-b'
    })
    expect(useSessionStore.getState().sessions[0].specialistId).toBe('specialist-b')
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
  })

  it('exposes an idle Session Specialist selection while reconfiguration is in flight', async () => {
    const active = session({ specialistId: 'specialist-a' })
    const switchRequest = deferred<{ status: 'applied'; contextReset: boolean }>()
    const setSessionSpecialist = vi.fn(() => switchRequest.promise)
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [
        specialist('specialist-a', 'Specialist A'),
        specialist('specialist-b', 'Specialist B')
      ]
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.selectSpecialist('specialist-b'))

    expect(setSessionSpecialist).toHaveBeenCalledWith({
      sessionId: active.id,
      specialistId: 'specialist-b'
    })
    expect(hook.result.current.view.specialist.barrierInFlight).toBe(true)
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
    expect(hook.result.current.view.specialist.sendAvailable).toBe(false)
    const visibleSpecialistWhilePending = hook.result.current.view.specialist.historyId

    await act(async () => {
      switchRequest.resolve({ status: 'applied', contextReset: false })
      await switchRequest.promise
    })

    expect(visibleSpecialistWhilePending).toBe('specialist-b')
    expect(useSessionStore.getState().sessions[0].specialistId).toBe('specialist-b')
    expect(hook.result.current.view.specialist.barrierInFlight).toBe(false)
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
  })

  it('does not turn a live pending binding update into a failed Specialist switch', async () => {
    const active = session({ specialistId: 'specialist-a' })
    const switchRequest = deferred<{ status: 'applied'; contextReset: boolean }>()
    const setSessionSpecialist = vi.fn(() => switchRequest.promise)
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B')]
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.selectSpecialist('specialist-b'))
    // Main persists and broadcasts pending before applying the runtime and resolving the request.
    act(() => useSessionStore.getState().setSessionSpecialistId(active.id, 'specialist-b', true))
    hook.rerender(useSessionStore.getState().sessions[0])
    const duringSwitch = { ...hook.result.current.view.specialist }

    act(() => useSessionStore.getState().setSessionSpecialistId(active.id, 'specialist-b'))
    hook.rerender(useSessionStore.getState().sessions[0])
    await act(async () => {
      switchRequest.resolve({ status: 'applied', contextReset: false })
      await switchRequest.promise
    })

    expect(duringSwitch.barrierInFlight).toBe(true)
    expect(duringSwitch.sendAvailable).toBe(false)
    expect(duringSwitch.reconfigureError).toBeNull()
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
    expect(hook.result.current.view.specialist.barrierInFlight).toBe(false)
  })

  it.each(['runtime-application-failed', 'pending-state-clear-failed'] as const)(
    'exposes the %s reason only after the switch request finishes',
    async (reason) => {
      const active = session({ specialistId: 'specialist-a' })
      const switchRequest = deferred<{ status: 'pending'; reason: typeof reason }>()
      const setSessionSpecialist = vi.fn(() => switchRequest.promise)
      useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
      window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
      const hook = renderController({
        activeSession: active,
        specialistItems: [specialist('specialist-b', 'Specialist B')]
      })
      mounted.push(hook)

      act(() => hook.result.current.actions.selectSpecialist('specialist-b'))
      act(() => useSessionStore.getState().setSessionSpecialistId(active.id, 'specialist-b', true))
      hook.rerender(useSessionStore.getState().sessions[0])
      const duringSwitch = { ...hook.result.current.view.specialist }
      await act(async () => {
        switchRequest.resolve({ status: 'pending', reason })
        await switchRequest.promise
      })

      expect(duringSwitch.reconfigureError).toBeNull()
      expect(duringSwitch.barrierInFlight).toBe(true)
      expect(hook.result.current.view.specialist.barrierInFlight).toBe(false)
      expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
        committed: true,
        specialistName: 'Specialist B',
        reason
      })
      expect(hook.result.current.view.specialist.sendAvailable).toBe(false)
    }
  )

  it('retains a concrete failure reason when retrying a restored pending binding', async () => {
    const active = session({ specialistId: 'specialist-b', specialistBindingPending: true })
    const setSessionSpecialist = vi.fn().mockRejectedValue(new Error('connection lost'))
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B')]
    })
    mounted.push(hook)

    await act(async () => {
      expect(
        await hook.result.current.lifecycle.prepareSpecialistSend(active.id, 'specialist-b')
      ).toBe(false)
    })
    expect(hook.result.current.view.specialist.barrierInFlight).toBe(false)
    expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
      committed: true,
      message: 'connection lost'
    })
  })

  it('keeps idle Specialist failures scoped to each Session', async () => {
    const first = session({ specialistId: 'specialist-a' })
    const second = session({ id: 'session-b', specialistId: 'specialist-a' })
    useSessionStore.setState({ sessions: [first, second], selectedSessionId: first.id })
    const setSessionSpecialist = vi
      .fn()
      .mockRejectedValueOnce(new Error('switch rejected'))
      .mockRejectedValueOnce(new Error('other switch rejected'))
      .mockResolvedValue({ status: 'applied' as const, contextReset: false })
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: first,
      specialistItems: [
        specialist('specialist-a', 'Specialist A'),
        specialist('specialist-b', 'Specialist B')
      ]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    hook.rerender(second)
    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    hook.rerender(first)

    expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
      sessionId: first.id,
      message: 'switch rejected'
    })
    await act(async () => {
      expect(hook.result.current.actions.retrySpecialistSelection()).toBe(true)
      await Promise.resolve()
    })
    expect(setSessionSpecialist).toHaveBeenLastCalledWith({
      sessionId: first.id,
      specialistId: 'specialist-b'
    })

    hook.rerender(second)
    expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
      sessionId: second.id,
      message: 'other switch rejected'
    })
    await act(async () => {
      expect(hook.result.current.actions.retrySpecialistSelection()).toBe(true)
      await Promise.resolve()
    })
    expect(setSessionSpecialist).toHaveBeenLastCalledWith({
      sessionId: second.id,
      specialistId: 'specialist-b'
    })
  })

  it('discards an idle Specialist failure after its Session is deleted', async () => {
    const active = session({ specialistId: 'specialist-a' })
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const setSessionSpecialist = vi.fn().mockRejectedValue(new Error('switch rejected'))
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B')]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    act(() => hook.result.current.actions.openDelete(active))
    await act(async () => {
      hook.result.current.actions.confirmDelete()
      await Promise.resolve()
    })
    hook.rerender(session({ id: active.id }))

    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
  })

  it('discards an idle Specialist failure after its Session is archived', async () => {
    const active = session({ specialistId: 'specialist-a' })
    const updateSessionArchive = vi.fn().mockResolvedValue({ ...active, archivedAt: 2 })
    useSessionStore.setState({
      sessions: [active],
      selectedSessionId: active.id,
      updateSessionArchive
    })
    const setSessionSpecialist = vi.fn().mockRejectedValue(new Error('switch rejected'))
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B')]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    await act(async () => {
      hook.result.current.actions.archive(active)
      await Promise.resolve()
    })
    hook.rerender(session({ id: active.id }))

    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
  })

  it('ignores an idle Specialist rejection that arrives after archival', async () => {
    const active = session({ specialistId: 'specialist-a' })
    const updateSessionArchive = vi.fn().mockResolvedValue({ ...active, archivedAt: 2 })
    let rejectSwitch!: (error: Error) => void
    const switchPromise = new Promise<never>((_resolve, reject) => {
      rejectSwitch = reject
    })
    useSessionStore.setState({
      sessions: [active],
      selectedSessionId: active.id,
      updateSessionArchive
    })
    const setSessionSpecialist = vi.fn(() => switchPromise)
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B')]
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.selectSpecialist('specialist-b'))
    await act(async () => {
      hook.result.current.actions.archive(active)
      await Promise.resolve()
    })
    await act(async () => {
      rejectSwitch(new Error('late switch rejection'))
      await switchPromise.catch(() => undefined)
    })
    hook.rerender(session({ id: active.id }))

    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
    expect(hook.result.current.actions.retrySpecialistSelection()).toBe(false)
  })

  it.each(['specialist-b', undefined])(
    'clears restored recovery after durable binding %s is applied',
    (specialistId) => {
      const active = session({ specialistId, specialistBindingPending: true })
      useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
      const hook = renderController({ activeSession: active })
      mounted.push(hook)
      expect(hook.result.current.view.specialist.reconfigureError?.committed).toBe(true)

      act(() => useSessionStore.getState().setSessionSpecialistId(active.id, specialistId))
      hook.rerender(useSessionStore.getState().sessions[0])

      expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
      expect(hook.result.current.lifecycle.captureSendIntent(false).hasPendingSwitch).toBe(false)
    }
  )

  it('preserves a newer local selection when durable recovery finishes', () => {
    const active = session({
      specialistId: 'specialist-b',
      specialistBindingPending: true,
      status: 'running'
    })
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const hook = renderController({ activeSession: active })
    mounted.push(hook)
    act(() => hook.result.current.actions.selectSpecialist('specialist-c'))
    act(() => useSessionStore.getState().setSessionSpecialistId(active.id, 'specialist-b'))
    hook.rerender(useSessionStore.getState().sessions[0])

    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: 'specialist-c'
    })
  })

  it.each([false, true])(
    'clears a broadcast pending switch after its handoff continues (late resolution: %s)',
    async (lateResolution) => {
      const active = session({ specialistId: 'specialist-a', status: 'running' })
      const target = specialist('specialist-b', 'Specialist B')
      const pendingResolution = deferred<{ kind: 'bound'; profile: SpecialistListItem }>()
      const resolver = vi.fn().mockResolvedValue({ kind: 'bound', profile: target })
      if (lateResolution) resolver.mockReturnValueOnce(pendingResolution.promise)
      let pendingListener:
        ((pending: { sessionId: string; targetName: string | null }) => void) | undefined
      let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
      useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
      window.api = {
        specialist: {
          resolveSessionSpecialist: resolver,
          onPendingSwitch: vi.fn((listener) => {
            pendingListener = listener
            return () => undefined
          }),
          onHandoffLifecycleEvent: vi.fn((listener) => {
            handoffListener = listener
            return () => undefined
          })
        }
      } as unknown as Window['api']
      const hook = renderController({
        activeSession: active,
        specialistItems: lateResolution ? [] : [target]
      })
      mounted.push(hook)
      act(() => pendingListener?.({ sessionId: active.id, targetName: 'Specialist B' }))
      if (!lateResolution) expect(hook.result.current.view.specialist.hasPendingSwitch).toBe(true)
      act(() => {
        handoffListener?.({
          id: 'handoff-1',
          sessionId: active.id,
          sequence: 1,
          observedAt: 1,
          phase: 'switching',
          target: 'Specialist B',
          provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
        })
      })
      await act(async () => {
        handoffListener?.({
          id: 'handoff-1',
          sessionId: active.id,
          sequence: 1,
          observedAt: 1,
          phase: 'continued',
          target: 'Specialist B',
          provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
        })
        await Promise.resolve()
      })
      if (lateResolution) {
        await act(async () => {
          pendingResolution.resolve({ kind: 'bound', profile: target })
          await pendingResolution.promise
        })
      }
      hook.rerender(useSessionStore.getState().sessions[0])
      expect(hook.result.current.view.specialist.hasPendingSwitch).toBe(false)
      expect(hook.result.current.lifecycle.captureSendIntent(false).hasPendingSwitch).toBe(false)
    }
  )

  it('discards an idle Specialist failure after an authoritative handoff', async () => {
    const active = session({ specialistId: 'specialist-a' })
    const authoritative = specialist('specialist-c', 'Specialist C')
    let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const setSessionSpecialist = vi.fn().mockRejectedValue(new Error('switch rejected'))
    window.api = {
      specialist: {
        setSessionSpecialist,
        resolveSessionSpecialist: vi.fn().mockResolvedValue({
          kind: 'bound',
          profile: authoritative
        }),
        onHandoffLifecycleEvent: vi.fn((listener) => {
          handoffListener = listener
          return () => undefined
        })
      }
    } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B'), authoritative]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    await act(async () => {
      handoffListener?.({
        id: 'handoff-1',
        sessionId: active.id,
        sequence: 1,
        observedAt: 1,
        phase: 'continuation-start',
        target: 'Specialist C',
        provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
      })
      await Promise.resolve()
    })

    expect(useSessionStore.getState().sessions[0].specialistId).toBe('specialist-c')
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
    expect(hook.result.current.actions.retrySpecialistSelection()).toBe(false)
    expect(setSessionSpecialist).toHaveBeenCalledOnce()
  })

  it('clears an in-flight idle selection after an authoritative handoff supersedes it', async () => {
    const active = session({ specialistId: 'specialist-a' })
    const authoritative = specialist('specialist-c', 'Specialist C')
    const switchRequest = deferred<{ status: 'applied'; contextReset: boolean }>()
    let handoffListener: ((event: CompletionHandoffLifecycleEvent) => void) | undefined
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    window.api = {
      specialist: {
        setSessionSpecialist: vi.fn(() => switchRequest.promise),
        resolveSessionSpecialist: vi.fn().mockResolvedValue({
          kind: 'bound',
          profile: authoritative
        }),
        onHandoffLifecycleEvent: vi.fn((listener) => {
          handoffListener = listener
          return () => undefined
        })
      }
    } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [specialist('specialist-b', 'Specialist B'), authoritative]
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.selectSpecialist('specialist-b'))
    await act(async () => {
      handoffListener?.({
        id: 'handoff-1',
        sessionId: active.id,
        sequence: 1,
        observedAt: 1,
        phase: 'continuation-start',
        target: 'Specialist C',
        provenance: { originatingTurnId: 'turn-1', attachmentIds: [], artifactIds: [] }
      })
      await Promise.resolve()
    })
    hook.rerender(useSessionStore.getState().sessions[0])

    expect(hook.result.current.view.specialist.historyId).toBe('specialist-c')
    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: false,
      pendingSpecialistId: 'specialist-c'
    })

    await act(async () => {
      switchRequest.resolve({ status: 'applied', contextReset: false })
      await switchRequest.promise
    })
    hook.rerender(useSessionStore.getState().sessions[0])

    expect(useSessionStore.getState().sessions[0].specialistId).toBe('specialist-c')
    expect(hook.result.current.view.specialist.historyId).toBe('specialist-c')
  })

  it('discards an idle Specialist failure after a newer pending-switch update', async () => {
    const active = session({ specialistId: 'specialist-a' })
    let pendingSwitchListener:
      ((pending: { sessionId: string; targetName: string | null }) => void) | undefined
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const setSessionSpecialist = vi.fn().mockRejectedValue(new Error('switch rejected'))
    window.api = {
      specialist: {
        setSessionSpecialist,
        onPendingSwitch: vi.fn((listener) => {
          pendingSwitchListener = listener
          return () => undefined
        })
      }
    } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [
        specialist('specialist-b', 'Specialist B'),
        specialist('specialist-c', 'Specialist C')
      ]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    act(() => pendingSwitchListener?.({ sessionId: active.id, targetName: 'Specialist C' }))

    expect(hook.result.current.lifecycle.captureSendIntent(false)).toMatchObject({
      hasPendingSwitch: true,
      pendingSpecialistId: 'specialist-c'
    })
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
    expect(hook.result.current.actions.retrySpecialistSelection()).toBe(false)
    expect(setSessionSpecialist).toHaveBeenCalledOnce()
  })

  it('keeps recovery available when switching back to Main Agent rejects', async () => {
    const active = session({ specialistId: 'specialist-a' })
    useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
    const setSessionSpecialist = vi
      .fn()
      .mockRejectedValueOnce(new Error('specialist switch rejected'))
      .mockRejectedValueOnce(new Error('main switch rejected'))
      .mockResolvedValueOnce({ status: 'applied' as const, contextReset: false })
    window.api = { specialist: { setSessionSpecialist } } as unknown as Window['api']
    const hook = renderController({
      activeSession: active,
      specialistItems: [
        specialist('specialist-a', 'Specialist A'),
        specialist('specialist-b', 'Specialist B')
      ]
    })
    mounted.push(hook)

    await act(async () => {
      hook.result.current.actions.selectSpecialist('specialist-b')
      await Promise.resolve()
    })
    await act(async () => {
      hook.result.current.actions.useMainAgent()
      await Promise.resolve()
    })

    expect(setSessionSpecialist).toHaveBeenLastCalledWith({
      sessionId: active.id,
      specialistId: undefined
    })
    expect(hook.result.current.view.specialist.reconfigureError).toMatchObject({
      specialistName: 'Main Agent',
      message: 'main switch rejected',
      committed: false
    })
    await act(async () => {
      expect(hook.result.current.actions.retrySpecialistSelection()).toBe(true)
      await Promise.resolve()
    })
    expect(setSessionSpecialist).toHaveBeenCalledTimes(3)
    expect(hook.result.current.view.specialist.reconfigureError).toBeNull()
  })

  it.each([true, false])(
    'deletes a stopped first-prompt draft through composer cleanup with pending=%s',
    async (isPending) => {
      const active = session({ isPending, firstPromptDraft: true, pendingRetryable: true })
      useSessionStore.setState({ sessions: [active], selectedSessionId: active.id })
      const deleteSession = vi.fn().mockResolvedValue({ status: 'deleted', runtimeDetached: true })
      const settleSessionDeletion = vi.fn()
      const hook = renderController({ activeSession: active, deleteSession, settleSessionDeletion })
      mounted.push(hook)
      act(() => hook.result.current.actions.openDelete(active))
      await act(async () => hook.result.current.actions.confirmDelete())
      expect(deleteSession).toHaveBeenCalledWith({
        projectId: active.projectId,
        sessionId: active.id
      })
      expect(settleSessionDeletion).toHaveBeenCalledWith(active.id, true)
      expect(hook.result.current.view.dialogs.delete).toBeNull()
    }
  )

  it('coordinates duplicate deletion through the composer transaction boundary', async () => {
    const active = session()
    const deletion = deferred<SessionDeletionResult>()
    const beginSessionDeletion = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const settleSessionDeletion = vi.fn()
    const deleteSession = vi.fn(() => deletion.promise)
    const hook = renderController({
      activeSession: active,
      beginSessionDeletion,
      settleSessionDeletion,
      deleteSession
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.openDelete(active))
    act(() => hook.result.current.actions.confirmDelete())
    act(() => hook.result.current.actions.confirmDelete())
    expect(deleteSession).toHaveBeenCalledOnce()
    expect(deleteSession).toHaveBeenCalledWith({
      projectId: active.projectId,
      sessionId: active.id
    })
    expect(hook.result.current.view.dialogs.delete?.session.id).toBe(active.id)
    expect(hook.result.current.view.dialogs.delete?.isDeleting).toBe(true)

    await act(async () => {
      deletion.resolve({ status: 'deleted', runtimeDetached: true })
      await deletion.promise
    })
    expect(settleSessionDeletion).toHaveBeenCalledWith(active.id, true)
    expect(hook.result.current.view.deletingIds.has(active.id)).toBe(false)
    expect(hook.result.current.view.dialogs.delete).toBeNull()
  })

  it('settles committed deletion and reports unfinished cleanup without offering a live Session retry', async () => {
    const active = session()
    const settleSessionDeletion = vi.fn()
    const hook = renderController({
      activeSession: active,
      settleSessionDeletion,
      deleteSession: vi.fn().mockResolvedValue({
        status: 'deleted',
        runtimeDetached: true,
        cleanupPending: true
      })
    })
    mounted.push(hook)
    act(() => hook.result.current.actions.openDelete(active))
    await act(async () => hook.result.current.actions.confirmDelete())

    expect(settleSessionDeletion).toHaveBeenCalledWith(active.id, true)
    expect(hook.result.current.view.dialogs.delete).toBeNull()
    expect(hook.result.current.view.exportError).toBe(
      'The Session was deleted, but some cleanup could not be completed.'
    )
  })

  it.each(['before commit', 'after commit'])(
    'keeps a rejected deletion result uncertain %s and retries the same Session',
    async (failurePoint) => {
      const active = session()
      let serverHasSession = true
      const deleteSession = vi
        .fn()
        .mockImplementationOnce(async () => {
          if (failurePoint === 'after commit') serverHasSession = false
          throw new Error('Connection lost')
        })
        .mockImplementationOnce(async () => {
          serverHasSession = false
          return { status: 'deleted', runtimeDetached: true }
        })
      const settleSessionDeletion = vi.fn()
      const hook = renderController({ activeSession: active, deleteSession, settleSessionDeletion })
      mounted.push(hook)
      act(() => hook.result.current.actions.openDelete(active))
      await act(async () => hook.result.current.actions.confirmDelete())

      expect(serverHasSession).toBe(failurePoint === 'before commit')
      expect(hook.result.current.view.dialogs.delete).toMatchObject({
        session: { id: active.id },
        isDeleting: false,
        error: 'unknown'
      })
      expect(hook.result.current.view.deletingIds.has(active.id)).toBe(false)
      await act(async () => hook.result.current.actions.confirmDelete())
      expect(deleteSession).toHaveBeenNthCalledWith(2, {
        projectId: active.projectId,
        sessionId: active.id
      })
      expect(serverHasSession).toBe(false)
      expect(settleSessionDeletion).toHaveBeenLastCalledWith(active.id, true)
      expect(hook.result.current.view.dialogs.delete).toBeNull()
    }
  )

  it.each([
    ['persistence', true, 'persistence'],
    ['runtime', true, 'detached'],
    ['runtime', false, 'runtime']
  ] as const)(
    'keeps a retryable %s failure open with runtimeDetached=%s',
    async (reason, runtimeDetached, error) => {
      const active = session({ id: 'session-active' })
      const background = session({ id: 'session-background' })
      const deleteSession = vi
        .fn()
        .mockResolvedValueOnce({
          status: 'failed',
          reason,
          runtimeDetached
        })
        .mockResolvedValueOnce({ status: 'deleted', runtimeDetached: true })
      const settleSessionDeletion = vi.fn()
      const hook = renderController({
        activeSession: active,
        deleteSession,
        settleSessionDeletion
      })
      mounted.push(hook)

      act(() => hook.result.current.actions.openDelete(background))
      await act(async () => hook.result.current.actions.confirmDelete())

      expect(hook.result.current.view.dialogs.delete).toMatchObject({
        session: { id: background.id },
        isDeleting: false,
        error
      })
      expect(settleSessionDeletion).toHaveBeenLastCalledWith(background.id, false)

      await act(async () => hook.result.current.actions.confirmDelete())

      expect(deleteSession).toHaveBeenNthCalledWith(2, {
        projectId: background.projectId,
        sessionId: background.id
      })
      expect(settleSessionDeletion).toHaveBeenLastCalledWith(background.id, true)
      expect(hook.result.current.view.dialogs.delete).toBeNull()
    }
  )
})
