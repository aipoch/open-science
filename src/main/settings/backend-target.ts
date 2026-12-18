import type { ReasoningEffort } from '../../shared/model-preference-contract'
import type { ResolvedReasoningEffort } from '@aipoch/providers'

import type { AgentFrameworkId } from '../../shared/settings'

export type EmptyOutputRecovery =
  | Readonly<{ mode: 'observe'; onRequest: (recoverableTargetId?: string) => void }>
  | Readonly<{ mode: 'disable-thinking'; targetId: string }>

export type ExplicitAgentBackendTarget = Readonly<{
  frameworkId: AgentFrameworkId
  providerId: string
  model: Readonly<{ kind: 'required'; id: string }> | Readonly<{ kind: 'provider-default' }>
  reasoningEffort: ReasoningEffort
  resolvedReasoningEffort?: ResolvedReasoningEffort
}>
