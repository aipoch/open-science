import type { ProviderRequestPolicy } from '@aipoch/providers/transport'
import type {
  OfficialVendorId,
  CustomReasoningEffortTransport,
  ModelReasoningEffort
} from '@aipoch/providers'

import type { ProviderFailureObserver } from './provider-failure-observation'
import type { ResponsesNamespacedTool } from '@aipoch/providers/protocol'
import type { ChatSkillSelectorCandidate, ChatSkillSelectorInput } from './skill-selection-contract'

export type ResponsesReplayOwner = Readonly<{ projectId: string; sessionId: string }>

export type ResponsesToChatCompletionsBridgeTarget = {
  onProviderFailure?: ProviderFailureObserver
  allowInsecureHttp?: boolean
  isInsecureHttpAllowed?: (url: string) => Promise<boolean>
  baseUrl: string
  key?: string
  requestPolicy?: ProviderRequestPolicy
  vendorId?: OfficialVendorId
  reasoningEffortTransport?: CustomReasoningEffortTransport
  reasoningSupported?: boolean
  replayIdentity?: Readonly<{ providerId: string; configRevision?: number }>
  // Codex uses a catalog model for its local metadata; bridge providers may need a different
  // upstream model id (for example, DeepSeek's model name).
  model?: string
  namespacedTools?: ResponsesNamespacedTool[]
  // The active model's resolved API value. This explicitly overrides Codex's transport-model effort,
  // which may use a smaller vocabulary or emit its own default. Undefined strips the field.
  reasoningEffort?: ModelReasoningEffort
  reviewerScope?: {
    namespacedTools: ResponsesNamespacedTool[]
  }
}

export type ResponsesModelTarget = Pick<
  ResponsesToChatCompletionsBridgeTarget,
  'model' | 'vendorId' | 'reasoningEffortTransport' | 'reasoningEffort' | 'onProviderFailure'
>

export type ResponsesConnection = {
  baseUrl: string
  token: string
  // An identity for live continuity. Across bridge instances, resume requires a durable checkpoint.
  continuityToken?: string
  // Absent is the legacy Chat Completions bridge. Native Responses compatibility stays on the
  // Responses wire protocol and opts in explicitly so framework config can preserve its model.
  kind?: 'responses-compatibility'
}

export type ResponsesSkillCandidate = ChatSkillSelectorCandidate

export type ResponsesSkillInput = ChatSkillSelectorInput
