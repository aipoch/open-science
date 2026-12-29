import type { PackageRetryTarget } from '../../../../shared/acp'
import { reportWorkspaceOperationError } from '@/lib/acp/workspace-operation-error'
import { getResumeFailureMessage } from '@/lib/acp/useWorkspaceAgentRuntime'
import type { WorkspaceMessageSendRecovery } from '@/lib/acp/useWorkspaceAgentRuntime'
import { i18next } from '@/i18n'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import type { ComposerSendSnapshot } from './composer-contract'

import type { WorkspaceAgentRuntime } from '@/lib/acp/useWorkspaceAgentRuntime'
import {
  projectSessionActionability,
  type SessionActionabilityProjection
} from '@/stores/session-actionability'
import type { ChatMessage, ChatSession } from '@/stores/session-store-contract'
import type { Annotation } from '../../../../shared/annotation-contract'
import {
  annotationRequiresImageInput,
  sideChatAnnotationText
} from '../../../../shared/annotations'
import type { PermissionProfileId } from '../../../../shared/permission-profiles'
import { VISION_MODEL_NOT_CONFIGURED_MESSAGE } from '../../../../shared/failure/messages'
import type { NotebookExecutionRefusal } from '../../../../shared/execution-recovery'
import {
  normalizeDelegationPolicy,
  type DelegationPolicy
} from '../../../../shared/session-persistence'
import type { ActivePlanProjection } from '../../../../shared/session-plan/contract'
import type { SessionAgentConfiguration } from '../../../../shared/settings'
import { imageAttachmentMimeType, type UploadedAttachment } from '../../../../shared/uploads'

import {
  docIsEmpty,
  docToArtifactRefs,
  docToMessageParts,
  docToSkillIds,
  docToText,
  type ComposerDoc
} from './composer/composer-doc'
import { selectActiveBranchPlan } from './session-plan/active-branch-plan'
import { respondToSessionPlan } from './session-plan/respond-to-session-plan'
import { sideChatBlock } from './side-chat-availability'
import type { WorkspaceComposerController } from './workspace-composer-controller'
import type { EditedMessageSendResult } from './workspace-edited-message'
import {
  useWorkspaceMessageQueueController,
  type WorkspaceMessageQueueController
} from './workspace-message-queue-controller'
import { isWorkspacePresentationRevealing } from './workspace-presentation-revealing'
import type { WorkspaceSessionController } from './workspace-session-controller'

type WorkspaceConversationRuntime = Pick<
  WorkspaceAgentRuntime,
  | 'sendPreview'
  | 'sendMessage'
  | 'resendEditedMessage'
  | 'cancelRun'
  | 'resumeInterruptedSession'
  | 'recoverCodexSession'
  | 'retryMessage'
  | 'ensureSessionReady'
>

type DraftSubmitIntent = {
  packageDraft?: {
    sessionId: string
    text: string
    instructions: string
    target: PackageRetryTarget
  }
  forcedSkillIds: string[]
  onAccepted?: () => void
  mode?: 'continue' | 'branch' | 'plan-first' | 'retry-reconfigure'
}

type RestoredPlanResponse = { decision: 'approved' | 'rejected' } | { feedback: string }

type PlanProjectionRecoveryPorts = {
  getProjection: (projectId: string, sessionId: string) => Promise<ActivePlanProjection | null>
  getSession: (sessionId: string) => ChatSession | undefined
  setProjection: (sessionId: string, projection: ActivePlanProjection) => void
  finishRun: (sessionId: string) => void
}

type ConversationComposer = {
  view: Pick<
    WorkspaceComposerController['view'],
    'doc' | 'annotations' | 'attachments' | 'transfers' | 'readingContext' | 'queuedEdit'
  >
  actions: Pick<WorkspaceComposerController['actions'], 'setError'>
  lifecycle: Pick<
    WorkspaceComposerController['lifecycle'],
    | 'captureSend'
    | 'consumePdfProseReading'
    | 'preserveAdmissionContext'
    | 'bindAdmissionContext'
    | 'clearDraft'
    | 'restoreFailedSend'
    | 'discardSnapshot'
    | 'captureRevision'
  >
}

type ConversationSession = {
  view: {
    deletingIds: WorkspaceSessionController['view']['deletingIds']
    specialist: Pick<
      WorkspaceSessionController['view']['specialist'],
      'barrierInFlight' | 'sendAvailable'
    >
  }
  actions: Pick<
    WorkspaceSessionController['actions'],
    'beginReconfigureRetry' | 'resetNewConversationSpecialist' | 'confirmDelete'
  >
  lifecycle: Pick<
    WorkspaceSessionController['lifecycle'],
    'canStartSend' | 'captureSendIntent' | 'prepareSpecialistSend' | 'isBarrierInFlight'
  >
}

type WorkspaceConversationControllerOptions = {
  activeSession: ChatSession | undefined
  projectId: string
  currentDraftKey: string
  persistenceBlockedSessionIds: readonly string[]
  isPersistenceReady: boolean
  supportsImageInput: boolean | undefined
  uploadReferencesEnabled?: boolean
  agentConfiguration: SessionAgentConfiguration | undefined
  agentConfigurationReady: boolean
  permissionProfile: PermissionProfileId
  isReviewing: boolean
  isTurnAdmissionBlocked: boolean
  cancelInFlightRun?: boolean
  promptInFlightSessionIds: string[]
  sendPreparationInFlightSessionIds: string[]
  saveAsSkillInFlightSessionIds: string[]
  actionability: SessionActionabilityProjection | undefined
  hasPendingPermissionRequest: (sessionId: string) => boolean
  newConversationAutoReviewEnabled: boolean
  newConversationMemoryEnabled?: boolean
  newConversationDelegationPolicyOverride?: DelegationPolicy
  newConversationEnabledComputeHosts: string[]
  newConversationSelectedComputeHosts?: string[]
  composer: ConversationComposer
  session: ConversationSession
  runtime: WorkspaceConversationRuntime
  sideChat?: Readonly<{ start: (text: string) => Promise<boolean> }>
  sideChatOpen: boolean
  resetNewConversationSettings: () => void
  onNewSessionAppended?: (message: { sessionId: string; messageId: string }) => void
  abortFixLoop: (request: { projectId: string; appSessionId: string }) => Promise<unknown>
  getSession: (sessionId: string) => ChatSession | undefined
  subscribeSessionChanges: (listener: () => void) => () => void
  onSessionSizeLimit: (sessionId: string) => void
  planProjectionRecovery?: PlanProjectionRecoveryPorts
}

type WorkspaceConversationController = {
  runtimeInteractionInFlight: boolean
  optimisticMessage: ChatMessage | undefined
  messageSendRecoveries?: ReadonlyMap<string, WorkspaceMessageSendRecovery>
  hasRetainedSendPreparation?: boolean
  sendStorageSlow: boolean
  planProjectionRecoveryError: boolean
  availability: {
    submit: boolean
    submitMode: 'send' | 'queue' | undefined
    revise: boolean
    resume: boolean
    retrySend?: boolean
    branch: boolean
    planResponse: boolean
  }
  actions: {
    submit: {
      draft: (intent: DraftSubmitIntent) => void
      restoredPlan: (response: RestoredPlanResponse) => Promise<void>
    }
    revise: (
      messageId: string,
      doc: ComposerDoc,
      annotations: Annotation[]
    ) => Promise<EditedMessageSendResult>
    branch: (messageId: string) => void
    sideChat: { start: (onAccepted?: () => void) => void }
    reportSessionSizeLimit: (sessionId: string) => void
    retry?: (promptMessageId: string) => Promise<void>
    retrySend?: (promptMessageId: string) => Promise<void>
    resume: () => Promise<void>
    recoverCodexSession: (
      action: 'restore-transport' | 'continue-with-current-setup'
    ) => Promise<void>
    cancel: () => Promise<void>
    delete: () => void
  }
  queue: Omit<WorkspaceMessageQueueController, 'lifecycle'>
  admitApplicationMessage: WorkspaceMessageQueueController['lifecycle']['enqueueApplication']
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const resolveDelegationPolicyForSend = (
  branchInNewSession: boolean,
  activeSession: ChatSession | undefined,
  newConversationPolicyOverride: DelegationPolicy | undefined
): DelegationPolicy | undefined => {
  if (branchInNewSession) {
    return (
      newConversationPolicyOverride ?? normalizeDelegationPolicy(activeSession?.delegationPolicy)
    )
  }
  if (!activeSession) return newConversationPolicyOverride ?? 'allow'
  return undefined
}

const usePlanProjectionRecovery = (
  activeSession: ChatSession | undefined,
  ports: PlanProjectionRecoveryPorts | undefined
): boolean => {
  const [errorSessionId, setErrorSessionId] = useState<string>()
  const sessionId = activeSession?.id
  const projectId = activeSession?.projectId
  const status = activeSession?.status
  const projection = activeSession?.activePlanProjection
  const hasRuntimePlan = Boolean(activeSession?.runtimeContext?.plan)
  // Imported Plans are historical evidence, not recoverable execution authority.
  const isImported = Boolean(activeSession?.packageOrigin)

  useEffect(() => {
    if (
      !sessionId ||
      !projectId ||
      isImported ||
      projection ||
      !ports ||
      (status !== 'waiting-plan-approval' && !hasRuntimePlan)
    ) {
      return
    }
    let cancelled = false
    let retryTimer: number | undefined
    let retryAttempt = 0
    const refresh = async (): Promise<void> => {
      try {
        const currentProjection = await ports.getProjection(projectId, sessionId)
        if (cancelled) return
        setErrorSessionId((current) => (current === sessionId ? undefined : current))
        if (currentProjection) {
          ports.setProjection(sessionId, currentProjection)
          return
        }
        const currentSession = ports.getSession(sessionId)
        if (
          currentSession?.status === 'waiting-plan-approval' &&
          !currentSession.activePlanProjection
        ) {
          ports.finishRun(sessionId)
        }
      } catch {
        if (cancelled) return
        setErrorSessionId(sessionId)
        retryTimer = window.setTimeout(
          () => void refresh(),
          Math.min(1_000 * 2 ** retryAttempt++, 30_000)
        )
      }
    }
    void refresh()
    return () => {
      cancelled = true
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    }
  }, [hasRuntimePlan, isImported, ports, projectId, projection, sessionId, status])

  return Boolean(
    ports &&
    sessionId &&
    !isImported &&
    !projection &&
    (status === 'waiting-plan-approval' || hasRuntimePlan) &&
    errorSessionId === sessionId
  )
}

const hasRuntimeInteraction = (options: WorkspaceConversationControllerOptions): boolean => {
  const sessionId = options.activeSession?.id
  return Boolean(
    sessionId &&
    (options.promptInFlightSessionIds.includes(sessionId) ||
      options.sendPreparationInFlightSessionIds.includes(sessionId) ||
      options.saveAsSkillInFlightSessionIds.includes(sessionId))
  )
}

const hasRetainedSendPreparation = (options: WorkspaceConversationControllerOptions): boolean => {
  const session = options.activeSession
  const preview = options.runtime.sendPreview
  return Boolean(
    session &&
    preview?.hasRetainedPreparation?.(
      session,
      preview.readRecoveries?.(session.projectId, session.id)
    )
  )
}

const canSubmitImmediately = (options: WorkspaceConversationControllerOptions): boolean => {
  const { activeSession, composer, session } = options
  return (
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    composer.view.transfers.length === 0 &&
    !composer.view.readingContext.isPending &&
    (!docIsEmpty(composer.view.doc) ||
      composer.view.attachments.length > 0 ||
      composer.view.annotations.length > 0) &&
    ((options.actionability?.actions.startTurn.allowed ?? true) ||
      (options.actionability?.actions.startTurn.disabledReason === 'session-running' &&
        hasRetainedSendPreparation(options))) &&
    !hasRuntimeInteraction(options) &&
    !options.isTurnAdmissionBlocked &&
    !activeSession?.fixLoopActive &&
    !activeSession?.conversationGraphSyncBlocked &&
    !activeSession?.compacting &&
    !session.view.specialist.barrierInFlight
  )
}

const canSubmitNotebookAuthorityRecovery = (
  options: WorkspaceConversationControllerOptions
): boolean =>
  Boolean(
    options.activeSession &&
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    options.composer.view.transfers.length === 0 &&
    !options.composer.view.readingContext.isPending &&
    (options.actionability?.actions.startTurn.allowed ?? true) &&
    !hasRuntimeInteraction(options) &&
    !options.isTurnAdmissionBlocked &&
    !options.activeSession.fixLoopActive &&
    !options.activeSession.conversationGraphSyncBlocked &&
    !options.activeSession.compacting &&
    !options.session.view.specialist.barrierInFlight
  )

const canResume = (
  options: WorkspaceConversationControllerOptions,
  allowRetainedSendPreparation = false
): boolean =>
  Boolean(
    options.activeSession &&
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    ((options.actionability?.actions.startTurn.allowed ?? true) ||
      (allowRetainedSendPreparation &&
        options.actionability?.actions.startTurn.disabledReason === 'session-running' &&
        hasRetainedSendPreparation(options))) &&
    !hasRuntimeInteraction(options) &&
    !options.isTurnAdmissionBlocked &&
    !options.activeSession.fixLoopActive &&
    !options.activeSession.conversationGraphSyncBlocked &&
    !options.activeSession.compacting &&
    !options.session.view.specialist.barrierInFlight
  )

const canQueueDraft = (options: WorkspaceConversationControllerOptions): boolean => {
  const { activeSession, composer, session } = options
  return Boolean(
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    activeSession &&
    // Queue admission must share the composer's live ownership view across durable idle echoes.
    projectSessionActionability(activeSession).activity === 'running' &&
    !hasRetainedSendPreparation(options) &&
    composer.view.transfers.length === 0 &&
    !composer.view.readingContext.isPending &&
    (!docIsEmpty(composer.view.doc) ||
      composer.view.attachments.length > 0 ||
      composer.view.annotations.length > 0) &&
    !options.sendPreparationInFlightSessionIds.includes(activeSession.id) &&
    !options.saveAsSkillInFlightSessionIds.includes(activeSession.id) &&
    !options.isTurnAdmissionBlocked &&
    !activeSession.fixLoopActive &&
    !activeSession.conversationGraphSyncBlocked &&
    !activeSession.compacting &&
    !session.lifecycle.isBarrierInFlight(activeSession.id)
  )
}

const canRevise = (options: WorkspaceConversationControllerOptions): boolean => {
  const { activeSession, composer, session } = options
  return (
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    composer.view.transfers.length === 0 &&
    (options.actionability?.actions.revise.allowed ?? true) &&
    !hasRuntimeInteraction(options) &&
    !options.isReviewing &&
    !options.isTurnAdmissionBlocked &&
    !activeSession?.fixLoopActive &&
    !activeSession?.conversationGraphSyncBlocked &&
    !activeSession?.compacting &&
    !session.view.deletingIds.has(activeSession?.id ?? '')
  )
}

const canQueueRevision = (options: WorkspaceConversationControllerOptions): boolean => {
  const { activeSession, composer, session } = options
  return Boolean(
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    activeSession &&
    projectSessionActionability(activeSession).activity === 'running' &&
    composer.view.transfers.length === 0 &&
    !options.isReviewing &&
    !options.sendPreparationInFlightSessionIds.includes(activeSession.id) &&
    !options.saveAsSkillInFlightSessionIds.includes(activeSession.id) &&
    !options.isTurnAdmissionBlocked &&
    !activeSession.fixLoopActive &&
    !activeSession.conversationGraphSyncBlocked &&
    !activeSession.compacting &&
    !session.lifecycle.isBarrierInFlight(activeSession.id) &&
    !session.view.deletingIds.has(activeSession.id)
  )
}

const canBranch = (options: WorkspaceConversationControllerOptions): boolean =>
  Boolean(
    options.isPersistenceReady &&
    options.agentConfigurationReady &&
    options.activeSession &&
    !options.activeSession.activeRun &&
    options.actionability?.actions.branchFromMessage.allowed !== false &&
    !options.isTurnAdmissionBlocked &&
    !options.activeSession.fixLoopActive &&
    !options.activeSession.compacting &&
    !options.activeSession.branchSwitchBlocked &&
    !options.activeSession.conversationGraphSyncBlocked &&
    !options.session.view.specialist.barrierInFlight &&
    options.session.view.specialist.sendAvailable &&
    !hasRuntimeInteraction(options) &&
    !options.session.view.deletingIds.has(options.activeSession.id)
  )

const canStartSideChat = (options: WorkspaceConversationControllerOptions): boolean =>
  !options.isTurnAdmissionBlocked &&
  Boolean(options.sideChat) &&
  !sideChatBlock({
    action: 'send',
    parent: options.activeSession,
    persistenceReady: options.isPersistenceReady,
    hasAttachments:
      options.composer.view.transfers.length > 0 || options.composer.view.attachments.length > 0,
    hasContent: Boolean(
      docToText(options.composer.view.doc).trim() || options.composer.view.annotations.length > 0
    )
  })

const useWorkspaceConversationController = (
  options: WorkspaceConversationControllerOptions
): WorkspaceConversationController => {
  const optionsRef = useRef(options)
  const resumeFollowUpRef = useRef<{ check: () => void; cancel: () => void } | undefined>(undefined)
  const resumingSessionIds = useRef(new Set<string>())
  useLayoutEffect(() => {
    optionsRef.current = options
    resumeFollowUpRef.current?.check()
  }, [options])
  useEffect(() => () => resumeFollowUpRef.current?.cancel(), [])
  const inFlightDraftKeysRef = useRef(new Set<string>())
  const cancelledInFlightSessionRef = useRef<string | undefined>(undefined)
  const { activeSession, cancelInFlightRun, promptInFlightSessionIds, runtime } = options
  const activeSessionId = activeSession?.id
  const notebookRefusals = useRef(new Map<string, NotebookExecutionRefusal>())
  const { projectId, isPersistenceReady } = options
  useEffect(() => {
    const api = globalThis.window?.api?.notebook
    if (!projectId || !api || !isPersistenceReady) return
    const markers = new Map<string, NotebookExecutionRefusal>()
    notebookRefusals.current = markers
    let active = true
    let generation: string | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    const retiredGenerations = new Set<string>()
    const remember = (refusal: NotebookExecutionRefusal): void => {
      if (refusal.projectId !== projectId || retiredGenerations.has(refusal.generation)) return
      if (refusal.generation !== generation) {
        if (generation) retiredGenerations.add(generation)
        generation = refusal.generation
        markers.clear()
      }
      if (refusal.order > (markers.get(refusal.sessionId)?.order ?? 0)) {
        markers.set(refusal.sessionId, refusal)
        resumeFollowUpRef.current?.check()
      }
    }
    const unsubscribe = api.onExecutionRefused?.(remember)
    const hydrate = (retryDelay = 1_000): void => {
      const generationAtRequest = generation
      void api
        .getProjectActivity?.({ projectId })
        .then((activity) => {
          if (!active) return
          for (const refusal of activity.executionRefusals ?? []) {
            if (generation === generationAtRequest || refusal.generation === generation)
              remember(refusal)
          }
        })
        .catch(() => {
          if (active) retry = setTimeout(() => hydrate(Math.min(retryDelay * 2, 5_000)), retryDelay)
        })
    }
    hydrate()
    return () => {
      active = false
      clearTimeout(retry)
      unsubscribe?.()
      markers.clear()
    }
  }, [projectId, isPersistenceReady])
  useEffect(() => {
    if (!cancelInFlightRun) {
      cancelledInFlightSessionRef.current = undefined
      return
    }
    if (
      !activeSessionId ||
      !promptInFlightSessionIds.includes(activeSessionId) ||
      cancelledInFlightSessionRef.current === activeSessionId
    )
      return
    // Main stopped using the expired credential. End the visible turn immediately instead of
    // leaving the runtime retrying a 5xx until its own timeout.
    cancelledInFlightSessionRef.current = activeSessionId
    void runtime
      .cancelRun(activeSessionId)
      .catch((error: unknown) =>
        reportWorkspaceOperationError(activeSessionId, errorMessage(error))
      )
  }, [activeSessionId, cancelInFlightRun, promptInFlightSessionIds, runtime])
  const activeProjectId = activeSession?.projectId
  const sendPreview = runtime.sendPreview
  const subscribePreview = useCallback(
    (listener: () => void) => {
      if (activeSessionId && sendPreview) return sendPreview.subscribe(activeSessionId, listener)
      return () => {}
    },
    [activeSessionId, sendPreview]
  )
  const preview = useSyncExternalStore(subscribePreview, () =>
    activeSessionId && activeProjectId
      ? sendPreview?.read(activeProjectId, activeSessionId)
      : undefined
  )
  const messageSendRecoveries = useSyncExternalStore(subscribePreview, () =>
    activeSessionId && activeProjectId
      ? sendPreview?.readRecoveries?.(activeProjectId, activeSessionId)
      : undefined
  )
  const optimisticMessage = useMemo<ChatMessage | undefined>(
    () =>
      preview && {
        id: preview.messageId,
        role: 'user',
        content: preview.text,
        status: 'complete',
        eventIds: [],
        uploads: preview.snapshot.attachments,
        annotations: preview.snapshot.annotations,
        parts: preview.parts,
        pdfContext: preview.snapshot.pdfContext,
        createdAt: 0,
        updatedAt: 0
      },
    [preview]
  )
  const planProjectionRecoveryError = usePlanProjectionRecovery(
    options.activeSession,
    options.planProjectionRecovery
  )
  const messageQueue = useWorkspaceMessageQueueController({
    activeSession: options.activeSession,
    promptInFlightSessionIds: options.promptInFlightSessionIds,
    sendPreparationInFlightSessionIds: options.sendPreparationInFlightSessionIds,
    saveAsSkillInFlightSessionIds: options.saveAsSkillInFlightSessionIds,
    composer: {
      setError: options.composer.actions.setError,
      restoreQueuedDraft: (snapshot) =>
        options.composer.lifecycle.restoreFailedSend(snapshot, true),
      discardSnapshot: options.composer.lifecycle.discardSnapshot
    },
    runtime: options.runtime,
    isBarrierInFlight: options.session.lifecycle.isBarrierInFlight,
    isPresentationRevealing: isWorkspacePresentationRevealing,
    isSpecialistReady: (sessionId) => {
      const current = optionsRef.current
      return !current.isTurnAdmissionBlocked && current.session.lifecycle.canStartSend(sessionId)
    },
    isPersistenceBlocked: (sessionId) =>
      optionsRef.current.persistenceBlockedSessionIds.includes(sessionId),
    hasPendingPermissionRequest: options.hasPendingPermissionRequest,
    abortFixLoop: options.abortFixLoop,
    getSession: options.getSession,
    subscribeSessionChanges: options.subscribeSessionChanges
  })
  const [actions] = useState<WorkspaceConversationController['actions']>(() => {
    const notebookSubmissionFor = (
      current: WorkspaceConversationControllerOptions
    ): Parameters<WorkspaceConversationRuntime['sendMessage']>[0]['notebookSubmission'] => {
      const activeSession = current.activeSession
      const graph = activeSession?.conversationGraph
      const refusal = activeSession && notebookRefusals.current.get(activeSession.id)
      return activeSession && refusal?.projectId === current.projectId
        ? {
            refusalId: refusal.refusalId,
            sessionId: activeSession.id,
            messageBranchId: graph?.frames.find(({ id }) => id === graph.activeFrameId)
              ?.activeBranchId
          }
        : undefined
    }
    const submitDraft = ({
      forcedSkillIds,
      mode = 'continue',
      packageDraft,
      onAccepted
    }: DraftSubmitIntent): void => {
      const current = optionsRef.current
      const { activeSession, composer, session, runtime } = current
      if (!current.agentConfiguration) return
      const notebookSubmission = notebookSubmissionFor(current)
      const reconfigureRetry = mode === 'retry-reconfigure'
      if (reconfigureRetry && !session.actions.beginReconfigureRetry()) return
      const queueDraft = mode === 'continue' && canQueueDraft(current)
      if (!queueDraft && !reconfigureRetry && !session.lifecycle.canStartSend()) return
      const queueBlocksImmediateSend = Boolean(
        activeSession && messageQueue.lifecycle.blocksImmediateSend(activeSession.id)
      )
      if (!queueDraft && (queueBlocksImmediateSend || !canSubmitImmediately(current))) return

      const branchInNewSession = mode === 'branch'
      if (branchInNewSession && !activeSession) return
      if (branchInNewSession && !canBranch(current)) return
      if (activeSession && session.lifecycle.isBarrierInFlight(activeSession.id)) return
      if (
        current.supportsImageInput !== true &&
        ((!current.uploadReferencesEnabled &&
          composer.view.attachments.some(
            (attachment) =>
              imageAttachmentMimeType(attachment.name, attachment.mimeType) !== undefined
          )) ||
          composer.view.annotations.some(annotationRequiresImageInput))
      ) {
        composer.actions.setError(VISION_MODEL_NOT_CONFIGURED_MESSAGE)
        return
      }
      const restored = composer.view.queuedEdit
      if (restored?.revisionMessageId && composer.view.attachments.length > 0) {
        composer.actions.setError(
          i18next.t('Remove attachments before submitting a historical revision.')
        )
        return
      }
      if (restored && mode !== 'continue') {
        composer.actions.setError(
          i18next.t('Exit queued editing before choosing another send mode.')
        )
        return
      }
      if ((queueDraft || restored) && activeSession) {
        const { hasPendingSwitch } = session.lifecycle.captureSendIntent(false)
        if (hasPendingSwitch) return
        const snapshot = composer.lifecycle.captureSend()
        if (
          messageQueue.lifecycle.enqueue({
            session: activeSession,
            snapshot,
            text: docToText(snapshot.doc),
            notebookSubmission,
            forcedSkillIds,
            permissionProfile: current.permissionProfile,
            agentConfiguration: current.agentConfiguration,
            specialistId: activeSession.specialistId
          })
        ) {
          onAccepted?.()
          composer.lifecycle.consumePdfProseReading(snapshot)
          composer.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
        }
        return
      }

      let snapshot: ComposerSendSnapshot | undefined =
        composer.lifecycle.captureSend(!branchInNewSession)
      const retryOwner = snapshot.retrySessionOwner
        ? current.getSession(snapshot.retrySessionOwner.sessionId)
        : undefined
      if (snapshot.retrySessionOwner) {
        if (
          !retryOwner ||
          retryOwner.id !== snapshot.retrySessionOwner.sessionId ||
          retryOwner.projectId !== snapshot.retrySessionOwner.projectId ||
          (current.projectId && retryOwner.projectId !== current.projectId) ||
          retryOwner.archivedAt ||
          retryOwner.isPending
        ) {
          composer.actions.setError(i18next.t('This session was deleted or is unavailable.'))
          return
        }
        if (
          !projectSessionActionability(retryOwner).actions.startTurn.allowed ||
          retryOwner.conversationGraphSyncBlocked ||
          retryOwner.compacting ||
          retryOwner.fixLoopActive ||
          current.persistenceBlockedSessionIds.includes(retryOwner.id) ||
          current.promptInFlightSessionIds.includes(retryOwner.id) ||
          current.sendPreparationInFlightSessionIds.includes(retryOwner.id) ||
          current.session.lifecycle.isBarrierInFlight(retryOwner.id)
        )
          return
      }
      // A distinct new draft can start while an earlier conversation is still preparing.
      const submissionKey = activeSession
        ? snapshot.draftKey
        : `${snapshot.draftKey}:${snapshot.version}`
      if (inFlightDraftKeysRef.current.has(submissionKey)) return
      inFlightDraftKeysRef.current.add(submissionKey)

      const wasNewConversation = !activeSession
      const autoReviewEnabled = current.newConversationAutoReviewEnabled
      const memoryEnabled = activeSession
        ? activeSession.memoryEnabled !== false
        : current.newConversationMemoryEnabled !== false
      const computeHosts = current.newConversationEnabledComputeHosts
      const selectedComputeHosts = current.newConversationSelectedComputeHosts ?? []
      const { draftSpecialistId, hasPendingSwitch, pendingSpecialistId } =
        session.lifecycle.captureSendIntent(branchInNewSession)

      const dispatch = (sessionId: string | undefined): void => {
        const submitted = snapshot
        if (!submitted) return
        let preparationStarted = false
        // Only Main admission consumes optimizer undo; optimistic append and preparation can fail.
        let accepted = false
        const acceptDraft = (): void => {
          if (accepted) return
          accepted = true
          onAccepted?.()
        }
        let preparationRejected = false
        let proseReadingConsumed = false
        const consumePdfProseReading = (): void => {
          if (!snapshot || proseReadingConsumed || preparationRejected) return
          proseReadingConsumed = true
          optionsRef.current.composer.lifecycle.consumePdfProseReading(snapshot)
        }
        const restorePreparation = (
          rejectedSessionId?: string,
          finalizedAttachments?: UploadedAttachment[],
          message?: string,
          retryMessageId?: string
        ): void => {
          preparationRejected = true
          if (!snapshot || !preparationStarted) return
          // Rejection is asynchronous: act on the composer as it is now, not as it was at submit.
          const latest = optionsRef.current
          const targetDraftKey =
            wasNewConversation || branchInNewSession
              ? (rejectedSessionId ?? snapshot.draftKey)
              : snapshot.draftKey
          if (message && !retryMessageId && latest.currentDraftKey === targetDraftKey)
            latest.composer.actions.setError(message)
          const rejectedOwner = rejectedSessionId ? latest.getSession(rejectedSessionId) : undefined
          const retrySessionOwner =
            rejectedOwner && !rejectedOwner.isPending
              ? {
                  sessionId: rejectedOwner.id,
                  projectId: rejectedOwner.projectId,
                  ...(retryMessageId ? { messageId: retryMessageId } : {})
                }
              : snapshot.retrySessionOwner
          const byId = new Map(
            finalizedAttachments?.map((attachment) => [attachment.id, attachment])
          )
          latest.composer.lifecycle.restoreFailedSend(
            retrySessionOwner === snapshot.retrySessionOwner && !finalizedAttachments?.length
              ? snapshot
              : {
                  ...snapshot,
                  retrySessionOwner,
                  ...(retrySessionOwner ? { setupSessionToken: undefined } : {}),
                  attachments: finalizedAttachments?.length
                    ? snapshot.attachments.map(
                        (attachment) => byId.get(attachment.id) ?? attachment
                      )
                    : snapshot.attachments
                },
            true,
            wasNewConversation || branchInNewSession ? rejectedSessionId : undefined,
            true
          )
          snapshot = undefined
        }
        if (wasNewConversation && !branchInNewSession && !retryOwner)
          composer.lifecycle.preserveAdmissionContext(submitted)
        void runtime
          .sendMessage({
            sessionId,
            composerSnapshot: submitted,
            onPreparationStarted: () => {
              preparationStarted = true
              if (snapshot?.annotations.length === 0)
                composer.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
            },
            onMessagePersisted: () => {
              consumePdfProseReading()
              if (snapshot?.annotations.length)
                composer.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
              snapshot = undefined
            },
            ...(submitted.retrySessionOwner?.messageId
              ? { messageId: submitted.retrySessionOwner.messageId, retryStorageTimeout: true }
              : {}),
            notebookSubmission: mode === 'continue' && !retryOwner ? notebookSubmission : undefined,
            onPromptAccepted: acceptDraft,
            onMessageAppended: (message) => {
              consumePdfProseReading()
              if (snapshot && wasNewConversation && !sessionId && !branchInNewSession) {
                optionsRef.current.composer.lifecycle.bindAdmissionContext(snapshot, message)
                current.onNewSessionAppended?.(message)
              }
            },
            onPreparationRejected: (
              message,
              rejectedSessionId,
              finalizedAttachments,
              retryMessageId
            ) =>
              restorePreparation(rejectedSessionId, finalizedAttachments, message, retryMessageId),
            onPreparationCancelled: (cancelledSessionId, finalizedAttachments) =>
              restorePreparation(cancelledSessionId, finalizedAttachments),
            ...(branchInNewSession && activeSession
              ? { branchSourceSessionId: activeSession.id }
              : {}),
            text: docToText(submitted.doc),
            ...(mode === 'continue' &&
            packageDraft &&
            packageDraft.sessionId === activeSession?.id &&
            packageDraft.text === docToText(submitted.doc)
              ? {
                  packageInstructions: {
                    text: packageDraft.instructions,
                    target: packageDraft.target
                  }
                }
              : {}),
            attachments: submitted.attachments,
            annotations: submitted.annotations,
            referencedArtifacts: docToArtifactRefs(submitted.doc),
            parts: docToMessageParts(submitted.doc),
            pdfContext: submitted.pdfContext,
            pdfReadingPosition: submitted.pdfReadingPosition,
            pdfReadingPositionSource: submitted.pdfReadingPositionSource,
            pdfProseReadingSelections: submitted.pdfProseReadingSelections,
            pendingPdfContextAttachmentIds: submitted.pendingPdfContextAttachmentIds,
            pendingPdfContextVersions: submitted.pendingPdfContextVersions,
            cwd: activeSession?.cwd,
            projectId: activeSession?.projectId ?? current.projectId,
            permissionProfile: current.permissionProfile,
            agentConfiguration: current.agentConfiguration,
            memoryEnabled,
            ...(wasNewConversation ? { autoReviewEnabled } : {}),
            delegationPolicy: resolveDelegationPolicyForSend(
              branchInNewSession,
              activeSession,
              current.newConversationDelegationPolicyOverride
            ),
            forcedSkillIds,
            ...(wasNewConversation && submitted.setupSessionToken
              ? { setupSessionToken: submitted.setupSessionToken }
              : {}),
            ...(mode === 'plan-first' ? { turnIntent: 'plan-first' as const } : {}),
            specialistId: draftSpecialistId,
            ...(wasNewConversation && computeHosts.length > 0
              ? {
                  enabledComputeHosts: computeHosts,
                  selectedComputeHosts
                }
              : {})
          })
          .catch((error: unknown) => {
            composer.actions.setError(errorMessage(error))
            return undefined
          })
          .then((result) => {
            if (!result) {
              if (snapshot && preparationStarted && !preparationRejected)
                composer.lifecycle.restoreFailedSend(snapshot)
              snapshot = undefined
              return
            }
            consumePdfProseReading()
            if (snapshot?.annotations.length) {
              composer.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
            }
            current.resetNewConversationSettings()
            session.actions.resetNewConversationSpecialist()
          })
          .finally(() => {
            inFlightDraftKeysRef.current.delete(submissionKey)
          })
      }

      if (hasPendingSwitch && activeSession) {
        void session.lifecycle
          .prepareSpecialistSend(activeSession.id, pendingSpecialistId)
          .then((ready) => {
            if (!ready) {
              inFlightDraftKeysRef.current.delete(submissionKey)
              return
            }
            dispatch(activeSession.id)
          })
        return
      }

      dispatch(branchInNewSession ? undefined : (retryOwner?.id ?? activeSession?.id))
    }

    const submitRestoredPlan = async (response: RestoredPlanResponse): Promise<void> => {
      const { activeSession, agentConfigurationReady, isPersistenceReady, runtime } =
        optionsRef.current
      if (!isPersistenceReady) throw new Error('Session persistence is unavailable.')
      const session = activeSession ? optionsRef.current.getSession(activeSession.id) : undefined
      const plan = selectActiveBranchPlan(session)
      if (!session || session.packageOrigin || session.activeRun || plan?.approval !== 'pending') {
        throw new Error('The pending Plan is no longer available for a response.')
      }
      if (!agentConfigurationReady) {
        throw new Error('The Session model is unavailable.')
      }
      await runtime.ensureSessionReady(session.id)
      await respondToSessionPlan(
        { projectId: session.projectId, sessionId: session.id, projection: plan },
        response,
        { onSessionSizeLimit: optionsRef.current.onSessionSizeLimit }
      )
    }

    return {
      submit: {
        draft: submitDraft,
        restoredPlan: submitRestoredPlan
      },
      revise: async (messageId, doc, annotations = []): Promise<EditedMessageSendResult> => {
        const current = optionsRef.current
        const sessionId = current.activeSession?.id
        if (
          !sessionId ||
          (docIsEmpty(doc) &&
            annotations.length === 0 &&
            !current.activeSession?.messages.find(({ id }) => id === messageId)?.uploads?.length)
        )
          return { ok: false }
        if (current.supportsImageInput !== true && annotations.some(annotationRequiresImageInput)) {
          current.composer.actions.setError(VISION_MODEL_NOT_CONFIGURED_MESSAGE)
          return { ok: false, displayMessage: VISION_MODEL_NOT_CONFIGURED_MESSAGE }
        }
        const queueRevision =
          messageQueue.lifecycle.blocksImmediateSend(sessionId) || canQueueRevision(current)
        if (queueRevision) {
          if (!current.agentConfiguration || (!canRevise(current) && !canQueueRevision(current)))
            return { ok: false }
          const snapshot = current.composer.lifecycle.captureRevision(doc, annotations)
          const queued = messageQueue.lifecycle.enqueue({
            session: current.activeSession!,
            snapshot,
            text: docToText(doc),
            forcedSkillIds: docToSkillIds(doc),
            permissionProfile: current.permissionProfile,
            agentConfiguration: current.agentConfiguration,
            specialistId: current.activeSession?.specialistId,
            revisionMessageId: messageId
          })
          return queued ? { ok: true, disposition: 'queued' } : { ok: false }
        }
        if (!canRevise(current)) return { ok: false }
        try {
          const sent = await current.runtime.resendEditedMessage(sessionId, messageId, {
            text: docToText(doc),
            annotations,
            parts: docToMessageParts(doc),
            forcedSkillIds: docToSkillIds(doc),
            referencedArtifacts: docToArtifactRefs(doc)
          })
          return sent ? { ok: true, disposition: 'sent' } : { ok: false }
        } catch (error) {
          const message = errorMessage(error)
          current.composer.actions.setError(message)
          return { ok: false, displayMessage: message }
        }
      },
      branch: (messageId): void => {
        const current = optionsRef.current
        if (!current.agentConfiguration) return
        const sourceSessionId = current.activeSession?.id
        if (!sourceSessionId || !canBranch(current)) return
        if (current.session.lifecycle.isBarrierInFlight(sourceSessionId)) return
        if (!current.session.lifecycle.canStartSend()) return
        const { draftSpecialistId } = current.session.lifecycle.captureSendIntent(true)
        void current.runtime
          .sendMessage({
            branchSourceSessionId: sourceSessionId,
            branchSourceMessageId: messageId,
            text: '',
            agentConfiguration: current.agentConfiguration,
            delegationPolicy: resolveDelegationPolicyForSend(
              true,
              current.activeSession,
              current.newConversationDelegationPolicyOverride
            ),
            specialistId: draftSpecialistId
          })
          .then((result) => {
            if (!result) return
            current.resetNewConversationSettings()
            current.session.actions.resetNewConversationSpecialist()
          })
          .catch((error: unknown) => current.composer.actions.setError(errorMessage(error)))
      },
      sideChat: {
        start: (onAccepted): void => {
          const current = optionsRef.current
          if (!canStartSideChat(current) || !current.sideChat) return
          const snapshot = current.composer.lifecycle.captureSend()
          if (inFlightDraftKeysRef.current.has(snapshot.draftKey)) return
          inFlightDraftKeysRef.current.add(snapshot.draftKey)
          void current.sideChat
            .start(sideChatAnnotationText(docToText(snapshot.doc), snapshot.annotations))
            .then((admitted) => {
              if (admitted) {
                onAccepted?.()
                current.composer.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
              }
            })
            .catch((error: unknown) => current.composer.actions.setError(errorMessage(error)))
            .finally(() => inFlightDraftKeysRef.current.delete(snapshot.draftKey))
        }
      },
      reportSessionSizeLimit: (sessionId): void => optionsRef.current.onSessionSizeLimit(sessionId),
      retry: async (promptMessageId: string): Promise<void> => {
        const current = optionsRef.current
        if (!canResume(current) || !current.activeSession)
          throw new Error('Conversation is not ready for recovery.')
        await current.runtime.retryMessage(current.activeSession.id, promptMessageId)
      },
      retrySend: async (promptMessageId): Promise<void> => {
        const current = optionsRef.current
        if (!canResume(current, true) || !current.activeSession) return
        await current.runtime.retryMessage(
          current.activeSession.id,
          promptMessageId,
          'send-preparation'
        )
      },
      resume: async (): Promise<void> => {
        const current = optionsRef.current
        if (!canResume(current) || !current.activeSession) return
        const source = current.activeSession
        const sessionId = source.id
        if (resumingSessionIds.current.has(sessionId)) return
        resumingSessionIds.current.add(sessionId)
        const promptMessageId = source.resumeRecovery?.promptMessageId
        const frameId = source.conversationGraph?.activeFrameId
        const branchId = source.conversationGraph?.frames.find(
          ({ id }) => id === frameId
        )?.activeBranchId
        try {
          const recovery = await current.runtime.resumeInterruptedSession(sessionId)
          const lostAuthority = recovery.resumeRecovery?.cause === 'notebook-authority-lost'
          if (
            !lostAuthority &&
            !(recovery.continued && source.resumeRecovery?.cause === 'app-restart')
          )
            return
          await new Promise<void>((resolve, reject) => {
            const finish = (): void => {
              if (resumeFollowUpRef.current?.check === check) resumeFollowUpRef.current = undefined
              resolve()
            }
            const check = (): void => {
              const latest = optionsRef.current
              const target = latest.activeSession
              const targetFrameId = target?.conversationGraph?.activeFrameId
              const targetBranchId = target?.conversationGraph?.frames.find(
                ({ id }) => id === targetFrameId
              )?.activeBranchId
              if (
                target?.id !== sessionId ||
                target.projectId !== source.projectId ||
                target.createdAt !== source.createdAt ||
                targetFrameId !== frameId ||
                targetBranchId !== branchId ||
                (target.resumeRecovery &&
                  target.resumeRecovery.promptMessageId !== promptMessageId) ||
                (target.activeRun && target.activeRun.promptMessageId !== promptMessageId)
              )
                return finish()
              if (target.activeRun || hasRuntimeInteraction(latest)) return
              const cause = target.resumeRecovery?.cause
              if (cause !== 'notebook-authority-lost' && !lostAuthority) {
                if (cause !== 'app-restart') finish()
                return
              }
              if (
                !canSubmitNotebookAuthorityRecovery(latest) ||
                messageQueue.lifecycle.blocksImmediateSend(sessionId)
              )
                return
              const notebookSubmission = notebookSubmissionFor(latest)
              if (!notebookSubmission) return
              resumeFollowUpRef.current = undefined
              void latest.runtime
                .sendMessage({
                  sessionId,
                  projectId: target.projectId,
                  text: i18next.t('Continue the current task.'),
                  forcedSkillIds: [],
                  notebookSubmission,
                  requireExistingSession: true
                })
                .then((sent) => {
                  if (!sent) throw new Error('The continuation message was not accepted.')
                  resolve()
                })
                .catch(reject)
            }
            resumeFollowUpRef.current?.cancel()
            resumeFollowUpRef.current = { check, cancel: finish }
            check()
          })
        } catch (error) {
          reportWorkspaceOperationError(sessionId, getResumeFailureMessage(error), {
            operation: 'resume',
            rawError: error,
            providerTarget: source.agentConfiguration
          })
        } finally {
          resumingSessionIds.current.delete(sessionId)
        }
      },
      recoverCodexSession: async (action): Promise<void> => {
        const current = optionsRef.current
        if (!canResume(current) || !current.activeSession) return
        await current.runtime.recoverCodexSession(current.activeSession.id, action)
      },
      cancel: async (): Promise<void> => {
        resumeFollowUpRef.current?.cancel()
        const current = optionsRef.current
        const session = current.activeSession
        if (!session) return
        const fixLoopCancellation = session.fixLoopActive
          ? current.abortFixLoop({ projectId: session.projectId, appSessionId: session.id })
          : Promise.resolve()
        const results = await Promise.allSettled([
          fixLoopCancellation,
          current.runtime.cancelRun(session.id)
        ])
        for (const result of results) if (result.status === 'rejected') throw result.reason
      },
      delete: (): void => optionsRef.current.session.actions.confirmDelete()
    }
  })

  const queueBlocksActiveSession = Boolean(
    options.activeSession && messageQueue.lifecycle.blocksImmediateSend(options.activeSession.id)
  )
  const submitImmediately = !queueBlocksActiveSession && canSubmitImmediately(options)
  const queueDraft = canQueueDraft(options)

  return {
    runtimeInteractionInFlight: Boolean(
      options.activeSession && options.promptInFlightSessionIds.includes(options.activeSession.id)
    ),
    admitApplicationMessage: messageQueue.lifecycle.enqueueApplication,
    optimisticMessage,
    messageSendRecoveries,
    hasRetainedSendPreparation: hasRetainedSendPreparation(options),
    sendStorageSlow: preview?.storageSlow === true,
    planProjectionRecoveryError,
    availability: {
      submit: submitImmediately || queueDraft,
      submitMode: submitImmediately ? 'send' : queueDraft ? 'queue' : undefined,
      revise: canRevise(options) || canQueueRevision(options),
      resume: canResume(options),
      retrySend: canResume(options, true),
      branch: !queueBlocksActiveSession && canBranch(options),
      planResponse: options.isPersistenceReady && !options.activeSession?.packageOrigin
    },
    actions,
    queue: {
      items: messageQueue.items,
      hasPendingWork: messageQueue.hasPendingWork,
      announcement: messageQueue.announcement,
      actions: messageQueue.actions
    }
  }
}

export { useWorkspaceConversationController }
export type {
  DraftSubmitIntent,
  RestoredPlanResponse,
  WorkspaceConversationController,
  WorkspaceConversationControllerOptions
}
