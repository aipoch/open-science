import { MODEL_HTTP_DESTINATION_NOT_ALLOWED } from '../application-command-contract'
import { readProviderErrorCode } from './contract'
import type { ClassifiedFailure, FailureFacts } from './contract'
import { unwrapAgentErrorDetail } from './messages'
import { recognizeProvider } from './recognizers/provider'
import { recognizeInput } from './recognizers/input'
import { recognizeAgentRuntime } from './recognizers/agent-runtime'
import { recognizeEnvironment } from './recognizers/environment'
import { recognizeSession } from './recognizers/session'

export const classifyFailure = (facts: FailureFacts): ClassifiedFailure => {
  if (
    facts.origin === 'operation' &&
    typeof facts.code === 'string' &&
    /^notebook-stop-(process|network|files|unknown)$/.test(facts.code)
  )
    return {
      category: 'environment',
      reason: 'environment/notebook-stop',
      diagnostics: {
        code: facts.code,
        requestId: facts.requestId,
        ...(facts.notebookCleanupId ? { notebookCleanupId: facts.notebookCleanupId } : {}),
        ...(facts.notebookCleanupPath ? { notebookCleanupPath: facts.notebookCleanupPath } : {})
      }
    }
  if (facts.origin === 'operation' && facts.code === MODEL_HTTP_DESTINATION_NOT_ALLOWED)
    return {
      category: 'configuration',
      reason: 'configuration/model-http-destination-not-allowed',
      diagnostics: {
        code: facts.code,
        model: facts.model,
        provider: facts.provider,
        protocol: facts.protocol,
        status: facts.status,
        requestId: facts.requestId
      }
    }
  // Remove host wrappers for recognition only. Keep the original message for diagnostics.
  const input =
    facts.text && (facts.origin === 'operation' || facts.origin === 'agent-runtime')
      ? { ...facts, text: unwrapAgentErrorDetail(facts.text) }
      : facts
  let recognized: ClassifiedFailure | undefined
  for (const recognize of [
    recognizeSession,
    recognizeProvider,
    recognizeInput,
    recognizeAgentRuntime,
    recognizeEnvironment
  ]) {
    // Explicit session ownership wins; textual session rules follow the more specific domains.
    if (recognize === recognizeSession && facts.origin !== 'session') continue
    recognized = recognize(input)
    if (recognized) break
  }
  recognized ??= recognizeSession(input)
  const category = recognized?.category ?? (facts.origin === 'provider' ? 'service' : 'internal')
  return {
    category,
    ...(facts.origin === 'provider' &&
    !facts.protocol &&
    facts.responseMessage &&
    !(
      facts.code === 'invalid_upstream_response' &&
      recognized?.reason === 'service/response-invalid'
    ) &&
    (category === 'service' || category === 'configuration')
      ? { responseMessage: facts.responseMessage }
      : {}),
    ...(recognized?.reason
      ? { reason: recognized.reason }
      : facts.origin === 'provider'
        ? { reason: 'service/provider-error' as const }
        : {}),
    ...(recognized?.reason === 'input/context-overflow' &&
    (facts.origin === 'operation' || facts.origin === 'provider')
      ? { contextOverflowSource: facts.origin === 'operation' ? 'local' : 'provider' }
      : {}),
    diagnostics: {
      ...(facts.status === undefined ? {} : { status: facts.status }),
      ...(facts.code === undefined || (facts.protocol && !readProviderErrorCode(facts.code))
        ? {}
        : { code: String(facts.code) }),
      ...(facts.adapterCode === undefined ? {} : { adapterCode: facts.adapterCode }),
      ...(facts.protocol === undefined ? {} : { protocol: facts.protocol }),
      ...(facts.protocol && facts.providerExcerpt
        ? { providerExcerpt: facts.providerExcerpt }
        : {}),
      ...(facts.phase === undefined ? {} : { phase: facts.phase }),
      ...(facts.provider === undefined ? {} : { provider: facts.provider }),
      ...(facts.model === undefined ? {} : { model: facts.model }),
      ...(facts.requestId === undefined ? {} : { requestId: facts.requestId }),
      ...(facts.protocol || facts.text === undefined ? {} : { raw: facts.text })
    }
  }
}
