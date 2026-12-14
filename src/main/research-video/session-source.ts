import { resolveMessageBranchPath } from '../../shared/conversation-graph'
import { operationReplaySource } from './replay-source'
import {
  isHumanUserMessage,
  isHiddenControlMessage,
  type PersistedChatSession
} from '../../shared/session-persistence'
import type {
  ResearchVideoPresentationRequest,
  ResearchVideoPresentationStatus
} from '../../shared/research-video-presentation'

import type { ResearchVideoSessionSource } from '@aipoch/research-film'
export type { ResearchVideoSessionSource } from '@aipoch/research-film'

function hasExplanationContent(
  message: PersistedChatSession['messages'][number],
  request: ResearchVideoPresentationRequest
): boolean {
  return Boolean(
    message.content.trim() ||
    ((request.mode ?? 'research-explanation') === 'research-explanation' &&
      message.uploads?.some(
        (upload) => upload.versionId && upload.size > 0 && /\.csv$/iu.test(upload.name)
      ))
  )
}

export function researchVideoGenerationBlock(
  session: PersistedChatSession | undefined | null,
  request: ResearchVideoPresentationRequest
): ResearchVideoPresentationStatus['generationBlock'] {
  if (
    !session ||
    session.id !== request.sessionId ||
    session.projectId !== request.projectId ||
    session.archivedAt
  )
    return 'unavailable'
  const graph = session.conversationGraph
  const activeBranch = graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId
  const branchId = request.branchId ?? activeBranch
  if (request.branchId && !graph) return 'unavailable'
  if (graph && !graph.branches.some((branch) => branch.id === branchId)) return 'unavailable'
  const messages = (
    graph && branchId ? resolveMessageBranchPath(graph, branchId) : session.messages
  ).filter(
    (message) =>
      !isHiddenControlMessage(message) && ['user', 'agent', 'assistant'].includes(message.role)
  )
  if (
    ((!request.branchId || request.branchId === activeBranch) && session.status === 'running') ||
    messages.some((message) => message.status === 'streaming')
  )
    return 'busy'
  if (request.mode === 'operation-replay')
    return operationReplaySource(session, request).replay?.events.length ? undefined : 'empty'
  if (!messages.some((message) => hasExplanationContent(message, request))) return 'empty'
  // Staged CSVs support the visuals. Narration still needs a completed research reply.
  if (
    !messages.some(
      (message) =>
        ['agent', 'assistant'].includes(message.role) &&
        message.status === 'complete' &&
        message.content.trim()
    )
  )
    return 'awaiting-reply'
  return undefined
}
export function researchVideoSessionSource(
  session: PersistedChatSession,
  request: ResearchVideoPresentationRequest
): ResearchVideoSessionSource {
  if (
    session.id !== request.sessionId ||
    session.projectId !== request.projectId ||
    session.archivedAt
  )
    throw new Error('Research session is unavailable.')
  if (request.mode === 'operation-replay') return operationReplaySource(session, request)
  const graph = session.conversationGraph
  const branchId =
    request.branchId ??
    graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId
  if (!graph && request.branchId) throw new Error('Research branch is unavailable.')
  const messages = (
    graph && branchId ? resolveMessageBranchPath(graph, branchId) : session.messages
  )
    .filter(
      (message) =>
        !isHiddenControlMessage(message) &&
        ['user', 'agent', 'assistant'].includes(message.role) &&
        (hasExplanationContent(message, request) ||
          (request.mode === 'scene-video' && message.uploads?.length))
    )
    .map((message, i) => ({
      i,
      id: message.id,
      role: message.role,
      md: message.content,
      ...(request.mode === 'scene-video' &&
        (message.role === 'user'
          ? !isHumanUserMessage(message)
          : message.status !== 'complete') && { workspaceVisible: false }),
      ...(request.mode === 'scene-video' &&
        isHumanUserMessage(message) &&
        message.uploads?.length && {
          workspaceAttachments: message.uploads.map((upload) => upload.originalName || upload.name)
        }),
      artifactIds: message.artifactIds ?? []
    }))
  if (!messages.length) throw new Error('This session has no research content to explain.')
  return {
    ...(request.mode === 'scene-video' && { sessionNumber: session.number }),
    sessionTitle: session.title,
    project: session.projectId,
    messages,
    provenance: {
      ...(request.mode === 'scene-video' && { mode: request.mode }),
      projectId: session.projectId,
      sessionId: session.id,
      branchId,
      sourceRevision: session.revision,
      sourceClaimsIndependentlyVerified: false
    }
  }
}
