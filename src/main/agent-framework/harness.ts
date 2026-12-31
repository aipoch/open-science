import {
  getVendorModelReasoningCapability,
  resolvePromptCachePlacement,
  type ModelProtocol,
  type ModelReasoningEffort
} from '@aipoch/providers'
import {
  resolveChatReasoningTransport,
  resolveCompactionReasoningEffort,
  resolveMessagesReasoningTransport,
  resolveResponsesReasoningTransport
} from '@aipoch/providers/protocol'
import { MODEL_REASONING_EFFORTS } from '../../shared/model-preference-contract'
import { resolveProviderOutputLimit, type ResolvedProvider } from '../settings/provider-env'
import { isTeamProvider, preferredEndpoint } from '../../shared/settings-runtime'
import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { runtimeMetadataIfConfigured } from '../runtime-metadata'
import { resolveBootstrapConfigRoot } from '../storage/config-root'
import {
  DEFAULT_MODE_ID,
  resolvePermissionProfileApplication
} from '../acp/permission-profile-controller'
import { nodeRuntimeEnvironment } from '../node-process-host'
import { isProductionDelegatedWorkFramework } from '../delegation/production-readiness'
import {
  createSkillRuntimeAcpServerConfig,
  type SkillRuntimeMcpServerConfig
} from '../skills/runtime-mcp-config'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'
import {
  HARNESS_ACP_ARG,
  HARNESS_AUTH_METHOD,
  HARNESS_INSTRUCTIONS,
  HARNESS_OTLP_ENV_FILE,
  HARNESS_OTLP_SWITCHES,
  HARNESS_OTLP_TRACES_ENDPOINT,
  HARNESS_OTLP_TRACES_HEADERS_FILE,
  HARNESS_TOOL_LESS,
  harnessConfigSchema
} from '../harness-acp/config'
import type { AgentFramework } from './types'

function traceEnvFile(executablePath: string): string | undefined {
  try {
    const runtime = runtimeMetadataIfConfigured()
    return runtime?.packaged
      ? join(resolveBootstrapConfigRoot(runtime.homePath, true), '.env')
      : resolve(dirname(executablePath), '../..', '.env')
  } catch {
    return undefined
  }
}

function reasoningParameters(
  protocol: ModelProtocol,
  provider: ResolvedProvider,
  effort: ModelReasoningEffort | undefined,
  supportedEfforts?: readonly ModelReasoningEffort[]
): Record<string, unknown> {
  if (!effort) return {}
  const { vendorId, model, reasoningEffortTransport } = provider
  if (protocol === 'responses')
    return resolveResponsesReasoningTransport(vendorId, model, effort, supportedEfforts)
  if (protocol === 'messages') {
    const { thinking, outputConfig } = resolveMessagesReasoningTransport(
      vendorId,
      model,
      effort,
      reasoningEffortTransport,
      supportedEfforts
    )
    return {
      ...(thinking && { thinking }),
      ...(outputConfig && { output_config: outputConfig })
    }
  }
  const { reasoningEffort, thinking, reasoning } = resolveChatReasoningTransport(
    vendorId,
    model,
    effort,
    reasoningEffortTransport,
    supportedEfforts
  )
  return {
    ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
    ...(thinking && { thinking }),
    ...(reasoning && { reasoning })
  }
}

export const harnessFramework: AgentFramework<'open-science-agent'> = {
  id: 'open-science-agent',
  displayName: 'Open-Science Agent',
  commandShellDialect: 'posix',
  contextCompaction: { kind: 'framework-managed' },
  supportsSkills: true,
  supportsDelegatedWork: isProductionDelegatedWorkFramework('open-science-agent'),
  prepareDelegatedSpawn: async (backend, runtimeHome) => ({
    executablePath: backend.executablePath,
    args: [HARNESS_ACP_ARG, join(runtimeHome, 'open-science-agent', 'sessions')],
    env: {}
  }),
  acceptsStdioMcp: false,
  acceptsReviewerMcpSocket: true,
  supportsLiveEffortChange: false,
  supportedApiTypes: ['responses', 'messages', 'chat-completions'],
  spawn(input) {
    if (
      !isAbsolute(input.executablePath) ||
      input.args.length !== 2 ||
      input.args[0] !== HARNESS_ACP_ARG ||
      !isAbsolute(input.args[1])
    )
      throw new Error('Invalid built-in Agent launch configuration')
    return (input.spawnProcess ?? spawn)(process.execPath, [input.executablePath, ...input.args], {
      stdio: 'pipe',
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        ...nodeRuntimeEnvironment(),
        [HARNESS_OTLP_ENV_FILE]: traceEnvFile(input.executablePath),
        [HARNESS_OTLP_TRACES_ENDPOINT]: process.env[HARNESS_OTLP_TRACES_ENDPOINT],
        [HARNESS_OTLP_TRACES_HEADERS_FILE]: process.env[HARNESS_OTLP_TRACES_HEADERS_FILE],
        ...Object.fromEntries(HARNESS_OTLP_SWITCHES.map((name) => [name, process.env[name]])),
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
      }
    })
  },
  prepareModelConfig(provider, context) {
    const connection = context.responsesConnection
    if (!connection || !provider.model || !isAbsolute(context.storageRoot))
      throw new Error('Built-in Agent requires a host-owned model connection')
    const contextWindow = provider.contextWindow ?? 32_768
    const protocol =
      preferredEndpoint(
        provider.apiEndpoints ?? ['responses'],
        harnessFramework.supportedApiTypes
      ) ?? 'responses'
    const baseParameters = {
      ...(protocol === 'responses' && { store: false }),
      ...(protocol === 'chat-completions' &&
        /(?:^|\/)minimax-/i.test(provider.model) && { reasoning_split: true })
    }
    const { reasoningEfforts } = context
    const lowestEffort = MODEL_REASONING_EFFORTS.find((effort) =>
      reasoningEfforts?.includes(effort)
    )
    const compactionEffort = resolveCompactionReasoningEffort({
      protocol,
      vendorId: provider.vendorId,
      model: provider.model,
      lowestEffort,
      catalogCapability:
        provider.vendorId && getVendorModelReasoningCapability(provider.vendorId, provider.model)
    })
    const compactionReasoning = reasoningParameters(
      protocol,
      provider,
      compactionEffort,
      reasoningEfforts
    )
    const config = harnessConfigSchema.parse({
      protocol,
      promptCachePlacement: resolvePromptCachePlacement(
        provider.vendorId,
        protocol,
        provider.model
      ),
      endpoint: `${connection.baseUrl}/v1/${protocol === 'chat-completions' ? 'chat/completions' : protocol}`,
      token: connection.token,
      model: provider.model,
      modelIdentity: provider.agentProviderId,
      ...(isTeamProvider(provider.type) ? { teamUsage: true } : {}),
      ...(provider.vendorId === 'minimax'
        ? {
            inputCapabilities: {
              images: provider.supportsImageInput === true,
              files: false,
              audio: false,
              video: provider.model === 'MiniMax-M4' || /^MiniMax-M3(?:$|[.-])/.test(provider.model)
            }
          }
        : { inputCapabilities: { images: provider.supportsImageInput === true } }),
      ...(['opencode', 'opencode-go'].includes(provider.vendorId ?? '')
        ? { sessionHeader: 'x-opencode-session' }
        : {}),
      contextWindow,
      maxOutputTokens:
        protocol === 'messages' ? resolveProviderOutputLimit(provider) : provider.maxOutputTokens,
      parameters: {
        ...baseParameters,
        ...reasoningParameters(protocol, provider, context.reasoningEffort, reasoningEfforts)
      },
      ...(Object.keys(compactionReasoning).length > 0 && {
        compactionParameters: { ...baseParameters, ...compactionReasoning }
      })
    })
    return {
      env: {},
      args: [HARNESS_ACP_ARG, join(context.storageRoot, 'open-science-agent', 'sessions')],
      authentication: { methodId: HARNESS_AUTH_METHOD, _meta: { 'open-science-agent': config } },
      sessionModel: provider.model
    }
  },
  buildSessionSetup(context) {
    const instructions = context.systemPromptAppends.filter(Boolean).join('\n\n')
    const runtime = context.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
      SkillRuntimeMcpServerConfig | undefined
    const scope = context.skillRuntimeScope
    return {
      ...(runtime && scope !== undefined && (scope === 'all' || scope.length > 0)
        ? {
            mcpServers: [
              createSkillRuntimeAcpServerConfig({
                ...runtime,
                ...(scope !== 'all' ? { allowedNames: scope } : {})
              })
            ]
          }
        : {}),
      meta: {
        [HARNESS_INSTRUCTIONS]: instructions,
        ...(context.toolLess ? { [HARNESS_TOOL_LESS]: true } : {})
      },
      persistentSystemPrompt: instructions,
      ...(context.turnPromptReminders?.length
        ? { promptPrefix: context.turnPromptReminders.join('\n\n') }
        : {})
    }
  },
  mapPermissionProfile: (profile, modes) => {
    const application = resolvePermissionProfileApplication(profile, modes, {
      brokerEnforcesFullAccess: true
    })
    // The built-in host owns approvals. Its single default mode has no transition to perform.
    if (
      modes?.currentModeId === DEFAULT_MODE_ID &&
      modes.availableModes.length === 1 &&
      modes.availableModes[0].id === DEFAULT_MODE_ID
    )
      return { state: application.state }
    return application
  }
}
