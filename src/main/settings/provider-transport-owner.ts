import { harnessFramework } from '../agent-framework/harness'
import { randomBytes, randomUUID } from 'node:crypto'
import { isLoopbackProviderBaseUrl } from '@aipoch/providers/transport'
import {
  isCodexSubscriptionProvider,
  isTeamProvider,
  preferredEndpoint
} from '../../shared/settings-runtime'
import {
  TEAM_PROVIDER_TYPE,
  TEAM_USAGE_SESSION_HEADER,
  isTeamDeploymentUrl,
  TeamApiError,
  teamModelWireId,
  mapTeamGatewayError
} from '../../shared/team'
import { TeamTurnReceipts, teamUsageDeploymentKey } from './team-turn-receipts'
import type {
  ProviderFailureObservation,
  ProviderFailureObserver
} from './provider-failure-observation'

import {
  configuredProviderConnectionKind,
  usesVendorMessagesApiKeyHeader,
  type ModelProtocol,
  type ModelReasoningEffort
} from '@aipoch/providers'
import { resolveProviderOutputLimit, type ResolvedProvider } from './provider-env'
import { providerNetworkAuthority } from '../../shared/provider-network-authorization'

import {
  CLAUDE_ACP_CONFIGURABLE_PROVIDER_ID,
  type AgentModelCatalogEntry,
  type AgentProviderConfiguration,
  type ResolvedAgentBackend
} from '../agent-framework/types'
import { resolveResponsesBaseUrl } from '../agent-framework/codex'
import { opencodeTransportProviderId } from '../agent-framework/opencode-transport-provider'
import { piModelId } from '../agent-framework/pi'
import { netFetchStandard } from '../network-fetch'
import { MessagesBridge, type MessagesBridgeTarget } from './messages-bridge'
import type { BackendRoutePlan } from './backend-route-planner'
import {
  normalizeMessagesRootUrl,
  resolveMessagesReasoningTransport,
  resolveChatCompletionsUrl,
  resolveChatCompletionsBaseUrl,
  resolveMessagesUrl,
  bufferChatCompletionsToolNames,
  type ResponsesNamespacedTool
} from '@aipoch/providers/protocol'
import {
  ChatCompletionsCompatibilityBridge,
  type ChatCompletionsCompatibilityTarget
} from './chat-completions-compatibility'
import { adaptCodeBuddyChatCompletionsRequest } from './codebuddy-chat-request-adapter'
import {
  createCodeBuddySkillSelectorTransport,
  type ProviderResponsesToChatCompletionsBridgePort
} from './codebuddy-skill-selector-transport'
import {
  NativeResponsesCompatibilityProxy,
  type NativeResponsesCompatibilityTarget
} from './native-responses-compatibility'
import {
  ProtocolForwardingBridge,
  type ProtocolForwardingBridgeTarget
} from './protocol-forwarding-bridge'
import type { ProviderRuntimeTarget } from './provider-accounts'
import type { CodexHarnessConnection } from './codex-harness-auth'
import type { ResponsesReasoningReplayStore } from './responses-reasoning-replay-store'

import {
  ResponsesToChatCompletionsBridge,
  type ResponsesToChatCompletionsBridgeOptions
} from './responses-to-chat-completions-bridge'
import type {
  ResponsesConnection,
  ResponsesToChatCompletionsBridgeTarget
} from './responses-transport-contract'
import { loopbackProxyBypassEnvironment } from './system-proxy'
import { claudeCodeLoopbackEnv, createXaiOAuthProviderBridge } from './xai-oauth-provider-bridge'
import { sanitizeXaiResponsesRequest } from '@aipoch/providers/protocol'
type MessagesBridgePort = Pick<MessagesBridge, 'start' | 'close' | 'setTarget' | 'clearErrorReplay'>
type ProtocolForwardingBridgePort = Pick<
  ProtocolForwardingBridge,
  'start' | 'close' | 'setTarget' | 'clearErrorReplay'
>
type ChatCompletionsCompatibilityBridgePort = Pick<
  ChatCompletionsCompatibilityBridge,
  'start' | 'close'
>
type CreateXaiOAuthProviderBridge = typeof createXaiOAuthProviderBridge
// Lets one Pi generation serve several protocol bridges under its single ACP API key.
type LoopbackCredentialOptions = Readonly<{ token?: string }>

const codeBuddyCompatibilityEndpoint = (
  provider: ProviderRuntimeTarget['provider'],
  wire: ChatCompletionsCompatibilityTarget['wire']
): string => {
  if (wire === 'responses') {
    const baseUrl = resolveResponsesBaseUrl(provider)
    if (!baseUrl) throw new Error('The CodeBuddy Responses provider target is incomplete.')
    return `${baseUrl}/responses`
  }
  const baseUrl = normalizeMessagesRootUrl(provider.baseUrl ?? '')
  if (!baseUrl) throw new Error('The CodeBuddy Messages provider target is incomplete.')
  return `${baseUrl}/v1/messages`
}

type ResponsesToChatCompletionsBridgeEntry = {
  bridge: ProviderResponsesToChatCompletionsBridgePort
  connection: Promise<ResponsesConnection>
}

type NativeResponsesProxyPort = Pick<
  NativeResponsesCompatibilityProxy,
  | 'start'
  | 'close'
  | 'selectSkills'
  | 'registerReviewerSession'
  | 'unregisterReviewerSession'
  | 'registerToolLessSession'
  | 'unregisterToolLessSession'
  | 'registerHostMessageSession'
  | 'unregisterHostMessageSession'
  | 'setModelTarget'
  | 'setTarget'
>

type NativeResponsesProxyTarget = NativeResponsesCompatibilityTarget & {
  reviewerScope: { namespacedTools: ResponsesNamespacedTool[] }
}

type NativeResponsesCompatibilityEntry = {
  proxy: NativeResponsesProxyPort
  connection: Promise<ResponsesConnection>
}

type LeasedResponsesConnection = ResponsesConnection & {
  lease: NonNullable<ResolvedAgentBackend['responsesTransportLease']>
  providerTransportLease?: NonNullable<ResolvedAgentBackend['providerTransportLease']>
}

type ProviderTransportRequest = Readonly<{
  emptyOutputRecovery?: MessagesBridgeTarget['emptyOutputRecovery']
  activeTarget: ProviderRuntimeTarget
  plan: BackendRoutePlan
}>

// The Messages encoder accepts 'none' even for unknown gateways. Require the effective
// official model to advertise it independently, and verify the encoder really disables thinking.
const canDisableThinking = ({ activeTarget, plan }: ProviderTransportRequest): boolean => {
  const { transport } = plan
  if (transport.kind !== 'claude-anthropic') return false
  const target = transport.targets.find(({ id }) => id === transport.initialTargetId)
  const { vendorId } = activeTarget.provider
  return (
    !!target &&
    target.runtimeTarget?.providerId === activeTarget.providerId &&
    target.model === (activeTarget.effectiveModel ?? activeTarget.provider.model) &&
    activeTarget.providerType === 'official' &&
    !!vendorId &&
    !configuredProviderConnectionKind(vendorId) &&
    activeTarget.apiEndpoints.includes('messages') &&
    plan.supportedReasoningEfforts?.includes('none') === true &&
    resolveMessagesReasoningTransport(vendorId, target.model, 'none').thinking?.type === 'disabled'
  )
}

type ProviderTransportGeneration = Readonly<{
  provider?: ProviderRuntimeTarget['provider']
  providerModelCatalog?: readonly AgentModelCatalogEntry[]
  responsesConnection?: LeasedResponsesConnection
  piModelBridge?: Readonly<{ token: string }>
  environment?: Record<string, string>
  providerConfiguration?: AgentProviderConfiguration
  messagesBridgeLease?: NonNullable<ResolvedAgentBackend['messagesBridgeLease']>
  providerTransportLease?: NonNullable<ResolvedAgentBackend['providerTransportLease']>
  release: () => Promise<void>
}>

type ProviderTransportOwnerOptions = {
  reasoningReplayStore?: () => ResponsesReasoningReplayStore
  onProviderFailure?: (
    target: ProviderRuntimeTarget,
    failure: ProviderFailureObservation
  ) => Promise<void>
  getXaiOAuthAccessToken?: (forceRefresh?: boolean) => Promise<string>
  isProviderHttpAllowed?: (url: string) => Promise<boolean>
  getTeamAccessToken?: (forceRefresh?: boolean, expectedServerUrl?: string) => Promise<string>
  bindCodexHarnessConnection?: BindCodexHarnessConnection
  createResponsesToChatCompletionsBridge?: (
    target: ResponsesToChatCompletionsBridgeTarget,
    options?: ResponsesToChatCompletionsBridgeOptions
  ) => ProviderResponsesToChatCompletionsBridgePort
  createNativeResponsesProxy?: (target: NativeResponsesProxyTarget) => NativeResponsesProxyPort
  createMessagesBridge?: (
    targets: readonly MessagesBridgeTarget[],
    initialTargetId: string,
    options?: LoopbackCredentialOptions
  ) => MessagesBridgePort
  createProtocolForwardingBridge?: (
    targets: readonly ProtocolForwardingBridgeTarget[],
    initialTargetId: string,
    options?: LoopbackCredentialOptions
  ) => ProtocolForwardingBridgePort
  createChatCompletionsCompatibilityBridge?: (
    target: ChatCompletionsCompatibilityTarget
  ) => ChatCompletionsCompatibilityBridgePort
  createXaiOAuthProviderBridge?: CreateXaiOAuthProviderBridge
  nextGenerationId?: () => string
}

/** Main owns authentication and binds each lease to its current account generation. */
type BindCodexHarnessConnection = (
  target: ProviderRuntimeTarget
) => (signal: AbortSignal) => Promise<CodexHarnessConnection>

const codexHarnessEndpoint = (value: string): string => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Invalid Codex harness endpoint.')
  }
  if (
    url.username ||
    url.password ||
    value.includes('?') ||
    value.includes('#') ||
    (url.href !== 'https://chatgpt.com/backend-api/codex/responses' &&
      !(isLoopbackProviderBaseUrl(url.href) && url.pathname.endsWith('/responses')))
  )
    throw new Error('Invalid Codex harness endpoint.')
  return url.href
}

const validateCodexHarnessConnection = (connection: CodexHarnessConnection): string => {
  if (
    !connection.accessToken.trim() ||
    !connection.accountId.trim() ||
    /[\r\n]/.test(connection.accessToken + connection.accountId)
  )
    throw new Error('Invalid Codex harness authentication.')
  return codexHarnessEndpoint(connection.endpoint)
}

export type HarnessProviderLease = Readonly<{
  route: Readonly<{
    id: string
    providerId: string
    configRevision: number
    model: string
    protocol: 'chat-completions' | 'responses' | 'messages'
  }>
  connection: Readonly<{ baseUrl: string; token: string }>
  beginTeamTurn?: NonNullable<ResolvedAgentBackend['providerTransportLease']>['beginTeamTurn']
  release: () => Promise<void>
}>

class ProviderTransportOwner {
  private readonly reasoningReplayStore?: () => ResponsesReasoningReplayStore
  private readonly onProviderFailure: ProviderTransportOwnerOptions['onProviderFailure']
  private readonly createResponsesToChatCompletionsBridge: (
    target: ResponsesToChatCompletionsBridgeTarget,
    options?: ResponsesToChatCompletionsBridgeOptions
  ) => ProviderResponsesToChatCompletionsBridgePort
  private readonly createNativeResponsesProxy: (
    target: NativeResponsesProxyTarget
  ) => NativeResponsesProxyPort
  private readonly createMessagesBridge: (
    targets: readonly MessagesBridgeTarget[],
    initialTargetId: string,
    options?: LoopbackCredentialOptions
  ) => MessagesBridgePort
  private readonly createProtocolForwardingBridge: (
    targets: readonly ProtocolForwardingBridgeTarget[],
    initialTargetId: string,
    options?: LoopbackCredentialOptions
  ) => ProtocolForwardingBridgePort
  private readonly createChatCompletionsCompatibilityBridge: (
    target: ChatCompletionsCompatibilityTarget
  ) => ChatCompletionsCompatibilityBridgePort
  private readonly createXaiOAuthProviderBridge: CreateXaiOAuthProviderBridge
  private readonly nextGenerationId: () => string
  private readonly isProviderHttpAllowed: ProviderTransportOwnerOptions['isProviderHttpAllowed']
  private readonly getXaiOAuthAccessToken?: (forceRefresh?: boolean) => Promise<string>
  private readonly getTeamAccessToken?: (
    forceRefresh?: boolean,
    expectedServerUrl?: string
  ) => Promise<string>
  private readonly bindCodexHarnessConnection?: BindCodexHarnessConnection
  private readonly responsesToChatCompletionsBridges = new Map<
    string,
    ResponsesToChatCompletionsBridgeEntry
  >()
  private readonly nativeResponsesCompatibilityProxies = new Map<
    string,
    NativeResponsesCompatibilityEntry
  >()

  private providerHttpAccess(provider: ResolvedProvider): Readonly<{
    allowInsecureHttp?: true
    isInsecureHttpAllowed?: (url: string) => Promise<boolean>
  }> {
    if (providerNetworkAuthority(provider.baseUrl ?? '')?.protocol !== 'http') return {}
    return {
      ...(provider.allowInsecureHttp ? { allowInsecureHttp: true as const } : {}),
      ...(this.isProviderHttpAllowed ? { isInsecureHttpAllowed: this.isProviderHttpAllowed } : {})
    }
  }

  constructor(options: ProviderTransportOwnerOptions = {}) {
    this.reasoningReplayStore = options.reasoningReplayStore
    this.onProviderFailure = options.onProviderFailure
    this.createResponsesToChatCompletionsBridge =
      options.createResponsesToChatCompletionsBridge ??
      ((target, bridgeOptions) =>
        new ResponsesToChatCompletionsBridge(target, netFetchStandard, bridgeOptions))
    this.createNativeResponsesProxy =
      options.createNativeResponsesProxy ??
      ((target) => new NativeResponsesCompatibilityProxy(target, netFetchStandard))
    this.createMessagesBridge =
      options.createMessagesBridge ??
      ((targets, initialTargetId, bridgeOptions) =>
        new MessagesBridge(targets, initialTargetId, netFetchStandard, undefined, bridgeOptions))
    this.createProtocolForwardingBridge =
      options.createProtocolForwardingBridge ??
      ((targets, initialTargetId, bridgeOptions) =>
        new ProtocolForwardingBridge(targets, initialTargetId, netFetchStandard, bridgeOptions))
    this.createChatCompletionsCompatibilityBridge =
      options.createChatCompletionsCompatibilityBridge ??
      ((target) => new ChatCompletionsCompatibilityBridge(target, netFetchStandard))
    this.createXaiOAuthProviderBridge =
      options.createXaiOAuthProviderBridge ?? createXaiOAuthProviderBridge
    this.nextGenerationId = options.nextGenerationId ?? randomUUID
    this.isProviderHttpAllowed = options.isProviderHttpAllowed
    this.getXaiOAuthAccessToken = options.getXaiOAuthAccessToken
    this.getTeamAccessToken = options.getTeamAccessToken
    this.bindCodexHarnessConnection = options.bindCodexHarnessConnection
  }

  private async createCodexHarnessBridge(
    target: ProviderRuntimeTarget,
    id: string,
    model: string,
    signal: AbortSignal
  ): Promise<ProtocolForwardingBridgePort> {
    if (!this.bindCodexHarnessConnection)
      throw new Error('Codex subscription authentication is unavailable.')
    const resolve = this.bindCodexHarnessConnection(target)
    const endpoint = validateCodexHarnessConnection(await resolve(signal))
    signal.throwIfAborted()
    return this.createProtocolForwardingBridge(
      [
        {
          id,
          model,
          wire: 'responses',
          endpoint,
          resolveConnection: async (requestSignal) => {
            const connection = await resolve(requestSignal)
            requestSignal.throwIfAborted()
            return {
              endpoint: validateCodexHarnessConnection(connection),
              key: connection.accessToken,
              headers: { 'ChatGPT-Account-Id': connection.accountId }
            }
          },
          adaptRequest: (request) => {
            const adapted = { ...request }
            delete adapted.max_output_tokens
            return adapted
          }
        }
      ],
      id
    )
  }

  // The signal covers acquisition; the host owns release after active requests settle.
  async acquireHarness(
    target: ProviderRuntimeTarget,
    signal: AbortSignal
  ): Promise<HarnessProviderLease> {
    signal.throwIfAborted()
    const snapshot = structuredClone(target)
    const { provider, providerId, configRevision } = snapshot
    const model = snapshot.effectiveModel ?? provider.model
    const usesXaiOAuth = snapshot.providerType === 'xai-subscription'
    const usesTeam = isTeamProvider(snapshot.providerType)
    const usesCodexOAuth = isCodexSubscriptionProvider(snapshot.providerType)
    const wire = preferredEndpoint(snapshot.apiEndpoints, harnessFramework.supportedApiTypes)
    if (
      ![
        'custom',
        'official',
        'xai-subscription',
        TEAM_PROVIDER_TYPE,
        'codex-isolated',
        'codex-shared'
      ].includes(snapshot.providerType) ||
      ![
        'custom',
        'official',
        'xai-subscription',
        TEAM_PROVIDER_TYPE,
        'codex-isolated',
        'codex-shared'
      ].includes(provider.type) ||
      usesXaiOAuth !== (provider.type === 'xai-subscription') ||
      usesTeam !== isTeamProvider(provider.type) ||
      usesCodexOAuth !== isCodexSubscriptionProvider(provider.type) ||
      snapshot.disconnectedAt !== undefined ||
      !providerId.trim() ||
      configRevision === undefined ||
      !Number.isSafeInteger(configRevision) ||
      configRevision < 0 ||
      !model?.trim() ||
      !wire ||
      (usesCodexOAuth && wire !== 'responses')
    ) {
      throw new Error('Harness requires a connected, versioned provider target.')
    }
    const endpoint =
      usesXaiOAuth || usesCodexOAuth
        ? undefined
        : wire === 'chat-completions'
          ? resolveChatCompletionsUrl(provider)
          : wire === 'responses'
            ? `${resolveResponsesBaseUrl(provider)}/responses`
            : resolveMessagesUrl(provider.baseUrl ?? '')
    if (!usesXaiOAuth && !usesCodexOAuth) {
      if (!endpoint) throw new Error('Harness provider endpoint is unavailable.')
      const url = new URL(endpoint)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error(
          'Harness provider endpoint must be an HTTP URL without embedded credentials.'
        )
    }
    const route = Object.freeze({
      id: this.nextGenerationId(),
      providerId,
      configRevision,
      model,
      protocol: wire
    })
    const teamTurnReceipts = usesTeam ? new TeamTurnReceipts() : undefined
    const bridge = usesCodexOAuth
      ? await this.createCodexHarnessBridge(snapshot, route.id, model, signal)
      : usesXaiOAuth
        ? this.createXaiOAuthProviderBridge(
            [{ id: route.id, model }],
            route.id,
            wire,
            this.getXaiOAuthAccessToken
          )
        : usesTeam
          ? this.createProtocolForwardingBridge(
              [
                this.teamForwardingTarget(route.id, wire, endpoint!, snapshot, {
                  captureTeamReceipt: teamTurnReceipts?.forHeaders(TEAM_USAGE_SESSION_HEADER)
                })
              ],
              route.id
            )
          : wire === 'messages'
            ? this.createMessagesBridge(
                [
                  {
                    ...this.healthObservation(snapshot),
                    id: route.id,
                    ...this.providerHttpAccess(provider),
                    baseUrl: normalizeMessagesRootUrl(provider.baseUrl ?? ''),
                    key: provider.key,
                    ...(provider.requestPolicy && { requestPolicy: provider.requestPolicy }),
                    model,
                    useApiKeyHeader:
                      provider.vendorId === 'anthropic' ||
                      (!!provider.vendorId && usesVendorMessagesApiKeyHeader(provider.vendorId))
                  }
                ],
                route.id
              )
            : this.createProtocolForwardingBridge(
                [
                  {
                    ...this.healthObservation(snapshot),
                    id: route.id,
                    ...this.providerHttpAccess(provider),
                    wire,
                    endpoint: endpoint!,
                    key: provider.key,
                    ...(provider.requestPolicy && { requestPolicy: provider.requestPolicy }),
                    model
                  }
                ],
                route.id
              )
    let releasePromise: Promise<void> | undefined
    const release = (): Promise<void> =>
      (releasePromise ??= Promise.resolve().then(() => bridge.close()))
    try {
      const connection = await bridge.start()
      signal.throwIfAborted()
      return Object.freeze({
        route,
        connection: Object.freeze({
          baseUrl: connection.baseUrl,
          token: connection.token
        }),
        beginTeamTurn: teamTurnReceipts?.begin,
        release
      })
    } catch (error) {
      try {
        await release()
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Harness transport acquisition and cleanup failed.'
        )
      }
      throw error
    }
  }

  async acquire(input: ProviderTransportRequest): Promise<ProviderTransportGeneration> {
    // A disposable runtime resolves settings again on each attempt. Never silently replay
    // the original request if the target or its capability changed after observation.
    const recovery =
      input.emptyOutputRecovery && canDisableThinking(input) ? input.emptyOutputRecovery : undefined
    if (
      input.emptyOutputRecovery?.mode === 'disable-thinking' &&
      (!recovery ||
        input.plan.transport.kind !== 'claude-anthropic' ||
        input.plan.transport.initialTargetId !== input.emptyOutputRecovery.targetId)
    ) {
      throw new Error('The selected model is no longer available for research film recovery.')
    }
    if (input.plan.transport.kind === 'pi') {
      return this.startPiTransport(input)
    }
    if (input.plan.modelRoute === 'codebuddy-openai') {
      return this.startCodeBuddyTransport(input)
    }
    if (input.plan.transport.kind === 'claude-anthropic') {
      return this.startClaudeTransport({ ...input, emptyOutputRecovery: recovery })
    }
    if (
      input.plan.transport.kind === 'opencode-openai' ||
      input.plan.transport.kind === 'opencode-anthropic'
    ) {
      return this.startOpenCodeTransport(input)
    }
    if (input.plan.transport.kind === 'codex-native-responses') {
      return this.startNativeCodexTransport(input)
    }
    if (input.plan.transport.kind === 'codex-responses-compatibility') {
      const responsesConnection = await this.startNativeResponsesCompatibility(input)
      return Object.freeze({
        responsesConnection,
        environment: loopbackProxyBypassEnvironment(process.env),
        ...(responsesConnection.providerTransportLease
          ? { providerTransportLease: responsesConnection.providerTransportLease }
          : {}),
        release: responsesConnection.lease.release
      })
    }
    if (input.plan.transport.kind !== 'codex-chat')
      return Object.freeze({ release: async () => undefined })
    const responsesConnection = await this.startResponsesToChatCompletionsBridge(input)
    return Object.freeze({
      responsesConnection,
      environment: loopbackProxyBypassEnvironment(process.env),
      ...(responsesConnection.providerTransportLease
        ? { providerTransportLease: responsesConnection.providerTransportLease }
        : {}),
      release: responsesConnection.lease.release
    })
  }

  private healthObservation(target: ProviderRuntimeTarget): {
    onProviderFailure?: ProviderFailureObserver
  } {
    const observe = this.onProviderFailure
    if (
      !observe ||
      target.configRevision === undefined ||
      !['custom', 'official'].includes(target.providerType)
    )
      return {}
    return { onProviderFailure: (failure) => observe(target, failure) }
  }

  private async startPiTransport(
    input: ProviderTransportRequest
  ): Promise<ProviderTransportGeneration> {
    const transport = input.plan.transport
    if (transport.kind !== 'pi') throw new Error('Pi provider transport is unavailable.')
    const teamTurnReceipts = transport.targets.some(({ oauth }) => oauth === 'team')
      ? new TeamTurnReceipts()
      : undefined
    // Every bridge accepts the one key Pi receives over ACP authentication.
    const token = randomBytes(24).toString('hex')
    const bridges: Array<
      MessagesBridgePort | ProtocolForwardingBridgePort | ReturnType<CreateXaiOAuthProviderBridge>
    > = []
    const targetIds = new Set<string>()
    const catalog: AgentModelCatalogEntry[] = []
    let activeProvider: ProviderRuntimeTarget['provider'] | undefined
    try {
      for (const planned of transport.targets) {
        const candidate = planned.target
        const model = candidate.effectiveModel ?? candidate.provider.model
        if (!model) continue
        const credentials = {
          ...(candidate.provider.key ? { key: candidate.provider.key } : {}),
          ...(candidate.provider.requestPolicy && {
            requestPolicy: candidate.provider.requestPolicy
          })
        }
        const bridge =
          planned.oauth === 'xai'
            ? this.createXaiOAuthProviderBridge(
                [{ id: planned.id, model }],
                planned.id,
                planned.wire,
                this.getXaiOAuthAccessToken,
                { token }
              )
            : planned.oauth === 'team'
              ? this.createProtocolForwardingBridge(
                  [
                    this.teamForwardingTarget(
                      planned.id,
                      planned.wire,
                      planned.endpoint!,
                      candidate,
                      { captureTeamReceipt: teamTurnReceipts?.forHeaders('x-session-id') }
                    )
                  ],
                  planned.id,
                  { token }
                )
              : planned.wire === 'messages'
                ? this.createMessagesBridge(
                    [
                      {
                        ...this.healthObservation(candidate),
                        id: planned.id,
                        ...this.providerHttpAccess(candidate.provider),
                        baseUrl: planned.endpoint!,
                        ...credentials,
                        model,
                        ...(candidate.provider.vendorId &&
                        usesVendorMessagesApiKeyHeader(candidate.provider.vendorId)
                          ? { useApiKeyHeader: true }
                          : {})
                      }
                    ],
                    planned.id,
                    { token }
                  )
                : this.createProtocolForwardingBridge(
                    [
                      {
                        ...this.healthObservation(candidate),
                        id: planned.id,
                        ...this.providerHttpAccess(candidate.provider),
                        wire: planned.wire,
                        endpoint: planned.endpoint!,
                        ...credentials,
                        model
                      }
                    ],
                    planned.id,
                    { token }
                  )
        bridges.push(bridge)
        const connection = await bridge.start()
        const localProvider = Object.freeze({
          ...candidate.provider,
          agentProviderId: piModelId(candidate.providerId, model),
          baseUrl: connection.baseUrl,
          requestPolicy: undefined,
          chatCompletionsBaseUrl: undefined,
          responsesBaseUrl: undefined,
          model,
          key: token,
          apiEndpoints: [planned.wire] as const
        })
        catalog.push(
          Object.freeze({
            provider: localProvider,
            ...(planned.reasoningEffort ? { reasoningEffort: planned.reasoningEffort } : {}),
            ...(planned.reasoningEfforts ? { reasoningEfforts: planned.reasoningEfforts } : {})
          })
        )
        targetIds.add(planned.id)
        if (planned.id === transport.initialTargetId) activeProvider = localProvider
      }
      if (!activeProvider) throw new Error('The active Pi model was not registered.')
      let released = false
      const release = async (): Promise<void> => {
        if (released) return
        released = true
        await Promise.all(bridges.map((bridge) => bridge.close()))
      }
      return Object.freeze({
        provider: activeProvider,
        providerModelCatalog: Object.freeze(catalog),
        piModelBridge: Object.freeze({ token }),
        environment: loopbackProxyBypassEnvironment(process.env),
        providerTransportLease: {
          // Pi selects among catalog models itself; each target keeps its own bridge.
          setTarget: (targetId: string) => !released && targetIds.has(targetId),
          beginTeamTurn: teamTurnReceipts?.begin,
          release
        },
        release
      })
    } catch (error) {
      await Promise.all(bridges.map((bridge) => bridge.close().catch(() => undefined)))
      throw error
    }
  }

  private async startCodeBuddyTransport(
    input: ProviderTransportRequest
  ): Promise<ProviderTransportGeneration> {
    const provider = input.activeTarget.provider
    const model = input.activeTarget.effectiveModel ?? provider.model
    if (!model) throw new Error('The CodeBuddy provider target is incomplete.')
    const targetId = JSON.stringify(['codebuddy', input.activeTarget.providerId, model])
    const transport = input.plan.transport
    const usesXaiOAuth = provider.type === 'xai-subscription'
    const usesTeam = isTeamProvider(provider.type)
    const teamTurnReceipts = usesTeam ? new TeamTurnReceipts() : undefined
    const maxOutputTokens =
      transport.kind === 'codebuddy-provider-compatibility' && transport.wire === 'messages'
        ? resolveProviderOutputLimit({ ...provider, model })
        : undefined
    const bridge: ChatCompletionsCompatibilityBridgePort =
      transport.kind === 'codebuddy-provider-compatibility'
        ? this.createChatCompletionsCompatibilityBridge({
            ...this.healthObservation(input.activeTarget),
            wire: transport.wire,
            ...this.providerHttpAccess(provider),
            endpoint: codeBuddyCompatibilityEndpoint(provider, transport.wire),
            ...(provider.requestPolicy && { requestPolicy: provider.requestPolicy }),
            ...(provider.key ? { key: provider.key } : {}),
            model,
            ...(transport.wire === 'messages' && maxOutputTokens !== undefined
              ? { maxOutputTokens }
              : {}),
            adaptRequest: adaptCodeBuddyChatCompletionsRequest
          })
        : usesXaiOAuth
          ? this.createXaiOAuthProviderBridge(
              [{ id: targetId, model }],
              targetId,
              'chat-completions',
              this.getXaiOAuthAccessToken,
              { adaptChatCompletionsRequest: adaptCodeBuddyChatCompletionsRequest }
            )
          : usesTeam
            ? (() => {
                const endpoint = resolveChatCompletionsUrl(provider)
                if (!endpoint) throw new Error('The CodeBuddy provider target is incomplete.')
                return this.createProtocolForwardingBridge(
                  [
                    this.teamForwardingTarget(
                      targetId,
                      'chat-completions',
                      endpoint,
                      input.activeTarget,
                      {
                        adaptRequest: adaptCodeBuddyChatCompletionsRequest,
                        captureTeamReceipt: teamTurnReceipts?.captureOnlyActive
                      }
                    )
                  ],
                  targetId
                )
              })()
            : (() => {
                const endpoint = resolveChatCompletionsUrl(provider)
                if (!endpoint) throw new Error('The CodeBuddy provider target is incomplete.')
                return this.createProtocolForwardingBridge(
                  [
                    {
                      ...this.healthObservation(input.activeTarget),
                      ...this.providerHttpAccess(provider),
                      id: targetId,
                      wire: 'chat-completions',
                      endpoint,
                      ...(provider.key ? { key: provider.key } : {}),
                      ...(provider.requestPolicy && { requestPolicy: provider.requestPolicy }),
                      model,
                      adaptRequest: adaptCodeBuddyChatCompletionsRequest
                    }
                  ],
                  targetId
                )
              })()
    let selector: ReturnType<typeof createCodeBuddySkillSelectorTransport> | undefined =
      transport.kind === 'codebuddy-provider-compatibility' || usesXaiOAuth || usesTeam
        ? undefined
        : createCodeBuddySkillSelectorTransport({
            activeTarget: input.activeTarget,
            ...(input.plan.sessionEffort ? { reasoningEffort: input.plan.sessionEffort } : {}),
            createSelector: (target, options) =>
              this.createResponsesToChatCompletionsBridge(
                { ...target, ...this.providerHttpAccess(provider) },
                options
              )
          })
    try {
      const connection = await bridge.start()
      const routedProvider = Object.freeze({
        ...provider,
        baseUrl: connection.baseUrl,
        requestPolicy: undefined,
        chatCompletionsBaseUrl: `${connection.baseUrl}/v1`,
        model,
        key: connection.token,
        apiEndpoints: ['chat-completions'] as const
      })
      selector ??= createCodeBuddySkillSelectorTransport({
        activeTarget: {
          ...input.activeTarget,
          provider: routedProvider,
          apiEndpoints: ['chat-completions']
        },
        ...(input.plan.sessionEffort ? { reasoningEffort: input.plan.sessionEffort } : {}),
        createSelector: this.createResponsesToChatCompletionsBridge
      })
      let released = false
      const release = async (): Promise<void> => {
        if (released) return
        released = true
        await Promise.all([bridge.close(), selector?.release()])
      }
      const selectSkills = selector.providerTransportLease?.selectSkills
      return Object.freeze({
        provider: routedProvider,
        environment: loopbackProxyBypassEnvironment(process.env),
        providerTransportLease: {
          setTarget: () => false,
          beginTeamTurn: teamTurnReceipts?.begin,
          ...(selectSkills ? { selectSkills } : {}),
          release
        },
        release
      })
    } catch (error) {
      await Promise.all([
        bridge.close().catch(() => undefined),
        selector?.release().catch(() => undefined)
      ])
      throw error
    }
  }

  private async startNativeCodexTransport(
    input: ProviderTransportRequest
  ): Promise<ProviderTransportGeneration> {
    const transport = input.plan.transport
    if (transport.kind !== 'codex-native-responses') {
      throw new Error('Native Codex provider transport is unavailable.')
    }
    const teamTurnReceipts = transport.targets.some(({ target }) =>
      isTeamProvider(target.provider.type)
    )
      ? new TeamTurnReceipts()
      : undefined
    const targets = transport.targets.map((planned): ProtocolForwardingBridgeTarget => {
      const candidate = planned.target
      const model = candidate.effectiveModel ?? candidate.provider.model
      const baseUrl = resolveResponsesBaseUrl(candidate.provider)
      if (!model || !baseUrl) throw new Error('The native Responses provider target is incomplete.')
      if (isTeamProvider(candidate.provider.type)) {
        return Object.freeze(
          this.teamForwardingTarget(planned.id, 'responses', `${baseUrl}/responses`, candidate, {
            captureTeamReceipt: teamTurnReceipts?.forHeaders('thread-id', 'session-id')
          })
        )
      }
      return Object.freeze({
        ...this.healthObservation(candidate),
        id: planned.id,
        ...this.providerHttpAccess(candidate.provider),
        wire: 'responses',
        endpoint: `${baseUrl}/responses`,
        ...(candidate.provider.key ? { key: candidate.provider.key } : {}),
        model
      })
    })
    const activeModel = input.activeTarget.effectiveModel ?? input.activeTarget.provider.model
    if (!activeModel) throw new Error('The active native Responses model is unavailable.')
    const initialTargetId = transport.initialTargetId
    if (!initialTargetId) throw new Error('The active native Responses model is unavailable.')
    const bridge = this.createProtocolForwardingBridge(targets, initialTargetId)
    try {
      const connection = await bridge.start()
      let released = false
      const release = async (): Promise<void> => {
        if (released) return
        released = true
        await bridge.close()
      }
      return Object.freeze({
        provider: Object.freeze({
          ...input.activeTarget.provider,
          baseUrl: connection.baseUrl,
          requestPolicy: undefined,
          chatCompletionsBaseUrl: `${connection.baseUrl}/v1`,
          responsesBaseUrl: `${connection.baseUrl}/v1`,
          model: activeModel,
          key: connection.token,
          apiEndpoints: ['responses'] as const
        }),
        environment: loopbackProxyBypassEnvironment(process.env),
        providerTransportLease: {
          setTarget: (targetId: string) => bridge.setTarget(targetId),
          beginTeamTurn: teamTurnReceipts?.begin,
          release
        },
        release
      })
    } catch (error) {
      await bridge.close().catch(() => undefined)
      throw error
    }
  }

  private async startOpenCodeTransport(
    input: ProviderTransportRequest
  ): Promise<ProviderTransportGeneration> {
    const transport = input.plan.transport
    if (transport.kind !== 'opencode-openai' && transport.kind !== 'opencode-anthropic') {
      throw new Error('OpenCode provider transport is unavailable.')
    }
    const bridges: Array<MessagesBridgePort | ProtocolForwardingBridgePort> = []
    const teamTurnReceipts = transport.targets.some(({ target }) =>
      isTeamProvider(target.provider.type)
    )
      ? new TeamTurnReceipts()
      : undefined
    const targetIds = new Set<string>()
    const catalog: AgentModelCatalogEntry[] = []
    let activeProvider: ProviderRuntimeTarget['provider'] | undefined
    let activeTargetId: string | undefined
    try {
      for (const planned of transport.targets) {
        const candidate = planned.target
        const model = candidate.effectiveModel ?? candidate.provider.model
        if (!model) continue
        const targetId = planned.id
        const bridge =
          candidate.provider.type === 'xai-subscription'
            ? this.createXaiOAuthProviderBridge(
                [{ id: targetId, model }],
                targetId,
                'chat-completions',
                this.getXaiOAuthAccessToken
              )
            : isTeamProvider(candidate.provider.type)
              ? (() => {
                  const wire =
                    transport.kind === 'opencode-openai' ? 'chat-completions' : 'messages'
                  const endpoint =
                    wire === 'chat-completions'
                      ? resolveChatCompletionsUrl(candidate.provider)
                      : resolveMessagesUrl(candidate.provider.baseUrl ?? '')
                  if (!endpoint) throw new Error('The OpenCode team target is incomplete.')
                  return this.createProtocolForwardingBridge(
                    [
                      this.teamForwardingTarget(targetId, wire, endpoint, candidate, {
                        captureTeamReceipt: teamTurnReceipts?.forHeaders(TEAM_USAGE_SESSION_HEADER),
                        ...(this.healthObservation(candidate) ?? {}),
                        ...(wire === 'chat-completions'
                          ? { adaptStream: bufferChatCompletionsToolNames }
                          : {})
                      })
                    ],
                    targetId
                  )
                })()
              : transport.kind === 'opencode-openai'
                ? this.createProtocolForwardingBridge(
                    [
                      {
                        ...this.healthObservation(candidate),
                        id: targetId,
                        ...this.providerHttpAccess(candidate.provider),
                        wire: 'chat-completions',
                        endpoint: resolveChatCompletionsUrl(candidate.provider)!,
                        adaptStream: bufferChatCompletionsToolNames,
                        ...(candidate.provider.key ? { key: candidate.provider.key } : {}),
                        ...(candidate.provider.requestPolicy && {
                          requestPolicy: candidate.provider.requestPolicy
                        }),
                        model
                      }
                    ],
                    targetId
                  )
                : this.createMessagesBridge(
                    [
                      {
                        ...this.healthObservation(candidate),
                        id: targetId,
                        ...this.providerHttpAccess(candidate.provider),
                        baseUrl: normalizeMessagesRootUrl(candidate.provider.baseUrl ?? ''),
                        ...(candidate.provider.key ? { key: candidate.provider.key } : {}),
                        ...(candidate.provider.requestPolicy && {
                          requestPolicy: candidate.provider.requestPolicy
                        }),
                        model,
                        ...(candidate.provider.vendorId &&
                        usesVendorMessagesApiKeyHeader(candidate.provider.vendorId)
                          ? { useApiKeyHeader: true }
                          : {})
                      }
                    ],
                    targetId
                  )
        bridges.push(bridge)
        const connection = await bridge.start()
        const apiEndpoints = [
          transport.kind === 'opencode-openai'
            ? ('chat-completions' as const)
            : ('messages' as const)
        ]
        const localProvider = Object.freeze({
          ...candidate.provider,
          agentProviderId: opencodeTransportProviderId(candidate.providerId, model),
          baseUrl: connection.baseUrl,
          requestPolicy: undefined,
          ...(transport.kind === 'opencode-openai'
            ? { chatCompletionsBaseUrl: `${connection.baseUrl}/v1` }
            : { chatCompletionsBaseUrl: undefined }),
          model,
          key: connection.token,
          apiEndpoints
        })
        catalog.push(
          Object.freeze({
            provider: localProvider,
            ...(planned.reasoningEffort ? { reasoningEffort: planned.reasoningEffort } : {}),
            ...(planned.reasoningEfforts ? { reasoningEfforts: planned.reasoningEfforts } : {})
          })
        )
        targetIds.add(targetId)
        if (
          candidate.providerId === input.activeTarget.providerId &&
          model === (input.activeTarget.effectiveModel ?? input.activeTarget.provider.model)
        ) {
          activeProvider = localProvider
          activeTargetId = targetId
        }
      }
      if (!activeProvider)
        throw new Error('The active OpenCode transport target was not registered.')
      let released = false
      const release = async (): Promise<void> => {
        if (released) return
        released = true
        await Promise.all(bridges.map((bridge) => bridge.close()))
      }
      return Object.freeze({
        provider: activeProvider,
        providerModelCatalog: Object.freeze(catalog),
        environment: loopbackProxyBypassEnvironment(process.env),
        providerTransportLease: {
          beginTeamTurn: teamTurnReceipts?.begin,
          setTarget: (targetId: string) => {
            if (!targetIds.has(targetId)) return false
            if (activeTargetId !== targetId) {
              activeTargetId = targetId
              for (const bridge of bridges) bridge.clearErrorReplay()
            }
            return true
          },
          release
        },
        release
      })
    } catch (error) {
      await Promise.all(bridges.map((bridge) => bridge.close().catch(() => undefined)))
      throw error
    }
  }

  // The one place that binds a Team request to its institution: validate the deployment boundary,
  // translate the namespaced model id, and resolve a fresh host-owned credential per request.
  private prepareTeamRequest(
    target: ProviderRuntimeTarget,
    endpoint: string
  ): Readonly<{
    endpoint: string
    model: string
    serverUrl: string
    resolveCredential: (forceRefresh?: boolean) => Promise<string>
  }> {
    const { effectiveModel, provider } = target
    const { teamServerUrl } = provider
    if (teamServerUrl && !isTeamDeploymentUrl(teamServerUrl, endpoint)) {
      throw new Error('The team gateway endpoint left the configured deployment.')
    }
    // Projection has already decoded provider.model. Only effectiveModel is namespaced.
    const model = effectiveModel === undefined ? provider.model : teamModelWireId(effectiveModel)
    if (!model) throw new Error('The team gateway model is missing.')
    const expectedServerUrl = teamServerUrl ?? new URL(endpoint).origin
    return Object.freeze({
      endpoint,
      model,
      serverUrl: expectedServerUrl,
      resolveCredential: (forceRefresh?: boolean) =>
        this.requireTeamAccessToken(forceRefresh, expectedServerUrl)
    })
  }

  private teamForwardingTarget(
    id: string,
    wire: ModelProtocol,
    endpoint: string,
    target: ProviderRuntimeTarget,
    extra: Partial<ProtocolForwardingBridgeTarget> = {}
  ): ProtocolForwardingBridgeTarget {
    const prepared = this.prepareTeamRequest(target, endpoint)
    return Object.freeze({
      id,
      wire,
      endpoint: prepared.endpoint,
      model: prepared.model,
      teamUsageDeploymentKey: teamUsageDeploymentKey(prepared.serverUrl),
      resolveConnection: async (_signal, forceRefresh) => ({
        endpoint: prepared.endpoint,
        key: await prepared.resolveCredential(forceRefresh)
      }),
      refreshOnUnauthorized: true,
      terminalUpstreamStatuses: [401, 502, 503],
      mapConnectionError: (error) =>
        error instanceof TeamApiError && error.code === 'unauthorized'
          ? {
              status: 401,
              code: 'unauthorized',
              message: 'Your team sign-in expired. Sign in again.'
            }
          : undefined,
      mapUpstreamError: mapTeamGatewayError,
      privateCredentialsErrorMessage: 'The team request failed.',
      ...extra
    })
  }

  private async requireTeamAccessToken(
    forceRefresh?: boolean,
    expectedServerUrl?: string
  ): Promise<string> {
    if (!this.getTeamAccessToken) throw new Error('team sign-in is unavailable.')
    return this.getTeamAccessToken(forceRefresh, expectedServerUrl)
  }

  private async startClaudeTransport(
    input: ProviderTransportRequest
  ): Promise<ProviderTransportGeneration> {
    const transport = input.plan.transport
    if (transport.kind !== 'claude-anthropic') {
      throw new Error('Claude Anthropic transport is unavailable.')
    }
    const teamTurnReceipts = isTeamProvider(input.activeTarget.provider.type)
      ? new TeamTurnReceipts()
      : undefined
    const bridge =
      input.activeTarget.provider.type === 'xai-subscription'
        ? this.createXaiOAuthProviderBridge(
            transport.targets.map(({ id, model }) => ({ id, model })),
            transport.initialTargetId,
            'messages',
            this.getXaiOAuthAccessToken
          )
        : isTeamProvider(input.activeTarget.provider.type)
          ? this.createProtocolForwardingBridge(
              transport.targets.map(({ id, runtimeTarget }) => {
                const baseUrl = runtimeTarget?.provider.baseUrl
                if (!runtimeTarget || !baseUrl)
                  throw new Error('The Claude team target is incomplete.')
                return this.teamForwardingTarget(
                  id,
                  'messages',
                  resolveMessagesUrl(baseUrl),
                  runtimeTarget,
                  { captureTeamReceipt: teamTurnReceipts?.forHeaders('x-claude-code-session-id') }
                )
              }),
              transport.initialTargetId
            )
          : this.createMessagesBridge(
              transport.targets.map(({ runtimeTarget, ...target }) => ({
                ...target,
                ...(input.emptyOutputRecovery &&
                  target.id === transport.initialTargetId && {
                    emptyOutputRecovery: input.emptyOutputRecovery
                  }),
                ...(runtimeTarget
                  ? {
                      ...this.healthObservation(runtimeTarget),
                      ...this.providerHttpAccess(runtimeTarget.provider)
                    }
                  : {})
              })),
              transport.initialTargetId
            )
    try {
      const connection = await bridge.start()
      let released = false
      const release = async (): Promise<void> => {
        if (released) return
        released = true
        await bridge.close()
      }
      return Object.freeze({
        environment: {
          ...claudeCodeLoopbackEnv(
            connection,
            input.activeTarget.provider.type === 'xai-subscription'
          ),
          ...loopbackProxyBypassEnvironment(process.env)
        },
        providerConfiguration: {
          providerId: CLAUDE_ACP_CONFIGURABLE_PROVIDER_ID,
          apiType: 'anthropic',
          baseUrl: connection.baseUrl,
          headers: { 'x-api-key': connection.token }
        },
        messagesBridgeLease: {
          setTarget: (targetId: string) => bridge.setTarget(targetId),
          beginTeamTurn: teamTurnReceipts?.begin,
          release
        },
        release
      })
    } catch (error) {
      await bridge.close().catch(() => undefined)
      throw error
    }
  }

  private async startNativeResponsesCompatibility(
    input: ProviderTransportRequest
  ): Promise<LeasedResponsesConnection> {
    const transport = input.plan.transport
    if (transport.kind !== 'codex-responses-compatibility') {
      throw new Error('Native Responses compatibility transport is unavailable.')
    }
    const teamTurnReceipts = [
      input.activeTarget,
      ...transport.targets.map(({ target }) => target)
    ].some(({ provider }) => isTeamProvider(provider.type))
      ? new TeamTurnReceipts()
      : undefined
    const createTarget = (candidate: ProviderRuntimeTarget): NativeResponsesProxyTarget => {
      const targetBaseUrl = resolveResponsesBaseUrl(candidate.provider)
      if (!targetBaseUrl) throw new Error('The native Responses provider has no base URL.')
      const targetModel = candidate.effectiveModel ?? candidate.provider.model
      const team =
        isTeamProvider(candidate.provider.type) && targetModel
          ? this.prepareTeamRequest(candidate, targetBaseUrl)
          : undefined
      return {
        ...this.healthObservation(candidate),
        baseUrl: team?.endpoint ?? targetBaseUrl,
        ...(!team ? this.providerHttpAccess(candidate.provider) : {}),
        ...(candidate.provider.reasoningEfforts && {
          reasoningEfforts: candidate.provider.reasoningEfforts
        }),
        vendorId: candidate.provider.vendorId,
        key: candidate.provider.key,
        ...(candidate.provider.type === 'xai-subscription'
          ? {
              resolveKey: this.getXaiOAuthAccessToken,
              sanitizeRequest: sanitizeXaiResponsesRequest
            }
          : {}),
        ...(team
          ? {
              resolveKey: team.resolveCredential,
              model: team.model,
              teamUsageDeploymentKey: teamUsageDeploymentKey(team.serverUrl),
              captureTeamReceipt: teamTurnReceipts?.forHeaders('thread-id', 'session-id')
            }
          : { model: targetModel }),
        reviewerScope: { namespacedTools: [...(input.plan.reviewerBridgeTools ?? [])] }
      }
    }
    const targets = new Map<string, NativeResponsesProxyTarget>()
    for (const planned of transport.targets) {
      const candidate = planned.target
      if (!(candidate.effectiveModel ?? candidate.provider.model)) continue
      targets.set(planned.id, createTarget(candidate))
    }
    const activeModel = input.activeTarget.effectiveModel ?? input.activeTarget.provider.model
    const initialTargetId = activeModel
      ? transport.targets.find(
          ({ target }) =>
            target.providerId === input.activeTarget.providerId &&
            (target.effectiveModel ?? target.provider.model) === activeModel
        )?.id
      : undefined
    const generationId = this.nextGenerationId()
    const proxy = this.createNativeResponsesProxy(
      (initialTargetId ? targets.get(initialTargetId) : undefined) ??
        createTarget(input.activeTarget)
    )
    const entry = { proxy, connection: proxy.start() }
    this.nativeResponsesCompatibilityProxies.set(generationId, entry)

    let connection: ResponsesConnection
    try {
      connection = await entry.connection
    } catch (error) {
      if (this.nativeResponsesCompatibilityProxies.get(generationId) === entry) {
        this.nativeResponsesCompatibilityProxies.delete(generationId)
      }
      await entry.proxy.close().catch(() => undefined)
      throw error
    }

    let released = false
    const release = async (): Promise<void> => {
      if (released) return
      released = true
      if (this.nativeResponsesCompatibilityProxies.get(generationId) !== entry) return
      this.nativeResponsesCompatibilityProxies.delete(generationId)
      await entry.proxy.close()
    }
    return Object.freeze({
      ...connection,
      lease: {
        selectSkills: (text, catalog, signal, observeUsage) =>
          entry.proxy.selectSkills(text, catalog, signal, observeUsage),
        registerReviewerSession: (key) => entry.proxy.registerReviewerSession(key),
        unregisterReviewerSession: (key) => entry.proxy.unregisterReviewerSession(key),
        registerToolLessSession: (key) => entry.proxy.registerToolLessSession(key),
        unregisterToolLessSession: (key) => entry.proxy.unregisterToolLessSession(key),
        registerHostMessageSession: (key, tools, options) =>
          entry.proxy.registerHostMessageSession(key, tools, options),
        unregisterHostMessageSession: (key) => entry.proxy.unregisterHostMessageSession(key),
        setModelTarget: (target) => entry.proxy.setModelTarget(target),
        release
      },
      ...(targets.size > 0 || teamTurnReceipts
        ? {
            providerTransportLease: {
              beginTeamTurn: teamTurnReceipts?.begin,
              setTarget: (targetId: string) => {
                const providerTarget = targets.get(targetId)
                if (!providerTarget) return false
                entry.proxy.setTarget(providerTarget)
                return true
              },
              release
            }
          }
        : {})
    })
  }

  private async startResponsesToChatCompletionsBridge(
    input: ProviderTransportRequest
  ): Promise<LeasedResponsesConnection> {
    const transport = input.plan.transport
    if (transport.kind !== 'codex-chat') throw new Error('Codex Chat transport is unavailable.')
    const createTarget = (
      candidate: ProviderRuntimeTarget,
      effort: ModelReasoningEffort | undefined
    ): ResponsesToChatCompletionsBridgeTarget => {
      const targetBaseUrl = resolveChatCompletionsBaseUrl(candidate.provider)
      if (!targetBaseUrl) throw new Error('The Chat Completions provider has no base URL.')
      return {
        ...this.healthObservation(candidate),
        baseUrl: targetBaseUrl,
        ...this.providerHttpAccess(candidate.provider),
        key: candidate.provider.key,
        vendorId: candidate.provider.vendorId,
        ...(candidate.provider.requestPolicy && {
          requestPolicy: candidate.provider.requestPolicy
        }),
        reasoningEffortTransport: candidate.provider.reasoningEffortTransport,
        model: candidate.effectiveModel ?? candidate.provider.model,
        replayIdentity: {
          providerId: candidate.providerId,
          configRevision: candidate.configRevision
        },
        reasoningEffort: effort,
        namespacedTools: [...(input.plan.codexBridgeTools ?? [])],
        reviewerScope: { namespacedTools: [...(input.plan.reviewerBridgeTools ?? [])] }
      }
    }
    const targets = new Map<string, ResponsesToChatCompletionsBridgeTarget>()
    for (const planned of transport.targets) {
      const candidate = planned.target
      const model = candidate.effectiveModel ?? candidate.provider.model
      if (!model) continue
      targets.set(planned.id, createTarget(candidate, planned.reasoningEffort))
    }
    const activeModel = input.activeTarget.effectiveModel ?? input.activeTarget.provider.model
    const initialTargetId = activeModel
      ? transport.targets.find(
          ({ target }) =>
            target.providerId === input.activeTarget.providerId &&
            (target.effectiveModel ?? target.provider.model) === activeModel
        )?.id
      : undefined
    const target =
      (initialTargetId ? targets.get(initialTargetId) : undefined) ??
      createTarget(input.activeTarget, input.plan.sessionEffort)
    const generationId = this.nextGenerationId()
    const replayStore = this.reasoningReplayStore?.()
    const bridge = replayStore
      ? this.createResponsesToChatCompletionsBridge(target, { reasoningReplayStore: replayStore })
      : this.createResponsesToChatCompletionsBridge(target)
    const entry = { bridge, connection: bridge.start() }
    this.responsesToChatCompletionsBridges.set(generationId, entry)

    let connection: ResponsesConnection
    try {
      connection = await entry.connection
    } catch (error) {
      if (this.responsesToChatCompletionsBridges.get(generationId) === entry) {
        this.responsesToChatCompletionsBridges.delete(generationId)
      }
      await entry.bridge.close().catch(() => undefined)
      throw error
    }

    let released = false
    const release = async (): Promise<void> => {
      if (released) return
      released = true
      if (this.responsesToChatCompletionsBridges.get(generationId) !== entry) return
      this.responsesToChatCompletionsBridges.delete(generationId)
      await entry.bridge.close()
    }
    return Object.freeze({
      ...connection,
      lease: {
        selectSkills: (text, catalog, signal, observeUsage) =>
          entry.bridge.selectSkills(text, catalog, signal, observeUsage),
        registerReviewerSession: (key) => entry.bridge.registerReviewerSession(key),
        unregisterReviewerSession: (key) => entry.bridge.unregisterReviewerSession(key),
        registerToolLessSession: (key) => entry.bridge.registerToolLessSession(key),
        unregisterToolLessSession: (key) => entry.bridge.unregisterToolLessSession(key),
        registerHostMessageSession: (key, tools, options) =>
          entry.bridge.registerHostMessageSession(key, tools, options),
        unregisterHostMessageSession: (key) => entry.bridge.unregisterHostMessageSession(key),
        registerMcpSession: (key, tools, namespaces, owner) =>
          owner
            ? entry.bridge.registerMcpSession?.(key, tools, namespaces, owner)
            : entry.bridge.registerMcpSession?.(key, tools, namespaces),
        unregisterMcpSession: (key) => entry.bridge.unregisterMcpSession?.(key) ?? false,
        canResumeReasoning: (key, owner) => entry.bridge.canResumeReasoning?.(key, owner) ?? false,
        setReasoningEffort: (effort) => entry.bridge.setReasoningEffort(effort),
        setModelTarget: (target) => entry.bridge.setModelTarget(target),
        release
      },
      ...(targets.size > 0
        ? {
            providerTransportLease: {
              setTarget: (targetId: string) => {
                const providerTarget = targets.get(targetId)
                if (!providerTarget) return false
                entry.bridge.setTarget(providerTarget)
                return true
              },
              release
            }
          }
        : {})
    })
  }
}

export { ProviderTransportOwner }
export type { ProviderTransportOwnerOptions }
