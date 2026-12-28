// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createLinearConversationGraph } from '../../../../shared/conversation-graph'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RequestError } from '@agentclientprotocol/sdk'

import { AcpNativeFollowUpWorkflow } from '../../../../main/acp/native-follow-up-workflow'
import type { AcpSteerFollowUpResult } from '../../../../shared/acp'

import type { ChatSession } from '@/stores/session-store'
import {
  reportWorkspaceOperationError,
  useWorkspaceOperationErrors
} from '@/lib/acp/workspace-operation-error'
import {
  createInitialPreviewWorkbenchState,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import { createInitialProjectState, useProjectStore } from '@/stores/project-store'

import { type ComposerDoc } from './composer/composer-doc'
import {
  QUEUED_MESSAGE_UNDO_MS,
  pendingWorkspaceQueueCount,
  pendingWorkspaceQueueTarget
} from './workspace-message-queue-owner'
import {
  useWorkspaceMessageQueueController,
  WorkspaceMessageQueueProvider,
  type MessageQueueAdmission,
  type WorkspaceMessageQueueController,
  type WorkspaceMessageQueueControllerOptions
} from './workspace-message-queue-controller'
import {
  isWorkspaceSpecialistBarrierInFlight,
  setWorkspaceSpecialistBarrier
} from './workspace-specialist-barrier'
import {
  isWorkspacePresentationRevealing,
  setWorkspacePresentationRevealing
} from './workspace-presentation-revealing'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const textDoc = (text: string): ComposerDoc => ({ nodes: [{ type: 'text', text }] })

const session = (status: ChatSession['status'] = 'running'): ChatSession => ({
  id: 'session-a',
  projectId: 'project-a',
  title: 'Session A',
  cwd: '/workspace/project-a',
  status,
  permissionProfile: 'full',
  messages: [],
  createdAt: 1,
  updatedAt: 1,
  conversationGraph: {
    schemaVersion: 1,
    rootFrameId: 'root',
    activeFrameId: 'root',
    frames: [
      {
        id: 'root',
        originBindingState: 'root',
        kind: 'root',
        status: status === 'running' ? 'running' : 'completed',
        activeBranchId: 'branch-a',
        createdAt: 1
      }
    ],
    branches: [
      {
        id: 'branch-a',
        agentFrameId: 'root',
        headMessageId: 'message-a',
        createdAt: 1,
        updatedAt: 1
      }
    ],
    messages: [],
    activities: [],
    activityGroups: [],
    runtimeSegments: []
  }
})

const sessionWithPendingPermission = (
  status: ChatSession['status'] = 'waiting-permission'
): ChatSession => ({
  ...session(status),
  runtimeContext: {
    version: 1,
    revision: 1,
    permission: {
      state: 'pending',
      request: {
        requestId: 'permission-1',
        sessionId: 'session-a',
        toolCallId: 'tool-1',
        title: 'Run command',
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
      },
      originatingPromptMessageId: 'message-a',
      fingerprint: 'a'.repeat(64),
      createdAt: 1
    }
  }
})

const admission = (text: string): MessageQueueAdmission => ({
  session: session(),
  snapshot: {
    draftKey: 'session-a',
    version: 1,
    doc: textDoc(text),
    annotations: [],
    attachments: []
  },
  text,
  forcedSkillIds: [],
  permissionProfile: 'full',
  agentConfiguration: {
    providerId: 'anthropic',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium'
  },
  specialistId: undefined
})

const options = (
  activeSession: ChatSession,
  overrides: Partial<WorkspaceMessageQueueControllerOptions> = {}
): WorkspaceMessageQueueControllerOptions => ({
  activeSession,
  promptInFlightSessionIds: activeSession.status === 'running' ? ['session-a'] : [],
  sendPreparationInFlightSessionIds: [],
  saveAsSkillInFlightSessionIds: [],
  composer: {
    setError: vi.fn(),
    restoreQueuedDraft: vi.fn(() => true),
    discardSnapshot: vi.fn()
  },
  runtime: {
    sendMessage: vi.fn(async () => ({ sessionId: 'session-a', messageId: 'message-sent' })),
    cancelRun: vi.fn(async () => undefined)
  },
  isBarrierInFlight: vi.fn(() => false),
  isPresentationRevealing: vi.fn(() => false),
  isSpecialistReady: vi.fn(() => true),
  isPersistenceBlocked: vi.fn(() => false),
  hasPendingPermissionRequest: vi.fn(() => false),
  isProjectActive: vi.fn(() => true),
  abortFixLoop: vi.fn(async () => undefined),
  getSession: () => activeSession,
  subscribeSessionChanges: () => () => undefined,
  ...overrides
})

type Hook = {
  result: { current: WorkspaceMessageQueueController }
  rerender: (next: WorkspaceMessageQueueControllerOptions) => void
  leaveWorkspace: () => void
  returnToWorkspace: () => void
  unmount: () => void
}

const renderController = (initial: WorkspaceMessageQueueControllerOptions): Hook => {
  let current = initial
  let workspaceOpen = true
  const root: Root = createRoot(document.createElement('div'))
  const result = { current: undefined as unknown as WorkspaceMessageQueueController }
  const Harness = (): null => {
    result.current = useWorkspaceMessageQueueController(current)
    return null
  }
  const render = (): void =>
    act(() =>
      root.render(
        createElement(
          WorkspaceMessageQueueProvider,
          null,
          workspaceOpen ? createElement(Harness) : null
        )
      )
    )
  render()
  return {
    result,
    rerender: (next): void => {
      current = next
      render()
    },
    leaveWorkspace: (): void => {
      workspaceOpen = false
      render()
    },
    returnToWorkspace: (): void => {
      workspaceOpen = true
      render()
    },
    unmount: (): void => act(() => root.unmount())
  }
}

const mounted: Hook[] = []

afterEach(() => {
  for (const hook of mounted.splice(0)) hook.unmount()
  useWorkspaceOperationErrors.setState({
    errors: {},
    providerValidations: {},
    providerTargets: {},
    diagnostics: {}
  })
  useProjectStore.setState(createInitialProjectState())
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  setWorkspaceSpecialistBarrier('session-a', false)
  setWorkspacePresentationRevealing('session-a', false)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('workspace message queue controller', () => {
  it('hides an appended queue preview while preserving the in-flight dispatch lock', async () => {
    let finish!: (result: { sessionId: string; messageId: string }) => void
    const sendMessage = vi.fn<WorkspaceMessageQueueControllerOptions['runtime']['sendMessage']>(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    let currentSession = session('idle')
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: { sendMessage, cancelRun: vi.fn() }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: currentSession })
    )
    expect(hook.result.current.items[0]).toMatchObject({ text: 'first', phase: 'sending' })
    act(() =>
      sendMessage.mock.calls[0][0].onMessageAppended?.({
        sessionId: 'session-a',
        messageId: 'first-message'
      })
    )
    expect(hook.result.current.items).toEqual([])
    expect(hook.result.current.hasPendingWork).toBe(true)
    expect(hook.result.current.lifecycle.blocksImmediateSend('session-a')).toBe(true)
    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: currentSession })
    )
    expect(hook.result.current.items).toMatchObject([{ text: 'second', phase: 'queued' }])
    expect(sendMessage).toHaveBeenCalledOnce()
    currentSession = session('running')
    await act(async () => finish({ sessionId: 'session-a', messageId: 'first-message' }))
    expect(hook.result.current.items).toMatchObject([{ text: 'second', phase: 'queued' }])
    expect(sendMessage).toHaveBeenCalledOnce()
  })

  it.each(['rejection', 'not-admitted'] as const)(
    'restores the queued error and draft when %s follows the preview handoff',
    async (failure) => {
      let finish!: (result: undefined) => void
      let fail!: (reason: Error) => void
      const sendMessage = vi.fn<WorkspaceMessageQueueControllerOptions['runtime']['sendMessage']>(
        () =>
          new Promise((resolve, reject) => {
            finish = resolve
            fail = reject
          })
      )
      const currentSession = session('idle')
      const input = options(currentSession, { runtime: { sendMessage, cancelRun: vi.fn() } })
      const hook = renderController(input)
      mounted.push(hook)
      const draft = { ...admission('keep this draft'), session: currentSession }
      act(() => hook.result.current.lifecycle.enqueue(draft))
      act(() =>
        sendMessage.mock.calls[0][0].onMessageAppended?.({
          sessionId: 'session-a',
          messageId: 'first-message'
        })
      )
      expect(hook.result.current.items).toEqual([])
      await act(async () => {
        if (failure === 'rejection') fail(new Error('Save acknowledgement failed'))
        else finish(undefined)
      })
      expect(hook.result.current.items).toMatchObject([{ text: 'keep this draft', phase: 'error' }])
      act(() => hook.result.current.actions.edit(hook.result.current.items[0].id))
      expect(input.composer.restoreQueuedDraft).toHaveBeenCalledWith(
        expect.objectContaining({ doc: draft.snapshot.doc })
      )
      expect(sendMessage).toHaveBeenCalledOnce()
    }
  )

  it.each(['permission change', 'persistence block'] as const)(
    'MQ01: does not abort automatic repair when send now encounters %s',
    async (blocker) => {
      let currentSession = { ...session(), fixLoopActive: true }
      let persistenceBlocked = false
      const input = options(currentSession, {
        getSession: () => currentSession,
        isPersistenceBlocked: () => persistenceBlocked
      })
      const hook = renderController(input)
      mounted.push(hook)
      act(() => hook.result.current.lifecycle.enqueue(admission('queued during repair')))
      const itemId = hook.result.current.items[0].id

      if (blocker === 'permission change') {
        currentSession = { ...currentSession, permissionProfile: 'auto' }
      } else {
        persistenceBlocked = true
      }
      await act(async () => hook.result.current.actions.sendNow(itemId))

      expect(input.runtime.sendMessage).not.toHaveBeenCalled()
      expect(hook.result.current.items[0]).toMatchObject(
        blocker === 'permission change'
          ? { phase: 'error', error: { kind: 'send' } }
          : { phase: 'queued', deferredUntilIdle: true }
      )
      expect(input.abortFixLoop).not.toHaveBeenCalled()
    }
  )

  it('MQ01: rechecks updated options after awaiting repair termination', async () => {
    const currentSession = { ...session(), fixLoopActive: true }
    let finishAbort!: () => void
    const abortFixLoop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishAbort = resolve
        })
    )
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'steered-message'
    }))
    const input = options(currentSession, { abortFixLoop })
    input.runtime.steerFollowUp = steerFollowUp
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('wait for repair termination')))
    let sending!: Promise<void>
    act(() => {
      sending = hook.result.current.actions.sendNow(hook.result.current.items[0].id)
    })
    expect(abortFixLoop).toHaveBeenCalledOnce()
    hook.rerender({ ...input, isPersistenceBlocked: () => true })
    await act(async () => {
      finishAbort()
      await sending
    })
    expect(steerFollowUp).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({ phase: 'queued', deferredUntilIdle: true })
  })

  it.each([1, 3])(
    'MQ03: advances past %i stale automatic heads after one background session update',
    async (headCount) => {
      let currentSession = { ...session(), agentBackendId: 'backend-a' }
      let notifySessionChanged: (() => void) | undefined
      const input = options(currentSession, {
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        subscribeSessionChanges: (listener) => {
          notifySessionChanged = listener
          return () => {
            notifySessionChanged = undefined
          }
        }
      })
      const hook = renderController(input)
      mounted.push(hook)
      let automatic!: Promise<{ sessionId: string; messageId: string } | undefined>
      act(() => {
        const completions = Array.from({ length: headCount }, (_, index) => {
          return hook.result.current.lifecycle.enqueueApplication({
            session: currentSession,
            text: 'Analyze job-1.',
            attribution: {
              kind: 'application',
              feature: 'compute',
              purpose: 'job-completion-analysis',
              deliveryKey: `compute_done:session-a:job-${index}`,
              jobIds: ['job-1']
            }
          })
        })
        automatic = Promise.all(completions).then((results) => {
          expect(results).toEqual(Array(headCount).fill(undefined))
          return undefined
        })
        hook.result.current.lifecycle.enqueue(admission('user after automatic'))
      })
      hook.leaveWorkspace()
      currentSession = { ...session('idle'), agentBackendId: 'backend-b' }
      expect(notifySessionChanged).toBeTypeOf('function')
      await act(async () => {
        notifySessionChanged!()
      })

      await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
      expect(input.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'user after automatic' })
      )
      await expect(automatic).resolves.toBeUndefined()
    }
  )

  it.each(['up', 'down'] as const)(
    'MQ02: moves one visible neighbor %s across a hidden automatic item',
    async (direction) => {
      let currentSession = session()
      const sendMessage = vi.fn(async (request: { text: string }) => {
        currentSession = session('running')
        return { sessionId: 'session-a', messageId: request.text }
      })
      const input = options(currentSession, {
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        runtime: { sendMessage, cancelRun: vi.fn(async () => undefined) }
      })
      const hook = renderController(input)
      mounted.push(hook)
      act(() => {
        hook.result.current.lifecycle.enqueue(admission('A'))
        void hook.result.current.lifecycle.enqueueApplication({
          session: currentSession,
          text: 'Analyze job-1.',
          attribution: {
            kind: 'application',
            feature: 'compute',
            purpose: 'job-completion-analysis',
            deliveryKey: 'compute_done:session-a:job-1',
            jobIds: ['job-1']
          }
        })
        hook.result.current.lifecycle.enqueue(admission('B'))
      })
      expect(hook.result.current.items.map((item) => item.text)).toEqual(['A', 'B'])
      const itemId = hook.result.current.items[direction === 'up' ? 1 : 0].id
      act(() => hook.result.current.actions.move(itemId, direction))

      expect(hook.result.current.items.map((item) => item.text)).toEqual(['B', 'A'])

      const announcement = hook.result.current.announcement
      // A visible boundary must not move across a hidden item or announce a move.
      act(() => hook.result.current.actions.move(itemId, direction))
      expect(hook.result.current.announcement).toBe(announcement)
      for (let count = 1; count <= 3; count++) {
        currentSession = session('idle')
        await act(async () => hook.rerender({ ...input }))
        expect(sendMessage).toHaveBeenCalledTimes(count)
        await act(async () => hook.rerender({ ...input }))
      }
      expect(sendMessage.mock.calls.map((call) => call[0].text)).toEqual(
        direction === 'up' ? ['B', 'A', 'Analyze job-1.'] : ['Analyze job-1.', 'B', 'A']
      )
    }
  )

  it('retains queued messages when the Workspace unmounts for Project navigation', () => {
    const input = options(session())
    const workspace = renderController(input)
    mounted.push(workspace)

    act(() => workspace.result.current.lifecycle.enqueue(admission('keep across navigation')))
    workspace.leaveWorkspace()
    workspace.returnToWorkspace()

    expect(workspace.result.current.items.map((item) => item.text)).toEqual([
      'keep across navigation'
    ])
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
  })

  it('drops queued messages when the application queue provider is recreated', () => {
    const input = options(session())
    const application = renderController(input)

    act(() => application.result.current.lifecycle.enqueue(admission('lost on restart')))
    application.unmount()

    const restartedApplication = renderController(input)
    mounted.push(restartedApplication)

    expect(restartedApplication.result.current.items).toEqual([])
    expect(input.composer.discardSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ doc: textDoc('lost on restart') })
    )
  })

  it('continues draining queued messages while Project navigation is open', async () => {
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      }
    })
    const workspace = renderController(input)
    mounted.push(workspace)

    act(() => workspace.result.current.lifecycle.enqueue(admission('send in background')))
    workspace.leaveWorkspace()

    currentSession = session('idle')
    act(() => notifySessionChanged?.())

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    workspace.returnToWorkspace()
    await vi.waitFor(() => expect(workspace.result.current.items).toEqual([]))
    expect(workspace.result.current.lifecycle.blocksImmediateSend(currentSession.id)).toBe(false)
  })

  it('does not drain a queued message after its Project is archived', async () => {
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      isProjectActive: (projectId) =>
        useProjectStore
          .getState()
          .projects.some((project) => project.id === projectId && project.archivedAt === undefined),
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      }
    })
    const workspace = renderController(input)
    mounted.push(workspace)
    useProjectStore.setState({
      projects: [
        {
          id: 'project-a',
          name: 'Project A',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      isLoaded: true
    })

    act(() => workspace.result.current.lifecycle.enqueue(admission('do not send after archive')))
    workspace.leaveWorkspace()
    useProjectStore.setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, archivedAt: 2 }))
    }))

    currentSession = session('idle')
    act(() => notifySessionChanged?.())
    await Promise.resolve()

    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    useProjectStore.setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, archivedAt: undefined }))
    }))
    act(() => notifySessionChanged?.())

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('dispatches queued messages with the agentConfiguration captured at enqueue', async () => {
    const queuedConfiguration = {
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium' as const
    }
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      }
    })
    const workspace = renderController(input)
    mounted.push(workspace)

    act(() => workspace.result.current.lifecycle.enqueue(admission('queued with snapshot')))

    currentSession = {
      ...session('idle'),
      agentConfiguration: {
        providerId: 'openai',
        model: 'gpt-5',
        reasoningEffort: 'high'
      }
    }
    act(() => notifySessionChanged?.())

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    expect(input.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'queued with snapshot',
        agentConfiguration: queuedConfiguration
      })
    )
  })

  it('dispatches the frozen annotations captured when the message was queued', async () => {
    const annotation = {
      id: 'annotation-1',
      kind: 'text' as const,
      target: 'agent' as const,
      quote: 'Quoted Agent evidence',
      note: 'Explain this evidence.',
      source: {
        kind: 'agent-message' as const,
        sessionId: 'session-a',
        messageId: 'agent-message-1'
      }
    }
    let currentSession = session()
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      getSession: () => currentSession
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = admission('queued with annotation')
    queued.snapshot.annotations = [annotation]
    act(() => hook.result.current.lifecycle.enqueue(queued))
    currentSession = session('idle')
    hook.rerender({
      ...input,
      activeSession: currentSession,
      getSession: () => currentSession
    })

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    expect(input.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'queued with annotation',
        annotations: [annotation]
      })
    )
  })

  it('dispatches pending Reading PDF selections captured when the message was queued', async () => {
    let currentSession = session()
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      getSession: () => currentSession
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = admission('queued with new Reading PDFs')
    queued.snapshot.pdfReadingPosition = { pageNumber: 2, pageCount: 14 }
    queued.snapshot.pdfReadingPositionSource = { attachmentId: 'upload-1' }
    queued.snapshot.pendingPdfContextAttachmentIds = ['upload-1']
    queued.snapshot.pendingPdfContextVersions = [
      {
        sourceKind: 'artifact-version',
        sourceFileId: 'artifact-1',
        sourceVersionId: 'version-1'
      }
    ]

    act(() => hook.result.current.lifecycle.enqueue(queued))
    currentSession = session('idle')
    hook.rerender({ ...input, activeSession: currentSession, getSession: () => currentSession })

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    expect(input.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        pdfReadingPosition: { pageNumber: 2, pageCount: 14 },
        pdfReadingPositionSource: { attachmentId: 'upload-1' },
        pendingPdfContextAttachmentIds: ['upload-1'],
        pendingPdfContextVersions: [
          {
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-1',
            sourceVersionId: 'version-1'
          }
        ]
      })
    )
  })

  it('Q03 forwards the captured configuration when a queued revision drains', async () => {
    let currentSession = session()
    const resendEditedMessage = vi.fn(async () => true)
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      runtime: { sendMessage: vi.fn(), resendEditedMessage, cancelRun: vi.fn() },
      getSession: () => currentSession
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = { ...admission('revised prompt'), revisionMessageId: 'message-user-a' }
    act(() => hook.result.current.lifecycle.enqueue(queued))
    currentSession = {
      ...session('idle'),
      agentConfiguration: { providerId: 'openai', model: 'gpt-5', reasoningEffort: 'high' }
    }
    await act(async () => hook.rerender({ ...input, activeSession: currentSession }))
    expect(resendEditedMessage).toHaveBeenCalledOnce()
    expect(resendEditedMessage).toHaveBeenCalledWith(
      'session-a',
      'message-user-a',
      expect.objectContaining({ agentConfiguration: queued.agentConfiguration })
    )
  })

  it('Q03 preserves the captured target when Send now attempts native follow-up', async () => {
    const currentSession = {
      ...session(),
      agentConfiguration: { providerId: 'openai', model: 'gpt-5', reasoningEffort: 'high' as const }
    }
    const queued = admission('use the queued model')
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'steered'
    }))
    const input = options(currentSession, {
      runtime: { sendMessage: vi.fn(), cancelRun: vi.fn(), steerFollowUp }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(queued))
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    // The runtime can verify its real live binding only if it receives the intended target.
    // Deferring before attempting injection is also safe; silently injecting without it is not.
    if (steerFollowUp.mock.calls.length > 0) {
      expect(steerFollowUp).toHaveBeenCalledWith(
        expect.objectContaining({
          agentConfiguration: queued.agentConfiguration
        })
      )
    } else {
      expect(hook.result.current.items).toEqual([
        expect.objectContaining({ text: queued.text, phase: 'queued', deferredUntilIdle: true })
      ])
    }
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
  })

  it('dispatches a queued revision through the unified edited-message runtime seam', async () => {
    let currentSession = session()
    const resendEditedMessage = vi.fn(async () => true)
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      runtime: {
        sendMessage: vi.fn(async () => ({ sessionId: 'session-a', messageId: 'message-sent' })),
        resendEditedMessage,
        cancelRun: vi.fn(async () => undefined)
      },
      getSession: () => currentSession
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = admission('revised prompt')
    queued.revisionMessageId = 'message-user-a'

    act(() => hook.result.current.lifecycle.enqueue(queued))
    currentSession = session('idle')
    hook.rerender({ ...input, activeSession: currentSession, getSession: () => currentSession })

    await vi.waitFor(() => expect(resendEditedMessage).toHaveBeenCalledOnce())
    expect(resendEditedMessage).toHaveBeenCalledWith('session-a', 'message-user-a', {
      agentConfiguration: admission('').agentConfiguration,
      onMessageAppended: expect.any(Function),
      text: 'revised prompt',
      annotations: [],
      referencedArtifacts: [],
      parts: [{ type: 'text', text: 'revised prompt' }],
      forcedSkillIds: []
    })
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('hides a queued revision preview after its edited message is appended', async () => {
    let finish!: (result: boolean) => void
    let onMessageAppended: ((message: { sessionId: string; messageId: string }) => void) | undefined
    const resendEditedMessage = vi.fn(
      async (
        _sessionId: string,
        _messageId: string,
        input: { onMessageAppended?: (message: { sessionId: string; messageId: string }) => void }
      ) => {
        onMessageAppended = input.onMessageAppended
        return new Promise<boolean>((resolve) => {
          finish = resolve
        })
      }
    )
    let currentSession = session()
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      runtime: { sendMessage: vi.fn(), resendEditedMessage, cancelRun: vi.fn() },
      getSession: () => currentSession
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('revised prompt'),
        session: currentSession,
        revisionMessageId: 'message-user-a'
      })
    )
    currentSession = session('idle')
    await act(async () => hook.rerender({ ...input, activeSession: currentSession }))
    await vi.waitFor(() => expect(resendEditedMessage).toHaveBeenCalledOnce())
    expect(hook.result.current.items).toMatchObject([{ text: 'revised prompt', phase: 'sending' }])
    act(() => onMessageAppended?.({ sessionId: 'session-a', messageId: 'message-sent' }))
    expect(hook.result.current.items).toEqual([])
    expect(hook.result.current.hasPendingWork).toBe(true)
    await act(async () => finish(true))
  })

  it('resumes background draining when a Specialist barrier settles', async () => {
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    setWorkspaceSpecialistBarrier(currentSession.id, true)
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      isBarrierInFlight: isWorkspaceSpecialistBarrierInFlight,
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      }
    })
    const workspace = renderController(input)
    mounted.push(workspace)

    act(() => workspace.result.current.lifecycle.enqueue(admission('send after barrier')))
    workspace.leaveWorkspace()
    currentSession = session('idle')
    act(() => notifySessionChanged?.())
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    act(() => setWorkspaceSpecialistBarrier(currentSession.id, false))

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('holds queued messages until the transcript presentation settles', async () => {
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    setWorkspacePresentationRevealing(currentSession.id, true)
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      isPresentationRevealing: isWorkspacePresentationRevealing,
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      }
    })
    const workspace = renderController(input)
    mounted.push(workspace)

    act(() => workspace.result.current.lifecycle.enqueue(admission('send after reveal')))
    currentSession = session('idle')
    act(() => notifySessionChanged?.())
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    act(() => setWorkspacePresentationRevealing(currentSession.id, false))

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('dispatches queued messages immediately when the session errored mid-reveal', async () => {
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    setWorkspacePresentationRevealing(currentSession.id, true)
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      isPresentationRevealing: isWorkspacePresentationRevealing,
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      }
    })
    const workspace = renderController(input)
    mounted.push(workspace)

    act(() => workspace.result.current.lifecycle.enqueue(admission('send despite error')))
    currentSession = session('error')
    act(() => notifySessionChanged?.())

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('reorders, restores for editing, and discards removed snapshots', () => {
    const input = options(session())
    const hook = renderController(input)
    mounted.push(hook)

    act(() => {
      hook.result.current.lifecycle.enqueue(admission('first'))
      hook.result.current.lifecycle.enqueue(admission('second'))
    })
    const secondId = hook.result.current.items[1].id
    act(() => hook.result.current.actions.move(secondId, 'up'))
    expect(hook.result.current.items.map((item) => item.text)).toEqual(['second', 'first'])

    act(() => hook.result.current.actions.edit(secondId))
    expect(input.composer.restoreQueuedDraft).toHaveBeenCalledWith(
      expect.objectContaining({ doc: textDoc('second') })
    )
    const remainingId = hook.result.current.items[0].id
    act(() => hook.result.current.actions.remove(remainingId))
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
    expect(hook.result.current.removed?.[0]?.id).toBe(remainingId)
    act(() => hook.result.current.actions.dismissRemoved?.(remainingId))
    expect(input.composer.discardSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ doc: textDoc('first') })
    )
    expect(hook.result.current.items).toEqual([])
  })

  it('retains removed attachments until Undo expires and releases them exactly once', () => {
    vi.useFakeTimers()
    const input = options(session())
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('recover me')))
    const id = hook.result.current.items[0].id
    act(() => hook.result.current.actions.remove(id))
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(QUEUED_MESSAGE_UNDO_MS - 1))
    expect(hook.result.current.removed).toHaveLength(1)
    act(() => vi.advanceTimersByTime(1))
    expect(hook.result.current.removed).toEqual([])
    expect(input.composer.discardSnapshot).toHaveBeenCalledTimes(1)
    act(() => hook.result.current.actions.undoRemove?.(id))
    act(() => hook.result.current.actions.dismissRemoved?.(id))
    expect(hook.result.current.items).toEqual([])
    expect(input.composer.discardSnapshot).toHaveBeenCalledTimes(1)
  })

  it('Undo restores the original queue position without releasing its snapshot', () => {
    vi.useFakeTimers()
    const input = options(session())
    const hook = renderController(input)
    mounted.push(hook)
    act(() => {
      hook.result.current.lifecycle.enqueue(admission('first'))
      hook.result.current.lifecycle.enqueue(admission('second'))
    })
    const id = hook.result.current.items[0].id
    act(() => hook.result.current.actions.remove(id))
    act(() => hook.result.current.actions.undoRemove?.(id))
    expect(hook.result.current.items.map((item) => item.text)).toEqual(['first', 'second'])
    expect(hook.result.current.removed).toEqual([])
    act(() => vi.advanceTimersByTime(QUEUED_MESSAGE_UNDO_MS))
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('Undo resumes normal queue delivery when the original conversation is idle', async () => {
    let current = session()
    const input = options(current, { getSession: () => current })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('resume after Undo')))
    const id = hook.result.current.items[0].id
    act(() => hook.result.current.actions.remove(id))
    current = session('idle')
    hook.rerender(
      options(current, { ...input, activeSession: current, promptInFlightSessionIds: [] })
    )
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    act(() => hook.result.current.actions.undoRemove?.(id))
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
  })

  it.each(['branch', 'frame', 'archived', 'deleted'] as const)(
    'does not restore a removed message into a changed %s context',
    (change) => {
      let current: ChatSession | undefined = session()
      const input = options(current, { getSession: () => current })
      const hook = renderController(input)
      mounted.push(hook)
      act(() => hook.result.current.lifecycle.enqueue(admission('bound to original')))
      const id = hook.result.current.items[0].id
      act(() => hook.result.current.actions.remove(id))
      if (change === 'deleted') current = undefined
      else if (change === 'archived') current.archivedAt = 10
      else if (change === 'frame') current.conversationGraph!.activeFrameId = 'other'
      else current.conversationGraph!.frames[0].activeBranchId = 'other'
      act(() => hook.result.current.actions.undoRemove?.(id))
      expect(hook.result.current.items).toEqual([])
      expect(hook.result.current.removed?.[0]?.unavailable).toBe(true)
      expect(input.runtime.sendMessage).not.toHaveBeenCalled()
      expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
    }
  )

  it('guards page unloading for unsent work across project navigation and removes the guard on disposal', () => {
    const input = options(session())
    const hook = renderController(input)
    act(() => hook.result.current.lifecycle.enqueue(admission('unsent')))
    expect(pendingWorkspaceQueueCount()).toBe(1)
    hook.leaveWorkspace()
    const unloading = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unloading)
    expect(unloading.defaultPrevented).toBe(true)
    hook.unmount()
    expect(pendingWorkspaceQueueCount()).toBe(0)
    const afterDispose = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(afterDispose)
    expect(afterDispose.defaultPrevented).toBe(false)
  })

  it('does not call an appended message unsent when its later delivery fails', async () => {
    const current = session('idle')
    const input = options(current)
    input.runtime.sendMessage = vi.fn(async (request) => {
      request.onMessageAppended?.()
      throw new Error('Delivery failed after append')
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('already appended'), session: current })
    )
    await vi.waitFor(() => expect(hook.result.current.items[0]?.phase).toBe('error'))
    expect(pendingWorkspaceQueueCount()).toBe(0)
    expect(pendingWorkspaceQueueTarget()).toBeUndefined()
    const unloading = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unloading)
    expect(unloading.defaultPrevented).toBe(false)
  })

  it('places a dragged message before or after its target', () => {
    const input = options(session())
    const hook = renderController(input)
    mounted.push(hook)

    act(() => {
      hook.result.current.lifecycle.enqueue(admission('first'))
      hook.result.current.lifecycle.enqueue(admission('second'))
      hook.result.current.lifecycle.enqueue(admission('third'))
    })
    const [firstId, , thirdId] = hook.result.current.items.map((item) => item.id)

    act(() => hook.result.current.actions.moveTo(firstId, thirdId, 'after'))
    expect(hook.result.current.items.map((item) => item.text)).toEqual(['second', 'third', 'first'])

    act(() => hook.result.current.actions.moveTo(firstId, thirdId, 'before'))
    expect(hook.result.current.items.map((item) => item.text)).toEqual(['second', 'first', 'third'])
  })

  it('drains the head only after the session becomes sendable', async () => {
    let currentSession = session()
    const input = options(currentSession, { getSession: () => currentSession })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => hook.result.current.lifecycle.enqueue(admission('next prompt')))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
  })

  it('does not admit a second queued prompt before the first admission becomes a running turn', async () => {
    const idle = session('idle')
    const input = options(idle)
    const hook = renderController(input)
    mounted.push(hook)

    act(() => {
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: idle })
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: idle })
    })

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(hook.result.current.items.map((item) => item.text)).toEqual(['second'])
    )
  })

  it('drains the next item when an admitted turn ends in error', async () => {
    let currentSession = session('idle')
    const input = options(currentSession, { getSession: () => currentSession })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => {
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: currentSession })
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: currentSession })
    })
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(hook.result.current.items.map((item) => item.text)).toEqual(['second'])
    )

    currentSession = session('error')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
  })

  it('pauses queued prompts while the session is archived', async () => {
    let currentSession = session('idle')
    const input = options(currentSession, { getSession: () => currentSession })
    const hook = renderController(input)
    mounted.push(hook)

    currentSession = { ...currentSession, archivedAt: 2 }
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        getSession: () => currentSession
      })
    )
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('after restore'),
        session: currentSession
      })
    )
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    currentSession = { ...currentSession, archivedAt: undefined }
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
  })

  it('holds a queued prompt when overlapping idle admission loses the live turn', async () => {
    let currentSession = session('idle')
    let finishAdmission!: (result: undefined) => void
    const sendMessage = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          finishAdmission = resolve
        })
    )
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage
      }
    })
    const hook = renderController(input)
    mounted.push(hook)

    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('keep me'), session: currentSession })
    )
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())

    currentSession = session()
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        getSession: () => currentSession
      })
    )
    await act(async () => {
      finishAdmission(undefined)
    })

    expect(hook.result.current.items[0]).toMatchObject({
      text: 'keep me',
      phase: 'queued',
      deferredUntilIdle: true
    })
  })

  it('retains a queued prompt when runtime admission fails', async () => {
    const idle = session('idle')
    const input = options(idle, {
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(async () => undefined)
      }
    })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => hook.result.current.lifecycle.enqueue({ ...admission('retry me'), session: idle }))

    await vi.waitFor(() =>
      expect(hook.result.current.items[0]).toMatchObject({
        text: 'retry me',
        phase: 'error',
        error: { kind: 'send' }
      })
    )
  })

  it('surfaces a resume failure after Send now of a queued attachment when the live turn ends during inject', async () => {
    const resumeError = 'Agent session resume failed: reply was never sent'
    const attachment = {
      id: 'upload-1',
      sessionId: 'session-a',
      name: 'data.csv',
      originalName: 'data.csv',
      path: '/tmp/data.csv',
      mimeType: 'text/csv',
      size: 12
    }
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    let finishSteer!: (result: { injected: false; reason: 'not-advertised' }) => void
    const sendMessage = vi.fn(async () => {
      currentSession = {
        ...session('error'),
        error: resumeError,
        failure: { category: 'internal' as const, diagnostics: {} },
        updatedAt: currentSession.updatedAt + 1
      }
      return undefined
    })
    const steerFollowUp = vi.fn(
      () =>
        new Promise<{ injected: false; reason: 'not-advertised' }>((resolve) => {
          finishSteer = resolve
        })
    )
    const input = options(currentSession, {
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      },
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage,
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('Draw a pie chart'),
        snapshot: {
          draftKey: 'session-a',
          version: 1,
          doc: textDoc('Draw a pie chart'),
          annotations: [],
          attachments: [attachment]
        }
      })
    )
    expect(sendMessage).not.toHaveBeenCalled()

    let sendNow!: Promise<void>
    act(() => {
      sendNow = hook.result.current.actions.sendNow(hook.result.current.items[0].id)
    })
    await vi.waitFor(() => expect(steerFollowUp).toHaveBeenCalledOnce())
    expect(steerFollowUp).toHaveBeenCalledWith({
      agentConfiguration: admission('').agentConfiguration,
      sessionId: 'session-a',
      text: 'Draw a pie chart',
      attachments: [attachment],
      parts: textDoc('Draw a pie chart').nodes
    })

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        subscribeSessionChanges: input.subscribeSessionChanges,
        runtime: input.runtime
      })
    )
    act(() => notifySessionChanged?.())

    await act(async () => {
      finishSteer({ injected: false, reason: 'not-advertised' })
      await sendNow
    })

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Draw a pie chart',
        attachments: [attachment]
      })
    )
    await vi.waitFor(() =>
      expect(hook.result.current.items[0]).toMatchObject({
        text: 'Draw a pie chart',
        attachmentCount: 1,
        phase: 'error',
        error: { kind: 'send', detail: resumeError }
      })
    )
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
    expect(hook.result.current.items[0]).toMatchObject({
      text: 'Draw a pie chart',
      attachmentCount: 1,
      phase: 'error',
      error: { kind: 'send', detail: resumeError }
    })
  })

  it('retains a queued attachment without resending when the renderer loses the reply', async () => {
    const attachment = {
      id: 'upload-1',
      sessionId: 'session-a',
      name: 'data.csv',
      originalName: 'data.csv',
      path: '/tmp/data.csv',
      mimeType: 'text/csv',
      size: 12
    }
    let currentSession = session()
    const sendMessage = vi.fn()
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage,
        steerFollowUp: vi.fn(async () => {
          throw new Error("Error invoking remote method 'acp:steerFollowUp': reply was never sent")
        })
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('Draw a pie chart'),
        snapshot: {
          draftKey: 'session-a',
          version: 1,
          doc: textDoc('Draw a pie chart'),
          annotations: [],
          attachments: [attachment]
        }
      })
    )

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    currentSession = session('idle')
    act(() => {
      hook.rerender(
        options(currentSession, {
          ...input,
          activeSession: currentSession,
          promptInFlightSessionIds: [],
          getSession: () => currentSession,
          runtime: input.runtime
        })
      )
    })

    expect(hook.result.current.items[0]).toMatchObject({
      text: 'Draw a pie chart',
      attachmentCount: 1,
      phase: 'error',
      error: { kind: 'delivery-unconfirmed' }
    })
    expect(sendMessage).not.toHaveBeenCalled()
    expect(input.runtime.steerFollowUp).toHaveBeenCalledOnce()
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
  })

  it('keeps a generic admission miss when Send now fails without a new session error', async () => {
    const staleError = 'Agent session resume failed: reply was never sent'
    const attachment = {
      id: 'upload-1',
      sessionId: 'session-a',
      name: 'data.csv',
      originalName: 'data.csv',
      path: '/tmp/data.csv',
      mimeType: 'text/csv',
      size: 12
    }
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    let finishSteer!: (result: { injected: false; reason: 'not-advertised' }) => void
    const sendMessage = vi.fn(async () => undefined)
    const steerFollowUp = vi.fn(
      () =>
        new Promise<{ injected: false; reason: 'not-advertised' }>((resolve) => {
          finishSteer = resolve
        })
    )
    const input = options(currentSession, {
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      },
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage,
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('Draw a pie chart'),
        snapshot: {
          draftKey: 'session-a',
          version: 1,
          doc: textDoc('Draw a pie chart'),
          annotations: [],
          attachments: [attachment]
        }
      })
    )

    let sendNow!: Promise<void>
    act(() => {
      sendNow = hook.result.current.actions.sendNow(hook.result.current.items[0].id)
    })
    await vi.waitFor(() => expect(steerFollowUp).toHaveBeenCalledOnce())

    currentSession = {
      ...session('error'),
      error: staleError,
      failure: { category: 'internal' as const, diagnostics: {} },
      updatedAt: 1
    }
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        subscribeSessionChanges: input.subscribeSessionChanges,
        runtime: input.runtime
      })
    )
    act(() => notifySessionChanged?.())

    await act(async () => {
      finishSteer({ injected: false, reason: 'not-advertised' })
      await sendNow
    })

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(hook.result.current.items[0]).toMatchObject({
        text: 'Draw a pie chart',
        attachmentCount: 1,
        phase: 'error',
        error: { kind: 'send', detail: 'The queued message was not admitted.' }
      })
    )
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
  })

  it.each(['idle', 'error'] as const)(
    'steers Send now into the owned prompt despite a durable %s projection',
    async (status) => {
      const activeSession = { ...session(status), agentPromptInFlight: true }
      const steerFollowUp = vi.fn(async () => ({
        injected: true as const,
        transport: 'acp-steering' as const,
        messageId: 'steered-follow-up'
      }))
      const input = options(activeSession, {
        promptInFlightSessionIds: [],
        runtime: { sendMessage: vi.fn(), cancelRun: vi.fn(), steerFollowUp }
      })
      const hook = renderController(input)
      mounted.push(hook)

      await act(async () => {
        hook.result.current.lifecycle.enqueue({ ...admission('follow up'), session: activeSession })
      })
      expect(hook.result.current.items).toHaveLength(1)
      await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

      expect(steerFollowUp).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: activeSession.id, text: 'follow up' })
      )
      expect(hook.result.current.items).toEqual([])
      expect(input.runtime.sendMessage).not.toHaveBeenCalled()
      expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    }
  )

  it('pauses dispatch while a permission request is pending', async () => {
    const idle = session('idle')
    let permissionPending = true
    const input = options(idle, {
      hasPendingPermissionRequest: () => permissionPending
    })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => hook.result.current.lifecycle.enqueue({ ...admission('wait'), session: idle }))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    permissionPending = false
    hook.rerender(options(idle, { ...input, hasPendingPermissionRequest: () => permissionPending }))

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('keeps a queued prompt blocked while a durable permission response is in flight', async () => {
    const pendingPermissionSession = sessionWithPendingPermission('error')
    const input = options(pendingPermissionSession, {
      // The approval card is hidden optimistically as soon as the user responds. The durable
      // Session authority remains pending until Main settles that response.
      hasPendingPermissionRequest: () => false
    })
    const hook = renderController(input)
    mounted.push(hook)

    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('wait for approval'),
        session: pendingPermissionSession
      })
    )

    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items).toEqual([
      expect.objectContaining({ text: 'wait for approval', phase: 'queued' })
    ])
  })

  it('pauses dispatch until the captured Specialist is ready', async () => {
    const idle = session('idle')
    let specialistReady = false
    const input = options(idle, { isSpecialistReady: () => specialistReady })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => hook.result.current.lifecycle.enqueue({ ...admission('wait'), session: idle }))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    specialistReady = true
    hook.rerender(options(idle, { ...input, isSpecialistReady: () => specialistReady }))
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('retains a queued prompt when its captured Specialist changes', async () => {
    const running = session('running')
    let currentSession = running
    const input = options(running, { getSession: () => currentSession })
    const hook = renderController(input)
    mounted.push(hook)

    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('stay bound'),
        session: running,
        specialistId: undefined
      })
    )
    currentSession = { ...running, status: 'idle', specialistId: 'specialist-b' }
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )

    await vi.waitFor(() => expect(hook.result.current.items[0].phase).toBe('error'))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('retains a queued prompt when its captured permission profile changes', async () => {
    const running = { ...session('running'), permissionProfile: 'full' as const }
    let currentSession: ChatSession = running
    const input = options(running, { getSession: () => currentSession })
    const hook = renderController(input)
    mounted.push(hook)

    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('keep permissions'),
        session: running,
        permissionProfile: 'full'
      })
    )
    currentSession = { ...running, status: 'idle', permissionProfile: 'auto' }
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )

    await vi.waitFor(() => expect(hook.result.current.items[0].phase).toBe('error'))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('discards remaining snapshots when a settled dispatch loses its Session', async () => {
    const idle = session('idle')
    let currentSession: ChatSession | undefined = idle
    const input = options(idle, { getSession: () => currentSession })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => {
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: idle })
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: idle })
    })
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(hook.result.current.items.map((item) => item.text)).toEqual(['second'])
    )

    currentSession = undefined
    hook.rerender(options(idle, { ...input, getSession: () => currentSession }))

    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
    expect(input.composer.discardSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ doc: textDoc('second') })
    )
  })

  it('discards snapshots after an in-flight dispatch settles for a deleted Session', async () => {
    const idle = session('idle')
    let currentSession: ChatSession | undefined = idle
    let rejectSend!: (error: Error) => void
    const input = options(idle, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(
          () =>
            new Promise<never>((_, reject) => {
              rejectSend = reject
            })
        )
      }
    })
    const hook = renderController(input)
    mounted.push(hook)

    act(() => {
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: idle })
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: idle })
    })
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())

    currentSession = undefined
    hook.rerender(options(idle, { ...input, getSession: () => currentSession }))
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()

    await act(async () => rejectSend(new Error('Session deleted')))
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
    expect(input.composer.discardSnapshot).toHaveBeenCalledTimes(2)
  })

  it('keeps Send now queued until the current run finishes when native follow-up is unavailable', async () => {
    const order: string[] = []
    let currentSession = session()
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => {
          order.push('cancel')
          currentSession = session('idle')
        }),
        sendMessage: vi.fn(async () => {
          order.push('send')
          return { sessionId: 'session-a', messageId: 'message-sent' }
        })
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('wait')))

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(order).toEqual([])
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      text: 'wait',
      phase: 'queued',
      deferredUntilIdle: true
    })
    expect(hook.result.current.announcement).toBe(
      'Queued message will send after the current run finishes.'
    )

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(order).toEqual(['send']))
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
  })

  it('keeps Send now queued while a durable permission response is in flight', async () => {
    const pendingPermissionSession = sessionWithPendingPermission()
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(pendingPermissionSession, {
      getSession: () => pendingPermissionSession,
      hasPendingPermissionRequest: () => false,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('wait for approval'),
        session: pendingPermissionSession
      })
    )

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    expect(steerFollowUp).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      text: 'wait for approval',
      phase: 'queued',
      deferredUntilIdle: true
    })
  })

  it('serializes Send now behind an in-flight admission', async () => {
    let currentSession = session('idle')
    const completions: Array<() => void> = []
    const sendMessage = vi.fn(
      () =>
        new Promise<{ sessionId: string; messageId: string }>((resolve) => {
          completions.push(() => resolve({ sessionId: 'session-a', messageId: 'message-sent' }))
        })
    )
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => {
          currentSession = session('idle')
        }),
        sendMessage
      }
    })
    const hook = renderController(input)
    mounted.push(hook)

    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: currentSession })
    )
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: currentSession })
    )

    const secondId = hook.result.current.items[1].id
    let sendNow!: Promise<void>
    act(() => {
      sendNow = hook.result.current.actions.sendNow(secondId)
    })
    expect(sendMessage).toHaveBeenCalledOnce()

    currentSession = session('running')
    await act(async () => {
      completions[0]()
      await sendNow
    })
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(hook.result.current.items.map((item) => item.text)).toEqual(['second'])
    expect(hook.result.current.items[0]?.phase).toBe('queued')

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
    await act(async () => completions[1]())
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
  })

  it('does not cancel the current run when native follow-up is unavailable', async () => {
    const input = options(session(), {
      runtime: {
        cancelRun: vi.fn(async () => {
          throw new Error('runtime refused cancellation')
        }),
        sendMessage: vi.fn()
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('keep me')))

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    expect(hook.result.current.items).toHaveLength(1)
    expect(hook.result.current.items[0]).toMatchObject({
      text: 'keep me',
      phase: 'queued',
      deferredUntilIdle: true
    })
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('rejects Send now when the queued item no longer matches the live session', async () => {
    let currentSession = session()
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('steer me')))

    currentSession = { ...currentSession, specialistId: 'specialist-b' }
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        getSession: () => currentSession
      })
    )

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(steerFollowUp).not.toHaveBeenCalled()
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      text: 'steer me',
      phase: 'error',
      error: { kind: 'send' }
    })
  })

  it('claims Send now before waiting so a second click cannot inject twice', async () => {
    const completions: Array<() => void> = []
    const sendMessage = vi.fn(
      () =>
        new Promise<{ sessionId: string; messageId: string }>((resolve) => {
          completions.push(() => resolve({ sessionId: 'session-a', messageId: 'message-sent' }))
        })
    )
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    let currentSession = session('idle')
    const input = options(currentSession, {
      promptInFlightSessionIds: [],
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage,
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('first'), session: currentSession })
    )
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    act(() =>
      hook.result.current.lifecycle.enqueue({ ...admission('second'), session: currentSession })
    )

    const secondId = hook.result.current.items[1].id
    let firstSendNow!: Promise<void>
    let secondSendNow!: Promise<void>
    act(() => {
      firstSendNow = hook.result.current.actions.sendNow(secondId)
    })
    expect(hook.result.current.items[0]).toMatchObject({ text: 'second', phase: 'sending' })
    act(() => {
      secondSendNow = hook.result.current.actions.sendNow(secondId)
    })

    currentSession = session()
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        getSession: () => currentSession
      })
    )
    await act(async () => {
      completions[0]()
      await firstSendNow
      await secondSendNow
    })
    expect(steerFollowUp).toHaveBeenCalledOnce()
    expect(hook.result.current.items).toEqual([])
  })

  it('injects Send now through native follow-up without interrupting', async () => {
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(session(), {
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('steer me')))

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    expect(steerFollowUp).toHaveBeenCalledWith({
      agentConfiguration: admission('').agentConfiguration,
      sessionId: 'session-a',
      text: 'steer me',
      parts: textDoc('steer me').nodes
    })
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(input.composer.discardSnapshot).not.toHaveBeenCalled()
    expect(hook.result.current.items).toEqual([])
  })

  it('defers annotation Send now until idle instead of losing structured context in steering', async () => {
    const steerFollowUp = vi.fn()
    const input = options(session(), {
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = admission('')
    queued.snapshot.annotations = [
      {
        id: 'annotation-1',
        kind: 'text',
        target: 'agent',
        quote: 'Quoted Agent evidence',
        source: {
          kind: 'agent-message',
          sessionId: 'session-a',
          messageId: 'agent-message-1'
        }
      }
    ]
    act(() => hook.result.current.lifecycle.enqueue(queued))

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    expect(steerFollowUp).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items).toEqual([
      expect.objectContaining({ phase: 'queued', deferredUntilIdle: true })
    ])
  })

  it('defers a queued PDF snapshot until idle instead of steering mutable context mid-turn', async () => {
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(session(), {
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = admission('read this paper')
    queued.snapshot.pdfContext = {
      version: 1,
      bindings: [
        {
          version: 1,
          bindingId: 'binding-1',
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'source-session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }
    act(() => hook.result.current.lifecycle.enqueue(queued))

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    expect(steerFollowUp).not.toHaveBeenCalled()
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      phase: 'queued',
      deferredUntilIdle: true
    })
  })

  it('defers pending Reading PDF selections until their normal send path can link them', async () => {
    let currentSession = session()
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(async () => ({
          sessionId: 'session-a',
          messageId: 'message-sent'
        })),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    const queued = admission('read these papers')
    queued.snapshot.pendingPdfContextAttachmentIds = ['upload-1']
    queued.snapshot.pendingPdfContextVersions = [
      {
        sourceKind: 'artifact-version',
        sourceFileId: 'artifact-1',
        sourceVersionId: 'version-1'
      }
    ]
    queued.snapshot.pdfProseReadingSelections = [
      {
        source: { attachmentId: 'upload-1' },
        proseRegions: [{ page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }]
      }
    ]
    act(() => hook.result.current.lifecycle.enqueue(queued))
    // A later preview edit cannot replace the queued send's captured reading policy.
    act(() =>
      usePreviewWorkbenchStore
        .getState()
        .setPdfProseRegions('staged:upload-1', [
          { ...queued.snapshot.pdfProseReadingSelections![0].proseRegions[0], split: 0.6 }
        ])
    )

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))

    expect(steerFollowUp).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      phase: 'queued',
      deferredUntilIdle: true
    })

    currentSession = session('idle')
    hook.rerender({
      ...input,
      activeSession: currentSession,
      getSession: () => currentSession,
      promptInFlightSessionIds: []
    })

    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
    expect(input.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        pdfProseReadingSelections: queued.snapshot.pdfProseReadingSelections,
        pendingPdfContextAttachmentIds: ['upload-1'],
        pendingPdfContextVersions: [
          {
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-1',
            sourceVersionId: 'version-1'
          }
        ]
      })
    )
  })

  it('requeues when native follow-up is refused instead of interrupting', async () => {
    let currentSession = session()
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        cancelRun: vi.fn(async () => {
          currentSession = session('idle')
        }),
        sendMessage: vi.fn(async () => ({ sessionId: 'session-a', messageId: 'message-sent' })),
        steerFollowUp: vi.fn(async () => ({
          injected: false as const,
          reason: 'not-advertised' as const
        }))
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('fallback')))

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      text: 'fallback',
      phase: 'queued',
      deferredUntilIdle: true
    })

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(input.runtime.sendMessage).toHaveBeenCalledOnce())
  })

  it('drains after native follow-up refusal when the run finished during inject', async () => {
    let currentSession = session()
    let notifySessionChanged: (() => void) | undefined
    let finishSteer!: (result: { injected: false; reason: 'not-advertised' }) => void
    const sendMessage = vi.fn(async () => ({ sessionId: 'session-a', messageId: 'message-sent' }))
    const steerFollowUp = vi.fn(
      () =>
        new Promise<{ injected: false; reason: 'not-advertised' }>((resolve) => {
          finishSteer = resolve
        })
    )
    const input = options(currentSession, {
      getSession: () => currentSession,
      subscribeSessionChanges: (listener) => {
        notifySessionChanged = listener
        return () => {
          notifySessionChanged = undefined
        }
      },
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage,
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('late drain')))

    let sendNow!: Promise<void>
    act(() => {
      sendNow = hook.result.current.actions.sendNow(hook.result.current.items[0].id)
    })
    await vi.waitFor(() => expect(steerFollowUp).toHaveBeenCalledOnce())
    expect(hook.result.current.items[0]).toMatchObject({ text: 'late drain', phase: 'sending' })

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        subscribeSessionChanges: input.subscribeSessionChanges,
        runtime: input.runtime
      })
    )
    act(() => notifySessionChanged?.())
    expect(sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0].phase).toBe('sending')

    await act(async () => {
      finishSteer({ injected: false, reason: 'not-advertised' })
      await sendNow
    })

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
  })

  it('injects a queued item with attachments through native follow-up', async () => {
    const attachment = {
      id: 'upload-1',
      sessionId: 'session-a',
      name: 'notes.md',
      originalName: 'notes.md',
      path: '/tmp/notes.md',
      mimeType: 'text/markdown',
      size: 12
    }
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(session(), {
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('with file'),
        snapshot: {
          draftKey: 'session-a',
          version: 1,
          doc: textDoc('with file'),
          annotations: [],
          attachments: [attachment]
        }
      })
    )

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(steerFollowUp).toHaveBeenCalledWith({
      agentConfiguration: admission('').agentConfiguration,
      sessionId: 'session-a',
      text: 'with file',
      attachments: [attachment],
      parts: textDoc('with file').nodes
    })
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items).toEqual([])
  })

  it('injects a queued item with forced Skills through native follow-up', async () => {
    const steerFollowUp = vi.fn(async () => ({
      injected: true as const,
      transport: 'acp-steering' as const,
      messageId: 'message-steer'
    }))
    const input = options(session(), {
      runtime: {
        cancelRun: vi.fn(async () => undefined),
        sendMessage: vi.fn(),
        steerFollowUp
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('use research'),
        forcedSkillIds: ['research']
      })
    )

    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(steerFollowUp).toHaveBeenCalledWith({
      agentConfiguration: admission('').agentConfiguration,
      sessionId: 'session-a',
      text: 'use research',
      forcedSkillIds: ['research'],
      parts: textDoc('use research').nodes
    })
    expect(input.runtime.cancelRun).not.toHaveBeenCalled()
    expect(hook.result.current.items).toEqual([])
  })

  it('admits automatic Compute analysis behind an earlier queued user Message', async () => {
    let currentSession = session('running')
    const sendMessage = vi.fn(async (input: { attribution?: { feature?: string } }) => {
      currentSession = session('running')
      return {
        sessionId: 'session-a',
        messageId: input.attribution ? 'compute-message' : 'user-message'
      }
    })
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('user queued first')))

    let automatic!: Promise<{ sessionId: string; messageId: string } | undefined>
    act(() => {
      automatic = hook.result.current.lifecycle.enqueueApplication({
        session: currentSession,
        text: 'Analyze job-1.',
        attribution: {
          kind: 'application',
          feature: 'compute',
          purpose: 'job-completion-analysis',
          deliveryKey: 'compute_done:session-a:job-1',
          jobIds: ['job-1']
        }
      })
    })
    expect(hook.result.current.items.map((item) => item.text)).toEqual(['user queued first'])
    expect(hook.result.current.hasPendingWork).toBe(true)

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
    expect(sendMessage.mock.calls[0]?.[0].attribution).toBeUndefined()

    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: ['session-a'],
        getSession: () => currentSession
      })
    )
    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
    await expect(automatic).resolves.toEqual({
      sessionId: 'session-a',
      messageId: 'compute-message'
    })
    expect(sendMessage.mock.calls[1]?.[0]).toMatchObject({
      attribution: { deliveryKey: 'compute_done:session-a:job-1' },
      requireExistingSession: true
    })
  })

  it('holds automatic Compute analysis behind an active turn and admits it once', async () => {
    let currentSession = session('running')
    const sendMessage = vi.fn(async () => ({
      sessionId: 'session-a',
      messageId: 'compute-message'
    }))
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
    })
    const hook = renderController(input)
    mounted.push(hook)

    const completion = hook.result.current.lifecycle.enqueueApplication({
      session: currentSession,
      text: 'Analyze job-1.',
      attribution: {
        kind: 'application',
        feature: 'compute',
        purpose: 'job-completion-analysis',
        deliveryKey: 'compute_done:session-a:job-1',
        jobIds: ['job-1']
      }
    })

    await Promise.resolve()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.hasPendingWork).toBe(true)

    currentSession = session('idle')
    hook.rerender(
      options(currentSession, {
        ...input,
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession
      })
    )

    await expect(completion).resolves.toEqual({
      sessionId: 'session-a',
      messageId: 'compute-message'
    })
    expect(sendMessage).toHaveBeenCalledOnce()
  })

  it('rejects an automatic delivery when its bound Message Branch changes before dispatch', async () => {
    let currentSession = session('running')
    const sendMessage = vi.fn(async () => ({
      sessionId: 'session-a',
      messageId: 'compute-message'
    }))
    const hook = renderController(
      options(currentSession, {
        getSession: () => currentSession,
        runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
      })
    )
    mounted.push(hook)

    let completion!: Promise<{ sessionId: string; messageId: string } | undefined>
    act(() => {
      completion = hook.result.current.lifecycle.enqueueApplication({
        session: currentSession,
        text: 'Analyze job-1.',
        attribution: {
          kind: 'application',
          feature: 'compute',
          purpose: 'job-completion-analysis',
          deliveryKey: 'compute_done:session-a:job-1',
          jobIds: ['job-1']
        }
      })
    })
    expect(hook.result.current.items).toEqual([])
    expect(hook.result.current.hasPendingWork).toBe(true)

    const graph = currentSession.conversationGraph!
    currentSession = {
      ...session('idle'),
      conversationGraph: {
        ...graph,
        frames: graph.frames.map((frame) =>
          frame.id === graph.activeFrameId ? { ...frame, activeBranchId: 'branch-b' } : frame
        ),
        branches: [
          ...graph.branches,
          {
            id: 'branch-b',
            agentFrameId: graph.activeFrameId,
            headMessageId: 'message-b',
            createdAt: 2,
            updatedAt: 2
          }
        ]
      }
    }
    hook.rerender(
      options(currentSession, {
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
      })
    )

    await expect(completion).resolves.toBeUndefined()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.hasPendingWork).toBe(false)
  })

  it.each([
    [
      'permission profile',
      (value: ChatSession): ChatSession => ({ ...value, permissionProfile: 'auto' })
    ],
    [
      'Specialist',
      (value: ChatSession): ChatSession => ({ ...value, specialistId: 'specialist-b' })
    ],
    [
      'agent framework',
      (value: ChatSession): ChatSession => ({ ...value, agentFrameworkId: 'claude-code' })
    ],
    [
      'agent backend',
      (value: ChatSession): ChatSession => ({ ...value, agentBackendId: 'backend-b' })
    ],
    [
      'agent configuration',
      (value: ChatSession): ChatSession => ({
        ...value,
        agentConfiguration: {
          providerId: 'openai',
          model: 'gpt-5',
          reasoningEffort: 'high'
        }
      })
    ]
  ])('rejects automatic delivery after its captured %s changes', async (_label, mutate) => {
    let currentSession = session('running')
    const sendMessage = vi.fn(async () => ({
      sessionId: 'session-a',
      messageId: 'compute-message'
    }))
    const hook = renderController(
      options(currentSession, {
        getSession: () => currentSession,
        runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
      })
    )
    mounted.push(hook)
    const completion = hook.result.current.lifecycle.enqueueApplication({
      session: currentSession,
      text: 'Analyze job-1.',
      attribution: {
        kind: 'application',
        feature: 'compute',
        purpose: 'job-completion-analysis',
        deliveryKey: 'compute_done:session-a:job-1',
        jobIds: ['job-1']
      }
    })

    currentSession = mutate({ ...currentSession, status: 'idle' })
    hook.rerender(
      options(currentSession, {
        activeSession: currentSession,
        promptInFlightSessionIds: [],
        getSession: () => currentSession,
        runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
      })
    )

    await expect(completion).resolves.toBeUndefined()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.hasPendingWork).toBe(false)
  })

  it('coalesces duplicate in-memory admission for the same Compute delivery key', async () => {
    const idle = session('idle')
    const sendMessage = vi.fn(async () => ({
      sessionId: 'session-a',
      messageId: 'compute-message'
    }))
    const hook = renderController(
      options(idle, {
        getSession: () => idle,
        runtime: { cancelRun: vi.fn(async () => undefined), sendMessage }
      })
    )
    mounted.push(hook)
    const application = {
      session: idle,
      text: 'Analyze job-1.',
      attribution: {
        kind: 'application' as const,
        feature: 'compute' as const,
        purpose: 'job-completion-analysis' as const,
        deliveryKey: 'compute_done:session-a:job-1',
        jobIds: ['job-1']
      }
    }

    const first = hook.result.current.lifecycle.enqueueApplication(application)
    const duplicate = hook.result.current.lifecycle.enqueueApplication(application)

    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      { sessionId: 'session-a', messageId: 'compute-message' },
      { sessionId: 'session-a', messageId: 'compute-message' }
    ])
    expect(sendMessage).toHaveBeenCalledOnce()
  })
})

describe('Send now with the native follow-up lifecycle', () => {
  it('steers a session reference without accompanying text', async () => {
    const steerFollowUp = vi.fn(async () => ({
      injected: false as const,
      reason: 'prompt-required' as const
    }))
    const hook = renderController(
      options(session(), {
        runtime: { sendMessage: vi.fn(), cancelRun: vi.fn(), steerFollowUp }
      })
    )
    mounted.push(hook)
    const item = admission('')
    const part = { type: 'session' as const, sessionId: 'session-b', title: 'Notes' }
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...item,
        snapshot: { ...item.snapshot, doc: { nodes: [part] } }
      })
    )
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(steerFollowUp).toHaveBeenCalledWith(expect.objectContaining({ parts: [part] }))
  })

  it.each([
    ['not advertised', 'retry'],
    ['method not found', 'retry'],
    ['invalid params', 'retry'],
    ['CodeBuddy refusal', 'retry'],
    ['promptRequired', 'retry'],
    ['injected', 'accepted'],
    ['startedNewTurn', 'hold'],
    ['lost outcome', 'hold'],
    ['publication failure', 'hold']
  ] as const)('handles %s after a stop or natural completion', async (reply, action) => {
    for (const stopped of [true, false]) {
      const agentFrameworkId = reply === 'CodeBuddy refusal' ? 'codebuddy' : 'claude-code'
      let currentSession: ChatSession = { ...session('running'), agentFrameworkId }
      const turn = new AbortController()
      const request = vi.fn(async () => {
        if (reply === 'method not found') throw RequestError.methodNotFound('_session/steering')
        if (reply === 'invalid params') throw RequestError.invalidParams()
        if (reply === 'CodeBuddy refusal') return { steered: false }
        if (reply === 'lost outcome') return {}
        return { outcome: reply === 'publication failure' ? 'injected' : reply }
      })
      const publishUserMessage = vi.fn(() => {
        if (reply === 'publication failure') throw new Error('Local save failed')
      })
      const workflow = new AcpNativeFollowUpWorkflow({
        runtimeSessions: { canSteer: async () => true, admitSteering: () => 'live' },
        connection: () => ({ agent: { request } }) as never,
        capabilities: () => ({
          close: true,
          delete: true,
          resume: true,
          steering: reply !== 'not advertised' && agentFrameworkId !== 'codebuddy'
        }),
        frameworkId: () => agentFrameworkId,
        openCodeUsageApi: () => undefined,
        activeProviderSessionId: () => 'provider-1',
        hasLivePrompt: () => currentSession.status === 'running',
        hasPendingPermission: () => false,
        livePrompt: () => ({ turnToken: 'turn-1', signal: turn.signal, promptMessageId: 'A' }),
        sessionCwd: () => '/workspace',
        publishUserMessage
      })
      const sendMessage = vi.fn(async () => ({ sessionId: 'session-a', messageId: 'sent' }))
      const input = options(currentSession, {
        getSession: () => currentSession,
        runtime: {
          sendMessage,
          cancelRun: vi.fn(),
          steerFollowUp: (request) => workflow.steerFollowUp(request)
        }
      })
      const hook = renderController(input)
      mounted.push(hook)
      act(() =>
        hook.result.current.lifecycle.enqueue({ ...admission('B'), session: currentSession })
      )
      const id = hook.result.current.items[0].id
      await act(async () => hook.result.current.actions.sendNow(id))
      expect(sendMessage).not.toHaveBeenCalled()
      expect(input.runtime.cancelRun).not.toHaveBeenCalled()
      if (action === 'retry') {
        expect(hook.result.current.items).toMatchObject([{ id, text: 'B', phase: 'queued' }])
      } else if (action === 'hold') {
        act(() =>
          hook.result.current.lifecycle.enqueue({ ...admission('C'), session: currentSession })
        )
      } else {
        expect(hook.result.current.items).toEqual([])
      }
      if (stopped) turn.abort()
      workflow.releaseTurn('session-a', 'turn-1')
      currentSession = { ...currentSession, status: 'idle' }
      for (const updatedAt of [2, 3]) {
        currentSession = { ...currentSession, updatedAt }
        await act(async () => {
          hook.rerender({ ...input, activeSession: currentSession, promptInFlightSessionIds: [] })
        })
      }
      if (action === 'hold') {
        expect(hook.result.current.items).toMatchObject([
          { id, text: 'B', phase: 'error', error: { kind: 'delivery-unconfirmed' } },
          { text: 'C', phase: 'queued' }
        ])
      }
      expect(request).toHaveBeenCalledTimes(reply === 'not advertised' ? 0 : 1)
      expect(publishUserMessage).toHaveBeenCalledTimes(
        reply === 'injected' || reply === 'publication failure' ? 1 : 0
      )
      if (action === 'retry') {
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'B' }))
      } else {
        expect(sendMessage).not.toHaveBeenCalled()
      }
    }
  })

  it.each([
    ['open-science-agent', 'lost reply', true],
    ['open-science-agent', 'explicit refusal', false],
    ['claude-code', 'lost reply', true],
    ['claude-code', 'missing reason', true],
    ['claude-code', 'missing message ID', true]
  ] as const)(
    'handles a %s renderer %s when the live run becomes idle',
    async (agentFrameworkId, reply, holdsMessage) => {
      let currentSession: ChatSession = { ...session('running'), agentFrameworkId }
      const response = Promise.withResolvers<AcpSteerFollowUpResult>()
      const steerFollowUp = vi.fn(() => response.promise)
      const sendMessage = vi.fn(async () => ({ sessionId: 'session-a', messageId: 'sent' }))
      const input = options(currentSession, {
        getSession: () => currentSession,
        runtime: { steerFollowUp, sendMessage, cancelRun: vi.fn() }
      })
      const hook = renderController(input)
      mounted.push(hook)
      const text = 'Use the corrected analysis.'
      act(() =>
        hook.result.current.lifecycle.enqueue({ ...admission(text), session: currentSession })
      )
      const id = hook.result.current.items[0].id
      let sending!: Promise<void>
      act(() => {
        sending = hook.result.current.actions.sendNow(id)
      })
      expect(steerFollowUp).toHaveBeenCalledOnce()
      currentSession = { ...currentSession, status: 'idle' }
      hook.rerender({ ...input, activeSession: currentSession, promptInFlightSessionIds: [] })
      await act(async () => {
        if (reply === 'lost reply') response.reject(new Error('Web RPC response lost'))
        else if (reply === 'missing reason')
          response.resolve({ injected: false } as AcpSteerFollowUpResult)
        else if (reply === 'missing message ID')
          response.resolve({ injected: true } as AcpSteerFollowUpResult)
        else response.resolve({ injected: false, reason: 'prompt-required' })
        await sending
      })
      if (holdsMessage) {
        expect(hook.result.current.items).toMatchObject([
          { id, text, phase: 'error', error: { kind: 'delivery-unconfirmed' } }
        ])
        await act(async () => hook.result.current.actions.sendNow(id))
        expect(sendMessage).not.toHaveBeenCalled()
      } else {
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text }))
      }
      expect(steerFollowUp).toHaveBeenCalledOnce()
    }
  )

  it('keeps steering recoverable without retrying when the built-in agent consumed it and lost the reply', async () => {
    let currentSession: ChatSession = {
      ...session('running'),
      agentFrameworkId: 'open-science-agent'
    }
    const consumed = Promise.withResolvers<unknown>()
    const disconnected = Promise.withResolvers<void>()
    const request = vi.fn(async (_method: string, params: unknown) => {
      consumed.resolve(params)
      await disconnected.promise
      throw new Error('ACP connection closed before acknowledgement')
    })
    const publishUserMessage = vi.fn()
    const workflow = new AcpNativeFollowUpWorkflow({
      runtimeSessions: { canSteer: async () => true, admitSteering: () => 'live' },
      connection: () => ({ agent: { request } }) as never,
      capabilities: () => ({ close: true, delete: true, resume: true, steering: true }),
      frameworkId: () => 'open-science-agent',
      openCodeUsageApi: () => undefined,
      activeProviderSessionId: () => 'provider-1',
      hasLivePrompt: () => currentSession.status === 'running',
      hasPendingPermission: () => false,
      livePrompt: () => ({
        turnToken: 'turn-1',
        signal: new AbortController().signal,
        promptMessageId: 'message-a'
      }),
      sessionCwd: () => '/workspace',
      publishUserMessage
    })
    const sendMessage = vi.fn(async () => ({ sessionId: 'session-a', messageId: 'sent' }))
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        sendMessage,
        cancelRun: vi.fn(),
        steerFollowUp: (request) => workflow.steerFollowUp(request)
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    const text = 'Exclude the calibration samples.'
    act(() => hook.result.current.lifecycle.enqueue(admission(text)))
    const id = hook.result.current.items[0].id
    let sending!: Promise<void>
    act(() => {
      sending = hook.result.current.actions.sendNow(id)
    })
    expect(await consumed.promise).toMatchObject({ prompt: [{ type: 'text', text }] })
    await act(async () => hook.result.current.actions.sendNow(id))
    currentSession = { ...currentSession, status: 'idle' }
    hook.rerender({ ...input, activeSession: currentSession, promptInFlightSessionIds: [] })
    await act(async () => {
      disconnected.resolve()
      await sending
    })
    const unconfirmed = {
      id,
      text,
      phase: 'error',
      error: { kind: 'delivery-unconfirmed' }
    }
    expect(hook.result.current.items).toMatchObject([unconfirmed])
    expect(hook.result.current.hasPendingWork).toBe(true)
    act(() => hook.result.current.actions.edit(id))
    await act(async () => hook.result.current.actions.sendNow(id))
    expect(input.composer.restoreQueuedDraft).not.toHaveBeenCalled()
    act(() => hook.result.current.actions.remove(id))
    expect(hook.result.current.items).toEqual([])
    act(() => hook.result.current.actions.undoRemove?.(id))
    expect(hook.result.current.items).toMatchObject([unconfirmed])
    expect(request).toHaveBeenCalledOnce()
    expect(publishUserMessage).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('releases a stopped turn without waiting for preparation or sending the old payload twice', async () => {
    let currentSession = session('running')
    const turn = new AbortController()
    let finishPreparation!: (value: { prompt: []; close: () => void }) => void
    const close = vi.fn()
    const request = vi.fn(async () => ({ outcome: 'injected' }))
    const workflow = new AcpNativeFollowUpWorkflow({
      runtimeSessions: { canSteer: async () => true, admitSteering: () => 'live' },
      connection: () => ({ agent: { request } }) as never,
      capabilities: () => ({ close: true, delete: true, resume: true, steering: true }),
      frameworkId: () => 'claude-code',
      openCodeUsageApi: () => undefined,
      activeProviderSessionId: () => 'provider-1',
      hasLivePrompt: () => currentSession.status === 'running',
      hasPendingPermission: () => false,
      livePrompt: () => ({
        turnToken: 'turn-1',
        signal: turn.signal,
        promptMessageId: 'message-a'
      }),
      sessionCwd: () => '/workspace',
      publishUserMessage: vi.fn(),
      prepareFollowUp: () =>
        new Promise((resolve) => {
          finishPreparation = resolve
        })
    })
    const sendMessage = vi.fn(async () => ({ sessionId: 'session-a', messageId: 'sent' }))
    const input = options(currentSession, {
      getSession: () => currentSession,
      runtime: {
        sendMessage,
        cancelRun: vi.fn(),
        steerFollowUp: (input) => workflow.steerFollowUp(input)
      }
    })
    const hook = renderController(input)
    mounted.push(hook)
    act(() => hook.result.current.lifecycle.enqueue(admission('continue')))
    let sending!: Promise<void>
    act(() => {
      sending = hook.result.current.actions.sendNow(hook.result.current.items[0].id)
    })
    currentSession = session('idle')
    hook.rerender({ ...input, activeSession: currentSession, promptInFlightSessionIds: [] })
    await act(async () => {
      turn.abort()
      await sending
    })
    await vi.waitFor(() => expect(hook.result.current.items).toEqual([]))
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'continue' }))
    expect(request).not.toHaveBeenCalled()
    await act(async () => {
      finishPreparation({ prompt: [], close })
    })
    expect(close).toHaveBeenCalledOnce()
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })
})

it.each([false, true])(
  'pauses queued prompts until explicit retry after validation (unrelated model failure: %s)',
  async (unrelatedFailure) => {
    const { useSettingsStore } = await import('@/stores/settings-store')
    const account = {
      id: 'reauth',
      type: 'codex-isolated' as const,
      name: 'Codex',
      hasKey: true,
      needsKey: false,
      models: [],
      supportsImageInput: true,
      lastValidatedAt: 1
    }
    useSettingsStore.setState({ providers: [account] })
    const failed = {
      ...session('error'),
      error: 'Authentication required',
      updatedAt: 20,
      agentConfiguration: { providerId: account.id, reasoningEffort: 'default' as const }
    }
    failed.conversationGraph!.branches[0].headMessageId = undefined
    // Retain the same frame/branch identity so authentication, not a branch mismatch, blocks it.
    const running = { ...session('running'), agentConfiguration: failed.agentConfiguration }
    let current = running
    const input = options(running, { getSession: () => current })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('keep queued'),
        session: running,
        agentConfiguration: running.agentConfiguration
      })
    )
    current = failed
    hook.rerender({ ...input, activeSession: failed, promptInFlightSessionIds: [] })
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      phase: 'error',
      error: { kind: 'send', detail: 'Authentication required' }
    })
    act(() =>
      useSettingsStore.setState({
        providers: [
          {
            ...account,
            lastValidatedAt: 30,
            ...(unrelatedFailure
              ? {
                  lastValidationFailure: {
                    at: 40,
                    category: 'model-not-found' as const,
                    target: { model: 'unavailable-model' }
                  }
                }
              : {})
          }
        ]
      })
    )
    hook.rerender({ ...input, activeSession: failed, promptInFlightSessionIds: [] })
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: 'keep queued' })
    )
  }
)

it.each(['durable', 'operation'])(
  'settles automatic %s authentication failures without trapping later user messages behind an invisible queue head',
  async (source) => {
    const { useSettingsStore } = await import('@/stores/settings-store')
    const account = {
      id: 'automatic-reauth',
      type: 'codex-isolated' as const,
      name: 'Codex',
      hasKey: true,
      needsKey: false,
      models: [],
      supportsImageInput: true,
      lastValidatedAt: 1
    }
    useSettingsStore.setState({ providers: [account] })
    const running = {
      ...session('running'),
      agentConfiguration: { providerId: account.id, reasoningEffort: 'default' as const }
    }
    running.conversationGraph!.branches[0].headMessageId = undefined
    let current = running
    const input = options(running, { getSession: () => current })
    const hook = renderController(input)
    mounted.push(hook)
    const completed = vi.fn()
    act(() => {
      void hook.result.current.lifecycle
        .enqueueApplication({
          session: running,
          text: 'Analyze job-1.',
          attribution: {
            kind: 'application',
            feature: 'compute',
            purpose: 'job-completion-analysis',
            deliveryKey: 'compute_done:session-a:job-1',
            jobIds: ['job-1']
          }
        })
        .then(completed)
      hook.result.current.lifecycle.enqueue({
        ...admission('continue after sign-in'),
        session: running,
        agentConfiguration: running.agentConfiguration
      })
    })
    current =
      source === 'durable'
        ? { ...running, status: 'error', error: 'Authentication required', updatedAt: 20 }
        : { ...running, status: 'idle' }
    if (source === 'operation')
      act(() =>
        reportWorkspaceOperationError(current.id, 'Authentication required', {
          providerTarget: { providerId: account.id }
        })
      )
    hook.rerender({ ...input, activeSession: current, promptInFlightSessionIds: [] })
    await vi.waitFor(() => expect(completed).toHaveBeenCalledExactlyOnceWith(undefined))
    expect(hook.result.current.items).toEqual([
      expect.objectContaining({
        text: 'continue after sign-in',
        phase: 'error',
        error: { kind: 'send', detail: 'Authentication required' }
      })
    ])
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()

    act(() => useSettingsStore.setState({ providers: [{ ...account, lastValidatedAt: 30 }] }))
    hook.rerender({ ...input, activeSession: current, promptInFlightSessionIds: [] })
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: 'continue after sign-in' })
    )
    expect(hook.result.current.items).toEqual([])
    expect(hook.result.current.hasPendingWork).toBe(false)
  }
)

it.each([
  { target: 'healthy', currentProvider: 'healthy', needsKey: false, blocked: false },
  { target: 'healthy', currentProvider: 'failed', needsKey: false, blocked: false },
  { target: 'failed', currentProvider: 'healthy', needsKey: false, blocked: true },
  { target: 'healthy', currentProvider: 'healthy', needsKey: true, blocked: true }
])(
  'gates queued authentication by the captured send target: %j',
  async ({ target, currentProvider, needsKey, blocked }) => {
    const { useSettingsStore } = await import('@/stores/settings-store')
    const account = {
      type: 'codex-isolated' as const,
      name: 'Codex',
      hasKey: true,
      needsKey: false,
      models: [],
      supportsImageInput: true,
      lastValidatedAt: 1
    }
    useSettingsStore.setState({
      providers: [
        { ...account, id: 'failed' },
        { ...account, id: 'healthy', needsKey }
      ]
    })
    const failed: ChatSession = {
      ...session('error'),
      error: 'Authentication required',
      updatedAt: 20,
      agentConfiguration: { providerId: currentProvider, reasoningEffort: 'default' },
      messages: [
        {
          id: 'failed-prompt',
          role: 'user',
          content: 'original',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 20,
          turnOutcome: { kind: 'failed', settledAt: 20, error: 'Authentication required' }
        }
      ]
    }
    failed.conversationGraph = createLinearConversationGraph({
      sessionId: failed.id,
      messages: failed.messages,
      providerId: 'failed',
      frameworkId: 'codex',
      createdAt: 1,
      updatedAt: 20
    })
    const running = { ...failed, status: 'running' as const }
    let current = running as ChatSession
    const input = options(running, { getSession: () => current })
    const hook = renderController(input)
    mounted.push(hook)
    const configuration = { providerId: target, reasoningEffort: 'default' as const }
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('queued follow-up'),
        session: running,
        agentConfiguration: configuration
      })
    )
    current = failed
    hook.rerender({ ...input, activeSession: current, promptInFlightSessionIds: [] })
    await act(async () => {})
    if (blocked) {
      expect(input.runtime.sendMessage).not.toHaveBeenCalled()
      expect(hook.result.current.items[0]).toMatchObject({
        phase: 'error',
        error: { detail: 'Authentication required' }
      })
      await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
      expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    } else {
      expect(input.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: 'queued follow-up',
          agentConfiguration: configuration
        })
      )
    }
  }
)

it.each(['failed', 'healthy'])(
  'scopes live operation authentication to its captured provider before draining %s',
  async (target) => {
    const { useSettingsStore } = await import('@/stores/settings-store')
    const account = {
      type: 'codex-isolated' as const,
      name: 'Codex',
      hasKey: true,
      needsKey: false,
      models: [],
      supportsImageInput: true,
      lastValidatedAt: 10
    }
    useSettingsStore.setState({
      providers: [
        { ...account, id: 'failed' },
        { ...account, id: 'healthy' }
      ]
    })
    const configuration = { providerId: target, reasoningEffort: 'default' as const }
    const running = {
      ...session('running'),
      agentConfiguration: { ...configuration, providerId: 'healthy' }
    }
    let current: ChatSession = running
    const input = options(running, { getSession: () => current })
    const hook = renderController(input)
    mounted.push(hook)
    act(() =>
      hook.result.current.lifecycle.enqueue({
        ...admission('queued follow-up'),
        session: running,
        agentConfiguration: configuration
      })
    )
    act(() =>
      reportWorkspaceOperationError(
        running.id,
        'Agent session resume failed: Authentication required',
        { providerTarget: { providerId: 'failed' } }
      )
    )
    current = { ...running, status: 'idle' }
    hook.rerender({ ...input, activeSession: current, promptInFlightSessionIds: [] })
    await act(async () => {})
    if (target === 'healthy') {
      expect(input.runtime.sendMessage).toHaveBeenCalledOnce()
      return
    }
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    expect(hook.result.current.items[0]).toMatchObject({
      phase: 'error',
      error: { detail: 'Authentication required' }
    })
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    // Revalidating another account cannot release the failed target.
    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...account, id: 'failed' },
          { ...account, id: 'healthy', lastValidatedAt: 30 }
        ]
      })
    )
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...account, id: 'failed', lastValidatedAt: 30 },
          { ...account, id: 'healthy', lastValidatedAt: 30 }
        ]
      })
    )
    hook.rerender({ ...input, activeSession: current, promptInFlightSessionIds: [] })
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    // A new failure at the new validation baseline still blocks manual retry.
    act(() =>
      reportWorkspaceOperationError(running.id, 'Authentication required', {
        providerTarget: { providerId: 'failed' }
      })
    )
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.sendMessage).not.toHaveBeenCalled()
    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...account, id: 'failed', lastValidatedAt: 40 },
          { ...account, id: 'healthy', lastValidatedAt: 30 }
        ]
      })
    )
    await act(async () => hook.result.current.actions.sendNow(hook.result.current.items[0].id))
    expect(input.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agentConfiguration: configuration })
    )
  }
)
