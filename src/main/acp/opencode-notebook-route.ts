import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  notebookExecutionProofMetaKey,
  notebookReceiptUnknownMetaKey,
  type ManagedNotebookTurn,
  type ManagedNotebookApproval
} from '../notebook/mcp-server'
import { z } from 'zod'
import {
  LOCAL_RESOURCE_BUDGETS,
  readBoundedJsonBody,
  ResourceBudgetExceededError
} from '../resource-budget'
const notebookArguments = z.record(z.string(), z.unknown())
const notebookApprovalTools = new Set([
  'notebook_execute',
  'repl_execute',
  'bash_execute',
  'request_network_access',
  'notebook_bind_runtime',
  'notebook_switch_runtime',
  'notebook_restart',
  'notebook_shutdown',
  'manage_packages',
  'manage_environments',
  'remember_memory',
  'wsl_setup_install_platform',
  'wsl_setup_install_recommended_distro',
  'wsl_setup_select_profile',
  'wsl_setup_open_terminal'
])
const notebookProviderAuthorizationTools = new Set([
  'notebook_execute',
  'repl_execute',
  'bash_execute'
])

const invocation = z
  .object({
    sessionID: z.string().min(1),
    callID: z.string().min(1),
    tool: z.string().min(1).optional(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    turn: z.string().optional(),
    abandon: z.literal(true).optional()
  })
  .strict()

type Turn = {
  id: string
  sessionId: string
  promptMessageId: string
  client: Pick<Client, 'callTool' | 'listTools'>
  managed?: ManagedNotebookTurn
  catalog?: Promise<Set<string>>
  pending: Map<
    string,
    | { tool: string; arguments: Record<string, unknown> }
    | {
        tool: string
        executionInvocationId: string
        arguments: Record<string, unknown>
        proof: string
        release(): void
      }
    | { executionInvocationId: string; tool: string }
    | 'spent'
  >
  lifetime: AbortController
}

async function notebookToolCatalog(turn: Turn): Promise<Set<string>> {
  const names = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await turn.client.listTools({ cursor }, { signal: turn.lifetime.signal })
    for (const tool of page.tools) names.add(tool.name)
    cursor = page.nextCursor
  } while (cursor)
  return names
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (!response.destroyed)
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

// One instance belongs to one provider process. The provider sends only its native identifiers.
// The code passed to MCP comes exclusively from the desktop approval for this exact call.
export class OpenCodeNotebookRoute {
  private readonly turns = new Map<string, Turn>()

  constructor(
    readonly connection: { endpoint: string; token: string },
    private readonly onClose: () => void
  ) {}

  bindHttpTurn(
    providerSessionId: string,
    sessionId: string,
    promptMessageId: string,
    endpoint: string,
    hostToken: string,
    managed?: ManagedNotebookTurn
  ): () => void {
    const lifetime = new AbortController()
    const connect = async (): Promise<Client> => {
      const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
        import('@modelcontextprotocol/sdk/client/index.js'),
        import('@modelcontextprotocol/sdk/client/streamableHttp.js')
      ])
      lifetime.signal.throwIfAborted()
      const client = new Client({ name: 'open-science-managed-notebook', version: '1' })
      const close = (): void => {
        void client.close().catch(() => undefined)
      }
      lifetime.signal.addEventListener('abort', close, { once: true })
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(endpoint), {
            requestInit: { headers: { authorization: 'Bearer ' + hostToken } }
          }),
          { signal: lifetime.signal }
        )
        lifetime.signal.throwIfAborted()
        return client
      } catch (error) {
        lifetime.signal.removeEventListener('abort', close)
        await client.close().catch(() => undefined)
        throw error
      }
    }
    let pending: Promise<Client> | undefined
    const client = (): Promise<Client> =>
      (pending ??= connect().catch((error) => {
        pending = undefined
        throw error
      }))
    return this.bindTurn(
      providerSessionId,
      sessionId,
      promptMessageId,
      {
        listTools: async (...args) => (await client()).listTools(...args),
        callTool: async (...args) => (await client()).callTool(...args)
      },
      () => lifetime.abort(),
      managed
    )
  }

  bindTurn(
    providerSessionId: string,
    sessionId: string,
    promptMessageId: string,
    client: Pick<Client, 'callTool' | 'listTools'>,
    onRelease?: () => void,
    managed?: ManagedNotebookTurn
  ): () => void {
    for (const [providerId, previous] of this.turns) {
      if (providerId === providerSessionId || previous.sessionId === sessionId) {
        this.turns.delete(providerId)
        previous.lifetime.abort()
      }
    }
    const turn: Turn = {
      id: randomUUID(),
      sessionId,
      promptMessageId,
      client,
      pending: new Map(),
      managed,
      lifetime: new AbortController()
    }
    if (managed)
      turn.lifetime.signal.addEventListener('abort', () => managed.close(), { once: true })
    if (onRelease) turn.lifetime.signal.addEventListener('abort', onRelease, { once: true })
    this.turns.set(providerSessionId, turn)
    return () => {
      if (this.turns.get(providerSessionId) === turn) this.turns.delete(providerSessionId)
      turn.lifetime.abort()
    }
  }

  authorizeManaged(
    approval: Omit<ManagedNotebookApproval, 'executionInvocationId'> & {
      sessionId: string
      promptMessageId: string
    }
  ):
    | { status: 'unmanaged' }
    | { status: 'rejected' }
    | { status: 'authorized'; executionInvocationId: string } {
    const turn = Array.from(this.turns.values()).find(
      (candidate) => candidate.sessionId === approval.sessionId
    )
    if (!turn) return { status: 'unmanaged' }
    const pending = turn.pending.get(approval.toolCallId)
    if (
      turn.promptMessageId !== approval.promptMessageId ||
      !pending ||
      typeof pending !== 'object' ||
      !('executionInvocationId' in pending)
    )
      return { status: 'rejected' }
    const tool = {
      executeControl: 'repl_execute',
      execute: 'notebook_execute',
      executeShell: 'bash_execute'
    }[approval.method]
    const input = notebookArguments.safeParse(approval.executionInput)
    if (pending.tool !== tool || !input.success) return { status: 'rejected' }
    const executionInvocationId = pending.executionInvocationId
    if ('arguments' in pending) {
      return isDeepStrictEqual(pending.arguments, input.data)
        ? { status: 'authorized', executionInvocationId }
        : { status: 'rejected' }
    }
    const grant = turn.managed?.grant({ ...approval, executionInvocationId })
    if (!grant) return { status: 'rejected' }
    turn.pending.set(approval.toolCallId, {
      tool,
      executionInvocationId,
      arguments: input.data,
      ...grant
    })
    return { status: 'authorized', executionInvocationId }
  }

  close(): void {
    this.onClose()
    for (const turn of this.turns.values()) turn.lifetime.abort()
    this.turns.clear()
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') return reply(response, 405, { error: 'POST required.' })
    let body: unknown
    try {
      body = await readBoundedJsonBody(request, LOCAL_RESOURCE_BUDGETS.requestBytes)
    } catch (error) {
      return reply(response, error instanceof ResourceBudgetExceededError ? 413 : 400, {
        error: 'Invalid invocation.'
      })
    }
    const parsed = invocation.safeParse(body)
    if (!parsed.success) return reply(response, 400, { error: 'Invalid invocation.' })
    const {
      sessionID,
      callID,
      tool = 'repl_execute',
      arguments: input = {},
      turn: expectedTurn
    } = parsed.data
    const turn = this.turns.get(sessionID)
    if (!turn) return reply(response, 404, { error: 'Notebook turn unavailable.' })
    if (parsed.data.abandon) {
      if (turn.id !== expectedTurn)
        return reply(response, 403, { error: 'No current approval for this call.' })
      const pending = turn.pending.get(callID)
      if (pending && pending !== 'spent') {
        turn.pending.set(callID, 'spent')
        if (typeof pending === 'object' && 'release' in pending) pending.release?.()
      }
      return reply(response, 200, {})
    }
    if (expectedTurn === undefined) {
      // Only a tool actually mounted for this Session can enter desktop approval.
      turn.catalog ??= notebookToolCatalog(turn).catch(() => {
        turn.catalog = undefined
        return new Set<string>()
      })
      if (
        !(await turn.catalog).has(tool) ||
        this.turns.get(sessionID) !== turn ||
        response.destroyed
      )
        return reply(response, 404, { error: 'Notebook tool unavailable.' })
      if (notebookApprovalTools.has(tool)) {
        if (turn.pending.has(callID))
          return reply(response, 409, { error: 'Call already pending.' })
        const argumentsResult = notebookArguments.safeParse(input)
        if (!argumentsResult.success) return reply(response, 400, { error: 'Invalid arguments.' })
        const executionInvocationId = notebookProviderAuthorizationTools.has(tool)
          ? randomUUID()
          : undefined
        turn.pending.set(
          callID,
          executionInvocationId
            ? { executionInvocationId, tool }
            : { tool, arguments: argumentsResult.data }
        )
        return reply(response, 200, { turn: turn.id, executionInvocationId })
      }
      return this.callTool(turn, response, callID, tool, input)
    }
    const approved = turn.pending.get(callID)
    if (
      expectedTurn !== turn.id ||
      typeof approved !== 'object' ||
      !('arguments' in approved) ||
      approved.tool !== tool
    )
      return reply(response, 403, { error: 'No current approval for this call.' })
    turn.pending.set(callID, 'spent')
    const disconnected = new AbortController()
    const onClose = (): void => disconnected.abort()
    response.once('close', onClose)
    try {
      if (response.destroyed) return
      return await this.callTool(
        turn,
        response,
        callID,
        approved.tool,
        approved.arguments,
        disconnected.signal,
        'proof' in approved ? approved.proof : undefined
      )
    } finally {
      response.off('close', onClose)
      if ('release' in approved) approved.release()
    }
  }

  private async callTool(
    turn: Turn,
    response: ServerResponse,
    callId: string,
    name: string,
    arguments_: Record<string, unknown>,
    disconnectedSignal?: AbortSignal,
    executionProof?: string
  ): Promise<void> {
    if (response.destroyed) return
    const result = await turn.client.callTool(
      {
        name,
        arguments:
          name === 'ask_user_question' ? { ...arguments_, _appToolRequestId: callId } : arguments_,
        ...(executionProof ? { _meta: { [notebookExecutionProofMetaKey]: executionProof } } : {})
      } as Parameters<Client['callTool']>[0],
      undefined,
      {
        signal: AbortSignal.any(
          [disconnectedSignal, turn.lifetime.signal].filter(
            (signal): signal is AbortSignal => !!signal
          )
        ),
        onprogress: () => {
          /* Keep a live Notebook request active while its host reports progress. */
        },
        resetTimeoutOnProgress: true
      }
    )
    if (
      executionProof &&
      result.isError &&
      result._meta?.[notebookReceiptUnknownMetaKey] === true
    ) {
      reply(response, 502, { error: 'Notebook receipt unavailable.' })
      return
    }
    reply(response, 200, { content: result.content, isError: result.isError === true })
  }
}
