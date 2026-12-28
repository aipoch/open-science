import type { ModelProtocol, ModelReasoningEffort } from '@aipoch/providers'
import { getCustomProviderBaseUrlError } from './provider-url-policy'

// Shared, renderer-safe contract for the optional Team enterprise provider.
//
// Team is an app-managed provider: main owns the server address, the OAuth tokens and the model
// catalog projected from /api/me/bootstrap. The renderer only ever receives the status view below
// (never a token or refresh token). Model ids are namespaced as `team:<public model id>` so they can
// never collide with a personal provider's model id; the wire id is stripped again in main before a
// request reaches the gateway.

// The serialized provider identity is shared by settings and external provider APIs.
export const TEAM_PROVIDER_ID = 'builtin-lab'
export const TEAM_PROVIDER_TYPE = 'lab'
export const TEAM_CLIENT_ID = 'open-science-desktop'
export const TEAM_MODEL_ID_PREFIX = 'team:'
export const TEAM_CALLBACK_PATH = '/oauth/callback'

// The loopback bridge stamps this receipt with the issuing deployment's fingerprint.
export const TEAM_USAGE_RECORD_HEADER = 'x-open-science-team-usage-record'
export const TEAM_USAGE_SESSION_HEADER = 'x-open-science-team-usage-session'
export const isTeamUsageRequestId = (value: unknown): value is string =>
  typeof value === 'string' && /^req_[A-Za-z0-9_-]{16}$/u.test(value)

export const isTeamUsageRecordRef = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}:req_[A-Za-z0-9_-]{16}$/u.test(value)

export const MAX_TEAM_TURN_RECORDS = 256

export type TeamTurnBilling = Readonly<{
  recordRefs: readonly string[]
  incomplete?: true
}>

export const mergeTeamTurnBilling = (
  previous: TeamTurnBilling | undefined,
  current: TeamTurnBilling | undefined
): TeamTurnBilling | undefined => {
  if (!previous || !current) return current ?? previous
  const recordRefs = [...new Set([...previous.recordRefs, ...current.recordRefs])]
  const incomplete =
    previous.incomplete || current.incomplete || recordRefs.length > MAX_TEAM_TURN_RECORDS
  return {
    recordRefs: recordRefs.slice(0, MAX_TEAM_TURN_RECORDS),
    ...(incomplete ? { incomplete: true } : {})
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export type TeamConnectionState =
  | 'unconfigured'
  | 'signedOut'
  | 'signingIn'
  | 'authenticated'
  | 'expired'
  | 'unreachable'
  | 'blocked'

export type TeamErrorCode =
  | 'server-url-missing'
  | 'server-url-invalid'
  | 'server-url-insecure'
  | 'server-url-query'
  | 'server-url-credentials'
  | 'network'
  | 'timeout'
  | 'unauthorized'
  | 'license-inactive'
  | 'seat-required'
  | 'org-inactive'
  | 'account-disabled'
  | 'device-limit'
  | 'rate-limited'
  | 'server-error'
  | 'invalid-response'
  | 'cancelled'
  | 'expired'
  | 'unknown'

export class TeamApiError extends Error {
  constructor(
    readonly code: TeamErrorCode,
    message: string,
    readonly status?: number,
    readonly reason?: string,
    readonly details?: Record<string, unknown>,
    readonly retryAfterMs?: number
  ) {
    super(message)
    this.name = 'TeamApiError'
  }
}

type TeamModelPricing = Readonly<{
  multiplier: number
  free: boolean
}>

export type TeamModelSummary = Readonly<{
  id: string
  name: string
  protocols: readonly string[]
  streaming: boolean
  pricing?: TeamModelPricing
}>

export type TeamView = Readonly<{
  state: TeamConnectionState
  serverUrl?: string
  accountId?: string
  accountName?: string
  orgId?: string
  deviceName?: string
  deviceId?: string
  modelCount?: number
  models?: readonly TeamModelSummary[]
  usage?: TeamUsage | null
  error?: Readonly<{ code: TeamErrorCode; message?: string }>
  sessionExpiresAt?: number
}>

// All amounts are in points. A null member allowance means the member has no individual cap.
export type TeamUsage = Readonly<{
  organizationBalance: number
  memberAllowance: Readonly<{ limit: number; remaining: number }> | null
  availablePoints: number
}>

export type SetTeamServerRequest = Readonly<{ serverUrl: string }>

// Test-connection may probe an unsaved draft address without changing the stored deployment.
export type TeamCheckRequest = Readonly<{ serverUrl?: string }>

// Cosmetic device identity posted with a login attempt. All fields are optional and the server never
// uses them for authentication or quota decisions.
export type TeamDeviceInfo = Record<string, string | boolean>

export type TeamSignInChallenge = Readonly<{
  authorizationUrl: string
  expiresAt: number
}>

// Raw per-model capability document from Team. It is deliberately kept open-ended so a newer
// server can add fields without breaking older clients; consumers narrow it with
// readTeamModelCapabilities and never guess from a model name.
export type TeamModelCapabilities = Readonly<Record<string, unknown>>

export type TeamModelCapabilityProfile = Readonly<{
  reasoningValues?: readonly ModelReasoningEffort[]
  reasoningToggle?: boolean
  inputModalities: readonly string[]
  contextWindow?: number
  maxOutputTokens?: number
}>

const TEAM_REASONING_EFFORTS = new Set<string>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
])

const positiveInteger = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

// A model entry parsed from GET /api/me/bootstrap. Only the fields this client uses are kept.
export type TeamBootstrapModel = Readonly<{
  id: string
  name?: string
  protocols: readonly string[]
  streaming?: boolean
  enabled?: boolean
  available?: boolean
  capabilities?: TeamModelCapabilities
  pricing?: TeamModelPricing
}>

export type TeamBootstrap = Readonly<{
  user: Readonly<{ id: string; display_name?: string; org_id?: string }>
  device: Readonly<{ id: string; name?: string }>
  models: readonly TeamBootstrapModel[]
  default_model_id?: string | null
  model_base_url?: string
}>

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

// Server-address policy: reuse the existing provider URL policy (http/https only, no query or
// fragment, no embedded credentials), plus the Team rule that a non-loopback address must be https.
export const getTeamServerUrlError = (value: string): TeamErrorCode | undefined => {
  const trimmed = value.trim()
  if (!trimmed) return 'server-url-missing'
  const baseError = getCustomProviderBaseUrlError(trimmed)
  if (baseError !== undefined) {
    if (baseError === 'Remove credentials from the Base URL and use the API key field.')
      return 'server-url-credentials'
    if (baseError === 'Base URL must not include query parameters or fragments.')
      return 'server-url-query'
    if (baseError === 'Base URL must be a valid HTTP or HTTPS URL.') return 'server-url-invalid'
    // PROVIDER_TRANSPORT_ERROR: the shared policy rejects insecure remote URLs.
    return 'server-url-insecure'
  }
  const { protocol, hostname } = new URL(trimmed)
  if (protocol !== 'https:' && !LOOPBACK_HOSTS.has(hostname)) {
    return 'server-url-insecure'
  }
  return undefined
}

export const normalizeTeamServerUrl = (value: string): string => value.trim().replace(/\/+$/u, '')

export const teamModelIdFromBootstrap = (modelId: string): string =>
  `${TEAM_MODEL_ID_PREFIX}${modelId}`

export const teamModelWireId = (modelId: string): string =>
  modelId.startsWith(TEAM_MODEL_ID_PREFIX) ? modelId.slice(TEAM_MODEL_ID_PREFIX.length) : modelId

export const teamModelLabel = (modelId: string): string => teamModelWireId(modelId)

export const teamProtocolsToEndpoints = (model: TeamBootstrapModel): ModelProtocol[] =>
  model.protocols.filter(
    (protocol): protocol is ModelProtocol =>
      protocol === 'chat-completions' || protocol === 'responses' || protocol === 'messages'
  )

export const teamAvailableModels = (
  models: readonly TeamBootstrapModel[]
): Array<TeamBootstrapModel & { endpoints: ModelProtocol[] }> =>
  models
    .filter((model) => model.enabled !== false && model.available !== false)
    .map((model) => ({ ...model, endpoints: teamProtocolsToEndpoints(model) }))

export const isTeamDeploymentUrl = (serverUrl: string, candidate: string): boolean => {
  try {
    const server = new URL(serverUrl)
    const target = new URL(candidate)
    if (server.origin !== target.origin) return false
    const prefix = server.pathname.replace(/\/+$/u, '')
    return prefix === '' || target.pathname === prefix || target.pathname.startsWith(`${prefix}/`)
  } catch {
    return false
  }
}

export const joinTeamBaseUrl = (serverUrl: string, modelBaseUrl: string | undefined): string => {
  const server = normalizeTeamServerUrl(serverUrl)
  const base = (modelBaseUrl ?? '/v1').trim() || '/v1'
  let resolved: URL
  try {
    if (base.startsWith('//')) throw new Error('protocol-relative')
    // Leading slashes are relative to the deployment root, not the host root, so preserve the
    // configured deployment path when resolving `/v1` under `https://host/deployment`.
    resolved = /^https?:\/\//iu.test(base)
      ? new URL(base)
      : new URL(base.replace(/^\/+/, ''), `${server}/`)
  } catch {
    throw new Error('team model_base_url must stay on the configured deployment.')
  }
  if (!isTeamDeploymentUrl(server, resolved.toString())) {
    throw new Error('team model_base_url must stay on the configured deployment.')
  }
  return resolved.toString().replace(/\/+$/u, '')
}

const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value)

export const readTeamUsage = (raw: unknown): TeamUsage | undefined => {
  if (
    !isRecord(raw) ||
    !isRecord(raw.org_wallet) ||
    !isRecord(raw.member_allowance) ||
    !isRecord(raw.effective)
  ) {
    return undefined
  }
  const { scale } = raw
  const { balance_mp: balance } = raw.org_wallet
  const { remaining_mp: available } = raw.effective
  const { unlimited, limit_mp: limit, remaining_mp: remaining } = raw.member_allowance

  if (
    !isSafeInteger(scale) ||
    scale <= 0 ||
    !isSafeInteger(balance) ||
    !isSafeInteger(available) ||
    available < 0
  ) {
    return undefined
  }

  const usage = { organizationBalance: balance / scale, availablePoints: available / scale }
  if (unlimited === true && limit === null && remaining === null) {
    return { ...usage, memberAllowance: null }
  }
  if (
    unlimited !== false ||
    !isSafeInteger(limit) ||
    limit < 0 ||
    !isSafeInteger(remaining) ||
    remaining < 0
  ) {
    return undefined
  }
  return { ...usage, memberAllowance: { limit: limit / scale, remaining: remaining / scale } }
}

// Narrows a Team capability document to the values this client actually consumes. Unknown fields
// and unknown effort values are dropped; absence of a capability document must fall back to the
// legacy behavior (no effort control, no image input, runtime default context).
export const readTeamModelCapabilities = (raw: unknown): TeamModelCapabilityProfile | undefined => {
  if (!isRecord(raw)) return undefined
  // Team publishes the models.dev/OpenCode shape:
  //   reasoning_options: [{ type: 'effort', values: [...] }, { type: 'toggle' }]
  // Only explicit known fields and effort values are consumed.
  const options = Array.isArray(raw.reasoning_options) ? raw.reasoning_options.filter(isRecord) : []
  const effortOption = options.find(
    (option) => option.type === 'effort' && Array.isArray(option.values)
  )
  const toggleOption = options.some((option) => option.type === 'toggle')
  const rawValues = Array.isArray(effortOption?.values) ? effortOption.values : []
  const reasoningValues = [
    ...new Set(
      rawValues.filter(
        (value): value is ModelReasoningEffort =>
          typeof value === 'string' && TEAM_REASONING_EFFORTS.has(value)
      )
    )
  ]
  const modalities =
    isRecord(raw.modalities) && Array.isArray(raw.modalities.input)
      ? raw.modalities.input
          .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
          .map((value) => value.trim().toLowerCase())
      : []
  const limit = isRecord(raw.limit) ? raw.limit : undefined
  const contextWindow = positiveInteger(limit?.context)
  const maxOutputTokens = positiveInteger(limit?.output)
  return {
    ...(reasoningValues.length > 0 ? { reasoningValues: Object.freeze(reasoningValues) } : {}),
    ...(toggleOption ? { reasoningToggle: true } : {}),
    inputModalities: Object.freeze([...new Set(modalities)]),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
  }
}

export const teamModelSummaries = (
  models: readonly TeamBootstrapModel[]
): readonly TeamModelSummary[] =>
  Object.freeze(
    teamAvailableModels(models).map((model) =>
      Object.freeze({
        id: teamModelIdFromBootstrap(model.id),
        name: model.name?.trim() || model.id,
        protocols: Object.freeze([...model.protocols]),
        streaming: model.streaming !== false,
        ...(model.pricing ? { pricing: model.pricing } : {})
      })
    )
  )

// Maps a gateway error body to the token-free message forwarded through the provider bridge. Only
// stable gateway codes are echoed; unknown upstream details fall back to the caller's generic text.
export const mapTeamGatewayError = (
  status: number,
  parsed: unknown
): Readonly<{ code: string; message: string }> | undefined => {
  const record = isRecord(parsed) ? parsed : undefined
  const errorRecord = record && isRecord(record.error) ? record.error : undefined
  const code = typeof errorRecord?.code === 'string' ? errorRecord.code : undefined
  // Upstream credential failures can arrive as 401/403 from the gateway. Keep the Team sign-in
  // fallback for a 401 without an upstream-specific code, but don't mislabel a channel credential.
  if (code === 'authentication_error' || code === 'invalid_api_key') {
    return {
      code,
      message: 'The upstream credential is invalid. Check the team channel configuration.'
    }
  }
  if (status === 401) {
    return { code: 'unauthorized', message: 'Your team sign-in expired. Sign in again.' }
  }
  switch (code) {
    case 'LICENSE_INACTIVE':
      return { code, message: 'Your team license is inactive.' }
    case 'SEAT_REQUIRED':
      return { code, message: 'A team seat is required for this account.' }
    case 'ORG_INACTIVE':
      return { code, message: 'Your team is inactive.' }
    case 'ACCOUNT_DISABLED':
      return { code, message: 'This account is disabled.' }
    case 'MODEL_NOT_ALLOWED':
      return { code, message: 'The team server did not allow this model.' }
    case 'MODEL_PROTOCOL_NOT_SUPPORTED':
      return { code, message: 'This team model does not support the selected protocol.' }
    case 'MODEL_NOT_AVAILABLE':
    case 'MODEL_NOT_CONFIGURED':
      return { code, message: 'This team model is not available right now.' }
    case 'model_not_found':
      return {
        code,
        message:
          'The model has no available upstream channel right now (it may not be published or its channel may be disabled).'
      }
    case 'INSUFFICIENT_POINTS':
      return { code, message: 'Your team has insufficient points.' }
    case 'MEMBER_LIMIT_REACHED':
      return { code, message: 'You have reached your team points allowance for this period.' }
    case 'MODEL_NOT_PRICED':
      return { code, message: 'This team model does not have pricing configured.' }
    case 'insufficient_quota':
      return { code, message: 'The upstream subscription or quota is exhausted.' }
    case 'context_length_exceeded':
      return { code, message: 'The context exceeds the model context window.' }
    case 'UPSTREAM_TOKEN_INVALID':
      return {
        code,
        message:
          'This model key is invalid or out of quota. Ask an admin to top it up, then enable it.'
      }
    case 'RATE_LIMITED':
    case 'UPSTREAM_RATE_LIMITED':
      return { code, message: 'Too many team requests. Try again in a moment.' }
    case 'UPSTREAM_ERROR':
      return {
        code,
        message:
          'The team server could not reach the model provider. Check the team channel status.'
      }
    default:
      return undefined
  }
}
