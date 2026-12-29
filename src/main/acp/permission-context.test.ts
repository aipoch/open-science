import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification
} from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sanitizeSessionPermissionRuntimeContext } from '../../shared/session-persistence'
import { claudeCodeFramework, opencodeFramework } from '../agent-framework'
import { resolvePermissionProfileApplication } from './permission-profile-controller'
import { createLogger, flushLogs, initLogger } from '@aipoch/diagnostics/node'
import {
  AcpPermissionContext,
  AGENT_PERMISSION_ACTION_ORIGIN,
  HUMAN_PERMISSION_ACTION_ORIGIN
} from './permission-context'
import type { AcpPermissionContextOptions } from './permission-context'
import {
  permissionRequestFingerprint,
  type RestoredPermissionContinuation
} from './permission-broker'
import {
  isManagedSkillPermission,
  isNativeWebFetchPermission,
  isNativeWebSearchPermission,
  trustedMcpToolIdentity,
  withTrustedMcpToolIdentity
} from './permission-policy'

const NOTEBOOK_SERVERS = ['open-science-notebook']

const permissionRouting = (
  overrides: Partial<NonNullable<AcpPermissionContextOptions['routing']>> = {}
): NonNullable<AcpPermissionContextOptions['routing']> => ({
  resolveAppSessionId: (sessionId) => sessionId,
  sessionSnapshot: () => ({
    cwd: '/workspace',
    frameworkId: 'opencode',
    permissionProfile: { selectedProfile: 'ask' }
  }),
  hasActivePrimarySession: () => true,
  capturePrompt: () => undefined,
  currentInteractionSequence: () => undefined,
  mcpServerNamesFor: () => NOTEBOOK_SERVERS,
  reviewerContextFor: () => undefined,
  resolveReviewerPermission: () => undefined,
  currentFramework: () => opencodeFramework,
  resolveProjectId: () => 'default-project',
  ...overrides
})

const permissionRequest = (
  sessionId: string,
  toolCallId: string,
  overrides: Partial<RequestPermissionRequest['toolCall']> = {}
): RequestPermissionRequest => ({
  sessionId,
  toolCall: {
    toolCallId,
    title: 'open_science_notebook_notebook_execute',
    kind: 'other',
    status: 'pending',
    rawInput: {},
    ...overrides
  },
  options: [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
  ]
})

const observe = (
  context: AcpPermissionContext,
  notification: SessionNotification,
  framework: 'codex' | 'opencode' | 'claude-code' | 'codebuddy' | 'open-science-agent'
): void => {
  context.observeToolCall(notification, {
    sessionId: notification.sessionId,
    framework,
    mcpServerNames: NOTEBOOK_SERVERS
  })
}

describe('ACP permission context', () => {
  it('suppresses a refused kernel reset before prompting for approval', async () => {
    const emitPermissionRequest = vi.fn()
    const blocksPackageRecovery = vi.fn(() => true)
    const context = new AcpPermissionContext({
      emitPermissionRequest,
      routing: permissionRouting({
        blocksPackageRecovery,
        capturePrompt: () => ({
          sequence: 1,
          promptMessageId: 'prompt-1',
          isCancellationAccepted: () => false
        }),
        currentInteractionSequence: () => 1
      })
    })
    try {
      const request = permissionRequest('session-1', 'reset', {
        title: 'open_science_notebook_notebook_restart',
        rawInput: { language: 'python', environment: 'default-python' }
      })
      expect(await context.handleProviderRequest(request)).toEqual({
        outcome: { outcome: 'cancelled' }
      })
      expect(blocksPackageRecovery).toHaveBeenCalledWith(
        'session-1',
        'notebook_restart',
        request.toolCall.rawInput
      )
      expect(emitPermissionRequest).not.toHaveBeenCalled()
    } finally {
      context.dispose()
    }
  })

  const scheduleTools = [
    'list_schedules',
    'create_schedule',
    'manage_current_schedule',
    'update_schedule',
    'close_schedule'
  ]
  it.each(scheduleTools)(
    'correlates a CodeBuddy %s request title with observed tool metadata',
    async (tool) => {
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting()
      })
      const scope = {
        sessionId: 's',
        framework: 'codebuddy' as const,
        mcpServerNames: ['open-science-schedule'],
        isCancelled: () => false
      }
      const request = permissionRequest('s', 'call', {
        title: 'call',
        _meta: { 'codebuddy.ai/toolName': `mcp__open_science_schedule__${tool}` },
        rawInput: { turnRef: 'current-turn' }
      })
      try {
        expect(
          trustedMcpToolIdentity((await context.restoreToolCall(request, scope))!)
        ).toBeUndefined()
        context.observeToolCall(
          {
            sessionId: 's',
            update: {
              toolCallId: request.toolCall.toolCallId,
              rawInput: request.toolCall.rawInput,
              _meta: request.toolCall._meta,
              title: `mcp__open_science_schedule__${tool}`,
              sessionUpdate: 'tool_call',
              status: 'pending'
            }
          },
          scope
        )
        const restored = await context.restoreToolCall(request, scope)
        expect(trustedMcpToolIdentity(restored!)).toBe(`open-science-schedule/${tool}`)
      } finally {
        context.dispose()
      }
    }
  )
  it('does not reuse CodeBuddy Schedule display text as authority for a different tool', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const scope = {
      sessionId: 's',
      framework: 'codebuddy' as const,
      mcpServerNames: ['open-science-schedule'],
      isCancelled: () => false
    }
    const request = permissionRequest('s', 'call', {
      title: 'call',
      _meta: { 'codebuddy.ai/toolName': 'mcp__open_science_schedule__create_schedule' }
    })
    try {
      context.observeToolCall(
        {
          sessionId: 's',
          update: {
            toolCallId: request.toolCall.toolCallId,
            rawInput: request.toolCall.rawInput,
            title: 'mcp__open_science_schedule__list_schedules',
            sessionUpdate: 'tool_call',
            status: 'pending',
            _meta: { 'codebuddy.ai/toolName': 'mcp__open_science_schedule__list_schedules' }
          }
        },
        scope
      )
      expect(
        trustedMcpToolIdentity((await context.restoreToolCall(request, scope))!)
      ).toBeUndefined()
    } finally {
      context.dispose()
    }
  })

  it('binds built-in harness MCP approval to the observed call and releases host admission', async () => {
    const emit = vi.fn()
    const authorized = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: emit,
      onNotebookExecutionAuthorized: authorized,
      routing: permissionRouting({
        sessionSnapshot: () => ({
          cwd: '/workspace',
          frameworkId: 'open-science-agent',
          permissionProfile: { selectedProfile: 'ask' }
        }),
        capturePrompt: () => ({
          sequence: 1,
          promptMessageId: 'prompt-1',
          isCancellationAccepted: () => false
        }),
        currentInteractionSequence: () => 1
      })
    })
    const title = 'mcp__open_science_notebook__repl_execute'
    const rawInput = { code: `eval("console.log('ok')")` }
    try {
      const request = permissionRequest('session-1', 'call-1', {
        title,
        rawInput,
        _meta: { toolName: title }
      })
      const restoreContext = {
        sessionId: 'session-1',
        framework: 'open-science-agent',
        mcpServerNames: NOTEBOOK_SERVERS,
        isCancelled: () => false
      }
      expect(
        trustedMcpToolIdentity((await context.restoreToolCall(request, restoreContext))!)
      ).toBeUndefined()
      observe(
        context,
        {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            rawInput,
            _meta: { toolName: title },
            title,
            kind: 'other',
            status: 'pending'
          }
        },
        'open-science-agent'
      )
      const foreign = permissionRequest('session-1', 'another-call', { title, rawInput })
      expect(
        trustedMcpToolIdentity((await context.restoreToolCall(foreign, restoreContext))!)
      ).toBeUndefined()
      expect(await context.handleProviderRequest(request)).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' }
      })
      expect(emit).not.toHaveBeenCalled()
      expect(authorized).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: 'session-1',
          toolCallId: 'call-1',
          promptMessageId: 'prompt-1',
          method: 'executeControl',
          executionInput: rawInput
        })
      )
      expect(
        trustedMcpToolIdentity((await context.restoreToolCall(request, restoreContext))!)
      ).toBeUndefined()
    } finally {
      context.dispose()
    }
  })

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy', 'open-science-agent'] as const)(
    'defers verified Notebook execution to host admission without a language grant for %s',
    async (frameworkId) => {
      const emit = vi.fn()
      const context = new AcpPermissionContext({
        emitPermissionRequest: emit,
        routing: permissionRouting({
          capturePrompt: () => ({ sequence: 1, isCancellationAccepted: () => false }),
          currentInteractionSequence: () => 1,
          sessionSnapshot: () => ({
            cwd: '/workspace',
            frameworkId,
            permissionProfile: { selectedProfile: 'ask' }
          })
        })
      })
      try {
        for (const tool of ['notebook_execute', 'repl_execute', 'bash_execute']) {
          const request = withTrustedMcpToolIdentity(
            permissionRequest('s', tool, { rawInput: { code: 'os.unlink("x")', command: 'rm x' } }),
            `open-science-notebook/${tool}`
          )
          vi.spyOn(context, 'restoreToolCall').mockResolvedValue(request)
          expect(await context.handleProviderRequest(request)).toEqual({
            outcome: { outcome: 'selected', optionId: 'allow-once' }
          })
        }
        expect(emit).not.toHaveBeenCalled()
      } finally {
        context.dispose()
      }
    }
  )
  it('waits for a matching observed OpenCode binding identity even when permission input is complete', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const title = 'open_science_notebook_notebook_bind_runtime'
    const rawInput = { language: 'python', runtimeId: '/validated/default' }
    try {
      const restored = context.restoreToolCall(
        permissionRequest('s', 'late-binding', { title, rawInput }),
        {
          sessionId: 's',
          framework: 'opencode',
          mcpServerNames: NOTEBOOK_SERVERS,
          isCancelled: () => false
        }
      )
      expect(context.snapshot().sessions.s?.pendingWaiters).toBe(1)
      observe(
        context,
        {
          sessionId: 's',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'late-binding',
            title,
            kind: 'other',
            status: 'pending',
            rawInput,
            _meta: { toolName: title }
          }
        },
        'opencode'
      )
      expect(trustedMcpToolIdentity((await restored)!)).toBe(
        'open-science-notebook/notebook_bind_runtime'
      )
      expect(context.snapshot().sessions.s?.pendingWaiters ?? 0).toBe(0)
    } finally {
      context.dispose()
    }
  })

  it('keeps complete OpenCode binding input untrusted after mismatched observation and timeout', async () => {
    vi.useFakeTimers()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const title = 'open_science_notebook_notebook_bind_runtime'
    const rawInput = { language: 'python', runtimeId: '/validated/default' }
    try {
      const restored = context.restoreToolCall(
        permissionRequest('s', 'binding', { title, rawInput }),
        {
          sessionId: 's',
          framework: 'opencode',
          mcpServerNames: NOTEBOOK_SERVERS,
          isCancelled: () => false
        }
      )
      observe(
        context,
        {
          sessionId: 's',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'other-binding',
            title,
            kind: 'other',
            status: 'pending',
            rawInput
          }
        },
        'opencode'
      )
      await vi.advanceTimersByTimeAsync(1_000)
      expect(trustedMcpToolIdentity((await restored)!)).toBeUndefined()
      expect(context.snapshot().sessions.s?.pendingWaiters ?? 0).toBe(0)
    } finally {
      context.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['ask', 'auto', 'full'] as const)(
    'admits only verified OpenCode workspace reads once under %s',
    async (selectedProfile) => {
      const emit = vi.fn()
      const isCurrent = vi.fn(async () => true)
      const takeRead = vi.fn(
        async (): Promise<import('./opencode-desktop-tools').OpenCodeRead | undefined> => ({
          path: '/workspace/file',
          local: true,
          isCurrent
        })
      )
      const context = new AcpPermissionContext({
        emitPermissionRequest: emit,
        routing: permissionRouting({
          openCodeReadGateway: () => ({ takeRead }),
          protectedReadRoots: () => ['/protected'],
          resolveAppSessionId: () => 'app',
          capturePrompt: () => ({ sequence: 1, isCancellationAccepted: () => false }),
          currentInteractionSequence: () => 1,
          sessionSnapshot: () => ({
            cwd: '/workspace',
            frameworkId: 'opencode',
            permissionProfile: { selectedProfile }
          })
        })
      })
      try {
        const request = permissionRequest('native', 'call', { kind: 'read', title: 'read' })
        request.options.unshift({ optionId: 'always', name: 'Allow always', kind: 'allow_always' })
        expect(await context.handleProviderRequest(request)).toEqual({
          outcome: { outcome: 'selected', optionId: 'allow-once' }
        })
        expect(takeRead).toHaveBeenCalledWith('native', 'call', '/workspace', ['/protected'])
        isCurrent.mockResolvedValue(false)
        expect(await context.handleProviderRequest(request)).toEqual({
          outcome: { outcome: 'cancelled' }
        })
        takeRead.mockReset().mockImplementation(async () => undefined)
        expect(await context.handleProviderRequest(request)).toEqual({
          outcome: { outcome: 'cancelled' }
        })
        expect(emit).not.toHaveBeenCalled()
      } finally {
        context.dispose()
      }
    }
  )

  it.each(['ask', 'auto'] as const)(
    'uses the canonical external read target for %s even if ACP reports a local path',
    async (selectedProfile) => {
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting({
          openCodeReadGateway: () => ({
            takeRead: async () => ({
              path: '/outside/data',
              local: false,
              isCurrent: async () => true
            })
          }),
          resolveAppSessionId: () => 'app',
          capturePrompt: () => ({ sequence: 1, isCancellationAccepted: () => false }),
          currentInteractionSequence: () => 1,
          sessionSnapshot: () => ({
            cwd: '/workspace',
            frameworkId: 'opencode',
            permissionProfile: { selectedProfile, autoReviewStrategy: 'conservative' }
          })
        })
      })
      try {
        const request = permissionRequest('native', 'read-1', {
          kind: 'read',
          title: 'read',
          rawInput: { filePath: '/workspace/local' },
          locations: [{ path: '/workspace/local' }]
        })
        request.options.unshift({ optionId: 'always', name: 'Allow always', kind: 'allow_always' })
        const result = context.handleProviderRequest(request)
        await vi.waitFor(() => expect(context.getPendingRequests()).toHaveLength(1))
        const pending = context.getPendingRequests()[0]
        expect(pending).toMatchObject({
          sessionId: 'app',
          rawInput: { filePath: '/outside/data' }
        })
        expect(pending.toolLocations).toEqual([{ path: '/outside/data' }])
        // The broker can remember a Session decision, but OpenCode never gets a persistent grant.
        expect(pending.options.map(({ optionId }) => optionId)).not.toContain('always')
        expect(pending.options.map(({ scope, kind }) => scope ?? kind)).toEqual([
          'once',
          'reject_once',
          'session'
        ])
        await context.respondToPermission(
          { requestId: pending.requestId, optionId: 'reject-once' },
          HUMAN_PERMISSION_ACTION_ORIGIN
        )
        expect(await result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
      } finally {
        context.dispose()
      }
    }
  )

  it('retains an already observed OpenCode binding identity when only permission has arguments', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const title = 'open_science_notebook_notebook_bind_runtime'
    try {
      observe(
        context,
        {
          sessionId: 's',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'binding',
            title,
            kind: 'other',
            status: 'pending'
          }
        },
        'opencode'
      )
      const restored = await context.restoreToolCall(
        permissionRequest('s', 'binding', {
          title,
          rawInput: { language: 'python', runtimeId: '/validated/default' }
        }),
        {
          sessionId: 's',
          framework: 'opencode',
          mcpServerNames: NOTEBOOK_SERVERS,
          isCancelled: () => false
        }
      )
      expect(trustedMcpToolIdentity(restored!)).toBe('open-science-notebook/notebook_bind_runtime')
      expect(context.snapshot().sessions.s?.pendingWaiters ?? 0).toBe(0)
    } finally {
      context.dispose()
    }
  })

  it('records binding admission only after a provider one-call release, without cancelled-request residue', async () => {
    const emit = vi.fn()
    const authorize = vi.fn(() => true)
    const classify = vi.fn(async () => true)
    const context = new AcpPermissionContext({
      emitPermissionRequest: emit,
      routing: permissionRouting({
        capturePrompt: () => ({
          sequence: 1,
          promptMessageId: 'prompt',
          isCancellationAccepted: () => false
        }),
        currentInteractionSequence: () => 1,
        canOwnRuntimeBindingDecision: classify,
        authorizeRuntimeBindingAdmission: authorize
      })
    })
    try {
      const requestFor = (toolCallId: string): RequestPermissionRequest => {
        const title = 'open_science_notebook_notebook_bind_runtime'
        const rawInput = { language: 'python', runtimeId: '/validated/default' }
        observe(
          context,
          {
            sessionId: 's',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title,
              kind: 'other',
              status: 'pending',
              rawInput,
              _meta: { toolName: title }
            }
          },
          'opencode'
        )
        return permissionRequest('s', toolCallId, { title, rawInput })
      }
      const cancelled = requestFor('missing-one-call')
      cancelled.options = cancelled.options.filter((option) => option.kind !== 'allow_once')
      expect(await context.handleProviderRequest(cancelled)).toEqual({
        outcome: { outcome: 'cancelled' }
      })
      expect(classify).toHaveBeenCalledTimes(1)
      expect(authorize).not.toHaveBeenCalled()
      expect(await context.handleProviderRequest(requestFor('released'))).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' }
      })
      expect(authorize).toHaveBeenCalledExactlyOnceWith({
        sessionId: 's',
        toolCallId: 'released',
        promptMessageId: 'prompt',
        language: 'python',
        runtimeId: '/validated/default'
      })
      expect(emit).not.toHaveBeenCalled()
    } finally {
      context.dispose()
    }
  })

  it('does not log routine permission requests through the ACP context', async () => {
    const root = await mkdtemp(join(tmpdir(), 'permission-context-log-'))
    initLogger({ logDir: root, mirrorToConsole: false })
    createLogger('test').info('permission test boundary')
    try {
      for (const frameworkId of ['claude-code', 'opencode', 'codex', 'codebuddy'] as const) {
        const context = new AcpPermissionContext({
          emitPermissionRequest: vi.fn(),
          routing: permissionRouting({
            capturePrompt: () => ({ sequence: 1, isCancellationAccepted: () => false }),
            currentInteractionSequence: () => 1,
            sessionSnapshot: () => ({
              cwd: '/workspace',
              frameworkId,
              permissionProfile: { selectedProfile: 'full' }
            })
          })
        })
        await expect(
          context.handleProviderRequest(
            permissionRequest('normal-session', 'normal-call', { title: 'Read', kind: 'read' })
          )
        ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
      }
      await flushLogs()
      const contents = await readFile(join(root, 'main.log'), 'utf8')
      expect(contents).not.toContain('permission request received')
      expect(contents).not.toContain('permission decision trace')
      expect(contents).not.toContain('normal-session')
      expect(contents).not.toContain('normal-call')
    } finally {
      await flushLogs()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['before-request', 'full'],
    ['during-request', 'full'],
    ['before-request', 'sparse'],
    ['during-request', 'sparse']
  ] as const)(
    'correlates native OpenCode Skill arguments from an update %s / %s',
    async (timing, shape) => {
      const onOpenCodeWaitTimeout = vi.fn()
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting(),
        onOpenCodeWaitTimeout
      })
      const request = permissionRequest('skill-session', 'skill-call', { title: 'skill' })
      const restore = (): Promise<RequestPermissionRequest | undefined> =>
        context.restoreToolCall(request, {
          sessionId: request.sessionId,
          framework: 'opencode',
          mcpServerNames: [],
          isCancelled: () => false
        })
      // OpenCode starts the call before argument streaming finishes; permission metadata is {}.
      observe(
        context,
        {
          sessionId: request.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'skill-call',
            title: 'skill',
            kind: 'other',
            rawInput: {},
            status: 'pending'
          }
        },
        'opencode'
      )
      const update = (): void =>
        observe(
          context,
          {
            sessionId: request.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: request.toolCall.toolCallId,
              ...(shape === 'full' ? { kind: 'other' as const, title: 'skill' } : {}),
              status: 'in_progress',
              rawInput: { name: 'example' }
            }
          },
          'opencode'
        )
      try {
        if (timing === 'before-request') update()
        const pending = restore()
        if (timing === 'during-request') update()
        const restored = await pending
        expect(
          isManagedSkillPermission(restored!, { frameworkId: 'opencode', profile: 'ask' })
        ).toBe(true)
        expect(onOpenCodeWaitTimeout).not.toHaveBeenCalled()
      } finally {
        context.dispose()
      }
    }
  )

  it.each([
    { title: 'another-tool', kind: 'other' as const, rawInput: { name: 'example' } },
    { title: 'skill', kind: 'read' as const, rawInput: { name: 'example' } },
    { title: 'skill', kind: 'other' as const, rawInput: {} },
    { title: 'skill', kind: 'other' as const, rawInput: { name: ' ' } },
    {
      title: 'skill',
      kind: 'other' as const,
      rawInput: { name: 'example' },
      _meta: { toolName: 'another-tool' }
    }
  ])('does not infer native Skill identity from an unrelated or incomplete update %j', (call) => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    try {
      observe(
        context,
        {
          sessionId: 'skill-session',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'skill-call',
            status: 'in_progress',
            ...call
          }
        },
        'opencode'
      )
      expect(context.snapshot().sessions['skill-session']?.opencodeNativeSkills ?? 0).toBe(0)
    } finally {
      context.dispose()
    }
  })

  it.each([true, false])(
    'correlates delayed managed Skill identity only for its own call, match=%s',
    async (match) => {
      vi.useFakeTimers()
      const onOpenCodeWaitTimeout = vi.fn()
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting({ openCodeReadGateway: () => ({ takeRead: vi.fn() }) }),
        onOpenCodeWaitTimeout
      })
      try {
        const pending = context.restoreToolCall(
          permissionRequest('A', 'call', { title: 'skill' }),
          {
            sessionId: 'A',
            framework: 'opencode',
            mcpServerNames: [],
            isCancelled: () => false
          }
        )
        await vi.advanceTimersByTimeAsync(1500)
        const notify = (sessionId: string): void =>
          observe(
            context,
            {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call',
                title: 'skill',
                kind: 'other',
                status: 'in_progress',
                rawInput: { name: 'example' }
              }
            },
            'opencode'
          )
        notify('B')
        expect(context.snapshot().sessions.A?.pendingWaiters).toBe(1)
        if (match) notify('A')
        else await vi.advanceTimersByTimeAsync(3500)
        expect(
          isManagedSkillPermission((await pending)!, { frameworkId: 'opencode', profile: 'ask' })
        ).toBe(match)
        expect(onOpenCodeWaitTimeout).toHaveBeenCalledTimes(match ? 0 : 1)
      } finally {
        context.dispose()
        vi.useRealTimers()
      }
    }
  )

  it.each([
    'no-update',
    'foreign-session',
    'foreign-call',
    'foreign-framework',
    'conflicting-title',
    'conflicting-kind',
    'conflicting-provider'
  ] as const)('does not promote a pending Skill candidate with %s', async (scenario) => {
    vi.useFakeTimers()
    const onOpenCodeWaitTimeout = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting(),
      onOpenCodeWaitTimeout
    })
    try {
      observe(
        context,
        {
          sessionId: 'skill-session',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'skill-call',
            title: 'skill',
            kind: 'other',
            status: 'pending',
            rawInput: {}
          }
        },
        'opencode'
      )
      const request = permissionRequest('skill-session', 'skill-call', { title: 'skill' })
      const pending = context.restoreToolCall(request, {
        sessionId: 'skill-session',
        framework: 'opencode',
        mcpServerNames: [],
        isCancelled: () => false
      })
      expect(context.snapshot().sessions['skill-session']?.pendingWaiters).toBe(1)
      if (scenario !== 'no-update')
        observe(
          context,
          {
            sessionId: scenario === 'foreign-session' ? 'foreign-session' : 'skill-session',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: scenario === 'foreign-call' ? 'foreign-call' : 'skill-call',
              status: 'in_progress',
              rawInput: { name: 'example' },
              ...(scenario === 'conflicting-title' ? { title: 'another-tool' } : {}),
              ...(scenario === 'conflicting-kind' ? { kind: 'read' as const } : {}),
              ...(scenario === 'conflicting-provider'
                ? { _meta: { toolName: 'another-tool' } }
                : {})
            }
          },
          scenario === 'foreign-framework' ? 'claude-code' : 'opencode'
        )
      await vi.advanceTimersByTimeAsync(1000)
      expect(
        isManagedSkillPermission((await pending)!, { frameworkId: 'opencode', profile: 'ask' })
      ).toBe(false)
      expect(onOpenCodeWaitTimeout).toHaveBeenCalledOnce()
    } finally {
      context.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['completed', 'failed'] as const)(
    'does not resurrect a %s native Skill call with a late update',
    async (status) => {
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting()
      })
      const toolCall = {
        toolCallId: 'skill-call',
        title: 'skill',
        kind: 'other' as const,
        rawInput: { name: 'example' }
      }
      try {
        observe(
          context,
          {
            sessionId: 'skill-session',
            update: { sessionUpdate: 'tool_call', status: 'pending', ...toolCall }
          },
          'opencode'
        )
        observe(
          context,
          {
            sessionId: 'skill-session',
            update: { sessionUpdate: 'tool_call_update', status, toolCallId: toolCall.toolCallId }
          },
          'opencode'
        )
        observe(
          context,
          {
            sessionId: 'skill-session',
            update: { sessionUpdate: 'tool_call_update', status: 'in_progress', ...toolCall }
          },
          'opencode'
        )
        expect(context.snapshot().sessions['skill-session']?.opencodeNativeSkills).toBe(0)
        await expect(
          context.restoreToolCall(
            permissionRequest('skill-session', 'skill-call', { title: 'skill' }),
            {
              sessionId: 'skill-session',
              framework: 'opencode',
              mcpServerNames: [],
              isCancelled: () => false
            }
          )
        ).resolves.toBeUndefined()
      } finally {
        context.dispose()
      }
    }
  )

  it('denies app preflight approval using the reserved prompt policy without publishing a wait', async () => {
    const emitPermissionRequest = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest,
      routing: permissionRouting({ permissionPromptsForSession: () => 'none' })
    })
    await expect(
      context.requestAppApproval({
        sessionId: 'preflight',
        title: 'Install environment',
        rawInput: {}
      })
    ).resolves.toBe(false)
    expect(emitPermissionRequest).not.toHaveBeenCalled()
  })

  it.each([
    ['opencode', 'WebFetch'],
    ['claude-code', 'WebFetch'],
    ['claude-code', 'WebSearch']
  ] as const)('binds native web permission to one live %s %s call', async (framework, tool) => {
    const isNativeWebPermission =
      tool === 'WebSearch' ? isNativeWebSearchPermission : isNativeWebFetchPermission
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const request = permissionRequest('web-session', 'web-call', {
      title: 'https://example.org/',
      kind: 'fetch',
      rawInput: tool === 'WebSearch' ? { query: 'p63 carcinoma' } : { url: 'https://example.org/' }
    })
    const restore = (): Promise<RequestPermissionRequest | undefined> =>
      context.restoreToolCall(request, {
        sessionId: 'web-session',
        framework,
        mcpServerNames: [],
        isCancelled: () => false
      })
    const start = (): void =>
      observe(
        context,
        {
          sessionId: 'web-session',
          update: {
            toolCallId: request.toolCall.toolCallId,
            kind: 'fetch',
            title: 'WebFetch',
            sessionUpdate: 'tool_call',
            status: 'pending',
            rawInput: {},
            ...(framework === 'claude-code' ? { _meta: { claudeCode: { toolName: tool } } } : {})
          }
        },
        framework
      )
    try {
      const policy = { profile: 'ask' as const, frameworkId: framework }
      expect(isNativeWebPermission((await restore())!, policy)).toBe(false)
      start()
      expect(isNativeWebPermission((await restore())!, policy)).toBe(true)
      expect(isNativeWebPermission((await restore())!, policy)).toBe(false)
      start()
      const foreign = await context.restoreToolCall(
        { ...request, sessionId: 'foreign' },
        {
          sessionId: 'foreign',
          framework,
          mcpServerNames: [],
          isCancelled: () => false
        }
      )
      expect(isNativeWebPermission(foreign!, policy)).toBe(false)
      context.clearSession('web-session')
      expect(isNativeWebPermission((await restore())!, policy)).toBe(false)
      start()
      observe(
        context,
        {
          sessionId: 'web-session',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'web-call',
            status: 'completed'
          }
        },
        framework
      )
      expect(isNativeWebPermission((await restore()) ?? request, policy)).toBe(false)
      start()
      context.dispose()
      expect(isNativeWebPermission((await restore())!, policy)).toBe(false)
    } finally {
      context.dispose()
    }
  })
  it('does not rearm a consumed search correlation on a duplicate tool_call', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const request = permissionRequest('session', 'search', {
      kind: 'fetch',
      rawInput: { query: 'p63' }
    })
    const notification: SessionNotification = {
      sessionId: 'session',
      update: {
        toolCallId: 'search',
        kind: 'fetch',
        rawInput: { query: 'p63' },
        title: 'Search',
        sessionUpdate: 'tool_call',
        _meta: { claudeCode: { toolName: 'WebSearch' } }
      }
    }
    const restore = (): Promise<RequestPermissionRequest | undefined> =>
      context.restoreToolCall(request, {
        sessionId: 'session',
        framework: 'claude-code',
        mcpServerNames: [],
        isCancelled: () => false
      })
    const policy = { profile: 'ask' as const, frameworkId: 'claude-code' as const }
    try {
      observe(context, notification, 'claude-code')
      expect(isNativeWebSearchPermission((await restore())!, policy)).toBe(true)
      observe(context, notification, 'claude-code')
      expect(isNativeWebSearchPermission((await restore())!, policy)).toBe(false)
    } finally {
      context.dispose()
    }
  })
  it('keeps a webfetch permission from an unrelated OpenCode tool Once-only', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting({
        capturePrompt: () => ({ sequence: 1, isCancellationAccepted: () => false }),
        currentInteractionSequence: () => 1
      })
    })
    try {
      observe(
        context,
        {
          sessionId: 'session-web',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'custom-1',
            title: 'custom_tool',
            kind: 'other',
            status: 'pending',
            rawInput: { url: 'https://example.org/' }
          }
        },
        'opencode'
      )
      const response = context.handleProviderRequest(
        permissionRequest('session-web', 'custom-1', {
          title: 'https://example.org/',
          kind: 'fetch',
          rawInput: { url: 'https://example.org/' }
        })
      )
      await vi.waitFor(() => expect(context.getPendingRequests()).toHaveLength(1))
      expect(
        context
          .getPendingRequests()[0]
          .options.map((option) => option.scope)
          .filter(Boolean)
      ).toEqual(['once'])
      context.cancelAllPending()
      await response
    } finally {
      context.dispose()
    }
  })
  it.each([
    {
      name: 'Claude Code',
      framework: 'claude-code' as const,
      title: 'mcp__open-science-notebook__notebook_execute',
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      toolKind: 'other' as const,
      rawInput: { language: 'python', code: 'token=test-notebook-secret\nprint(1)' },
      notificationRawInput: {
        language: 'python',
        code: 'token=test-notebook-secret\nprint(1)'
      },
      meta: { claudeCode: { toolName: 'mcp__open-science-notebook__notebook_execute' } }
    },
    {
      name: 'OpenCode',
      framework: 'opencode' as const,
      title: 'open_science_notebook_notebook_execute',
      providerToolName: 'open_science_notebook_notebook_execute',
      toolKind: 'other' as const,
      rawInput: { language: 'python', code: 'token=test-notebook-secret\nprint(1)' },
      notificationRawInput: {
        language: 'python',
        code: 'token=test-notebook-secret\nprint(1)'
      },
      meta: { toolName: 'open_science_notebook_notebook_execute' }
    },
    {
      name: 'Codex Responses / Bridge',
      framework: 'codex' as const,
      title: 'mcp.open-science-notebook.notebook_execute',
      providerToolName: 'notebook_execute',
      toolKind: 'execute' as const,
      rawInput: { language: 'python', code: 'token=test-notebook-secret\nprint(1)' },
      notificationRawInput: {
        server: 'open-science-notebook',
        tool: 'notebook_execute',
        arguments: { language: 'python', code: 'token=test-notebook-secret\nprint(1)' }
      },
      meta: { is_mcp_tool_call: true }
    }
  ])(
    'projects an exact restored Notebook replay through the original toolCallId for $name',
    async ({
      framework,
      title,
      providerToolName,
      toolKind,
      rawInput,
      notificationRawInput,
      meta
    }) => {
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting({
          sessionSnapshot: () => ({
            cwd: '/workspace',
            frameworkId: framework,
            permissionProfile: { selectedProfile: 'ask' }
          })
        })
      })
      const request = {
        requestId: 'permission-restored',
        sessionId: 'session-1',
        toolCallId: 'tool-original',
        title,
        providerToolName,
        isMcp: true,
        mcpIdentity: 'open-science-notebook/notebook_execute',
        toolKind,
        rawInput,
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' as const }]
      }
      const fingerprint = permissionRequestFingerprint(request)
      expect(fingerprint).toMatch(/^[a-f0-9]{64}$/)
      const restoredPermission = sanitizeSessionPermissionRuntimeContext({
        state: 'pending',
        request,
        originatingPromptMessageId: 'prompt-1',
        fingerprint,
        createdAt: 1
      })
      expect(restoredPermission).toBeDefined()
      expect(JSON.stringify(restoredPermission)).not.toContain('test-notebook-secret')
      const continuation: RestoredPermissionContinuation = {
        projectId: 'default-project',
        sessionId: request.sessionId,
        requestId: request.requestId,
        promptMessageId: 'prompt-1',
        fingerprint: fingerprint!,
        released: false,
        handoffStarted: false,
        handedOff: false
      }
      await context.prepareRestoredDecision(
        restoredPermission!,
        request.options[0],
        'default-project',
        continuation
      )
      // An older prompt's finally must not clear the newly restored presentation candidate.
      context.clearRestoredDecision('session-1', { ...continuation })

      observe(
        context,
        {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-replayed',
            title,
            kind: toolKind,
            status: 'pending',
            rawInput: notificationRawInput,
            _meta: meta
          }
        },
        framework
      )

      expect(context.presentationToolCallId('session-1', 'tool-replayed')).toBe('tool-original')
      context.clearRestoredDecision('session-1')
      expect(context.presentationToolCallId('session-1', 'tool-replayed')).toBe('tool-original')
      context.clearCorrelationsForSession('session-1')
      expect(context.presentationToolCallId('session-1', 'tool-replayed')).toBe('tool-replayed')
    }
  )

  it('preserves a legacy restored Notebook fingerprint above the current preview limit', async () => {
    const code = 'x'.repeat(7_600)
    const title = 'mcp.open-science-notebook.notebook_execute'
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting({
        sessionSnapshot: () => ({
          cwd: '/workspace',
          frameworkId: 'codex',
          permissionProfile: { selectedProfile: 'ask' }
        })
      })
    })
    const request = {
      requestId: 'permission-restored',
      sessionId: 'session-1',
      toolCallId: 'tool-original',
      title,
      providerToolName: 'notebook_execute',
      isMcp: true,
      mcpIdentity: 'open-science-notebook/notebook_execute',
      toolKind: 'execute' as const,
      rawInput: { language: 'python', code },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' as const }]
    }
    const restoredPermission = sanitizeSessionPermissionRuntimeContext({
      state: 'pending',
      request,
      originatingPromptMessageId: 'prompt-1',
      fingerprint: permissionRequestFingerprint(request)!,
      createdAt: 1
    })

    await context.prepareRestoredDecision(
      restoredPermission!,
      request.options[0],
      'default-project'
    )
    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-replayed',
          title,
          kind: 'execute',
          status: 'pending',
          rawInput: {
            server: 'open-science-notebook',
            tool: 'notebook_execute',
            arguments: { language: 'python', code }
          },
          _meta: { is_mcp_tool_call: true }
        }
      },
      'codex'
    )

    expect(context.presentationToolCallId('session-1', 'tool-replayed')).toBe('tool-original')
  })

  it('keeps a non-matching restored Notebook replay on its provider toolCallId', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const request = {
      requestId: 'permission-restored',
      sessionId: 'session-1',
      toolCallId: 'tool-original',
      title: 'open_science_notebook_notebook_execute',
      providerToolName: 'open_science_notebook_notebook_execute',
      isMcp: true,
      mcpIdentity: 'open-science-notebook/notebook_execute',
      toolKind: 'other' as const,
      rawInput: { language: 'python', code: 'print(1)' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' as const }]
    }
    await context.prepareRestoredDecision(
      {
        state: 'pending',
        request,
        originatingPromptMessageId: 'prompt-1',
        fingerprint: permissionRequestFingerprint(request)!,
        createdAt: 1
      },
      request.options[0],
      'default-project'
    )

    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-replayed',
          title: request.title,
          kind: 'other',
          status: 'pending',
          rawInput: { language: 'python', code: 'print(2)' },
          _meta: { toolName: request.providerToolName }
        }
      },
      'opencode'
    )

    expect(context.presentationToolCallId('session-1', 'tool-replayed')).toBe('tool-replayed')
  })

  it.each([
    ['Claude Code', 'claude-code'],
    ['OpenCode', 'opencode'],
    ['Codex Responses', 'codex'],
    ['Codex Bridge', 'codex']
  ] as const)(
    'reports allowed, rejected, and session-cancelled permission lifecycles for %s',
    async (_name, frameworkId) => {
      const onPermissionSettled = vi.fn()
      const onToolPermissionSettled = vi.fn()
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting({
          sessionSnapshot: () => ({
            cwd: '/workspace',
            frameworkId,
            permissionProfile: { selectedProfile: 'ask' }
          })
        }),
        onPermissionSettled,
        onToolPermissionSettled
      })

      const allowed = context.requestPermission(permissionRequest('session-1', 'allow-call'))
      const allowedRequest = context.getPendingRequests()[0]
      await context.respondToPermission(
        { requestId: allowedRequest.requestId, optionId: 'allow-once' },
        HUMAN_PERMISSION_ACTION_ORIGIN
      )
      await allowed

      const rejected = context.requestPermission(permissionRequest('session-1', 'reject-call'))
      const rejectedRequest = context.getPendingRequests()[0]
      await context.respondToPermission(
        { requestId: rejectedRequest.requestId, optionId: 'reject-once' },
        HUMAN_PERMISSION_ACTION_ORIGIN
      )
      await rejected

      const cancelled = context.requestPermission(permissionRequest('session-1', 'cancel-call'))
      const cancelledRequest = context.getPendingRequests()[0]
      context.cancelForSession('session-1')
      await cancelled

      expect(onPermissionSettled).toHaveBeenNthCalledWith(1, allowedRequest.requestId, 'resolved')
      expect(onPermissionSettled).toHaveBeenNthCalledWith(2, rejectedRequest.requestId, 'rejected')
      expect(onPermissionSettled).toHaveBeenNthCalledWith(
        3,
        cancelledRequest.requestId,
        'cancelled'
      )
      expect(onToolPermissionSettled).toHaveBeenNthCalledWith(1, allowedRequest, 'resolved')
      expect(onToolPermissionSettled).toHaveBeenNthCalledWith(2, rejectedRequest, 'rejected')
      expect(onToolPermissionSettled).toHaveBeenNthCalledWith(3, cancelledRequest, 'cancelled')
    }
  )

  it('retains the originating prompt for rejected and cancelled permission settlements', async () => {
    const onToolPermissionSettled = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting(),
      onToolPermissionSettled
    })
    const policyContext = {
      profile: 'ask' as const,
      frameworkId: 'opencode' as const,
      cwd: '/workspace',
      mcpServerNames: NOTEBOOK_SERVERS
    }

    const rejected = context.requestPermission(permissionRequest('session-1', 'reject-call'), {
      ...policyContext,
      promptMessageId: 'prompt-rejected'
    })
    const rejectedRequest = context.getPendingRequests()[0]
    await context.respondToPermission(
      { requestId: rejectedRequest.requestId, optionId: 'reject-once' },
      HUMAN_PERMISSION_ACTION_ORIGIN
    )
    await rejected

    const cancelled = context.requestPermission(permissionRequest('session-1', 'cancel-call'), {
      ...policyContext,
      promptMessageId: 'prompt-cancelled'
    })
    const cancelledRequest = context.getPendingRequests()[0]
    context.cancelForSession('session-1')
    await cancelled

    expect(onToolPermissionSettled).toHaveBeenNthCalledWith(1, rejectedRequest, 'rejected', {
      promptMessageId: 'prompt-rejected'
    })
    expect(onToolPermissionSettled).toHaveBeenNthCalledWith(2, cancelledRequest, 'cancelled', {
      promptMessageId: 'prompt-cancelled'
    })
  })

  it('does not create an approval wait for trusted automatic permission', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const params = permissionRequest('session-1', 'auto-call')

    await expect(
      context.requestPermission(params, {
        profile: 'full',
        frameworkId: 'opencode',
        cwd: '/workspace',
        mcpServerNames: NOTEBOOK_SERVERS
      })
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })

    expect(context.getPendingRequests()).toEqual([])
  })

  it('cancels a late OpenCode primary request when no prompt owns the active Session', async () => {
    const emitPermissionRequest = vi.fn()
    const resolveReviewerPermission = vi.fn()
    const onToolPermissionSettled = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest,
      routing: permissionRouting({ resolveReviewerPermission }),
      onToolPermissionSettled
    })

    await expect(
      context.handleProviderRequest(
        permissionRequest('primary-session', 'late-call', { title: 'Bash', kind: 'execute' })
      )
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(resolveReviewerPermission).not.toHaveBeenCalled()
    expect(emitPermissionRequest).not.toHaveBeenCalled()
    expect(onToolPermissionSettled).not.toHaveBeenCalled()
  })

  it('reports a late-cancelled OpenCode Notebook permission as permission-closed activity', async () => {
    const onToolPermissionSettled = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting({
        capturePrompt: () => ({
          sequence: 7,
          promptMessageId: 'prompt-1',
          isCancellationAccepted: () => true
        }),
        currentInteractionSequence: () => 7
      }),
      onToolPermissionSettled
    })

    await expect(
      context.handleProviderRequest(
        permissionRequest('session-1', 'late-notebook-call', {
          rawInput: { language: 'python', code: 'print(1)' }
        })
      )
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })

    expect(onToolPermissionSettled).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        toolCallId: 'late-notebook-call',
        title: 'open_science_notebook_notebook_execute',
        isMcp: true,
        mcpIdentity: 'open-science-notebook/notebook_execute',
        rawInput: { language: 'python', code: 'print(1)' }
      }),
      'cancelled',
      { promptMessageId: 'prompt-1' }
    )
  })

  it('routes an isolated OpenCode reviewer request without a primary attachment', async () => {
    const reviewerResponse = {
      outcome: { outcome: 'selected' as const, optionId: 'reject-once' }
    }
    const resolveReviewerPermission = vi.fn(() => reviewerResponse)
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting({
        hasActivePrimarySession: () => false,
        reviewerContextFor: () => ({
          frameworkId: 'opencode',
          mcpServerNames: ['open-science-reviewer']
        }),
        resolveReviewerPermission
      })
    })
    const request = permissionRequest('reviewer-session', 'reviewer-call', {
      title: 'Bash',
      kind: 'execute'
    })

    await expect(context.handleProviderRequest(request)).resolves.toEqual(reviewerResponse)
    expect(resolveReviewerPermission).toHaveBeenCalledWith(request)
  })

  it('correlates provider updates under the stable adopted Session identity', () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting({
        resolveAppSessionId: () => 'stable-session',
        sessionSnapshot: () => ({
          frameworkId: 'codex',
          permissionProfile: { selectedProfile: 'ask' }
        })
      })
    })

    context.observeProviderUpdate({
      sessionId: 'provider-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'mcp.open-science-notebook.notebook_execute',
        kind: 'execute',
        status: 'pending',
        rawInput: {
          server: 'open-science-notebook',
          tool: 'notebook_execute',
          arguments: { language: 'python', code: 'print(1)' }
        },
        _meta: { is_mcp_tool_call: true }
      }
    })

    expect(context.snapshot().sessions).toMatchObject({
      'stable-session': { codexMcpIdentities: 1 }
    })
    expect(context.snapshot().sessions).not.toHaveProperty('provider-session')
  })

  it('consumes a Codex MCP identity only for the matching session, call, and tool', () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          kind: 'execute',
          title: 'mcp.open-science-notebook.ask_user_question',
          status: 'pending',
          rawInput: {
            server: 'open-science-notebook',
            tool: 'ask_user_question',
            arguments: {}
          },
          _meta: { is_mcp_tool_call: true }
        }
      },
      'codex'
    )

    expect(
      context.consumeTrustedCodexMcpToolCall(
        'wrong-session',
        'call-1',
        'open-science-notebook/ask_user_question'
      )
    ).toBe(false)
    expect(
      context.consumeTrustedCodexMcpToolCall(
        'session-1',
        'wrong-call',
        'open-science-notebook/ask_user_question'
      )
    ).toBe(false)
    expect(
      context.consumeTrustedCodexMcpToolCall(
        'session-1',
        'call-1',
        'open-science-notebook/notebook_state'
      )
    ).toBe(false)
    expect(
      context.consumeTrustedCodexMcpToolCall(
        'session-1',
        'call-1',
        'open-science-notebook/ask_user_question'
      )
    ).toBe(true)
    expect(
      context.consumeTrustedCodexMcpToolCall(
        'session-1',
        'call-1',
        'open-science-notebook/ask_user_question'
      )
    ).toBe(false)
  })

  it('correlates sparse Codex approvals and bounds retained provider aliases', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })

    for (let index = 0; index < 40; index += 1) {
      observe(
        context,
        {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: `call-${index}`,
            kind: 'execute',
            title: 'mcp.open-science-notebook.notebook_execute',
            status: 'pending',
            rawInput: {
              server: 'open-science-notebook',
              tool: 'notebook_execute',
              arguments: { language: 'python', code: `print(${index})` }
            },
            _meta: { is_mcp_tool_call: true }
          }
        },
        'codex'
      )
    }

    expect(context.snapshot()).toEqual({
      pendingRequests: [],
      sessions: {
        'session-1': {
          codexMcpIdentities: 32,
          claudeCodeMcpInputs: 0,
          opencodeMcpInputs: 0,
          opencodeNativeSkills: 0,
          opencodeClosedToolCalls: 0,
          pendingWaiters: 0
        }
      }
    })

    const restored = await context.restoreToolCall(
      {
        ...permissionRequest('session-1', 'call-39', {
          title: undefined,
          kind: 'execute',
          rawInput: undefined
        }),
        _meta: { is_mcp_tool_approval: true }
      },
      {
        sessionId: 'session-1',
        framework: 'codex',
        mcpServerNames: NOTEBOOK_SERVERS,
        isCancelled: () => false
      }
    )

    expect(restored?.toolCall).toMatchObject({
      title: 'mcp.open-science-notebook.notebook_execute',
      rawInput: { language: 'python', code: 'print(39)' },
      _meta: { toolName: 'notebook_execute' }
    })
  })

  it('rendezvouses an OpenCode request with a bounded late preview and removes its waiter', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    const code = 'x <- 1\n'.repeat(2_000)

    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'open_science_notebook_notebook_execute',
          kind: 'other',
          status: 'pending',
          rawInput: {}
        }
      },
      'opencode'
    )

    const restored = context.restoreToolCall(permissionRequest('session-1', 'call-1'), {
      sessionId: 'session-1',
      framework: 'opencode',
      mcpServerNames: NOTEBOOK_SERVERS,
      isCancelled: () => false
    })

    await vi.waitFor(() => expect(context.snapshot().sessions['session-1']?.pendingWaiters).toBe(1))

    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          rawInput: { language: 'r', code }
        }
      },
      'opencode'
    )

    const result = await restored
    expect(result?.toolCall.rawInput).toEqual({
      language: 'r',
      code: code.slice(0, 7_500),
      inputTruncated: true
    })
    expect(context.snapshot().sessions['session-1']?.pendingWaiters ?? 0).toBe(0)
  })

  it('keeps the permission preview bounded while authorizing the complete trusted input', async () => {
    const code = 'x <- 1\n'.repeat(2_000)
    const onNotebookExecutionAuthorized = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: (request) => {
        queueMicrotask(() => {
          void context.respondToPermission(
            { requestId: request.requestId, optionId: 'allow-once' },
            HUMAN_PERMISSION_ACTION_ORIGIN
          )
        })
      },
      routing: permissionRouting({
        capturePrompt: () => ({
          sequence: 1,
          promptMessageId: 'prompt-1',
          isCancellationAccepted: () => false
        }),
        currentInteractionSequence: () => 1
      }),
      onNotebookExecutionAuthorized
    })

    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'open_science_notebook_repl_execute',
          kind: 'other',
          status: 'pending',
          rawInput: { code }
        }
      },
      'opencode'
    )

    await expect(
      context.handleProviderRequest(
        permissionRequest('session-1', 'call-1', {
          title: 'open_science_notebook_repl_execute',
          rawInput: {}
        })
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(onNotebookExecutionAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'executeControl',
        rawInput: {
          language: 'javascript',
          code: code.slice(0, 7_500),
          inputTruncated: true
        },
        executionInput: { code }
      })
    )
  })

  it.each([false, true])(
    'requires native bypass for Notebook authorization after a rollback (native=%s)',
    (native) => {
      const authorized = vi.fn()
      const full = {
        selectedProfile: 'full' as const,
        effectiveProfile: 'full' as const,
        currentModeId: native ? 'bypassPermissions' : 'default',
        availableModeIds: ['default', 'bypassPermissions'],
        fullAccessAvailable: true
      }
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting({
          currentFramework: () =>
            native
              ? {
                  ...claudeCodeFramework,
                  mapPermissionProfile: resolvePermissionProfileApplication
                }
              : claudeCodeFramework,
          sessionSnapshot: () => ({
            cwd: '/workspace',
            frameworkId: 'claude-code',
            permissionProfile: full
          }),
          capturePrompt: () => ({
            sequence: 1,
            promptMessageId: 'prompt-1',
            isCancellationAccepted: () => false
          })
        }),
        onNotebookExecutionAuthorized: authorized
      })
      const observe = (toolCallId: string): void =>
        context.observeProviderUpdate({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: 'mcp__open-science-notebook__notebook_execute',
            kind: 'execute',
            status: 'pending',
            rawInput: { language: 'python', code: 'print(1)' }
          }
        })
      context.setLivePermissionProfile('session-1', full)
      context.beginPermissionProfileTransition(
        'session-1',
        { ...full, selectedProfile: 'ask', effectiveProfile: 'ask', currentModeId: 'default' },
        () => true
      )
      observe('during')
      expect(authorized).not.toHaveBeenCalled()
      context.setLivePermissionProfile('session-1', full)
      observe('after-rollback')
      if (!native) {
        expect(authorized).not.toHaveBeenCalled()
        return
      }
      expect(authorized).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ toolCallId: 'after-rollback' })
      )
    }
  )

  it('authorizes a native Claude Notebook call once when executable input arrives late', () => {
    const onNotebookExecutionAuthorized = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting(),
      onNotebookExecutionAuthorized
    })
    const toolCall = {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'call-1',
        title: 'mcp__open-science-notebook__notebook_execute',
        kind: 'execute' as const,
        status: 'pending' as const,
        rawInput: {}
      }
    }
    const permissionContext = {
      sessionId: 'session-1',
      framework: 'claude-code' as const,
      mcpServerNames: NOTEBOOK_SERVERS,
      nativeFullAccess: true,
      promptMessageId: 'prompt-1'
    }

    context.observeToolCall(toolCall, permissionContext)
    for (let index = 0; index < 2; index += 1) {
      context.observeToolCall(
        {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'in_progress',
            rawInput: { language: 'python', code: 'print(1)' }
          }
        },
        permissionContext
      )
    }

    expect(onNotebookExecutionAuthorized).toHaveBeenCalledOnce()
    expect(onNotebookExecutionAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        toolCallId: 'call-1',
        promptMessageId: 'prompt-1',
        method: 'execute',
        executionInput: { language: 'python', code: 'print(1)' }
      })
    )
  })

  it('authorizes a native CodeBuddy Notebook call in full access mode', () => {
    const onNotebookExecutionAuthorized = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting(),
      onNotebookExecutionAuthorized
    })
    const toolCall = {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'call-1',
        title: 'mcp__open-science-notebook__notebook_execute',
        kind: 'execute' as const,
        status: 'pending' as const,
        rawInput: { language: 'python', code: 'print(1)' },
        _meta: {
          'codebuddy.ai/toolName': 'mcp__open-science-notebook__notebook_execute'
        }
      }
    }
    const permissionContext = {
      sessionId: 'session-1',
      framework: 'codebuddy' as const,
      mcpServerNames: NOTEBOOK_SERVERS,
      nativeFullAccess: true,
      promptMessageId: 'prompt-1'
    }

    context.observeToolCall(toolCall, permissionContext)
    context.observeToolCall(toolCall, permissionContext)

    expect(onNotebookExecutionAuthorized).toHaveBeenCalledOnce()
    expect(onNotebookExecutionAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        toolCallId: 'call-1',
        promptMessageId: 'prompt-1',
        method: 'execute',
        executionInput: { language: 'python', code: 'print(1)' }
      })
    )
  })

  it('keeps a human-only decision parked when an agent-origin action tries to resolve it', async () => {
    const emitted: Array<{ requestId: string }> = []
    const context = new AcpPermissionContext({
      emitPermissionRequest: (request) => emitted.push(request),
      routing: permissionRouting()
    })
    const pending = context.requestPermission(permissionRequest('session-1', 'call-1'))

    await expect(
      context.respondToPermission(
        { requestId: emitted[0].requestId, optionId: 'allow-once' },
        AGENT_PERMISSION_ACTION_ORIGIN
      )
    ).resolves.toBe(false)
    expect(context.snapshot().pendingRequests).toEqual([
      {
        requestId: emitted[0].requestId,
        sessionId: 'session-1',
        toolCallId: 'call-1',
        requiredOrigin: 'human'
      }
    ])

    await expect(
      context.respondToPermission(
        { requestId: emitted[0].requestId, optionId: 'allow-once' },
        HUMAN_PERMISSION_ACTION_ORIGIN
      )
    ).resolves.toBe(true)
    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' }
    } satisfies RequestPermissionResponse)
  })

  it.each([
    ['notebook_execute', 'python'],
    ['repl_execute', 'javascript'],
    ['bash_execute', 'bash']
  ])(
    'waits for delayed managed OpenCode %s arguments without trusting a sibling',
    async (tool, language) => {
      vi.useFakeTimers()
      const onOpenCodeWaitTimeout = vi.fn()
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting({ openCodeReadGateway: () => ({ takeRead: vi.fn() }) }),
        onOpenCodeWaitTimeout
      })
      try {
        const title = 'open_science_notebook_' + tool
        const pending = context.restoreToolCall(permissionRequest('A', 'call', { title }), {
          sessionId: 'A',
          framework: 'opencode',
          mcpServerNames: NOTEBOOK_SERVERS,
          isCancelled: () => false
        })
        const notify = (sessionId: string): void =>
          observe(
            context,
            {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call',
                title,
                kind: 'other',
                status: 'in_progress',
                rawInput: { code: sessionId }
              }
            },
            'opencode'
          )
        notify('B')
        await vi.advanceTimersByTimeAsync(2_200)
        expect(context.snapshot().sessions.A?.pendingWaiters).toBe(1)
        notify('A')
        const restored = await pending
        expect(trustedMcpToolIdentity(restored!)).toBe('open-science-notebook/' + tool)
        expect(restored?.toolCall.rawInput).toEqual({ code: 'A', language })
        expect(onOpenCodeWaitTimeout).not.toHaveBeenCalled()
      } finally {
        context.dispose()
        vi.useRealTimers()
      }
    }
  )

  it('bounds a missing managed Notebook observation without granting identity', async () => {
    vi.useFakeTimers()
    const onOpenCodeWaitTimeout = vi.fn()
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting({ openCodeReadGateway: () => ({ takeRead: vi.fn() }) }),
      onOpenCodeWaitTimeout
    })
    try {
      const request = permissionRequest('A', 'call')
      const pending = context.restoreToolCall(request, {
        sessionId: 'A',
        framework: 'opencode',
        mcpServerNames: NOTEBOOK_SERVERS,
        isCancelled: () => false
      })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(trustedMcpToolIdentity((await pending)!)).toBeUndefined()
      expect(onOpenCodeWaitTimeout).toHaveBeenCalledWith({
        sessionId: 'A',
        toolCallId: 'call',
        waitMs: 5_000
      })
      expect(context.snapshot().sessions.A?.pendingWaiters ?? 0).toBe(0)
    } finally {
      context.dispose()
      vi.useRealTimers()
    }
  })

  it('drops waiter and preview residue when OpenCode correlation times out', async () => {
    vi.useFakeTimers()
    try {
      const onOpenCodeWaitTimeout = vi.fn()
      const context = new AcpPermissionContext({
        emitPermissionRequest: vi.fn(),
        routing: permissionRouting(),
        onOpenCodeWaitTimeout
      })
      observe(
        context,
        {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'open_science_notebook_notebook_execute',
            kind: 'other',
            status: 'pending',
            rawInput: {}
          }
        },
        'opencode'
      )
      const restored = context.restoreToolCall(permissionRequest('session-1', 'call-1'), {
        sessionId: 'session-1',
        framework: 'opencode',
        mcpServerNames: NOTEBOOK_SERVERS,
        isCancelled: () => false
      })

      await vi.advanceTimersByTimeAsync(1_000)

      await expect(restored).resolves.toMatchObject({
        toolCall: { _meta: { toolName: 'open_science_notebook_notebook_execute' } }
      })
      expect(onOpenCodeWaitTimeout).toHaveBeenCalledWith({
        sessionId: 'session-1',
        toolCallId: 'call-1',
        waitMs: 1_000
      })
      expect(context.snapshot()).toEqual({ pendingRequests: [], sessions: {} })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels pending correlation waiters and decisions on session cleanup', async () => {
    const emitted: Array<{ requestId: string }> = []
    const context = new AcpPermissionContext({
      emitPermissionRequest: (request) => emitted.push(request),
      routing: permissionRouting()
    })

    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'open_science_notebook_notebook_execute',
          kind: 'other',
          status: 'pending',
          rawInput: {}
        }
      },
      'opencode'
    )
    const correlation = context.restoreToolCall(permissionRequest('session-1', 'call-1'), {
      sessionId: 'session-1',
      framework: 'opencode',
      mcpServerNames: NOTEBOOK_SERVERS,
      isCancelled: () => false
    })
    const decision = context.requestPermission(permissionRequest('session-1', 'call-2'))

    await vi.waitFor(() => expect(context.snapshot().sessions['session-1']?.pendingWaiters).toBe(1))
    context.cancelForSession('session-1')

    await expect(correlation).resolves.toBeUndefined()
    await expect(decision).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(context.snapshot()).toEqual({ pendingRequests: [], sessions: {} })
  })

  it('disposes every session without retaining preview or waiter metadata', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'open_science_notebook_notebook_execute',
          kind: 'other',
          status: 'pending',
          rawInput: {}
        }
      },
      'opencode'
    )
    const correlation = context.restoreToolCall(permissionRequest('session-1', 'call-1'), {
      sessionId: 'session-1',
      framework: 'opencode',
      mcpServerNames: NOTEBOOK_SERVERS,
      isCancelled: () => false
    })

    await vi.waitFor(() => expect(context.snapshot().sessions['session-1']?.pendingWaiters).toBe(1))
    context.dispose()

    await expect(correlation).resolves.toBeUndefined()
    expect(context.snapshot()).toEqual({ pendingRequests: [], sessions: {} })
  })

  it('disposes complete execution input after its permission preview is consumed', async () => {
    const context = new AcpPermissionContext({
      emitPermissionRequest: vi.fn(),
      routing: permissionRouting()
    })
    observe(
      context,
      {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'open_science_notebook_notebook_execute',
          kind: 'other',
          status: 'pending',
          rawInput: { language: 'python', code: 'print(1)' }
        }
      },
      'opencode'
    )

    await context.restoreToolCall(permissionRequest('session-1', 'call-1'), {
      sessionId: 'session-1',
      framework: 'opencode',
      mcpServerNames: NOTEBOOK_SERVERS,
      isCancelled: () => false
    })
    expect(context.snapshot().sessions).toHaveProperty('session-1')

    context.dispose()

    expect(context.snapshot()).toEqual({ pendingRequests: [], sessions: {} })
  })
})
