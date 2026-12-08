import type { PromptResponse } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ACP_ARTIFACT_CLEANUP_FAILED_EVENT_TITLE, type AcpRuntimeEvent } from '../../shared/acp'
import { NotebookExecutionStopError } from '../../shared/notebook-execution-error'
import {
  createSessionFile,
  materializeSessionConversationGraph,
  normalizeSessionFile,
  type PersistedChatSession
} from '../../shared/session-persistence'
import { RuntimeSessionOwner } from '../session-persistence/runtime-session-owner'
import type { ContextWindowTurnHandle } from './context-usage-tracker'
import {
  AcpPromptOutcomeFinalizer,
  type AcpPromptFinalizationHandles,
  type AcpPromptFinalizationOutcome
} from './prompt-outcome-finalizer'
import { AcpSessionInteractionOwner } from './session-interaction-owner'
import type { AcpPromptSessionInteractionScope } from './session-interaction-owner'

afterEach(() => vi.useRealTimers())

type MutableHandles = {
  -readonly [Key in keyof AcpPromptFinalizationHandles]: AcpPromptFinalizationHandles[Key]
}

const deferred = <T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
} => {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const createHarness = (
  options: { now?: () => number } = {}
): {
  context: ContextWindowTurnHandle
  events: Array<Partial<AcpRuntimeEvent>>
  handles: MutableHandles
  interaction: AcpPromptSessionInteractionScope
  interactions: AcpSessionInteractionOwner
  journal: string[]
} => {
  const journal: string[] = []
  const events: Array<Partial<AcpRuntimeEvent>> = []
  const interactions = new AcpSessionInteractionOwner({ now: options.now })
  const interaction = interactions.claim({ sessionId: 's1', kind: 'prompt' })
  const context = {
    captureTerminal: vi.fn((providerResponseObserved = false) => ({
      contextWindow: { used: 12, size: 128_000 },
      source: providerResponseObserved
        ? ('provider-response' as const)
        : ('local-estimate' as const)
    })),
    complete: vi.fn(() => {
      journal.push('context:complete')
      return true
    }),
    fail: vi.fn(() => journal.push('context:fail')),
    supersede: vi.fn(() => journal.push('context:supersede'))
  } as unknown as ContextWindowTurnHandle
  const handles = {
    sessionId: 's1',
    promptMessageId: 'prompt-1',
    interaction,
    interactions,
    permission: {
      clearCorrelationsForSession: vi.fn(() => journal.push('permission:clear'))
    },
    prepared: { close: vi.fn(() => journal.push('prepared:close')) },
    context,
    skill: {
      reloadDecision: { kind: 'continue' },
      close: vi.fn((outcome) => journal.push(`skill:${outcome}`))
    },
    model: 'test-model',
    emitUserMessage: vi.fn(() => journal.push('user')),
    emitArtifact: vi.fn(async (onPublished) => {
      journal.push('artifact:publish')
      onPublished()
    }),
    disposeArtifact: vi.fn(async () => {
      journal.push('artifact:dispose')
    }),
    failPendingSkillActivities: vi.fn(() => journal.push('skills:fail')),
    recordContextUsed: vi.fn((used) => {
      journal.push(`context:used:${used}`)
      return true
    }),
    errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    errorKind: (error) => (error as { data?: { errorKind?: string } } | undefined)?.data?.errorKind,
    pushEvent: vi.fn((event) => {
      events.push(event)
      journal.push(`event:${event.kind}`)
    }),
    emitState: vi.fn(() => journal.push('state')),
    beforeInteractionRelease: vi.fn(() => journal.push('interaction:before-release')),
    afterInteractionRelease: vi.fn(async () => {
      journal.push('interaction:after-release')
    }),
    onPromptEnded: vi.fn(() => journal.push('prompt:end')),
    generationActivityChanged: vi.fn(() => journal.push('activity')),
    autoCompactIfNeeded: vi.fn(async () => {
      journal.push('compact')
    })
  } satisfies AcpPromptFinalizationHandles
  return { context, events, handles, interaction, interactions, journal }
}

const stopped = (
  response: PromptResponse = { stopReason: 'end_turn' }
): AcpPromptFinalizationOutcome => ({
  kind: 'stopped',
  response,
  facts: {
    turnUsage: { inputTokens: 10, cacheTokens: 2, outputTokens: 3 },
    modelTurnCount: 4,
    modelCalls: [
      { sourceInvocationId: 'call-a', inputTokens: 3, cacheTokens: 1, outputTokens: 1 },
      { sourceInvocationId: 'call-b', inputTokens: 2, cacheTokens: 0, outputTokens: 1 },
      { sourceInvocationId: 'call-c', inputTokens: 3, cacheTokens: 1, outputTokens: 0 },
      { sourceInvocationId: 'call-d', inputTokens: 2, cacheTokens: 0, outputTokens: 1 }
    ],
    contextUsedTokens: 12,
    lastModelStepUsage: { inputTokens: 10, cacheTokens: 2, outputTokens: 3 }
  }
})

describe('AcpPromptOutcomeFinalizer', () => {
  it.each([true, false])(
    'preserves lost Notebook authority with commitTerminal=%s',
    async (commitTerminal) => {
      const harness = createHarness()
      harness.handles.interruptionCause = 'notebook-authority-lost'
      if (commitTerminal) {
        harness.handles.commitTerminal = vi.fn(async (event) => {
          harness.events.push(event)
        })
      }
      harness.interactions.captureTerminal(harness.interaction, 'cancelled')

      await new AcpPromptOutcomeFinalizer().finalize(
        harness.handles,
        stopped({ stopReason: 'cancelled' })
      )

      expect(harness.events).toContainEqual(
        expect.objectContaining({
          kind: 'stop',
          text: 'cancelled',
          interruptionCause: 'notebook-authority-lost'
        })
      )
    }
  )

  it('starts terminal retries only after releasing interaction and the admission callback', async () => {
    const h = createHarness()
    let released = false
    h.handles.onPromptEnded = () => {
      released = true
    }
    h.handles.retryTerminalCommits = vi.fn(() => {
      expect(released).toBe(true)
      expect(h.interactions.current('s1')).toBeUndefined()
    })
    h.interactions.captureTerminal(h.interaction, 'stop')
    await new AcpPromptOutcomeFinalizer().finalize(h.handles, stopped())
    expect(h.handles.retryTerminalCommits).toHaveBeenCalledOnce()
  })

  it('still schedules terminal retries when the connection released the interaction first', async () => {
    const h = createHarness()
    h.handles.retryTerminalCommits = vi.fn()
    h.handles.commitTerminal = vi.fn(async () => {
      // The first commit is retained; the connection then closes before finalization completes.
      h.interactions.supersede(h.interaction)
    })
    h.interactions.captureTerminal(h.interaction, 'stop')
    await new AcpPromptOutcomeFinalizer().finalize(h.handles, stopped())
    expect(h.interactions.current('s1')).toBeUndefined()
    expect(h.handles.onPromptEnded).not.toHaveBeenCalled()
    expect(h.handles.retryTerminalCommits).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'waits for user Stop cleanup before committing its terminal (clean=%s)',
    async (clean) => {
      const h = createHarness()
      const cleanup = Promise.withResolvers<void>()
      h.handles.interruptionCause = 'notebook-authority-lost'
      h.handles.disposeArtifact = vi.fn(() => cleanup.promise)
      h.handles.commitTerminal = vi.fn(async (event) => {
        h.events.push(event)
      })
      await h.interactions.cancelPrompt({
        sessionId: 's1',
        notify: async () => {},
        onAccepted: () => {},
        onTimeout: () => {}
      })
      await h.interactions.cancelPrompt({
        sessionId: 's1',
        userInitiated: true,
        notify: async () => {},
        onAccepted: () => {},
        onTimeout: () => {}
      })
      h.interactions.captureTerminal(h.interaction, 'stop')
      expect(h.interactions.isCancellationAccepted(h.interaction, 'runtime')).toBe(true)
      h.interactions.supersede(h.interaction)
      const replacement = h.interactions.claim({ sessionId: 's1', kind: 'prompt' })
      expect(h.interactions.isCancellationAccepted(replacement, 'user')).toBe(false)
      const final = new AcpPromptOutcomeFinalizer().finalize(
        h.handles,
        stopped({ stopReason: 'cancelled' })
      )
      await vi.waitFor(() => expect(h.handles.disposeArtifact).toHaveBeenCalledOnce())
      expect(h.handles.commitTerminal).not.toHaveBeenCalled()
      if (clean) {
        cleanup.resolve()
        await expect(final).resolves.toMatchObject({ stopReason: 'cancelled' })
      } else {
        const failure = new NotebookExecutionStopError()
        cleanup.reject(failure)
        await expect(final).rejects.toBe(failure)
      }
      expect(h.events.map((event) => event.kind)).toEqual([clean ? 'stop' : 'error'])
      expect(h.events[0].interruptionCause).toBe(clean ? 'notebook-authority-lost' : undefined)
      expect(h.handles.disposeArtifact).toHaveBeenCalledOnce()
    }
  )

  it('publishes cleanup failure as a live non-terminal notice without settling the turn', async () => {
    const h = createHarness()
    const committed: Array<Partial<AcpRuntimeEvent>> = []
    h.handles.commitTerminal = vi.fn(async (event) => {
      committed.push(event)
    })
    h.handles.disposeArtifact = vi.fn(async () => {
      throw new Error('cleanup exploded')
    })
    h.interactions.captureTerminal(h.interaction, 'cancelled')
    await new AcpPromptOutcomeFinalizer().finalize(h.handles, stopped({ stopReason: 'cancelled' }))
    expect(committed.map(({ kind, text }) => `${kind}:${text}`)).toEqual(['stop:cancelled'])
    expect(h.events).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        level: 'warning',
        title: ACP_ARTIFACT_CLEANUP_FAILED_EVENT_TITLE,
        text: 'cleanup exploded',
        sessionId: 's1',
        promptMessageId: 'prompt-1'
      })
    )
  })

  it('commits exhausted Artifact publication as a failed turn', async () => {
    const h = createHarness()
    h.handles.emitArtifact = vi.fn(async () => {
      throw new Error('opaque Artifact publication failure')
    })
    h.handles.commitTerminal = vi.fn(async (event) => {
      h.events.push(event)
    })
    h.interactions.captureTerminal(h.interaction, 'stop')
    await expect(new AcpPromptOutcomeFinalizer().finalize(h.handles, stopped())).rejects.toThrow(
      'opaque Artifact publication failure'
    )
    expect(h.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        artifactFailure: true,
        failure: expect.objectContaining({ category: 'internal' })
      })
    )
  })
  it.each([true, false])(
    'retains failed Notebook stop severity after cleanup (fatal: %s)',
    async (fatal) => {
      const harness = createHarness()
      const error = fatal ? new NotebookExecutionStopError() : new Error('Artifact cleanup failed')
      harness.handles.disposeArtifact = vi.fn(async () => {
        throw error
      })
      expect(harness.interactions.captureTerminal(harness.interaction, 'cancelled')).toBe(true)
      const result = new AcpPromptOutcomeFinalizer().finalize(
        harness.handles,
        stopped({ stopReason: 'cancelled' })
      )
      if (fatal) await expect(result).rejects.toBe(error)
      else await expect(result).resolves.toMatchObject({ stopReason: 'cancelled' })
      expect(harness.interactions.current('s1')).toBeUndefined()
      expect(harness.handles.permission.clearCorrelationsForSession).toHaveBeenCalledOnce()
      expect(harness.handles.beforeInteractionRelease).toHaveBeenCalledOnce()
      expect(harness.handles.afterInteractionRelease).toHaveBeenCalledOnce()
      expect(harness.handles.onPromptEnded).toHaveBeenCalledOnce()
      expect(harness.handles.skill.close).toHaveBeenCalledWith(fatal ? 'failed' : 'cancelled')
    }
  )

  it('sequences provider facts, context, Artifact, stop publication, and cleanup', async () => {
    const harness = createHarness({ now: () => 1234 })
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())
    ).resolves.toEqual({ stopReason: 'end_turn' })

    expect(harness.events).toEqual([
      expect.objectContaining({
        kind: 'stop',
        timestamp: 1234,
        turnUsage: {
          inputTokens: 10,
          cacheTokens: 2,
          outputTokens: 3,
          turnCount: 4
        },
        modelCallUsage: [
          {
            id: 'prompt-1:model-call:0',
            index: 0,
            sourceInvocationId: 'call-a',
            inputTokens: 3,
            cacheTokens: 1,
            outputTokens: 1,
            contextUsedTokens: 4,
            contextWindowSize: 128_000
          },
          {
            id: 'prompt-1:model-call:1',
            index: 1,
            sourceInvocationId: 'call-b',
            inputTokens: 2,
            cacheTokens: 0,
            outputTokens: 1,
            contextUsedTokens: 2,
            contextWindowSize: 128_000
          },
          {
            id: 'prompt-1:model-call:2',
            index: 2,
            sourceInvocationId: 'call-c',
            inputTokens: 3,
            cacheTokens: 1,
            outputTokens: 0,
            contextUsedTokens: 4,
            contextWindowSize: 128_000
          },
          {
            id: 'prompt-1:model-call:3',
            index: 3,
            sourceInvocationId: 'call-d',
            inputTokens: 2,
            cacheTokens: 0,
            outputTokens: 1,
            contextUsedTokens: 2,
            contextWindowSize: 128_000
          }
        ],
        terminalContextWindow: {
          termination: { kind: 'stop', stopReason: 'end_turn' },
          contextWindow: { used: 12, size: 128_000 },
          modelStepUsage: { inputTokens: 10, cacheTokens: 2, outputTokens: 3 },
          source: 'provider-response'
        }
      })
    ])
    expect(harness.journal).toEqual([
      'context:used:12',
      'context:complete',
      'state',
      'artifact:publish',
      'event:stop',
      'prepared:close',
      'artifact:dispose',
      'interaction:before-release',
      'permission:clear',
      'context:supersede',
      'prompt:end',
      'interaction:after-release',
      'state',
      'skill:completed',
      'activity'
    ])
    expect(harness.interactions.current('s1')).toBeUndefined()
  })

  it('does not mark rejected context reconciliation as a provider response', async () => {
    const harness = createHarness()
    harness.handles.recordContextUsed = vi.fn(() => false)
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    await new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())

    expect(harness.context.captureTerminal).toHaveBeenCalledWith(false)
    expect(harness.events).toContainEqual(
      expect.objectContaining({
        terminalContextWindow: expect.objectContaining({ source: 'local-estimate' })
      })
    )
  })

  it('keeps the captured terminal timestamp while Artifact publication is slow', async () => {
    let now = 100
    const harness = createHarness({ now: () => now })
    const artifactStarted = deferred()
    const releaseArtifact = deferred()
    harness.handles.emitArtifact = vi.fn(async (onPublished) => {
      artifactStarted.resolve()
      await releaseArtifact.promise
      onPublished()
    })
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    const finalization = new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())
    await artifactStarted.promise
    now = 999
    releaseArtifact.resolve()
    await finalization

    expect(harness.events).toContainEqual(expect.objectContaining({ kind: 'stop', timestamp: 100 }))
  })

  it('does not rewrite an observed stop when its callback throws and still cleans up once', async () => {
    const harness = createHarness()
    const callbackError = new Error('stop callback failed')
    harness.handles.pushEvent = vi.fn((event) => {
      harness.events.push(event)
      throw callbackError
    })
    harness.handles.onPromptEnded = vi.fn(() => {
      throw new Error('prompt-end callback failed')
    })
    harness.handles.prepared = {
      close: vi.fn(() => {
        throw new Error('prompt preparation cleanup failed')
      })
    }
    harness.handles.skill = {
      ...harness.handles.skill,
      close: vi.fn(() => {
        throw new Error('prompt skill cleanup failed')
      })
    }
    const clearPermission = harness.handles.permission.clearCorrelationsForSession
    harness.handles.permission = {
      clearCorrelationsForSession: vi.fn((sessionId) => {
        clearPermission(sessionId)
        throw new Error('permission cleanup failed')
      })
    }
    harness.handles.context = {
      ...harness.context,
      supersede: vi.fn(() => {
        harness.context.supersede()
        throw new Error('context cleanup failed')
      })
    }
    harness.handles.interactions = {
      isCancellationAccepted: harness.interactions.isCancellationAccepted.bind(
        harness.interactions
      ),
      captureTerminal: harness.interactions.captureTerminal.bind(harness.interactions),
      current: harness.interactions.current.bind(harness.interactions),
      settle: harness.interactions.settle.bind(harness.interactions),
      release: vi.fn((scope) => {
        harness.interactions.release(scope)
        throw new Error('interaction cleanup failed')
      })
    }
    harness.handles.beforeInteractionRelease = vi.fn(() => {
      throw new Error('interaction pre-release failed')
    })
    harness.handles.afterInteractionRelease = vi.fn(async () => {
      throw new Error('interaction post-release failed')
    })
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    await expect(new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())).rejects.toBe(
      callbackError
    )

    expect(harness.events.map((event) => event.kind)).toEqual(['stop'])
    expect(harness.handles.prepared.close).toHaveBeenCalledOnce()
    expect(harness.handles.disposeArtifact).toHaveBeenCalledOnce()
    expect(harness.handles.beforeInteractionRelease).toHaveBeenCalledOnce()
    expect(harness.handles.afterInteractionRelease).toHaveBeenCalledOnce()
    expect(harness.handles.permission.clearCorrelationsForSession).toHaveBeenCalledOnce()
    expect(harness.context.supersede).toHaveBeenCalledOnce()
    expect(harness.handles.onPromptEnded).toHaveBeenCalledOnce()
    expect(harness.handles.skill.close).toHaveBeenCalledOnce()
    expect(harness.handles.generationActivityChanged).toHaveBeenCalledOnce()
  })

  it('retries Artifact publication before the observed stop', async () => {
    const harness = createHarness()
    const artifactError = new Error('temporary Artifact failure')
    harness.handles.emitArtifact = vi
      .fn<(onPublished: () => void) => Promise<void>>()
      .mockRejectedValueOnce(artifactError)
      .mockImplementationOnce(async (onPublished) => {
        harness.journal.push('event:artifact')
        onPublished()
      })
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    await expect(new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())).rejects.toBe(
      artifactError
    )

    expect(harness.handles.emitArtifact).toHaveBeenCalledTimes(2)
    expect(harness.journal.indexOf('event:artifact')).toBeLessThan(
      harness.journal.indexOf('event:stop')
    )
  })

  it('keeps a Main-owned stop successful when the Artifact retry commits', async () => {
    const harness = createHarness()
    harness.handles.commitTerminal = vi.fn(async (event) => {
      harness.events.push(event)
      harness.journal.push(`event:${event.kind}`)
    })
    harness.handles.emitArtifact = vi
      .fn<(onPublished: () => void) => Promise<void>>()
      .mockRejectedValueOnce(new Error('temporary Artifact failure'))
      .mockImplementationOnce(async (onPublished) => {
        harness.journal.push('event:artifact')
        onPublished()
      })
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())
    ).resolves.toEqual(expect.objectContaining({ stopReason: 'end_turn' }))
    expect(harness.events.map(({ kind }) => kind)).toEqual(['stop'])
  })

  it('does not replay an Artifact appended before its callback failed', async () => {
    const harness = createHarness()
    const callbackError = new Error('artifact callback failed')
    harness.handles.emitArtifact = vi.fn(async (onPublished) => {
      harness.journal.push('event:artifact')
      onPublished()
      throw callbackError
    })
    expect(harness.interactions.captureTerminal(harness.interaction, 'stop')).toBe(true)

    await expect(new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped())).rejects.toBe(
      callbackError
    )

    expect(harness.handles.emitArtifact).toHaveBeenCalledOnce()
    expect(harness.journal.filter((entry) => entry === 'event:artifact')).toHaveLength(1)
    expect(harness.journal.indexOf('event:artifact')).toBeLessThan(
      harness.journal.indexOf('event:stop')
    )
  })

  it('identifies the stack overflow reported by ACP without assigning a provider or HTTP status', async () => {
    const harness = createHarness()
    const message = 'Maximum call stack size exceeded'
    const body = JSON.stringify({ error: { type: 'invalid_request_error', message } })
    const error = Object.assign(new Error('Internal error: ' + body), {
      name: 'RequestError',
      code: -32603,
      data: { message: body }
    })
    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, {
        kind: 'failed',
        error
      })
    ).rejects.toBe(error)
    expect(harness.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        text: message,
        failure: {
          category: 'internal',
          reason: 'internal/model-request-stack-overflow',
          diagnostics: { code: 'invalid_request_error', model: 'test-model', raw: message }
        }
      })
    )
  })

  it('guides the user when Claude Code cannot connect to the model provider', async () => {
    const harness = createHarness({ now: () => 321 })
    const error = Object.assign(
      new Error('Internal error: API Error: Unable to connect to API (ConnectionRefused)'),
      {
        code: -32603,
        data: { errorKind: 'unknown' },
        name: 'RequestError'
      }
    )

    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, {
        kind: 'failed',
        error
      })
    ).rejects.toBe(error)

    expect(harness.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        failure: expect.objectContaining({ category: 'service' }),
        text: 'Could not connect to the model provider for model "test-model". Check the base URL in Settings → Model and your proxy, VPN, or firewall, then retry. Connection detail: ConnectionRefused.'
      })
    )
  })

  it.each([
    {
      name: 'context overflow',
      error: Object.assign(new Error('Internal error'), {
        data: { errorKind: 'request_too_large' }
      }),
      recoverable: 'context-overflow',
      failure: { category: 'input' }
    },
    {
      name: 'OpenCode nested provider context limit',
      error: Object.assign(
        new Error(
          'Internal error: 400 BadRequest: {"error":{"message":"Input exceeds the context limit (1048568 tokens)","type":"invalid_request_error"}}'
        ),
        {
          code: -32603,
          data: { service: 'session', errorName: 'APIError', statusCode: 400 },
          name: 'RequestError'
        }
      ),
      recoverable: 'context-overflow',
      failure: {
        category: 'input',
        reason: 'input/context-overflow',
        contextOverflowSource: 'provider'
      }
    },
    {
      name: 'OpenCode flattened unsupported parameter',
      error: Object.assign(new Error('Internal error: Unsupported parameter: temperature'), {
        code: -32603,
        data: { service: 'session', errorName: 'APIError' },
        name: 'RequestError'
      }),
      recoverable: undefined,
      failure: { category: 'configuration', reason: 'configuration/request-invalid' }
    },
    {
      name: 'OpenCode nested unsupported parameter',
      error: Object.assign(
        new Error(
          'Internal error: 400 BadRequest: {"error":{"message":"Unsupported parameter: temperature","type":"invalid_request_error"}}'
        ),
        {
          code: -32603,
          data: { service: 'session', errorName: 'APIError', statusCode: 400 },
          name: 'RequestError'
        }
      ),
      recoverable: undefined,
      failure: { category: 'configuration', reason: 'configuration/request-invalid' }
    },
    {
      name: 'OpenCode typed overflow without provider wording',
      error: Object.assign(
        new Error(
          'Session too large to compact - context exceeds model limit even after stripping media'
        ),
        {
          code: -32603,
          data: { service: 'session', errorName: 'ContextOverflowError' },
          name: 'RequestError'
        }
      ),
      recoverable: 'context-overflow',
      failure: { category: 'input' }
    },
    {
      name: 'OpenCode session service failure',
      error: Object.assign(new Error('Internal error: OpenCode service failure'), {
        code: -32603,
        data: { service: 'session' },
        name: 'RequestError'
      }),
      recoverable: 'session-lost',
      failure: { category: 'session' }
    },
    {
      name: 'OpenCode session read stream EOF',
      error: Object.assign(
        new Error('Internal error: {"message":"unexpected EOF","type":"read_stream_err"}'),
        {
          code: -32603,
          data: { service: 'session', errorName: 'UnknownError' },
          name: 'RequestError'
        }
      ),
      recoverable: 'session-lost',
      failure: { category: 'session' }
    },
    {
      name: 'non-session OpenCode service failure',
      error: Object.assign(new Error('Internal error: OpenCode service failure'), {
        code: -32603,
        data: { service: 'provider' },
        name: 'RequestError'
      }),
      recoverable: undefined,
      failure: { category: 'service', responseMessage: 'OpenCode service failure' }
    },
    {
      name: 'provider error',
      error: Object.assign(new Error('Invalid API key'), { data: { errorName: 'APIError' } }),
      recoverable: undefined,
      failure: { category: 'configuration' }
    },
    {
      name: 'Claude Code provider 4xx with an unknown error kind',
      error: Object.assign(
        new Error(
          'Internal error: API Error: 400 Authentication Fails, Your api key: ****e52d is invalid'
        ),
        {
          code: -32603,
          data: { errorKind: 'unknown' },
          name: 'RequestError'
        }
      ),
      recoverable: undefined,
      failure: { category: 'configuration' }
    },
    {
      name: 'Claude Code API connection refused with an unknown error kind',
      error: Object.assign(
        new Error('Internal error: API Error: Unable to connect to API (ConnectionRefused)'),
        {
          code: -32603,
          data: { errorKind: 'unknown' },
          name: 'RequestError'
        }
      ),
      recoverable: undefined,
      failure: { category: 'service' }
    },
    {
      name: 'Claude Code API connection closed mid-response',
      error: Object.assign(
        new Error(
          'Internal error: API Error: Connection closed mid-response. The response above may be incomplete.'
        ),
        {
          code: -32603,
          data: { errorKind: 'server_error' },
          name: 'RequestError'
        }
      ),
      recoverable: undefined,
      failure: { category: 'service' }
    },
    {
      name: 'ACP missing resource without session ownership',
      error: Object.assign(new Error('Resource not found'), {
        code: -32002,
        data: { uri: 'file:///missing' }
      }),
      recoverable: undefined,
      failure: { category: 'internal' }
    },
    {
      name: 'ACP error',
      error: new Error('protocol failed'),
      recoverable: undefined,
      failure: { category: 'internal' }
    }
  ])('classifies a fresh $name and cleans up once', async (testCase) => {
    const harness = createHarness({ now: () => 321 })
    harness.handles.failPendingSkillActivities = vi.fn(() => {
      throw new Error('skill activity callback failed')
    })

    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, {
        kind: 'failed',
        error: testCase.error
      })
    ).rejects.toBe(testCase.error)

    expect(harness.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        timestamp: 321,
        recoverable: testCase.recoverable,
        failure: expect.objectContaining({ category: testCase.failure?.category }),
        terminalContextWindow: {
          termination: { kind: 'error' },
          contextWindow: { used: 12, size: 128_000 },
          source: 'local-estimate'
        }
      })
    )
    expect(harness.context.fail).toHaveBeenCalledOnce()
    expect(harness.handles.failPendingSkillActivities).toHaveBeenCalledOnce()
    expect(harness.context.supersede).toHaveBeenCalledOnce()
    expect(harness.handles.skill.close).toHaveBeenCalledWith('failed')
    expect(harness.handles.prepared?.close).toHaveBeenCalledOnce()
  })

  it('keeps a replacement interaction current when the old provider outcome is superseded', async () => {
    const harness = createHarness()
    harness.interactions.supersede(harness.interaction)
    const replacement = harness.interactions.claim({ sessionId: 's1', kind: 'prompt' })

    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, {
        kind: 'superseded',
        response: { stopReason: 'cancelled' }
      })
    ).resolves.toEqual({ stopReason: 'cancelled' })

    expect(harness.interactions.current('s1')).toBe(replacement)
    expect(harness.events).toEqual([])
    expect(harness.handles.permission.clearCorrelationsForSession).not.toHaveBeenCalled()
    expect(harness.handles.onPromptEnded).not.toHaveBeenCalled()
    expect(harness.context.supersede).toHaveBeenCalledOnce()
    expect(harness.handles.prepared?.close).toHaveBeenCalledOnce()
  })

  it.each([
    { stopReason: 'end_turn' as const, terminal: 'stop' as const },
    { stopReason: 'cancelled' as const, terminal: 'cancelled' as const }
  ])(
    'does not wait on automatic compaction after a $stopReason provider stop',
    async ({ stopReason, terminal }) => {
      const harness = createHarness()
      const compact = deferred()
      harness.handles.autoCompactIfNeeded = vi.fn(async () => compact.promise)
      expect(harness.interactions.captureTerminal(harness.interaction, terminal)).toBe(true)

      const finalization = new AcpPromptOutcomeFinalizer().finalize(
        harness.handles,
        stopped({ stopReason })
      )
      await finalization
      expect(harness.handles.autoCompactIfNeeded).not.toHaveBeenCalled()
      expect(harness.interactions.current('s1')).toBeUndefined()
      compact.resolve()
    }
  )

  it('publishes a cancelled stop for a current prompt that was not dispatched', async () => {
    const harness = createHarness({ now: () => 456 })

    await expect(
      new AcpPromptOutcomeFinalizer().finalize(harness.handles, {
        kind: 'not-dispatched'
      })
    ).resolves.toEqual({ stopReason: 'cancelled' })

    expect(harness.handles.emitUserMessage).toHaveBeenCalledOnce()
    expect(harness.events).toContainEqual(
      expect.objectContaining({
        kind: 'stop',
        timestamp: 456,
        text: 'cancelled',
        terminalContextWindow: {
          termination: { kind: 'stop', stopReason: 'cancelled' },
          contextWindow: { used: 12, size: 128_000 },
          source: 'local-estimate'
        }
      })
    )
    expect(harness.context.fail).toHaveBeenCalledOnce()
    expect(harness.handles.skill.close).toHaveBeenCalledWith('cancelled')
    expect(harness.handles.prepared?.close).toHaveBeenCalledOnce()
  })
})

it('publishes a prompt-scoped cancellation when the provider resolves cancelled without a local request', async () => {
  const harness = createHarness()
  expect(harness.interactions.captureTerminal(harness.interaction, 'cancelled')).toBe(true)
  await expect(
    new AcpPromptOutcomeFinalizer().finalize(harness.handles, stopped({ stopReason: 'cancelled' }))
  ).resolves.toMatchObject({ stopReason: 'cancelled' })
  expect(harness.events).toContainEqual(
    expect.objectContaining({
      kind: 'stop',
      sessionId: 's1',
      promptMessageId: 'prompt-1',
      text: 'cancelled'
    })
  )
})

// The fixture keeps concrete mock signatures for failure injection.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const ownerHarness = () => {
  let durable: PersistedChatSession = materializeSessionConversationGraph({
    id: 'session',
    projectId: 'project',
    title: 'Research',
    cwd: '/workspace',
    status: 'running',
    activeRun: { promptMessageId: 'prompt', startedAt: 1 },
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Research',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    agentFrameworkId: 'codex',
    createdAt: 1,
    updatedAt: 1
  })
  const graph = durable.conversationGraph!
  const interactions = new AcpSessionInteractionOwner({ now: () => 10 })
  const interaction = interactions.claim({ sessionId: 'session', kind: 'prompt' })
  const scope = {
    projectId: durable.projectId,
    sessionId: durable.id,
    promptMessageId: 'prompt',
    agentFrameId: graph.rootFrameId,
    messageBranchId: graph.branches[0].id,
    runtimeSegmentId: graph.runtimeSegments[0].id,
    executionId: interaction.turnToken
  }
  let writeFailure: Error | undefined
  const exhausted = vi.fn()
  const publish = vi.fn()
  const mutate = vi.fn(
    async (_scope, mutation: (session: PersistedChatSession) => PersistedChatSession) => {
      if (writeFailure) throw writeFailure
      durable = mutation(structuredClone(durable))
      return structuredClone(durable)
    }
  )
  const owner = new RuntimeSessionOwner({
    loadSession: async () => structuredClone(durable),
    mutateSession: mutate,
    finalizeArtifacts: async () => [],
    onTerminalCommitExhausted: exhausted,
    scheduleFlush: () => () => undefined,
    now: () => 10
  })
  let sequence = 0
  const retryTerminalCommits = vi.fn(() => owner.retryTerminalCommits(scope.sessionId))
  const handles = (disposeArtifact: () => Promise<void>): MutableHandles => ({
    sessionId: scope.sessionId,
    promptMessageId: scope.promptMessageId,
    interaction,
    interactions,
    permission: { clearCorrelationsForSession: vi.fn() },
    skill: { reloadDecision: { kind: 'continue' as const }, close: vi.fn() },
    emitUserMessage: vi.fn(),
    emitArtifact: vi.fn(async (onPublished: () => void) => onPublished()),
    disposeArtifact,
    failPendingSkillActivities: vi.fn(),
    recordContextUsed: vi.fn(() => true),
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    errorKind: () => undefined,
    pushEvent: vi.fn((event: Partial<AcpRuntimeEvent>) =>
      owner.accept({
        ...event,
        id: `live-${sequence++}`,
        timestamp: 20 + sequence
      } as AcpRuntimeEvent)
    ),
    commitTerminal: async (event: Partial<AcpRuntimeEvent>) =>
      owner.commitTerminal(
        {
          ...event,
          id: `terminal-${sequence++}`,
          timestamp: event.timestamp ?? 15,
          level: event.level ?? 'info'
        } as AcpRuntimeEvent,
        publish
      ),
    retryTerminalCommits,
    emitState: vi.fn(),
    beforeInteractionRelease: vi.fn(),
    afterInteractionRelease: vi.fn(async () => undefined),
    onPromptEnded: vi.fn(),
    generationActivityChanged: vi.fn(),
    autoCompactIfNeeded: vi.fn(async () => undefined)
  })
  const stopped = (stopReason: PromptResponse['stopReason']): AcpPromptFinalizationOutcome => ({
    kind: 'stopped' as const,
    response: { stopReason },
    facts: {}
  })
  return {
    scope,
    owner,
    interactions,
    interaction,
    exhausted,
    publish,
    retryTerminalCommits,
    handles,
    stopped,
    read: () => structuredClone(durable),
    failWrites: (error?: Error) => {
      writeFailure = error
    }
  }
}

describe('prompt finalization with the Runtime Session owner', () => {
  it.each(['stop', 'error'] as const)(
    'stores Team receipts on the response without a token sample after %s',
    async (terminalKind) => {
      const h = ownerHarness()
      await h.owner.begin(h.scope)
      const handles = h.handles(async () => undefined)
      handles.teamTurnBilling = { recordRefs: [`${'f'.repeat(64)}:req_abcdefghijklmnop`] }
      handles.pushEvent({
        kind: 'message',
        role: 'assistant',
        level: 'info',
        title: 'Output',
        text: 'Response',
        sessionId: h.scope.sessionId,
        promptMessageId: h.scope.promptMessageId
      })
      const finalizer = new AcpPromptOutcomeFinalizer()
      if (terminalKind === 'stop') {
        h.interactions.captureTerminal(h.interaction, 'stop')
        await finalizer.finalize(handles, h.stopped('end_turn'))
      } else {
        const failure = new Error('Provider connection closed')
        await expect(finalizer.finalize(handles, { kind: 'failed', error: failure })).rejects.toBe(
          failure
        )
      }
      await h.owner.flush(h.scope.sessionId, h.scope.promptMessageId)
      const reopened = normalizeSessionFile(JSON.parse(JSON.stringify(createSessionFile(h.read()))))
      const response = reopened?.messages.find(({ role }) => role === 'agent')
      expect(response?.teamTurnBilling).toEqual(handles.teamTurnBilling)
      expect(response?.turnUsage).toBeUndefined()
    }
  )

  it('preserves earlier continuation Team receipts when a later continuation fails before calling Team', async () => {
    const h = ownerHarness()
    await h.owner.begin(h.scope)
    const finalizer = new AcpPromptOutcomeFinalizer()
    const firstHandles = h.handles(async () => undefined)
    firstHandles.teamTurnBilling = { recordRefs: [`${'f'.repeat(64)}:req_abcdefghijklmnop`] }
    firstHandles.pushEvent({
      kind: 'message',
      role: 'assistant',
      level: 'info',
      title: 'Output',
      text: 'Part 1',
      sessionId: h.scope.sessionId,
      promptMessageId: h.scope.promptMessageId
    })
    h.interactions.captureTerminal(h.interaction, 'stop')
    await finalizer.finalize(firstHandles, h.stopped('end_turn'))

    const secondInteraction = h.interactions.claim({ sessionId: h.scope.sessionId, kind: 'prompt' })
    const secondHandles = {
      ...h.handles(async () => undefined),
      interaction: secondInteraction,
      teamTurnBilling: undefined
    }
    const failure = new Error('Local pre-dispatch failure')
    await expect(
      finalizer.finalize(secondHandles, { kind: 'failed', error: failure })
    ).rejects.toBe(failure)

    await h.owner.flush(h.scope.sessionId, h.scope.promptMessageId)
    const reopened = normalizeSessionFile(JSON.parse(JSON.stringify(createSessionFile(h.read()))))
    const response = reopened?.messages.find(({ role }) => role === 'agent')
    expect(response?.teamTurnBilling).toEqual(firstHandles.teamTurnBilling)
  })

  it.each([
    ['cancelled', 'cancelled'],
    ['end_turn', 'completed']
  ] as const)(
    'keeps a %s turn settled when Artifact cleanup throws',
    async (stopReason, outcomeKind) => {
      const h = ownerHarness()
      await h.owner.begin(h.scope)
      h.interactions.captureTerminal(
        h.interaction,
        stopReason === 'cancelled' ? 'cancelled' : 'stop'
      )
      const handles = h.handles(async () => {
        throw new Error('cleanup exploded')
      })
      await new AcpPromptOutcomeFinalizer().finalize(handles, h.stopped(stopReason))
      await h.owner.flush(h.scope.sessionId, h.scope.promptMessageId)
      const session = h.read()
      const prompt = session.conversationGraph!.messages.find(({ id }) => id === 'prompt')!
      expect(prompt.turnOutcome).toMatchObject({ kind: outcomeKind })
      expect(prompt.turnOutcome).not.toHaveProperty('recovery', 'retry-artifact-publication')
      if (stopReason === 'cancelled') {
        expect(prompt.turnOutcome).toMatchObject({ recovery: 'resume' })
        expect(session.resumeRecovery).toMatchObject({ promptMessageId: 'prompt' })
      } else {
        expect(session.status).toBe('idle')
        expect(session.error).toBeUndefined()
      }
    }
  )

  it('exhausts and publishes when the connection closes while the first terminal commit is retained', async () => {
    vi.useFakeTimers()
    const h = ownerHarness()
    await h.owner.begin(h.scope)
    h.failWrites(new Error('disk temporarily unavailable'))
    h.interactions.captureTerminal(h.interaction, 'stop')
    const handles = h.handles(async () => undefined)
    const commitTerminal = handles.commitTerminal!
    handles.commitTerminal = async (event) => {
      await commitTerminal(event)
      // Connection teardown releases the interaction before finalization reaches its cleanup.
      h.interactions.supersedeAll()
    }
    await new AcpPromptOutcomeFinalizer().finalize(handles, h.stopped('end_turn'))
    expect(h.retryTerminalCommits).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    expect(h.exhausted).toHaveBeenCalledOnce()
    expect(h.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ interruptionCause: 'terminal-commit-failed' })
    )
  })
})
