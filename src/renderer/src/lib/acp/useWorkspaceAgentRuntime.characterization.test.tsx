// @vitest-environment jsdom

import {
  createInitialGrantedFoldersState,
  useGrantedFoldersStore
} from '../../stores/granted-folders-store'
import { join } from 'node:path'
import { act, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import {
  ACP_RESTORED_PERMISSION_CLEAR_FAILED_EVENT_TITLE,
  ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE,
  ACP_RESTORED_PERMISSION_REARM_FAILED_EVENT_TITLE,
  ACP_RESTORED_PERMISSION_SETTLED_EVENT_TITLE,
  AcpPromptPreparationError,
  type AcpPromptPreparationFailure,
  type AcpAgentRuntimeUpdate,
  type AcpCreateSessionResponse,
  type AcpPermissionRequest,
  type AcpRuntimeEvent,
  type AcpStateSnapshot
} from '../../../../shared/acp'
import {
  createInitialSessionState,
  projectSessionActionability,
  toPersistedSession,
  useSessionStore
} from '../../stores/session-store'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../shared/web-event-connection'
import {
  SESSION_SIZE_LIMIT_ERROR_CODE,
  type PersistedChatSession,
  type SaveSessionOptions
} from '../../../../shared/session-persistence'
import { createInitialSettingsState, useSettingsStore } from '../../stores/settings-store'
import { pendingSessionConversationCommands } from '../../stores/session-conversation-intents'
import { resetSessionPersistenceWriteFailuresForTests } from '../session-persistence/session-persistence'
import { resetDeferredArtifactEventsForTests } from './workspace-events'
import { acceptAcpRuntimeSnapshotRevision } from './runtime-snapshot-revision-owner'
import { useWorkspaceOperationErrors } from './workspace-operation-error'
import {
  drainWorkspaceRuntimeEventsForPersistence,
  resetWorkspaceRuntimeEventOwnerForTests
} from './workspace-runtime-event-owner'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const runtimeMock = vi.hoisted(() => ({ current: {} as unknown }))
const useAcpRuntimeMock = vi.hoisted(() => vi.fn())

vi.mock('./useAcpRuntime', () => ({
  useAcpRuntime: useAcpRuntimeMock
}))

import {
  useWorkspaceAgentRuntime,
  WorkspaceAgentRuntimeProvider,
  type WorkspaceMessageSendRecovery
} from './useWorkspaceAgentRuntime'
import type { ChatMessage, ChatSession } from '../../stores/session-store-contract'
import { docFromText } from '../../pages/workspace/composer/composer-doc'

const workspacePath = join('workspace', 'project')

const createSnapshot = (overrides: Partial<AcpStateSnapshot> = {}): AcpStateSnapshot => ({
  status: 'connected',
  cwd: workspacePath,
  sessionIds: [],
  events: [],
  pendingPermissions: [],
  pendingElicitations: [],
  permissionProfiles: {},
  permissionGrants: {},
  contextUsageBySession: {},
  promptInFlight: false,
  promptInFlightSessionIds: [],
  agentPromptInFlightSessionIds: [],
  ...overrides
})

type RuntimeMock = {
  state: AcpStateSnapshot
  reconcileSnapshot: Mock
  actionError: string | null
  actionErrorCode?: string
  clearActionError: Mock
  isConnecting: boolean
  createSession: Mock
  resumeSession: Mock
  resetSessionContext: Mock
  sendPrompt: Mock
  continueInterruptedTurn: Mock
  steerFollowUp: Mock
  compactSession: Mock
  cancel: Mock
  deleteSession: Mock
  respondToPermission: Mock
  respondToElicitation: Mock
  setPermissionProfile: Mock
  revokePermissionGrant: Mock
  subscribeRuntimeEvents?: Mock
  currentRuntimeEvents?: () => readonly AcpRuntimeEvent[]
}

const createRuntime = (state: AcpStateSnapshot): RuntimeMock => ({
  state,
  reconcileSnapshot: vi.fn(),
  actionError: null as string | null,
  clearActionError: vi.fn(),
  isConnecting: false,
  createSession: vi.fn(),
  resumeSession: vi.fn(),
  resetSessionContext: vi.fn(),
  sendPrompt: vi.fn().mockResolvedValue(state),
  continueInterruptedTurn: vi.fn().mockResolvedValue(state),
  steerFollowUp: vi.fn().mockResolvedValue({ injected: false, reason: 'not-advertised' }),
  compactSession: vi.fn(),
  cancel: vi.fn(),
  deleteSession: vi.fn(),
  respondToPermission: vi.fn().mockResolvedValue(state),
  respondToElicitation: vi.fn().mockResolvedValue(state),
  setPermissionProfile: vi.fn(),
  revokePermissionGrant: vi.fn().mockResolvedValue(state)
})

const createDeferred = <Value,>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

describe('workspace Agent Runtime hook contract', () => {
  let container: HTMLDivElement
  let root: Root
  let latest!: ReturnType<typeof useWorkspaceAgentRuntime>

  const Probe = (): JSX.Element | null => {
    latest = useWorkspaceAgentRuntime()
    return null
  }

  const render = async (onSessionSizeLimit?: (sessionId: string) => void): Promise<void> => {
    await act(async () =>
      root.render(
        <WorkspaceAgentRuntimeProvider onSessionSizeLimit={onSessionSizeLimit}>
          <Probe />
        </WorkspaceAgentRuntimeProvider>
      )
    )
  }

  const projectRestoredPermissionPending = (request: AcpPermissionRequest): void => {
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === request.sessionId
          ? {
              ...session,
              status: 'waiting-permission',
              activeRun: undefined,
              runtimeContext: {
                ...session.runtimeContext,
                version: 1,
                revision: (session.runtimeContext?.revision ?? 0) + 1,
                permission: {
                  state: 'pending',
                  request,
                  originatingPromptMessageId: session.messages[0].id,
                  fingerprint: 'a'.repeat(64),
                  createdAt: 1
                }
              }
            }
          : session
      )
    }))
  }

  const arrangeRestoredPermission = (): {
    request: AcpPermissionRequest
    runtime: RuntimeMock
  } => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the verification',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    const request: AcpPermissionRequest = {
      requestId: 'permission-restored',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run npm test',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    projectRestoredPermissionPending(request)
    const runtime = createRuntime(createSnapshot({ sessionIds: ['session-1'] }))
    runtimeMock.current = runtime
    return { request, runtime }
  }

  beforeEach(() => {
    resetSessionPersistenceWriteFailuresForTests()
    resetDeferredArtifactEventsForTests()
    resetWorkspaceRuntimeEventOwnerForTests()
    useSessionStore.setState(createInitialSessionState())
    useWorkspaceOperationErrors.setState({ errors: {} })
    useSettingsStore.setState(createInitialSettingsState())
    runtimeMock.current = createRuntime(createSnapshot())
    useAcpRuntimeMock.mockReset()
    useAcpRuntimeMock.mockImplementation(() => runtimeMock.current)
    window.api = {
      acp: { getState: vi.fn().mockResolvedValue(createSnapshot()) },
      // This hook contract fakes transport, but prompt preparation still crosses its durable
      // command boundary. Acknowledge receipts as Main does before provider dispatch is allowed.
      sessions: {
        saveSession: vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) => ({
          ...session,
          runtimeConversationCommandIds: [
            ...new Set([
              ...(session.runtimeConversationCommandIds ?? []),
              ...(options?.conversationCommands?.map(({ id }) => id) ?? [])
            ])
          ]
        }))
      }
    } as never
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  })

  it('projects an already pending live approval after the Session loads without a new runtime snapshot', async () => {
    runtimeMock.current = createRuntime(
      createSnapshot({
        revision: 1,
        pendingPermissions: [
          {
            requestId: 'approval-before-session-load',
            sessionId: 'session-1',
            toolCallId: 'app-approval:approval-before-session-load',
            title: 'Approve risky code',
            appOwned: true,
            options: []
          }
        ]
      })
    )
    await render()

    await act(async () =>
      useSessionStore.getState().hydrateSessions([
        {
          id: 'session-1',
          projectId: 'project-1',
          cwd: workspacePath,
          title: 'Risky code',
          status: 'running',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      ])
    )

    expect(
      projectSessionActionability(useSessionStore.getState().sessions[0]).presentedStatus
    ).toBe('waiting-permission')
  })

  it('publishes the exact state and command surface consumed by WorkspacePage', async () => {
    const snapshot = createSnapshot({
      sessionIds: ['session-1'],
      pendingPermissions: [
        {
          requestId: 'permission-1',
          sessionId: 'session-1',
          toolCallId: 'tool-1',
          title: 'Allow command?',
          options: []
        }
      ],
      pendingElicitations: [
        {
          requestId: 'elicitation-1',
          sessionId: 'session-1',
          toolCallId: 'tool-choice-1',
          message: 'Choose an approach',
          fields: []
        }
      ],
      permissionProfiles: {
        'session-1': {
          selectedProfile: 'ask',
          effectiveProfile: 'ask',
          availableModeIds: ['default'],
          fullAccessAvailable: true
        }
      },
      permissionGrants: {
        'session-1': [{ categoryKey: 'shell:git', label: 'Git', kind: 'shell', scope: 'session' }]
      },
      contextUsageBySession: { 'session-1': { used: 128, size: 4_096 } },
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1'],
      nativeContextCompactionSessionIds: ['session-1']
    })
    const runtime = createRuntime(snapshot)
    runtime.actionError = 'runtime warning'
    runtime.actionErrorCode = 'MODEL_HTTP_DESTINATION_NOT_ALLOWED'
    runtime.isConnecting = true
    runtime.clearActionError.mockImplementation(() => {
      runtime.actionError = null
      runtime.actionErrorCode = undefined
    })
    runtimeMock.current = runtime
    await render()
    expect(useAcpRuntimeMock).toHaveBeenCalledOnce()
    expect(latest).toMatchObject({
      actionError: 'runtime warning',
      actionErrorCode: 'MODEL_HTTP_DESTINATION_NOT_ALLOWED',
      isConnecting: true,
      retryMessage: expect.any(Function),
      pendingPermissions: snapshot.pendingPermissions,
      pendingElicitations: snapshot.pendingElicitations,
      permissionProfiles: snapshot.permissionProfiles,
      permissionGrants: snapshot.permissionGrants,
      contextUsageBySession: snapshot.contextUsageBySession,
      delegatedWorkUnavailableBySession: {},
      sendPreview: {
        read: expect.any(Function),
        readRecoveries: expect.any(Function),
        hasRetainedPreparation: expect.any(Function),
        subscribe: expect.any(Function)
      },
      promptInFlightSessionIds: ['session-1'],
      sendPreparationInFlightSessionIds: [],
      saveAsSkillInFlightSessionIds: [],
      nativeContextCompactionSessionIds: ['session-1']
    })
    latest.clearActionError()
    expect(runtime.clearActionError).toHaveBeenCalledOnce()
    await render()
    expect(latest.actionError).toBeNull()
    expect(latest.actionErrorCode).toBeUndefined()

    runtime.state = createSnapshot({ pendingElicitations: undefined })
    await render()
    expect(latest.pendingElicitations).toEqual([])
  })

  it('Q03 validates captured configurations and forwards their target through the real runtime hook', async () => {
    useSettingsStore.setState({
      activeProviderId: 'provider',
      activeModel: 'model-a',
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'provider',
          type: 'custom',
          name: 'Provider',
          apiEndpoints: ['messages'],
          baseUrl: 'https://example.test/v1',
          model: 'model-a',
          models: ['model-a', 'model-b'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const pending = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Original',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentConfiguration: { providerId: 'provider', model: 'model-a', reasoningEffort: 'default' }
    })
    if (!pending) throw new Error('Expected the original message fixture')
    useSessionStore.getState().finishRun('session-1')
    const runtime = createRuntime(createSnapshot({ sessionIds: ['session-1'] }))
    runtimeMock.current = runtime
    await render()
    const captured = {
      providerId: 'provider',
      model: 'model-b',
      reasoningEffort: 'default' as const
    }
    await act(async () => {
      await latest.steerFollowUp({
        sessionId: 'session-1',
        text: 'Queued',
        agentConfiguration: captured
      })
    })
    expect(runtime.steerFollowUp).toHaveBeenCalledWith({
      sessionId: 'session-1',
      text: 'Queued',
      agentTarget: { frameworkId: 'claude-code', ...captured }
    })
    runtime.steerFollowUp.mockClear()
    await act(async () => {
      expect(
        await latest.steerFollowUp({
          sessionId: 'session-1',
          text: 'Queued',
          agentConfiguration: { ...captured, model: 'removed' }
        })
      ).toMatchObject({ injected: false })
      expect(
        await latest.resendEditedMessage('session-1', pending.messageId, {
          text: 'Revision',
          agentConfiguration: { ...captured, model: 'removed' }
        })
      ).toBe(false)
    })
    expect(runtime.steerFollowUp).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    await act(async () => {
      expect(
        await latest.sendMessage({
          sessionId: 'session-1',
          text: 'Queued',
          agentConfiguration: captured,
          expectedFrameworkId: 'opencode'
        })
      ).toBeUndefined()
      expect(
        await latest.resendEditedMessage('session-1', pending.messageId, {
          text: 'Revision',
          agentConfiguration: captured,
          expectedFrameworkId: 'opencode'
        })
      ).toBe(false)
      expect(
        await latest.steerFollowUp({
          sessionId: 'session-1',
          text: 'Queued',
          agentConfiguration: captured,
          expectedFrameworkId: 'opencode'
        })
      ).toMatchObject({ injected: false })
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.steerFollowUp).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe('Original')
    await act(async () => {
      await latest.resendEditedMessage('session-1', pending.messageId, {
        text: 'Revision',
        agentConfiguration: captured
      })
    })
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(runtime.resumeSession.mock.calls[0]?.[10]).toEqual({
      frameworkId: 'claude-code',
      ...captured
    })
  })

  it('resolves image input support from the Session-selected official model', async () => {
    useSettingsStore.setState({
      activeProviderId: 'deepseek',
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'deepseek',
          type: 'official',
          vendorId: 'deepseek',
          name: 'DeepSeek',
          apiEndpoints: ['messages'],
          model: 'deepseek-v4-pro',
          models: ['deepseek-v4-pro', 'deepseek-v4-flash-vision-exp'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Inspect the image.',
      cwd: workspacePath,
      projectId: 'project-1',
      agentConfiguration: {
        providerId: 'deepseek',
        model: 'deepseek-v4-flash-vision-exp',
        reasoningEffort: 'default'
      }
    })
    useSessionStore.getState().finishRun('session-1')

    await render()

    expect(latest.resolveSessionRuntimeSelection('session-1').supportsImageInput).toBe(true)
  })

  it('resolves runtime selection from legacy backend identity when configuration is absent', async () => {
    useSettingsStore.setState({
      activeProviderId: 'deepseek',
      reasoningEffort: 'low',
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'deepseek',
          type: 'official',
          vendorId: 'deepseek',
          name: 'DeepSeek',
          apiEndpoints: ['messages'],
          model: 'deepseek-v4-pro',
          models: ['deepseek-v4-pro'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        },
        {
          id: 'legacy-provider',
          type: 'official',
          vendorId: 'anthropic',
          name: 'Legacy',
          apiEndpoints: ['messages'],
          model: 'legacy-model',
          models: ['legacy-model'],
          modelCatalog: { fetchedAt: 1, models: [{ id: 'legacy-model' }] },
          supportsImageInput: true,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue the restored chat.',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:legacy-provider',
      agentModel: 'legacy-model'
    })
    useSessionStore.getState().finishRun('session-1')

    await render()

    expect(useSessionStore.getState().sessions[0].agentConfiguration).toBeUndefined()
    expect(latest.resolveSessionRuntimeSelection('session-1')).toMatchObject({
      agentBackendId: 'claude-code:legacy-provider',
      agentModel: 'legacy-model',
      supportsImageInput: true,
      agentTarget: {
        frameworkId: 'claude-code',
        providerId: 'legacy-provider',
        model: 'legacy-model',
        reasoningEffort: 'low'
      }
    })
  })

  it('preserves the unavailable legacy preference instead of replacing it with the Settings Active Model', async () => {
    useSettingsStore.setState({
      activeProviderId: 'custom',
      activeModel: 'settings-selected',
      reasoningEffort: 'low',
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'custom',
          type: 'custom',
          name: 'Custom',
          apiEndpoints: ['messages'],
          baseUrl: 'https://example.test/v1',
          model: 'provider-base',
          models: ['provider-base', 'settings-selected'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue the restored chat.',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:deleted-provider',
      agentModel: 'gone'
    })
    useSessionStore.getState().finishRun('session-1')

    await render()

    expect(latest.resolveSessionRuntimeSelection('session-1')).toMatchObject({
      agentBackendId: undefined,
      agentModel: 'gone',
      agentTarget: {
        frameworkId: 'claude-code',
        providerId: 'deleted-provider',
        model: 'gone',
        reasoningEffort: 'low'
      }
    })
  })

  it('does not auto-send when the Session target is unavailable', async () => {
    useSettingsStore.setState({
      activeProviderId: 'incompatible',
      activeModel: 'other',
      reasoningEffort: 'low',
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'incompatible',
          type: 'custom',
          name: 'Incompatible',
          apiEndpoints: ['chat-completions'],
          baseUrl: 'https://example.test/v1',
          model: 'other',
          models: ['other'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier turn',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentConfiguration: {
        providerId: 'deleted',
        model: 'gone',
        reasoningEffort: 'low'
      }
    })
    useSessionStore.getState().finishRun('session-1')
    const runtime = createRuntime(createSnapshot())
    runtimeMock.current = runtime
    await render()

    await expect(
      latest.sendMessage({ sessionId: 'session-1', text: 'Job analysis' })
    ).resolves.toBeUndefined()
    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('sends a background turn without changing the visible Session', async () => {
    useSettingsStore.setState({
      activeProviderId: 'session-provider',
      activeModel: 'session-model',
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'session-provider',
          type: 'custom',
          name: 'Session',
          apiEndpoints: ['messages'],
          baseUrl: 'https://example.test/v1',
          model: 'session-model',
          models: ['session-model'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const configuration = {
      providerId: 'session-provider',
      model: 'session-model',
      reasoningEffort: 'low' as const
    }
    for (const sessionId of ['visible-session', 'background-session']) {
      useSessionStore.getState().appendUserMessage({
        sessionId,
        content: 'Earlier turn',
        cwd: workspacePath,
        projectId: 'project-1',
        agentFrameworkId: 'claude-code',
        agentConfiguration: configuration
      })
      useSessionStore.getState().finishRun(sessionId)
    }
    useSessionStore.setState({ selectedSessionId: 'visible-session' })
    const runtime = createRuntime(createSnapshot({ sessionIds: ['background-session'] }))
    runtimeMock.current = runtime
    await render()

    await act(async () => {
      await latest.sendMessage({
        sessionId: 'background-session',
        text: 'Analyze the completed Compute Job.',
        preserveSelection: true
      })
    })

    expect(useSessionStore.getState().selectedSessionId).toBe('visible-session')
    expect(
      useSessionStore
        .getState()
        .sessions.find((session) => session.id === 'background-session')
        ?.messages.at(-1)?.content
    ).toBe('Analyze the completed Compute Job.')
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  describe.each([
    ['claude-code', 'claude-code', 'messages'],
    ['opencode', 'opencode', 'chat-completions'],
    ['codex-response', 'codex', 'responses'],
    ['codex-bridge', 'codex', 'chat-completions']
  ] as const)('send selection with %s', (executionPath, frameworkId, endpoint) => {
    it.each([
      ['completed-session', false, 'success'],
      [undefined, false, 'success'],
      ['sending-session', false, 'success'],
      ['completed-session', true, 'success'],
      ['completed-session', true, 'rejection'],
      ['completed-session', true, 'cancellation']
    ] as const)(
      'retains %s (away and back: %s) after send preparation %s',
      async (selectedSessionId, navigateAwayAndBack, outcome) => {
        useSettingsStore.setState({
          activeProviderId: 'session-provider',
          activeModel: 'session-model',
          agentFrameworkId: frameworkId,
          agentFrameworks: [
            {
              id: frameworkId,
              displayName: frameworkId,
              supportsSkills: true,
              supportedApiTypes: [frameworkId === 'codex' ? 'responses' : endpoint]
            }
          ],
          providers: [
            {
              id: 'session-provider',
              type: 'custom',
              name: 'Session',
              apiEndpoints: [endpoint],
              baseUrl: 'https://example.test/v1',
              model: 'session-model',
              models: ['session-model'],
              supportsImageInput: false,
              hasKey: true,
              needsKey: false
            }
          ]
        })
        for (const sessionId of ['completed-session', 'sending-session']) {
          useSessionStore.getState().appendUserMessage({
            sessionId,
            content: 'Earlier turn',
            cwd: workspacePath,
            projectId: 'project-1',
            agentFrameworkId: frameworkId,
            agentConfiguration: {
              providerId: 'session-provider',
              model: 'session-model',
              reasoningEffort: 'low'
            }
          })
          useSessionStore.getState().finishRun(sessionId)
        }
        const runtime = createRuntime(createSnapshot({ sessionIds: ['sending-session'] }))
        runtimeMock.current = runtime
        const preparationEntered = createDeferred<void>()
        const releasePreparation = createDeferred<void>()
        const saveSession = vi.mocked(window.api.sessions.saveSession)
        const acknowledgeSave = saveSession.getMockImplementation()!
        saveSession.mockImplementation(async (...args) => {
          if (args[1]?.conversationCommands?.some(({ kind }) => kind === 'prepare-prompt')) {
            preparationEntered.resolve()
            await releasePreparation.promise
            if (outcome === 'rejection') throw new Error('Preparation save failed')
          }
          return acknowledgeSave(...args)
        })
        await render()
        expect(
          latest.resolveSessionRuntimeSelection('sending-session').historyReplayDescriptor.target
        ).toBe(executionPath)

        if (navigateAwayAndBack) {
          await act(async () => useSessionStore.getState().selectSession('completed-session'))
        }
        const unsubscribes: Mock[] = []
        const subscribe = useSessionStore.subscribe
        const subscriptionSpy = vi
          .spyOn(useSessionStore, 'subscribe')
          .mockImplementation((listener) => {
            const unsubscribe = vi.fn(subscribe(listener))
            unsubscribes.push(unsubscribe)
            return unsubscribe
          })
        const onPreparationRejected = vi.fn()
        let sending!: ReturnType<typeof latest.sendMessage>
        await act(async () => {
          sending = latest.sendMessage({
            sessionId: 'sending-session',
            text: 'Continue the analysis.',
            onPreparationRejected
          })
          await preparationEntered.promise
        })
        await act(async () => {
          if (navigateAwayAndBack) useSessionStore.getState().clearSelection()
          if (selectedSessionId) useSessionStore.getState().selectSession(selectedSessionId)
          else useSessionStore.getState().clearSelection()
        })
        expect(useSessionStore.getState().selectedSessionId).toBe(selectedSessionId)

        await act(async () => {
          const cancellation =
            outcome === 'cancellation' ? latest.cancelRun('sending-session') : undefined
          releasePreparation.resolve()
          await Promise.all([sending, cancellation])
        })

        expect(runtime.sendPrompt).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0)
        expect(
          useSessionStore
            .getState()
            .sessions.find(({ id }) => id === 'sending-session')
            ?.messages.at(-1)?.content
        ).toBe(outcome === 'success' ? 'Continue the analysis.' : 'Earlier turn')
        expect(useSessionStore.getState().selectedSessionId).toBe(selectedSessionId)
        if (outcome === 'rejection') {
          expect(onPreparationRejected).toHaveBeenCalledWith(
            'Preparation save failed',
            'sending-session',
            undefined
          )
        }
        subscriptionSpy.mockRestore()
        expect(unsubscribes.length).toBeGreaterThan(0)
        for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledOnce()
      }
    )
  })

  it('routes background live events before snapshot reconciliation without switching Sessions', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'completed-session',
      content: 'Earlier question',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    useSessionStore.getState().finishRun('completed-session')
    const pending = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Stream the answer',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    let liveListener: ((events: readonly AcpRuntimeEvent[]) => void) | undefined
    const runtime = createRuntime(
      createSnapshot({
        sessionIds: ['session-1'],
        promptInFlight: true,
        promptInFlightSessionIds: ['session-1'],
        agentPromptInFlightSessionIds: ['session-1']
      })
    )
    runtime.subscribeRuntimeEvents = vi.fn((listener) => {
      liveListener = listener
      return vi.fn()
    })
    runtime.currentRuntimeEvents = () => []
    runtimeMock.current = runtime
    await render()
    await act(async () => useSessionStore.getState().selectSession('completed-session'))

    const events: AcpRuntimeEvent[] = Array.from({ length: 8 }, (_, index) => ({
      id: `runtime-1:acp-event-${index + 1}`,
      timestamp: index + 1,
      kind: 'message',
      level: 'info',
      role: 'assistant',
      sessionId: 'session-1',
      promptMessageId: pending?.messageId,
      text: 'x'
    }))
    vi.mocked(window.api.acp.getState).mockResolvedValue(
      createSnapshot({
        revision: 1,
        sessionIds: ['session-1'],
        events
      })
    )
    await act(async () => {
      for (const event of events) liveListener?.([event])
      await drainWorkspaceRuntimeEventsForPersistence('session-1')
    })

    const agentText = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'session-1')
      ?.messages.filter((message) => message.role === 'agent')
      .map((message) => message.content)
      .join('')
    expect(agentText).toBe('x'.repeat(8))
    expect(useSessionStore.getState().selectedSessionId).toBe('completed-session')
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === 'session-1')
        ?.awaitingFirstAgentOutput
    ).not.toBe(true)
  })

  it('uses initial snapshot state when handling a recoverable lifecycle event', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue after compacting',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    let liveListener:
      ((events: readonly AcpRuntimeEvent[], snapshot?: AcpStateSnapshot) => void) | undefined
    const runtime = createRuntime(createSnapshot())
    runtime.subscribeRuntimeEvents = vi.fn((listener) => {
      liveListener = listener
      return vi.fn()
    })
    runtime.currentRuntimeEvents = () => []
    runtimeMock.current = runtime
    // Main settles the overflow before recovery may replace provider context. The event adapter
    // must load that authority rather than clearing its still-running renderer snapshot itself.
    window.api.sessions.loadOne = vi.fn(async () => ({
      ...toPersistedSession(useSessionStore.getState().sessions[0]),
      status: 'error',
      error: 'context overflow',
      activeRun: undefined,
      runtimeConversationCommandIds: pendingSessionConversationCommands('session-1').map(
        ({ id }) => id
      )
    })) as never
    await render()

    await act(async () =>
      liveListener?.(
        [
          {
            id: 'runtime-1:overflow-1',
            timestamp: 1,
            kind: 'error',
            level: 'error',
            sessionId: 'session-1',
            recoverable: 'context-overflow',
            text: 'context overflow'
          }
        ],
        createSnapshot({ sessionIds: ['session-1'] })
      )
    )

    await vi.waitFor(() => expect(runtime.resetSessionContext).toHaveBeenCalledOnce())
  })

  it('recovers an attached OpenCode session after its session service disappears', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue in the original project',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'opencode'
    })
    let liveListener:
      ((events: readonly AcpRuntimeEvent[], snapshot?: AcpStateSnapshot) => void) | undefined
    const runtime = createRuntime(
      createSnapshot({
        sessionIds: ['session-1'],
        nativeContextCompactionSessionIds: ['session-1']
      })
    )
    runtime.subscribeRuntimeEvents = vi.fn((listener) => {
      liveListener = listener
      return vi.fn()
    })
    runtime.currentRuntimeEvents = () => []
    runtimeMock.current = runtime
    window.api.sessions.loadOne = vi.fn(async () => ({
      ...toPersistedSession(useSessionStore.getState().sessions[0]),
      status: 'error',
      error: 'Internal error: OpenCode service failure',
      activeRun: undefined,
      runtimeConversationCommandIds: pendingSessionConversationCommands('session-1').map(
        ({ id }) => id
      )
    })) as never
    await render()

    await act(async () =>
      liveListener?.(
        [
          {
            id: 'runtime-1:session-lost-1',
            timestamp: 1,
            kind: 'error',
            level: 'error',
            sessionId: 'session-1',
            // This is the main-process marker for OpenCode's `{ service: "session" }` failure.
            recoverable: 'session-lost',
            text: 'Internal error: OpenCode service failure'
          } as AcpRuntimeEvent
        ],
        createSnapshot({ sessionIds: ['session-1'] })
      )
    )

    await vi.waitFor(() => expect(runtime.resetSessionContext).toHaveBeenCalledOnce())
    expect(runtime.compactSession).not.toHaveBeenCalled()
  })

  it('owns one child runtime transport subscription and exposes its selector', async () => {
    let publish!: (update: AcpAgentRuntimeUpdate) => void
    const onAgentRuntimeUpdate = vi.fn((listener: typeof publish) => {
      publish = listener
      return vi.fn()
    })
    window.api = {
      acp: {
        getState: vi.fn().mockResolvedValue(createSnapshot()),
        onAgentRuntimeUpdate
      }
    } as never

    await render()
    expect(onAgentRuntimeUpdate).toHaveBeenCalledOnce()

    const session = {
      id: 'session-1',
      projectId: 'project-1',
      title: '',
      cwd: '',
      status: 'running' as const,
      createdAt: 0,
      updatedAt: 0,
      messages: []
    }
    const detail = {
      frameId: 'child-1',
      status: 'running' as const,
      attempt: {
        id: 'attempt-1',
        status: 'running' as const,
        resolvedAgent: { kind: 'main' as const },
        runtimeSegmentIds: ['runtime-1'],
        startedAt: 1
      },
      messages: [
        {
          id: 'prompt-1',
          role: 'user' as const,
          content: 'Task',
          status: 'complete' as const,
          createdAt: 1,
          updatedAt: 1,
          eventIds: []
        }
      ]
    }
    const update = {
      scope: {
        projectId: 'project-1',
        sessionId: 'session-1',
        agentFrameId: 'child-1',
        attemptId: 'attempt-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      },
      event: {
        id: 'event-1',
        kind: 'message',
        role: 'assistant',
        messageId: 'answer-1',
        text: 'Before any view exists',
        level: 'info',
        timestamp: 2
      }
    } satisfies AcpAgentRuntimeUpdate
    act(() => publish(update))
    const store = latest.subagentTranscripts.select(session, detail)
    expect(store.getState().sessions[0].messages.at(-1)?.content).toBe('Before any view exists')
    expect(latest.subagentTranscripts.select(session, detail)).toBe(store)
    act(() => publish(update))
    expect(store.getState().sessions[0].messages.at(-1)?.content).toBe('Before any view exists')
  })

  // The mocked transport acknowledges durable commands without running the backend.
  const arrangeComposerSendRecovery = async (
    sessionId: string,
    {
      markerState = 'released',
      branchReset = false
    }: { markerState?: 'released' | 'retained' | 'replacement'; branchReset?: boolean } = {}
  ): Promise<{
    projectId: string
    runtime: RuntimeMock
    prompt: ChatMessage
    readSession: () => ChatSession
    readRecovery: () => WorkspaceMessageSendRecovery | undefined
    failure: AcpPromptPreparationFailure
    publishInitialFailure: (replacementMarkerId?: string) => void
    dispatchArgs: readonly unknown[]
    onMessagePersisted: Mock
    onPreparationRejected: Mock
    onPromptAccepted: Mock
    shutdownNotebook: Mock
  }> => {
    const projectId = 'project-1'
    const text = 'Review my draft'
    const configuration = {
      providerId: 'session-provider',
      model: 'session-model',
      reasoningEffort: 'low'
    } as const
    useSettingsStore.setState({
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: configuration.providerId,
          type: 'custom',
          name: 'Session',
          apiEndpoints: ['messages'],
          baseUrl: 'https://example.test/v1',
          model: configuration.model,
          models: [configuration.model],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId,
      content: 'Earlier turn',
      cwd: workspacePath,
      projectId,
      agentFrameworkId: 'claude-code',
      agentConfiguration: configuration
    })
    useSessionStore.getState().finishRun(sessionId)
    useSessionStore.setState(({ sessions }) => ({
      sessions: sessions.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              runtimeTranscriptOwner: 'main',
              branchContextResetRequired: branchReset || undefined
            }
          : session
      )
    }))
    const readSession = (): ChatSession =>
      useSessionStore.getState().sessions.find(({ id }) => id === sessionId)!
    if (markerState === 'replacement')
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId
            ? { ...session, pendingContextReplayMessageId: session.messages[0].id }
            : session
        )
      }))
    const runtime = createRuntime(createSnapshot({ sessionIds: [sessionId] }))
    runtimeMock.current = runtime
    runtime.cancel.mockResolvedValue(runtime.state)
    const shutdownNotebook = vi.fn().mockResolvedValue({ sessionId, status: 'shutdown' })
    window.api = {
      ...window.api,
      diagnostics: { reportRendererFailure: vi.fn() },
      notebook: { shutdown: shutdownNotebook }
    } as never
    const initialAdmission = createDeferred<AcpPromptPreparationFailure>()
    if (markerState !== 'replacement')
      runtime.sendPrompt.mockImplementationOnce(async () => {
        throw new AcpPromptPreparationError(await initialAdmission.promise)
      })
    const onMessagePersisted = vi.fn()
    const onPromptAccepted = vi.fn()
    const onPreparationRejected = vi.fn()
    await render()

    await act(async () => {
      await latest.sendMessage({
        sessionId,
        projectId,
        text,
        agentConfiguration: configuration,
        composerSnapshot: {
          draftKey: sessionId,
          version: 1,
          doc: docFromText(text),
          attachments: [],
          annotations: []
        },
        onMessagePersisted,
        onPromptAccepted,
        onPreparationRejected
      })
    })

    const prompt = readSession().messages.at(-1)!
    const dispatchArgs = runtime.sendPrompt.mock.lastCall!
    expect(dispatchArgs[17]).toEqual(expect.objectContaining({ promptMessageId: prompt.id }))
    const graph = readSession().conversationGraph!
    const preparedCommand = vi
      .mocked(window.api.sessions.saveSession)
      .mock.calls.flatMap(([, options]) => options?.conversationCommands ?? [])
      .find((command) => command.kind === 'prepare-prompt')!
    const retained = markerState === 'retained'
    const failure: AcpPromptPreparationFailure = {
      kind: 'prepare-transaction-expired',
      sessionId,
      promptMessageId: prompt.id,
      messageBranchId: graph.frames.find(({ id }) => id === graph.activeFrameId)!.activeBranchId,
      retryToken: 'first-retry-token',
      ...(retained ? { pendingPreparationId: preparedCommand.id } : {}),
      detail: 'The preparation transaction expired.'
    }
    const readRecovery = (): WorkspaceMessageSendRecovery | undefined =>
      latest.sendPreview?.readRecoveries(projectId, sessionId)?.get(prompt.id)
    const publishInitialFailure = (replacementMarkerId?: string): void => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => {
          if (session.id !== sessionId) return session
          if (!retained)
            return {
              ...session,
              pendingContextReplayMessageId: prompt.id,
              status: 'idle',
              activeRun: undefined,
              promptPreparation: undefined
            }
          // A failed cleanup leaves the exact preparation and Run marker for the controlled retry.
          return {
            ...session,
            pendingContextReplayMessageId: prompt.id,
            promptPreparation: {
              id: replacementMarkerId ?? preparedCommand.id,
              sessionId,
              projectId,
              promptMessageId: prompt.id,
              mode: 'new',
              preparedAt: Date.now(),
              expectedState: { status: 'idle' },
              previousState: { status: 'idle' }
            }
          }
        })
      }))
      initialAdmission.resolve(failure)
    }
    return {
      projectId,
      runtime,
      prompt,
      readSession,
      readRecovery,
      failure,
      publishInitialFailure,
      dispatchArgs,
      onMessagePersisted,
      onPreparationRejected,
      onPromptAccepted,
      shutdownNotebook
    }
  }

  it.each([
    ['released', false],
    ['retained', false],
    ['released', true],
    ['replacement', false]
  ] as const)(
    'claims recovery only for ordinary composer sends (%s, newer replay: %s)',
    async (markerState, hasNewerReplay) => {
      const sessionId = `send-recovery-${markerState}-${hasNewerReplay}`
      const {
        projectId,
        runtime,
        prompt,
        readSession,
        readRecovery,
        failure,
        publishInitialFailure,
        dispatchArgs,
        onMessagePersisted,
        onPreparationRejected
      } = await arrangeComposerSendRecovery(sessionId, { markerState })
      const retained = markerState === 'retained'
      if (markerState === 'replacement') {
        expect(dispatchArgs[19]).toBeUndefined()
        expect(latest.sendPreview?.read(projectId, sessionId)).toBeUndefined()
        return
      }
      expect(dispatchArgs[19]).toBe(true)
      const retryAdmission = createDeferred<AcpPromptPreparationFailure>()
      const finalAdmission = createDeferred<AcpStateSnapshot>()
      runtime.continueInterruptedTurn
        .mockImplementationOnce(async () => {
          throw new AcpPromptPreparationError(await retryAdmission.promise)
        })
        .mockReturnValueOnce(finalAdmission.promise)
      expect(onMessagePersisted).toHaveBeenCalledOnce()
      expect(latest.sendPreview?.read(projectId, sessionId)?.messageId).toBe(prompt.id)
      expect(readRecovery()).toBeUndefined()
      expect(latest.sendPreparationInFlightSessionIds).toContain(sessionId)

      await act(async () => publishInitialFailure())
      expect(latest.sendPreview?.read(projectId, sessionId)).toBeUndefined()
      expect(readRecovery()).toMatchObject({ status: 'failed', failure })
      expect(
        latest.sendPreview?.hasRetainedPreparation(
          readSession(),
          latest.sendPreview.readRecoveries(projectId, sessionId)
        )
      ).toBe(retained)
      expect(onPreparationRejected).not.toHaveBeenCalled()
      expect(readSession().pendingContextReplayMessageId).toBe(prompt.id)

      let firstRetry!: Promise<void>
      await act(async () => {
        firstRetry = latest.retryMessage(sessionId, prompt.id, 'send-preparation')
        await latest.retryMessage(sessionId, prompt.id, 'send-preparation')
      })
      expect(runtime.continueInterruptedTurn).toHaveBeenCalledExactlyOnceWith({
        sessionId,
        projectId,
        promptMessageId: prompt.id,
        preparationRetryToken: failure.retryToken
      })
      expect(readRecovery()?.status).toBe('retrying')

      await act(async () => {
        retryAdmission.resolve({
          ...failure,
          kind: 'agent-reconnect-failed',
          retryToken: 'next-retry-token',
          detail: 'Could not reconnect to the Agent.'
        })
        await firstRetry
      })
      expect(readRecovery()).toMatchObject({
        status: 'failed',
        failure: { retryToken: 'next-retry-token' }
      })
      expect(readSession().pendingContextReplayMessageId).toBe(prompt.id)

      await act(async () => {
        const retry = latest.retryMessage(sessionId, prompt.id, 'send-preparation')
        useSessionStore.getState().clearSelection()
        if (hasNewerReplay)
          useSessionStore.setState((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === sessionId
                ? { ...session, pendingContextReplayMessageId: 'newer-prompt' }
                : session
            )
          }))
        finalAdmission.resolve(runtime.state)
        await retry
        useSessionStore.getState().selectSession(sessionId)
      })
      expect(runtime.continueInterruptedTurn).toHaveBeenLastCalledWith(
        expect.objectContaining({
          preparationRetryToken: 'next-retry-token'
        })
      )
      expect(readRecovery()).toBeUndefined()
      expect(readSession().pendingContextReplayMessageId).toBe(
        hasNewerReplay ? 'newer-prompt' : undefined
      )
      expect(readSession().messages.filter(({ id }) => id === prompt.id)).toEqual([prompt])
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it.each(['same context', 'newer context'])(
    'confirms the original branch reset after retry dispatch only for the same context (%s)',
    async (context) => {
      const sessionId = `branch-reset-${context}`
      const {
        runtime,
        readSession,
        prompt,
        publishInitialFailure,
        onPromptAccepted,
        shutdownNotebook
      } = await arrangeComposerSendRecovery(sessionId, { branchReset: true })
      expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
      expect(shutdownNotebook).toHaveBeenCalledOnce()
      expect(readSession().branchContextResetRequired).toBe(true)
      await act(async () => publishInitialFailure())
      expect(onPromptAccepted).not.toHaveBeenCalled()

      const admission = createDeferred<AcpStateSnapshot>()
      runtime.continueInterruptedTurn.mockReturnValueOnce(admission.promise)
      await act(async () => {
        const retry = latest.retryMessage(sessionId, prompt.id, 'send-preparation')
        if (context === 'newer context')
          expect(useSessionStore.getState().openContextResetRuntimeSegment(sessionId)).toBeTypeOf(
            'string'
          )
        admission.resolve(runtime.state)
        await retry
      })

      if (context === 'newer context') {
        expect(readSession().branchContextResetRequired).toBe(true)
        expect(onPromptAccepted).not.toHaveBeenCalled()
      } else {
        expect(readSession().branchContextResetRequired).toBeUndefined()
        expect(readSession().pendingHistoryReplay).toBeUndefined()
        expect(onPromptAccepted).toHaveBeenCalledOnce()
        await act(async () => {
          await latest.sendMessage({
            sessionId,
            projectId: readSession().projectId,
            text: 'Send a follow-up',
            agentConfiguration: readSession().agentConfiguration
          })
        })
        expect(runtime.sendPrompt).toHaveBeenCalledTimes(2)
        expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
        expect(shutdownNotebook).toHaveBeenCalledOnce()
      }
    }
  )

  const mockSubmittedPromptRollback = ({ failOnce = false } = {}): Mock => {
    const called = vi.fn()
    const saveSession = vi.mocked(window.api.sessions.saveSession)
    const acknowledgeSave = saveSession.getMockImplementation()!
    saveSession.mockImplementation(async (...args) => {
      const rollback = args[1]?.conversationCommands?.find(({ kind }) => kind === 'rollback-prompt')
      if (rollback) {
        called(rollback)
        if (failOnce) {
          failOnce = false
          throw new Error('Could not release prompt preparation')
        }
      }
      const saved = await acknowledgeSave(...args)
      return rollback
        ? { ...saved, promptPreparation: undefined, activeRun: undefined, status: 'idle' }
        : saved
    })
    return called
  }

  it.each([false, true])(
    'conditionally releases the exact submitted preparation when Stop wins before the receipt (newer marker: %s)',
    async (newerMarker) => {
      const sessionId = `stop-before-send-result-${newerMarker}`
      const {
        readSession,
        readRecovery,
        failure,
        prompt,
        publishInitialFailure,
        onPromptAccepted
      } = await arrangeComposerSendRecovery(sessionId, { markerState: 'retained' })
      const rollback = mockSubmittedPromptRollback()
      await act(async () => {
        await latest.cancelRun(sessionId)
        publishInitialFailure(newerMarker ? 'newer-preparation' : undefined)
      })
      if (newerMarker) {
        expect(rollback).not.toHaveBeenCalled()
        expect(readSession().promptPreparation?.id).toBe('newer-preparation')
        expect(readSession().pendingContextReplayMessageId).toBe(prompt.id)
      } else {
        expect(rollback).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            preparationId: failure.pendingPreparationId,
            preserveSubmittedMessage: true
          })
        )
        expect(readSession().promptPreparation).toBeUndefined()
        expect(readSession().activeRun).toBeUndefined()
      }
      expect(readSession().messages.at(-1)).toEqual(prompt)
      expect(readRecovery()).toBeUndefined()
      expect(onPromptAccepted).not.toHaveBeenCalled()
    }
  )

  it('retries a failed rollback after cancelling a manual send retry', async () => {
    const sessionId = 'stop-manual-send-retry'
    const {
      projectId,
      runtime,
      readSession,
      readRecovery,
      failure,
      prompt,
      publishInitialFailure
    } = await arrangeComposerSendRecovery(sessionId, { markerState: 'retained' })
    await act(async () => publishInitialFailure())
    const hasRetainedPreparation = (): boolean | undefined =>
      latest.sendPreview?.hasRetainedPreparation(
        readSession(),
        latest.sendPreview.readRecoveries(projectId, sessionId)
      )
    expect(hasRetainedPreparation()).toBe(true)
    const rollback = mockSubmittedPromptRollback({ failOnce: true })
    const rejected = createDeferred<void>()
    runtime.continueInterruptedTurn.mockImplementationOnce(async () => {
      await rejected.promise
      throw new Error('Send was cancelled before dispatch')
    })

    await act(async () => {
      const retry = latest.retryMessage(sessionId, prompt.id, 'send-preparation')
      await latest.cancelRun(sessionId)
      rejected.resolve()
      await retry
    })
    expect(runtime.cancel).toHaveBeenCalledOnce()
    expect(readRecovery()?.status).toBe('historical')
    expect(hasRetainedPreparation()).toBe(false)
    expect(readSession().promptPreparation?.id).toBe(failure.pendingPreparationId)
    expect(useWorkspaceOperationErrors.getState().errors[sessionId]).toContain(
      'Could not release prompt preparation'
    )
    await act(async () => latest.cancelRun(sessionId))
    expect(rollback).toHaveBeenCalledTimes(2)
    expect(rollback).toHaveBeenLastCalledWith(
      expect.objectContaining({
        preparationId: failure.pendingPreparationId,
        preserveSubmittedMessage: true
      })
    )
    expect(runtime.cancel).toHaveBeenCalledOnce()
    expect(readSession().promptPreparation).toBeUndefined()
    expect(readSession().activeRun).toBeUndefined()
    expect(readSession().messages.at(-1)).toEqual(prompt)
  })

  it('publishes runtime adoption as preparation and releases it before opening the prompt', async () => {
    useSettingsStore.setState({
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'session-provider',
          type: 'custom',
          name: 'Session',
          apiEndpoints: ['messages'],
          baseUrl: 'https://example.test/v1',
          model: 'session-model',
          models: ['session-model'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier turn',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1'
          ? {
              ...session,
              agentConfiguration: {
                providerId: 'session-provider',
                model: 'session-model',
                reasoningEffort: 'high'
              }
            }
          : session
      )
    }))

    const resume = createDeferred<AcpCreateSessionResponse>()
    const runtime = createRuntime(createSnapshot())
    runtime.resumeSession.mockReturnValue(resume.promise)
    runtimeMock.current = runtime
    const reconciledSnapshot = createSnapshot({
      revision: 2,
      sessionIds: ['session-1'],
      promptInFlight: false,
      promptInFlightSessionIds: []
    })
    const getState = vi.fn().mockResolvedValue(reconciledSnapshot)
    window.api = { ...window.api, acp: { getState } } as never
    await render()

    let request!: Promise<unknown>
    act(() => {
      request = latest.sendMessage({ sessionId: 'session-1', text: 'Continue' })
    })
    await act(async () => {
      await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())
    })

    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.resumeSession.mock.calls[0]?.at(-2)).toEqual({
      frameworkId: 'claude-code',
      providerId: 'session-provider',
      model: 'session-model',
      reasoningEffort: 'high'
    })
    expect(runtime.resumeSession.mock.calls[0]?.at(-1)).toBe(true)
    expect(latest.sendPreparationInFlightSessionIds).toEqual(['session-1'])
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ status: 'idle' })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    resume.resolve({ sessionId: 'session-1', cwd: workspacePath })
    await act(async () => request)

    expect(latest.sendPreparationInFlightSessionIds).toEqual([])
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ status: 'running' })
    expect(getState).toHaveBeenCalledOnce()
    expect(runtime.resumeSession.mock.invocationCallOrder[0]).toBeLessThan(
      getState.mock.invocationCallOrder[0]
    )
    expect(getState.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.sendPrompt.mock.invocationCallOrder[0]
    )
    expect(runtime.reconcileSnapshot).toHaveBeenCalledWith(reconciledSnapshot)
  })

  it('does not reconcile an unordered legacy drain snapshot into live runtime state', async () => {
    const legacySnapshot = createSnapshot({
      sessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    })
    const reconcileSnapshot = vi.fn()
    window.api = {
      ...window.api,
      acp: { getState: vi.fn().mockResolvedValue(legacySnapshot) }
    } as never

    await drainWorkspaceRuntimeEventsForPersistence(undefined, reconcileSnapshot)

    expect(reconcileSnapshot).not.toHaveBeenCalled()
  })

  it('reconciles live runtime state after durable drain projections settle', async () => {
    const order: string[] = []
    const setContextUsage = vi
      .spyOn(useSessionStore.getState(), 'setContextUsage')
      .mockImplementation(() => order.push('durable'))
    const snapshot = createSnapshot({ revision: 2, sessionIds: ['session-1'] })
    window.api = { ...window.api, acp: { getState: vi.fn().mockResolvedValue(snapshot) } } as never

    await drainWorkspaceRuntimeEventsForPersistence(undefined, () => order.push('runtime'))

    expect(order).toEqual(['durable', 'runtime'])
    setContextUsage.mockRestore()
  })

  it('routes permission commands through the runtime and persists its committed profile', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Permission turn',
      cwd: workspacePath,
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('session-1')

    const state = createSnapshot({
      sessionIds: ['session-1'],
      pendingPermissions: [
        {
          requestId: 'permission-1',
          sessionId: 'session-1',
          toolCallId: 'tool-1',
          title: 'Allow command?',
          options: []
        }
      ]
    })
    const runtime = createRuntime(state)
    runtime.setPermissionProfile.mockResolvedValue(
      createSnapshot({
        sessionIds: ['session-1'],
        permissionProfiles: {
          'session-1': {
            selectedProfile: 'auto',
            effectiveProfile: 'auto',
            availableModeIds: [],
            fullAccessAvailable: true
          }
        }
      })
    )
    runtimeMock.current = runtime
    await render()

    await act(async () => {
      await latest.respondToPermission('permission-1', 'allow-once')
      await latest.setPermissionProfile('session-1', 'full')
      await latest.revokePermissionGrant('session-1', 'shell:git')
    })

    expect(runtime.respondToPermission).toHaveBeenCalledWith(
      'permission-1',
      'allow-once',
      undefined
    )
    expect(runtime.setPermissionProfile).toHaveBeenCalledWith('session-1', 'full')
    expect(runtime.revokePermissionGrant).toHaveBeenCalledWith('session-1', 'shell:git')
    expect(useSessionStore.getState().sessions[0]?.permissionProfile).toBe('auto')
  })

  it.each(['committed', 'failed', 'missing-profile'] as const)(
    'keeps replay history and parent permissions intact when an online change is %s',
    async (outcome) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'source',
        content: 'Earlier research',
        cwd: workspacePath,
        projectId: 'project-1',
        permissionProfile: 'ask'
      })
      useSessionStore.getState().finishRun('source')
      const source = useSessionStore.getState().sessions[0]
      useSessionStore.setState({
        sessions: [
          source,
          {
            ...source,
            id: 'child',
            pendingHistoryReplay: { kind: 'all' }
          }
        ]
      })
      const runtime = createRuntime(createSnapshot({ sessionIds: ['child'] }))
      const change = createDeferred<AcpStateSnapshot | undefined>()
      runtime.setPermissionProfile.mockReturnValue(change.promise)
      runtimeMock.current = runtime
      await render()

      let changing!: Promise<boolean>
      act(() => {
        changing = latest.setPermissionProfile('child', 'full')
      })
      expect(useSessionStore.getState().sessions[1].permissionProfile).toBe('ask')
      change.resolve(
        outcome === 'failed'
          ? undefined
          : createSnapshot({
              permissionProfiles:
                outcome === 'committed'
                  ? {
                      child: {
                        selectedProfile: 'full',
                        effectiveProfile: 'full',
                        availableModeIds: [],
                        fullAccessAvailable: true
                      }
                    }
                  : {}
            })
      )
      await act(async () => {
        expect(await changing).toBe(outcome === 'committed')
      })

      expect(runtime.setPermissionProfile).toHaveBeenCalledWith('child', 'full')
      const [parent, child] = useSessionStore.getState().sessions
      expect(parent).toEqual(source)
      expect(child.permissionProfile).toBe(outcome === 'committed' ? 'full' : 'ask')
      expect(child.pendingHistoryReplay).toEqual({ kind: 'all' })
      expect(child.messages).toEqual(source.messages)
      expect(toPersistedSession(child).permissionProfile).toBe(child.permissionProfile)
    }
  )

  it('applies an offline replay Session permission choice on first resume and retains history until acceptance', async () => {
    useSettingsStore.setState({
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          supportsSkills: true,
          supportedApiTypes: ['messages']
        }
      ],
      providers: [
        {
          id: 'session-provider',
          type: 'custom',
          name: 'Session',
          apiEndpoints: ['messages'],
          baseUrl: 'https://example.test/v1',
          model: 'session-model',
          models: ['session-model'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier research',
      cwd: workspacePath,
      projectId: 'project-1',
      permissionProfile: 'full',
      agentFrameworkId: 'claude-code'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        agentConfiguration: {
          providerId: 'session-provider',
          model: 'session-model',
          reasoningEffort: 'high' as const
        },
        pendingHistoryReplay: { kind: 'all' as const }
      }))
    }))
    const runtime = createRuntime(createSnapshot())
    runtime.resumeSession.mockResolvedValue({ sessionId: 'session-1', cwd: workspacePath })
    const accepted = createDeferred<AcpStateSnapshot>()
    runtime.sendPrompt.mockReturnValue(accepted.promise)
    runtimeMock.current = runtime
    await render()

    await act(async () => {
      expect(await latest.setPermissionProfile('session-1', 'ask')).toBe(true)
    })
    expect(runtime.setPermissionProfile).not.toHaveBeenCalled()
    expect(toPersistedSession(useSessionStore.getState().sessions[0]).permissionProfile).toBe('ask')
    await act(async () => {
      await latest.sendMessage({ sessionId: 'session-1', text: 'Continue' })
    })

    expect(runtime.resumeSession.mock.calls[0]?.[3]).toBe('ask')
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('Earlier research')
    expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toEqual({ kind: 'all' })
    await act(async () => {
      accepted.resolve(createSnapshot({ sessionIds: ['session-1'] }))
    })
    expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].permissionProfile).toBe('ask')
  })

  it.each(['approved', 'denied', 'failed'] as const)(
    'refreshes the shared folder list only after a committed permission response (%s)',
    async (decision) => {
      const folder = {
        id: 'folder',
        name: 'fixture-cli',
        path: '/fixture/.config/fixture-cli',
        access: 'rw' as const
      }
      const request: AcpPermissionRequest = {
        requestId: 'folder-request',
        sessionId: 'session-1',
        toolCallId: 'app-approval:folder-request',
        title: 'Folder access required',
        appOwned: true,
        rawInput: {
          notebookFolderApproval: {
            path: folder.path,
            access: 'rw',
            createDirectory: false,
            command: 'fixture-cli login'
          }
        },
        options: [
          {
            optionId: 'grant-and-retry',
            name: 'Grant and retry',
            kind: 'allow_once',
            scope: 'once'
          },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
        ]
      }
      const listGrantedRoots = vi.fn().mockResolvedValue([folder])
      window.api = { ...window.api, localFs: { listGrantedRoots } } as unknown as Window['api']
      useGrantedFoldersStore.setState({ roots: [], loaded: true })
      const runtime = createRuntime(
        createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [request] })
      )
      const deferred = Promise.withResolvers<AcpStateSnapshot>()
      runtime.respondToPermission.mockReturnValue(deferred.promise)
      runtimeMock.current = runtime
      await render()
      let response!: Promise<void>
      act(() => {
        response = latest.respondToPermission(
          request.requestId,
          decision === 'denied' ? 'deny' : 'grant-and-retry'
        )
      })
      expect(listGrantedRoots).not.toHaveBeenCalled()
      await act(async () => {
        if (decision === 'failed') deferred.reject(new Error('Grant failed'))
        else deferred.resolve(createSnapshot({ sessionIds: ['session-1'] }))
        await response
      })
      expect(listGrantedRoots).toHaveBeenCalledTimes(decision === 'approved' ? 1 : 0)
      expect(useGrantedFoldersStore.getState().roots).toEqual(
        decision === 'approved' ? [folder] : []
      )
      useGrantedFoldersStore.setState(createInitialGrantedFoldersState())
    }
  )

  it('hides a live permission immediately while its response is pending', async () => {
    const request = {
      requestId: 'permission-live',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Allow command?',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    const deferred = createDeferred<AcpStateSnapshot>()
    const runtime = createRuntime(
      createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [request] })
    )
    runtime.respondToPermission.mockImplementation(async () => {
      const snapshot = await deferred.promise
      runtime.state = snapshot
      return snapshot
    })
    runtimeMock.current = runtime
    await render()

    expect(latest.pendingPermissions).toEqual([request])

    let response!: Promise<void>
    act(() => {
      response = latest.respondToPermission('permission-live', 'allow-once')
    })

    expect(runtime.respondToPermission).toHaveBeenCalledOnce()
    expect(latest.pendingPermissions).toEqual([])

    deferred.resolve(createSnapshot({ sessionIds: ['session-1'] }))
    await act(async () => response)
    expect(latest.pendingPermissions).toEqual([])
  })

  it('keeps an approved permission hidden until durable history catches up', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    runtime.state = createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [request] })
    await render()
    expect(latest.pendingPermissions).toEqual([request])

    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    runtime.state = createSnapshot({ sessionIds: ['session-1'] })
    await render()
    // The live response has arrived, but the observer still holds the old durable snapshot.
    expect(useSessionStore.getState().sessions[0].runtimeContext?.permission?.state).toBe('pending')
    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()

    await act(async () => {
      useSessionStore.getState().clearPermissionPending(request.sessionId!, {
        authority: 'continuing',
        requestId: request.requestId
      })
    })
    expect(latest.pendingPermissions).toEqual([])
    const nextRequest = { ...request, requestId: 'permission-next' }
    runtime.state = createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [nextRequest] })
    await render()
    expect(latest.pendingPermissions).toEqual([nextRequest])
  })

  it('reports a permission response size limit for the affected Session', async () => {
    const request = {
      requestId: 'permission-size-limit',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Allow command?',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    const runtime = createRuntime(
      createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [request] })
    )
    runtime.respondToPermission.mockRejectedValue(
      Object.assign(new Error('Session exceeds the persistence limit.'), {
        code: SESSION_SIZE_LIMIT_ERROR_CODE
      })
    )
    runtimeMock.current = runtime
    const onSessionSizeLimit = vi.fn()
    await render(onSessionSizeLimit)

    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))

    expect(onSessionSizeLimit).toHaveBeenCalledWith('session-1')
  })

  it('reattaches a restored permission wait before sending its main-validated decision', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the verification',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    const request = {
      requestId: 'permission-restored',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run npm test',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-permission',
        activeRun: undefined,
        runtimeContext: {
          version: 1,
          revision: 1,
          permission: {
            state: 'pending',
            request,
            originatingPromptMessageId: session.messages[0].id,
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        }
      }))
    }))
    const runtime = createRuntime(createSnapshot())
    runtime.resumeSession.mockResolvedValue({
      sessionId: 'session-1',
      cwd: workspacePath,
      frameworkId: 'claude-code',
      backendId: 'claude-code:anthropic',
      contextReset: false
    })
    runtimeMock.current = runtime
    await render()
    const staleResponder = latest.respondToPermission

    expect(latest.pendingPermissions).toEqual([request])
    await act(async () => {
      await latest.respondToPermission('permission-restored', 'allow-once')
    })

    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      workspacePath,
      'project-1',
      'ask',
      'claude-code',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )
    expect(runtime.respondToPermission).toHaveBeenCalledWith('permission-restored', 'allow-once', {
      sessionId: 'session-1',
      projectId: 'project-1'
    })
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
    await act(async () => staleResponder('permission-restored', 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()
  })

  it('keeps a restored permission card actionable when its response fails', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the verification',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    const request = {
      requestId: 'permission-restored',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run npm test',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-permission',
        activeRun: undefined,
        runtimeContext: {
          version: 1,
          revision: 1,
          permission: {
            state: 'pending',
            request,
            originatingPromptMessageId: session.messages[0].id,
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        }
      }))
    }))
    const runtime = createRuntime(createSnapshot({ sessionIds: ['session-1'] }))
    runtime.respondToPermission.mockRejectedValue(new Error('Permission continuation unavailable'))
    runtimeMock.current = runtime
    await render()

    await act(async () => {
      await latest.respondToPermission('permission-restored', 'allow-once')
    })

    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-permission')
    expect(latest.pendingPermissions).toEqual([request])
    expect(runtime.respondToPermission).toHaveBeenCalledWith('permission-restored', 'allow-once', {
      sessionId: 'session-1',
      projectId: 'project-1'
    })

    await act(async () => {
      await latest.respondToPermission('permission-restored', 'allow-once')
    })
    expect(runtime.respondToPermission).toHaveBeenCalledTimes(2)
  })

  it('shows a restored permission response failure for its own Session', async () => {
    const { runtime } = arrangeRestoredPermission()
    runtime.respondToPermission.mockRejectedValue(new Error('Permission continuation unavailable'))
    await render()

    await act(async () => {
      await latest.respondToPermission('permission-restored', 'allow-once')
    })

    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBe(
      'Permission continuation unavailable'
    )
  })

  it('coalesces concurrent responses for the same restored permission request', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the verification',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    const request = {
      requestId: 'permission-restored',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run npm test',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-permission',
        activeRun: undefined,
        runtimeContext: {
          version: 1,
          revision: 1,
          permission: {
            state: 'pending',
            request,
            originatingPromptMessageId: session.messages[0].id,
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        }
      }))
    }))
    const deferred = createDeferred<AcpStateSnapshot>()
    const runtime = createRuntime(createSnapshot({ sessionIds: ['session-1'] }))
    runtime.respondToPermission.mockReturnValue(deferred.promise)
    runtimeMock.current = runtime
    await render()

    let first!: Promise<void>
    let duplicate!: Promise<void>
    act(() => {
      first = latest.respondToPermission('permission-restored', 'allow-once')
      duplicate = latest.respondToPermission('permission-restored', 'allow-once')
    })

    expect(runtime.respondToPermission).toHaveBeenCalledOnce()
    deferred.resolve(createSnapshot({ sessionIds: ['session-1'] }))
    await act(async () => Promise.all([first, duplicate]))
  })

  it('keeps a newly persisted permission card when its provider disconnects in-process', async () => {
    const prompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the verification',
      cwd: workspacePath,
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })
    const request = {
      requestId: 'permission-live',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run npm test',
      durable: true as const,
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    const runtime = createRuntime(
      createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [request] })
    )
    runtimeMock.current = runtime
    await render()

    const source = useSessionStore.getState().sessions[0]
    act(() =>
      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: {
          ...toPersistedSession(source),
          status: 'waiting-permission',
          runtimeContext: {
            version: 1,
            revision: 1,
            permission: {
              state: 'pending',
              request,
              originatingPromptMessageId: prompt!.messageId,
              fingerprint: 'a'.repeat(64),
              createdAt: 1
            }
          }
        },
        mode: 'permission-authority'
      })
    )

    runtime.state = createSnapshot({
      status: 'closed',
      sessionConnectionStatuses: { 'session-1': 'closed' }
    })
    await render()

    expect(latest.pendingPermissions).toEqual([request])
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      runtimeContext: { permission: { state: 'pending' } }
    })
    expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
  })

  it('keeps an accepted restored permission hidden across a newer pending projection', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    const deferred = createDeferred<AcpStateSnapshot>()
    runtime.respondToPermission.mockReturnValue(deferred.promise)
    await render()

    let first!: Promise<void>
    act(() => {
      first = latest.respondToPermission('permission-restored', 'allow-once')
    })
    deferred.resolve(createSnapshot({ sessionIds: ['session-1'] }))
    await act(async () => first)
    act(() => projectRestoredPermissionPending(request))
    expect(latest.pendingPermissions).toEqual([])
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()
    await act(async () => latest.respondToPermission('permission-restored', 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()
  })

  it('preserves an explicit Main rearm that arrives before the restored response settles', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    const deferred = createDeferred<AcpStateSnapshot>()
    runtime.respondToPermission.mockReturnValue(deferred.promise)
    await render()

    let first!: Promise<void>
    act(() => {
      first = latest.respondToPermission('permission-restored', 'allow-once')
      useSessionStore.getState().clearPermissionPending('session-1', {
        authority: 'continuing',
        requestId: request.requestId
      })
    })
    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-rearmed',
          timestamp: 3,
          kind: 'permission',
          level: 'info',
          sessionId: 'session-1',
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE
        }
      ]
    })
    await render()

    deferred.resolve(createSnapshot({ sessionIds: ['session-1'] }))
    await act(async () => first)
    expect(latest.pendingPermissions).toEqual([request])
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()

    await act(async () => latest.respondToPermission('permission-restored', 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledTimes(2)

    runtime.state = createSnapshot({ sessionIds: ['session-1'], events: [] })
    await render()
    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-rearmed',
          timestamp: 3,
          kind: 'permission',
          level: 'info',
          sessionId: 'session-1',
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE
        }
      ]
    })
    await render()

    expect(useSessionStore.getState().sessions[0].runtimeContext?.permission?.state).toBe(
      'continuing'
    )
    await act(async () => latest.respondToPermission('permission-restored', 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledTimes(2)
  })

  it('keeps a terminal request hidden when an earlier rearm replays without a local attempt', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-rearmed-before-attempt',
          timestamp: 1,
          kind: 'permission',
          level: 'info',
          sessionId: request.sessionId,
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE
        }
      ]
    })
    await render()

    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-settled-without-attempt',
          timestamp: 2,
          kind: 'permission',
          level: 'info',
          sessionId: request.sessionId,
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_SETTLED_EVENT_TITLE
        }
      ]
    })
    await render()
    runtime.state = createSnapshot({ sessionIds: ['session-1'], events: [] })
    await render()
    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-rearmed-before-attempt',
          timestamp: 1,
          kind: 'permission',
          level: 'info',
          sessionId: request.sessionId,
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE
        }
      ]
    })
    await render()
    act(() => projectRestoredPermissionPending(request))

    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).not.toHaveBeenCalled()
  })

  it('rejects an older quit-drain rearm that resolves after a newer terminal snapshot', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    const olderPull = createDeferred<AcpStateSnapshot>()
    window.api = {
      ...window.api,
      acp: { getState: vi.fn().mockReturnValue(olderPull.promise) }
    } as never
    await render()
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))

    const drain = drainWorkspaceRuntimeEventsForPersistence(request.sessionId)
    // The subscription reserves revision 2 synchronously before React commits its state/effects.
    expect(acceptAcpRuntimeSnapshotRevision({ revision: 2 })).toBe(true)
    await act(async () => {
      olderPull.resolve(
        createSnapshot({
          revision: 1,
          sessionIds: [request.sessionId],
          events: [
            {
              id: 'permission-rearmed-older-unseen',
              timestamp: 1,
              kind: 'permission',
              level: 'info',
              sessionId: request.sessionId,
              permissionRequestId: request.requestId,
              title: ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE
            }
          ]
        })
      )
      await drain
    })
    expect(useSessionStore.getState().sessions[0].runtimeContext?.permission?.state).toBe(
      'continuing'
    )

    runtime.state = createSnapshot({
      revision: 2,
      sessionIds: [request.sessionId],
      events: [
        {
          id: 'permission-settled-newer',
          timestamp: 2,
          kind: 'permission',
          level: 'info',
          sessionId: request.sessionId,
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_SETTLED_EVENT_TITLE
        }
      ]
    })
    await render()

    expect(useSessionStore.getState().sessions[0].runtimeContext?.permission?.state).not.toBe(
      'pending'
    )
    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()
  })

  it('cleans an accepted tombstone when its continuing Session is deleted', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    await render()
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(useSessionStore.getState().sessions[0].runtimeContext?.permission?.state).toBe(
      'continuing'
    )

    const deletedSession = structuredClone(useSessionStore.getState().sessions[0])
    act(() => useSessionStore.setState({ sessions: [] }))
    await render()
    act(() => useSessionStore.setState({ sessions: [deletedSession] }))
    act(() => projectRestoredPermissionPending(request))
    await render()

    expect(latest.pendingPermissions).toEqual([request])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledTimes(2)
  })

  it('releases an accepted response only for a matching Main rearm', async () => {
    const { request, runtime } = arrangeRestoredPermission()
    await render()

    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-rearmed-mismatch',
          timestamp: 3,
          kind: 'permission',
          level: 'info',
          sessionId: 'session-1',
          permissionRequestId: 'permission-other',
          title: ACP_RESTORED_PERMISSION_REARMED_EVENT_TITLE
        }
      ]
    })
    await render()

    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()

    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-settled',
          timestamp: 4,
          kind: 'permission',
          level: 'info',
          sessionId: 'session-1',
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_SETTLED_EVENT_TITLE
        }
      ]
    })
    await render()
    act(() => projectRestoredPermissionPending(request))
    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()

    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-rearm-failed',
          timestamp: 5,
          kind: 'permission',
          level: 'error',
          sessionId: 'session-1',
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_REARM_FAILED_EVENT_TITLE
        }
      ]
    })
    await render()
    act(() => projectRestoredPermissionPending(request))
    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledOnce()

    const deletedSession = structuredClone(useSessionStore.getState().sessions[0])
    act(() => useSessionStore.setState({ sessions: [] }))
    await render()
    act(() => useSessionStore.setState({ sessions: [deletedSession] }))
    await render()

    expect(latest.pendingPermissions).toEqual([request])
    const secondResponse = createDeferred<AcpStateSnapshot>()
    runtime.respondToPermission.mockReturnValueOnce(secondResponse.promise)
    let second!: Promise<void>
    act(() => {
      second = latest.respondToPermission(request.requestId, 'allow-once')
    })
    runtime.state = createSnapshot({
      sessionIds: ['session-1'],
      events: [
        {
          id: 'permission-clear-failed-before-acceptance',
          timestamp: 6,
          kind: 'permission',
          level: 'error',
          sessionId: 'session-1',
          permissionRequestId: request.requestId,
          title: ACP_RESTORED_PERMISSION_CLEAR_FAILED_EVENT_TITLE
        }
      ]
    })
    await render()
    secondResponse.resolve(createSnapshot({ sessionIds: ['session-1'] }))
    await act(async () => second)

    expect(runtime.respondToPermission).toHaveBeenCalledTimes(2)
    act(() => projectRestoredPermissionPending(request))
    expect(latest.pendingPermissions).toEqual([])
    await act(async () => latest.respondToPermission(request.requestId, 'allow-once'))
    expect(runtime.respondToPermission).toHaveBeenCalledTimes(2)
  })

  it('skips granted-folder store refreshes on remote web surfaces', async () => {
    const refresh = vi.fn(async () => [])
    useGrantedFoldersStore.setState({ ...createInitialGrantedFoldersState(), refresh })
    const folderRequest: AcpPermissionRequest = {
      requestId: 'folder-remote-skip',
      sessionId: 'session-1',
      toolCallId: 'app-approval:folder-remote-skip',
      title: 'Folder access required',
      appOwned: true,
      rawInput: {
        notebookFolderApproval: {
          path: '/fixture/external',
          command: 'fixture-cli login',
          access: 'rw',
          createDirectory: false
        }
      },
      options: [{ optionId: 'grant-and-retry', name: 'Grant and retry', kind: 'allow_once' }]
    }
    const runtime = createRuntime(
      createSnapshot({ sessionIds: ['session-1'], pendingPermissions: [folderRequest] })
    )
    runtimeMock.current = runtime
    window.api = {
      ...window.api,
      localFs: {} as Window['api']['localFs']
    } as never
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    await render()
    await act(async () => latest.respondToPermission(folderRequest.requestId, 'grant-and-retry'))
    expect(refresh).not.toHaveBeenCalled()
  })
})
