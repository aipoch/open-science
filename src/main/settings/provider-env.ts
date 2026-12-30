import type { ProviderRequestPolicy } from '@aipoch/providers/transport'
import type { CodeBuddyAuthMode, CodeBuddySite } from '../../shared/codebuddy-subscription'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  getOfficialVendor,
  type CloudflareGateway,
  type ModelProtocol,
  type ModelReasoningEffort,
  type OfficialVendorId,
  type CustomReasoningEffortTransport
} from '@aipoch/providers'

import type {
  CodexSubscriptionAuthMode,
  CodexSubscriptionTransport,
  ProviderType
} from '../../shared/settings'
import { normalizeMessagesRootUrl } from '@aipoch/providers/protocol'

// Resolves an active provider into the environment overrides that the ACP agent (and the claude
// binary it spawns) read. Pure and free of Electron so the branch matrix stays unit-testable.

// A provider resolved for spawning: the plaintext key is already decrypted by the caller.
export type ResolvedProvider = {
  type: ProviderType
  // Framework-local provider id used only for a generation's pre-registered transport routes.
  // It is derived from the persisted provider/model identity and never contains a credential.
  agentProviderId?: string
  codeBuddyAuthMode?: CodeBuddyAuthMode
  codeBuddySite?: CodeBuddySite
  codexAuthMode?: CodexSubscriptionAuthMode
  codexTransport?: CodexSubscriptionTransport
  codexAutoUseHttps?: boolean
  // Retained for official providers even though they use the custom credential path at runtime.
  // Transport adapters need this stable identity because `none` has vendor-specific wire semantics.
  vendorId?: OfficialVendorId
  requestPolicy?: ProviderRequestPolicy
  cloudflareMode?: CloudflareGateway['mode']
  // Anthropic /v1/messages base (also the sole base for a custom provider). Claude always uses this.
  baseUrl?: string
  // Exact Team deployment address; host-owned credential resolution must match this address.
  teamServerUrl?: string
  // Distinct OpenAI /v1/chat/completions base for a dual-endpoint vendor (e.g. DeepSeek). Used only
  // when the chosen endpoint is chat-completions; falls back to baseUrl when absent.
  chatCompletionsBaseUrl?: string
  // Native Responses API base when it differs from the OpenAI chat base (e.g. DeepSeek). Used only
  // when the chosen endpoint is responses; falls back to chatCompletionsBaseUrl and then baseUrl.
  responsesBaseUrl?: string
  model?: string
  modelAllowsAnonymousAccess?: boolean
  // False only when the selected Team model explicitly does not support streaming. Absent means the
  // provider's model is assumed streaming-capable.
  streaming?: boolean
  // Model token limits. Context is the shared request/response budget; input/output are independent
  // provider-reported caps and remain absent when unknown.
  contextWindow?: number
  maxInputTokens?: number
  maxOutputTokens?: number
  key?: string
  // Which chat APIs the endpoint speaks; opencode uses this to pick anthropic vs openai-compatible.
  // Absent ⇒ ['messages'].
  apiEndpoints?: readonly ModelProtocol[]
  // Whether the active model accepts image input. opencode strips image parts for a custom/registered
  // model whose config does not declare vision, so this is surfaced into its per-model capabilities.
  supportsImageInput?: boolean
  // Effective effort values for model-specific wire overrides.
  reasoningEfforts?: readonly ModelReasoningEffort[]
  // Explicit only for user-defined gateways; official providers use vendorId for transport mapping.
  reasoningEffortTransport?: CustomReasoningEffortTransport
  /** Main-owned runtime capability granted by the shared Agent & Notebook network rule. */
  allowInsecureHttp?: boolean
}

// A context window is not a model's output limit; leave unlisted models to their runtime.
export const resolveProviderOutputLimit = (
  provider: Pick<ResolvedProvider, 'vendorId' | 'model' | 'maxOutputTokens'>
): number | undefined => {
  // MiniMax publishes a capability ceiling. Keep the request default unless explicitly limited.
  if (provider.vendorId === 'minimax') return provider.maxOutputTokens
  const published = provider.vendorId
    ? getOfficialVendor(provider.vendorId)?.models.find((entry) => entry.id === provider.model)
        ?.maxOutputTokens
    : undefined
  const configured = provider.maxOutputTokens
  return published === undefined || configured === undefined
    ? (configured ?? published)
    : Math.min(configured, published)
}

export type ProviderEnvOptions = {
  // App storage root; isolated and API-key providers run under one app-owned CLAUDE_CONFIG_DIR.
  storageRoot: string
  // Absolute path to the detected claude executable.
  claudeExecutablePath: string
  // Shared Claude profile directory. Defaults to ~/.claude; injectable so callers can provision and
  // spawn against exactly the same directory without touching the real user profile in tests.
  userClaudeConfigDir?: string
}

// The app-owned config directory used by isolated subscriptions and API-key providers. Stable across
// those provider switches so Claude keeps one session store and one managed asset set.
const getAppClaudeConfigDir = (storageRoot: string): string => join(storageRoot, 'claude')

// The user's default ~/.claude directory, used by claude-shared to satisfy the CLAUDE_CONFIG_DIR
// guard in agent-process.ts while still reading credentials from the standard location.
const getUserClaudeConfigDir = (): string => join(homedir(), '.claude')

// Builds spawn env overrides for one provider. A provider supplies credentials (endpoint / token /
// model) plus an explicit config directory. Empty/omitted fields are not set so callers can merge this
// over process.env without erasing unrelated variables. claude-shared uses the user's normal profile,
// while every other provider uses the app-owned directory.
const buildProviderEnv = (
  provider: ResolvedProvider,
  { storageRoot, claudeExecutablePath, userClaudeConfigDir }: ProviderEnvOptions
): Record<string, string> => {
  const env: Record<string, string> = {
    CLAUDE_CODE_EXECUTABLE: claudeExecutablePath
  }

  // agent-process.ts throws if CLAUDE_CONFIG_DIR is absent — it refuses to start outside a known
  // config dir to prevent silent credential leaks. For claude-shared we satisfy the guard with the
  // user's real ~/.claude, so the spawned agent reads the shared credentials already stored there.
  if (provider.type === 'claude-shared') {
    env.CLAUDE_CONFIG_DIR = userClaudeConfigDir ?? getUserClaudeConfigDir()
  } else {
    env.CLAUDE_CONFIG_DIR = getAppClaudeConfigDir(storageRoot)
  }

  if (provider.model) env.ANTHROPIC_MODEL = provider.model

  if (provider.vendorId === 'apodex') {
    // Apodex requires a stable Claude Code prompt prefix for effective caching and serves only its
    // own Mini model for Claude's background title/summary requests.
    env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0'
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'apodex-1.1-mini'
    env.ANTHROPIC_SMALL_FAST_MODEL = 'apodex-1.1-mini'
  }

  if (provider.type === 'custom') {
    // The base URL is normalized so a user-supplied trailing `/v1` isn't doubled by the client's own
    // `/v1/messages` suffix (which would 404). Custom gateways authenticate with a bearer token.
    if (provider.baseUrl) {
      const baseUrl = normalizeMessagesRootUrl(provider.baseUrl)

      if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl
    }

    if (provider.key) env.ANTHROPIC_AUTH_TOKEN = provider.key
  } else if (provider.type === 'claude-isolated') {
    // claude-isolated: a long-lived OAuth token (from `claude setup-token`) injected as the bearer
    // Claude Code reads under an explicit CLAUDE_CONFIG_DIR. The token is portable across config
    // dirs and platforms, so isolation comes from the app-owned config dir + this one env var — no
    // ~/.claude touch, no OS credential store.
    if (provider.key) env.CLAUDE_CODE_OAUTH_TOKEN = provider.key
  }
  // claude-shared: no explicit token injection; the ~/.claude profile (managed by `claude auth
  // login`) holds the credentials. Claude Code reads them from there.

  return env
}

export { buildProviderEnv, getAppClaudeConfigDir, getUserClaudeConfigDir }
