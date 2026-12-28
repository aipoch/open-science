// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatMessage } from '@/stores/session-store'

import { MessageScrollerProvider } from '@/components/ui/message-scroller'
import { TooltipProvider } from '@/components/ui/tooltip'
import { WorkspaceMessageItem as MessageItem } from './WorkspaceMessageItem'

const WorkspaceMessageItem = (
  props: React.ComponentProps<typeof MessageItem>
): React.JSX.Element => (
  <TooltipProvider delayDuration={200}>
    <MessageScrollerProvider>
      <MessageItem {...props} />
    </MessageScrollerProvider>
  </TooltipProvider>
)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@/components/streamdown/AgentMarkdown', () => ({
  AgentMarkdown: ({ content }: { content: string }) => <div>{content}</div>,
  PresentedAgentMarkdown: ({ content }: { content: string }) => <div>{content}</div>
}))

// Drive presentation from sourceOpen so completing a streamed row is not masked by the
// real jitter buffer still reporting isPresenting in jsdom.
vi.mock('@/components/streamdown/use-smooth-streaming-content', () => ({
  useSmoothStreamingContent: (content: string, sourceOpen: boolean) => ({
    content,
    isPresenting: sourceOpen
  })
}))

vi.mock('./artifact-preview', () => ({
  ArtifactPreview: () => <div data-testid="artifact-preview" />
}))

let container: HTMLDivElement
let root: Root

const createMessage = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'message-1',
  role: 'agent',
  content: 'Next step.',
  status: 'complete',
  eventIds: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000,
  ...overrides
})

const noop = (): void => {}

const renderItem = async (
  message: ChatMessage,
  presentationAnimateOnMount?: boolean
): Promise<void> => {
  await act(async () => {
    root.render(
      <WorkspaceMessageItem
        message={message}
        presentationAnimateOnMount={presentationAnimateOnMount}
        projectId="project-1"
        onPreviewArtifact={noop}
        onPreviewUploadAttachment={noop}
        onOpenSkillMention={noop}
        onPreviewMentionArtifact={noop}
      />
    )
  })
}

const row = (): HTMLElement => container.querySelector<HTMLElement>('[data-message-id]')!
const containmentDisabled = (): boolean => !row().classList.contains('[content-visibility:auto]')

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
  container.remove()
  document.body.innerHTML = ''
  delete (window as unknown as { api?: unknown }).api
})

describe('WorkspaceMessageItem content-visibility containment', () => {
  it('waits for a real height before containing a completed reply, including after a restart', async () => {
    let resize: ((height: number) => void) | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element): void {
          if (target !== row()) return
          resize = (height) =>
            this.callback(
              [{ target, contentRect: { height } } as ResizeObserverEntry],
              this as unknown as ResizeObserver
            )
        }
        disconnect(): void {
          resize = undefined
        }
      }
    )
    for (const height of [44, 113.5]) {
      await renderItem(createMessage({ status: 'streaming' }))
      expect(containmentDisabled()).toBe(true)
      await renderItem(createMessage())
      await act(async () => resize?.(0))
      expect(containmentDisabled()).toBe(true)
      await act(async () => resize?.(height))
      expect(containmentDisabled()).toBe(false)
      expect(row().style.containIntrinsicBlockSize).toBe(`auto ${height}px`)
    }
    await act(async () => resize?.(240))
    expect(row().style.containIntrinsicBlockSize).toBe('auto 240px')
  })

  it('keeps a newly revealed completed reply out of intrinsic-size containment', async () => {
    await renderItem(createMessage(), true)
    expect(containmentDisabled()).toBe(true)

    await renderItem(createMessage(), false)
    expect(containmentDisabled()).toBe(true)
  })

  it('updates containment when the same message becomes explicitly newly presented', async () => {
    const message = createMessage()
    await renderItem(message)
    expect(containmentDisabled()).toBe(false)

    await renderItem(message, true)
    expect(containmentDisabled()).toBe(true)
  })

  it('contains a historical Agent reply that never streamed in this mount', async () => {
    await renderItem(createMessage({ status: 'complete' }))
    expect(containmentDisabled()).toBe(false)
  })
})
