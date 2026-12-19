import { join } from 'node:path'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { DelegatedProcessOwnership } from './process-ownership'

import type {
  AcpAgentRuntimeUpdate,
  ElicitationResponse,
  AcpPermissionResponse,
  DelegatedWorkUnavailableReason
} from '../../shared/acp'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import { resolveActiveConversationMessages } from '../../shared/conversation-graph'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { materializeSessionConversationGraph } from '../../shared/session-persistence'
import type { AgentFrameworkId } from '../../shared/settings'
import type { SpecialistView } from '../../shared/specialist'
import { getAgentFramework } from '../agent-framework'
import {
  createDelegatedArtifactEvidence,
  type DelegatedArtifactEvidenceOptions
} from './delegated-artifact-evidence'
import {
  createDelegatedReviewEvidence,
  type DelegatedReviewEvidenceOptions
} from './delegated-review-evidence'
import {
  createDurableDelegatedWork,
  DurableDelegatedWorkError,
  type DurableDelegatedWork,
  type ParentMessageDelivery,
  type RootDelegatePermissionEvent,
  type RootDelegatePermissionRequest
} from './durable-delegated-work'
import type {
  DelegatedExecutionModelAdmission,
  CertifyDelegateBackend,
  DelegateExecution,
  DelegateMessageAcceptanceEvidence
} from './execution-port'
import { DelegateExecutionCleanupError } from './execution-port'
import type { TaskDelegateInteractions } from './durable-delegated-work-contract'
import type { DelegatedWorkRecordCommands, SessionKey } from './session-records'

import {
  DelegationSettlementWakeOwner,
  type DelegationSettlementDispatch,
  type DelegationSettlementSnapshot
} from './delegation-settlement-wake-owner'
import { createProductionFrameWorkspace, type ResolvedImmutableInput } from './frame-workspace'
import { createSessionDelegatedWorkRecords } from './session-record-adapter'

const log = createLogger('delegation:composition')

type CertifiedSessionFramework = Readonly<{
  frameworkId: AgentFrameworkId
  execution: DelegateExecution
  certifyBackend?: CertifyDelegateBackend
  assertAvailable(): Promise<void> | void
}>

type ProductionDelegatedWorkOptions = Readonly<{
  dataRoot: string
  sessions: Readonly<{
    commands: DelegatedWorkRecordCommands
    readSession(key: SessionKey): Promise<PersistedChatSession | undefined>
    findSessions?(sessionId: string): Promise<readonly PersistedChatSession[]>
  }>
  resolveInput(identity: string, session: SessionKey): Promise<ResolvedImmutableInput>
  frameworks: Readonly<{
    shutdown?(): Promise<void>
    shutdownScope?(scope: { projectId: string; sessionId?: string }): Promise<void>
    forSession(
      session: PersistedChatSession,
      ownership?: DelegatedProcessOwnership
    ): Promise<CertifiedSessionFramework>
  }>
  resolveSpecialist?(
    profileId: string
  ): Promise<SpecialistView | undefined> | SpecialistView | undefined
  resolveSpecialistReference?(
    profileReference: string
  ): Promise<SpecialistView | undefined> | SpecialistView | undefined
  artifactEvidence?: DelegatedArtifactEvidenceOptions
  reviewEvidence?: DelegatedReviewEvidenceOptions
  parentMessages?: Readonly<{
    deliver(delivery: ParentMessageDelivery): Promise<DelegateMessageAcceptanceEvidence>
  }>
  onAgentRuntimeUpdate?(update: AcpAgentRuntimeUpdate): void
  resolvePermissionPrompts?(sessionId: string): 'none' | undefined
  resolveExecutionModel(session: PersistedChatSession): Promise<DelegatedExecutionModelAdmission>
  settlementContinuations?: Readonly<{
    dispatch(request: DelegationSettlementDispatch): Promise<void> | void
  }>
}>

type RootDelegatedWorkEvent =
  | Readonly<{ kind: 'permission-requested'; request: AcpPermissionRequest }>
  | Readonly<{ kind: 'permission-settled'; requestId: string }>
  | Readonly<{ kind: 'records-changed'; sessionId: string }>
  | Readonly<{ kind: 'admission-rejected'; sessionId: string; reason: string }>
  | Readonly<{ kind: 'unavailable-reason-cleared'; sessionId: string }>

type RootDelegatedWorkControl = Readonly<{
  taskInteractions?: TaskDelegateInteractions
  pendingPermissions(): readonly AcpPermissionRequest[]
  unavailableReasons?(): Readonly<Record<string, DelegatedWorkUnavailableReason>>
  clearUnavailableReason?(sessionId: string): void
  subscribe(listener: (event: RootDelegatedWorkEvent) => void): () => void
  respondToPermission(response: AcpPermissionResponse): Promise<boolean>
  setPermissionProfile(sessionId: string, profile: PermissionProfileId): Promise<void>
  cancelTurn?(sessionId: string, initiatingTurnMessageId: string): Promise<void>
  stopActiveBranch?(sessionId: string): Promise<void>
  stopSession(sessionId: string): Promise<void>
  respondQuestion?(
    input: NonNullable<ElicitationResponse['delegatedQuestion']> & Readonly<{ requestId: string }>
  ): Promise<void>
  wakeMessages?(sessionId: string): Promise<void>
  rootExecutionStarted?(sessionId: string, originatingPromptId: string, executionId: string): void
  rootTurnStarted?(
    input: Readonly<{
      sessionId: string
      originatingPromptId: string
    }>
  ): Promise<string | undefined>
  rootTurnEnded?(
    input: Readonly<{
      sessionId: string
      originatingPromptId: string
      clean: boolean
      leaseId?: string
    }>
  ): Promise<void>
  settlementPromptEnded?(sessionId: string, promptId: string): Promise<void>
  // Cancel current work and notifications while retaining the ability to observe future turns.
  stopAll(): Promise<void>
  shutdown(): Promise<void>
  shutdownForQuit(): Promise<void>
  shutdownForUpdateGate(): Promise<void>
  deleteSession(sessionId: string): Promise<void>
  deleteProject(projectId: string): Promise<void>
}>

type ProductionDelegatedWorkComposition = Readonly<{
  host: Pick<
    DurableDelegatedWork,
    | 'delegate'
    | 'children'
    | 'collect'
    | 'stopChildren'
    | 'sendMessage'
    | 'messageReceipt'
    | 'resolveMessage'
    | 'submitOutput'
    | 'requestUserInput'
    | 'readAgentFrame'
  > &
    Readonly<{ isDelegationAllowed(session: SessionKey): Promise<boolean> }>
  root: RootDelegatedWorkControl
}>

type ScopedWork = Readonly<{ key: SessionKey; work: DurableDelegatedWork }>

const keyOf = (key: SessionKey): string => `${key.projectId}\u0000${key.sessionId}`

const permissionPublicId = (session: SessionKey, request: RootDelegatePermissionRequest): string =>
  `delegated:${encodeURIComponent(session.projectId)}:${encodeURIComponent(session.sessionId)}:${encodeURIComponent(request.frameId)}:${encodeURIComponent(request.attemptId)}:${encodeURIComponent(request.requestId)}`

const settlementSnapshot = (
  session: PersistedChatSession
): DelegationSettlementSnapshot | undefined => {
  const graph = materializeSessionConversationGraph(session).conversationGraph
  if (!graph) return undefined
  const rootFrame = graph.frames.find(({ id }) => id === graph.rootFrameId)
  if (!rootFrame) return undefined
  const rootBranch = graph.branches.find(({ id }) => id === rootFrame.activeBranchId)
  if (!rootBranch) return undefined
  const activeRootMessages = resolveActiveConversationMessages({
    ...graph,
    activeFrameId: graph.rootFrameId
  })
  const durableRootRuntimeSegmentIds = new Set(
    graph.runtimeSegments
      .filter(({ agentFrameId }) => agentFrameId === graph.rootFrameId)
      .map(({ id }) => id)
  )
  const records = session.runtimeContext?.delegatedWork?.records ?? []
  return {
    projectId: session.projectId,
    sessionId: session.id,
    rootFrameId: graph.rootFrameId,
    rootBranchId: rootBranch.id,
    activeRootPromptIds: activeRootMessages.map(({ id }) => id),
    rootPromptRuntimeSegments: Object.fromEntries(
      activeRootMessages.flatMap(({ id, runtimeSegmentId }) =>
        runtimeSegmentId && durableRootRuntimeSegmentIds.has(runtimeSegmentId)
          ? [[id, runtimeSegmentId]]
          : []
      )
    ),
    attempts: records.flatMap((record) => {
      const frame = graph.frames.find(({ id }) => id === record.agentFrameId)
      if (!frame) return []
      return record.attempts.flatMap((attempt) =>
        attempt.initiatingTurnMessageId
          ? [
              {
                frameId: record.agentFrameId,
                attemptId: attempt.id,
                parentFrameId: frame.parentFrameId ?? '',
                originatingPromptId: attempt.initiatingTurnMessageId,
                name: frame.delegateName ?? frame.agentName ?? record.agentFrameId,
                status: attempt.status
              }
            ]
          : []
      )
    })
  }
}

const createProductionDelegatedWorkComposition = (
  options: ProductionDelegatedWorkOptions
): ProductionDelegatedWorkComposition => {
  const ownership = new DelegatedProcessOwnership(options.dataRoot)
  const workspace = createProductionFrameWorkspace({
    ownership,
    root: join(options.dataRoot, 'delegation'),
    resolveInput: options.resolveInput
  })
  const works = new Map<string, Promise<ScopedWork>>()
  const permissions = new Map<
    string,
    Readonly<{ key: SessionKey; request: RootDelegatePermissionRequest }>
  >()
  const listeners = new Set<(event: RootDelegatedWorkEvent) => void>()
  const unavailableReasons = new Map<string, DelegatedWorkUnavailableReason>()
  // The logical prompt survives Resume, but only the newly admitted runtime execution can
  // create work. Cancelled capabilities remain revoked forever, including across async waits.
  const rootExecutions = new Map<string, string>()
  const cancellingTurns = new Map<string, number>()
  const cancelledExecutions = new Set<string>()
  const cancelledTurns = new Set<string>()
  const cancelledSessionTurns = new Set<string>()
  const cancelledTurnKey = (key: SessionKey, messageId: string): string =>
    `${keyOf(key)}\u0000${messageId}`
  const artifactEvidence = options.artifactEvidence
    ? createDelegatedArtifactEvidence(options.artifactEvidence)
    : undefined
  const reviewEvidence = options.reviewEvidence
    ? createDelegatedReviewEvidence(options.reviewEvidence)
    : undefined
  const settlementWake = options.settlementContinuations
    ? new DelegationSettlementWakeOwner({
        readSnapshot: async (sessionId) => {
          const sessions = (await options.sessions.findSessions?.(sessionId)) ?? []
          const matches = sessions.filter(({ id }) => id === sessionId)
          return matches.length === 1 ? settlementSnapshot(matches[0]) : undefined
        },
        dispatch: (request) => options.settlementContinuations!.dispatch(request)
      })
    : undefined

  const publish = (event: RootDelegatedWorkEvent): void => {
    for (const listener of listeners) listener(event)
  }
  const projectPermission = (
    key: SessionKey,
    request: RootDelegatePermissionRequest
  ): AcpPermissionRequest => ({
    requestId: permissionPublicId(key, request),
    sessionId: key.sessionId,
    toolCallId: request.frameId,
    title: request.action,
    providerToolName: request.providerToolName,
    isMcp: request.isMcp,
    toolKind: request.toolKind,
    options: request.options.map((option) => ({ ...option })),
    delegated: {
      frameId: request.frameId,
      attemptId: request.attemptId,
      childTitle: request.childTitle,
      riskScope: request.riskScope
    }
  })
  const observePermission = (key: SessionKey, event: RootDelegatePermissionEvent): void => {
    const publicId = permissionPublicId(key, event.request)
    if (event.kind === 'requested') {
      permissions.set(publicId, { key, request: event.request })
      publish({ kind: 'permission-requested', request: projectPermission(key, event.request) })
      return
    }
    if (permissions.delete(publicId)) publish({ kind: 'permission-settled', requestId: publicId })
  }

  const createScopedWork = async (key: SessionKey): Promise<ScopedWork> => {
    const session = await options.sessions.readSession(key)
    if (!session || session.id !== key.sessionId || session.projectId !== key.projectId) {
      throw new Error('Delegated Work Session is unavailable.')
    }
    if (!session.agentFrameworkId) {
      throw new Error('Delegated Work requires a durable Session framework identity.')
    }
    // Pooled framework processes have Session receipts independent of any child Attempt.
    await ownership.recover(key)
    const framework = await options.frameworks.forSession(session, ownership)
    if (framework.frameworkId !== session.agentFrameworkId) {
      throw new Error('Delegated Work framework composition does not match the durable Session.')
    }
    const records = createSessionDelegatedWorkRecords(
      {
        commands: options.sessions.commands,
        readSession: options.sessions.readSession,
        frameworkId: framework.frameworkId,
        onRecordsChanged: () => {
          publish({ kind: 'records-changed', sessionId: key.sessionId })
          void settlementWake?.onRecordsChanged(key.sessionId)
        }
      },
      key
    )
    const work = createDurableDelegatedWork({
      execution: ownership.protectExecution(framework.execution, key, framework.frameworkId),
      records,
      resolveExecutionModel: async () => {
        try {
          return await options.resolveExecutionModel(session)
        } catch (error) {
          throw new DurableDelegatedWorkError(
            'admission_rejection',
            `configured Subagent model is unavailable: ${error instanceof Error ? error.message : String(error)}`,
            'The configured Subagent model is unavailable. Open Settings → Model → Scenario models and choose an available model.'
          )
        }
      },
      assertAvailable: framework.assertAvailable,
      certifyBackend: framework.certifyBackend,
      resolveSpecialist: options.resolveSpecialist,
      resolveSpecialistReference: options.resolveSpecialistReference,
      validateInput: (identity) => workspace.validateInput(identity, key),
      workspace,
      artifactEvidence,
      reviewEvidence,
      deliverToParent: options.parentMessages?.deliver,
      onRootPermissionEvent: (event) => observePermission(key, event),
      onAgentRuntimeUpdate: options.onAgentRuntimeUpdate,
      assertTurnOpen: (session, messageId, executionId) => {
        const identity = `${session.sessionId}\u0000${messageId}`
        if (
          executionId &&
          rootExecutions.get(identity) === executionId &&
          !cancelledExecutions.has(executionId) &&
          !cancellingTurns.has(identity)
        )
          return
        if (
          Boolean(executionId) ||
          cancellingTurns.has(identity) ||
          cancelledTurns.has(cancelledTurnKey(session, messageId)) ||
          cancelledSessionTurns.has(`${session.sessionId}\u0000${messageId}`)
        ) {
          throw new DurableDelegatedWorkError(
            'conflict',
            'the initiating Conversation Turn is cancelled and cannot admit delegated work'
          )
        }
      }
    })
    // Startup hydration may already have marked interrupted Attempts cancelled. Their status is
    // not proof of process cleanup: a cold composition must recover ownership and remove each
    // runtime home before admitting more work. Failed cleanup remains retryable on the next open.
    const snapshot = await records.snapshot()
    for (const child of snapshot.records) {
      for (const attempt of child.attempts) {
        if (attempt.status === 'running' || attempt.cancellationReason === 'runtime_interrupted')
          await workspace.deleteAttemptRuntime(key, attempt.id)
      }
    }
    await work.recoverInterrupted()
    return Object.freeze({ key, work })
  }

  const workFor = (key: SessionKey): Promise<ScopedWork> => {
    const identity = keyOf(key)
    const existing = works.get(identity)
    if (existing) return existing
    const created = createScopedWork(key)
    works.set(identity, created)
    void created.catch(() => {
      if (works.get(identity) === created) works.delete(identity)
    })
    return created
  }
  const worksForSession = async (sessionId: string): Promise<ScopedWork[]> =>
    Promise.all(
      [...works.entries()]
        .filter(([identity]) => identity.endsWith(`\u0000${sessionId}`))
        .map(([, work]) => work)
    )
  const worksForProject = async (projectId: string): Promise<ScopedWork[]> =>
    Promise.all(
      [...works.entries()]
        .filter(([identity]) => identity.startsWith(`${projectId}\u0000`))
        .map(([, work]) => work)
    )

  const host: ProductionDelegatedWorkComposition['host'] = Object.freeze({
    async isDelegationAllowed(session) {
      return (await options.sessions.readSession(session))?.delegationPolicy !== 'deny'
    },
    async delegate(caller, request, delegateOptions) {
      caller = {
        ...caller,
        permissionPrompts: options.resolvePermissionPrompts?.(caller.session.sessionId)
      }
      try {
        const policySession = await options.sessions.readSession(caller.session)
        if (policySession?.delegationPolicy === 'deny') {
          throw DurableDelegatedWorkError.delegationDisabled()
        }
        const result = await (
          await workFor(caller.session)
        ).work.delegate(caller, request, delegateOptions)
        const unobserved =
          result.kind === 'receipts'
            ? result.children
            : result.kind === 'observations'
              ? result.children.filter(
                  ({ status }) => status === 'running' || status === 'awaiting_user'
                )
              : []
        if (
          unobserved.length > 0 &&
          (!caller.rootExecutionId ||
            (rootExecutions.get(`${caller.session.sessionId}\u0000${caller.originMessageId}`) ===
              caller.rootExecutionId &&
              !cancelledExecutions.has(caller.rootExecutionId)))
        ) {
          settlementWake?.trackUnobservedAttempts({
            sessionId: caller.session.sessionId,
            originatingPromptId: caller.originMessageId,
            attempts: unobserved
          })
        }
        unavailableReasons.delete(caller.session.sessionId)
        return result
      } catch (error) {
        const session = await options.sessions.readSession(caller.session)
        if (
          error instanceof DurableDelegatedWorkError &&
          error.userFacingUnavailableReason &&
          (session?.runtimeContext?.delegatedWork?.records.length ?? 0) === 0
        ) {
          const reason = error.userFacingUnavailableReason
          unavailableReasons.set(caller.session.sessionId, {
            kind: error.unavailableKind ?? 'unavailable',
            reason
          })
          publish({
            kind: 'admission-rejected',
            sessionId: caller.session.sessionId,
            reason
          })
        }
        throw error
      }
    },
    async children(caller, frameIds) {
      return (await workFor(caller.session)).work.children(caller, frameIds)
    },
    async collect(caller, selectors, collectOptions) {
      const observations = await (
        await workFor(caller.session)
      ).work.collect(caller, selectors, collectOptions)
      const observed = observations.filter(
        ({ status }) => status !== 'running' && status !== 'awaiting_user'
      )
      if (observed.length > 0) {
        settlementWake?.markAttemptsObserved({
          sessionId: caller.session.sessionId,
          originatingPromptId: caller.originMessageId,
          attempts: observed
        })
      }
      return observations
    },
    async submitOutput(caller, value) {
      return (await workFor(caller.session)).work.submitOutput(caller, value)
    },
    async requestUserInput(caller, request, requestId) {
      return (await workFor(caller.session)).work.requestUserInput(caller, request, requestId)
    },
    async stopChildren(caller, frameIds) {
      return (await workFor(caller.session)).work.stopChildren(caller, frameIds)
    },
    async sendMessage(caller, targetFrameId, message, messageOptions) {
      caller = {
        ...caller,
        permissionPrompts:
          caller.role === 'main'
            ? options.resolvePermissionPrompts?.(caller.session.sessionId)
            : caller.permissionPrompts
      }
      return (await workFor(caller.session)).work.sendMessage(
        caller,
        targetFrameId,
        message,
        messageOptions
      )
    },
    async messageReceipt(caller, selector, receiptOptions) {
      return (await workFor(caller.session)).work.messageReceipt(caller, selector, receiptOptions)
    },
    async resolveMessage(caller, messageId, resolveOptions) {
      return (await workFor(caller.session)).work.resolveMessage(caller, messageId, resolveOptions)
    },
    async readAgentFrame(session, frameId) {
      return (await workFor(session)).work.readAgentFrame(session, frameId)
    }
  })

  // Returns true when every error in an AggregateError from recover() is a cleanup-confirmation
  // error, i.e. all affected receipts are blocked but no unexpected failure occurred. Storage-read
  // failures (corrupt receipts, permission denied) have a cause and must propagate even during
  // quit/update; only suppress per-receipt cleanup-pending errors (no cause).
  const isOnlyCleanupPending = (error: unknown): boolean => {
    if (error instanceof DelegateExecutionCleanupError) {
      // DelegateExecutionCleanupError with a cause: recursively check if the cause itself is
      // cleanup-pending. This handles wrapping by the execution layer where real cleanup failures
      // are wrapped with context but the root cause is still a cleanup-pending error.
      if (error.cause !== undefined) {
        return isOnlyCleanupPending(error.cause)
      }
      // Without a cause, distinguish between legitimate cleanup-pending (suppressible during
      // quit/update) and storage errors (must always propagate). Storage validation/read errors
      // use specific messages that indicate corruption rather than unconfirmed process cleanup.
      const message = error.message || ''
      const isStorageError =
        message.includes('Invalid delegated process ownership scope') ||
        message.includes('could not be read')
      if (isStorageError) {
        return false // Storage corruption must propagate
      }
      return true // Cleanup-pending without storage error
    }
    if (error instanceof AggregateError && error.errors.length > 0) {
      return error.errors.every((e) => isOnlyCleanupPending(e))
    }
    return false
  }

  const stopScopedWork = async (
    suppressCleanupPending = false,
    log?: { warn(msg: string, err: unknown): void }
  ): Promise<void> => {
    const scoped = await Promise.all([...works.values()])
    const results = await Promise.allSettled(scoped.map(({ key, work }) => work.stopSession(key)))
    // Recover ownership receipts for all live scoped work. When suppressCleanupPending is true
    // (only at the global quit/update reaping gate), blocked receipts (process cleanup unconfirmed)
    // are not propagated into the shutdown aggregate: one unprovable workspace must not silently
    // block app quit. Workspace files remain protected — deletion and prepare still block until
    // recovery succeeds. For ordinary stopAll/shutdown, cleanup failures propagate normally.
    try {
      await ownership.recover({}, true)
    } catch (error) {
      if (suppressCleanupPending && isOnlyCleanupPending(error)) {
        log?.warn(
          'Delegated process cleanup is unconfirmed; affected workspace remains protected.',
          error
        )
      } else {
        throw error
      }
    }
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    // When suppressing cleanup-pending errors, filter them from work.stopSession failures too.
    // Each work.stopSession can internally call recoverCleanup() and reject with cleanup errors.
    const filteredFailures = suppressCleanupPending
      ? failures.filter((error) => !isOnlyCleanupPending(error))
      : failures
    if (filteredFailures.length) {
      throw new AggregateError(filteredFailures, 'Delegated work shutdown failed.')
    }
    // Log suppressed cleanup failures from work.stopSession if any
    if (suppressCleanupPending && filteredFailures.length < failures.length) {
      log?.warn(
        'Work-level process cleanup is unconfirmed; affected workspace remains protected.',
        failures.filter((e) => isOnlyCleanupPending(e))
      )
    }
  }

  const stopForGlobalGate = async (): Promise<void> => {
    try {
      await stopScopedWork(true, console)
    } finally {
      try {
        await options.frameworks.shutdown?.()
      } catch (error) {
        log.warn('Shared delegate runtime shutdown failed.', diagnosticErrorFields(error))
      }
    }
  }

  const root: RootDelegatedWorkControl = Object.freeze({
    taskInteractions: {
      async permissions(key) {
        const scoped = await works.get(keyOf(key))
        if (!scoped) return []
        return (await scoped.work.rootPermissionRequests(key)).flatMap((request) =>
          request.taskBranchId
            ? [{ request: projectPermission(key, request), branchId: request.taskBranchId }]
            : []
        )
      },
      async respondPermission(key, input, decision) {
        const pending = permissions.get(input.requestId)
        if (
          !pending ||
          keyOf(pending.key) !== keyOf(key) ||
          pending.request.frameId !== input.frameId ||
          pending.request.attemptId !== input.attemptId ||
          pending.request.taskBranchId !== input.branchId
        )
          return false
        const scoped = await works.get(keyOf(key))
        if (!scoped) return false
        await scoped.work.respondToPermission(
          key,
          {
            frameId: input.frameId,
            attemptId: input.attemptId,
            requestId: pending.request.requestId,
            optionId: input.optionId
          },
          decision
        )
        return true
      },
      async answerQuestion(key, input) {
        await (await workFor(key)).work.confirmQuestion(key, input)
      }
    } satisfies TaskDelegateInteractions,
    pendingPermissions: () =>
      Object.freeze(
        [...permissions.values()].map(({ key, request }) => projectPermission(key, request))
      ),
    unavailableReasons: () => Object.freeze(Object.fromEntries(unavailableReasons)),
    // Re-enabling Delegation for a Session invalidates the last admission rejection; clearing it
    // unpublishes the stale notice in the next runtime state snapshot.
    clearUnavailableReason(sessionId: string) {
      if (!unavailableReasons.delete(sessionId)) return
      publish({ kind: 'unavailable-reason-cleared', sessionId })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async respondToPermission(response) {
      const pending = permissions.get(response.requestId)
      if (!pending) {
        if (response.requestId.startsWith('delegated:')) {
          throw new Error('Delegated permission request is no longer active.')
        }
        return false
      }
      const scoped = await workFor(pending.key)
      await scoped.work.respondToPermission(pending.key, {
        frameId: pending.request.frameId,
        attemptId: pending.request.attemptId,
        requestId: pending.request.requestId,
        ...(response.optionId ? { optionId: response.optionId } : {}),
        ...(response.cancelled ? { cancelled: true } : {})
      })
      return true
    },
    async setPermissionProfile(sessionId, profile) {
      const scoped = await worksForSession(sessionId)
      await Promise.all(scoped.map(({ key, work }) => work.setPermissionProfile(key, profile)))
    },
    async cancelTurn(sessionId, initiatingTurnMessageId) {
      const settlementInvalidation = settlementWake?.invalidateBranch(
        sessionId,
        initiatingTurnMessageId
      )
      const turnKey = `${sessionId}\u0000${initiatingTurnMessageId}`
      const executionId = rootExecutions.get(turnKey)
      if (executionId) cancelledExecutions.add(executionId)
      cancellingTurns.set(turnKey, (cancellingTurns.get(turnKey) ?? 0) + 1)
      cancelledSessionTurns.add(turnKey)
      const pendingScoped = [...works.entries()].filter(([identity]) =>
        identity.endsWith(`\u0000${sessionId}`)
      )
      // Fence synchronously, before the first await. Host admissions already holding this scoped work
      // re-check the composition-owned fence immediately before their durable commit.
      for (const [identity] of pendingScoped) {
        cancelledTurns.add(`${identity}\u0000${initiatingTurnMessageId}`)
      }
      try {
        const scoped = await Promise.all(pendingScoped.map(([, work]) => work))
        const results = await Promise.allSettled([
          settlementInvalidation,
          ...scoped.map(({ key, work }) =>
            work.cancelTurn(key, initiatingTurnMessageId, executionId)
          )
        ])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure?.status === 'rejected') throw failure.reason
      } finally {
        const remaining = (cancellingTurns.get(turnKey) ?? 1) - 1
        if (remaining) cancellingTurns.set(turnKey, remaining)
        else cancellingTurns.delete(turnKey)
      }
    },
    async stopActiveBranch(sessionId) {
      const scoped = await worksForSession(sessionId)
      const results = await Promise.allSettled(
        scoped.map(({ key, work }) => work.stopActiveBranch(key))
      )
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (failures.length > 0) {
        throw new AggregateError(failures, 'One or more Subagent Attempts could not be stopped.')
      }
    },
    async stopSession(sessionId) {
      settlementWake?.invalidateSession(sessionId)
      const scoped = await worksForSession(sessionId)
      const results = await Promise.allSettled(scoped.map(({ key, work }) => work.stopSession(key)))
      // Attempt recovery but propagate cleanup-pending errors. Unlike quit/update gates, ordinary
      // stopSession must surface unresolved ownership so the caller knows cleanup is unconfirmed.
      await ownership.recover({ sessionId })
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (failures.length) throw new AggregateError(failures, 'Delegated Session stop failed.')
    },
    async respondQuestion(input) {
      const key = { projectId: input.projectId, sessionId: input.sessionId }
      const work = (await workFor(key)).work
      if (input.action === 'draft') {
        if (input.questionIndex === undefined) {
          throw new Error('Delegated question draft requires a question index.')
        }
        if (!input.expectedDraft) throw new Error('Missing delegated question draft baseline.')
        await work.updateQuestionDraft(key, {
          expectedDraft: input.expectedDraft,
          requestId: input.requestId,
          draftAnswers: input.answers,
          questionIndex: input.questionIndex
        })
        return
      }
      await work.confirmQuestion(key, { requestId: input.requestId, answers: input.answers })
    },
    async wakeMessages(sessionId) {
      const durableSessions = (await options.sessions.findSessions?.(sessionId)) ?? []
      await Promise.all(
        durableSessions
          .filter((session) => session.id === sessionId)
          .filter(
            (session) =>
              session.agentFrameworkId === undefined ||
              getAgentFramework(session.agentFrameworkId).supportsDelegatedWork
          )
          // A pre-framework-identity Session cannot contain app-owned delegated work. Let its ACP
          // resume return the resolved framework so the existing renderer persistence path can
          // durably adopt it. If delegated state exists, keep createScopedWork's strict identity
          // check because guessing would risk replaying work through the wrong framework.
          .filter(
            (session) =>
              session.agentFrameworkId !== undefined ||
              session.runtimeContext?.delegatedWork !== undefined
          )
          .map((session) => workFor({ projectId: session.projectId, sessionId: session.id }))
      )
      const scoped = await worksForSession(sessionId)
      await Promise.all(scoped.map(({ work }) => work.wakeMessages()))
    },
    async rootTurnEnded(input) {
      await settlementWake?.onRootTurnEnded(input)
    },
    rootExecutionStarted(sessionId, originatingPromptId, executionId) {
      rootExecutions.set(`${sessionId}\u0000${originatingPromptId}`, executionId)
    },
    async rootTurnStarted(input) {
      return settlementWake?.onRootTurnStarted(input)
    },
    async settlementPromptEnded(sessionId, promptId) {
      await settlementWake?.onWakePromptEnded(sessionId, promptId)
    },
    async stopAll() {
      settlementWake?.invalidateAll()
      await stopScopedWork(false) // Do not suppress cleanup errors in ordinary stopAll
    },
    async shutdown() {
      settlementWake?.shutdown()
      await stopScopedWork(false) // Do not suppress cleanup errors in ordinary shutdown
    },
    async shutdownForQuit() {
      settlementWake?.shutdown()
      await stopForGlobalGate()
    },
    async shutdownForUpdateGate() {
      settlementWake?.invalidateAll() // Invalidate current work without latching to stopped
      await stopForGlobalGate()
    },
    async deleteSession(sessionId) {
      settlementWake?.invalidateSession(sessionId)
      const scoped = await worksForSession(sessionId)
      const durableSessions = (await options.sessions.findSessions?.(sessionId)) ?? []
      const keys = new Map<string, SessionKey>()
      for (const { key } of scoped) keys.set(keyOf(key), key)
      for (const session of durableSessions) {
        if (session.id === sessionId) {
          const key = { projectId: session.projectId, sessionId: session.id }
          keys.set(keyOf(key), key)
        }
      }
      const workDeletion = await Promise.allSettled(
        scoped.map(({ key, work }) => work.stopSession(key))
      )
      const workFailures = workDeletion.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (workFailures.length > 0) {
        throw new AggregateError(workFailures, `Delegated Session cleanup failed: ${sessionId}`)
      }
      // Cover dormant workspaces only after every live owner has stopped successfully.
      // Retain failed owners so a retry cannot forget an unconfirmed process teardown.
      const workspaceDeletion = await Promise.allSettled(
        [...keys.values()].map(async (key) => {
          await options.frameworks.shutdownScope?.(key)
          await workspace.deleteSession(key)
        })
      )
      const failures = workspaceDeletion.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (failures.length > 0) {
        throw new AggregateError(failures, `Delegated Session cleanup failed: ${sessionId}`)
      }
      for (const { key } of scoped) works.delete(keyOf(key))
      for (const [requestId, pending] of permissions) {
        if (pending.key.sessionId === sessionId) permissions.delete(requestId)
      }
      unavailableReasons.delete(sessionId)
    },
    async deleteProject(projectId) {
      await settlementWake?.invalidateProject(projectId)
      const scoped = await worksForProject(projectId)
      const workDeletion = await Promise.allSettled(
        scoped.map(({ key, work }) => work.stopSession(key))
      )
      const workFailures = workDeletion.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (workFailures.length > 0) {
        throw new AggregateError(workFailures, `Delegated Project cleanup failed: ${projectId}`)
      }
      // The stable Project directory is authoritative for dormant workspaces. Removing it directly
      // covers Sessions that have no in-memory work after restart as well as every cached Session
      // settled above.
      try {
        await options.frameworks.shutdownScope?.({ projectId })
        await workspace.deleteProject(projectId)
      } catch (error) {
        throw new AggregateError([error], `Delegated Project cleanup failed: ${projectId}`)
      }
      for (const { key } of scoped) {
        works.delete(keyOf(key))
        for (const [requestId, pending] of permissions) {
          if (pending.key.projectId === key.projectId && pending.key.sessionId === key.sessionId) {
            permissions.delete(requestId)
          }
        }
        unavailableReasons.delete(key.sessionId)
      }
    }
  })

  return Object.freeze({ host, root })
}

export { createProductionDelegatedWorkComposition }
export type {
  CertifiedSessionFramework,
  ProductionDelegatedWorkComposition,
  ProductionDelegatedWorkOptions,
  RootDelegatedWorkControl,
  RootDelegatedWorkEvent
}
