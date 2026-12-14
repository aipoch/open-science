import { DEFAULT_AGENT_FRAMEWORK_ID } from '../../shared/agent-framework-id'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import type { AcpPromptRequest, AcpRuntimeEventInput } from '../../shared/acp'
import { resolveActiveConversationMessages } from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type {
  ActivePlanProjection,
  GeneratePlanContent,
  PlanProtectedContextSource,
  PlanResponseCommand,
  PlanResponseIdentity,
  SessionPlanStepStatus
} from '../../shared/session-plan/contract'
import { formatPlanProtectedContext, PlanCommandError } from '../../shared/session-plan/contract'
import { renderAppMcpToolReferences } from '../agent-framework/app-mcp-names'
import type { NotebookExecutionIntent } from '../notebook/execution-intent'
import { PlanContextFileStore } from '../session-plan/plan-context-file'
import {
  SESSION_PLAN_FILE_CHANGED_DURING_PREPARATION,
  SESSION_PLAN_FILE_REFERENCE,
  SESSION_PLAN_FILE_UNAVAILABLE
} from '../session-plan/plan-context-guidance'
import { matchesPlanDelivery } from '../session-plan/plan-delivery'
import type { PlanResponseResult } from '../session-plan/plan-service'
import type {
  AcpPromptTurnMode,
  AcpPromptTurnPlanContext,
  AcpPromptTurnPlanWorkflow
} from './prompt-turn-workflow'
import type { AcpRuntimeBaseOwners } from './runtime-base-composition'
import type { AcpRuntimeOptions } from './runtime-contract'
import type { AcpRuntimeSessionOwners } from './runtime-session-composition'
import type { AcpPromptSessionInteractionScope } from './session-interaction-owner'
import { SessionPlanDeliveryOwner } from './session-plan-delivery-owner'
import {
  AcpPlanContinuationWorkflow,
  type PlanContinuationDependencies
} from './plan-continuation-workflow'

type AcpSessionPlanCall = Readonly<{
  projectId: string
  sessionId: string
  operation: 'generate' | 'approve' | 'reject' | 'updateStepStatus'
  input?: unknown
  signal?: AbortSignal
}>

const log = createLogger('acp')

const safeLogError = (message: string, error: unknown): void => {
  try {
    log.error(message, errorLogFields(error))
  } catch {
    // Plan projection and the original operation result take precedence over diagnostics.
  }
}

const safeLogInfo = (message: string, fields: Record<string, unknown>): void => {
  try {
    log.info(message, fields)
  } catch {
    // Plan state and the original operation result take precedence over diagnostics.
  }
}

type PlanReferenceRefresh =
  | Readonly<{ availability: 'disabled' | 'absent' }>
  | Readonly<{ availability: 'unavailable'; warning: string }>
  | Readonly<{
      availability: 'available'
      reference: string
      artifactVersionId: string
      revision: number
    }>

const waitForPlanApproval = (
  approval: Promise<unknown>,
  signal?: AbortSignal,
  onTransportDetached?: () => void
): Promise<unknown> => {
  if (!signal) return approval
  if (signal.aborted) {
    void approval.catch(() => undefined)
    onTransportDetached?.()
    return Promise.reject(new Error('Session Plan RPC transport disconnected.'))
  }
  return new Promise((resolve, reject) => {
    const detached = (): void => {
      signal.removeEventListener('abort', detached)
      onTransportDetached?.()
      reject(new Error('Session Plan RPC transport disconnected.'))
    }
    signal.addEventListener('abort', detached, { once: true })
    void approval.then(
      (value) => {
        signal.removeEventListener('abort', detached)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', detached)
        reject(error)
      }
    )
  })
}

// Composes ACP-facing Session Plan application policy around the authoritative Plan, interaction,
// Artifact, durable-branch, and publication owners. It owns no mutable state of its own.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
const composeAcpRuntimePlanWorkflow = (
  options: AcpRuntimeOptions,
  base: AcpRuntimeBaseOwners,
  session: AcpRuntimeSessionOwners,
  hooks: Readonly<{
    deliveries?: Pick<SessionPlanDeliveryOwner, 'accept' | 'begin' | 'clear' | 'rearmUnaccepted'>
    pauseProvider?: (sessionId: string, sequence: number) => () => void
    contextFiles?: Pick<PlanContextFileStore, 'refresh'>
  }> = {}
) => {
  const service = base.planService
  const interactions = base.planInteractions
  const sessionInteractions = base.sessionInteractions
  const planSessions = options.plan?.sessions
  const deliveryOwner = hooks.deliveries
  const pushEvent = (event: AcpRuntimeEventInput): void => session.publication.pushEvent(event)
  const withReviewIdentity = (
    sessionId: string,
    value: ActivePlanProjection
  ): ActivePlanProjection => {
    const { externalResponse, ...projection } = value
    void externalResponse
    const reviewRequestId = interactions.reviewRequestIdFor(sessionId, projection.artifactVersionId)
    return reviewRequestId ? { ...projection, reviewRequestId } : projection
  }
  const publishProjection = (sessionId: string, projection: ActivePlanProjection): void => {
    projection = withReviewIdentity(sessionId, projection)
    try {
      pushEvent({
        id: `session-plan-${projection.artifactVersionId}-${projection.revision}${projection.reviewRequestId ? `-${projection.reviewRequestId}` : ''}`,
        timestamp: Date.now(),
        kind: 'plan',
        level: 'info',
        sessionId,
        ...(projection.originatingTaskRunId && projection.originatingPromptMessageId
          ? { promptMessageId: projection.originatingPromptMessageId }
          : {}),
        title: 'Session Plan updated',
        planProjection: projection
      })
    } catch (error) {
      safeLogError('Session Plan projection callback failed', error)
    }
  }
  const containsDurableBranchMessage = async (
    projectId: string,
    sessionId: string,
    messageId: string | undefined
  ): Promise<boolean> =>
    Boolean(
      messageId &&
      planSessions &&
      (await planSessions.containsMessageOnActiveBranch(projectId, sessionId, messageId))
    )
  const isVisibleToDurableBranch = (
    projectId: string,
    sessionId: string,
    projection: ActivePlanProjection
  ): Promise<boolean> =>
    containsDurableBranchMessage(projectId, sessionId, projection.originatingPromptMessageId)
  const assertVisibleToDurableBranch = async (
    projectId: string,
    sessionId: string,
    projection: ActivePlanProjection
  ): Promise<void> => {
    if (!(await isVisibleToDurableBranch(projectId, sessionId, projection))) {
      throw new PlanCommandError(
        'interaction-mismatch',
        'The active Session Plan does not belong to the durable active Message Branch.'
      )
    }
  }
  // The file is a derived, session-scoped read view. It never authorizes work or owns Plan state.
  const contextFiles =
    hooks.contextFiles ??
    (service &&
    options.artifacts?.dataRoot &&
    options.notebook &&
    (!options.sessionCapabilityPolicy || options.sessionCapabilityPolicy.role === 'primary')
      ? new PlanContextFileStore({
          storageRoot: options.artifacts.dataRoot,
          readCurrent: async (projectId, sessionId) => {
            const current = await service.getProjection(projectId, sessionId)
            return current && (await isVisibleToDurableBranch(projectId, sessionId, current))
              ? current
              : undefined
          }
        })
      : undefined)
  const refreshPlanReference = async (
    projectId: string,
    sessionId: string
  ): Promise<PlanReferenceRefresh> => {
    if (!contextFiles) return { availability: 'disabled' }
    try {
      const refreshed = await contextFiles.refresh(projectId, sessionId)
      if (!refreshed) return { availability: 'absent' }
      return {
        availability: 'available',
        reference: renderAppMcpToolReferences(
          base.backendGeneration?.current.framework.id ??
            options.framework?.id ??
            DEFAULT_AGENT_FRAMEWORK_ID,
          SESSION_PLAN_FILE_REFERENCE
        ),
        artifactVersionId: refreshed.artifactVersionId,
        revision: refreshed.revision
      }
    } catch (error) {
      safeLogError('Session Plan context file refresh failed', error)
      return { availability: 'unavailable', warning: SESSION_PLAN_FILE_UNAVAILABLE }
    }
  }
  const attachPlanReference = async (
    result: object,
    projectId: string,
    sessionId: string,
    includeAvailable = true
  ): Promise<void> => {
    const refreshed = await refreshPlanReference(projectId, sessionId)
    if (
      (refreshed.availability === 'available' || refreshed.availability === 'unavailable') &&
      (includeAvailable || refreshed.availability === 'unavailable')
    ) {
      Object.assign(result, {
        planContext:
          refreshed.availability === 'available' ? refreshed.reference : refreshed.warning
      })
    }
  }
  const sourceForProjection = (
    projection: ActivePlanProjection,
    refreshed: PlanReferenceRefresh
  ): PlanProtectedContextSource | undefined => {
    if (refreshed.availability === 'disabled') return undefined
    if (refreshed.availability === 'unavailable') {
      return { kind: 'file-unavailable', warning: refreshed.warning }
    }
    if (
      refreshed.availability === 'available' &&
      refreshed.artifactVersionId === projection.artifactVersionId &&
      refreshed.revision === projection.revision
    ) {
      return { kind: 'file-reference', reference: refreshed.reference }
    }
    return { kind: 'file-unverified', warning: SESSION_PLAN_FILE_CHANGED_DURING_PREPARATION }
  }
  const beginDeliveryReceipt = async (
    projectId: string,
    sessionId: string,
    commandId: string
  ): Promise<boolean> => {
    if (!deliveryOwner) return false
    return deliveryOwner.begin(projectId, sessionId, commandId)
  }
  const clearDeliveryReceipt = async (
    projectId: string,
    sessionId: string,
    commandId: string
  ): Promise<void> => {
    if (!(await deliveryOwner?.clear(projectId, sessionId, commandId))) {
      throw new Error('The Plan delivery receipt changed before live handoff completed.')
    }
  }
  const rearmDeliveryReceipt = async (
    projectId: string,
    sessionId: string,
    commandId: string
  ): Promise<void> => {
    if (!(await deliveryOwner?.rearmUnaccepted(projectId, sessionId, commandId))) {
      throw new Error('The Plan delivery receipt could not be rearmed after handoff loss.')
    }
  }
  const rejectApprovalForInteraction = (
    sessionId: string,
    interactionId: string,
    reason: string,
    expectedApprovalToken = interactions.approvalTokenFor(sessionId)
  ): void => {
    if (interactions.approvalTokenFor(sessionId) !== expectedApprovalToken) return
    interactions.releaseApprovalReservation(sessionId, interactionId)
    if (interactions.approvalInteractionIdFor(sessionId) !== interactionId) return
    interactions.rejectApproval(sessionId, reason)
  }
  const pausePendingProvider = (execution: AcpPromptSessionInteractionScope): boolean => {
    const response = interactions.approvalResponseFor(execution.sessionId)
    if (
      !hooks.pauseProvider ||
      !response ||
      execution.signal.aborted ||
      sessionInteractions.current(execution.sessionId) !== execution
    )
      return false
    if (!interactions.providerPauseFor(execution.sessionId)) {
      interactions.suspendProvider(execution.sessionId, execution.sequence, response, () =>
        hooks.pauseProvider!(execution.sessionId, execution.sequence)
      )
    }
    return true
  }
  const call = async (input: AcpSessionPlanCall): Promise<unknown> => {
    const approvalToken = interactions.approvalTokenFor(input.sessionId)
    if (!service) {
      throw new PlanCommandError(
        'plan-unavailable',
        'Session Plan capability is not configured. This operation was not attempted. Open-Science must provide the capability before another Plan call.'
      )
    }
    if (interactions.providerPauseFor(input.sessionId)) {
      throw new PlanCommandError(
        'plan-review-pending',
        'The Session Plan response has not been delivered. Wait for Open-Science to resume this task before making another Plan call.'
      )
    }
    if (input.operation === 'generate') {
      const execution = sessionInteractions.current(input.sessionId)
      if (execution?.kind === 'prompt' && execution.permissionPrompts === 'none') {
        throw new PlanCommandError(
          'interaction-mismatch',
          'Plan approval is unavailable in unattended execution. Do not retry or infer approval.'
        )
      }
      if (!execution || execution.kind !== 'prompt') {
        throw new PlanCommandError(
          'interaction-mismatch',
          'No active prompt interaction can generate a Session Plan. Generation was not attempted. Wait for Open-Science to establish the active interaction before another Plan call.'
        )
      }
      const interactionId = base.artifactTurns?.snapshot(
        base.artifactTurns.handleForExecution(execution.turnToken)
      ).promptMessageId
      if (!interactionId) {
        throw new PlanCommandError(
          'interaction-mismatch',
          'The active prompt has no durable Message identity for a Session Plan. Generation was not attempted. Open-Science must establish that identity before another Plan call.'
        )
      }
      interactions.reserveApproval(input.sessionId, interactionId)
      let result: Awaited<ReturnType<NonNullable<typeof service>['generate']>>
      try {
        result = await service.generate({
          projectId: input.projectId,
          sessionId: input.sessionId,
          executionId: execution.turnToken,
          interactionId,
          taskRunId: execution.provenanceContext?.taskRunId,
          content: input.input as GeneratePlanContent
        })
      } catch (error) {
        interactions.releaseApprovalReservation(input.sessionId, interactionId)
        const current = await service.getProjection(input.projectId, input.sessionId)
        if (current) publishProjection(input.sessionId, current)
        throw error
      }
      if (execution.signal.aborted || sessionInteractions.current(input.sessionId) !== execution) {
        interactions.releaseApprovalReservation(input.sessionId, interactionId)
        interactions.release(input.sessionId, result.projection.artifactVersionId)
        publishProjection(input.sessionId, result.projection)
        throw new PlanCommandError(
          'interaction-mismatch',
          'The Plan was saved pending review, but its generating interaction ended. It has not been approved.'
        )
      }
      let approval: Promise<unknown>
      try {
        approval = interactions.parkReservedApproval(input.sessionId, interactionId)
      } catch (error) {
        interactions.release(input.sessionId, result.projection.artifactVersionId)
        throw error
      }
      safeLogInfo('Session Plan generated', {
        projectId: input.projectId,
        sessionId: input.sessionId,
        artifactVersionId: result.projection.artifactVersionId,
        revision: result.projection.revision
      })
      await refreshPlanReference(input.projectId, input.sessionId)
      publishProjection(input.sessionId, result.projection)
      const waitingToken = interactions.approvalTokenFor(input.sessionId)
      return waitForPlanApproval(approval, input.signal, () => {
        // A healthy MCP call already blocks its caller. Only loss of that wait requires
        // application-owned Provider suspension. Keep the human response waiter alive.
        if (
          interactions.approvalTokenFor(input.sessionId) !== waitingToken ||
          execution.signal.aborted ||
          sessionInteractions.current(input.sessionId) !== execution
        )
          return
        if (!pausePendingProvider(execution)) {
          rejectApprovalForInteraction(
            input.sessionId,
            interactionId,
            'The Session Plan RPC transport disconnected while awaiting approval.',
            waitingToken
          )
        }
      })
    }
    if (input.operation === 'approve' || input.operation === 'reject') {
      const projection = await service.getProjection(input.projectId, input.sessionId)
      if (!projection)
        throw new PlanCommandError(
          'no-active-plan',
          'The Session has no active Plan. No decision was submitted.'
        )
      await assertVisibleToDurableBranch(input.projectId, input.sessionId, projection)
      const identity = {
        projectId: input.projectId,
        sessionId: input.sessionId,
        artifactVersionId: projection.artifactVersionId,
        expectedRevision: projection.revision
      }
      const interaction = sessionInteractions.current(input.sessionId)
      const interactionIsLive = interaction !== undefined
      const decision = input.operation === 'approve' ? 'approved' : 'rejected'
      const requiresHumanFeedback = projection.approval === 'pending'
      const authorization =
        interaction?.kind === 'prompt'
          ? {
              sessionId: input.sessionId,
              artifactVersionId: projection.artifactVersionId,
              interactionSequence: interaction.sequence
            }
          : undefined
      if (
        requiresHumanFeedback &&
        (!authorization || !interactions.isAgentDecisionAuthorized(authorization))
      ) {
        throw new PlanCommandError(
          'interaction-mismatch',
          'A pending Session Plan decision requires post-generation human feedback.'
        )
      }
      let decisionAuthorizationConsumed = false
      const beforeDecisionCommit =
        requiresHumanFeedback && authorization
          ? (): boolean => {
              const currentInteraction = sessionInteractions.current(input.sessionId)
              decisionAuthorizationConsumed =
                currentInteraction?.kind === 'prompt' &&
                currentInteraction.sequence === authorization.interactionSequence &&
                interactions.consumeAgentDecisionAuthorization(authorization)
              return decisionAuthorizationConsumed
            }
          : undefined
      const result = await service
        .respond({
          ...identity,
          decision,
          interactionIsLive,
          ...(beforeDecisionCommit ? { beforeDecisionCommit } : {})
        })
        .catch((error: unknown) => {
          const currentInteraction = sessionInteractions.current(input.sessionId)
          if (
            decisionAuthorizationConsumed &&
            authorization &&
            currentInteraction?.kind === 'prompt' &&
            currentInteraction.sequence === authorization.interactionSequence
          ) {
            interactions.authorizeAgentDecision(authorization)
          }
          throw error
        })
      await attachPlanReference(result, input.projectId, input.sessionId)
      try {
        if (
          result.deliveryCommandId &&
          (!interactionIsLive ||
            !(await beginDeliveryReceipt(
              input.projectId,
              input.sessionId,
              result.deliveryCommandId
            )))
        ) {
          publishProjection(input.sessionId, result.projection)
          return result
        }
        if (decision === 'approved' && requiresHumanFeedback && authorization && !result.changed) {
          interactions.releaseAgentDecisionAuthorization(
            input.sessionId,
            authorization.interactionSequence
          )
        }
        interactions.resolveApproval(input.sessionId, result, approvalToken)
        if (result.deliveryCommandId) {
          await clearDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
        }
        const handedOffProjection = result.deliveryCommandId
          ? ((await service.getProjection(input.projectId, input.sessionId)) ?? result.projection)
          : result.projection
        const handedOffResult = { ...result, projection: handedOffProjection }
        await attachPlanReference(handedOffResult, input.projectId, input.sessionId)
        Reflect.deleteProperty(handedOffResult, 'deliveryCommandId')
        safeLogInfo('Session Plan response accepted', {
          projectId: input.projectId,
          sessionId: input.sessionId,
          artifactVersionId: result.projection.artifactVersionId,
          revision: handedOffProjection.revision,
          source: requiresHumanFeedback ? 'agent-after-feedback' : 'agent-delivery',
          decision,
          changed: result.changed
        })
        publishProjection(input.sessionId, handedOffProjection)
        return handedOffResult
      } catch (error) {
        safeLogError('Committed Session Plan decision handoff failed', error)
        publishProjection(input.sessionId, result.projection)
        return {
          ...result,
          deliveryWarning:
            'The Plan decision is committed, but subsequent delivery processing did not return a confirmed result. Delivery completion is unconfirmed. Do not repeat this decision or regenerate the Plan to repair delivery. Report the interruption; the application must check delivery state before attempting recovery.'
        }
      }
    }
    const update = input.input as {
      title: string
      status: SessionPlanStepStatus
      notes?: string
      expectedArtifactVersionId?: string
    }
    const updateInteraction = input.signal
      ? sessionInteractions.current(input.sessionId)
      : undefined
    const assertUpdateInteraction = (): void => {
      if (
        input.signal &&
        (input.signal.aborted ||
          updateInteraction?.kind !== 'prompt' ||
          sessionInteractions.current(input.sessionId) !== updateInteraction)
      ) {
        throw new PlanCommandError(
          'interaction-mismatch',
          'The interaction that requested this Session Plan step update ended. No update was attempted.'
        )
      }
    }
    assertUpdateInteraction()
    const result = await service.updateStepStatus({
      projectId: input.projectId,
      sessionId: input.sessionId,
      title: update.title,
      status: update.status,
      ...(update.notes ? { notes: update.notes } : {}),
      authorizeUpdate: async (projection) => {
        assertUpdateInteraction()
        await assertVisibleToDurableBranch(input.projectId, input.sessionId, projection)
        assertUpdateInteraction()
        if (projection.approval !== 'approved') {
          throw new PlanCommandError(
            'plan-not-approved',
            projection.approval === 'rejected'
              ? 'The Plan was rejected. Do not update or approve it again. A replacement Plan requires a new review before execution.'
              : 'The Plan is pending. Wait for explicit human feedback, then submit the corresponding decision through generate_plan before updating steps.'
          )
        }
        if (
          update.expectedArtifactVersionId !== undefined &&
          update.expectedArtifactVersionId !== projection.artifactVersionId
        ) {
          throw new PlanCommandError('stale-plan', 'A newer Plan Artifact Version is active.')
        }
      }
    })
    safeLogInfo('Session Plan step status updated', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      artifactVersionId: result.projection.artifactVersionId,
      revision: result.projection.revision,
      status: update.status,
      changed: result.changed
    })
    publishProjection(input.sessionId, result.projection)
    await attachPlanReference(result, input.projectId, input.sessionId, false)
    return result
  }
  const projection = (
    projectId: string,
    sessionId: string
  ): Promise<ActivePlanProjection | null> => {
    if (!service) return Promise.resolve(null)
    return service
      .getProjection(projectId, sessionId)
      .then((current) => (current ? withReviewIdentity(sessionId, current) : null))
  }
  const discardUnavailable = async (input: PlanResponseIdentity): Promise<{ revision: number }> => {
    if (!service) {
      throw new PlanCommandError(
        'plan-unavailable',
        'Session Plan capability is not configured. This operation was not attempted. Open-Science must provide the capability before another Plan call.'
      )
    }
    const interaction = sessionInteractions.current(input.sessionId)
    const approvalToken = interactions.approvalTokenFor(input.sessionId)
    const assertCurrent = (): void => {
      if (
        sessionInteractions.current(input.sessionId) !== interaction ||
        interactions.approvalTokenFor(input.sessionId) !== approvalToken ||
        (interaction && !approvalToken)
      ) {
        throw new PlanCommandError(
          'interaction-mismatch',
          'Stop the active turn before discarding the unavailable Plan.'
        )
      }
    }
    assertCurrent()
    const result = await service.discardUnavailable({
      ...input,
      authorizeDiscard: async (plan) => {
        // Legacy Plans may predate origin provenance. Explicit cleanup remains bound to
        // the exact Session/version/revision and the current interaction below.
        if (
          plan.originatingPromptMessageId !== undefined &&
          !(await containsDurableBranchMessage(
            input.projectId,
            input.sessionId,
            plan.originatingPromptMessageId
          ))
        ) {
          throw new PlanCommandError(
            'interaction-mismatch',
            'The Plan does not belong to the active Message Branch.'
          )
        }
      },
      beforePersist: assertCurrent
    })
    if (approvalToken && interactions.approvalTokenFor(input.sessionId) === approvalToken) {
      interactions.rejectApproval(input.sessionId, 'The unavailable Session Plan was discarded.')
    }
    await refreshPlanReference(input.projectId, input.sessionId)
    return result
  }
  const handoffPausedResponse = <Result extends PlanResponseResult>(
    sessionId: string,
    result: Result,
    approvalToken: object | undefined
  ): Result | undefined => {
    const pause = interactions.providerPauseFor(sessionId)
    const current = sessionInteractions.current(sessionId)
    if (
      !pause ||
      current?.kind !== 'prompt' ||
      current.sequence !== pause.interactionSequence ||
      !interactions.resolveApproval(sessionId, result, approvalToken)
    )
      return undefined
    if ('projection' in result) publishProjection(sessionId, result.projection)
    else
      interactions.authorizeAgentDecision({
        sessionId,
        artifactVersionId: result.artifactVersionId,
        interactionSequence: current.sequence
      })
    const response = { ...result }
    Reflect.deleteProperty(response, 'deliveryCommandId')
    return response
  }
  const respond = async (
    input: PlanResponseCommand,
    isAuthorizationCurrent?: () => boolean
  ): Promise<PlanResponseResult> => {
    if (input.source !== undefined && !isAuthorizationCurrent?.()) {
      throw new PlanCommandError(
        'interaction-mismatch',
        'The external Plan authorization is no longer current.'
      )
    }
    if (!service) {
      throw new PlanCommandError(
        'plan-unavailable',
        'Session Plan capability is not configured. This operation was not attempted. Open-Science must provide the capability before another Plan call.'
      )
    }
    const approvalInteractionId = interactions.approvalInteractionIdFor(input.sessionId)
    const approvalToken = interactions.approvalTokenFor(input.sessionId)
    const feedbackInteraction =
      input.decision === undefined ? sessionInteractions.current(input.sessionId) : undefined
    const detachedFeedback = input.decision === undefined && approvalInteractionId === undefined
    if (input.decision === undefined && !detachedFeedback) {
      if (
        !approvalInteractionId ||
        feedbackInteraction?.kind !== 'prompt' ||
        feedbackInteraction.promptMessageId !== approvalInteractionId
      ) {
        if (approvalInteractionId) {
          rejectApprovalForInteraction(
            input.sessionId,
            approvalInteractionId,
            'The paused Session Plan interaction was superseded before feedback was routed.',
            approvalToken
          )
        }
        throw new Error('The paused Session Plan interaction is no longer available.')
      }
    }
    const interactionIsLive = approvalInteractionId !== undefined
    const current = await service.getProjection(input.projectId, input.sessionId)
    if (!current) throw new Error('The Session has no active Plan.')
    await assertVisibleToDurableBranch(input.projectId, input.sessionId, current)
    const beforeExternalCommit =
      input.source === undefined
        ? undefined
        : (record?: PersistedChatSession): void => {
            const graph = record?.conversationGraph
            const frame = graph?.frames.find(({ id }) => id === graph.activeFrameId)
            if (
              !isAuthorizationCurrent?.() ||
              !graph ||
              record?.packageOrigin ||
              frame?.activeBranchId !== input.expectedBranchId ||
              !resolveActiveConversationMessages(graph).some(
                ({ id }) => id === current.originatingPromptMessageId
              )
            ) {
              throw new PlanCommandError(
                'interaction-mismatch',
                'The active Message Branch or Plan response authorization changed before commit.'
              )
            }
          }
    if (detachedFeedback) {
      const interactionId = current.originatingPromptMessageId
      if (!interactionId) {
        throw new PlanCommandError(
          'interaction-mismatch',
          'The durable Session Plan interaction is unavailable for feedback.'
        )
      }
      interactions.register({
        sessionId: input.sessionId,
        artifactVersionId: current.artifactVersionId,
        interactionId
      })
    }
    const beforeFeedbackPersist =
      input.decision === undefined &&
      approvalInteractionId &&
      feedbackInteraction?.kind === 'prompt'
        ? (): void => {
            const activeInteraction = sessionInteractions.current(input.sessionId)
            if (
              interactions.approvalTokenFor(input.sessionId) === approvalToken &&
              interactions.interactionIdFor(input.sessionId, current.artifactVersionId) ===
                approvalInteractionId &&
              activeInteraction?.kind === 'prompt' &&
              activeInteraction.sequence === feedbackInteraction.sequence &&
              activeInteraction.promptMessageId === feedbackInteraction.promptMessageId
            ) {
              return
            }
            rejectApprovalForInteraction(
              input.sessionId,
              approvalInteractionId,
              'The paused Session Plan interaction was superseded before feedback was persisted.',
              approvalToken
            )
            throw new PlanCommandError(
              'interaction-mismatch',
              'The paused Session Plan interaction is no longer available.'
            )
          }
        : undefined
    const sessionScope = { projectId: input.projectId, sessionId: input.sessionId }
    let feedbackIntent: NotebookExecutionIntent | undefined
    const captureFeedbackOrigin = (record?: PersistedChatSession): void => {
      beforeFeedbackPersist?.()
      const origin = current.originatingPromptMessageId
      const graph = record?.conversationGraph
      if (!origin || !graph || !options.notebook?.resolveExecutionIntent) return
      const branchId = graph.frames.find(({ id }) => id === graph.activeFrameId)?.activeBranchId
      if (!branchId || !resolveActiveConversationMessages(graph).some(({ id }) => id === origin))
        return
      const scope = { ...sessionScope, messageBranchId: branchId }
      const intent = options.notebook.resolveExecutionIntent(scope, origin)
      if (
        intent?.scope.messageBranchId === branchId &&
        options.notebook.currentExecutionIntent?.(scope) === intent
      )
        feedbackIntent = intent
    }
    const beforeDecisionCommit =
      input.decision !== undefined && approvalInteractionId
        ? (): boolean =>
            interactions.approvalTokenFor(input.sessionId) === approvalToken &&
            interactions.interactionIdFor(input.sessionId, current.artifactVersionId) ===
              approvalInteractionId
        : undefined
    let result: PlanResponseResult
    let retriedAfterDecisionDetach = false
    try {
      result = await service.respond({
        ...input,
        interactionIsLive,
        ...(beforeExternalCommit ? { decisionSource: input.source, beforeExternalCommit } : {}),
        ...(beforeDecisionCommit ? { beforeDecisionCommit } : {}),
        ...(input.decision === undefined ? { beforeFeedbackPersist: captureFeedbackOrigin } : {})
      })
    } catch (error) {
      if (detachedFeedback) {
        interactions.release(input.sessionId, current.artifactVersionId)
      }
      const waiterDetached =
        input.decision !== undefined &&
        approvalInteractionId !== undefined &&
        interactions.approvalTokenFor(input.sessionId) !== approvalToken
      if (!waiterDetached) throw error
      retriedAfterDecisionDetach = true
      result = await service.respond({
        ...input,
        interactionIsLive: false,
        ...(beforeExternalCommit ? { decisionSource: input.source, beforeExternalCommit } : {})
      })
    }
    if (
      'message' in result &&
      feedbackIntent &&
      result.message.responseToMessageId === current.originatingPromptMessageId &&
      options.notebook?.currentExecutionIntent?.(sessionScope) === feedbackIntent
    ) {
      options.notebook?.rememberExecutionIntent?.(
        {
          ...sessionScope,
          messageBranchId: feedbackIntent.scope.messageBranchId,
          restrictToMessageBranch: true
        },
        result.message.id,
        feedbackIntent
      )
    }
    if ('projection' in result) {
      await attachPlanReference(result, input.projectId, input.sessionId)
      const interaction = sessionInteractions.current(input.sessionId)
      if (interaction?.kind === 'prompt') {
        interactions.releaseAgentDecisionAuthorization(input.sessionId, interaction.sequence)
      }
      const pausedResponse = handoffPausedResponse(input.sessionId, result, approvalToken)
      if (pausedResponse) return pausedResponse
      const sameWaiterIsLive =
        interactionIsLive &&
        !retriedAfterDecisionDetach &&
        approvalInteractionId !== undefined &&
        interactions.approvalTokenFor(input.sessionId) === approvalToken
      if (result.deliveryCommandId && !sameWaiterIsLive) {
        publishProjection(input.sessionId, result.projection)
        return result
      }
      if (
        result.deliveryCommandId &&
        !(await beginDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId))
      ) {
        publishProjection(input.sessionId, result.projection)
        return result
      }
      // Transport loss can race the durable live-delivery claim. Move that claim back to
      // queued before handing the response to the suspended Provider continuation.
      if (result.deliveryCommandId && interactions.providerPauseFor(input.sessionId)) {
        await rearmDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
        return handoffPausedResponse(input.sessionId, result, approvalToken) ?? result
      }
      const handedOffResult = { ...result }
      const resolved =
        interactionIsLive &&
        interactions.resolveApproval(input.sessionId, handedOffResult, approvalToken)
      if (result.deliveryCommandId && !resolved) {
        await rearmDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
        const queuedProjection =
          (await service.getProjection(input.projectId, input.sessionId)) ?? result.projection
        const rearmed = { ...result, projection: queuedProjection }
        publishProjection(input.sessionId, queuedProjection)
        return rearmed
      }
      if (result.deliveryCommandId) {
        await clearDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
      }
      const handedOffProjection = result.deliveryCommandId
        ? ((await service.getProjection(input.projectId, input.sessionId)) ?? result.projection)
        : result.projection
      handedOffResult.projection = handedOffProjection
      await attachPlanReference(handedOffResult, input.projectId, input.sessionId)
      Reflect.deleteProperty(handedOffResult, 'deliveryCommandId')
      safeLogInfo('Session Plan response accepted', {
        projectId: input.projectId,
        sessionId: input.sessionId,
        artifactVersionId: result.projection.artifactVersionId,
        revision: handedOffProjection.revision,
        source: input.source ?? 'human-button',
        decision: result.projection.approval,
        changed: result.changed
      })
      publishProjection(input.sessionId, handedOffProjection)
      return handedOffResult
    }
    await attachPlanReference(result, input.projectId, input.sessionId)
    if (!detachedFeedback) {
      if (
        !approvalInteractionId ||
        !feedbackInteraction ||
        feedbackInteraction.kind !== 'prompt' ||
        result.routeToInteractionId !== approvalInteractionId
      ) {
        if (approvalInteractionId) {
          rejectApprovalForInteraction(
            input.sessionId,
            approvalInteractionId,
            'The paused Session Plan interaction was superseded while feedback was routed.',
            approvalToken
          )
        }
        throw new Error('The paused Session Plan interaction is no longer available.')
      }
    }
    try {
      pushEvent({
        id: `session-user-message-${result.message.id}`,
        timestamp: result.message.createdAt,
        kind: 'message',
        level: 'info',
        sessionId: input.sessionId,
        promptMessageId: result.message.responseToMessageId,
        messageId: result.message.id,
        role: 'user',
        text: result.message.content
      })
    } catch (error) {
      safeLogError('Routed user Message projection callback failed', error)
    }
    if (detachedFeedback) {
      return result
    }
    if (!approvalInteractionId || feedbackInteraction?.kind !== 'prompt') {
      throw new Error('The paused Session Plan interaction is no longer available.')
    }
    const currentInteraction = sessionInteractions.current(input.sessionId)
    const interactionIsCurrent =
      currentInteraction?.kind === 'prompt' &&
      currentInteraction.sequence === feedbackInteraction.sequence &&
      currentInteraction.promptMessageId === feedbackInteraction.promptMessageId
    const sameFeedbackWaiterIsLive =
      interactionIsCurrent && interactions.approvalTokenFor(input.sessionId) === approvalToken
    if (!sameFeedbackWaiterIsLive) {
      return result
    }
    const pausedFeedback = handoffPausedResponse(input.sessionId, result, approvalToken)
    if (pausedFeedback) return pausedFeedback
    if (!(await beginDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId))) {
      return result
    }
    if (interactions.providerPauseFor(input.sessionId)) {
      await rearmDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
      return handoffPausedResponse(input.sessionId, result, approvalToken) ?? result
    }
    const afterBegin = sessionInteractions.current(input.sessionId)
    const handedOffFeedback = { ...result }
    const feedbackResolved =
      afterBegin?.kind === 'prompt' &&
      afterBegin.sequence === feedbackInteraction.sequence &&
      afterBegin.promptMessageId === feedbackInteraction.promptMessageId &&
      interactions.resolveApproval(input.sessionId, handedOffFeedback, approvalToken)
    if (feedbackResolved) {
      interactions.authorizeAgentDecision({
        sessionId: input.sessionId,
        artifactVersionId: result.artifactVersionId,
        interactionSequence: feedbackInteraction.sequence
      })
    }
    if (!feedbackResolved) {
      await rearmDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
      const queuedProjection = await service.getProjection(input.projectId, input.sessionId)
      if (queuedProjection) publishProjection(input.sessionId, queuedProjection)
      return result
    }
    await clearDeliveryReceipt(input.projectId, input.sessionId, result.deliveryCommandId)
    Reflect.deleteProperty(handedOffFeedback, 'deliveryCommandId')
    safeLogInfo('Session Plan feedback routed', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      artifactVersionId: result.artifactVersionId,
      revision: current.revision,
      source: input.source ?? 'human-feedback'
    })
    return handedOffFeedback
  }

  const preflightPlan = (
    request: AcpPromptRequest,
    mode: AcpPromptTurnMode
  ): AcpPromptTurnPlanContext | Promise<AcpPromptTurnPlanContext> => {
    const projectId = session.sessionEnvironment.projectId(request.sessionId)
    if (!service) return Object.freeze({})
    if (mode.kind === 'app-continuation' && mode.planDelivery) {
      if (mode.planDelivery.projectId !== projectId) {
        throw new PlanCommandError(
          'interaction-mismatch',
          'The Plan delivery belongs to a different Project.'
        )
      }
      return service
        .getDeliveryContext({
          projectId,
          sessionId: request.sessionId,
          commandId: mode.planDelivery.commandId
        })
        .then(async ({ delivery, projection, reviewFeedbackMessageId }) => {
          if (
            !matchesPlanDelivery(
              { ...projection, ...(reviewFeedbackMessageId ? { reviewFeedbackMessageId } : {}) },
              delivery,
              { state: 'delivering' }
            ) ||
            !(await containsDurableBranchMessage(
              projectId,
              request.sessionId,
              delivery.originatingPromptMessageId
            ))
          ) {
            throw new PlanCommandError(
              'interaction-mismatch',
              'The Plan delivery does not belong to the durable active Message Branch.'
            )
          }
          if (delivery.kind === 'review-feedback') {
            return Object.freeze({ protectedPending: projection })
          }
          if (delivery.kind === 'rejected-plan') {
            return Object.freeze({ protectedRejected: projection })
          }
          if (projection.lifecycle === 'blocked' || projection.lifecycle === 'completed') {
            return Object.freeze({})
          }
          return Object.freeze({ active: projection })
        })
    }
    return service.getProjection(projectId, request.sessionId).then(async (current) => {
      if (
        !current ||
        current.approval !== 'approved' ||
        current.lifecycle === 'blocked' ||
        current.lifecycle === 'completed' ||
        current.lifecycle === 'rejected' ||
        !(await isVisibleToDurableBranch(projectId, request.sessionId, current))
      ) {
        return Object.freeze({})
      }
      return Object.freeze({ active: current })
    })
  }
  const preflight: AcpPromptTurnPlanWorkflow['preflight'] = (request, mode) => {
    // Preserve synchronous prompt admission when the optional file projection is disabled.
    if (!contextFiles) return preflightPlan(request, mode)
    return (async () => {
      const projectId = session.sessionEnvironment.projectId(request.sessionId)
      try {
        const plan = await preflightPlan(request, mode)
        const refreshed = await refreshPlanReference(projectId, request.sessionId)
        const projected = plan.active ?? plan.protectedPending ?? plan.protectedRejected
        const changedDuringRefresh =
          projected !== undefined &&
          (refreshed.availability === 'absent' ||
            (refreshed.availability === 'available' &&
              (refreshed.artifactVersionId !== projected.artifactVersionId ||
                refreshed.revision !== projected.revision)))
        if (changedDuringRefresh) {
          const current = await preflightPlan(request, mode)
          const currentProjection =
            current.active ?? current.protectedPending ?? current.protectedRejected
          const retried = await refreshPlanReference(projectId, request.sessionId)
          if (!currentProjection) return current
          const source = sourceForProjection(currentProjection, retried)
          return source ? Object.freeze({ ...current, source }) : current
        }
        const source = projected ? sourceForProjection(projected, refreshed) : undefined
        return source ? Object.freeze({ ...plan, source }) : plan
      } catch (error) {
        // Also invalidate a previous branch's read view when admission fails.
        await refreshPlanReference(projectId, request.sessionId)
        throw error
      }
    })()
  }
  const admit = (
    _request: AcpPromptRequest,
    interaction: AcpPromptSessionInteractionScope,
    plan: AcpPromptTurnPlanContext
  ): AcpPromptTurnPlanContext | Promise<AcpPromptTurnPlanContext> => {
    if (plan.protectedPending) {
      interactions.authorizeAgentDecision({
        sessionId: interaction.sessionId,
        interactionSequence: interaction.sequence,
        artifactVersionId: plan.protectedPending.artifactVersionId
      })
    }
    return plan
  }
  const beforeRelease = (
    sessionId: string,
    interaction: AcpPromptSessionInteractionScope
  ): void => {
    const pause = interactions.providerPauseFor(sessionId, interaction.sequence)
    if (pause) interactions.releaseProviderPause(sessionId, pause)
    interactions.releaseAgentDecisionAuthorization(sessionId, interaction.sequence)
    if (interaction.promptMessageId) {
      rejectApprovalForInteraction(
        sessionId,
        interaction.promptMessageId,
        'The Session Plan interaction ended before approval.'
      )
    }
  }
  const afterRelease = async (sessionId: string): Promise<void> => {
    if (!service) return
    try {
      const current = await service.getProjection(
        session.sessionEnvironment.projectId(sessionId),
        sessionId
      )
      if (current) publishProjection(sessionId, current)
      await refreshPlanReference(session.sessionEnvironment.projectId(sessionId), sessionId)
    } catch (error) {
      safeLogError('Session Plan terminal projection failed', error)
    }
  }
  const providerAccepted = async (sessionId: string, mode: AcpPromptTurnMode): Promise<void> => {
    if (mode.kind !== 'app-continuation' || !mode.planDelivery || !deliveryOwner) return
    try {
      if (
        await deliveryOwner.accept(
          mode.planDelivery.projectId,
          sessionId,
          mode.planDelivery.commandId
        )
      )
        return
      throw new Error('The Plan delivery could not record provider acceptance.')
    } catch (error) {
      // Acceptance is delivery evidence, not disposable usage telemetry. Keep the receipt uncertain.
      pushEvent({
        kind: 'error',
        level: 'error',
        sessionId,
        title: 'Could not record Plan delivery acceptance',
        text: 'The Agent has responded, but its Plan delivery receipt could not be saved. Check the conversation before sending another execution request.'
      })
      throw error
    }
  }
  const resumeAfterProviderStop: NonNullable<
    AcpPromptTurnPlanWorkflow['resumeAfterProviderStop']
  > = async (interaction) => {
    const pause = interactions.observeProviderStop(interaction.sessionId, interaction.sequence)
    if (!pause) return undefined
    const result = (await pause.response) as PlanResponseResult
    if (
      interaction.signal.aborted ||
      sessionInteractions.current(interaction.sessionId) !== interaction
    )
      return undefined
    const projectId = session.sessionEnvironment.projectId(interaction.sessionId)
    if (!result.deliveryCommandId || !service || !deliveryOwner) {
      throw new Error('The paused Plan response has no durable delivery receipt.')
    }
    const commandId = result.deliveryCommandId
    const context = await service.getDeliveryContext({
      projectId,
      sessionId: interaction.sessionId,
      commandId
    })
    await assertVisibleToDurableBranch(projectId, interaction.sessionId, context.projection)
    const refreshed = await refreshPlanReference(projectId, interaction.sessionId)
    const source = sourceForProjection(context.projection, refreshed)
    interactions.releaseProviderPause(interaction.sessionId, pause)
    const instruction =
      'kind' in result && result.kind === 'feedback'
        ? 'The user provided Session Plan feedback. The Plan remains pending. Interpret the user Message, then call generate_plan with a decision-only payload for an unambiguous approval or dismissal, or generate a revised Plan for requested changes. Do not execute pending Plan steps.'
        : context.projection.approval === 'approved'
          ? 'The user approved this Session Plan. Continue the approved work.'
          : 'The user dismissed this Session Plan. Acknowledge the decision and do not execute the rejected Plan.'
    return {
      content:
        renderAppMcpToolReferences(base.backendGeneration.current.framework.id, instruction) +
        ('kind' in result && result.kind === 'feedback'
          ? '\n\nUser Message:\n' + result.text
          : '') +
        '\n\n' +
        formatPlanProtectedContext(context.projection, source),
      dispatch: async () => {
        if (!(await beginDeliveryReceipt(projectId, interaction.sessionId, commandId))) {
          throw new Error('The Plan response could not claim its delivery receipt.')
        }
      },
      notDispatched: async () => {
        await rearmDeliveryReceipt(projectId, interaction.sessionId, commandId)
      },
      accepted: async () => {
        if (!(await deliveryOwner.accept(projectId, interaction.sessionId, commandId))) {
          throw new Error(
            'The Agent responded, but Plan delivery acceptance could not be saved. Delivery is uncertain; do not repeat it.'
          )
        }
        await clearDeliveryReceipt(projectId, interaction.sessionId, commandId)
      }
    }
  }
  const prompt: AcpPromptTurnPlanWorkflow = Object.freeze({
    preflight,
    admit,
    isProviderPaused: (interaction) =>
      Boolean(interactions.providerPauseFor(interaction.sessionId, interaction.sequence)),
    toolWaitFailed: (interaction) => {
      pausePendingProvider(interaction)
    },
    providerStopped: (interaction) => {
      interactions.observeProviderStop(interaction.sessionId, interaction.sequence)
    },
    resumeAfterProviderStop,
    providerAccepted,
    beforeRelease,
    afterRelease
  })
  const capturePromptCancellation = (sessionId: string): (() => void) => {
    const interaction = sessionInteractions.current(sessionId)
    const interactionSequence = interaction?.kind === 'prompt' ? interaction.sequence : undefined
    const interactionId =
      (interaction?.kind === 'prompt' ? interaction.promptMessageId : undefined) ??
      interactions.approvalInteractionIdFor(sessionId)
    return () => {
      if (interactionSequence !== undefined) {
        interactions.releaseAgentDecisionAuthorization(sessionId, interactionSequence)
      }
      if (interactionId) {
        rejectApprovalForInteraction(
          sessionId,
          interactionId,
          'The Session Plan interaction was cancelled.'
        )
      }
    }
  }
  const sessionDeleted = (sessionId: string): void => {
    interactions.clearSession(sessionId, 'The Session Plan interaction was deleted.')
  }

  return Object.freeze({
    call,
    projection,
    respond,
    discardUnavailable,
    prompt,
    capturePromptCancellation,
    sessionDeleted
  })
}
/* eslint-enable @typescript-eslint/explicit-function-return-type */

type AcpRuntimePlanWorkflow = ReturnType<typeof composeAcpRuntimePlanWorkflow>

export { composeAcpRuntimePlanWorkflow }
export type { AcpRuntimePlanWorkflow, AcpSessionPlanCall }

// Keep delivery authority and its preparation/retry workflow at the same composition boundary.
export function composeAcpRuntimePlanContinuations(
  options: AcpRuntimeOptions,
  session: AcpRuntimeSessionOwners,
  host: Pick<PlanContinuationDependencies, 'send' | 'scheduleContinuation' | 'projection'>
): Readonly<{
  deliveries: SessionPlanDeliveryOwner | undefined
  workflow: AcpPlanContinuationWorkflow
}> {
  const deliveries = options.plan ? new SessionPlanDeliveryOwner(options.plan.sessions) : undefined
  return Object.freeze({
    deliveries,
    workflow: new AcpPlanContinuationWorkflow({
      ...host,
      deliveries,
      sessions: options.plan?.sessions,
      hasActiveSession: (sessionId) =>
        Boolean(session.sessionRegistry.lookup(sessionId)?.attachment?.session),
      context: session.durableContinuationContext,
      continuations: session.appContinuations,
      publication: session.publication
    })
  })
}
