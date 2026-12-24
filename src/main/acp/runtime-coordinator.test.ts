import {
  composerSend,
  withComposerSend,
  withDesktopComposerCaller
} from './prompt-preparation-owner'
import { withNotebookUserOperation } from '../notebook/execution-intent'
import { RuntimeSessionSendExpiredError } from '../session-persistence/runtime-session-owner'
import { OpenCodeCatalogMismatch } from '../agent-framework/opencode-desktop-plugin'
import { taskRunTracing } from './task-run-tracing'
import { freshSessionAttachment } from './session-agent-target'
import { SessionPromptAdmissionError } from './runtime-activity-port'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import ts from 'typescript'
import { RequestError } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'

import type {
  AcpCreateSessionRequest,
  AcpCreateSessionResponse,
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpPromptRequest,
  AcpRuntimeEvent,
  AcpStateSnapshot,
  AcpStateUpdate
} from '../../shared/acp'
import { MAX_ACP_RUNTIME_EVENTS, toAcpStateCommandResponse } from '../../shared/acp'
import type { AcpSessionAgentTarget } from '../../shared/acp'
import { AcpRuntimeCoordinator } from './runtime-coordinator'
import { createAcpCreateSessionWorkflow } from './create-session-workflow'
import { retainSessionCreationCleanup } from './session-creation-cleanup'
import type { AcpRuntime, AcpRuntimeCallbacks } from './runtime'
import type { ConversationPermissionGrantStore } from './permission-broker'
import type { AgentModelChangeTarget } from '../agent-framework'
import type { AgentFrameworkId } from '../../shared/settings'
import { DEFAULT_AGENT_FRAMEWORK_ID } from '../../shared/agent-framework-id'
import { DelegateMessageParkedError } from '../delegation/execution-port'
import type { RootDelegatedWorkControl } from '../delegation/production-composition'
import { createProjectHandlers } from '../projects/ipc'
import { ArchiveCoordinator } from '../archive/coordinator'
import { ArchiveAvailabilityError } from '../archive/availability-error'
import type { Project } from '../../shared/projects'
import { getActiveConversationContext } from '../../shared/conversation-graph'
import { createAcpHandlerWorkflows } from './handler-workflows'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession
} from '../../shared/session-persistence'
import { ApplicationEventHub } from '../application-events'
import { connectDesktopRuntime } from '../desktop-runtime-client'
import { createDesktopRuntimeLifecycle } from '../desktop-runtime-lifecycle'
import { startDesktopRuntimeTransport } from '../desktop-runtime-transport'

const createDeferred = <Value = void>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
  reject: (error: unknown) => void
} => {
  let resolve!: (value: Value) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<Value>((promiseResolve, promiseReject) => {
    resolve = promiseResolve
    reject = promiseReject
  })
  return { promise, resolve, reject }
}

const emptySnapshot = (): AcpStateSnapshot => ({
  status: 'connected',
  cwd: '/workspace',
  sessionIds: [],
  events: [],
  pendingPermissions: [],
  permissionProfiles: {},
  permissionGrants: {},
  contextUsageBySession: {},
  promptInFlight: false,
  promptInFlightSessionIds: []
})

const runtimeEventId = (runtimeSequence: number, eventId: string): RegExp =>
  new RegExp(`^runtime-${runtimeSequence}-[0-9a-f-]{36}:${eventId}$`, 'u')

const retainedSessionCancellationKeys = (owner: object): unknown[] =>
  Object.entries(owner).flatMap(([name, value]) =>
    name.includes('sessionCancellation') && value instanceof Map ? Array.from(value.keys()) : []
  )

const createFakeRuntime = (options: {
  frameworkId: AgentFrameworkId
  sessionIds: string[]
  callbacks: AcpRuntimeCallbacks
  permissionGrantStore?: ConversationPermissionGrantStore
  beforePromptStart?: () => Promise<void>
  beforeProviderPromptAccepted?: () => Promise<void>
  skipProviderPromptAccepted?: boolean
  beforeReviewerSession?: () => Promise<void>
  resumeResult?: Partial<AcpCreateSessionResponse>
  beforeResume?: () => Promise<void>
  afterResumeAttached?: () => Promise<void>
  eligibleAttachmentUri?: string
  activePromptSessions?: { projectId: string; sessionId: string }[]
  quitBlockingSessions?: { projectId: string; sessionId: string }[]
  prompt?: (sessionId: string) => Promise<unknown>
  holdAfterPromptEnded?: () => Promise<void>
  stateOnlyEventUpdates?: boolean
}): {
  runtime: AcpRuntime
  connect: ReturnType<typeof vi.fn>
  createSession: ReturnType<typeof vi.fn>
  resetSessionContext: ReturnType<typeof vi.fn>
  switchSpecialist: ReturnType<typeof vi.fn>
  compactSession: ReturnType<typeof vi.fn>
  resumeSession: ReturnType<typeof vi.fn>
  cancelPrompt: ReturnType<typeof vi.fn>
  deleteSession: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  requestRetirement: ReturnType<typeof vi.fn>
  requestProviderReconnect: ReturnType<typeof vi.fn>
  sendPrompt: ReturnType<typeof vi.fn>
  sendAppContinuation: ReturnType<typeof vi.fn>
  captureSteeringTurn: ReturnType<typeof vi.fn>
  steerFollowUp: ReturnType<typeof vi.fn>
  steerSideChatAdvisory: ReturnType<typeof vi.fn>
  applyReasoningEffortChange: ReturnType<typeof vi.fn>
  applyModelChange: ReturnType<typeof vi.fn>
  captureBackend: ReturnType<typeof vi.fn>
  beginProviderTurnObservation: ReturnType<typeof vi.fn>
  captureSessionModel: ReturnType<typeof vi.fn>
  setPermissionProfile: ReturnType<typeof vi.fn>
  setMemoryEnabled: ReturnType<typeof vi.fn>
  respondToPermission: ReturnType<typeof vi.fn>
  requestUserInput: ReturnType<typeof vi.fn>
  disableLiteratureContext: ReturnType<typeof vi.fn>
  callSessionPlan: ReturnType<typeof vi.fn>
  getSessionPlanProjection: ReturnType<typeof vi.fn>
  respondSessionPlan: ReturnType<typeof vi.fn>
  emitEvent: (event: AcpRuntimeEvent) => void
  emitPermission: (request: AcpPermissionRequest) => void
  emitState: (overrides: Partial<AcpStateSnapshot>) => void
  setStateSilently: (overrides: Partial<AcpStateSnapshot>) => void
  emitRetired: () => void
} => {
  let snapshot = emptySnapshot()
  let sessionIndex = 0
  let turnSequence = 0
  const sessionProjects = new Map<string, string>()
  const connect = vi.fn(async () => snapshot)
  const createSession = vi.fn(async (request: { projectId?: string } = {}) => {
    const sessionId = options.sessionIds[sessionIndex]
    sessionIndex += 1
    sessionProjects.set(sessionId, request.projectId ?? 'Artifacts')
    snapshot = { ...snapshot, sessionId, sessionIds: [...snapshot.sessionIds, sessionId] }
    options.callbacks.onStateChanged?.(snapshot)
    return { sessionId, cwd: '/workspace', frameworkId: options.frameworkId }
  })
  const resumeSession = vi.fn(
    async ({ sessionId, projectId }: { sessionId: string; projectId?: string }) => {
      await options.beforeResume?.()
      sessionProjects.set(sessionId, projectId ?? 'Artifacts')
      snapshot = {
        ...snapshot,
        sessionId,
        sessionIds: snapshot.sessionIds.includes(sessionId)
          ? snapshot.sessionIds
          : [...snapshot.sessionIds, sessionId]
      }
      options.callbacks.onStateChanged?.(snapshot)
      await options.afterResumeAttached?.()
      return {
        sessionId,
        cwd: '/workspace',
        frameworkId: options.frameworkId,
        contextReset: true,
        ...options.resumeResult
      }
    }
  )
  const resetSessionContext = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
    sessionId,
    cwd: '/workspace',
    frameworkId: options.frameworkId,
    contextReset: true
  }))
  const switchSpecialist = vi.fn(async () => ({ contextReset: false }))
  const compactSession = vi.fn(async () => ({ stopReason: 'end_turn' }))
  const cancelPrompt = vi.fn(async () => snapshot)
  const deleteSession = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    sessionProjects.delete(sessionId)
    snapshot = {
      ...snapshot,
      sessionId: snapshot.sessionId === sessionId ? undefined : snapshot.sessionId,
      sessionIds: snapshot.sessionIds.filter((candidate) => candidate !== sessionId)
    }
    options.callbacks.onStateChanged?.(snapshot)
    return snapshot
  })
  const disconnect = vi.fn(async () => snapshot)
  const requestRetirement = vi.fn(async () => undefined)
  const requestProviderReconnect = vi.fn(async () => undefined)
  const applyReasoningEffortChange = vi.fn(async () => true)
  const applyModelChange = vi.fn(async () => true)
  const captureBackend = vi.fn(() => ({ backendId: `${options.frameworkId}:owned` }) as never)
  const beginProviderTurnObservation = vi.fn(async () => ({
    finalize: vi.fn(async () => ({})),
    cancel: vi.fn()
  }))
  const captureSessionModel = vi.fn((sessionId: string) => ({
    backend: { backendId: `${options.frameworkId}:owned` },
    appliedModel: `${sessionId}:applied`
  }))
  const setPermissionProfile = vi.fn(async () => snapshot)
  const setMemoryEnabled = vi.fn()
  const respondToPermission = vi.fn((response: AcpPermissionResponse) => {
    options.callbacks.onPermissionSettled?.(
      response.requestId,
      response.cancelled ? 'cancelled' : 'resolved'
    )
    return snapshot
  })
  const requestUserInput = vi.fn(async () => ({ action: 'answered', answer: 'Minimal' }))
  const disableLiteratureContext = vi.fn(async () => undefined)
  const callSessionPlan = vi.fn(async () => ({ ok: true }))
  const getSessionPlanProjection = vi.fn(async () => null)
  const respondSessionPlan = vi.fn(async () => ({ changed: false }))
  const shutdown = vi.fn()
  const shutdownForQuit = vi.fn(async () => ({ reaped: true }))
  const shutdownForUpdateGate = vi.fn(async () => ({ reaped: true }))
  const runPrompt = async (
    { sessionId }: { sessionId: string },
    promptAttemptId?: string,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>
  ): Promise<unknown> => {
    await options.beforePromptStart?.()
    await onPromptAdmitted?.()
    const turnToken = `turn-${++turnSequence}`
    snapshot = {
      ...snapshot,
      promptInFlight: true,
      promptInFlightSessionIds: [...snapshot.promptInFlightSessionIds, sessionId]
    }
    options.callbacks.onPromptStarted?.(sessionId, turnToken, promptAttemptId)
    if (options.eligibleAttachmentUri) {
      options.callbacks.onSkillImportAttachmentEligible?.(
        sessionId,
        turnToken,
        options.eligibleAttachmentUri
      )
    }
    options.callbacks.onStateChanged?.(snapshot)

    let ended = false
    const endPrompt = (): void => {
      if (ended) return
      ended = true
      options.callbacks.onPromptEnded?.(sessionId, turnToken)
      snapshot = {
        ...snapshot,
        promptInFlight: false,
        promptInFlightSessionIds: snapshot.promptInFlightSessionIds.filter(
          (candidate) => candidate !== sessionId
        )
      }
      options.callbacks.onStateChanged?.(snapshot)
    }
    try {
      const prompt = options.prompt
        ? options.prompt(sessionId)
        : Promise.resolve({ stopReason: 'end_turn' })
      await options.beforeProviderPromptAccepted?.()
      if (!options.skipProviderPromptAccepted) {
        options.callbacks.onProviderPromptAccepted?.(sessionId, promptAttemptId)
      }
      const result = await prompt
      endPrompt()
      await options.holdAfterPromptEnded?.()
      return result
    } finally {
      endPrompt()
    }
  }
  const sendPrompt = vi.fn(runPrompt)
  const captureSteeringTurn = vi.fn<() => () => boolean>(() => () => true)
  const steerFollowUp = vi.fn(async () => ({
    injected: true as const,
    transport: 'acp-steering' as const,
    messageId: 'message-steer-1'
  }))
  const steerSideChatAdvisory = vi.fn(async () => ({
    injected: true as const,
    promptMessageId: 'prompt-live'
  }))
  const sendApplicationPrompt = vi.fn(
    async (
      ...[request, _attribution, admission]: Parameters<AcpRuntime['sendApplicationPrompt']>
    ) => {
      void _attribution
      await admission?.onPromptAdmitted?.()
      return runPrompt(request, admission?.promptAttemptId)
    }
  )
  const sendAppContinuation = vi.fn(runPrompt)
  const sessionEfforts = new Map<string, import('@aipoch/providers').ResolvedReasoningEffort>()
  const runtime = {
    supersedeSessionAffinity: vi.fn(),
    hasPendingProviderDeletion: () => false,
    hasPendingSessionWriterRelease: vi.fn(() => false),
    releaseSessionForTransfer: vi.fn(async () => undefined),
    getSessionReasoningEffort: (id: string) => sessionEfforts.get(id),
    applySessionReasoningEffortChange: vi.fn(
      async (id: string, effort: import('@aipoch/providers').ResolvedReasoningEffort) => {
        sessionEfforts.set(id, effort)
        return true
      }
    ),
    getSessionFramework: (sessionId: string) =>
      snapshot.sessionIds.includes(sessionId) ? options.frameworkId : undefined,
    getSnapshot: () => snapshot,
    getState: () => toAcpStateCommandResponse({ ...snapshot, revision: 0 }).result,
    getActivePromptSessions: () => options.activePromptSessions ?? [],
    getQuitBlockingPromptSessions: () => options.quitBlockingSessions ?? [],
    hasLiveSession: (projectId: string, sessionId: string) =>
      snapshot.sessionIds.includes(sessionId) && sessionProjects.get(sessionId) === projectId,
    liveSessionProjectId: (sessionId: string) => sessionProjects.get(sessionId),
    isSessionUsingFramework: (sessionId: string, frameworkId: string) =>
      snapshot.sessionIds.includes(sessionId) && options.frameworkId === frameworkId,
    connect,
    createSession,
    resumeSession,
    resetSessionContext,
    captureSessionResumeCleanup: vi.fn(({ sessionId }: { sessionId: string }) => async () => {
      sessionProjects.delete(sessionId)
      snapshot = {
        ...snapshot,
        sessionId: snapshot.sessionId === sessionId ? undefined : snapshot.sessionId,
        sessionIds: snapshot.sessionIds.filter((id) => id !== sessionId)
      }
      options.callbacks.onStateChanged?.(snapshot)
    }),
    captureHandoffSessionResume: () => async () => undefined,
    switchSpecialist,
    compactSession,
    cancelPrompt,
    deleteSession,
    revokePermissionGrant: vi.fn(
      ({ sessionId, categoryKey }: { sessionId: string; categoryKey: string }) => {
        options.permissionGrantStore?.revoke(sessionId, categoryKey)
        options.callbacks.onStateChanged?.(snapshot)
        return snapshot
      }
    ),
    sendPrompt,
    sendApplicationPrompt,
    sendAppContinuation,
    captureSteeringTurn,
    steerFollowUp,
    steerSideChatAdvisory,
    withPromptAdmission: vi.fn(async (work: () => Promise<unknown>) => work()),
    withActivity: vi.fn(
      async (_activityOptions: unknown, work: (scopedRuntime: AcpRuntime) => Promise<unknown>) =>
        work(runtime)
    ),
    buildReviewerSession: vi.fn(async () => {
      await options.beforeReviewerSession?.()
      return { session: { sessionId: `reviewer-${options.frameworkId}` } }
    }),
    disposeReviewerSession: vi.fn(() => ({
      rejectedToolCalls: 0,
      reviewerBridgeScoped: undefined
    })),
    disconnect,
    get cleanupConfirmed() {
      return true
    },
    requestRetirement,
    requestProviderReconnect,
    requestIdleRelease: vi.fn(),
    setForeground: vi.fn(),
    applyReasoningEffortChange,
    applyModelChange,
    captureBackend,
    beginProviderTurnObservation,
    captureSessionModel,
    setPermissionProfile,
    setMemoryEnabled,
    respondToPermission,
    requestUserInput,
    disableLiteratureContext,
    callSessionPlan,
    getSessionPlanProjection,
    respondSessionPlan,
    shutdown,
    shutdownForQuit,
    shutdownForUpdateGate
  } as unknown as AcpRuntime

  return {
    runtime,
    connect,
    createSession,
    resetSessionContext,
    switchSpecialist,
    compactSession,
    resumeSession,
    cancelPrompt,
    deleteSession,
    disconnect,
    requestRetirement,
    requestProviderReconnect,
    sendPrompt,
    sendAppContinuation,
    captureSteeringTurn,
    steerFollowUp,
    steerSideChatAdvisory,
    applyReasoningEffortChange,
    applyModelChange,
    captureBackend,
    beginProviderTurnObservation,
    captureSessionModel,
    setPermissionProfile,
    setMemoryEnabled,
    respondToPermission,
    requestUserInput,
    disableLiteratureContext,
    callSessionPlan,
    getSessionPlanProjection,
    respondSessionPlan,
    emitEvent: (event) => {
      snapshot = {
        ...snapshot,
        events: [...snapshot.events, event].slice(
          options.stateOnlyEventUpdates ? -MAX_ACP_RUNTIME_EVENTS : 0
        )
      }
      options.callbacks.onEvent?.(event)
      options.callbacks.onStateChanged?.(
        options.stateOnlyEventUpdates
          ? toAcpStateCommandResponse({ ...snapshot, revision: 0 }).result
          : snapshot
      )
    },
    emitPermission: (request) => {
      snapshot = { ...snapshot, pendingPermissions: [...snapshot.pendingPermissions, request] }
      options.callbacks.onPermissionRequest?.(request)
      options.callbacks.onStateChanged?.(snapshot)
    },
    emitState: (overrides) => {
      snapshot = { ...snapshot, ...overrides }
      options.callbacks.onStateChanged?.(
        options.stateOnlyEventUpdates
          ? toAcpStateCommandResponse({ ...snapshot, revision: 0 }).result
          : snapshot
      )
    },
    setStateSilently: (overrides) => {
      snapshot = { ...snapshot, ...overrides }
    },
    emitRetired: () => options.callbacks.onRetired?.()
  }
}

describe('full-access subscriptions across runtime ownership', () => {
  type AuthorityRuntime = ReturnType<typeof createFakeRuntime> & {
    listeners: Set<(allowed: boolean) => void>
    subscribe: ReturnType<typeof vi.fn>
    setFull: (allowed: boolean) => void
    emitLate: (allowed: boolean) => void
  }
  const target = {
    frameworkId: DEFAULT_AGENT_FRAMEWORK_ID,
    providerId: 'provider',
    model: 'old',
    reasoningEffort: 'high'
  } as const
  const setup = (): { coordinator: AcpRuntimeCoordinator; created: AuthorityRuntime[] } => {
    const created: AuthorityRuntime[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: ['session'],
        callbacks
      })
      let full = true
      const listeners = new Set<(allowed: boolean) => void>()
      const captured = new Set<(allowed: boolean) => void>()
      const subscribe = vi.fn((_sessionId: string, listener: (allowed: boolean) => void) => {
        listeners.add(listener)
        captured.add(listener)
        return () => {
          listeners.delete(listener)
        }
      })
      Object.assign(fake.runtime, {
        hasFullAccess: () => full,
        subscribeFullAccess: subscribe,
        releaseSessionForTransfer: vi.fn(async () => {
          fake.setStateSilently({ sessionIds: [], sessionId: undefined })
          return 'provider-session'
        })
      })
      created.push({
        ...fake,
        listeners,
        subscribe,
        setFull: (allowed) => {
          full = allowed
          for (const listener of listeners) listener(allowed)
        },
        emitLate: (allowed) => {
          for (const listener of captured) listener(allowed)
        }
      })
      return fake.runtime
    })
    return { coordinator, created }
  }

  it('moves foreground protection with the logical Session during a model change', async () => {
    const { coordinator, created } = setup()
    const document = new AbortController()
    coordinator.setForegroundSessions(document.signal, ['session'])
    await coordinator.createSession({ agentTarget: target })
    const old = created.at(-1)!.runtime
    expect(old.setForeground).toHaveBeenCalledExactlyOnceWith(true)
    await coordinator.resumeSession({
      sessionId: 'session',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'new' }
    })
    const current = created.at(-1)!.runtime
    expect(current).not.toBe(old)
    expect(old.setForeground).toHaveBeenLastCalledWith(false)
    expect(current.setForeground).toHaveBeenCalledExactlyOnceWith(true)
    document.abort()
    expect(current.setForeground).toHaveBeenLastCalledWith(false)
  })

  it('follows a full-to-full handoff and ignores the old owner before notifying a downgrade', async () => {
    const { coordinator, created } = setup()
    await coordinator.createSession({ agentTarget: target })
    const old = created.at(-1)!
    const changed = vi.fn()
    const unsubscribe = coordinator.subscribeFullAccess('session', changed)
    await coordinator.resumeSession({
      sessionId: 'session',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'new' }
    })
    const current = created.at(-1)!
    expect(current).not.toBe(old)
    expect(old.listeners.size).toBe(0)
    expect(current.listeners.size).toBe(1)
    expect(coordinator.hasFullAccess('session')).toBe(true)
    old.emitLate(false)
    expect(changed).not.toHaveBeenCalled()
    current.setFull(false)
    expect(changed).toHaveBeenCalledExactlyOnceWith(false)
    old.emitLate(true)
    expect(changed).toHaveBeenCalledTimes(1)
    unsubscribe()
    expect(current.listeners.size).toBe(0)
    await coordinator.resumeSession({
      sessionId: 'session',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'newer' }
    })
    expect(created.at(-1)!.subscribe).not.toHaveBeenCalled()
    current.emitLate(true)
    expect(changed).toHaveBeenCalledTimes(1)
    coordinator.shutdown()
  })

  it('keeps a replacement subscription registered when an old unsubscribe repeats', async () => {
    const { coordinator, created } = setup()
    await coordinator.createSession({ agentTarget: target })
    const unsubscribeOld = coordinator.subscribeFullAccess('session', vi.fn())
    unsubscribeOld()
    const changed = vi.fn()
    const unsubscribe = coordinator.subscribeFullAccess('session', changed)
    unsubscribeOld()
    await coordinator.resumeSession({
      sessionId: 'session',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'new' }
    })
    created.at(-1)!.setFull(false)
    expect(changed).toHaveBeenCalledExactlyOnceWith(false)
    unsubscribe()
    coordinator.shutdown()
  })

  it('subscribes before attachment and rebinds when an unowned session is discovered', async () => {
    const { coordinator, created } = setup()
    const changed = vi.fn()
    const unsubscribe = coordinator.subscribeFullAccess('session', changed)
    await coordinator.createSession({ agentTarget: target })
    const owner = created.at(-1)!
    expect(changed).toHaveBeenLastCalledWith(true)
    owner.emitState({ sessionIds: [], sessionId: undefined })
    expect(changed).toHaveBeenLastCalledWith(false)
    expect(owner.listeners.size).toBe(0)
    owner.setStateSilently({ sessionIds: ['session'], sessionId: 'session' })
    expect(coordinator.hasFullAccess('session')).toBe(true)
    expect(changed).toHaveBeenLastCalledWith(true)
    owner.setFull(false)
    expect(changed).toHaveBeenLastCalledWith(false)
    unsubscribe()
    coordinator.shutdown()
  })

  it.each(['delete', 'retire', 'disconnect', 'shutdown'] as const)(
    'revokes and unbinds on %s, then follows a new owner',
    async (removal) => {
      const { coordinator, created } = setup()
      await coordinator.createSession({ agentTarget: target })
      const old = created.at(-1)!
      const changed = vi.fn()
      const unsubscribe = coordinator.subscribeFullAccess('session', changed)
      if (removal === 'delete') await coordinator.deleteSession({ sessionId: 'session' })
      else if (removal === 'retire') old.emitRetired()
      else if (removal === 'disconnect') await coordinator.disconnect()
      else coordinator.shutdown()
      expect(changed).toHaveBeenCalledExactlyOnceWith(false)
      expect(old.listeners.size).toBe(0)
      old.emitLate(true)
      expect(changed).toHaveBeenCalledTimes(1)
      await coordinator.resumeSession({
        sessionId: 'session',
        cwd: '/workspace',
        agentTarget: { ...target, model: 'new' }
      })
      const current = created.at(-1)!
      expect(changed).toHaveBeenLastCalledWith(true)
      current.setFull(false)
      expect(changed).toHaveBeenLastCalledWith(false)
      unsubscribe()
      coordinator.shutdown()
    }
  )
})

describe('AcpRuntimeCoordinator', () => {
  it('holds a shared runtime until the last pane or document releases it', async () => {
    const runtimes: AcpRuntime[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const { runtime } = createFakeRuntime({
        frameworkId: 'pi',
        sessionIds: ['A', 'B'],
        callbacks
      })
      runtimes.push(runtime)
      return runtime
    })
    const first = new AbortController()
    const second = new AbortController()
    await coordinator.createSession()
    await coordinator.createSession()
    expect(runtimes).toHaveLength(1)
    const { setForeground } = runtimes[0]
    coordinator.setForegroundSessions(first.signal, ['A'])
    coordinator.setForegroundSessions(first.signal, ['A', 'B'])
    coordinator.setForegroundSessions(second.signal, ['B'])
    coordinator.setForegroundSessions(first.signal, [])
    first.abort()
    expect(setForeground).toHaveBeenCalledExactlyOnceWith(true)
    second.abort()
    coordinator.setForegroundSessions(second.signal, ['A'])
    expect(setForeground).toHaveBeenCalledTimes(2)
    expect(setForeground).toHaveBeenLastCalledWith(false)
  })

  it('releases an unaccepted context reset so retry can prepare history before sending', async () => {
    const session = materializeSessionConversationGraph({
      id: 'session-1',
      projectId: 'project-1',
      cwd: '/workspace',
      title: 'Research',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'question',
          role: 'user',
          content: 'Follow up',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:local',
      providerSessionId: 'provider-1',
      agentConfiguration: { providerId: 'local', reasoningEffort: 'medium' },
      promptPreparation: {
        id: 'prepare-1',
        preparedAt: 1,
        projectId: 'project-1',
        sessionId: 'session-1',
        promptMessageId: 'question',
        mode: 'new',
        previousState: { status: 'idle' },
        expectedState: { status: 'running' }
      }
    } satisfies PersistedChatSession)
    let provider!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      provider = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [session.id],
        callbacks,
        // A provider can retain its Session ID while reporting lost model context.
        resumeResult: {
          backendId: session.agentBackendId,
          providerSessionId: session.providerSessionId,
          contextReset: true
        }
      })
      return provider.runtime
    })
    const workflows = createAcpHandlerWorkflows(
      coordinator,
      { create: vi.fn() },
      undefined,
      undefined,
      {
        sessionProjectId: async () => session.projectId,
        loadSession: async () => session,
        resolveSessionAgentTarget: async () => ({
          frameworkId: 'claude-code',
          ...session.agentConfiguration!
        })
      }
    )
    await expect(
      workflows.sendPrompt({
        sessionId: session.id,
        text: 'Follow up',
        provenanceContext: getActiveConversationContext(session.conversationGraph!, 'question')
      })
    ).rejects.toMatchObject({ code: 'session-revision-conflict' })
    expect(provider.resumeSession).toHaveBeenCalledOnce()
    expect(provider.sendPrompt).not.toHaveBeenCalled()
    expect(coordinator.getSnapshot().sessionIds).not.toContain(session.id)
    expect(coordinator.hasLiveSession(session.projectId, session.id)).toBe(false)
    await expect(
      coordinator.resumeSession({
        sessionId: session.id,
        projectId: session.projectId,
        cwd: session.cwd,
        providerSessionId: session.providerSessionId
      })
    ).resolves.toMatchObject({ contextReset: true })
    expect(coordinator.hasLiveSession(session.projectId, session.id)).toBe(true)
  })

  it.each([
    'retry with preparation',
    'retry after cleanup',
    'stop',
    'stale revision',
    'new send',
    'unknown failure',
    'uncertain dispatch'
  ] as const)(
    'guards manual send recovery across detached Agent reconnect: %s',
    async (scenario) => {
      const canRetry = scenario === 'retry with preparation' || scenario === 'retry after cleanup'
      const hasPreparation = scenario !== 'uncertain dispatch' && scenario !== 'retry after cleanup'
      const session = materializeSessionConversationGraph({
        id: 'session-1',
        projectId: 'project-1',
        cwd: '/workspace',
        title: 'Research',
        revision: 2,
        status: hasPreparation ? 'running' : 'idle',
        createdAt: 1,
        updatedAt: 1,
        messages: [
          {
            id: 'question',
            role: 'user',
            content: 'Follow up',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        agentFrameworkId: 'claude-code',
        agentBackendId: 'claude-code:local',
        providerSessionId: 'provider-1',
        agentConfiguration: { providerId: 'local', reasoningEffort: 'medium' },
        ...(hasPreparation
          ? {
              activeRun: { promptMessageId: 'question', startedAt: 1 },
              promptPreparation: {
                id: 'prepare-1',
                preparedAt: 1,
                projectId: 'project-1',
                sessionId: 'session-1',
                promptMessageId: 'question',
                runStartedAt: 1,
                mode: 'new',
                previousState: { status: 'idle' },
                expectedState: { status: 'running' }
              }
            }
          : {})
      } satisfies PersistedChatSession)
      const provenanceContext = getActiveConversationContext(session.conversationGraph!, 'question')
      const scope = {
        ...provenanceContext,
        sessionId: session.id,
        projectId: session.projectId,
        executionId: 'execution-1'
      }
      const networkError = Object.assign(new Error('Connection reset during reconnect.'), {
        code: 'ECONNRESET'
      })
      const beforeResume = vi.fn(async () => undefined)
      const dispatch = vi.fn()
      const runtimes: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const provider = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: [session.id],
          callbacks,
          beforeResume,
          resumeResult: {
            backendId: session.agentBackendId,
            providerSessionId: session.providerSessionId,
            contextReset: false
          }
        })
        provider.sendPrompt.mockImplementation(async (request: AcpPromptRequest) => {
          if (scenario === 'uncertain dispatch') throw networkError
          dispatch(request)
          composerSend(request)?.onDispatched?.()
          return { stopReason: 'end_turn' }
        })
        runtimes.push(provider)
        return provider.runtime
      })
      const readAgain = createDeferred<void>()
      const loadPreparedSendAuthority = vi.fn(async () => structuredClone(session))
      loadPreparedSendAuthority
        .mockImplementationOnce(async () => structuredClone(session))
        .mockImplementationOnce(async () => {
          await readAgain.promise
          return structuredClone(session)
        })
      const workflows = createAcpHandlerWorkflows(
        coordinator,
        { create: vi.fn() },
        undefined,
        undefined,
        {
          sessionProjectId: async () => session.projectId,
          loadSession: async () => session,
          loadPreparedSendAuthority,
          resolveSessionAgentTarget: async () => ({
            frameworkId: 'claude-code',
            ...session.agentConfiguration!
          })
        }
      )
      const send: AcpPromptRequest = {
        sessionId: session.id,
        text: 'Follow up',
        recoverPreparation: true,
        sendAttempt: { sendAttemptId: 'attempt-1', promptMessageId: 'question' },
        provenanceContext
      }
      const humanOperation = { assertCurrent: () => undefined }
      const retry = (token: string): ReturnType<typeof workflows.continueInterruptedTurn> =>
        workflows.continueInterruptedTurn(
          withNotebookUserOperation(
            {
              projectId: session.projectId,
              sessionId: session.id,
              promptMessageId: 'question',
              preparationRetryToken: token
            },
            humanOperation
          )
        )
      await coordinator.createSession({ cwd: session.cwd, projectId: session.projectId })
      const firstProvider = runtimes[0]
      firstProvider.sendPrompt.mockRejectedValueOnce(
        new RuntimeSessionSendExpiredError(
          scope,
          2,
          new Error('Commit expired.'),
          session.promptPreparation?.id
        )
      )
      const receipt = (
        await workflows.sendPrompt(
          withNotebookUserOperation(withDesktopComposerCaller(send), humanOperation)
        )
      ).promptPreparationFailure!
      expect(receipt.kind).toBe('prepare-transaction-expired')
      firstProvider.emitState({ sessionId: undefined, sessionIds: [] })
      try {
        if (scenario === 'unknown failure') {
          beforeResume.mockRejectedValueOnce(new Error('Unknown resume outcome.'))
          await expect(retry(receipt.retryToken)).rejects.toThrow('Unknown resume outcome.')
          expect(loadPreparedSendAuthority).toHaveBeenCalledOnce()
        } else if (scenario === 'uncertain dispatch') {
          await expect(retry(receipt.retryToken)).rejects.toThrow(networkError.message)
          expect(loadPreparedSendAuthority).toHaveBeenCalledOnce()
        } else {
          beforeResume.mockRejectedValueOnce(networkError)
          const pending = retry(receipt.retryToken)
          const settled = pending.then(
            (result) => result,
            (error: unknown) => error
          )
          await vi.waitFor(() => expect(loadPreparedSendAuthority).toHaveBeenCalledTimes(2))
          await expect(retry(receipt.retryToken)).rejects.toMatchObject({
            code: 'session-revision-conflict'
          })
          let replacement: Promise<unknown> | undefined
          if (scenario === 'stop') {
            await coordinator.cancelPrompt({ sessionId: session.id }).catch(() => undefined)
          } else if (scenario === 'stale revision') session.revision = 3
          else if (scenario === 'new send') {
            replacement = workflows
              .sendPrompt({ sessionId: session.id, text: 'New prompt' })
              .catch((error: unknown) => error)
          }
          readAgain.resolve()
          const result = await settled
          if (canRetry) {
            expect(result).toMatchObject({
              promptPreparationFailure: {
                kind: 'agent-reconnect-failed',
                retryToken: expect.any(String),
                promptMessageId: 'question',
                detail: networkError.message
              }
            })
            const next = (await pending).promptPreparationFailure!
            expect(next.pendingPreparationId).toBe(session.promptPreparation?.id)
            expect(next.retryToken).not.toBe(receipt.retryToken)
            await expect(retry(receipt.retryToken)).rejects.toMatchObject({
              code: 'session-revision-conflict'
            })
            await expect(retry(next.retryToken)).resolves.not.toHaveProperty(
              'promptPreparationFailure'
            )
          } else if (scenario === 'stop') expect(result).toMatchObject({ name: 'AbortError' })
          else if (scenario === 'stale revision') {
            expect(result).toMatchObject({ message: 'The failed send is no longer current.' })
          } else {
            expect(result).toMatchObject({ code: 'session-revision-conflict' })
            await replacement
          }
        }
        await expect(retry(receipt.retryToken)).rejects.toMatchObject({
          code: 'session-revision-conflict'
        })
        if (canRetry) {
          expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(send))
        } else expect(dispatch).not.toHaveBeenCalled()
      } finally {
        readAgain.resolve()
        coordinator.shutdown()
      }
    }
  )

  it.each(['disconnect', 'shutdown'] as const)(
    'starts a fresh resume after %s without awaiting the old provider',
    async (action) => {
      const oldResume = createDeferred<void>()
      const freshResume = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const first = created.length === 0
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks,
          beforeResume: () => (first ? oldResume.promise : freshResume.promise)
        })
        created.push(fake)
        return fake.runtime
      })
      await coordinator.createSession({ cwd: '/workspace' })
      const request = { sessionId: 'thread-1', cwd: '/workspace' }
      const old = coordinator.resumeSession(request)
      const oldRejected = expect(old).rejects.toThrow('superseded')
      await vi.waitFor(() => expect(created[0].resumeSession).toHaveBeenCalledOnce())
      if (action === 'disconnect') await coordinator.disconnect()
      else coordinator.shutdown()
      const fresh = coordinator.resumeSession(request)
      try {
        await vi.waitFor(() => expect(created[1]?.resumeSession).toHaveBeenCalledOnce())
        oldResume.resolve()
        await oldRejected
        await expect(
          coordinator.sendPrompt({ sessionId: 'thread-1', text: 'still adopting' })
        ).rejects.toThrow('finish resuming')
      } finally {
        oldResume.resolve()
        freshResume.resolve()
        await oldRejected
        await fresh
      }
      await coordinator.sendPrompt({ sessionId: 'thread-1', text: 'continue' })
      expect(created[1].sendPrompt).toHaveBeenCalledOnce()
      expect(created[0].sendPrompt).not.toHaveBeenCalled()
    }
  )

  it('preserves a consumed timeout receipt across failed same-model resume and later model switch', async () => {
    const unavailable = vi.fn()
    const published = vi.fn()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1', 'sibling'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      { onStateChanged: published },
      '',
      undefined,
      undefined,
      unavailable
    )
    const target = {
      frameworkId: 'codex',
      providerId: 'provider',
      model: 'old',
      reasoningEffort: 'high'
    } as const
    await coordinator.createSession({ agentTarget: target })
    const owner = created.at(-1)!
    vi.mocked(owner.runtime.hasPendingSessionWriterRelease).mockReturnValueOnce(true)
    vi.mocked(owner.runtime.releaseSessionForTransfer).mockImplementationOnce(async () => {
      owner.setStateSilently({ sessionIds: ['sibling'], sessionId: 'sibling' })
      return 'provider-thread-1'
    })
    owner.resumeSession.mockRejectedValueOnce(new Error('provider unavailable'))
    await expect(
      coordinator.resumeSession({ sessionId: 'thread-1', cwd: '/workspace', agentTarget: target })
    ).rejects.toThrow('provider unavailable')
    expect(unavailable).toHaveBeenCalledWith('thread-1')
    expect(published.mock.lastCall?.[0].sessionIds).not.toContain('thread-1')
    await coordinator.resumeSession({
      sessionId: 'thread-1',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'new' }
    })
    expect(created.at(-1)!.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerSessionId: 'provider-thread-1' }),
      { providerSessionId: 'provider-thread-1', writerReleased: true }
    )
  })

  it.each(['disconnect', 'delete'] as const)(
    'fences prompts and invalidates an early close wait on %s',
    async (action) => {
      const closed = createDeferred<string>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      await coordinator.createSession({ cwd: '/workspace' })
      const owner = created[0]
      vi.mocked(owner.runtime.hasPendingSessionWriterRelease).mockReturnValue(true)
      vi.mocked(owner.runtime.releaseSessionForTransfer).mockReturnValue(closed.promise)
      const resumed = coordinator.resumeSession({ sessionId: 'thread-1', cwd: '/workspace' })
      const rejected = expect(resumed).rejects.toThrow('superseded')
      await vi.waitFor(() => expect(owner.runtime.releaseSessionForTransfer).toHaveBeenCalledOnce())
      await expect(
        coordinator.sendPrompt({ sessionId: 'thread-1', text: 'too soon' })
      ).rejects.toThrow('finish resuming')
      if (action === 'disconnect') await coordinator.disconnect()
      else await coordinator.deleteSession({ sessionId: 'thread-1' })
      closed.resolve('provider-thread-1')
      await rejected
      expect(owner.resumeSession).not.toHaveBeenCalled()
      expect(owner.sendPrompt).not.toHaveBeenCalled()
    }
  )

  it.each(['disconnect', 'delete'] as const)(
    'invalidates a queued resume on %s',
    async (action) => {
      const held = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks,
          beforeResume: () => held.promise
        })
        created.push(fake)
        return fake.runtime
      })
      await coordinator.createSession({ cwd: '/workspace' })
      const first = coordinator.resumeSession({ sessionId: 'thread-1', cwd: '/workspace' })
      const firstSettled = first.catch(() => undefined)
      await vi.waitFor(() => expect(created[0].resumeSession).toHaveBeenCalledOnce())
      const second = coordinator.resumeSession({ sessionId: 'thread-1', cwd: '/workspace' })
      const rejected = expect(second).rejects.toThrow('superseded')
      if (action === 'disconnect') await coordinator.disconnect()
      else await coordinator.deleteSession({ sessionId: 'thread-1' })
      held.resolve()
      await firstSettled
      await rejected
      expect(created.flatMap((fake) => fake.resumeSession.mock.calls)).toHaveLength(1)
    }
  )

  it('serializes successive model handoffs before acquiring another writer', async () => {
    const adoption = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _grants, target) => {
      const fake = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['thread-1'],
        callbacks,
        beforeResume: () => (target?.model === 'new' ? adoption.promise : Promise.resolve())
      })
      Object.assign(fake.runtime, {
        releaseSessionForTransfer: vi.fn(async () => {
          fake.setStateSilently({ sessionIds: [], sessionId: undefined })
          return 'provider-thread-1'
        })
      })
      created.push(fake)
      return fake.runtime
    })
    const target = {
      frameworkId: 'codex',
      providerId: 'provider',
      model: 'old',
      reasoningEffort: 'high'
    } as const
    await coordinator.createSession({ agentTarget: target })
    const request = { sessionId: 'thread-1', cwd: '/workspace' }
    const first = coordinator.resumeSession({
      ...request,
      agentTarget: { ...target, model: 'new' }
    })
    await vi.waitFor(() => expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce())
    const incoming = created.at(-1)!
    const count = created.length
    const second = coordinator.resumeSession({
      ...request,
      agentTarget: { ...target, model: 'newer' }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(created).toHaveLength(count)
    adoption.resolve()
    await first
    await second
    expect(incoming.runtime.releaseSessionForTransfer).toHaveBeenCalledOnce()
    expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce()
  })

  it.each(['sendPrompt', 'sendApplicationPrompt'] as const)(
    'blocks pinned %s from reacquiring a writer during adoption',
    async (operation) => {
      const adoption = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _grants, target) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks,
          beforeResume: () => (target?.model === 'new' ? adoption.promise : Promise.resolve())
        })
        Object.assign(fake.runtime, {
          releaseSessionForTransfer: vi.fn(async () => {
            fake.setStateSilently({ sessionIds: [], sessionId: undefined })
            return 'provider-thread-1'
          })
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId: 'codex',
        providerId: 'provider',
        model: 'old',
        reasoningEffort: 'high'
      } as const
      await coordinator.createSession({ agentTarget: target })
      const owner = created.at(-1)!
      await coordinator.withActivity(
        { session: { sessionId: 'thread-1', cwd: '/workspace', agentTarget: target } },
        async (activity) => {
          const resume = coordinator.resumeSession({
            sessionId: 'thread-1',
            cwd: '/workspace',
            agentTarget: { ...target, model: 'new' }
          })
          await vi.waitFor(() => expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce())
          try {
            const request = { sessionId: 'thread-1', text: 'background correction' }
            const prompt =
              operation === 'sendPrompt'
                ? activity.sendPrompt(request)
                : activity.sendApplicationPrompt(request, {
                    kind: 'application',
                    feature: 'reviewer',
                    purpose: 'correction',
                    causeReviewId: 'review-1'
                  })
            await expect(prompt).rejects.toThrow('finish resuming')
            expect(owner.resumeSession).not.toHaveBeenCalled()
            expect(owner.sendPrompt).not.toHaveBeenCalled()
            expect(owner.runtime.sendApplicationPrompt).not.toHaveBeenCalled()
          } finally {
            adoption.resolve()
            await resume
          }
          expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce()
        }
      )
    }
  )

  it.each(['success', 'retry', 'reset'] as const)(
    'retains detached ownership during sibling updates until adoption settles (%s)',
    async (outcome) => {
      const failure = outcome !== 'success'
      const adoption = createDeferred<void>()
      const unavailable = vi.fn()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) => {
          const fake = createFakeRuntime({
            frameworkId: 'codex',
            sessionIds: ['thread-1', 'sibling'],
            callbacks,
            beforeResume: () => (created.length <= 3 ? adoption.promise : Promise.resolve())
          })
          Object.assign(fake.runtime, {
            releaseSessionForTransfer: vi.fn(async () => {
              fake.setStateSilently({ sessionIds: ['sibling'], sessionId: 'sibling' })
              return 'provider-thread-1'
            })
          })
          created.push(fake)
          return fake.runtime
        },
        {},
        '',
        undefined,
        undefined,
        unavailable
      )
      const target = {
        frameworkId: 'codex',
        providerId: 'provider',
        model: 'old',
        reasoningEffort: 'high'
      } as const
      await coordinator.createSession({ agentTarget: target })
      const owner = created.at(-1)!
      const resume = coordinator.resumeSession({
        sessionId: 'thread-1',
        cwd: '/workspace',
        agentTarget: { ...target, model: 'new' }
      })
      const settled = failure
        ? expect(resume).rejects.toThrow('incoming failed')
        : expect(resume).resolves.toMatchObject({ sessionId: 'thread-1' })
      await vi.waitFor(() => expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce())
      owner.emitState({})
      expect(unavailable).not.toHaveBeenCalled()
      await expect(
        coordinator.sendPrompt({ sessionId: 'thread-1', text: 'too soon' })
      ).rejects.toThrow('finish resuming')
      expect(owner.sendPrompt).not.toHaveBeenCalled()
      if (failure) adoption.reject(new Error('incoming failed'))
      else adoption.resolve()
      await settled
      if (failure) {
        expect(unavailable).toHaveBeenCalledWith('thread-1')
        if (outcome === 'reset') {
          await coordinator.resetSessionContext({
            sessionId: 'thread-1',
            cwd: '/workspace',
            agentTarget: { ...target, model: 'new' }
          })
          created.at(-1)!.emitState({ sessionIds: [], sessionId: undefined })
        }
        await coordinator.resumeSession({
          sessionId: 'thread-1',
          providerSessionId: 'stale-persisted-thread',
          cwd: '/workspace',
          agentTarget: { ...target, model: 'new' }
        })
        expect(created.at(-1)!.resumeSession).toHaveBeenCalledWith(
          outcome === 'reset'
            ? expect.not.objectContaining({ providerSessionId: 'provider-thread-1' })
            : expect.objectContaining({ providerSessionId: 'provider-thread-1' }),
          ...(outcome === 'reset'
            ? []
            : [{ providerSessionId: 'provider-thread-1', writerReleased: true }])
        )
      } else expect(unavailable).not.toHaveBeenCalled()
    }
  )

  it('resumes an idle subscription thread on another model without an active writer conflict', async () => {
    const sessionId = '01900000-0000-7000-8000-000000000001'
    let writer: AcpRuntime | undefined
    const operations: string[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: [sessionId],
        callbacks,
        beforeResume: async () => {
          if (writer && writer !== fake.runtime) {
            throw RequestError.internalError({
              details: `thread ${sessionId} already has an active writer`
            })
          }
          operations.push('resume')
          writer = fake.runtime
        }
      })
      Object.assign(fake.runtime, {
        releaseSessionForTransfer: vi.fn(async (id: string) => {
          expect(id).toBe(sessionId)
          expect(writer).toBe(fake.runtime)
          operations.push('release')
          writer = undefined
          fake.setStateSilently({ sessionIds: [], sessionId: undefined })
          return sessionId
        })
      })
      const create = fake.runtime.createSession.bind(fake.runtime)
      fake.runtime.createSession = async (request) => {
        const response = await create(request)
        writer = fake.runtime
        return response
      }
      return fake.runtime
    })
    const target = {
      frameworkId: 'codex',
      providerId: 'builtin-codex-subscription',
      model: 'gpt-5.6-sol',
      reasoningEffort: 'high'
    } as const
    await coordinator.createSession({ agentTarget: target, projectId: 'project-a' })

    await expect(
      coordinator.resumeSession({
        sessionId,
        providerSessionId: sessionId,
        previousFrameworkId: 'codex',
        projectId: 'project-a',
        cwd: '/workspace',
        agentTarget: { ...target, model: 'gpt-6-astra' }
      })
    ).resolves.toMatchObject({ sessionId })
    expect(operations).toEqual(['release', 'resume'])
  })

  it.each(
    (['pi', 'open-science-agent', 'opencode'] as const).flatMap((frameworkId) =>
      [false, true].map((idle) => ({ frameworkId, idle }))
    )
  )(
    'replays Codex history after $frameworkId with a live sibling (idle: $idle)',
    async ({ frameworkId, idle }) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _store, target) => {
        const fake = createFakeRuntime({
          callbacks,
          frameworkId: target?.frameworkId ?? 'codex',
          sessionIds: ['a', 'b']
        })
        created.push(fake)
        return fake.runtime
      })
      const agentTarget = {
        frameworkId: 'codex',
        model: 'model',
        providerId: 'provider',
        reasoningEffort: 'default'
      } as const
      await coordinator.createSession({ projectId: 'project', agentTarget })
      await coordinator.createSession({ projectId: 'project', agentTarget })
      const codex = created.at(-1)!
      const request = { sessionId: 'a', projectId: 'project', cwd: '/workspace', agentTarget }
      const away = {
        ...request,
        previousFrameworkId: 'codex' as const,
        agentTarget: { ...agentTarget, frameworkId }
      }
      const release = vi.mocked(codex.runtime.releaseSessionForTransfer)
      release.mockRejectedValueOnce(new Error('close failed')).mockImplementation(async () => {
        codex.setStateSilently({ sessionIds: ['b'] })
        return 'old-thread'
      })
      // Detaching a writer keeps its framework affinity for later resumes.
      vi.spyOn(codex.runtime, 'isSessionUsingFramework').mockImplementation(
        (_id, framework) => framework === 'codex'
      )
      await expect(coordinator.resumeSession(away)).rejects.toThrow('close failed')
      expect(created.at(-1)!.runtime.captureSessionResumeCleanup).toHaveBeenCalledOnce()
      expect(codex.resumeSession).not.toHaveBeenCalled()
      expect(coordinator.getSessionFramework('a')).toBe('codex')
      await coordinator.resumeSession(away)
      expect(release.mock.calls).toEqual([['a'], ['a']])
      expect(coordinator.getSessionFramework('a')).toBe(frameworkId)
      if (idle) {
        created.at(-1)!.emitState({ sessionIds: [], sessionId: undefined })
        codex.emitState({ sessionIds: ['b'] })
        expect(coordinator.getSessionFramework('a')).toBeUndefined()
      }
      await expect(
        coordinator.resumeSession(idle ? { ...request, previousFrameworkId: frameworkId } : request)
      ).resolves.toMatchObject({
        sessionId: 'a',
        contextReset: true
      })
      expect(codex.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'a', [freshSessionAttachment]: true })
      )
      expect(coordinator.getSessionFramework('b')).toBe('codex')
      expect(codex.requestRetirement).not.toHaveBeenCalled()
      await coordinator.resumeSession({ ...request, previousFrameworkId: frameworkId })
      expect(release).toHaveBeenCalledTimes(2)
      expect(freshSessionAttachment in codex.resumeSession.mock.calls.at(-1)![0]).toBe(false)
    }
  )

  it.each(
    (['codex', 'pi'] as const).flatMap((frameworkId) =>
      [false, true].flatMap((draining) =>
        ['direct', 'background', 'reviewer'].map((route) => ({ frameworkId, draining, route }))
      )
    )
  )(
    'releases only the $frameworkId writer before switching models ($route, draining: $draining)',
    async ({ frameworkId, draining, route }) => {
      let writer: AcpRuntime | undefined
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId,
          sessionIds: ['thread-1', 'sibling'],
          callbacks,
          beforeResume: async () => {
            if (writer && writer !== fake.runtime) throw new Error('already has an active writer')
            writer = fake.runtime
          }
        })
        Object.assign(fake.runtime, {
          releaseSessionForTransfer: vi.fn(async (id: string) => {
            expect(id).toBe('thread-1')
            writer = undefined
            return 'provider-thread-1'
          })
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId,
        providerId: 'provider',
        model: 'rejected-model',
        reasoningEffort: 'high'
      } as const
      const session = await coordinator.createSession({
        agentTarget: target,
        projectId: 'project-a'
      })
      const sibling = await coordinator.createSession({
        agentTarget: target,
        projectId: 'project-a'
      })
      const owner = created.at(-1)!
      writer = owner.runtime
      owner.emitState({
        promptInFlight: true,
        promptInFlightSessionIds: draining
          ? [session.sessionId, sibling.sessionId]
          : [sibling.sessionId]
      })
      const request = {
        sessionId: session.sessionId,
        cwd: '/workspace',
        agentTarget: { ...target, model: 'working-model' }
      }
      const resume =
        route === 'direct'
          ? coordinator.resumeSession(request)
          : coordinator.withActivity({ session: request }, (runtime) =>
              route === 'background'
                ? runtime.sendPrompt({ sessionId: session.sessionId, text: 'continue' })
                : runtime.sendApplicationPrompt(
                    { sessionId: session.sessionId, text: 'correct' },
                    {
                      kind: 'application',
                      feature: 'reviewer',
                      purpose: 'correction',
                      causeReviewId: 'review-1'
                    }
                  )
            )
      if (draining) {
        await vi.waitFor(() => expect(created.at(-1)).not.toBe(owner))
        expect(owner.runtime.releaseSessionForTransfer).not.toHaveBeenCalled()
        expect(created.at(-1)!.resumeSession).not.toHaveBeenCalled()
        owner.emitState({ promptInFlight: true, promptInFlightSessionIds: [sibling.sessionId] })
      }
      await resume
      expect(created.at(-1)!.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerSessionId: 'provider-thread-1' }),
        { providerSessionId: 'provider-thread-1', writerReleased: true }
      )
      expect(writer).toBe(created.at(-1)!.runtime)
      expect(writer).not.toBe(owner.runtime)
      expect(owner.runtime.getSnapshot().promptInFlightSessionIds).toEqual([sibling.sessionId])
      expect(owner.deleteSession).not.toHaveBeenCalled()
      expect(owner.disconnect).not.toHaveBeenCalled()
      expect(owner.requestRetirement).not.toHaveBeenCalled()
    }
  )

  it.each(['codex', 'pi', 'claude-code', 'opencode'] as const)(
    'drains a root-admitted prompt waiting at the dispatch gate before model handoff (%s)',
    async (frameworkId) => {
      const gate = createDeferred<void>()
      const enteredGate = createDeferred<void>()
      const adoption = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId,
          sessionIds: ['thread-1'],
          callbacks,
          beforeResume: () => adoption.promise
        })
        Object.assign(fake.runtime, {
          releaseSessionForTransfer: vi.fn(async () => 'provider-thread-1')
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId,
        providerId: 'provider',
        model: 'old',
        reasoningEffort: 'high'
      } as const
      await coordinator.createSession({ agentTarget: target })
      const owner = created.at(-1)!
      coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
        enteredGate.resolve()
        await gate.promise
        return dispatch()
      })
      const prompt = coordinator.sendPrompt({ sessionId: 'thread-1', text: 'already admitted' })
      void prompt.catch(() => undefined)
      await enteredGate.promise
      const resume = coordinator.resumeSession({
        sessionId: 'thread-1',
        cwd: '/workspace',
        agentTarget: { ...target, model: 'new' }
      })
      const later = coordinator.sendPrompt({ sessionId: 'thread-1', text: 'too late' })
      const laterRejected = expect(later).rejects.toThrow('finish resuming')
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(owner.runtime.releaseSessionForTransfer).not.toHaveBeenCalled()
        gate.resolve()
        await prompt
        await laterRejected
        adoption.resolve()
        await resume
        expect(owner.sendPrompt).toHaveBeenCalledOnce()
        if (frameworkId === 'codex' || frameworkId === 'pi')
          expect(owner.runtime.releaseSessionForTransfer).toHaveBeenCalledOnce()
        else expect(owner.runtime.releaseSessionForTransfer).not.toHaveBeenCalled()
      } finally {
        gate.resolve()
        adoption.resolve()
        await Promise.allSettled([prompt, resume, laterRejected])
      }
    }
  )

  it.each(['disconnect', 'delete'] as const)(
    'invalidates a model handoff waiting for dispatch admission on %s',
    async (action) => {
      const gate = createDeferred<void>()
      const enteredGate = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks
        })
        Object.assign(fake.runtime, {
          releaseSessionForTransfer: vi.fn(async () => 'provider-thread-1')
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId: 'codex',
        providerId: 'provider',
        model: 'old',
        reasoningEffort: 'high'
      } as const
      await coordinator.createSession({ agentTarget: target })
      const owner = created.at(-1)!
      coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
        enteredGate.resolve()
        await gate.promise
        return dispatch()
      })
      const prompt = coordinator.sendPrompt({ sessionId: 'thread-1', text: 'cancelled' })
      const rejectedPrompt = expect(prompt).rejects.toThrow('superseded')
      await enteredGate.promise
      const resume = coordinator.resumeSession({
        sessionId: 'thread-1',
        cwd: '/workspace',
        agentTarget: { ...target, model: 'new' }
      })
      const rejectedResume = expect(resume).rejects.toThrow('superseded')
      if (action === 'disconnect') await coordinator.disconnect()
      else await coordinator.deleteSession({ sessionId: 'thread-1' })
      await rejectedPrompt
      await rejectedResume
      gate.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(owner.sendPrompt).not.toHaveBeenCalled()
      expect(owner.runtime.releaseSessionForTransfer).not.toHaveBeenCalled()
      expect(created.flatMap((fake) => fake.resumeSession.mock.calls)).toEqual([])
    }
  )

  it.each(['cancelPrompt', 'stopPromptForHandoff'] as const)(
    'rejects a delayed dispatch after %s releases its admission and model handoff finishes',
    async (action) => {
      const gate = createDeferred<void>()
      const enteredGate = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks
        })
        Object.assign(fake.runtime, {
          releaseSessionForTransfer: vi.fn(async () => 'provider-thread-1')
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId: 'codex',
        providerId: 'provider',
        model: 'old',
        reasoningEffort: 'high'
      } as const
      await coordinator.createSession({ agentTarget: target })
      coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
        enteredGate.resolve()
        await gate.promise
        return dispatch()
      })
      const prompt = coordinator.sendPrompt({ sessionId: 'thread-1', text: 'cancelled' })
      const rejectedPrompt = expect(prompt).rejects.toThrow('superseded')
      await enteredGate.promise
      const resume = coordinator.resumeSession({
        sessionId: 'thread-1',
        cwd: '/workspace',
        agentTarget: { ...target, model: 'new' }
      })
      if (action === 'cancelPrompt') await coordinator.cancelPrompt({ sessionId: 'thread-1' })
      else await coordinator.stopPromptForHandoff('thread-1')
      await resume
      gate.resolve()
      await rejectedPrompt
      expect(created.flatMap((fake) => fake.sendPrompt.mock.calls)).toEqual([])
    }
  )

  it('lets an admitted activity finish its lazy resume before a later model handoff', async () => {
    const lazyResume = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['thread-1'],
        callbacks,
        beforeResume: () => lazyResume.promise
      })
      Object.assign(fake.runtime, {
        releaseSessionForTransfer: vi.fn(async () => 'provider-thread-1')
      })
      created.push(fake)
      return fake.runtime
    })
    const target = {
      frameworkId: 'codex',
      providerId: 'provider',
      model: 'old',
      reasoningEffort: 'high'
    } as const
    await coordinator.createSession({ agentTarget: target })
    const activity = coordinator.withActivity(
      {
        session: {
          sessionId: 'thread-1',
          cwd: '/workspace',
          agentTarget: { ...target, model: 'background' }
        }
      },
      (runtime) => runtime.sendPrompt({ sessionId: 'thread-1', text: 'admitted background task' })
    )
    await vi.waitFor(() => expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce())
    const background = created.at(-1)!
    const resume = coordinator.resumeSession({
      sessionId: 'thread-1',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'final' }
    })
    lazyResume.resolve()
    await activity
    await resume
    expect(background.sendPrompt).toHaveBeenCalledOnce()
    expect(background.runtime.releaseSessionForTransfer).toHaveBeenCalledOnce()
    expect(created.at(-1)).not.toBe(background)
    expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce()
  })

  it('waits for an admitted prompt to start and settle before releasing its writer', async () => {
    const start = createDeferred<void>()
    const finish = createDeferred<unknown>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['thread-1'],
        callbacks,
        beforePromptStart: () => start.promise,
        prompt: () => finish.promise
      })
      Object.assign(fake.runtime, {
        releaseSessionForTransfer: vi.fn(async () => 'provider-thread-1')
      })
      created.push(fake)
      return fake.runtime
    })
    const target = {
      frameworkId: 'codex',
      providerId: 'provider',
      model: 'old',
      reasoningEffort: 'high'
    } as const
    await coordinator.createSession({ agentTarget: target })
    const owner = created.at(-1)!
    const prompt = coordinator.sendPrompt({ sessionId: 'thread-1', text: 'already admitted' })
    await vi.waitFor(() => expect(owner.sendPrompt).toHaveBeenCalledOnce())
    expect(owner.runtime.getSnapshot().promptInFlightSessionIds).toEqual([])
    const resume = coordinator.resumeSession({
      sessionId: 'thread-1',
      cwd: '/workspace',
      agentTarget: { ...target, model: 'new' }
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(owner.runtime.releaseSessionForTransfer).not.toHaveBeenCalled()
    start.resolve()
    await vi.waitFor(() =>
      expect(owner.runtime.getSnapshot().promptInFlightSessionIds).toEqual(['thread-1'])
    )
    expect(owner.runtime.releaseSessionForTransfer).not.toHaveBeenCalled()
    finish.resolve({ stopReason: 'end_turn' })
    await prompt
    await resume
    expect(owner.runtime.releaseSessionForTransfer).toHaveBeenCalledOnce()
    expect(created.at(-1)!.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerSessionId: 'provider-thread-1' }),
      { providerSessionId: 'provider-thread-1', writerReleased: true }
    )
  })

  it.each([false, true])(
    'updates Codex effort on the existing writer (draining: %s)',
    async (draining) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['thread-1'],
          callbacks,
          beforeResume: async () => {
            if (writer && writer !== fake) throw new Error('already has an active writer')
          }
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId: 'codex',
        providerId: 'subscription',
        model: 'gpt-6-astra',
        reasoningEffort: 'xhigh'
      } as const
      const session = await coordinator.createSession({
        agentTarget: target,
        projectId: 'project-a'
      })
      const count = created.length
      const owner = created.at(-1)!
      const writer = owner
      if (draining)
        owner.emitState({ promptInFlight: true, promptInFlightSessionIds: [session.sessionId] })
      const change = coordinator.resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        agentTarget: { ...target, reasoningEffort: 'high' }
      })
      void change.catch(() => undefined)
      if (draining) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(owner.runtime.applySessionReasoningEffortChange).not.toHaveBeenCalled()
        owner.emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
      }
      await change
      expect(created).toHaveLength(count)
      expect(owner.runtime.applySessionReasoningEffortChange).toHaveBeenCalledWith(
        'thread-1',
        'high'
      )
      expect(owner.disconnect).not.toHaveBeenCalled()
      expect(owner.deleteSession).not.toHaveBeenCalled()
      await coordinator.resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        agentTarget: target
      })
      expect(created).toHaveLength(count)
      expect(owner.runtime.getSessionReasoningEffort('thread-1')).toBe('xhigh')
    }
  )

  it('restores an exact Codex effort on the existing writer and accepts native follow-up', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'codex', sessionIds: ['thread-1'], callbacks })
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'codex',
      providerId: 'magpie',
      model: 'magpie-model',
      reasoningEffort: 'model:minimal'
    } as const
    const cwd = '/workspace'
    const { sessionId } = await coordinator.createSession({ agentTarget, cwd })
    const owner = created.at(-1)!
    const runtimeCount = created.length

    await coordinator.resumeSession({ sessionId, cwd, agentTarget })
    expect(owner.runtime.applySessionReasoningEffortChange).not.toHaveBeenCalled()
    await coordinator.resumeSession({
      sessionId,
      cwd,
      agentTarget: { ...agentTarget, reasoningEffort: 'high' }
    })
    expect(owner.runtime.getSessionReasoningEffort(sessionId)).toBe('high')
    await coordinator.resumeSession({ sessionId, cwd, agentTarget })

    expect(created).toHaveLength(runtimeCount)
    expect(owner.runtime.applySessionReasoningEffortChange).toHaveBeenLastCalledWith(
      sessionId,
      'minimal'
    )
    expect(owner.runtime.getSessionReasoningEffort(sessionId)).toBe('minimal')
    await expect(
      coordinator.steerFollowUp({ sessionId, agentTarget, text: 'Keep testing.' })
    ).resolves.toMatchObject({ injected: true })
    expect(owner.steerFollowUp).toHaveBeenCalledOnce()
  })

  function createDesktopOpenCodeCoordinator(): {
    coordinator: AcpRuntimeCoordinator
    created: ReturnType<typeof createFakeRuntime>[]
    request: AcpCreateSessionRequest
  } {
    const created: Array<ReturnType<typeof createFakeRuntime>> = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks, _grants, _target, _profile, dedicated) => {
        const prefix = 'runtime-' + created.length + '-'
        const fake = createFakeRuntime({
          frameworkId: 'opencode',
          sessionIds: [prefix + 'a', prefix + 'b', prefix + 'c'],
          callbacks
        })
        fake.runtime.supportsOpenCodeDesktopSharing = () => !dedicated
        fake.runtime.captureBackend = vi.fn(
          () => ({ framework: { id: 'opencode' }, backendId: 'opencode:desktop' }) as never
        )
        created.push(fake)
        return fake.runtime
      },
      {},
      '/project',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      undefined,
      async () => 'opencode',
      false,
      true
    )
    const request = { cwd: '/project', projectId: 'project', permissionProfile: 'ask' as const }
    return { coordinator, created, request }
  }

  it('shares certified OpenCode sessions across permission profiles without overriding their requests', async () => {
    const { coordinator, created, request } = createDesktopOpenCodeCoordinator()
    const full = { ...request, permissionProfile: 'full' as const }
    const [a, b] = await Promise.all([
      coordinator.createSession(request),
      coordinator.createSession(full)
    ])
    expect(a.sessionId).not.toBe(b.sessionId)
    const auto = { ...request, permissionProfile: 'auto' as const }
    await coordinator.createSession(auto)
    const owner = created.find((f) => f.createSession.mock.calls.length === 3)
    expect(owner?.createSession.mock.calls.map(([input]) => input)).toEqual(
      expect.arrayContaining([request, full, auto])
    )
  })

  it('keeps the OpenCode owner available to siblings and new sessions after a permission change', async () => {
    const { coordinator, created, request } = createDesktopOpenCodeCoordinator()
    const a = await coordinator.createSession(request)
    const b = await coordinator.createSession(request)
    const owner = created.find((f) => f.createSession.mock.calls.length === 2)!
    const change = { sessionId: a.sessionId, profile: 'full' as const }
    await coordinator.setPermissionProfile(change)
    expect(owner.setPermissionProfile).toHaveBeenCalledExactlyOnceWith(change)
    expect(owner.requestRetirement).not.toHaveBeenCalled()
    await coordinator.setPermissionProfile({ sessionId: a.sessionId, profile: 'ask' })
    const c = await coordinator.createSession(request)
    expect(owner.createSession).toHaveBeenCalledTimes(3)
    expect(owner.requestRetirement).not.toHaveBeenCalled()
    expect(coordinator.getSnapshot().sessionIds).toEqual(
      expect.arrayContaining([a.sessionId, b.sessionId, c.sessionId])
    )
  })

  it('keeps OpenCode project, tool configuration and catalog isolation across profiles', async () => {
    const { coordinator, created, request } = createDesktopOpenCodeCoordinator()
    const a = await coordinator.createSession(request)
    const owner = created.find((f) => f.createSession.mock.calls.length === 1)!
    for (const scope of [
      { projectId: 'other' },
      { memoryEnabled: false },
      { specialistId: 'specialist' },
      { literatureContext: true as const },
      { setupSessionToken: 'setup' }
    ]) {
      await coordinator.createSession({ ...request, ...scope })
      expect(owner.createSession).toHaveBeenCalledOnce()
    }
    owner.createSession.mockRejectedValueOnce(new OpenCodeCatalogMismatch())
    const isolated = await coordinator.createSession({ ...request, permissionProfile: 'full' })
    expect(owner.createSession).toHaveBeenCalledTimes(2)
    expect(isolated.sessionId).not.toMatch(a.sessionId.slice(0, -1))
    expect(owner.requestRetirement).not.toHaveBeenCalled()
  })

  it('keeps the original OpenCode owner when Literature cannot restore its provider history', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks, _grants, _target, _profile, dedicated) => {
        const fake = createFakeRuntime({
          callbacks,
          frameworkId: 'opencode',
          sessionIds: ['a', 'b'],
          resumeResult: { providerSessionId: 'different-context', contextReset: true }
        })
        fake.runtime.supportsOpenCodeDesktopSharing = () => !dedicated
        fake.runtime.captureBackend = () =>
          ({ framework: { id: 'opencode' }, backendId: 'opencode:desktop' }) as never
        fake.runtime.captureOpenCodeLiteratureMigration = (sessionId) => ({
          sessionId,
          providerSessionId: 'original-context',
          cwd: '/project',
          projectId: 'project'
        })
        fake.runtime.detachMigratedOpenCodeSession = vi.fn()
        created.push(fake)
        return fake.runtime
      },
      {},
      '/project',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      undefined,
      async () => 'opencode',
      false,
      true
    )
    const request = { cwd: '/project', projectId: 'project' }
    const a = await coordinator.createSession(request)
    const b = await coordinator.createSession(request)
    const shared = created.find((r) => r.createSession.mock.calls.length === 2)!
    await expect(coordinator.enableLiteratureContext(a.sessionId)).rejects.toThrow(
      'preserve the OpenCode Session'
    )
    expect(shared.runtime.detachMigratedOpenCodeSession).not.toHaveBeenCalled()
    expect(shared.requestRetirement).not.toHaveBeenCalled()
    expect(coordinator.getState().sessionIds.sort()).toEqual([a.sessionId, b.sessionId].sort())
    expect(
      created.find((r) => r.resumeSession.mock.calls.length)?.runtime.captureSessionResumeCleanup
    ).toHaveBeenCalledOnce()
  })

  it('migrates a desktop OpenCode Session to Literature for a context-only linked PDF reference before dispatch', async () => {
    const { coordinator, created, request } = createDesktopOpenCodeCoordinator()
    const session = await coordinator.createSession(request)
    const owner = created.find((f) => f.createSession.mock.calls.length === 1)!
    const capture = vi.fn(() => undefined)
    owner.runtime.captureOpenCodeLiteratureMigration = capture

    await coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: '继续读取这篇文献',
      referencedArtifacts: [
        {
          id: 'pdf-1',
          name: 'paper.pdf',
          source: 'upload',
          path: 'upload-version:project/source-session/version-1',
          versionId: 'version-1',
          mimeType: 'application/pdf',
          pdfContextDocumentId: 'binding-1',
          pdfContextDocumentCount: 1,
          pdfContextActive: true
        }
      ]
    })
    expect(capture).toHaveBeenCalledExactlyOnceWith(session.sessionId, true)
    expect(owner.sendPrompt).toHaveBeenCalledOnce()

    capture.mockClear()
    await coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: '普通消息',
      referencedArtifacts: [
        {
          id: 'file-1',
          name: 'notes.txt',
          source: 'upload',
          path: 'upload-version:project/source-session/version-2',
          versionId: 'version-2',
          mimeType: 'text/plain',
          pdfContextDocumentId: ''
        }
      ]
    })
    expect(capture).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'isolates same-directory OpenCode tool connections across sibling Sessions (concurrent=%s)',
    async (concurrent) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const index = created.length
        let toolSession: string | undefined
        const registered = new Set<string>()
        const fake = createFakeRuntime({
          frameworkId: 'opencode',
          sessionIds: [`session-${index}`, `sibling-${index}`],
          callbacks,
          // Model OpenCode's directory-scoped MCP registry: the last registration owns all
          // same-named tools, irrespective of the Session id passed to session/prompt.
          prompt: async () => ({ notebook: toolSession, artifacts: toolSession, plan: toolSession })
        })
        const create = fake.createSession.getMockImplementation()! as AcpRuntime['createSession']
        fake.createSession.mockImplementation(async (request) => {
          const response = await create(request)
          toolSession = response.sessionId
          registered.add(response.sessionId)
          return response
        })
        const resume = fake.resumeSession.getMockImplementation()! as AcpRuntime['resumeSession']
        fake.resumeSession.mockImplementation(async (request) => {
          const response = await resume(request)
          // OpenCode caches registrations per Session, so resuming the original does not repair
          // the directory registry that a sibling already overwrote.
          if (!registered.has(response.sessionId)) toolSession = response.sessionId
          registered.add(response.sessionId)
          return response
        })
        created.push(fake)
        return fake.runtime
      })
      const agentTarget = {
        frameworkId: 'opencode',
        providerId: 'provider',
        model: 'model',
        reasoningEffort: 'default'
      } as const
      const request = { agentTarget, cwd: '/same-project', projectId: 'project' }
      const [original, fork] = concurrent
        ? await Promise.all([
            coordinator.createSession(request),
            coordinator.createSession(request)
          ])
        : [await coordinator.createSession(request), await coordinator.createSession(request)]
      expect(original.sessionId).not.toBe(fork.sessionId)
      const processCount = created.length
      for (const session of [original, fork, original]) {
        await coordinator.resumeSession({ ...request, sessionId: session.sessionId })
        const response = await coordinator.sendPrompt({
          sessionId: session.sessionId,
          text: 'inspect'
        })
        expect(response).toEqual({
          notebook: session.sessionId,
          artifacts: session.sessionId,
          plan: session.sessionId
        })
      }
      await coordinator.withActivity(
        { session: { ...request, sessionId: original.sessionId } },
        async (runtime) => {
          expect(
            await runtime.sendPrompt({ sessionId: original.sessionId, text: 'continue' })
          ).toEqual({
            notebook: original.sessionId,
            artifacts: original.sessionId,
            plan: original.sessionId
          })
        }
      )
      await coordinator.withActivity(
        { session: { sessionId: original.sessionId, cwd: '/same-project' } },
        async (runtime) => {
          expect(
            await runtime.sendPrompt({ sessionId: original.sessionId, text: 'continue' })
          ).toEqual({
            notebook: original.sessionId,
            artifacts: original.sessionId,
            plan: original.sessionId
          })
        }
      )
      expect(created).toHaveLength(processCount)
      expect(created.filter((fake) => fake.createSession.mock.calls.length > 0)).toHaveLength(2)
    }
  )

  it.each(['codebuddy', 'codex'] as const)(
    'cancels an in-flight %s Reviewer startup without shutting down the main runtime',
    async (frameworkId) => {
      const entered = createDeferred()
      const release = createDeferred()
      const controller = new AbortController()
      const runtimes: AcpRuntime[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _grants, target) => {
        const { runtime } = createFakeRuntime({
          frameworkId,
          callbacks,
          sessionIds: ['main'],
          beforeReviewerSession: async () => {
            entered.resolve()
            await release.promise
          }
        })
        if (target) runtimes.push(runtime)
        return runtime
      })
      const agentTarget = {
        frameworkId,
        providerId: 'provider',
        model: 'test',
        reasoningEffort: 'default'
      } as const
      const activity = coordinator.withActivity(
        { session: { sessionId: 'main', cwd: '/workspace', agentTarget } },
        (scoped) =>
          scoped.buildReviewerSession({
            cwd: '/workspace',
            mcpServers: [],
            signal: controller.signal
          })
      )
      await entered.promise
      controller.abort()
      release.resolve()
      await expect(activity).rejects.toMatchObject({ name: 'AbortError' })
      expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
      expect(runtimes).toHaveLength(frameworkId === 'codebuddy' ? 2 : 1)
      expect(runtimes.at(-1)!.buildReviewerSession).toHaveBeenCalledWith(
        expect.objectContaining({ signal: controller.signal })
      )
      expect(runtimes.at(-1)!.disposeReviewerSession).toHaveBeenCalledOnce()
    }
  )

  it.each(['skills', 'framework'] as const)(
    'removes only the CodeBuddy Reviewer profile when %s retirement finishes after review',
    async (change) => {
      const remove = vi.fn(async () => undefined)
      let reviewer!: ReturnType<typeof createFakeRuntime>
      let privateId: string | undefined
      let reaped = false
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks, _grants, _target, profile, dedicated) => {
          const fake = createFakeRuntime({ frameworkId: 'codebuddy', callbacks, sessionIds: [] })
          if (dedicated) {
            reviewer = fake
            privateId = profile?.sessionId
            vi.spyOn(fake.runtime, 'cleanupConfirmed', 'get').mockImplementation(() => reaped)
          }
          return fake.runtime
        },
        {},
        '',
        undefined,
        undefined,
        undefined,
        { removeUnpublishedCodeBuddyProfile: remove }
      )
      const agentTarget = {
        frameworkId: 'codebuddy',
        providerId: 'provider',
        model: 'test',
        reasoningEffort: 'default'
      } as const
      await coordinator.withActivity(
        { session: { sessionId: 'main', cwd: '/workspace', projectId: 'project', agentTarget } },
        async (scoped) => {
          const built = await scoped.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
          if (change === 'skills') await coordinator.requestSkillsReload()
          else await coordinator.requestAgentFrameworkSwitch()
          scoped.disposeReviewerSession(built.session)
        }
      )
      expect(reviewer.requestRetirement).toHaveBeenCalledOnce()
      expect(remove).not.toHaveBeenCalled()
      reaped = true
      reviewer.emitRetired()
      expect(remove).toHaveBeenCalledWith({ projectId: 'project', sessionId: privateId })
      await coordinator.shutdownForUpdateGate()
      await coordinator.shutdownForQuit()
      expect(remove).toHaveBeenCalledOnce()
    }
  )

  it('retries a locked CodeBuddy Reviewer directory at update and quit even after retirement', async () => {
    const remove = vi.fn(async () => undefined)
    const failure = Object.assign(new Error('locked'), { code: 'EPERM' })
    remove.mockRejectedValue(failure)
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks, _grants, _target, _profile, dedicated) => {
        const fake = createFakeRuntime({
          frameworkId: 'codebuddy',
          callbacks,
          sessionIds: ['main']
        })
        if (dedicated) fake.requestRetirement.mockImplementation(async () => fake.emitRetired())
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      undefined,
      { removeUnpublishedCodeBuddyProfile: remove }
    )
    const agentTarget = {
      frameworkId: 'codebuddy',
      providerId: 'provider',
      model: 'test',
      reasoningEffort: 'default'
    } as const
    vi.useFakeTimers()
    try {
      const activity = coordinator.withActivity(
        { session: { sessionId: 'main', cwd: '/workspace', agentTarget } },
        async (scoped) => {
          const built = await scoped.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
          scoped.disposeReviewerSession(built.session)
        }
      )
      await vi.runAllTimersAsync()
      await activity
      expect(remove).toHaveBeenCalledTimes(5)
      const gate = coordinator.shutdownForUpdateGate()
      await vi.runAllTimersAsync()
      await gate
      expect(remove).toHaveBeenCalledTimes(10)
      remove.mockResolvedValue(undefined)
      await coordinator.shutdownForQuit()
      await coordinator.shutdownForQuit()
      expect(remove).toHaveBeenCalledTimes(11)
      expect(remove.mock.calls.at(-1)).toEqual(remove.mock.calls[0])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    'queued',
    'starting',
    'running',
    'startup failure',
    'default target',
    'review first',
    'cold',
    'cold default',
    'file lock',
    'delayed reap'
  ] as const)(
    'isolates a CodeBuddy Reviewer and releases only its private profile (%s)',
    async (phase) => {
      const entered = createDeferred()
      const release = createDeferred()
      const reviewing = createDeferred()
      const finishReview = createDeferred()
      const removed = vi
        .fn<(profile: { projectId: string; sessionId: string }) => Promise<void>>()
        .mockResolvedValue(undefined)
      if (phase === 'file lock')
        removed.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EPERM' }))
      const profiles: string[] = []
      const target = {
        frameworkId: 'codebuddy',
        providerId: 'provider',
        model: 'model',
        reasoningEffort: 'default'
      } as const
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks, _grants, selection, profile, dedicated) => {
          if (!selection && !profile) {
            const initial = createFakeRuntime({
              frameworkId: 'codebuddy',
              sessionIds: [],
              callbacks
            })
            initial.setStateSilently({ status: 'idle' })
            return initial.runtime
          }
          if (dedicated) {
            expect(profile).toEqual({ projectId: 'project', sessionId: expect.any(String) })
            profiles.push(profile!.sessionId)
            if (phase === 'cold default') expect(selection).toBeUndefined()
            else
              expect(selection).toEqual(
                phase === 'default target'
                  ? { ...target, model: 'live', reasoningEffort: 'model:high' }
                  : target
              )
          }
          const fake = createFakeRuntime({
            frameworkId: 'codebuddy',
            sessionIds: [profile?.sessionId ?? 'isolated'],
            callbacks,
            beforePromptStart: async () => {
              if (phase === 'starting') {
                entered.resolve()
                await release.promise
              }
            },
            prompt: async () => {
              entered.resolve()
              await release.promise
              return { stopReason: 'end_turn' }
            },
            beforeReviewerSession: async () => {
              if (phase === 'review first') {
                reviewing.resolve()
                await finishReview.promise
              }
              if (dedicated && phase === 'startup failure' && profiles.length === 1)
                throw new Error('reviewer failed')
            }
          })
          if (dedicated && phase === 'delayed reap') {
            vi.spyOn(fake.runtime, 'cleanupConfirmed', 'get').mockReturnValue(false)
          }
          fake.captureSessionModel.mockReturnValue({
            backend: { providerId: 'provider', session: { effort: 'high' } },
            appliedModel: 'live'
          })
          created.push(fake)
          return fake.runtime
        },
        {},
        '',
        undefined,
        undefined,
        undefined,
        { removeUnpublishedCodeBuddyProfile: removed },
        undefined,
        undefined,
        async () => 'codebuddy'
      )
      const agentTarget =
        phase === 'default target' || phase === 'cold default' ? undefined : target
      const { sessionId } = await coordinator.createSession({
        projectId: 'project',
        agentTarget,
        cwd: '/workspace'
      })
      if (phase === 'queued') {
        coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
          entered.resolve()
          await release.promise
          return dispatch()
        })
      }
      const review = (): Promise<void> =>
        coordinator.withActivity(
          { session: { sessionId, projectId: 'project', agentTarget, cwd: '/workspace' } },
          async (scoped) => {
            const built = await scoped.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
            scoped.captureBackend?.()
            await scoped.beginProviderTurnObservation?.({
              providerSessionId: built.session.sessionId,
              cwd: built.cwd
            })
            scoped.disposeReviewerSession(built.session)
          }
        )
      if (phase === 'cold' || phase === 'cold default') {
        vi.spyOn(created[0].runtime, 'getSessionFramework').mockReturnValue(undefined)
        created[0].setStateSilently({ status: 'idle' })
      }
      const pending = phase === 'review first' ? review() : undefined
      if (pending) await reviewing.promise
      const main = coordinator.sendPrompt({ sessionId, text: 'busy' })
      await entered.promise
      try {
        if (pending) {
          release.resolve()
          await main
          expect(removed).not.toHaveBeenCalled()
          finishReview.resolve()
        }
        if (phase === 'startup failure') await expect(review()).rejects.toThrow('reviewer failed')
        else await (pending ?? review())
        expect(created).toHaveLength(2)
        expect(created[0].runtime.buildReviewerSession).not.toHaveBeenCalled()
        expect(created[1].runtime.buildReviewerSession).toHaveBeenCalledOnce()
        expect(created[1].requestRetirement).toHaveBeenCalledOnce()
        if (phase !== 'startup failure') {
          expect(created[1].runtime.disposeReviewerSession).toHaveBeenCalledOnce()
          expect(created[1].beginProviderTurnObservation).toHaveBeenCalledOnce()
        }
      } finally {
        release.resolve()
        await main
      }
      await review()
      expect(created).toHaveLength(3)
      expect(created[0].runtime.buildReviewerSession).not.toHaveBeenCalled()
      expect(created[0].requestRetirement).not.toHaveBeenCalled()
      expect(created[2].requestRetirement).toHaveBeenCalledOnce()
      expect(new Set([sessionId, ...profiles]).size).toBe(3)
      if (phase === 'delayed reap') {
        expect(removed).not.toHaveBeenCalled()
        vi.mocked(created[1].runtime.shutdownForUpdateGate).mockResolvedValueOnce({ reaped: false })
        await expect(coordinator.shutdownForUpdateGate()).resolves.toEqual({ reaped: false })
        expect(removed.mock.calls.map(([profile]) => profile.sessionId)).toEqual([profiles[1]])
        await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
      }
      const expected = phase === 'file lock' ? [profiles[0], ...profiles] : profiles
      expect(removed.mock.calls.map(([profile]) => profile.sessionId).sort()).toEqual(
        [...expected].sort()
      )
    }
  )

  it.each(['default', 'explicit'] as const)(
    'gives sibling CodeBuddy Sessions separate approval processes (%s target)',
    async (selection) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks, _grants, _target, profile) => {
          const fake = createFakeRuntime({
            frameworkId: 'codebuddy',
            sessionIds: [profile?.sessionId ?? 'unscoped'],
            callbacks
          })
          if (!profile) fake.setStateSilently({ status: 'idle' })
          fake.captureBackend.mockReturnValue({ framework: { id: 'codebuddy' } } as never)
          created.push(fake)
          return fake.runtime
        },
        {},
        '',
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        undefined,
        async () => 'codebuddy'
      )
      const agentTarget = {
        frameworkId: 'codebuddy',
        providerId: 'provider',
        model: 'model',
        reasoningEffort: 'default'
      } as const
      const request = { cwd: '/same-project', ...(selection === 'explicit' ? { agentTarget } : {}) }
      const [a, b] = await Promise.all([
        coordinator.createSession(request),
        coordinator.createSession(request)
      ])
      if (selection === 'default') expect(coordinator.getState().status).toBe('connected')
      expect(a.sessionId).not.toBe('unscoped')
      expect(b.sessionId).not.toBe(a.sessionId)
      const owners = created.filter((fake) => fake.createSession.mock.calls.length > 0)
      expect(owners).toHaveLength(2)
      const ownerA = owners.find((fake) =>
        fake.runtime.getSnapshot().sessionIds.includes(a.sessionId)
      )!
      const ownerB = owners.find((fake) =>
        fake.runtime.getSnapshot().sessionIds.includes(b.sessionId)
      )!
      await coordinator.resumeSession({ ...request, sessionId: a.sessionId })
      expect(ownerA.resumeSession).toHaveBeenCalledOnce()
      await coordinator.deleteSession({ sessionId: a.sessionId })
      expect(ownerA.requestRetirement).toHaveBeenCalledOnce()
      await coordinator.sendPrompt({ sessionId: b.sessionId, text: 'continue' })
      expect(ownerB.sendPrompt).toHaveBeenCalledOnce()
      expect(ownerB.requestRetirement).not.toHaveBeenCalled()
      const runtimeCount = created.length
      await coordinator.requestProviderReconnect(['other-provider'], false)
      expect(ownerB.requestProviderReconnect).not.toHaveBeenCalled()
      await coordinator.requestProviderReconnect(['provider'], selection === 'default')
      expect(ownerB.requestProviderReconnect).toHaveBeenCalledOnce()
      expect(ownerA.requestProviderReconnect).not.toHaveBeenCalled()
      expect(created).toHaveLength(runtimeCount)
    }
  )

  it.each(['resume', 'background'] as const)(
    'defers CodeBuddy %s attachment until the outgoing Session drains',
    async (entry) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codebuddy',
          sessionIds: [`session-${created.length}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId: 'codebuddy',
        providerId: 'provider',
        model: 'old',
        reasoningEffort: 'default'
      } as const
      const a = await coordinator.createSession({ agentTarget: target })
      const owner = created.at(-1)!
      const b = await coordinator.createSession({ agentTarget: target })
      const sibling = created.at(-1)!
      owner.emitState({ promptInFlight: true, promptInFlightSessionIds: [a.sessionId] })
      const request = {
        sessionId: a.sessionId,
        cwd: '/workspace',
        agentTarget: { ...target, model: 'new' }
      }
      const handoff =
        entry === 'resume'
          ? coordinator.resumeSession(request)
          : coordinator.withActivity({ session: request }, (scoped) =>
              scoped.sendPrompt({ sessionId: a.sessionId, text: 'resume' })
            )
      await vi.waitFor(() => expect(created.at(-1)).not.toBe(sibling))
      const replacement = created.at(-1)!
      await coordinator.sendPrompt({ sessionId: b.sessionId, text: 'continue in parallel' })
      expect(replacement.resumeSession).not.toHaveBeenCalled()
      owner.emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
      await handoff
      expect(replacement.resumeSession).toHaveBeenCalledOnce()
    }
  )

  it('resolves the default backend before concurrent Session allocation', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const index = created.length
      const fake = createFakeRuntime({
        frameworkId: 'opencode',
        sessionIds: [`session-${index}`],
        callbacks
      })
      fake.setStateSilently({ status: 'idle' })
      fake.captureBackend.mockReturnValue({ framework: { id: 'claude-code' } } as never)
      fake.connect.mockImplementation(async () => {
        await Promise.resolve()
        fake.captureBackend.mockReturnValue({ framework: { id: 'opencode' } } as never)
        fake.emitState({ status: 'connected' })
        return fake.runtime.getSnapshot()
      })
      created.push(fake)
      return fake.runtime
    })
    const sessions = await Promise.all([coordinator.createSession(), coordinator.createSession()])
    expect(created).toHaveLength(2)
    expect(sessions.map((session) => session.sessionId)).toEqual(['session-0', 'session-1'])
    for (const session of sessions) {
      await coordinator.resumeSession({ sessionId: session.sessionId, cwd: '/same-project' })
      await coordinator.withActivity(
        { session: { sessionId: session.sessionId, cwd: '/same-project' } },
        async (runtime) => {
          await runtime.sendPrompt({ sessionId: session.sessionId, text: 'continue' })
        }
      )
    }
    expect(created).toHaveLength(2)
    expect(created[0].sendPrompt.mock.calls[0][0].sessionId).toBe('session-0')
    expect(created[1].sendPrompt.mock.calls[0][0].sessionId).toBe('session-1')
  })

  it('retires an isolated OpenCode process after unused background work or failed creation', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'opencode', sessionIds: [], callbacks })
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'opencode',
      providerId: 'provider',
      model: 'model',
      reasoningEffort: 'default'
    } as const
    const session = { sessionId: 'cold', cwd: '/same-project', agentTarget }
    const release = createDeferred()
    const entered = createDeferred()
    const pending = coordinator.withActivity({ session }, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    await coordinator.withActivity({ session }, async () => undefined)
    expect(created[1].requestRetirement).not.toHaveBeenCalled()
    release.resolve()
    await pending
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()

    const failed = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'opencode', sessionIds: [], callbacks })
      fake.createSession.mockRejectedValue(new Error('startup failed'))
      created.push(fake)
      return fake.runtime
    })
    await expect(failed.createSession({ agentTarget })).rejects.toThrow('startup failed')
    expect(created.at(-1)!.requestRetirement).toHaveBeenCalledOnce()
  })

  it('retires an isolated OpenCode process after a failed cold reset', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'opencode', sessionIds: [], callbacks })
      fake.resetSessionContext.mockRejectedValue(new Error('reset failed'))
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'opencode',
      providerId: 'provider',
      model: 'model',
      reasoningEffort: 'default'
    } as const
    const request = { sessionId: 'cold', cwd: '/same-project', agentTarget }
    await expect(coordinator.resetSessionContext(request)).rejects.toThrow('reset failed')
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    expect(coordinator.getOwnedSessionIds()).toEqual([])

    await coordinator.resumeSession(request)
    expect(created).toHaveLength(3)
    expect(created[2].resumeSession).toHaveBeenCalledWith(request)
  })

  it.each([false, true])(
    'retries a persisted Codex reset after a failed attachment commit (close fails: %s)',
    async (closeFails) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const close = vi.fn(async () => {})
      if (closeFails) close.mockRejectedValueOnce(new Error('provider close failed'))
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({ frameworkId: 'codex', sessionIds: [], callbacks })
        const providerSessionId = `replacement-${created.length}`
        const captureCleanup = vi.mocked(fake.runtime.captureSessionResumeCleanup)
        const capture = captureCleanup.getMockImplementation()!
        captureCleanup.mockImplementation((attached) => {
          const cleanup = capture(attached)
          return async () => {
            await close()
            await cleanup()
          }
        })
        fake.captureBackend.mockReturnValue({ codexHistoryReplayDestination: 'destination' })
        fake.resetSessionContext.mockImplementation(async (request) => ({
          ...(await fake.runtime.resumeSession(request)),
          providerSessionId
        }))
        created.push(fake)
        return fake.runtime
      })
      const request = {
        sessionId: 'conversation',
        projectId: 'project',
        cwd: '/workspace',
        agentTarget: { frameworkId: 'codex', providerId: 'current', reasoningEffort: 'default' }
      } as const
      let savedProviderSessionId: string | undefined = 'original'
      const failure = new Error('disk write failed')
      const persist = vi.fn<
        (attached: { providerSessionId?: string }, destination: string | undefined) => Promise<void>
      >(async (attached) => {
        savedProviderSessionId = attached.providerSessionId
      })
      persist.mockImplementationOnce(async () => {
        expect(coordinator.getOwnedSessionIds()).toEqual([])
        expect(coordinator.getSnapshot().sessionIds).toEqual([])
        throw failure
      })

      await expect(coordinator.resetSessionContext(request, persist)).rejects.toBe(failure)
      const incoming = created.at(-1)!
      expect(incoming.runtime.captureSessionResumeCleanup).toHaveBeenCalledOnce()
      expect(coordinator.hasLiveSession(request.projectId, request.sessionId)).toBe(false)
      expect(coordinator.getSnapshot().sessionIds).toEqual([])
      expect(savedProviderSessionId).toBe('original')

      const attached = await coordinator.resetSessionContext(request, persist)
      expect(close).toHaveBeenCalledTimes(closeFails ? 2 : 1)
      expect(incoming.requestRetirement).toHaveBeenCalledOnce()
      expect(attached.providerSessionId).not.toBe(persist.mock.calls[0][0].providerSessionId)
      expect(persist).toHaveBeenLastCalledWith(attached, 'destination')
      expect(savedProviderSessionId).toBe(attached.providerSessionId)
      expect(coordinator.hasLiveSession(request.projectId, request.sessionId)).toBe(true)
    }
  )

  it('keeps a pending cold OpenCode reset alive when background work finishes', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const entered = createDeferred()
    const release = createDeferred()
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'opencode', sessionIds: [], callbacks })
      fake.resetSessionContext.mockImplementation(async ({ sessionId }) => {
        entered.resolve()
        await release.promise
        fake.emitState({ sessionId, sessionIds: [sessionId] })
        return { sessionId, cwd: '/same-project', frameworkId: 'opencode', contextReset: true }
      })
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'opencode',
      providerId: 'provider',
      model: 'model',
      reasoningEffort: 'default'
    } as const
    const request = { sessionId: 'cold', cwd: '/same-project', agentTarget }
    const pending = coordinator.resetSessionContext(request)
    await entered.promise
    await coordinator.withActivity({ session: request }, async () => undefined)
    expect(created).toHaveLength(2)
    expect(created[1].requestRetirement).not.toHaveBeenCalled()
    release.resolve()
    await pending
    expect(coordinator.getOwnedSessionIds()).toEqual(['cold'])
    expect(created[1].requestRetirement).not.toHaveBeenCalled()

    await coordinator.deleteSession({ sessionId: 'cold' })
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
  })

  it('isolates cold OpenCode resumes and reuses each Session process', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'opencode', sessionIds: [], callbacks })
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'opencode',
      providerId: 'provider',
      model: 'model',
      reasoningEffort: 'default'
    } as const
    for (const sessionId of ['original', 'fork', 'original']) {
      await coordinator.resumeSession({ sessionId, cwd: '/same-project', agentTarget })
    }
    expect(created).toHaveLength(3) // coordinator default plus two owned processes
    expect(created[1].resumeSession.mock.calls.map(([request]) => request.sessionId)).toEqual([
      'original',
      'original'
    ])
    expect(created[2].resumeSession.mock.calls.map(([request]) => request.sessionId)).toEqual([
      'fork'
    ])
  })

  it('keeps the existing Codex writer when a live effort update is rejected', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'codex', sessionIds: ['thread-1'], callbacks })
      created.push(fake)
      return fake.runtime
    })
    const target = {
      frameworkId: 'codex',
      providerId: 'subscription',
      model: 'gpt-6-astra',
      reasoningEffort: 'xhigh'
    } as const
    const session = await coordinator.createSession({ agentTarget: target })
    const count = created.length
    const owner = created.at(-1)!
    vi.mocked(owner.runtime.applySessionReasoningEffortChange).mockResolvedValueOnce(false)
    await expect(
      coordinator.resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        agentTarget: { ...target, reasoningEffort: 'high' }
      })
    ).rejects.toThrow('could not be applied')
    expect(created).toHaveLength(count)
    expect(owner.resumeSession).not.toHaveBeenCalled()
    expect(owner.disconnect).not.toHaveBeenCalled()
  })

  it('lazily recreates a runtime for cold Session Plan operations after retirement', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    created[0].emitRetired()

    await coordinator.getSessionPlanProjection('project-1', 'session-1')
    await coordinator.callSessionPlan({ sessionId: 'session-1' } as never)
    await coordinator.respondSessionPlan({
      projectId: 'project-1',
      sessionId: 'session-1',
      feedback: 'Revise the Plan.'
    })

    expect(created).toHaveLength(2)
    expect(created[1].getSessionPlanProjection).toHaveBeenCalledWith('project-1', 'session-1')
    expect(created[1].callSessionPlan).toHaveBeenCalledOnce()
    expect(created[1].respondSessionPlan).toHaveBeenCalledOnce()
  })

  it('forwards a Codex WebSocket fallback from a runtime to the application callback', () => {
    const onCodexWebSocketFallback = vi.fn()
    let runtimeCallbacks: AcpRuntimeCallbacks | undefined
    new AcpRuntimeCoordinator(
      (callbacks) => {
        runtimeCallbacks = callbacks
        return createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks
        }).runtime
      },
      { onCodexWebSocketFallback }
    )

    runtimeCallbacks?.onCodexWebSocketFallback?.()

    expect(onCodexWebSocketFallback).toHaveBeenCalledOnce()
  })

  it.each(['providerId', 'model', 'reasoningEffort', 'frameworkId'] as const)(
    'Q03 refuses native follow-up when the captured %s differs from the bound runtime',
    async (field) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _grants, target) => {
        const fake = createFakeRuntime({
          frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
          sessionIds: [`session-${created.length}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      const target: AcpSessionAgentTarget = {
        frameworkId: 'claude-code',
        providerId: 'provider-a',
        model: 'model-a',
        reasoningEffort: 'high'
      }
      const session = await coordinator.createSession({ agentTarget: target })
      const different = {
        ...target,
        [field]:
          field === 'frameworkId' ? 'opencode' : field === 'reasoningEffort' ? 'low' : 'different'
      } as AcpSessionAgentTarget
      const request = {
        sessionId: session.sessionId,
        text: 'queued intent',
        agentTarget: different
      }
      expect(await coordinator.steerFollowUp(request)).toMatchObject({ injected: false })
      expect(created[1].steerFollowUp).not.toHaveBeenCalled()
      expect(await coordinator.steerFollowUp({ ...request, agentTarget: target })).toMatchObject({
        injected: true
      })
      expect(created[1].steerFollowUp).toHaveBeenCalledOnce()
    }
  )

  it('routes Sessions through runtimes keyed by their explicit agent target', async () => {
    const targets: Array<AcpSessionAgentTarget | undefined> = []
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      targets.push(target)
      const index = created.length
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId === 'opencode' ? 'opencode' : 'claude-code',
        sessionIds: [`session-${index}-a`, `session-${index}-b`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const targetA = {
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high'
    } as const
    const targetB = {
      frameworkId: 'opencode',
      providerId: 'provider-b',
      model: 'model-b',
      reasoningEffort: 'low'
    } as const

    const first = await coordinator.createSession({ agentTarget: targetA })
    const second = await coordinator.createSession({ agentTarget: targetA })
    await coordinator.resumeSession({
      sessionId: first.sessionId,
      cwd: '/workspace',
      agentTarget: targetB
    })

    expect(targets).toEqual([undefined, targetA, targetB])
    expect(created[1].createSession).toHaveBeenCalledTimes(2)
    expect(created[2].resumeSession).toHaveBeenCalledWith({
      sessionId: first.sessionId,
      cwd: '/workspace',
      agentTarget: targetB
    })
    expect(created[1].requestRetirement).not.toHaveBeenCalled()

    await coordinator.resumeSession({
      sessionId: second.sessionId,
      cwd: '/workspace',
      agentTarget: targetB
    })

    expect(created[1].requestRetirement).toHaveBeenCalledOnce()

    created[1].emitState({})
    expect(coordinator.captureSessionBackend(first.sessionId)).toMatchObject({
      backendId: 'opencode:owned'
    })
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'routes a background activity resume through its explicit %s Session target',
    async (frameworkId) => {
      const targets: Array<AcpSessionAgentTarget | undefined> = []
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
        targets.push(target)
        const fake = createFakeRuntime({
          frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
          sessionIds: [`session-${created.length}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      const agentTarget = {
        frameworkId,
        providerId: 'provider-1',
        model: 'model-1',
        reasoningEffort: 'high'
      } as const

      await coordinator.withActivity(
        {
          session: {
            sessionId: 'detached-session',
            cwd: '/workspace',
            projectId: 'project-1',
            memoryEnabled: false,
            agentTarget
          }
        },
        (runtime) =>
          runtime.sendApplicationPrompt(
            { sessionId: 'detached-session', text: '[Auditor] correct this' },
            {
              kind: 'application',
              feature: 'reviewer',
              purpose: 'correction',
              causeReviewId: 'review-1'
            }
          )
      )

      expect(targets).toEqual([undefined, agentTarget])
      expect(created[1].resumeSession).toHaveBeenCalledWith({
        sessionId: 'detached-session',
        cwd: '/workspace',
        projectId: 'project-1',
        memoryEnabled: false,
        agentTarget
      })
      expect(vi.mocked(created[1].runtime.sendApplicationPrompt)).toHaveBeenCalledOnce()
      expect(vi.mocked(created[0].runtime.sendApplicationPrompt)).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['claude-code', 'model'],
    ['claude-code', undefined],
    ['opencode', 'model'],
    ['opencode', undefined],
    ['codex', 'model'],
    ['codex', undefined]
  ] as const)(
    'reconnects only targeted runtimes using the changed provider for %s with model %s',
    async (frameworkId, model) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId,
          sessionIds: [`session-${created.length}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      const target = (providerId: string): AcpSessionAgentTarget => ({
        frameworkId,
        providerId,
        ...(model ? { model } : {}),
        reasoningEffort: 'high'
      })

      await coordinator.createSession({ agentTarget: target('provider-a') })
      await coordinator.createSession({ agentTarget: target('provider-b') })
      await coordinator.requestProviderReconnect(['provider-a'], false)

      expect(created[0].requestProviderReconnect).not.toHaveBeenCalled()
      expect(created[1].requestProviderReconnect).toHaveBeenCalledOnce()
      expect(created[2].requestProviderReconnect).not.toHaveBeenCalled()
    }
  )

  it('retires an unused targeted runtime after Session creation fails', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      if (target) fake.createSession.mockRejectedValue(new Error('create failed'))
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'opencode',
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high'
    } as const

    await expect(coordinator.createSession({ agentTarget })).rejects.toThrow('create failed')

    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    await expect(coordinator.createSession({ agentTarget })).rejects.toThrow('create failed')
    expect(created).toHaveLength(3)
  })

  it.each(['create', 'resume'] as const)(
    'completes pending resumes when another Session %s fails on the shared target',
    async (failedOperation) => {
      const adoption = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
        const fake = createFakeRuntime({
          frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
          sessionIds: [],
          callbacks,
          beforeResume: () => adoption.promise
        })
        fake.createSession.mockRejectedValue(
          Object.assign(new Error('Internal error'), {
            name: 'RequestError',
            code: -32603,
            data: { details: 'Timed out waiting for MCP servers: skills' }
          })
        )
        created.push(fake)
        return fake.runtime
      })
      const agentTarget = {
        frameworkId: 'claude-code',
        providerId: 'provider-a',
        model: 'model-a',
        reasoningEffort: 'high'
      } as const

      const resumed = Promise.allSettled(
        ['session-a', 'session-b'].map((sessionId) =>
          coordinator.resumeSession({ sessionId, cwd: '/workspace', agentTarget })
        )
      )
      await vi.waitFor(() => expect(created[1]?.resumeSession).toHaveBeenCalledTimes(2))
      if (failedOperation === 'create') {
        await expect(coordinator.createSession({ agentTarget })).rejects.toThrow('Internal error')
      } else {
        created[1].resumeSession.mockRejectedValueOnce(new Error('provider resume failed'))
        await expect(
          coordinator.resumeSession({ sessionId: 'failed-session', cwd: '/workspace', agentTarget })
        ).rejects.toThrow('provider resume failed')
      }
      adoption.resolve()

      expect(await resumed).toEqual([
        { status: 'fulfilled', value: expect.objectContaining({ sessionId: 'session-a' }) },
        { status: 'fulfilled', value: expect.objectContaining({ sessionId: 'session-b' }) }
      ])
      expect(created[1].requestRetirement).not.toHaveBeenCalled()
      await coordinator.sendPrompt({ sessionId: 'session-a', text: 'continue' })
      expect(created[1].sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it('retries a queued duplicate resume after the earlier resume fails', async () => {
    const firstResume = createDeferred<void>()
    const secondResume = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    let call = 0
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [],
        callbacks
      })
      fake.resumeSession.mockImplementation(async (request) => {
        call += 1
        if (call === 1) {
          await firstResume.promise
          throw new Error('earlier resume failed')
        }
        await secondResume.promise
        return {
          sessionId: request.sessionId,
          cwd: '/workspace',
          frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
          contextReset: true
        }
      })
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high'
    } as const

    const first = coordinator.resumeSession({
      sessionId: 'duplicate-session',
      cwd: '/workspace',
      agentTarget
    })
    await vi.waitFor(() => expect(created[1]?.resumeSession).toHaveBeenCalledOnce())
    const second = coordinator.resumeSession({
      sessionId: 'duplicate-session',
      cwd: '/workspace',
      agentTarget
    })
    expect(created[1].resumeSession).toHaveBeenCalledOnce()

    firstResume.resolve()
    await expect(first).rejects.toThrow('earlier resume failed')
    secondResume.resolve()
    await expect(second).resolves.toMatchObject({ sessionId: 'duplicate-session' })
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    await coordinator.sendPrompt({ sessionId: 'duplicate-session', text: 'continue' })
    expect(created.at(-1)!.sendPrompt).toHaveBeenCalledOnce()
  })

  it('keeps a pending creation usable when another creation fails on the shared target', async () => {
    const creation = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: ['new-session'],
        callbacks
      })
      if (target) {
        const createSession =
          fake.createSession.getMockImplementation() as AcpRuntime['createSession']
        fake.createSession.mockImplementationOnce(async (request) => {
          await creation.promise
          return createSession(request)
        })
        fake.createSession.mockRejectedValueOnce(new Error('create failed'))
      }
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high'
    } as const
    const pending = coordinator.createSession({ agentTarget })
    await vi.waitFor(() => expect(created[1]?.createSession).toHaveBeenCalledOnce())
    await expect(coordinator.createSession({ agentTarget })).rejects.toThrow('create failed')
    creation.resolve()
    await expect(pending).resolves.toMatchObject({ sessionId: 'new-session' })
    await coordinator.sendPrompt({ sessionId: 'new-session', text: 'continue' })
    expect(created[1].requestRetirement).not.toHaveBeenCalled()
  })

  it('retires an unused targeted runtime after Session resume fails', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      if (target) fake.resumeSession.mockRejectedValue(new Error('resume failed'))
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()

    await expect(
      coordinator.resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        agentTarget: {
          frameworkId: 'opencode',
          providerId: 'provider-a',
          model: 'model-a',
          reasoningEffort: 'high'
        }
      })
    ).rejects.toThrow('resume failed')

    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    expect(created[0].requestRetirement).not.toHaveBeenCalled()
  })

  it('retires default and targeted generations after a global framework switch', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const target = (frameworkId: 'claude-code' | 'opencode'): AcpSessionAgentTarget => ({
      frameworkId,
      providerId: `${frameworkId}-provider`,
      model: `${frameworkId}-model`,
      reasoningEffort: 'high'
    })

    await coordinator.createSession({ agentTarget: target('claude-code') })
    await coordinator.createSession({ agentTarget: target('opencode') })
    await coordinator.requestAgentFrameworkSwitch()

    expect(created).toHaveLength(3)
    expect(
      created.every(({ requestRetirement }) => requestRetirement.mock.calls.length === 1)
    ).toBe(true)
  })

  it('retires the default and matching targeted generations after a scoped framework switch', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const target = (frameworkId: 'claude-code' | 'opencode'): AcpSessionAgentTarget => ({
      frameworkId,
      providerId: `${frameworkId}-provider`,
      model: `${frameworkId}-model`,
      reasoningEffort: 'high'
    })

    await coordinator.createSession({ agentTarget: target('claude-code') })
    await coordinator.createSession({ agentTarget: target('opencode') })
    await coordinator.requestAgentFrameworkSwitch('claude-code')

    expect(created[0].requestRetirement).toHaveBeenCalledOnce()
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    expect(created[2].requestRetirement).not.toHaveBeenCalled()
  })

  it('reloads Skills across default and targeted generations', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const target: AcpSessionAgentTarget = {
      frameworkId: 'opencode',
      providerId: 'opencode-provider',
      model: 'opencode-model',
      reasoningEffort: 'high'
    }

    await coordinator.createSession()
    await coordinator.createSession({ agentTarget: target })
    await coordinator.requestSkillsReload()

    expect(created).toHaveLength(2)
    expect(created[0].requestRetirement).toHaveBeenCalledOnce()
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
  })

  it.each(
    (
      ['claude-code', 'opencode', 'codex', 'codebuddy', 'pi', 'open-science-agent'] as const
    ).flatMap((frameworkId) =>
      (['requestShellCapabilityRefresh', 'requestImageCapabilityRefresh'] as const).map(
        (refresh) => ({ frameworkId, refresh })
      )
    )
  )(
    '$refresh refreshes capabilities in both directions for $frameworkId conversations',
    async ({ frameworkId, refresh }) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
        const fake = createFakeRuntime({
          frameworkId: target?.frameworkId ?? frameworkId,
          sessionIds: [`session-${created.length}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      const explicitTarget: AcpSessionAgentTarget = {
        frameworkId,
        providerId: 'provider-explicit',
        model: 'model-explicit',
        reasoningEffort: 'high'
      }
      const defaultSession = await coordinator.createSession()
      const explicitSession = await coordinator.createSession({ agentTarget: explicitTarget })

      await coordinator[refresh]()

      expect(created[0].requestRetirement).toHaveBeenCalledOnce()
      expect(created[1].requestRetirement).toHaveBeenCalledOnce()
      await coordinator.resumeSession({
        sessionId: defaultSession.sessionId,
        cwd: '/workspace'
      })
      await coordinator.resumeSession({
        sessionId: explicitSession.sessionId,
        cwd: '/workspace',
        agentTarget: explicitTarget
      })
      await coordinator.sendPrompt({
        sessionId: defaultSession.sessionId,
        text: 'next default turn'
      })
      await coordinator.sendPrompt({
        sessionId: explicitSession.sessionId,
        text: 'next pinned turn'
      })

      expect(created[0].sendPrompt).not.toHaveBeenCalled()
      expect(created[1].sendPrompt).not.toHaveBeenCalled()
      expect(created[2].sendPrompt).toHaveBeenCalledOnce()
      expect(created[3].sendPrompt).toHaveBeenCalledOnce()

      // Switching back refreshes the same conversations again rather than restoring a stale owner.
      await coordinator[refresh]()
      expect(created[2].requestRetirement).toHaveBeenCalledOnce()
      expect(created[3].requestRetirement).toHaveBeenCalledOnce()
      await coordinator.resumeSession({ sessionId: defaultSession.sessionId, cwd: '/workspace' })
      await coordinator.resumeSession({
        sessionId: explicitSession.sessionId,
        cwd: '/workspace',
        agentTarget: explicitTarget
      })
      await coordinator.sendPrompt({
        sessionId: defaultSession.sessionId,
        text: 'after switching back'
      })
      await coordinator.sendPrompt({
        sessionId: explicitSession.sessionId,
        text: 'pinned after switching back'
      })
      expect(created[2].sendPrompt).toHaveBeenCalledOnce()
      expect(created[3].sendPrompt).toHaveBeenCalledOnce()
      expect(created[4].sendPrompt).toHaveBeenCalledOnce()
      expect(created[5].sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it('retires a generation admitted while an earlier Shell refresh is still rejecting', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const retirement = createDeferred<void>()
    const refreshFailure = new Error('retirement failed')
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      if (created.length === 0) {
        fake.requestRetirement.mockImplementationOnce(async () => {
          await retirement.promise
          throw refreshFailure
        })
      }
      created.push(fake)
      return fake.runtime
    })

    await coordinator.createSession()
    const failedRefresh = coordinator.requestShellCapabilityRefresh()
    await vi.waitFor(() => expect(created[0].requestRetirement).toHaveBeenCalledOnce())
    const lazySession = await coordinator.createSession()

    retirement.resolve()
    await expect(failedRefresh).rejects.toBe(refreshFailure)
    await coordinator.requestShellCapabilityRefresh()
    await coordinator.resumeSession({ sessionId: lazySession.sessionId, cwd: '/workspace' })
    await coordinator.sendPrompt({
      sessionId: lazySession.sessionId,
      text: 'first prompt after rollback'
    })

    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    expect(created[1].sendPrompt).not.toHaveBeenCalled()
    expect(created[2].sendPrompt).toHaveBeenCalledOnce()
  })

  it('reloads framework Skills only for matching targeted generations', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, _permissionGrants, target) => {
      const fake = createFakeRuntime({
        frameworkId: target?.frameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID,
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const target = (frameworkId: 'claude-code' | 'opencode'): AcpSessionAgentTarget => ({
      frameworkId,
      providerId: `${frameworkId}-provider`,
      model: `${frameworkId}-model`,
      reasoningEffort: 'high'
    })

    await coordinator.createSession({ agentTarget: target('claude-code') })
    await coordinator.createSession({ agentTarget: target('opencode') })
    await coordinator.requestSkillsReloadForFramework('opencode')

    expect(created[0].requestRetirement).not.toHaveBeenCalled()
    expect(created[1].requestRetirement).not.toHaveBeenCalled()
    expect(created[2].requestRetirement).toHaveBeenCalledOnce()
  })

  it('recreates a targeted runtime after synchronous shutdown clears ownership', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const agentTarget = {
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high'
    } as const

    await coordinator.createSession({ agentTarget })
    coordinator.shutdown()
    await coordinator.createSession({ agentTarget })

    expect(created).toHaveLength(3)
    expect(created[2].createSession).toHaveBeenCalledOnce()
  })

  it('publishes snapshots with a coordinator-wide monotonic revision', () => {
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        }).runtime
    )

    expect(coordinator.getSnapshot().revision).toBe(1)
    expect(coordinator.getSnapshot().revision).toBe(2)
  })

  it('keeps snapshot publication available when no incremental event adapter is configured', () => {
    let incrementalPublicationConfigured = true
    new AcpRuntimeCoordinator(
      (callbacks) => {
        incrementalPublicationConfigured = callbacks.onEvent !== undefined
        return createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        }).runtime
      },
      { onStateChanged: vi.fn() }
    )

    expect(incrementalPublicationConfigured).toBe(false)
  })

  it('does not repeat retained event history through incremental state and command responses', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const stateChanges: AcpStateUpdate[] = []
    const incrementalEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {
        onStateChanged: (state) => stateChanges.push(state),
        onEvent: (event) => incrementalEvents.push(event)
      }
    )
    const retainedPayload = `retained-tool-output:${'x'.repeat(8_000)}`

    created[0].emitEvent({
      id: 'large-tool-event',
      timestamp: 1,
      kind: 'tool',
      level: 'info',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      status: 'completed',
      rawOutput: retainedPayload
    })
    created[0].emitState({ status: 'connected' })
    const commandResponse = await coordinator.connect()

    expect(incrementalEvents).toHaveLength(1)
    expect.soft(JSON.stringify(stateChanges.at(-1))).not.toContain(retainedPayload)
    expect.soft(JSON.stringify(commandResponse)).not.toContain(retainedPayload)
  })

  it('forgets published event ids after the runtime event window evicts them', async () => {
    const retirement = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'codex' : 'claude-code',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks,
          stateOnlyEventUpdates: true
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )
    const session = await coordinator.createSession()
    const message = (id: string, timestamp: number): AcpRuntimeEvent => ({
      id,
      timestamp,
      kind: 'message',
      level: 'info',
      sessionId: session.sessionId,
      role: 'assistant',
      text: id
    })
    const evictedEvent = message('evicted-message', 0)

    created[0].emitEvent(evictedEvent)
    for (let index = 1; index <= MAX_ACP_RUNTIME_EVENTS; index += 1) {
      created[0].emitEvent(message(`retained-message-${index}`, index))
    }
    expect(forwardedEvents).toHaveLength(MAX_ACP_RUNTIME_EVENTS + 1)

    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const switchRequest = coordinator.requestAgentFrameworkSwitch()
    await coordinator.connect()
    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'codex'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())
    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
    await resumeRequest

    created[0].emitEvent(evictedEvent)
    expect(forwardedEvents).toHaveLength(MAX_ACP_RUNTIME_EVENTS + 1)

    retirement.resolve()
    await switchRequest
  })

  it('retains snapshot-only events after a new runtime generation adopts the session', async () => {
    const retirement = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const snapshots: AcpStateSnapshot[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'codex' : 'claude-code',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      { onStateChanged: (snapshot) => snapshots.push(snapshot as AcpStateSnapshot) }
    )

    const session = await coordinator.createSession()
    created[0].emitEvent({
      id: 'old-owner-message',
      timestamp: 1,
      kind: 'message',
      level: 'info',
      sessionId: session.sessionId,
      role: 'assistant',
      text: 'published before adoption'
    })
    expect(snapshots.at(-1)?.events.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'old-owner-message'))
    ])

    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const switchRequest = coordinator.requestAgentFrameworkSwitch()
    await coordinator.connect()
    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'codex'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())
    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
    await resumeRequest

    expect(coordinator.getSnapshot().events.map((event) => event.id)).toContainEqual(
      expect.stringMatching(runtimeEventId(1, 'old-owner-message'))
    )

    retirement.resolve()
    await switchRequest
  })

  it('does not capture the process Active backend for a Session without an owning runtime', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['owned-session'],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    expect(coordinator.captureSessionBackend('missing-session')).toBeUndefined()
    expect(created[0].captureBackend).not.toHaveBeenCalled()
    await coordinator.createSession()
    created[0].captureBackend.mockClear()
    expect(coordinator.captureSessionBackend('owned-session')).toMatchObject({
      backendId: 'claude-code:owned'
    })
    expect(created[0].captureBackend).toHaveBeenCalledOnce()
  })

  it('captures Session model facts only from the runtime that owns the Session', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'opencode',
        sessionIds: ['owned-session'],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    expect(coordinator.captureSessionModel('missing-session')).toBeUndefined()
    expect(created[0].captureSessionModel).not.toHaveBeenCalled()
    await coordinator.createSession()
    expect(coordinator.captureSessionModel('owned-session')).toEqual({
      backend: { backendId: 'opencode:owned' },
      appliedModel: 'owned-session:applied'
    })
    expect(created[0].captureSessionModel).toHaveBeenCalledWith('owned-session')
  })

  it('notifies the reconciliation observer only after resumed runtime ownership commits', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const observer = vi.fn(async () => undefined)
    coordinator.setSessionResumeObserver(observer)
    const request = {
      sessionId: 'session-1',
      cwd: '/workspace',
      specialistId: 'specialist-new',
      specialistBindingPending: true as const
    }

    const response = await coordinator.resumeSession(request)

    expect(created[0].resumeSession).toHaveBeenCalledWith(request)
    expect(observer).toHaveBeenCalledWith(request, response)
    expect(coordinator.getSnapshot().sessionIds).toContain('session-1')
  })

  it('retries pending binding reconciliation without resuming the attached provider twice', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const observer = vi
      .fn()
      .mockRejectedValueOnce(new Error('pending marker clear failed'))
      .mockResolvedValueOnce(undefined)
    coordinator.setSessionResumeObserver(observer)
    const request = {
      sessionId: 'session-1',
      cwd: '/workspace',
      specialistId: 'specialist-new',
      specialistBindingPending: true as const
    }

    await expect(coordinator.resumeSession(request)).rejects.toThrow('pending marker clear failed')
    const checkAttachedTracing = vi.fn().mockRejectedValue(new Error('Open-Science Agent required'))
    created[0].runtime.assertAttachedTracingReady = checkAttachedTracing
    await expect(
      coordinator.resumeSession({ ...request, [taskRunTracing]: true } as typeof request)
    ).rejects.toThrow('Open-Science Agent required')
    expect(checkAttachedTracing).toHaveBeenCalledWith(request.sessionId)
    expect(observer).toHaveBeenCalledTimes(1)
    await expect(coordinator.resumeSession(request)).resolves.toMatchObject({
      sessionId: 'session-1'
    })

    expect(created[0].resumeSession).toHaveBeenCalledOnce()
    expect(observer).toHaveBeenCalledTimes(2)
    expect(coordinator.getSnapshot().sessionIds).toContain('session-1')
  })

  it('projects delegated permissions and cascades root permission and Stop controls', async () => {
    const rootPermission: AcpPermissionRequest = {
      requestId: 'delegated:permission-1',
      sessionId: 'session-1',
      toolCallId: 'child-frame',
      title: 'curl https://example.test/data?token=test-delegated-permission-secret',
      rawInput: {
        command: 'curl https://example.test/data?token=test-delegated-permission-secret'
      },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      delegated: {
        frameId: 'child-frame',
        attemptId: 'child-attempt',
        childTitle: 'Evidence child',
        riskScope: 'This call only'
      }
    }
    let listener: ((event: unknown) => void) | undefined
    const delegated = {
      pendingPermissions: vi.fn(() => [rootPermission]),
      subscribe: vi.fn((next: (event: unknown) => void) => {
        listener = next
        return () => undefined
      }),
      respondToPermission: vi.fn(async () => true),
      setPermissionProfile: vi.fn(async () => undefined),
      wakeMessages: vi.fn(async () => undefined),
      stopSession: vi.fn(async () => undefined),
      stopAll: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      shutdownForQuit: vi.fn(async () => undefined),
      shutdownForUpdateGate: vi.fn(async () => undefined),
      deleteSession: vi.fn(async () => undefined),
      deleteProject: vi.fn(async () => undefined)
    }
    const permissionEvents: unknown[] = []
    const stateChanges: AcpStateSnapshot[] = []
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {
        onPermissionRequest: (request) => permissionEvents.push(request),
        onStateChanged: (snapshot) => stateChanges.push(snapshot as AcpStateSnapshot)
      },
      '',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      delegated
    )

    const initialSnapshot = coordinator.getSnapshot()
    listener?.({ kind: 'permission-requested', request: rootPermission })
    expect(initialSnapshot.pendingPermissions).toHaveLength(1)
    expect(permissionEvents).toHaveLength(1)
    expect(stateChanges.at(-1)?.pendingPermissions).toHaveLength(1)
    expect(
      JSON.stringify({ initialSnapshot, permissionEvents, latestState: stateChanges.at(-1) })
    ).not.toContain('test-delegated-permission-secret')
    expect(JSON.stringify(rootPermission)).toContain('test-delegated-permission-secret')

    await coordinator.respondToPermission({
      requestId: rootPermission.requestId,
      optionId: 'allow'
    })
    expect(delegated.respondToPermission).toHaveBeenCalledWith({
      requestId: rootPermission.requestId,
      optionId: 'allow'
    })
    expect(created[0].respondToPermission).not.toHaveBeenCalled()

    await coordinator.resumeSession({ sessionId: 'session-1', cwd: '/workspace' })
    expect(delegated.wakeMessages).toHaveBeenCalledWith('session-1')

    created[0].runtime.permissionProfileForApproval = () => 'ask'
    await coordinator.setPermissionProfile({ sessionId: 'session-1', profile: 'full' })
    expect(delegated.setPermissionProfile).not.toHaveBeenCalled()
    await coordinator.setPermissionProfile({ sessionId: 'session-1', profile: 'ask' })
    expect(created[0].setPermissionProfile).toHaveBeenCalledWith({
      sessionId: 'session-1',
      profile: 'ask'
    })
    expect(delegated.setPermissionProfile).toHaveBeenCalledWith('session-1', 'ask')

    coordinator.setMemoryEnabled('session-1', false)
    expect(created[0].setMemoryEnabled).toHaveBeenCalledWith('session-1', false)

    await coordinator.cancelPrompt({ sessionId: 'session-1' })
    expect(delegated.stopSession).not.toHaveBeenCalled()
    expect(created[0].cancelPrompt).toHaveBeenCalledWith({ sessionId: 'session-1' })

    created[0].cancelPrompt.mockRejectedValueOnce(new Error('root cancel failed'))
    await expect(coordinator.cancelPrompt({ sessionId: 'session-1' })).rejects.toThrow(
      'root cancel failed'
    )
    expect(delegated.stopSession).not.toHaveBeenCalled()

    await expect(coordinator.prepareForQuit()).resolves.toBe('completed')
    expect(delegated.stopAll).toHaveBeenCalledOnce()
  })

  it('observes delegated rejection before a pending root cancellation settles', async () => {
    const cancellation = createDeferred<void>()
    const delegated = {
      pendingPermissions: () => [],
      subscribe: () => () => undefined,
      respondToPermission: async () => false,
      setPermissionProfile: async () => undefined,
      stopSession: async () => undefined,
      stopAll: vi.fn(async () => {
        throw new Error('delegated stop failed')
      }),
      shutdown: async () => undefined,
      shutdownForQuit: async () => undefined,
      shutdownForUpdateGate: async () => undefined,
      deleteSession: async () => undefined,
      deleteProject: async () => undefined
    }
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({ frameworkId: 'codex', sessionIds: ['session-1'], callbacks }).runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      delegated
    )
    vi.spyOn(coordinator, 'getSnapshot').mockReturnValue({
      ...coordinator.getSnapshot(),
      promptInFlightSessionIds: ['session-1']
    })
    vi.spyOn(coordinator, 'cancelPrompt').mockImplementation(async () => {
      await cancellation.promise
      return coordinator.getState()
    })
    const preparing = coordinator.prepareForQuit(1000)
    // Cross an event-loop turn while cancellation is unresolved; Vitest reports any unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 10))
    await expect(preparing).resolves.toBe('failed')
    cancellation.resolve()
  })

  it('preserves a durable question whose provider turn ended before quit preparation', async () => {
    let fake: ReturnType<typeof createFakeRuntime> | undefined
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          // The turn already settled, so no live prompt interaction remains.
          activePromptSessions: [],
          quitBlockingSessions: []
        })
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      undefined
    )
    const runtime = fake!
    await coordinator.createSession({ cwd: '/workspace' })
    // The snapshot still lists the session as prompt-in-flight while the durable question stays
    // pending — the race that made Windows restart recovery render a cancelled question card.
    runtime.setStateSilently({
      promptInFlightSessionIds: ['session-1'],
      pendingElicitations: [
        {
          requestId: 'choice-1',
          sessionId: 'session-1',
          toolCallId: 'tool-1',
          message: 'Which dataset?',
          fields: [],
          durable: {
            kind: 'agent-user-choice',
            requestId: 'choice-1',
            promptMessageId: 'prompt-1'
          }
        }
      ]
    })

    await expect(coordinator.prepareForQuit()).resolves.toBe('completed')

    expect(runtime.cancelPrompt).not.toHaveBeenCalled()
  })

  it.each([
    ['prepareForQuit', 'stopAll'],
    ['disconnect', 'stopAll'],
    ['shutdownForUpdateGate', 'shutdownForUpdateGate'],
    ['shutdownForQuit', 'shutdownForQuit'],
    ['shutdown', 'shutdown']
  ] as const)('uses delegated %s lifecycle with %s', async (operation, cleanup) => {
    const delegated = {
      pendingPermissions: () => [],
      subscribe: () => () => undefined,
      respondToPermission: async () => false,
      setPermissionProfile: async () => undefined,
      stopSession: async () => undefined,
      stopAll: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      shutdownForQuit: vi.fn(async () => undefined),
      shutdownForUpdateGate: vi.fn(async () => undefined),
      deleteSession: async () => undefined,
      deleteProject: async () => undefined
    }
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({ frameworkId: 'codex', sessionIds: ['session-1'], callbacks }).runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      delegated
    )

    await coordinator[operation]()

    expect(delegated[cleanup]).toHaveBeenCalledOnce()
    expect(delegated[cleanup === 'stopAll' ? 'shutdown' : 'stopAll']).not.toHaveBeenCalled()
  })

  it('fences only the active Conversation Turn and exposes a separate Subagent Stop scope', async () => {
    const prompt = createDeferred<unknown>()
    let rejectChildCancellation!: (error: Error) => void
    const childCancellation = new Promise<void>((_resolve, reject) => {
      rejectChildCancellation = reject
    })
    const cancelTurn = vi.fn(() => childCancellation)
    const stopActiveBranch = vi.fn(async () => undefined)
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const delegated = {
      pendingPermissions: vi.fn(() => []),
      subscribe: vi.fn(() => () => undefined),
      respondToPermission: vi.fn(async () => false),
      setPermissionProfile: vi.fn(async () => undefined),
      cancelTurn,
      stopActiveBranch,
      stopSession: vi.fn(async () => undefined),
      stopAll: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      shutdownForQuit: vi.fn(async () => undefined),
      shutdownForUpdateGate: vi.fn(async () => undefined),
      deleteSession: vi.fn(async () => undefined),
      deleteProject: vi.fn(async () => undefined)
    }
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => prompt.promise
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      delegated
    )
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const running = coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'Turn B',
      provenanceContext: { promptMessageId: 'turn-b-message' }
    })
    await Promise.resolve()

    const cancelling = coordinator.cancelPrompt({ sessionId: session.sessionId })
    await vi.waitFor(() => expect(created[0].cancelPrompt).toHaveBeenCalledOnce())
    expect(cancelTurn).toHaveBeenCalledWith('session-1', 'turn-b-message')
    expect(delegated.stopSession).not.toHaveBeenCalled()
    rejectChildCancellation(new Error('one child Stop failed'))
    await expect(cancelling).rejects.toThrow('one child Stop failed')
    await coordinator.cancelPrompt({ sessionId: session.sessionId, scope: 'subagents' })
    expect(stopActiveBranch).toHaveBeenCalledWith('session-1')
    prompt.resolve({ stopReason: 'cancelled' })
    await running
  })

  it('combines only the quit-blocking prompts reported by each runtime generation', async () => {
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          quitBlockingSessions: [{ projectId: 'project-1', sessionId: 'session-running' }]
        }).runtime
    )
    await coordinator.connect()

    expect(coordinator.getQuitBlockingPromptSessions()).toEqual([
      { projectId: 'project-1', sessionId: 'session-running' }
    ])
  })

  it.each([
    ['Claude Code', 'claude-code'],
    ['OpenCode', 'opencode'],
    ['Codex shared runtime', 'codex']
  ] as const)(
    'observes provider acceptance through %s without changing completion',
    async (_route, frameworkId) => {
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({ frameworkId, sessionIds: ['session-1'], callbacks })
        return created.runtime
      })
      const session = await coordinator.createSession()
      const onProviderPromptAccepted = vi.fn()
      const admittedProvenance = {
        promptMessageId: 'prompt-1',
        messageBranchId: 'branch-2',
        runtimeSegmentId: 'runtime-segment-2'
      }
      const onPromptAdmitted = vi.fn(async () => admittedProvenance)

      await coordinator.sendPromptObserved(
        { sessionId: session.sessionId, text: 'Research this.' },
        onProviderPromptAccepted,
        onPromptAdmitted
      )

      expect(onPromptAdmitted).toHaveBeenCalledOnce()
      expect(onProviderPromptAccepted).toHaveBeenCalledOnce()
      expect(onPromptAdmitted.mock.invocationCallOrder[0]).toBeLessThan(
        onProviderPromptAccepted.mock.invocationCallOrder[0]
      )
      expect(created.sendPrompt.mock.calls[0]?.[0].provenanceContext).toEqual(admittedProvenance)
    }
  )

  it.each([
    ['Claude Code', 'claude-code'],
    ['OpenCode', 'opencode'],
    ['Codex Responses', 'codex'],
    ['Codex bridge', 'codex']
  ] as const)(
    'acknowledges a %s user prompt at provider acceptance before turn completion',
    async (_route, frameworkId) => {
      const completion = createDeferred<unknown>()
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => completion.promise
        })
        return created.runtime
      })
      const session = await coordinator.createSession()

      await expect(
        coordinator.startPrompt({ sessionId: session.sessionId, text: 'Research this.' })
      ).resolves.toBeUndefined()

      expect(created.sendPrompt).toHaveBeenCalledOnce()
      expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(session.sessionId)

      completion.resolve({ stopReason: 'end_turn' })
      await vi.waitFor(() =>
        expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
      )
    }
  )

  it.each([
    ['Claude Code', 'claude-code'],
    ['OpenCode', 'opencode'],
    ['Codex Responses', 'codex'],
    ['Codex bridge', 'codex']
  ] as const)(
    'admits a %s follow-up startPrompt after cancel without waiting for the cancelled turn to settle',
    async (_route, frameworkId) => {
      const firstTurn = createDeferred<unknown>()
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => firstTurn.promise
        })
        return created.runtime
      })
      const session = await coordinator.createSession()

      await coordinator.startPrompt({
        sessionId: session.sessionId,
        text: 'live turn'
      })
      expect(created.sendPrompt).toHaveBeenCalledOnce()

      await coordinator.cancelPrompt({ sessionId: session.sessionId })

      await expect(
        coordinator.startPrompt({
          sessionId: session.sessionId,
          text: 'Send now follow-up'
        })
      ).resolves.toBeUndefined()
      expect(created.sendPrompt).toHaveBeenCalledTimes(2)

      firstTurn.resolve({ stopReason: 'cancelled' })
      await vi.waitFor(() =>
        expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
      )
    }
  )

  it.each([
    ['Claude Code', 'claude-code'],
    ['OpenCode', 'opencode'],
    ['Codex Responses', 'codex'],
    ['Codex bridge', 'codex']
  ] as const)(
    'admits a %s follow-up startPrompt after end_turn without waiting for post-stop work',
    async (_route, frameworkId) => {
      const postStop = createDeferred<void>()
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          holdAfterPromptEnded: () => postStop.promise
        })
        return created.runtime
      })
      const session = await coordinator.createSession()

      await coordinator.startPrompt({
        sessionId: session.sessionId,
        text: 'live turn'
      })
      await vi.waitFor(() =>
        expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
      )

      await expect(
        coordinator.startPrompt({
          sessionId: session.sessionId,
          text: 'queued follow-up'
        })
      ).resolves.toBeUndefined()
      expect(created.sendPrompt).toHaveBeenCalledTimes(2)

      postStop.resolve()
    }
  )

  it('acknowledges an ordinary composer send only after its provider dispatch callback', async () => {
    const completion = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        skipProviderPromptAccepted: true,
        prompt: () => completion.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    const request = withComposerSend(
      { sessionId: session.sessionId, text: 'Read this.' },
      {
        assertCallerCurrent: vi.fn()
      }
    )
    const acknowledged = vi.fn()
    const admission = coordinator.startPrompt(request).then(acknowledged)
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(session.sessionId)
    )
    expect(acknowledged).not.toHaveBeenCalled()
    composerSend(request)?.onDispatched?.()
    await admission
    expect(acknowledged).toHaveBeenCalledOnce()
    expect(created.sendPrompt).toHaveBeenCalledOnce()
    completion.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
    )
  })

  it('stops a waiting composer send before the root prompt lane opens', async () => {
    const release = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    coordinator.setPromptAdmissionGuard(() => release.promise)
    const request = withComposerSend(
      { sessionId: session.sessionId, text: 'Read this.' },
      {
        assertCallerCurrent: vi.fn()
      }
    )
    const result = expect(coordinator.startPrompt(request)).rejects.toMatchObject({
      name: 'AbortError'
    })
    await coordinator.cancelPrompt({ sessionId: session.sessionId })
    await result
    release.resolve()
    // A later normal send can use the lane after the cancelled operation unwinds.
    await coordinator.startPrompt({ sessionId: session.sessionId, text: 'New request' })
    expect(created.sendPrompt).toHaveBeenCalledOnce()
    expect(created.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'New request' }),
      expect.any(String)
    )
  })

  it('acknowledges a blocking provider prompt after local dispatch without waiting for output', async () => {
    const completion = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        skipProviderPromptAccepted: true,
        prompt: () => completion.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    const admission = coordinator.startPrompt({
      sessionId: session.sessionId,
      text: 'Wait for the blocking model response.'
    })
    const outcome = Promise.race([
      admission.then(
        () => 'acknowledged' as const,
        () => 'rejected' as const
      ),
      new Promise<'still-pending'>((resolve) => setImmediate(() => resolve('still-pending')))
    ])

    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())

    await expect(outcome).resolves.toBe('acknowledged')
    expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(session.sessionId)

    completion.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
    )
  })

  it('rejects an immediately failed runtime dispatch before acknowledging application admission', async () => {
    const failure = new Error('Active session disposed')
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          skipProviderPromptAccepted: true,
          beforePromptStart: () => Promise.reject(failure)
        }).runtime
    )
    const session = await coordinator.createSession()

    await expect(
      coordinator.startPrompt({ sessionId: session.sessionId, text: 'Research this.' })
    ).rejects.toBe(failure)
  })

  it('rejects a delayed runtime turn admission failure without acknowledging first', async () => {
    const promptStart = createDeferred<void>()
    const failure = new Error('Runtime Session turn is unknown or superseded')
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart: () => promptStart.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession()

    const admission = coordinator.startPrompt({
      sessionId: session.sessionId,
      text: 'Research this.'
    })
    const outcome = Promise.race([
      admission.then(
        () => 'acknowledged' as const,
        () => 'rejected' as const
      ),
      new Promise<'still-pending'>((resolve) => setImmediate(() => resolve('still-pending')))
    ])

    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())
    expect(await outcome).toBe('still-pending')

    promptStart.reject(failure)
    await expect(admission).rejects.toBe(failure)
  })

  it('rejects a startPrompt cancelled before its runtime turn starts', async () => {
    const promptStart = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart: () => promptStart.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession()

    const admission = coordinator.startPrompt({
      sessionId: session.sessionId,
      text: 'Research this.'
    })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())

    await coordinator.cancelPrompt({ sessionId: session.sessionId })
    await expect(admission).rejects.toThrow('cancelled before runtime turn admission')

    promptStart.resolve()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
    )
  })

  it('rejects a pending startPrompt when runtime teardown clears ownership', async () => {
    const promptStart = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart: () => promptStart.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    const admission = coordinator.startPrompt({
      sessionId: session.sessionId,
      text: 'Research this.'
    })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())

    await coordinator.disconnect()
    await expect(admission).rejects.toThrow('superseded before runtime turn admission')

    promptStart.resolve()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
    )
  })

  it('acknowledges startPrompt only for its exact session and attempt start', async () => {
    const promptStart = createDeferred<void>()
    let runtimeCallbacks!: AcpRuntimeCallbacks
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      runtimeCallbacks = callbacks
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart: () => promptStart.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession()

    const admission = coordinator.startPrompt({
      sessionId: session.sessionId,
      text: 'Research this.'
    })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())
    const attemptId = created.sendPrompt.mock.calls[0]?.[1]
    runtimeCallbacks.onPromptStarted?.('other-session', 'turn-unrelated-session', attemptId)
    runtimeCallbacks.onPromptStarted?.(session.sessionId, 'turn-unrelated-attempt', 'wrong-attempt')

    await expect(
      Promise.race([
        admission.then(() => 'acknowledged' as const),
        new Promise<'still-pending'>((resolve) => setImmediate(() => resolve('still-pending')))
      ])
    ).resolves.toBe('still-pending')

    promptStart.resolve()
    await expect(admission).resolves.toBeUndefined()
  })

  it('keeps application admission independent from a missing provider acceptance update', async () => {
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          skipProviderPromptAccepted: true
        }).runtime
    )
    const session = await coordinator.createSession()

    await expect(
      coordinator.startPrompt({ sessionId: session.sessionId, text: 'Research this.' })
    ).resolves.toBeUndefined()
  })

  it('does not report provider acceptance when dispatch fails before acceptance', async () => {
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          beforeProviderPromptAccepted: async () => {
            throw new Error('provider rejected before acceptance')
          }
        }).runtime
    )
    const session = await coordinator.createSession()
    const onProviderPromptAccepted = vi.fn()

    await expect(
      coordinator.sendPromptObserved(
        { sessionId: session.sessionId, text: 'Research this.' },
        onProviderPromptAccepted
      )
    ).rejects.toThrow('provider rejected before acceptance')

    expect(onProviderPromptAccepted).not.toHaveBeenCalled()
  })

  it('retains a sanitized app-visible Specialist handoff failure until session deletion', async () => {
    const forwardedEvents: AcpRuntimeEvent[] = []
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )
    const session = await coordinator.createSession()

    coordinator.publishHandoffFailure({
      sessionId: session.sessionId,
      targetName: 'New Specialist',
      generation: 3,
      failedPhase: 'continuation-startup'
    })

    expect(forwardedEvents).toEqual([
      expect.objectContaining({
        kind: 'error',
        level: 'error',
        sessionId: 'session-1',
        title: 'Specialist handoff failed',
        status: 'failed',
        handoffFailure: {
          targetName: 'New Specialist',
          generation: 3,
          failedPhase: 'continuation-startup',
          retryable: true
        }
      })
    ])
    expect(forwardedEvents[0].raw).toBeUndefined()
    expect(coordinator.getSnapshot().events).toContainEqual(forwardedEvents[0])

    await coordinator.deleteSession({ sessionId: session.sessionId })

    expect(coordinator.getSnapshot().events).not.toContainEqual(forwardedEvents[0])
  })

  it('recognizes a live session only under its owning project', async () => {
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        }).runtime
    )
    const session = await coordinator.createSession({ projectId: 'project-1' })

    expect(coordinator.hasLiveSession('project-1', session.sessionId)).toBe(true)
    expect(coordinator.hasLiveSession('project-2', session.sessionId)).toBe(false)
    expect(coordinator.liveSessionProjectId(session.sessionId)).toBe('project-1')

    await coordinator.deleteSession({ sessionId: session.sessionId })
    expect(coordinator.hasLiveSession('project-1', session.sessionId)).toBe(false)
    expect(coordinator.liveSessionProjectId(session.sessionId)).toBeUndefined()
  })

  it('forwards switchSpecialist to the owning runtime and returns its contextReset flag', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()

    const result = await coordinator.switchSpecialist(session.sessionId, 'sp-b')

    expect(created[0].switchSpecialist).toHaveBeenCalledWith(session.sessionId, 'sp-b')
    expect(result).toEqual({ contextReset: false })
  })

  it('leaves cold Specialist bindings for durable resume without allocating the default runtime', async () => {
    const createRuntime = vi.fn(
      (callbacks: AcpRuntimeCallbacks) =>
        createFakeRuntime({ frameworkId: 'claude-code', sessionIds: [], callbacks }).runtime
    )
    const coordinator = new AcpRuntimeCoordinator(createRuntime)
    createRuntime.mockClear()
    await expect(coordinator.switchSpecialist('cold-session', 'specialist')).resolves.toEqual({
      contextReset: false
    })
    expect(createRuntime).not.toHaveBeenCalled()
  })

  it('retains unattended policy only for continuations of the same originating user prompt', async () => {
    let fake!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      fake = createFakeRuntime({ frameworkId: 'claude-code', sessionIds: ['session-1'], callbacks })
      return fake.runtime
    })
    const { sessionId } = await coordinator.createSession()
    await coordinator.sendPrompt({
      sessionId,
      text: 'Unattended',
      permissionPrompts: 'none',
      provenanceContext: {
        promptMessageId: 'original',
        agentFrameId: 'frame',
        messageBranchId: 'branch',
        runtimeSegmentId: 'segment'
      }
    })
    await coordinator.sendAppContinuation({
      sessionId,
      text: 'Collect child results',
      provenanceContext: { promptMessageId: 'original' }
    })
    expect(fake.sendAppContinuation.mock.calls.at(-1)?.[0]).toMatchObject({
      permissionPrompts: 'none',
      provenanceContext: {
        promptMessageId: 'original',
        agentFrameId: 'frame',
        messageBranchId: 'branch',
        runtimeSegmentId: 'segment'
      }
    })
    await coordinator.sendAppContinuation({
      sessionId,
      text: 'Child follow-up',
      provenanceContext: { promptMessageId: 'child' }
    })
    await coordinator.continueApprovedHandoff(sessionId, 'Continue the original task')
    expect(fake.sendAppContinuation.mock.calls.at(-1)?.[0]).toMatchObject({
      permissionPrompts: 'none',
      provenanceContext: { promptMessageId: 'original' }
    })
    await coordinator.sendAppContinuation({
      sessionId,
      text: 'Other branch',
      provenanceContext: { promptMessageId: 'other' }
    })
    expect(fake.sendAppContinuation.mock.calls.at(-1)?.[0].permissionPrompts).toBeUndefined()
    expect(
      fake.sendAppContinuation.mock.calls.at(-1)?.[0].provenanceContext?.agentFrameId
    ).toBeUndefined()
    await coordinator.sendPrompt({
      sessionId,
      text: 'Interactive',
      provenanceContext: { promptMessageId: 'next' }
    })
    expect(fake.sendPrompt.mock.calls.at(-1)?.[0].permissionPrompts).toBeUndefined()
    await coordinator.sendAppContinuation({
      sessionId,
      text: 'Next continuation',
      provenanceContext: { promptMessageId: 'next' }
    })
    expect(fake.sendAppContinuation.mock.calls.at(-1)?.[0].permissionPrompts).toBeUndefined()
  })

  it('preserves originating policy after startContinuation and an approved handoff', async () => {
    let fake!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      fake = createFakeRuntime({ frameworkId: 'claude-code', sessionIds: ['session-1'], callbacks })
      return fake.runtime
    })
    const { sessionId } = await coordinator.createSession()
    await coordinator.sendPrompt({
      sessionId,
      text: 'Unattended',
      permissionPrompts: 'none',
      provenanceContext: { promptMessageId: 'original' }
    })

    await coordinator.startContinuation({ sessionId, text: 'App continuation' })
    await coordinator.continueApprovedHandoff(sessionId, 'Continue original task')

    expect(fake.sendAppContinuation.mock.calls.at(-1)?.[0]).toMatchObject({
      permissionPrompts: 'none',
      provenanceContext: { promptMessageId: 'original' }
    })
  })

  it('routes app-owned continuations through the dedicated runtime operation', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()
    const request = {
      sessionId: session.sessionId,
      text: 'internal continuation',
      provenanceContext: { promptMessageId: 'origin-message-1' }
    }

    await coordinator.sendAppContinuation(request)

    expect(created[0].sendAppContinuation).toHaveBeenCalledWith(request, 'prompt-attempt-1')
    expect(created[0].sendPrompt).not.toHaveBeenCalled()
  })

  it('preserves a scheduled begin rejection after the write fence inside the dispatch guard', async () => {
    const rejected = new SessionPromptAdmissionError('Session became busy')
    const fence = vi.fn(async () => undefined)
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const { runtime } = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      vi.mocked(runtime.sendApplicationPrompt).mockImplementation(
        async (_request, _attribution, options) => {
          await options?.beforeSessionWrite?.()
          throw rejected
        }
      )
      return runtime
    })
    const session = await coordinator.createSession()
    coordinator.setPromptDispatchAdmissionGuard((_sessionId, dispatch) => dispatch())
    await expect(
      coordinator.sendApplicationPrompt(
        { sessionId: session.sessionId, text: 'Check progress' },
        {
          kind: 'application',
          feature: 'schedule',
          purpose: 'scheduled-wake',
          scheduleId: 'job',
          occurrenceId: 'slot',
          scheduledAt: 1
        },
        { beforeSessionWrite: fence }
      )
    ).rejects.toBe(rejected)
    expect(fence).toHaveBeenCalledOnce()
  })

  it('classifies a continuation dispatch-guard rejection as proven pre-acceptance', async () => {
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    coordinator.setPromptDispatchAdmissionGuard(async () => {
      throw new Error('dispatch admission unavailable')
    })
    const onProviderPromptAccepted = vi.fn()

    await expect(
      coordinator.sendAppContinuationObserved(
        { sessionId: session.sessionId, text: 'retry safely' },
        onProviderPromptAccepted
      )
    ).rejects.toMatchObject({
      name: 'DelegateMessagePreAcceptanceError',
      message: 'dispatch admission unavailable'
    })
    expect(created.sendAppContinuation).not.toHaveBeenCalled()
    expect(onProviderPromptAccepted).not.toHaveBeenCalled()
  })

  it('reports completed user and application-owned root turns to delegated settlement watching', async () => {
    const rootTurnEnded = vi.fn(async () => undefined)
    const rootExecutionStarted = vi.fn()
    let settlementLease = 0
    const rootTurnStarted = vi.fn(async () => `settlement-lease-${++settlementLease}`)
    const delegatedWork: RootDelegatedWorkControl = {
      pendingPermissions: () => [],
      subscribe: () => () => undefined,
      respondToPermission: async () => false,
      setPermissionProfile: async () => undefined,
      stopSession: async () => undefined,
      stopAll: async () => undefined,
      shutdown: async () => undefined,
      shutdownForQuit: async () => undefined,
      shutdownForUpdateGate: async () => undefined,
      deleteSession: async () => undefined,
      deleteProject: async () => undefined,
      rootExecutionStarted,
      rootTurnStarted,
      rootTurnEnded
    }
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks
        }).runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      delegatedWork
    )
    const session = await coordinator.createSession()

    await coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'delegate in the background',
      provenanceContext: { promptMessageId: 'root-prompt' }
    })
    await coordinator.sendAppContinuation({
      sessionId: session.sessionId,
      text: 'application follow-up',
      provenanceContext: { promptMessageId: 'root-prompt' }
    })
    await coordinator.sendApplicationPrompt(
      {
        sessionId: session.sessionId,
        text: 'review correction',
        provenanceContext: { promptMessageId: 'review-prompt' }
      },
      {
        kind: 'application',
        feature: 'reviewer',
        purpose: 'correction',
        causeReviewId: 'review-1'
      }
    )

    expect(rootTurnEnded).toHaveBeenCalledTimes(3)
    expect(rootTurnEnded).toHaveBeenNthCalledWith(1, {
      sessionId: session.sessionId,
      originatingPromptId: 'root-prompt',
      clean: true,
      leaseId: 'settlement-lease-1'
    })
    expect(rootTurnEnded).toHaveBeenNthCalledWith(2, {
      sessionId: session.sessionId,
      originatingPromptId: 'root-prompt',
      clean: true,
      leaseId: 'settlement-lease-2'
    })
    expect(rootTurnEnded).toHaveBeenNthCalledWith(3, {
      sessionId: session.sessionId,
      originatingPromptId: 'review-prompt',
      clean: true,
      leaseId: 'settlement-lease-3'
    })
    expect(rootTurnStarted).toHaveBeenCalledTimes(3)
    expect(rootExecutionStarted).toHaveBeenCalledTimes(3)
    expect(rootExecutionStarted.mock.calls[0].slice(0, 2)).toEqual([
      session.sessionId,
      'root-prompt'
    ])
    expect(rootExecutionStarted.mock.calls[1].slice(0, 2)).toEqual([
      session.sessionId,
      'root-prompt'
    ])
    expect(new Set(rootExecutionStarted.mock.calls.map((call) => call[2])).size).toBe(3)
  })

  it.each(['cancel', 'handoff', 'delete'] as const)(
    'does not dispatch a root turn superseded by %s while its settlement baseline loads',
    async (supersede) => {
      const settlementStart = createDeferred<string | undefined>()
      const rootTurnStarted = vi.fn(async () => settlementStart.promise)
      const rootTurnEnded = vi.fn(async () => undefined)
      const delegatedWork: RootDelegatedWorkControl = {
        pendingPermissions: () => [],
        subscribe: () => () => undefined,
        respondToPermission: async () => false,
        setPermissionProfile: async () => undefined,
        stopSession: async () => undefined,
        stopAll: async () => undefined,
        shutdown: async () => undefined,
        shutdownForQuit: async () => undefined,
        shutdownForUpdateGate: async () => undefined,
        deleteSession: async () => undefined,
        deleteProject: async () => undefined,
        rootTurnStarted,
        rootTurnEnded
      }
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) => {
          created = createFakeRuntime({
            frameworkId: 'codex',
            sessionIds: ['session-1'],
            callbacks
          })
          return created.runtime
        },
        {},
        '',
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        delegatedWork
      )
      const session = await coordinator.createSession()
      const prompt = coordinator.sendPrompt({
        sessionId: session.sessionId,
        text: 'do not revive this prompt',
        provenanceContext: { promptMessageId: 'superseded-root-prompt' }
      })
      await vi.waitFor(() => expect(rootTurnStarted).toHaveBeenCalledOnce())

      if (supersede === 'cancel') {
        await coordinator.cancelPrompt({ sessionId: session.sessionId })
      } else if (supersede === 'handoff') {
        await coordinator.stopPromptForHandoff(session.sessionId)
      } else {
        await coordinator.deleteSession({ sessionId: session.sessionId })
      }
      await coordinator.waitForSessionInteractionRelease(session.sessionId)
      settlementStart.resolve('settlement-lease-1')

      await expect(prompt).rejects.toThrow('superseded before provider dispatch')
      expect(created.sendPrompt).not.toHaveBeenCalled()
      expect(rootTurnEnded).toHaveBeenCalledOnce()
      expect(rootTurnEnded).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        originatingPromptId: 'superseded-root-prompt',
        clean: false,
        leaseId: 'settlement-lease-1'
      })
      if (supersede === 'delete') {
        expect(retainedSessionCancellationKeys(coordinator)).not.toContain(session.sessionId)
      }
    }
  )

  it('acknowledges prompt ownership release only after the owning runtime publishes drain', async () => {
    const promptResult = createDeferred<{ stopReason: 'end_turn' }>()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => promptResult.promise
        }).runtime
    )
    const session = await coordinator.createSession()
    const prompt = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'original task' })
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(session.sessionId)
    )
    let released = false
    const ownershipRelease = coordinator
      .waitForPromptOwnershipRelease(session.sessionId)
      .then(() => {
        released = true
      })
    await Promise.resolve()
    expect(released).toBe(false)

    promptResult.resolve({ stopReason: 'end_turn' })
    await prompt
    await ownershipRelease
    expect(released).toBe(true)
  })

  it('keeps the active original prompt available until its runtime releases ownership', async () => {
    const releasePrompt = createDeferred()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          prompt: async () => releasePrompt.promise
        }).runtime
    )
    const session = await coordinator.createSession()
    const original = { sessionId: session.sessionId, text: 'analyse these samples' }
    const send = { assertCallerCurrent: vi.fn(), assertAttemptCurrent: vi.fn() }
    const request = withComposerSend(original, send)
    const pending = coordinator.sendPrompt(request)
    const captured = await vi.waitUntil(() =>
      coordinator.capturePromptForHandoff(session.sessionId)
    )

    expect(composerSend(captured.prompt)).toBeUndefined()
    expect(composerSend(request)).toBe(send)
    expect(captured).toMatchObject({
      prompt: expect.objectContaining(original),
      originatingTurnToken: 'turn-1'
    })
    releasePrompt.resolve()
    await pending
    expect(coordinator.capturePromptForHandoff(session.sessionId)).toBeUndefined()
  })

  it('reports continuation startup only after the provider accepts it', async () => {
    const acceptProviderPrompt = createDeferred()
    const onProviderPromptAccepted = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          beforeProviderPromptAccepted: async () => acceptProviderPrompt.promise
        }).runtime,
      { onProviderPromptAccepted }
    )
    const session = await coordinator.createSession()
    let started = false
    const starting = coordinator
      .startContinuation({ sessionId: session.sessionId, text: 'continue original task' })
      .then(() => {
        started = true
      })
    await Promise.resolve()
    expect(started).toBe(false)
    acceptProviderPrompt.resolve()
    await starting
    expect(started).toBe(true)
    expect(onProviderPromptAccepted).toHaveBeenCalledWith(
      session.sessionId,
      expect.stringMatching(/^prompt-attempt-/)
    )
  })

  it('routes native compaction to the session owner and publishes only owned capabilities', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()
    created[0].emitState({ nativeContextCompactionSessionIds: [session.sessionId, 'unowned'] })

    expect(coordinator.getSnapshot().nativeContextCompactionSessionIds).toEqual([session.sessionId])
    await coordinator.compactSession({ sessionId: session.sessionId })

    expect(created[0].compactSession).toHaveBeenCalledWith({ sessionId: session.sessionId })
  })

  it('does not run lifecycle requests after disconnect supersedes initialization', async () => {
    const initialization = createDeferred()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      initialization.promise
    )

    const pending = Promise.allSettled([
      coordinator.connect(),
      coordinator.createSession(),
      coordinator.resumeSession({ sessionId: 'session-1', cwd: '/workspace' }),
      coordinator.resetSessionContext({ sessionId: 'session-1', cwd: '/workspace' })
    ])
    await coordinator.disconnect()
    initialization.resolve()

    const outcomes = await pending
    expect(outcomes).toHaveLength(4)
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') throw new Error('Expected request to be superseded')
      expect(outcome.reason).toEqual(
        expect.objectContaining({ message: expect.stringMatching(/superseded/i) })
      )
    }
    expect(created[0].connect).not.toHaveBeenCalled()
    expect(created[0].createSession).not.toHaveBeenCalled()
    expect(created[0].resumeSession).not.toHaveBeenCalled()
    expect(created[0].resetSessionContext).not.toHaveBeenCalled()
  })

  it('does not connect after shutdown supersedes initialization', async () => {
    const initialization = createDeferred()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onDisconnected = vi.fn()
    const onAllSessionsCancellationRequested = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      initialization.promise,
      onDisconnected,
      undefined,
      { onAllSessionsCancellationRequested }
    )

    const connecting = coordinator.connect()
    coordinator.shutdown()
    initialization.resolve()

    await expect(connecting).rejects.toThrow(/superseded/i)
    expect(created[0].connect).not.toHaveBeenCalled()
    expect(vi.mocked(created[0].runtime.shutdown)).toHaveBeenCalledOnce()
    expect(onAllSessionsCancellationRequested).toHaveBeenCalledOnce()
    expect(onAllSessionsCancellationRequested.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(created[0].runtime.shutdown).mock.invocationCallOrder[0]
    )
    expect(vi.mocked(created[0].runtime.shutdown).mock.invocationCallOrder[0]).toBeLessThan(
      onDisconnected.mock.invocationCallOrder[0]
    )
  })

  it('shares one conversation permission store across runtime generations', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const stores: unknown[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks, permissionGrantStore) => {
      stores.push(permissionGrantStore)
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks,
        permissionGrantStore
      })
      created.push(fake)
      return fake.runtime
    })

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()

    expect(stores).toHaveLength(2)
    expect(stores[1]).toBe(stores[0])
  })

  it('forwards a real runtime prompt start to the session turn lifecycle', async () => {
    const onSessionTurnStarted = vi.fn()
    const onSessionTurnEnded = vi.fn()
    const onSkillImportAttachmentEligible = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          eligibleAttachmentUri: 'file:///current.skill'
        }).runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      { onSessionTurnStarted, onSessionTurnEnded, onSkillImportAttachmentEligible }
    )

    const session = await coordinator.createSession({ cwd: '/workspace' })
    await coordinator.sendPrompt({ sessionId: session.sessionId, text: 'import this Skill' })

    expect(onSessionTurnStarted).toHaveBeenCalledOnce()
    expect(onSessionTurnStarted).toHaveBeenCalledWith('session-1', 'turn-1')
    expect(onSessionTurnEnded).toHaveBeenCalledOnce()
    expect(onSessionTurnEnded).toHaveBeenCalledWith('session-1', 'turn-1')
    expect(onSkillImportAttachmentEligible).toHaveBeenCalledWith(
      'session-1',
      'turn-1',
      'file:///current.skill'
    )
  })

  it('does not reactivate a prompt attempt cancelled before its runtime turn starts', async () => {
    const firstPromptStart = createDeferred<void>()
    let promptAttempt = 0
    const onSessionTurnStarted = vi.fn()
    const onSessionCancellationRequested = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          beforePromptStart: () =>
            promptAttempt++ === 0 ? firstPromptStart.promise : Promise.resolve()
        }).runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      { onSessionTurnStarted, onSessionCancellationRequested }
    )

    const session = await coordinator.createSession({ cwd: '/workspace' })
    const cancelledBeforeStart = coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'first turn'
    })
    await vi.waitFor(() => expect(promptAttempt).toBe(1))
    await coordinator.cancelPrompt({ sessionId: session.sessionId })
    firstPromptStart.resolve()
    await cancelledBeforeStart

    expect(onSessionCancellationRequested).toHaveBeenCalledWith('session-1')
    expect(onSessionTurnStarted).not.toHaveBeenCalled()

    await coordinator.sendPrompt({ sessionId: session.sessionId, text: 'next turn' })
    expect(onSessionTurnStarted).toHaveBeenCalledOnce()
    expect(onSessionTurnStarted).toHaveBeenCalledWith('session-1', 'turn-2')
  })

  it('acknowledges prompt ownership release only after the owning prompt promise settles', async () => {
    const prompt = createDeferred<unknown>()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => prompt.promise
        }).runtime
    )
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const running = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'handoff' })
    await Promise.resolve()

    let released = false
    const release = coordinator
      .waitForSessionInteractionRelease(session.sessionId)
      .then(() => (released = true))
    await Promise.resolve()
    expect(released).toBe(false)

    prompt.resolve({ stopReason: 'cancelled' })
    await running
    await release
    expect(released).toBe(true)
  })

  it('waits for the active turn before disabling Literature context', async () => {
    const prompt = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks,
        prompt: () => prompt.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ projectId: 'project-1' })
    const running = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'read' })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())

    const disabling = coordinator.disableLiteratureContext(session.sessionId)
    await Promise.resolve()
    expect(created.disableLiteratureContext).not.toHaveBeenCalled()

    prompt.resolve({ stopReason: 'end_turn' })
    await running
    await disabling
    expect(created.disableLiteratureContext).toHaveBeenCalledWith(session.sessionId)
  })

  it('cancels active prompts and waits for their terminal responses before quit teardown', async () => {
    const prompt = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks,
        prompt: () => prompt.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const running = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'keep usage' })
    await Promise.resolve()

    let prepared = false
    const preparing = coordinator.prepareForQuit(1_000).then(() => {
      prepared = true
    })
    await Promise.resolve()

    expect(created.cancelPrompt).toHaveBeenCalledWith({ sessionId: 'session-1' })
    expect(prepared).toBe(false)

    prompt.resolve({ stopReason: 'cancelled' })
    await running
    await preparing
    expect(prepared).toBe(true)
  })

  it('preserves a durable permission wait during quit preparation', async () => {
    const prompt = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks,
        prompt: () => prompt.promise,
        activePromptSessions: [{ projectId: 'project-1', sessionId: 'session-1' }],
        quitBlockingSessions: []
      })
      return created.runtime
    })
    const session = await coordinator.createSession({
      cwd: '/workspace',
      projectId: 'project-1'
    })
    const running = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'wait for me' })
    await Promise.resolve()

    await expect(coordinator.prepareForQuit(1_000)).resolves.toBe('completed')
    expect(created.cancelPrompt).not.toHaveBeenCalled()

    await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
    prompt.reject(new Error('provider connection closed during quit'))
    await expect(running).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('preserves an unexpected durable prompt failure before provider quit teardown', async () => {
    const prompt = createDeferred<unknown>()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => prompt.promise,
          activePromptSessions: [{ projectId: 'project-1', sessionId: 'session-1' }],
          quitBlockingSessions: []
        }).runtime
    )
    const session = await coordinator.createSession({
      cwd: '/workspace',
      projectId: 'project-1'
    })
    const running = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'wait for me' })
    await Promise.resolve()

    await expect(coordinator.prepareForQuit(1_000)).resolves.toBe('completed')
    prompt.reject(new Error('unexpected persistence failure'))

    await expect(running).rejects.toThrow('unexpected persistence failure')
  })

  it('bounds quit preparation when an agent never returns a terminal response', async () => {
    const prompt = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        prompt: () => prompt.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const running = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'never stops' })
    await Promise.resolve()

    await expect(coordinator.prepareForQuit(0)).resolves.toBe('timeout')
    expect(created.cancelPrompt).toHaveBeenCalledWith({ sessionId: 'session-1' })

    prompt.resolve({ stopReason: 'cancelled' })
    await running
  })

  it('closes user, continuation, and reviewer prompt admission before the quit snapshot', async () => {
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })

    await expect(coordinator.prepareForQuit()).resolves.toBe('completed')

    await expect(
      coordinator.sendPrompt({ sessionId: session.sessionId, text: 'late user turn' })
    ).rejects.toThrow(/quitting/i)
    await expect(
      coordinator.sendAppContinuation({
        sessionId: session.sessionId,
        text: 'late app continuation'
      })
    ).rejects.toThrow(/quitting/i)
    await expect(
      coordinator.startContinuation({
        sessionId: session.sessionId,
        text: 'late accepted continuation'
      })
    ).rejects.toThrow(/quitting/i)
    await expect(
      coordinator.withActivity({}, (runtime) =>
        runtime.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
      )
    ).rejects.toThrow(/quitting/i)
    await expect(
      coordinator.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
    ).rejects.toThrow(/quitting/i)
    await expect(coordinator.compactSession({ sessionId: session.sessionId })).rejects.toThrow(
      /quitting/i
    )

    expect(created.sendPrompt).not.toHaveBeenCalled()
    expect(created.sendAppContinuation).not.toHaveBeenCalled()
    expect(vi.mocked(created.runtime.buildReviewerSession)).not.toHaveBeenCalled()
    expect(created.compactSession).not.toHaveBeenCalled()
  })

  it('releasing an older update hold cannot reopen newer quit preparation', async () => {
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({ frameworkId: 'claude-code', sessionIds: ['session-1'], callbacks })
          .runtime
    )
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const releaseUpdate = coordinator.holdUpdateAdmission()
    await coordinator.prepareForQuit()
    releaseUpdate()
    await expect(
      coordinator.sendPrompt({ sessionId: session.sessionId, text: 'late work' })
    ).rejects.toThrow(/quitting/i)
    coordinator.abortQuitPreparation()
    await expect(
      coordinator.sendPrompt({ sessionId: session.sessionId, text: 'new work' })
    ).resolves.toBeDefined()
  })

  it('reopens prompt admission when quit preparation is aborted', async () => {
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })

    await expect(coordinator.prepareForQuit()).resolves.toBe('completed')
    coordinator.abortQuitPreparation()

    await expect(
      coordinator.sendPrompt({ sessionId: session.sessionId, text: 'retry after failed quit' })
    ).resolves.toBeDefined()
    expect(created.sendPrompt).toHaveBeenCalledOnce()
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'admits an upward message without reversing the root and Project lock order for %s',
    async (frameworkId) => {
      let created!: ReturnType<typeof createFakeRuntime>
      const userFinished = createDeferred<unknown>()
      const parentFinished = createDeferred<unknown>()
      const parentAtProvider = createDeferred()
      const allowParentAcceptance = createDeferred()
      let promptIndex = 0
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          beforeProviderPromptAccepted: async () => {
            if (promptIndex === 2) {
              parentAtProvider.resolve()
              await allowParentAcceptance.promise
            }
          },
          prompt: () => (promptIndex++ === 0 ? userFinished.promise : parentFinished.promise)
        })
        return created.runtime
      })
      const session = await coordinator.createSession({ cwd: '/workspace', projectId: 'project-1' })
      const archive = new ArchiveCoordinator(
        { get: vi.fn(), updateArchive: vi.fn() },
        {
          sessionProjectId: async () => 'project-1',
          assertProjectArchivable: vi.fn(),
          assertSessionAvailable: vi.fn(),
          updateArchive: vi.fn()
        },
        {
          isSessionBusy: () => false,
          isProjectBusy: () => false,
          liveSessionProjectId: () => 'project-1'
        }
      )
      const userAtDispatch = createDeferred()
      const allowUserDispatch = createDeferred()
      coordinator.setPromptDispatchAdmissionGuard(async (sessionId, dispatch) => {
        userAtDispatch.resolve()
        await allowUserDispatch.promise
        return archive.withSessionDeletionAdmissionById(sessionId, dispatch)
      })
      const user = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'concurrent user' })
      await userAtDispatch.promise
      const parentAtProject = createDeferred()
      const parentQueued = createDeferred()
      const upward = coordinator.startContinuationWhenDispatchAdmitted(
        { sessionId: session.sessionId, text: 'upward message' },
        async () => undefined,
        'message-1',
        () => parentQueued.resolve(),
        (operation) =>
          archive.withProjectDeletionAdmission('project-1', async () => {
            parentAtProject.resolve()
            await operation()
          })
      )
      await parentQueued.promise
      allowUserDispatch.resolve()
      await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())
      userFinished.resolve({ stopReason: 'end_turn' })
      await user
      await parentAtProject.promise
      await parentAtProvider.promise
      const nextProjectOperation = vi.fn(async () => 'available')
      const projectAvailable = archive.withProjectDeletionAdmission(
        'project-1',
        nextProjectOperation
      )
      await Promise.resolve()
      expect(nextProjectOperation).not.toHaveBeenCalled()
      allowParentAcceptance.resolve()
      await expect(upward).resolves.toBe('provider_prompt_accepted')
      // Acceptance releases the Project gate even while the provider turn is still running.
      await expect(projectAvailable).resolves.toBe('available')
      const laterUser = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'later user' })
      await Promise.resolve()
      expect(created.sendPrompt).toHaveBeenCalledOnce()
      parentFinished.resolve({ stopReason: 'end_turn' })
      await laterUser
      expect(created.sendPrompt).toHaveBeenCalledTimes(2)
    }
  )

  it.each(['admission', 'validation', 'provider'] as const)(
    'releases parent-message deletion admission after a %s failure',
    async (failurePhase) => {
      const failure = new Error('parent delivery failed')
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) =>
          createFakeRuntime({
            frameworkId: 'opencode',
            sessionIds: ['session-1'],
            callbacks,
            beforeProviderPromptAccepted: async () => {
              if (failurePhase === 'provider') throw failure
            }
          }).runtime
      )
      const session = await coordinator.createSession({ cwd: '/workspace' })
      let held = false
      const released = createDeferred()
      const upward = coordinator.startContinuationWhenDispatchAdmitted(
        { sessionId: session.sessionId, text: 'upward message' },
        async () => {
          expect(held).toBe(true)
          if (failurePhase === 'validation') throw failure
        },
        'message-1',
        undefined,
        async (operation) => {
          held = true
          try {
            if (failurePhase === 'admission') throw failure
            await operation()
          } finally {
            held = false
            released.resolve()
          }
        }
      )
      await expect(upward).rejects.toThrow('parent delivery failed')
      await released.promise
      expect(held).toBe(false)
    }
  )

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'keeps %s busy while an upward continuation validates between provider turns',
    async (frameworkId) => {
      const firstTurn = createDeferred<unknown>()
      const validation = createDeferred()
      const states: AcpStateUpdate[] = []
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) => {
          created = createFakeRuntime({
            frameworkId,
            sessionIds: ['session-1'],
            callbacks,
            prompt: vi
              .fn()
              .mockImplementationOnce(() => firstTurn.promise)
              .mockResolvedValue({ stopReason: 'end_turn' })
          })
          return created.runtime
        },
        { onStateChanged: (state) => states.push(state) }
      )
      const session = await coordinator.createSession({ cwd: '/workspace' })
      const user = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'user' })
      await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())
      const validate = vi.fn(() => validation.promise)
      const upward = coordinator.startContinuationWhen(
        { sessionId: session.sessionId, text: 'child message' },
        validate
      )
      states.length = 0
      firstTurn.resolve({ stopReason: 'end_turn' })
      await user
      await vi.waitFor(() => expect(validate).toHaveBeenCalledOnce())
      try {
        expect(created.sendAppContinuation).not.toHaveBeenCalled()
        expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(session.sessionId)
        expect(
          states.every((state) => state.promptInFlightSessionIds.includes(session.sessionId))
        ).toBe(true)
      } finally {
        validation.resolve()
        await upward
      }
      await vi.waitFor(() =>
        expect(states.at(-1)?.promptInFlightSessionIds).not.toContain(session.sessionId)
      )
    }
  )

  it.each(['delete', 'disconnect', 'shutdown'] as const)(
    'removes pending admission from visible busy state after %s',
    async (teardown) => {
      const validation = createDeferred()
      const states: AcpStateUpdate[] = []
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) =>
          createFakeRuntime({ frameworkId: 'codex', sessionIds: ['session-1'], callbacks }).runtime,
        { onStateChanged: (state) => states.push(state), onEvent: vi.fn() }
      )
      const session = await coordinator.createSession({ cwd: '/workspace' })
      const upward = coordinator.startContinuationWhen(
        { sessionId: session.sessionId, text: 'pending child message' },
        () => validation.promise
      )
      const settled = upward.catch((error: unknown) => error)
      expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(session.sessionId)
      try {
        if (teardown === 'delete') await coordinator.deleteSession({ sessionId: session.sessionId })
        else if (teardown === 'disconnect') await coordinator.disconnect()
        else coordinator.shutdown()
        expect(coordinator.getSnapshot().sessionIds).not.toContain(session.sessionId)
        expect(coordinator.getSnapshot().promptInFlightSessionIds).not.toContain(session.sessionId)
        expect(states.at(-1)?.promptInFlightSessionIds).not.toContain(session.sessionId)
        expect(states.at(-1)?.promptInFlight).toBe(false)
      } finally {
        validation.reject(new DelegateMessageParkedError('session was removed'))
        await settled
      }
    }
  )

  it.each(['disconnect', 'shutdown'] as const)(
    'allows a resumed Session to send after %s cancels its queued admission',
    async (teardown) => {
      const firstTurn = createDeferred<unknown>()
      const validation = createDeferred()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'codex',
          sessionIds: ['session-1'],
          callbacks,
          prompt: vi
            .fn()
            .mockImplementationOnce(() => firstTurn.promise)
            .mockResolvedValue({
              stopReason: 'end_turn'
            })
        })
        created.push(fake)
        return fake.runtime
      })
      const session = await coordinator.createSession()
      const firstPrompt = coordinator.sendPrompt({
        sessionId: session.sessionId,
        text: 'active user message'
      })
      await vi.waitFor(() => expect(created.at(-1)?.sendPrompt).toHaveBeenCalledOnce())
      const upward = coordinator.startContinuationWhen(
        { sessionId: session.sessionId, text: 'stale child message' },
        () => validation.promise
      )
      const settled = upward.catch(() => undefined)
      if (teardown === 'disconnect') await coordinator.disconnect().catch(() => undefined)
      else {
        try {
          coordinator.shutdown()
        } catch {
          // The active prompt is intentionally interrupted by teardown.
        }
      }
      firstTurn.resolve({ stopReason: 'end_turn' })
      await firstPrompt.catch(() => undefined)
      await settled
      await coordinator.resumeSession({ sessionId: session.sessionId, cwd: '/workspace' })
      const prompt = coordinator.sendPrompt({
        sessionId: session.sessionId,
        text: 'new user message'
      })
      await prompt
      expect(created.at(-1)?.sendPrompt).toHaveBeenCalledTimes(2)
      validation.resolve()
    }
  )

  it('does not dispatch a continuation when teardown races after validation', async () => {
    const dispatchGate = createDeferred<void>()
    const guardEntered = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
      guardEntered.resolve()
      await dispatchGate.promise
      return dispatch()
    })
    const continuation = coordinator.startContinuationWhen(
      { sessionId: session.sessionId, text: 'validated child message' },
      async () => undefined
    )
    await guardEntered.promise

    await coordinator.disconnect()
    await expect(continuation).rejects.toThrow('superseded before provider dispatch')
    dispatchGate.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    expect(created.sendAppContinuation).not.toHaveBeenCalled()
  })

  it('retains the root lease until a started provider dispatch settles', async () => {
    const providerStarted = createDeferred<void>()
    const firstTurn = createDeferred<unknown>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        prompt: vi.fn(async () => {
          providerStarted.resolve()
          return firstTurn.promise
        })
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()
    const first = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'first prompt' })
    const firstSettled = first.catch(() => undefined)
    await providerStarted.promise

    await coordinator.disconnect().catch(() => undefined)
    await coordinator.resumeSession({ sessionId: session.sessionId, cwd: '/workspace' })
    const next = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'next prompt' })
    await Promise.resolve()
    expect(created[0].sendPrompt).toHaveBeenCalledOnce()
    expect(created.at(-1)?.sendPrompt).not.toHaveBeenCalled()

    firstTurn.resolve({ stopReason: 'end_turn' })
    await firstSettled
    await next
    expect(created.at(-1)?.sendPrompt).toHaveBeenCalledOnce()
  })

  it('does not dispatch an activity prompt when teardown races its admission guard', async () => {
    const guardGate = createDeferred<void>()
    const guardEntered = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    coordinator.setPromptAdmissionGuard(async () => {
      guardEntered.resolve()
      await guardGate.promise
    })
    const prompt = coordinator.withActivity(
      { session: { sessionId: session.sessionId, cwd: '/workspace' } },
      (runtime) =>
        runtime.sendPrompt({ sessionId: session.sessionId, text: 'stale activity prompt' })
    )
    await guardEntered.promise

    await coordinator.disconnect()
    await expect(prompt).rejects.toThrow('superseded before provider dispatch')
    guardGate.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    expect(created.sendPrompt).not.toHaveBeenCalled()
  })

  it('cancels queued root admissions before update-gate shutdown', async () => {
    const validation = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession()
    const continuation = coordinator.startContinuationWhen(
      { sessionId: session.sessionId, text: 'stale update-gate prompt' },
      () => validation.promise
    )
    const settled = continuation.catch(() => undefined)

    await coordinator.shutdownForUpdateGate()
    validation.resolve()
    await settled
    expect(created.sendAppContinuation).not.toHaveBeenCalled()
  })

  it('linearizes real user prompts and upward continuations through one root admission lock', async () => {
    const prompts = [
      createDeferred<unknown>(),
      createDeferred<unknown>(),
      createDeferred<unknown>()
    ]
    let promptIndex = 0
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks,
        prompt: () => prompts[promptIndex++].promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const firstUser = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'first user' })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())

    const validate = vi.fn(async () => undefined)
    const upward = coordinator.startContinuationWhen(
      { sessionId: session.sessionId, text: 'child message' },
      validate
    )
    const laterUser = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'later user' })
    await Promise.resolve()
    expect(validate).not.toHaveBeenCalled()
    expect(created.sendAppContinuation).not.toHaveBeenCalled()

    prompts[0].resolve({ stopReason: 'end_turn' })
    await firstUser
    await upward
    expect(validate).toHaveBeenCalledOnce()
    expect(created.sendAppContinuation).toHaveBeenCalledOnce()
    expect(created.sendPrompt).toHaveBeenCalledOnce()

    prompts[1].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledTimes(2))
    prompts[2].resolve({ stopReason: 'end_turn' })
    await laterUser
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'linearizes a scoped Reviewer correction behind an active %s user prompt',
    async (frameworkId) => {
      const prompts = [createDeferred<unknown>(), createDeferred<unknown>()]
      let promptIndex = 0
      let created!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          prompt: () => prompts[promptIndex++].promise
        })
        return created.runtime
      })
      const session = await coordinator.createSession({
        cwd: '/workspace',
        projectId: 'project-1'
      })

      const userPrompt = coordinator.sendPrompt({
        sessionId: session.sessionId,
        text: 'active user turn'
      })
      await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())

      const correction = coordinator.withActivity(
        {
          session: {
            sessionId: session.sessionId,
            cwd: '/workspace',
            projectId: 'project-1',
            previousFrameworkId: frameworkId
          }
        },
        (runtime) =>
          runtime.sendApplicationPrompt(
            { sessionId: session.sessionId, text: '[Auditor] correct the reviewed turn' },
            {
              kind: 'application',
              feature: 'reviewer',
              purpose: 'correction',
              causeReviewId: 'review-1'
            }
          )
      )

      await Promise.resolve()
      await Promise.resolve()
      expect(vi.mocked(created.runtime.sendApplicationPrompt)).not.toHaveBeenCalled()

      prompts[0].resolve({ stopReason: 'end_turn' })
      await userPrompt
      await vi.waitFor(() =>
        expect(vi.mocked(created.runtime.sendApplicationPrompt)).toHaveBeenCalledOnce()
      )

      prompts[1].resolve({ stopReason: 'end_turn' })
      await correction
    }
  )

  it('revalidates a parked upward branch inside the root lock before any provider call', async () => {
    let created!: ReturnType<typeof createFakeRuntime>
    const states: AcpStateUpdate[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        created = createFakeRuntime({
          frameworkId: 'opencode',
          sessionIds: ['session-1'],
          callbacks
        })
        return created.runtime
      },
      { onStateChanged: (state) => states.push(state), onEvent: vi.fn() }
    )
    const session = await coordinator.createSession({ cwd: '/workspace' })

    await expect(
      coordinator.startContinuationWhen(
        { sessionId: session.sessionId, text: 'branch A payload' },
        async () => {
          throw new DelegateMessageParkedError('branch A is inactive')
        }
      )
    ).rejects.toMatchObject({
      name: 'DelegateMessageParkedError',
      message: 'branch A is inactive'
    })
    expect(created.sendAppContinuation).not.toHaveBeenCalled()
    expect(states.some((state) => state.promptInFlightSessionIds.includes(session.sessionId))).toBe(
      true
    )
    await vi.waitFor(() =>
      expect(states.at(-1)?.promptInFlightSessionIds).not.toContain(session.sessionId)
    )
  })

  it.each([false, true])(
    'returns completion evidence without an acceptance callback (guarded=%s)',
    async (guarded) => {
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) =>
          createFakeRuntime({
            frameworkId: 'codex',
            sessionIds: ['session-1'],
            callbacks,
            skipProviderPromptAccepted: true
          }).runtime
      )
      const session = await coordinator.createSession({ cwd: '/workspace' })

      await expect(
        guarded
          ? coordinator.startContinuationWhenDispatchAdmitted(
              { sessionId: session.sessionId, text: 'completion fallback' },
              async () => undefined,
              undefined,
              undefined,
              (operation) => operation()
            )
          : coordinator.startContinuationWhen(
              { sessionId: session.sessionId, text: 'completion fallback' },
              async () => undefined
            )
      ).resolves.toBe('provider_prompt_completed')
    }
  )

  it('rejects a user prompt still waiting on admission when quit begins', async () => {
    const admission = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    coordinator.setPromptAdmissionGuard(async () => admission.promise)

    const prompting = coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'waiting at startup gate'
    })
    await Promise.resolve()
    await coordinator.prepareForQuit()
    admission.resolve()

    await expect(prompting).rejects.toThrow(/quitting/i)
    expect(created.sendPrompt).not.toHaveBeenCalled()
  })

  it('tracks and drains a reviewer correction admitted just before quit', async () => {
    const promptStart = createDeferred<void>()
    const beforePromptStart = vi.fn(async () => promptStart.promise)
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const activity = coordinator.withActivity({}, (runtime) =>
      runtime.sendPrompt({ sessionId: session.sessionId, text: '[Auditor] correction' })
    )
    await vi.waitFor(() => expect(beforePromptStart).toHaveBeenCalledOnce())

    let prepared = false
    const preparing = coordinator.prepareForQuit().then(() => {
      prepared = true
    })
    await Promise.resolve()

    expect(beforePromptStart).toHaveBeenCalledOnce()
    expect(created.cancelPrompt).toHaveBeenCalledWith({ sessionId: session.sessionId })
    expect(prepared).toBe(false)

    promptStart.resolve()
    await activity
    await preparing
    expect(prepared).toBe(true)
  })

  it('disposes a reviewer session whose build finishes after quit begins', async () => {
    const reviewerSession = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'codex',
        sessionIds: [],
        callbacks,
        beforeReviewerSession: async () => reviewerSession.promise
      })
      return created.runtime
    })

    const building = coordinator.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
    await Promise.resolve()
    await coordinator.prepareForQuit()
    reviewerSession.resolve()

    await expect(building).rejects.toThrow(/quitting/i)
    expect(vi.mocked(created.runtime.disposeReviewerSession)).toHaveBeenCalledOnce()
  })

  it.each([
    ['session', 'preparation'],
    ['project', 'preparation'],
    ['session', 'dispatch'],
    ['project', 'dispatch']
  ] as const)('serializes %s archive with a user prompt waiting in %s', async (scope, phase) => {
    const preparing = createDeferred<void>()
    const releasePreparation = createDeferred<void>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'opencode',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart: async () => {
          if (phase !== 'dispatch') return
          preparing.resolve()
          await releasePreparation.promise
        }
      })
      return created.runtime
    })
    let project: Project = {
      id: 'project-1',
      name: 'Project',
      description: '',
      isExample: false,
      createdAt: 1,
      updatedAt: 1
    }
    let stored: PersistedChatSession = {
      id: 'session-1',
      projectId: project.id,
      title: 'Session',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    const archiveCoordinator = new ArchiveCoordinator(
      {
        get: async () => project,
        updateArchive: async (_request, archivedAt) => {
          project = { ...project, archivedAt, archiveRevision: 1 }
          return project
        }
      },
      {
        sessionProjectId: async () => project.id,
        assertProjectArchivable: async () => [stored.id],
        assertSessionAvailable: async () => {
          if (stored.archivedAt !== undefined)
            throw new ArchiveAvailabilityError('session-archived')
        },
        updateArchive: async (_request, isBusy) => {
          if (await isBusy()) throw new Error('Session is busy')
          stored = { ...stored, archivedAt: Date.now(), revision: 1 }
          return stored
        }
      },
      {
        isSessionBusy: () => coordinator.getActivePromptSessions().length > 0,
        isProjectBusy: () => coordinator.getActivePromptSessions().length > 0,
        liveSessionProjectId: (sessionId) => coordinator.liveSessionProjectId(sessionId)
      }
    )
    // Importing ipc.ts boots Electron. Execute its actual guard registrations, as the existing
    // coordinator-contract tests do for archive activity wiring, without a production seam.
    const source = ts.createSourceFile(
      'ipc.ts',
      readFileSync(new URL('../composition/agent-completion.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const registrations: string[] = []
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ['runtime.setPromptAdmissionGuard', 'runtime.setPromptDispatchAdmissionGuard'].includes(
          node.expression.getText(source)
        )
      )
        registrations.push(node.getText(source))
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(registrations).toHaveLength(2)
    const script = ts.transpileModule(registrations.join(';\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText
    new Function(
      'runtime',
      'archiveCoordinator',
      'sessionSpecialistReconfiguration',
      'completionHandoffLifecycle',
      'sideChatRuntime',
      script
    )(
      coordinator,
      archiveCoordinator,
      {
        assertUserPromptReady: async () => {
          if (phase !== 'preparation') return
          preparing.resolve()
          await releasePreparation.promise
        }
      },
      { canStartUserPrompt: async () => true },
      { hasForParent: () => false }
    )
    await coordinator.createSession({ cwd: stored.cwd, projectId: project.id })
    const outcome = coordinator
      .sendPrompt({ sessionId: stored.id, text: 'Queued before archive' })
      .then(
        () => 'dispatched',
        (error) => (error instanceof Error ? error.message : String(error))
      )
    await preparing.promise
    const archive = (): Promise<unknown> =>
      scope === 'session'
        ? archiveCoordinator.updateSessionArchive({
            projectId: project.id,
            sessionId: stored.id,
            archived: true,
            expectedRevision: stored.revision ?? 0
          })
        : archiveCoordinator.updateProjectArchive({
            id: project.id,
            archived: true,
            expectedArchiveRevision: project.archiveRevision ?? 0
          })
    if (phase === 'preparation') {
      expect(created.sendPrompt).not.toHaveBeenCalled()
      await archive()
      expect(scope === 'session' ? stored.archivedAt : project.archivedAt).toEqual(
        expect.any(Number)
      )
      releasePreparation.resolve()
      expect(await outcome).toMatch(/archived/i)
      expect(created.sendPrompt).not.toHaveBeenCalled()
      await coordinator.sendAppContinuation({
        sessionId: stored.id,
        text: 'Finish existing cleanup'
      })
      expect(created.sendAppContinuation).toHaveBeenCalledOnce()
    } else {
      try {
        expect(created.sendPrompt).toHaveBeenCalledOnce()
        await expect(archive()).rejects.toThrow(/busy|finish or stop/i)
        expect(stored.archivedAt).toBeUndefined()
        expect(project.archivedAt).toBeUndefined()
      } finally {
        releasePreparation.resolve()
        await outcome
      }
      await expect(archive()).resolves.toHaveProperty('archivedAt')
    }
  })

  it('blocks user prompts on startup admission while allowing recovery continuations through', async () => {
    const admission = createDeferred<void>()
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    coordinator.setPromptAdmissionGuard(async () => admission.promise)

    const userPrompt = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'user turn' })
    await Promise.resolve()
    expect(createdRuntime.sendPrompt).not.toHaveBeenCalled()

    await coordinator.sendAppContinuation({
      sessionId: session.sessionId,
      text: 'approved recovery continuation'
    })
    expect(createdRuntime.sendAppContinuation).toHaveBeenCalledOnce()

    admission.resolve()
    await userPrompt
    expect(createdRuntime.sendPrompt).toHaveBeenCalledOnce()
    expect(createdRuntime.sendAppContinuation).toHaveBeenCalledOnce()
  })

  it('applies the final dispatch admission wrapper to app-owned continuations', async () => {
    const admission = createDeferred<void>()
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const admittedSessionIds: string[] = []
    coordinator.setPromptDispatchAdmissionGuard(async (sessionId, dispatch) => {
      admittedSessionIds.push(sessionId)
      await admission.promise
      return dispatch()
    })

    const request = {
      sessionId: session.sessionId,
      text: 'approved recovery continuation',
      suppressUserMessage: true,
      provenanceContext: {
        promptMessageId: 'originating-user-message',
        originMessageId: 'originating-user-message',
        rootFrameId: 'root-frame',
        agentFrameId: 'root-frame',
        messageAncestry: ['originating-user-message'],
        runtimeSegmentId: 'settlement-wake-prompt'
      }
    }
    const continuation = coordinator.sendAppContinuation(request)
    await Promise.resolve()
    expect(createdRuntime.sendAppContinuation).not.toHaveBeenCalled()

    admission.resolve()
    await continuation

    expect(admittedSessionIds).toEqual([session.sessionId])
    expect(createdRuntime.sendAppContinuation).toHaveBeenCalledWith(request, 'prompt-attempt-1')
  })

  it('applies prompt admission and deletion fences to native follow-up', async () => {
    const admission = createDeferred<void>()
    const dispatchAdmission = createDeferred<void>()
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    coordinator.setPromptAdmissionGuard(async () => admission.promise)
    const admittedSessionIds: string[] = []
    coordinator.setPromptDispatchAdmissionGuard(async (sessionId, dispatch) => {
      admittedSessionIds.push(sessionId)
      await dispatchAdmission.promise
      return dispatch()
    })

    const followUp = coordinator.steerFollowUp({
      sessionId: session.sessionId,
      text: 'focus on tests'
    })
    await Promise.resolve()
    expect(createdRuntime.steerFollowUp).not.toHaveBeenCalled()

    admission.resolve()
    await Promise.resolve()
    expect(createdRuntime.steerFollowUp).not.toHaveBeenCalled()

    dispatchAdmission.resolve()
    await expect(followUp).resolves.toEqual({
      injected: true,
      transport: 'acp-steering',
      messageId: 'message-steer-1'
    })
    expect(admittedSessionIds).toEqual([session.sessionId])
    expect(createdRuntime.steerFollowUp).toHaveBeenCalledWith(
      {
        sessionId: session.sessionId,
        text: 'focus on tests'
      },
      expect.any(Function)
    )
  })

  it('distinguishes rejected follow-up admission from a lost dispatch reply', async () => {
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    coordinator.setPromptAdmissionGuard(async () => {
      throw new Error('Close Side chat before sending a message to Main.')
    })

    const steer = (): ReturnType<typeof coordinator.steerFollowUp> =>
      coordinator.steerFollowUp({ sessionId: session.sessionId, text: 'focus on tests' })
    const refused = { injected: false, reason: 'prompt-required' }
    await expect(steer()).resolves.toEqual(refused)
    coordinator.setPromptAdmissionGuard(async () => {})
    coordinator.setPromptDispatchAdmissionGuard(async () => {
      throw new Error('Session is being deleted')
    })
    await expect(steer()).resolves.toEqual(refused)
    expect(createdRuntime.steerFollowUp).not.toHaveBeenCalled()
    coordinator.setPromptDispatchAdmissionGuard(async (_, dispatch) => dispatch())
    createdRuntime.steerFollowUp.mockRejectedValueOnce(new Error('Lost reply'))
    await expect(steer()).rejects.toThrow('Lost reply')
    expect(createdRuntime.steerFollowUp).toHaveBeenCalledOnce()
  })

  it('does not steer a Session acquired only during guarded admission', async () => {
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'codebuddy',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const admission = createDeferred<void>()
    coordinator.setPromptAdmissionGuard(async () => admission.promise)
    const followUp = coordinator.steerFollowUp({ sessionId: 'session-1', text: 'focus' })
    await coordinator.createSession({ cwd: '/workspace' })
    admission.resolve()
    await expect(followUp).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    expect(createdRuntime.steerFollowUp).not.toHaveBeenCalled()
  })

  it('refuses built-in steering when the captured turn ends during guarded admission', async () => {
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'open-science-agent',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const admission = createDeferred<void>()
    const entered = createDeferred<void>()
    let currentTurn = 'original'
    createdRuntime.captureSteeringTurn.mockImplementation(() => {
      const captured = currentTurn
      return () => currentTurn === captured
    })
    coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
      entered.resolve()
      await admission.promise
      return dispatch()
    })

    const followUp = coordinator.steerFollowUp({ sessionId: session.sessionId, text: 'focus' })
    await entered.promise
    currentTurn = 'later'
    admission.resolve()
    await expect(followUp).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    expect(createdRuntime.steerFollowUp).not.toHaveBeenCalled()
  })

  it('admits a Side chat advisory through the deletion fence without opening a Main prompt', async () => {
    const dispatchAdmission = createDeferred<void>()
    let createdRuntime!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      createdRuntime = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return createdRuntime.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const promptAdmissionGuard = vi.fn(async () => {
      throw new Error('Side chat owns Main prompt admission.')
    })
    coordinator.setPromptAdmissionGuard(promptAdmissionGuard)
    coordinator.setPromptDispatchAdmissionGuard(async (_sessionId, dispatch) => {
      await dispatchAdmission.promise
      return dispatch()
    })

    const advisory = coordinator.steerSideChatAdvisory({
      sessionId: session.sessionId,
      text: 'context-only advisory'
    })
    await Promise.resolve()
    expect(createdRuntime.steerSideChatAdvisory).not.toHaveBeenCalled()

    dispatchAdmission.resolve()
    await expect(advisory).resolves.toEqual({
      injected: true,
      promptMessageId: 'prompt-live'
    })
    expect(promptAdmissionGuard).not.toHaveBeenCalled()
    expect(createdRuntime.steerSideChatAdvisory).toHaveBeenCalledWith({
      sessionId: session.sessionId,
      text: 'context-only advisory'
    })
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'passes trusted parent-message admission through %s without reacquiring deletion admission',
    async (frameworkId) => {
      let createdRuntime!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        createdRuntime = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks
        })
        return createdRuntime.runtime
      })
      const session = await coordinator.createSession({ cwd: '/workspace' })
      const admittedSessionIds: string[] = []
      coordinator.setPromptDispatchAdmissionGuard(async (sessionId, dispatch) => {
        admittedSessionIds.push(sessionId)
        return dispatch()
      })

      await expect(
        coordinator.startContinuationWhenDispatchAdmitted(
          { sessionId: session.sessionId, text: 'already deletion-admitted' },
          async () => undefined,
          'message-1'
        )
      ).resolves.toBe('provider_prompt_accepted')

      expect(admittedSessionIds).toEqual([])
      expect(createdRuntime.sendAppContinuation).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'already deletion-admitted' }),
        expect.any(String),
        undefined,
        'message-1'
      )
    }
  )

  it('stops a prompt for handoff without reporting a user generation cancellation', async () => {
    const onSessionCancellationRequested = vi.fn()
    const fake = createFakeRuntime({
      frameworkId: 'claude-code',
      sessionIds: ['session-1'],
      callbacks: {}
    })
    const coordinator = new AcpRuntimeCoordinator(
      () => fake.runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      { onSessionCancellationRequested }
    )
    const session = await coordinator.createSession({ cwd: '/workspace' })

    await coordinator.stopPromptForHandoff(session.sessionId)

    expect(fake.cancelPrompt).toHaveBeenCalledWith({ sessionId: 'session-1' })
    expect(onSessionCancellationRequested).not.toHaveBeenCalled()
  })

  it('matches out-of-order prompt starts to their exact coordinator attempts', async () => {
    const firstPromptStart = createDeferred<void>()
    let promptAttempt = 0
    const onSessionTurnStarted = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) =>
        createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks,
          beforePromptStart: () =>
            promptAttempt++ === 0 ? firstPromptStart.promise : Promise.resolve()
        }).runtime,
      {},
      '',
      undefined,
      undefined,
      undefined,
      { onSessionTurnStarted }
    )

    const session = await coordinator.createSession({ cwd: '/workspace' })
    const stalePrompt = coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'cancelled before start'
    })
    await vi.waitFor(() => expect(promptAttempt).toBe(1))
    await coordinator.cancelPrompt({ sessionId: session.sessionId })

    await coordinator.sendPrompt({ sessionId: session.sessionId, text: 'new turn starts first' })
    expect(onSessionTurnStarted).toHaveBeenCalledOnce()
    expect(onSessionTurnStarted).toHaveBeenCalledWith('session-1', 'turn-1')

    firstPromptStart.resolve()
    await stalePrompt
    expect(onSessionTurnStarted).toHaveBeenCalledOnce()
  })

  it('preserves an already-queued upward continuation when cancelling its active predecessor', async () => {
    const cancelledPromptStart = createDeferred<void>()
    let promptAttempt = 0
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks,
        beforePromptStart: () =>
          promptAttempt++ === 0 ? cancelledPromptStart.promise : Promise.resolve()
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const cancelled = coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'active predecessor'
    })
    await vi.waitFor(() => expect(promptAttempt).toBe(1))
    const upward = coordinator.startContinuationWhen(
      { sessionId: session.sessionId, text: 'queued child message' },
      async () => undefined
    )

    await coordinator.cancelPrompt({ sessionId: session.sessionId })
    await coordinator.sendPrompt({ sessionId: session.sessionId, text: 'later user prompt' })

    expect(created.sendAppContinuation).toHaveBeenCalledOnce()
    expect(created.sendAppContinuation.mock.invocationCallOrder[0]).toBeLessThan(
      created.sendPrompt.mock.invocationCallOrder[1]
    )
    cancelledPromptStart.resolve()
    await cancelled
    await upward
  })

  it('does not release a queued continuation that becomes active while cancellation settles', async () => {
    const activePrompt = createDeferred<{ stopReason: string }>()
    const upwardContinuation = createDeferred<{ stopReason: string }>()
    let promptRun = 0
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks,
        prompt: () =>
          promptRun++ === 0
            ? activePrompt.promise
            : promptRun === 2
              ? upwardContinuation.promise
              : Promise.resolve({ stopReason: 'end_turn' })
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const active = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'active prompt' })
    await vi.waitFor(() => expect(created.sendPrompt).toHaveBeenCalledOnce())
    const upward = coordinator.startContinuationWhen(
      { sessionId: session.sessionId, text: 'queued child message' },
      async () => undefined
    )
    created.cancelPrompt.mockImplementationOnce(async () => {
      activePrompt.resolve({ stopReason: 'cancelled' })
      await vi.waitFor(() => expect(created.sendAppContinuation).toHaveBeenCalledOnce())
      return created.runtime.getSnapshot()
    })

    await coordinator.cancelPrompt({ sessionId: session.sessionId })
    await vi.waitFor(() => expect(created.sendAppContinuation).toHaveBeenCalledOnce())
    const laterUser = coordinator.sendPrompt({
      sessionId: session.sessionId,
      text: 'later user prompt'
    })
    await Promise.resolve()
    expect(created.sendPrompt).toHaveBeenCalledOnce()

    upwardContinuation.resolve({ stopReason: 'end_turn' })
    await active
    await upward
    await laterUser
    expect(created.sendPrompt).toHaveBeenCalledTimes(2)
  })

  it('keeps detached conversation grants visible and revocable during framework rotation', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    let store: ConversationPermissionGrantStore | undefined
    const coordinator = new AcpRuntimeCoordinator((callbacks, permissionGrantStore) => {
      store = permissionGrantStore
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks,
        permissionGrantStore
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()
    store?.remember(session.sessionId, 'file:Write')

    await coordinator.requestAgentFrameworkSwitch()

    expect(coordinator.getSnapshot()).toMatchObject({
      sessionIds: [],
      permissionGrants: {
        [session.sessionId]: [{ categoryKey: 'file:Write', label: 'Write', scope: 'session' }]
      }
    })

    coordinator.revokePermissionGrant({
      sessionId: session.sessionId,
      categoryKey: 'file:Write'
    })
    expect(coordinator.getSnapshot().permissionGrants).toEqual({})

    await coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    expect(coordinator.getSnapshot().permissionGrants).toEqual({})
  })

  it('projects durable registry grants across runtime rotation and refresh notifications', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onStateChanged = vi.fn()
    const durableGrants: AcpStateSnapshot['permissionGrants'] = {
      'session-1': [
        {
          categoryKey: 'durable-grant-1',
          kind: 'mcp',
          label: 'Manage packages',
          scope: 'session'
        }
      ]
    }
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks, permissionGrantStore) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks,
          permissionGrantStore
        })
        created.push(fake)
        return fake.runtime
      },
      { onStateChanged },
      '',
      undefined,
      undefined,
      undefined,
      {},
      () => durableGrants
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()

    expect(coordinator.getSnapshot().permissionGrants).toEqual(durableGrants)
    coordinator.notifyPermissionGrantsChanged()
    expect(onStateChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ permissionGrants: durableGrants })
    )
  })

  it('moves later settings and model-resolved effort across active generations', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    created[0].applyReasoningEffortChange.mockResolvedValue(false)
    await coordinator.requestProviderReconnect()
    await coordinator.requestSkillsReload()
    await expect(coordinator.applyReasoningEffortChange('high')).resolves.toBe(true)

    expect(created).toHaveLength(3)
    expect(created[0].requestProviderReconnect).not.toHaveBeenCalled()
    expect(created[0].applyReasoningEffortChange).not.toHaveBeenCalled()
    expect(created[1].requestProviderReconnect).toHaveBeenCalledOnce()
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
    expect(created[1].applyReasoningEffortChange).not.toHaveBeenCalled()
    expect(created[2].applyReasoningEffortChange).toHaveBeenCalledWith('high')
  })

  it('reloads Skills only when the active generation owns the requested framework', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'codex' : 'claude-code',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    await coordinator.createSession()
    await coordinator.requestSkillsReloadForFramework('claude-code')

    expect(created).toHaveLength(1)
    expect(created[0].requestRetirement).not.toHaveBeenCalled()

    await coordinator.requestSkillsReloadForFramework('codex')

    expect(created[0].requestRetirement).toHaveBeenCalledOnce()
    expect(created).toHaveLength(1)

    await coordinator.createSession()
    await coordinator.requestSkillsReloadForFramework('claude-code')

    expect(created).toHaveLength(2)
    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
  })

  it('routes a model hot-switch only to the active runtime generation', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const target: AgentModelChangeTarget = {
      frameworkId: 'codex',
      backendId: 'codex:provider-a',
      route: 'codex-responses',
      model: 'model-b',
      sessionModel: 'model-b',
      sessionModelRequired: false,
      supportsImageInput: true,
      reasoningEffort: 'high'
    }

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await expect(coordinator.applyModelChange(target)).resolves.toBe(true)

    expect(created[0].applyModelChange).not.toHaveBeenCalled()
    expect(created[1].applyModelChange).toHaveBeenCalledWith(target)
  })

  it.each(['requestSkillsReload', 'requestImageCapabilityRefresh'] as const)(
    '%s detaches idle sessions while an active turn retires and resumes them on a fresh runtime',
    async (refresh) => {
      const retirement = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: created.length === 0 ? ['active-session', 'idle-session'] : ['fresh-session'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })

      const activeSession = await coordinator.createSession({ projectId: 'other-project' })
      const idleSession = await coordinator.createSession({ projectId: 'deleting-project' })
      created[0].emitState({
        promptInFlight: true,
        promptInFlightSessionIds: [activeSession.sessionId]
      })
      created[0].requestRetirement.mockReturnValue(retirement.promise)
      const reloadRequest = coordinator[refresh]()

      expect(coordinator.getSnapshot().sessionIds).toEqual([activeSession.sessionId])
      expect(coordinator.getSnapshot().sessionResumeRequiredIds).toEqual([activeSession.sessionId])
      expect(coordinator.getOwnedSessionIds()).toEqual([
        activeSession.sessionId,
        idleSession.sessionId
      ])
      expect(coordinator.liveSessionProjectId(idleSession.sessionId)).toBe('deleting-project')
      await expect(
        coordinator.sendPrompt({ sessionId: idleSession.sessionId, text: 'stale turn' })
      ).rejects.toThrow('resume')
      expect(created[0].sendPrompt).not.toHaveBeenCalled()

      await coordinator.resumeSession({
        sessionId: idleSession.sessionId,
        cwd: '/workspace',
        previousFrameworkId: 'claude-code'
      })
      await coordinator.sendPrompt({ sessionId: idleSession.sessionId, text: 'fresh turn' })

      expect(created).toHaveLength(2)
      expect(created[1].resumeSession).toHaveBeenCalledOnce()
      expect(created[1].sendPrompt).toHaveBeenCalledOnce()

      retirement.resolve()
      await reloadRequest
    }
  )

  it.each(['Prefer Python.', ''])(
    'reloads only the affected project runtime when context becomes %j',
    async (nextContext) => {
      let storedAgentContext = 'Always cite DOIs.'
      const promptContexts: string[] = []
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const generationAgentContext = storedAgentContext
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: created.length === 0 ? ['agent-session'] : ['fresh-session'],
          callbacks,
          prompt: async () => {
            promptContexts.push(generationAgentContext)
            return { stopReason: 'end_turn' }
          }
        })
        created.push(fake)
        return fake.runtime
      })
      const project = {
        id: 'project-1',
        name: 'Research',
        description: '',
        agentContext: storedAgentContext,
        isExample: false,
        createdAt: 1,
        updatedAt: 2
      }
      const repository = {
        list: vi.fn(),
        get: vi.fn(async () => ({ ...project, agentContext: storedAgentContext })),
        create: vi.fn(),
        update: vi.fn(async (request) => {
          storedAgentContext = request.agentContext ?? storedAgentContext
          return { ...project, agentContext: storedAgentContext, updatedAt: 3 }
        })
      }
      const handlers = createProjectHandlers(
        repository,
        {
          deleteProject: vi.fn(),
          listDeletionCleanup: vi.fn().mockResolvedValue([]),
          retryDeletionCleanup: vi.fn(),
          waitForProjectOperations: vi.fn().mockResolvedValue(undefined)
        },
        {
          updateArchive: vi.fn(),
          onAgentContextChanged: (projectId) => {
            void coordinator.requestProjectAgentContextReload(projectId)
          }
        }
      )
      const session = await coordinator.createSession({ projectId: project.id })

      const other = await coordinator.createSession({
        projectId: 'project-b',
        agentTarget: {
          frameworkId: 'claude-code',
          providerId: 'provider-b',
          model: 'model',
          reasoningEffort: 'high'
        }
      })
      const otherRuntime = created.find((fake) =>
        fake.createSession.mock.calls.some(([request]) => request?.projectId === 'project-b')
      )!
      const affectedRuntime = created[0]

      await handlers.update({
        id: project.id,
        agentContext: nextContext,
        expectedUpdatedAt: project.updatedAt
      })

      expect.soft(otherRuntime.requestRetirement).not.toHaveBeenCalled()
      expect.soft(coordinator.getSnapshot().sessionIds).toContain(other.sessionId)
      expect(affectedRuntime.requestRetirement).toHaveBeenCalledOnce()
      expect(coordinator.getSnapshot().sessionIds).not.toContain(session.sessionId)
      await coordinator.resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        projectId: project.id,
        previousFrameworkId: 'claude-code'
      })
      await coordinator.sendPrompt({ sessionId: session.sessionId, text: 'Use the current policy' })

      expect(promptContexts).toEqual([nextContext])
      expect(created[0].sendPrompt).not.toHaveBeenCalled()
      expect(created.at(-1)!.resumeSession).toHaveBeenCalledOnce()
      expect(created.at(-1)!.sendPrompt).toHaveBeenCalledOnce()
      await coordinator.sendPrompt({ sessionId: other.sessionId, text: 'Continue without resume' })
      expect(otherRuntime.sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it.each([
    { hasPriorOwner: true, changedProjectId: 'project-a' },
    { hasPriorOwner: false, changedProjectId: 'project-a' },
    { hasPriorOwner: false, changedProjectId: 'project-b' }
  ])(
    'scopes pending adoption retirement to $changedProjectId (prior owner: $hasPriorOwner)',
    async ({ hasPriorOwner, changedProjectId }) => {
      const adoption = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: [`session-${created.length}`],
          callbacks,
          ...(created.length === 0 ? {} : { beforeResume: () => adoption.promise })
        })
        created.push(fake)
        return fake.runtime
      })
      const sessionId = hasPriorOwner
        ? (await coordinator.createSession({ projectId: 'project-a' })).sessionId
        : 'restored-session'
      const resume = coordinator.resumeSession({
        sessionId,
        projectId: 'project-a',
        cwd: '/workspace',
        previousFrameworkId: 'claude-code',
        agentTarget: {
          frameworkId: 'claude-code',
          providerId: 'incoming-provider',
          model: 'model',
          reasoningEffort: 'high'
        }
      })
      await vi.waitFor(() => expect(created[1]?.resumeSession).toHaveBeenCalledOnce())
      await coordinator.requestProjectAgentContextReload(changedProjectId)
      adoption.resolve()
      if (changedProjectId === 'project-a') {
        expect.soft(created[1].requestRetirement).toHaveBeenCalledOnce()
        await expect(resume).rejects.toThrow('adoption was superseded')
      } else {
        expect(created[1].requestRetirement).not.toHaveBeenCalled()
        await expect(resume).resolves.toMatchObject({ sessionId })
        await coordinator.sendPrompt({ sessionId, text: 'Continue without another resume' })
        expect(created[1].sendPrompt).toHaveBeenCalledOnce()
      }
    }
  )

  it.each(['project-a', 'project-b'])(
    'scopes unpublished session creation retirement to %s',
    async (changedProjectId) => {
      const creation = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: [`session-${created.length}`],
          callbacks
        })
        const createSession =
          fake.createSession.getMockImplementation() as AcpRuntime['createSession']
        fake.createSession.mockImplementation(async (request) => {
          await creation.promise
          return createSession(request)
        })
        created.push(fake)
        return fake.runtime
      })
      const pending = coordinator.createSession({ projectId: 'project-a' })
      await vi.waitFor(() => expect(created[0].createSession).toHaveBeenCalledOnce())
      await coordinator.requestProjectAgentContextReload(changedProjectId)
      creation.resolve()
      const session = await pending
      const prompt = coordinator.sendPrompt({
        sessionId: session.sessionId,
        text: 'Use current project context'
      })
      if (changedProjectId === 'project-a') {
        expect.soft(created[0].requestRetirement).toHaveBeenCalledOnce()
        await expect(prompt).rejects.toThrow('resume')
      } else {
        expect(created[0].requestRetirement).not.toHaveBeenCalled()
        await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })
      }
    }
  )

  it('removes failed session creations from project-context retirement', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId: 'claude-code', sessionIds: [], callbacks })
      fake.createSession.mockRejectedValue(new Error('creation failed'))
      created.push(fake)
      return fake.runtime
    })
    await expect(coordinator.createSession({ projectId: 'project-a' })).rejects.toThrow(
      'creation failed'
    )
    await coordinator.requestProjectAgentContextReload('project-a')
    expect(created[0].requestRetirement).not.toHaveBeenCalled()
  })

  it('publishes prompt ownership only from the runtime that currently owns the session', async () => {
    const retirement = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`agent-session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    const session = await coordinator.createSession()
    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId],
      agentPromptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const reloadRequest = coordinator.requestSkillsReload()

    expect(coordinator.getSnapshot().promptInFlightSessionIds).toEqual([session.sessionId])
    expect(coordinator.getSnapshot().agentPromptInFlightSessionIds).toEqual([session.sessionId])

    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())

    // Adoption cannot publish the new owner until the prior turn clears its terminal state.
    expect(coordinator.getSnapshot().promptInFlightSessionIds).toEqual([session.sessionId])
    created[0].emitState({
      promptInFlight: false,
      promptInFlightSessionIds: [],
      agentPromptInFlightSessionIds: []
    })
    await resumeRequest

    // Once the old turn settles, only the fresh runtime may publish prompt ownership.
    expect(coordinator.getSnapshot().promptInFlightSessionIds).toEqual([])

    created[1].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    expect(coordinator.getSnapshot().promptInFlightSessionIds).toEqual([session.sessionId])
    expect(coordinator.getSnapshot().agentPromptInFlightSessionIds).toEqual([])

    retirement.resolve()
    await reloadRequest
  })

  it('keeps draining events on the prior owner until adoption commits', async () => {
    const retirement = createDeferred<void>()
    const adoption = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'codex' : 'claude-code',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks,
          ...(created.length === 0 ? {} : { afterResumeAttached: () => adoption.promise })
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )

    const session = await coordinator.createSession()
    created[0].emitState({
      status: 'error',
      error: 'draining runtime disconnected',
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const switchRequest = coordinator.requestAgentFrameworkSwitch()
    const toolEvent = (id: string, providerToolName: string): AcpRuntimeEvent => ({
      id,
      timestamp: 1,
      kind: 'tool',
      level: 'info',
      sessionId: session.sessionId,
      toolCallId: id,
      providerToolName,
      title: providerToolName,
      toolKind: providerToolName.startsWith('mcp.') ? 'execute' : 'other',
      status: 'completed'
    })

    // The draining Codex turn still owns the session until Claude Code adopts it.
    created[0].emitEvent(toolEvent('owner-tool', 'mcp.open-science-artifacts.write_artifact_file'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-tool'))
    ])

    await coordinator.connect()
    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'codex'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())

    created[0].emitEvent(
      toolEvent('late-codex-tool', 'mcp.open-science-artifacts.write_artifact_file')
    )
    created[0].emitEvent({
      id: 'late-codex-stop',
      timestamp: 2,
      kind: 'stop',
      level: 'info',
      sessionId: session.sessionId,
      title: 'Prompt stopped',
      text: 'end_turn'
    })
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-stop'))
    ])
    created[0].emitEvent({
      id: 'late-codex-artifact',
      timestamp: 3,
      kind: 'artifact',
      level: 'info',
      sessionId: session.sessionId,
      runId: 'old-run',
      promptMessageId: 'old-prompt',
      artifactClaimId: 'old-claim',
      artifacts: [
        {
          id: 'artifact-version-1',
          projectId: 'project-1',
          sessionId: session.sessionId,
          name: 'result.csv',
          path: '/workspace/result.csv',
          fileUrl: 'file:///workspace/result.csv',
          size: 12,
          mtimeMs: 2
        }
      ]
    })
    created[0].emitEvent({
      id: 'late-codex-unprovenanced-artifact',
      timestamp: 4,
      kind: 'artifact',
      level: 'info',
      sessionId: session.sessionId,
      runId: 'old-run',
      artifactClaimId: 'old-unprovenanced-claim',
      artifacts: []
    })
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-stop')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-artifact')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-unprovenanced-artifact'))
    ])
    expect(coordinator.getSnapshot().events.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-stop')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-artifact')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-unprovenanced-artifact'))
    ])

    adoption.resolve()
    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
    await resumeRequest

    expect(coordinator.getSnapshot().sessionConnectionStatuses).toEqual({
      [session.sessionId]: 'connected'
    })

    created[0].emitEvent(toolEvent('post-adoption-codex-tool', 'shell'))
    created[0].emitEvent({
      id: 'post-adoption-unprovenanced-artifact',
      timestamp: 5,
      kind: 'artifact',
      level: 'info',
      sessionId: session.sessionId,
      runId: 'old-run',
      artifactClaimId: 'post-adoption-unprovenanced-claim',
      artifacts: []
    })
    created[1].emitEvent(
      toolEvent('fresh-claude-tool', 'mcp__open-science-artifacts__write_artifact_file')
    )
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-tool')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-stop')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-artifact')),
      expect.stringMatching(runtimeEventId(1, 'late-codex-unprovenanced-artifact')),
      expect.stringMatching(runtimeEventId(2, 'fresh-claude-tool'))
    ])
    const adoptedSnapshotEventIds = coordinator.getSnapshot().events.map((event) => event.id)
    expect(adoptedSnapshotEventIds).toEqual(
      expect.arrayContaining([
        expect.stringMatching(runtimeEventId(1, 'owner-tool')),
        expect.stringMatching(runtimeEventId(1, 'late-codex-tool')),
        expect.stringMatching(runtimeEventId(1, 'late-codex-stop')),
        expect.stringMatching(runtimeEventId(1, 'late-codex-artifact')),
        expect.stringMatching(runtimeEventId(2, 'fresh-claude-tool'))
      ])
    )
    expect(adoptedSnapshotEventIds).not.toEqual(
      expect.arrayContaining([expect.stringMatching(runtimeEventId(1, 'post-adoption-codex-tool'))])
    )
    expect(adoptedSnapshotEventIds).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(runtimeEventId(1, 'late-codex-unprovenanced-artifact'))
      ])
    )
    expect(forwardedEvents.map((event) => event.id)).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(runtimeEventId(1, 'post-adoption-unprovenanced-artifact'))
      ])
    )

    retirement.resolve()
    await switchRequest
  })

  it('waits for the prior turn terminal event after incoming resume succeeds', async () => {
    const retirement = createDeferred<void>()
    const adoption = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'codex' : 'claude-code',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks,
          ...(created.length === 0 ? {} : { afterResumeAttached: () => adoption.promise })
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )

    const session = await coordinator.createSession()
    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const switchRequest = coordinator.requestAgentFrameworkSwitch()
    await coordinator.connect()

    let resumeSettled = false
    const resumeRequest = coordinator
      .resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        previousFrameworkId: 'codex'
      })
      .finally(() => {
        resumeSettled = true
      })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())

    adoption.resolve()
    await expect(created[1].resumeSession.mock.results[0]?.value).resolves.toMatchObject({
      sessionId: session.sessionId
    })
    expect(resumeSettled).toBe(false)

    created[0].emitEvent({
      id: 'post-resume-old-stop',
      timestamp: 1,
      kind: 'stop',
      level: 'info',
      sessionId: session.sessionId,
      title: 'Prompt stopped',
      text: 'end_turn'
    })
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'post-resume-old-stop'))
    ])

    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
    await resumeRequest

    created[0].emitEvent({
      id: 'post-adoption-old-stop',
      timestamp: 2,
      kind: 'stop',
      level: 'info',
      sessionId: session.sessionId,
      title: 'Prompt stopped',
      text: 'end_turn'
    })
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'post-resume-old-stop'))
    ])

    retirement.resolve()
    await switchRequest
  })

  it('rejects adoption when the incoming runtime retires while the prior turn drains', async () => {
    const retirement = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'codex' : 'claude-code',
        sessionIds: [`agent-session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    const session = await coordinator.createSession()
    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const switchRequest = coordinator.requestAgentFrameworkSwitch()
    await coordinator.connect()

    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'codex'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())
    await expect(created[1].resumeSession.mock.results[0]?.value).resolves.toMatchObject({
      sessionId: session.sessionId
    })

    created[1].emitRetired()
    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })

    await expect(resumeRequest).rejects.toThrow('superseded')
    await expect(
      coordinator.sendPrompt({ sessionId: session.sessionId, text: 'must resume again' })
    ).rejects.toThrow('must resume')

    retirement.resolve()
    await switchRequest
  })

  it('restores the draining runtime owner when fresh runtime adoption fails before attachment', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'codex' : 'claude-code',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )

    const session = await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.connect()
    created[1].resumeSession.mockRejectedValue(new Error('resume failed'))

    await expect(
      coordinator.resumeSession({
        sessionId: session.sessionId,
        cwd: '/workspace',
        previousFrameworkId: 'codex'
      })
    ).rejects.toThrow('resume failed')

    created[0].emitEvent({
      id: 'restored-owner-event',
      timestamp: 1,
      kind: 'message',
      level: 'info',
      sessionId: session.sessionId,
      role: 'assistant',
      text: 'old runtime remains authoritative'
    })
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'restored-owner-event'))
    ])
  })

  it('drops late recoverable overflow events from a previous session owner', async () => {
    const retirement = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )

    const session = await coordinator.createSession()
    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const reloadRequest = coordinator.requestSkillsReload()
    const overflowEvent = (id: string): AcpRuntimeEvent => ({
      id,
      timestamp: 1,
      kind: 'error',
      level: 'error',
      sessionId: session.sessionId,
      recoverable: 'context-overflow',
      title: 'Prompt failed'
    })

    // The draining runtime still owns the session until a fresh generation adopts it.
    created[0].emitEvent(overflowEvent('owner-overflow'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-overflow'))
    ])

    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())
    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
    await resumeRequest

    created[0].emitEvent(overflowEvent('late-retired-overflow'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-overflow'))
    ])
    expect(coordinator.getSnapshot().events).toEqual([])

    created[1].emitEvent(overflowEvent('fresh-owner-overflow'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-overflow')),
      expect.stringMatching(runtimeEventId(2, 'fresh-owner-overflow'))
    ])
    expect(coordinator.getSnapshot().events.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(2, 'fresh-owner-overflow'))
    ])

    retirement.resolve()
    await reloadRequest
  })

  it('drops late compaction events from a previous session owner', async () => {
    const retirement = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`agent-session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      { onEvent: (event) => forwardedEvents.push(event) }
    )

    const session = await coordinator.createSession()
    created[0].emitState({
      promptInFlight: true,
      promptInFlightSessionIds: [session.sessionId]
    })
    created[0].requestRetirement.mockReturnValue(retirement.promise)
    const reloadRequest = coordinator.requestSkillsReload()
    const compactionEvent = (id: string, status: string): AcpRuntimeEvent => ({
      id,
      timestamp: 1,
      kind: 'compaction',
      level: status === 'failed' ? 'error' : 'info',
      sessionId: session.sessionId,
      status,
      title: 'Context compaction'
    })

    created[0].emitEvent(compactionEvent('owner-compaction', 'in_progress'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-compaction'))
    ])

    const resumeRequest = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    await vi.waitFor(() => expect(created[1].resumeSession).toHaveBeenCalledOnce())
    created[0].emitState({ promptInFlight: false, promptInFlightSessionIds: [] })
    await resumeRequest

    created[0].emitEvent(compactionEvent('late-retired-compaction', 'failed'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-compaction'))
    ])
    expect(coordinator.getSnapshot().events).toEqual([])

    created[1].emitEvent(compactionEvent('fresh-owner-compaction', 'completed'))
    expect(forwardedEvents.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'owner-compaction')),
      expect.stringMatching(runtimeEventId(2, 'fresh-owner-compaction'))
    ])
    expect(coordinator.getSnapshot().events.map((event) => event.id)).toEqual([
      expect.stringMatching(runtimeEventId(2, 'fresh-owner-compaction'))
    ])

    retirement.resolve()
    await reloadRequest
  })

  it('surfaces an active generation effort failure without touching a retiring model', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()
    created[1].applyReasoningEffortChange.mockRejectedValue(new Error('active effort failed'))

    await expect(coordinator.applyReasoningEffortChange('high')).rejects.toThrow(
      'active effort failed'
    )
    expect(created[0].applyReasoningEffortChange).not.toHaveBeenCalled()
    expect(created[1].applyReasoningEffortChange).toHaveBeenCalledWith('high')
  })

  it('attempts every runtime disconnect and preserves the surviving snapshot primary', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()
    created[0].emitState({ cwd: '/surviving-old-runtime' })
    const activeDisconnect = createDeferred<AcpStateSnapshot>()
    created[0].disconnect.mockImplementationOnce(async () => {
      created[0].setStateSilently({ sessionId: undefined, sessionIds: [] })
      throw new Error('old disconnect failed')
    })
    created[1].disconnect.mockReturnValueOnce(activeDisconnect.promise)

    let settled = false
    const disconnecting = coordinator.disconnect().finally(() => {
      settled = true
    })
    void disconnecting.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(settled).toBe(false)
    expect(created[0].disconnect).toHaveBeenCalledOnce()
    expect(created[1].disconnect).toHaveBeenCalledOnce()
    activeDisconnect.resolve(emptySnapshot())
    await expect(disconnecting).rejects.toThrow('old disconnect failed')
    expect(coordinator.getSnapshot()).toMatchObject({
      status: 'connected',
      cwd: '/surviving-old-runtime'
    })
    expect(created).toHaveLength(2)
    expect(onSessionUnavailable).toHaveBeenCalledTimes(2)
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-1')
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-2')
  })

  it('retains an unconfirmed successful disconnect alongside a rejected runtime for retry', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onDisconnected = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      onDisconnected
    )
    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()
    created[0].disconnect.mockRejectedValueOnce(new Error('old disconnect failed'))
    const cleanupConfirmed = vi.spyOn(created[1].runtime, 'cleanupConfirmed', 'get')
    cleanupConfirmed.mockReturnValue(false)

    await expect(coordinator.disconnect()).rejects.toThrow('old disconnect failed')
    expect(onDisconnected).not.toHaveBeenCalled()

    cleanupConfirmed.mockReturnValue(true)
    await coordinator.disconnect()
    expect(created[0].disconnect).toHaveBeenCalledTimes(2)
    expect(created[1].disconnect).toHaveBeenCalledTimes(2)
    expect(onDisconnected).toHaveBeenCalledOnce()
  })

  it('preserves sessions still reported by a runtime whose teardown rejects', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()
    created[0].disconnect.mockRejectedValueOnce(new Error('old disconnect failed early'))

    await expect(coordinator.disconnect()).rejects.toThrow('old disconnect failed early')

    expect(onSessionUnavailable).toHaveBeenCalledOnce()
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-2')
    expect(onSessionUnavailable).not.toHaveBeenCalledWith('session-1')
  })

  it('invalidates only sessions owned by a runtime that closes unexpectedly', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()

    created[0].emitState({ status: 'closed', sessionId: undefined, sessionIds: [] })

    expect(onSessionUnavailable).toHaveBeenCalledOnce()
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-1')
    expect(onSessionUnavailable).not.toHaveBeenCalledWith('session-2')
  })

  it('invalidates a successfully deleted session exactly once', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable
    )

    await coordinator.createSession()
    await coordinator.deleteSession({ sessionId: 'session-1' })

    expect(created[0].deleteSession).toHaveBeenCalledWith({ sessionId: 'session-1' })
    expect(onSessionUnavailable).toHaveBeenCalledOnce()
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-1')
  })

  it('holds the Session deletion lifecycle until runtime deletion settles', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionDeleteStarted = vi.fn()
    const beforeSessionDelete = vi.fn().mockResolvedValue(undefined)
    const afterSessionDelete = vi.fn()
    const delegatedDeletion = createDeferred<void>()
    const delegatedWork: RootDelegatedWorkControl = {
      pendingPermissions: () => [],
      subscribe: () => () => undefined,
      respondToPermission: async () => false,
      setPermissionProfile: async () => undefined,
      stopSession: async () => undefined,
      stopAll: async () => undefined,
      shutdown: async () => undefined,
      shutdownForQuit: async () => undefined,
      shutdownForUpdateGate: async () => undefined,
      deleteSession: vi.fn(() => delegatedDeletion.promise),
      deleteProject: async () => undefined
    }
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      undefined,
      { onSessionDeleteStarted, beforeSessionDelete, afterSessionDelete },
      undefined,
      delegatedWork
    )
    const deletion = createDeferred<AcpStateSnapshot>()
    created[0].deleteSession.mockReturnValueOnce(deletion.promise)

    await coordinator.createSession()
    const deleting = coordinator.deleteSession({ sessionId: 'session-1' })
    await vi.waitFor(() => expect(delegatedWork.deleteSession).toHaveBeenCalledOnce())

    expect(onSessionDeleteStarted).toHaveBeenCalledWith('session-1')
    expect(onSessionDeleteStarted.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(delegatedWork.deleteSession).mock.invocationCallOrder[0]
    )
    expect(beforeSessionDelete).not.toHaveBeenCalled()
    expect(afterSessionDelete).not.toHaveBeenCalled()

    delegatedDeletion.resolve()
    await vi.waitFor(() => expect(created[0].deleteSession).toHaveBeenCalledOnce())

    expect(beforeSessionDelete).toHaveBeenCalledWith('session-1')
    expect(afterSessionDelete).not.toHaveBeenCalled()

    deletion.resolve(emptySnapshot())
    await deleting

    expect(afterSessionDelete).toHaveBeenCalledWith('session-1', false)
    expect(created[0].deleteSession.mock.invocationCallOrder[0]).toBeLessThan(
      afterSessionDelete.mock.invocationCallOrder[0]
    )
  })

  it('releases the Session deletion lifecycle when runtime deletion fails', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const afterSessionDelete = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: ['session-1'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      undefined,
      { afterSessionDelete }
    )

    await coordinator.createSession()
    created[0].deleteSession.mockRejectedValueOnce(new Error('delete failed'))

    await expect(coordinator.deleteSession({ sessionId: 'session-1' })).rejects.toThrow(
      'delete failed'
    )
    expect(afterSessionDelete).toHaveBeenCalledWith('session-1', true)
  })

  it('invalidates a successfully deleted detached session without a runtime state event', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'claude-code',
          sessionIds: [],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable
    )

    await coordinator.deleteSession({ sessionId: 'detached-session' })

    expect(created[0].deleteSession).toHaveBeenCalledWith({ sessionId: 'detached-session' })
    expect(onSessionUnavailable).toHaveBeenCalledOnce()
    expect(onSessionUnavailable).toHaveBeenCalledWith('detached-session')
  })

  it('retires a targeted runtime after deleting its last detached session', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: [`session-${created.length}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession({
      agentTarget: {
        frameworkId: 'claude-code',
        providerId: 'provider-a',
        model: 'model-a',
        reasoningEffort: 'high'
      }
    })
    created[1].setStateSilently({ sessionId: undefined, sessionIds: [] })
    created[1].deleteSession.mockResolvedValueOnce(emptySnapshot())

    await coordinator.deleteSession({ sessionId: session.sessionId })

    expect(created[1].requestRetirement).toHaveBeenCalledOnce()
  })

  it('preserves a session adopted by a new generation while the old delete is in flight', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const afterSessionDelete = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: created.length === 0 ? ['session-1'] : [],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable,
      { afterSessionDelete }
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    const deleteDeferred = createDeferred<AcpStateSnapshot>()
    created[0].deleteSession.mockReturnValueOnce(deleteDeferred.promise)

    const deleting = coordinator.deleteSession({ sessionId: 'session-1' })
    await vi.waitFor(() => expect(created[0].deleteSession).toHaveBeenCalledOnce())
    await coordinator.resumeSession({ sessionId: 'session-1', cwd: '/workspace' })
    deleteDeferred.resolve(emptySnapshot())

    await expect(deleting).resolves.toMatchObject({ sessionIds: ['session-1'] })
    await coordinator.sendPrompt({ sessionId: 'session-1', text: 'continue on new runtime' })

    expect(vi.mocked(created[0].runtime.sendPrompt)).not.toHaveBeenCalled()
    expect(vi.mocked(created[1].runtime.sendPrompt)).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        text: 'continue on new runtime'
      }),
      expect.any(String)
    )
    expect(onSessionUnavailable).not.toHaveBeenCalled()
    expect(afterSessionDelete).toHaveBeenCalledWith('session-1', true)
  })

  it('attempts every runtime quit teardown and preserves the surviving snapshot primary', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onDisconnected = vi.fn()
    const onSessionUnavailable = vi.fn()
    const onAllSessionsCancellationRequested = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      onDisconnected,
      onSessionUnavailable,
      { onAllSessionsCancellationRequested }
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()
    created[0].emitState({ cwd: '/surviving-old-runtime' })
    const activeShutdown = createDeferred<{ reaped: boolean }>()
    vi.mocked(created[0].runtime.shutdownForQuit).mockImplementationOnce(async () => {
      created[0].setStateSilently({ sessionId: undefined, sessionIds: [] })
      throw new Error('old shutdown failed')
    })
    vi.mocked(created[1].runtime.shutdownForQuit).mockReturnValueOnce(activeShutdown.promise)

    let settled = false
    const shuttingDown = coordinator.shutdownForQuit().finally(() => {
      settled = true
    })
    void shuttingDown.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(settled).toBe(false)
    expect(created[0].runtime.shutdownForQuit).toHaveBeenCalledOnce()
    expect(created[1].runtime.shutdownForQuit).toHaveBeenCalledOnce()
    expect(onAllSessionsCancellationRequested).toHaveBeenCalledOnce()
    expect(onAllSessionsCancellationRequested.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(created[0].runtime.shutdownForQuit).mock.invocationCallOrder[0]
    )
    activeShutdown.resolve({ reaped: true })
    await expect(shuttingDown).rejects.toThrow('old shutdown failed')
    expect(onSessionUnavailable).toHaveBeenCalledTimes(2)
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-1')
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-2')
    expect(onDisconnected).not.toHaveBeenCalled()
    expect(coordinator.getSnapshot()).toMatchObject({
      status: 'connected',
      cwd: '/surviving-old-runtime'
    })
    expect(created).toHaveLength(2)

    vi.mocked(created[0].runtime.shutdownForQuit).mockResolvedValueOnce({ reaped: true })
    await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
    expect(created[0].runtime.shutdownForQuit).toHaveBeenCalledTimes(2)
    expect(onAllSessionsCancellationRequested).toHaveBeenCalledTimes(2)
    expect(onDisconnected).toHaveBeenCalledOnce()
  })

  it('runs new sessions immediately and moves the old session after its active turn', async () => {
    const oldPrompt = createDeferred<{ stopReason: string }>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime(
        created.length === 0
          ? {
              frameworkId: 'claude-code',
              sessionIds: ['old-session'],
              callbacks,
              prompt: () => oldPrompt.promise
            }
          : { frameworkId: 'codex', sessionIds: ['new-session-1', 'new-session-2'], callbacks }
      )
      created.push(fake)
      return fake.runtime
    })

    const oldSession = await coordinator.createSession({ cwd: '/workspace' })
    const oldTurn = coordinator.sendPrompt({ sessionId: oldSession.sessionId, text: 'use a tool' })

    await coordinator.requestAgentFrameworkSwitch()
    const newSessions = await Promise.all([
      coordinator.createSession({ cwd: '/workspace' }),
      coordinator.createSession({ cwd: '/workspace' })
    ])
    await expect(
      coordinator.sendPrompt({ sessionId: newSessions[0].sessionId, text: 'new conversation' })
    ).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(newSessions.map((session) => session.frameworkId)).toEqual(['codex', 'codex'])
    expect(created).toHaveLength(2)
    expect(created[0].requestRetirement).toHaveBeenCalledOnce()
    expect(created[0].requestProviderReconnect).not.toHaveBeenCalled()
    expect(created[0].disconnect).not.toHaveBeenCalled()
    expect(coordinator.getSnapshot().sessionIds).toEqual([
      'old-session',
      'new-session-1',
      'new-session-2'
    ])

    oldPrompt.resolve({ stopReason: 'end_turn' })
    await expect(oldTurn).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(coordinator.getSnapshot().sessionIds).toEqual(['new-session-1', 'new-session-2'])

    await coordinator.resumeSession({
      sessionId: oldSession.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    await expect(
      coordinator.sendPrompt({ sessionId: oldSession.sessionId, text: 'continue on Codex' })
    ).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(vi.mocked(created[0].runtime.sendPrompt)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(created[1].runtime.resumeSession)).toHaveBeenCalledWith({
      sessionId: 'old-session',
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    expect(vi.mocked(created[1].runtime.sendPrompt)).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'old-session',
        text: 'continue on Codex'
      }),
      expect.any(String)
    )
  })

  it('invalidates the old framework context usage until the adopted session reports a new value', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`agent-session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })

    const session = await coordinator.createSession({ cwd: '/workspace' })
    created[0].emitState({
      contextUsageBySession: { [session.sessionId]: { used: 24000, size: 200000 } }
    })
    expect(coordinator.getSnapshot().contextUsageBySession).toEqual({
      [session.sessionId]: { used: 24000, size: 200000 }
    })

    await coordinator.requestAgentFrameworkSwitch()
    expect(coordinator.getSnapshot().contextUsageBySession).toEqual({})

    await coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: 'claude-code'
    })
    expect(coordinator.getSnapshot().contextUsageBySession).toEqual({})

    created[1].emitState({
      contextUsageBySession: { [session.sessionId]: { used: 18000, size: 128000 } }
    })
    expect(coordinator.getSnapshot().contextUsageBySession).toEqual({
      [session.sessionId]: { used: 18000, size: 128000 }
    })
  })

  it('hides a retiring framework context while its active prompt finishes', async () => {
    const oldPrompt = createDeferred<{ stopReason: string }>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`agent-session-${created.length + 1}`],
        callbacks,
        ...(created.length === 0 ? { prompt: () => oldPrompt.promise } : {})
      })
      created.push(fake)
      return fake.runtime
    })

    const session = await coordinator.createSession({ cwd: '/workspace' })
    created[0].emitState({
      contextUsageBySession: { [session.sessionId]: { used: 24000, size: 200000 } }
    })
    const turn = coordinator.sendPrompt({ sessionId: session.sessionId, text: 'continue' })

    await coordinator.requestAgentFrameworkSwitch()
    expect(coordinator.getSnapshot().contextUsageBySession).toEqual({})

    created[0].emitState({
      contextUsageBySession: { [session.sessionId]: { used: 26000, size: 200000 } }
    })
    expect(coordinator.getSnapshot().contextUsageBySession).toEqual({})

    oldPrompt.resolve({ stopReason: 'end_turn' })
    await turn
  })

  it('namespaces events and routes permission responses to their owning runtime', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const forwardedEvents: AcpRuntimeEvent[] = []
    const settleAuthorization = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      },
      {
        onEvent: (event) => forwardedEvents.push(event),
        onPermissionSettled: (requestId, state) =>
          settleAuthorization('agent-tool', requestId, state)
      }
    )

    await coordinator.createSession()
    await coordinator.requestAgentFrameworkSwitch()
    expect(coordinator.getSnapshot().sessionIds).toEqual([])
    await coordinator.createSession()

    const event = (sessionId: string): AcpRuntimeEvent => ({
      id: 'acp-event-1',
      timestamp: 1,
      kind: 'system',
      level: 'info',
      sessionId,
      title: 'event'
    })
    created[0].emitEvent(event('session-1'))
    created[1].emitEvent(event('session-2'))

    expect(forwardedEvents.map((item) => item.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'acp-event-1')),
      expect.stringMatching(runtimeEventId(2, 'acp-event-1'))
    ])
    expect(coordinator.getSnapshot().events.map((item) => item.id)).toEqual([
      expect.stringMatching(runtimeEventId(1, 'acp-event-1')),
      expect.stringMatching(runtimeEventId(2, 'acp-event-1'))
    ])

    const permission: AcpPermissionRequest = {
      requestId: 'permission-1',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run tool',
      options: []
    }
    created[0].emitPermission(permission)
    expect(coordinator.getSnapshot().sessionIds).toContain('session-1')
    await coordinator.respondToPermission({ requestId: permission.requestId, cancelled: true })

    expect(created[0].respondToPermission).toHaveBeenCalledWith({
      requestId: 'permission-1',
      cancelled: true
    })
    expect(created[1].respondToPermission).not.toHaveBeenCalled()
    expect(settleAuthorization).toHaveBeenCalledWith(
      'agent-tool',
      permission.requestId,
      'cancelled'
    )

    await expect(
      coordinator.requestUserInput({
        sessionId: 'session-1',
        questions: [
          {
            question: 'Which approach?',
            options: [{ label: 'Minimal' }, { label: 'Expanded' }]
          }
        ]
      })
    ).resolves.toEqual({ action: 'answered', answer: 'Minimal' })
    expect(created[0].requestUserInput).toHaveBeenCalledOnce()
    expect(created[1].requestUserInput).not.toHaveBeenCalled()
  })

  it('does not reuse persisted event namespaces across coordinator lifetimes', async () => {
    const createCoordinator = (): {
      coordinator: AcpRuntimeCoordinator
      created: ReturnType<typeof createFakeRuntime>[]
      forwardedEvents: AcpRuntimeEvent[]
    } => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const forwardedEvents: AcpRuntimeEvent[] = []
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) => {
          const fake = createFakeRuntime({
            frameworkId: 'codex',
            sessionIds: ['session-1'],
            callbacks
          })
          created.push(fake)
          return fake.runtime
        },
        { onEvent: (event) => forwardedEvents.push(event) }
      )

      return { coordinator, created, forwardedEvents }
    }
    const event: AcpRuntimeEvent = {
      id: 'acp-event-1',
      timestamp: 1,
      kind: 'system',
      level: 'info',
      sessionId: 'session-1',
      title: 'event'
    }
    const first = createCoordinator()
    const second = createCoordinator()

    await first.coordinator.createSession()
    await second.coordinator.createSession()
    first.created[0].emitEvent(event)
    second.created[0].emitEvent(event)

    expect(first.forwardedEvents[0].id).not.toBe(second.forwardedEvents[0].id)
  })

  it('pins each activity workflow to the runtime generation active when it starts', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      created.push(fake)
      return fake.runtime
    })
    const oldActivityStarted = createDeferred()
    const releaseOldActivity = createDeferred()
    let oldBackendId: string | undefined
    let newBackendId: string | undefined

    const oldActivity = coordinator.withActivity({}, async (runtime) => {
      oldActivityStarted.resolve()
      await releaseOldActivity.promise
      oldBackendId = runtime.captureBackend?.().backendId
      await runtime.beginProviderTurnObservation?.({
        providerSessionId: 'reviewer-old',
        cwd: '/workspace'
      })
      await runtime.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
    })
    await oldActivityStarted.promise

    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.withActivity({}, async (runtime) => {
      newBackendId = runtime.captureBackend?.().backendId
      await runtime.beginProviderTurnObservation?.({
        providerSessionId: 'reviewer-new',
        cwd: '/workspace'
      })
      return runtime.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
    })
    releaseOldActivity.resolve()
    await oldActivity

    expect(vi.mocked(created[0].runtime.buildReviewerSession)).toHaveBeenCalledOnce()
    expect(vi.mocked(created[1].runtime.buildReviewerSession)).toHaveBeenCalledOnce()
    expect(created[0].beginProviderTurnObservation).toHaveBeenCalledWith({
      providerSessionId: 'reviewer-old',
      cwd: '/workspace'
    })
    expect(created[1].beginProviderTurnObservation).toHaveBeenCalledWith({
      providerSessionId: 'reviewer-new',
      cwd: '/workspace'
    })
    expect(oldBackendId).toBe('claude-code:owned')
    expect(newBackendId).toBe('codex:owned')
  })

  it.each(['direct', 'activity'] as const)(
    'preserves application admission rejection through %s dispatch',
    async (route) => {
      let fake!: ReturnType<typeof createFakeRuntime>
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        fake = createFakeRuntime({ frameworkId: 'codex', sessionIds: ['session-1'], callbacks })
        return fake.runtime
      })
      await coordinator.createSession({ cwd: '/workspace' })
      const failure = new Error('Reviewed conversation changed before admission')
      const onPromptAdmitted = vi.fn(async () => {
        throw failure
      })
      const send = (
        runtime: Pick<AcpRuntime, 'sendApplicationPrompt'>
      ): ReturnType<AcpRuntime['sendApplicationPrompt']> =>
        runtime.sendApplicationPrompt(
          {
            sessionId: 'session-1',
            text: '[Auditor] fix',
            provenanceContext: { promptMessageId: 'correction' }
          },
          {
            kind: 'application',
            feature: 'reviewer',
            purpose: 'correction',
            causeReviewId: 'review'
          },
          { onPromptAdmitted }
        )
      await expect(
        route === 'direct' ? send(coordinator) : coordinator.withActivity({}, send)
      ).rejects.toBe(failure)
      expect(onPromptAdmitted).toHaveBeenCalledOnce()
      expect(fake.runtime.sendApplicationPrompt).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(Object),
        expect.objectContaining({
          promptAttemptId: expect.any(String),
          onPromptAdmitted: expect.any(Function)
        })
      )
    }
  )

  it.each([false, true])(
    'lazily adopts the main session on the pinned runtime (retired=%s)',
    async (retired) => {
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: created.length === 0 ? ['old-session'] : ['unused-session'],
          callbacks
        })
        created.push(fake)
        return fake.runtime
      })
      await coordinator.createSession({ cwd: '/workspace' })
      await coordinator.requestAgentFrameworkSwitch()
      const resumeObserver = vi.fn(async () => undefined)
      const admissionGuard = vi.fn(async () => undefined)
      coordinator.setSessionResumeObserver(resumeObserver)
      coordinator.setPromptAdmissionGuard(admissionGuard)

      await coordinator.withActivity(
        {
          session: {
            sessionId: 'old-session',
            cwd: '/workspace',
            projectId: 'project-1',
            memoryEnabled: false,
            previousFrameworkId: 'claude-code',
            specialistId: 'specialist-new',
            specialistBindingPending: true,
            historyPreamble: 'prior transcript'
          }
        },
        async (runtime) => {
          await runtime.buildReviewerSession({ cwd: '/workspace', mcpServers: [] })
          expect(vi.mocked(created[1].runtime.resumeSession)).not.toHaveBeenCalled()
          if (retired) await coordinator.requestAgentFrameworkSwitch()
          await runtime.sendApplicationPrompt(
            { sessionId: 'old-session', text: '[Auditor] fix this' },
            {
              kind: 'application',
              feature: 'reviewer',
              purpose: 'correction',
              causeReviewId: 'review-1'
            }
          )
        }
      )

      expect(vi.mocked(created[1].runtime.resumeSession)).toHaveBeenCalledWith({
        sessionId: 'old-session',
        cwd: '/workspace',
        projectId: 'project-1',
        memoryEnabled: false,
        previousFrameworkId: 'claude-code',
        specialistId: 'specialist-new',
        specialistBindingPending: true
      })
      expect(resumeObserver).toHaveBeenCalledOnce()
      expect(admissionGuard).toHaveBeenCalledWith('old-session')
      expect(vi.mocked(created[1].runtime.sendApplicationPrompt)).toHaveBeenCalledWith(
        {
          sessionId: 'old-session',
          text: '[Auditor] fix this',
          historyPreamble: 'prior transcript',
          contextReset: true,
          provenanceContext: { promptMessageId: expect.stringMatching(/^prompt-/u) }
        },
        {
          kind: 'application',
          feature: 'reviewer',
          purpose: 'correction',
          causeReviewId: 'review-1'
        },
        { promptAttemptId: 'prompt-attempt-1', onPromptAdmitted: undefined }
      )
      expect(vi.mocked(created[0].runtime.sendPrompt)).not.toHaveBeenCalled()
    }
  )

  it('blocks a scoped application prompt when an attached Session still has a pending binding', async () => {
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId: 'claude-code',
        sessionIds: ['session-1'],
        callbacks
      })
      return created.runtime
    })
    await coordinator.createSession({ cwd: '/workspace' })
    coordinator.setPromptAdmissionGuard(async () => {
      throw new Error('The selected Specialist is saved but has not been applied yet.')
    })

    await expect(
      coordinator.withActivity(
        {
          session: {
            sessionId: 'session-1',
            cwd: '/workspace',
            specialistId: 'specialist-new',
            specialistBindingPending: true
          }
        },
        (runtime) =>
          runtime.sendApplicationPrompt(
            { sessionId: 'session-1', text: '[Auditor] fix this' },
            {
              kind: 'application',
              feature: 'reviewer',
              purpose: 'correction',
              causeReviewId: 'review-1'
            }
          )
      )
    ).rejects.toThrow('has not been applied yet')

    expect(vi.mocked(created.runtime.resumeSession)).not.toHaveBeenCalled()
    expect(vi.mocked(created.runtime.sendApplicationPrompt)).not.toHaveBeenCalled()
  })

  it('removes a runtime from aggregation after its retirement completes', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onSessionUnavailable = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: created.length === 0 ? 'claude-code' : 'codex',
          sessionIds: [`session-${created.length + 1}`],
          callbacks
        })
        fake.requestRetirement.mockImplementation(async () => {
          callbacks.onRetired?.()
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      undefined,
      onSessionUnavailable
    )

    await coordinator.createSession()
    created[0].emitEvent({
      id: 'old-event',
      timestamp: 1,
      kind: 'system',
      level: 'info',
      sessionId: 'session-1',
      title: 'old generation'
    })
    await coordinator.requestAgentFrameworkSwitch()

    expect(coordinator.getSnapshot().events).toEqual([])
    expect(coordinator.getSnapshot().sessionIds).toEqual([])
    expect(onSessionUnavailable).toHaveBeenCalledOnce()
    expect(onSessionUnavailable).toHaveBeenCalledWith('session-1')
  })

  it('projects connection status from each session owning runtime', async () => {
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId: created.length === 0 ? 'claude-code' : 'codex',
        sessionIds: [`session-${created.length + 1}`],
        callbacks
      })
      fake.requestRetirement.mockImplementation(async () => callbacks.onRetired?.())
      created.push(fake)
      return fake.runtime
    })

    await coordinator.createSession()
    created[0].emitState({ status: 'error', error: 'old runtime failed' })
    await coordinator.requestAgentFrameworkSwitch()
    await coordinator.createSession()

    expect(coordinator.getSnapshot()).toMatchObject({
      status: 'connected',
      sessionConnectionStatuses: {
        'session-1': 'error',
        'session-2': 'connected'
      }
    })
  })
})

it('queries Side chat interaction authority on the session owner after framework retirement', async () => {
  const oldPrompt = createDeferred<{ stopReason: string }>()
  const created: ReturnType<typeof createFakeRuntime>[] = []
  const checks: ReturnType<typeof vi.fn>[] = []
  const coordinator = new AcpRuntimeCoordinator((callbacks) => {
    const index = created.length
    const fake = createFakeRuntime({
      frameworkId: index === 0 ? 'claude-code' : 'codex',
      sessionIds: [`side-admission-${index}`],
      callbacks,
      ...(index === 0 ? { prompt: () => oldPrompt.promise } : {})
    })
    const check = vi.fn(() => index === 0)
    Object.assign(fake.runtime, { hasPendingSideChatInteraction: check })
    checks.push(check)
    created.push(fake)
    return fake.runtime
  })
  const old = await coordinator.createSession({ cwd: '/workspace' })
  const turn = coordinator.sendPrompt({ sessionId: old.sessionId, text: 'keep old runtime alive' })
  await coordinator.requestAgentFrameworkSwitch()
  const current = await coordinator.createSession({ cwd: '/workspace' })
  expect(coordinator.hasPendingSideChatInteraction(old.sessionId)).toBe(true)
  expect(coordinator.hasPendingSideChatInteraction(current.sessionId)).toBe(false)
  expect(checks[0]).toHaveBeenCalledWith(old.sessionId)
  expect(checks[1]).toHaveBeenCalledWith(current.sessionId)
  oldPrompt.resolve({ stopReason: 'end_turn' })
  await turn
})

it.each(['timeout', 'thrown preparation', 'rejected cancellation'] as const)(
  'resumes ACP prompts through desktop transport after aborting %s with late cancellation',
  async (outcome) => {
    const { hasPendingLifecycleSettlement, waitForLifecycleSettlement } =
      await import('../lifecycle-settlement')
    const prompt = createDeferred<{ stopReason: string }>()
    const cancellation = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        callbacks,
        frameworkId: 'opencode',
        sessionIds: ['desktop-existing', 'desktop-new'],
        prompt: () => prompt.promise
      })
      fake.cancelPrompt.mockImplementation(async () => {
        try {
          await cancellation.promise
          return fake.runtime.getSnapshot()
        } finally {
          prompt.resolve({ stopReason: 'cancelled' })
        }
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()
    const releaseAdmission = vi.fn()
    const abortPreparation = vi.fn(() => coordinator.abortQuitPreparation())
    const host = await startDesktopRuntimeTransport({
      version: 'test',
      launch: 'desktop',
      events: new ApplicationEventHub(),
      commands: {
        commandNames: () => ['acp:send-prompt'],
        invoke: async (_name, invocation) =>
          coordinator.sendPrompt(invocation.args[0] as AcpPromptRequest)
      },
      createLifecycle: () =>
        createDesktopRuntimeLifecycle({
          detectActiveSessions: () => [],
          hasActiveReviewerWork: () => false,
          getActiveSettingsInstallId: () => undefined,
          isMigrationInProgress: () => false,
          hasActivePackageTransfer: () => false,
          holdSettingsInstallAdmission: () => releaseAdmission,
          prepareForQuit: async () => {
            const result = await coordinator.prepareForQuit(10)
            if (outcome === 'thrown preparation') throw new Error('quit persistence failed')
            return result
          },
          abortQuitPreparation: abortPreparation
        })
    })
    let client: Awaited<ReturnType<typeof connectDesktopRuntime>> | undefined
    let turn: Promise<unknown> | undefined
    try {
      client = await connectDesktopRuntime({
        endpoint: host.endpoint,
        onEvent: vi.fn(),
        onDisconnect: vi.fn()
      })
      const clientId = randomUUID()
      const send = (text: string): Promise<unknown> =>
        client!.invoke(clientId, 'acp:send-prompt', [{ sessionId: session.sessionId, text }])
      turn = send('work before quit')
      await vi.waitFor(() => expect(created[0].sendPrompt).toHaveBeenCalledOnce())
      await client.lifecycle({ operation: 'hold' })
      const work = (await client.lifecycle({ operation: 'inspect' })) as { fingerprint: string }
      const preparation = client.lifecycle({ operation: 'prepare', fingerprint: work.fingerprint })
      if (outcome !== 'thrown preparation') await expect(preparation).resolves.toBe('timeout')
      else await expect(preparation).rejects.toThrow('quit persistence failed')
      expect(hasPendingLifecycleSettlement()).toBe(true)
      await expect(client.lifecycle({ operation: 'abort' })).resolves.toBeNull()
      expect(abortPreparation).toHaveBeenCalledOnce()
      expect(releaseAdmission).not.toHaveBeenCalled()
      await expect(send('blocked during late cancellation')).rejects.toThrow('quitting')
      expect(created[0].sendPrompt).toHaveBeenCalledOnce()
      if (outcome === 'rejected cancellation') cancellation.reject(new Error('late cancel failed'))
      else cancellation.resolve()
      await turn
      await waitForLifecycleSettlement()
      await vi.waitFor(() => expect(releaseAdmission).toHaveBeenCalledOnce())
      await expect(send('continue after cancelled quit')).resolves.toMatchObject({
        stopReason: 'cancelled'
      })
      expect(created[0].sendPrompt).toHaveBeenCalledTimes(2)
      expect(coordinator.getSnapshot().sessionIds).toContain(session.sessionId)
      await expect(coordinator.createSession()).resolves.toMatchObject({ sessionId: 'desktop-new' })
    } finally {
      cancellation.resolve()
      prompt.resolve({ stopReason: 'cancelled' })
      await turn?.catch(() => undefined)
      await waitForLifecycleSettlement()
      client?.close()
      await host.close()
    }
  }
)

it('does not reopen a newer quit when an older cancelled cleanup settles', async () => {
  const { trackLifecycleSettlement, waitForLifecycleSettlement } =
    await import('../lifecycle-settlement')
  const cleanup = createDeferred<void>()
  const coordinator = new AcpRuntimeCoordinator(
    (callbacks) =>
      createFakeRuntime({ callbacks, frameworkId: 'opencode', sessionIds: ['after-cancel'] })
        .runtime
  )
  await coordinator.prepareForQuit()
  trackLifecycleSettlement(cleanup.promise)
  coordinator.abortQuitPreparation()
  await expect(coordinator.createSession()).rejects.toThrow('quitting')
  await coordinator.prepareForQuit()
  cleanup.resolve()
  await waitForLifecycleSettlement()
  await Promise.resolve()
  await expect(coordinator.createSession()).rejects.toThrow('quitting')
  coordinator.abortQuitPreparation()
  await expect(coordinator.createSession()).resolves.toHaveProperty('sessionId')
})

it('defers cancelled quit admission until late cleanup settles', async () => {
  const { BackendShutdownCoordinator, UPDATE_SHUTDOWN_BUDGET_MS } =
    await import('../lifecycle-shutdown')
  vi.useFakeTimers()
  const cleanup = createDeferred<{ reaped: boolean }>()
  const created: ReturnType<typeof createFakeRuntime>[] = []
  const coordinator = new AcpRuntimeCoordinator((callbacks) => {
    const fake = createFakeRuntime({
      frameworkId: 'opencode',
      sessionIds: [`new-${created.length}`],
      callbacks
    })
    created.push(fake)
    return fake.runtime
  })
  try {
    const target: AcpSessionAgentTarget = {
      frameworkId: 'opencode',
      providerId: 'provider',
      reasoningEffort: 'default'
    }
    await coordinator.createSession({ agentTarget: target })
    vi.mocked(created.at(-1)!.runtime.shutdownForUpdateGate).mockReturnValue(cleanup.promise)
    const shutdown = new BackendShutdownCoordinator({
      runtime: coordinator,
      notebook: {
        shutdownAll: async () => ({ reaped: true }),
        dispose: async () => ({ reaped: true })
      },
      sideChat: { suspendAll: async () => {}, shutdown: async () => {} }
    })
    await expect(coordinator.prepareForQuit()).resolves.toBe('completed')
    const preparation = shutdown.runForQuitPreparation()
    await vi.advanceTimersByTimeAsync(UPDATE_SHUTDOWN_BUDGET_MS)
    await expect(preparation).resolves.toBe('timeout')
    coordinator.abortQuitPreparation()
    await expect(coordinator.createSession({ agentTarget: target })).rejects.toThrow('quitting')
    cleanup.resolve({ reaped: true })
    await vi.advanceTimersByTimeAsync(0)
    const next = await coordinator.createSession({ agentTarget: target })
    expect(coordinator.getSnapshot().sessionIds).toContain(next.sessionId)
    await coordinator.sendPrompt({ sessionId: next.sessionId, text: 'continue after refused quit' })
    expect(created.at(-1)!.sendPrompt).toHaveBeenCalledOnce()
    cleanup.resolve({ reaped: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(coordinator.getSnapshot().sessionIds).toContain(next.sessionId)
  } finally {
    cleanup.resolve({ reaped: true })
    vi.useRealTimers()
  }
})

it.each(['reaped', 'unreaped', 'rejected'] as const)(
  'keeps new session routing and its next quit owner after late %s cleanup',
  async (outcome) => {
    const { BackendShutdownCoordinator, UPDATE_SHUTDOWN_BUDGET_MS } =
      await import('../lifecycle-shutdown')
    const child = spawn(process.execPath, ['-e', 'process.on("message", () => process.exit(0))'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true
    })
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('exit', resolve)
      child.once('error', reject)
    })
    const stopChild = async (): Promise<{ reaped: boolean }> => {
      if (child.connected) child.send('stop')
      expect(await exited).toBe(0)
      return { reaped: true }
    }
    vi.useFakeTimers()
    const cleanup = createDeferred<{ reaped: boolean }>()
    const prompt = createDeferred<{ stopReason: string }>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const onDisconnected = vi.fn()
    const coordinator = new AcpRuntimeCoordinator(
      (callbacks) => {
        const fake = createFakeRuntime({
          frameworkId: 'opencode',
          sessionIds: [`late-${created.length}`],
          callbacks,
          prompt: () => prompt.promise
        })
        created.push(fake)
        return fake.runtime
      },
      {},
      '',
      undefined,
      onDisconnected
    )
    try {
      const target: AcpSessionAgentTarget = {
        frameworkId: 'opencode',
        providerId: 'provider',
        reasoningEffort: 'default'
      }
      const old = await coordinator.createSession({ agentTarget: target })
      const oldRuntime = created.at(-1)!
      vi.mocked(oldRuntime.runtime.shutdownForUpdateGate).mockReturnValueOnce(cleanup.promise)
      const shutdown = new BackendShutdownCoordinator({
        runtime: coordinator,
        notebook: {
          shutdownAll: async () => ({ reaped: true }),
          dispose: async () => ({ reaped: true })
        },
        sideChat: { suspendAll: async () => {}, shutdown: async () => {} }
      })
      await expect(coordinator.prepareForQuit()).resolves.toBe('completed')
      const preparation = shutdown.runForQuitPreparation()
      await vi.advanceTimersByTimeAsync(UPDATE_SHUTDOWN_BUDGET_MS)
      await expect(preparation).resolves.toBe('timeout')
      coordinator.abortQuitPreparation()
      await expect(coordinator.createSession({ agentTarget: target })).rejects.toThrow('quitting')
      await expect(
        coordinator.sendPrompt({ sessionId: old.sessionId, text: 'blocked during cleanup' })
      ).rejects.toThrow('quitting')
      if (outcome === 'rejected') cleanup.reject(new Error('old cleanup rejected'))
      else cleanup.resolve({ reaped: outcome === 'reaped' })
      await vi.advanceTimersByTimeAsync(0)
      onDisconnected.mockClear()
      const next = await coordinator.createSession({ agentTarget: target })
      const nextRuntime = created.at(-1)!
      expect(nextRuntime).not.toBe(oldRuntime)
      vi.mocked(nextRuntime.runtime.shutdownForQuit).mockImplementationOnce(stopChild)
      nextRuntime.cancelPrompt.mockImplementationOnce(async () => {
        prompt.resolve({ stopReason: 'cancelled' })
        return nextRuntime.runtime.getSnapshot()
      })
      const turn = coordinator.sendPrompt({
        sessionId: next.sessionId,
        text: 'work during old cleanup'
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(next.sessionId)
      if (outcome === 'rejected') cleanup.reject(new Error('old cleanup rejected'))
      else cleanup.resolve({ reaped: outcome === 'reaped' })
      await vi.advanceTimersByTimeAsync(0)
      expect(onDisconnected).not.toHaveBeenCalled()
      expect(coordinator.getSnapshot().sessionIds).toContain(next.sessionId)
      expect(coordinator.getSnapshot().sessionIds.includes(old.sessionId)).toBe(
        outcome !== 'reaped'
      )
      await coordinator.cancelPrompt({ sessionId: next.sessionId })
      expect(nextRuntime.cancelPrompt).toHaveBeenCalledWith({ sessionId: next.sessionId })
      await turn
      await coordinator.sendPrompt({ sessionId: next.sessionId, text: 'send after late cleanup' })
      expect(nextRuntime.sendPrompt).toHaveBeenCalledTimes(2)
      expect(child.exitCode).toBeNull()
      await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
      expect(nextRuntime.runtime.shutdownForQuit).toHaveBeenCalledOnce()
      expect(oldRuntime.runtime.shutdownForQuit).toHaveBeenCalledTimes(outcome === 'reaped' ? 0 : 1)
      expect(child.exitCode).toBe(0)
      expect(coordinator.getSnapshot().sessionIds).toEqual([])
      expect(onDisconnected).toHaveBeenCalledOnce()
      await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
      expect(nextRuntime.runtime.shutdownForQuit).toHaveBeenCalledOnce()
    } finally {
      cleanup.resolve({ reaped: true })
      prompt.resolve({ stopReason: 'cancelled' })
      vi.useRealTimers()
      await stopChild()
    }
  }
)

describe('bounded ACP admission fences', () => {
  const makeCoordinator = (
    options: { prompt?: () => Promise<{ stopReason: string }>; neverCancel?: boolean } = {}
  ): { coordinator: AcpRuntimeCoordinator; fakes: ReturnType<typeof createFakeRuntime>[] } => {
    const fakes: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        callbacks,
        frameworkId: 'opencode',
        sessionIds: [`s-${fakes.length}-a`, `s-${fakes.length}-b`, `s-${fakes.length}-c`],
        ...(options.prompt ? { prompt: options.prompt } : {})
      })
      if (options.neverCancel) fake.cancelPrompt.mockImplementation(() => new Promise(() => {}))
      fakes.push(fake)
      return fake.runtime
    })
    return { coordinator, fakes }
  }

  it('reopens admission after an update gate teardown never settles', async () => {
    const { BackendShutdownCoordinator } = await import('../lifecycle-shutdown')
    vi.useFakeTimers()
    try {
      const { coordinator } = makeCoordinator()
      const session = await coordinator.createSession()
      const shutdown = new BackendShutdownCoordinator({
        runtime: coordinator,
        notebook: {
          shutdownAll: () => new Promise(() => {}),
          dispose: async () => ({ reaped: true })
        },
        sideChat: { suspendAll: async () => {}, shutdown: async () => {} }
      })
      const gate = shutdown.runForUpdateGate(20)
      await vi.advanceTimersByTimeAsync(20)
      await expect(gate).resolves.toMatchObject({ completed: false })
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(coordinator.createSession()).resolves.toHaveProperty('sessionId')
      await expect(
        coordinator.sendPrompt({ sessionId: session.sessionId, text: 'after abandoned gate' })
      ).resolves.toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks new sessions while an update gate is still within its budget', async () => {
    const { BackendShutdownCoordinator } = await import('../lifecycle-shutdown')
    vi.useFakeTimers()
    try {
      const { coordinator } = makeCoordinator()
      const shutdown = new BackendShutdownCoordinator({
        runtime: coordinator,
        notebook: {
          shutdownAll: () => new Promise(() => {}),
          dispose: async () => ({ reaped: true })
        },
        sideChat: { suspendAll: async () => {}, shutdown: async () => {} }
      })
      void shutdown.runForUpdateGate(10_000)
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(coordinator.createSession()).rejects.toThrow('finishing a background cleanup')
    } finally {
      await vi.advanceTimersByTimeAsync(60_000)
      vi.useRealTimers()
    }
  })

  it('reopens admission after a cancelled quit whose cancellation never settles', async () => {
    vi.useFakeTimers()
    try {
      const prompt = createDeferred<{ stopReason: string }>()
      const { coordinator, fakes } = makeCoordinator({
        prompt: () => prompt.promise,
        neverCancel: true
      })
      const session = await coordinator.createSession()
      void coordinator
        .sendPrompt({ sessionId: session.sessionId, text: 'long work' })
        .catch(() => undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(fakes[0].sendPrompt).toHaveBeenCalledOnce()
      const preparation = coordinator.prepareForQuit(10)
      await vi.advanceTimersByTimeAsync(10)
      await expect(preparation).resolves.toBe('timeout')
      coordinator.abortQuitPreparation()
      await expect(coordinator.createSession()).rejects.toThrow('quitting')
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(coordinator.createSession()).resolves.toHaveProperty('sessionId')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps rejecting prompts after a committed quit', async () => {
    vi.useFakeTimers()
    try {
      const { coordinator } = makeCoordinator()
      const session = await coordinator.createSession()
      await coordinator.prepareForQuit()
      await coordinator.shutdownForQuit()
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(coordinator.createSession()).rejects.toThrow('quitting')
      await expect(
        coordinator.sendPrompt({ sessionId: session.sessionId, text: 'after quit' })
      ).rejects.toThrow('quitting')
    } finally {
      vi.useRealTimers()
    }
  })
})

it('admits a new Codex runtime after cancelled quit cleanup settles', async () => {
  const { BackendShutdownCoordinator, UPDATE_SHUTDOWN_BUDGET_MS } =
    await import('../lifecycle-shutdown')
  vi.useFakeTimers()
  const cleanup = createDeferred<{ reaped: boolean }>()
  const created: ReturnType<typeof createFakeRuntime>[] = []
  const coordinator = new AcpRuntimeCoordinator((callbacks) => {
    const fake = createFakeRuntime({
      frameworkId: 'codex',
      sessionIds: [`old-${created.length}`, `new-${created.length}`],
      callbacks
    })
    created.push(fake)
    return fake.runtime
  })
  try {
    const target: AcpSessionAgentTarget = {
      frameworkId: 'codex',
      providerId: 'provider',
      reasoningEffort: 'default'
    }
    await coordinator.createSession({ agentTarget: target })
    vi.mocked(created.at(-1)!.runtime.shutdownForUpdateGate).mockReturnValue(cleanup.promise)
    const shutdown = new BackendShutdownCoordinator({
      runtime: coordinator,
      notebook: {
        shutdownAll: async () => ({ reaped: true }),
        dispose: async () => ({ reaped: true })
      },
      sideChat: { suspendAll: async () => {}, shutdown: async () => {} }
    })
    await expect(coordinator.prepareForQuit()).resolves.toBe('completed')
    const preparation = shutdown.runForQuitPreparation()
    await vi.advanceTimersByTimeAsync(UPDATE_SHUTDOWN_BUDGET_MS)
    await expect(preparation).resolves.toBe('timeout')
    coordinator.abortQuitPreparation()
    await expect(coordinator.createSession({ agentTarget: target })).rejects.toThrow('quitting')
    cleanup.resolve({ reaped: true })
    await vi.advanceTimersByTimeAsync(0)
    const countBeforeNewSession = created.length
    const next = await coordinator.createSession({ agentTarget: target })
    expect(created.length).toBe(countBeforeNewSession + 1)
    expect(coordinator.getSnapshot().sessionIds).toContain(next.sessionId)
    await coordinator.sendPrompt({ sessionId: next.sessionId, text: 'continue after refused quit' })
    expect(created.at(-1)!.sendPrompt).toHaveBeenCalledOnce()
    cleanup.resolve({ reaped: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(coordinator.getSnapshot().sessionIds).toContain(next.sessionId)
  } finally {
    cleanup.resolve({ reaped: true })
    vi.useRealTimers()
  }
})

describe.each([
  { path: 'claude-code', frameworkId: 'claude-code' },
  { path: 'opencode', frameworkId: 'opencode' },
  { path: 'codex-response', frameworkId: 'codex' },
  { path: 'codex-bridge', frameworkId: 'codex' }
] as const)('$path coordinator admission ownership', ({ path, frameworkId }) => {
  it.each(['before admission', 'during validation'] as const)(
    'serializes an external resume started %s with the scoped continuation resume',
    async (timing) => {
      const resumeEntered = createDeferred<void>()
      const resumeFinished = createDeferred<void>()
      const turnFinished = createDeferred<unknown>()
      let created!: ReturnType<typeof createFakeRuntime>
      let resumes = 0
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          beforeResume: async () => {
            if (++resumes !== 1) return
            resumeEntered.resolve()
            await resumeFinished.promise
          },
          prompt: () => turnFinished.promise
        })
        return created.runtime
      })
      const session = await coordinator.createSession({ cwd: '/workspace' })
      const request = { sessionId: session.sessionId, cwd: '/workspace' }
      let external: Promise<unknown> | undefined
      if (timing === 'before admission') {
        external = coordinator.resumeSession(request)
        await resumeEntered.promise
      }
      const accepted = coordinator.startContinuationWhenDispatchAdmitted(
        { sessionId: session.sessionId, text: 'parent message' },
        async (resume) => {
          await resume(request)
        }
      )
      await resumeEntered.promise
      if (timing === 'during validation') external = coordinator.resumeSession(request)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(created.resumeSession).toHaveBeenCalledTimes(1)
      resumeFinished.resolve()
      await expect(accepted).resolves.toBe('provider_prompt_accepted')
      expect(created.resumeSession).toHaveBeenCalledTimes(timing === 'before admission' ? 2 : 1)
      turnFinished.resolve({ stopReason: 'end_turn' })
      await external
      expect(created.resumeSession).toHaveBeenCalledTimes(2)
    }
  )

  it.each(['delete', 'cancel', 'handoff'] as const)(
    'fences a scoped continuation resume superseded by %s',
    async (operation) => {
      const resumeAttached = createDeferred<void>()
      const resumeFinished = createDeferred<void>()
      let created!: ReturnType<typeof createFakeRuntime>
      let resumes = 0
      const observer = vi.fn(async () => undefined)
      const pauseResume = async (): Promise<void> => {
        if (++resumes !== 1) return
        resumeAttached.resolve()
        await resumeFinished.promise
      }
      const coordinator = new AcpRuntimeCoordinator((callbacks) => {
        created = createFakeRuntime({
          frameworkId,
          sessionIds: ['session-1'],
          callbacks,
          afterResumeAttached: pauseResume
        })
        return created.runtime
      })
      coordinator.setSessionResumeObserver(observer)
      const session = await coordinator.createSession({ cwd: '/workspace' })
      const request = { sessionId: session.sessionId, cwd: '/workspace' }
      const accepted = coordinator.startContinuationWhenDispatchAdmitted(
        { sessionId: session.sessionId, text: 'parent message' },
        async (resume) => {
          await resume(request)
        }
      )
      const rejected = expect(accepted).rejects.toThrow()
      await resumeAttached.promise
      if (operation === 'delete') await coordinator.deleteSession(request)
      else if (operation === 'cancel') await coordinator.cancelPrompt(request)
      else await coordinator.stopPromptForHandoff(session.sessionId)
      const external = operation === 'delete' ? undefined : coordinator.resumeSession(request)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(created.resumeSession).toHaveBeenCalledTimes(1)
      expect(observer).not.toHaveBeenCalled()
      resumeFinished.resolve()
      await rejected
      await external
      expect(created.sendAppContinuation).not.toHaveBeenCalled()
      if (operation === 'delete') {
        expect(observer).not.toHaveBeenCalled()
        expect(coordinator.getSnapshot().sessionIds).not.toContain(session.sessionId)
      } else {
        expect(created.resumeSession).toHaveBeenCalledTimes(2)
        expect(observer).toHaveBeenCalledOnce()
      }
    }
  )

  it.each(['delete', 'cancel', 'cleanup retry'] as const)(
    'cleans an incoming targeted runtime after scoped resume is superseded by %s',
    async (operation) => {
      const attached = createDeferred<void>()
      const finishResume = createDeferred<void>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const coordinator = new AcpRuntimeCoordinator((callbacks, _grants, target) => {
        const fake = createFakeRuntime({
          frameworkId,
          sessionIds: target?.model === 'incoming' ? ['sibling'] : ['session-1'],
          callbacks,
          afterResumeAttached: async () => {
            if (target?.model !== 'incoming') return
            attached.resolve()
            await finishResume.promise
          }
        })
        if (frameworkId === 'codex') {
          Object.assign(fake.runtime, {
            releaseSessionForTransfer: vi.fn(async () => {
              fake.setStateSilently({ sessionIds: [], sessionId: undefined })
              return 'provider-session-1'
            })
          })
        }
        created.push(fake)
        return fake.runtime
      })
      const target = {
        frameworkId,
        providerId: 'provider',
        model: 'original',
        reasoningEffort: 'high' as const
      }
      const session = await coordinator.createSession({ cwd: '/workspace', agentTarget: target })
      const owner = created.at(-1)!
      const observer = vi.fn(async () => undefined)
      coordinator.setSessionResumeObserver(observer)
      const accepted = coordinator.startContinuationWhenDispatchAdmitted(
        { sessionId: session.sessionId, text: 'parent message' },
        async (resume) => {
          await resume({
            sessionId: session.sessionId,
            cwd: '/workspace',
            agentTarget: { ...target, model: 'incoming' }
          })
        }
      )
      const rejected = expect(accepted).rejects.toThrow()
      await attached.promise
      const incoming = created.at(-1)!
      expect(incoming).not.toBe(owner)
      if (frameworkId !== 'opencode') {
        await coordinator.createSession({
          cwd: '/workspace',
          agentTarget: { ...target, model: 'incoming' }
        })
        expect(incoming.runtime.getSnapshot().sessionIds).toContain('sibling')
      }
      const originalCapture = vi
        .mocked(incoming.runtime.captureSessionResumeCleanup)
        .getMockImplementation()!
      const cleanupFailure = new Error('provider close failed')
      const cleanupAttempt = vi.fn<() => Promise<void>>()
      vi.spyOn(incoming.runtime, 'captureSessionResumeCleanup').mockImplementation((response) => {
        const clean = originalCapture(response)
        cleanupAttempt.mockImplementation(clean)
        if (operation === 'cleanup retry') cleanupAttempt.mockRejectedValueOnce(cleanupFailure)
        return cleanupAttempt
      })
      expect(incoming.runtime.getSnapshot().sessionIds).toContain(session.sessionId)
      if (operation === 'delete') await coordinator.deleteSession({ sessionId: session.sessionId })
      else await coordinator.cancelPrompt({ sessionId: session.sessionId })
      finishResume.resolve()
      await rejected
      expect(observer).not.toHaveBeenCalled()
      expect(incoming.sendAppContinuation).not.toHaveBeenCalled()
      if (operation === 'cleanup retry') {
        await vi.waitFor(() => expect(cleanupAttempt).toHaveBeenCalledOnce())
        expect(incoming.runtime.getSnapshot().sessionIds).toContain(session.sessionId)
        incoming.emitState({})
        await coordinator.resumeSession({
          sessionId: session.sessionId,
          cwd: '/workspace',
          agentTarget: target
        })
        expect(cleanupAttempt).toHaveBeenCalledTimes(2)
      }
      await vi.waitFor(() =>
        expect(incoming.runtime.getSnapshot().sessionIds).not.toContain(session.sessionId)
      )
      if (frameworkId !== 'opencode') {
        expect(incoming.runtime.getSnapshot().sessionIds).toContain('sibling')
        expect(coordinator.getSnapshot().sessionIds).toContain('sibling')
      }
      incoming.emitState({})
      if (operation === 'delete') {
        expect(coordinator.getSnapshot().sessionIds).not.toContain(session.sessionId)
      }
    }
  )

  it('resumes inside continuation admission while external resume waits for the turn', async () => {
    const finished = createDeferred<unknown>()
    let created!: ReturnType<typeof createFakeRuntime>
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      created = createFakeRuntime({
        frameworkId,
        sessionIds: ['session-1'],
        callbacks,
        prompt: () => finished.promise
      })
      return created.runtime
    })
    const session = await coordinator.createSession({ cwd: '/workspace' })
    const resumeRequest = { sessionId: session.sessionId, cwd: '/workspace' }
    let retainedResume!: (request: typeof resumeRequest) => Promise<unknown>
    const accepted = coordinator.startContinuationWhenDispatchAdmitted(
      { sessionId: session.sessionId, text: 'parent message' },
      async (resume) => {
        retainedResume = resume
        await expect(resume({ ...resumeRequest, sessionId: 'other-session' })).rejects.toThrow(
          'admission'
        )
        await resume(resumeRequest)
      }
    )
    await expect(accepted).resolves.toBe('provider_prompt_accepted')
    await expect(retainedResume(resumeRequest)).rejects.toThrow('admission')
    const calls = created.resumeSession.mock.calls.length
    const external = coordinator.resumeSession(resumeRequest)
    await Promise.resolve()
    expect(created.resumeSession).toHaveBeenCalledTimes(calls)
    finished.resolve({ stopReason: 'end_turn' })
    await external
    expect(created.resumeSession).toHaveBeenCalledTimes(calls + 1)
  })

  it.each(['reaped', 'unreaped', 'rejected'] as const)(
    'retains send, events, cancellation and next-quit process ownership after late %s cleanup',
    async (outcome) => {
      const child = spawn(
        process.execPath,
        ['-e', 'process.on("message", () => process.exit(0))'],
        {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          windowsHide: true
        }
      )
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once('exit', resolve)
        child.once('error', reject)
      })
      const stopChild = async (): Promise<{ reaped: boolean }> => {
        if (child.connected) child.send('stop')
        expect(await exited).toBe(0)
        return { reaped: true }
      }
      const cleanup = createDeferred<{ reaped: boolean }>()
      const prompt = createDeferred<{ stopReason: string }>()
      const created: ReturnType<typeof createFakeRuntime>[] = []
      const onEvent = vi.fn()
      const coordinator = new AcpRuntimeCoordinator(
        (callbacks) => {
          const fake = createFakeRuntime({
            frameworkId,
            sessionIds: [`old-${created.length}`, `new-${created.length}`],
            callbacks,
            prompt: () => prompt.promise
          })
          created.push(fake)
          return fake.runtime
        },
        { onEvent }
      )
      const target: AcpSessionAgentTarget = {
        frameworkId,
        providerId: path,
        reasoningEffort: 'default'
      }
      try {
        await coordinator.createSession({ agentTarget: target })
        const oldRuntime = created.at(-1)!
        vi.mocked(oldRuntime.runtime.shutdownForUpdateGate).mockReturnValueOnce(cleanup.promise)
        const teardown = coordinator.shutdownForUpdateGate()
        const observed = teardown.catch((error) => error)
        const next = await coordinator.createSession({ agentTarget: target })
        const nextRuntime = created.at(-1)!
        expect(nextRuntime === oldRuntime).toBe(frameworkId !== 'opencode')
        vi.mocked(nextRuntime.runtime.shutdownForQuit).mockImplementationOnce(stopChild)
        nextRuntime.cancelPrompt.mockImplementationOnce(async () => {
          prompt.resolve({ stopReason: 'cancelled' })
          return nextRuntime.runtime.getSnapshot()
        })
        const turn = coordinator.sendPrompt({ sessionId: next.sessionId, text: 'new work' })
        await vi.waitFor(() =>
          expect(coordinator.getSnapshot().promptInFlightSessionIds).toContain(next.sessionId)
        )
        if (outcome === 'rejected') cleanup.reject(new Error('old cleanup rejected'))
        else cleanup.resolve({ reaped: outcome === 'reaped' })
        const settlement = await observed
        if (outcome === 'rejected') expect(settlement).toBeInstanceOf(Error)
        else expect(settlement).toEqual({ reaped: false })
        expect(coordinator.getSnapshot().sessionIds).toContain(next.sessionId)
        nextRuntime.emitEvent({
          id: 'new-generation-event',
          timestamp: 1,
          kind: 'tool',
          level: 'info',
          sessionId: next.sessionId,
          toolCallId: 'new-tool',
          status: 'completed'
        })
        expect(onEvent).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: next.sessionId, toolCallId: 'new-tool' })
        )
        expect(coordinator.getSnapshot().events).toContainEqual(
          expect.objectContaining({ toolCallId: 'new-tool' })
        )
        await coordinator.cancelPrompt({ sessionId: next.sessionId })
        expect(nextRuntime.cancelPrompt).toHaveBeenCalledWith({ sessionId: next.sessionId })
        await turn
        await coordinator.sendPrompt({ sessionId: next.sessionId, text: 'still usable' })
        expect(nextRuntime.sendPrompt).toHaveBeenCalledTimes(2)
        expect(child.exitCode).toBeNull()
        await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
        expect(child.exitCode).toBe(0)
        expect(coordinator.getSnapshot().sessionIds).toEqual([])
        await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
        expect(nextRuntime.runtime.shutdownForQuit).toHaveBeenCalledOnce()
      } finally {
        cleanup.resolve({ reaped: true })
        prompt.resolve({ stopReason: 'cancelled' })
        await stopChild()
      }
    }
  )
})

it('retains a reused runtime while a newly admitted Session is still being created', async () => {
  const cleanup = createDeferred<{ reaped: boolean }>()
  const create = createDeferred<void>()
  const created: ReturnType<typeof createFakeRuntime>[] = []
  const coordinator = new AcpRuntimeCoordinator((callbacks) => {
    const fake = createFakeRuntime({ frameworkId: 'codex', sessionIds: ['old', 'new'], callbacks })
    created.push(fake)
    return fake.runtime
  })
  const target: AcpSessionAgentTarget = {
    frameworkId: 'codex',
    providerId: 'provider',
    reasoningEffort: 'default'
  }
  await coordinator.createSession({ agentTarget: target })
  const owner = created.at(-1)!
  vi.mocked(owner.runtime.shutdownForUpdateGate).mockReturnValueOnce(cleanup.promise)
  const teardown = coordinator.shutdownForUpdateGate()
  const originalCreate = owner.createSession.getMockImplementation() as AcpRuntime['createSession']
  owner.createSession.mockImplementationOnce(
    async (...args: Parameters<AcpRuntime['createSession']>) => {
      await create.promise
      return originalCreate(...args)
    }
  )
  const next = coordinator.createSession({ agentTarget: target })
  await vi.waitFor(() => expect(owner.createSession).toHaveBeenCalledTimes(2))
  cleanup.resolve({ reaped: true })
  await teardown
  create.resolve()
  const session = await next
  expect(created.at(-1)).toBe(owner)
  expect(coordinator.getSnapshot().sessionIds).toContain(session.sessionId)
  await coordinator.sendPrompt({
    sessionId: session.sessionId,
    text: 'created after teardown settled'
  })
  expect(owner.sendPrompt).toHaveBeenCalledOnce()
  await expect(coordinator.shutdownForQuit()).resolves.toEqual({ reaped: true })
  expect(owner.runtime.shutdownForQuit).toHaveBeenCalledOnce()
})

it('reports a failed cold create before cleanup while retaining the enclosing workspace writer', async () => {
  const capabilityCleanup = createDeferred()
  const retirement = createDeferred()
  const failure = new Error('Original provider startup failure')
  const created: ReturnType<typeof createFakeRuntime>[] = []
  const coordinator = new AcpRuntimeCoordinator((callbacks) => {
    const fake = createFakeRuntime({ frameworkId: 'opencode', sessionIds: [], callbacks })
    fake.createSession.mockImplementation(async () => {
      retainSessionCreationCleanup(failure, capabilityCleanup.promise)
      throw failure
    })
    fake.requestRetirement.mockImplementation(() => retirement.promise)
    created.push(fake)
    return fake.runtime
  })
  let writerActive = false
  const release = vi.fn(async () => undefined)
  const workflow = createAcpCreateSessionWorkflow(coordinator, {
    workspaces: { acquire: async () => ({ cwd: '/workspace', commit: vi.fn(), release }) },
    withDataRootWrite: async (operation) => {
      writerActive = true
      try {
        return await operation()
      } finally {
        writerActive = false
      }
    }
  })
  await expect(
    workflow.create({
      projectId: 'project-1',
      agentTarget: {
        frameworkId: 'opencode',
        providerId: 'provider',
        model: 'model',
        reasoningEffort: 'default'
      }
    })
  ).rejects.toBe(failure)
  expect(writerActive).toBe(true)
  expect(created.at(-1)!.requestRetirement).not.toHaveBeenCalled()
  capabilityCleanup.resolve()
  await vi.waitFor(() => expect(created.at(-1)!.requestRetirement).toHaveBeenCalledOnce())
  expect(writerActive).toBe(true)
  expect(release).not.toHaveBeenCalled()
  retirement.resolve()
  await vi.waitFor(() => expect(writerActive).toBe(false))
  expect(release).toHaveBeenCalledOnce()
})

it.each(['claude-code', 'opencode', 'codex', 'codebuddy', 'pi', 'open-science-agent'] as const)(
  'retries only uncommitted Skill reload admission after releasing its writer (%s)',
  async (frameworkId) => {
    const attached = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({
        frameworkId,
        callbacks,
        sessionIds: [],
        ...(created.length === 1 ? { afterResumeAttached: () => attached.promise } : {})
      })
      created.push(fake)
      return fake.runtime
    })
    const session = await coordinator.createSession()
    await coordinator.requestSkillsReload()
    const resume = coordinator.resumeSession({
      sessionId: session.sessionId,
      cwd: '/workspace',
      previousFrameworkId: frameworkId
    })
    await vi.waitFor(() => expect(created[1]?.resumeSession).toHaveBeenCalledOnce())
    await coordinator.requestSkillsReload()
    attached.resolve()
    await expect(resume).resolves.toMatchObject({ sessionId: session.sessionId })
    expect(created[1].runtime.captureSessionResumeCleanup).toHaveBeenCalledOnce()
    expect(created[2].resumeSession).toHaveBeenCalledOnce()
    expect(created.every((runtime) => runtime.sendPrompt.mock.calls.length === 0)).toBe(true)
    await coordinator.disconnect()
  }
)

it('bounds repeated Skill invalidation during admission without sending a prompt', async () => {
  const created: ReturnType<typeof createFakeRuntime>[] = []
  const coordinator = new AcpRuntimeCoordinator((callbacks) => {
    const fake = createFakeRuntime({
      frameworkId: 'open-science-agent',
      callbacks,
      sessionIds: [],
      ...(created.length ? { afterResumeAttached: () => coordinator.requestSkillsReload() } : {})
    })
    created.push(fake)
    return fake.runtime
  })
  const session = await coordinator.createSession()
  await coordinator.requestSkillsReload()
  await expect(
    coordinator.resumeSession({ sessionId: session.sessionId, cwd: '/workspace' })
  ).rejects.toThrow('superseded')
  expect(created.reduce((sum, runtime) => sum + runtime.resumeSession.mock.calls.length, 0)).toBe(3)
  expect(created.every((runtime) => runtime.sendPrompt.mock.calls.length === 0)).toBe(true)
  await coordinator.disconnect()
})

it.each(['claude-code', 'opencode', 'codex', 'codebuddy', 'pi', 'open-science-agent'] as const)(
  'creates on the current generation when a Skill refresh overlaps provider startup (%s)',
  async (frameworkId) => {
    const creating = createDeferred<void>()
    const finish = createDeferred<void>()
    const created: ReturnType<typeof createFakeRuntime>[] = []
    const coordinator = new AcpRuntimeCoordinator((callbacks) => {
      const fake = createFakeRuntime({ frameworkId, sessionIds: ['fresh'], callbacks })
      if (created.length === 0) {
        fake.createSession.mockImplementationOnce(async (_request, beforePublish) => {
          creating.resolve()
          await finish.promise
          beforePublish?.()
          return { sessionId: 'stale', cwd: '/workspace', frameworkId }
        })
      }
      created.push(fake)
      return fake.runtime
    })
    const creation = coordinator.createSession()
    await creating.promise
    await coordinator.requestSkillsReload()
    finish.resolve()
    const session = await creation
    expect(session.sessionId).toBe('fresh')
    await coordinator.sendPrompt({ sessionId: session.sessionId, text: 'first turn' })
    expect(created[0].sendPrompt).not.toHaveBeenCalled()
    expect(created[1].sendPrompt).toHaveBeenCalledOnce()
    await coordinator.disconnect()
  }
)
