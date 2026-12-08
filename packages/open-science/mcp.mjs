/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { addAbortListener } from 'node:events'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  AgentError,
  agentErrorDetails,
  agentGuide,
  agentGuideUri,
  agentInputSchema,
  invokeAgentCapability,
  listAgentCapabilities,
  listMcpCapabilities
} from './agent-adapter.mjs'
import { mcpServerName } from './agent-mcp-groups.mjs'
import {
  mcpGroupDependencyError,
  mcpCapabilityDigest,
  readMcpGroupStatus,
  registerMcpGroup
} from './agent-mcp-readiness.mjs'
import { connectToOpenScience, OpenScienceApiError } from './index.mjs'
import { resolveConfigRoot } from './config-root.mjs'
import { validateConnectedService } from './upgrade-diagnostics.mjs'
import { getServiceStatus } from './service-control.mjs'
import { resolve } from 'node:path'

const logMcpDiagnostic = (message, error) => {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  process.stderr.write(`[open-science:mcp] ${message}: ${detail}\n`)
}

const outputSchema = {
  type: 'object',
  oneOf: [
    { required: ['result'], properties: { result: {} }, additionalProperties: false },
    { required: ['error'], properties: { error: { type: 'object' } }, additionalProperties: false }
  ]
}

const toolResult = (structuredContent, isError = false) => ({
  ...(isError ? { isError } : {}),
  content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  structuredContent
})

const sameServiceInstance = (left, right) =>
  Boolean(
    left &&
    right &&
    left.pid === right.pid &&
    left.port === right.port &&
    left.generation === right.generation
  )

const clientMatchesService = (client, service) =>
  !client ||
  (typeof client.configRoot === 'string' &&
    typeof service?.profile === 'string' &&
    sameServiceInstance(client.serviceInstance, service.verifiedInstance) &&
    resolve(client.configRoot) === resolve(service.profile))

export const createResearchMcpServer = ({
  configRoot,
  version,
  connect = connectToOpenScience,
  probe = connect,
  group,
  getRegistryRoot = () => configRoot,
  beforeCall,
  onToolsListed,
  onReadOnlyCallSucceeded,
  observeService = getServiceStatus,
  startService,
  stopService,
  restartService
}) => {
  const server = new McpServer({ name: mcpServerName(group), version })
  const lifetime = new AbortController()
  const capabilities = group ? listMcpCapabilities(group) : listMcpCapabilities()
  const capabilityDigests = group
    ? { [group]: mcpCapabilityDigest(capabilities.map((entry) => entry.name)) }
    : undefined
  const tools = capabilities.map((entry) => ({
    name: entry.name,
    description: entry.description,
    inputSchema: agentInputSchema(entry),
    outputSchema,
    annotations: entry.annotations
  }))
  // Validate in the adapter so invalid arguments get the same structured errors as CLI.
  server.server.registerCapabilities({ tools: {} })
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    const service = onToolsListed
      ? await observeService({ configRoot: getRegistryRoot() ?? configRoot }).catch((error) => {
          logMcpDiagnostic(`MCP ${group} tools/list service observation failed`, error)
          return undefined
        })
      : undefined
    await onToolsListed?.({
      names: tools.map(({ name }) => name),
      serviceInstance: service?.verifiedInstance
    })
    return { tools }
  })
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const signal = AbortSignal.any([lifetime.signal, extra.signal])
    try {
      const capability = capabilities.find((entry) => entry.name === params.name)
      const entry = listAgentCapabilities('mcp').find(({ name }) => name === params.name)
      const observeReadOnlyCall =
        capability?.annotations?.readOnlyHint === true &&
        (entry?.local !== true ||
          params.name === 'get_service_status' ||
          (params.name === 'list_capabilities' && params.arguments?.checkService === true))
      const before = observeReadOnlyCall
        ? await observeService({ configRoot: getRegistryRoot() ?? configRoot, signal }).catch(
            () => undefined
          )
        : undefined
      // Group registration happens asynchronously after the MCP handshake. Wait for it before
      // checking dependencies so the first real tool call cannot observe an old heartbeat.
      await beforeCall?.()
      const local =
        group &&
        listMcpCapabilities(group).some((entry) => entry.name === params.name && entry.local)
      if (group && !local) {
        const status = await readMcpGroupStatus({
          configRoot: getRegistryRoot(),
          version,
          capabilityDigests,
          serviceStatus: 'unchecked'
        })
        const dependency = mcpGroupDependencyError(status, group)
        if (dependency) {
          throw new AgentError('mcp_dependency_unavailable', dependency)
        }
      }
      let invocationClient
      const result = await invokeAgentCapability(params.name, params.arguments ?? {}, {
        exposure: 'mcp',
        configRoot,
        signal,
        connect,
        probe,
        mcpGroup: group,
        registryRoot: getRegistryRoot(),
        mcpVersion: version,
        mcpCapabilityDigests: capabilityDigests,
        startService,
        stopService,
        restartService,
        onClient: (client) => {
          invocationClient = client
        }
      })
      if (
        observeReadOnlyCall &&
        onReadOnlyCallSucceeded &&
        (params.name !== 'list_capabilities' || result?.service?.status === 'reachable') &&
        (params.name !== 'get_service_status' || result?.status === 'running')
      ) {
        const after = await observeService({
          configRoot: getRegistryRoot() ?? configRoot,
          signal
        }).catch(() => undefined)
        if (
          sameServiceInstance(before?.verifiedInstance, after?.verifiedInstance) &&
          clientMatchesService(invocationClient, after) &&
          (invocationClient || entry?.local === true)
        )
          await onReadOnlyCallSucceeded?.({
            capability: params.name,
            serviceInstance: after.verifiedInstance
          })
      }
      return toolResult({ result: result ?? null })
    } catch (error) {
      return toolResult({ error: agentErrorDetails(error) }, true)
    }
  })
  if (!group || group === 'core') {
    server.registerResource(
      'agent_guide',
      agentGuideUri,
      { description: 'Local Open-Science guide for external agents.', mimeType: 'text/markdown' },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: agentGuide }]
      })
    )
  }
  const onclose = server.server.onclose
  server.server.onclose = () => {
    lifetime.abort()
    onclose?.()
  }
  return server
}

export const runResearchMcpServer = async ({
  configRoot,
  version,
  startService,
  stopService,
  restartService,
  group,
  configurationSource,
  trustStatus
}) => {
  // The handshake and tool catalog stay responsive while the standalone backend starts.
  const lifetime = new AbortController()
  let startup
  let startupPending = false
  let registration
  let ready
  let heartbeat
  let heartbeatFailureLogged = false
  const getRegistryRoot = () => registration?.configRoot ?? configRoot
  const ensureRegistration = async (root) => {
    if (!group || registration || !root) return
    registration = await registerMcpGroup({
      configRoot: root,
      group,
      version,
      capabilityNames: listMcpCapabilities(group).map((entry) => entry.name),
      configurationSource,
      trustStatus
    })
    heartbeat = setInterval(() => {
      void registration
        ?.heartbeat()
        .then(() => {
          heartbeatFailureLogged = false
        })
        .catch((error) => {
          if (heartbeatFailureLogged) return
          heartbeatFailureLogged = true
          logMcpDiagnostic(`MCP ${group} heartbeat failed`, error)
        })
    }, 2_000)
    heartbeat.unref?.()
    await registration.setState('connected')
  }
  const serviceRoot = (refresh) => {
    lifetime.signal.throwIfAborted()
    if (refresh && !startupPending) startup = undefined
    if (!startup) {
      startupPending = true
      startup = Promise.resolve()
        .then(() => startService(lifetime.signal))
        .catch((error) => {
          startup = undefined
          throw error
        })
        .finally(() => {
          startupPending = false
        })
    }
    return startup
  }
  const waitForService = async (signal, refresh = false) => {
    signal?.throwIfAborted()
    const attempt = serviceRoot(refresh)
    if (!signal) return attempt
    const cancelled = Promise.withResolvers()
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason))
    try {
      return await Promise.race([attempt, cancelled.promise])
    } finally {
      listener[Symbol.dispose]()
    }
  }
  const ensureReady = () => {
    if (!ready) {
      // An explicit profile is enough to register this MCP process. Do not wait for backend
      // startup here; the capability handler will start or reuse the service after dependency
      // checks. A profile-less legacy server still has to resolve its root first.
      // Registration and local lifecycle tools must remain available while the backend is
      // stopped. A non-local capability still starts it through `connect` when explicitly called.
      const root = configRoot ? Promise.resolve(configRoot) : Promise.resolve(resolveConfigRoot())
      ready = root
        .then((root) => ensureRegistration(root))
        .catch((error) => {
          ready = undefined
          throw error
        })
    }
    return ready
  }
  const connect = async ({ signal }) => {
    let runningRoot
    try {
      const started = await waitForService(signal)
      runningRoot = typeof started === 'string' ? started : started?.configRoot
      if (typeof runningRoot !== 'string' || !runningRoot)
        throw new OpenScienceApiError('Could not confirm startup.', {
          code: 'startup_unconfirmed'
        })
    } catch (error) {
      signal.throwIfAborted()
      if (
        [
          'service_version_mismatch',
          'service_port_conflict',
          'service_status_unconfirmed',
          'profile_read_failed',
          'service_start_blocked',
          'service_process_exit',
          'service_cleanup_blocked',
          'host_service_start_requires_handoff'
        ].includes(error?.code)
      )
        throw error
      // A later call may retry startup. No business operation has been submitted yet.
      throw new OpenScienceApiError('Could not confirm startup.', { code: 'startup_unconfirmed' })
    }
    signal.throwIfAborted()
    await ensureRegistration(runningRoot)
    return connectToOpenScience({
      configRoot: runningRoot,
      signal,
      validateService: (bootstrap, profile) => validateConnectedService(bootstrap, profile, version)
    })
  }
  const server = createResearchMcpServer({
    configRoot,
    version,
    group,
    getRegistryRoot,
    beforeCall: group ? ensureReady : undefined,
    onToolsListed: group
      ? async (evidence) => {
          try {
            await ensureReady()
            await registration?.recordToolsListed(evidence)
          } catch (error) {
            logMcpDiagnostic(`MCP ${group} tools/list observation failed`, error)
          }
        }
      : undefined,
    onReadOnlyCallSucceeded: group
      ? async (evidence) => {
          try {
            await registration?.recordReadOnlyCallSucceeded(evidence)
          } catch (error) {
            logMcpDiagnostic(`MCP ${group} read-only call observation failed`, error)
          }
        }
      : undefined,
    startService: (signal) => waitForService(signal, true),
    stopService,
    restartService,
    probe: connectToOpenScience,
    connect
  })
  server.server.oninitialized = () => {
    // Keep the handshake and grouped heartbeat independent from backend startup. The external
    // Agent must call start_service explicitly when the selected Profile is stopped.
    void ensureReady().catch((error) =>
      logMcpDiagnostic(`MCP ${group ?? 'legacy'} registration failed`, error)
    )
  }
  const transport = new StdioServerTransport()
  let closing
  const close = () => {
    lifetime.abort()
    if (heartbeat) clearInterval(heartbeat)
    closing ??= server.close().finally(async () => {
      try {
        await registration?.close()
      } catch (error) {
        logMcpDiagnostic(`MCP ${group ?? 'legacy'} registry cleanup failed`, error)
      }
      process.stdin.off('end', close)
      process.off('SIGINT', close)
      process.off('SIGTERM', close)
    })
    return closing
  }
  process.stdin.once('end', close)
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  try {
    await server.connect(transport)
    if (process.stdin.readableEnded) await close()
  } catch (error) {
    await close()
    throw error
  }
}
