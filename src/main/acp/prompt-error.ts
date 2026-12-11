import {
  ApplicationCommandError,
  MODEL_HTTP_DESTINATION_NOT_ALLOWED
} from '../../shared/application-command-contract'
import { RequestError } from '@agentclientprotocol/sdk'
import { isLocalModelHttpDenial } from '../settings/provider-failure-observation'
import {
  type FailureFacts,
  readHarnessErrorDiagnostics,
  readProviderErrorCode
} from '../../shared/failure/contract'
import {
  isProviderRequestId,
  normalizeProviderError,
  providerErrorExcerpt,
  providerRequestIdHeaders
} from '@aipoch/providers/errors'
import { redactSensitiveText } from '@aipoch/diagnostics'
import type { AgentFrameworkId } from '../../shared/settings'

import { classifyFailure } from '../../shared/failure/classify'
import {
  CALL_STACK_LIMIT_MESSAGE,
  PROVIDER_CONNECTION_FAILED_PREFIX,
  PROVIDER_RESPONSE_INTERRUPTED_MESSAGE,
  PROVIDER_RESPONSE_TIMEOUT_MESSAGE,
  PROVIDER_RESOURCE_NOT_FOUND_PREFIX,
  upstreamHttpErrorPrefix
} from '../../shared/failure/messages'

// Turns an agent prompt failure into user-visible text. Agents (opencode) relay an upstream provider
// HTTP error wrapped as a JSON-RPC failure like
//   `Internal error: Not Found: {"error":{"message":"The requested resource was not found","type":"resource_not_found_error"}}`
// which is opaque to a user. When the wrapped error is a provider "resource not found" (a wrong model
// id or base URL, by far the most common misconfiguration), we surface the provider's own message plus
// an actionable hint. Any other failure is passed through unchanged so genuinely different problems
// stay visible. Kept as a pure module so the branch matrix is unit-testable.

export type PromptErrorContext = {
  // The active model id, when the framework selects it over the protocol (opencode). Named in the hint
  // so the user knows exactly which value to fix.
  model?: string
  providerName?: string
  frameworkId?: AgentFrameworkId
  // Model output in the current provider response, cleared on a new dispatch or tool call.
  responseStarted?: boolean
}

export class LocalContextBudgetError extends RequestError {
  constructor(readonly protocol: NonNullable<FailureFacts['protocol']>) {
    super(-32603, 'The selected model context window is too small for this request.')
  }
}

// The innermost provider detail pulled from a wrapped error message.
type UpstreamDetail = {
  text: string
  type?: string
  code?: string
  status?: number
  localDenialId?: string
}

const MAX_PROVIDER_ERROR_DETAIL_LENGTH = 300

const isProviderErrorKind = (error: unknown): boolean => {
  try {
    const data = (error as { data?: unknown } | null)?.data
    const kind = (data as { errorKind?: unknown } | null | undefined)?.errorKind

    return (
      typeof kind === 'string' &&
      kind
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, '-') === 'provider-error'
    )
  } catch {
    return false
  }
}

const safeProviderErrorDetail = (value: string): string => {
  const redacted = redactSensitiveText(value).replace(/\s+/g, ' ').trim()
  if (redacted.length <= MAX_PROVIDER_ERROR_DETAIL_LENGTH) return redacted
  return redacted.slice(0, MAX_PROVIDER_ERROR_DETAIL_LENGTH) + '…'
}

// The "resource not found" family. The agent renders the provider's HTTP error with an English status
// label (`Not Found:`) and the provider's structured error type is an ASCII slug (`resource_not_found`),
// so matching stays language-agnostic without pattern-matching localized message text — the provider's
// own (possibly non-English) message is still surfaced verbatim as data. Deliberately does NOT match a
// bare "not found" substring, so a benign message like "rate limit config not found" isn't reworded.
const NOT_FOUND_PATTERN =
  /resource[\s_-]?not[\s_-]?found|no such (?:model|resource)|not[\s_-]?found\s*:/i
// Claude Code wraps upstream provider HTTP 4xx as `Internal error: API Error: 4xx …`. Its two fixed
// connection wrappers use shared exact matchers. 5xx stays excluded: an untagged internal 5xx may
// still be an adapter defect.
const CLAUDE_PROVIDER_CLIENT_ERROR_PATTERN = /^\s*internal error:\s*api error:\s*4\d{2}\b/i

// Converts an unknown thrown value into its base message string.
const rawErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// The JSON-RPC code the agent attached, when present. -32002 is the ACP "resource not found" protocol
// code (for example a missing file or session), not an upstream provider HTTP status.
const errorCode = (error: unknown): number | undefined => {
  const code = (error as { code?: unknown } | null)?.code

  return typeof code === 'number' ? code : undefined
}

// True when the agent tagged the failure as an upstream provider API error (vs. an ACP protocol
// error such as a missing session, which the resume path handles separately).
const isApiError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false

  const data = (error as { data?: unknown }).data

  if (typeof data !== 'object' || data === null) return false

  const detail = data as { service?: unknown; errorName?: unknown }
  // OpenCode 2.4 reports terminal provider failures under the session service.
  return (
    detail.errorName === 'APIError' ||
    (errorCode(error) === -32603 &&
      detail.service === 'session' &&
      detail.errorName === 'provider.internal')
  )
}

// Strips the agent's `Internal error:` and HTTP `Not Found:` status prefixes so a text-only provider
// message reads cleanly. Empty result falls back to the original so we never surface a blank string.
const stripWrapperPrefixes = (message: string): string =>
  message
    .replace(/^\s*internal error:\s*/i, '')
    .replace(/^\s*not[\s_-]?found:\s*/i, '')
    .trim() || message

// Returns the first balanced `{…}` JSON object starting at `start`, respecting string literals so an
// escaped or in-string brace doesn't throw off the depth count. Lets us parse a provider payload that
// is followed by trailing text (e.g. `{…} (request id: abc)`), which `JSON.parse` would otherwise reject.
const sliceBalancedJson = (message: string, start: number): string | undefined => {
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < message.length; i++) {
    const ch = message[i]

    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }

    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return message.slice(start, i + 1)
  }

  return undefined
}

const readFlattenedUpstreamDetail = (message: string): UpstreamDetail | undefined => {
  const match = /^Upstream HTTP ([45]\d{2}): ([a-z_]+)(?:: (.*))?$/.exec(message)
  const code = readProviderErrorCode(match?.[2])
  if (!match || !code) return undefined
  return {
    type: 'upstream_error',
    status: Number(match[1]),
    code,
    text: providerErrorExcerpt(match[3]) ?? ''
  }
}

// Recover provider details from either a wrapped JSON envelope or the flattened bridge message.
const extractUpstreamDetail = (message: string): UpstreamDetail | undefined => {
  const flatDetail = readFlattenedUpstreamDetail(
    stripWrapperPrefixes(message).replace(/^(?:api error:\s*[45]\d{2}\b\s*:?|forbidden:)\s*/i, '')
  )
  if (flatDetail) return flatDetail

  const braceStart = message.indexOf('{')

  if (braceStart === -1) return undefined

  const jsonText = sliceBalancedJson(message, braceStart)

  if (jsonText === undefined) return undefined

  try {
    const parsed = JSON.parse(jsonText) as {
      error?: {
        message?: unknown
        type?: unknown
        status?: unknown
        code?: unknown
        request_id?: unknown
      }
      message?: unknown
      code?: unknown
      type?: unknown
    }
    const err = parsed.error
    const text =
      (typeof err?.message === 'string' && err.message.trim()) ||
      (typeof parsed.message === 'string' && parsed.message.trim()) ||
      ''

    const code = err?.code ?? parsed.code
    const type = err?.type ?? parsed.type
    if (!text && typeof code !== 'string' && typeof type !== 'string') return undefined

    const nestedStatus =
      err?.type === 'upstream_error' &&
      typeof err.status === 'number' &&
      Number.isInteger(err.status) &&
      err.status >= 400 &&
      err.status <= 599
        ? err.status
        : undefined
    const wrappedStatus = message.slice(0, braceStart).match(/\b([45]\d{2})\b/)?.[1]
    const bridgeDetail = nestedStatus === undefined ? undefined : readFlattenedUpstreamDetail(text)
    if (bridgeDetail && bridgeDetail.status === nestedStatus && bridgeDetail.code === code)
      return bridgeDetail

    return {
      text,
      ...(err?.code === MODEL_HTTP_DESTINATION_NOT_ALLOWED && isLocalModelHttpDenial(err.request_id)
        ? { localDenialId: err.request_id }
        : {}),
      type: typeof type === 'string' ? type : undefined,
      code: typeof code === 'string' ? code : undefined,
      status: nestedStatus ?? (wrappedStatus ? Number(wrappedStatus) : undefined)
    }
  } catch {
    return undefined
  }
}

// Whether the failure is an upstream provider "resource not found" (wrong model id / endpoint), which
// we reword. Requires a genuine provider signal so an ACP-level protocol not-found (e.g. a -32002
// missing-session error, even one that carries a JSON body) is never mistaken for a model problem.
const isProviderNotFound = (
  error: unknown,
  raw: string,
  detail: UpstreamDetail | undefined
): boolean => {
  const hasNotFoundType = detail?.type ? NOT_FOUND_PATTERN.test(detail.type) : false
  const matchesNotFound = NOT_FOUND_PATTERN.test(raw) || hasNotFoundType

  if (!matchesNotFound) return false

  // The ACP resume path owns protocol not-founds; never reword one unless the agent explicitly tagged
  // it as an upstream API error.
  if (errorCode(error) === -32002 && !isApiError(error)) return false

  // Require an upstream signal: the API-error tag, the provider's resource_not_found slug, or a
  // structured provider error type in the not-found family. A parseable JSON body alone is not enough.
  return isApiError(error) || /resource_not_found/i.test(raw) || hasNotFoundType
}

// claude-agent-acp currently forwards some explicit provider 4xx and transport failures as a
// generic ACP internal RequestError with `data.errorKind: 'unknown'`. The fixed wrapper and JSON-RPC
// code are the remaining machine-stable boundary; require both so ordinary app errors containing a
// status number or the word "connect" stay reportable. Do not infer 5xx ownership here:
// provider-tagged 5xx errors still use the structural APIError/provider-error paths above, while an
// untagged internal 5xx may be an adapter defect.
const isClaudeProviderApiError = (error: unknown): boolean =>
  error instanceof Error &&
  error.name === 'RequestError' &&
  errorCode(error) === -32603 &&
  (CLAUDE_PROVIDER_CLIENT_ERROR_PATTERN.test(error.message) ||
    classifyFailure({ origin: 'agent-runtime', text: error.message }).reason ===
      'service/connection-failed' ||
    classifyFailure({ origin: 'agent-runtime', text: error.message }).reason ===
      'service/response-interrupted')

// After retrying, codex-acp 1.6.2 flattens the response and appends the local route URL.
const codexServiceFailure = (
  error: unknown,
  context: PromptErrorContext
): FailureFacts | undefined => {
  if (!(error instanceof Error) || error.name !== 'RequestError' || errorCode(error) !== -32603)
    return undefined
  const data = (error as { data?: { codexErrorInfo?: unknown; message?: unknown } }).data
  const model = context.model
  const provider = context.providerName
  // The native high-demand variant omits the original HTTP status.
  if (
    data?.codexErrorInfo === 'internalServerError' &&
    data.message === 'We’re currently experiencing high demand, which may cause temporary errors.'
  )
    return { origin: 'provider', code: 'overloaded_error', model, provider, text: data.message }
  if (data?.codexErrorInfo !== 'other' || typeof data.message !== 'string') return undefined
  const match =
    /^unexpected status ([45]\d{2}) [^:\r\n]+: (.*), url: http:\/\/127\.0\.0\.1:\d+\/v1\/responses$/s.exec(
      data.message
    )
  if (!match) return undefined
  const status = Number(match[1])
  const detail = match[2]
  if (status === 502 && detail === PROVIDER_CONNECTION_FAILED_PREFIX)
    return { origin: 'provider', status, model, adapterCode: 'network', text: detail }
  if (status === 502 && detail === PROVIDER_RESPONSE_INTERRUPTED_MESSAGE)
    return {
      origin: 'provider',
      status,
      model,
      provider,
      adapterCode: 'network',
      phase: 'stream',
      text: detail
    }
  if (status === 504 && detail === PROVIDER_RESPONSE_TIMEOUT_MESSAGE)
    return { origin: 'provider', status, model, provider, code: 'request_timeout' }
  const bridgeDetail = readFlattenedUpstreamDetail(detail)
  if (bridgeDetail?.status === status)
    return {
      origin: 'provider',
      status,
      model,
      provider,
      code: bridgeDetail.code,
      ...(bridgeDetail.text ? { responseMessage: bridgeDetail.text, text: bridgeDetail.text } : {})
    }
  // Older bridges prefix the excerpt without a code for these upstream statuses.
  if (status < 500 && status !== 403 && status !== 408) return undefined
  const prefix = upstreamHttpErrorPrefix(status)
  if (!detail.startsWith(prefix)) return undefined
  const message = detail.slice(prefix.length)
  const { reason } = normalizeProviderError({ message }, status)
  if (
    reason === 'permission_denied' ||
    reason === 'request_timeout' ||
    reason === 'content_filtered'
  )
    return { origin: 'provider', status, model, provider, code: reason }
  return {
    origin: 'provider',
    status,
    model,
    provider,
    responseMessage: safeProviderErrorDetail(message),
    text: `HTTP ${status}`
  }
}

const connectionFailureDetail = (message: string): string | undefined =>
  message.match(/\(([A-Za-z][A-Za-z0-9_-]{0,63})\)\s*$/)?.[1]

// Produces the session-visible error text for a failed prompt: actionable guidance for recognized
// provider configuration/connectivity failures, else the original message untouched.
export const describePromptError = (
  error: unknown,
  ctx: PromptErrorContext = {},
  facts = collectPromptFailureFacts(error, ctx)
): string => {
  if (facts.origin === 'provider') {
    if (facts.code === 'permission_denied') return 'Model access denied'
    if (facts.code === 'request_timeout') return PROVIDER_RESPONSE_TIMEOUT_MESSAGE
    if (facts.code === 'content_filtered') return 'Content blocked by the model provider'
  }
  if (isAgentAuthenticationFailure(error)) return 'Authentication required'
  const raw = rawErrorMessage(error)
  const detail = extractUpstreamDetail(raw)

  const codexFailure = codexServiceFailure(error, ctx)
  if (
    (facts.origin === 'provider' && facts.adapterCode === 'network' && facts.phase !== 'stream') ||
    (isClaudeProviderApiError(error) &&
      classifyFailure({ origin: 'agent-runtime', text: raw }).reason ===
        'service/connection-failed')
  ) {
    const modelPart = ctx.model ? ` for model "${ctx.model}"` : ''
    const connectionDetail = connectionFailureDetail(raw)

    return `${PROVIDER_CONNECTION_FAILED_PREFIX}${modelPart}. Check the base URL in Settings → Model and your proxy, VPN, or firewall, then retry.${connectionDetail ? ` Connection detail: ${connectionDetail}.` : ''}`
  }

  if (codexFailure)
    return codexFailure.responseMessage ?? codexFailure.text ?? `HTTP ${codexFailure.status}`

  if (isProviderNotFound(error, raw, detail)) {
    const providerText = safeProviderErrorDetail(detail?.text ?? stripWrapperPrefixes(raw))
    const modelPart = ctx.model ? ` for model "${ctx.model}"` : ''
    const responsePart = providerText ? ` Provider response: ${providerText}` : ''

    return `${PROVIDER_RESOURCE_NOT_FOUND_PREFIX}${modelPart}. The model name or endpoint is likely incorrect — check it in Settings → Model.${responsePart}`
  }

  // Render decoded details from confirmed provider failures.
  if (
    detail &&
    (isApiError(error) ||
      isProviderErrorKind(error) ||
      isClaudeProviderApiError(error) ||
      (facts.origin === 'provider' && detail.type === 'upstream_error'))
  ) {
    if (detail.text) {
      const modelPart = ctx.model ? ` for model "${ctx.model}"` : ''
      const statusPart = detail.status ? ` (HTTP ${detail.status})` : ''
      return `Provider error${modelPart}${statusPart}: ${safeProviderErrorDetail(detail.text)}`
    }
    if (detail.type === 'upstream_error' && detail.status) return `HTTP ${detail.status}`
  }

  return raw
}

// Only interpret protocol/provider authentication signals at the ACP boundary. A 403, a tool's
// business response, or an OAuth client-registration error cannot be repaired by account sign-in.
export const isAgentAuthenticationFailure = (error: unknown): boolean => {
  if (!(error instanceof Error) || error.name !== 'RequestError') return false
  if (errorCode(error) === -32000)
    return (
      error.message === 'Authentication required' ||
      error.message.startsWith('Authentication required: ')
    )
  if (errorCode(error) !== -32603) return false
  const data = (error as Error & { data?: Record<string, unknown> }).data
  if (data?.error === 'invalid_client' || data?.errorKind === 'invalid_client') return false
  if (
    isClaudeProviderApiError(error) &&
    /^\s*Internal error:\s*API Error:\s*401\b/i.test(error.message)
  )
    return true
  if (!data || typeof data !== 'object') return false
  // The pinned Codex adapter keeps configured accounts on the internal-error path, even when
  // their credentials are rejected. Match its structured authentication test rather than prose.
  const codexErrorInfo = data.codexErrorInfo
  if (codexErrorInfo === 'unauthorized') return true
  if (codexErrorInfo !== null && typeof codexErrorInfo === 'object') {
    const detail = Object.values(codexErrorInfo)[0]
    if (detail !== null && typeof detail === 'object' && detail.httpStatusCode === 401) return true
  }
  if (data.details === 'workspace routing discovery unauthorized (401)') return true
  return isApiError(error) && (data.statusCode === 401 || data.status === 401)
}

export const withAgentAuthenticationRecovery = async <T>(
  operation: () => Promise<T>
): Promise<T> => {
  try {
    return await operation()
  } catch (error) {
    if (isAgentAuthenticationFailure(error))
      throw new Error('Authentication required', { cause: error })
    throw error
  }
}

// OpenCode reports a provider-side Session that no longer exists as a generic JSON-RPC Internal
// error with a machine-readable service marker. This is distinct from provider/MCP failures and can
// be recovered by replacing the lost provider Session while keeping the app Session and transcript.
export const isOpenCodeSessionServiceFailure = (error: unknown): boolean => {
  if (errorCode(error) !== -32603) return false
  if (typeof error !== 'object' || error === null) return false

  const data = (error as { data?: unknown }).data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false

  const detail = data as { service?: unknown; errorName?: unknown }
  return (
    detail.service === 'session' &&
    detail.errorName !== 'ContextOverflowError' &&
    !isApiError(error)
  )
}

// OpenCode's native summary can fail before producing provider error text. Use its typed tag.
export const isOpenCodeContextOverflow = (error: unknown): boolean => {
  const data = (error as { data?: { service?: unknown; errorName?: unknown } } | null)?.data
  return (
    errorCode(error) === -32603 &&
    data?.service === 'session' &&
    data.errorName === 'ContextOverflowError'
  )
}

// Normalize framework-specific wire fields once; classification never needs to inspect an Error.
export const collectPromptFailureFacts = (
  error: unknown,
  context: PromptErrorContext = {}
): FailureFacts => {
  if (error instanceof LocalContextBudgetError)
    return {
      origin: 'operation',
      code: 'context_length_exceeded',
      protocol: error.protocol,
      model: context.model,
      provider: context.providerName
    }

  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const top = record(error)
  const data = record(top.data)
  const codex = record(data.codexErrorInfo)
  const detail = record(Object.values(codex)[0])
  const protocol = data.protocol
  if (error instanceof ApplicationCommandError && error.code === MODEL_HTTP_DESTINATION_NOT_ALLOWED)
    return {
      origin: 'operation',
      code: error.code,
      model: context.model,
      provider: context.providerName
    }
  if (
    isProviderErrorKind(error) &&
    (protocol === 'chat-completions' || protocol === 'responses' || protocol === 'messages')
  ) {
    const field = (value: unknown, max = 300): string | undefined => {
      if (typeof value !== 'string') return undefined
      const text = value.replace(/\s+/g, ' ').trim()
      return !text || text.startsWith('<') ? undefined : text.slice(0, max)
    }
    const model = context.model ?? field(data.model)
    const provider = context.providerName
    const status =
      typeof data.status === 'number' &&
      Number.isInteger(data.status) &&
      data.status >= 100 &&
      data.status <= 599
        ? data.status
        : undefined
    if (status === 403 && isLocalModelHttpDenial(data.requestId))
      return {
        origin: 'operation',
        code: MODEL_HTTP_DESTINATION_NOT_ALLOWED,
        model,
        provider,
        status,
        protocol,
        requestId: data.requestId
      }
    return {
      origin: 'provider',
      protocol,
      ...(status === undefined ? {} : { status }),
      ...readHarnessErrorDiagnostics(data),
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {})
    }
  }
  const codexFailure = codexServiceFailure(error, context)
  const directRequestId = isProviderRequestId(data.requestId) ? data.requestId : undefined
  const providerRequestId =
    directRequestId ??
    Object.values(providerRequestIdHeaders(record(data.responseHeaders ?? data.headers)))[0]
  if (codexFailure)
    return providerRequestId ? { ...codexFailure, requestId: providerRequestId } : codexFailure
  const text = rawErrorMessage(error)
  const upstream =
    extractUpstreamDetail(text) ??
    (typeof data.message === 'string' ? extractUpstreamDetail(data.message) : undefined)
  if (upstream?.localDenialId)
    return {
      origin: 'operation',
      code: MODEL_HTTP_DESTINATION_NOT_ALLOWED,
      model: context.model,
      provider: context.providerName,
      status: 403,
      requestId: upstream.localDenialId
    }
  const explicitStatus = [
    data.statusCode,
    data.status,
    detail.httpStatusCode,
    top.status,
    top.statusCode
  ].find(
    (value): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
  )
  const apiWrapper =
    error instanceof Error && error.name === 'RequestError' && errorCode(error) === -32603
      ? text.match(/^\s*internal error:\s*api error:\s*([45]\d{2})\b/i)
      : undefined
  const transportStatus = explicitStatus ?? (apiWrapper ? Number(apiWrapper[1]) : undefined)
  const codexKind =
    typeof data.codexErrorInfo === 'string' ? data.codexErrorInfo : Object.keys(codex)[0]
  const codexProvider =
    errorCode(error) === -32603 &&
    [
      'serverOverloaded',
      'usageLimitExceeded',
      'unauthorized',
      'httpConnectionFailed',
      'responseStreamConnectionFailed',
      'responseStreamDisconnected',
      'responseTooManyFailedAttempts',
      'contextWindowExceeded',
      'contentPolicyViolation',
      'requestTimeout'
    ].includes(codexKind ?? '')
  const providerService = top.code === -32603 && data.service === 'provider'
  const taggedProvider =
    providerService || isApiError(error) || isProviderErrorKind(error) || codexProvider
  const internalRequest =
    error instanceof Error && error.name === 'RequestError' && top.code === -32603
  // These are adapter-owned fields, not model prose. Pi retains this provenance even when
  // its own coarse failure classifier returns `unknown` for a provider stream error.
  const pi = record(data.pi)
  const piAssistantFailure =
    internalRequest &&
    pi.assistantError === true &&
    [
      'auth_required',
      'rate_limited',
      'context_overflow',
      'network',
      'provider_error',
      'unknown'
    ].includes(String(pi.failure))
  const claudeRateLimit = internalRequest && data.errorKind === 'rate_limit'
  // Codex's native `other` means that its runtime could not classify the failure. Require
  // its retained provider envelope as well; `other` alone also covers local adapter defects.
  const codexProviderRejection =
    internalRequest &&
    codexKind === 'other' &&
    typeof data.message === 'string' &&
    /^\s*\{/.test(data.message) &&
    stripWrapperPrefixes(text) === data.message.trim() &&
    upstream?.type === 'invalid_request_error' &&
    upstream.text !== CALL_STACK_LIMIT_MESSAGE
  // Managed CLIs can exhaust transport retries and flatten the last socket error into
  // an internal RPC exception. Require the adapter's envelope before using its text.
  const transportFailure =
    internalRequest &&
    ((context.frameworkId === 'claude-code' &&
      data.errorKind === 'server_error' &&
      /^Internal error:\s*API Error:\s*(?:5\d{2}\s+Connection (?:terminated|interrupted|closed|reset)\b|Connection lost mid-response\.|Connection to the API was lost \(ECONNRESET\))/i.test(
        text
      )) ||
      (context.frameworkId === 'pi' &&
        piAssistantFailure &&
        /^Internal error:\s*(?:terminated\.?$|Connection (?:terminated|interrupted|closed|reset)\b)/i.test(
          text
        )) ||
      (context.frameworkId === 'opencode' &&
        isApiError(error) &&
        /^Internal error:\s*Connection reset by server\.?$/i.test(text)) ||
      (context.frameworkId === 'codex' &&
        ((codexKind === 'responseStreamDisconnected' &&
          (transportStatus === undefined || transportStatus < 400)) ||
          (codexKind === 'other' &&
            data.message === stripWrapperPrefixes(text) &&
            /^stream disconnected before completion: Transport error: network error:/i.test(
              data.message
            )))))
  const nativeProvider = claudeRateLimit || piAssistantFailure || codexProviderRejection
  // Only consult known adapter wrappers when the wire metadata leaves ownership unspecified.
  const untaggedRequest =
    error instanceof Error &&
    error.name === 'RequestError' &&
    top.code === -32603 &&
    !data.service &&
    !data.errorName &&
    (!codexKind ||
      (codexKind === 'other' &&
        /^Internal error:\s*\{/i.test(text) &&
        upstream?.type === 'upstream_error' &&
        upstream.status !== undefined)) &&
    (!data.errorKind || data.errorKind === 'unknown')
  const bareEnvelope = untaggedRequest && /^Internal error:\s*\{/i.test(text)
  const summarizedUpstream =
    bareEnvelope && upstream?.type === 'upstream_error' && providerErrorExcerpt(upstream.text)
  const typedUpstreamStatus = upstream?.type === 'upstream_error' && upstream.status !== undefined
  const providerWrapper =
    untaggedRequest &&
    (apiWrapper ||
      isClaudeProviderApiError(error) ||
      /^Internal error:\s*(?:Provider response headers timed out after \d+ms|API Error:\s*Request timed out\.?)$/i.test(
        text
      ) ||
      summarizedUpstream ||
      typedUpstreamStatus ||
      (bareEnvelope && upstream?.type === 'invalid_upstream_response') ||
      (upstream?.type && NOT_FOUND_PATTERN.test(upstream.type)))
  const authenticationFailure = isAgentAuthenticationFailure(error)
  const origin = isOpenCodeSessionServiceFailure(error)
    ? 'session'
    : taggedProvider ||
        providerWrapper ||
        authenticationFailure ||
        nativeProvider ||
        transportFailure
      ? 'provider'
      : 'agent-runtime'
  // A compatibility bridge can transport an upstream failure as HTTP 400. Restore the original
  // status from its envelope or message inside a confirmed provider failure.
  // OpenCode can retain the HTTP status label while dropping the numeric field.
  const namedStatus =
    taggedProvider && /^\s*(?:Internal error:\s*)?Forbidden(?:\s*:|\s*$)/i.test(text)
      ? 403
      : undefined
  const status =
    origin === 'provider' &&
    (transportStatus === 400 ||
      (transportStatus === undefined &&
        (summarizedUpstream || typedUpstreamStatus || nativeProvider))) &&
    upstream?.status !== undefined
      ? upstream.status
      : (transportStatus ?? namedStatus)
  const providerResponse =
    origin === 'provider' &&
    (taggedProvider || providerWrapper || nativeProvider || transportFailure) &&
    (upstream !== undefined ||
      (!authenticationFailure &&
        (taggedProvider || nativeProvider || transportFailure || transportStatus !== undefined)))
  const responseText =
    upstream?.text ??
    ((typeof data.message === 'string' && data.message.trim()) || stripWrapperPrefixes(text))
  const requestId = origin === 'provider' ? providerRequestId : directRequestId
  if (transportFailure)
    return {
      origin,
      model: context.model,
      provider: context.providerName,
      ...(status === undefined ? {} : { status }),
      ...(typeof data.errorKind === 'string' ? { code: data.errorKind } : {}),
      ...(requestId ? { requestId } : {}),
      adapterCode: 'network',
      phase: context.responseStarted ? 'stream' : 'response',
      responseMessage: safeProviderErrorDetail(responseText),
      text: redactSensitiveText(text)
    }
  let billingFailure = false
  if (origin === 'provider') {
    const reason = normalizeProviderError(
      {
        error: {
          code: upstream?.code ?? data.code,
          type:
            codexKind === 'contentPolicyViolation'
              ? 'content_policy_violation'
              : codexKind === 'requestTimeout'
                ? 'request_timeout'
                : (upstream?.type ?? data.errorKind),
          message: responseText
        }
      },
      status
    ).reason
    const identity = { model: context.model, provider: context.providerName, status, requestId }
    billingFailure = piAssistantFailure && reason === 'insufficient_quota'
    if (
      reason === 'permission_denied' ||
      reason === 'request_timeout' ||
      reason === 'content_filtered'
    )
      return { origin, ...identity, code: reason }
    if (
      upstream?.type === 'upstream_error' &&
      readProviderErrorCode(upstream.code) &&
      !responseText
    )
      return { origin, ...identity, code: upstream.code }
    if (status === 502 && responseText === PROVIDER_RESPONSE_INTERRUPTED_MESSAGE)
      return { origin, ...identity, adapterCode: 'network', phase: 'stream', text: responseText }
    if (
      ((status === undefined || status === 502) &&
        responseText === PROVIDER_CONNECTION_FAILED_PREFIX) ||
      (status === undefined && /^(?:fetch failed|failed to fetch)$/i.test(responseText))
    )
      return {
        origin,
        ...identity,
        adapterCode: 'network',
        phase: 'response',
        text: PROVIDER_CONNECTION_FAILED_PREFIX
      }
  }
  const excerpt = providerResponse ? providerErrorExcerpt(responseText) : undefined
  const responseMessage =
    providerResponse && !/^internal error[.:]?$/i.test(responseText.trim())
      ? (excerpt ?? safeProviderErrorDetail(responseText))
      : undefined
  // `upstream_error` only identifies the bridge wrapper. The nested HTTP status and bounded message
  // carry the actionable provider facts, so do not persist the generic wrapper as the error code.
  const code =
    origin === 'agent-runtime' && top.code === -32002
      ? top.code
      : isOpenCodeContextOverflow(error) || codexKind === 'contextWindowExceeded'
        ? 'ContextOverflowError'
        : authenticationFailure
          ? 'authentication_error'
          : billingFailure
            ? 'insufficient_quota'
            : codexKind === 'usageLimitExceeded'
              ? 'quota_exceeded'
              : data.codexErrorInfo === 'serverOverloaded'
                ? 'overloaded_error'
                : ((upstream?.type === 'upstream_error'
                    ? readProviderErrorCode(upstream.code)
                    : upstream?.type) ??
                  (!isProviderErrorKind(error) && data.errorKind !== 'unknown'
                    ? data.errorKind
                    : undefined) ??
                  (typedUpstreamStatus && codexKind === 'other' ? undefined : codexKind) ??
                  (origin === 'provider' ? undefined : top.code))
  const provider =
    (responseMessage && context.providerName) ||
    (typeof data.provider === 'string' ? data.provider : undefined)
  // ACP reports this signature without identifying the component that exhausted its stack.
  const reportedStackOverflow =
    untaggedRequest &&
    /^Internal error:\s*\{/i.test(text) &&
    (upstream?.type === 'invalid_request_error' || upstream?.type === 'upstream_error') &&
    upstream.text === CALL_STACK_LIMIT_MESSAGE
  return {
    origin,
    ...(responseMessage ? { responseMessage } : {}),
    ...(status === undefined ? {} : { status }),
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    ...(provider ? { provider } : {}),
    ...(context.model ? { model: context.model } : {}),
    ...(requestId ? { requestId } : {}),
    text: reportedStackOverflow
      ? CALL_STACK_LIMIT_MESSAGE
      : (excerpt ?? (responseMessage ? redactSensitiveText(text) : text))
  }
}
