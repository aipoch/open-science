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
  responseToMessageId?: string
  attribution?: unknown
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

const hasSavedAgentResultContinuation = (
  messages: readonly PersistedDeliveryMessage[],
  request: Readonly<{
    continuationMessageId: string
    deliveryIds: readonly string[]
    match?: 'covering'
  }>
): boolean => {
  const prompt = messages.find(
    (message) =>
      message.role === 'user' &&
      message.id === request.continuationMessageId &&
      isAgentResultDeliveryAttribution(message.attribution)
  )
  if (!prompt || !isAgentResultDeliveryAttribution(prompt.attribution)) return false
  const attribution = prompt.attribution
  if (
    !request.deliveryIds.length ||
    (request.match !== 'covering' &&
      attribution.deliveryIds.length !== request.deliveryIds.length) ||
    !request.deliveryIds.every((deliveryId) => attribution.deliveryIds.includes(deliveryId))
  )
    return false
  return messages.some(
    (message) =>
      message.role === 'agent' &&
      message.responseToMessageId === request.continuationMessageId &&
      message.status === 'complete'
  )
}

export {
  buildAgentResultContinuationPrompt,
  hasSavedAgentResultContinuation,
  notebookBackgroundResultOrigin
}
