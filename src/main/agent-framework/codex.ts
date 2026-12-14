import { isOfficialOpenAiResponsesBase } from '../../shared/provider-url-policy'
import { nodeRuntimeEnvironment } from '../node-process-host'
import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio
} from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { SessionModeState } from '@agentclientprotocol/sdk'

import {
  PermissionProfileUnavailableError,
  type PermissionProfileApplication
} from '../acp/permission-profile-controller'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import { augmentedPathEnv } from '../settings/shell-path'
import type { ModelReasoningEffort, OfficialVendorId } from '@aipoch/providers'

import {
  CODEX_ACP_CONFIGURABLE_PROVIDER_ID,
  type AgentFramework,
  type AgentAuthentication,
  type AgentModelCatalogEntry,
  type AgentProviderConfiguration,
  type AgentModelConfig,
  type AgentSpawnInput,
  type ModelConfigContext,
  type ResolvedAgentBackend,
  type SessionSetup,
  type SessionSetupContext
} from './types'
import { isProductionDelegatedWorkFramework } from '../delegation/production-readiness'
import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  isCodexSubscriptionProvider
} from '../../shared/settings-runtime'
import { prepareCodexRuntimeHomeAuthentication } from '../settings/codex-auth'
import { codexStorageDir, codexSubscriptionStorageDir } from '../settings/codex-paths'
import { CODEX_VERSION, spawnCodexWithInstallAdmission } from '../settings/managed-codex'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import { clearSystemProxyEnvironment } from '../settings/system-proxy'
import { createPosixProcessTreeOwnership, trackOwnedPosixProcessTree } from '../process-tree'
import codexNativeModelInstructions from './codex-native-model-instructions.md?raw'
import { modelFacingAppMcpToolName } from './app-mcp-names'
import { createSkillRuntimeAcpServerConfig } from '../skills/runtime-mcp-config'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'

// Native subscriptions have no bridge to bind a Session to an account. Only
// the resolver can attest the app-owned login and its effective replay route.
export const nativeCodexSharingKey = (backend: ResolvedAgentBackend): string | undefined => {
  if (
    backend.framework.id !== 'codex' ||
    backend.providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID ||
    backend.modelRoute !== 'codex-responses' ||
    !backend.restrictedLaunchKey ||
    !backend.codexSubscriptionTransport ||
    !backend.codexHistoryReplayDestination ||
    backend.responsesTransportLease ||
    backend.providerTransportLease ||
    backend.messagesBridgeLease ||
    backend.providerConfiguration ||
    backend.authentication
  )
    return undefined
  return createHash('sha256')
    .update(
      JSON.stringify([
        backend.restrictedLaunchKey,
        backend.codexHistoryReplayDestination,
        backend.codexSubscriptionTransport,
        backend.args,
        backend.env,
        backend.sessionOptions
      ])
    )
    .digest('hex')
}

const CODEX_PROVIDER_ID = 'open-science'
// The bridge needs a bundled classic-tool model to expose function-shaped MCP tools. The native
// 0.166.0 catalog lists gpt-5.5 in classic mode. The bridge sends the selected upstream model ID.
export const CODEX_BRIDGE_MODEL = 'gpt-5.5'
const CODEX_BRIDGE_BUNDLED_CONTEXT_WINDOW = 272_000
const CODEX_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95
const CODEX_AUTO_COMPACT_CONTEXT_WINDOW_PERCENT = 90
const CODEX_NATIVE_MODEL_CATALOG_FILENAME_PREFIX = 'model-catalog-'
const CODEX_BUNDLED_MODEL_IDS_BY_VERSION = {
  // Existing installations keep their verified catalog until the user explicitly updates.
  '0.144.6': [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-5.2',
    'codex-auto-review'
  ],
  [CODEX_VERSION]: [
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-daybreak-blue-latest',
    'gpt-daybreak-red-latest',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-5.5',
    'codex-auto-review'
  ]
} satisfies Record<string, readonly string[]>
const CODEX_MODE_IDS = {
  ask: 'read-only',
  auto: 'agent',
  full: 'agent-full-access'
} as const satisfies Record<PermissionProfileId, string>

// Open-Science owns delegation lifecycle, authority, permission, and evidence. Keep both the stable
// and preview Codex implementations off in every profile so native children cannot bypass that Host
// contract. This must live in CODEX_CONFIG (rather than only custom model metadata), because trusted
// bundled models intentionally do not receive an app-authored model catalog.
const CODEX_DISABLED_NATIVE_FEATURES = Object.freeze({
  // Open-Science owns the Skill projection and MCP surface. Native Codex plugin/app discovery can
  // advertise provider-installed, plugin-qualified Skills that the app runtime cannot load.
  apps: false,
  memories: false,
  multi_agent: false,
  multi_agent_v2: false,
  plugins: false,
  remote_plugin: false,
  // The bounded Skill loader must remain callable without deferred tool discovery.
  code_mode: { direct_only_tool_namespaces: ['mcp__skills'] },
  // Disabling unified_exec alone falls back to shell_command. shell_tool disables both generations
  // so execution stays on the app-owned Notebook bash_execute MCP tool.
  shell_tool: false
})
const CODEX_PLAN_BRIDGE_NAMESPACE = modelFacingAppMcpToolName(
  'codex',
  'open-science-plan',
  'generate_plan',
  true
).slice(0, -'__generate_plan'.length)
const CODEX_CHAT_BRIDGE_FEATURES = Object.freeze({
  ...CODEX_DISABLED_NATIVE_FEATURES,
  // Chat Completions cannot execute Codex's deferred tool_search protocol. Keep the per-Session
  // Plan namespace in each request when that MCP capability is actually registered; the bridge
  // still exposes no Plan tools for Sessions whose request does not contain this namespace.
  code_mode: {
    direct_only_tool_namespaces: [
      'mcp__skills',
      CODEX_PLAN_BRIDGE_NAMESPACE,
      'mcp__open_science_schedule'
    ]
  }
})
const CODEX_DISABLED_NATIVE_MEMORY = Object.freeze({
  generate_memories: false,
  use_memories: false
})

const CODEX_ENV_KEYS = [
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'CODEX_CONFIG',
  'CODEX_HOME',
  'CODEX_PATH',
  'DEFAULT_AUTH_REQUEST',
  'HOME',
  'MODEL_PROVIDER',
  'NO_BROWSER',
  'USERPROFILE'
] as const

type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio & { stdio: 'pipe' }
) => ChildProcessWithoutNullStreams

type CodexFrameworkDeps = {
  execPath?: string
  platform?: NodeJS.Platform
  sourceEnv?: NodeJS.ProcessEnv
  spawnProcess?: SpawnProcess
}

const isolatedCodexHomeEnv = (codexHome: string, platform: NodeJS.Platform): NodeJS.ProcessEnv => ({
  // Codex discovers user-installed Skills under $HOME/.agents/skills in addition to
  // $CODEX_HOME/skills. Point both roots at the app-owned profile so a session cannot inherit the
  // desktop user's Skills. USERPROFILE is the native home source on Windows; HOME is retained there
  // as well for child tools that use the Unix-compatible variable.
  HOME: codexHome,
  ...(platform === 'win32' ? { USERPROFILE: codexHome } : {}),
  CODEX_HOME: codexHome
})

const normalizeResponsesBaseUrl = (
  value: string | undefined,
  options: { appendVersionPath?: boolean } = {}
): string | undefined => {
  const normalized = value
    ?.trim()
    .replace(/\/+$/, '')
    .replace(/\/responses$/i, '')
  if (!normalized) return undefined

  // Codex posts to `{base_url}/responses`. Explicit native/OpenAI bases preserve their published
  // path; a custom provider's baseUrl is a root, so add `/v1` even when that root has a path prefix.
  try {
    const { pathname } = new URL(normalized)
    const appendVersionPath =
      options.appendVersionPath === true ||
      (options.appendVersionPath === undefined && (pathname === '' || pathname === '/'))
    if (appendVersionPath) {
      if (/\/v1$/i.test(pathname)) return normalized
      return `${normalized}/v1`
    }
  } catch {
    // Non-URL inputs pass through unchanged.
  }

  return normalized
}

const resolveResponsesBaseUrl = (provider: {
  responsesBaseUrl?: string
  chatCompletionsBaseUrl?: string
  baseUrl?: string
}): string | undefined => {
  const exactBase = provider.responsesBaseUrl?.trim()
  const chatCompletionsBase = provider.chatCompletionsBaseUrl?.trim()
  const base = exactBase || chatCompletionsBase || provider.baseUrl
  return normalizeResponsesBaseUrl(base, {
    // A custom provider's baseUrl is a root even when it has a path prefix (`/proxy`); only an
    // explicitly projected OpenAI base is already versioned. A native Responses base is exact.
    appendVersionPath: !exactBase && !chatCompletionsBase
  })
}

// Model settings shared by API and subscription sessions, with no provider plumbing.
// The bridge path layers the open-science custom provider on top of this; the codex-isolated path
// uses it on its own so codex-acp can drive the ChatGPT subscription with the user's selected
// model from session start (issue #277).
const buildCodexModelOptions = (input: {
  model?: string
  contextWindow?: number
  reasoningEffort?: ModelReasoningEffort
}): Record<string, unknown> => {
  const contextWindow =
    input.contextWindow && input.contextWindow > 0 ? input.contextWindow : undefined
  return {
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort ? { model_reasoning_effort: input.reasoningEffort } : {}),
    ...(contextWindow
      ? {
          model_context_window: contextWindow,
          // Override stale profile thresholds; Codex clamps this again after its model-window cap.
          model_auto_compact_token_limit: Math.floor(
            (contextWindow * CODEX_AUTO_COMPACT_CONTEXT_WINDOW_PERCENT) / 100
          )
        }
      : {})
  }
}

const codexSandboxWriteConfig = (
  grantedLocalRoots: readonly Pick<GrantedLocalRoot, 'path' | 'access'>[] | undefined
): Record<string, unknown> => {
  const writableRoots = [
    ...new Set(
      (grantedLocalRoots ?? [])
        .filter((root) => root.access === 'rw')
        .map((root) => root.path.trim())
        .filter(Boolean)
    )
  ]
  return writableRoots.length > 0
    ? { sandbox_workspace_write: { writable_roots: writableRoots } }
    : {}
}

const buildCodexConfig = (provider: {
  baseUrl?: string
  preserveBaseUrl?: boolean
  model?: string
  contextWindow?: number
  key?: string
  reasoningEffort?: ModelReasoningEffort
  grantedLocalRoots?: readonly Pick<GrantedLocalRoot, 'path' | 'access'>[]
}): Record<string, unknown> => {
  const baseUrl = normalizeResponsesBaseUrl(provider.baseUrl, {
    appendVersionPath: !provider.preserveBaseUrl
  })
  return {
    ...buildCodexModelOptions(provider),
    // Model metadata can enable native delegation even when both feature flags are off.
    // Codex config::multi_agent_version_override requires agents.enabled=false.
    agents: { enabled: false },
    features: CODEX_DISABLED_NATIVE_FEATURES,
    memories: CODEX_DISABLED_NATIVE_MEMORY,
    ...codexSandboxWriteConfig(provider.grantedLocalRoots),
    model_provider: CODEX_PROVIDER_ID,
    model_providers: {
      [CODEX_PROVIDER_ID]: {
        name: 'Open-Science',
        wire_api: 'responses',
        ...(baseUrl ? { base_url: baseUrl } : {}),
        ...(provider.key ? { requires_openai_auth: true } : {})
      }
    }
  }
}

type CodexNativeModelCatalogInput = {
  model?: string
  vendorId?: OfficialVendorId
  baseUrl?: string
  chatCompletionsBaseUrl?: string
  responsesBaseUrl?: string
  nativeVersion?: string
  contextWindow?: number
  supportsImageInput?: boolean
  reasoningEffort?: ModelReasoningEffort
  reasoningEfforts?: readonly ModelReasoningEffort[]
}

const buildCodexNativeModelCatalogEntry = (provider: CodexNativeModelCatalogInput): unknown => {
  const model = provider.model?.trim()
  // Bundled capabilities are trustworthy only for an exact model/version pair on OpenAI's official
  // backend. A custom provider may represent the real api.openai.com endpoint, so vendor identity
  // alone is insufficient; custom gateways that merely reuse an OpenAI model slug stay conservative.
  const bundledModelIds =
    provider.nativeVersion &&
    Object.hasOwn(CODEX_BUNDLED_MODEL_IDS_BY_VERSION, provider.nativeVersion)
      ? CODEX_BUNDLED_MODEL_IDS_BY_VERSION[
          provider.nativeVersion as keyof typeof CODEX_BUNDLED_MODEL_IDS_BY_VERSION
        ]
      : undefined
  const hasTrustedBundledMetadata =
    (provider.vendorId === 'openai' ||
      isOfficialOpenAiResponsesBase(provider.chatCompletionsBaseUrl ?? provider.baseUrl)) &&
    bundledModelIds?.includes(model ?? '') === true
  if (!model || hasTrustedBundledMetadata) return undefined

  const contextWindow =
    provider.contextWindow && provider.contextWindow > 0 ? provider.contextWindow : 272_000
  const supportedReasoningEfforts = [...new Set(provider.reasoningEfforts ?? [])]
  const defaultReasoningEffort =
    provider.reasoningEffort && supportedReasoningEfforts.includes(provider.reasoningEffort)
      ? provider.reasoningEffort
      : null

  return {
    slug: model,
    display_name: model,
    description: null,
    default_reasoning_level: defaultReasoningEffort,
    supported_reasoning_levels: supportedReasoningEfforts.map((effort) => ({
      effort,
      description: `${effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1)} reasoning effort`
    })),
    shell_type: 'shell_command',
    // codex-acp obtains its session model options from app-server model/list. A hidden-only
    // static catalog produces an empty list and makes session/new fail before the first prompt.
    visibility: 'list',
    supported_in_api: true,
    priority: 99,
    additional_speed_tiers: [],
    service_tiers: [],
    default_service_tier: null,
    availability_nux: null,
    upgrade: null,
    base_instructions: codexNativeModelInstructions,
    // Skill discovery is an app/runtime capability, not an optional upstream Responses tool.
    // Keep Codex's native Skill guidance so materialized mcp-* connector skills remain usable.
    include_skills_usage_instructions: true,
    supports_reasoning_summaries: false,
    default_reasoning_summary: 'none',
    support_verbosity: false,
    default_verbosity: null,
    // Native Responses support does not imply support for OpenAI custom/freeform tools, hosted
    // search, or parallel calls. Advertise only the function-shaped shell tool until the provider
    // registry can express and verify those capabilities explicitly.
    apply_patch_tool_type: null,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_parallel_tool_calls: false,
    supports_image_detail_original: false,
    context_window: contextWindow,
    max_context_window: contextWindow,
    comp_hash: null,
    effective_context_window_percent: CODEX_EFFECTIVE_CONTEXT_WINDOW_PERCENT,
    experimental_supported_tools: [],
    input_modalities: provider.supportsImageInput ? ['text', 'image'] : ['text'],
    supports_search_tool: false,
    use_responses_lite: false,
    auto_review_model_override: null,
    tool_mode: null,
    multi_agent_version: null
  }
}

const buildCodexNativeModelCatalog = (
  provider: CodexNativeModelCatalogInput,
  catalog: readonly AgentModelCatalogEntry[] = []
): Record<string, unknown> | undefined => {
  const activeModel = provider.model?.trim()
  const candidates = new Map<string, CodexNativeModelCatalogInput>()
  for (const entry of catalog) {
    const model = entry.provider.model?.trim()
    if (!model) continue
    candidates.set(model, {
      ...entry.provider,
      nativeVersion: provider.nativeVersion,
      reasoningEffort: entry.reasoningEffort,
      reasoningEfforts: entry.reasoningEfforts
    })
  }
  if (activeModel) {
    const catalogEntry = candidates.get(activeModel)
    candidates.set(activeModel, {
      ...catalogEntry,
      ...provider,
      model: activeModel,
      reasoningEffort: provider.reasoningEffort ?? catalogEntry?.reasoningEffort,
      reasoningEfforts: provider.reasoningEfforts ?? catalogEntry?.reasoningEfforts
    })
  }

  // model_catalog_json replaces Codex's native catalog rather than extending it. Keep the native
  // catalog intact when the active official model already has trusted bundled metadata; an
  // unbundled sibling in the provider catalog should not replace the active model's metadata.
  const activeCatalogEntry = activeModel ? candidates.get(activeModel) : undefined
  if (activeCatalogEntry && buildCodexNativeModelCatalogEntry(activeCatalogEntry) === undefined) {
    return undefined
  }

  const models = [...candidates.values()]
    .map(buildCodexNativeModelCatalogEntry)
    .filter((entry) => entry !== undefined)
  return models.length > 0 ? { models } : undefined
}

const buildSpawnEnvironment = (
  input: AgentSpawnInput,
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => {
  const env = augmentedPathEnv(sourceEnv)

  for (const key of CODEX_ENV_KEYS) delete env[key]
  // A resolved proxy or DIRECT decision is authoritative. A resolver failure uses `inherit` so a
  // working proxy supplied by the process launcher remains available as the fallback.
  if (input.proxyEnvironmentMode === 'replace') {
    clearSystemProxyEnvironment(env)
  }

  return {
    ...env,
    ...input.env,
    // Use the host's ACP approval flow until the session applies its selected profile.
    INITIAL_AGENT_MODE: 'workspace-write',
    // AIR is negotiated for failure reporting. The host does not request model-generated suggestions.
    CODEX_ACP_PROMPT_SUGGESTIONS: 'false',
    ...nodeRuntimeEnvironment()
  }
}

const mapCodexPermissionProfile = (
  profile: PermissionProfileId,
  modes: SessionModeState | null | undefined
): PermissionProfileApplication => {
  const availableModeIds = modes?.availableModes.map((mode) => mode.id) ?? []
  // In ACP 2.6 'agent' selects a model-based reviewer. 'workspace-write' retains
  // the host's conservative review policy. Older adapters only advertised 'agent'.
  const modeId =
    profile === 'auto' && availableModeIds.includes('workspace-write')
      ? 'workspace-write'
      : CODEX_MODE_IDS[profile]
  const available = availableModeIds.includes(modeId)
  const conservativeModeId = CODEX_MODE_IDS.ask
  const conservativeModeAvailable = availableModeIds.includes(conservativeModeId)
  const fullAccessAvailable = availableModeIds.includes(CODEX_MODE_IDS.full)

  // Ask is the safety baseline: without read-only the selected posture cannot be enforced. Full is
  // likewise explicit privilege. Auto may still use the app's conservative review fallback.
  if (
    ((profile === 'ask' || profile === 'full') && !available) ||
    (profile === 'auto' && !available && !conservativeModeAvailable)
  ) {
    throw new PermissionProfileUnavailableError(profile)
  }

  const appliedModeId =
    profile === 'auto' && !available ? conservativeModeId : available ? modeId : undefined

  return {
    modeId: appliedModeId,
    state: {
      selectedProfile: profile,
      effectiveProfile: profile,
      currentModeId: appliedModeId ?? modes?.currentModeId,
      availableModeIds,
      ...(profile === 'auto'
        ? {
            autoReviewStrategy:
              appliedModeId === CODEX_MODE_IDS.auto
                ? ('native' as const)
                : ('conservative' as const)
          }
        : {}),
      fullAccessAvailable,
      ...(!available
        ? { message: `The Codex runtime does not advertise its ${modeId} permission mode.` }
        : {})
    }
  }
}

export const createCodexFramework = ({
  execPath = process.execPath,
  platform = process.platform,
  sourceEnv = process.env,
  spawnProcess = spawn as SpawnProcess
}: CodexFrameworkDeps = {}): AgentFramework => ({
  id: 'codex',
  displayName: 'Codex',
  commandShellDialect: platform === 'win32' ? 'powershell' : 'posix',
  // codex-acp exposes `/compact` as a built-in command backed by `thread/compact/start`. Codex still
  // owns automatic compaction, so no host trigger threshold is declared here.
  contextCompaction: { kind: 'native-command', command: '/compact' },
  supportsSkills: true,
  supportsDelegatedWork: isProductionDelegatedWorkFramework('codex'),
  acceptsStdioMcp: true,
  // codex-acp advertises a thought_level effort option and honors set_config_option on live sessions
  // (verified live: a session accepted effort 'high' over ACP). If a future adapter stops
  // advertising it, the runtime's no-applied-session guard falls back to a reconnect so the baked
  // model_reasoning_effort config takes over.
  supportsLiveEffortChange: true,
  supportedApiTypes: ['responses'],

  spawn(input: AgentSpawnInput): ChildProcessWithoutNullStreams {
    const isJavaScript = /\.[cm]?js$/i.test(input.executablePath)
    const needsShell = platform === 'win32' && /\.(cmd|bat)$/i.test(input.executablePath)
    const command = isJavaScript
      ? execPath
      : needsShell
        ? `"${input.executablePath}"`
        : input.executablePath
    const args = isJavaScript ? [input.executablePath, ...input.args] : input.args
    const ownership = createPosixProcessTreeOwnership(
      buildSpawnEnvironment(input, sourceEnv),
      platform
    )

    const child = spawnCodexWithInstallAdmission(
      [input.executablePath, ...(input.env.CODEX_PATH ? [input.env.CODEX_PATH] : [])],
      () =>
        (input.spawnProcess ?? spawnProcess)(command, args, {
          env: ownership.env,
          stdio: 'pipe',
          // Keep a terminal/dev-runner SIGINT aimed at the Electron application's foreground process
          // group from killing Codex before the app's awaited ACP teardown can mark and reap it. Piped
          // stdio remains referenced (we never unref the child), and the resource owner still performs
          // explicit cross-platform tree teardown. Node's detached process-group behavior is POSIX-only;
          // creating an independent Windows console/process group here would change packaged startup.
          detached: platform !== 'win32',
          windowsHide: true,
          shell: needsShell
        })
    )
    if (platform !== 'win32') trackOwnedPosixProcessTree(child, ownership.token)
    return child
  },

  async prepareDelegatedSpawn(
    backend: ResolvedAgentBackend,
    runtimeHome: string
  ): Promise<AgentSpawnInput> {
    await prepareCodexRuntimeHomeAuthentication({
      sourceHome: backend.env.CODEX_HOME,
      runtimeHome,
      useSubscriptionAuthentication: backend.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID,
      subscriptionTransport: backend.codexSubscriptionTransport
    })
    return {
      executablePath: backend.executablePath,
      args: [...(backend.args ?? [])],
      env: {
        ...backend.env,
        HOME: runtimeHome,
        CODEX_HOME: runtimeHome,
        ...(platform === 'win32' ? { USERPROFILE: runtimeHome } : {})
      },
      proxyEnvironmentMode: backend.proxyEnvironmentMode
    }
  },

  prepareModelConfig(provider, ctx: ModelConfigContext): AgentModelConfig {
    const persistentSystemPrompt =
      ctx.systemPromptAppends?.filter(Boolean).join('\n\n') || undefined
    if (isCodexSubscriptionProvider(provider.type)) {
      // Every Open-Science subscription session uses the same app-owned home. `codex-shared` is
      // accepted only as a legacy Provider discriminator; it must never select the user's global
      // Codex profile at runtime. Seed the model before session creation to avoid the slow late
      // session/set_config_option switch (issue #277).
      const modelOptions = buildCodexModelOptions({
        model: provider.model,
        contextWindow: provider.contextWindow,
        reasoningEffort: ctx.reasoningEffort
      })
      const codexConfig = {
        ...modelOptions,
        ...(ctx.skillDiscovery
          ? {
              skills: {
                include_instructions: false
              }
            }
          : {}),
        // Model metadata can enable native delegation even when both feature flags are off.
        // Codex config::multi_agent_version_override requires agents.enabled=false.
        agents: { enabled: false },
        features: CODEX_DISABLED_NATIVE_FEATURES,
        memories: CODEX_DISABLED_NATIVE_MEMORY,
        ...codexSandboxWriteConfig(ctx.grantedLocalRoots),
        ...(persistentSystemPrompt ? { developer_instructions: persistentSystemPrompt } : {})
      }
      const codexConfigJson =
        Object.keys(codexConfig).length > 0 ? JSON.stringify(codexConfig) : undefined
      const codexHome = codexSubscriptionStorageDir(ctx.storageRoot)
      return {
        env: {
          ...isolatedCodexHomeEnv(codexHome, platform),
          ...(codexConfigJson ? { CODEX_CONFIG: codexConfigJson } : {})
        },
        ...(persistentSystemPrompt ? { persistentSystemPrompt } : {})
      }
    }

    const bridge = ctx.responsesConnection
    const useChatBridge =
      bridge !== undefined &&
      bridge.kind !== 'responses-compatibility' &&
      !(provider.apiEndpoints?.includes('responses') ?? false)
    const useNativeCompatibility =
      bridge?.kind === 'responses-compatibility' &&
      (provider.apiEndpoints?.includes('responses') ?? false)
    const useLocalResponsesEndpoint = useChatBridge || useNativeCompatibility
    const codexModel = useChatBridge ? CODEX_BRIDGE_MODEL : provider.model
    // A dual-endpoint vendor keeps its Anthropic route in `baseUrl` and its OpenAI Chat base in
    // `chatCompletionsBaseUrl`. Native Responses may use a separate base, so prefer that when supplied.
    // The Chat bridge and the protocol-preserving native compatibility endpoint both expose a local
    // Responses URL.
    const responsesBaseUrl = useLocalResponsesEndpoint
      ? bridge.baseUrl
      : resolveResponsesBaseUrl(provider)
    const authentication: AgentAuthentication | undefined =
      provider.key && !useLocalResponsesEndpoint
        ? {
            methodId: 'api-key',
            _meta: { 'api-key': { apiKey: provider.key } }
          }
        : undefined

    const codexHome = codexStorageDir(ctx.storageRoot)
    // The classic tool model caps the native context at 272k even when model_context_window
    // requests more. A larger upstream window needs its own immutable catalog entry.
    const modelCatalog = useChatBridge
      ? provider.contextWindow && provider.contextWindow > CODEX_BRIDGE_BUNDLED_CONTEXT_WINDOW
        ? buildCodexNativeModelCatalog({
            model: CODEX_BRIDGE_MODEL,
            contextWindow: provider.contextWindow,
            supportsImageInput: provider.supportsImageInput,
            reasoningEffort: ctx.reasoningEffort,
            reasoningEfforts: ctx.reasoningEfforts
          })
        : undefined
      : buildCodexNativeModelCatalog(
          {
            ...provider,
            nativeVersion: ctx.nativeVersion,
            reasoningEffort: ctx.reasoningEffort,
            reasoningEfforts: ctx.reasoningEfforts
          },
          ctx.providerModelCatalog
        )
    const modelCatalogContent = modelCatalog
      ? `${JSON.stringify(modelCatalog, null, 2)}\n`
      : undefined
    // Multiple Codex sessions share this app-owned home. A content-addressed filename keeps each
    // process pinned to immutable metadata even when different native models start concurrently.
    const modelCatalogPath = modelCatalogContent
      ? join(
          codexHome,
          `${CODEX_NATIVE_MODEL_CATALOG_FILENAME_PREFIX}${createHash('sha256').update(modelCatalogContent).digest('hex')}.json`
        )
      : undefined
    const codexConfig = {
      ...buildCodexConfig({
        ...provider,
        model: codexModel,
        contextWindow: provider.contextWindow,
        baseUrl: responsesBaseUrl,
        preserveBaseUrl: Boolean(provider.responsesBaseUrl?.trim()) && !useLocalResponsesEndpoint,
        key: useLocalResponsesEndpoint ? undefined : provider.key,
        reasoningEffort: ctx.reasoningEffort,
        grantedLocalRoots: ctx.grantedLocalRoots
      }),
      ...(useChatBridge ? { features: CODEX_CHAT_BRIDGE_FEATURES } : {}),
      ...(ctx.skillDiscovery
        ? {
            skills: {
              include_instructions: false
            }
          }
        : {}),
      ...(modelCatalogPath ? { model_catalog_json: modelCatalogPath } : {}),
      ...(persistentSystemPrompt ? { developer_instructions: persistentSystemPrompt } : {})
    }
    return {
      env: {
        ...isolatedCodexHomeEnv(codexHome, platform),
        CODEX_CONFIG: JSON.stringify(codexConfig),
        MODEL_PROVIDER: CODEX_PROVIDER_ID,
        NO_BROWSER: '1'
      },
      configFiles: [
        {
          path: join(codexStorageDir(ctx.storageRoot), 'config.toml'),
          content: 'cli_auth_credentials_store = "ephemeral"\nthread_unload_delay_secs = 0\n',
          mode: 0o600
        },
        ...(modelCatalogPath && modelCatalogContent
          ? [
              {
                path: modelCatalogPath,
                content: modelCatalogContent,
                mode: 0o600,
                contentAddressed: true
              }
            ]
          : [])
      ],
      ...(authentication ? { authentication } : {}),
      ...(useLocalResponsesEndpoint
        ? {
            providerConfiguration: {
              providerId: CODEX_ACP_CONFIGURABLE_PROVIDER_ID,
              apiType: 'openai',
              baseUrl: bridge.baseUrl,
              headers: { authorization: `Bearer ${bridge.token}` }
            } satisfies AgentProviderConfiguration
          }
        : {}),
      ...(useChatBridge ? { sessionModel: CODEX_BRIDGE_MODEL } : {}),
      ...(persistentSystemPrompt ? { persistentSystemPrompt } : {})
    }
  },

  buildSessionSetup(ctx: SessionSetupContext): SessionSetup {
    const runtime = ctx.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
      | {
          command?: string
          entryPath?: string
          root?: string
          skillsDirectory?: string
          allowedNames?: string[]
        }
      | undefined
    const loaderAvailable =
      ctx.skillRuntimeScope !== undefined &&
      (ctx.skillRuntimeScope === 'all' || ctx.skillRuntimeScope.length > 0) &&
      typeof runtime?.command === 'string' &&
      typeof runtime.entryPath === 'string' &&
      typeof runtime.root === 'string' &&
      typeof runtime.skillsDirectory === 'string'
    const skillGuidance = loaderAvailable
      ? 'Use Skill documents already loaded in this turn. For another Skill, call `mcp__skills__load_skill` with its exact available name. Do not read Skill directories through Notebook Shell or REPL, use `host.skills` for Connector discovery, or guess Connector methods. If loading fails, stop the dependent work and report the missing Skill; do not retry through another runtime.'
      : undefined
    // Production backends pass no stable appends here because developer_instructions owns them.
    // Keep the fallback for injected/legacy backends and ephemeral reviewer sessions.
    const promptPrefix = [
      ...ctx.systemPromptAppends,
      skillGuidance,
      ...(ctx.turnPromptReminders ?? [])
    ]
      .filter(Boolean)
      .join('\n\n')
    return {
      ...(loaderAvailable
        ? {
            mcpServers: [
              createSkillRuntimeAcpServerConfig({
                command: runtime!.command!,
                entryPath: runtime!.entryPath!,
                root: runtime!.root!,
                skillsDirectory: runtime!.skillsDirectory!,
                ...(ctx.skillRuntimeScope !== 'all' ? { allowedNames: ctx.skillRuntimeScope } : {})
              })
            ]
          }
        : {}),
      ...(promptPrefix ? { promptPrefix } : {})
    }
  },

  mapPermissionProfile: mapCodexPermissionProfile
})

export const codexFramework = createCodexFramework()

export {
  buildCodexConfig,
  codexStorageDir,
  codexSubscriptionStorageDir,
  isOfficialOpenAiResponsesBase,
  mapCodexPermissionProfile,
  normalizeResponsesBaseUrl,
  resolveResponsesBaseUrl
}
