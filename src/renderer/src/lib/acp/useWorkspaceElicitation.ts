import { useCallback } from 'react'

import type {
  AcpResumeSessionRequest,
  AcpSessionAgentTarget,
  AcpStateCommandResponse,
  AcpStateSnapshot,
  ElicitationResponse,
  PendingElicitationRequest
} from '../../../../shared/acp'
import type { PermissionProfileId } from '../../../../shared/permission-profiles'
import { isSessionSizeLimitError } from '../../../../shared/session-persistence'
import { isCurrentSavedQuestion } from '../../stores/session-actionability'
import { useSessionStore } from '../../stores/session-store'
import type { ChatSession } from '../../stores/session-store-contract'
import type { WorkspaceSessionRuntimeSelection } from './useWorkspaceAgentRuntime'
import {
  respondToWorkspaceElicitation,
  type WorkspaceElicitationRuntime
} from './workspace-elicitation-runtime'
import {
  reportWorkspaceElicitationFailure,
  useWorkspaceElicitationFailures
} from './workspace-operation-error'

const pendingWorkspaceElicitations = (
  session: ChatSession | undefined
): PendingElicitationRequest[] => {
  if (!session || session.packageOrigin) return []
  const activities = session.activities ?? []
  const hasCurrentDurableElicitation = activities.some((activity) => {
    const elicitation = activity.elicitation
    return (
      elicitation &&
      (elicitation.state === 'pending' ||
        elicitation.continuationRecovery ||
        (elicitation.continuationPending &&
          (elicitation.state === 'answered' || elicitation.state === 'declined'))) &&
      elicitation.durable &&
      isCurrentSavedQuestion(session, activity)
    )
  })
  // Main owns the durable transcript. If its live request disappears before the activity event
  // arrives, the current durable question is still authoritative and must recover the composer.
  // Observer projections and historical activities remain gated by the live or waiting state.
  const waiting =
    session.liveInteractionState?.elicitation ||
    ((session.status === 'waiting-for-user' || session.status === 'waiting-permission') &&
      session.interactionState?.elicitation !== false) ||
    (session.runtimeTranscriptOwner === 'main' && hasCurrentDurableElicitation)
  if (!waiting) return []
  return activities.flatMap((activity) => {
    const elicitation = activity.elicitation
    return elicitation &&
      (elicitation.state === 'pending' ||
        elicitation.continuationRecovery ||
        (elicitation.continuationPending &&
          (elicitation.state === 'answered' || elicitation.state === 'declined'))) &&
      elicitation.durable &&
      isCurrentSavedQuestion(session, activity)
      ? [
          {
            requestId: elicitation.durable.requestId,
            sessionId: session.id,
            toolCallId: activity.id,
            message: elicitation.message,
            fields: elicitation.fields,
            durable: elicitation.durable
          }
        ]
      : []
  })
}

const createWorkspaceElicitationRuntime = async (): Promise<WorkspaceElicitationRuntime> => ({
  state: await window.api.acp.getState(),
  resumeSession: (
    sessionId: AcpResumeSessionRequest['sessionId'],
    cwd: AcpResumeSessionRequest['cwd'],
    projectId?: string,
    permissionProfile?: PermissionProfileId,
    previousFrameworkId?: AcpResumeSessionRequest['previousFrameworkId'],
    previousBackendId?: AcpResumeSessionRequest['previousBackendId'],
    specialistId?: AcpResumeSessionRequest['specialistId'],
    providerSessionId?: AcpResumeSessionRequest['providerSessionId'],
    providerContinuityToken?: AcpResumeSessionRequest['providerContinuityToken'],
    specialistBindingPending?: AcpResumeSessionRequest['specialistBindingPending'],
    agentTarget?: AcpSessionAgentTarget,
    memoryEnabled = true
  ) =>
    window.api.acp.resumeSession({
      sessionId,
      cwd,
      projectId,
      permissionProfile,
      previousFrameworkId,
      previousBackendId,
      specialistId,
      providerSessionId,
      providerContinuityToken,
      specialistBindingPending,
      agentTarget,
      memoryEnabled
    }),
  resetSessionContext: (
    sessionId: AcpResumeSessionRequest['sessionId'],
    cwd: AcpResumeSessionRequest['cwd'],
    projectId?: string,
    permissionProfile?: PermissionProfileId,
    memoryEnabled = true
  ) =>
    window.api.acp.resetSessionContext({
      sessionId,
      cwd,
      projectId,
      permissionProfile,
      memoryEnabled
    }),
  respondToElicitation: async (response) => {
    const commandResponse = (await window.api.acp.respondToElicitation(response)) as
      AcpStateCommandResponse | AcpStateSnapshot
    return 'result' in commandResponse ? commandResponse.result : commandResponse
  }
})

const useWorkspaceElicitation = (
  resolveSessionRuntimeSelection: (sessionId: string) => WorkspaceSessionRuntimeSelection,
  onSessionSizeLimit?: (sessionId: string) => void
): {
  respondToElicitation: (response: ElicitationResponse) => Promise<void>
} => {
  const respondToElicitation = useCallback(
    async (response: ElicitationResponse): Promise<void> => {
      const sessionId = response.request?.sessionId ?? response.delegatedQuestion?.sessionId
      const session = sessionId
        ? useSessionStore.getState().sessions.find((candidate) => candidate.id === sessionId)
        : undefined
      const selected = session ? resolveSessionRuntimeSelection(session.id) : undefined

      const previousFailure = sessionId
        ? useWorkspaceElicitationFailures.getState().failures[sessionId]
        : undefined
      try {
        await respondToWorkspaceElicitation(await createWorkspaceElicitationRuntime(), response, {
          supportsImageInput: selected
            ? selected.supportsImageInput || selected.supportsImageRelay
            : undefined,
          agentFrameworkId: selected?.agentFrameworkId,
          agentBackendId: selected?.agentBackendId,
          agentModel: selected?.agentModel,
          agentTarget: selected?.agentTarget,
          historyReplayDescriptor: selected?.historyReplayDescriptor
        })
        if (sessionId && previousFailure?.requestId === response.requestId) {
          useWorkspaceElicitationFailures.setState(({ failures }) => {
            if (failures[sessionId] !== previousFailure) return {}
            const next = { ...failures }
            delete next[sessionId]
            return { failures: next }
          })
        }
      } catch (error) {
        const saved = useSessionStore
          .getState()
          .sessions.find((candidate) => candidate.id === sessionId)
          ?.activities?.find(
            (activity) => activity.elicitation?.durable?.requestId === response.requestId
          )?.elicitation
        if (
          sessionId &&
          response.action !== 'cancel' &&
          saved?.continuationPending &&
          !saved.continuationRecovery &&
          (saved.state === 'answered' || saved.state === 'declined')
        ) {
          reportWorkspaceElicitationFailure(
            sessionId,
            response.requestId,
            error instanceof Error ? error.message : String(error)
          )
        }
        if (sessionId && isSessionSizeLimitError(error)) onSessionSizeLimit?.(sessionId)
        throw error
      }
    },
    [onSessionSizeLimit, resolveSessionRuntimeSelection]
  )

  return { respondToElicitation }
}

export {
  createWorkspaceElicitationRuntime,
  pendingWorkspaceElicitations,
  useWorkspaceElicitation,
  useWorkspaceElicitationFailures
}
