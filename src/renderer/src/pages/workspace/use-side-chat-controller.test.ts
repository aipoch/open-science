// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot as createReactRoot } from 'react-dom/client'
const roots = new Set<ReturnType<typeof createReactRoot>>()
const createRoot: typeof createReactRoot = (...args) => {
  const root = createReactRoot(...args)
  roots.add(root)
  const unmount = root.unmount.bind(root)
  root.unmount = () => {
    roots.delete(root)
    unmount()
  }
  return root
}
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore, createInitialProjectState } from '@/stores/project-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useSessionStore } from '@/stores/session-store'
import {
  SideChatProvider,
  useSideChatController,
  useSideChatTransfers
} from './use-side-chat-controller'

const sideChatCloseDismissedKey = 'open-science:side-chat-close-confirmation-dismissed'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const deferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

const originalApi = window.api
const sideChatParent = (
  id: string,
  projectId = 'project-1'
): import('@/stores/session-store').ChatSession => ({
  id,
  projectId,
  title: id,
  cwd: '/workspace',
  status: 'idle' as const,
  createdAt: 1,
  updatedAt: 1,
  messages: [
    {
      id: 'user',
      role: 'user' as const,
      content: 'Main question',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
  ]
})
beforeEach(() => {
  window.localStorage.removeItem(sideChatCloseDismissedKey)
  useSessionStore.setState({
    sessions: [
      ...[
        'main-1',
        'main-scope',
        'main-other',
        'main-closing',
        'main-retry',
        'main-a',
        'main-b',
        'main-closed',
        'main-transient'
      ].map((id) => sideChatParent(id)),
      sideChatParent('saved-parent', 'saved-project'),
      sideChatParent('empty-parent', 'empty-project')
    ]
  })
})

afterEach(() => {
  act(() => {
    for (const root of roots) root.unmount()
  })
  window.localStorage.removeItem(sideChatCloseDismissedKey)
  window.api = originalApi
})

describe('Side chat renderer controller', () => {
  it('ignores an initial snapshot read before the user closed a streamed chat', async () => {
    const initial =
      Promise.withResolvers<import('../../../../shared/side-chat').SideChatSnapshotList>()
    let listener: ((event: never) => void) | undefined
    window.api = {
      sideChat: {
        list: vi.fn(() => initial.promise),
        close: vi.fn(async () => undefined),
        onEvent: vi.fn((callback) => {
          listener = callback as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    let chat!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' }, 'side-1')
      return null
    }
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
    act(() =>
      listener?.({
        revision: 1,
        parentSessionId: 'main-1',
        projectId: 'project-1',
        sideSessionId: 'side-1',
        event: { kind: 'message', role: 'assistant', text: 'Live answer' }
      } as never)
    )
    expect(chat.view).toBeDefined()
    act(() => chat.close())
    await act(async () => {
      initial.resolve({
        revision: 1,
        chats: [
          {
            revision: 1,
            parentSessionId: 'main-1',
            projectId: 'project-1',
            sideSessionId: 'side-1',
            entries: [],
            running: false
          }
        ]
      })
      await initial.promise
    })
    expect(chat.view).toBeUndefined()
    act(() => root.unmount())
  })

  it('keeps a user-closed tab closed after cleanup fails, late events, and target refresh', async () => {
    const { usePreviewWorkbenchStore, createInitialPreviewWorkbenchState, sideChatTabId } =
      await import('@/stores/preview-workbench-store')
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    const cleanup = Promise.withResolvers<void>()
    let listener: ((event: never) => void) | undefined
    const snapshot = {
      revision: 1,
      chats: [
        {
          revision: 1,
          parentSessionId: 'main-1',
          projectId: 'project-1',
          sideSessionId: 'side-1',
          entries: [],
          running: false
        }
      ]
    }
    window.api = {
      sideChat: {
        list: vi.fn(async () => snapshot),
        close: vi.fn(() => cleanup.promise),
        onEvent: vi.fn((callback) => {
          listener = callback as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    let chat!: ReturnType<typeof useSideChatController>
    let transfers!: ReturnType<typeof useSideChatTransfers>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' }, 'side-1')
      transfers = useSideChatTransfers()
      return null
    }
    try {
      await act(async () =>
        root.render(createElement(SideChatProvider, null, createElement(Harness)))
      )
      expect(chat.view).toBeDefined()
      act(() => chat.close())
      expect(chat.view).toBeUndefined()
      expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).not.toContain(
        sideChatTabId('side-1')
      )
      await act(async () => {
        cleanup.reject(new Error('Side chat process tree was not reaped.'))
        await cleanup.promise.catch(() => undefined)
      })
      expect(chat.view).toBeUndefined()
      await act(async () => {
        listener?.({
          revision: 2,
          parentSessionId: 'main-1',
          projectId: 'project-1',
          sideSessionId: 'side-1',
          event: { kind: 'error', text: 'Internal cleanup diagnostics' }
        } as never)
        // Annotation destinations refresh from the runtime's last snapshot.
        await transfers.refresh()
      })
      expect(chat.view).toBeUndefined()
      expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).not.toContain(
        sideChatTabId('side-1')
      )
    } finally {
      act(() => root.unmount())
      usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    }
  })

  it('keeps application children mounted when the first Side chat opens and the last closes', () => {
    const container = document.createElement('div')
    const root = createRoot(container)
    let chat!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
      return null
    }

    act(() =>
      root.render(
        createElement(
          SideChatProvider,
          null,
          createElement('input', { key: 'application', 'aria-label': 'Application state' }),
          createElement(Harness, { key: 'controller' })
        )
      )
    )
    const application = container.querySelector('[aria-label="Application state"]')
    expect(application).not.toBeNull()

    act(() => chat.createDraft!())
    expect(container.querySelector('[aria-label="Application state"]')).toBe(application)

    act(() => chat.close())
    expect(container.querySelector('[aria-label="Application state"]')).toBe(application)
  })

  it('opens immediately, merges streamed chunks, and reuses one admitted Session', async () => {
    const started = deferred<{ sideSessionId: string; frameworkId: 'claude-code' }>()
    let eventListener: ((event: never) => void) | undefined
    const start = vi.fn(() => started.promise)
    const send = vi.fn(async () => undefined)
    const close = vi.fn(async () => undefined)
    window.api = {
      sideChat: {
        start,
        send,
        cancel: vi.fn(async () => undefined),
        close,
        onEvent: vi.fn((listener) => {
          eventListener = listener as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']

    const container = document.createElement('div')
    const root = createRoot(container)
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    const Harness = (): null => {
      result.current = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
      return null
    }
    act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))

    let admitted!: Promise<boolean>
    act(() => {
      admitted = result.current.start('Initial question')
    })
    expect(result.current.view?.entries[0]).toMatchObject({
      role: 'user',
      text: 'Initial question'
    })
    const initialLiveTurnUserEntryId = result.current.view?.entries[0]?.id
    expect(result.current.view?.liveTurnUserEntryId).toBe(initialLiveTurnUserEntryId)

    const sideId = result.current.view!.sideSessionId!
    act(() => {
      eventListener?.({
        parentSessionId: 'main-1',
        sideSessionId: sideId,
        event: {
          id: 'event-1',
          timestamp: 1,
          kind: 'message',
          level: 'info',
          sessionId: sideId,
          messageId: 'assistant-1',
          role: 'assistant',
          text: 'Hello '
        }
      } as never)
      eventListener?.({
        parentSessionId: 'main-1',
        sideSessionId: sideId,
        event: {
          id: 'event-2',
          timestamp: 2,
          kind: 'message',
          level: 'info',
          sessionId: sideId,
          messageId: 'assistant-1',
          role: 'assistant',
          text: 'there'
        }
      } as never)
    })
    expect(result.current.view?.entries[1]).toMatchObject({ text: 'Hello there' })

    await act(async () => {
      started.resolve({ sideSessionId: sideId, frameworkId: 'claude-code' })
      await admitted
    })
    await act(async () => {
      expect(await result.current.send('Follow up')).toBe(false)
      eventListener?.({
        parentSessionId: 'main-1',
        sideSessionId: sideId,
        event: { id: 'stop-1', timestamp: 3, kind: 'stop', level: 'info' }
      } as never)
      expect(await result.current.send('Follow up')).toBe(true)
    })
    expect(send).toHaveBeenCalledWith({ sideSessionId: sideId, text: 'Follow up' })
    const followUpEntry = result.current.view?.entries.findLast(
      (entry) => entry.kind === 'message' && entry.role === 'user'
    )
    expect(result.current.view?.liveTurnUserEntryId).toBe(followUpEntry?.id)
    expect(result.current.view?.liveTurnUserEntryId).not.toBe(initialLiveTurnUserEntryId)

    act(() => result.current.close())
    expect(close).toHaveBeenCalledWith({ sideSessionId: sideId })
    act(() => root.unmount())
    expect(close).toHaveBeenCalledOnce()
  })

  it('retains independent Side chats across Session navigation and app routes', async () => {
    const close = vi.fn(async () => undefined)
    const send = vi.fn(async () => undefined)
    let eventListener: ((event: never) => void) | undefined
    let startNumber = 0
    window.api = {
      sideChat: {
        start: vi.fn(async () => ({
          sideSessionId: `side-scope-${++startNumber}`,
          frameworkId: 'claude-code' as const
        })),
        send,
        cancel: vi.fn(async () => undefined),
        close,
        onEvent: vi.fn((listener) => {
          eventListener = listener as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']
    const container = document.createElement('div')
    const root = createRoot(container)
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    let parent = { sessionId: 'main-scope', projectId: 'project-1' }
    const Harness = (): null => {
      result.current = useSideChatController(parent)
      return null
    }
    const render = (): void =>
      act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
    render()
    await act(async () => {
      expect(await result.current.start('Hello')).toBe(true)
    })
    expect(result.current.view?.sideSessionId).toBe('side-scope-1')
    act(() => {
      result.current.setDraft('Unsent follow up')
      result.current.setAnnotations?.([
        {
          id: 'draft-annotation',
          kind: 'text',
          target: 'agent',
          quote: 'Keep this quote',
          source: { kind: 'agent-message', sessionId: 'main-scope', messageId: 'message-1' }
        }
      ])
    })

    parent = { sessionId: 'main-other', projectId: 'project-1' }
    render()
    expect(result.current.view).toBeUndefined()
    expect(result.current.unavailableReason).toBeUndefined()
    await act(async () => expect(await result.current.start('Another')).toBe(true))
    expect(result.current.view?.sideSessionId).toBe('side-scope-2')
    expect(result.current.view?.annotations ?? []).toEqual([])
    expect(close).not.toHaveBeenCalled()
    act(() => {
      eventListener?.({
        parentSessionId: 'main-scope',
        sideSessionId: 'side-scope-1',
        event: { id: 'stop-scope', timestamp: 2, kind: 'stop', level: 'info' }
      } as never)
    })

    parent = { sessionId: 'main-scope', projectId: 'project-1' }
    render()
    expect(result.current.view?.entries[0]).toMatchObject({ text: 'Hello' })
    expect(result.current.view?.draft).toBe('Unsent follow up')
    expect(result.current.view?.annotations).toEqual([
      expect.objectContaining({ id: 'draft-annotation', quote: 'Keep this quote' })
    ])
    await act(async () => expect(await result.current.send('Continue')).toBe(true))
    expect(send).toHaveBeenCalledWith({ sideSessionId: 'side-scope-1', text: 'Continue' })

    parent = { sessionId: 'main-other', projectId: 'project-1' }
    render()
    expect(result.current.view?.entries[0]).toMatchObject({ text: 'Another' })

    act(() => root.unmount())
    expect(close).not.toHaveBeenCalled()
  })

  it('allows a sibling Side chat while a previous chat closes', async () => {
    const closed = deferred<void>()
    const start = vi.fn(async ({ parentSessionId }: { parentSessionId: string }) => ({
      sideSessionId: `side-${parentSessionId}-${start.mock.calls.length}`,
      frameworkId: 'claude-code' as const
    }))
    window.api = {
      sideChat: {
        start,
        send: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(() => closed.promise),
        onEvent: vi.fn(() => () => undefined),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']

    const root = createRoot(document.createElement('div'))
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    let parent = { sessionId: 'main-closing', projectId: 'project-1' }
    const Harness = (): null => {
      result.current = useSideChatController(parent)
      return null
    }
    const render = (): void =>
      act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))

    render()
    await act(async () => expect(await result.current.start('First')).toBe(true))
    act(() => result.current.close())
    expect(result.current.view).toBeUndefined()
    expect(result.current.unavailableReason).toBeUndefined()
    await act(async () => expect(await result.current.start('Sibling')).toBe(true))
    expect(start).toHaveBeenCalledTimes(2)

    parent = { sessionId: 'main-other', projectId: 'project-1' }
    render()
    expect(result.current.unavailableReason).toBeUndefined()
    await act(async () => expect(await result.current.start('Other')).toBe(true))

    parent = { sessionId: 'main-closing', projectId: 'project-1' }
    render()
    expect(result.current.unavailableReason).toBeUndefined()
    await act(async () => {
      closed.resolve()
      await closed.promise
    })
    expect(result.current.unavailableReason).toBeUndefined()
    await act(async () => expect(await result.current.start('Fresh')).toBe(true))
    expect(start).toHaveBeenCalledTimes(4)
    act(() => root.unmount())
  })

  it('keeps the panel closed when durable cleanup fails', async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('Session file is busy'))
      .mockResolvedValueOnce(undefined)
    window.api = {
      sideChat: {
        start: vi.fn(async () => ({
          sideSessionId: 'side-close-retry',
          frameworkId: 'claude-code' as const
        })),
        send: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close,
        onEvent: vi.fn(() => () => undefined),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']

    const root = createRoot(document.createElement('div'))
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    const Harness = (): null => {
      result.current = useSideChatController({ sessionId: 'main-retry', projectId: 'project-1' })
      return null
    }
    act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
    await act(async () => expect(await result.current.start('Hello')).toBe(true))

    await act(async () => {
      result.current.close()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(close).toHaveBeenCalledOnce()
    expect(result.current.view).toBeUndefined()
    act(() => root.unmount())
  })

  it('retries hydration once when the initial Side chat list fails', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary IPC failure'))
      .mockResolvedValueOnce({ revision: 0, chats: [] })
    const start = vi.fn(async () => ({
      sideSessionId: 'side-after-retry',
      frameworkId: 'claude-code' as const
    }))
    window.api = {
      sideChat: {
        list,
        start,
        send: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        onEvent: vi.fn(() => () => undefined),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']

    const root = createRoot(document.createElement('div'))
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    const Harness = (): null => {
      result.current = useSideChatController({ sessionId: 'main-retry', projectId: 'project-1' })
      return null
    }

    await act(async () => {
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(list).toHaveBeenCalledTimes(2)
    expect(result.current.unavailableReason).toBeUndefined()
    await act(async () => expect(await result.current.start('Recovered')).toBe(true))
    expect(start).toHaveBeenCalledWith({
      sideSessionId: expect.stringMatching(/^side-chat-/),
      parentSessionId: 'main-retry',
      projectId: 'project-1',
      text: 'Recovered'
    })
    act(() => root.unmount())
  })

  it('exposes a user retry after automatic hydration attempts fail', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary IPC failure'))
      .mockRejectedValueOnce(new Error('IPC still unavailable'))
      .mockResolvedValueOnce({ revision: 0, chats: [] })
    window.api = {
      sideChat: {
        list,
        start: vi.fn(),
        send: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        onEvent: vi.fn(() => () => undefined),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']

    const root = createRoot(document.createElement('div'))
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    const Harness = (): null => {
      result.current = useSideChatController({ sessionId: 'main-retry', projectId: 'project-1' })
      return null
    }

    await act(async () => {
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(list).toHaveBeenCalledTimes(2)
    expect(result.current.unavailableReason).toContain('Could not restore Side chats')
    const retryHydration = result.current.retryHydration
    expect(retryHydration).toBeTypeOf('function')

    await act(async () => {
      retryHydration?.()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(list).toHaveBeenCalledTimes(3)
    expect(result.current.unavailableReason).toBeUndefined()
    act(() => root.unmount())
  })

  it('hydrates every live Side chat and routes background events by parent Session', async () => {
    let eventListener: ((event: never) => void) | undefined
    const list = vi.fn(async () => ({
      revision: 4,
      chats: [
        {
          revision: 3,
          parentSessionId: 'main-a',
          projectId: 'project-1',
          sideSessionId: 'side-a',
          entries: [{ id: 'user-a', kind: 'message' as const, role: 'user' as const, text: 'A' }],
          running: true
        },
        {
          revision: 4,
          parentSessionId: 'main-b',
          projectId: 'project-1',
          sideSessionId: 'side-b',
          entries: [{ id: 'user-b', kind: 'message' as const, role: 'user' as const, text: 'B' }],
          running: false
        }
      ]
    }))
    window.api = {
      sideChat: {
        list,
        start: vi.fn(),
        send: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        onEvent: vi.fn((listener) => {
          eventListener = listener as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']

    const root = createRoot(document.createElement('div'))
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    let parent = { sessionId: 'main-b', projectId: 'project-1' }
    const Harness = (): null => {
      result.current = useSideChatController(parent)
      return null
    }
    const render = async (): Promise<void> => {
      await act(async () => {
        root.render(createElement(SideChatProvider, null, createElement(Harness)))
        await Promise.resolve()
      })
    }

    await render()
    expect(list).toHaveBeenCalledOnce()
    expect(result.current.view?.entries[0]).toMatchObject({ text: 'B' })
    expect(result.current.view?.liveTurnUserEntryId).toBeUndefined()

    act(() => {
      eventListener?.({
        revision: 5,
        parentSessionId: 'main-a',
        projectId: 'project-1',
        sideSessionId: 'side-a',
        event: {
          id: 'assistant-a',
          timestamp: 2,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          text: 'A answer'
        }
      } as never)
    })
    expect(result.current.view?.entries).toHaveLength(1)

    parent = { sessionId: 'main-a', projectId: 'project-1' }
    await render()
    expect(result.current.view?.entries).toEqual([
      expect.objectContaining({ text: 'A' }),
      expect.objectContaining({ text: 'A answer' })
    ])
    expect(result.current.view?.liveTurnUserEntryId).toBe('user-a')
    act(() => root.unmount())
  })

  it('keeps the durable projection retryable when the provider connection closes', async () => {
    let eventListener: ((event: never) => void) | undefined
    window.api = {
      sideChat: {
        start: vi.fn(async () => ({
          sideSessionId: 'side-closed',
          frameworkId: 'claude-code' as const
        })),
        send: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        onEvent: vi.fn((listener) => {
          eventListener = listener as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    const result = {
      current: undefined as unknown as ReturnType<typeof useSideChatController>
    }
    const Harness = (): null => {
      result.current = useSideChatController({ sessionId: 'main-closed', projectId: 'project-1' })
      return null
    }
    act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
    await act(async () => expect(await result.current.start('Hello')).toBe(true))

    act(() => {
      eventListener?.({
        parentSessionId: 'main-closed',
        sideSessionId: 'side-closed',
        event: { kind: 'closed', reason: 'connection-error' }
      } as never)
    })

    expect(result.current.view).toMatchObject({
      sideSessionId: 'side-closed',
      running: false,
      error: expect.stringContaining('reconnect')
    })
    await act(async () => expect(await result.current.send('Retry')).toBe(true))
    act(() => root.unmount())
  })
})

it('shows only one user message after a rejected follow-up is retried', async () => {
  const snapshot = {
    revision: 1,
    chats: [
      {
        revision: 1,
        parentSessionId: 'main-1',
        projectId: 'project-1',
        sideSessionId: 'side-1',
        entries: [],
        running: false
      }
    ]
  }
  const send = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('Session file is busy'))
  window.api = {
    sideChat: {
      list: vi.fn(async () => snapshot),
      send,
      onEvent: vi.fn(() => () => undefined),
      onRelayDelivered: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const root = createRoot(document.createElement('div'))
  let controller!: ReturnType<typeof useSideChatController>
  const Harness = (): null => {
    controller = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
    return null
  }
  try {
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
    await act(async () => expect(await controller.send('Retry this exact question')).toBe(false))
    await act(async () => expect(await controller.send('Retry this exact question')).toBe(true))
    expect(
      controller.view?.entries.filter(
        (entry) =>
          entry.kind === 'message' &&
          entry.role === 'user' &&
          entry.text === 'Retry this exact question'
      )
    ).toHaveLength(1)
  } finally {
    act(() => root.unmount())
  }
})

it('localizes the restoration message in a non-English interface', async () => {
  const { i18next } = await import('../../i18n')
  await i18next.changeLanguage('zh-Hans')
  const listed = deferred<{ revision: number; chats: [] }>()
  window.api = {
    sideChat: {
      list: vi.fn(() => listed.promise),
      onEvent: vi.fn(() => () => undefined),
      onRelayDelivered: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const root = createRoot(document.createElement('div'))
  let controller!: ReturnType<typeof useSideChatController>
  const Harness = (): null => {
    controller = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
    return null
  }
  try {
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
    expect(controller.unavailableReason).toMatch(/[\u3400-\u9fff]/)
  } finally {
    await act(async () => {
      listed.resolve({ revision: 1, chats: [] })
      await listed.promise
    })
    act(() => root.unmount())
    await i18next.changeLanguage('en')
  }
})

it.each([
  'restore-failed',
  'closing',
  'connection-closed',
  'interrupted-snapshot',
  'cancelled-snapshot',
  'electron-cancelled-snapshot'
] as const)(
  'localizes the owned %s notice while preserving diagnostic details',
  async (scenario) => {
    const { i18next } = await import('../../i18n')
    await i18next.changeLanguage('zh-Hans')
    const closed = deferred<void>()
    let listener: ((event: never) => void) | undefined
    const snapshot = {
      revision: 1,
      chats: [
        {
          revision: 1,
          parentSessionId: 'main-1',
          projectId: 'project-1',
          sideSessionId: 'side-1',
          entries: [],
          running: false,
          error:
            scenario === 'cancelled-snapshot'
              ? 'Side chat prompt cancelled.'
              : scenario === 'electron-cancelled-snapshot'
                ? "Error invoking remote method 'side-chat:send': Error: Side chat prompt cancelled."
                : undefined,
          ...(scenario === 'interrupted-snapshot'
            ? {
                notice: 'interrupted' as const
              }
            : {})
        }
      ]
    }
    window.api = {
      sideChat: {
        list: vi.fn(async () => {
          if (scenario === 'restore-failed') throw new Error('diagnostic-detail')
          return snapshot
        }),
        close: vi.fn(async () => {
          await closed.promise
        }),
        onEvent: vi.fn((callback) => {
          listener = callback as never
          return () => undefined
        }),
        onRelayDelivered: vi.fn(() => () => undefined)
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    let controller!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      controller = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' }, 'side-1')
      return null
    }
    try {
      await act(async () =>
        root.render(createElement(SideChatProvider, null, createElement(Harness)))
      )
      if (scenario === 'closing') await act(async () => controller.close())
      if (scenario === 'connection-closed')
        act(() =>
          listener?.({
            revision: 2,
            parentSessionId: 'main-1',
            projectId: 'project-1',
            sideSessionId: 'side-1',
            event: { kind: 'closed', reason: 'connection-closed' }
          } as never)
        )
      const notice = controller.unavailableReason ?? controller.view?.error
      if (scenario === 'restore-failed') expect(notice).toContain('diagnostic-detail')
      expect(notice).toMatch(/[\u3400-\u9fff]/)
    } finally {
      await act(async () => {
        closed.resolve()
        await closed.promise
      })
      act(() => root.unmount())
      await i18next.changeLanguage('en')
    }
  }
)

it('keeps an admitted follow-up when its IPC response fails', async () => {
  const base = {
    revision: 1,
    parentSessionId: 'main-1',
    projectId: 'project-1',
    sideSessionId: 'side-1',
    entries: [],
    running: false
  }
  const list = vi.fn(async () => ({
    revision: 2,
    chats: [
      {
        ...base,
        revision: 2,
        running: true,
        entries: [
          {
            id: 'user-authoritative',
            kind: 'message' as const,
            role: 'user' as const,
            text: 'Already sent'
          }
        ]
      }
    ]
  }))
  list.mockResolvedValueOnce({ revision: 1, chats: [base] })
  window.api = {
    sideChat: {
      list,
      send: vi.fn(async () => {
        throw new Error('Lost IPC response')
      }),
      onEvent: vi.fn(() => () => undefined),
      onRelayDelivered: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const root = createRoot(document.createElement('div'))
  let controller!: ReturnType<typeof useSideChatController>
  const Harness = (): null => {
    controller = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' }, 'side-1')
    return null
  }
  try {
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
    await act(async () => expect(await controller.send('Already sent')).toBe(true))
    expect(controller.view).toMatchObject({
      running: true,
      entries: [{ id: 'user-authoritative', text: 'Already sent' }]
    })
  } finally {
    act(() => root.unmount())
  }
})

it('publishes save failure and recovery without replacing a pending follow-up or its running state', async () => {
  const sent = deferred<void>()
  let listener: ((event: never) => void) | undefined
  window.api = {
    sideChat: {
      list: async () => ({
        revision: 1,
        chats: [
          {
            revision: 1,
            parentSessionId: 'main-1',
            projectId: 'project-1',
            sideSessionId: 'side-1',
            entries: [],
            running: false
          }
        ]
      }),
      send: () => sent.promise,
      onEvent: (callback: (event: never) => void) => {
        listener = callback as never
        return () => undefined
      },
      onRelayDelivered: () => () => undefined
    }
  } as unknown as Window['api']
  const root = createRoot(document.createElement('div'))
  let controller!: ReturnType<typeof useSideChatController>
  const Harness = (): null => {
    controller = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' }, 'side-1')
    return null
  }
  try {
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
    let sending!: Promise<boolean>
    act(() => {
      sending = controller.send('Pending follow-up')
    })
    const entries = controller.view!.entries
    const envelope = { parentSessionId: 'main-1', projectId: 'project-1', sideSessionId: 'side-1' }
    act(() =>
      listener?.({
        ...envelope,
        revision: 2,
        event: { kind: 'persistence', error: 'Disk full' }
      } as never)
    )
    expect(controller.view).toMatchObject({ running: true, persistenceError: 'Disk full' })
    expect(controller.view!.entries).toBe(entries)
    act(() => listener?.({ ...envelope, revision: 3, event: { kind: 'persistence' } } as never))
    expect(controller.view!.persistenceError).toBeUndefined()
    expect(controller.view!.running).toBe(true)
    act(() =>
      listener?.({
        ...envelope,
        revision: 2,
        event: { kind: 'persistence', error: 'Stale failure' }
      } as never)
    )
    expect(controller.view!.persistenceError).toBeUndefined()
    await act(async () => {
      sent.resolve()
      await sending
    })
  } finally {
    act(() => root.unmount())
  }
})

it('owns a runtime-backed tab across project switches and only destroys it after close confirmation', async () => {
  const { usePreviewWorkbenchStore, createInitialPreviewWorkbenchState } =
    await import('@/stores/preview-workbench-store')
  const { toPersistedPreviewState } = await import('@/lib/preview-persistence/preview-persistence')
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  usePreviewWorkbenchStore.getState().activateProject('project-1')
  const close = vi.fn(async () => undefined)
  window.api = {
    sideChat: {
      start: vi.fn(async () => ({ sideSessionId: 'side-transient', frameworkId: 'claude-code' })),
      close,
      send: vi.fn(),
      cancel: vi.fn(),
      onEvent: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let chat!: ReturnType<typeof useSideChatController>
  const Harness = (): null => {
    chat = useSideChatController({ sessionId: 'main-transient', projectId: 'project-1' })
    return null
  }
  await act(async () => root.render(createElement(SideChatProvider, null, createElement(Harness))))
  await act(async () => {
    await chat.start('Temporary question')
  })
  const id = `tool:side-chat:${chat.view!.id}`
  expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(id)
  expect(toPersistedPreviewState(usePreviewWorkbenchStore.getState()).items).toEqual([])
  act(() => {
    usePreviewWorkbenchStore.getState().collapsePanel()
    usePreviewWorkbenchStore.getState().activateProject('project-2')
  })
  expect(close).not.toHaveBeenCalled()
  act(() => {
    usePreviewWorkbenchStore.getState().activateProject('project-1')
  })
  act(() => {
    expect(usePreviewWorkbenchStore.getState().removeItem(id)).toBe(false)
  })
  expect(close).not.toHaveBeenCalled()
  const dialog = (): Element | null => document.querySelector('[role="alertdialog"]')
  act(() => {
    ;[...dialog()!.querySelectorAll('button')]
      .find((button) => button.textContent === 'Cancel')!
      .click()
  })
  expect(chat.view).toBeDefined()
  expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === id)).toBe(true)
  act(() => {
    usePreviewWorkbenchStore.getState().removeItem(id)
  })
  await act(async () => {
    ;[...dialog()!.querySelectorAll('button')]
      .find((button) => button.textContent === 'Close Side chat')!
      .click()
  })
  expect(close).toHaveBeenCalledExactlyOnceWith({ sideSessionId: 'side-transient' })
  expect(chat.view).toBeUndefined()
  expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === id)).toBe(false)
  act(() => root.unmount())
  container.remove()
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
})

it('restores siblings after restart and omits a confirmed closed Side chat', async () => {
  const { usePreviewWorkbenchStore, createInitialPreviewWorkbenchState, sideChatTabId } =
    await import('@/stores/preview-workbench-store')
  const saved = {
    revision: 1,
    parentSessionId: 'saved-parent',
    projectId: 'saved-project',
    sideSessionId: 'saved-side',
    entries: [
      {
        id: 'saved-message',
        kind: 'message' as const,
        role: 'user' as const,
        text: 'Retain this conversation'
      }
    ],
    running: false,
    notice: 'interrupted' as const
  }
  const sibling = { ...saved, sideSessionId: 'saved-sibling' }
  let savedChats = [saved, sibling]
  const close = vi.fn(async () => {
    savedChats = savedChats.filter((chat) => chat.sideSessionId !== 'saved-side')
  })
  window.api = {
    sideChat: {
      list: vi.fn(async () => ({ revision: 1, chats: savedChats })),
      close,
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      onEvent: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const container = document.createElement('div')
  document.body.append(container)
  let root = createRoot(container)
  let chat!: ReturnType<typeof useSideChatController>
  const Harness = (): null => {
    chat = useSideChatController(
      { sessionId: 'saved-parent', projectId: 'saved-project' },
      'saved-side'
    )
    return null
  }
  const mount = async (): Promise<void> => {
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    usePreviewWorkbenchStore.getState().activateProject('saved-project')
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
  }
  const id = sideChatTabId('saved-side')
  await mount()
  expect(chat.view?.entries).toEqual(saved.entries)
  expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toContain(id)
  expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
  act(() => {
    usePreviewWorkbenchStore
      .getState()
      .activateProject('saved-project', { items: [], panelState: 'collapsed' })
  })
  expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
  expect(close).not.toHaveBeenCalled()
  // Unmounting for application exit must not invoke the explicit destructive close path.
  act(() => root.unmount())
  expect(close).not.toHaveBeenCalled()
  root = createRoot(container)
  await mount()
  expect(chat.view?.entries).toEqual(saved.entries)
  expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toContain(id)
  act(() => {
    usePreviewWorkbenchStore.getState().removeItem(id)
  })
  const dialog = document.querySelector('[role="alertdialog"]')!
  await act(async () => {
    ;[...dialog.querySelectorAll('button')]
      .find((button) => button.textContent === 'Close Side chat')!
      .click()
  })
  expect(close).toHaveBeenCalledExactlyOnceWith({ sideSessionId: 'saved-side' })
  act(() => root.unmount())
  root = createRoot(container)
  await mount()
  expect(chat.view).toBeUndefined()
  expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual([
    sideChatTabId('saved-sibling')
  ])
  act(() => root.unmount())
  container.remove()
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
})

it('remembers "Don\'t ask again" only after confirming Side chat close', async () => {
  const { usePreviewWorkbenchStore, createInitialPreviewWorkbenchState, sideChatTabId } =
    await import('@/stores/preview-workbench-store')
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  usePreviewWorkbenchStore.getState().activateProject('saved-project')
  const saved = {
    revision: 1,
    parentSessionId: 'saved-parent',
    projectId: 'saved-project',
    sideSessionId: 'saved-first',
    entries: [
      {
        id: 'saved-message',
        kind: 'message' as const,
        role: 'user' as const,
        text: 'First chat'
      }
    ],
    running: false
  }
  const second = { ...saved, sideSessionId: 'saved-second' }
  const close = vi.fn(async () => undefined)
  window.api = {
    sideChat: {
      list: vi.fn(async () => ({ revision: 1, chats: [saved, second] })),
      close,
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      onEvent: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(createElement(SideChatProvider, null)))

  const firstId = sideChatTabId('saved-first')
  const secondId = sideChatTabId('saved-second')
  const dialog = (): Element | null => document.querySelector('[role="alertdialog"]')
  const checkbox = (): HTMLInputElement =>
    dialog()!.querySelector('input[type="checkbox"]') as HTMLInputElement

  // Checking "Don't ask again" and cancelling does not persist the preference.
  act(() => {
    expect(usePreviewWorkbenchStore.getState().removeItem(firstId)).toBe(false)
  })
  expect(checkbox().checked).toBe(false)
  act(() => {
    checkbox().click()
  })
  expect(checkbox().checked).toBe(true)
  act(() => {
    ;[...dialog()!.querySelectorAll('button')]
      .find((button) => button.textContent === 'Cancel')!
      .click()
  })
  expect(close).not.toHaveBeenCalled()
  expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === firstId)).toBe(true)

  // Reopening shows the checkbox reset to unchecked; confirming with it checked persists dismissal.
  act(() => {
    expect(usePreviewWorkbenchStore.getState().removeItem(firstId)).toBe(false)
  })
  expect(checkbox().checked).toBe(false)
  act(() => {
    checkbox().click()
  })
  expect(checkbox().checked).toBe(true)
  await act(async () => {
    ;[...dialog()!.querySelectorAll('button')]
      .find((button) => button.textContent === 'Close Side chat')!
      .click()
  })
  expect(close).toHaveBeenCalledExactlyOnceWith({ sideSessionId: 'saved-first' })
  expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === firstId)).toBe(false)

  // Closing a second Side chat tab now proceeds immediately without opening a confirmation dialog.
  await act(async () => {
    expect(usePreviewWorkbenchStore.getState().removeItem(secondId)).toBe(true)
  })
  expect(dialog()).toBeNull()
  expect(close).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenLastCalledWith({ sideSessionId: 'saved-second' })
  expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === secondId)).toBe(false)

  act(() => root.unmount())
  container.remove()
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
})

it('keeps the dialog open and shows an error when saving "Don\'t ask again" fails', async () => {
  const { usePreviewWorkbenchStore, createInitialPreviewWorkbenchState, sideChatTabId } =
    await import('@/stores/preview-workbench-store')
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  usePreviewWorkbenchStore.getState().activateProject('saved-project')
  const saved = {
    revision: 1,
    parentSessionId: 'saved-parent',
    projectId: 'saved-project',
    sideSessionId: 'saved-fail',
    entries: [
      {
        id: 'saved-message',
        kind: 'message' as const,
        role: 'user' as const,
        text: 'Persist failure test'
      }
    ],
    running: false
  }
  const close = vi.fn(async () => undefined)
  window.api = {
    sideChat: {
      list: vi.fn(async () => ({ revision: 1, chats: [saved] })),
      close,
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      onEvent: vi.fn(() => () => undefined)
    }
  } as unknown as Window['api']
  const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
    throw new Error('QuotaExceededError')
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(SideChatProvider, null)))
    const tabId = sideChatTabId('saved-fail')
    const dialog = (): Element | null => document.querySelector('[role="alertdialog"]')
    const checkbox = (): HTMLInputElement =>
      dialog()!.querySelector('input[type="checkbox"]') as HTMLInputElement

    act(() => {
      expect(usePreviewWorkbenchStore.getState().removeItem(tabId)).toBe(false)
    })
    act(() => {
      checkbox().click()
    })
    expect(checkbox().checked).toBe(true)

    await act(async () => {
      ;[...dialog()!.querySelectorAll('button')]
        .find((button) => button.textContent === 'Close Side chat')!
        .click()
    })
    expect(dialog()).not.toBeNull()
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain(
      'Settings could not be saved'
    )
    expect(close).not.toHaveBeenCalled()
    expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === tabId)).toBe(true)

    // Unchecking clears the error and allows closing without saving the preference.
    act(() => {
      checkbox().click()
    })
    expect(checkbox().checked).toBe(false)
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull()
    await act(async () => {
      ;[...dialog()!.querySelectorAll('button')]
        .find((button) => button.textContent === 'Close Side chat')!
        .click()
    })
    expect(dialog()).toBeNull()
    expect(close).toHaveBeenCalledExactlyOnceWith({ sideSessionId: 'saved-fail' })
    expect(usePreviewWorkbenchStore.getState().items.some((item) => item.id === tabId)).toBe(false)
  } finally {
    setItemSpy.mockRestore()
    act(() => root.unmount())
    container.remove()
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  }
})

describe('Side chat model choices', () => {
  const originalSettings = useSettingsStore.getState()
  const originalSessions = useSessionStore.getState().sessions
  afterEach(() => {
    act(() => {
      useSettingsStore.setState(originalSettings)
      useSessionStore.setState({ sessions: originalSessions })
    })
  })

  it('inherits the current main conversation model without a global model, and keeps pending choices local', async () => {
    const modelA = {
      providerId: 'local-provider',
      model: 'model-a',
      reasoningEffort: 'default' as const
    }
    const modelB = {
      providerId: 'local-provider',
      model: 'model-b',
      reasoningEffort: 'default' as const
    }
    useSettingsStore.setState({ activeProviderId: undefined, activeModel: undefined })
    useSessionStore.setState({
      sessions: [
        {
          ...sideChatParent('model-parent', 'project'),
          agentConfiguration: { ...modelA, reasoningEffort: 'default' }
        }
      ] as never
    })
    let listener: ((event: never) => void) | undefined
    const start = vi.fn(async (request) => ({
      sideSessionId: request.sideSessionId,
      frameworkId: 'claude-code'
    }))
    const send = vi.fn(async () => undefined)
    window.api = {
      sideChat: {
        start,
        send,
        cancel: vi.fn(),
        close: vi.fn(async () => undefined),
        onEvent: (callback: Parameters<Window['api']['sideChat']['onEvent']>[0]) => {
          listener = callback as never
          return () => undefined
        },
        onRelayDelivered: () => () => undefined
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    let chat!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'model-parent', projectId: 'project' })
      return null
    }
    act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
    let firstId!: string
    act(() => {
      firstId = chat.createDraft!()!
    })
    expect(chat.view?.modelSelection).toEqual(modelA)
    act(() => chat.setDraft('Keep this draft'))
    act(() =>
      useSessionStore.setState({
        sessions: [
          {
            ...sideChatParent('model-parent', 'project'),
            agentConfiguration: { ...modelB, reasoningEffort: 'default' }
          }
        ] as never
      })
    )
    expect(chat.view?.modelSelection).toEqual(modelA)
    act(() => {
      chat.createDraft!()
    })
    expect(chat.view?.modelSelection).toEqual(modelB)
    expect(chat.views?.find((view) => view.id === firstId)?.modelSelection).toEqual(modelA)
    await act(async () => {
      expect(await chat.send('First turn')).toBe(true)
    })
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ modelSelection: modelB, text: 'First turn' })
    )
    act(() => chat.setModelSelection(modelA))
    expect(chat.view?.running).toBe(true)
    expect(start.mock.calls[0][0].modelSelection).toEqual(modelB)
    expect(send).not.toHaveBeenCalled()
    await act(async () => {
      listener?.({
        parentSessionId: 'model-parent',
        sideSessionId: chat.view!.sideSessionId,
        event: { kind: 'stop' }
      } as never)
      expect(await chat.send('Next turn')).toBe(true)
    })
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Next turn', modelSelection: modelA })
    )
    expect(useSettingsStore.getState().activeProviderId).toBeUndefined()
    expect(useSettingsStore.getState().activeModel).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].agentConfiguration?.model).toBe('model-b')
  })

  it('hydrates the saved side chat model instead of inheriting the parent again', async () => {
    useSessionStore.setState({
      sessions: [
        {
          ...sideChatParent('model-parent', 'project'),
          agentConfiguration: {
            providerId: 'parent-provider',
            model: 'parent-model',
            reasoningEffort: 'default'
          }
        }
      ] as never
    })
    const selection = { providerId: 'saved-provider', model: 'saved-model' }
    const send = vi.fn(async () => undefined)
    window.api = {
      sideChat: {
        list: vi.fn(async () => ({
          revision: 1,
          chats: [
            {
              revision: 1,
              parentSessionId: 'model-parent',
              projectId: 'project',
              sideSessionId: 'saved-side-chat',
              entries: [],
              running: false,
              modelSelection: selection
            }
          ]
        })),
        start: vi.fn(),
        send,
        cancel: vi.fn(),
        close: vi.fn(async () => undefined),
        onEvent: () => () => undefined,
        onRelayDelivered: () => () => undefined
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    let chat!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'model-parent', projectId: 'project' })
      return null
    }
    await act(async () =>
      root.render(createElement(SideChatProvider, null, createElement(Harness)))
    )
    expect(chat.view?.modelSelection).toEqual(selection)
    await act(async () => {
      expect(await chat.send('Continue')).toBe(true)
    })
    expect(send).toHaveBeenCalledWith({
      sideSessionId: 'saved-side-chat',
      text: 'Continue',
      modelSelection: selection
    })
  })
})

it.each(['preview', 'session', 'page', 'project'] as const)(
  'discards only untouched empty side chats when leaving the %s',
  async (destination) => {
    const { useNavigationStore } = await import('@/stores/navigation-store')
    const { usePreviewWorkbenchStore, sideChatTabId } =
      await import('@/stores/preview-workbench-store')
    const previousNavigation = useNavigationStore.getState()
    const previousPreview = usePreviewWorkbenchStore.getState()
    const previousSelected = useSessionStore.getState().selectedSessionId
    useNavigationStore.setState({ view: 'workspace', activeProjectId: 'empty-project' })
    usePreviewWorkbenchStore.setState({
      activeProjectId: 'empty-project',
      items: [],
      activeItemId: undefined
    })
    useSessionStore.setState({ selectedSessionId: 'empty-parent' })
    const start = vi.fn()
    const close = vi.fn()
    window.api = {
      sideChat: {
        start,
        close,
        onEvent: () => () => undefined,
        onRelayDelivered: () => () => undefined
      }
    } as unknown as Window['api']
    const root = createRoot(document.createElement('div'))
    let chat!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'empty-parent', projectId: 'empty-project' })
      return null
    }
    act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
    let filledId!: string
    let emptyId!: string
    act(() => {
      filledId = chat.createDraft!()!
    })
    act(() => chat.setDraft('Keep my unsent text'))
    act(() => {
      emptyId = chat.createDraft!()!
    })
    expect(chat.views).toHaveLength(2)
    expect(start).not.toHaveBeenCalled()
    act(() => {
      if (destination === 'preview')
        usePreviewWorkbenchStore.setState({ activeItemId: 'another-preview' })
      else if (destination === 'session')
        useSessionStore.setState({ selectedSessionId: 'another-parent' })
      else if (destination === 'page') useNavigationStore.setState({ view: 'library' })
      else useNavigationStore.setState({ activeProjectId: 'another-project' })
    })
    expect(chat.views?.map((view) => view.id)).toEqual([filledId])
    expect(
      usePreviewWorkbenchStore.getState().items.some((item) => item.id === sideChatTabId(emptyId))
    ).toBe(false)
    expect(close).not.toHaveBeenCalled()
    act(() => root.unmount())
    useNavigationStore.setState(previousNavigation)
    usePreviewWorkbenchStore.setState(previousPreview)
    useSessionStore.setState({ selectedSessionId: previousSelected })
  }
)

it('keeps a local draft through delayed restore and admits it only after the snapshot arrives', async () => {
  const restore = deferred<{ revision: number; chats: [] }>()
  const start = vi.fn(async (request) => ({
    sideSessionId: request.sideSessionId,
    frameworkId: 'claude-code'
  }))
  const close = vi.fn()
  window.api = {
    sideChat: {
      list: () => restore.promise,
      start,
      close,
      onEvent: () => () => {},
      onRelayDelivered: () => () => {}
    }
  } as unknown as Window['api']
  let chat!: ReturnType<typeof useSideChatController>
  const root = createRoot(document.createElement('div'))
  const Harness = (): null => {
    chat = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
    return null
  }
  act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
  let id: string | undefined
  act(() => {
    id = chat.createDraft?.()
  })
  act(() => chat.setDraft('Keep my question'))
  expect(chat.openDisabledReason).toBeUndefined()
  expect(chat.unavailableReason).toContain('Restoring')
  await act(async () => {
    expect(await chat.send('Keep my question')).toBe(false)
  })
  expect(start).not.toHaveBeenCalled()
  expect(chat.view?.draft).toBe('Keep my question')
  await act(async () => {
    restore.resolve({ revision: 99, chats: [] })
  })
  expect(chat.view?.id).toBe(id)
  expect(chat.view?.draft).toBe('Keep my question')
  await act(async () => {
    expect(await chat.send('Keep my question')).toBe(true)
  })
  expect(start).toHaveBeenCalledOnce()
  expect(close).not.toHaveBeenCalled()
})

it('revalidates parent state at execution, including callbacks captured before it became read-only', async () => {
  const start = vi.fn()
  window.api = {
    sideChat: { start, onEvent: () => () => {}, onRelayDelivered: () => () => {} }
  } as unknown as Window['api']
  let chat!: ReturnType<typeof useSideChatController>
  const root = createRoot(document.createElement('div'))
  const Harness = (): null => {
    chat = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
    return null
  }
  act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
  const staleOpen = chat.createDraft!
  const staleSend = chat.start
  act(() =>
    useSessionStore.setState({ sessions: [{ ...sideChatParent('main-1'), archivedAt: 5 }] })
  )
  act(() => expect(staleOpen()).toBeUndefined())
  await act(async () => {
    await expect(staleSend('Do not dispatch')).rejects.toThrow('unavailable')
  })
  expect(start).not.toHaveBeenCalled()
})

it('applies persistence readiness to direct side-panel sends and rechecks stale callbacks', async () => {
  const start = vi.fn(async (request) => ({
    sideSessionId: request.sideSessionId,
    frameworkId: 'claude-code'
  }))
  window.api = {
    sideChat: { start, onEvent: () => () => {}, onRelayDelivered: () => () => {} }
  } as unknown as Window['api']
  let chat!: ReturnType<typeof useSideChatController>
  let persistence = { ready: true, blockedSessionIds: [] as string[] }
  const root = createRoot(document.createElement('div'))
  const Harness = (): null => {
    chat = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
    return null
  }
  const render = (): void => {
    root.render(createElement(SideChatProvider, { persistence }, createElement(Harness)))
  }
  act(render)
  act(() => {
    chat.createDraft?.()
  })
  act(() => chat.setDraft('Preserve on storage failure'))
  const staleSend = chat.send
  for (const state of [
    { ready: false, blockedSessionIds: [] },
    { ready: true, blockedSessionIds: ['main-1'] }
  ]) {
    persistence = state
    act(render)
    expect(chat.openDisabledReason).toBeUndefined()
    expect(chat.unavailableReason).toContain('history')
    await act(async () => expect(await staleSend('Preserve on storage failure')).toBe(false))
    expect(start).not.toHaveBeenCalled()
    expect(chat.view?.draft).toBe('Preserve on storage failure')
  }
  persistence = { ready: true, blockedSessionIds: [] }
  act(render)
  await act(async () => expect(await chat.send('Preserve on storage failure')).toBe(true))
  expect(start).toHaveBeenCalledOnce()
})

describe('Side chat selector isolation and referential stability (C5)', () => {
  const makeProject = (
    id: string,
    archivedAt?: number
  ): import('../../../../shared/projects').Project => ({
    id,
    name: id,
    description: '',
    isExample: false,
    createdAt: 1,
    updatedAt: 1,
    ...(archivedAt !== undefined ? { archivedAt } : {})
  })

  it('ignores unrelated session/project updates and non-availability parent session edits', () => {
    const previousProjectState = useProjectStore.getState()
    useProjectStore.setState({
      ...createInitialProjectState(),
      isLoaded: true,
      projects: [makeProject('project-1'), makeProject('project-other')]
    })
    window.api = {
      sideChat: {
        onEvent: () => () => undefined,
        onRelayDelivered: () => () => undefined
      }
    } as unknown as Window['api']

    let controllerRenders = 0
    let scopedTransfersRenders = 0
    let unscopedTransfersRenders = 0
    let latestController!: ReturnType<typeof useSideChatController>
    let latestScopedTransfers!: ReturnType<typeof useSideChatTransfers>
    let latestUnscopedTransfers!: ReturnType<typeof useSideChatTransfers>

    const ControllerHarness = (): null => {
      controllerRenders += 1
      latestController = useSideChatController({ sessionId: 'main-1', projectId: 'project-1' })
      return null
    }
    const ScopedTransfersHarness = (): null => {
      scopedTransfersRenders += 1
      latestScopedTransfers = useSideChatTransfers({
        sessionId: 'main-1',
        projectId: 'project-1'
      })
      return null
    }
    const UnscopedTransfersHarness = (): null => {
      unscopedTransfersRenders += 1
      latestUnscopedTransfers = useSideChatTransfers()
      return null
    }

    const root = createRoot(document.createElement('div'))
    try {
      act(() =>
        root.render(
          createElement(
            SideChatProvider,
            null,
            createElement(ControllerHarness),
            createElement(ScopedTransfersHarness),
            createElement(UnscopedTransfersHarness)
          )
        )
      )

      const initialController = latestController
      const initialScopedTransfers = latestScopedTransfers
      const initialUnscopedTransfers = latestUnscopedTransfers
      expect(controllerRenders).toBe(1)
      expect(scopedTransfersRenders).toBe(1)
      expect(unscopedTransfersRenders).toBe(1)

      // 1. Unrelated session added and updated
      act(() => {
        useSessionStore.setState((state) => ({
          sessions: [
            ...state.sessions.map((session) =>
              session.id === 'main-other'
                ? { ...session, status: 'running' as const, updatedAt: 99 }
                : session
            ),
            sideChatParent('brand-new-background', 'project-other')
          ]
        }))
      })
      // 2. Unrelated project mutated and same project non-archive fields updated
      act(() => {
        useProjectStore.setState({
          projects: [
            { ...makeProject('project-1'), name: 'Renamed project', updatedAt: 100 },
            makeProject('project-other', 500),
            makeProject('project-added')
          ]
        })
      })
      // 3. Non-availability updates on the current parent session (streaming assistant text, status/updatedAt)
      act(() => {
        useSessionStore.setState((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === 'main-1'
              ? {
                  ...session,
                  status: 'running' as const,
                  updatedAt: 200,
                  messages: [
                    ...session.messages,
                    {
                      id: 'agent-stream',
                      role: 'agent' as const,
                      content: 'Streaming chunk',
                      status: 'streaming' as const,
                      eventIds: [],
                      createdAt: 2,
                      updatedAt: 2
                    }
                  ]
                }
              : session
          )
        }))
      })

      expect(controllerRenders).toBe(1)
      expect(scopedTransfersRenders).toBe(1)
      expect(unscopedTransfersRenders).toBe(1)
      expect(latestController).toBe(initialController)
      expect(latestScopedTransfers).toBe(initialScopedTransfers)
      expect(latestUnscopedTransfers).toBe(initialUnscopedTransfers)
    } finally {
      act(() => root.unmount())
      useProjectStore.setState(previousProjectState)
    }
  })

  it('re-renders on availability-relevant parent session and project changes', () => {
    const previousProjectState = useProjectStore.getState()
    useProjectStore.setState({
      ...createInitialProjectState(),
      isLoaded: true,
      projects: [makeProject('project-1')]
    })
    useSessionStore.setState({
      sessions: [
        {
          ...sideChatParent('main-1', 'project-1'),
          messages: []
        }
      ]
    })
    window.api = {
      sideChat: {
        onEvent: () => () => undefined,
        onRelayDelivered: () => () => undefined
      }
    } as unknown as Window['api']

    let chat!: ReturnType<typeof useSideChatController>
    let transfers!: ReturnType<typeof useSideChatTransfers>
    const parent = { sessionId: 'main-1', projectId: 'project-1' }

    const Harness = (): null => {
      chat = useSideChatController(parent)
      transfers = useSideChatTransfers(parent)
      return null
    }

    const root = createRoot(document.createElement('div'))
    try {
      act(() => root.render(createElement(SideChatProvider, null, createElement(Harness))))
      expect(chat.openDisabledReason).toContain('Send a message')
      expect(transfers.unavailableReason(parent)).toContain('Send a message')

      // Adding first user message unlocks side chat
      act(() => {
        useSessionStore.setState({ sessions: [sideChatParent('main-1', 'project-1')] })
      })
      expect(chat.openDisabledReason).toBeUndefined()
      expect(transfers.unavailableReason(parent)).toBeUndefined()

      // isPending blocks open/send
      act(() => {
        useSessionStore.setState({
          sessions: [{ ...sideChatParent('main-1', 'project-1'), isPending: true }]
        })
      })
      expect(chat.openDisabledReason).toContain('Resolve')

      // packageOrigin makes parent read-only
      act(() => {
        useSessionStore.setState({
          sessions: [
            {
              ...sideChatParent('main-1', 'project-1'),
              packageOrigin: { packageId: 'pkg-1', version: '1.0.0' } as never
            }
          ]
        })
      })
      expect(chat.openDisabledReason).toContain('read-only')

      // conversationGraphSyncBlocked blocks send (not open)
      act(() => {
        useSessionStore.setState({
          sessions: [
            { ...sideChatParent('main-1', 'project-1'), conversationGraphSyncBlocked: true }
          ]
        })
      })
      expect(chat.openDisabledReason).toBeUndefined()
      expect(chat.unavailableReason).toContain('Waiting')

      // Archiving the session makes parent unavailable
      act(() => {
        useSessionStore.setState({
          sessions: [{ ...sideChatParent('main-1', 'project-1'), archivedAt: 10 }]
        })
      })
      expect(chat.openDisabledReason).toContain('unavailable')

      // Restoring session, then archiving project makes parent unavailable
      act(() => {
        useSessionStore.setState({ sessions: [sideChatParent('main-1', 'project-1')] })
      })
      expect(chat.openDisabledReason).toBeUndefined()
      act(() => {
        useProjectStore.setState({ projects: [makeProject('project-1', 20)] })
      })
      expect(chat.openDisabledReason).toContain('unavailable')
      expect(transfers.unavailableReason(parent)).toContain('unavailable')

      // Unarchiving then removing project when isLoaded is true makes parent unavailable
      act(() => {
        useProjectStore.setState({ projects: [makeProject('project-1')] })
      })
      expect(chat.openDisabledReason).toBeUndefined()
      act(() => {
        useProjectStore.setState({ projects: [] })
      })
      expect(chat.openDisabledReason).toContain('unavailable')
      expect(transfers.unavailableReason(parent)).toContain('unavailable')
    } finally {
      act(() => root.unmount())
      useProjectStore.setState(previousProjectState)
    }
  })

  it('preserves controller and transfer object identity across fresh inline parent and persistence literals', () => {
    window.api = {
      sideChat: {
        onEvent: () => () => undefined,
        onRelayDelivered: () => () => undefined
      }
    } as unknown as Window['api']

    const controllers: ReturnType<typeof useSideChatController>[] = []
    const transfersList: ReturnType<typeof useSideChatTransfers>[] = []
    const blockedSessionIds: string[] = []

    const Consumer = (): null => {
      controllers.push(useSideChatController({ sessionId: 'main-1', projectId: 'project-1' }))
      transfersList.push(useSideChatTransfers({ sessionId: 'main-1', projectId: 'project-1' }))
      return null
    }

    const root = createRoot(document.createElement('div'))
    const renderTree = (): void => {
      root.render(
        createElement(
          SideChatProvider,
          { persistence: { ready: true, blockedSessionIds } },
          createElement(Consumer)
        )
      )
    }
    try {
      act(renderTree)
      act(renderTree)
      expect(controllers).toHaveLength(2)
      expect(transfersList).toHaveLength(2)
      expect(controllers[1]).toBe(controllers[0])
      expect(transfersList[1]).toBe(transfersList[0])
    } finally {
      act(() => root.unmount())
    }
  })
})
