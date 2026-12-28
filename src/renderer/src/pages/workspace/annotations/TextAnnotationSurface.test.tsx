// @vitest-environment jsdom
import { act } from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installCssHighlightsMock, type TestHighlightRegistry } from '@/test-utils/css-highlights'
import {
  validateAnnotations,
  type SessionTextAnnotationSource,
  type TextAnnotation
} from '../../../../../shared/annotations'
import { WorkspaceToolCodeBlock } from '../WorkspaceToolCodeBlock'
import { requestAnnotationReveal, subscribeAnnotationReveal } from './annotation-reveal'
import { TextAnnotationSurface } from './TextAnnotationSurface'
import type { Bookmark } from '../../../../../shared/bookmarks'
import { BookmarksContext } from '../bookmarks/bookmark-context'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let highlights: TestHighlightRegistry
const annotation = (id: string, quote: string): TextAnnotation => ({
  id,
  kind: 'text',
  target: 'agent',
  quote,
  anchor: { position: { start: 0, end: quote.length }, suffix: ' then repeat' },
  source: { kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }
})

describe('TextAnnotationSurface highlight restoration', () => {
  let container: HTMLDivElement
  let root: Root
  let originalClientRects: PropertyDescriptor | undefined

  beforeEach(() => {
    originalClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
    highlights = installCssHighlightsMock()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    subscribeAnnotationReveal(() => true)()
    vi.unstubAllGlobals()
    if (originalClientRects) {
      Object.defineProperty(Range.prototype, 'getClientRects', originalClientRects)
    } else {
      Reflect.deleteProperty(Range.prototype, 'getClientRects')
    }
    container.remove()
  })

  const renderSurface = async (
    activeAnnotations: readonly TextAnnotation[],
    messageId = 'message-1',
    content = 'repeat then repeat'
  ): Promise<void> => {
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId }}
          activeAnnotations={activeAnnotations}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <p>{content}</p>
        </TextAnnotationSurface>
      )
    )
  }

  it.each([
    { kind: 'agent-message' as const, sessionId: 'session-1', messageId: 'message-1' },
    {
      kind: 'session-item' as const,
      sessionId: 'session-1',
      itemId: 'tool-1',
      itemType: 'tool-activity' as const,
      sectionId: 'output'
    }
  ])('pauses streaming observers while preserving the source values ($kind)', async (source) => {
    let mutationCount = 0
    let resizeCount = 0
    const Original = globalThis.MutationObserver
    vi.stubGlobal(
      'MutationObserver',
      class extends Original {
        constructor(callback: MutationCallback) {
          super(callback)
          mutationCount++
        }
      }
    )
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor() {
          resizeCount++
        }
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()
      }
    )
    for (let i = 0; i < 21; i++) {
      await act(async () =>
        root.render(
          <TextAnnotationSurface source={{ ...source }} isAnimating>
            <p>{`Streaming text ${i}`}</p>
          </TextAnnotationSurface>
        )
      )
    }
    expect(container.textContent).toContain('Streaming text 20')
    expect({ mutationCount, resizeCount }).toEqual({ mutationCount: 0, resizeCount: 0 })

    await act(async () =>
      root.render(
        <TextAnnotationSurface source={{ ...source }}>
          <p>Streaming complete</p>
        </TextAnnotationSurface>
      )
    )
    expect({ mutationCount, resizeCount }).toEqual({ mutationCount: 1, resizeCount: 1 })
  })

  it.each<[SessionTextAnnotationSource, SessionTextAnnotationSource]>([
    [
      { kind: 'agent-message', sessionId: 's1', messageId: 'm1' },
      { kind: 'agent-message', sessionId: 's2', messageId: 'm1' }
    ],
    [
      { kind: 'agent-message', sessionId: 's1', messageId: 'm1' },
      { kind: 'agent-message', sessionId: 's1', messageId: 'm2' }
    ],
    [
      {
        kind: 'session-item',
        sessionId: 's1',
        itemId: 'i1',
        itemType: 'tool-activity',
        sectionId: 'input'
      },
      {
        kind: 'session-item',
        sessionId: 's1',
        itemId: 'i1',
        itemType: 'tool-activity',
        sectionId: 'output'
      }
    ],
    [
      { kind: 'session-item', sessionId: 's1', itemId: 'i1', itemType: 'tool-activity' },
      { kind: 'session-item', sessionId: 's1', itemId: 'i1', itemType: 'plan' }
    ],
    [
      { kind: 'session-item', sessionId: 's1', itemId: 'i1', itemType: 'plan' },
      { kind: 'session-item', sessionId: 's1', itemId: 'i2', itemType: 'plan' }
    ]
  ])(
    'invalidates highlights when the source identity changes (%j -> %j)',
    async (before, after) => {
      const saved = [{ ...annotation('scope', 'repeat'), source: before }]
      const show = async (source: SessionTextAnnotationSource): Promise<void> => {
        await act(async () =>
          root.render(
            <TextAnnotationSurface source={source} activeAnnotations={saved}>
              <p>repeat then repeat</p>
            </TextAnnotationSurface>
          )
        )
      }
      await show(before)
      expect(Array.from(highlights.get('agent-annotation-draft') ?? [])).toHaveLength(1)
      await show(after)
      expect(Array.from(highlights.get('agent-annotation-draft') ?? [])).toHaveLength(0)
    }
  )

  it('retries a sent quote after its surface and asynchronous content mount', async () => {
    const saved = annotation('late-quote', 'unique evidence')
    await act(async () => requestAnnotationReveal(saved))
    await renderSurface([], 'message-1', 'Loading content')
    expect(container.textContent).toContain('The exact annotation location could not be found.')
    expect(Array.from(highlights.get('agent-annotation-reveal') ?? [])).toHaveLength(0)
    Element.prototype.scrollIntoView = vi.fn()
    await renderSurface([], 'message-1', 'The unique evidence remains.')
    expect(
      Array.from(highlights.get('agent-annotation-reveal') ?? []).map((range) => range.toString())
    ).toEqual([saved.quote])
    expect(container.querySelector('[data-text-annotation-edit]')).toBeNull()
    expect(container.textContent).not.toContain('The exact annotation location could not be found.')
  })

  it('does not guess an ambiguous historical quote or claim a different message source', async () => {
    await renderSurface([])
    await act(async () =>
      requestAnnotationReveal({ ...annotation('legacy-quote', 'repeat'), anchor: undefined })
    )
    expect(container.textContent).toContain('The exact annotation location could not be found.')
    expect(Array.from(highlights.get('agent-annotation-reveal') ?? [])).toHaveLength(0)
    await renderSurface([], 'message-2', 'repeat')
    expect(Array.from(highlights.get('agent-annotation-reveal') ?? [])).toHaveLength(0)
    expect(container.textContent).not.toContain('The exact annotation location could not be found.')
  })

  it.each([true, false])('reveals a sent message quote with draft present=%s', async (inDraft) => {
    const saved = annotation('history-quote', 'unique evidence')
    await renderSurface(inDraft ? [saved] : [], 'message-1', 'The unique evidence remains.')
    const scroll = vi.fn()
    container.querySelector('p')!.scrollIntoView = scroll
    await act(async () => requestAnnotationReveal(saved))
    expect(
      Array.from(highlights.get('agent-annotation-reveal') ?? []).map((range) => range.toString())
    ).toContain(saved.quote)
    expect(scroll).toHaveBeenCalled()
  })

  it('rebuilds duplicate quote ranges deterministically after a virtualized remount', async () => {
    const active = [
      annotation('first', 'repeat'),
      {
        ...annotation('second', 'repeat'),
        anchor: { position: { start: 12, end: 18 }, prefix: 'repeat then ' }
      }
    ]
    await renderSurface(active)

    const firstMountRanges = Array.from(highlights.get('agent-annotation-draft') ?? [])
    expect(firstMountRanges.map((range) => range.startOffset)).toEqual([0, 12])

    await renderSurface(active, 'message-2')
    expect(highlights.has('agent-annotation-draft')).toBe(false)
    expect(container.querySelector('[data-annotation-active="true"]')).toBeNull()

    await act(async () => root.unmount())
    expect(highlights.has('agent-annotation-draft')).toBe(false)
    root = createRoot(container)
    await renderSurface(active)

    const remountedRanges = Array.from(highlights.get('agent-annotation-draft') ?? [])
    expect(remountedRanges.map((range) => range.startOffset)).toEqual([0, 12])
    expect(container.querySelector('[data-annotation-active="true"]')).not.toBeNull()
    expect(container.textContent).toContain('Annotated for Agent')
  })

  it('keeps the non-color annotation state when a saved quote can no longer be projected', async () => {
    const active = [annotation('missing', 'no longer present')]
    await renderSurface(active)

    expect(Array.from(highlights.get('agent-annotation-draft') ?? [])).toHaveLength(0)
    expect(container.querySelector('[data-annotation-active="true"]')).not.toBeNull()
    expect(container.textContent).toContain('Annotated for Agent')

    await renderSurface(active, 'message-1', 'no longer present')
    expect(Array.from(highlights.get('agent-annotation-draft') ?? [])).toHaveLength(1)

    await renderSurface(active, 'message-1', 'stream replaced the quote')
    expect(Array.from(highlights.get('agent-annotation-draft') ?? [])).toHaveLength(0)
    expect(container.querySelector('[data-annotation-active="true"]')).not.toBeNull()
  })

  it('reprojects an Agent quote when streaming mutates the mounted text node in place', async () => {
    const active = [annotation('streaming', 'repeat')]
    await renderSurface(active)
    expect(Array.from(highlights.get('agent-annotation-draft') ?? [])[0]?.startOffset).toBe(0)

    await renderSurface(active, 'message-1', 'prefix repeat then repeat')
    const range = Array.from(highlights.get('agent-annotation-draft') ?? [])[0]
    expect(range?.toString()).toBe('repeat')
    expect(range?.startOffset).toBe(7)
  })

  it('defers the highlight reconcile while animating and reconciles once streaming ends', async () => {
    const active = [annotation('streaming', 'repeat')]
    const renderWith = async (isAnimating: boolean, content: string): Promise<void> => {
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={active}
            onAdd={vi.fn()}
            onError={vi.fn()}
            isAnimating={isAnimating}
          >
            <p>{content}</p>
          </TextAnnotationSurface>
        )
      )
    }

    await renderWith(false, 'repeat then repeat')
    expect(Array.from(highlights.get('agent-annotation-draft') ?? [])[0]?.toString()).toBe('repeat')

    // Streaming replaces the mounted text node; the live range collapses onto
    // the parent per DOM range adjustment. While animating it is left stale
    // instead of being re-anchored every frame.
    await renderWith(true, 'prefix repeat then repeat')
    const deferred = Array.from(highlights.get('agent-annotation-draft') ?? [])[0]
    expect(deferred?.toString()).toBe('')

    await renderWith(false, 'prefix repeat then repeat')
    const reconciled = Array.from(highlights.get('agent-annotation-draft') ?? [])[0]
    expect(reconciled?.toString()).toBe('repeat')
    expect(reconciled?.startOffset).toBe(7)
  })

  it('clears annotation markers when streaming removes their source annotation', async () => {
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [
        {
          left: 10,
          right: 90,
          top: 24,
          bottom: 40,
          width: 80,
          height: 16
        }
      ]
    })
    const active = [annotation('streaming-marker', 'repeat')]
    const renderWith = async (
      activeAnnotations: readonly TextAnnotation[],
      isAnimating: boolean
    ): Promise<void> => {
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={activeAnnotations}
            isAnimating={isAnimating}
          >
            <p>repeat then repeat</p>
          </TextAnnotationSurface>
        )
      )
    }

    await renderWith(active, false)
    expect(container.querySelector('[data-text-annotation-edit]')).not.toBeNull()

    await renderWith([], true)
    expect(container.querySelector('[data-text-annotation-edit]')).toBeNull()
  })

  it('hides existing annotation markers while streaming and restores them afterwards', async () => {
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [
        {
          left: 10,
          right: 90,
          top: 24,
          bottom: 40,
          width: 80,
          height: 16
        }
      ]
    })
    const active = [annotation('streaming-position', 'repeat')]
    const renderWith = async (isAnimating: boolean): Promise<void> => {
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={active}
            isAnimating={isAnimating}
          >
            <p>repeat then repeat</p>
          </TextAnnotationSurface>
        )
      )
    }

    await renderWith(false)
    expect(container.querySelector('[data-text-annotation-edit]')).not.toBeNull()

    await renderWith(true)
    expect(container.querySelector('[data-text-annotation-edit]')).toBeNull()

    await renderWith(false)
    expect(container.querySelector('[data-text-annotation-edit]')).not.toBeNull()
  })

  it('keeps a saved code quote highlighted and revealable after async syntax highlighting', async () => {
    const saved = {
      ...annotation('async-code', 'const answer = 42'),
      source: {
        kind: 'session-item' as const,
        sessionId: 'session-1',
        itemId: 'tool-1',
        itemType: 'tool-activity' as const,
        sectionId: 'code'
      }
    }
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView

    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={saved.source}
          activeAnnotations={[saved]}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <WorkspaceToolCodeBlock code="const answer = 42" language="typescript" />
        </TextAnnotationSurface>
      )
    )

    expect(
      Array.from(highlights.get('agent-annotation-draft') ?? []).map((range) => range.toString())
    ).toContain('const answer = 42')

    // The runtime and its grammar load in two stages after the plain selection is made.
    await act(async () => vi.dynamicImportSettled())
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[data-testid="tool-code-block"] code span').length
      ).toBeGreaterThan(0)
    })
    await act(async () => Promise.resolve())

    const restored = Array.from(highlights.get('agent-annotation-draft') ?? [])
    expect(restored.map((range) => range.toString())).toContain('const answer = 42')
    expect(restored[0]?.startContainer.isConnected).toBe(true)

    await act(async () => requestAnnotationReveal(saved))
    expect(
      Array.from(highlights.get('agent-annotation-reveal') ?? []).map((range) => range.toString())
    ).toContain('const answer = 42')
    expect(scrollIntoView).toHaveBeenCalled()
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it.each(['window resize', 'content resize', 'content mutation'])(
    'does not force message layout without matching markers on %s',
    async (trigger) => {
      let resize: (() => void) | undefined
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(callback: () => void) {
            resize = callback
          }
          observe = vi.fn()
          disconnect = vi.fn()
        }
      )
      // An annotation elsewhere in the conversation must not make this surface measure itself.
      await renderSurface([annotation('other-message', 'repeat')], 'message-2')
      const surface = container.querySelector<HTMLElement>('[data-annotation-surface]')!
      const measure = vi.spyOn(surface, 'getBoundingClientRect')
      await act(async () => {
        if (trigger === 'window resize') window.dispatchEvent(new Event('resize'))
        else if (trigger === 'content resize') resize?.()
        else container.querySelector('p')!.firstChild!.textContent = 'Updated message text'
      })
      expect(measure).not.toHaveBeenCalled()
      expect(container.querySelector('[data-text-annotation-edit]')).toBeNull()
      measure.mockRestore()
    }
  )

  it('keeps active markers positioned on resize and clears the last removed marker without layout', async () => {
    let rangeRight = 90
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [{ left: 10, right: rangeRight, top: 24, bottom: 40, width: 80, height: 16 }]
    })
    await renderSurface([annotation('positioned', 'repeat')])
    const marker = (): HTMLElement | null =>
      container.querySelector('[data-text-annotation-edit]')?.parentElement ?? null
    expect(marker()?.style.left).toBe('90px')
    rangeRight = 130
    await act(async () => window.dispatchEvent(new Event('resize')))
    expect(marker()?.style.left).toBe('130px')

    const surface = container.querySelector<HTMLElement>('[data-annotation-surface]')!
    const measure = vi.spyOn(surface, 'getBoundingClientRect')
    await renderSurface([])
    expect(marker()).toBeNull()
    expect(measure).not.toHaveBeenCalled()
    measure.mockRestore()
  })

  it('positions bookmark-only markers and clears them when their source no longer matches', async () => {
    let rangeRight = 90
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [{ left: 10, right: rangeRight, top: 24, bottom: 40, width: 80, height: 16 }]
    })
    const saved = annotation('saved', 'repeat')
    const bookmark: Bookmark = {
      id: 'bookmark-1',
      version: 1,
      projectId: 'project-1',
      sessionId: 'session-1',
      target: { kind: 'text', source: saved.source, quote: saved.quote, anchor: saved.anchor },
      note: 'Personal note',
      createdAt: '2026-09-19T00:00:00.000Z',
      updatedAt: '2026-09-19T00:00:00.000Z'
    }
    const renderBookmarked = async (messageId: string): Promise<void> => {
      await act(async () =>
        root.render(
          <BookmarksContext.Provider
            value={{
              scoped: true,
              available: true,
              bookmarks: [bookmark],
              total: 1,
              loading: false,
              retryLoad: vi.fn(),
              create: vi.fn(),
              updateNote: vi.fn(),
              remove: vi.fn()
            }}
          >
            <TextAnnotationSurface
              source={{ kind: 'agent-message', sessionId: 'session-1', messageId }}
            >
              <p>repeat then repeat</p>
            </TextAnnotationSurface>
          </BookmarksContext.Provider>
        )
      )
    }
    await renderBookmarked('message-1')
    const marker = (): HTMLElement | null => container.querySelector('[data-bookmark-marker]')
    expect(marker()?.style.left).toBe('91px')
    rangeRight = 130
    await act(async () => window.dispatchEvent(new Event('resize')))
    expect(marker()?.style.left).toBe('131px')

    const surface = container.querySelector<HTMLElement>('[data-annotation-surface]')!
    const measure = vi.spyOn(surface, 'getBoundingClientRect')
    await renderBookmarked('message-2')
    expect(marker()).toBeNull()
    expect(measure).not.toHaveBeenCalled()
    measure.mockRestore()
  })

  it('observes surface and content reflow and disconnects on cleanup', async () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = observe
        disconnect = disconnect
      }
    )
    await renderSurface([])
    expect(observe).toHaveBeenCalledTimes(2)
    await act(async () => root.render(<div>Unmounted surface</div>))
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('does not read marker geometry while streaming', async () => {
    let notifyResize: (() => void) | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notifyResize = () => callback([], this as unknown as ResizeObserver)
        }
        observe = vi.fn()
        disconnect = vi.fn()
      }
    )
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[annotation('streaming', 'repeat')]}
          isAnimating
        >
          <p>repeat then repeat</p>
        </TextAnnotationSurface>
      )
    )
    const surface = container.querySelector<HTMLElement>('[data-annotation-surface]')!
    const measure = vi.spyOn(surface, 'getBoundingClientRect')
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
      notifyResize?.()
    })
    expect(measure).not.toHaveBeenCalled()
  })

  it.each(['Save', 'Cancel', 'Remove annotation'] as const)(
    'opens an existing annotation note and handles %s',
    async (action) => {
      Object.defineProperty(Range.prototype, 'getClientRects', {
        configurable: true,
        value: () => [{ left: 10, right: 90, top: 24, bottom: 40, width: 80, height: 16 }]
      })
      const active = [{ ...annotation('editable', 'repeat'), note: 'Check this wording' }]
      const onUpdateNote = vi.fn(() => undefined)
      const onRemove = vi.fn()
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={active}
            onAdd={vi.fn()}
            onUpdateNote={onUpdateNote}
            onRemove={onRemove}
            onError={vi.fn()}
          >
            <p>repeat then repeat</p>
          </TextAnnotationSurface>
        )
      )

      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Edit annotation note' }))
      )
      const editor = screen.getByRole('textbox', { name: 'Annotation note' }) as HTMLTextAreaElement
      expect(editor.value).toBe('Check this wording')
      await act(async () => fireEvent.change(editor, { target: { value: 'Updated locally' } }))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: action })))

      expect(screen.queryByRole('textbox', { name: 'Annotation note' })).toBeNull()
      if (action === 'Save') {
        expect(onUpdateNote).toHaveBeenCalledExactlyOnceWith('editable', 'Updated locally')
      } else {
        expect(onUpdateNote).not.toHaveBeenCalled()
      }
      if (action === 'Remove annotation') {
        expect(onRemove).toHaveBeenCalledExactlyOnceWith('editable')
      } else {
        expect(onRemove).not.toHaveBeenCalled()
      }
    }
  )
})

describe('TextAnnotationSurface note editor highlight', () => {
  let container: HTMLDivElement
  let root: Root
  let highlights: TestHighlightRegistry

  beforeEach(() => {
    highlights = installCssHighlightsMock()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    subscribeAnnotationReveal(() => true)()
    vi.unstubAllGlobals()
    container.remove()
    window.getSelection()?.removeAllRanges()
  })

  const renderSurface = async (): Promise<HTMLParagraphElement> => {
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <p>selectable agent reply</p>
        </TextAnnotationSurface>
      )
    )
    return container.querySelector('p')!
  }

  const commitSelection = async (paragraph: HTMLParagraphElement): Promise<void> => {
    const range = document.createRange()
    range.selectNodeContents(paragraph.firstChild!)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({
          left: 10,
          right: 120,
          top: 20,
          bottom: 40,
          width: 110,
          height: 20,
          x: 10,
          y: 20,
          toJSON: () => ({})
        }) as DOMRect
    })
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    await act(async () => paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
  }

  const annotateTrigger = (): HTMLButtonElement | undefined =>
    document.querySelector<HTMLButtonElement>('[data-annotation-trigger]') ?? undefined

  const draftRanges = (): Range[] => Array.from(highlights.get('agent-annotation-draft') ?? [])

  it('highlights the selection only while the note editor is open', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    expect(draftRanges()).toHaveLength(0)

    await act(async () => annotateTrigger()?.click())
    expect(draftRanges().map((range) => range.toString())).toContain('selectable agent reply')

    const editor = document.querySelector('[data-radix-popper-content-wrapper]')
    expect(editor).not.toBeNull()
    expect(editor?.textContent).toContain('To Agent')
    expect(editor?.textContent).not.toContain('selectable agent reply')

    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel'
    )
    await act(async () => cancel?.click())

    expect(draftRanges()).toHaveLength(0)
  })

  it('reveals the quoted text when the composer card requests it', async () => {
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const onAdd = vi.fn<(annotation: TextAnnotation) => undefined>(() => undefined)
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={onAdd}
          onError={vi.fn()}
        >
          <p>selectable agent reply</p>
        </TextAnnotationSurface>
      )
    )
    const paragraph = container.querySelector('p')!
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    const confirm = Array.from(document.querySelectorAll('button'))
      .filter((button) => button.textContent === 'Annotate')
      .at(-1)
    await act(async () => confirm?.click())
    const added = onAdd.mock.calls[0]?.[0] as TextAnnotation

    await act(async () => requestAnnotationReveal(added))

    const revealed = Array.from(highlights.get('agent-annotation-reveal') ?? [])
    expect(revealed.map((range) => range.toString())).toContain('selectable agent reply')
    expect(scrollIntoView).toHaveBeenCalled()
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('creates and restores an annotation for its Session item source', async () => {
    const source = {
      kind: 'session-item' as const,
      sessionId: 'session-1',
      itemId: 'activity-1',
      itemType: 'tool-activity' as const,
      sectionId: 'output'
    }
    const onAdd = vi.fn<(annotation: TextAnnotation) => undefined>(() => undefined)
    const renderWith = async (activeAnnotations: readonly TextAnnotation[]): Promise<void> => {
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={source}
            activeAnnotations={activeAnnotations}
            onAdd={onAdd}
            onError={vi.fn()}
          >
            <p>selectable Session output</p>
          </TextAnnotationSurface>
        )
      )
    }

    await renderWith([])
    await commitSelection(container.querySelector('p')!)
    await act(async () => annotateTrigger()?.click())
    const confirm = Array.from(document.querySelectorAll('button'))
      .filter((button) => button.textContent === 'Annotate')
      .at(-1)
    await act(async () => confirm?.click())

    const added = onAdd.mock.calls[0]?.[0]
    expect(added?.source).toEqual(source)

    await renderWith(added ? [added] : [])
    expect(draftRanges().map((range) => range.toString())).toContain('selectable Session output')
    expect(container.querySelector('[data-annotation-active="true"]')).not.toBeNull()
  })

  it('clears the native selection when the editor is dismissed by escape', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    // A keyboard-triggered editor keeps the native selection alive; closing
    // the editor must withdraw it, not only the pending highlight.
    expect(window.getSelection()?.rangeCount).toBeGreaterThan(0)

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    )
    expect(document.querySelector('textarea')).toBeNull()
    expect(window.getSelection()?.rangeCount).toBe(0)
    expect(draftRanges()).toHaveLength(0)
  })

  it('clears the native selection when clicking outside the open editor', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    expect(window.getSelection()?.rangeCount).toBeGreaterThan(0)

    await act(async () => {
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      outside.remove()
    })

    expect(document.querySelector('textarea')).toBeNull()
    expect(window.getSelection()?.rangeCount).toBe(0)
    expect(draftRanges()).toHaveLength(0)
  })

  it('clears the highlight when the annotation is removed from the draft', async () => {
    const onAdd = vi.fn<(annotation: TextAnnotation) => undefined>(() => undefined)
    const renderWith = async (active: readonly TextAnnotation[]): Promise<void> => {
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={active}
            onAdd={onAdd}
            onError={vi.fn()}
          >
            <p>selectable agent reply</p>
          </TextAnnotationSurface>
        )
      )
    }
    await renderWith([])
    const paragraph = container.querySelector('p')!
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    const confirm = Array.from(document.querySelectorAll('button'))
      .filter((button) => button.textContent === 'Annotate')
      .at(-1)
    await act(async () => confirm?.click())
    expect(draftRanges()).toHaveLength(1)

    // The composer drops the annotation (card removed) — the highlight on the
    // message must withdraw with it.
    await renderWith([])
    expect(draftRanges()).toHaveLength(0)
    expect(container.querySelector('[data-annotation-active="true"]')).toBeNull()
  })

  it('hands the pending highlight over to the confirmed annotation', async () => {
    const onAdd = vi.fn<(annotation: TextAnnotation) => undefined>(() => undefined)
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={onAdd}
          onError={vi.fn()}
        >
          <p>selectable agent reply</p>
        </TextAnnotationSurface>
      )
    )
    const paragraph = container.querySelector('p')!
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    const pending = draftRanges()[0]

    const confirm = Array.from(document.querySelectorAll('button'))
      .filter((button) => button.textContent === 'Annotate')
      .at(-1)
    await act(async () => confirm?.click())

    expect(onAdd).toHaveBeenCalledTimes(1)
    const added = onAdd.mock.calls[0]?.[0]
    expect(added?.quote).toBe('selectable agent reply')
    expect(draftRanges()).toEqual([pending])
    expect(draftRanges()[0]?.toString()).toBe('selectable agent reply')

    // The pending range keeps its highlight across later annotation syncs.
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[added]}
          onAdd={onAdd}
          onError={vi.fn()}
        >
          <p>selectable agent reply</p>
        </TextAnnotationSurface>
      )
    )
    expect(draftRanges()).toEqual([pending])
  })
})

describe('TextAnnotationSurface annotate trigger', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    subscribeAnnotationReveal(() => true)()
    container.remove()
    window.getSelection()?.removeAllRanges()
  })

  const renderSurface = async (): Promise<HTMLParagraphElement> => {
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <p>selectable agent reply</p>
        </TextAnnotationSurface>
      )
    )
    return container.querySelector('p')!
  }

  const annotateTrigger = (): HTMLButtonElement | undefined =>
    document.querySelector<HTMLButtonElement>('[data-annotation-trigger]') ?? undefined

  const commitSelection = async (target: HTMLElement): Promise<void> => {
    const range = document.createRange()
    range.selectNodeContents(target.firstChild!)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({
          left: 10,
          right: 120,
          top: 20,
          bottom: 40,
          width: 110,
          height: 20,
          x: 10,
          y: 20,
          toJSON: () => ({})
        }) as DOMRect
    })
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    await act(async () => target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
  }

  it('keeps the trigger alive when clicking it collapses the browser selection', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    const trigger = annotateTrigger()
    expect(trigger).toBeDefined()

    // A real browser collapses the selection on mousedown before the click
    // lands, and the button's mouseup bubbles back into the surface.
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      window.getSelection()?.removeAllRanges()
      trigger!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      trigger!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      trigger!.click()
    })

    expect(document.querySelector('textarea')).not.toBeNull()
  })

  it('uses Range text when Chromium adds rendered block separators to Selection text', async () => {
    const onAdd = vi.fn((annotation: TextAnnotation) => validateAnnotations([annotation]))
    const onError = vi.fn()
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={onAdd}
          onError={onError}
        >
          <div data-testid="multi-block-selection">
            <p>first block</p>
            <p>second block</p>
          </div>
        </TextAnnotationSurface>
      )
    )
    const target = container.querySelector<HTMLElement>('[data-testid="multi-block-selection"]')!
    const range = document.createRange()
    range.selectNodeContents(target)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({
          left: 10,
          right: 120,
          top: 20,
          bottom: 40,
          width: 110,
          height: 20,
          x: 10,
          y: 20,
          toJSON: () => ({})
        }) as DOMRect
    })
    expect(range.toString()).toBe('first blocksecond block')
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    vi.spyOn(selection, 'toString').mockReturnValue('first block\n\nsecond block')

    await act(async () => target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    await act(async () => annotateTrigger()?.click())
    const confirm = Array.from(document.querySelectorAll('button'))
      .filter((button) => button.textContent === 'Annotate')
      .at(-1)
    await act(async () => confirm?.click())

    expect(onAdd).toHaveBeenCalledOnce()
    expect(onAdd.mock.calls[0]?.[0].quote).toBe('first blocksecond block')
    expect(onError).not.toHaveBeenCalled()
  })

  it('shows one trigger when a drag starts in one of several surfaces and ends outside it', async () => {
    await act(async () =>
      root.render(
        <>
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={[]}
            onAdd={vi.fn()}
            onError={vi.fn()}
          >
            <p data-testid="first-surface">first selectable reply</p>
          </TextAnnotationSurface>
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-2' }}
            activeAnnotations={[]}
            onAdd={vi.fn()}
            onError={vi.fn()}
          >
            <p data-testid="second-surface">second selectable reply</p>
          </TextAnnotationSurface>
        </>
      )
    )

    const target = container.querySelector<HTMLElement>('[data-testid="second-surface"]')!
    const range = document.createRange()
    range.selectNodeContents(target.firstChild!)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({
          left: 10,
          right: 120,
          top: 20,
          bottom: 40,
          width: 110,
          height: 20,
          x: 10,
          y: 20,
          toJSON: () => ({})
        }) as DOMRect
    })
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    // The pointer is released in the transcript's empty space, outside the
    // surface where the drag began. React's surface-level mouseup never fires.
    await act(async () => document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))

    expect(document.querySelectorAll('[data-annotation-trigger]')).toHaveLength(1)
  })

  it('clears a stale trigger when the browser collapses the native selection', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()

    window.getSelection()?.removeAllRanges()
    await act(async () => document.dispatchEvent(new Event('selectionchange')))

    expect(annotateTrigger()).toBeUndefined()
  })

  it('updates an existing draft when the native selection changes within the surface', async () => {
    const onAdd = vi.fn<(annotation: TextAnnotation) => undefined>(() => undefined)
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={onAdd}
          onError={vi.fn()}
        >
          <p>first second</p>
        </TextAnnotationSurface>
      )
    )
    const text = container.querySelector('p')!.firstChild!
    const selectOffsets = (start: number, end: number): void => {
      const range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, end)
      Object.defineProperty(range, 'getBoundingClientRect', {
        configurable: true,
        value: () =>
          ({
            left: 10,
            right: 120,
            top: 20,
            bottom: 40,
            width: 110,
            height: 20,
            x: 10,
            y: 20,
            toJSON: () => ({})
          }) as DOMRect
      })
      const selected = window.getSelection()!
      selected.removeAllRanges()
      selected.addRange(range)
    }

    selectOffsets(0, 5)
    await act(async () =>
      container.querySelector('p')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    )
    expect(annotateTrigger()).toBeDefined()

    selectOffsets(6, 12)
    await act(async () => document.dispatchEvent(new Event('selectionchange')))
    await act(async () => annotateTrigger()?.click())
    const confirm = Array.from(document.querySelectorAll('button'))
      .filter((button) => button.textContent === 'Annotate')
      .at(-1)
    await act(async () => confirm?.click())

    expect(onAdd.mock.calls[0]?.[0].quote).toBe('second')
  })

  it('keeps the note editor open while typing a note', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    const editor = document.querySelector<HTMLTextAreaElement>('textarea')
    expect(editor).not.toBeNull()

    await act(async () => {
      editor!.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(editor, 'first character')
      editor!.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const survivingEditor = document.querySelector<HTMLTextAreaElement>('textarea')
    expect(survivingEditor).toBe(editor)
    expect(survivingEditor?.value).toBe('first character')
  })

  it('clears the draft trigger when clicking anywhere outside it', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()

    // Clicking elsewhere collapses the selection in a real browser; the
    // leftover trigger must not linger over the text.
    await act(async () => {
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      outside.remove()
    })

    expect(annotateTrigger()).toBeUndefined()
  })

  it('hides the trigger while the note editor is open and restores it after escape', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())

    expect(annotateTrigger()).toBeUndefined()
    expect(document.querySelector('textarea')).not.toBeNull()

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    )
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-annotation-surface]')
        ?.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }))
    )
    await act(async () => document.dispatchEvent(new Event('selectionchange')))
    expect(annotateTrigger()).toBeDefined()
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('does not reopen the note editor for a fresh selection after the draft was cleared', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    await act(async () => annotateTrigger()?.click())
    expect(document.querySelector('textarea')).not.toBeNull()

    // The draft is cleared from outside while the editor was open; a stale
    // open state must not resurrect the editor with the next selection.
    await act(async () => {
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      outside.remove()
    })
    expect(annotateTrigger()).toBeUndefined()
    expect(document.querySelector('textarea')).toBeNull()

    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('hides the trigger when a nested containing block is removed', async () => {
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <div>
            <p>
              <span>selectable agent reply</span>
            </p>
          </div>
        </TextAnnotationSurface>
      )
    )
    const span = container.querySelector('span')!
    await commitSelection(span)
    expect(annotateTrigger()).toBeDefined()

    await act(async () => {
      container.querySelector('p')?.remove()
    })
    expect(annotateTrigger()).toBeUndefined()
  })

  it('hides the trigger when selected character data is replaced in place', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()

    await act(async () => {
      if (paragraph.firstChild) paragraph.firstChild.textContent = 'stream replaced the quote'
    })
    expect(annotateTrigger()).toBeUndefined()
  })

  it('keeps retargeting the draft selection while the surface is animating', async () => {
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={vi.fn()}
          onError={vi.fn()}
          isAnimating={true}
        >
          <p>selectable agent reply</p>
        </TextAnnotationSurface>
      )
    )
    const paragraph = container.querySelector('p')!
    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()

    // The highlight reconcile is deferred during streaming, but a manual
    // selection must still follow (or drop with) the mutating text.
    await act(async () => {
      if (paragraph.firstChild) paragraph.firstChild.textContent = 'stream replaced the quote'
    })
    expect(annotateTrigger()).toBeUndefined()
  })

  it('hides the trigger as soon as the selected content is removed', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()

    await act(async () => {
      paragraph.remove()
    })
    expect(annotateTrigger()).toBeUndefined()
  })

  it('keeps the trigger after syntax highlighting retargets the selected code', async () => {
    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{
            kind: 'session-item',
            sessionId: 'session-1',
            itemId: 'tool-1',
            itemType: 'tool-activity',
            sectionId: 'code'
          }}
          activeAnnotations={[]}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <WorkspaceToolCodeBlock code="const answer = 42" language="typescript" />
        </TextAnnotationSurface>
      )
    )
    const code = container.querySelector<HTMLElement>('[data-testid="tool-code-block"] code')!
    await commitSelection(code)
    expect(annotateTrigger()).toBeDefined()

    // The runtime and its grammar load in two stages after the plain selection is made.
    await act(async () => vi.dynamicImportSettled())
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[data-testid="tool-code-block"] code span').length
      ).toBeGreaterThan(0)
    })
    await act(async () => Promise.resolve())
    expect(annotateTrigger()).toBeDefined()
  })

  it('keeps a duplicate quote on the selected occurrence after highlight replacement', async () => {
    const highlights = installCssHighlightsMock()
    const onAdd = vi.fn<(annotation: TextAnnotation) => undefined>(() => undefined)
    try {
      await act(async () =>
        root.render(
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={[]}
            onAdd={onAdd}
            onError={vi.fn()}
          >
            <p>repeat then repeat</p>
          </TextAnnotationSurface>
        )
      )
      const paragraph = container.querySelector('p')!
      const range = document.createRange()
      range.setStart(paragraph.firstChild!, 12)
      range.setEnd(paragraph.firstChild!, 18)
      Object.defineProperty(range, 'getBoundingClientRect', {
        configurable: true,
        value: () =>
          ({
            left: 10,
            right: 120,
            top: 20,
            bottom: 40,
            width: 110,
            height: 20,
            x: 10,
            y: 20,
            toJSON: () => ({})
          }) as DOMRect
      })
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      await act(async () => paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
      expect(annotateTrigger()).toBeDefined()

      await act(async () => {
        paragraph.replaceChildren()
        for (const part of ['repeat', ' then ', 'repeat']) {
          const token = document.createElement('span')
          token.textContent = part
          paragraph.appendChild(token)
        }
      })
      expect(annotateTrigger()).toBeDefined()

      await act(async () => annotateTrigger()?.click())
      const draftRange = Array.from(highlights.get('agent-annotation-draft') ?? [])[0]
      expect(draftRange?.toString()).toBe('repeat')
      expect(draftRange?.startContainer).toBe(paragraph.lastChild?.firstChild)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('hides the trigger when streaming replaces the selected message content', async () => {
    const paragraph = await renderSurface()
    await commitSelection(paragraph)
    expect(annotateTrigger()).toBeDefined()

    await act(async () =>
      root.render(
        <TextAnnotationSurface
          source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
          activeAnnotations={[]}
          onAdd={vi.fn()}
          onError={vi.fn()}
        >
          <p>stream replaced the quote</p>
        </TextAnnotationSurface>
      )
    )
    expect(annotateTrigger()).toBeUndefined()
  })

  it('hides the trigger when the selection scrolls outside its clipping container', async () => {
    await act(async () =>
      root.render(
        <div data-testid="annotation-scroll-viewport" style={{ maxHeight: 100, overflow: 'auto' }}>
          <TextAnnotationSurface
            source={{ kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }}
            activeAnnotations={[]}
            onAdd={vi.fn()}
            onError={vi.fn()}
          >
            <p>selectable agent reply</p>
          </TextAnnotationSurface>
        </div>
      )
    )
    const viewport = container.querySelector<HTMLElement>(
      '[data-testid="annotation-scroll-viewport"]'
    )!
    const paragraph = container.querySelector('p')!
    const rect = (top: number, bottom: number): DOMRect =>
      ({
        left: 10,
        right: 120,
        top,
        bottom,
        width: 110,
        height: bottom - top,
        x: 10,
        y: top,
        toJSON: () => ({})
      }) as DOMRect
    Object.defineProperty(viewport, 'getBoundingClientRect', {
      configurable: true,
      value: () => rect(0, 100)
    })

    let selectionRect = rect(20, 40)
    const originalRangeRect = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getBoundingClientRect'
    )
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => selectionRect
    })

    try {
      const range = document.createRange()
      range.selectNodeContents(paragraph.firstChild!)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      await act(async () => paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
      expect(annotateTrigger()).toBeDefined()

      selectionRect = rect(120, 140)
      await act(async () => viewport.dispatchEvent(new Event('scroll')))
      expect(annotateTrigger()).toBeUndefined()

      selectionRect = rect(20, 40)
      await act(async () => viewport.dispatchEvent(new Event('scroll')))
      expect(annotateTrigger()).toBeDefined()
    } finally {
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', originalRangeRect)
      } else {
        delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      }
    }
  })

  it('places the trigger beside the last line of a multi-line selection', async () => {
    const paragraph = await renderSurface()
    const range = document.createRange()
    range.selectNodeContents(paragraph.firstChild!)
    const lineRect = (left: number, top: number, right: number, bottom: number): DOMRect =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({})
      }) as DOMRect
    Object.defineProperty(range, 'getClientRects', {
      configurable: true,
      value: () => [lineRect(100, 20, 300, 40), lineRect(100, 50, 120, 70)]
    })
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () => lineRect(100, 20, 300, 70)
    })
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    await act(async () => paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))

    const trigger = annotateTrigger()
    // The trigger follows the selection's visible end (last line) and lives
    // in the document portal, outside any clipping message ancestor.
    expect(trigger?.className).toContain('fixed')
    expect(trigger?.className).toContain('z-[100]')
    expect(trigger?.className).toContain('rounded-md')
    expect(trigger?.className).not.toContain('rounded-full')
    expect(trigger?.className).toContain('text-[11px]')
    expect(trigger?.querySelector('svg')?.classList.contains('size-3')).toBe(true)
    expect(trigger?.parentElement).toBe(document.body)
  })
})
