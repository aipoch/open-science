import { useCallback } from 'react'

import type {
  AcpResumeSessionRequest,
  AcpSessionAgentTarget,
  AcpStateCommandResponse,
  AcpStateSnapshot,
  ElicitationResponse
} from '../../../../shared/acp'
import {
  DesktopRuntimeDisconnectedError,
  DesktopRuntimeWriteNotSubmittedError
} from '../../../../shared/desktop-runtime-recovery'
import type { PermissionProfileId } from '../../../../shared/permission-profiles'
import { isSessionSizeLimitError } from '../../../../shared/session-persistence'
import { useSessionStore } from '../../stores/session-store'
import { getAcpRuntimeSnapshotScope } from './runtime-snapshot-revision-owner'
import type { WorkspaceSessionRuntimeSelection } from './useWorkspaceAgentRuntime'
import {
  respondToWorkspaceElicitation,
  type WorkspaceElicitationRuntime
} from './workspace-elicitation-runtime'
import {
  reportWorkspaceElicitationFailure,
  useWorkspaceElicitationFailures
} from './workspace-operation-error'

const sessionCommands = {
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
    })
} satisfies Pick<WorkspaceElicitationRuntime, 'resumeSession' | 'resetSessionContext'>

const createWorkspaceElicitationRuntime = async (): Promise<WorkspaceElicitationRuntime> => {
  const scope = getAcpRuntimeSnapshotScope()
  const state = await window.api.acp.getState()
  if (scope !== getAcpRuntimeSnapshotScope()) throw new DesktopRuntimeWriteNotSubmittedError()

  return {
    state,
    ...sessionCommands,
    respondToElicitation: async (response) => {
      if (scope !== getAcpRuntimeSnapshotScope()) throw new DesktopRuntimeWriteNotSubmittedError()
      const commandResponse = (await window.api.acp.respondToElicitation(response)) as
        AcpStateCommandResponse | AcpStateSnapshot
      if (scope !== getAcpRuntimeSnapshotScope()) throw new DesktopRuntimeDisconnectedError()
      return 'result' in commandResponse
        ? { ...commandResponse.result, revision: commandResponse.revision }
        : commandResponse
    }
  }
}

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
  useWorkspaceElicitation,
  useWorkspaceElicitationFailures
}

export { pendingWorkspaceElicitations } from '../../stores/session-actionability'
