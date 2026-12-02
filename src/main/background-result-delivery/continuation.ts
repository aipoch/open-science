import type { AcpPromptRequest } from '../../shared/acp'
import { getActiveConversationContext } from '../../shared/conversation-graph'
import {
  isAgentResultDeliveryAttribution,
  materializeSessionConversationGraph,
  type PersistedChatSession
} from '../../shared/session-persistence'
import type { BackgroundResultOrigin } from './source-resolver'

type PersistedDeliveryMessage = Readonly<{
  id: string
  role: 'user' | 'agent'
  status: string
  content: string
  agentFrameId?: string
  introducedOnBranchId?: string
  runtimeSegmentId?: string
  responseToMessageId?: string
  attribution?: unknown
}>

type SavedResultContinuation = Readonly<{
  text: string
  deliveryIds: readonly string[]
  complete: boolean
  reusable?: boolean
}>

// The delivery origin is a lookup key for Notebook admission. The continuation
// keeps its own prompt provenance for Artifacts and host tools.
const notebookOriginKey = Symbol('Notebook background result origin')
const notebookBackgroundResultOrigin = (request: AcpPromptRequest): string | undefined =>
  (request as AcpPromptRequest & { [notebookOriginKey]?: string })[notebookOriginKey]

const buildAgentResultContinuationPrompt = (
  session: PersistedChatSession,
  request: Readonly<{
    sessionId: string
    text: string
    continuationMessageId: string
    origin?: BackgroundResultOrigin
  }>
): AcpPromptRequest => {
  const graph = materializeSessionConversationGraph(session).conversationGraph
  if (!graph) throw new Error('Background result continuation has no Conversation graph.')
  const context = getActiveConversationContext(graph, request.continuationMessageId)
  const origin = request.origin
  const validOrigin =
    origin?.projectId === session.projectId &&
    origin.sessionId === session.id &&
    origin.sessionId === request.sessionId &&
    origin.agentFrameId === context.agentFrameId &&
    origin.messageBranchId === context.messageBranchId &&
    origin.promptMessageId !== context.promptMessageId &&
    context.messageAncestry.includes(origin.promptMessageId)
  const prompt: AcpPromptRequest = {
    sessionId: request.sessionId,
    text: request.text,
    provenanceContext: context
  }
  return validOrigin
    ? Object.assign(prompt, { [notebookOriginKey]: origin.promptMessageId })
    : prompt
}

const readSavedAgentResultContinuation = (
  messages: readonly PersistedDeliveryMessage[],
  continuationMessageId: string,
  activePath?: Readonly<{ agentFrameId: string; branchId: string; runtimeSegmentId: string }>
): SavedResultContinuation | undefined => {
  const prompt = messages.find(({ id }) => id === continuationMessageId)
  if (!prompt) return undefined
  const attribution =
    prompt.role === 'user' && isAgentResultDeliveryAttribution(prompt.attribution)
      ? prompt.attribution
      : undefined
  return {
    text: prompt.content,
    deliveryIds: attribution?.deliveryIds ?? [],
    reusable:
      attribution !== undefined &&
      activePath !== undefined &&
      prompt.agentFrameId === activePath.agentFrameId &&
      prompt.introducedOnBranchId === activePath.branchId &&
      prompt.runtimeSegmentId === activePath.runtimeSegmentId,
    complete:
      attribution !== undefined &&
      messages.some(
        (message) =>
          message.role === 'agent' &&
          message.responseToMessageId === continuationMessageId &&
          message.status === 'complete'
      )
  }
}

export {
  buildAgentResultContinuationPrompt,
  notebookBackgroundResultOrigin,
  readSavedAgentResultContinuation
}
export type { SavedResultContinuation }
