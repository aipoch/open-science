import type { PromptResponse } from '@agentclientprotocol/sdk'
import { sanitizeAcpTurnTokenUsage } from '../../shared/acp'
import type { AcpMessageImage } from '../../shared/acp-image-contract'
import type { AcpTurnTokenUsage } from '../../shared/acp-usage-contract'
import type { AgentFrameworkId } from '../../shared/settings'
import type { EmptyOutputRecovery, ExplicitAgentBackendTarget } from '../settings/backend-target'
import type { ProviderPromptFailure } from '../../shared/provider-prompt-failure'

export type RestrictedInferenceErrorCode =
  | 'cancelled'
  | 'first-text-timeout'
  | 'output-limit'
  | 'provider-failed'
  | 'shutting-down'
  | 'tool-violation'
  | 'transport-unavailable'

export class RestrictedInferenceError extends Error {
  constructor(
    readonly code: RestrictedInferenceErrorCode,
    message: string,
    readonly usage?: AcpTurnTokenUsage,
    readonly providerFailure?: ProviderPromptFailure
  ) {
    super(message)
  }
}

export const extractRestrictedInferenceUsage = (error: unknown): AcpTurnTokenUsage | undefined => {
  if (error instanceof RestrictedInferenceError) return error.usage
  if (!(error instanceof Error)) return undefined
  return sanitizeAcpTurnTokenUsage(Object.getOwnPropertyDescriptor(error, 'usage')?.value)
}

export type RestrictedInferenceResult = Readonly<{
  // Model output excluding proven operational notices; unknown messages remain intact.
  text: string
  frameworkId: AgentFrameworkId
  model: string
  stopReason: PromptResponse['stopReason']
  usage?: AcpTurnTokenUsage
}>

export type RestrictedInferenceRunInput = Readonly<{
  prompt: string
  images?: readonly AcpMessageImage[]
  target: ExplicitAgentBackendTarget
  systemPrompt: string
  agentName: string
  description: string
  signal?: AbortSignal
  // Signal streamed assistant text or reasoning without exposing its contents.
  onOutputActivity?: () => void
  onTimings?: (timings: {
    runtimeSessionId?: string
    promptSentMs?: number
    firstUpdateMs?: number
    firstTextMs?: number
    lastTextMs?: number
    cleanupStartedMs: number
    finishedMs: number
  }) => void
  emptyOutputRecovery?: EmptyOutputRecovery
  firstTextTimeoutMs?: number
  maxOutputTokens?: number
  outputLimitBytes?: number
}>

export type RestrictedInferenceClient = {
  run(input: RestrictedInferenceRunInput): Promise<RestrictedInferenceResult>
  supportsTarget(target: ExplicitAgentBackendTarget): boolean
  shutdown(): Promise<void>
  sweepStaleProfiles(): Promise<void>
}
