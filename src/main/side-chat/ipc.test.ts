import { beforeEach, describe, expect, it, vi } from 'vitest'

import { registerSideChatIpcHandlers as installSideChatIpc } from './ipc'
import { createSideChatCommandOwner, type SideChatCommandDependencies } from './command-owner'
import type { SideChatRuntimeOwner } from './runtime-owner'

const registerSideChatIpcHandlers = (
  runtime: SideChatRuntimeOwner,
  dependencies: SideChatCommandDependencies
): void => {
  installSideChatIpc(createSideChatCommandOwner(runtime, dependencies))
}

const handlers = new Map<string, (event: unknown, payload: never) => unknown>()

vi.mock('../ipc-handler-registry', () => ({
  ipcMainHandle: (channel: string, handler: (event: unknown, payload: never) => unknown) =>
    handlers.set(channel, handler)
}))

describe('Side chat IPC', () => {
  beforeEach(() => handlers.clear())

  it('lists every live or dormant Side chat for renderer hydration', async () => {
    const snapshot = { revision: 2, chats: [{ parentSessionId: 'main-1' }] }
    const runtime = { list: vi.fn(() => snapshot) }
    registerSideChatIpcHandlers(runtime as never, {} as never)

    expect(handlers.get('side-chat:list')?.(undefined, undefined as never)).toBe(snapshot)
  })

  it.each([undefined, { kind: 'all' }, { kind: 'before-message', messageId: 'user-1' }] as const)(
    'loads durable main history without a live parent runtime with pending replay %j',
    async (pendingHistoryReplay) => {
      const runtime = {
        start: vi.fn(async (request) => ({ sideSessionId: 'side-1', ...request })),
        send: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn(),
        closeActiveForParent: vi.fn(),
        closeForParent: vi.fn()
      }
      const dependencies = {
        loadParentSession: vi.fn(async () => ({
          pendingHistoryReplay,
          messages: [
            { role: 'user', content: 'Plot cosine.', status: 'complete' },
            { role: 'assistant', content: 'Done.', status: 'complete' }
          ]
        })),
        hasLiveParentSession: vi.fn(() => false),
        withParentAvailable: vi.fn(async (_sessionId, operation) => operation())
      }
      registerSideChatIpcHandlers(runtime as never, dependencies as never)

      await handlers.get('side-chat:start')?.(undefined, {
        parentSessionId: 'main-1',
        projectId: 'project-1',
        text: 'What context do you have?'
      } as never)

      expect(runtime.start).toHaveBeenCalledWith({
        sideSessionId: expect.stringMatching(/^side-chat-/),
        parentSessionId: 'main-1',
        projectId: 'project-1',
        text: 'What context do you have?',
        historyPreamble: expect.any(Function)
      })
      expect(runtime.start.mock.calls[0][0].historyPreamble(12_000)).toContain('Plot cosine.')
    }
  )

  it.each([undefined, { providerId: 'chosen-provider', model: 'chosen-model' }])(
    'inherits the parent model unless the conversation supplies its own selection: %j',
    async (modelSelection) => {
      const parentSelection = {
        providerId: 'parent-provider',
        model: 'parent-model',
        reasoningEffort: 'high'
      }
      const runtime = { start: vi.fn(async () => ({ sideSessionId: 'side-chat-model' })) }
      registerSideChatIpcHandlers(
        runtime as never,
        {
          loadParentSession: vi.fn(async () => ({
            messages: [],
            agentConfiguration: { ...parentSelection, reasoningEffort: 'high' }
          })),
          hasLiveParentSession: vi.fn(() => true),
          withParentAvailable: vi.fn(async (_id, operation) => operation())
        } as never
      )
      await handlers.get('side-chat:start')?.(undefined, {
        parentSessionId: 'main',
        projectId: 'project',
        text: 'Hello',
        ...(modelSelection ? { modelSelection } : {})
      } as never)
      expect(runtime.start).toHaveBeenCalledWith(
        expect.objectContaining({ modelSelection: modelSelection ?? parentSelection })
      )
    }
  )

  it('rejects an unavailable parent and does not start a temporary runtime', async () => {
    const runtime = {
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      closeActiveForParent: vi.fn(),
      closeForParent: vi.fn()
    }
    registerSideChatIpcHandlers(runtime as never, {
      loadParentSession: vi.fn(async () => undefined),
      hasLiveParentSession: vi.fn(() => false),
      withParentAvailable: vi.fn(async (_sessionId, operation) => operation())
    })

    await expect(
      handlers.get('side-chat:start')?.(undefined, {
        parentSessionId: 'missing',
        projectId: 'project-1',
        text: 'Hello'
      } as never)
    ).rejects.toThrow('parent Session is unavailable')
    expect(runtime.start).not.toHaveBeenCalled()
  })

  it('forwards follow-up, cancel, and close commands to the active owner', async () => {
    const runtime = {
      start: vi.fn(),
      send: vi.fn(),
      parentFor: vi.fn(() => ({ parentSessionId: 'main-1', projectId: 'project-1' })),
      cancel: vi.fn(),
      close: vi.fn(),
      closeActiveForParent: vi.fn(),
      closeForParent: vi.fn()
    }
    registerSideChatIpcHandlers(
      runtime as never,
      {
        loadParentSession: vi.fn(async () => ({
          messages: [
            { role: 'user', content: 'Please update the result.', status: 'complete' },
            { role: 'assistant', content: 'Latest Main output.', status: 'complete' }
          ]
        })),
        hasLiveParentSession: vi.fn(() => false),
        withParentAvailable: vi.fn(async (_sessionId, operation) => operation())
      } as never
    )

    await handlers.get('side-chat:send')?.(undefined, {
      sideSessionId: 'side-1',
      text: 'Follow up'
    } as never)
    await handlers.get('side-chat:cancel')?.(undefined, { sideSessionId: 'side-1' } as never)
    await handlers.get('side-chat:close')?.(undefined, { sideSessionId: 'side-1' } as never)

    expect(runtime.send).toHaveBeenCalledWith(
      {
        sideSessionId: 'side-1',
        text: 'Follow up',
        historyPreamble: expect.any(Function)
      },
      expect.any(AbortController)
    )
    expect(runtime.send.mock.calls[0][0].historyPreamble(12_000)).toContain('Latest Main output.')
    expect(runtime.cancel).toHaveBeenCalledWith({ sideSessionId: 'side-1' })
    expect(runtime.close).toHaveBeenCalledWith({ sideSessionId: 'side-1' })
  })

  it('revalidates the parent before a restored follow-up can activate ACP', async () => {
    const runtime = {
      parentFor: vi.fn(() => ({ parentSessionId: 'main-1', projectId: 'project-1' })),
      send: vi.fn()
    }
    registerSideChatIpcHandlers(
      runtime as never,
      {
        loadParentSession: vi.fn(),
        hasLiveParentSession: vi.fn(),
        withParentAvailable: vi.fn(async () => {
          throw new Error('Session is archived.')
        })
      } as never
    )

    await expect(
      handlers.get('side-chat:send')?.(undefined, {
        sideSessionId: 'side-1',
        text: 'Do not resume'
      } as never)
    ).rejects.toThrow('archived')
    expect(runtime.send).not.toHaveBeenCalled()
  })

  it('releases parent availability after dispatch without waiting for the Side Chat turn', async () => {
    let finishSend!: () => void
    const send = new Promise<void>((resolve) => {
      finishSend = resolve
    })
    let gateReleased = false
    const runtime = {
      parentFor: vi.fn(() => ({ parentSessionId: 'main-1', projectId: 'project-1' })),
      send: vi.fn(() => send)
    }
    const withParentAvailable = vi.fn(async (_sessionId, operation) => {
      const result = await operation()
      gateReleased = true
      return result
    })
    registerSideChatIpcHandlers(
      runtime as never,
      {
        loadParentSession: vi.fn(async () => ({ messages: [] })),
        hasLiveParentSession: vi.fn(() => false),
        withParentAvailable
      } as never
    )

    const followUp = handlers.get('side-chat:send')?.(undefined, {
      sideSessionId: 'side-1',
      text: 'Resume slowly'
    } as never) as Promise<void>
    await vi.waitFor(() => expect(runtime.send).toHaveBeenCalledOnce())
    expect(withParentAvailable).toHaveBeenCalledWith('main-1', expect.any(Function))
    await vi.waitFor(() => expect(gateReleased).toBe(true))

    finishSend()
    await followUp
  })

  it('does not start a temporary runtime when the panel closes during parent preflight', async () => {
    let finishPreflight!: () => void
    const preflight = new Promise<void>((resolve) => {
      finishPreflight = resolve
    })
    const runtime = {
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      closeActiveForParent: vi.fn(),
      closeForParent: vi.fn()
    }
    registerSideChatIpcHandlers(runtime as never, {
      loadParentSession: vi.fn(async () => undefined),
      hasLiveParentSession: vi.fn(() => true),
      withParentAvailable: vi.fn(async (_sessionId, operation) => {
        await preflight
        return operation()
      })
    })

    const start = handlers.get('side-chat:start')?.(undefined, {
      parentSessionId: 'main-1',
      projectId: 'project-1',
      text: 'Hello'
    } as never) as Promise<unknown>
    await handlers.get('side-chat:close')?.(undefined, {
      parentSessionId: 'main-1'
    } as never)
    finishPreflight()

    await expect(start).rejects.toThrow('closed before startup completed')
    expect(runtime.start).not.toHaveBeenCalled()
    expect(runtime.closeForParent).toHaveBeenCalledWith('main-1')
  })

  it('drops parent relay state when a workspace-scope close is requested', async () => {
    const runtime = {
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      closeActiveForParent: vi.fn(),
      closeForParent: vi.fn()
    }
    registerSideChatIpcHandlers(runtime as never, {} as never)

    await handlers.get('side-chat:close')?.(undefined, {
      parentSessionId: 'main-1'
    } as never)

    expect(runtime.closeForParent).toHaveBeenCalledWith('main-1')
    expect(runtime.closeActiveForParent).not.toHaveBeenCalled()
  })
})

it('cancels a follow-up while the latest parent snapshot is still loading', async () => {
  let loaded!: () => void
  const loading = new Promise<void>((resolve) => {
    loaded = resolve
  })
  const runtime = {
    parentFor: () => ({ parentSessionId: 'main-1', projectId: 'project-1' }),
    send: vi.fn(),
    cancel: vi.fn()
  }
  registerSideChatIpcHandlers(runtime as never, {
    loadParentSession: vi.fn(async () => {
      await loading
      return undefined
    }),
    hasLiveParentSession: () => true,
    withParentAvailable: async (_sessionId, operation) => operation()
  })
  const sending = (
    handlers.get('side-chat:send')!(undefined, {
      sideSessionId: 'side-1',
      text: 'Cancel this'
    } as never) as Promise<unknown>
  ).catch((error: unknown) => error)
  await handlers.get('side-chat:cancel')!(undefined, { sideSessionId: 'side-1' } as never)
  loaded()
  await sending
  expect(runtime.send).not.toHaveBeenCalled()
})

it('uses the selected Main branch when refreshing a follow-up snapshot', async () => {
  const {
    createLinearConversationGraph,
    forkEditedConversationMessage,
    synchronizeActiveConversationMessages
  } = await import('../../shared/conversation-graph')
  const { materializeSessionConversationGraph } = await import('../../shared/session-persistence')
  const message = (
    id: string
  ): import('../../shared/session-persistence').PersistedChatMessage => ({
    id,
    role: 'user' as const,
    content: id,
    status: 'complete' as const,
    eventIds: [],
    createdAt: 1,
    updatedAt: 1
  })
  const old = message('INACTIVE_BRANCH_RESULT')
  const latest = message('SELECTED_BRANCH_RESULT')
  const original = createLinearConversationGraph({
    sessionId: 'main-1',
    messages: [old],
    createdAt: 1,
    updatedAt: 1
  })
  const selected = synchronizeActiveConversationMessages(
    forkEditedConversationMessage(original, old.id, 'selected-branch', 2),
    [latest],
    2
  )
  const parent = materializeSessionConversationGraph({
    id: 'main-1',
    projectId: 'project-1',
    title: 'Main',
    cwd: '.',
    status: 'idle',
    messages: [latest],
    conversationGraph: selected,
    createdAt: 1,
    updatedAt: 2
  })
  expect(parent.conversationGraph.messages.map((entry) => entry.id)).toContain(old.id)
  const runtime = {
    parentFor: () => ({ parentSessionId: 'main-1', projectId: 'project-1' }),
    send: vi.fn()
  }
  registerSideChatIpcHandlers(runtime as never, {
    loadParentSession: async () => parent,
    hasLiveParentSession: () => true,
    withParentAvailable: async (_sessionId, operation) => operation()
  })
  await handlers.get('side-chat:send')!(undefined, {
    sideSessionId: 'side-1',
    text: 'Explain Main'
  } as never)
  const prompt = runtime.send.mock.lastCall?.[0].historyPreamble(12_000)
  expect(prompt).toContain('SELECTED_BRANCH_RESULT')
  expect(prompt).not.toContain('INACTIVE_BRANCH_RESULT')
})

it.each(['start', 'send'] as const)(
  'rejects a stale branch snapshot before Side chat %s dispatch',
  async (operation) => {
    const runtime = {
      start: vi.fn(),
      send: vi.fn(),
      parentFor: () => ({ parentSessionId: 'main', projectId: 'project' })
    }
    const { createLinearConversationGraph } = await import('../../shared/conversation-graph')
    const { sideChatParentBranch } = await import('../../shared/side-chat')
    const parent = {
      id: 'main',
      projectId: 'project',
      messages: [],
      conversationGraph: createLinearConversationGraph({
        sessionId: 'main',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      })
    }
    const savedBranch = sideChatParentBranch(parent.conversationGraph)!
    registerSideChatIpcHandlers(
      runtime as never,
      {
        loadParentSession: async () => parent,
        hasLiveParentSession: () => true,
        withParentAvailable: async (_id: string, run: () => Promise<unknown>) => run()
      } as never
    )
    const request = {
      sideSessionId: 'side-test',
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Discuss',
      expectedParentBranch: { ...savedBranch, branchId: 'unsaved-branch' }
    }
    await expect(
      handlers.get(`side-chat:${operation}`)!(undefined, request as never)
    ).rejects.toThrow('branch has not been saved')
    expect(runtime.start).not.toHaveBeenCalled()
    expect(runtime.send).not.toHaveBeenCalled()
    request.expectedParentBranch = { ...savedBranch, frameId: 'unsaved-frame' }
    await expect(
      handlers.get(`side-chat:${operation}`)!(undefined, request as never)
    ).rejects.toThrow('branch has not been saved')
    expect(runtime[operation]).not.toHaveBeenCalled()
    request.expectedParentBranch = savedBranch
    await handlers.get(`side-chat:${operation}`)!(undefined, request as never)
    expect(runtime[operation]).toHaveBeenCalledOnce()
  }
)
