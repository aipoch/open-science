import {
  getAcpRuntimeEventImage,
  getAcpRuntimeEventText,
  type AcpRuntimeEvent
} from '../../../../shared/acp'
import type { AcpMessageImage } from '../../../../shared/acp-image-contract'

type RuntimeChatRole = 'assistant' | 'user'

type RuntimeChatMessageEvent = AcpRuntimeEvent & {
  kind: 'message'
  role: RuntimeChatRole
  text?: string
  image?: AcpMessageImage
  uploads?: AcpRuntimeEvent['uploads']
  parts?: AcpRuntimeEvent['parts']
}

type AssistantRuntimeChatMessageEvent = RuntimeChatMessageEvent & {
  role: 'assistant'
  sessionId: string
}

// Narrows runtime message roles to the two roles shown in chat projections.
const isRuntimeChatRole = (role: AcpRuntimeEvent['role']): role is RuntimeChatRole =>
  role === 'assistant' || role === 'user'

// Identifies text- or image-bearing message events that can appear in chat transcripts.
const isRuntimeChatMessageEvent = (event: AcpRuntimeEvent): event is RuntimeChatMessageEvent =>
  event.kind === 'message' &&
  isRuntimeChatRole(event.role) &&
  (Boolean(getAcpRuntimeEventText(event)) ||
    Boolean(getAcpRuntimeEventImage(event)) ||
    Boolean(event.uploads && event.uploads.length > 0) ||
    Boolean(event.parts && event.parts.length > 0) ||
    Boolean(event.manuscriptProposal))

// Identifies assistant text events that can update the workspace conversation.
const isAssistantRuntimeChatMessageEvent = (
  event: AcpRuntimeEvent
): event is AssistantRuntimeChatMessageEvent =>
  isRuntimeChatMessageEvent(event) && event.role === 'assistant' && Boolean(event.sessionId)

// Text-only assistant deltas are safe to pace and batch. Images remain hard presentation boundaries.
const isBufferableAssistantTextEvent = (
  event: AcpRuntimeEvent
): event is AssistantRuntimeChatMessageEvent & { text: string } =>
  isAssistantRuntimeChatMessageEvent(event) &&
  typeof getAcpRuntimeEventText(event) === 'string' &&
  !getAcpRuntimeEventImage(event)

// Chooses the stream id used by the workspace store for chunk merging.
const createRuntimeStreamId = (event: RuntimeChatMessageEvent): string =>
  event.messageId ?? event.id

export {
  createRuntimeStreamId,
  getAcpRuntimeEventImage,
  getAcpRuntimeEventText,
  isAssistantRuntimeChatMessageEvent,
  isBufferableAssistantTextEvent,
  isRuntimeChatMessageEvent
}
export type { RuntimeChatMessageEvent, RuntimeChatRole }
