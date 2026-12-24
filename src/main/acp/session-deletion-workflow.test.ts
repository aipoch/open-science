import * as acp from '@agentclientprotocol/sdk'
import type { ActiveSession, ClientConnection } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'

import type { AcpStateSnapshot } from '../../shared/acp'
import { AcpSessionDeletionWorkflow } from './session-deletion-workflow'
import { AcpSessionRegistry, type AcpSessionRegistryEntry } from './session-registry'

const publishSession = (
  registry: AcpSessionRegistry,
  appSessionId: string,
  providerSessionId: string,
  dispose: () => void = vi.fn(),
  frameworkId: 'codex' | 'claude-code' = 'claude-code'
): ActiveSession => {
  const session = { sessionId: providerSessionId, dispose } as unknown as ActiveSession
  const reserved = registry.reserve({ sessionIds: [appSessionId, providerSessionId] })
  if (reserved.collision) throw reserved.collision
  registry.publish(reserved.reservation, appSessionId, {
    session,
    cwd: '/workspace',
    projectId: 'project',
    frameworkId,
    permissionProfile: {
      selectedProfile: 'ask',
      effectiveProfile: 'ask',
      availableModeIds: ['default'],
      fullAccessAvailable: false
    }
  })
  reserved.reservation.release()
  return session
}

const snapshot = (registry: AcpSessionRegistry): AcpStateSnapshot =>
  ({
    sessionId: registry.currentSessionId,
    sessionIds: registry.entries(true).map(({ appSessionId }) => appSessionId)
  }) as AcpStateSnapshot

const dependencies = (
  registry: AcpSessionRegistry,
  connection: ClientConnection | undefined,
  capabilities: Readonly<{ delete: boolean; close: boolean }>,
  overrides: Partial<ConstructorParameters<typeof AcpSessionDeletionWorkflow>[0]> = {}
): ConstructorParameters<typeof AcpSessionDeletionWorkflow>[0] => ({
  registry,
  withOperation: (work) => work(),
  currentConnection: () => connection,
  currentGeneration: () => 1,
  supportsSessionDelete: () => capabilities.delete,
  supportsSessionClose: () => capabilities.close,
  permission: { cancelForSession: vi.fn(), clearSession: vi.fn() },
  elicitation: { cancelForSession: vi.fn() },
  clearUserChoiceProvenanceForSession: vi.fn(),
  appContinuations: { delete: vi.fn() },
  interactions: { supersedeCurrent: vi.fn() },
  capabilities: { revokeSession: vi.fn() },
  forgetProviderSession: vi.fn(),
  promptContent: { resetSession: vi.fn() },
  releasePromptResourcesForSession: vi.fn(),
  handoff: { clearSession: vi.fn() },
  contextUsage: { deleteSession: vi.fn() },
  projector: { clearSession: vi.fn() },
  pushEvent: vi.fn(),
  emitState: vi.fn(),
  getSnapshot: () => snapshot(registry),
  ...overrides
})

describe('AcpSessionDeletionWorkflow', () => {
  const archiveError = (id = 'thread'): acp.RequestError =>
    new acp.RequestError(-32603, 'Internal error', {
      details: `failed to archive session: thread ${id} not found`
    })

  it('retries the matching Codex archive once while keeping its sibling and deletion lease', async () => {
    vi.useFakeTimers()
    try {
      const registry = new AcpSessionRegistry()
      const dispose = vi.fn()
      publishSession(registry, 'app', 'thread', dispose, 'codex')
      publishSession(registry, 'peer', 'other', vi.fn(), 'codex')
      const request = vi.fn().mockRejectedValueOnce(archiveError()).mockResolvedValue({})
      const connection = { agent: { request } } as unknown as ClientConnection
      const forgetProviderSession = vi.fn()
      const deps = dependencies(
        registry,
        connection,
        { delete: true, close: true },
        { forgetProviderSession }
      )
      const deleting = new AcpSessionDeletionWorkflow(deps).delete('app')
      await vi.advanceTimersByTimeAsync(249)
      expect(request).toHaveBeenCalledOnce()
      expect(registry.lookup('app')?.deleting).toBe(true)
      expect(dispose).not.toHaveBeenCalled()
      expect(registry.lookup('app')?.attachment?.providerSessionId).toBe('thread')
      await vi.advanceTimersByTimeAsync(1)
      await expect(deleting).resolves.toMatchObject({ sessionIds: ['peer'] })
      expect(request).toHaveBeenCalledTimes(2)
      expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
      expect(dispose).toHaveBeenCalledOnce()
      expect(deps.capabilities.revokeSession).toHaveBeenCalledOnce()
      expect(forgetProviderSession).toHaveBeenCalledExactlyOnceWith('app')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    'other provider',
    'other thread',
    'close',
    'generation',
    'connection',
    'detached',
    'failure',
    'deadline'
  ])('limits archive retries and revokes only the failed Codex binding on %s', async (scenario) => {
    vi.useFakeTimers()
    try {
      const registry = new AcpSessionRegistry()
      const dispose = vi.fn()
      publishSession(
        registry,
        'app',
        'thread',
        dispose,
        scenario === 'other provider' ? 'claude-code' : 'codex'
      )
      const error = archiveError(scenario === 'other thread' ? 'another' : 'thread')
      const request = vi.fn().mockRejectedValue(error)
      if (scenario === 'deadline') {
        request.mockRejectedValueOnce(error).mockImplementation(() => new Promise(() => {}))
      }
      let generation = 1
      let connection = { agent: { request } } as unknown as ClientConnection
      const deps = dependencies(registry, connection, { delete: scenario !== 'close', close: true })
      const forgetSetupSession = vi.fn(async () => undefined)
      const workflow = new AcpSessionDeletionWorkflow({
        ...deps,
        capabilities: { ...deps.capabilities, forgetSetupSession },
        currentGeneration: () => generation,
        currentConnection: () => connection
      })
      const result = workflow.delete('app').catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(100)
      if (scenario === 'generation') generation++
      if (scenario === 'connection')
        connection = { agent: { request } } as unknown as ClientConnection
      if (scenario === 'detached')
        registry.detach(registry.lookup('app')!.attachment!, 'connection')
      await vi.advanceTimersByTimeAsync(4900)
      if (scenario === 'deadline') {
        expect(await result).toMatchObject({ name: 'AcpProviderSessionDeletionTimeoutError' })
      } else {
        expect(await result).toBe(error)
      }
      expect(request).toHaveBeenCalledTimes(['failure', 'deadline'].includes(scenario) ? 2 : 1)
      const revoked = scenario !== 'other provider' && scenario !== 'detached'
      expect(dispose).toHaveBeenCalledTimes(revoked ? 1 : 0)
      expect(registry.lookup('app')?.attachment?.providerSessionId).toBe(
        scenario === 'other provider' ? 'thread' : undefined
      )
      if (revoked) expect(registry.entries(true)).toHaveLength(0)
      if (scenario === 'generation' || scenario === 'connection') {
        expect(registry.lookup('app')?.pendingDeletion).toBeUndefined()
        await workflow.delete('app')
        expect(request).toHaveBeenCalledOnce()
        expect(registry.lookup('app')).toBeUndefined()
      } else if (revoked) {
        expect(registry.lookup('app')?.pendingDeletion?.providerSessionId).toBe('thread')
      }
      if (scenario === 'deadline') {
        publishSession(registry, 'replacement', 'thread', vi.fn(), 'codex')
        await expect(workflow.delete('app')).rejects.toThrow('already in use')
        expect(request).toHaveBeenCalledTimes(2)
        expect(registry.lookup('replacement')?.attachment?.providerSessionId).toBe('thread')
      }
      if (scenario === 'failure') {
        request.mockResolvedValueOnce({})
        forgetSetupSession.mockRejectedValueOnce(new Error('Setup cleanup failed'))
        await expect(workflow.delete('app')).rejects.toThrow('Setup cleanup failed')
        expect(registry.lookup('app')?.pendingDeletion).toBeUndefined()
        await workflow.delete('app')
        expect(forgetSetupSession).toHaveBeenCalledTimes(2)
        expect(request).toHaveBeenCalledTimes(3)
        expect(request.mock.calls[2][1]).toEqual({ sessionId: 'thread' })
        expect(registry.lookup('app')).toBeUndefined()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('forgets durable WSL setup authority after successful owned Session deletion', async () => {
    const registry = new AcpSessionRegistry()
    publishSession(registry, 'setup-session', 'provider-setup')
    const forgetSetupSession = vi.fn(async () => undefined)
    const base = dependencies(registry, undefined, { delete: false, close: false })
    const workflow = new AcpSessionDeletionWorkflow({
      ...base,
      capabilities: {
        revokeSession: base.capabilities.revokeSession,
        forgetSetupSession
      }
    })

    await workflow.delete('setup-session')

    expect(forgetSetupSession).toHaveBeenCalledWith('setup-session')
    expect(base.capabilities.revokeSession).toHaveBeenCalledWith('setup-session')
  })

  it('deletes an attached provider Session and cleans each app-owned Session interface in order', async () => {
    const actions: string[] = []
    const registry = new AcpSessionRegistry()
    publishSession(registry, 'app-a', 'provider-a')
    const dispose = vi.fn(() => actions.push('dispose'))
    publishSession(registry, 'app-b', 'provider-b', dispose)
    const request = vi.fn(async () => {
      actions.push('provider-request')
      return {}
    })
    const notify = vi.fn(async () => undefined)
    const connection = { agent: { request, notify } } as unknown as ClientConnection
    const pushEvent = vi.fn(() => actions.push('event'))
    const emitState = vi.fn(() => actions.push('emit'))
    const workflow = new AcpSessionDeletionWorkflow({
      registry,
      withOperation: async (work) => {
        actions.push('operation')
        return work()
      },
      currentConnection: () => connection,
      currentGeneration: () => 1,
      supportsSessionDelete: () => true,
      supportsSessionClose: () => true,
      permission: {
        cancelForSession: vi.fn(() => actions.push('permission-cancel')),
        clearSession: vi.fn(() => actions.push('permission-clear'))
      },
      elicitation: { cancelForSession: vi.fn(() => actions.push('elicitation-cancel')) },
      clearUserChoiceProvenanceForSession: vi.fn(() =>
        actions.push('user-choice-provenance-clear')
      ),
      appContinuations: {
        delete: vi.fn(() => {
          actions.push('continuation-delete')
          return true
        })
      },
      interactions: { supersedeCurrent: vi.fn(() => actions.push('interaction')) },
      capabilities: { revokeSession: vi.fn(() => actions.push('capability')) },
      forgetProviderSession: vi.fn(() => actions.push('provider-session')),
      promptContent: { resetSession: vi.fn(() => actions.push('prompt-content')) },
      releasePromptResourcesForSession: vi.fn(() => actions.push('prompt-resources')),
      handoff: { clearSession: vi.fn(() => actions.push('handoff')) },
      contextUsage: { deleteSession: vi.fn(() => actions.push('context')) },
      projector: { clearSession: vi.fn(() => actions.push('projector')) },
      pushEvent,
      emitState,
      getSnapshot: () => {
        actions.push('snapshot')
        return snapshot(registry)
      }
    })

    await expect(workflow.delete('app-b')).resolves.toMatchObject({
      sessionId: 'app-a',
      sessionIds: ['app-a']
    })

    expect(request).toHaveBeenCalledWith(
      acp.methods.agent.session.delete,
      { sessionId: 'provider-b' },
      { cancellationSignal: expect.objectContaining({ aborted: false }) }
    )
    expect(notify).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledOnce()
    expect(registry.lookup('app-b')).toBeUndefined()
    expect(pushEvent).toHaveBeenCalledWith({
      kind: 'system',
      level: 'info',
      sessionId: 'app-b',
      title: 'Session deleted'
    })
    expect(emitState).toHaveBeenCalledOnce()
    expect(actions).toEqual([
      'operation',
      'permission-cancel',
      'user-choice-provenance-clear',
      'elicitation-cancel',
      'continuation-delete',
      'provider-request',
      'dispose',
      'permission-clear',
      'interaction',
      'capability',
      'provider-session',
      'prompt-content',
      'prompt-resources',
      'handoff',
      'context',
      'projector',
      'event',
      'emit',
      'snapshot'
    ])
  })

  it('uses provider close when delete is not advertised', async () => {
    const registry = new AcpSessionRegistry()
    publishSession(registry, 'app-session', 'provider-session')
    const request = vi.fn(async () => ({}))
    const notify = vi.fn(async () => undefined)
    const connection = { agent: { request, notify } } as unknown as ClientConnection
    const workflow = new AcpSessionDeletionWorkflow(
      dependencies(registry, connection, { delete: false, close: true })
    )

    await workflow.delete('app-session')

    expect(request).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith(
      acp.methods.agent.session.close,
      { sessionId: 'provider-session' },
      { cancellationSignal: expect.objectContaining({ aborted: false }) }
    )
    expect(notify).not.toHaveBeenCalled()
  })

  it('uses provider cancel when neither delete nor close is advertised', async () => {
    const registry = new AcpSessionRegistry()
    publishSession(registry, 'app-session', 'provider-session')
    const request = vi.fn(async () => ({}))
    const notify = vi.fn(async () => undefined)
    const connection = { agent: { request, notify } } as unknown as ClientConnection
    const workflow = new AcpSessionDeletionWorkflow(
      dependencies(registry, connection, { delete: false, close: false })
    )

    await workflow.delete('app-session')

    expect(request).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledWith(acp.methods.agent.session.cancel, {
      sessionId: 'provider-session'
    })
  })

  it('removes detached affinity and local state without publishing an active deletion', async () => {
    const registry = new AcpSessionRegistry()
    publishSession(registry, 'app-session', 'provider-session')
    const attachment = registry.lookup('app-session')?.attachment
    if (!attachment) throw new Error('expected an attached Session')
    registry.detach(attachment, 'connection')
    const deps = dependencies(registry, undefined, { delete: true, close: true })
    const workflow = new AcpSessionDeletionWorkflow(deps)

    await expect(workflow.delete('app-session')).resolves.toMatchObject({
      sessionIds: []
    })

    expect(registry.lookup('app-session')).toBeUndefined()
    expect(deps.permission.cancelForSession).toHaveBeenCalledWith('app-session')
    expect(deps.permission.clearSession).toHaveBeenCalledWith('app-session')
    expect(deps.interactions.supersedeCurrent).toHaveBeenCalledWith('app-session')
    expect(deps.capabilities.revokeSession).toHaveBeenCalledWith('app-session')
    expect(deps.promptContent.resetSession).toHaveBeenCalledWith('app-session')
    expect(deps.releasePromptResourcesForSession).toHaveBeenCalledWith('app-session')
    expect(deps.handoff.clearSession).toHaveBeenCalledWith('app-session')
    expect(deps.contextUsage.deleteSession).toHaveBeenCalledWith('app-session')
    expect(deps.projector.clearSession).toHaveBeenCalledWith('app-session')
    expect(deps.pushEvent).not.toHaveBeenCalled()
    expect(deps.emitState).not.toHaveBeenCalled()
  })

  it('preserves a provider deletion failure without falling through or clearing local ownership', async () => {
    const registry = new AcpSessionRegistry()
    const dispose = vi.fn()
    publishSession(registry, 'app-session', 'provider-session', dispose)
    const providerFailure = new Error('provider delete failed')
    const request = vi.fn(async () => {
      throw providerFailure
    })
    const notify = vi.fn(async () => undefined)
    const connection = { agent: { request, notify } } as unknown as ClientConnection
    const deps = dependencies(registry, connection, { delete: true, close: true })
    const workflow = new AcpSessionDeletionWorkflow(deps)

    await expect(workflow.delete('app-session')).rejects.toBe(providerFailure)

    expect(request).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith(
      acp.methods.agent.session.delete,
      { sessionId: 'provider-session' },
      { cancellationSignal: expect.objectContaining({ aborted: false }) }
    )
    expect(notify).not.toHaveBeenCalled()
    expect(dispose).not.toHaveBeenCalled()
    expect(registry.lookup('app-session')?.attachment?.providerSessionId).toBe('provider-session')
    expect(deps.permission.cancelForSession).toHaveBeenCalledWith('app-session')
    expect(deps.permission.clearSession).not.toHaveBeenCalled()
    expect(deps.capabilities.revokeSession).not.toHaveBeenCalled()
    expect(deps.interactions.supersedeCurrent).not.toHaveBeenCalled()
    expect(deps.promptContent.resetSession).not.toHaveBeenCalled()
    expect(deps.releasePromptResourcesForSession).not.toHaveBeenCalled()
    expect(deps.handoff.clearSession).not.toHaveBeenCalled()
    expect(deps.contextUsage.deleteSession).not.toHaveBeenCalled()
    expect(deps.projector.clearSession).not.toHaveBeenCalled()
    expect(deps.pushEvent).not.toHaveBeenCalled()

    const retry = registry.reserve({
      sessionIds: ['app-session'],
      publishedAppSessionId: 'app-session'
    })
    expect(retry.collision).toBeUndefined()
    retry.reservation?.release()
  })

  it('times out only the provider request and retains every Session on a shared runtime', async () => {
    vi.useFakeTimers()
    try {
      const registry = new AcpSessionRegistry()
      const deletingDispose = vi.fn()
      const siblingDispose = vi.fn()
      publishSession(registry, 'app-deleting', 'provider-deleting', deletingDispose)
      publishSession(registry, 'app-sibling', 'provider-sibling', siblingDispose)
      const request = vi.fn(() => new Promise<never>(() => undefined))
      const connection = {
        agent: { request, notify: vi.fn(async () => undefined) }
      } as unknown as ClientConnection
      const workflow = new AcpSessionDeletionWorkflow(
        dependencies(registry, connection, { delete: true, close: true })
      )

      const deleting = workflow.delete('app-deleting')
      const deletionResult = deleting.then(
        () => 'deleted' as const,
        (error: unknown) => error
      )
      await vi.advanceTimersByTimeAsync(5_000)
      const result = await Promise.race([deletionResult, Promise.resolve('still-pending' as const)])

      expect(result).toMatchObject({
        name: 'AcpProviderSessionDeletionTimeoutError',
        message: 'ACP provider Session deletion timed out.'
      })
      expect(request).toHaveBeenCalledWith(
        acp.methods.agent.session.delete,
        { sessionId: 'provider-deleting' },
        { cancellationSignal: expect.objectContaining({ aborted: true }) }
      )
      expect(registry.lookup('app-deleting')?.attachment?.providerSessionId).toBe(
        'provider-deleting'
      )
      expect(registry.lookup('app-sibling')?.attachment?.providerSessionId).toBe('provider-sibling')
      expect(deletingDispose).not.toHaveBeenCalled()
      expect(siblingDispose).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds the deletion epoch while the operation lease waits behind a barrier', async () => {
    const registry = new AcpSessionRegistry()
    publishSession(registry, 'app-session', 'provider-session')
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const deps = dependencies(registry, undefined, { delete: false, close: false })
    const workflow = new AcpSessionDeletionWorkflow({
      ...deps,
      withOperation: async (work) => {
        await barrier
        return work()
      }
    })

    const deleting = workflow.delete('app-session')
    expect(registry.reserve({ sessionIds: ['app-session'] }).collision?.message).toBe(
      'Primary session id collision with deletion in progress: app-session'
    )

    releaseBarrier()
    await deleting

    const afterDelete = registry.reserve({ sessionIds: ['app-session'] })
    expect(afterDelete.collision).toBeUndefined()
    afterDelete.reservation?.release()
  })

  it('does not let stale deletion cleanup erase a same-ID replacement', async () => {
    const oldDispose = vi.fn()
    const oldSession = {
      sessionId: 'provider-old',
      dispose: oldDispose
    } as unknown as ActiveSession
    const replacementSession = {
      sessionId: 'provider-new',
      dispose: vi.fn()
    } as unknown as ActiveSession
    const entry = (generation: number, session: ActiveSession): AcpSessionRegistryEntry =>
      ({
        appSessionId: 'app-session',
        generation,
        aggregate: {},
        attachment: {
          appSessionId: 'app-session',
          providerSessionId: session.sessionId,
          generation,
          session
        }
      }) as unknown as AcpSessionRegistryEntry
    const original = entry(1, oldSession)
    const replacement = entry(2, replacementSession)
    let current = original
    const removal = { removed: false, wasActive: false, currentSessionId: 'app-session' }
    const finish = vi.fn(() => removal)
    const detach = vi.fn(() => false)
    const fakeRegistry = {
      beginDelete: vi.fn(() => ({ finish })),
      lookup: vi.fn(() => current),
      detach
    } as unknown as AcpSessionRegistry
    const request = vi.fn(async () => {
      current = replacement
      return {}
    })
    const connection = {
      agent: { request, notify: vi.fn(async () => undefined) }
    } as unknown as ClientConnection
    const deps = {
      ...dependencies(fakeRegistry, connection, { delete: true, close: true }),
      getSnapshot: () =>
        ({ sessionId: 'app-session', sessionIds: ['app-session'] }) as AcpStateSnapshot
    }
    const workflow = new AcpSessionDeletionWorkflow(deps)

    await expect(workflow.delete('app-session')).resolves.toMatchObject({
      sessionIds: ['app-session']
    })

    expect(oldDispose).toHaveBeenCalledOnce()
    expect(detach).toHaveBeenCalledWith(original.attachment, 'provider')
    expect(current).toBe(replacement)
    expect(finish).toHaveBeenCalledWith(original)
    expect(deps.permission.cancelForSession).toHaveBeenCalledWith('app-session')
    expect(deps.permission.clearSession).not.toHaveBeenCalled()
    expect(deps.interactions.supersedeCurrent).not.toHaveBeenCalled()
    expect(deps.capabilities.revokeSession).not.toHaveBeenCalled()
    expect(deps.promptContent.resetSession).not.toHaveBeenCalled()
    expect(deps.releasePromptResourcesForSession).not.toHaveBeenCalled()
    expect(deps.handoff.clearSession).not.toHaveBeenCalled()
    expect(deps.contextUsage.deleteSession).not.toHaveBeenCalled()
    expect(deps.projector.clearSession).not.toHaveBeenCalled()
    expect(deps.pushEvent).not.toHaveBeenCalled()
    expect(deps.emitState).not.toHaveBeenCalled()
  })

  it('revokes a confirmed deletion even if local disposal fails and never deletes the thread twice', async () => {
    const registry = new AcpSessionRegistry()
    const disposeFailure = new Error('provider Session disposal failed')
    publishSession(registry, 'app-session', 'provider-session', () => {
      throw disposeFailure
    })
    const request = vi.fn(async () => ({}))
    const connection = {
      agent: { request, notify: vi.fn(async () => undefined) }
    } as unknown as ClientConnection
    const deps = dependencies(registry, connection, { delete: true, close: true })
    const workflow = new AcpSessionDeletionWorkflow(deps)

    await expect(workflow.delete('app-session')).rejects.toBe(disposeFailure)

    expect(request).toHaveBeenCalledOnce()
    expect(registry.lookup('app-session')?.attachment).toBeUndefined()
    expect(deps.permission.cancelForSession).toHaveBeenCalledWith('app-session')
    expect(deps.capabilities.revokeSession).toHaveBeenCalledWith('app-session')
    expect(deps.pushEvent).not.toHaveBeenCalled()
    expect(deps.emitState).toHaveBeenCalledOnce()

    await workflow.delete('app-session')
    expect(request).toHaveBeenCalledOnce()
    expect(registry.lookup('app-session')).toBeUndefined()
  })
})

describe('Session deletion connection ownership', () => {
  it.each(['interaction cancellation', 'provider close'] as const)(
    'preserves local ownership when the connection is superseded during %s',
    async (phase) => {
      const registry = new AcpSessionRegistry()
      const dispose = vi.fn()
      publishSession(registry, 'app-session', 'provider-session', dispose)
      let generation = 1
      const request = vi.fn(async () => {
        generation += 1
        return {}
      })
      const connection = { agent: { request, notify: vi.fn() } } as unknown as ClientConnection
      const deps = dependencies(registry, connection, { delete: false, close: true })
      const workflow = new AcpSessionDeletionWorkflow({
        ...deps,
        currentGeneration: () => generation,
        elicitation: {
          cancelForSession: () => {
            if (phase === 'interaction cancellation') generation += 1
          }
        }
      })
      await expect(workflow.delete('app-session')).rejects.toThrow('connection was superseded')
      expect(dispose).not.toHaveBeenCalled()
      expect(registry.lookup('app-session')?.attachment?.providerSessionId).toBe('provider-session')
      expect(deps.capabilities.revokeSession).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledTimes(phase === 'provider close' ? 1 : 0)
    }
  )
})

describe('captured resume cleanup', () => {
  const harness = (
    close = true
  ): {
    registry: AcpSessionRegistry
    dispose: ReturnType<typeof vi.fn>
    request: ReturnType<typeof vi.fn>
    notify: ReturnType<typeof vi.fn>
    deps: ConstructorParameters<typeof AcpSessionDeletionWorkflow>[0]
    forgetSetupSession: ReturnType<typeof vi.fn>
    workflow: AcpSessionDeletionWorkflow
    cleanup: () => Promise<void>
  } => {
    const registry = new AcpSessionRegistry()
    const dispose = vi.fn()
    publishSession(registry, 'incoming', 'provider-incoming', dispose)
    publishSession(registry, 'sibling', 'provider-sibling')
    const request = vi.fn(async () => ({}))
    const notify = vi.fn(async () => undefined)
    const connection = { agent: { request, notify } } as unknown as ClientConnection
    const deps = dependencies(registry, connection, { delete: true, close })
    const forgetSetupSession = vi.fn(async () => undefined)
    const workflow = new AcpSessionDeletionWorkflow({
      ...deps,
      capabilities: { ...deps.capabilities, forgetSetupSession }
    })
    const cleanup = workflow.captureResumeCleanup('incoming', 'provider-incoming')
    return { registry, dispose, request, notify, deps, forgetSetupSession, workflow, cleanup }
  }

  it.each([true, false])(
    'preserves history, setup and siblings with provider close=%s',
    async (close) => {
      const h = harness(close)
      await Promise.all([h.cleanup(), h.cleanup()])
      await h.cleanup()
      if (close) {
        expect(h.request).toHaveBeenCalledOnce()
        expect(h.request).toHaveBeenCalledWith(
          acp.methods.agent.session.close,
          { sessionId: 'provider-incoming' },
          { cancellationSignal: expect.objectContaining({ aborted: false }) }
        )
        expect(h.notify).not.toHaveBeenCalled()
      } else {
        expect(h.request).not.toHaveBeenCalled()
        expect(h.notify).toHaveBeenCalledOnce()
        expect(h.notify).toHaveBeenCalledWith(acp.methods.agent.session.cancel, {
          sessionId: 'provider-incoming'
        })
      }
      expect(h.forgetSetupSession).not.toHaveBeenCalled()
      expect(h.dispose).toHaveBeenCalledOnce()
      expect(h.registry.lookup('incoming')?.attachment).toBeUndefined()
      expect(h.registry.lookup('incoming')).toBeDefined()
      expect(h.registry.lookup('sibling')?.attachment?.providerSessionId).toBe('provider-sibling')
      expect(h.deps.capabilities.revokeSession).toHaveBeenCalledExactlyOnceWith('incoming')
    }
  )

  it('retains the exact attachment after provider close failure and retries cleanup', async () => {
    const h = harness()
    const original = h.registry.lookup('incoming')?.attachment
    h.request.mockRejectedValueOnce(new Error('close failed'))
    await expect(h.cleanup()).rejects.toThrow('close failed')
    expect(h.registry.lookup('incoming')?.attachment).toBe(original)
    expect(h.dispose).not.toHaveBeenCalled()
    expect(h.deps.capabilities.revokeSession).not.toHaveBeenCalled()
    await h.cleanup()
    expect(h.request).toHaveBeenCalledTimes(2)
    expect(h.dispose).toHaveBeenCalledOnce()
    expect(h.registry.lookup('incoming')?.attachment).toBeUndefined()
    expect(h.forgetSetupSession).not.toHaveBeenCalled()
  })

  it.each(['before cleanup', 'during close'] as const)(
    'preserves a successor installed %s',
    async (timing) => {
      const h = harness()
      let release!: () => void
      const closed = new Promise<void>((resolve) => {
        release = resolve
      })
      h.request.mockImplementationOnce(async () => {
        await closed
        return {}
      })
      const replace = (): void => {
        const original = h.registry.lookup('incoming')!.attachment!
        h.registry.detach(original, 'connection')
        publishSession(h.registry, 'incoming', 'successor-provider')
      }
      if (timing === 'before cleanup') replace()
      const cleaned = h.cleanup()
      if (timing === 'during close') {
        await vi.waitFor(() => expect(h.request).toHaveBeenCalledOnce())
        replace()
      }
      release()
      await cleaned
      expect(h.registry.lookup('incoming')?.attachment?.providerSessionId).toBe(
        'successor-provider'
      )
      expect(h.deps.capabilities.revokeSession).not.toHaveBeenCalled()
      expect(h.forgetSetupSession).not.toHaveBeenCalled()
      if (timing === 'before cleanup') expect(h.request).not.toHaveBeenCalled()
    }
  )

  it('does not capture an attachment with a different provider identity', async () => {
    const h = harness()
    await h.workflow.captureResumeCleanup('incoming', 'different-provider')()
    expect(h.request).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.registry.lookup('incoming')?.attachment?.providerSessionId).toBe('provider-incoming')
  })
})
