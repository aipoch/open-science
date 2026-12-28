import type {
  TranslationAgentRunner,
  TranslationAgentTarget,
  TranslationApiRunner,
  TranslationApiTarget,
  TranslationProviderErrors,
  TranslationUsage,
  TranslationUsageRecorder
} from './inference.js'
import type {
  TranslationCallerLease,
  TranslationDiagnostics,
  TranslationWriteAdmission
} from '../contracts/ports.js'
import type {
  PdfTranslationBeginRequest,
  PdfTranslationCheckpoint,
  PdfTranslationRunRequest
} from '../contracts/contracts.js'
import type {
  PdfTranslationLocalTarget,
  PdfTranslationLocalRuntime
} from '../contracts/local-contract.js'
import type { TranslationCheckpointStore } from '../storage/checkpoint-store.js'
import type { PdfTranslationRetryFeedback } from './output-review.js'

export type PdfTranslationOptions<
  AgentTarget extends TranslationAgentTarget,
  ApiTarget extends TranslationApiTarget
> = {
  sourceKey?: (sourceId: string) => string
  diagnostics?: TranslationDiagnostics
  writes?: TranslationWriteAdmission
  providerErrors?: TranslationProviderErrors
  apiTargetKey?: (target: ApiTarget) => string
  isApiTargetAllowed?: (target: ApiTarget) => boolean
  usage: TranslationUsageRecorder
  checkpoints?: TranslationCheckpointStore
  captureTarget?: (model?: PdfTranslationBeginRequest['agentModel']) => Promise<AgentTarget>
  runner?: TranslationAgentRunner<AgentTarget>
  captureApiTarget?: (model?: PdfTranslationBeginRequest['apiModel']) => Promise<ApiTarget>
  apiRunner?: TranslationApiRunner<ApiTarget>
  localRunner?: PdfTranslationLocalRuntime
}

export type TranslationOperation<
  AgentTarget extends TranslationAgentTarget,
  ApiTarget extends TranslationApiTarget
> = {
  caller: TranslationCallerLease
  controller: AbortController
  input: PdfTranslationBeginRequest
  contentKey?: string
  target?: Promise<AgentTarget>
  apiTarget?: Promise<ApiTarget>
  localTarget?: Promise<PdfTranslationLocalTarget>
  mode: 'agent' | 'api' | 'local'
  metrics: {
    startedAt: number
    requestCount: number
    requestedUnitCount: number
    batchFallbackCount: number
    acceptedCount: number
    skippedCount: number
    failureCount: number
    saveMs: number
    attempts: Map<number, number>
  }
  detach: () => void
  running: Set<number>
  saving: Promise<void>
  prefetched?: Map<number, string>
  batchDisabled?: boolean
  batchFailureStreak?: number
  batchFallbackIndices?: Set<number>
  batchReserved?: Set<number>
  checkpoint?: PdfTranslationCheckpoint
  retryFeedback: Map<number, PdfTranslationRetryFeedback>
}

export type TranslationRunState<
  AgentTarget extends TranslationAgentTarget = TranslationAgentTarget,
  ApiTarget extends TranslationApiTarget = TranslationApiTarget
> = {
  operation: TranslationOperation<AgentTarget, ApiTarget>
  request: PdfTranslationRunRequest
  diagnostics: TranslationDiagnostics
  providerErrors: TranslationProviderErrors
  checkpoints?: TranslationCheckpointStore
  startedAt: number
  attempt: number
  reservedIndices: number[]
  succeeded: boolean
  timedOut: boolean
  finishUsage?: Awaited<ReturnType<TranslationUsageRecorder['start']>>
  reportedUsage?: TranslationUsage
  reportedModel?: string
}
