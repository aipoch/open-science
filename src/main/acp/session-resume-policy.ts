import {
  ApplicationCommandError,
  CODEX_SESSION_PROVIDER_MISMATCH,
  isCodexModelProviderId,
  type CodexSessionProviderMismatchParameters
} from '../../shared/application-command-contract'
import type { AgentFrameworkId } from '../../shared/settings'
import type { AgentModelRoute, ResolvedAgentBackend } from '../agent-framework'

type AcpSessionResumePolicyInput = Readonly<{
  appSessionId: string
  providerSessionId?: string
  previousFrameworkId?: AgentFrameworkId
  currentFrameworkId: AgentFrameworkId
  previousBackendId?: string
  currentBackendId?: string
  currentModelRoute?: AgentModelRoute
  previousProviderContinuityToken?: string
  currentProviderContinuityToken?: string
  resumeCapabilityAdvertised: boolean
}>

type AcpSessionResumeFailureContext = Readonly<{
  currentFrameworkId: AgentFrameworkId
  currentModelRoute?: AgentModelRoute
  providerSessionIdPersisted: boolean
  effectiveCodexProviderId?: string
}>

type AcpSessionResumeAdoptionReason =
  | 'framework-changed'
  | 'backend-changed'
  | 'codex-provider-session-id-incompatible'
  | 'opencode-provider-session-id-incompatible-with-claude'
  | 'resume-capability-not-advertised'
  | 'provider-continuity-lost'

const isCodexProviderSessionId = (sessionId: string): boolean =>
  /^(?:urn:uuid:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)

type AcpSessionResumeDecisionIdentity = Readonly<{
  appSessionId: string
  providerSessionId: string
}>

type AcpSessionResumeDecision =
  | (AcpSessionResumeDecisionIdentity &
      Readonly<{
        action: 'resume'
        reason: 'compatible'
        contextReset: false
      }>)
  | (AcpSessionResumeDecisionIdentity &
      Readonly<{
        action: 'adopt'
        reason: AcpSessionResumeAdoptionReason
        contextReset: true
      }>)

type AcpSessionResumeAdoptableFailureReason =
  | 'codex-rollout-not-found'
  | 'resource-not-found-code'
  | 'session-not-found-message'
  | 'session-service-failure'
  | 'unresumable-error-kind'
  | 'legacy-unresumable-details'
  | 'legacy-codex-session-unavailable'
  | 'legacy-opencode-session-unavailable'

type AcpSessionResumeAuthoritativeFailureReason =
  | 'unrecognized-error'
  | 'unknown-error-kind'
  | 'non-session-service-failure'
  | 'unrelated-internal-error'
  | 'non-internal-error'
  | 'uninspectable-error'

type AcpSessionResumeFailureClassification =
  | Readonly<{
      disposition: 'adoptable'
      reason: AcpSessionResumeAdoptableFailureReason
    }>
  | Readonly<{
      disposition: 'authoritative'
      reason: AcpSessionResumeAuthoritativeFailureReason
    }>
  | Readonly<{
      disposition: 'authoritative'
      reason: 'codex-provider-mismatch'
      providers: CodexSessionProviderMismatchParameters
    }>

type SafePropertyRead = Readonly<{ readable: true; value: unknown }> | Readonly<{ readable: false }>

const readProperty = (value: unknown, property: string): SafePropertyRead => {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return { readable: true, value: undefined }
  }

  try {
    return { readable: true, value: Reflect.get(value, property) }
  } catch {
    return { readable: false }
  }
}

const codexProviderMismatch = (
  code: unknown,
  message: unknown,
  data: unknown,
  effectiveProviderId = 'current-configured-provider'
): CodexSessionProviderMismatchParameters | undefined => {
  const read = (field: string): unknown => {
    const result = readProperty(data, field)
    return result.readable ? result.value : undefined
  }
  const mismatch = (
    saved: unknown,
    current: unknown
  ): CodexSessionProviderMismatchParameters | undefined => {
    if (
      typeof saved !== 'string' ||
      saved.length < 1 ||
      saved.length > 128 ||
      typeof current !== 'string' ||
      current.length < 1 ||
      current.length > 128 ||
      saved === current
    )
      return undefined

    const savedProvider = isCodexModelProviderId(saved) ? saved : 'saved-custom-provider'
    const currentProvider = isCodexModelProviderId(current) ? current : 'current-custom-provider'
    return {
      savedProvider,
      currentProvider:
        savedProvider === currentProvider ? 'redacted-current-provider' : currentProvider
    }
  }
  if (code === -32600 && read('type') === 'modelProviderMismatch') {
    return mismatch(read('modelProvider'), read('currentModelProvider'))
  }
  if (code === -32600 && read('type') === 'modelProviderNotConfigured') {
    return mismatch(read('modelProvider'), effectiveProviderId)
  }

  const detail =
    code === -32603 && message === 'Internal error'
      ? read('details')
      : code === -32600
        ? message
        : undefined
  if (typeof detail !== 'string' || detail.length > 1024) return undefined
  const text = detail.trim()
  const match =
    /^This chat uses (.{1,128}?), but your current provider is (.{1,128}?)\.(?: Switch to \1 to continue\.)?$/.exec(
      text
    ) ??
    /^(?:failed to load configuration: )?Cannot change this thread's model provider from `([^`]+)` to `([^`]+)` on resume\.$/.exec(
      text
    )
  if (match) return mismatch(match[1], match[2])
  const unconfigured =
    /^This chat uses model provider “(.{1,128}?)”, which is no longer configured\. Restore this provider’s configuration to continue\.$/.exec(
      text
    )
  return unconfigured ? mismatch(unconfigured[1], effectiveProviderId) : undefined
}

export class CodexSessionProviderMismatchError extends ApplicationCommandError {
  constructor(
    parameters: CodexSessionProviderMismatchParameters,
    readonly diagnostic: ResolvedAgentBackend['codexConnection'],
    cause: unknown
  ) {
    super(
      CODEX_SESSION_PROVIDER_MISMATCH,
      `Codex could not resume this conversation. Saved provider: ${parameters.savedProvider}. Current provider: ${parameters.currentProvider}.`,
      parameters,
      { cause }
    )
  }
}

const UNRESUMABLE_ERROR_KINDS = new Set([
  'session_not_found',
  'conversation_not_found',
  'session_missing',
  'conversation_missing',
  'session_resume_failed',
  'conversation_restore_failed'
])

const isUnresumableErrorKind = (value: unknown): boolean =>
  typeof value === 'string' &&
  UNRESUMABLE_ERROR_KINDS.has(
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
  )

// Legacy agents may expose only English diagnostics. This fallback stays narrow because a false
// positive silently drops provider context, while a false negative preserves the original error.
const describesUnresumableSession = (details: unknown): boolean => {
  if (typeof details !== 'string') return false
  if (
    /\b(?:auth|authentication|authorization|credential|provider|mcp|model|tool|server)\b/i.test(
      details
    )
  ) {
    return false
  }

  const describesMissingSession =
    /\b(?:session|conversation)(?:\s+(?:id|identifier))?\s+(?:(?:was|is)\s+)?(?:not found|missing|unknown)\b/i.test(
      details
    ) ||
    /\b(?:session|conversation)(?:\s+(?:id|identifier))?\s+does not exist\b/i.test(details) ||
    /\b(?:no|missing|unknown)\s+(?:saved\s+|previous\s+)?(?:session|conversation)\b/i.test(
      details
    ) ||
    /\bno\s+rollout\s+found\s+for\s+thread\s+id\b/i.test(details)
  const describesFailedResume =
    /\b(?:failed|unable|cannot|can't|could not)\s+to\s+(?:resume|restore|reopen|reattach)\b.{0,80}\b(?:session|conversation)\b/i.test(
      details
    ) ||
    /\b(?:session|conversation)\b.{0,40}\b(?:failed|was unable)\s+to\s+(?:resume|restore|reopen|reattach)\b/i.test(
      details
    ) ||
    /\b(?:session|conversation)\b.{0,40}\b(?:could not|cannot|can't)\s+be\s+(?:resumed|restored|reopened|reattached)\b/i.test(
      details
    )

  return describesMissingSession || describesFailedResume
}

const adoptableFailure = (
  reason: AcpSessionResumeAdoptableFailureReason
): AcpSessionResumeFailureClassification => Object.freeze({ disposition: 'adoptable', reason })

const authoritativeFailure = (
  reason: AcpSessionResumeAuthoritativeFailureReason
): AcpSessionResumeFailureClassification => Object.freeze({ disposition: 'authoritative', reason })

const isCodexResponsesResumeContext = (
  context: AcpSessionResumeFailureContext | undefined
): boolean =>
  context?.currentFrameworkId === 'codex' &&
  (context.currentModelRoute === 'codex-responses' ||
    context.currentModelRoute === 'codex-responses-compatibility')

const hasNoStructuredErrorData = (value: unknown): boolean => {
  if (value === undefined) return true
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return (
      (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === 0
    )
  } catch {
    return false
  }
}

// ARD-04 intentionally adds this pure policy without a production caller. ARD-20 exclusively owns
// the Runtime cutover once its transaction seams exist; integrating here would violate the serialized
// hot-file boundary. Session ownership, protocol calls, and replay stay with those transactions.
class AcpSessionResumePolicy {
  decide(input: AcpSessionResumePolicyInput): AcpSessionResumeDecision {
    const providerSessionId = input.providerSessionId ?? input.appSessionId

    if (
      input.previousFrameworkId !== undefined &&
      input.previousFrameworkId !== input.currentFrameworkId
    ) {
      return Object.freeze({
        action: 'adopt',
        reason: 'framework-changed',
        appSessionId: input.appSessionId,
        providerSessionId,
        contextReset: true
      })
    }

    if (
      input.previousBackendId !== undefined &&
      input.currentBackendId !== undefined &&
      input.previousBackendId !== input.currentBackendId
    ) {
      return Object.freeze({
        action: 'adopt',
        reason: 'backend-changed',
        appSessionId: input.appSessionId,
        providerSessionId,
        contextReset: true
      })
    }

    if (
      input.currentModelRoute === 'codex-bridge' &&
      (!input.previousProviderContinuityToken ||
        !input.currentProviderContinuityToken ||
        input.previousProviderContinuityToken !== input.currentProviderContinuityToken)
    ) {
      return Object.freeze({
        action: 'adopt',
        reason: 'provider-continuity-lost',
        appSessionId: input.appSessionId,
        providerSessionId,
        contextReset: true
      })
    }

    if (input.currentFrameworkId === 'codex' && !isCodexProviderSessionId(providerSessionId)) {
      return Object.freeze({
        action: 'adopt',
        reason: 'codex-provider-session-id-incompatible',
        appSessionId: input.appSessionId,
        providerSessionId,
        contextReset: true
      })
    }

    if (input.currentFrameworkId === 'claude-code' && providerSessionId.startsWith('ses_')) {
      return Object.freeze({
        action: 'adopt',
        reason: 'opencode-provider-session-id-incompatible-with-claude',
        appSessionId: input.appSessionId,
        providerSessionId,
        contextReset: true
      })
    }

    if (!input.resumeCapabilityAdvertised) {
      return Object.freeze({
        action: 'adopt',
        reason: 'resume-capability-not-advertised',
        appSessionId: input.appSessionId,
        providerSessionId,
        contextReset: true
      })
    }

    return Object.freeze({
      action: 'resume',
      reason: 'compatible',
      appSessionId: input.appSessionId,
      providerSessionId,
      contextReset: false
    })
  }

  classifyFailure(
    error: unknown,
    context?: AcpSessionResumeFailureContext
  ): AcpSessionResumeFailureClassification {
    const code = readProperty(error, 'code')
    if (!code.readable) return authoritativeFailure('uninspectable-error')
    if (code.value === -32002) return adoptableFailure('resource-not-found-code')

    const message = readProperty(error, 'message')
    if (!message.readable) return authoritativeFailure('uninspectable-error')

    if (
      context?.currentFrameworkId === 'codex' &&
      (code.value === -32603 || code.value === -32600)
    ) {
      const data = readProperty(error, 'data')
      if (!data.readable) return authoritativeFailure('uninspectable-error')
      const providers = codexProviderMismatch(
        code.value,
        message.value,
        data.value,
        context.effectiveCodexProviderId
      )
      if (providers) {
        return { disposition: 'authoritative', reason: 'codex-provider-mismatch', providers }
      }
    }

    if (
      context?.currentFrameworkId === 'pi' &&
      code.value === -32602 &&
      typeof message.value === 'string' &&
      /^Invalid params: unknown session: [A-Za-z0-9_-]+$/.test(message.value)
    ) {
      const data = readProperty(error, 'data')
      if (!data.readable) return authoritativeFailure('uninspectable-error')
      if (hasNoStructuredErrorData(data.value)) {
        return adoptableFailure('session-not-found-message')
      }
    }

    if (code.value !== -32603) {
      return code.value !== undefined || message.value !== undefined
        ? authoritativeFailure('non-internal-error')
        : authoritativeFailure('unrecognized-error')
    }

    const data = readProperty(error, 'data')
    if (!data.readable) return authoritativeFailure('uninspectable-error')

    const service = readProperty(data.value, 'service')
    if (!service.readable) return authoritativeFailure('uninspectable-error')
    if (service.value === 'session') return adoptableFailure('session-service-failure')
    if (service.value !== undefined) return authoritativeFailure('non-session-service-failure')

    const errorKind = readProperty(data.value, 'errorKind')
    if (!errorKind.readable) return authoritativeFailure('uninspectable-error')
    if (isUnresumableErrorKind(errorKind.value)) {
      return adoptableFailure('unresumable-error-kind')
    }
    if (errorKind.value !== undefined) return authoritativeFailure('unknown-error-kind')

    if (
      typeof message.value === 'string' &&
      /resource not found|session not found|no rollout found for thread id/i.test(message.value)
    ) {
      return adoptableFailure('session-not-found-message')
    }

    if (typeof message.value === 'string' && /^unknown error\.?$/i.test(message.value.trim())) {
      if (isCodexResponsesResumeContext(context)) {
        return adoptableFailure('legacy-codex-session-unavailable')
      }
      if (
        context?.providerSessionIdPersisted === false &&
        context.currentFrameworkId === 'opencode' &&
        (context.currentModelRoute === 'opencode-anthropic' ||
          context.currentModelRoute === 'opencode-openai')
      ) {
        return adoptableFailure('legacy-opencode-session-unavailable')
      }
    }

    if (typeof message.value !== 'string' || !/^internal error\.?$/i.test(message.value.trim())) {
      return authoritativeFailure('non-internal-error')
    }

    const details = readProperty(data.value, 'details')
    if (!details.readable) return authoritativeFailure('uninspectable-error')
    // The installed Codex adapter wraps this native response in Internal error. Keep the exact
    // shape distinct: Specialist switching may replace this missing history, but must not turn
    // opaque provider failures or arbitrary "failed to resume" messages into automatic resets.
    if (
      context?.currentFrameworkId === 'codex' &&
      typeof details.value === 'string' &&
      /^no rollout found for thread id [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        details.value.trim()
      )
    ) {
      return adoptableFailure('codex-rollout-not-found')
    }
    if (describesUnresumableSession(details.value)) {
      return adoptableFailure('legacy-unresumable-details')
    }
    if (hasNoStructuredErrorData(data.value) && isCodexResponsesResumeContext(context)) {
      return adoptableFailure('legacy-codex-session-unavailable')
    }
    return authoritativeFailure('unrelated-internal-error')
  }
}

export { AcpSessionResumePolicy }
export type {
  AcpSessionResumeFailureContext,
  AcpSessionResumeAdoptionReason,
  AcpSessionResumeAdoptableFailureReason,
  AcpSessionResumeAuthoritativeFailureReason,
  AcpSessionResumeDecision,
  AcpSessionResumeFailureClassification,
  AcpSessionResumePolicyInput
}
