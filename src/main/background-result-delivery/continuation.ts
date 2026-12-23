import {
  activeRuntimeSessionPath,
  hasDurableRuntimeSessionAdmission
} from '../../shared/runtime-session-admission'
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

type DeliveryPath = Readonly<{
  agentFrameId: string
  branchId: string
  runtimeSegmentId: string
  promptRuntimeSegmentId?: string
}>

// A replaced provider can execute a saved delivery without moving the original message.
const activeDeliveryPath = (
  session: PersistedChatSession,
  promptMessageId: string
): DeliveryPath | undefined => {
  const path = activeRuntimeSessionPath(session.conversationGraph)
  if (!path) return undefined
  const original = session.conversationGraph?.messages.find(
    ({ id }) => id === promptMessageId
  )?.runtimeSegmentId
  const resumed =
    original &&
    original !== path.runtimeSegmentId &&
    hasDurableRuntimeSessionAdmission(session, { ...path, promptMessageId }, original)
  return {
    agentFrameId: path.agentFrameId,
    branchId: path.messageBranchId,
    runtimeSegmentId: path.runtimeSegmentId,
    ...(resumed && { promptRuntimeSegmentId: original })
  }
}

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
  const path = activeDeliveryPath(session, request.continuationMessageId)
  if (path?.promptRuntimeSegmentId) context.runtimeSegmentId = path.runtimeSegmentId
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
  activePath?: DeliveryPath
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
      prompt.runtimeSegmentId ===
        (activePath.promptRuntimeSegmentId ?? activePath.runtimeSegmentId),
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
  activeDeliveryPath,
  buildAgentResultContinuationPrompt,
  notebookBackgroundResultOrigin,
  readSavedAgentResultContinuation
}
export type { SavedResultContinuation }
