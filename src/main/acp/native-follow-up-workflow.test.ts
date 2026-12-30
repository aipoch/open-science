import { describe, expect, it, vi } from 'vitest'
import { RequestError } from '@agentclientprotocol/sdk'

import { createMainPromptSideChatRelay } from '../side-chat/main-prompt-relay'
import {
  AcpNativeFollowUpWorkflow,
  finalizeNativeFollowUpPreparedContent,
  type NativeFollowUpPreparedContent,
  type NativeFollowUpUserMessage
} from './native-follow-up-workflow'
import { ACP_STEERING_METHOD, CODEBUDDY_STEER_METHOD } from './native-follow-up'
import { SideChatRelayOwner } from './side-chat-relay-owner'
import { HARNESS_STEERING_RECEIPT } from '../harness-acp/config'

const published: NativeFollowUpUserMessage[] = []
const steeringOrigin = { promptMessageId: 'prompt-live', executionId: 'turn-1' }

type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const createWorkflow = (
  overrides: {
    advertised?: boolean
    missingOwner?: boolean
    admitSteering?: () => 'live' | Promise<'committed' | 'unconfirmed'>
    livePrompt?: boolean | (() => boolean)
    sideChatInteraction?: () => boolean
    pendingPermission?: boolean | (() => boolean)
    livePromptTurn?: () =>
      { turnToken: string; signal: AbortSignal; promptMessageId?: string } | undefined
    frameworkId?: 'claude-code' | 'opencode' | 'codex' | 'codebuddy' | 'open-science-agent'
    openCodeHttp?: boolean
    openCodeVersion?: 2
    providerSessionId?: string | null
    request?: (
      method: string,
      params: unknown,
      options?: { cancellationSignal?: AbortSignal }
    ) => Promise<unknown>
    followUpTimeoutMs?: number
    fetchImpl?: typeof fetch
    appendOpenCodeInputs?: (paths: readonly string[]) => void
    prepareFollowUp?: ConstructorParameters<typeof AcpNativeFollowUpWorkflow>[0]['prepareFollowUp']
    prepareTurnInputs?: ConstructorParameters<
      typeof AcpNativeFollowUpWorkflow
    >[0]['prepareTurnInputs']
  } = {}
): {
  request: (method: string, params: unknown) => Promise<unknown>
  workflow: AcpNativeFollowUpWorkflow
} => {
  published.length = 0
  const request = overrides.request ?? vi.fn(async () => ({ outcome: 'injected' }))
  return {
    request,
    workflow: new AcpNativeFollowUpWorkflow({
      runtimeSessions: overrides.missingOwner
        ? undefined
        : { canSteer: async () => true, admitSteering: overrides.admitSteering ?? (() => 'live') },
      connection: () =>
        ({
          agent: { request }
        }) as never,
      capabilities: () =>
        Object.freeze({
          close: true,
          delete: true,
          resume: true,
          steering: overrides.advertised ?? true
        }),
      frameworkId: () => overrides.frameworkId ?? 'claude-code',
      openCodeUsageApi: () =>
        overrides.openCodeHttp
          ? Object.freeze({
              baseUrl: 'http://127.0.0.1:4096/',
              authorization: 'Basic test',
              version: overrides.openCodeVersion
            })
          : undefined,
      activeProviderSessionId: () =>
        overrides.providerSessionId === undefined
          ? 'provider-1'
          : (overrides.providerSessionId ?? undefined),
      hasLivePrompt: () =>
        typeof overrides.livePrompt === 'function'
          ? overrides.livePrompt()
          : (overrides.livePrompt ?? true),
      hasPendingSideChatInteraction: overrides.sideChatInteraction,
      hasPendingPermission: () =>
        typeof overrides.pendingPermission === 'function'
          ? overrides.pendingPermission()
          : (overrides.pendingPermission ?? false),
      livePrompt: () => {
        if (overrides.livePromptTurn) return overrides.livePromptTurn()
        const isLive =
          typeof overrides.livePrompt === 'function'
            ? overrides.livePrompt()
            : (overrides.livePrompt ?? true)
        return isLive
          ? {
              turnToken: 'turn-1',
              signal: new AbortController().signal,
              promptMessageId: 'prompt-live'
            }
          : undefined
      },
      sessionCwd: () => '/workspace',
      publishUserMessage: (input) => {
        published.push(input)
      },
      createMessageId: () => 'message-steer-1',
      fetchImpl: overrides.fetchImpl,
      captureOpenCodeInputAppender: () => overrides.appendOpenCodeInputs,
      ...(overrides.prepareFollowUp ? { prepareFollowUp: overrides.prepareFollowUp } : {}),
      ...(overrides.prepareTurnInputs ? { prepareTurnInputs: overrides.prepareTurnInputs } : {}),
      ...(overrides.followUpTimeoutMs !== undefined
        ? { followUpTimeoutMs: overrides.followUpTimeoutMs }
        : {})
    })
  }
}

describe('AcpNativeFollowUpWorkflow', () => {
  it.each(['receipt', 'turn release'] as const)(
    'waits for the ordered built-in receipt after RPC success until %s',
    async (finish) => {
      const requestSent = Promise.withResolvers<void>()
      const { workflow, request } = createWorkflow({
        frameworkId: 'open-science-agent',
        request: vi.fn(async () => {
          requestSent.resolve()
          return { outcome: 'injected' }
        })
      })
      const sending = workflow.steerFollowUp({ sessionId: 'app-1', text: 'steer' })
      await requestSent.promise
      expect(request).toHaveBeenCalledWith(
        ACP_STEERING_METHOD,
        expect.objectContaining({
          _meta: expect.objectContaining({ [HARNESS_STEERING_RECEIPT]: 'message-steer-1' })
        })
      )
      expect(published).toEqual([])
      const update = {
        sessionUpdate: 'user_message_chunk' as const,
        messageId: 'message-steer-1',
        content: { type: 'text' as const, text: '' },
        _meta: { [HARNESS_STEERING_RECEIPT]: true }
      }
      workflow.acceptBuiltInReceipt('app-1', { sessionId: 'different-provider', update })
      expect(published).toEqual([])
      if (finish === 'receipt') {
        workflow.acceptBuiltInReceipt('app-1', { sessionId: 'provider-1', update })
        workflow.acceptBuiltInReceipt('app-1', { sessionId: 'provider-1', update })
        await expect(sending).resolves.toMatchObject({
          injected: true,
          messageId: 'message-steer-1'
        })
        expect(published).toHaveLength(1)
      } else {
        workflow.releaseTurn('app-1', 'turn-1')
        await expect(sending).resolves.toEqual({
          injected: false,
          reason: 'delivery-unconfirmed',
          source: 'transport'
        })
        expect(published).toEqual([])
      }
    }
  )

  it('keeps a built-in RPC rejected before the steering handler eligible for fallback', async () => {
    const { workflow } = createWorkflow({
      frameworkId: 'open-science-agent',
      request: vi.fn(async () => {
        throw RequestError.invalidParams()
      })
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'steer' })).resolves.toEqual({
      injected: false,
      reason: 'dispatch-failed'
    })
    expect(published).toEqual([])
  })

  it.each([
    [{ outcome: 'promptRequired', reason: 'noRunningTurn' }, { reason: 'prompt-required' }],
    [{ outcome: 'deliveryUnconfirmed' }, { reason: 'delivery-unconfirmed', source: 'model' }],
    [{}, { reason: 'delivery-unconfirmed', source: 'transport' }]
  ] as const)('keeps the built-in acknowledgement outcome %j distinct', async (reply, result) => {
    const close = vi.fn()
    const { workflow, request } = createWorkflow({
      frameworkId: 'open-science-agent',
      request: vi.fn(async () => reply),
      prepareFollowUp: async () => ({ prompt: [{ type: 'text', text: 'steer' }], close })
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'steer' })).resolves.toEqual({
      injected: false,
      ...result
    })
    expect(request).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(published).toEqual([])
  })

  it('refuses a user follow-up without Main admission before preparation', async () => {
    const prepareFollowUp = vi.fn()
    const { workflow, request } = createWorkflow({ missingOwner: true, prepareFollowUp })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'B' })).resolves.toEqual({
      injected: false,
      reason: 'no-live-turn'
    })
    expect(prepareFollowUp).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('prepares a skill from parts alone', async () => {
    const prepareFollowUp = vi.fn(async () => ({
      prompt: [{ type: 'text' as const, text: 'Use Research' }]
    }))
    const { workflow } = createWorkflow({ prepareFollowUp })
    const parts = [{ type: 'skill' as const, id: 'research', name: 'Research' }]
    const result = await workflow.steerFollowUp({ sessionId: 'app-1', text: '', parts })
    expect(result.injected).toBe(true)
    expect(prepareFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({ forcedSkillIds: ['research'], parts }),
      expect.anything()
    )
  })

  it.each([408, 409, 500, 502])('holds uncertain OpenCode HTTP %s deliveries', async (status) => {
    const { workflow } = createWorkflow({
      frameworkId: 'opencode',
      advertised: false,
      openCodeHttp: true,
      fetchImpl: vi.fn<FetchImpl>(async () => new Response('', { status }))
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'steer' })
    ).resolves.toMatchObject({
      injected: false,
      reason: 'delivery-unconfirmed'
    })
    expect(published).toEqual([])
  })

  it.each([400, 401, 403, 404, 405, 422])('keeps OpenCode HTTP %s retryable', async (status) => {
    const { workflow } = createWorkflow({
      frameworkId: 'opencode',
      advertised: false,
      openCodeHttp: true,
      fetchImpl: vi.fn<FetchImpl>(async () => new Response('', { status }))
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'steer' })).resolves.toEqual({
      injected: false,
      reason: 'dispatch-failed'
    })
    expect(published).toEqual([])
  })

  it.each([
    [409, '', 'dispatch-failed'],
    [502, '{"_tag":"SkillLoadError","skill":"demo","message":"failed"}', 'dispatch-failed'],
    [502, '{"_tag":"GatewayError"}', 'delivery-unconfirmed'],
    [502, '<html>Bad Gateway</html>', 'delivery-unconfirmed'],
    [502, '', 'delivery-unconfirmed']
  ] as const)('classifies OpenCode v2 HTTP %s with body %s', async (status, body, reason) => {
    const { workflow } = createWorkflow({
      frameworkId: 'opencode',
      advertised: false,
      openCodeHttp: true,
      openCodeVersion: 2,
      fetchImpl: vi.fn<FetchImpl>(async () => new Response(body, { status }))
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'steer' })
    ).resolves.toMatchObject({ injected: false, reason })
    expect(published).toEqual([])
  })

  it('steers into the OpenCode 2.x inbox without starting a second runner', async () => {
    const commitImageBudget = vi.fn()
    const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
      if (String(url) !== 'http://127.0.0.1:4096/api/session/provider-1/prompt')
        return new Response('', { status: 404 })
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({
        text: 'continue here',
        files: [{ uri: 'data:image/png;base64,aA==', name: 'image' }],
        delivery: 'steer',
        resume: false
      })
      return new Response(
        JSON.stringify({
          data: {
            id: 'msg_1',
            sessionID: 'provider-1',
            type: 'user',
            payload: { text: body.text },
            delivery: 'steer'
          }
        })
      )
    })
    const { workflow, request } = createWorkflow({
      frameworkId: 'opencode',
      advertised: false,
      openCodeHttp: true,
      openCodeVersion: 2,
      fetchImpl,
      prepareFollowUp: async () => ({
        prompt: [
          { type: 'text', text: 'continue here' },
          { type: 'image', mimeType: 'image/png', data: 'aA==' }
        ],
        commitImageBudget
      })
    })
    expect(
      await workflow.steerFollowUp({ sessionId: 'app-1', text: 'continue here' })
    ).toMatchObject({ injected: true })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(commitImageBudget).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
    expect(published).toHaveLength(1)
  })

  it('releases unsent follow-up preparation when its turn stops and closes late resources', async () => {
    const turn = new AbortController()
    let finishPreparation!: (value: {
      prompt: []
      close: () => void
      commitImageBudget: () => void
    }) => void
    const close = vi.fn()
    const commitImageBudget = vi.fn()
    const fetchImpl = vi.fn<FetchImpl>()
    const { workflow } = createWorkflow({
      frameworkId: 'opencode',
      advertised: false,
      openCodeHttp: true,
      fetchImpl,
      livePromptTurn: () => ({
        turnToken: 'turn-1',
        promptMessageId: 'prompt-live',
        signal: turn.signal
      }),
      prepareFollowUp: () =>
        new Promise((resolve) => {
          finishPreparation = resolve
        })
    })
    const pending = workflow.steerFollowUp({ sessionId: 'app-1', text: 'queued' })
    turn.abort()
    await expect(pending).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    finishPreparation({ prompt: [], close, commitImageBudget })
    await Promise.resolve()
    expect(close).toHaveBeenCalledOnce()
    expect(commitImageBudget).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('releases input preparation on cancellation without committing its late result', async () => {
    const turn = new AbortController()
    const close = vi.fn()
    const commit = vi.fn()
    const discard = vi.fn(async () => undefined)
    let finish!: (value: { inputs: []; commit: () => void; discard: () => Promise<void> }) => void
    const prepareTurnInputs = vi.fn(
      () =>
        new Promise<{ inputs: []; commit: () => void; discard: () => Promise<void> }>((resolve) => {
          finish = resolve
        })
    )
    const { workflow, request } = createWorkflow({
      livePromptTurn: () => ({
        turnToken: 'turn-1',
        promptMessageId: 'prompt-live',
        signal: turn.signal
      }),
      prepareTurnInputs,
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text', text: 'see file' }],
        close,
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      })
    })
    const pending = workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
    await vi.waitFor(() => expect(prepareTurnInputs).toHaveBeenCalledOnce())
    turn.abort()
    await expect(pending).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    expect(discard).not.toHaveBeenCalled()
    finish({ inputs: [], commit, discard })
    await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce())
    expect(commit).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })

  it('observes a late preparation failure after cancellation without dispatching', async () => {
    const turn = new AbortController()
    let fail!: (error: Error) => void
    const { workflow, request } = createWorkflow({
      livePromptTurn: () => ({
        turnToken: 'turn-1',
        promptMessageId: 'prompt-live',
        signal: turn.signal
      }),
      prepareFollowUp: () =>
        new Promise((_resolve, reject) => {
          fail = reject
        })
    })
    const pending = workflow.steerFollowUp({ sessionId: 'app-1', text: 'queued' })
    turn.abort()
    await expect(pending).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    fail(new Error('late preparation failure'))
    await Promise.resolve()
    expect(request).not.toHaveBeenCalled()
  })

  it('reports accepted delivery even when the synchronous input commit fails', async () => {
    const commit = vi.fn(() => {
      throw new Error('registration conflict')
    })
    const { workflow, request } = createWorkflow({
      prepareTurnInputs: async () => ({ inputs: [], commit }),
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text', text: 'see file' }],
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      })
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
    ).resolves.toMatchObject({ injected: true })
    expect(request).toHaveBeenCalledOnce()
    expect(commit).toHaveBeenCalledOnce()
    expect(published).toHaveLength(1)
  })

  it('releases unsent preparation when the turn finishes normally', async () => {
    let finish!: (value: { prompt: []; close: () => void }) => void
    const close = vi.fn()
    const { workflow, request } = createWorkflow({
      prepareFollowUp: () =>
        new Promise((resolve) => {
          finish = resolve
        })
    })
    const pending = workflow.steerFollowUp({ sessionId: 'app-1', text: 'queued' })
    workflow.releaseTurn('app-1', 'turn-1')
    await expect(pending).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    finish({ prompt: [], close })
    await Promise.resolve()
    expect(close).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })

  it('Q03 rechecks the bound generation after preparing a follow-up', async () => {
    let current = true
    const close = vi.fn()
    const { workflow, request } = createWorkflow({
      prepareFollowUp: async () => {
        current = false
        return { prompt: [{ type: 'text', text: 'Queued' }], close }
      }
    })
    expect(
      await workflow.steerFollowUp({ sessionId: 'session-1', text: 'Queued' }, () => current)
    ).toMatchObject({ injected: false })
    expect(request).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('Q03 refuses a different live turn after asynchronous follow-up preparation', async () => {
    let finish!: (value: { prompt: readonly { type: 'text'; text: string }[] }) => void
    const pending = new Promise<{ prompt: readonly { type: 'text'; text: string }[] }>(
      (resolve) => {
        finish = resolve
      }
    )
    let token = 'turn-a'
    const { workflow, request } = createWorkflow({
      livePromptTurn: () => ({
        turnToken: token,
        promptMessageId: 'prompt-live',
        signal: new AbortController().signal
      }),
      prepareFollowUp: () => pending
    })
    const sending = workflow.steerFollowUp({ sessionId: 'session-1', text: 'queued intent' })
    token = 'turn-b'
    finish({ prompt: [{ type: 'text', text: 'queued intent' }] })
    expect(await sending).toMatchObject({ injected: false })
    expect(request).not.toHaveBeenCalled()
  })

  it('does not dispatch without a reliable prompt identity', async () => {
    const { workflow, request } = createWorkflow({
      livePromptTurn: () => ({ turnToken: 'turn-1', signal: new AbortController().signal })
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'queued' })).resolves.toEqual({
      injected: false,
      reason: 'no-live-turn'
    })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('injects advertised ACP steering without opening a second prompt', async () => {
    const { request, workflow } = createWorkflow()
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({
      injected: true,
      transport: 'acp-steering',
      messageId: 'message-steer-1'
    })
    expect(request).toHaveBeenCalledWith(
      ACP_STEERING_METHOD,
      expect.objectContaining({
        sessionId: 'provider-1',
        prompt: [{ type: 'text', text: 'focus on tests' }],
        _meta: { steering: { idleBehavior: 'promptRequired' } }
      }),
      expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
    )
    expect(published).toEqual([
      { sessionId: 'app-1', messageId: 'message-steer-1', text: 'focus on tests', steeringOrigin }
    ])
  })

  it('injects CodeBuddy session/steer when standard ACP steering is not advertised', async () => {
    const { request, workflow } = createWorkflow({
      advertised: false,
      frameworkId: 'codebuddy',
      request: vi.fn(async () => ({ steered: true }))
    })

    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({
      injected: true,
      transport: 'codebuddy-acp-steer',
      messageId: 'message-steer-1'
    })
    expect(request).toHaveBeenCalledWith(
      CODEBUDDY_STEER_METHOD,
      {
        sessionId: 'provider-1',
        contentBlocks: [{ type: 'text', text: 'focus on tests' }]
      },
      expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
    )
    expect(published).toEqual([
      { sessionId: 'app-1', messageId: 'message-steer-1', text: 'focus on tests', steeringOrigin }
    ])
  })

  it('injects an advisory without publishing an ordinary user message', async () => {
    const { workflow } = createWorkflow()

    await expect(
      workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'Context-only advisory' })
    ).resolves.toEqual({
      injected: true,
      promptMessageId: 'prompt-live'
    })
    expect(published).toEqual([])
  })

  it('refuses an advisory when the live prompt has no durable message identity', async () => {
    const { workflow } = createWorkflow({
      livePromptTurn: () => ({
        turnToken: 'turn-1',
        signal: new AbortController().signal
      })
    })

    await expect(
      workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'Context-only advisory' })
    ).resolves.toEqual({ injected: false })
    expect(published).toEqual([])
  })

  it('refuses an advisory when Main changes turns while the advisory is prepared', async () => {
    let livePromptReads = 0
    const request = vi.fn(async () => ({ outcome: 'injected' }))
    const { workflow } = createWorkflow({
      request,
      livePromptTurn: () => {
        livePromptReads += 1
        return {
          turnToken: livePromptReads === 1 ? 'turn-1' : 'turn-2',
          signal: new AbortController().signal,
          promptMessageId: livePromptReads === 1 ? 'prompt-1' : 'prompt-2'
        }
      },
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'Context-only advisory' }],
        uploads: []
      })
    })

    await expect(
      workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'Context-only advisory' })
    ).resolves.toEqual({ injected: false })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('does not requeue an advisory after steering consumes it into a new Main turn', async () => {
    let originalTurnRunning = true
    const { workflow } = createWorkflow({
      request: vi.fn(async () => {
        originalTurnRunning = false
        return { outcome: 'startedNewTurn' }
      }),
      livePromptTurn: () =>
        originalTurnRunning
          ? {
              turnToken: 'turn-1',
              signal: new AbortController().signal,
              promptMessageId: 'prompt-live'
            }
          : undefined
    })
    const relay = new SideChatRelayOwner({
      targetState: () => 'running',
      appendRelay: async () => undefined
    })
    relay.bind({
      sideSessionId: 'side-1',
      sideChatId: 'chat-1',
      parentSessionId: 'app-1',
      projectId: 'project-1'
    })
    const queued = await relay.send({
      sideSessionId: 'side-1',
      target: 'main',
      text: 'Context-only advisory'
    })
    const commitSideChatRelays = vi.fn(async () => [])
    const mainRelay = createMainPromptSideChatRelay({
      relay,
      steerAdvisory: (request) => workflow.steerSideChatAdvisory(request),
      commitSideChatRelays,
      onDelivered: vi.fn()
    })

    await expect(mainRelay.tryInject('app-1', queued)).resolves.toMatchObject({
      status: 'injected'
    })
    expect(commitSideChatRelays).toHaveBeenCalledWith(
      expect.objectContaining({ relayIds: [queued.messageId], promptMessageId: 'prompt-live' })
    )
    expect(mainRelay.claim('app-1')).toBeUndefined()
    expect(published).toEqual([])
  })

  it('keeps an advisory consumed when Main finishes during steering', async () => {
    let liveTurnToken = 'turn-1'
    const { workflow } = createWorkflow({
      request: vi.fn(async () => {
        liveTurnToken = 'turn-2'
        return { outcome: 'injected' }
      }),
      livePromptTurn: () => ({
        turnToken: liveTurnToken,
        signal: new AbortController().signal,
        promptMessageId: liveTurnToken === 'turn-1' ? 'prompt-1' : 'prompt-2'
      })
    })

    await expect(
      workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'Context-only advisory' })
    ).resolves.toEqual({ injected: true, promptMessageId: 'prompt-1' })
    expect(published).toEqual([])
  })

  it('holds a consumed startedNewTurn for reconciliation without publishing on the old turn', async () => {
    const { workflow, request } = createWorkflow({
      request: vi.fn(async () => ({ outcome: 'startedNewTurn' }))
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({
      injected: false,
      reason: 'delivery-unconfirmed',
      source: 'transport'
    })
    expect(request).toHaveBeenCalledOnce()
    expect(published).toEqual([])
  })

  it('injects prepared attachment and skill blocks on advertised steering', async () => {
    const close = vi.fn()
    const prepareFollowUp = vi.fn(async () => ({
      prompt: [
        {
          type: 'text' as const,
          text: 'Use the following skill(s) for this task: Research.\n\nsee file'
        },
        {
          type: 'resource_link' as const,
          uri: 'file:///notes.md',
          name: 'notes.md',
          mimeType: 'text/markdown'
        }
      ],
      uploads: [
        {
          id: 'upload-1',
          sessionId: 'app-1',
          name: 'notes.md',
          originalName: 'notes.md',
          path: '/managed/notes.md',
          mimeType: 'text/markdown',
          size: 12,
          versionId: 'version-1',
          versionNumber: 1,
          checksum: 'abc'
        }
      ],
      close
    }))
    const { request, workflow } = createWorkflow({ prepareFollowUp })
    await expect(
      workflow.steerFollowUp({
        sessionId: 'app-1',
        text: 'see file',
        attachments: [
          {
            id: 'upload-1',
            sessionId: 'app-1',
            name: 'notes.md',
            originalName: 'notes.md',
            path: '/tmp/notes.md',
            mimeType: 'text/markdown',
            size: 12
          }
        ],
        forcedSkillIds: ['research'],
        parts: [{ type: 'text', text: 'see file' }]
      })
    ).resolves.toEqual({
      injected: true,
      transport: 'acp-steering',
      messageId: 'message-steer-1'
    })
    expect(prepareFollowUp).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith(
      ACP_STEERING_METHOD,
      expect.objectContaining({
        prompt: [
          {
            type: 'text',
            text: 'Use the following skill(s) for this task: Research.\n\nsee file'
          },
          {
            type: 'resource_link',
            uri: 'file:///notes.md',
            name: 'notes.md',
            mimeType: 'text/markdown'
          }
        ]
      }),
      expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
    )
    expect(published[0]).toMatchObject({
      sessionId: 'app-1',
      text: 'see file',
      uploads: [
        expect.objectContaining({
          id: 'upload-1',
          name: 'notes.md',
          versionId: 'version-1',
          sha256: 'abc'
        })
      ],
      parts: [{ type: 'text', text: 'see file' }]
    })
    expect(published[0]?.uploads?.[0]).not.toHaveProperty('path')
    expect(close).not.toHaveBeenCalled()
    workflow.releaseTurn('app-1', 'turn-1')
    expect(close).toHaveBeenCalledOnce()
  })

  it('marks unreadable follow-up uploads in the published message by exact version', async () => {
    const broken = {
      id: 'upload-p',
      sessionId: 'app-1',
      name: 'p.png',
      originalName: 'p.png',
      path: '/managed/p.png',
      mimeType: 'image/png',
      size: 47,
      versionId: 'version-1',
      versionNumber: 1
    }
    const healthy = {
      id: 'upload-q',
      sessionId: 'app-1',
      name: 'q.jpg',
      originalName: 'q.jpg',
      path: '/managed/q.jpg',
      mimeType: 'image/jpeg',
      size: 2048,
      versionId: 'version-2',
      versionNumber: 1
    }
    const { workflow } = createWorkflow({
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'see images' }],
        uploads: [broken, healthy],
        unreadableUploads: [
          { id: 'upload-p', versionId: 'version-1' },
          // Same logical upload at another Version is healthy and must not inherit the warning.
          { id: 'upload-q', versionId: 'version-0' }
        ]
      })
    })
    await expect(
      workflow.steerFollowUp({
        sessionId: 'app-1',
        text: 'see images',
        attachments: [broken, healthy]
      })
    ).resolves.toMatchObject({ injected: true })
    expect(published[0]?.uploads).toEqual([
      expect.objectContaining({ id: 'upload-p', versionId: 'version-1', imageUnreadable: true }),
      expect.objectContaining({ id: 'upload-q', versionId: 'version-2' })
    ])
    expect(published[0]?.uploads?.[1]).not.toHaveProperty('imageUnreadable')
  })

  it('closes retained prepared resources during workflow teardown', async () => {
    const close = vi.fn()
    const { workflow } = createWorkflow({
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'see file' }],
        close
      })
    })

    await workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
    expect(close).not.toHaveBeenCalled()

    workflow.clear()
    workflow.clear()
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes retained prepared resources when their session is superseded', async () => {
    const close = vi.fn()
    const { workflow } = createWorkflow({
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'see file' }],
        close
      })
    })

    await workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
    expect(close).not.toHaveBeenCalled()

    workflow.releaseSession('app-1')
    workflow.releaseSession('app-1')
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    { parts: undefined },
    { parts: [{ type: 'skill' as const, id: 'research', name: '' }] },
    { parts: [{ type: 'text' as const, text: '  ' }] }
  ])('refuses a prepared skill prompt without recoverable content: $parts', async ({ parts }) => {
    const close = vi.fn()
    const { request, workflow } = createWorkflow({
      prepareFollowUp: async () => ({ prompt: [{ type: 'text', text: 'Use Research' }], close })
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: '', forcedSkillIds: ['research'], parts })
    ).resolves.toEqual({ injected: false, reason: 'empty-text' })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
    expect(close).toHaveBeenCalledOnce()
  })

  it('refuses an attachment-only prompt if preparation produced no immutable version', async () => {
    const { request, workflow } = createWorkflow({
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text', text: 'See notes.md' }],
        uploads: []
      })
    })
    await expect(
      workflow.steerFollowUp({
        sessionId: 'app-1',
        text: '',
        attachments: [
          {
            id: 'pending',
            sessionId: '.pending',
            name: 'notes.md',
            originalName: 'notes.md',
            path: '/tmp/notes.md',
            size: 12
          }
        ]
      })
    ).resolves.toEqual({ injected: false, reason: 'empty-text' })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('does not persist unfinalized attachments that session save cannot recover', async () => {
    const { workflow } = createWorkflow()
    await expect(
      workflow.steerFollowUp({
        sessionId: 'app-1',
        text: 'see file',
        attachments: [
          {
            id: 'upload-pending',
            sessionId: '.pending',
            name: 'notes.md',
            originalName: 'notes.md',
            path: '/tmp/notes.md',
            mimeType: 'text/markdown',
            size: 12
          }
        ]
      })
    ).resolves.toEqual({
      injected: true,
      transport: 'acp-steering',
      messageId: 'message-steer-1'
    })
    expect(published[0]).toEqual({
      sessionId: 'app-1',
      messageId: 'message-steer-1',
      steeringOrigin,
      text: 'see file'
    })
  })

  it.each(['claude-code', 'codex', 'codebuddy'] as const)(
    'refuses %s ACP steering when permission becomes pending during preparation',
    async (frameworkId) => {
      let pendingPermission = false
      const close = vi.fn()
      const { request, workflow } = createWorkflow({
        frameworkId,
        pendingPermission: () => pendingPermission,
        prepareFollowUp: async () => {
          pendingPermission = true
          return { prompt: [{ type: 'text' as const, text: 'late follow-up' }], close }
        }
      })

      await expect(
        workflow.steerFollowUp({ sessionId: 'app-1', text: 'late follow-up' })
      ).resolves.toEqual({ injected: false, reason: 'prompt-required' })
      expect(request).not.toHaveBeenCalled()
      expect(published).toEqual([])
      expect(close).toHaveBeenCalledOnce()
    }
  )

  it('refuses OpenCode HTTP follow-up while permission is pending', async () => {
    const fetchImpl = vi.fn<FetchImpl>()
    const { workflow } = createWorkflow({
      advertised: false,
      frameworkId: 'opencode',
      openCodeHttp: true,
      pendingPermission: true,
      fetchImpl
    })

    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'http-steer' })
    ).resolves.toEqual({ injected: false, reason: 'prompt-required' })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('posts OpenCode HTTP follow-up into the v1 session when ACP steering is not advertised', async () => {
    const fetchImpl = vi.fn<FetchImpl>(
      async () =>
        ({
          ok: true,
          json: async () => ({
            info: { id: 'msg_1', role: 'user', sessionID: 'provider-1' },
            parts: [{ type: 'text', text: 'http-steer' }]
          })
        }) as Response
    )
    const { request, workflow } = createWorkflow({
      advertised: false,
      frameworkId: 'opencode',
      openCodeHttp: true,
      fetchImpl
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'http-steer' })
    ).resolves.toEqual({
      injected: true,
      transport: 'opencode-http',
      messageId: 'message-steer-1'
    })
    expect(request).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
    const call = fetchImpl.mock.calls[0]
    expect(call).toBeDefined()
    expect(String(call?.[0])).toContain('/session/provider-1/message')
    expect(String(call?.[0])).not.toContain('/api/session/')
    expect(String(call?.[0])).toContain('directory=')
    expect(call?.[1]).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          parts: [{ type: 'text', text: 'http-steer' }],
          noReply: true
        })
      })
    )
    expect(published).toHaveLength(1)
  })

  it('refuses OpenCode HTTP follow-up when the live prompt ends during preparation', async () => {
    let livePrompt = true
    const fetchImpl = vi.fn<FetchImpl>(
      async () =>
        ({
          ok: true,
          json: async () => ({
            info: { id: 'msg_1', role: 'user', sessionID: 'provider-1' },
            parts: [{ type: 'text', text: 'late' }]
          })
        }) as Response
    )
    const { workflow } = createWorkflow({
      advertised: false,
      frameworkId: 'opencode',
      openCodeHttp: true,
      livePrompt: () => livePrompt,
      fetchImpl,
      prepareFollowUp: async () => {
        livePrompt = false
        return { prompt: [{ type: 'text' as const, text: 'late' }] }
      }
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'late' })).resolves.toEqual({
      injected: false,
      reason: 'no-live-turn'
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('holds OpenCode v2 inbox admission that never lands in the ACP session', async () => {
    const fetchImpl = vi.fn<FetchImpl>(
      async () =>
        ({
          ok: true,
          json: async () => ({
            data: {
              admittedSeq: 7,
              id: 'msg_1',
              sessionID: 'provider-1',
              prompt: { text: 'http-steer' },
              delivery: 'steer'
            }
          })
        }) as Response
    )
    const { workflow } = createWorkflow({
      advertised: false,
      frameworkId: 'opencode',
      openCodeHttp: true,
      fetchImpl
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'http-steer' })
    ).resolves.toEqual({ injected: false, reason: 'delivery-unconfirmed', source: 'transport' })
    expect(published).toEqual([])
  })

  it('holds an empty steering success instead of treating it as injected', async () => {
    const { workflow } = createWorkflow({
      request: vi.fn(async () => ({}))
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({ injected: false, reason: 'delivery-unconfirmed', source: 'transport' })
    expect(published).toEqual([])
  })

  it('holds ACP steering that never replies and does not persist a user message', async () => {
    const request = vi.fn(() => new Promise(() => undefined))
    const close = vi.fn()
    const { workflow } = createWorkflow({
      request,
      followUpTimeoutMs: 20,
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'focus on tests' }],
        close
      })
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({ injected: false, reason: 'delivery-unconfirmed', source: 'transport' })
    expect(published).toEqual([])
    expect(close).toHaveBeenCalledOnce()
  })

  it('refuses idle promptRequired without persisting a user message', async () => {
    const { workflow } = createWorkflow({
      request: vi.fn(async () => ({ outcome: 'promptRequired', reason: 'noRunningTurn' }))
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({ injected: false, reason: 'prompt-required' })
    expect(published).toEqual([])
  })

  it('refuses when the provider session is gone', async () => {
    const { request, workflow } = createWorkflow({ providerSessionId: null })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({ injected: false, reason: 'no-live-turn' })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('does not lift the prompt lock when steering is unavailable', async () => {
    const { request, workflow } = createWorkflow({
      advertised: false,
      frameworkId: 'codex',
      livePrompt: true
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({ injected: false, reason: 'not-advertised' })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('commits prepared notebook inputs synchronously after acceptance without repeating file work', async () => {
    let accepted = false
    const commit = vi.fn(() => {
      expect(accepted).toBe(true)
    })
    const discard = vi.fn()
    const prepareTurnInputs = vi.fn(async () => ({ inputs: [] as [], commit, discard }))
    const { workflow } = createWorkflow({
      prepareTurnInputs,
      request: async () => {
        accepted = true
        return { outcome: 'injected' }
      },
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text', text: 'see file' }],
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      })
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
    ).resolves.toMatchObject({ injected: true })
    expect(prepareTurnInputs).toHaveBeenCalledOnce()
    expect(commit).toHaveBeenCalledOnce()
    expect(discard).not.toHaveBeenCalled()
    expect(published).toHaveLength(1)
  })

  it('materializes and advertises notebook inputs before steering, then commits after injection', async () => {
    const commit = vi.fn()
    const prepareTurnInputs = vi.fn(async () => ({
      inputs: [
        {
          sourceKind: 'upload-version' as const,
          inputFileVersionId: 'upload-version-1',
          filename: 'samples.csv',
          notebookPath: 'inputs/samples-123456789abc.csv'
        }
      ],
      commit
    }))
    const request = vi.fn(async (_method: string, params: unknown) => {
      expect(prepareTurnInputs).toHaveBeenCalledOnce()
      expect(commit).not.toHaveBeenCalled()
      expect(JSON.stringify(params)).toContain('inputs/samples-123456789abc.csv')
      return { outcome: 'injected' }
    })
    const { workflow } = createWorkflow({
      request,
      prepareTurnInputs,
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'see file' }],
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      })
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })).resolves.toEqual(
      {
        injected: true,
        transport: 'acp-steering',
        messageId: 'message-steer-1'
      }
    )
    expect(prepareTurnInputs).toHaveBeenCalledOnce()
    expect(prepareTurnInputs).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'app-1',
      promptMessageId: 'prompt-live',
      uploads: [],
      references: []
    })
    expect(commit).toHaveBeenCalledOnce()
  })

  it.each(['opencode', 'open-science-agent'] as const)(
    'appends upload inputs to the live %s turn with version-distinct paths',
    async (frameworkId) => {
      const commit = vi.fn()
      const requestCalled = vi.fn()
      const appendOpenCodeInputs = vi.fn()
      const prepareTurnInputs = vi.fn(async () => ({
        inputs: [
          {
            sourceKind: 'upload-version' as const,
            inputFileVersionId: 'version-1',
            filename: 'later.csv',
            notebookPath: 'inputs/later.csv'
          }
        ],
        commit
      }))
      const { workflow } = createWorkflow({
        frameworkId,
        appendOpenCodeInputs,
        request: vi.fn(async () => {
          expect(appendOpenCodeInputs).not.toHaveBeenCalled()
          requestCalled()
          return { outcome: 'injected' }
        }),
        prepareTurnInputs,
        prepareFollowUp: async () => ({
          prompt: [{ type: 'text' as const, text: 'see file' }],
          notebookTurnInputs: {
            projectId: 'project-1',
            sessionId: 'app-1',
            livePromptMessageId: 'prompt-live',
            uploads: [],
            references: []
          }
        })
      })
      const sending = workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
      await vi.waitFor(() => expect(requestCalled).toHaveBeenCalledOnce())
      // Open Science Agent steering is confirmed by the ordered built-in receipt.
      workflow.acceptBuiltInReceipt('app-1', {
        sessionId: 'provider-1',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'message-steer-1',
          content: { type: 'text', text: '' },
          _meta: { [HARNESS_STEERING_RECEIPT]: true }
        }
      })
      await expect(sending).resolves.toMatchObject({ injected: true })
      expect(prepareTurnInputs).toHaveBeenCalledOnce()
      expect(prepareTurnInputs).toHaveBeenCalledWith({
        projectId: 'project-1',
        appSessionId: 'app-1',
        promptMessageId: 'prompt-live',
        uploads: [],
        references: [],
        appendToTurn: true,
        versionDistinctUploadPaths: true
      })
      expect(commit).toHaveBeenCalledOnce()
      if (frameworkId === 'opencode')
        expect(appendOpenCodeInputs).toHaveBeenCalledWith(['inputs/later.csv'])
      else expect(appendOpenCodeInputs).not.toHaveBeenCalled()
    }
  )

  it('keeps a confirmed inject if the live prompt ends before notebook commit', async () => {
    const commit = vi.fn()
    const discard = vi.fn()
    const prepareTurnInputs = vi.fn(async () => ({ inputs: [], commit, discard }))
    let liveTurnToken = 'turn-1'
    const { workflow } = createWorkflow({
      prepareTurnInputs,
      livePromptTurn: () =>
        liveTurnToken
          ? {
              turnToken: liveTurnToken,
              promptMessageId: 'prompt-live',
              signal: new AbortController().signal
            }
          : undefined,
      request: vi.fn(async () => {
        liveTurnToken = ''
        return { outcome: 'injected' }
      }),
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'late' }],
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      })
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'late' })).resolves.toEqual({
      injected: true,
      transport: 'acp-steering',
      messageId: 'message-steer-1'
    })
    expect(prepareTurnInputs).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
    // The accepted message names the prepared inputs, so they stay for the provider's later reads.
    expect(discard).not.toHaveBeenCalled()
    expect(published).toEqual([
      { sessionId: 'app-1', messageId: 'message-steer-1', text: 'late', steeringOrigin }
    ])
  })

  it.each(['ended', 'live-admission', 'replaced', 'unconfirmed'])(
    'registers a late OpenCode upload only after admission (%s)',
    async (transition) => {
      const commit = vi.fn()
      const appendOpenCodeInputs = vi.fn()
      const admitSteering = vi.fn(async () => {
        expect(commit).not.toHaveBeenCalled()
        return transition === 'unconfirmed' ? ('unconfirmed' as const) : ('committed' as const)
      })
      let live = true
      const upload = {
        id: 'upload-1',
        sessionId: 'app-1',
        name: 'notes.md',
        originalName: 'notes.md',
        path: 'upload-version:version-1',
        size: 12,
        versionId: 'version-1'
      }
      const { workflow } = createWorkflow({
        frameworkId: 'opencode',
        appendOpenCodeInputs,
        admitSteering: transition === 'live-admission' ? undefined : admitSteering,
        prepareTurnInputs: async ({ promptMessageId }) => {
          expect(promptMessageId).toBe('prompt-live')
          return {
            inputs: [
              {
                sourceKind: 'upload-version',
                inputFileVersionId: upload.versionId,
                filename: upload.name,
                notebookPath: 'inputs/notes-v1.md'
              }
            ],
            commit
          }
        },
        advertised: false,
        openCodeHttp: true,
        livePromptTurn: () =>
          live
            ? {
                turnToken: 'turn-1',
                promptMessageId: 'prompt-live',
                signal: new AbortController().signal
              }
            : transition === 'replaced'
              ? {
                  turnToken: 'turn-2',
                  promptMessageId: 'next',
                  signal: new AbortController().signal
                }
              : undefined,
        fetchImpl: async () => {
          live = false
          return new Response(
            JSON.stringify({
              info: { id: 'msg_1', role: 'user', sessionID: 'provider-1' },
              parts: [{ type: 'text', text: 'see file' }]
            }),
            { status: 200 }
          )
        },
        prepareFollowUp: async () => ({
          prompt: [{ type: 'text', text: 'see file' }],
          uploads: [upload],
          notebookTurnInputs: {
            projectId: 'project-1',
            sessionId: 'app-1',
            livePromptMessageId: 'prompt-live',
            uploads: [upload],
            references: []
          }
        })
      })
      const result = await workflow.steerFollowUp({
        sessionId: 'app-1',
        text: 'see file',
        attachments: [upload]
      })
      if (transition === 'ended' || transition === 'live-admission') {
        expect(result).toMatchObject({ injected: true })
        if (transition === 'ended') expect(admitSteering).toHaveBeenCalledOnce()
        else
          expect(published).toEqual([
            expect.objectContaining({
              steeringOrigin: { promptMessageId: 'prompt-live', executionId: 'turn-1' },
              uploads: [expect.objectContaining({ id: upload.id, versionId: upload.versionId })]
            })
          ])
        expect(commit).toHaveBeenCalledOnce()
        expect(appendOpenCodeInputs).toHaveBeenCalledWith(['inputs/notes-v1.md'])
      } else {
        expect(result).toMatchObject({ injected: false, reason: 'delivery-unconfirmed' })
        expect(commit).not.toHaveBeenCalled()
        expect(appendOpenCodeInputs).not.toHaveBeenCalled()
      }
    }
  )

  it('does not abort in-flight steering when the live prompt is cancelled', async () => {
    const controller = new AbortController()
    let cancellationSignal: AbortSignal | undefined
    const request = vi.fn(
      async (_method: string, _params: unknown, options?: { cancellationSignal?: AbortSignal }) => {
        cancellationSignal = options?.cancellationSignal
        controller.abort()
        return { outcome: 'injected' }
      }
    )
    const { workflow } = createWorkflow({
      request,
      livePromptTurn: () =>
        controller.signal.aborted
          ? undefined
          : { turnToken: 'turn-1', promptMessageId: 'prompt-live', signal: controller.signal }
    })
    await expect(
      workflow.steerFollowUp({ sessionId: 'app-1', text: 'focus on tests' })
    ).resolves.toEqual({
      injected: true,
      transport: 'acp-steering',
      messageId: 'message-steer-1'
    })
    expect(cancellationSignal?.aborted).toBe(false)
    expect(published).toEqual([
      { sessionId: 'app-1', messageId: 'message-steer-1', text: 'focus on tests', steeringOrigin }
    ])
  })

  it('does not commit notebook inputs when steering is refused', async () => {
    const commit = vi.fn()
    const discard = vi.fn()
    const prepareTurnInputs = vi.fn(async () => ({ inputs: [], commit, discard }))
    const { workflow } = createWorkflow({
      request: vi.fn(async () => ({ outcome: 'promptRequired' })),
      prepareTurnInputs,
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text' as const, text: 'see file' }],
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      })
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })).resolves.toEqual(
      { injected: false, reason: 'prompt-required' }
    )
    expect(prepareTurnInputs).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
    expect(discard).toHaveBeenCalledOnce()
    expect(published).toEqual([])
  })

  const notebookFollowUp = async (): Promise<NativeFollowUpPreparedContent> => ({
    prompt: [{ type: 'text' as const, text: 'see file' }],
    notebookTurnInputs: {
      projectId: 'project-1',
      sessionId: 'app-1',
      livePromptMessageId: 'prompt-live',
      uploads: [],
      references: []
    }
  })

  it('discards prepared notebook inputs when CodeBuddy does not inject the steer', async () => {
    const commit = vi.fn()
    const discard = vi.fn(async () => undefined)
    const { workflow } = createWorkflow({
      frameworkId: 'codebuddy',
      advertised: false,
      request: vi.fn(async () => ({ steered: false })),
      prepareTurnInputs: async () => ({ inputs: [], commit, discard }),
      prepareFollowUp: notebookFollowUp
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })).resolves.toEqual(
      { injected: false, reason: 'prompt-required' }
    )
    expect(discard).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it.each([
    {
      name: 'unknown ACP outcome',
      overrides: () => ({ request: vi.fn(async () => ({ outcome: 'queued' })) })
    },
    {
      name: 'missing CodeBuddy steered field',
      overrides: () => ({
        frameworkId: 'codebuddy' as const,
        advertised: false,
        request: vi.fn(async () => ({ injected: false }))
      })
    },
    {
      name: 'dispatch failure',
      overrides: () => ({ request: vi.fn(async () => Promise.reject(new Error('closed'))) })
    },
    {
      name: 'OpenCode HTTP rejection',
      overrides: () => ({
        frameworkId: 'opencode' as const,
        advertised: false,
        openCodeHttp: true,
        fetchImpl: vi.fn<FetchImpl>(async () => new Response('', { status: 500 }))
      })
    }
  ])('keeps prepared notebook inputs after an uncertain $name', async ({ overrides }) => {
    const commit = vi.fn()
    const discard = vi.fn(async () => undefined)
    const { workflow } = createWorkflow({
      ...overrides(),
      prepareTurnInputs: async () => ({ inputs: [], commit, discard }),
      prepareFollowUp: notebookFollowUp
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })).resolves.toEqual(
      { injected: false, reason: 'delivery-unconfirmed', source: 'transport' }
    )
    expect(discard).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('discards prepared notebook inputs when the live prompt changes during preparation', async () => {
    let liveTurnToken = 'turn-1'
    const commit = vi.fn()
    const discard = vi.fn()
    const { workflow, request } = createWorkflow({
      livePromptTurn: () => ({
        turnToken: liveTurnToken,
        promptMessageId: 'prompt-live',
        signal: new AbortController().signal
      }),
      prepareTurnInputs: async () => {
        liveTurnToken = 'turn-2'
        return { inputs: [], commit, discard }
      },
      prepareFollowUp: notebookFollowUp
    })
    await expect(workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })).resolves.toEqual(
      { injected: false, reason: 'no-live-turn' }
    )
    expect(request).not.toHaveBeenCalled()
    expect(discard).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
  })

  it('keeps the refusal outcome when discarding prepared notebook inputs fails', async () => {
    const discard = vi.fn(async () => Promise.reject(new Error('busy')))
    const syncDiscard = vi.fn(() => {
      throw new Error('busy')
    })
    for (const failing of [discard, syncDiscard]) {
      const { workflow } = createWorkflow({
        request: vi.fn(async () => ({ outcome: 'promptRequired' })),
        prepareTurnInputs: async () => ({ inputs: [], commit: vi.fn(), discard: failing }),
        prepareFollowUp: notebookFollowUp
      })
      await expect(
        workflow.steerFollowUp({ sessionId: 'app-1', text: 'see file' })
      ).resolves.toEqual({ injected: false, reason: 'prompt-required' })
      expect(failing).toHaveBeenCalledOnce()
    }
  })
})

describe('finalizeNativeFollowUpPreparedContent', () => {
  it('closes prepared resources when image compatibility fails', async () => {
    const close = vi.fn()
    await expect(
      finalizeNativeFollowUpPreparedContent({
        content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
        projectId: 'project-1',
        sessionId: 'app-1',
        supportsImageInput: false,
        historyImageCount: 0,
        imageCompatibility: {
          prepare: vi.fn(async () => Promise.reject(new Error('relay failed')))
        },
        close
      })
    ).rejects.toThrow('relay failed')
    expect(close).toHaveBeenCalledOnce()
  })

  it('relays content through image compatibility without changing the live prompt id', async () => {
    const prepare = vi.fn(async () => [{ type: 'text' as const, text: 'relayed image' }])
    await expect(
      finalizeNativeFollowUpPreparedContent({
        content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
        projectId: 'project-1',
        sessionId: 'app-1',
        livePromptMessageId: 'prompt-live',
        supportsImageInput: false,
        historyImageCount: 0,
        imageCompatibility: { prepare }
      })
    ).resolves.toEqual({
      prompt: [{ type: 'text', text: 'relayed image' }],
      uploads: []
    })
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        supportsImageInput: false,
        sessionId: 'app-1',
        projectId: 'project-1'
      })
    )
  })

  it('carries unreadable uploads into finalized follow-up content', async () => {
    await expect(
      finalizeNativeFollowUpPreparedContent({
        content: 'see image',
        unreadableUploads: [{ id: 'upload-p', versionId: 'version-1' }],
        projectId: 'project-1',
        sessionId: 'app-1',
        supportsImageInput: true,
        historyImageCount: 0
      })
    ).resolves.toEqual({
      prompt: [{ type: 'text', text: 'see image' }],
      uploads: [],
      unreadableUploads: [{ id: 'upload-p', versionId: 'version-1' }]
    })
  })

  it('defers live-prompt notebook inputs until inject is confirmed', async () => {
    const upload = {
      id: 'upload-1',
      sessionId: 'app-1',
      name: 'notes.md',
      originalName: 'notes.md',
      path: '/managed/notes.md',
      mimeType: 'text/markdown',
      size: 4,
      versionId: 'version-1'
    }
    await expect(
      finalizeNativeFollowUpPreparedContent({
        content: [{ type: 'text', text: 'see file' }],
        turnInputs: { uploads: [upload], references: [] },
        projectId: 'project-1',
        sessionId: 'app-1',
        livePromptMessageId: 'prompt-live',
        supportsImageInput: true,
        historyImageCount: 0
      })
    ).resolves.toEqual({
      prompt: [{ type: 'text', text: 'see file' }],
      uploads: [upload],
      notebookTurnInputs: {
        projectId: 'project-1',
        sessionId: 'app-1',
        livePromptMessageId: 'prompt-live',
        uploads: [upload],
        references: []
      }
    })
  })

  it('skips notebook inputs when the live prompt has no message id', async () => {
    await expect(
      finalizeNativeFollowUpPreparedContent({
        content: 'see file',
        turnInputs: { uploads: [], references: [] },
        projectId: 'project-1',
        sessionId: 'app-1',
        supportsImageInput: true,
        historyImageCount: 0
      })
    ).resolves.toEqual({
      prompt: [{ type: 'text', text: 'see file' }],
      uploads: []
    })
  })
})

describe('Side chat advisory decision barrier', () => {
  it('does not inject while a user decision is pending', async () => {
    const { workflow, request } = createWorkflow({ sideChatInteraction: () => true })
    expect(await workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'advisory' })).toEqual({
      injected: false
    })
    expect(request).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })
  it('rechecks after asynchronous preparation and permits delivery after the decision settles', async () => {
    let waiting = false
    const discard = vi.fn()
    const { workflow, request } = createWorkflow({
      sideChatInteraction: () => waiting,
      prepareFollowUp: async () => ({
        prompt: [{ type: 'text', text: 'context' }],
        notebookTurnInputs: {
          projectId: 'project-1',
          sessionId: 'app-1',
          livePromptMessageId: 'prompt-live',
          uploads: [],
          references: []
        }
      }),
      prepareTurnInputs: async () => {
        waiting = true
        return { inputs: [], commit: () => undefined, discard }
      }
    })
    expect(await workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'advisory' })).toEqual({
      injected: false
    })
    expect(request).not.toHaveBeenCalled()
    expect(discard).toHaveBeenCalledOnce()
    const resumed = createWorkflow({ sideChatInteraction: () => waiting })
    waiting = false
    expect(
      await resumed.workflow.steerSideChatAdvisory({ sessionId: 'app-1', text: 'advisory' })
    ).toMatchObject({ injected: true })
    expect(resumed.request).toHaveBeenCalledOnce()
  })
})
