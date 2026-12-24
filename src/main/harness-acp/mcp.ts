import { createHash } from 'node:crypto'
import type {
  AgentContext,
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse
} from '@agentclientprotocol/sdk'
import { methods } from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { AgentTool, AgentSession, PendingTool, Json, ToolResult } from '@aipoch/agent-harness'
import { ToolValidationError } from '@aipoch/agent-harness'
import { loadMcpTools, mcpToolResult } from '@aipoch/agent-harness/mcp'
import {
  HARNESS_RECEIPTS,
  HARNESS_INVOCATION,
  HARNESS_RECEIPT_METHOD,
  receiptResponseSchema
} from './tool-receipts'
import {
  SCHEDULE_MCP_NAME,
  SCHEDULE_TURN_META,
  SCHEDULE_INVOCATION_META
} from '../../shared/session-schedules'
import { modelFacingAppMcpToolName } from '../agent-framework/app-mcp-names'
import { fetchOverSocket } from '../local-rpc-transport'
import { readReviewerMcpSocketPath } from '../agent-framework/reviewer-mcp-transport'

const ARTIFACT_ARGUMENT_RECOVERY =
  'The tool did not run. Retry at most once with corrected arguments. Preserve the existing file and any producerRunId. If you cannot correct the arguments or validation still fails, use an authorized alternative only if it can attach the same file with its required provenance. Otherwise, stop and report that the file was not attached.'

const isJsonObject = (value: Json | undefined): value is Record<string, Json> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

type ToolArgumentIssue = { path: string; expected: string }

const MAX_ARGUMENT_ISSUES = 8
const MAX_ARGUMENT_ISSUE_DEPTH = 16

const isJsonScalar = (value: Json): boolean => value === null || typeof value !== 'object'

const declaredTypes = (schema: Record<string, Json>): string[] => {
  const type = schema.type
  if (typeof type === 'string') return [type]
  if (Array.isArray(type)) return type.filter((entry): entry is string => typeof entry === 'string')
  return []
}

const matchesJsonType = (value: Json, type: string): boolean => {
  switch (type) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isJsonObject(value)
    default:
      return true
  }
}

const enumLabel = (values: readonly Json[]): string =>
  values
    .slice(0, 6)
    .map((value) => JSON.stringify(value))
    .join(', ') + (values.length > 6 ? ', ...' : '')

/**
 * Collect model-facing diagnostics for arguments that failed validation.
 *
 * Only schema-owned field names and schema vocabulary are reported — never
 * raw validator text or argument values. `hostSupplied` names schema fields
 * the host strips from the model-facing copy because it injects them through
 * trusted tool context instead.
 */
export function collectToolArgumentIssues(
  schema: Json,
  input: Json,
  hostSupplied: readonly string[] = []
): ToolArgumentIssue[] {
  const issues: ToolArgumentIssue[] = []
  const push = (path: string, expected: string): void => {
    if (issues.length < MAX_ARGUMENT_ISSUES) issues.push({ path, expected })
  }
  // Returns false when a reported violation makes shape recursion unreliable.
  const checkNode = (node: Json, value: Json, path: string): boolean => {
    if (!isJsonObject(node)) return true
    const allowed = node.enum
    if (Array.isArray(allowed) && isJsonScalar(value) && allowed.every(isJsonScalar)) {
      if (!allowed.includes(value)) {
        push(path, `one of ${enumLabel(allowed)}`)
        return false
      }
    }
    if (Object.hasOwn(node, 'const') && isJsonScalar(node.const) && isJsonScalar(value)) {
      if (node.const !== value) {
        push(path, `the value ${JSON.stringify(node.const)}`)
        return false
      }
    }
    const types = declaredTypes(node)
    if (types.length && !types.some((type) => matchesJsonType(value, type))) {
      push(path, types.join(' or '))
      return false
    }
    return true
  }
  const walk = (node: Json, value: Json, path: string, depth: number): void => {
    if (
      depth > MAX_ARGUMENT_ISSUE_DEPTH ||
      issues.length >= MAX_ARGUMENT_ISSUES ||
      !isJsonObject(node)
    )
      return
    if (!isJsonObject(value) && depth === 0 && declaredTypes(node).includes('object')) {
      push(path, 'a JSON object of tool arguments')
      return
    }
    if (isJsonObject(value)) {
      if (Array.isArray(node.required))
        for (const key of node.required)
          if (typeof key === 'string' && !Object.hasOwn(value, key))
            push(`${path}.${key}`, 'required field')
      const hostKeys = depth === 0 ? hostSupplied : []
      for (const key of hostKeys)
        if (Object.hasOwn(value, key))
          push(`${path}.${key}`, 'to be omitted (the host supplies it automatically)')
      const properties = node.properties
      if (isJsonObject(properties)) {
        for (const [key, child] of Object.entries(properties)) {
          if (issues.length >= MAX_ARGUMENT_ISSUES) break
          if (!Object.hasOwn(value, key)) continue
          const fieldPath = `${path}.${key}`
          if (checkNode(child, value[key], fieldPath)) walk(child, value[key], fieldPath, depth + 1)
        }
        if (
          node.additionalProperties === false &&
          Object.keys(value).some(
            (key) => !Object.hasOwn(properties, key) && !hostKeys.includes(key)
          )
        )
          push(path, 'only fields defined by the tool schema')
      }
      return
    }
    if (Array.isArray(value)) {
      const items = node.items
      if (declaredTypes(node).includes('array') && isJsonObject(items)) {
        for (const [index, entry] of value.entries()) {
          if (issues.length >= MAX_ARGUMENT_ISSUES) break
          const itemPath = `${path}[${index}]`
          if (checkNode(items, entry, itemPath)) walk(items, entry, itemPath, depth + 1)
        }
      }
    }
  }
  walk(schema, input, '$', 0)
  return issues
}

// Explain the app's artifact input using public schema fields and fixed copy only.
function artifactArgumentIssues(value: Json): { path: string; expected: string }[] {
  if (!isJsonObject(value)) return []
  const issues: { path: string; expected: string }[] = []
  if (typeof value.filename !== 'string' || !value.filename) {
    issues.push({ path: '$.filename', expected: 'a non-empty filename at the top level' })
  }
  const { source, literature } = value
  if (isJsonObject(source)) {
    if (source.kind === 'inline' && typeof source.content !== 'string') {
      issues.push(
        typeof source.path === 'string'
          ? { path: '$.source.kind', expected: '"localPath" when supplying a file path' }
          : { path: '$.source.content', expected: 'a string for an inline source' }
      )
    } else if (source.kind === 'localPath' && (typeof source.path !== 'string' || !source.path)) {
      issues.push({ path: '$.source.path', expected: 'a non-empty path to the saved file' })
    } else if (source.kind !== 'inline' && source.kind !== 'localPath') {
      issues.push({
        path: '$.source.kind',
        expected: '"localPath" with path for a saved file, or "inline" with content for text'
      })
    }
  }
  if (isJsonObject(literature) && !Object.hasOwn(literature, 'citations')) {
    issues.push({
      path: '$.literature.citations',
      expected:
        'citation inputs when using literature. Omit literature for a file without citations.'
    })
  }
  return issues
}

/** Connection ownership and permission UX are host policy, not package loop policy. */
export async function connectHarnessMcp(input: {
  servers: readonly McpServer[]
  sessionId: string
  context: AgentContext
  signal: AbortSignal
  beforePermission(): Promise<void>
}): Promise<{
  setScheduleTurn(ref: string | undefined): void
  hasPendingPermission(): boolean
  tools: AgentTool[]
  toolNames: ReadonlyMap<string, string>
  close(): Promise<void>
  reconcile(session: AgentSession): Promise<void>
  recoverTool(tool: PendingTool, signal: AbortSignal): Promise<ToolResult | undefined>
}> {
  let scheduleTurn: string | undefined
  let pendingPermissions = 0
  const requestPermission = async (
    request: RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<RequestPermissionResponse> => {
    pendingPermissions++
    try {
      // The broker correlates this request with the preceding tool-call notification.
      await input.beforePermission()
      signal.throwIfAborted()
      return await input.context.request(methods.client.session.requestPermission, request, {
        cancellationSignal: signal
      })
    } finally {
      pendingPermissions--
    }
  }
  const scheduleInvocations = new Map<string, string>()
  const clients: Client[] = []
  const tools: AgentTool[] = []
  const toolNames = new Map<string, string>()
  const recoveries = new Map<
    string,
    (pending: PendingTool, signal: AbortSignal) => Promise<ToolResult | undefined>
  >()
  const recoverTool = async (
    pending: PendingTool,
    signal: AbortSignal
  ): Promise<ToolResult | undefined> => recoveries.get(pending.call.name)?.(pending, signal)
  const close = async (): Promise<void> => {
    const results = await Promise.allSettled(clients.map((client) => client.close()))
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (errors.length) throw new AggregateError(errors, 'Built-in Agent MCP cleanup failed')
  }
  try {
    for (const server of input.servers) {
      input.signal.throwIfAborted()
      if (!('type' in server) || server.type !== 'http')
        throw new Error('Built-in Agent requires host-provided HTTP MCP servers')
      const socketPath = readReviewerMcpSocketPath(server)
      const url = new URL(server.url)
      if (
        url.username ||
        url.password ||
        url.hash ||
        (!socketPath &&
          url.protocol !== 'https:' &&
          !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
      )
        throw new Error('Invalid MCP endpoint')
      const client = new Client({ name: 'open-science-agent', version: '0.1.0' })
      clients.push(client)
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          ...(socketPath ? { fetch: fetchOverSocket(socketPath) } : {}),
          requestInit: {
            headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
            redirect: 'error'
          }
        }),
        { signal: input.signal }
      )
      const receipts =
        client.getServerCapabilities()?.experimental?.[HARNESS_RECEIPTS] !== undefined
      const schedule = server.name.replace(/_/g, '-') === SCHEDULE_MCP_NAME
      const validator = new AjvJsonSchemaValidator()
      const outputValidators = new Map<string, (value: Json) => void>()
      const discovered = await loadMcpTools({
        signal: input.signal,
        client: {
          listTools: (cursor, signal) => client.listTools(cursor ? { cursor } : {}, { signal }),
          callTool: async (name, args, context) => {
            const captured = scheduleInvocations.get(context.invocationId)
            if (schedule && !captured)
              throw new Error('Schedule invocation has no authorized turn.')
            try {
              return await client.callTool(
                {
                  name,
                  arguments: args,
                  ...(receipts || schedule
                    ? {
                        _meta: {
                          ...(receipts ? { [HARNESS_INVOCATION]: context.invocationId } : {}),
                          ...(schedule
                            ? {
                                [SCHEDULE_TURN_META]: captured,
                                [SCHEDULE_INVOCATION_META]: context.invocationId
                              }
                            : {})
                        }
                      }
                    : {})
                },
                undefined,
                {
                  signal: context.signal,
                  resetTimeoutOnProgress: true,
                  onprogress: (progress) => {
                    if (progress.message) context.update([{ type: 'text', text: progress.message }])
                  }
                }
              )
            } finally {
              if (schedule) scheduleInvocations.delete(context.invocationId)
            }
          }
        },
        bind(definition) {
          const parameters = structuredClone(definition.inputSchema) as Record<string, Json>
          const artifactWrite =
            server.name === 'open-science-artifacts' && definition.name === 'write_artifact_file'
          // Stripped from the model-facing copy because the host supplies them through
          // trusted tool context; their names stay schema-owned for diagnostics.
          const hostSupplied = schedule ? ['turnRef', 'requestId'] : []
          if (schedule) {
            const properties = parameters.properties as Record<string, Json>
            for (const key of hostSupplied) delete properties[key]
            if (Array.isArray(parameters.required))
              parameters.required = parameters.required.filter(
                (key) => !hostSupplied.some((name) => name === key)
              )
          }
          const validate = validator.getValidator<Json>(parameters)
          const output =
            definition.outputSchema === undefined
              ? undefined
              : validator.getValidator<Json>(definition.outputSchema as Record<string, unknown>)
          if (output)
            outputValidators.set(definition.name, (value) => {
              if (!output(value).valid) throw new Error('Invalid MCP tool output')
            })
          return {
            parameters,
            ...(schedule
              ? {
                  description:
                    definition.description +
                    ' This host supplies turnRef and requestId automatically; do not include them.'
                }
              : {}),
            validate(value) {
              const result = validate(value)
              if (!result.valid) {
                // Expose schema-owned field names only, never raw validator text or argument values.
                const issues = artifactWrite ? artifactArgumentIssues(value) : []
                for (const issue of collectToolArgumentIssues(parameters, value, hostSupplied)) {
                  if (issues.length >= 8) break
                  if (!issues.some(({ path }) => path === issue.path)) issues.push(issue)
                }
                throw new ToolValidationError(
                  issues.length
                    ? issues
                    : [{ path: '$', expected: 'arguments matching the tool schema' }],
                  artifactWrite ? ARTIFACT_ARGUMENT_RECOVERY : undefined
                )
              }
              return result.data
            },
            ...(output
              ? {
                  validateOutput(value: Json): void {
                    if (!output(value).valid) throw new Error('Invalid MCP tool output')
                  }
                }
              : {}),
            async authorize(args, context) {
              const captured = scheduleTurn
              if (schedule && !captured) return false
              const result = await requestPermission(
                {
                  sessionId: input.sessionId,
                  toolCall: {
                    toolCallId: context.invocationId,
                    title: modelFacingAppMcpToolName(
                      'open-science-agent',
                      server.name,
                      definition.name
                    ),
                    _meta: {
                      toolName: modelFacingAppMcpToolName(
                        'open-science-agent',
                        server.name,
                        definition.name
                      )
                    },
                    kind:
                      server.name === 'open-science-web' && definition.name === 'web_fetch'
                        ? 'fetch'
                        : server.name === 'open-science-web' && definition.name === 'web_search'
                          ? 'search'
                          : 'other',
                    status: 'pending',
                    rawInput: args
                  },
                  options: [
                    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'deny', name: 'Reject', kind: 'reject_once' }
                  ]
                },
                context.signal
              )
              context.signal.throwIfAborted()
              const allowed =
                result.outcome.outcome === 'selected' && result.outcome.optionId === 'allow'
              if (schedule && allowed && captured)
                scheduleInvocations.set(context.invocationId, captured)
              return allowed
            }
          }
        }
      })
      for (const tool of discovered) {
        const canonical = modelFacingAppMcpToolName('open-science-agent', server.name, tool.name)
        const name =
          canonical.length <= 64
            ? canonical
            : `${canonical.slice(0, 47)}_${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`
        if (toolNames.has(name)) throw new Error('Ambiguous MCP tool identity')
        toolNames.set(name, canonical)
        tools.push({ ...tool, name })
        if (receipts)
          recoveries.set(name, async (pending, signal) => {
            if (pending.definition?.version !== tool.version) return
            const receipt = await client.request(
              {
                method: HARNESS_RECEIPT_METHOD,
                params: {
                  invocationId: pending.invocationId,
                  name: tool.name,
                  arguments: pending.call.arguments
                }
              },
              receiptResponseSchema,
              { signal }
            )
            if (receipt.status !== 'completed' || !receipt.result) return undefined
            tool.validate(pending.call.arguments)
            const validateOutput = outputValidators.get(tool.name)
            if (validateOutput && !receipt.result.isError) {
              if (receipt.result.structuredContent === undefined)
                throw new Error('Missing MCP structured output')
              validateOutput(receipt.result.structuredContent as Json)
            }
            return mcpToolResult(receipt.result)
          })
      }
    }
    return {
      setScheduleTurn(ref) {
        scheduleTurn = ref
        scheduleInvocations.clear()
      },
      hasPendingPermission: () => pendingPermissions > 0,
      tools,
      toolNames,
      close,
      recoverTool,
      async reconcile(session) {
        for (const pending of (await session.inspect()).pending) {
          if (pending.status !== 'unknown') continue
          const receipt = await recoverTool(pending, input.signal)
          if (receipt) await session.reconcile(pending.invocationId, receipt)
        }
      }
    }
  } catch (error) {
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Built-in Agent MCP startup failed')
    }
    throw error
  }
}
