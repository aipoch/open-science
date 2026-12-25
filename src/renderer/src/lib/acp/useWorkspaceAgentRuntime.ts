import { pdfDraftScope, replaceWorkspaceTab, sessionTab } from '@/stores/workspace-tabs-store'
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
  type ReactElement
} from 'react'
import {
  type AcpPermissionResponse,
  type AcpSaveAsSkillRequest,
  type AcpSteerFollowUpRequest,
  type AcpSteerFollowUpResult,
  type DelegatedWorkUnavailableReason,
  type PendingElicitationRequest
} from '../../../../shared/acp'
import type {
  AcpPermissionGrant,
  AcpPermissionRequest
} from '../../../../shared/acp-permission-contract'
import type { AcpContextUsage } from '../../../../shared/acp-usage-contract'
import {
  DEFAULT_PERMISSION_PROFILE,
  type PermissionProfileId,
  type SessionPermissionProfileState
} from '../../../../shared/permission-profiles'
import {
  isSessionSizeLimitError,
  type DeleteSessionRequest,
  type SessionDeletionResult,
  type MessagePdfContextSnapshot
} from '../../../../shared/session-persistence'
import type { AgentFrameworkId, SessionAgentConfiguration } from '../../../../shared/settings'
import { createPreviewFileItemFromPdfContext } from '../../pages/workspace/preview-file-item'
import {
  pendingPdfContextSelections,
  usePreviewWorkbenchStore
} from '../../stores/preview-workbench-store'
import type { PendingPdfContext } from '../../stores/preview-workbench-contract'
import { isRemoteWebSurface } from '../session-package-capabilities'
import { useGrantedFoldersStore } from '../../stores/granted-folders-store'
import { useSessionStore } from '../../stores/session-store'
import type { ChatSession } from '../../stores/session-store-contract'
import { ensureSessionContentLoaded } from '../session-persistence/session-history'
import { selectVisionRelayAvailable, useSettingsStore } from '../../stores/settings-store'
import { isRuntimeWriter } from './runtime-writer-client'
import { useAcpRuntime } from './useAcpRuntime'
import {
  clearWorkspaceOperationError,
  reportWorkspaceOperationError
} from './workspace-operation-error'
import {
  createPermissionResponseAttemptOwner,
  pendingWorkspacePermissions
} from './workspace-permission-response-attempt-owner'
import {
  resendEditedWorkspaceMessage,
  deleteWorkspaceSession,
  hasRetainedWorkspaceSendPreparation,
  readWorkspaceMessageSendRecoveries,
  readWorkspaceSendPreview,
  retryWorkspaceMessageSend,
  sendWorkspaceMessage,
  subscribeWorkspaceSendPreview,
  type ResendEditedMessageInput,
  type SendWorkspaceMessageIntent,
  type SendWorkspaceMessageResult,
  type WorkspaceMessageSendRecovery
} from './workspace-runtime-command-owner'
import {
  createWorkspaceRuntimeEventProcessor,
  drainWorkspaceRuntimeEventsForPersistence,
  drainWorkspaceRuntimeEventsForQuit,
  processVisibleWorkspaceRuntimeEvents,
  processWorkspaceRuntimeEvents,
  refreshDelegatedWorkSessions,
  subscribeWorkspacePermissionLifecycle,
  syncWorkspaceContextUsage,
  syncWorkspaceInteractionState,
  syncWorkspaceInteractionStateFromSnapshot,
  useWorkspaceRuntimeEventDrain,
  useWorkspaceRuntimeEventIngest
} from './workspace-runtime-event-owner'
import { getResumeFailureMessage } from './workspace-runtime-prompt-preparation-owner'
import { useWorkspaceRuntimeSaveAsSkillOwner } from './workspace-runtime-save-as-skill-owner'
import {
  useWorkspaceRuntimeSelectionOwner,
  type WorkspaceSessionRuntimeSelection
} from './workspace-runtime-selection-owner'
import {
  recoverCodexWorkspaceSession,
  createWorkspaceRuntimeSessionLifecycleOwner
} from './workspace-runtime-session-lifecycle-owner'
import {
  retryWorkspaceSessionCleanup,
  useWorkspaceSessionCleanups,
  type WorkspaceSessionCleanup
} from './workspace-runtime-session-cleanup-owner'
import {
  createSubagentTranscriptOwner,
  useSubagentRuntimePresentation,
  type SubagentTranscriptOwner
} from './workspace-subagent-runtime-presentation'
type SendPreparationStateChange = (sessionId: string, inFlight: boolean) => void
type WorkspacePermissionProfileRuntime = Pick<
  ReturnType<typeof useAcpRuntime>,
  'state' | 'setPermissionProfile'
>
const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
export const revealLinkedPdfContext = (
  projectId: string,
  pdfContext: MessagePdfContextSnapshot
): void => {
  const binding =
    pdfContext.bindings.find(({ bindingId }) => bindingId === pdfContext.activeBindingId) ??
    pdfContext.bindings[0]
  if (!binding) return
  usePreviewWorkbenchStore
    .getState()
    .upsertAndActivateItem(createPreviewFileItemFromPdfContext(binding, projectId))
}
export const clearLinkedPendingPdfContext = (
  projectId: string,
  selection: PendingPdfContext | undefined,
  pdfContext: MessagePdfContextSnapshot
): void => {
  for (const entry of pendingPdfContextSelections(selection)) {
    const linked = pdfContext.bindings.some((binding) =>
      entry.kind === 'staged-upload'
        ? binding.sourceKind === 'upload-version' && binding.sourceFileId === entry.attachmentId
        : binding.sourceKind === entry.sourceKind &&
          binding.sourceVersionId === entry.sourceVersionId
    )
    if (linked) usePreviewWorkbenchStore.getState().clearPendingPdfContext(projectId, entry)
  }
}
const setWorkspacePermissionProfile = async (
  runtime: WorkspacePermissionProfileRuntime,
  sessionId: string,
  profile: PermissionProfileId
): Promise<boolean> => {
  const source = useSessionStore.getState().sessions.find(({ id }) => id === sessionId)
  if (source?.contentLoaded === false) {
    const loaded = await ensureSessionContentLoaded({ projectId: source.projectId, sessionId })
    if (!loaded) return false
  }
  let persistedProfile = profile
  if (runtime.state.sessionIds.includes(sessionId)) {
    const snapshot = await runtime.setPermissionProfile(sessionId, profile)
    const committedProfile = snapshot?.permissionProfiles[sessionId]?.selectedProfile
    if (!committedProfile) return false
    persistedProfile = committedProfile
  }
  useSessionStore.getState().setPermissionProfile(sessionId, persistedProfile)
  return true
}

const workspaceSendPreview = {
  read: readWorkspaceSendPreview,
  readRecoveries: readWorkspaceMessageSendRecoveries,
  hasRetainedPreparation: hasRetainedWorkspaceSendPreparation,
  subscribe: subscribeWorkspaceSendPreview
}

type WorkspaceAgentRuntime = {
  sendPreview?: typeof workspaceSendPreview
  actionErrorCode?: ReturnType<typeof useAcpRuntime>['actionErrorCode']
  clearActionError: () => void
  actionError: string | null
  isConnecting: boolean
  pendingPermissions: AcpPermissionRequest[]
  pendingElicitations: PendingElicitationRequest[]
  permissionProfiles: Record<string, SessionPermissionProfileState>
  permissionGrants: Record<string, AcpPermissionGrant[]>
  contextUsageBySession: Record<string, AcpContextUsage>
  delegatedWorkUnavailableBySession: Record<string, DelegatedWorkUnavailableReason>
  promptInFlightSessionIds: string[]
  sendPreparationInFlightSessionIds: string[]
  saveAsSkillInFlightSessionIds: string[]
  nativeContextCompactionSessionIds: string[]
  subagentTranscripts: SubagentTranscriptOwner
  sessionCleanups: Readonly<Record<string, WorkspaceSessionCleanup>>
  compactContext: (sessionId: string) => Promise<boolean>
  ensureSessionReady: (sessionId: string) => Promise<void>
  saveAsSkill: (
    request: Omit<AcpSaveAsSkillRequest, 'historyReplay' | 'promptMessageId'>
  ) => Promise<void>
  sendMessage: (
    input: SendWorkspaceMessageIntent
  ) => Promise<SendWorkspaceMessageResult | undefined>
  resendEditedMessage: (
    sessionId: string,
    messageId: string,
    input: ResendEditedMessageInput
  ) => Promise<boolean>
  cancelRun: (sessionId: string) => Promise<void>
  deleteSession: (request: DeleteSessionRequest) => Promise<SessionDeletionResult>
  retrySessionCleanup: (request: DeleteSessionRequest) => Promise<void>
  steerFollowUp: (
    request: AcpSteerFollowUpRequest & {
      agentConfiguration?: SessionAgentConfiguration
      expectedFrameworkId?: AgentFrameworkId
    }
  ) => Promise<AcpSteerFollowUpResult>
  retryMessage: (
    sessionId: string,
    promptMessageId: string,
    kind?: 'send-preparation'
  ) => Promise<void>
  resumeInterruptedSession: (
    sessionId: string
  ) => Promise<{ continued: boolean; resumeRecovery: ChatSession['resumeRecovery'] }>
  recoverCodexSession: (
    sessionId: string,
    action: 'restore-transport' | 'continue-with-current-setup'
  ) => Promise<void>
  respondToElicitation: ReturnType<typeof useAcpRuntime>['respondToElicitation']
  respondToPermission: (requestId: string, optionId?: string) => Promise<void>
  setPermissionProfile: (sessionId: string, profile: PermissionProfileId) => Promise<boolean>
  setMemoryEnabled: (sessionId: string, enabled: boolean) => Promise<void>
  revokePermissionGrant: (sessionId: string, categoryKey: string) => Promise<void>
  resolveSessionRuntimeSelection: (sessionId: string) => WorkspaceSessionRuntimeSelection
}
const WorkspaceAgentRuntimeContext = createContext<WorkspaceAgentRuntime | null>(null)
const RuntimeProvider = WorkspaceAgentRuntimeContext.Provider
const useOwnedWorkspaceAgentRuntime = (
  onSessionSizeLimit?: (sessionId: string) => void
): WorkspaceAgentRuntime => {
  const runtime = useAcpRuntime()
  const sessionCleanups = useWorkspaceSessionCleanups((state) => state.cleanups)
  const [subagentTranscripts] = useState(createSubagentTranscriptOwner)
  const restoredPermissionProjectionKey = useSessionStore((state) =>
    JSON.stringify(
      state.sessions.map((session) => {
        const permission = session.runtimeContext?.permission
        return [
          session.id,
          session.runtimeContext?.networkApprovals,
          permission?.state === 'pending'
            ? [session.runtimeContext?.revision, permission.request.requestId, session.status]
            : null
        ]
      })
    )
  )
  const restoredPermissionSessions = useMemo(() => {
    void restoredPermissionProjectionKey
    return useSessionStore.getState().sessions
  }, [restoredPermissionProjectionKey])
  const visionRelayAvailable = useSettingsStore(selectVisionRelayAvailable)
  const {
    resolveRuntimeSelection,
    getSessionRuntimeSelection,
    getSessionAgentTarget,
    getSessionSupportsImageInput,
    getSessionHistoryReplayDescriptor,
    admitSendConfiguration
  } = useWorkspaceRuntimeSelectionOwner()
  const [lifecycleOwner] = useState(createWorkspaceRuntimeSessionLifecycleOwner)
  const liveRuntimeEvents = useWorkspaceRuntimeEventIngest(
    runtime,
    lifecycleOwner.processRuntimeEvents,
    visionRelayAvailable,
    getSessionAgentTarget,
    getSessionSupportsImageInput,
    getSessionHistoryReplayDescriptor
  )
  const pendingPermissions = useMemo(
    () => pendingWorkspacePermissions(restoredPermissionSessions, runtime.state.pendingPermissions),
    [restoredPermissionSessions, runtime.state.pendingPermissions]
  )
  const [permissionResponseAttemptOwner] = useState(createPermissionResponseAttemptOwner)
  const hiddenPermissionRequestIds = useSyncExternalStore(
    permissionResponseAttemptOwner.subscribe,
    permissionResponseAttemptOwner.getSnapshot,
    permissionResponseAttemptOwner.getSnapshot
  )
  const visiblePendingPermissions = useMemo(
    () =>
      pendingPermissions.filter(
        (request) => !hiddenPermissionRequestIds.includes(request.requestId)
      ),
    [hiddenPermissionRequestIds, pendingPermissions]
  )
  const [sendPreparationInFlightSessionIds, setSendPreparationInFlightSessionIds] = useState<
    string[]
  >([])
  const handleSendPreparationStateChange = useCallback<SendPreparationStateChange>(
    (sessionId, inFlight) => {
      setSendPreparationInFlightSessionIds((current) => {
        const containsSession = current.includes(sessionId)
        if (inFlight === containsSession) return current
        return inFlight ? [...current, sessionId] : current.filter((id) => id !== sessionId)
      })
    },
    []
  )
  const drainRuntimeEvents = useWorkspaceRuntimeEventDrain(runtime.reconcileSnapshot)
  useEffect(() => {
    subagentTranscripts.reconcileSessions(useSessionStore.getState().sessions)
    const unsubscribeSessions = useSessionStore.subscribe((state) => {
      subagentTranscripts.reconcileSessions(state.sessions)
    })
    const unsubscribeRuntime = window.api?.acp?.onAgentRuntimeUpdate?.(subagentTranscripts.ingest)
    return () => {
      unsubscribeRuntime?.()
      unsubscribeSessions()
    }
  }, [subagentTranscripts])

  useEffect(
    () =>
      subscribeWorkspacePermissionLifecycle({
        shouldApply: permissionResponseAttemptOwner.shouldApplyLifecycle,
        onApplied: permissionResponseAttemptOwner.observeLifecycle
      }),
    [permissionResponseAttemptOwner]
  )
  useEffect(() => {
    permissionResponseAttemptOwner.cleanSessions(restoredPermissionSessions)
  }, [permissionResponseAttemptOwner, restoredPermissionSessions])

  useEffect(() => {
    permissionResponseAttemptOwner.cleanLive(runtime.state.pendingPermissions)
  }, [permissionResponseAttemptOwner, runtime.state.pendingPermissions])

  useEffect(() => {
    if (liveRuntimeEvents || !isRuntimeWriter()) return
    lifecycleOwner.processRuntimeEvents(runtime, runtime.state.events, {
      supportsImageRelay: visionRelayAvailable,
      getAgentTarget: getSessionAgentTarget,
      getSupportsImageInput: getSessionSupportsImageInput,
      getHistoryReplayDescriptor: getSessionHistoryReplayDescriptor
    })
    void processWorkspaceRuntimeEvents(runtime.state)
  }, [
    getSessionHistoryReplayDescriptor,
    getSessionAgentTarget,
    getSessionSupportsImageInput,
    lifecycleOwner,
    liveRuntimeEvents,
    runtime,
    runtime.state,
    visionRelayAvailable
  ])

  useEffect(() => {
    syncWorkspaceInteractionStateFromSnapshot(runtime.state)
  }, [restoredPermissionProjectionKey, runtime.state])

  useEffect(() => {
    syncWorkspaceContextUsage(runtime.state.sessionIds, runtime.state.contextUsageBySession)
  }, [runtime.state.sessionIds, runtime.state.contextUsageBySession])

  const delegatedWorkSessionKey = runtime.state.sessionIds.join('\u0000')
  useEffect(() => {
    if (runtime.state.delegatedWorkRevision === undefined) return
    let cancelled = false
    void refreshDelegatedWorkSessions(
      delegatedWorkSessionKey.split('\u0000').filter(Boolean),
      () => cancelled
    ).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [delegatedWorkSessionKey, runtime.state.delegatedWorkRevision])

  const sendMessage = useCallback(
    (input: SendWorkspaceMessageIntent): Promise<SendWorkspaceMessageResult | undefined> => {
      const agentConfiguration = admitSendConfiguration(input)
      if (!agentConfiguration) return Promise.resolve(undefined)
      const resolvedInput = { ...input, agentConfiguration }
      const selected = resolveRuntimeSelection(agentConfiguration)
      const rememberAdmittedTarget = (sessionId: string | undefined): void => {
        if (!sessionId) return
        lifecycleOwner.recordPromptAdmission({
          sessionId,
          agentTarget: selected.agentTarget
        })
      }
      rememberAdmittedTarget(resolvedInput.sessionId)
      const projectId = resolvedInput.projectId
      const scope = projectId && pdfDraftScope(projectId, resolvedInput.composerSnapshot?.draftKey)
      const pendingPdfContextSelection = scope
        ? usePreviewWorkbenchStore.getState().pendingPdfContextByProject[scope]
        : undefined
      return sendWorkspaceMessage(
        runtime,
        {
          ...resolvedInput,
          supportsImageInput: selected.supportsImageInput,
          supportsImageRelay: visionRelayAvailable,
          agentFrameworkId: selected.agentFrameworkId,
          agentBackendId: selected.agentBackendId,
          agentModel: selected.agentModel,
          historyReplayDescriptor: selected.historyReplayDescriptor
        },
        {
          awaitPendingPreparation: true,
          onSendPreparationStateChange: handleSendPreparationStateChange,
          drainRuntimeEvents,
          onSessionBound: (pendingSessionId, sessionId) => {
            if (projectId)
              replaceWorkspaceTab(projectId, sessionTab(pendingSessionId), sessionTab(sessionId))
            rememberAdmittedTarget(sessionId)
          },
          onPdfContextLinked: (_sessionId, pdfContext) => {
            if (!projectId) return
            revealLinkedPdfContext(projectId, pdfContext)
            clearLinkedPendingPdfContext(scope ?? projectId, pendingPdfContextSelection, pdfContext)
          },
          onSessionSizeLimit
        }
      )
    },
    [
      admitSendConfiguration,
      drainRuntimeEvents,
      handleSendPreparationStateChange,
      lifecycleOwner,
      onSessionSizeLimit,
      resolveRuntimeSelection,
      runtime,
      visionRelayAvailable
    ]
  )

  const resendEditedMessage = useCallback(
    (sessionId: string, messageId: string, input: ResendEditedMessageInput): Promise<boolean> => {
      const configuration = admitSendConfiguration({
        sessionId,
        agentConfiguration: input.agentConfiguration,
        expectedFrameworkId: input.expectedFrameworkId
      })
      if (!configuration) return Promise.resolve(false)
      const selected = resolveRuntimeSelection(configuration)
      return resendEditedWorkspaceMessage(
        runtime,
        { sessionId, messageId, ...input },
        {
          supportsImageInput: selected.supportsImageInput,
          supportsImageRelay: visionRelayAvailable,
          agentFrameworkId: selected.agentFrameworkId,
          agentBackendId: selected.agentBackendId,
          agentModel: selected.agentModel,
          agentConfiguration: configuration,
          historyReplayDescriptor: selected.historyReplayDescriptor,
          onSendPreparationStateChange: handleSendPreparationStateChange,
          drainRuntimeEvents,
          onSessionSizeLimit
        }
      )
    },
    [
      admitSendConfiguration,
      drainRuntimeEvents,
      handleSendPreparationStateChange,
      onSessionSizeLimit,
      resolveRuntimeSelection,
      runtime,
      visionRelayAvailable
    ]
  )

  const steerFollowUp = useCallback<WorkspaceAgentRuntime['steerFollowUp']>(
    ({ agentConfiguration, expectedFrameworkId, ...request }) => {
      if (!agentConfiguration) return runtime.steerFollowUp(request)
      const configuration = admitSendConfiguration({
        sessionId: request.sessionId,
        agentConfiguration,
        expectedFrameworkId
      })
      if (!configuration) return Promise.resolve({ injected: false, reason: 'prompt-required' })
      const selected = resolveRuntimeSelection(configuration)
      if (!selected.agentTarget)
        return Promise.resolve({ injected: false, reason: 'prompt-required' })
      return runtime.steerFollowUp({ ...request, agentTarget: selected.agentTarget })
    },
    [admitSendConfiguration, resolveRuntimeSelection, runtime]
  )

  const compactContext = useCallback(
    (sessionId: string): Promise<boolean> => lifecycleOwner.compact(runtime, sessionId),
    [lifecycleOwner, runtime]
  )
  const ensureSessionReady = useCallback(
    (sessionId: string): Promise<void> =>
      lifecycleOwner.ensureReady(runtime, sessionId, getSessionAgentTarget(sessionId)),
    [getSessionAgentTarget, lifecycleOwner, runtime]
  )
  const setMemoryEnabled = useCallback(
    (sessionId: string, enabled: boolean): Promise<void> =>
      lifecycleOwner.reconfigureMemory(
        runtime,
        sessionId,
        enabled,
        handleSendPreparationStateChange,
        undefined,
        onSessionSizeLimit
      ),
    [handleSendPreparationStateChange, lifecycleOwner, onSessionSizeLimit, runtime]
  )
  const { saveAsSkillInFlightSessionIds, saveAsSkill } = useWorkspaceRuntimeSaveAsSkillOwner({
    runtime,
    resolveSessionRuntimeSelection: getSessionRuntimeSelection,
    drainRuntimeEvents
  })
  const resumeInterruptedSession = useCallback(
    async (
      sessionId: string
    ): Promise<{ continued: boolean; resumeRecovery: ChatSession['resumeRecovery'] }> => {
      const selected = getSessionRuntimeSelection(sessionId)
      return lifecycleOwner.resume(runtime, sessionId, drainRuntimeEvents, {
        rejectOnFailure: true,
        historyReplayDescriptor: getSessionHistoryReplayDescriptor(sessionId),
        supportsImageInput: selected.supportsImageInput || visionRelayAvailable,
        agentTarget: selected.agentTarget
      })
    },
    [
      drainRuntimeEvents,
      getSessionHistoryReplayDescriptor,
      getSessionRuntimeSelection,
      lifecycleOwner,
      runtime,
      visionRelayAvailable
    ]
  )
  const recoverCodexSession = useCallback<WorkspaceAgentRuntime['recoverCodexSession']>(
    (sessionId, action) =>
      recoverCodexWorkspaceSession(
        runtime,
        sessionId,
        action,
        getSessionAgentTarget(sessionId),
        async () => {
          await resumeInterruptedSession(sessionId)
        },
        handleSendPreparationStateChange
      ),
    [getSessionAgentTarget, handleSendPreparationStateChange, resumeInterruptedSession, runtime]
  )
  const retryMessage = useCallback(
    async (
      sessionId: string,
      promptMessageId: string,
      kind?: 'send-preparation'
    ): Promise<void> => {
      if (kind === 'send-preparation')
        return retryWorkspaceMessageSend(
          runtime,
          sessionId,
          promptMessageId,
          handleSendPreparationStateChange
        )
      const selected = getSessionRuntimeSelection(sessionId)
      const recovery = await lifecycleOwner.resume(runtime, sessionId, drainRuntimeEvents, {
        promptMessageId,
        rejectOnFailure: true,
        historyReplayDescriptor: getSessionHistoryReplayDescriptor(sessionId),
        supportsImageInput: selected.supportsImageInput || visionRelayAvailable,
        agentTarget: selected.agentTarget
      })
      if (!recovery.continued)
        throw new Error('Recovery no longer matches the active conversation turn.')
    },
    [
      drainRuntimeEvents,
      getSessionHistoryReplayDescriptor,
      getSessionRuntimeSelection,
      handleSendPreparationStateChange,
      lifecycleOwner,
      runtime,
      visionRelayAvailable
    ]
  )
  const cancelRun = useCallback(
    (sessionId: string): Promise<void> => lifecycleOwner.cancel(runtime, sessionId),
    [lifecycleOwner, runtime]
  )
  const respondToPermission = useCallback(
    (requestId: string, optionId?: string): Promise<void> => {
      const existing = permissionResponseAttemptOwner.getPromise(requestId)
      if (existing) return existing

      const attempt = permissionResponseAttemptOwner.begin(requestId)
      const response = (async (): Promise<void> => {
        const request = pendingPermissions.find((item) => item.requestId === requestId)
        const isRestoredRequest = Boolean(
          request &&
          !runtime.state.pendingPermissions.some((item) => item.requestId === request.requestId)
        )
        attempt.restored = isRestoredRequest
        attempt.sessionId = request?.sessionId
        if (request) clearWorkspaceOperationError(request.sessionId)
        try {
          let restored: AcpPermissionResponse['restored']
          if (request && isRestoredRequest) {
            let session = useSessionStore
              .getState()
              .sessions.find((candidate) => candidate.id === request.sessionId)
            if (!session) throw new Error(`Session not found: ${request.sessionId}`)
            if (!runtime.state.sessionIds.includes(request.sessionId)) {
              const cwd = session.cwd || runtime.state.cwd
              if (!cwd) throw new Error('Choose a workspace folder before resuming this Session.')
              const resumed = await runtime.resumeSession(
                session.id,
                cwd,
                session.projectId,
                session.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
                session.agentFrameworkId,
                session.agentBackendId,
                session.specialistId,
                session.providerSessionId,
                session.providerContinuityToken,
                session.specialistBindingPending,
                getSessionAgentTarget(session.id),
                session.memoryEnabled !== false
              )
              useSessionStore.getState().markResumed(
                session.id,
                resumed
                  ? {
                      agentFrameworkId: resumed.frameworkId,
                      agentBackendId: resumed.backendId,
                      providerSessionId: resumed.providerSessionId,
                      providerContinuityToken: resumed.providerContinuityToken,
                      wslSetup: resumed.wslSetup
                    }
                  : undefined
              )
              // Keep the main-owned wait until the restored decision succeeds so a retryable
              // response failure cannot hide the permission card after markResumed clears it.
              useSessionStore.getState().setPermissionPending(session.id)
              session = useSessionStore
                .getState()
                .sessions.find((candidate) => candidate.id === request.sessionId)
              if (!session) throw new Error(`Session not found: ${request.sessionId}`)
            }
            restored = {
              sessionId: session.id,
              projectId: session.projectId
            }
          }
          await runtime.respondToPermission(requestId, optionId, restored)
          // Main commits the folder grant before acknowledging the decision. The card
          // may already be unmounted. A read failure must not re-arm an accepted replay.
          if (
            request?.appOwned &&
            optionId === 'grant-and-retry' &&
            !isRemoteWebSurface() &&
            window.api?.localFs
          ) {
            void useGrantedFoldersStore
              .getState()
              .refresh()
              .catch(() => undefined)
          }
          permissionResponseAttemptOwner.accept(requestId, attempt)
          if (attempt.rearmed || attempt.settled) return
          const currentSession = request
            ? useSessionStore
                .getState()
                .sessions.find((session) => session.id === request.sessionId)
            : undefined
          const currentPermission = currentSession?.runtimeContext?.permission
          if (
            request &&
            restored &&
            currentPermission?.state === 'pending' &&
            currentPermission.request.requestId === requestId
          ) {
            useSessionStore.getState().clearPermissionPending(request.sessionId, {
              authority: 'continuing',
              requestId
            })
          }
        } catch (error) {
          if (request && isSessionSizeLimitError(error)) {
            onSessionSizeLimit?.(request.sessionId)
          } else if (request && isRestoredRequest) {
            // The main-owned authority is still valid. Keep the card actionable and scope the
            // failure to this Session; runtime.actionError is global and never shown with an active Session.
            reportWorkspaceOperationError(request.sessionId, getErrorMessage(error))
            const permission = useSessionStore
              .getState()
              .sessions.find((session) => session.id === request.sessionId)
              ?.runtimeContext?.permission
            if (permission?.state === 'pending') {
              useSessionStore.getState().setPermissionPending(request.sessionId)
            }
          } else if (request) {
            reportWorkspaceOperationError(request.sessionId, getErrorMessage(error))
          }
        }
      })()
      const tracked = response.finally(() => {
        // A permission request id is one-shot authority. Keep successful responses coalesced for
        // stale renders, releasing it only when Main explicitly re-arms the durable request.
        permissionResponseAttemptOwner.fail(requestId, attempt)
      })
      attempt.promise = tracked
      return tracked
    },
    [
      getSessionAgentTarget,
      onSessionSizeLimit,
      pendingPermissions,
      permissionResponseAttemptOwner,
      runtime
    ]
  )
  const setPermissionProfile = useCallback(
    (sessionId: string, profile: PermissionProfileId): Promise<boolean> =>
      setWorkspacePermissionProfile(runtime, sessionId, profile),
    [runtime]
  )
  const revokePermissionGrant = useCallback(
    async (sessionId: string, categoryKey: string): Promise<void> => {
      clearWorkspaceOperationError(sessionId)
      const snapshot = await runtime.revokePermissionGrant(sessionId, categoryKey)
      if (!snapshot) reportWorkspaceOperationError(sessionId, 'Permission revoke failed')
    },
    [runtime]
  )

  return {
    clearActionError: runtime.clearActionError,
    actionError: runtime.actionError,
    sendPreview: workspaceSendPreview,
    actionErrorCode: runtime.actionErrorCode,
    isConnecting: runtime.isConnecting,
    pendingPermissions: visiblePendingPermissions,
    pendingElicitations: runtime.state.pendingElicitations ?? [],
    permissionProfiles: runtime.state.permissionProfiles,
    permissionGrants: runtime.state.permissionGrants,
    contextUsageBySession: runtime.state.contextUsageBySession,
    delegatedWorkUnavailableBySession: runtime.state.delegatedWorkUnavailableBySession ?? {},
    promptInFlightSessionIds: runtime.state.promptInFlightSessionIds,
    sendPreparationInFlightSessionIds,
    saveAsSkillInFlightSessionIds,
    nativeContextCompactionSessionIds: runtime.state.nativeContextCompactionSessionIds ?? [],
    subagentTranscripts,
    sessionCleanups,
    compactContext,
    ensureSessionReady,
    setMemoryEnabled,
    saveAsSkill,
    sendMessage,
    resendEditedMessage,
    cancelRun,
    deleteSession: deleteWorkspaceSession,
    retrySessionCleanup: retryWorkspaceSessionCleanup,
    steerFollowUp,
    resumeInterruptedSession,
    recoverCodexSession,
    retryMessage,
    respondToElicitation: runtime.respondToElicitation,
    respondToPermission,
    setPermissionProfile,
    revokePermissionGrant,
    resolveSessionRuntimeSelection: getSessionRuntimeSelection
  }
}

const WorkspaceAgentRuntimeProvider = ({
  children,
  onSessionSizeLimit
}: PropsWithChildren<{
  onSessionSizeLimit?: (sessionId: string) => void
}>): ReactElement =>
  createElement(
    RuntimeProvider,
    { value: useOwnedWorkspaceAgentRuntime(onSessionSizeLimit) },
    children
  )

const useWorkspaceAgentRuntime = (): WorkspaceAgentRuntime => {
  const runtime = useContext(WorkspaceAgentRuntimeContext)
  if (!runtime) {
    throw new Error('useWorkspaceAgentRuntime must be used within WorkspaceAgentRuntimeProvider.')
  }
  return runtime
}

const useWorkspaceSubagentRuntimeSession = (
  session: ChatSession,
  detail: Parameters<typeof useSubagentRuntimePresentation>[2]
): ChatSession => {
  const runtime = useWorkspaceAgentRuntime()
  return useSubagentRuntimePresentation(runtime.subagentTranscripts, session, detail)
}

export {
  createWorkspaceRuntimeEventProcessor,
  drainWorkspaceRuntimeEventsForPersistence,
  drainWorkspaceRuntimeEventsForQuit,
  getResumeFailureMessage,
  pendingWorkspacePermissions,
  processVisibleWorkspaceRuntimeEvents,
  setWorkspacePermissionProfile,
  syncWorkspaceContextUsage,
  syncWorkspaceInteractionState,
  syncWorkspaceInteractionStateFromSnapshot,
  useWorkspaceAgentRuntime,
  useWorkspaceSubagentRuntimeSession,
  WorkspaceAgentRuntimeProvider
}
export type { WorkspaceAgentRuntime, WorkspaceSessionRuntimeSelection }

// Public command types for feature adapters; runtime owners remain private implementation details.
export type { SendWorkspaceMessageIntent, SendWorkspaceMessageResult, WorkspaceMessageSendRecovery }
