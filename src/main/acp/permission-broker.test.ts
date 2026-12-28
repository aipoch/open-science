import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'

import {
  createPermissionGrantRegistry,
  type PermissionGrantRegistry
} from '../permission-grants/registry'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import {
  AcpPermissionBroker,
  ConversationPermissionGrantStore,
  permissionRequestFingerprint,
  resolveCategoryKey,
  type DurablePermissionWaitCandidate,
  type RestoredPermissionContinuation
} from './permission-broker'
import {
  withTrustedMcpToolIdentity,
  withTrustedNativeToolIdentity,
  type PermissionPolicyContext
} from './permission-policy'
import { initLogger, flushLogs } from '@aipoch/diagnostics/node'
import * as mainLogger from '@aipoch/diagnostics/node'
import {
  logPermissionDiagnostic,
  type PermissionDiagnostic
} from '../permission-grants/diagnostics'
import type { SessionPermissionRuntimeContext } from '../../shared/session-persistence'

type EmittedPermissionRequest = Parameters<ConstructorParameters<typeof AcpPermissionBroker>[0]>[0]

const permissionRoutes: PermissionPolicyContext[] = [
  { profile: 'ask', frameworkId: 'claude-code', modelRoute: 'claude-anthropic' },
  { profile: 'ask', frameworkId: 'opencode', modelRoute: 'opencode-anthropic' },
  { profile: 'ask', frameworkId: 'opencode', modelRoute: 'opencode-openai' },
  { profile: 'ask', frameworkId: 'codebuddy', modelRoute: 'codebuddy-openai' },
  { profile: 'ask', frameworkId: 'pi', modelRoute: 'pi' },
  { profile: 'ask', frameworkId: 'open-science-agent', modelRoute: 'open-science-agent' },
  { profile: 'ask', frameworkId: 'codex', modelRoute: 'codex-responses' },
  { profile: 'ask', frameworkId: 'codex', modelRoute: 'codex-responses-compatibility' },
  { profile: 'ask', frameworkId: 'codex', modelRoute: 'codex-bridge' }
]

const getSessionOptionId = (request: EmittedPermissionRequest): string => {
  const optionId = request.options.find((option) => option.scope === 'session')?.optionId

  if (!optionId) throw new Error('Expected an Open-Science session option')
  return optionId
}

// Builds the serializable permission request shape used by broker tests.
const createPermissionRequest = (sessionId = 'session-1'): RequestPermissionRequest => ({
  sessionId,
  toolCall: {
    toolCallId: 'tool-1',
    title: 'Run command',
    status: 'pending'
  },
  options: [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' }
  ]
})

it('allows a Task to decide only the Notebook review for its live prompt and branch', async () => {
  const broker = new AcpPermissionBroker(vi.fn())
  const sessionId = 'session-1'
  const promptMessageId = 'prompt-1'
  const scope = { projectId: 'project-1', messageBranchId: 'branch-1' }
  const hidden = broker.requestAppApproval({
    sessionId,
    title: 'Delete a Skill',
    rawInput: { skillApproval: { kind: 'delete' } }
  })
  const pending = broker.requestAppApproval({
    sessionId,
    title: 'Confirm R runtime',
    rawInput: {
      notebookRuntimeSelection: {
        ...scope,
        promptMessageId,
        language: 'r',
        runtimeId: 'runtime-r'
      }
    }
  })
  const appRequests = broker.getPendingRequests()
  expect(broker.getTaskPermissions(sessionId, promptMessageId)).toEqual([])
  expect(
    broker.getTaskPermissions(sessionId, promptMessageId, {
      ...scope,
      messageBranchId: 'other-branch'
    })
  ).toEqual([])
  const reviews = broker.getTaskPermissions(sessionId, promptMessageId, scope)
  expect(reviews).toEqual([appRequests[1]])
  const record = vi.fn(async () => {})
  const decision = {
    source: 'user_relay' as const,
    assertCurrent: () => {},
    commit: async (release: () => Promise<boolean>) => release(),
    record
  }
  expect(
    await broker.respondTaskPermission(
      sessionId,
      promptMessageId,
      appRequests[0].requestId,
      appRequests[0].options[0].optionId,
      decision,
      scope
    )
  ).toBe(false)
  expect(
    await broker.respondTaskPermission(
      sessionId,
      promptMessageId,
      reviews[0].requestId,
      reviews[0].options[0].optionId,
      decision,
      scope
    )
  ).toBe(true)
  await expect(pending).resolves.toBe(true)
  expect(record.mock.calls).toEqual([['unconfirmed'], ['released']])
  expect(broker.getPendingRequests()).toEqual([appRequests[0]])
  await broker.respond({ requestId: appRequests[0].requestId, cancelled: true })
  await expect(hidden).resolves.toBe(false)
})

it('keeps the original permission pending when task delegation is withdrawn before commit', async () => {
  const broker = new AcpPermissionBroker(vi.fn())
  const request = createPermissionRequest()
  const waiting = broker.requestPermission(request, { profile: 'ask', promptMessageId: 'prompt-1' })
  const [pending] = broker.getTaskPermissions(request.sessionId, 'prompt-1')
  const record = vi.fn<(status: 'unconfirmed' | 'released') => Promise<void>>(async () => {})
  const withdrawn = new Error('Task delegation was withdrawn.')

  await expect(
    broker.respondTaskPermission(request.sessionId, 'prompt-1', pending.requestId, 'stale-option', {
      source: 'delegated_agent',
      assertCurrent: () => {},
      commit: async (release) => release(),
      record
    })
  ).resolves.toBe(false)
  await expect(
    broker.respondTaskPermission(request.sessionId, 'prompt-1', pending.requestId, 'allow-once', {
      source: 'delegated_agent',
      assertCurrent: () => {},
      commit: async () => {
        throw withdrawn
      },
      record
    })
  ).rejects.toThrow(withdrawn.message)
  expect(broker.getTaskPermissions(request.sessionId, 'prompt-1')).toEqual([pending])
  expect(record).not.toHaveBeenCalled()

  expect(
    await broker.respondTaskPermission(
      request.sessionId,
      'prompt-1',
      pending.requestId,
      'allow-once',
      {
        source: 'user_relay',
        assertCurrent: () => {},
        commit: async (release) => release(),
        record
      }
    )
  ).toBe(true)
  await expect(waiting).resolves.toEqual({
    outcome: { outcome: 'selected', optionId: 'allow-once' }
  })
  expect(record.mock.calls).toEqual([['unconfirmed'], ['released']])
  expect(broker.listGrants(request.sessionId)).toEqual([])
})

it.each(['generate_image', 'edit_image'])('asks once per %s call in Ask mode', async (tool) => {
  const emit = vi.fn()
  const grants = new ConversationPermissionGrantStore()
  const identity = `open-science-images/${tool}`
  const request = withTrustedMcpToolIdentity(createPermissionRequest(), identity)
  grants.remember(request.sessionId, `mcp:${identity}`)
  const broker = new AcpPermissionBroker(emit, grants)
  const context = { profile: 'ask' as const, mcpServerNames: ['open-science-images'] }

  await expect(broker.requestPermission(request, { ...context, profile: 'auto' })).resolves.toEqual(
    {
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    }
  )
  expect(emit).not.toHaveBeenCalled()

  const waiting = broker.requestPermission(request, context)
  const pending = broker.getPendingRequests()[0]
  expect(emit).toHaveBeenCalledOnce()
  expect(pending.mcpIdentity).toBe(identity)
  expect(pending.options).toEqual([{ ...request.options[0], scope: 'once' }, request.options[1]])
  await broker.respond({ requestId: pending.requestId, optionId: 'reject-once' })
  await expect(waiting).resolves.toEqual({
    outcome: { outcome: 'selected', optionId: 'reject-once' }
  })
})

describe('issue #3284 shared permission boundary', () => {
  it('hands verified Notebook calls to the host without creating a reusable grant', async () => {
    const emit = vi.fn()
    const broker = new AcpPermissionBroker(emit)
    const request = withTrustedMcpToolIdentity(
      createPermissionRequest(),
      'open-science-notebook/notebook_execute'
    )
    expect(
      await broker.requestPermission(request, {
        profile: 'ask',
        notebookHostAdmission: true,
        mcpServerNames: ['open-science-notebook']
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(emit).not.toHaveBeenCalled()
    expect(broker.listGrants(request.sessionId)).toEqual([])
  })

  it('keeps binding handoff separate from execution and selects only a one-call option', async () => {
    const emit = vi.fn()
    const broker = new AcpPermissionBroker(emit)
    const request = withTrustedMcpToolIdentity(
      createPermissionRequest(),
      'open-science-notebook/notebook_bind_runtime'
    )
    expect(
      await broker.requestPermission(request, {
        profile: 'ask',
        notebookBindingHostAdmission: true
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(emit).not.toHaveBeenCalled()
    expect(broker.listGrants(request.sessionId)).toEqual([])
    const executionFlag = broker.requestPermission(request, {
      profile: 'ask',
      notebookHostAdmission: true
    })
    expect(emit).toHaveBeenCalledTimes(1)
    const pending = broker.getPendingRequests()[0]
    await broker.respond({ requestId: pending.requestId, optionId: 'reject-once' })
    await expect(executionFlag).resolves.toMatchObject({ outcome: { optionId: 'reject-once' } })
  })

  it.each(['notebook_switch_runtime', 'manage_environments', 'unknown_tool'])(
    'does not extend binding handoff to %s',
    async (tool) => {
      const emit = vi.fn()
      const broker = new AcpPermissionBroker(emit)
      const request = withTrustedMcpToolIdentity(
        createPermissionRequest(),
        `open-science-notebook/${tool}`
      )
      const decision = broker.requestPermission(request, {
        profile: 'ask',
        notebookBindingHostAdmission: true
      })
      expect(emit).toHaveBeenCalledTimes(1)
      await broker.respond({
        requestId: broker.getPendingRequests()[0].requestId,
        optionId: 'reject-once'
      })
      await expect(decision).resolves.toMatchObject({ outcome: { optionId: 'reject-once' } })
    }
  )

  it('does not let provider metadata forge a Notebook host handoff', async () => {
    const emit = vi.fn()
    const broker = new AcpPermissionBroker(emit)
    const request = createPermissionRequest()
    request.toolCall.title = 'mcp__open-science-notebook__notebook_execute'
    request.toolCall.rawInput = { notebookHostAdmission: true, code: 'print(1)' }
    const response = broker.requestPermission(request, {
      profile: 'ask',
      notebookHostAdmission: true,
      mcpServerNames: ['open-science-notebook']
    })
    expect(emit).toHaveBeenCalledTimes(1)
    broker.cancelAllPending()
    await response
  })
  it.each(permissionRoutes)(
    'keeps rejection observable but authorizes the next request independently on $modelRoute',
    async (route) => {
      const emit = vi.fn()
      const settled = vi.fn()
      const broker = new AcpPermissionBroker(emit, undefined, undefined, settled)
      const context = {
        ...route,
        mcpServerNames: ['open-science-notebook'],
        promptMessageId: 'same-prompt',
        interactionSequence: 1
      }
      const shellRequest = createPermissionRequest()
      shellRequest.toolCall = {
        toolCallId: 'denied-shell',
        title: 'printf permission-probe',
        kind: 'execute',
        rawInput: { command: 'printf permission-probe' }
      }
      const shell = broker.requestPermission(shellRequest, context)
      const first = broker.getPendingRequests()[0]
      await broker.respond({ requestId: first.requestId, optionId: 'reject-once' })
      expect(await shell).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
      expect(settled).toHaveBeenCalledWith(first.requestId, 'rejected', first)

      const notebookRequest = withTrustedMcpToolIdentity(
        {
          ...createPermissionRequest(),
          toolCall: {
            toolCallId: 'following-notebook',
            title: 'Notebook execution',
            kind: 'execute',
            rawInput: { language: 'python', code: 'print("permission-probe", end="")' }
          }
        },
        'open-science-notebook/notebook_execute'
      )
      const notebook = broker.requestPermission(notebookRequest, context)
      expect(emit).toHaveBeenCalledTimes(2)
      const second = broker.getPendingRequests()[0]
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.toolCallId).toBe('following-notebook')
      expect(JSON.stringify(second)).not.toContain('denied-shell')
      await broker.respond({ requestId: second.requestId, optionId: 'allow-once' })
      expect(await notebook).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
      expect(settled).toHaveBeenLastCalledWith(second.requestId, 'resolved', second)
      expect(broker.getPendingRequests()).toEqual([])
    }
  )
})

// Builds a notebook tool permission request that also offers an "always allow" option.
const createNotebookPermissionRequest = (
  sessionId = 'session-1',
  title = 'mcp__open-science-notebook__notebook_execute',
  rawInput?: unknown
): RequestPermissionRequest => ({
  sessionId,
  toolCall: {
    toolCallId: `tool-${Math.random()}`,
    title,
    status: 'pending',
    rawInput: rawInput ?? { language: 'python' }
  },
  options: [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'allow-always', name: 'Always', kind: 'allow_always' },
    { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' }
  ]
})

// Builds a built-in tool request; provider tool name and execute kind emulate Claude Code metadata.
const createToolPermissionRequest = (
  options: {
    sessionId?: string
    title?: string
    providerToolName?: string
    kind?: RequestPermissionRequest['toolCall']['kind']
    locations?: RequestPermissionRequest['toolCall']['locations']
    rawInput?: unknown
  } = {}
): RequestPermissionRequest => {
  const {
    sessionId = 'session-1',
    title = 'Run tool',
    providerToolName,
    kind,
    locations,
    rawInput
  } = options

  return {
    sessionId,
    toolCall: {
      toolCallId: `tool-${Math.random()}`,
      title,
      status: 'pending',
      kind,
      locations,
      rawInput,
      _meta: providerToolName ? { claudeCode: { toolName: providerToolName } } : undefined
    },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow-always', name: 'Always', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' }
    ]
  }
}

const createCodexCommandPermissionRequest = (
  sessionId = 'session-1'
): RequestPermissionRequest => ({
  sessionId,
  toolCall: {
    toolCallId: `tool-${Math.random()}`,
    title: 'git worktree add -b fix/example ../example main',
    status: 'pending',
    kind: 'execute',
    rawInput: { command: 'git worktree add -b fix/example ../example main' }
  },
  options: [
    { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
    { optionId: 'allow_always', name: 'Allow for Session', kind: 'allow_always' },
    {
      optionId: 'accept_execpolicy_amendment',
      name: 'Allow Commands Starting With `git worktree add`',
      kind: 'allow_always'
    },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
  ]
})

const createCodexExecutePermissionRequest = (command: string): RequestPermissionRequest => {
  const request = createCodexCommandPermissionRequest()
  return {
    ...request,
    toolCall: {
      ...request.toolCall,
      title: command,
      rawInput: { command }
    }
  }
}

// Codex MCP requests send two allow_always variants: a session-scoped one and a persistent one.
const createCodexMcpPermissionRequest = (sessionId = 'session-1'): RequestPermissionRequest => ({
  sessionId,
  toolCall: {
    toolCallId: `tool-${Math.random()}`,
    title: 'mcp.open-science-notebook.notebook_execute',
    status: 'pending',
    rawInput: { language: 'python' }
  },
  options: [
    { optionId: 'allow_session', name: 'Allow for This Session', kind: 'allow_always' },
    { optionId: 'allow_always', name: "Allow and Don't Ask Again", kind: 'allow_always' },
    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'decline', name: 'Decline', kind: 'reject_once' }
  ]
})

const restoredContinuationFixture = async (): Promise<{
  permission: SessionPermissionRuntimeContext
  continuation: RestoredPermissionContinuation
  policy: PermissionPolicyContext
  providerRequest: RequestPermissionRequest
}> => {
  const emitted: EmittedPermissionRequest[] = []
  const broker = new AcpPermissionBroker((request) => emitted.push(request))
  const providerRequest = createToolPermissionRequest({
    title: 'python verify.py',
    providerToolName: 'Bash',
    kind: 'execute',
    rawInput: { command: 'python verify.py' }
  })
  const response = broker.requestPermission(providerRequest, { profile: 'ask', cwd: '/workspace' })
  const request = emitted[0]
  broker.cancelAllPending()
  await response
  const permission = {
    state: 'continuing' as const,
    request,
    originatingPromptMessageId: 'prompt-1',
    fingerprint: permissionRequestFingerprint(request)!,
    categoryKey: resolveCategoryKey(providerRequest, [], true),
    createdAt: 1
  }
  const continuation: RestoredPermissionContinuation = {
    projectId: 'project-1',
    sessionId: request.sessionId,
    requestId: request.requestId,
    promptMessageId: 'prompt-1',
    fingerprint: permission.fingerprint,
    interactionSequence: 7,
    agentFrameId: 'frame-1',
    messageBranchId: 'branch-1',
    isCurrent: () => true,
    released: false,
    handoffStarted: false,
    handedOff: false
  }
  const policy = {
    profile: 'ask' as const,
    cwd: '/workspace',
    projectId: 'project-1',
    promptMessageId: 'prompt-1',
    interactionSequence: 7
  }
  return { permission, continuation, policy, providerRequest }
}

type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: { signal: AbortSignal; requestId: string; toolUseID: string }
) => Promise<
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string }
>

// This is the small public callback contract exercised by the broker. The Claude adapter's
// process and SDK are tested by the dedicated ACP runtime suite instead of being loaded here.
const permissionAgent =
  (
    requestPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
  ): CanUseTool =>
  async (toolName, input, options) => {
    const response = await requestPermission({
      ...createPermissionRequest('issue-3284'),
      toolCall: {
        toolCallId: options.toolUseID,
        title: toolName,
        status: 'pending'
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
      ]
    })
    if (response.outcome.outcome === 'cancelled') throw new Error('Tool use aborted')
    if (
      response.outcome.outcome === 'selected' &&
      /^(?:allow)(?:[-_]|$)/u.test(response.outcome.optionId ?? '')
    )
      return { behavior: 'allow', updatedInput: input }
    const denial = response._meta?.['open-science/permission-denial']
    const message =
      typeof denial === 'object' &&
      denial !== null &&
      !Array.isArray(denial) &&
      (denial as { version?: unknown }).version === 1 &&
      typeof (denial as { reason?: unknown }).reason === 'string' &&
      (denial as { reason: string }).reason.trim().length > 0
        ? (denial as { reason: string }).reason.trim().slice(0, 2048)
        : 'User refused permission to run tool'
    return { behavior: 'deny', message }
  }

describe('issue #3284 permission rejection', () => {
  it.each(['Bash', 'ExitPlanMode'])(
    'explains host-disabled permission prompts in the model-visible %s denial',
    async (toolName) => {
      const emit = vi.fn()
      const broker = new AcpPermissionBroker(emit)
      const canUseTool = permissionAgent((request) =>
        broker.requestPermission(request, {
          profile: 'ask',
          frameworkId: 'claude-code',
          permissionPrompts: 'none'
        })
      )

      const result = await canUseTool(
        toolName,
        { command: 'printf permission-probe' },
        {
          signal: new AbortController().signal,
          requestId: 'host-denied-request',
          toolUseID: 'host-denied-shell'
        }
      )

      expect(emit).not.toHaveBeenCalled()
      expect(result?.behavior).toBe('deny')
      // The host knows why it denied the request. It must not blame an absent user or lose that reason.
      if (result?.behavior !== 'deny') throw new Error('Expected a permission denial')
      expect(result.message).toMatch(/permission prompts.*disabled/i)
    }
  )

  it.each([
    undefined,
    null,
    { version: 2, reason: 'Unsupported version' },
    { version: 1, reason: 42 },
    { version: 1, reason: '   ' }
  ])(
    'retains the generic rejection for absent or unsupported denial metadata: %j',
    async (denial) => {
      const canUseTool = permissionAgent(async () => ({
        outcome: { outcome: 'selected', optionId: 'reject' },
        _meta: { 'open-science/permission-denial': denial }
      }))
      await expect(
        canUseTool(
          'Bash',
          {},
          {
            signal: new AbortController().signal,
            requestId: 'fallback-request',
            toolUseID: 'fallback-tool'
          }
        )
      ).resolves.toEqual({ behavior: 'deny', message: 'User refused permission to run tool' })
    }
  )

  it('characterizes a rejected shell followed by an independently approved Notebook request', async () => {
    const emit = vi.fn()
    const settled = vi.fn()
    const broker = new AcpPermissionBroker(emit, undefined, undefined, settled)
    const canUseTool = permissionAgent((request) =>
      broker.requestPermission(request, {
        profile: 'ask',
        frameworkId: 'claude-code',
        mcpServerNames: ['open-science-notebook'],
        promptMessageId: 'same-prompt',
        interactionSequence: 1
      })
    )
    const signal = new AbortController().signal
    const shell = canUseTool(
      'Bash',
      { command: 'printf permission-probe' },
      {
        signal,
        requestId: 'shell-request',
        toolUseID: 'shell'
      }
    )
    await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await broker.respond({ requestId: emit.mock.calls[0][0].requestId, optionId: 'reject' })
    expect(await shell).toEqual({
      behavior: 'deny',
      message: 'User refused permission to run tool'
    })

    // Deterministically supply the second request from the report. This does not simulate the
    // model deciding to circumvent a denial, and neither harmless payload is actually executed.
    const input = { language: 'python', code: 'print("permission-probe", end="")' }
    const notebook = canUseTool('mcp__open-science-notebook__notebook_execute', input, {
      signal,
      requestId: 'notebook-request',
      toolUseID: 'notebook'
    })
    await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(2))
    await broker.respond({ requestId: emit.mock.calls[1][0].requestId, optionId: 'allow' })
    expect(await notebook).toEqual({ behavior: 'allow', updatedInput: input })
    expect(settled.mock.calls.map((call) => call[1])).toEqual(['rejected', 'resolved'])
    expect(broker.getPendingRequests()).toEqual([])
    expect(signal.aborted).toBe(false)
  })

  it('keeps a cancelled permission distinct from a rejected tool', async () => {
    const canUseTool = permissionAgent(async () => ({
      outcome: { outcome: 'cancelled' },
      _meta: {
        'open-science/permission-denial': { version: 1, reason: 'Must not replace cancellation' }
      }
    }))
    await expect(
      canUseTool(
        'Bash',
        { command: 'printf permission-probe' },
        {
          signal: new AbortController().signal,
          requestId: 'cancelled-request',
          toolUseID: 'cancelled-shell'
        }
      )
    ).rejects.toThrow('Tool use aborted')
  })

  it('does not let denial metadata change an allow decision', async () => {
    const canUseTool = permissionAgent(async () => ({
      outcome: { outcome: 'selected', optionId: 'allow' },
      _meta: { 'open-science/permission-denial': { version: 1, reason: 'Not a rejection' } }
    }))
    const input = { command: 'printf permission-probe' }
    await expect(
      canUseTool('Bash', input, {
        signal: new AbortController().signal,
        requestId: 'allowed-request',
        toolUseID: 'allowed-tool'
      })
    ).resolves.toEqual({ behavior: 'allow', updatedInput: input })
  })

  it('bounds and trims model-visible denial feedback', async () => {
    const reason = 'x'.repeat(3000)
    const canUseTool = permissionAgent(async () => ({
      outcome: { outcome: 'selected', optionId: 'reject' },
      _meta: { 'open-science/permission-denial': { version: 1, reason: `  ${reason}  ` } }
    }))
    await expect(
      canUseTool(
        'Bash',
        {},
        {
          signal: new AbortController().signal,
          requestId: 'bounded-request',
          toolUseID: 'bounded-tool'
        }
      )
    ).resolves.toEqual({ behavior: 'deny', message: 'x'.repeat(2048) })
  })
})

describe('ACP permission broker', () => {
  it.each(permissionRoutes)(
    'allows scoped Schedule calls in Auto and limits unattended Ask calls on $modelRoute',
    async (route) => {
      const emit = vi.fn()
      const persist = vi.fn(async () => true)
      const broker = new AcpPermissionBroker(emit, undefined, undefined, undefined, {
        persist,
        settleLive: vi.fn()
      })
      for (const tool of [
        'list_schedules',
        'manage_current_schedule',
        'create_schedule',
        'update_schedule',
        'close_schedule'
      ]) {
        const raw = createToolPermissionRequest({
          providerToolName: 'mcp__open_science_schedule__' + tool,
          kind: 'other',
          rawInput: {}
        })
        const request = withTrustedMcpToolIdentity(raw, 'open-science-schedule/' + tool)
        await expect(
          broker.requestPermission(request, {
            ...route,
            profile: 'auto',
            mcpServerNames: ['open-science-schedule']
          })
        ).resolves.toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
        const response = await broker.requestPermission(request, {
          ...route,
          permissionPrompts: 'none',
          mcpServerNames: ['open-science-schedule']
        })
        expect(response.outcome).toEqual({
          outcome: 'selected',
          optionId: ['list_schedules', 'manage_current_schedule'].includes(tool)
            ? 'allow-once'
            : 'reject-once'
        })
      }
      expect(emit).not.toHaveBeenCalled()
      expect(persist).not.toHaveBeenCalled()
      expect(broker.getPendingRequests()).toEqual([])
    }
  )
  it.each(permissionRoutes)(
    'denies unapproved $modelRoute tools without parking or persisting unattended work',
    async ({ frameworkId, modelRoute }) => {
      const emit = vi.fn()
      const settled = vi.fn()
      const persist = vi.fn(async () => true)
      const broker = new AcpPermissionBroker(emit, undefined, undefined, settled, {
        persist,
        settleLive: vi.fn()
      })
      const request = createToolPermissionRequest({
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'unknown-mutation' }
      })
      await expect(
        broker.requestPermission(request, {
          profile: 'ask',
          frameworkId,
          modelRoute,
          permissionPrompts: 'none',
          projectId: 'p',
          promptMessageId: 'm'
        })
      ).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'reject-once' },
        ...(frameworkId === 'claude-code'
          ? {
              _meta: {
                'open-science/permission-denial': {
                  version: 1,
                  reason:
                    'Permission prompts are disabled for this execution, so the host cannot request the approval required to run this tool.'
                }
              }
            }
          : {})
      })
      expect(settled).toHaveBeenCalledWith(
        expect.any(String),
        'rejected',
        expect.objectContaining({ toolCallId: request.toolCall.toolCallId })
      )
      expect(emit).not.toHaveBeenCalled()
      expect(persist).not.toHaveBeenCalled()
      expect(broker.getPendingRequests()).toEqual([])
      // A subsequent interactive request still waits: policy is scoped to one execution.
      const next = broker.requestPermission(request, { profile: 'ask', frameworkId })
      await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce())
      await broker.respond({ requestId: emit.mock.calls[0][0].requestId, cancelled: true })
      await next
    }
  )

  it('keeps full and conservative auto authorization effective without prompts', async () => {
    const emit = vi.fn()
    const broker = new AcpPermissionBroker(emit)
    const request = createToolPermissionRequest({
      providerToolName: 'Read',
      kind: 'read',
      rawInput: { file_path: '/workspace/file.txt' },
      locations: [{ path: '/workspace/file.txt' }]
    })
    for (const profile of ['full', 'auto'] as const) {
      await expect(
        broker.requestPermission(request, {
          profile,
          cwd: '/workspace',
          autoReviewStrategy: 'conservative',
          permissionPrompts: 'none'
        })
      ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    }
    expect(emit).not.toHaveBeenCalled()
  })

  it('denies app approvals and cancels providers with no rejection option', async () => {
    const emit = vi.fn()
    const settled = vi.fn()
    const broker = new AcpPermissionBroker(emit, undefined, undefined, settled)
    await expect(
      broker.requestAppApproval({
        sessionId: 's',
        title: 'Change specialist',
        rawInput: {},
        permissionPrompts: 'none'
      })
    ).resolves.toBe(false)
    const request = createToolPermissionRequest()
    request.options = request.options.filter((option) => !option.kind.startsWith('reject'))
    await expect(
      broker.requestPermission(request, { profile: 'ask', permissionPrompts: 'none' })
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(settled).toHaveBeenLastCalledWith(expect.any(String), 'cancelled', expect.any(Object))
    expect(emit).not.toHaveBeenCalled()
  })

  it('persists a prompt-bound request before publishing it and clears authority before release', async () => {
    const emitted: EmittedPermissionRequest[] = []
    let finishPersist!: (persisted: boolean) => void
    const persist = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishPersist = resolve
        })
    )
    const settleLive = vi.fn(async () => undefined)
    const broker = new AcpPermissionBroker(
      (request) => emitted.push(request),
      undefined,
      undefined,
      undefined,
      { persist, settleLive }
    )
    const providerResponse = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python verify.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python verify.py' }
      }),
      {
        profile: 'ask',
        cwd: '/workspace',
        projectId: 'project-1',
        promptMessageId: 'prompt-1'
      }
    )

    expect(persist).toHaveBeenCalledOnce()
    expect(emitted).toEqual([])
    expect(broker.hasDurablePendingForSession('session-1')).toBe(false)

    finishPersist(true)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(emitted).toHaveLength(1)
    expect(emitted[0].durable).toBe(true)
    expect(broker.hasDurablePendingForSession('session-1')).toBe(true)
    const reject = emitted[0].options.find((option) => option.kind === 'reject_once')
    await broker.respond({ requestId: emitted[0].requestId, optionId: reject?.optionId })

    expect(settleLive).toHaveBeenCalledOnce()
    await expect(providerResponse).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' }
    })
  })

  it.each(['cancelForSession', 'cancelAllPending', 'abandonAllPending'] as const)(
    'A01: %s cancels an allow-once response waiting for settleLive',
    async (cancelMethod) => {
      let publish!: (request: EmittedPermissionRequest) => void
      const published = new Promise<EmittedPermissionRequest>((resolve) => {
        publish = resolve
      })
      let enterSettlement!: () => void
      const settlementEntered = new Promise<void>((resolve) => {
        enterSettlement = resolve
      })
      let finishSettlement!: () => void
      const settlement = new Promise<void>((resolve) => {
        finishSettlement = resolve
      })
      const settleLive = vi.fn(() => {
        enterSettlement()
        return settlement
      })
      const onSettled = vi.fn()
      const broker = new AcpPermissionBroker(publish, undefined, undefined, onSettled, {
        persist: vi.fn(async () => true),
        settleLive
      })
      const released = vi.fn()
      const providerResponse = broker.requestPermission(createPermissionRequest(), {
        profile: 'ask',
        projectId: 'project-1',
        promptMessageId: 'prompt-1'
      })
      void providerResponse.then(released)
      const request = await published
      expect(request.durable).toBe(true)
      const queuedResponse = broker.requestPermission(createPermissionRequest(), {
        profile: 'ask',
        projectId: 'project-1',
        promptMessageId: 'prompt-1'
      })
      const response = broker.respond({ requestId: request.requestId, optionId: 'allow-once' })
      await settlementEntered
      expect(released).not.toHaveBeenCalled()

      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (cancelMethod === 'cancelForSession') broker.cancelForSession('session-1')
        else broker[cancelMethod]()
      }
      await Promise.resolve()
      expect.soft(released).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } })
      finishSettlement()
      await response
      await expect(queuedResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
      const result = await providerResponse

      expect(settleLive).toHaveBeenCalledOnce()
      expect(released).toHaveBeenCalledOnce()
      const requestSettlements = onSettled.mock.calls.filter(([id]) => id === request.requestId)
      expect(requestSettlements.length).toBeLessThanOrEqual(1)
      expect(broker.getPendingRequests()).toEqual([])
      await expect(
        broker.respond({ requestId: request.requestId, optionId: 'allow-once' })
      ).resolves.toBe(false)
      expect.soft(result).toEqual({ outcome: { outcome: 'cancelled' } })
      expect
        .soft(requestSettlements.map(([, state]) => state))
        .toEqual(cancelMethod === 'abandonAllPending' ? [] : ['cancelled'])
    }
  )

  it.each(['cancelForSession', 'cancelAllPending', 'abandonAllPending'] as const)(
    'A01: a settlement failure after %s preserves a replacement session queue',
    async (cancelMethod) => {
      const emitted: EmittedPermissionRequest[] = []
      let enterSettlement!: () => void
      const settlementEntered = new Promise<void>((resolve) => {
        enterSettlement = resolve
      })
      let failSettlement!: (error: Error) => void
      const settlement = new Promise<void>((_, reject) => {
        failSettlement = reject
      })
      const settleLive = vi
        .fn(async (): Promise<void> => undefined)
        .mockImplementationOnce(() => {
          enterSettlement()
          return settlement
        })
      const onSettled = vi.fn()
      const persist = vi.fn(async () => true)
      const broker = new AcpPermissionBroker(
        (request) => emitted.push(request),
        undefined,
        undefined,
        onSettled,
        { persist, settleLive }
      )
      const policy = {
        profile: 'ask' as const,
        projectId: 'project-1',
        promptMessageId: 'prompt-1'
      }
      const oldProvider = broker.requestPermission(createPermissionRequest(), policy)
      await new Promise<void>((resolve) => setImmediate(resolve))
      const oldRequest = emitted[0]
      const oldResponse = broker.respond({
        requestId: oldRequest.requestId,
        optionId: 'allow-once'
      })
      const oldFailure = expect(oldResponse).rejects.toThrow(
        'Permission decision could not be persisted'
      )
      await settlementEntered
      if (cancelMethod === 'cancelForSession') broker.cancelForSession('session-1')
      else broker[cancelMethod]()

      const replacement = broker.requestPermission(createPermissionRequest(), policy)
      const queued = broker.requestPermission(createPermissionRequest(), policy)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(emitted).toHaveLength(cancelMethod === 'abandonAllPending' ? 2 : 1)
      failSettlement(new Error('old disk write failed'))
      await oldFailure
      await expect(oldProvider).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
      expect
        .soft(onSettled.mock.calls.map(([, state]) => state))
        .toEqual(cancelMethod === 'abandonAllPending' ? [] : ['cancelled'])
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect.soft(emitted).toHaveLength(2)

      if (emitted[1])
        await broker.respond({ requestId: emitted[1].requestId, optionId: 'allow-once' })
      await expect
        .soft(replacement)
        .resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect.soft(emitted).toHaveLength(3)
      if (emitted[2])
        await broker.respond({ requestId: emitted[2].requestId, optionId: 'allow-once' })
      await expect(queued).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' }
      })
      expect(persist).toHaveBeenCalledTimes(3)
      expect(settleLive).toHaveBeenCalledTimes(3)
      expect(broker.getPendingRequests()).toEqual([])
      await expect(
        broker.respond({ requestId: oldRequest.requestId, optionId: 'allow-once' })
      ).resolves.toBe(false)
    }
  )

  it('serializes durable permission requests for the same session', async () => {
    const emitted: EmittedPermissionRequest[] = []
    let activeRequestId: string | undefined
    const persist = vi.fn(async (candidate: DurablePermissionWaitCandidate) => {
      if (activeRequestId) {
        throw new Error('Another durable permission request already owns this Session.')
      }
      activeRequestId = candidate.request.requestId
      return true
    })
    const settleLive = vi.fn(async (candidate: DurablePermissionWaitCandidate) => {
      expect(activeRequestId).toBe(candidate.request.requestId)
      activeRequestId = undefined
    })
    const broker = new AcpPermissionBroker(
      (request) => emitted.push(request),
      undefined,
      undefined,
      undefined,
      { persist, settleLive }
    )
    const policy = {
      profile: 'ask' as const,
      frameworkId: 'codex' as const,
      cwd: '/workspace',
      projectId: 'project-1',
      promptMessageId: 'prompt-1'
    }

    const first = broker.requestPermission(
      createCodexExecutePermissionRequest('python first.py'),
      policy
    )
    const second = broker.requestPermission(
      createCodexExecutePermissionRequest('python second.py'),
      policy
    )

    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(emitted.map(({ title }) => title)).toEqual(['python first.py'])
    expect(broker.getPendingRequests().map(({ title }) => title)).toEqual(['python first.py'])

    await broker.respond({
      requestId: emitted[0].requestId,
      optionId: emitted[0].options.find((option) => option.kind === 'allow_once')?.optionId
    })
    await expect(first).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' }
    })

    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(emitted.map(({ title }) => title)).toEqual(['python first.py', 'python second.py'])
    expect(broker.getPendingRequests().map(({ title }) => title)).toEqual(['python second.py'])

    await broker.respond({ requestId: emitted[1].requestId, cancelled: true })
    await expect(second).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(persist).toHaveBeenCalledTimes(2)
    expect(settleLive).toHaveBeenCalledTimes(2)
  })

  it('cancels queued durable permission requests without persisting or publishing them', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const persist = vi.fn(async () => true)
    const settleLive = vi.fn(async () => undefined)
    const broker = new AcpPermissionBroker(
      (request) => emitted.push(request),
      undefined,
      undefined,
      undefined,
      { persist, settleLive }
    )
    const policy = {
      profile: 'ask' as const,
      frameworkId: 'codex' as const,
      cwd: '/workspace',
      projectId: 'project-1',
      promptMessageId: 'prompt-1'
    }
    const first = broker.requestPermission(
      createCodexExecutePermissionRequest('python first.py'),
      policy
    )
    const second = broker.requestPermission(
      createCodexExecutePermissionRequest('python second.py'),
      policy
    )

    await new Promise<void>((resolve) => setImmediate(resolve))
    broker.cancelForSession('session-1')

    await expect(first).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await expect(second).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(persist).toHaveBeenCalledOnce()
    expect(settleLive).toHaveBeenCalledOnce()
    expect(emitted.map(({ title }) => title)).toEqual(['python first.py'])
    expect(broker.getPendingRequests()).toEqual([])
  })

  it('abandons a durable provider RPC during teardown without settling its restored card', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const settleLive = vi.fn(async () => undefined)
    const onSettled = vi.fn()
    const broker = new AcpPermissionBroker(
      (request) => emitted.push(request),
      undefined,
      undefined,
      onSettled,
      { persist: vi.fn(async () => true), settleLive }
    )
    const providerResponse = broker.requestPermission(createPermissionRequest(), {
      profile: 'ask',
      cwd: '/workspace',
      projectId: 'project-1',
      promptMessageId: 'prompt-1'
    })
    await new Promise<void>((resolve) => setImmediate(resolve))

    broker.abandonAllPending()

    await expect(providerResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(settleLive).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
    expect(broker.getPendingRequests()).toEqual([])
  })

  it.each(['match', 'miss'] as const)(
    'cancels a late registry %s after its restored continuation ends',
    async (result) => {
      const { permission, continuation, policy } = await restoredContinuationFixture()
      const emitted = vi.fn()
      const persist = vi.fn(async () => true)
      let complete!: (value: Awaited<ReturnType<PermissionGrantRegistry['resolve']>>) => void
      const resolve = vi.fn(
        () =>
          new Promise<Awaited<ReturnType<PermissionGrantRegistry['resolve']>>>((done) => {
            complete = done
          })
      )
      const registry = { resolve } as unknown as PermissionGrantRegistry
      const broker = new AcpPermissionBroker(emitted, undefined, registry, undefined, {
        persist,
        settleLive: vi.fn(async () => undefined)
      })
      await broker.prepareRestoredDecision(
        permission,
        permission.request.options[0],
        'project-1',
        continuation
      )
      const response = broker.requestPermission(
        withTrustedMcpToolIdentity(
          createNotebookPermissionRequest(
            'session-1',
            'mcp__open-science-notebook__notebook_execute',
            { language: 'python', code: 'print(2)' }
          ),
          'open-science-notebook/notebook_execute'
        ),
        { ...policy, mcpServerNames: ['open-science-notebook'] }
      )
      expect(resolve).toHaveBeenCalledOnce()
      continuation.isCurrent = () => false
      complete(
        result === 'match'
          ? {
              matchedScope: 'project',
              grant: {
                id: 'grant',
                capability: { kind: 'execution', key: 'python' },
                scope: { kind: 'project', projectId: 'project-1' },
                revision: 1
              }
            }
          : undefined
      )
      await expect(response).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
      expect(continuation.released).toBe(false)
      expect(persist).not.toHaveBeenCalled()
      expect(emitted).not.toHaveBeenCalled()
    }
  )

  it('does not reuse a restored Once in a different admitted interaction', async () => {
    const { permission, continuation, policy, providerRequest } =
      await restoredContinuationFixture()
    const emitted = vi.fn()
    const broker = new AcpPermissionBroker(emitted)
    await broker.prepareRestoredDecision(
      permission,
      permission.request.options[0],
      'project-1',
      continuation
    )
    await expect(
      broker.requestPermission(providerRequest, { ...policy, interactionSequence: 8 })
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(continuation.released).toBe(false)
    expect(emitted).not.toHaveBeenCalled()
    await expect(broker.requestPermission(providerRequest, policy)).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(continuation.released).toBe(true)
  })

  it('does not clear a new restored decision when an older continuation finishes', async () => {
    const { permission, continuation, policy, providerRequest } =
      await restoredContinuationFixture()
    const broker = new AcpPermissionBroker(vi.fn())
    await broker.prepareRestoredDecision(
      permission,
      permission.request.options[0],
      'project-1',
      continuation
    )
    const next = { ...continuation }
    await broker.prepareRestoredDecision(
      permission,
      permission.request.options[0],
      'project-1',
      next
    )
    expect(broker.clearRestoredDecision('session-1', continuation)).toBe(false)
    await expect(broker.requestPermission(providerRequest, policy)).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(next.released).toBe(true)
    expect(continuation.released).toBe(false)
  })

  it('releases a restored allow-once only for the exact parked tool fingerprint', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const originalRequest = createToolPermissionRequest({
      title: 'python verify.py',
      providerToolName: 'Bash',
      kind: 'execute',
      rawInput: { command: 'python verify.py' }
    })
    const originalProviderResponse = broker.requestPermission(originalRequest, {
      profile: 'ask',
      cwd: '/workspace'
    })
    const original = emitted[0]
    const fingerprint = permissionRequestFingerprint(original)
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/)
    broker.cancelAllPending()
    await expect(originalProviderResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await broker.prepareRestoredDecision(
      {
        state: 'pending',
        request: original,
        originatingPromptMessageId: 'prompt-1',
        fingerprint: fingerprint!,
        categoryKey: resolveCategoryKey(originalRequest, [], true),
        createdAt: 1
      },
      original.options.find((option) => option.scope === 'once'),
      'project-1'
    )

    const mismatch = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python verify.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python different.py' }
      }),
      { profile: 'ask', cwd: '/workspace' }
    )
    expect(emitted).toHaveLength(2)
    await broker.respond({ requestId: emitted[1].requestId, cancelled: true })
    await expect(mismatch).resolves.toEqual({ outcome: { outcome: 'cancelled' } })

    const exact = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python verify.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python verify.py' }
      }),
      { profile: 'ask', cwd: '/workspace' }
    )
    await expect(exact).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(emitted).toHaveLength(2)
  })

  it('does not consume a restored WSL2 allow-once after the Shell backend changes', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createNotebookPermissionRequest(
      'session-1',
      'mcp__open-science-notebook__bash_execute',
      { command: 'pwd' }
    )
    const originalResponse = broker.requestPermission(request, {
      profile: 'ask',
      notebookShellRuntime: 'wsl2-bash'
    })
    const original = emitted[0]
    broker.cancelAllPending()
    await expect(originalResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await broker.prepareRestoredDecision(
      {
        state: 'pending',
        request: original,
        originatingPromptMessageId: 'prompt-1',
        fingerprint: permissionRequestFingerprint(original)!,
        categoryKey: resolveCategoryKey(request, [], true, 'wsl2-bash'),
        createdAt: 1
      },
      original.options.find((option) => option.scope === 'once'),
      'project-1'
    )

    const afterSwitch = broker.requestPermission(request, {
      profile: 'ask',
      notebookShellRuntime: 'powershell'
    })

    expect(emitted).toHaveLength(2)
    await broker.respond({ requestId: emitted[1].requestId, cancelled: true })
    await expect(afterSwitch).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('replays a legacy runtime-invariant Notebook allow-once without a category', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createNotebookPermissionRequest(
      'session-1',
      'mcp__open-science-notebook__notebook_execute',
      { language: 'python', code: 'print(1)' }
    )
    const originalResponse = broker.requestPermission(request, { profile: 'ask' })
    const original = emitted[0]
    broker.cancelAllPending()
    await expect(originalResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await broker.prepareRestoredDecision(
      {
        state: 'pending',
        request: original,
        originatingPromptMessageId: 'prompt-1',
        fingerprint: permissionRequestFingerprint(original)!,
        createdAt: 1
      },
      original.options.find((option) => option.scope === 'once'),
      'project-1'
    )

    await expect(broker.requestPermission(request, { profile: 'ask' })).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(emitted).toHaveLength(1)
  })

  it.each([
    ['default Bash', {}],
    ['PowerShell', { notebookShellRuntime: 'powershell' as const }],
    ['WSL2 Bash', { notebookShellRuntime: 'wsl2-bash' as const }],
    [
      'a qualified WSL2 profile',
      {
        notebookShellRuntime: 'wsl2-bash' as const,
        notebookShellRuntimeQualifier: 'wsl2-bash@wsl2-aaaaaaaaaaaaaaaaaaaaaaaa'
      }
    ]
  ])(
    'does not consume a legacy Shell allow-once without a recorded runtime category for %s',
    async (_runtime, policyContext) => {
      const emitted: EmittedPermissionRequest[] = []
      const broker = new AcpPermissionBroker((request) => emitted.push(request))
      const request = createNotebookPermissionRequest(
        'session-1',
        'mcp__open-science-notebook__bash_execute',
        { command: 'pwd' }
      )
      const originalResponse = broker.requestPermission(request, {
        profile: 'ask',
        ...policyContext
      })
      const original = emitted[0]
      broker.cancelAllPending()
      await expect(originalResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
      await broker.prepareRestoredDecision(
        {
          state: 'pending',
          request: original,
          originatingPromptMessageId: 'prompt-1',
          fingerprint: permissionRequestFingerprint(original)!,
          createdAt: 1
        },
        original.options.find((option) => option.scope === 'once'),
        'project-1'
      )

      const replay = broker.requestPermission(request, {
        profile: 'ask',
        ...policyContext
      })

      expect(emitted).toHaveLength(2)
      await broker.respond({ requestId: emitted[1].requestId, cancelled: true })
      await expect(replay).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    }
  )

  it('does not consume a restored WSL2 allow-once after the activated profile changes', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createNotebookPermissionRequest(
      'session-1',
      'mcp__open-science-notebook__bash_execute',
      { command: 'pwd' }
    )
    const profileA = 'wsl2-bash@wsl2-aaaaaaaaaaaaaaaaaaaaaaaa'
    const profileB = 'wsl2-bash@wsl2-bbbbbbbbbbbbbbbbbbbbbbbb'
    const originalResponse = broker.requestPermission(request, {
      profile: 'ask',
      notebookShellRuntime: 'wsl2-bash',
      notebookShellRuntimeQualifier: profileA
    })
    const original = emitted[0]
    broker.cancelAllPending()
    await expect(originalResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await broker.prepareRestoredDecision(
      {
        state: 'pending',
        request: original,
        originatingPromptMessageId: 'prompt-1',
        fingerprint: permissionRequestFingerprint(original)!,
        categoryKey: resolveCategoryKey(request, [], true, profileA),
        createdAt: 1
      },
      original.options.find((option) => option.scope === 'once'),
      'project-1'
    )

    const afterSwitch = broker.requestPermission(request, {
      profile: 'ask',
      notebookShellRuntime: 'wsl2-bash',
      notebookShellRuntimeQualifier: profileB
    })

    expect(emitted).toHaveLength(2)
    await broker.respond({ requestId: emitted[1].requestId, cancelled: true })
    await expect(afterSwitch).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('projects legacy command-group grants as readable shell grants', () => {
    const store = new ConversationPermissionGrantStore()
    const categoryKey = `shell-group:argv-prefix:sha256:v1:${'a'.repeat(64)}`

    store.remember('session-1', categoryKey)

    expect(store.snapshot()).toEqual({
      'session-1': [{ categoryKey, kind: 'shell', label: 'Command group', scope: 'session' }]
    })
  })

  it('routes an app-owned Specialist card through the existing approve and decline responder', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const approved = broker.requestAppApproval({
      sessionId: 'session-specialist',
      title: 'Switch to Data Analyst?',
      rawInput: { specialistApproval: { kind: 'switch', targetName: 'Data Analyst' } }
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      sessionId: 'session-specialist',
      title: 'Switch to Data Analyst?',
      rawInput: { specialistApproval: { kind: 'switch', targetName: 'Data Analyst' } }
    })
    await broker.respond({
      requestId: emitted[0].requestId,
      optionId: emitted[0].options.find((option) => option.kind === 'allow_once')?.optionId
    })
    await expect(approved).resolves.toBe(true)

    const declined = broker.requestAppApproval({
      sessionId: 'session-specialist',
      title: 'Switch to Data Analyst?',
      rawInput: { specialistApproval: { kind: 'switch', targetName: 'Data Analyst' } }
    })
    await broker.respond({
      requestId: emitted[1].requestId,
      optionId: emitted[1].options.find((option) => option.kind === 'reject_once')?.optionId
    })
    await expect(declined).resolves.toBe(false)
  })

  it.each(['ask', 'auto', 'full'] as const)(
    'requires a human one-time attachment decision under %s',
    async (profile) => {
      const broker = new AcpPermissionBroker(() => {})
      await broker.applyPermissionProfile('session', {
        selectedProfile: profile,
        effectiveProfile: profile,
        availableModeIds: [],
        fullAccessAvailable: true,
        autoReviewStrategy: 'conservative'
      })
      const decision = broker.requestAppPermission({
        sessionId: 'session',
        title: 'Attachments',
        rawInput: null,
        attachmentReview: {
          sessionTitle: 'Lab',
          files: [
            {
              name: 'report.pdf',
              kind: 'artifact',
              version: 1,
              size: 5,
              folders: [],
              existing: false
            }
          ]
        },
        options: [
          { optionId: 'add', kind: 'allow_once', scope: 'once', name: 'Add' },
          { optionId: 'cancel', kind: 'reject_once', name: 'Cancel' }
        ]
      })
      const [pending] = broker.getPendingRequests()
      expect(pending.attachmentReview?.sessionTitle).toBe('Lab')
      expect(broker.getTaskPermissions('session', 'prompt')).toEqual([])
      const response = { requestId: pending.requestId, optionId: 'add' }
      await expect(broker.respond(response)).resolves.toBe(true)
      await expect(decision).resolves.toBe('add')
      await expect(broker.respond(response)).resolves.toBe(false)
    }
  )

  it('returns custom app-owned decisions and cancels them with their command lifecycle', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const controller = new AbortController()

    const selected = broker.requestAppPermission({
      sessionId: 'session-network',
      title: 'Connect to data.example.org?',
      rawInput: {
        notebookNetworkApproval: { hostname: 'data.example.org', port: 443, runtime: 'python' }
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once', scope: 'once' },
        {
          optionId: 'always-allow',
          name: 'Global',
          kind: 'allow_always',
          scope: 'global'
        },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
      ],
      signal: controller.signal
    })
    expect(emitted[0]).toMatchObject({
      sessionId: 'session-network',
      appOwned: true,
      title: 'Connect to data.example.org?',
      options: [{ optionId: 'allow-once' }, { optionId: 'always-allow' }, { optionId: 'deny' }]
    })
    await broker.respond({ requestId: emitted[0].requestId, optionId: 'always-allow' })
    await expect(selected).resolves.toBe('always-allow')

    const cancelled = broker.requestAppPermission({
      sessionId: 'session-network',
      title: 'Connect to other.example.org?',
      rawInput: { notebookNetworkApproval: { hostname: 'other.example.org', runtime: 'bash' } },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once', scope: 'once' }],
      signal: controller.signal
    })
    controller.abort()
    await expect(cancelled).resolves.toBeUndefined()
    expect(broker.getPendingRequests()).toEqual([])
  })

  it('re-evaluates pending tool requests after a live profile change without approving app actions', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const policy = { profile: 'ask' as const, cwd: '/workspace' }

    const read = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Read notes.md',
        providerToolName: 'Read',
        kind: 'read',
        locations: [{ path: 'notes.md' }]
      }),
      policy
    )
    const shell = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python train.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python train.py' }
      }),
      policy
    )
    const appApproval = broker.requestAppApproval({
      sessionId: 'session-1',
      title: 'Switch specialist?',
      rawInput: { specialistApproval: { kind: 'switch' } }
    })

    await broker.applyPermissionProfile('session-1', {
      selectedProfile: 'auto',
      effectiveProfile: 'auto',
      availableModeIds: [],
      autoReviewStrategy: 'conservative',
      fullAccessAvailable: true
    })
    await expect(read).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(broker.getPendingRequests().map(({ title }) => title)).toEqual([
      'python train.py',
      'Switch specialist?'
    ])

    await broker.applyPermissionProfile('session-1', {
      selectedProfile: 'full',
      effectiveProfile: 'full',
      availableModeIds: [],
      fullAccessAvailable: true
    })
    await expect(shell).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(broker.getPendingRequests().map(({ title }) => title)).toEqual(['Switch specialist?'])

    const appRequest = emitted.find(({ title }) => title === 'Switch specialist?')!
    await broker.respond({
      requestId: appRequest.requestId,
      optionId: appRequest.options.find(({ kind }) => kind === 'reject_once')?.optionId
    })
    await expect(appApproval).resolves.toBe(false)
  })

  it('applies a live profile to new provider requests after the pending snapshot', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const policy = { profile: 'ask' as const, cwd: '/workspace' }
    const existing = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python existing.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python existing.py' }
      }),
      policy
    )

    const profileChange = broker.applyPermissionProfile('session-1', {
      selectedProfile: 'full',
      effectiveProfile: 'full',
      availableModeIds: [],
      fullAccessAvailable: true
    })
    const capabilityLess = broker.requestPermission(
      createToolPermissionRequest({ title: 'Unclassified provider tool', kind: 'other' }),
      policy
    )
    const legacyCategory = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python late.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python late.py' }
      }),
      policy
    )

    await expect(capabilityLess).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    await expect(legacyCategory).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    await profileChange
    await expect(existing).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(emitted.map(({ title }) => title)).toEqual(['python existing.py'])
    expect(broker.getPendingRequests()).toEqual([])
  })

  it('uses a live Ask profile for a delayed request carrying a stale Full policy', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    await broker.applyPermissionProfile('session-1', {
      selectedProfile: 'full',
      effectiveProfile: 'full',
      availableModeIds: [],
      fullAccessAvailable: true
    })

    const profileChange = broker.applyPermissionProfile('session-1', {
      selectedProfile: 'ask',
      effectiveProfile: 'ask',
      availableModeIds: [],
      fullAccessAvailable: true
    })
    const delayed = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python delayed.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python delayed.py' }
      }),
      { profile: 'full', cwd: '/workspace' }
    )

    await profileChange
    expect(emitted.map(({ title }) => title)).toEqual(['python delayed.py'])
    expect(broker.getPendingRequests()).toHaveLength(1)
    broker.cancelAllPending()
    await expect(delayed).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('stops releasing pending requests when a live profile change is superseded', async () => {
    const broker = new AcpPermissionBroker(() => undefined)
    const policy = { profile: 'ask' as const, cwd: '/workspace' }
    const first = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python first.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python first.py' }
      }),
      policy
    )
    const second = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python second.py',
        providerToolName: 'Bash',
        kind: 'execute',
        rawInput: { command: 'python second.py' }
      }),
      policy
    )
    let current = true
    void first.then(() => {
      current = false
    })

    await broker.applyPermissionProfile(
      'session-1',
      {
        selectedProfile: 'full',
        effectiveProfile: 'full',
        availableModeIds: [],
        fullAccessAvailable: true
      },
      () => current
    )

    await expect(first).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(broker.getPendingRequests().map(({ title }) => title)).toEqual(['python second.py'])
    broker.cancelAllPending()
    await expect(second).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('keeps session grants app-owned while the Agent receives one-shot approvals', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const firstResponse = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python train.py',
        providerToolName: 'Bash',
        rawInput: { command: 'python train.py' }
      })
    )
    const sessionOption = emitted[0].options.find((option) => option.scope === 'session')

    expect(sessionOption).toMatchObject({ name: 'This session', scope: 'session' })
    expect(emitted[0].options.some((option) => option.optionId === 'allow-always')).toBe(false)

    broker.respond({ requestId: emitted[0].requestId, optionId: sessionOption?.optionId })

    await expect(firstResponse).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(broker.listGrants('session-1')).toEqual([expect.objectContaining({ scope: 'session' })])

    await expect(
      broker.requestPermission(
        createToolPermissionRequest({
          title: 'python train.py',
          providerToolName: 'Bash',
          rawInput: { command: 'python train.py' }
        })
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(emitted).toHaveLength(1)
  })

  it('offers no session scope when the permission category is not stable', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(createToolPermissionRequest({ title: 'Run tool' }))

    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual(['once'])
  })

  it('offers an app-owned session scope without a native remember option', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createToolPermissionRequest({
      title: 'python train.py',
      providerToolName: 'Bash',
      rawInput: { command: 'python train.py' }
    })
    request.options = request.options.filter((option) => option.kind !== 'allow_always')

    const response = broker.requestPermission(request)

    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual([
      'once',
      'session'
    ])
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await expect(response).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
  })

  it('offers a conversation scope for a stable file operation without target locations', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(
      createToolPermissionRequest({
        title: 'Write report.md',
        providerToolName: 'Write',
        kind: 'edit'
      })
    )

    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual([
      'once',
      'session'
    ])
  })

  it('routes verified OpenCode native skill loading through managed approval without a grant', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const skillRequest = (): RequestPermissionRequest =>
      withTrustedNativeToolIdentity(
        createToolPermissionRequest({ title: 'skill', kind: 'other', rawInput: {} }),
        'opencode/skill'
      )

    const response = broker.requestPermission(skillRequest(), {
      profile: 'ask',
      frameworkId: 'opencode'
    })
    expect(emitted).toHaveLength(1)
    await broker.respond({ requestId: emitted[0].requestId, optionId: 'allow-once' })
    await expect(response).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('keeps non-OpenCode and unknown OpenCode tools on the normal approval path', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(
      createToolPermissionRequest({ title: 'skill', kind: 'other', rawInput: {} }),
      { profile: 'ask', frameworkId: 'claude-code' }
    )
    void broker.requestPermission(
      createToolPermissionRequest({ title: 'unknown capability', kind: 'other', rawInput: {} }),
      { profile: 'ask', frameworkId: 'opencode' }
    )
    void broker.requestPermission(
      createToolPermissionRequest({ title: 'skill', kind: 'other', rawInput: {} }),
      { profile: 'ask', frameworkId: 'opencode' }
    )

    expect(emitted).toHaveLength(3)
  })

  it('requires a stable server and tool identity before offering MCP session scope', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(
      createToolPermissionRequest({ title: 'open-science-notebook', kind: 'execute' }),
      { profile: 'ask', mcpServerNames: ['open-science-notebook'] }
    )

    expect(emitted[0]).toMatchObject({ isMcp: true })
    expect(emitted[0]).not.toHaveProperty('mcpIdentity')
    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual(['once'])
  })

  it('preserves structured tool metadata for risk-aware approval UI', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createToolPermissionRequest({
      title: 'Edit results.csv',
      providerToolName: 'Edit',
      kind: 'edit'
    })
    request.toolCall.locations = [{ path: '/workspace/results.csv' }]
    request.toolCall.rawInput = { file_path: '/workspace/results.csv', value: 'updated' }

    void broker.requestPermission(request)

    expect(emitted[0]).toMatchObject({
      providerToolName: 'Edit',
      toolKind: 'edit',
      toolLocations: [{ path: '/workspace/results.csv' }],
      rawInput: { file_path: '/workspace/results.csv', value: 'updated' }
    })
    expect(emitted[0]).not.toHaveProperty('raw')
  })

  it('preserves an explicit shell title when raw input also contains a command', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createToolPermissionRequest({
      title: 'Build project',
      providerToolName: 'Bash',
      kind: 'execute'
    })
    request.toolCall.rawInput = { command: './build.sh --verbose' }

    const response = broker.requestPermission(request)

    expect(emitted[0].title).toBe('Build project')
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await response
    expect(broker.listGrants('session-1')).toEqual([
      {
        categoryKey: 'shell:./build.sh --verbose',
        kind: 'shell',
        label: './build.sh --verbose',
        scope: 'session'
      }
    ])
  })

  it('auto-approves only conservative Auto operations accepted by policy', async () => {
    const emittedRequests: string[] = []
    const broker = new AcpPermissionBroker((request) => emittedRequests.push(request.requestId))
    const request = createToolPermissionRequest({ kind: 'read' })
    request.toolCall.locations = [{ path: 'data/results.csv' }]

    await expect(
      broker.requestPermission(request, {
        profile: 'auto',
        autoReviewStrategy: 'conservative',
        cwd: '/workspace'
      })
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(emittedRequests).toEqual([])
  })

  it('does not auto-approve a stale CodeBuddy Skill loader request', async () => {
    const emittedRequests: string[] = []
    const broker = new AcpPermissionBroker((request) => emittedRequests.push(request.requestId))
    const request = createPermissionRequest()
    request.toolCall.title = undefined
    request.toolCall.rawInput = { skill: 'mcp-pubmed' }
    request.toolCall._meta = { 'codebuddy.ai/toolName': 'mcp__skills__load_skill' }

    const response = broker.requestPermission(request, {
      profile: 'ask',
      frameworkId: 'codebuddy',
      mcpServerNames: ['skills']
    })

    expect(emittedRequests).toHaveLength(1)
    broker.respond({ requestId: emittedRequests[0], optionId: 'reject-once' })
    await expect(response).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' }
    })
  })

  it('emits a serializable permission request and resolves the selected option', async () => {
    const emittedRequests: string[] = []
    const broker = new AcpPermissionBroker((request) => emittedRequests.push(request.requestId))

    const responsePromise = broker.requestPermission(createPermissionRequest())
    const [requestId] = emittedRequests

    broker.respond({ requestId, optionId: 'allow-once' })

    await expect(responsePromise).resolves.toEqual({
      outcome: {
        outcome: 'selected',
        optionId: 'allow-once'
      }
    })
  })

  it('projects Codex commands to Open-Science once and session scopes', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const context = {
      profile: 'ask' as const,
      frameworkId: 'codex' as const,
      shellDialect: 'posix' as const
    }

    const firstRequest = createCodexCommandPermissionRequest()
    const amendmentOption = firstRequest.options.find(
      (option) => option.optionId === 'accept_execpolicy_amendment'
    )
    if (!amendmentOption) throw new Error('Expected a Codex exec-policy amendment option')
    amendmentOption._meta = {
      codex: { execpolicyAmendment: ['git', 'worktree', 'add'] }
    }
    const firstResponse = broker.requestPermission(firstRequest, context)

    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual([
      'once',
      'session'
    ])
    expect(emitted[0].commandPrefix).toEqual(['git', 'worktree', 'add'])
    expect(emitted[0].options.map((option) => option.optionId)).not.toContain('allow_always')

    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await expect(firstResponse).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' }
    })

    await expect(broker.requestPermission(firstRequest, context)).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' }
    })

    const otherSessionResponse = broker.requestPermission(
      createCodexCommandPermissionRequest('session-2'),
      context
    )
    expect(emitted).toHaveLength(2)
    broker.cancelForSession('session-2')
    await expect(otherSessionResponse).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('validates a PowerShell command group against the current command', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexCommandPermissionRequest()
    request.toolCall.rawInput = {
      command: 'powershell -Command Get-ChildItem -Path C:\\Users\\Public'
    }
    const amendmentOption = request.options.find(
      (option) => option.optionId === 'accept_execpolicy_amendment'
    )
    if (!amendmentOption) throw new Error('Expected a Codex exec-policy amendment option')
    amendmentOption._meta = {
      codex: { execpolicyAmendment: ['powershell', '-Command', 'Get-ChildItem'] }
    }

    void broker.requestPermission(request, {
      profile: 'ask',
      frameworkId: 'codex',
      shellDialect: 'powershell'
    })

    expect(emitted[0].commandPrefix).toEqual(['powershell', '-Command', 'Get-ChildItem'])
  })

  it.each([
    ['posix', "git worktree add '$(literal)'"],
    ['posix', 'git worktree add "\\$(literal)"'],
    ['posix', "git worktree add '`literal`'"],
    ['posix', 'git worktree add \\(literal\\)'],
    ['posix', "git worktree add '$API_KEY'"],
    ['posix', 'git worktree add "\\$API_KEY"'],
    ['posix', 'git\tworktree\tadd path'],
    ['posix', 'git worktree add file\u00a0name'],
    ['posix', 'git worktree add *.tmp'],
    ['posix', 'git worktree add {one,two}'],
    ['posix', 'git worktree add ~/destination'],
    ['posix', 'git worktree add --cookie-jar cookies.txt'],
    ['posix', 'git worktree add --password-stdin'],
    ['posix', 'git worktree add --tokenize input.txt'],
    ['powershell', "git worktree add '$(literal)'"],
    ['powershell', 'git worktree add `(literal`)'],
    ['powershell', 'git worktree add "`$(literal)"'],
    ['powershell', "git worktree add '$env:API_KEY'"],
    ['powershell', 'git worktree add `$env:API_KEY'],
    ['powershell', 'git worktree add "@arguments"']
  ] as const)('keeps a Codex %s command group for a safe argument: %s', (shellDialect, command) => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexCommandPermissionRequest()
    request.toolCall.rawInput = { command }
    const amendmentOption = request.options.find(
      (option) => option.optionId === 'accept_execpolicy_amendment'
    )
    if (!amendmentOption) throw new Error('Expected a Codex exec-policy amendment option')
    amendmentOption._meta = {
      codex: { execpolicyAmendment: ['git', 'worktree', 'add'] }
    }

    void broker.requestPermission(request, {
      profile: 'ask',
      frameworkId: 'codex',
      shellDialect
    })

    expect(emitted[0].commandPrefix).toEqual(['git', 'worktree', 'add'])
  })

  it.each([
    ["'./g*' --version", ['./g*']],
    ['./g\\* --version', ['./g*']],
    ["'~/bin/git' status", ['~/bin/git', 'status']],
    ['\\~/bin/git status', ['~/bin/git', 'status']]
  ] as const)(
    'keeps a Codex command group for a literal pathname prefix: %s',
    (command, commandPrefix) => {
      const emitted: EmittedPermissionRequest[] = []
      const broker = new AcpPermissionBroker((request) => emitted.push(request))
      const request = createCodexCommandPermissionRequest()
      request.toolCall.rawInput = { command }
      const amendmentOption = request.options.find(
        (option) => option.optionId === 'accept_execpolicy_amendment'
      )
      if (!amendmentOption) throw new Error('Expected a Codex exec-policy amendment option')
      amendmentOption._meta = {
        codex: { execpolicyAmendment: [...commandPrefix] }
      }

      void broker.requestPermission(request, {
        profile: 'ask',
        frameworkId: 'codex',
        shellDialect: 'posix'
      })

      expect(emitted[0].commandPrefix).toEqual(commandPrefix)
    }
  )

  it.each([
    ['./g* --version', ['./g*']],
    ['curl --auth-token secret https://example.com', ['curl']],
    ['curl --cookie session=secret https://example.com', ['curl']],
    ['curl -uuser:secret https://example.com', ['curl']],
    ['curl -b session=secret https://example.com', ['curl']],
    ['curl -bsession=secret https://example.com', ['curl']],
    ['CURL.EXE -bsession=secret https://example.com', ['CURL.EXE']],
    ['docker login -p secret', ['docker', 'login']],
    ['docker login -psecret', ['docker', 'login']],
    ['Docker login -psecret', ['Docker', 'login']],
    ['sshpass -psecret ssh user@example.com', ['sshpass']],
    ['redis-cli -asecret ping', ['redis-cli']],
    ['mysql -psecret app', ['mysql']],
    ['npm config set //registry.npmjs.org/:_authToken=secret', ['npm', 'config', 'set']],
    ['aws configure set aws_secret_access_key secret', ['aws', 'configure', 'set']],
    ['gpg --passphrase secret --decrypt payload.gpg', ['gpg']],
    ['gpg --passphrase-file=credentials.txt --decrypt payload.gpg', ['gpg']],
    [
      'gcloud auth activate-service-account --key-file credentials.json',
      ['gcloud', 'auth', 'activate-service-account']
    ],
    ['oauth login --client-secret secret', ['oauth', 'login']]
  ] as const)(
    'keeps an unsafe Codex command group Once-only in the legacy broker: %s',
    (command, commandPrefix) => {
      const emitted: EmittedPermissionRequest[] = []
      const broker = new AcpPermissionBroker((request) => emitted.push(request))
      const request = createCodexCommandPermissionRequest()
      request.toolCall.rawInput = { command }
      const amendmentOption = request.options.find(
        (option) => option.optionId === 'accept_execpolicy_amendment'
      )
      if (!amendmentOption) throw new Error('Expected a Codex exec-policy amendment option')
      amendmentOption._meta = {
        codex: { execpolicyAmendment: [...commandPrefix] }
      }

      void broker.requestPermission(request, {
        profile: 'ask',
        frameworkId: 'codex',
        shellDialect: 'posix'
      })

      expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual(['once'])
      expect(emitted[0].commandPrefix).toBeUndefined()
    }
  )

  it('removes Codex policy amendments when execute metadata is absent', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexCommandPermissionRequest()
    request.toolCall.kind = undefined

    void broker.requestPermission(request, { profile: 'ask', frameworkId: 'codex' })

    expect(emitted[0].options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'reject_once'
    ])
  })

  it('removes policy amendments while retaining the app-owned session scope', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexCommandPermissionRequest()
    request.options = request.options.filter((option) => option.optionId !== 'allow_always')
    request.options.splice(2, 0, {
      optionId: 'accept_networkpolicy_amendment',
      name: 'Allow network access persistently',
      kind: 'allow_always'
    })

    void broker.requestPermission(request, { profile: 'ask', frameworkId: 'codex' })

    expect(emitted[0].options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'reject_once',
      getSessionOptionId(emitted[0])
    ])
    expect(emitted[0].options.map((option) => option.optionId)).not.toContain(
      'accept_networkpolicy_amendment'
    )
  })

  it('does not expose a provider-owned persistent reject option', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createToolPermissionRequest({
      title: 'python train.py',
      providerToolName: 'Bash'
    })
    request.options.push({
      optionId: 'reject-always',
      name: 'Reject always',
      kind: 'reject_always'
    })

    void broker.requestPermission(request)

    expect(emitted[0].options.map((option) => option.optionId)).not.toContain('reject-always')
  })

  it('replaces Codex MCP remember options with one app-owned session scope', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(createCodexMcpPermissionRequest(), {
      profile: 'ask',
      frameworkId: 'codex',
      mcpServerNames: ['open-science-notebook']
    })

    expect(emitted[0].options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'decline',
      getSessionOptionId(emitted[0])
    ])
    expect(emitted[0].options.find((option) => option.scope === 'session')).toMatchObject({
      name: 'This session',
      kind: 'allow_always'
    })
  })

  it('projects one app-owned session scope regardless of native remember-option order', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexMcpPermissionRequest()
    // Reverse the option order to verify the filter is ID-based, not position-based.
    request.options = [
      { optionId: 'allow_always', name: "Allow and Don't Ask Again", kind: 'allow_always' },
      { optionId: 'allow_session', name: 'Allow for This Session', kind: 'allow_always' },
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'decline', name: 'Decline', kind: 'reject_once' }
    ]

    void broker.requestPermission(request, {
      profile: 'ask',
      frameworkId: 'codex',
      mcpServerNames: ['open-science-notebook']
    })

    expect(emitted[0].options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'decline',
      getSessionOptionId(emitted[0])
    ])
  })

  it('does not pass through a native MCP remember option even when it is the only one', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexMcpPermissionRequest()
    request.options = [
      { optionId: 'allow_session', name: 'Allow for This Session', kind: 'allow_always' },
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'decline', name: 'Decline', kind: 'reject_once' }
    ]

    void broker.requestPermission(request, {
      profile: 'ask',
      frameworkId: 'codex',
      mcpServerNames: ['open-science-notebook']
    })

    expect(emitted[0].options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'decline',
      getSessionOptionId(emitted[0])
    ])
  })

  it('fails closed without prompting when the provider has no one-call allow option', async () => {
    const emitted: Array<Parameters<ConstructorParameters<typeof AcpPermissionBroker>[0]>[0]> = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createCodexCommandPermissionRequest()
    // Only the persistent policy amendment remains as an allow-kind option.
    request.options = request.options.filter(
      (option) => option.optionId !== 'allow_once' && option.optionId !== 'allow_always'
    )

    const response = broker.requestPermission(request, { profile: 'full', frameworkId: 'codex' })

    await expect(response).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(emitted).toEqual([])
  })

  it('cancels a Codex policy amendment response that was not exposed', async () => {
    const emittedRequests: string[] = []
    const broker = new AcpPermissionBroker((request) => emittedRequests.push(request.requestId))
    const response = broker.requestPermission(createCodexCommandPermissionRequest(), {
      profile: 'ask',
      frameworkId: 'codex'
    })

    broker.respond({
      requestId: emittedRequests[0],
      optionId: 'accept_execpolicy_amendment'
    })

    await expect(response).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('cancels pending requests without dropping conversation grants during a reconnect', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const grantedResponse = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python train.py',
        providerToolName: 'Bash',
        rawInput: { command: 'python train.py' }
      })
    )
    broker.respond({
      requestId: emitted[0].requestId,
      optionId: getSessionOptionId(emitted[0])
    })
    await grantedResponse

    const responsePromise = broker.requestPermission(createPermissionRequest('session-2'))

    broker.cancelAllPending()

    await expect(responsePromise).resolves.toEqual({
      outcome: {
        outcome: 'cancelled'
      }
    })
    expect(broker.listGrants('session-1')).toEqual([expect.objectContaining({ scope: 'session' })])
  })

  it('auto-approves later notebook calls after the user picks This session', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    // First notebook request prompts; the user chooses the app-owned session option.
    const firstResponse = broker.requestPermission(createNotebookPermissionRequest())
    expect(emitted).toHaveLength(1)
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await expect(firstResponse).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })

    // A later same-session notebook call resolves immediately as allowed, emitting no new prompt.
    const secondResponse = broker.requestPermission(createNotebookPermissionRequest())

    await expect(secondResponse).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(emitted).toHaveLength(1)
    expect(broker.getPendingRequests()).toHaveLength(0)
  })

  it('keeps prompting for notebook calls in other sessions and after allow-once', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    // allow_once must NOT establish a standing always-allow.
    const onceResponse = broker.requestPermission(createNotebookPermissionRequest('session-1'))
    broker.respond({ requestId: emitted[0].requestId, optionId: 'allow-once' })
    await onceResponse
    broker.requestPermission(createNotebookPermissionRequest('session-1'))
    expect(emitted).toHaveLength(2)

    // Always in session-1 does not leak into session-2.
    broker.respond({ requestId: emitted[1].requestId, optionId: getSessionOptionId(emitted[1]) })
    broker.requestPermission(createNotebookPermissionRequest('session-2'))
    expect(emitted).toHaveLength(3)
  })

  it('cancels only pending requests for the selected session', async () => {
    const broker = new AcpPermissionBroker(() => undefined)

    const firstResponsePromise = broker.requestPermission(createPermissionRequest('session-1'))
    const secondResponsePromise = broker.requestPermission(createPermissionRequest('session-2'))

    broker.cancelForSession('session-1')

    await expect(firstResponsePromise).resolves.toEqual({
      outcome: {
        outcome: 'cancelled'
      }
    })
    expect(broker.getPendingRequests().map((request) => request.sessionId)).toEqual(['session-2'])

    broker.cancelForSession('session-2')

    await expect(secondResponsePromise).resolves.toEqual({
      outcome: {
        outcome: 'cancelled'
      }
    })
  })

  it('clears grants when the owning Agent session ends', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createToolPermissionRequest({
      title: 'python train.py',
      providerToolName: 'Bash',
      rawInput: { command: 'python train.py' }
    })
    const firstResponse = broker.requestPermission(request)
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstResponse

    broker.clearSession('session-1')
    void broker.requestPermission(request)

    expect(emitted).toHaveLength(2)
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('applies a conversation grant to the same file operation across target paths', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const firstWrite = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Write report.md',
        providerToolName: 'Write',
        kind: 'edit',
        locations: [{ path: 'report.md' }]
      }),
      { profile: 'ask', cwd: '/workspace' }
    )
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstWrite
    expect(broker.listGrants('session-1')).toEqual([
      expect.objectContaining({
        kind: 'tool',
        label: 'Write',
        scope: 'session'
      })
    ])

    await expect(
      broker.requestPermission(
        createToolPermissionRequest({
          title: 'Write report.md',
          providerToolName: 'Write',
          kind: 'edit',
          locations: [{ path: '/workspace/report.md' }]
        }),
        { profile: 'ask', cwd: '/workspace' }
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    await expect(
      broker.requestPermission(
        createToolPermissionRequest({
          title: 'Write secrets.env',
          providerToolName: 'Write',
          kind: 'edit',
          locations: [{ path: 'secrets.env' }]
        }),
        { profile: 'ask', cwd: '/workspace' }
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    void broker.requestPermission(
      createToolPermissionRequest({
        title: 'Read report.md',
        providerToolName: 'Read',
        kind: 'read',
        locations: [{ path: 'report.md' }]
      }),
      { profile: 'ask', cwd: '/workspace' }
    )

    expect(emitted).toHaveLength(2)
  })

  it('scopes MCP session grants to the stable server and tool identity', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const context = {
      profile: 'ask' as const,
      mcpServerNames: ['open-science-notebook']
    }

    const firstResponse = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Run MCP tool',
        providerToolName: 'open-science-notebook_notebook_execute',
        kind: 'execute',
        rawInput: { language: 'python' }
      }),
      context
    )
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstResponse

    void broker.requestPermission(
      createToolPermissionRequest({
        title: 'Run MCP tool',
        providerToolName: 'open-science-notebook_notebook_state',
        kind: 'execute'
      }),
      context
    )

    expect(emitted).toHaveLength(2)
  })

  it('keeps conversation shell grants bound to the reviewed command signature', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const firstBash = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Run Python',
        providerToolName: 'Bash',
        rawInput: { command: 'FOO=bar python a.py' }
      })
    )
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstBash

    const secondBash = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Run Python again',
        providerToolName: 'Bash',
        rawInput: { command: 'BAR=baz python a.py' }
      })
    )
    broker.respond({ requestId: emitted[1].requestId, optionId: 'allow-once' })
    await expect(secondBash).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })

    void broker.requestPermission(
      createToolPermissionRequest({
        title: 'Remove build output',
        providerToolName: 'Bash',
        rawInput: { command: 'rm -rf build' }
      })
    )

    expect(broker.listGrants('session-1')).toEqual([
      {
        categoryKey: 'shell:FOO=bar python a.py',
        kind: 'shell',
        label: 'FOO=bar python a.py',
        scope: 'session'
      }
    ])
    expect(emitted[1]).toMatchObject({ title: 'Run Python again' })
    expect(emitted[1].options).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'This session' })])
    )
    expect(emitted[2]).toMatchObject({ title: 'Remove build output' })
    expect(emitted).toHaveLength(3)
  })

  it('offers only one-shot shell approval when raw input has no concrete command', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createToolPermissionRequest({ title: 'Run command', kind: 'execute' })

    void broker.requestPermission(request)

    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual(['once'])
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('resolves an app-owned MCP leaf alias to its canonical conversation grant', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const context = { profile: 'ask' as const, mcpServerNames: ['open-science-notebook'] }
    const leafRequest = createToolPermissionRequest({
      title: 'execute',
      kind: 'other',
      rawInput: { code: 'print(1)', language: 'python' }
    })

    const firstResponse = broker.requestPermission(leafRequest, context)
    expect(emitted[0]).toMatchObject({
      isMcp: true,
      mcpIdentity: 'open-science-notebook/notebook_execute'
    })
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstResponse

    await expect(
      broker.requestPermission(
        createNotebookPermissionRequest(
          'session-1',
          'mcp__open-science-notebook__notebook_execute',
          { code: 'print(2)', language: 'python' }
        ),
        context
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    expect(emitted).toHaveLength(1)
    expect(broker.listGrants('session-1')).toEqual([
      {
        categoryKey: 'mcp:open-science-notebook/notebook_execute:python',
        kind: 'mcp',
        label: 'Notebook REPL (Python)',
        scope: 'session'
      }
    ])
  })

  it('uses execute kind with a raw command when provider metadata is absent', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const firstBash = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Build project',
        kind: 'execute',
        rawInput: { command: 'node build.js' }
      })
    )
    broker.respond({
      requestId: emitted[0].requestId,
      optionId: getSessionOptionId(emitted[0])
    })
    await firstBash

    await expect(
      broker.requestPermission(
        createToolPermissionRequest({
          title: 'Run build again',
          kind: 'execute',
          rawInput: { command: 'node build.js' }
        })
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    expect(emitted).toHaveLength(1)
  })

  it('uses fixed notebook tool runtimes before stray payload language fields', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const replRequest = createNotebookPermissionRequest(
      'session-1',
      'mcp__open-science-notebook__repl_execute',
      { code: 'print(1)', language: 'python' }
    )

    const firstRepl = broker.requestPermission(replRequest)
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstRepl

    await expect(
      broker.requestPermission(
        createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__repl_execute', {
          code: 'x <- 1',
          language: 'r'
        })
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    const firstBash = broker.requestPermission(
      createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__bash_execute', {
        command: 'pwd',
        language: 'python'
      })
    )
    broker.respond({ requestId: emitted[1].requestId, optionId: getSessionOptionId(emitted[1]) })
    await firstBash

    await expect(
      broker.requestPermission(
        createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__bash_execute', {
          command: 'ls',
          language: 'r'
        })
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    expect(emitted).toHaveLength(2)
    expect(broker.listGrants('session-1')).toEqual(
      expect.arrayContaining([
        {
          categoryKey: 'mcp:open-science-notebook/repl_execute:javascript',
          kind: 'mcp',
          label: 'Notebook REPL (JavaScript)',
          scope: 'session'
        },
        {
          categoryKey: 'mcp:open-science-notebook/bash_execute:bash',
          kind: 'mcp',
          label: 'Notebook shell (Bash)',
          scope: 'session'
        }
      ])
    )
  })

  it('keeps prompting for a different notebook sub-tool after Always on another', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const firstResponse = broker.requestPermission(
      createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__notebook_execute')
    )
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstResponse

    // A different notebook sub-tool is a distinct category and still prompts.
    broker.requestPermission(
      createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__notebook_edit')
    )
    expect(emitted).toHaveLength(2)
  })

  it('does not carry Shell grant authority between WSL2 Bash and PowerShell', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const request = createNotebookPermissionRequest(
      'session-1',
      'mcp__open-science-notebook__bash_execute',
      { command: 'pwd' }
    )

    const wsl = broker.requestPermission(request, {
      profile: 'ask',
      notebookShellRuntime: 'wsl2-bash'
    })
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await wsl

    const powershell = broker.requestPermission(request, {
      profile: 'ask',
      notebookShellRuntime: 'powershell'
    })
    expect(emitted).toHaveLength(2)
    broker.respond({ requestId: emitted[1].requestId, optionId: getSessionOptionId(emitted[1]) })
    await powershell

    expect(broker.listGrants('session-1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          categoryKey: 'mcp:open-science-notebook/bash_execute:bash'
        }),
        expect.objectContaining({
          categoryKey: 'mcp:open-science-notebook/bash_execute:wsl2-bash',
          label: 'Notebook shell (Bash)'
        })
      ])
    )
  })

  it('offers durable grant scopes for native and WSL2-bound notebook Shell capabilities', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-wsl2-permission-'))
    const client = createProjectDbClient(storageRoot)
    try {
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'project-1', name: 'Project one' } })
      let grantId = 0
      const registry = await createPermissionGrantRegistry({
        getClient: async () => client,
        createId: () => `shell-grant-${++grantId}`
      })
      const emitted: EmittedPermissionRequest[] = []
      const broker = new AcpPermissionBroker(
        (request) => emitted.push(request),
        undefined,
        registry
      )

      const response = broker.requestPermission(
        withTrustedMcpToolIdentity(
          createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__bash_execute', {
            command: 'pwd'
          }),
          'open-science-notebook/bash_execute'
        ),
        {
          profile: 'ask',
          projectId: 'project-1',
          mcpServerNames: ['open-science-notebook'],
          notebookShellRuntime: 'wsl2-bash'
        }
      )

      await vi.waitFor(() => expect(emitted).toHaveLength(1))
      expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual([
        'once',
        'session',
        'project',
        'global'
      ])
      await broker.respond({
        requestId: emitted[0].requestId,
        optionId: getSessionOptionId(emitted[0])
      })
      await expect(response).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' }
      })

      await expect(
        broker.requestPermission(
          withTrustedMcpToolIdentity(
            createNotebookPermissionRequest(
              'session-1',
              'mcp__open-science-notebook__bash_execute',
              { command: 'ls' }
            ),
            'open-science-notebook/bash_execute'
          ),
          {
            profile: 'ask',
            projectId: 'project-1',
            mcpServerNames: ['open-science-notebook'],
            notebookShellRuntime: 'wsl2-bash'
          }
        )
      ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
      expect(emitted).toHaveLength(1)

      const nativeResponse = broker.requestPermission(
        withTrustedMcpToolIdentity(
          createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__bash_execute', {
            command: 'pwd'
          }),
          'open-science-notebook/bash_execute'
        ),
        {
          profile: 'ask',
          projectId: 'project-1',
          mcpServerNames: ['open-science-notebook'],
          notebookShellRuntime: 'native-posix'
        }
      )
      await vi.waitFor(() => expect(emitted).toHaveLength(2))
      expect(emitted[1].options.map((option) => option.scope).filter(Boolean)).toEqual([
        'once',
        'session',
        'project',
        'global'
      ])
      await broker.respond({
        requestId: emitted[1].requestId,
        optionId: getSessionOptionId(emitted[1])
      })
      await nativeResponse

      await expect(registry.list()).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            capability: {
              kind: 'mcp_tool',
              key: 'mcp:open-science-notebook/bash_execute',
              qualifier: { mode: 'category', value: 'wsl2-bash' }
            },
            scope: { kind: 'session', projectId: 'project-1', sessionId: 'session-1' }
          }),
          expect.objectContaining({
            capability: {
              kind: 'mcp_tool',
              key: 'mcp:open-science-notebook/bash_execute',
              qualifier: { mode: 'category', value: 'bash' }
            },
            scope: { kind: 'session', projectId: 'project-1', sessionId: 'session-1' }
          })
        ])
      )
    } finally {
      await client.$disconnect()
      await rm(storageRoot, { recursive: true, force: true })
    }
  })

  it('keeps a per-tool session grant when the composer profile changes between calls', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    // Under Ask, the user grants the shell category for this conversation.
    const firstBash = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python train.py',
        providerToolName: 'Bash',
        rawInput: { command: 'python train.py' }
      }),
      { profile: 'ask' }
    )
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await firstBash

    // Switching to conservative Auto must not drop the grant. Conservative Auto never approves a
    // shell command on its own, so an auto-approval here proves the per-tool grant survived the switch.
    const secondBash = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python train.py',
        providerToolName: 'Bash',
        rawInput: { command: 'python train.py' }
      }),
      { profile: 'auto', autoReviewStrategy: 'conservative', cwd: '/workspace' }
    )
    await expect(secondBash).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    expect(emitted).toHaveLength(1)
  })

  it('never auto-approves an MCP tool under conservative Auto, even for a workspace read', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const request = createToolPermissionRequest({
      title: 'mcp__pencil__batch_get',
      kind: 'read'
    })
    request.toolCall.locations = [{ path: 'data/results.csv' }]

    void broker.requestPermission(request, {
      profile: 'auto',
      autoReviewStrategy: 'conservative',
      cwd: '/workspace'
    })

    // MCP is excluded from the conservative fallback, so a prompt is still surfaced to the user.
    expect(emitted).toHaveLength(1)
  })

  it('classifies an opencode-named MCP tool as MCP, not shell, even when it reports kind execute', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const mcpServerNames = ['open-science-artifacts', 'open-science-notebook']

    // opencode renames the MCP tool <server>_<tool> and may report kind:execute; without MCP-aware
    // classification it would be grouped under the shared Bash category and mislabeled as shell.
    const grant = broker.requestPermission(
      createToolPermissionRequest({
        title: 'open-science-artifacts_delete_artifact',
        kind: 'execute',
        rawInput: {}
      }),
      { profile: 'ask', mcpServerNames }
    )
    broker.respond({ requestId: emitted[0].requestId, optionId: getSessionOptionId(emitted[0]) })
    await grant

    expect(broker.listGrants('session-1')).toEqual([
      {
        categoryKey: 'mcp:open-science-artifacts/delete_artifact',
        kind: 'mcp',
        label: 'open-science-artifacts/delete_artifact',
        scope: 'session'
      }
    ])

    // The same MCP tool is now allowed for this Agent session and no longer prompts.
    void broker.requestPermission(
      createToolPermissionRequest({
        title: 'open-science-artifacts_delete_artifact',
        kind: 'execute',
        rawInput: {}
      }),
      { profile: 'ask', mcpServerNames }
    )
    expect(emitted).toHaveLength(1)
  })

  it('uses the notebook Python default for OpenCode requests with empty metadata', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(
      createToolPermissionRequest({
        title: 'open-science-notebook_notebook_execute',
        kind: 'other',
        rawInput: {}
      }),
      { profile: 'ask', frameworkId: 'opencode', mcpServerNames: ['open-science-notebook'] }
    )

    expect(emitted[0]).toMatchObject({
      title: 'open-science-notebook_notebook_execute',
      isMcp: true,
      providerToolName: undefined,
      rawInput: {}
    })
    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual([
      'once',
      'session'
    ])
  })

  it('defaults notebook_execute conversation grants to Python when language is omitted', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(
      createNotebookPermissionRequest('session-1', 'open-science-notebook_notebook_execute', {
        code: 'x = 1\nprint(x)'
      }),
      { profile: 'ask', frameworkId: 'opencode', mcpServerNames: ['open-science-notebook'] }
    )

    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual([
      'once',
      'session'
    ])
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('keeps MCP identity when raw input contains a command field', async () => {
    const emittedRequests: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emittedRequests.push(request))
    const firstRequest = createToolPermissionRequest({
      title: 'mcp__runner__execute',
      kind: 'execute'
    })
    firstRequest.toolCall.rawInput = { command: 'npm publish' }

    const firstResponse = broker.requestPermission(firstRequest)

    expect(emittedRequests[0]).toMatchObject({
      title: 'mcp__runner__execute',
      isMcp: true
    })
    broker.respond({
      requestId: emittedRequests[0].requestId,
      optionId: getSessionOptionId(emittedRequests[0])
    })
    await firstResponse

    const secondRequest = createToolPermissionRequest({
      title: 'mcp__other__execute',
      kind: 'execute'
    })
    secondRequest.toolCall.rawInput = { command: 'npm publish' }
    void broker.requestPermission(secondRequest)

    expect(emittedRequests).toHaveLength(2)
  })

  it('keeps WebFetch Once-only across Agent sessions', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const firstFetch = broker.requestPermission(
      createToolPermissionRequest({
        sessionId: 'session-1',
        providerToolName: 'WebFetch',
        rawInput: { url: 'https://www.ncbi.nlm.nih.gov/' }
      })
    )
    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual(['once'])
    broker.respond({ requestId: emitted[0].requestId, optionId: 'allow-once' })
    await firstFetch

    const secondFetch = broker.requestPermission(
      createToolPermissionRequest({
        sessionId: 'session-2',
        providerToolName: 'WebFetch',
        rawInput: { url: 'https://www.ncbi.nlm.nih.gov/' }
      })
    )
    expect(emitted).toHaveLength(2)
    broker.respond({ requestId: emitted[1].requestId, cancelled: true })
    await secondFetch
  })

  it('does not share WebFetch grants across runtime brokers', async () => {
    const store = new ConversationPermissionGrantStore()
    const firstEmitted: EmittedPermissionRequest[] = []
    const secondEmitted: EmittedPermissionRequest[] = []
    const firstBroker = new AcpPermissionBroker((request) => firstEmitted.push(request), store)
    const secondBroker = new AcpPermissionBroker((request) => secondEmitted.push(request), store)
    const request = createToolPermissionRequest({
      sessionId: 'shared-conversation',
      providerToolName: 'WebFetch',
      rawInput: { url: 'https://www.ncbi.nlm.nih.gov/' }
    })

    const firstPermission = firstBroker.requestPermission(request)
    firstBroker.respond({
      requestId: firstEmitted[0].requestId,
      optionId: 'allow-once'
    })
    await firstPermission

    const secondPermission = secondBroker.requestPermission(request)
    expect(secondEmitted).toHaveLength(1)
    expect(secondBroker.listGrants('shared-conversation')).toEqual([])
    expect(firstBroker.listGrants('shared-conversation')).toEqual([])
    secondBroker.respond({ requestId: secondEmitted[0].requestId, cancelled: true })
    await secondPermission
  })

  it('prompts for every WebFetch call regardless of hostname', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))
    const firstRequest = createToolPermissionRequest({
      providerToolName: 'WebFetch',
      rawInput: { url: 'https://www.ncbi.nlm.nih.gov/' }
    })

    const firstPermission = broker.requestPermission(firstRequest)
    broker.respond({
      requestId: emitted[0].requestId,
      optionId: 'allow-once'
    })
    await firstPermission

    const sameHostname = broker.requestPermission(
      createToolPermissionRequest({
        providerToolName: 'WebFetch',
        rawInput: { url: 'https://www.ncbi.nlm.nih.gov/research/' }
      })
    )
    expect(emitted).toHaveLength(2)
    broker.respond({ requestId: emitted[1].requestId, cancelled: true })
    await sameHostname

    const otherHostname = broker.requestPermission(
      createToolPermissionRequest({
        providerToolName: 'WebFetch',
        rawInput: { url: 'https://example.com/' }
      })
    )
    expect(emitted).toHaveLength(3)
    broker.respond({ requestId: emitted[2].requestId, cancelled: true })
    await otherHostname
  })

  it('offers only one-shot approval when a WebFetch hostname cannot be verified', () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    void broker.requestPermission(
      createToolPermissionRequest({ providerToolName: 'WebFetch', rawInput: { url: 'not-a-url' } })
    )

    expect(emitted[0].options).not.toContainEqual(expect.objectContaining({ scope: 'session' }))
  })

  it('keeps title-derived WebFetch requests Once-only', async () => {
    const emitted: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emitted.push(request))

    const permission = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Fetch https://www.ncbi.nlm.nih.gov/research/',
        providerToolName: 'WebFetch'
      })
    )

    broker.respond({
      requestId: emitted[0].requestId,
      optionId: 'allow-once'
    })
    await permission

    expect(emitted[0].title).toBe('Fetch https://www.ncbi.nlm.nih.gov/research/')
    expect(emitted[0].options.map((option) => option.scope).filter(Boolean)).toEqual(['once'])
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('shares MCP grants across hyphenated and underscore-sanitized framework identities', async () => {
    const store = new ConversationPermissionGrantStore()
    const firstEmitted: EmittedPermissionRequest[] = []
    const secondEmitted: EmittedPermissionRequest[] = []
    const firstBroker = new AcpPermissionBroker((request) => firstEmitted.push(request), store)
    const secondBroker = new AcpPermissionBroker((request) => secondEmitted.push(request), store)
    const context = { profile: 'ask' as const, mcpServerNames: ['open-science-notebook'] }
    const sanitizedRequest = createNotebookPermissionRequest(
      'shared-conversation',
      'mcp__open_science_notebook__notebook_execute',
      { language: 'python', code: 'print(1)' }
    )

    const firstPermission = firstBroker.requestPermission(sanitizedRequest, context)
    firstBroker.respond({
      requestId: firstEmitted[0].requestId,
      optionId: getSessionOptionId(firstEmitted[0])
    })
    await firstPermission

    await expect(
      secondBroker.requestPermission(
        createNotebookPermissionRequest(
          'shared-conversation',
          'open-science-notebook_notebook_execute',
          { language: 'python', code: 'print(2)' }
        ),
        context
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(secondEmitted).toHaveLength(0)
    expect(secondBroker.listGrants('shared-conversation')).toEqual([
      expect.objectContaining({
        categoryKey: 'mcp:open-science-notebook/notebook_execute:python',
        scope: 'session'
      })
    ])
  })

  it('lists per-session grants with display labels and revokes them individually', async () => {
    const emittedRequests: EmittedPermissionRequest[] = []
    const broker = new AcpPermissionBroker((request) => emittedRequests.push(request))

    const write = broker.requestPermission(
      createToolPermissionRequest({
        title: 'Write report.md',
        providerToolName: 'Write',
        kind: 'edit',
        locations: [{ path: 'report.md' }]
      }),
      { profile: 'ask', cwd: '/workspace' }
    )
    broker.respond({
      requestId: emittedRequests[0].requestId,
      optionId: getSessionOptionId(emittedRequests[0])
    })
    await write

    const bash = broker.requestPermission(
      createToolPermissionRequest({
        title: 'python a.py',
        providerToolName: 'Bash',
        rawInput: { command: 'python a.py' }
      })
    )
    broker.respond({
      requestId: emittedRequests[1].requestId,
      optionId: getSessionOptionId(emittedRequests[1])
    })
    await bash

    const notebook = broker.requestPermission(
      createNotebookPermissionRequest('session-1', 'mcp__open-science-notebook__notebook_execute')
    )
    broker.respond({
      requestId: emittedRequests[2].requestId,
      optionId: getSessionOptionId(emittedRequests[2])
    })
    await notebook

    expect(broker.listGrants('session-1')).toEqual(
      expect.arrayContaining([
        {
          categoryKey: 'file:Write',
          kind: 'tool',
          label: 'Write',
          scope: 'session'
        },
        {
          categoryKey: 'shell:python a.py',
          kind: 'shell',
          label: 'python a.py',
          scope: 'session'
        },
        {
          categoryKey: 'mcp:open-science-notebook/notebook_execute:python',
          kind: 'mcp',
          label: 'Notebook REPL (Python)',
          scope: 'session'
        }
      ])
    )

    // Revoking one grant removes only it and makes that tool prompt again.
    broker.revokeGrant('session-1', 'file:Write')
    expect(
      broker
        .listGrants('session-1')
        .map((grant) => grant.categoryKey)
        .sort()
    ).toEqual(['shell:python a.py', 'mcp:open-science-notebook/notebook_execute:python'].sort())

    const countBeforeWrite = emittedRequests.length
    broker.requestPermission(
      createToolPermissionRequest({
        title: 'Write report.md',
        providerToolName: 'Write',
        kind: 'edit',
        locations: [{ path: 'report.md' }]
      }),
      { profile: 'ask', cwd: '/workspace' }
    )
    expect(emittedRequests).toHaveLength(countBeforeWrite + 1)
  })
})

it('reuses registered file grants for provider metadata aliases on every framework route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'permission-file-aliases-'))
  const client = createProjectDbClient(root)
  const emit = vi.fn()
  const logging = vi.spyOn(mainLogger, 'createLogger')
  let broker: AcpPermissionBroker | undefined
  try {
    await migrateApplicationDatabase(client)
    const registry = await createPermissionGrantRegistry({ getClient: async () => client })
    broker = new AcpPermissionBroker(emit, undefined, registry)
    for (const operation of ['read', 'write', 'edit', 'notebook_edit', 'delete', 'move']) {
      await registry.remember({
        capability: { kind: 'file_operation', key: `file:${operation}` },
        scope: { kind: 'global' }
      })
    }
    for (const context of permissionRoutes) {
      for (const name of [
        'Read',
        'read',
        'Write',
        'write',
        'Edit',
        'edit',
        'MultiEdit',
        'multiedit',
        'NotebookEdit',
        'notebookedit'
      ]) {
        const request = createToolPermissionRequest({ providerToolName: name })
        request.toolCall._meta = { toolName: name }
        await expect(broker.requestPermission(request, context)).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'allow-once' }
        })
      }
      for (const kind of ['read', 'edit', 'delete', 'move'] as const) {
        await expect(
          broker.requestPermission(createToolPermissionRequest({ kind }), context)
        ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
      }
    }
    expect(emit).not.toHaveBeenCalled()
    expect(logging.mock.calls.filter(([scope]) => scope === 'permission')).toEqual([])
    // Neither display names nor a separate provider directory guard inherit a file grant.
    for (const request of [
      createToolPermissionRequest({ title: 'write' }),
      createToolPermissionRequest({ providerToolName: 'delete' }),
      createToolPermissionRequest({ providerToolName: 'move' }),
      createToolPermissionRequest({
        providerToolName: 'external_directory',
        kind: 'other',
        locations: [{ path: '/private/path' }]
      }),
      createToolPermissionRequest({ providerToolName: 'mcp__custom__write', kind: 'edit' })
    ]) {
      const pending = broker.requestPermission(request, {
        profile: 'ask',
        frameworkId: 'opencode',
        mcpServerNames: ['custom']
      })
      await vi.waitFor(() => expect(broker!.getPendingRequests()).toHaveLength(1))
      broker.cancelAllPending()
      await expect(pending).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    }
  } finally {
    logging.mockRestore()
    broker?.cancelAllPending()
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})

it('classifies unmapped permissions across tools and framework routes without granting them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'permission-fallback-reasons-'))
  initLogger({ logDir: root, mirrorToConsole: false })
  const registry = { resolve: vi.fn(async () => undefined) } as unknown as PermissionGrantRegistry
  const broker = new AcpPermissionBroker(vi.fn(), undefined, registry)
  const lastDecision = async (): Promise<Record<string, unknown>> => {
    await flushLogs()
    const events = (await readFile(join(root, 'main.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    return events
      .filter((event) => event.scope === 'permission' && event.data.stage === 'decision')
      .at(-1)?.data
  }
  const cases = [
    ['tool_identity_missing', createToolPermissionRequest({ title: 'private-title' })],
    ['tool_kind_unsupported', createToolPermissionRequest({ kind: 'search' })],
    ['native_tool_unsupported', createToolPermissionRequest({ providerToolName: 'private-tool' })],
    ['command_input_unavailable', createToolPermissionRequest({ kind: 'execute' })],
    [
      'command_not_rememberable',
      createToolPermissionRequest({
        kind: 'execute',
        rawInput: { command: 'python private-script.py' }
      })
    ],
    [
      'native_web_unverified',
      createToolPermissionRequest({ providerToolName: 'WebFetch', kind: 'fetch' })
    ],
    [
      'mcp_identity_unverified',
      createToolPermissionRequest({ title: 'mcp__private-server__private-tool' })
    ],
    [
      'capability_not_registered',
      createToolPermissionRequest({ providerToolName: 'mcp__open-science-notebook__private-tool' })
    ],
    [
      'execution_runtime_unresolved',
      createToolPermissionRequest({ providerToolName: 'mcp__open-science-notebook__bash_execute' })
    ]
  ] as const
  try {
    for (const context of permissionRoutes) {
      for (const [reason, request] of cases) {
        const pending = broker.requestPermission(request, {
          ...context,
          projectId: 'project-1',
          mcpServerNames: ['open-science-notebook'],
          notebookShellRuntimeQualifier: 'private-unsupported-runtime'
        })
        const [prompt] = broker.getPendingRequests()
        expect(
          prompt.options
            .filter((option) => option.kind.startsWith('allow'))
            .map((option) => option.scope)
        ).toEqual(['once'])
        await broker.respond({ requestId: prompt.requestId, optionId: 'reject-once' })
        await pending
        expect(await lastDecision()).toMatchObject({
          frameworkId: context.frameworkId,
          modelRoute: context.modelRoute,
          reason,
          fallback: true,
          outcome: 'approval_required'
        })
      }
    }
    expect(registry.resolve).not.toHaveBeenCalled()
    for (const projectId of [undefined, 'project-1']) {
      const previousDecision = await lastDecision()
      const pending = broker.requestPermission(
        createToolPermissionRequest({ providerToolName: 'write' }),
        { profile: 'ask', projectId }
      )
      await vi.waitFor(() => expect(broker.getPendingRequests()).toHaveLength(1))
      if (projectId) {
        expect(await lastDecision()).toEqual(previousDecision)
      } else {
        expect(await lastDecision()).toMatchObject({
          reason: 'project_context_unavailable',
          fallback: true,
          hasReportedToolName: true,
          hasRawInput: false,
          hasLocations: false
        })
      }
      broker.cancelAllPending()
      await pending
    }
    expect(await readFile(join(root, 'main.log'), 'utf8')).not.toContain('private-')
  } finally {
    broker.cancelAllPending()
    await flushLogs()
    await rm(root, { recursive: true, force: true })
  }
})

it('records only permission anomalies without provider payloads or routine settlements', async () => {
  const root = await mkdtemp(join(tmpdir(), 'permission-decision-log-'))
  initLogger({ logDir: root, mirrorToConsole: false })
  const emitted: EmittedPermissionRequest[] = []
  const broker = new AcpPermissionBroker((request) => emitted.push(request))
  try {
    const params = createPermissionRequest('private-session-canary')
    params.toolCall = {
      toolCallId: 'private-tool-canary',
      title: 'private-title-canary',
      kind: 'other',
      rawInput: { command: 'private-command-canary', token: 'private-token-canary' },
      _meta: { toolName: 'private-name-canary' }
    }
    const pending = broker.requestPermission(params, {
      profile: 'ask',
      frameworkId: 'codex',
      modelRoute: 'codex-bridge'
    })
    expect(emitted).toHaveLength(1)
    await broker.respond({ requestId: emitted[0].requestId, optionId: 'reject-once' })
    await pending
    await broker.requestPermission(params, {
      profile: 'full',
      frameworkId: 'codex',
      modelRoute: 'codex-responses'
    })
    const mapped = broker.requestPermission(
      {
        ...params,
        toolCall: { ...params.toolCall, kind: 'edit', _meta: { toolName: 'Write' } }
      },
      { profile: 'ask', frameworkId: 'claude-code' }
    )
    await broker.respond({ requestId: emitted[1].requestId, optionId: 'reject-once' })
    await mapped
    const registry = { resolve: vi.fn(async () => undefined) } as unknown as PermissionGrantRegistry
    const managedBroker = new AcpPermissionBroker(vi.fn(), undefined, registry)
    for (const context of permissionRoutes) {
      for (const optionId of ['allow-once', 'reject-once', undefined]) {
        const managed = managedBroker.requestPermission(
          createToolPermissionRequest({ providerToolName: 'Write' }),
          { ...context, projectId: 'project-1' }
        )
        await vi.waitFor(() => expect(managedBroker.getPendingRequests()).toHaveLength(1))
        if (optionId) {
          await managedBroker.respond({
            requestId: managedBroker.getPendingRequests()[0].requestId,
            optionId
          })
        } else {
          managedBroker.cancelAllPending()
        }
        await managed
      }
    }
    await flushLogs()
    const contents = await readFile(join(root, 'main.log'), 'utf8')
    const events = contents
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((record) => record.scope === 'permission')
      .map((record) => record.data)
    expect(events).toEqual([
      expect.objectContaining({
        stage: 'decision',
        modelRoute: 'codex-bridge',
        authority: 'human',
        fallback: true,
        reason: 'native_tool_unsupported',
        outcome: 'approval_required'
      }),
      expect.objectContaining({
        stage: 'decision',
        frameworkId: 'claude-code',
        fallback: true,
        reason: 'registry_unavailable',
        capabilityKind: 'file_operation',
        outcome: 'approval_required'
      })
    ])
    expect(new Set(events.map((event) => event.toolCallRef)).size).toBe(1)
    expect(contents).not.toContain('private-')
  } finally {
    broker.cancelAllPending()
    await flushLogs()
    await rm(root, { recursive: true, force: true })
  }
})

it('logs durable permission persistence failures without exposing storage error details', async () => {
  const info = vi.fn()
  const logger = mainLogger.createLogger('permission')
  const logging = vi.spyOn(mainLogger, 'createLogger').mockReturnValue({ ...logger, info })
  const error = new Error('private-storage-error')
  const emit = vi.fn()
  const broker = new AcpPermissionBroker(emit, undefined, undefined, undefined, {
    persist: vi.fn().mockRejectedValue(error),
    settleLive: vi.fn()
  })
  try {
    await expect(
      broker.requestPermission(createCodexExecutePermissionRequest('python private-script.py'), {
        profile: 'ask',
        frameworkId: 'codex',
        projectId: 'project-1',
        promptMessageId: 'prompt-1'
      })
    ).rejects.toBe(error)
    expect(emit).not.toHaveBeenCalled()
    expect(broker.getPendingRequests()).toEqual([])
    expect(info).toHaveBeenCalledWith(
      'permission decision trace',
      expect.objectContaining({ reason: 'permission_settlement_failed', outcome: 'cancelled' })
    )
    expect(JSON.stringify(info.mock.calls)).not.toContain('private-')
  } finally {
    logging.mockRestore()
    broker.cancelAllPending()
  }
})

it('filters normal permission events before logging and retains fallback and failure evidence', () => {
  const logging = vi.spyOn(mainLogger, 'createLogger')
  const normal: Omit<PermissionDiagnostic, 'sessionId'>[] = [
    { stage: 'request' },
    { stage: 'decision', authority: 'registry_grant', outcome: 'allowed' },
    { stage: 'decision', authority: 'automatic_policy', outcome: 'allowed' },
    { stage: 'decision', authority: 'legacy_session', outcome: 'allowed' },
    { stage: 'decision', authority: 'restored_once', outcome: 'allowed' },
    { stage: 'decision', authority: 'connector_policy', outcome: 'rejected' },
    { stage: 'decision', authority: 'human', fallback: false, reason: 'grant_not_matched' },
    { stage: 'settlement', authority: 'human', outcome: 'allowed' },
    { stage: 'settlement', authority: 'human', outcome: 'rejected' },
    { stage: 'settlement', authority: 'system', outcome: 'cancelled' },
    { stage: 'context', fallback: false, reason: 'context_ready' },
    { stage: 'context', fallback: false, reason: 'context_cancelled' },
    { stage: 'profile', fallback: true, reason: 'provider_interception_unavailable' }
  ]
  const anomalies: Omit<PermissionDiagnostic, 'sessionId'>[] = [
    { stage: 'decision', fallback: true, reason: 'registry_unavailable' },
    { stage: 'decision', fallback: true, reason: 'approval_unavailable' },
    { stage: 'decision', fallback: true, reason: 'allow_once_unavailable' },
    { stage: 'context', fallback: true, reason: 'context_timeout' },
    { stage: 'decision', reason: 'permission_settlement_failed', outcome: 'cancelled' }
  ]
  try {
    for (const event of normal) logPermissionDiagnostic({ sessionId: 'session', ...event })
    expect(logging).not.toHaveBeenCalled()
    const info = vi.fn()
    logging.mockReturnValue({ ...mainLogger.createLogger('permission'), info })
    logging.mockClear()
    for (const event of anomalies) logPermissionDiagnostic({ sessionId: 'session', ...event })
    expect(info).toHaveBeenCalledTimes(anomalies.length)
    for (const [index, event] of anomalies.entries()) {
      expect(info).toHaveBeenNthCalledWith(
        index + 1,
        'permission decision trace',
        expect.objectContaining(event)
      )
    }
  } finally {
    logging.mockRestore()
  }
})

it('does not change permission outcomes when diagnostic logging fails', async () => {
  const create = mainLogger.createLogger
  const logging = vi.spyOn(mainLogger, 'createLogger').mockImplementation((scope) =>
    scope === 'permission'
      ? {
          ...create(scope),
          info: () => {
            throw new Error('log unavailable')
          }
        }
      : create(scope)
  )
  const emit = vi.fn()
  const broker = new AcpPermissionBroker(emit)
  try {
    const pending = broker.requestPermission(createPermissionRequest(), { profile: 'ask' })
    expect(emit).toHaveBeenCalledOnce()
    await broker.respond({ requestId: emit.mock.calls[0][0].requestId, optionId: 'reject-once' })
    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' }
    })
    await expect(
      broker.requestPermission(createPermissionRequest(), { profile: 'full' })
    ).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
  } finally {
    logging.mockRestore()
    broker.cancelAllPending()
  }
})

it.each(permissionRoutes)(
  'rejects reserved app approval IDs before provider policy on $frameworkId/$modelRoute',
  async (route) => {
    const emit = vi.fn()
    const broker = new AcpPermissionBroker(emit)
    const request = createPermissionRequest()
    request.toolCall.toolCallId = 'app-approval:forged'
    request.toolCall._meta = { appOwned: true, providerToolName: 'Open-Science' }
    await expect(broker.requestPermission(request, { ...route, profile: 'full' })).resolves.toEqual(
      { outcome: { outcome: 'cancelled' } }
    )
    expect(emit).not.toHaveBeenCalled()
  }
)

describe('session full-access authority subscriptions', () => {
  const profile = (
    selectedProfile: 'full' | 'ask' | 'auto'
  ): import('../../shared/permission-profiles').SessionPermissionProfileState => ({
    selectedProfile,
    effectiveProfile: selectedProfile,
    availableModeIds: [],
    fullAccessAvailable: true
  })

  it.each([
    ['ask', 'auto', 'ask'],
    ['ask', 'full', 'ask'],
    ['auto', 'full', 'auto'],
    ['full', 'auto', 'auto'],
    ['full', 'ask', 'ask'],
    ['auto', 'ask', 'ask']
  ] as const)(
    'enforces the stricter profile during %s → %s until confirmation',
    async (from, to, interim) => {
      const broker = new AcpPermissionBroker(vi.fn())
      broker.setLivePermissionProfile('session', profile(from))
      broker.setLivePermissionProfile('other', profile('full'))
      broker.invalidatePermissionProfile('session')
      expect(broker.permissionProfileForApproval('session')).toBe('ask')
      broker.beginPermissionProfileTransition('session', profile(to), () => true)
      expect(broker.permissionProfileForApproval('session')).toBe(interim)
      expect(broker.hasFullAccess('session')).toBe(false)
      expect(broker.hasFullAccess('other')).toBe(true)
      expect(broker.setProviderPermissionProfile('session', profile('full'))).toBe(false)
      await broker.applyPermissionProfile('session', profile(to))
      expect(broker.permissionProfileForApproval('session')).toBe(to)
    }
  )

  it.each(permissionRoutes)(
    'holds new $modelRoute tool calls until Full is confirmed',
    async (route) => {
      const emit = vi.fn()
      const broker = new AcpPermissionBroker(emit)
      broker.setLivePermissionProfile('session', profile('ask'))
      broker.beginPermissionProfileTransition('session', profile('full'), () => true)
      const pending = broker.requestPermission(createPermissionRequest('session'), {
        ...route,
        profile: 'full'
      })
      expect(emit).toHaveBeenCalledOnce()
      await broker.applyPermissionProfile('session', profile('full'))
      await expect(pending).resolves.toMatchObject({ outcome: { optionId: 'allow-once' } })
    }
  )

  it('tracks transitions, rejects stale provider updates, restores rollback and unsubscribes', () => {
    const broker = new AcpPermissionBroker(vi.fn())
    const changed = vi.fn()
    const sibling = vi.fn()
    const unsubscribe = broker.subscribeFullAccess('session', changed)
    broker.subscribeFullAccess('sibling', sibling)
    expect(broker.hasFullAccess('session')).toBe(false)
    broker.setLivePermissionProfile('session', profile('full'))
    expect(changed).toHaveBeenLastCalledWith(true)
    broker.beginPermissionProfileTransition('session', profile('ask'), () => true)
    expect(broker.hasFullAccess('session')).toBe(false)
    expect(changed).toHaveBeenLastCalledWith(false)
    expect(broker.setProviderPermissionProfile('session', profile('full'))).toBe(false)
    expect(broker.hasFullAccess('session')).toBe(false)
    broker.setLivePermissionProfile('session', profile('full'))
    expect(changed).toHaveBeenLastCalledWith(true)
    expect(sibling).not.toHaveBeenCalled()
    unsubscribe()
    changed.mockClear()
    broker.clearLivePermissionProfile('session')
    expect(changed).not.toHaveBeenCalled()
  })

  it.each([
    'clearLivePermissionProfile',
    'clearSession',
    'cancelAllPending',
    'abandonAllPending'
  ] as const)('revokes authority and notifies on %s', (method) => {
    const broker = new AcpPermissionBroker(vi.fn())
    broker.setLivePermissionProfile('session', profile('full'))
    const changed = vi.fn()
    broker.subscribeFullAccess('session', changed)
    broker[method]('session')
    expect(broker.hasFullAccess('session')).toBe(false)
    expect(changed).toHaveBeenCalledExactlyOnceWith(false)
    expect(broker.setProviderPermissionProfile('session', profile('full'))).toBe(false)
    expect(broker.hasFullAccess('session')).toBe(false)
    expect(changed).toHaveBeenCalledExactlyOnceWith(false)
  })

  it.each([
    ['ask', 'auto'],
    ['ask', 'full'],
    ['auto', 'full']
  ] as const)('does not let the provider raise %s to %s', (from, to) => {
    const broker = new AcpPermissionBroker(vi.fn())
    broker.setLivePermissionProfile('session', profile(from))
    expect(broker.setProviderPermissionProfile('session', profile(to))).toBe(false)
    expect(broker.permissionProfileForApproval('session')).toBe(from)
  })

  it('caps new and pending child approvals during a root change and follows rollback', async () => {
    const root = new AcpPermissionBroker(vi.fn())
    root.setLivePermissionProfile('root', profile('full'))
    const emit = vi.fn()
    const child = new AcpPermissionBroker(emit, undefined, undefined, undefined, undefined, () =>
      root.permissionProfileForApproval('root')
    )
    child.setLivePermissionProfile('child', profile('full'))
    expect(child.hasFullAccess('child')).toBe(true)
    root.invalidatePermissionProfile('root')
    expect(child.hasFullAccess('child')).toBe(false)
    root.beginPermissionProfileTransition('root', profile('auto'), () => true)
    expect(child.permissionProfileForApproval('child')).toBe('auto')
    const pending = child.requestPermission(createPermissionRequest('child'), { profile: 'full' })
    expect(emit).toHaveBeenCalledOnce()
    expect(await child.applyPermissionProfile('child', profile('full'))).toEqual([])
    root.setLivePermissionProfile('root', profile('full'))
    expect(child.hasFullAccess('child')).toBe(true)
    await child.applyPermissionProfile('child', profile('full'))
    await expect(pending).resolves.toMatchObject({ outcome: { optionId: 'allow-once' } })
    child.setLivePermissionProfile('child', profile('ask'))
    expect(child.hasFullAccess('child')).toBe(false)
  })

  it('rechecks the root before releasing an automatic approval after a durable write', async () => {
    let ceiling: 'ask' | 'full' = 'full'
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const child = new AcpPermissionBroker(
      vi.fn(),
      undefined,
      undefined,
      undefined,
      {
        persist: async () => true,
        settleLive: async () => {
          entered.resolve()
          await release.promise
        }
      },
      () => ceiling
    )
    child.setLivePermissionProfile('session-1', profile('ask'))
    const request = child.requestPermission(
      createCodexExecutePermissionRequest('python child.py'),
      {
        profile: 'ask',
        frameworkId: 'codex',
        cwd: '/workspace',
        projectId: 'project-1',
        promptMessageId: 'prompt-1'
      }
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    const upgrade = child.applyPermissionProfile('session-1', profile('full'))
    await entered.promise
    ceiling = 'ask'
    release.resolve()
    await upgrade
    await expect(request).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('keeps provider updates bound to the current attachment authority', () => {
    const broker = new AcpPermissionBroker(vi.fn())
    let current = true
    expect(broker.setProviderPermissionProfile('session', profile('full'))).toBe(false)
    broker.setLivePermissionProfile('session', profile('full'), () => current)
    expect(broker.setProviderPermissionProfile('session', profile('ask'))).toBe(true)
    expect(broker.hasFullAccess('session')).toBe(false)
    current = false
    expect(broker.hasFullAccess('session')).toBe(false)
    expect(broker.setProviderPermissionProfile('session', profile('full'))).toBe(false)
  })

  it('does not grant authority from an invalidated generation', () => {
    const broker = new AcpPermissionBroker(vi.fn())
    broker.setLivePermissionProfile('session', profile('full'), () => false)
    expect(broker.hasFullAccess('session')).toBe(false)
  })
})
