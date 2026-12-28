import { reportWorkspaceOperationError } from './workspace-operation-error'
import {
  MAX_COMPOSER_ATTACHMENTS,
  toPersistedUploadedAttachment,
  toRuntimeUploadedAttachment,
  type UploadedAttachment
} from '../../../../shared/uploads'
import type { AgentFrameworkId, SessionAgentConfiguration } from '../../../../shared/settings'
import {
  isSessionSizeLimitError,
  type DelegationPolicy
} from '../../../../shared/session-persistence'
import {
  confirmPendingDelegationPolicyAuthority,
  deleteSession,
  saveSessionInOrder
} from '../session-persistence/session-persistence'
import { usePreviewWorkbenchStore } from '../../stores/preview-workbench-store'
import { toPersistedSession, useSessionStore } from '../../stores/session-store'
import type { ChatMessage } from '../../stores/session-store-contract'
import { acquireWorkspacePromptPreparation } from './workspace-prompt-preparation-lock'

export type BranchWorkspaceSessionFromMessageIntent = {
  sourceSessionId: string
  sourceMessageId: string
  agentFrameworkId?: AgentFrameworkId
  agentBackendId?: string
  agentModel?: string
  agentConfiguration?: SessionAgentConfiguration
  delegationPolicy?: DelegationPolicy
  specialistId?: string | null
}

export type BranchWorkspaceSessionFromMessageResult = {
  sessionId: string
  messageId: string
}

export const reconcileBranchedAttachments = async (
  sourceSessionId: string,
  childSessionId: string,
  messages: ChatMessage[],
  projectId?: string
): Promise<void> => {
  const stagedById = new Map<string, UploadedAttachment>()
  for (const message of messages) {
    for (const upload of message.uploads ?? []) {
      if (!upload.versionId && !stagedById.has(upload.id)) {
        stagedById.set(upload.id, toRuntimeUploadedAttachment(upload, projectId))
      }
    }
  }
  if (stagedById.size === 0) return

  const staged = [...stagedById.values()]
  const finalized: UploadedAttachment[] = []
  for (let offset = 0; offset < staged.length; offset += MAX_COMPOSER_ATTACHMENTS) {
    const batch = await window.api.uploads.finalizeSession({
      projectId,
      sessionId: sourceSessionId,
      attachments: staged.slice(offset, offset + MAX_COMPOSER_ATTACHMENTS)
    })
    finalized.push(...batch)
  }
  const finalizedById = new Map(finalized.map((upload) => [upload.id, upload]))
  for (const stagedId of stagedById.keys()) {
    if (!finalizedById.has(stagedId)) {
      throw new Error(`Upload finalization did not return the staged attachment: ${stagedId}`)
    }
  }
  for (const message of messages) {
    if (!message.uploads?.some((upload) => stagedById.has(upload.id))) continue
    const uploads = message.uploads.map((upload) => {
      const replacement = finalizedById.get(upload.id)
      return replacement ? toPersistedUploadedAttachment(replacement) : upload
    })
    for (const sessionId of [sourceSessionId, childSessionId]) {
      useSessionStore
        .getState()
        .replaceMessageUploads({ sessionId, messageId: message.id, uploads })
    }
  }
  usePreviewWorkbenchStore.getState().reconcileFinalizedUploads(finalized)
}

export const branchWorkspaceSessionFromMessage = async (
  input: BranchWorkspaceSessionFromMessageIntent,
  onSessionSizeLimit?: (sessionId: string) => void
): Promise<BranchWorkspaceSessionFromMessageResult | undefined> => {
  const pending = useSessionStore.getState().branchInNewSession(input)
  if (!pending || pending.messageId) return undefined

  const { sessionId } = pending
  const pendingSession = useSessionStore
    .getState()
    .sessions.find((session) => session.id === sessionId)
  if (!pendingSession) return undefined
  const pdfContext = pendingSession.messages.findLast((message) => message.pdfContext)?.pdfContext
  const pdfContextSources = pdfContext
    ? [
        ...new Map(
          pdfContext.bindings.map((binding) => [
            `${binding.sourceKind}:${binding.sourceVersionId}`,
            {
              sourceKind: binding.sourceKind,
              sourceFileId: binding.sourceFileId,
              sourceVersionId: binding.sourceVersionId
            }
          ])
        ).values()
      ]
    : []

  const releasePreparation = acquireWorkspacePromptPreparation(sessionId)
  let persistenceAttempted = false
  try {
    if (!releasePreparation) throw new Error('Branched Session is already being prepared.')
    await reconcileBranchedAttachments(
      input.sourceSessionId,
      sessionId,
      pendingSession.messages,
      pendingSession.projectId
    )
    // Finalizing uploads can replace the staged messages while the branch is pending.
    const { sessions } = useSessionStore.getState()
    const staged = sessions.find((session) => session.id === sessionId)
    if (!staged?.isPending) return undefined
    const branch = { ...staged, isPending: false }
    useSessionStore.setState({
      sessions: sessions.map((session) => (session === staged ? branch : session))
    })
    persistenceAttempted = true
    await confirmPendingDelegationPolicyAuthority(branch)
    if (pdfContextSources.length > 0) {
      if (!branch.projectId) throw new Error('PDF context requires a Project.')
      const runtimeContext = await window.api.sessions.linkPdfContext({
        projectId: branch.projectId,
        sessionId,
        expectedRevision: branch.runtimeContext?.revision ?? 0,
        sources: pdfContextSources
      })
      useSessionStore.getState().applyDurableSessionProjection({
        source: branch,
        session: {
          ...toPersistedSession(branch),
          runtimeContext,
          updatedAt: Math.max(branch.updatedAt, Date.now())
        },
        mode: 'runtime-context-authority'
      })
      const linkedSession = useSessionStore
        .getState()
        .sessions.find((session) => session.id === sessionId)
      if (!linkedSession) throw new Error('Branched Session could not be created.')
      await saveSessionInOrder(toPersistedSession(linkedSession))
    }
    return { sessionId, messageId: input.sourceMessageId }
  } catch (error) {
    if (isSessionSizeLimitError(error)) {
      onSessionSizeLimit?.(input.sourceSessionId)
    }
    if (persistenceAttempted) {
      // The policy/PDF steps may already have saved the child. Use the existing terminal
      // deletion owner, which removes runtime, JSON and file relations in order.
      const result = await deleteSession({
        projectId: pendingSession.projectId,
        sessionId
      }).catch(() => undefined)
      if (result?.status !== 'deleted') {
        // Keep failed compensation visible so the user can retry deletion; never hide a saved child.
        reportWorkspaceOperationError(
          sessionId,
          error instanceof Error ? error.message : String(error)
        )
        throw error
      }
    }
    const store = useSessionStore.getState()
    const source = store.sessions.find((session) => session.id === input.sourceSessionId)
    if (
      store.selectedSessionId === sessionId &&
      source &&
      source.projectId === pendingSession.projectId &&
      !source.isPending &&
      source.archivedAt === undefined
    ) {
      store.selectSession(source.id)
    }
    useSessionStore.getState().deleteSession(sessionId)
    throw error
  } finally {
    releasePreparation?.()
  }
}
