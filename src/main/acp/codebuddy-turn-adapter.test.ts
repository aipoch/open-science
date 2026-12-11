import type { PromptResponse, SessionNotification } from '@agentclientprotocol/sdk'
import { describe, expect, it } from 'vitest'

import { classifyFailure } from '../../shared/failure/classify'
import { collectPromptFailureFacts } from './prompt-error'
import { codeBuddyTurnAdapter } from './codebuddy-turn-adapter'

const usageUpdate = (
  messageId: string,
  usage: Record<string, unknown>,
  sessionId = 'provider-session-1'
): SessionNotification => ({
  sessionId,
  update: {
    sessionUpdate: 'usage_update',
    used: 0,
    size: 128_000,
    _meta: {
      'codebuddy.ai/messageId': messageId,
      usage
    }
  }
})

describe('CodeBuddy turn adapter', () => {
  it.each([
    [429, 'rate_limit_error', 'Rate limit reached', 'service/rate-limited'],
    [429, 'insufficient_quota', 'You exceeded your current quota', 'configuration/billing'],
    [
      400,
      'invalid_request_error',
      'Unsupported parameter: invalid_test',
      'configuration/request-invalid'
    ]
  ] as const)(
    'normalizes the native nested HTTP %s envelope without leaking vendor details',
    (status, type, message, reason) => {
      const error = codeBuddyTurnAdapter.getPromptError?.({
        stopReason: 'refusal',
        _meta: {
          'codebuddy.ai/errorMessage': JSON.stringify({
            code: status === 429 ? -32003 : -32603,
            message: status === 429 ? 'Quota exceeded: 429 vendor wrapper' : 'Internal error',
            data: {
              code: 0,
              type,
              message,
              statusCode: status,
              category: 'quota',
              details: 'https://private.example/account?key=secret'
            }
          })
        }
      })
      expect(classifyFailure(collectPromptFailureFacts(error))).toMatchObject({
        reason,
        diagnostics: { status, protocol: 'chat-completions' }
      })
      expect(JSON.stringify(error)).not.toMatch(/private|secret|vendor wrapper/)
    }
  )

  it('keeps unverified refusals separate from provider transport failures', () => {
    expect(
      codeBuddyTurnAdapter.getPromptError?.({
        stopReason: 'end_turn',
        _meta: { 'codebuddy.ai/errorMessage': 'HTTP 429' }
      })
    ).toBeUndefined()
    expect(codeBuddyTurnAdapter.getPromptError?.({ stopReason: 'refusal' })).toBeUndefined()
    const error = codeBuddyTurnAdapter.getPromptError?.({
      stopReason: 'refusal',
      _meta: { 'codebuddy.ai/errorMessage': '{malformed secret' }
    })
    expect(classifyFailure(collectPromptFailureFacts(error)).category).toBe('internal')
  })

  it('recovers exhausted native network retries after partial output and releases turn state', async () => {
    const probe = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })
    const observe = (update: Record<string, unknown>, sessionId = 'provider-session-1'): void =>
      probe.observe?.({ sessionId, update })
    const retry = {
      sessionUpdate: 'session_info_update',
      _meta: { 'codebuddy.ai/agentPhase': { phase: 'retrying', retry: { reason: 'network' } } }
    }
    observe(retry, 'another-session')
    expect(probe.getPromptError?.({ stopReason: 'cancelled' })).toBeUndefined()
    observe({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'hook-message',
      content: { type: 'text', text: 'Hook diagnostic' },
      _meta: {
        'codebuddy.ai/messageId': 'hook-message',
        'codebuddy.ai/hook': { event: 'UserPromptSubmit', status: 'success', exitCode: 0 }
      }
    })
    observe(retry)
    expect(
      classifyFailure(
        collectPromptFailureFacts(probe.getPromptError?.({ stopReason: 'cancelled' }))
      )
    ).toMatchObject({ reason: 'service/connection-failed', diagnostics: { phase: 'response' } })
    observe({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'partial model output' }
    })
    observe(retry)
    const error = probe.getPromptError?.({ stopReason: 'cancelled' })
    expect(classifyFailure(collectPromptFailureFacts(error))).toMatchObject({
      reason: 'service/response-interrupted',
      diagnostics: { adapterCode: 'network', phase: 'stream' }
    })
    expect(probe.getPromptError?.({ stopReason: 'end_turn' })).toBeUndefined()
    await probe.cancel()
    expect(probe.getPromptError?.({ stopReason: 'cancelled' })).toBeUndefined()
    const next = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })
    expect(next.getPromptError?.({ stopReason: 'cancelled' })).toBeUndefined()
  })

  it('clears recovered retry evidence when the model moves on to a tool', async () => {
    const probe = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })
    probe.observe?.({
      sessionId: 'provider-session-1',
      update: {
        sessionUpdate: 'session_info_update',
        _meta: { 'codebuddy.ai/agentPhase': { phase: 'retrying', retry: { reason: 'network' } } }
      }
    })
    expect(
      classifyFailure(
        collectPromptFailureFacts(probe.getPromptError?.({ stopReason: 'cancelled' }))
      )
    ).toMatchObject({ reason: 'service/connection-failed' })
    probe.observe?.({
      sessionId: 'provider-session-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1' }
    })
    expect(probe.getPromptError?.({ stopReason: 'cancelled' })).toBeUndefined()
  })

  it('sums every model call into turn usage and keeps the last call as context usage', async () => {
    const probe = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })

    probe.observe?.(
      usageUpdate('message-1', {
        prompt_tokens: 120,
        prompt_tokens_details: { cached_tokens: 20 },
        completion_tokens: 10,
        total_tokens: 130
      })
    )
    probe.observe?.(
      usageUpdate('message-2', {
        prompt_tokens: 180,
        prompt_tokens_details: { cached_tokens: 50 },
        completion_tokens: 15,
        total_tokens: 195
      })
    )

    expect(probe.finalize({ response: { stopReason: 'end_turn' } as PromptResponse })).toEqual({
      turnUsage: {
        inputTokens: 230,
        cacheTokens: 70,
        cachedReadTokens: 70,
        cachedWriteTokens: 0,
        outputTokens: 25
      },
      modelTurnCount: 2,
      modelCalls: [
        {
          inputTokens: 100,
          cacheTokens: 20,
          cachedReadTokens: 20,
          cachedWriteTokens: 0,
          outputTokens: 10,
          sourceInvocationId: 'message-1'
        },
        {
          inputTokens: 130,
          cacheTokens: 50,
          cachedReadTokens: 50,
          cachedWriteTokens: 0,
          outputTokens: 15,
          sourceInvocationId: 'message-2'
        }
      ],
      contextUsedTokens: 180,
      lastModelStepUsage: {
        inputTokens: 130,
        cacheTokens: 50,
        cachedReadTokens: 50,
        cachedWriteTokens: 0,
        outputTokens: 15
      }
    })
  })

  it('counts cache writes once in the latest request without including output tokens', async () => {
    const probe = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })
    probe.observe?.(
      usageUpdate('cache-heavy', {
        prompt_tokens: 190_100,
        prompt_tokens_details: { cached_tokens: 40_000 },
        cache_creation_input_tokens: 150_000,
        completion_tokens: 5_000
      })
    )

    expect(
      probe.finalize({ response: { stopReason: 'end_turn' } as PromptResponse })
    ).toMatchObject({
      contextUsedTokens: 190_100,
      lastModelStepUsage: {
        inputTokens: 100,
        cacheTokens: 190_000,
        cachedReadTokens: 40_000,
        cachedWriteTokens: 150_000,
        outputTokens: 5_000
      }
    })
  })

  it('replaces duplicate message snapshots and ignores unrelated or malformed usage', async () => {
    const probe = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })

    probe.observe?.(usageUpdate('message-1', { prompt_tokens: 10, completion_tokens: 2 }))
    probe.observe?.(usageUpdate('message-1', { prompt_tokens: 12, completion_tokens: 3 }))
    probe.observe?.(
      usageUpdate('other-message', { prompt_tokens: 1_000, completion_tokens: 1_000 }, 'other')
    )
    probe.observe?.(usageUpdate('', { prompt_tokens: 1_000, completion_tokens: 1_000 }))
    probe.observe?.(usageUpdate('invalid', { prompt_tokens: 5, completion_tokens: -1 }))

    expect(probe.finalize({ response: { stopReason: 'end_turn' } as PromptResponse })).toEqual({
      turnUsage: {
        inputTokens: 12,
        cacheTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        outputTokens: 3
      },
      modelTurnCount: 1,
      modelCalls: [
        {
          inputTokens: 12,
          cacheTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          outputTokens: 3,
          sourceInvocationId: 'message-1'
        }
      ],
      contextUsedTokens: 12,
      lastModelStepUsage: {
        inputTokens: 12,
        cacheTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        outputTokens: 3
      }
    })
  })

  it('drops turn-scoped model usage after cancellation', async () => {
    const probe = await codeBuddyTurnAdapter.begin({
      providerSessionId: 'provider-session-1',
      cwd: '/workspace'
    })
    probe.observe?.(usageUpdate('message-1', { prompt_tokens: 10, completion_tokens: 2 }))

    await probe.cancel()
    probe.observe?.(usageUpdate('message-2', { prompt_tokens: 20, completion_tokens: 4 }))

    expect(probe.finalize({ response: { stopReason: 'cancelled' } as PromptResponse })).toEqual({})
  })
})
