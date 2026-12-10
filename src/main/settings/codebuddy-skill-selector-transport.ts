import type { ModelReasoningEffort } from '@aipoch/providers'
import { resolveChatCompletionsBaseUrl } from '@aipoch/providers/protocol'
import { isLoopbackProviderBaseUrl } from '@aipoch/providers/transport'
import { isTeamProvider } from '../../shared/settings-runtime'
import type { ResolvedAgentBackend } from '../agent-framework'
import type { ProviderRuntimeTarget } from './provider-accounts'
import type {
  ResponsesToChatCompletionsBridge,
  ResponsesToChatCompletionsBridgeOptions
} from './responses-to-chat-completions-bridge'
import type { ResponsesToChatCompletionsBridgeTarget } from './responses-transport-contract'

type SelectorPort = Pick<ResponsesToChatCompletionsBridge, 'close' | 'selectSkills'>
type ProviderTransportLease = NonNullable<ResolvedAgentBackend['providerTransportLease']>

export type ProviderResponsesToChatCompletionsBridgePort = Pick<
  ResponsesToChatCompletionsBridge,
  | 'start'
  | 'close'
  | 'selectSkills'
  | 'registerReviewerSession'
  | 'unregisterReviewerSession'
  | 'registerToolLessSession'
  | 'unregisterToolLessSession'
  | 'registerHostMessageSession'
  | 'unregisterHostMessageSession'
  | 'setReasoningEffort'
  | 'setModelTarget'
  | 'setTarget'
> &
  Partial<
    Pick<
      ResponsesToChatCompletionsBridge,
      'registerMcpSession' | 'unregisterMcpSession' | 'canResumeReasoning'
    >
  >

export function createCodeBuddySkillSelectorTransport(input: {
  activeTarget: ProviderRuntimeTarget
  reasoningEffort?: ModelReasoningEffort
  createSelector: (
    target: ResponsesToChatCompletionsBridgeTarget,
    options?: ResponsesToChatCompletionsBridgeOptions
  ) => SelectorPort
}): Readonly<{
  providerTransportLease?: ProviderTransportLease
  release: () => Promise<void>
}> {
  const provider = input.activeTarget.provider
  const baseUrl = resolveChatCompletionsBaseUrl(provider)
  const model = input.activeTarget.effectiveModel ?? provider.model
  if (!baseUrl || !model) return Object.freeze({ release: async () => undefined })
  const selector = input.createSelector(
    {
      baseUrl,
      model,
      ...(provider.key ? { key: provider.key } : {}),
      ...(provider.requestPolicy && { requestPolicy: provider.requestPolicy }),
      ...(provider.vendorId ? { vendorId: provider.vendorId } : {}),
      ...(provider.reasoningEffortTransport
        ? { reasoningEffortTransport: provider.reasoningEffortTransport }
        : {}),
      reasoningSupported: input.activeTarget.reasoningEffortProfile.supported,
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {})
    },
    {
      skillSelectorFailureMode: 'throw',
      ...(isTeamProvider(provider.type) && isLoopbackProviderBaseUrl(baseUrl)
        ? { skillSelectorTeamReceiptFromLoopback: true }
        : {})
    }
  )
  let released = false
  const release = async (): Promise<void> => {
    if (released) return
    released = true
    await selector.close()
  }
  return Object.freeze({
    providerTransportLease: {
      setTarget: () => false,
      selectSkills: (text, catalog, signal, observeUsage) =>
        selector.selectSkills(text, catalog, signal, observeUsage),
      release
    },
    release
  })
}
